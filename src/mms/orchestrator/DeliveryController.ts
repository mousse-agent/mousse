import { randomUUID } from 'node:crypto'
import type { ChatImageAttachment, QueuedMessage, SteerToolRef, SteerWaitReason, SteerWaitState } from '../../shared/types'
import type { DeliveryBatch, DeliveryMessage, DeliveryTrigger, OwnedDelivery, ProviderCapabilities, TurnDelivery, TurnDeliveryPort } from '../harness/adapter'
import type { BotTurnSteer } from '../bots/activation/dispatcher'
import type { MessageQueue, SteerRow } from '../run/MessageQueue'
import { withSpokenSteerPreamble } from '../run/spokenReply'
import type { SpokenOn } from '../run/voiceAsk'

/**
 * One live turn's delivery of queued messages (steers, agent notes, notices): the single path between the thread's
 * queue (`queue_messages`) and the provider. It decides, from what the turn does now, whether its steer rows may be
 * offered to the adapter, claims them under one dispatch token per batch, offers them (`TurnDelivery.offer`), and
 * records each ownership change the adapter reports by that token.
 *
 * It is woken only by events: a commit that changed the thread's queue (`MessageQueue.onChange`), a bot turn's steer
 * changing (`BotTurnSteer.onChange`), a question asked or answered in the thread (`subscribe`), and what the turn
 * reports (`wake`: tools, approvals, compaction, boundaries).
 * There is no timer. What waits, and why, is published as `SteerWaitState` (`publish`).
 *
 * Safety rules:
 * - While the turn waits for a person's answer (an approval, a question) or compacts its context, nothing goes in and
 *   nothing is interrupted.
 * - A person's message goes in at once whenever stopping what runs is cheap: the model only thinks or writes, or every
 *   running call only reads or only waits (`SteerToolRef.safeToStop`, `stopCost`). With nothing running, a provider
 *   that takes it mid-turn at once does (`native` folds or cuts it in, `cut_on_announce` is Mousse's own cut); otherwise
 *   (a `turn_end` provider, a provider that refused mid-turn steers for now, a call that reads or waits running) it goes
 *   by Send now's own path (`interrupt`, the click's offer), with no click. While a call that acts runs (a
 *   command, an edit, a change through MCP, a subagent starting), it waits for that call only, and Send now is
 *   offered: `native` hands it to the provider at once (the provider takes it after the call), `cut_on_announce` and
 *   `turn_end` offer it once the call ends, by the same cheap rule. An automatic interrupt the provider refuses is not
 *   tried again until what runs or what waits changes.
 * - An agent's note or a notice follows `agentNoticeDelivery`: `native_background` at once, `tool_boundary` once no
 *   foreground tool runs. A `turn_end` provider takes nothing mid-turn.
 * - One offer at a time: the next waits until the adapter reported the last one's token. Messages the provider owns
 *   stay `provider_owned` meanwhile and travel with the next offer (`DeliveryBatch.owned`).
 */

export interface DeliveryControllerOptions {
  runId: string
  threadId: string
  caps: Pick<ProviderCapabilities, 'humanSteerMode' | 'agentNoticeDelivery' | 'interrupt'>
  queue: MessageQueue
  /** The turn's own foreground calls now (a nested subagent's calls and calls a person is asked about left out). */
  foreground(): SteerToolRef[]
  /** The turn waits for a person's answer: a provider's approval or question, or Mousse's own (`question_ask`). */
  asking(): boolean
  /**
   * Whether a queued steer row may join this turn at all (its mode limit allows the run's, it is not an answer the
   * thread refuses as a steer). A row refused here is handed back to the orchestrator (`refuse`).
   */
  admits?(item: QueuedMessage): boolean
  /** A row is about to go to the provider: the run comes from where the row does too from now on (`RunStore.takeIn`). */
  taking(item: QueuedMessage): void
  /** Rows `admits` refused: the orchestrator makes them ordinary queued messages. */
  refuse?(items: QueuedMessage[]): void
  /** Whether a row counts as a person's message (a person, an owner's bot note, a person's answer to a question). */
  isPerson?(item: QueuedMessage): boolean
  /** The bot turn's own notes, an in-process source next to the queue. */
  bot?: BotTurnSteer
  /**
   * Other events that change what the turn waits for (a question asked or answered in the thread): calls `wake` on
   * each, and returns the unsubscribe.
   */
  subscribe?(wake: () => void): () => void
  /**
   * The provider read these messages under `token`: write them into the transcript, once (`markConsumed`, then the
   * thread's data, then `finishConsumed`). Bot notes are accepted by the controller itself.
   */
  consume(items: QueuedMessage[], token: string): void
  /** What the person's message takes along into the turn (a subagent's takeaway, what they did not hear of a spoken reply), claimed under the batch's token. */
  extras?: DeliveryExtras
  /** What waits now, and why (undefined once nothing waits), and the messages the provider works on but has not answered yet. */
  publish(state: SteerWaitState | undefined, taken: string[]): void
  now?: () => number
  /** A new batch's token (a random UUID by default). */
  newToken?: () => string
}

