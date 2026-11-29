import type { IpcMain, WebContents } from 'electron'
import type { MicrophoneClaim, MicrophoneKind } from '../../shared/microphone'

/** One claim across all windows and profiles in this instance of the GUI. */
export function registerMicrophoneIpc(register: IpcMain['handle']): void {
  let nextToken = 0
  let claim: { owner: WebContents; kind: MicrophoneKind; token: number; release: () => void } | undefined

  register('speech:claimMicrophone', ({ sender }, kind: unknown): MicrophoneClaim => {
    if (kind !== 'voice chat' && kind !== 'dictation' && kind !== 'meeting') throw new Error('Unknown microphone use')
    if (sender.isDestroyed()) throw new Error('The recording window closed')
    if (claim) return { holder: claim.kind }
    const token = ++nextToken
    const release = (): void => {
      sender.removeListener('destroyed', release)
      claim = undefined
    }
    claim = { owner: sender, kind, token, release }
    sender.once('destroyed', release)
    return { token }
  })

  register('speech:releaseMicrophone', ({ sender }, token: unknown): void => {
    if (claim?.owner === sender && claim.token === token) claim.release()
  })
}
