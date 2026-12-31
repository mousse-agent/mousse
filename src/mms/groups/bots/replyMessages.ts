import { groupMessageTooLong, isGroupMessageText } from '../../../shared/groups'

/** A line of its own that ends one message of an answer and starts the next. */
export const NEXT_MESSAGE = '[NEXT MESSAGE]'

export const SEVERAL_MESSAGES = `To send more than one message, put a line with only ${NEXT_MESSAGE} between them. Use it only when separate messages read better than one.`

/** The most messages of one answer. What comes after stays in the last one, so nothing is lost without a word. */
const MOST = 10

/** One message as a Group takes it: cut at a whole character when it is too long. `end` always stays, after the cut. */
export function fitted(message: string, end = ''): string {
  const text = Buffer.from(message.trim(), 'utf8').toString('utf8')
  if (!groupMessageTooLong(text + end)) return text + end
  const cut = new TextDecoder().decode(Buffer.from(text, 'utf8').subarray(0, 16 * 1024 - 8 - Buffer.byteLength(end)), { stream: true })
  return `${cut.trimEnd()}…${end}`
}

/**
 * The messages of a bot's answer, in order. The same answer always gives the same messages, so one kept over a restart
 * goes on under the operations it began with.
 */
export function messagesOf(answer: string): string[] {
  const parts = answer
    .split(/^[ \t]*\[NEXT MESSAGE\][ \t]*\r?$/m)
    .map((part) => part.trim())
    .filter(Boolean)
  const kept = parts.length > MOST ? [...parts.slice(0, MOST - 1), parts.slice(MOST - 1).join('\n\n')] : parts
  return kept.map((part) => fitted(part)).filter(isGroupMessageText)
}