export interface DeliveryExtras {
  /**
   * Claims what waits under `token` and returns the text that goes before the message; empty when nothing waits.
   * `typed`: a message a person typed in the thread is in the batch, not only a bot's notes.
   */
  claim(token: string, typed: boolean): string
  /** The provider read the batch: what `token` claimed is delivered. Called before its messages are written. */
  delivered(token: string): void
  /** The batch was not read, or nobody knows: what `token` claimed waits for the person's next message again. */
  release(token: string): void
}

interface Pending {
  token: string
  trigger: DeliveryTrigger
  rows: QueuedMessage[]
  bot: Array<{ token: string; text: string; spoken?: SpokenOn }>
  /** It carries something `DeliveryExtras` claimed under its token. */
  extras?: true
  /** The adapter reported this token (or the offer failed): the dispatch lock is released. */
  settled: boolean
  /** Reported read (`consumed`) or owned (`providerOwned`): an `atBoundary` that offered it gets true. */
  accepted?: boolean
  /** Owned, but the provider takes it only at its turn's end (`providerOwned` `until: 'turn_end'`): it still waits. */
  untilTurnEnd?: true
  /** The provider works on it now (`taken`): not read yet, and no longer waiting. */
  taken?: true
  /** What ran and which messages it carried when it was offered (`autoKey`): a refusal is answered by no automatic interrupt for that. */
  attempt: string
  /** An automatic interrupt (`interruptsNow`), not a person's click: it must not stop the turn's background work. */
  automatic?: true
  /** A Send now: what it was clicked to stop (`stopKey`). A stop decided later goes ahead only while it holds. */
  stops?: string
  done: Promise<void>
  resolve: () => void
}

const BOT_PREFIX = 'bot:'

export class DeliveryController implements TurnDeliveryPort {
  private delivery: TurnDelivery | undefined
  private closed = false
  private compacting = false
  private writing = false
  /** The provider refused a mid-turn offer for good: nothing more goes in mid-turn until its turn ends. */
  private midTurnClosed = false
  /** What runs and what waits when a person's steer last went in by an automatic interrupt (`interruptsNow`). */
  private autoTried: string | undefined
  /** The offer whose token the adapter has not reported yet (the dispatch lock). */
  private inflight: Pending | undefined
  /** Every token of this turn not yet read, refused or settled for good (provider-owned ones included). */
  private readonly batches = new Map<string, Pending>()
  private state: SteerWaitState | undefined
  private takenIds: string[] = []
  private waitKey = ''
  private waitRev = 0
  private evaluating = false
  private offered = false
  private again = false
  private readonly unsubscribe: Array<() => void> = []
  private readonly now: () => number

  constructor(private readonly options: DeliveryControllerOptions) {
    this.now = options.now ?? Date.now
    this.unsubscribe.push(options.queue.onChange((threadId) => {
      if (threadId === options.threadId) this.wake()
    }))
    const botChange = options.bot?.onChange?.(() => this.wake())
    if (botChange) this.unsubscribe.push(botChange)
    const other = options.subscribe?.(() => this.wake())
    if (other) this.unsubscribe.push(other)
  }

  get runId(): string {
    return this.options.runId
  }

  /** Something was offered to the provider in this turn: a retry of its request is no longer a clean one. */
  get anyOffered(): boolean {
    return this.offered
  }

  /** What waits now (the last state published). */
  get waitState(): SteerWaitState | undefined {
    return this.state
  }

  // ---- TurnDeliveryPort (the adapter's side) ----

