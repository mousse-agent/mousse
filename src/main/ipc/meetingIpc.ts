import type { IpcMain, WebContents, WebFrameMain } from 'electron'
import { MEETING_CHUNK_BYTES, type MeetingAudioChunk, type MeetingRecord, type MeetingWireChunk } from '../../mms/meetings/types'
import { logWarn } from '../../mms/log/diag'
import type { GuiMmsController } from '../mms/GuiMmsController'
import { installSystemAudioHandler, systemAudioAvailability, type SystemAudioHost } from '../pill/systemAudio'

interface ActiveRecording {
  id?: string
  frame: WebFrameMain | null
  token: unknown
  computerAudio: boolean
  capture: 'closed' | 'armed' | 'granted' | 'pausing' | 'paused' | 'resuming'
  detach(): void
}

export function registerMeetingIpc(
  register: IpcMain['handle'],
  gui: Pick<GuiMmsController, 'request' | 'runWithSender'>,
  mayRecord: (sender: WebContents, token: unknown) => boolean,
  systemAudio?: SystemAudioHost
): void {
  const platform = systemAudio?.platform ?? process.platform
  const active = new Map<WebContents, ActiveRecording>()
  if (systemAudio) installSystemAudioHandler(systemAudio.session, platform, frame => {
    if (!systemAudio.isPillFrame(frame)) return false
    for (const [sender, recording] of active) {
      if (recording.frame !== frame || recording.capture !== 'armed' || sender.isDestroyed() ||
          sender.mainFrame !== frame || !mayRecord(sender, recording.token)) continue
      recording.capture = 'granted'
      return true
    }
    return false
  })

  register('meetings:systemAudioAvailability', (_event, hasOutput: unknown) =>
    systemAudioAvailability(platform, typeof hasOutput === 'boolean' ? hasOutput : undefined))

  register('meetings:disarmComputerAudio', ({ sender, senderFrame }, id: string) => {
    const recording = active.get(sender)
    if (recording && recording.id === id && recording.frame === senderFrame && recording.capture === 'armed') {
      recording.capture = 'closed'
    }
  })

  register('meetings:start', async ({ sender, senderFrame }, expectedProfileId: string, token: unknown, sources: unknown) => {
    if (typeof expectedProfileId !== 'string' || !expectedProfileId || !mayRecord(sender, token))
      throw new Error('The pill must hold the microphone to start a meeting.')
    if (active.has(sender)) throw new Error('A meeting recorder already runs in this window.')
    const computerAudio = Array.isArray(sources) && sources.includes('computerAudio')
    if (computerAudio && (platform !== 'win32' || !senderFrame ||
        senderFrame !== sender.mainFrame || !systemAudio?.isPillFrame(senderFrame)))
      throw new Error('Computer audio cannot be captured here.')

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
    const recording: ActiveRecording = {
      frame: senderFrame ?? null,
      token,
      computerAudio,
      capture: 'closed',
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
      if (computerAudio) recording.capture = 'armed'
      return record
    } catch (error) {
      recording.detach()
      throw error
    }
  })

  register('meetings:active', async (_event): Promise<boolean> => {
    const { active } = await gui.request<{ active: boolean }>('meetings.active')
    return active
  })
  register('meetings:list', (_event, expectedProfileId: string) => gui.request('meetings.list', { expectedProfileId }))
  register('meetings:append', (_event, expectedProfileId: string, id: string, segment: unknown) =>
    gui.request('meetings.append', { expectedProfileId, id, segment }))
  for (const action of ['pause', 'resume', 'transcribe', 'interrupt', 'finish', 'get'] as const) {
    register(`meetings:${action}`, async ({ sender, senderFrame }, expectedProfileId: string, id: string, captureComputerAudio?: unknown) => {
      const recording = active.get(sender)
      const ownsRecording = recording?.id !== undefined && recording.id === id
      if (ownsRecording && recording.computerAudio) {
        if (recording.frame !== senderFrame) throw new Error('Only the recording page can control computer audio.')
        if (action === 'pause') recording.capture = 'pausing'
        else if (action === 'resume' && recording.capture === 'paused') {
          recording.capture = captureComputerAudio === false ? 'closed' : 'resuming'
        }
        else if (action !== 'get' && action !== 'resume') recording.capture = 'closed'
      }
      let detach = action === 'interrupt'
      try {
        const record = await gui.request<MeetingRecord>(`meetings.${action}`, { expectedProfileId, id })
        if (ownsRecording && active.get(sender) === recording) {
          if (action === 'pause' && recording.capture === 'pausing' && record.state === 'paused') recording.capture = 'paused'
          if (action === 'resume' && recording.capture === 'resuming' && record.state === 'recording') recording.capture = 'armed'
        }
        detach ||= action === 'finish'
        return record
      } finally {
        if (detach && ownsRecording) recording.detach()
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
