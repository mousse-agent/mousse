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