  register(delivery: TurnDelivery): () => void {
    this.delivery = delivery
    this.options.bot?.attached()
    this.wake()
    return () => {
      if (this.delivery === delivery) this.delivery = undefined
    }
  }

  writingReply(writing: boolean): void {
    if (this.writing === writing) return
    this.writing = writing
    if (!writing) this.wake()
  }

  async atBoundary(): Promise<boolean> {
    this.writing = false
    // The provider's next turn may take what a refusal kept for its end.
    this.midTurnClosed = false
    this.autoTried = undefined
    if (this.closed) return false
    // An offer on its way is answered first: the boundary takes whatever it leaves.
    while (this.inflight && !this.closed) await this.inflight.done
    if (this.closed || !this.delivery) return false
    // A boundary does not answer a person's pending request, nor go in while the context compacts.
    if (!this.allows('boundary', false)) {
      this.wake()
      return false
    }
    const pending = this.claimAndOffer('boundary')
    if (!pending) {
      this.wake()
      return false
    }
    await pending.done
    this.wake()
    return pending.accepted === true
  }

  providerOwned(token: string, opts?: { until?: 'turn_end' }): void {
    const pending = this.batches.get(token)
    if (!pending) return
    for (const item of pending.rows) this.options.queue.markProviderOwned(item.id, token)
    pending.accepted = true
    if (opts?.until === 'turn_end') pending.untilTurnEnd = true
    else delete pending.untilTurnEnd
    this.settle(pending)
  }

  taken(token: string): void {
    const pending = this.batches.get(token)
    if (!pending || pending.taken) return
    pending.taken = true
    this.wake()
  }

