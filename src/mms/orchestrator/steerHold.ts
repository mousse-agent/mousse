import type { HarnessCaps } from '../../shared/harness/types'
import type { HeldSteer } from '../../shared/types'
import { STEER_HOLD_LIMIT_MS, STEER_SETTLE_MS, steerDelivery, type SteerDelivery } from '../run/CommandPolicy'
import { steerCallLabel, type ForegroundTool } from '../run/transcript/TranscriptAssembler'

/**
 * One turn's steer hold (docs/design/steer-and-interruptions.md §2.2, §2.3, §2.9): what the turn is doing that decides
 * whether a pending steer cuts in now or waits for a foreground tool, the release window after a tool on a `start`
 * provider, the hold generation a Send now click names, and the forces Send now asked for. It takes nothing and saves
 * nothing: the orchestrator reads it on every peek and drain, and the adapter checks `mayCut` right before its cut.
 */

/** A pending steer's facts as the decision needs them. */
export interface PendingSteerFacts {
  /** A person's message is among them: it must reach the model now or once the tool ends. */
  person: boolean
  /** Identity of each pending entry (its queue item id, or one given to an entry with none). */
  keys: string[]
  /** The queue items among them, for `HeldSteer.itemIds`. */
  itemIds: string[]
}

/** A Send now request the hold has not consumed yet. */
export interface SteerForce {
  holdGeneration: number
  requestId: string
  /** The held items the click named; every one must still be held. Empty: an owner-process click about entries with no item. */
  itemIds: string[]
  /**
   * False while the request is not recorded yet (this process's click, before its command committed): it is kept and
   * never applied, so a command is never stopped without a receipt, a journal entry and its audit event.
   */
  ready?: boolean
}

export interface SteerHoldOptions {
  caps: Pick<HarnessCaps, 'steer' | 'steerBoundary'>
  /** `runs.steerRelease[instance] === 'strict'`. */
  strict: boolean
  /** The turn's foreground tools now, leaving out the calls a person is asked about. */
  foreground: (waitingOnPerson: ReadonlySet<string>) => ForegroundTool[]
  /** The turn's open calls a cut would end (its foreground tools and its waits), leaving out those a person is asked about. */
  openCalls?: (waitingOnPerson: ReadonlySet<string>) => ForegroundTool[]
  /** How the note names a call of the turn, open or ended (`TranscriptAssembler.callLabel`). */
  callLabel?: (callId: string) => string | undefined
  /**
   * One of the turn's own (root) calls asks the person a question no call reported (`awaiting`): Mousse asks it for
   * its own tools (`question_ask`, a quick action's or a relayed tool's approval). Like a reported one, it means the turn
   * waits for a person, so a steer waits for their answer. A subagent's question never counts.
   */
  asking?: () => boolean
  /** The release window after the last foreground tool (`start` providers). */
  settleMs?: number
  /**
   * How long a compaction holds a steer at most: past it, one whose end was never reported holds nothing. Unset: until
   * its end (a bot's turn sets it, so a note never waits for the whole dispatch).
   */
  compactionLimitMs?: number
  /** How long a steer waits for the turn's calls at most (`STEER_HOLD_LIMIT_MS`); past it, it goes in as Send now would. */
  holdLimitMs?: number
  /** Replaces `waitsForOutput(caps)` (tests of the hold's other rules turn it off). */
  waitsForOutput?: boolean
  now?: () => number
}

export interface SteerDecision {
  delivery: SteerDelivery
  /** The hold a click was shown for: set while the decision is `hold`, and for a forced cut. */
  holdGeneration?: number
  forced: boolean
  /** Why a forced cut stops the turn's calls: the person's Send now, or the hold's limit. */
  forcedBy?: 'send_now' | 'limit'
  /** Held only because the model has written nothing yet (no call runs): not shown as waiting. */
  quietOnly?: true
  tools: ForegroundTool[]
}

const sameSet = (a: ReadonlySet<string>, b: readonly string[]): boolean => a.size === b.length && b.every((key) => a.has(key))

