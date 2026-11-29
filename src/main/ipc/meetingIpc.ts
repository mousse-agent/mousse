import type { IpcMain, WebContents } from 'electron'
import { MEETING_CHUNK_BYTES, type MeetingAudioChunk, type MeetingRecord, type MeetingWireChunk } from '../../mms/meetings/types'
import { logWarn } from '../../mms/log/diag'
import type { GuiMmsController } from '../mms/GuiMmsController'

export function registerMeetingIpc(
  register: IpcMain['handle'],
  gui: Pick<GuiMmsController, 'request' | 'runWithSender'>,
  mayRecord: (sender: WebContents, token: unknown) => boolean
): void {
  const active = new Map<WebContents, { id?: string; detach: () => void }>()

  register('meetings:start', async ({ sender }, expectedProfileId: string, token: unknown, sources: unknown) => {
    if (typeof expectedProfileId !== 'string' || !expectedProfileId || !mayRecord(sender, token))
      throw new Error('The pill must hold the microphone to start a meeting.')
    if (active.has(sender)) throw new Error('A meeting recorder already runs in this window.')

    let abandoned = false
    const close = (): void => {
      abandoned = true
      const { id } = recording
      recording.detach()
      // Destroying the window also closes its daemon connection. Reloads and renderer crashes
      // can leave that connection open, so interrupt on it while it is available.
      if (id && !sender.isDestroyed()) {
        void gui.runWithSender(sender, () => gui.request('meetings.interrupt', { id, expectedProfileId }))
          .catch(() => logWarn('MeetingRecorder', 'Could not interrupt meeting ' + id))
      }
    }
    const recording = {
      id: undefined as string | undefined,
      detach: () => {
        sender.removeListener('destroyed', close)
        sender.removeListener('render-process-gone', close)
        sender.removeListener('did-navigate', close)
        if (active.get(sender) === recording) active.delete(sender)
      }
    }
    active.set(sender, recording)
    sender.once('destroyed', close)
    sender.once('render-process-gone', close)
    sender.once('did-navigate', close)

    try {
      const record = await gui.request<MeetingRecord>('meetings.start', { expectedProfileId, sources, recorder: true })
      recording.id = record.id
      if (abandoned) {
        close()
        throw new Error('The recording window closed.')
      }
      return record
    } catch (error) {
      recording.detach()
      throw error
    }
  })

  register('meetings:list', (_event, expectedProfileId: string) => gui.request('meetings.list', { expectedProfileId }))
  register('meetings:append', (_event, expectedProfileId: string, id: string, segment: unknown) =>
    gui.request('meetings.append', { expectedProfileId, id, segment }))
  for (const action of ['pause', 'resume', 'transcribe', 'interrupt', 'finish', 'get'] as const) {
    register(`meetings:${action}`, async ({ sender }, expectedProfileId: string, id: string) => {
      let detach = action === 'interrupt'
      try {
        const record = await gui.request<MeetingRecord>(`meetings.${action}`, { expectedProfileId, id })
        detach ||= action === 'finish'
        return record
      } finally {
        const recording = active.get(sender)
        if (detach && recording?.id === id) recording.detach()
      }
    })
  }

  register('meetings:appendAudio', (_event, expectedProfileId: string, id: string, index: number, chunk: MeetingAudioChunk) => {
    const { start, end, source, samples } = chunk
    if (!(samples instanceof Float32Array) || !samples.byteLength || samples.byteLength > MEETING_CHUNK_BYTES)
      throw new Error('Invalid meeting audio size.')
    const pcm = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString('base64')
    return gui.request('meetings.audio.append', { expectedProfileId, id, index, chunk: { start, end, source, pcm } })
  })
  register('meetings:readAudio', async (_event, expectedProfileId: string, id: string, index: number): Promise<MeetingAudioChunk> => {
    const { start, end, source, pcm } = await gui.request<MeetingWireChunk>('meetings.audio.read', { expectedProfileId, id, index })
    const bytes = Uint8Array.from(Buffer.from(pcm, 'base64'))
    return { start, end, source, samples: new Float32Array(bytes.buffer) }
  })
  register('meetings:deleteAudio', (_event, expectedProfileId: string, id: string, index: number) =>
    gui.request('meetings.audio.delete', { expectedProfileId, id, index }))
}