  consumed(token: string): void {
    const pending = this.batches.get(token)
    if (!pending) return
    this.batches.delete(token)
    this.settleExtras(pending, 'delivered')
    if (pending.rows.length) {
      try {
        this.options.consume(pending.rows, token)
      } catch (error) {
        console.warn('a delivered message could not be written to its thread; it stays consumed and is written at the next start', {
          threadId: this.options.threadId,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
    for (const note of pending.bot) this.options.bot?.accepted(note.token)
    pending.accepted = true
    this.settle(pending)
  }

  rejected(token: string, opts?: { until?: 'turn_end' }): void {
    const pending = this.batches.get(token)
    if (!pending) return
    this.batches.delete(token)
    // A refusal while the offer could still go ahead is the provider's own: re-offering it would be refused again.
    if (opts?.until === 'turn_end' || (pending.trigger === 'mid_turn' && this.allows('mid_turn', this.personIn(pending)))) this.midTurnClosed = true
    this.settleExtras(pending, 'release')
    for (const item of pending.rows) this.options.queue.requeue(item.id, token)
    // Refused as things stood when it was offered: no automatic interrupt for that (a refusal as the turn ends must not
    // be answered by an interrupt of what is left of it). What runs may have changed since; then one is tried.
    if (pending.rows.length) this.autoTried = pending.attempt
    for (const note of pending.bot) this.options.bot?.handedBack(note.token)
    this.settle(pending)
  }

  uncertain(token: string): void {
    const pending = this.batches.get(token)
    if (!pending) return
    this.batches.delete(token)
    this.settleExtras(pending, 'release')
    // A hidden message is queued again (`markUncertain`): as after a refusal, this provider turn is not offered it over
    // and over.
    if (pending.rows.some((item) => item.internal)) {
      this.midTurnClosed = true
      this.autoTried = pending.attempt
    }
    for (const item of pending.rows) this.options.queue.markUncertain(item.id, token)
    // A bot note is the bot's own: it waits for its dispatch's end there, never twice in this turn.
    for (const note of pending.bot) this.options.bot?.handedBack(note.token)
    this.settle(pending)
  }

  held(token: string): void {
    const pending = this.batches.get(token)
    if (!pending) return
    this.batches.delete(token)
    this.settleExtras(pending, 'release')
    for (const item of pending.rows) this.options.queue.hold(item.id, token)
    for (const note of pending.bot) this.options.bot?.handedBack(note.token)
    this.settle(pending)
  }

  // ---- The orchestrator's side ----

  /** The provider compacts the turn's context (`true`) or finished: nothing goes in meanwhile. */
  setCompacting(active: boolean): void {
    if (this.compacting === active) return
    this.compacting = active
    this.wake()
  }

  /**
   * Send now (a person's click, `queue.interrupt`): checked synchronously against the wait it was shown for.
   * Stale (another wait since, nothing interruptible, an offer on its way, the turn over): nothing happens.
   */
  interrupt(waitRev: number): { ok: true } | { ok: false; reason: 'stale' | 'not_interruptible' } {
    if (this.closed || !this.delivery) return { ok: false, reason: 'stale' }
    this.evaluate()
    const state = this.state
    if (!state || state.waitRev !== waitRev || this.inflight) return { ok: false, reason: 'stale' }
    if (!state.reason.interruptible) return { ok: false, reason: 'not_interruptible' }
    const pending = this.claimAndOffer('interrupt')
    if (!pending) return { ok: false, reason: 'stale' }
    return { ok: true }
  }

  /** The provider takes no more steers in this turn: what is queued for it goes in only once the turn is over. */
  get refusesSteers(): boolean {
    return this.midTurnClosed
  }

  /** Something the turn does changed (a tool, a question, output): what waits is decided again. */
  wake(): void {
    if (this.closed) return
    if (this.evaluating) {
      this.again = true
      return
    }
    this.evaluating = true
    try {
      do {
        this.again = false
        this.evaluate()
      } while (this.again && !this.closed)
    } finally {
      this.evaluating = false
    }
  }

  /**
   * The turn is over (ended, stopped or failed). A batch the adapter never settled is uncertain: whether the provider
   * read it cannot be known. Rows still `queued` for the run are left for the orchestrator (a follow-up turn, or the
   * Stop's hold). Idempotent.
   */
  close(): void {
    if (this.closed) return
    this.closed = true
    for (const off of this.unsubscribe.splice(0)) off()
    for (const token of [...this.batches.keys()]) this.uncertain(token)
    this.delivery = undefined
    this.publishState(undefined)
  }

  // ---- Deciding ----

  private evaluate(): void {
    if (this.closed) return
    const rows = this.rows()
    const queued = rows.filter((row) => row.state === 'queued').map((row) => row.item)
    // A person's messages the provider holds only until its turn ends wait as queued ones do.
    const held = rows.filter((row) => row.state === 'provider_owned' && this.heldToTurnEnd(row.item.id)).map((row) => row.item)
    if (!this.inflight && this.delivery && (queued.length || held.length || this.botWaits())) {
      const person = queued.some((item) => this.isPerson(item))
      if (this.interruptsNow(queued, held)) this.claimAndOffer('interrupt', true)
      else if (queued.length || this.botWaits()) {
        if (this.allows('mid_turn', person)) this.claimAndOffer('mid_turn')
      }
    }
    this.publishState(this.computeState())
  }

  /**
   * A person's message the provider holds is about to be read: an interrupt or a boundary sent it in, or, with nothing
   * running (`running` false), the provider takes it at its next step. Not one it holds for its turn's end.
   */
  private goingIn(item: QueuedMessage, running: boolean): boolean {
    if (!this.options.caps.interrupt || !this.isPerson(item)) return false
    for (const pending of this.batches.values()) {
      if (!pending.rows.some((row) => row.id === item.id)) continue
      if (pending.untilTurnEnd) return false
      return pending.trigger !== 'mid_turn' || !running
    }
    return !running
  }

  /** The batch holding message `id` is owned by the provider only until its turn ends. */
  private heldToTurnEnd(id: string): boolean {
    for (const pending of this.batches.values()) if (pending.untilTurnEnd && pending.rows.some((item) => item.id === id)) return true
    return false
  }

  /**
   * The messages the provider works on now. None while it compacts, a person is asked or a call runs: it has not got to
   * them yet, and they wait for that like any other.
   */
  private takenNow(): Set<string> {
    if (this.closed || this.compacting || this.options.asking() || this.options.foreground().length) return new Set()
    return new Set([...this.batches.values()].flatMap((pending) => (pending.taken ? pending.rows.map((item) => item.id) : [])))
  }

  /** A message a person typed: only that may interrupt the turn by itself (a bot's note or a notice never does). */
  private typedByPerson(item: QueuedMessage): boolean {
    return !item.origin && !item.inboxIds?.length && this.isPerson(item)
  }

  /**
   * Whether a person's queued steer goes in now by Send now's own path, with no click: stopping what runs is
   * cheap (nothing runs, or every call only reads or only waits), the provider can be interrupted, and nobody is asked
   * and nothing compacts. With nothing running, a provider that takes a steer mid-turn at once takes it from its
   * mid-turn offer instead: `native` folds or cuts it in itself, unless it refused mid-turn steers for now;
   * `cut_on_announce` is Mousse's own cut, and its refusal means the provider's step ends a moment later and takes it
   * there. Tried once for what runs and what waits now: neither a refused interrupt nor a refused offer of the same
   * messages is answered by one until what runs or what waits changes.
   */
  private interruptsNow(queued: QueuedMessage[], held: QueuedMessage[]): boolean {
    const caps = this.options.caps
    const typed = queued.some((item) => this.typedByPerson(item))
    const typedHeld = held.some((item) => this.typedByPerson(item))
    if (!typed && !typedHeld) return false
    if (!caps.interrupt || !this.allows('interrupt', true)) return false
    const calls = this.options.foreground()
    if (calls.some((call) => !call.safeToStop)) return false
    // The provider takes what is queued mid-turn by itself: a `native` one at once while the model writes, and after a
    // call that only reads or waits on its own (an interrupt there would also stop the turn's background agents);
    // Mousse's own cut on a `cut_on_announce` one while nothing runs. Not what the provider holds for its turn's end.
    if (!typedHeld) {
      if (caps.humanSteerMode === 'native' && !this.midTurnClosed) return false
      if (caps.humanSteerMode === 'cut_on_announce' && calls.length === 0) return false
    }
    const key = this.autoKey([...queued, ...held])
    if (key === this.autoTried) return false
    this.autoTried = key
    return true
  }

  /** What runs and what waits: an automatic interrupt is tried once for each. */
  private autoKey(items: QueuedMessage[]): string {
    return JSON.stringify([this.stopKey(), items.map((item) => item.id).sort()])
  }

  /** The thread's steer rows bound to this run, minus those it may not take (handed to the orchestrator). */
  private rows(): SteerRow[] {
    const all = this.options.queue.steersOf(this.options.threadId, this.options.runId)
    const admits = this.options.admits
    if (!admits) return all
    const refused = all.filter((row) => row.state === 'queued' && !admits(row.item)).map((row) => row.item)
    if (refused.length) {
      this.options.refuse?.(refused)
      const ids = new Set(refused.map((item) => item.id))
      return all.filter((row) => !ids.has(row.item.id))
    }
    return all
  }

  private botWaits(): boolean {
    try {
      return Boolean(this.options.bot?.peek()?.trim())
    } catch {
      return false
    }
  }

  private isPerson(item: QueuedMessage): boolean {
    if (this.options.isPerson) return this.options.isPerson(item)
    return !item.origin || (item.origin.kind === 'agent' && item.origin.asOwner === true)
  }

  private personIn(pending: Pending): boolean {
    return pending.rows.some((item) => this.isPerson(item))
  }

  /** Whether an offer with `trigger` may go ahead now, for a batch with (`person`) or without a person's message. */
  private allows(trigger: DeliveryTrigger, person: boolean): boolean {
    if (this.closed) return false
    if (this.options.asking() || this.compacting) return false
    if (trigger === 'boundary' || trigger === 'interrupt') return true
    const caps = this.options.caps
    if (this.writing || this.midTurnClosed || caps.humanSteerMode === 'turn_end') return false
    if (person) return caps.humanSteerMode === 'native' || this.options.foreground().length === 0
    return caps.agentNoticeDelivery === 'native_background' || this.options.foreground().length === 0
  }

  /** Claims the queued rows (and the bot's note) under one token and offers them. Undefined when nothing was claimed. */
  private claimAndOffer(trigger: DeliveryTrigger, automatic = false): Pending | undefined {
    const delivery = this.delivery
    if (!delivery || this.inflight || this.closed) return undefined
    const owned = this.ownedNow()
    const current = this.rows()
    const queued = current.filter((row) => row.state === 'queued')
    const attempt = this.autoKey(current.filter((row) => row.state === 'queued' || (row.state === 'provider_owned' && this.heldToTurnEnd(row.item.id))).map((row) => row.item))
    if (!queued.length && !this.botWaits() && !(trigger === 'interrupt' && owned.length)) return undefined
    const token = this.options.newToken?.() ?? randomUUID()
    let resolve!: () => void
    const done = new Promise<void>((r) => (resolve = r))
    const pending: Pending = { token, trigger, rows: [], bot: [], settled: false, done, resolve, attempt, ...(trigger === 'interrupt' ? { stops: this.stopKey() } : {}), ...(automatic ? { automatic: true as const } : {}) }
    // Before anything is claimed or read: when it fails, nothing goes in.
    for (const row of queued) this.options.taking(row.item)
    // Held from the first claim: a wake that a claim's own commit causes offers nothing beside it.
    this.inflight = pending
    for (const row of queued) {
      if (this.options.queue.dispatch(row.item.id, token)) pending.rows.push(row.item)
    }
    try {
      const taken = this.options.bot?.take()
      if (taken?.text.trim()) pending.bot.push(taken)
    } catch (error) {
      console.warn('a bot turn note could not be taken', { threadId: this.options.threadId, error: error instanceof Error ? error.message : String(error) })
    }
    const { rows, bot } = pending
    if (!rows.length && !bot.length && !(trigger === 'interrupt' && owned.length)) {
      this.inflight = undefined
      return undefined
    }
    this.batches.set(token, pending)
    this.offered = true
    const messages: DeliveryMessage[] = [
      ...rows.map((item) => toMessage(item, this.isPerson(item))),
      ...bot.map((note) => ({ messageId: BOT_PREFIX + note.token, text: note.text.trim(), person: false }))
    ]
    const spoken = rows.some((item) => item.spoken) || bot.some((note) => note.spoken)
    const words = messages.map((message) => message.text).join('\n').trim()
    const extras = this.claimExtras(pending)
    const joined = extras ? `${extras}\n\n${words}` : words
    const batch: DeliveryBatch = {
      token,
      messages,
      text: spoken ? withSpokenSteerPreamble(joined) : joined,
      images: messages.flatMap((message) => message.images ?? []),
      person: messages.some((message) => message.person),
      owned,
      ...(automatic ? { automatic: true as const } : {}),
      canProceed: () => this.canProceed(pending)
    }
    try {
      const result = delivery.offer(batch, trigger)
      if (result && typeof (result as Promise<void>).then === 'function') {
        ;(result as Promise<void>).catch((error) => this.offerFailed(pending, error))
      }
    } catch (error) {
      this.offerFailed(pending, error)
    }
    return pending
  }

  /** What a person's own message in `pending` takes along. A failure costs only that: the message goes without it. */
  private claimExtras(pending: Pending): string {
    const extras = this.options.extras
    const typed = pending.rows.some((item) => this.typedByPerson(item))
    if (!extras || (!typed && !pending.bot.length)) return ''
    try {
      const text = extras.claim(pending.token, typed)
      if (text) pending.extras = true
      return text
    } catch (error) {
      console.warn('what waits for the next message could not go with a steer', { threadId: this.options.threadId, error: error instanceof Error ? error.message : String(error) })
      return ''
    }
  }

  private settleExtras(pending: Pending, as: 'delivered' | 'release'): void {
    if (!pending.extras) return
    delete pending.extras
    try {
      this.options.extras?.[as](pending.token)
    } catch (error) {
      console.warn('what went with a steer could not be settled; the next start frees it', { threadId: this.options.threadId, error: error instanceof Error ? error.message : String(error) })
    }
  }

  private offerFailed(pending: Pending, error: unknown): void {
    if (pending.settled) return
    console.warn('an offer of queued messages failed; they are queued again', { threadId: this.options.threadId, error: error instanceof Error ? error.message : String(error) })
    this.rejected(pending.token)
  }

  /** Batches the provider owns and has not read, oldest first. */
  private ownedNow(): OwnedDelivery[] {
    const out: OwnedDelivery[] = []
    for (const pending of this.batches.values()) {
      if (!pending.settled || pending.accepted !== true) continue
      out.push({ token: pending.token, messages: [...pending.rows.map((item) => toMessage(item, this.isPerson(item))), ...pending.bot.map((note) => ({ messageId: BOT_PREFIX + note.token, text: note.text.trim(), person: false }))] })
    }
    return out
  }

  private canProceed(pending: Pending): boolean {
    if (this.closed || !this.batches.has(pending.token)) return false
    for (const item of pending.rows) {
      const row = this.options.queue.ownership(item.id)
      if (!row || row.dispatchToken !== pending.token || (row.state !== 'dispatched' && row.state !== 'provider_owned')) return false
    }
    if (!this.allows(pending.trigger, this.personIn(pending))) return false
    // Send now stops what ran when it was clicked: a tool that ended or started since makes a later stop wrong.
    return pending.stops === undefined || pending.stops === this.stopKey()
  }

  /** What an interrupt would stop now: the turn's foreground calls, by id. */
  private stopKey(): string {
    return JSON.stringify(this.options.foreground().map((call) => call.callId).sort())
  }

  /** The adapter reported `pending` (or its offer failed): the lock is released and the next offer may go. */
  private settle(pending: Pending): void {
    if (!pending.settled) {
      pending.settled = true
      if (this.inflight === pending) this.inflight = undefined
      pending.resolve()
    }
    this.wake()
  }

  private computeState(): SteerWaitState | undefined {
    const taken = this.takenNow()
    const unread = this.rows().filter((row) => (row.state === 'queued' || row.state === 'dispatched' || row.state === 'provider_owned') && !taken.has(row.item.id))
    if (!unread.length) return undefined
    const person = unread.some((row) => this.isPerson(row.item))
    // While an offer is on its way nothing can be interrupted for it: the click would be refused as stale.
    const cuts = person && this.options.caps.interrupt
    const interruptible = cuts && !this.inflight
    let reason: SteerWaitReason
    if (this.options.asking()) reason = { kind: 'approval', interruptible: false }
    else if (this.compacting) reason = { kind: 'compaction', interruptible: false }
    else {
      const calls = this.options.foreground()
      const acting = calls.filter((call) => !call.safeToStop)
      if (acting.length) reason = { kind: 'tool', calls: acting, interruptible }
      // Each message is on its way: an offer not answered yet; or, with nothing running, a person's message the provider
      // holds, which an interrupt sent in or which it takes at its next step now that the call it waited for ended. It is
      // about to be read, not waiting. One it holds for its turn's end still waits, and so does one held behind a call
      // that only reads or waits (the provider takes it when that call ends).
      else if (unread.every((row) => row.state === 'dispatched')) return undefined
      else if (unread.every((row) => row.state === 'dispatched' || (row.state === 'provider_owned' && this.goingIn(row.item, calls.length > 0)))) return undefined
      else if (calls.length) reason = { kind: 'tool', calls, interruptible }
      else reason = { kind: 'turn_end', interruptible }
    }
    const messageIds = unread.map((row) => row.item.id)
    const calls = reason.kind === 'tool' ? reason.calls.map((call) => call.callId).sort() : []
    const key = JSON.stringify([reason.kind, messageIds, calls])
    // The wait goes on while its reason or messages change: it began when the first of them started waiting.
    const since = this.state?.since ?? new Date(this.now()).toISOString()
    if (key !== this.waitKey) {
      this.waitKey = key
      this.waitRev++
    }
    const offered = cuts && this.inflight && (reason.kind === 'tool' || reason.kind === 'turn_end')
    return { runId: this.options.runId, waitRev: this.waitRev, messageIds, reason, ...(offered ? { offered: true as const } : {}), since }
  }

  private publishState(state: SteerWaitState | undefined): void {
    if (!state) this.waitKey = ''
    const taken = [...this.takenNow()]
    if (JSON.stringify([state, taken]) === JSON.stringify([this.state, this.takenIds])) return
    this.state = state
    this.takenIds = taken
    try {
      this.options.publish(state, taken)
    } catch (error) {
      console.warn('what a steer waits for could not be shown', { threadId: this.options.threadId, error: error instanceof Error ? error.message : String(error) })
    }
  }
}

function toMessage(item: QueuedMessage, person: boolean): DeliveryMessage {
  return { messageId: item.id, text: item.content.trim(), ...(item.images?.length ? { images: item.images as ChatImageAttachment[] } : {}), person }
}

/** The delivery of a turn nothing is ever steered into (a one-shot run): it offers nothing and holds no token. */
export function noDelivery(): TurnDeliveryPort {
  return {
    register: () => () => {},
    atBoundary: async () => false,
    providerOwned: () => {},
    taken: () => {},
    consumed: () => {},
    rejected: () => {},
    uncertain: () => {},
    held: () => {}
  }
}
