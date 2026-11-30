import type { VoiceConversation } from '../../shared/microphone'

export interface VoiceSendOptions {
  spoken?: true
}

export interface VoiceReply {
  turnId: string
  rowId: string
  /** The full text of this row so far. Rows arrive in conversation order. */
  text: string
  kind?: 'text' | 'tool'
  threadId?: string
  botId?: string
}

/** Thread, bot chat or the pill's Quick chat. Each send uses the surface's normal Send path. */
export interface VoiceTarget {
  /** Resolves on admission, including queueing or steering. Rejects if the message was refused. */
  send(text: string, options?: VoiceSendOptions): Promise<void>
  onReply(listener: (reply: VoiceReply) => void): () => void
  /** Called after the last text update, or with an error if a turn failed or could not start. */
  onTurnEnd(listener: (turnId: string, error?: string) => void): () => void
  /** The conversation it talks in; null while a Quick chat has no thread yet. */
  conversation(): VoiceConversation | null
}
