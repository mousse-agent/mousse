import { showChatOnly } from '../../shared/chatOnly'
import type { ChatMessage, TurnPhase } from '../../shared/types'

/** The kinds of an assistant message that are its words to the person; the rest are steps, notes and markers. */
const REPLY_KINDS = new Set<ChatMessage['kind']>([undefined, 'message', 'plan_card'])

/** An assistant message the toast shows: words to the person, not a step, a note or a copy from another thread. */
export function isReplyText(message: ChatMessage): boolean {
  return message.role === 'assistant' && !message.hidden && !message.inherited && REPLY_KINDS.has(message.kind) &&
    message.content.trim().length > 0
}

/**
 * The reply to the latest message the pill sent: the reply text of every message that arrived since it was sent, in
 * order. `before` holds the ids the thread had when it was sent, so an older turn's words (or a late update of one)
 * never show as this reply.
 */
export function replyOf(messages: readonly ChatMessage[], before: ReadonlySet<string>): string {
  return messages.filter((message) => !before.has(message.id) && isReplyText(message)).map((message) => showChatOnly(message.content, { live: true }).trim()).filter(Boolean).join('\n\n')
}

const ACTIVE_PHASES = new Set<TurnPhase>(['queued', 'thinking', 'streaming', 'tool_running', 'awaiting_input', 'finalizing'])

/** Whether a turn in this phase is still going. */
export function turnGoing(phase: TurnPhase): boolean {
  return ACTIVE_PHASES.has(phase)
}

/** Puts one message into the list the pill keeps of its thread: a new one at the end, a changed one in its place. */
export function upsertMessage(messages: readonly ChatMessage[], message: ChatMessage): ChatMessage[] {
  const index = messages.findIndex((item) => item.id === message.id)
  if (index < 0) return [...messages, message]
  const next = messages.slice()
  next[index] = message
  return next
}

/** Merges a batch of the thread's messages into the list, in place or at the end. */
export function mergeMessages(messages: readonly ChatMessage[], batch: readonly ChatMessage[]): ChatMessage[] {
  return batch.reduce<ChatMessage[]>((list, message) => upsertMessage(list, message), messages.slice())
}
