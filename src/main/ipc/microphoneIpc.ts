import type { IpcMain, WebContents } from 'electron'
import type { MicrophoneClaim, MicrophoneKind, VoiceConversation } from '../../shared/microphone'

/** The voice chat running now: the window it runs in, its claim, and the conversation it talks in once known. */
export interface RunningVoiceChat {
  owner: WebContents
  /** The claim's token: one per voice chat session. */
  session: number
  conversation: VoiceConversation
}

export interface MicrophoneClaims {
  /** Whether this window holds the claim for this use, by its token. */
  owns(sender: WebContents, kind: MicrophoneKind, token: unknown): boolean
  /** The voice chat talking in a conversation now, if any. It ends with its claim (End, a closed or reloaded window). */
  voiceChat(): RunningVoiceChat | undefined
}

function voiceConversation(value: unknown): VoiceConversation | null {
  const input = (value ?? {}) as { threadId?: unknown; botId?: unknown }
  if (typeof input.threadId === 'string' && input.threadId) return { threadId: input.threadId }
  if (typeof input.botId === 'string' && input.botId) return { botId: input.botId }
  return null
}

/** One claim across all windows and profiles in this instance of the GUI. */
export function registerMicrophoneIpc(register: IpcMain['handle']): MicrophoneClaims {
  let nextToken = 0
  let claim: { owner: WebContents; kind: MicrophoneKind; token: number; release: () => void; conversation?: VoiceConversation } | undefined

  register('speech:claimMicrophone', ({ sender }, kind: unknown): MicrophoneClaim => {
    if (kind !== 'voice chat' && kind !== 'dictation' && kind !== 'meeting') throw new Error('Unknown microphone use')
    if (sender.isDestroyed()) throw new Error('The recording window closed')
    if (claim) return { holder: claim.kind }
    const token = ++nextToken
    const release = (): void => {
      sender.removeListener('destroyed', release)
      sender.removeListener('render-process-gone', release)
      sender.removeListener('did-navigate', release)
      claim = undefined
    }
    claim = { owner: sender, kind, token, release }
    sender.once('destroyed', release)
    sender.once('render-process-gone', release)
    // A committed main-frame navigation replaces the recording page, including on reload.
    sender.once('did-navigate', release)
    return { token }
  })

  register('speech:releaseMicrophone', ({ sender }, token: unknown): void => {
    if (claim?.owner === sender && claim.token === token) claim.release()
  })

  // A voice chat says which conversation it talks in (a Quick chat has a thread only after its first spoken message).
  // Only the window holding the voice chat claim can say it, and it is forgotten with the claim.
  register('speech:voiceConversation', ({ sender }, token: unknown, conversation: unknown): void => {
    if (claim?.owner !== sender || claim.kind !== 'voice chat' || claim.token !== token) return
    const named = voiceConversation(conversation)
    if (named) claim.conversation = named
    else delete claim.conversation
  })

  return {
    owns: (sender, kind, token) => claim?.owner === sender && claim.kind === kind && claim.token === token,
    voiceChat: () => claim?.kind === 'voice chat' && claim.conversation
      ? { owner: claim.owner, session: claim.token, conversation: claim.conversation }
      : undefined
  }
}
