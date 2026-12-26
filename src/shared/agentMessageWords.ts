import type { AgentMessageBody } from './types'

/**
 * Use the stored agent origin to find the words between the header and closing line. Return the full text when the
 * body bounds are absent or invalid.
 */
export function agentMessageWords(content: string, origin: { kind: string; body?: AgentMessageBody } | null | undefined): string {
  if (origin?.kind !== 'agent') return content
  const { body } = origin
  if (!body || !Number.isSafeInteger(body.head) || !Number.isSafeInteger(body.tail) || body.head < 0 || body.tail < 0) return content
  const end = content.length - body.tail
  return body.head <= end ? content.slice(body.head, end) : content
}

/** Mousse's guidance before a review's question (`forkedReviewPreamble`): no quote follows the phrase, so it is never part of the parent's title. */
const REVIEW_GUIDANCE = /^You are a subagent(?: of ".*")?, started by the user with a copy of that thread's conversation\.[^"\n]*\n\n$/

/**
 * Whether a person wrote these words: the question of a review they started from the app. Its origin is the thread it was
 * forked from, not a sender, so it shows as any message of theirs. A later task an agent gives the same review has no
 * such guidance and stays that agent's. Only for showing it: what a message allows still goes by its origin.
 */
export function isPersonsReviewQuestion(content: string, origin: { kind: string; body?: AgentMessageBody } | null | undefined): boolean {
  return origin?.kind === 'agent' && origin.body !== undefined && REVIEW_GUIDANCE.test(content.slice(0, origin.body.head))
}