export class SteerHold {
  private readonly waitingOnPerson = new Set<string>()
  /** When a tool event of the turn last arrived; undefined until the first. */
  private lastToolEventAt: number | undefined
  /** A model response began after the last tool event, and wrote: the release window is closed. */
  private responseSinceTool = false
  private outputSinceTool = false
  /**
   * The model has written nothing since the turn (or the provider's turn) began or since the last tool event: its next
   * output may be a call the provider has not reported yet, so a cut now could cancel it. A steer waits for its first
   * words (or a call, which it then waits for).
   */
  private quietNow = true
  private atBoundary = false
  /** The provider compacts its context: a steer waits for it, and never stops it (§3.1). */
  private compactingNow = false
  /** When the compaction started (`compactionLimitMs`). */
  private compactingSince: number | undefined
  /** Only ever rises within a run (§0). */
  private generation = 0
  /** When a decision last found the turn waiting for a person: the hold's limit counts from then, not from before. */
  private askedAt: number | undefined
  private heldKeys: Set<string> | undefined
  private heldSince: string | undefined
  /** The hold a drain took, so a hand-back of the same steers resumes it in the same generation. */
  private released: { keys: Set<string>; generation: number } | undefined
  /**
   * When each steer of this turn first waited, by its key: the hold's limit counts from the earliest steer held, whatever
   * drains, hand-backs and other steers came between. A steer that went in never comes back, so its entry is inert.
   */
  private readonly firstWaited = new Map<string, number>()
  /** Steers a forced drain took (Send now, or the limit): handed back, they are still forced, with any batch they join. */
  private readonly forcedKeys = new Set<string>()
  /** Each drain's steers, by its token, until the provider reads them (`accepted`). */
  private readonly drainedKeys = new Map<string, string[]>()
  /** Calls a person was asked about in this turn: the cut note never names them (the person may have denied them). */
  private readonly askedCalls = new Set<string>()
  /** The last tool the hold named: kept while the release window is open after its result. */
  private lastWaitsFor: { name: string; detail?: string } | undefined
  /** Send now requests not yet consumed. */
  private readonly forces: SteerForce[] = []
  /** Every request id this hold was given: a click replayed with the same id is not checked (or reported) again. */
  private readonly requestIds = new Set<string>()
  /** The generation a valid Send now forced; the next drain takes it. */
  private forcedGeneration: number | undefined
  /** Drains made under a force: they may always cut. */
  private readonly forcedTokens = new Set<string>()
  private readonly settleMs: number
  private readonly holdLimitMs: number
  private readonly now: () => number

  constructor(private readonly options: SteerHoldOptions) {
    this.settleMs = options.settleMs ?? STEER_SETTLE_MS
    this.holdLimitMs = options.holdLimitMs ?? STEER_HOLD_LIMIT_MS
    this.now = options.now ?? Date.now
  }

  /** The provider has not adopted the hold: a steer cuts in at once, as before. */
  get adopted(): boolean {
    return (this.options.caps.steerBoundary ?? 'none') !== 'none'
  }

  /** Any tool event of the turn (a start, an update, a result): the release window starts again. */
  toolEvent(): void {
    this.quietNow = true
    this.lastToolEventAt = this.now()
    this.responseSinceTool = false
    this.outputSinceTool = false
    this.atBoundary = false
  }

  /**
   * The model announced one of its own calls that does not hold a steer (a wait such as `thread_wait`, a native
   * subagent, a background call): it is writing, so the wait for its first output is over. Its later calls in the same
   * response reach Mousse before they can run, as after text.
   */
  otherCall(): void {
    this.quietNow = false
  }

  /**
   * Text or reasoning from the model. Only a response that began after the last tool event closes the window: its
   * start, then its first delta. A tool's own output is a tool event, never this.
   */
  modelOutput(phase: 'start' | 'delta' | 'complete'): void {
    this.atBoundary = false
    if (phase !== 'start') this.quietNow = false
    if (this.lastToolEventAt === undefined) return
    if (phase === 'start') this.responseSinceTool = true
    else if (phase === 'delta' && this.responseSinceTool) this.outputSinceTool = true
  }

  /** The provider's own turn ended and nothing runs (`TurnSink.boundary`); `false`: its next request started. */
  boundary(at = true): void {
    this.atBoundary = at
  }

  /** The provider began another turn of its own (`TurnSink.providerTurn`): the boundary is over. */
  providerTurn(): void {
    this.atBoundary = false
    this.quietNow = true
  }

  /** A person is asked about `callId`: it is not a foreground tool while they are. */
  awaiting(callId: string, waiting: boolean): void {
    if (waiting) {
      this.waitingOnPerson.add(callId)
      this.askedCalls.add(callId)
    } else this.waitingOnPerson.delete(callId)
  }

  /** A compaction of the turn's context starts (`true`) or ends: while it runs, a held steer waits for it. */
  compacting(active: boolean): void {
    this.compactingNow = active
    this.compactingSince = active ? this.now() : undefined
  }

  foregroundTools(): ForegroundTool[] {
    const tools = this.options.foreground(this.waitingOnPerson)
    return this.compactionHolds() ? [{ callId: 'compaction', toolName: 'compaction' }, ...tools] : tools
  }

