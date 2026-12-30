import type { BotChatMessage } from '../../../shared/bots/personal/chat'
import { MAX_QUOTE_SOURCES, sentQuotesOf, type SentQuoteSource } from '../../../shared/quoteSources'
import { MAX_BOT_CHAT_ATTACHMENTS, MAX_BOT_CHAT_TEXT, type BotChatAttachment } from '../../../shared/bots/personal/methods'

/**
 * What Retry on a failed chat turn sends again: the owner's words and files of the turn that failed. A file of a bot of
 * another computer is named by its place there (`remote`) and sent from its copy here.
 */
export interface BotRetry {
  text: string
  attachments: Array<BotChatAttachment & { remote?: string }>
  replyTo?: string
  quotes?: SentQuoteSource[]
}

/**
 * What Retry on the bot's failed message `failed` sends again, or null when it offers no Retry: the line has a way out
 * of its own (sign in, open providers, resume, pick a model), it is not a failed turn of the chat (work's failures have
 * no message of the owner's in their turn), or the owner already wrote after it (a Retry then would answer out of
 * order). The owner's messages of that turn are sent again as one, in their order, with their files and the reply the
 * first one made.
 */
export function botRetryOf(messages: readonly BotChatMessage[], failed: BotChatMessage): BotRetry | null {
  if (failed.author !== 'bot' || failed.kind !== 'error' || !failed.error || failed.error.action || !failed.activationId) return null
  if (messages.some((message) => message.author === 'owner' && message.seq > failed.seq)) return null
  const asked = messages.filter((message) => message.author === 'owner' && message.activationId === failed.activationId && message.seq < failed.seq)
  if (!asked.length) return null
  // As much as one message carries: a turn that joined several sends their first words and files, never a refused send.
  const text = asked.map((message) => message.text.trim()).filter(Boolean).join('\n\n').slice(0, MAX_BOT_CHAT_TEXT)
  const attachments = asked.flatMap((message) => message.attachments ?? []).filter((file) => file.path || file.remote).slice(0, MAX_BOT_CHAT_ATTACHMENTS)
    .map(({ name, path, remote }) => ({ name, path, ...(remote ? { remote } : {}) }))
  if (!text && !attachments.length) return null
  const replyTo = asked[0]!.replyTo?.id
  // Each message's quotes are counted on from those of the messages before it. One a length limit cut has other words
  // than its place, or none.
  const sent = sentQuotesOf(text)
  let counted = 0
  const quotes = asked.flatMap((message) => {
    const from = counted
    const said = sentQuotesOf(message.text)
    counted += said.length
    return (message.quotes ?? []).flatMap((source) => (said[source.quote] !== undefined && sent[source.quote + from] === said[source.quote] ? [{ ...source, quote: source.quote + from }] : []))
  }).slice(0, MAX_QUOTE_SOURCES)
  return { text, attachments, ...(replyTo ? { replyTo } : {}), ...(quotes.length ? { quotes } : {}) }
}
