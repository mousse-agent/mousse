import type { Starter } from '../../../shared/access'
import type { NodeId } from '../../../shared/net'
import { BOT_OUTBOX_METHOD, BOT_OUTBOX_OUTCOME_METHOD, type BotOutboxItem, type BotOutboxOutcome } from '../../../shared/bots/personal/botOutbox'
import type { RemoteBotRow } from './RemoteBotRegistry'
import type { BotCarrier } from './BotCarrier'

/** How often bots with messages still waiting are pulled again, when no feed change came meanwhile. */
const RETRY_MS = 2 * 60_000
/** How long a pull or an outcome waits for the bot's computer. */
const CALL_DEADLINE_MS = 15_000
/** The most pulls in a row for one bot in one pass (`more`). */
const MAX_PULLS = 10
/** Coalesces a burst of feed changes into one pass. */
const SETTLE_MS = 300

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** One pulled message, checked for shape before anything here reads it. */
function itemOf(value: unknown): BotOutboxItem | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || (value.kind !== 'reply' && value.kind !== 'tag' && value.kind !== 'thread_reply') || typeof value.text !== 'string' || typeof value.at !== 'string') return undefined
  const from = value.from
  if (!isRecord(from) || typeof from.botId !== 'string' || typeof from.name !== 'string') return undefined
  if (value.kind === 'reply' && (typeof value.replyTo !== 'string' || typeof value.to !== 'string')) return undefined
  if (value.kind === 'thread_reply' && (typeof value.replyTo !== 'string' || typeof value.thread !== 'string')) return undefined
  const { startedFrom } = value
  if (startedFrom !== undefined && !(Array.isArray(startedFrom) && startedFrom.length <= 64 && startedFrom.every((name) => typeof name === 'string'))) return undefined
  const base = { id: value.id, from: { botId: from.botId, name: from.name.slice(0, 120) }, text: value.text, at: value.at, ...(startedFrom ? { startedFrom } : {}) }
  if (value.kind === 'thread_reply') return { ...base, kind: 'thread_reply', replyTo: value.replyTo as string, thread: value.thread as string }
  return {
    ...base, kind: value.kind,
    ...(value.kind === 'reply' ? { replyTo: value.replyTo as string, to: value.to as string } : typeof value.toName === 'string' && value.toName.trim() ? { toName: value.toName.slice(0, 120) } : {}),
    // The owner's message an owner's tag came from, for this computer's mark when it carries it on (`BotCarrier`).
    ...(value.kind === 'tag' && typeof value.messageId === 'string' && value.messageId.length <= 200 ? { messageId: value.messageId } : {})
  }
}

/**
 * Pulls the messages bots of the owner's other computers keep waiting for this one (`botOutbox.ts`): replies to bots
 * here that are not shared with that computer, the owner's tags of bots by name, and answers to threads here that
 * messaged a bot there which can't reach this computer's threads. Each computer's bots feed says how
 * many wait for this one per bot (`BotFeedRow.outbox`); whenever a feed changes, and every few minutes while some
 * still wait, those bots are pulled (`bots.botMessage.outbox`) over the link this computer already reads them through,
 * each message is handed to the bots here (`receive`, which checks it against this computer's own records), and what
 * became of it goes back (`bots.botMessage.outboxOutcome`). A computer away keeps its messages; they come when it is
 * back and its feed arrives. Nothing here is called by that computer.
 */
export class RemoteBotOutbox {
  private readonly running = new Set<string>()
  private settle?: ReturnType<typeof setTimeout>
  private timer?: ReturnType<typeof setInterval>
  private offChange?: () => void
  private closed = false

  constructor(private readonly options: {
    registry: { rows(): RemoteBotRow[]; onChange(listener: () => void): () => void }
    callBot(node: NodeId, method: string, params: Record<string, unknown>, options: { write: boolean; idem?: string; deadlineMs: number }): Promise<unknown>
    /** The devices a message pulled from `node` came from; undefined when one of those it names has no Full here. */
    starterOf(node: NodeId, startedFrom: readonly string[]): Starter | undefined
    /** Hands one pulled message to the bots here (`BotEngine.receiveOutboxItem`); undefined while they are not up. */
    receive(input: { node: string; from: { botId: string; name: string }; item: BotOutboxItem; starter: Starter }): Promise<{ state: BotOutboxOutcome; name?: string }> | undefined
    /**
     * Carries one that no bot here takes on to a bot this computer lists on a third computer (`BotCarrier`): a reply to a
     * route of this computer's, or a tag no bot here has. Undefined: nothing to carry. Throws while that computer is away.
     */
    carrier?: Pick<BotCarrier, 'carry' | 'isRoute' | 'follows'>
    enabled(): boolean
    retryMs?: number
    settleMs?: number
  }) {}