  /** A compaction runs now (and, on a bot's turn, has not run past its limit). */
  private compactionHolds(): boolean {
    const limit = this.options.compactionLimitMs
    return this.compactingNow && (limit === undefined || this.now() - (this.compactingSince ?? 0) < limit)
  }

  /** The turn's open calls a cut would end now (`steerCutNote`). */
  openCalls(): ForegroundTool[] {
    const open = this.options.openCalls?.(new Set([...this.waitingOnPerson, ...this.askedCalls])) ?? []
    // A call named like one a person was asked about (they may have denied it) is left out too: the model could not tell
    // which of the two the note means.
    const asked = new Set([...this.askedCalls].map((callId) => this.options.callLabel?.(callId)).filter((label): label is string => Boolean(label)))
    return open.filter((call) => !asked.has(steerCallLabel(call)))
  }

  /** When the steers pending now first waited: the earliest of those that have waited (a steer that left does not count). */
  private waitedSince(keys: readonly string[]): number | undefined {
    let earliest: number | undefined
    for (const key of keys) {
      const at = this.firstWaited.get(key)
      if (at !== undefined && (earliest === undefined || at < earliest)) earliest = at
    }
    return earliest
  }

  /** The window after the last foreground tool's result is still open (`start` providers only). */
  releaseOpen(): boolean {
    // At the provider's turn end no call of that turn can start any more: there is nothing left to wait out.
    if (this.options.caps.steerBoundary !== 'start' || this.lastToolEventAt === undefined || this.outputSinceTool || this.atBoundary) return false
    return this.now() - this.lastToolEventAt < this.settleMs
  }

  get holdGeneration(): number | undefined {
    return this.heldKeys ? this.generation : undefined
  }

  /** Whether `key` is held now. */
  holds(key: string): boolean {
    return this.heldKeys?.has(key) === true
  }

  /**
   * A Send now request for this turn. It is checked at the next decision against the hold then. Idempotent: a request
   * id the hold already has (pending, or settled once) changes nothing, so a replayed click neither forces again nor
   * is reported a second time. Returns whether the request was new. A recorded copy of a request still waiting to be
   * recorded here (the queue field the journal wrote) makes it ready.
   */
  requestForce(force: SteerForce): boolean {
    if (this.requestIds.has(force.requestId)) {
      if (force.ready !== false) this.readyForce(force.requestId)
      return false
    }
    this.requestIds.add(force.requestId)
    this.forces.push(force)
    return true
  }

  /** The request is recorded (its command committed): the next decision may apply it. */
  readyForce(requestId: string): void {
    const force = this.forces.find((entry) => entry.requestId === requestId)
    if (force) force.ready = true
  }

  /** The request was not accepted (its run is not the active one): it forces nothing. */
  dropForce(requestId: string): void {
    const index = this.forces.findIndex((entry) => entry.requestId === requestId)
    if (index >= 0) this.forces.splice(index, 1)
    this.requestIds.delete(requestId)
  }

  /** A force for `requestId` is waiting to be checked. */
  forcePending(requestId: string): boolean {
    return this.forces.some((entry) => entry.requestId === requestId)
  }

  /**
   * Checks the waiting Send now requests against the hold now. Valid: the click's generation is the current hold's
   * and every item it named is still held; the next drain is then forced. Every request is settled here, once.
   * `person`: the held batch has a person's steer. Only that can be forced (`steerDelivery`: an agent's steer or a
   * notice is never forced), so a click on any other hold is stale.
   */
  settleForces(person = true): { applied: SteerForce[]; stale: SteerForce[] } {
    const applied: SteerForce[] = []
    const stale: SteerForce[] = []
    // A request not recorded yet waits; it is checked once its command committed.
    const unrecorded = this.forces.filter((force) => force.ready === false)
    const recorded = this.forces.filter((force) => force.ready !== false)
    this.forces.splice(0, this.forces.length, ...unrecorded)
    // While a call waits for the person's answer nothing is cut (§2.1): a click that arrives then (one already on its way
    // as the card appeared, or a window that offers Send now there) is stale, so it never cuts the call once approved.
    const asking = this.adopted && this.asking()
    for (const force of recorded) {
      const valid = person && !asking && this.heldKeys !== undefined && force.holdGeneration === this.generation && force.itemIds.every((id) => this.heldKeys!.has(id))
      if (valid && this.forcedGeneration !== this.generation) {
        this.forcedGeneration = this.generation
        applied.push(force)
      } else if (valid) {
        // Another click for the hold already forced: nothing more to do, and it was not stale.
        applied.push(force)
      } else stale.push(force)
    }
    return { applied, stale }
  }

