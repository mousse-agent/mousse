import type { ChatMessage } from '../../shared/types'

/**
 * The copy of a sent message this window shows until the saved one arrives (an `optimistic:` id). `taken`: the service
 * has accepted the message, so it no longer looks pending, though it is saved only once its turn is set up.
 */
export type SentCopy = ChatMessage & { taken?: true }

export const isTakenCopy = (message: ChatMessage): boolean => (message as SentCopy).taken === true

/** `messages` with copy `id` marked taken; the same array when it is not there (its saved message took its place) or is marked. */
export function withTakenCopy<T extends readonly ChatMessage[]>(messages: T, id: string): T | ChatMessage[] {
  const index = messages.findIndex((message) => message.id === id)
  if (index < 0 || isTakenCopy(messages[index]!)) return messages
  const next = messages.slice()
  next[index] = { ...messages[index]!, taken: true } as SentCopy
  return next
}