  start(): void {
    this.offChange = this.options.registry.onChange(() => this.poke())
    this.timer = setInterval(() => this.poke(), this.options.retryMs ?? RETRY_MS)
    this.timer.unref?.()
    this.poke()
  }

  close(): void {
    this.closed = true
    this.offChange?.()
    if (this.timer) clearInterval(this.timer)
    if (this.settle) clearTimeout(this.settle)
  }

  private poke(): void {
    if (this.closed || this.settle) return
    this.settle = setTimeout(() => {
      this.settle = undefined
      void this.pass()
    }, this.options.settleMs ?? SETTLE_MS)
    this.settle.unref?.()
  }

  /** One pass: every bot of a computer reached now that keeps messages for this one. Resolves when each is done. */
  async pass(): Promise<void> {
    if (this.closed || !this.options.enabled()) return
    let rows: RemoteBotRow[]
    try {
      rows = this.options.registry.rows()
    } catch {
      return
    }
    await Promise.all(rows.filter((row) => !row.offline && typeof row.outbox === 'number' && row.outbox > 0).map((row) => this.pull(row.node, row.botId)))
  }

  private async pull(node: NodeId, botId: string): Promise<void> {
    const key = `${node}:${botId}`
    if (this.running.has(key)) return
    this.running.add(key)
    try {
      for (let pulls = 0; pulls < MAX_PULLS && !this.closed; pulls += 1) {
        const page = await this.options.callBot(node, BOT_OUTBOX_METHOD, { botId, readsStarters: true }, { write: false, deadlineMs: CALL_DEADLINE_MS })
        const items = isRecord(page) && Array.isArray(page.items) ? page.items.map(itemOf).filter((item): item is BotOutboxItem => !!item) : []
        for (const item of items) {
          // Only the bot pulled from speaks: a message naming another sender is not taken.
          if (item.from.botId !== botId) continue
          const carrier = this.options.carrier
          // An answer to a bot this computer carried a message from goes back the way it came, never to a bot here; and a
          // bot's message to a name follows the owner's tag this computer carried to a bot of that name elsewhere.
          const carried = Boolean(carrier && (item.kind === 'reply' ? carrier.isRoute(item.to) : item.kind === 'tag' && item.toName !== undefined && carrier.follows(node, item.from.botId, item.toName, item.messageId)))
          const starter = this.options.starterOf(node, item.startedFrom ?? [])
          const received = carried || !starter ? undefined : this.options.receive({ node, from: item.from, item, starter })
          if (starter && !received && !carried) return
          let outcome: { state: BotOutboxOutcome; name?: string }
          try {
            outcome = received ? await received : { state: starter ? 'not_here' : 'refused' }
            // No bot here takes it: a bot of a third computer this one lists may (`BotCarrier`).
            if (carrier && starter && (carried || (item.kind === 'tag' && outcome.state === 'not_here'))) outcome = (await carrier.carry({ node, from: item.from, item, starter })) ?? (carried ? { state: 'refused' } : outcome)
          } catch {
            // Not taken now (a full queue, a store that can't be written, the other computer away): it stays waiting
            // there, tried again later.
            continue
          }
          await this.options.callBot(node, BOT_OUTBOX_OUTCOME_METHOD, {
            botId, id: item.id, state: outcome.state, clientRequestId: item.id,
            ...(outcome.state === 'delivered' && outcome.name ? { name: outcome.name.slice(0, 100) } : {})
          }, { write: true, idem: `outbox-outcome:${item.id}`, deadlineMs: CALL_DEADLINE_MS })
        }
        if (!isRecord(page) || page.more !== true) return
      }
    } catch (error) {
      // That computer went away or refused: its messages wait there, and the next feed or pass tries again.
      console.warn('[bots] could not pull messages from a bot of another computer', { node, code: (error as { code?: unknown } | undefined)?.code ?? (error instanceof Error ? error.message : String(error)) })
    } finally {
      this.running.delete(key)
    }
  }
}