  /** What a drain of `pending` would do now. Undefined `pending`: nothing waits. */
  decide(pending: PendingSteerFacts | undefined): SteerDecision | undefined {
    if (!pending) return undefined
    const tools = this.adopted ? this.foregroundTools() : []
    const forced = this.forcedGeneration !== undefined && this.forcedGeneration === this.generation && this.heldKeys !== undefined
    // The turn waits for a person's answer: the steer waits for it, and never answers it (§2.1). Nothing a person is
    // asked about is ended for a message.
    const asking = this.adopted && this.asking()
    if (asking) this.askedAt = this.now()
    // Held for the limit: it goes in as Send now would, so a call that never ends cannot keep it out for good. The time
    // the person took to answer does not count: the limit runs again from their answer.
    const waited = this.waitedSince(pending.keys)
    const since = waited === undefined || this.askedAt === undefined ? waited : Math.max(waited, this.askedAt)
    const expired = this.adopted && !asking && this.heldKeys !== undefined && since !== undefined && this.now() - since >= this.holdLimitMs
    const delivery = steerDelivery(this.options.caps, {
      foreground: tools.length,
      releaseOpen: this.adopted && this.releaseOpen(),
      strict: this.options.strict,
      held: this.heldKeys !== undefined,
      atBoundary: this.atBoundary,
      forced,
      compacting: this.adopted && this.compactionHolds(),
      quiet: this.quiet(),
      asking,
      expired
    }, { person: pending.person })
    // Only Send now and the limit stop a call: any other cut goes in once no call runs, and the adapter's check right
    // before it (`mayCut`) keeps it back from a call announced meanwhile.
    const sentNow = forced && delivery === 'cut'
    const limit = expired && delivery === 'cut'
    // Held only until the model's first words: nothing runs, so windows show no wait line and offer no Send now.
    const quietOnly = delivery === 'hold' && !asking && tools.length === 0 && !this.releaseOpen() && this.quiet() && !(this.options.strict && this.heldKeys !== undefined && this.options.caps.steerBoundary === 'start')
    return {
      delivery,
      ...(quietOnly ? { quietOnly: true } : {}),
      forced: sentNow || limit,
      ...(sentNow ? { forcedBy: 'send_now' as const } : limit ? { forcedBy: 'limit' as const } : {}),
      tools,
      ...(delivery === 'hold' || forced || limit ? { holdGeneration: this.generation } : {})
    }
  }

  /**
   * The decision is `hold`: the held steers are `pending.keys`. A new hold, or a steer joining one, raises the
   * generation; the same steers handed back resume the hold they left. Returns what windows show.
   */
  hold(pending: PendingSteerFacts, tools: ForegroundTool[], runId: string | undefined): HeldSteer {
    if (!this.heldKeys) {
      const resumed = this.released !== undefined && sameSet(this.released.keys, pending.keys)
      if (!resumed) this.generation++
      this.heldSince = new Date(this.now()).toISOString()
    } else if (!sameSet(this.heldKeys, pending.keys)) {
      this.generation++
    }
    // Each steer keeps the time it first waited (`firstWaited`), so the limit counts from the earliest held one.
    for (const key of pending.keys) if (!this.firstWaited.has(key)) this.firstWaited.set(key, this.now())
    // Send now's force outlives a hand-back (an agent that refused the steer's prompt, a call that started before the
    // push): the next decision cuts again, rather than waiting for the call the person asked to stop. A drain takes every
    // pending steer, so one that came meanwhile goes in with them.
    if (pending.keys.some((key) => this.forcedKeys.has(key))) this.forcedGeneration = this.generation
    this.released = undefined
    this.heldKeys = new Set(pending.keys)
    const oldest = tools[0]
    if (oldest) this.lastWaitsFor = { name: oldest.toolName, ...(oldest.detail ? { detail: oldest.detail } : {}) }
    // A call waits for the person's answer: the line says the steer waits for it, and offers no Send now.
    const answer = this.adopted && this.asking()
    // No call of the turn runs and the window after the last one has closed: strict release keeps the steer for the
    // provider's turn end, so the line says that, not the name of a tool that finished.
    const turnEnd = !answer && tools.length === 0 && !this.releaseOpen()
    const waits = this.lastWaitsFor ?? { name: 'tool' }
    return {
      waitsFor: answer ? 'answer' : turnEnd ? 'turn' : waits.name,
      ...(answer ? { untilAnswered: true } : turnEnd ? { untilTurnEnd: true } : waits.detail ? { detail: waits.detail } : {}),
      tools: tools.length,
      ...(tools.length > 1 ? { toolList: tools.map((tool) => ({ name: tool.toolName, ...(tool.detail ? { detail: tool.detail } : {}) })) } : {}),
      since: this.heldSince ?? new Date(this.now()).toISOString(),
      holdGeneration: this.generation,
      itemIds: pending.itemIds,
      ...(runId ? { runId } : {})
    }
  }

