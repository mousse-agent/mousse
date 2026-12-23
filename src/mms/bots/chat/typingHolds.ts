import { BOT_TYPING_HOLD_MS } from '../../../shared/bots/personal/chat'

/**
 * Whether each bot's owner is typing to it now (`bots.chat.typing`), for the hold on its messages
 * (`BotChatProjection.post`). Kept in memory only: after a restart nobody is typing, and what was held posts.
 */
export class BotTypingHolds {
  private readonly typing = new Map<string, { until: number; timer: { clear(): void } }>()

  constructor(private readonly options: {
    now(): number
    setTimer(fn: () => void, ms: number): { clear(): void }
    /** The hold of `botId` ran out with no message from the owner: what it held posts now. */
    ended(botId: string): void
  }) {}

  /** The owner typed: the bot's messages wait until `BOT_TYPING_HOLD_MS` after this, or until their message lands. */
  signal(botId: string): void {
    this.typing.get(botId)?.timer.clear()
    const until = this.options.now() + BOT_TYPING_HOLD_MS
    const timer = this.options.setTimer(() => {
      // A later signal moved the end: its own timer ends it.
      if (this.typing.get(botId)?.until !== until) return
      this.typing.delete(botId)
      this.options.ended(botId)
    }, BOT_TYPING_HOLD_MS)
    this.typing.set(botId, { until, timer })
  }

  /** Whether the bot's messages wait now: its owner typed less than `BOT_TYPING_HOLD_MS` ago. */
  holds(botId: string): boolean {
    const entry = this.typing.get(botId)
    return entry !== undefined && entry.until > this.options.now()
  }

  /** The owner's message landed: they are no longer typing. */
  stop(botId: string): void {
    this.typing.get(botId)?.timer.clear()
    this.typing.delete(botId)
  }
}
