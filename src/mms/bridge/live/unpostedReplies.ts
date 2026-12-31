import type { BotChatMessage, BotSummary } from '../../../shared/bots/personal/chat'
import type { BotReplyEvent } from '../../../shared/bots/personal/methods'

/**
 * What a bot's running turns wrote and have not posted yet, one text for each row of their threads, for a reader that
 * joins meanwhile. A text goes once the message posted from it comes (`BotChatMessage.streamedAs`), and with its turn.
 */
export class UnpostedReplies {
  private readonly rows = new Map<string, { turn: string | undefined; event: BotReplyEvent }>()
  /** The rows posted: a late update of one is no reply being written. */
  private readonly posted = new Set<string>()
  private chatTurn: string | undefined

  /** The bot's row came: the texts of turns it no longer names go. */
  bot({ chat, botMessageChat }: Pick<BotSummary, 'chat' | 'botMessageChat'>): void {
    this.chatTurn = chat && !chat.fromBot ? chat.activationId : undefined
    for (const [row, { turn }] of this.rows) if (turn !== chat?.activationId && turn !== botMessageChat?.activationId) this.rows.delete(row)
  }

  /** A text as far as it is written; false for one posted already. A turn that answers another bot posts only its last. */
  note(event: BotReplyEvent): boolean {
    if (this.posted.has(event.messageId)) return false
    const turn = event.botMessageActivationId ?? this.chatTurn
    if (event.text !== undefined && event.botMessageActivationId) for (const [row, held] of this.rows) if (held.turn === turn) this.rows.delete(row)
    if (event.text) this.rows.set(event.messageId, { turn, event: { ...event, added: false } })
    else this.rows.delete(event.messageId)
    return true
  }

  /** A message came; the text it was posted from, when it was being written here. */
  message({ streamedAs }: Pick<BotChatMessage, 'streamedAs'>): BotReplyEvent | undefined {
    if (!streamedAs) return undefined
    const text = this.rows.get(streamedAs)?.event
    this.posted.add(streamedAs)
    this.rows.delete(streamedAs)
    return text
  }

  /** The owner's message a text answers, as said when it began. */
  answers(messageId: string): string | undefined {
    return this.rows.get(messageId)?.event.answers
  }

  list(): BotReplyEvent[] {
    return [...this.rows.values()].map(({ event }) => event)
  }

  clear(): void {
    this.rows.clear()
  }
}