  /**
   * A drain took the pending steers `keys` under `token`. A forced drain may always cut, and its steers stay forced if
   * they come back; the hold is over until a hand-back.
   */
  drained(token: string, forced: boolean, keys: readonly string[] = [...(this.heldKeys ?? [])], by?: 'send_now' | 'limit'): void {
    this.drainedKeys.set(token, [...keys])
    if (forced) {
      this.forcedTokens.add(token)
      this.forcedGeneration = undefined
      // Send now's force is kept for a hand-back; the limit needs none, since the steers keep their deadline.
      if (by !== 'limit') for (const key of keys) this.forcedKeys.add(key)
    }
    if (this.heldKeys) this.released = { keys: this.heldKeys, generation: this.generation }
    this.heldKeys = undefined
    this.heldSince = undefined
  }

  /** Nothing is pending any more (it went in, or it left the turn): the hold is over. */
  clear(): void {
    this.heldKeys = undefined
    this.heldSince = undefined
    this.forcedGeneration = undefined
  }

  /** The drain `token` went in for good (the provider read it): its steers' deadline and force are over. */
  accepted(token: string): void {
    for (const key of this.drainedKeys.get(token) ?? []) {
      this.firstWaited.delete(key)
      this.forcedKeys.delete(key)
    }
    this.drainedKeys.delete(token)
  }

  /** The check at dispatch (`TurnControl.mayCut`). */
  mayCut(token: string): boolean {
    if (this.forcedTokens.has(token)) return true
    if (!this.adopted) return true
    return this.foregroundTools().length === 0 && !this.asking() && !this.releaseOpen() && !this.quiet()
  }

  /**
   * The model has written nothing yet, on a provider whose cut cancels a call it already runs: an `announce` provider
   * that cuts by interrupting (Claude Code). It may run a call it has just read before Mousse reads the frame that
   * announces it, and a pushed message then cancels that call ("The user doesn't want to take this action right now").
   */
  private quiet(): boolean {
    return this.adopted && (this.options.waitsForOutput ?? waitsForOutput(this.options.caps)) && this.quietNow
  }

  /** A person is asked about one of the turn's calls (or Mousse asks them for one of its own tools). */
  private asking(): boolean {
    return this.waitingOnPerson.size > 0 || this.options.asking?.() === true
  }
}

/**
 * What the model is told when a steer cuts in while some of the turn's calls are still open (`openCalls`): Send now, the
 * hold's limit, or a wait such as `thread_wait` (which never holds a steer). The runtime may end such a call with its own
 * words ("The user doesn't want to take this action right now", "interrupted"), which read as a refusal; or it may take
 * the message beside the running call (Antigravity 1.5), so the note says what a stop would mean, not that one happened.
 * Undefined when no call is open.
 */
export function steerCutNote(calls: ReadonlyArray<Pick<ForegroundTool, 'toolName' | 'detail'>>, forcedBy?: 'send_now' | 'limit'): string | undefined {
  const names = [...new Set(calls.filter((call) => call.toolName).map(steerCallLabel))]
  if (names.length === 0) return undefined
  const one = names.length === 1
  const shown = names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ')
  const subject = `your ${one ? 'call' : 'calls'} ${shown}`
  const it = one ? 'it' : 'them'
  const open = `${subject} ${one ? 'was' : 'were'} still running`
  const why = forcedBy === 'send_now'
    ? `This message was sent with Send now while ${open}, to deliver it at once.`
    : forcedBy === 'limit'
      ? `This message waited ${Math.round(STEER_HOLD_LIMIT_MS / 60_000)} minutes while ${open}, then was delivered at once.`
      : `This message arrived while ${open}.`
  const tail = `If ${one ? 'it' : 'any of them'} ended with an error saying the user doesn't want it, or that it was interrupted, this message stopped it: nobody declined it. Run it again if it is still needed.`
  return `[Mousse: ${why} ${tail}]`
}

/** Whether a steer waits for the model's first output after the turn's start or a tool event (`SteerHold.quiet`). */
export function waitsForOutput(caps: Pick<HarnessCaps, 'steer' | 'steerBoundary'>): boolean {
  return caps.steerBoundary === 'announce' && caps.steer === 'interrupt_restart'
}
