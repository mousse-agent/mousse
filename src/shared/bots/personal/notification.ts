import type { BotChatMessage } from './chat'
import { nudgeNotificationText } from './questions'

/** What the bot wants or said in a notification. */
export function botNotificationBody(
  message: Pick<BotChatMessage, 'text' | 'ask' | 'error' | 'question' | 'plainFrom' | 'replyTo' | 'action'>
): string {
  if (message.action) return `Wants to ${message.action.title[0]?.toLowerCase() ?? ''}${message.action.title.slice(1)}`
  if (message.ask) return `Wants to ${message.ask.title}`
  if (message.error) return message.error.text
  // A question: its words and its answers, "Which flat? — Flat A / Flat B". A nudge names the question it reminds of,
  // from the bubble it replies to as that is now: "Still need your answer: Which flat? — Flat A / Flat B".
  if (message.question) {
    const reminds = message.question.nudge && message.replyTo && !message.replyTo.gone && message.replyTo.text.trim() ? nudgeNotificationText(message.replyTo.text) : undefined
    const asked = reminds ?? (message.plainFrom !== undefined ? message.text.slice(0, message.plainFrom) : message.text).replace(/\s+/g, ' ').trim()
    const answers = message.question.choices.map((choice) => choice.label).join(' / ')
    const body = answers ? `${asked} — ${answers}` : asked
    return body.length > 140 ? `${body.slice(0, 139)}…` : body || 'New message'
  }
  const line = message.text
    .split('\n')
    .map((part) => part.replace(/[*_`#>[\]]/g, '').replace(/^\s*(?:[-+]|\d+\.)\s+/, '').trim())
    .find(Boolean)
  if (!line) return 'New message'
  return line.length > 140 ? `${line.slice(0, 139)}…` : line
}
