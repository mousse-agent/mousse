import type { HeardPart } from '../../shared/heardReply'
import type { VoiceConversation } from '../../shared/microphone'
import type { SpeechAttachments } from '../readAloud/speechText'
import type { ToolCueCategory } from './processingCues'

export interface VoiceSendOptions {
  spoken?: true
  /** The utterance's id: the same for every try to send it, so it is saved once. */
  requestId?: string
  /** The words go once this settles. The replies written before them are held back at once all the same. */
  after?: Promise<unknown>
  /** The words as they are to go once `after` settled: a name may have been taken away meanwhile. */
  write?: () => string
}

/** Why an answer will not come soon: a usage limit paused it, it waits in the queue, or its computer is offline. */
export type VoiceStall = 'paused' | 'queued' | 'offline'

export interface VoiceTargetStatus {
  /** The conversation waits on a question or an approval that is answered on screen. */
  card: boolean
  /** A turn runs, or something said has not been answered yet. */
  awaiting: boolean
  stalled?: VoiceStall
}

export interface VoiceReply {
  /** The answer it belongs to: a turn, or the part of a turn written after it read what was said. */
  turnId: string
  /** The turn itself, when `turnId` names only a part of it. */
  sourceTurnId?: string
  rowId: string
  /** The full text of this row so far. Rows arrive in conversation order. */
  text: string
  /** The message is written to its end: its words do not change any more (an applet may still be added). Never of a cut reply, or of a bot's draft. */
  final?: true
  kind?: 'text' | 'tool'
  /** For a tool row: what kind of tool, so a wait cue can say what it is doing. */
  toolCategory?: ToolCueCategory
  threadId?: string
  botId?: string
}

/** Thread, bot chat or the pill's Quick chat. Each send uses the surface's normal Send path. */
export interface VoiceTarget {
  /**
   * Resolves on admission, including queueing or steering. Rejects if the message was refused, with its words back in
   * the conversation's composer. From here on, only what is written after the agent read the words is a reply; an answer
   * that was held back for words that are refused is handed on after all.
   */
  send(text: string, options?: VoiceSendOptions): Promise<void>
  /**
   * What was not heard of the replies so far, for the agent to be told with its next turn; never in the transcript.
   * Resolves once its computer has it. An older one does not know the method: the words are then sent without it.
   */
  noteHeard(parts: HeardPart[]): Promise<void>
  onReply(listener: (reply: VoiceReply) => void): () => void
  /** Called once a row handed to `onReply` is final, after its text. A bot chat never says so: its drafts can be replaced. */
  onRowFinal?(listener: (rowId: string) => void): () => void
  /** Called after the last text update, or with an error if a turn failed or could not start. */
  onTurnEnd(listener: (turnId: string, error?: string, attachments?: SpeechAttachments) => void): () => void
  status(): VoiceTargetStatus
  onStatus(listener: () => void): () => void
  /** The conversation it talks in; null while a Quick chat has no thread yet. */
  conversation(): VoiceConversation | null
}
