import { addMs, type EffectOutbox, type EffectSettlement } from './EffectOutbox'
import type { EffectKind, EffectLaneClass, EffectRecord } from './types'

export type EffectExecutor = (
  effect: EffectRecord,
  ctx: { signal: AbortSignal; renewLease: () => boolean }
) => Promise<void>

/**
 * Fibres per lane class (SPEC §12.3) for the effects that are not turns: `control` fibres claim only interrupts,
 * steers and answers, so a Stop reaches a live turn however many turns run; `replaySafe` fibres claim the replay-safe
 * kinds. `turn.start` has no fibres: one claimer starts turns as they come due; only the start's backlog waits for
 * the turn limit (`EffectWorkerOptions.maxTurns`).
 */
export interface EffectWorkerFibres {
  control: number
  replaySafe: number
}

export const DEFAULT_EFFECT_WORKER_FIBRES: Readonly<EffectWorkerFibres> = {
  control: 2,
  replaySafe: 2
}

export interface EffectWorkerOptions {
  outbox: EffectOutbox
  executors: Partial<Record<EffectKind, EffectExecutor>>
  /** Lease owner, `"<daemonEpoch>:<pid>"`. */
  owner: string
  /** Fibres per lane class; missing classes use `DEFAULT_EFFECT_WORKER_FIBRES`. */
  fibres?: Partial<EffectWorkerFibres>
  now?: () => string
  /** Safety poll. Default 30 s. */
  pollMs?: number
  /**
   * The turn limit for the start's backlog: a turn enqueued before the worker started or within `startupMs` of it (a
   * resumed turn, a wake or a bot run the restart left) starts only while fewer than this many turns are starting
   * (`begun`); the rest wait as `pending` rows, in order, and go as those get going or end. Every turn enqueued later
   * starts at once, as does a person's new or queued message (`INTERACTIVE_TURN_SQL`), which is also claimed first.
   * Default 4.
   */
  maxTurns?: number
  /**
   * How long after the worker starts a newly enqueued turn still counts as the start's backlog: the start's recovery
   * enqueues its wakes, bot runs and queued sends in the first seconds. Default 60 s.
   */
  startupMs?: number
  /**
   * Whether a thread's turn has got going: its agent is up, or it waits on a person. It then no longer counts toward
   * `maxTurns`, however long it runs. `subscribe` is called with a wake for when that may have changed (the claimer may
   * then start a turn); it returns its removal. Absent: a turn counts until it ends.
   */
  begun?: { has: (threadId: string) => boolean; subscribe: (onChange: () => void) => () => void }
  /**
   * While backlog turns are held at the limit, one more starts after this long, so turns whose agents never get going
   * don't hold the rest back for good. Default 30 s.
   */
  overflowEveryMs?: number
}

const DEFAULT_POLL_MS = 30_000
/** How many of the start's backlog are starting at once: a restart used to start ~18 resumed turns together (a 1.1 GB spike). */
export const DEFAULT_MAX_TURNS = 4
const DEFAULT_STARTUP_MS = 60_000
const DEFAULT_OVERFLOW_EVERY_MS = 30_000

/**
 * The abort reason of every in-flight execution when the worker stops (profile shutdown). The
 * `turn.start` executor reads it to record the run as cut off by a restart, not stopped by a user.
 */
export class WorkerStoppedError extends Error {
  constructor() {
    super('worker stopped')
    this.name = 'WorkerStoppedError'
  }
}

/**
 * Thrown by an executor that cannot run its effect yet (its thread is busy with another turn): the
 * effect goes back to `pending`, available after `delayMs`, and the attempt is not counted.
 */
export class EffectDeferredError extends Error {
  constructor(
    readonly delayMs: number,
    readonly reason = 'deferred'
  ) {
    super(reason)
    this.name = 'EffectDeferredError'
  }
}

class LeaseLostError extends Error {
  constructor() {
    super('lease lost')
  }
}

class EffectCancelledError extends Error {
  constructor() {
    super('cancelled')
  }
}

/**
 * In-process effect worker (SPEC §12.3): one turn claimer and async fibres for the other lane classes claim from
 * the outbox, execute under a deadline (a turn under none: `EffectKindSpec.deadline`) and settle by CAS on the lease.
 * The turn claimer starts each `turn.start` it claims without waiting for it and claims again, so every due turn runs
 * at once; the outbox's lanes still keep one turn per thread. Wake sources: outbox commits (`subscribe`), `notify()`, the next `available_at` and a safety poll.
 *
 * Settlement rules: success → `succeed`; `EffectDeferredError` → `defer` (pending again later);
 * failure → `fail(message)` (`'timeout'` when the deadline fired); `cancelInFlight` →
 * owner-checked `cancel`; a lost lease or `stop()` writes nothing (the reconciler or boot recovery
 * owns that row now). A CAS miss on settlement is logged and ignored. `stop()` returns only after
 * every executor promise it started has settled, so nothing writes after it.
 */
export class EffectWorker {
  private readonly outbox: EffectOutbox
  private readonly executors: Partial<Record<EffectKind, EffectExecutor>>
  private readonly owner: string
  private readonly fibres: Readonly<EffectWorkerFibres>
  private readonly now: () => string
  private readonly pollMs: number
  private readonly maxTurns: number
  private readonly begun?: EffectWorkerOptions['begun']
  private unsubscribeBegun: (() => void) | null = null
  private readonly overflowEveryMs: number
  /** When the worker started: a turn enqueued before it is a resumed one, never a person's new message. */
  private startedAt = ''
  /** A turn enqueued before this is the start's backlog and waits for the turn limit; one enqueued after never does. */
  private backlogUntil = ''
  private readonly startupMs: number
  /** When the claimer last started a turn past the limit (or first found itself held at it). */
  private heldSince: number | null = null
  /** The thread of each turn the claimer started that has not settled. */
  private readonly turnThreads = new Map<Promise<void>, string>()
  private stopController: AbortController | null = null
  private loops: Array<Promise<void>> = []
  private stopping?: Promise<void>
  private unsubscribe: (() => void) | null = null
  private readonly wakers = new Set<() => void>()
  private generation = 0
  private readonly running = new Map<string, AbortController>()
  /** Turn executions the turn claimer started that have not settled yet (`stop()` waits for them). */
  private readonly turns = new Set<Promise<void>>()
  /** Executor promises still running, including ones a race already gave up on. */
  private readonly executing = new Set<Promise<unknown>>()

  constructor(options: EffectWorkerOptions) {
    this.outbox = options.outbox
    this.executors = options.executors
    this.owner = options.owner
    const fibres = { ...DEFAULT_EFFECT_WORKER_FIBRES, ...(options.fibres ?? {}) }
    this.fibres = {
      control: Math.max(1, Math.floor(fibres.control)),
      replaySafe: Math.max(1, Math.floor(fibres.replaySafe))
    }
    this.now = options.now ?? (() => new Date().toISOString())
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS
    this.maxTurns = Math.max(1, Math.floor(options.maxTurns ?? DEFAULT_MAX_TURNS))
    this.begun = options.begun
    this.overflowEveryMs = Math.max(1, options.overflowEveryMs ?? DEFAULT_OVERFLOW_EVERY_MS)
    this.startupMs = Math.max(0, options.startupMs ?? DEFAULT_STARTUP_MS)
  }

  get signal(): AbortSignal | undefined {
    return this.stopController?.signal
  }

  start(): void {
    if (this.stopController || this.stopping) return
    const controller = new AbortController()
    this.stopController = controller
    this.startedAt = this.now()
    this.backlogUntil = addMs(this.startedAt, this.startupMs)
    this.unsubscribe = this.outbox.subscribe(() => this.notify())
    // Turns change state all the time: only one that lets a held turn start wakes the claimer.
    this.unsubscribeBegun = this.begun?.subscribe(() => {
      if (this.heldSince !== null && this.activeTurns() < this.maxTurns) this.notify()
    }) ?? null
    const lanes = Object.keys(this.fibres) as Array<keyof EffectWorkerFibres>
    this.loops = [
      this.turnLoop(controller.signal),
      ...lanes.flatMap((lane) => Array.from({ length: this.fibres[lane] }, () => this.loop(controller.signal, [lane])))
    ]
  }

  /**
   * Interrupts the turn claimer, every fibre and every in-flight execution, then waits for them, for every turn the
   * claimer started and for every executor promise to settle: an aborted executor may still be unwinding (writing
   * its run's terminal state) after its execution has moved on.
   */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping
    const controller = this.stopController
    if (!controller) return Promise.resolve()
    this.stopController = null
    this.unsubscribe?.()
    this.unsubscribe = null
    this.unsubscribeBegun?.()
    this.unsubscribeBegun = null
    this.stopping = this.drain().finally(() => { this.stopping = undefined })
    controller.abort(new WorkerStoppedError())
    this.notify()
    return this.stopping
  }

  private async drain(): Promise<void> {
    await Promise.all(this.loops)
    this.loops = []
    while (this.turns.size) await Promise.allSettled([...this.turns])
    while (this.executing.size) await Promise.allSettled([...this.executing])
  }

  /** Wakes the idle turn claimer and fibres to claim again. */
  notify(): void {
    this.generation++
    const wakers = [...this.wakers]
    this.wakers.clear()
    for (const wake of wakers) wake()
  }

  /** Aborts the local execution of a claimed effect. Returns false when it is not in flight. */
  cancelInFlight(effectId: string): boolean {
    const controller = this.running.get(effectId)
    if (!controller) return false
    controller.abort(new EffectCancelledError())
    return true
  }

  inFlight(): number {
    return this.running.size
  }

  /** Turns that count toward `maxTurns` now: those started here whose agents have not got going yet. */
  activeTurns(): number {
    let count = 0
    for (const threadId of this.turnThreads.values()) {
      let begun = false
      try {
        begun = this.begun?.has(threadId) ?? false
      } catch {
        begun = false
      }
      if (!begun) count++
    }
    return count
  }

  /**
   * Claims due `turn.start`s and starts each without waiting for it to end; a person's new or queued message is claimed
   * first. A turn of the start's backlog (enqueued before `backlogUntil`) starts only while fewer than `maxTurns` are
   * starting; held, it stays `pending`, in order, and is claimed as those get going, and one more starts every
   * `overflowEveryMs`. Every other turn starts at once, however many run. A turn also waits for its own thread's lane
   * (one turn per thread).
   */
  private async turnLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const generation = this.generation
      const now = this.now()
      const active = this.activeTurns()
      let overflow = false
      if (active < this.maxTurns) this.heldSince = null
      else {
        this.heldSince ??= Date.now()
        overflow = Date.now() - this.heldSince >= this.overflowEveryMs
      }
      let effect: EffectRecord | null
      try {
        // At the limit only the backlog waits: a later turn or a person's message never waits for the overflow's tick.
        const held = active >= this.maxTurns && !overflow
        effect = this.outbox.claimNext(this.owner, now, { lanes: ['turn'], interactiveSince: this.startedAt, ...(held ? { enqueuedSince: this.backlogUntil } : {}) })
      } catch (error) {
        console.warn(`[effect-worker] claim failed: ${messageOf(error)}`)
        await this.idle(signal, generation, this.pollMs)
        continue
      }
      if (effect) {
        if (overflow) this.heldSince = Date.now()
        this.startTurn(effect, signal)
        continue
      }
      // Held at the limit: a turn that got going (`begun`) or ended (`startTurn`) wakes the claimer; so do the overflow
      // timer, a turn coming due and the poll. After an overflow claim found nothing, nothing is due: wait as an idle
      // claimer does.
      const held = active >= this.maxTurns && !overflow
      const delay = held ? Math.min(this.idleDelay(now), Math.max(1, this.overflowEveryMs - (Date.now() - (this.heldSince ?? Date.now())))) : this.idleDelay(now)
      await this.idle(signal, generation, delay)
    }
  }

  private startTurn(effect: EffectRecord, signal: AbortSignal): void {
    const execution = this.execute(effect, signal).catch((error: unknown) => {
      console.warn(`[effect-worker] executing ${effect.effectId} failed: ${messageOf(error)}`)
    })
    this.turns.add(execution)
    this.turnThreads.set(execution, effect.threadId)
    void execution.then(() => {
      this.turns.delete(execution)
      this.turnThreads.delete(execution)
      // A slot is free: claim the next waiting turn.
      this.notify()
    })
  }

  private async loop(signal: AbortSignal, lanes: readonly EffectLaneClass[]): Promise<void> {
    while (!signal.aborted) {
      const generation = this.generation
      const now = this.now()
      let effect: EffectRecord | null
      try {
        effect = this.outbox.claimNext(this.owner, now, { lanes })
      } catch (error) {
        console.warn(`[effect-worker] claim failed: ${messageOf(error)}`)
        await this.idle(signal, generation, this.pollMs)
        continue
      }
      if (effect) await this.execute(effect, signal)
      else await this.idle(signal, generation, this.idleDelay(now))
    }
  }

  private idleDelay(now: string): number {
    let next: string | null = null
    try {
      next = this.outbox.nextFutureAvailableAt(now)
    } catch {
      return this.pollMs
    }
    if (!next) return this.pollMs
    const delay = Date.parse(next) - Date.parse(now)
    // A due row we could not claim is lane-blocked behind an earlier one; that one (or a settlement, or the
    // poll) frees it. So the wake is for the next row that is waiting out a delay, which may be that head.
    return delay > 0 ? Math.min(this.pollMs, delay) : this.pollMs
  }

  private idle(signal: AbortSignal, generation: number, delayMs: number): Promise<void> {
    if (signal.aborted || generation !== this.generation) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.wakers.delete(done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, delayMs)
      this.wakers.add(done)
      signal.addEventListener('abort', done, { once: true })
    })
  }

  private async execute(effect: EffectRecord, stopSignal: AbortSignal): Promise<void> {
    const { effectId } = effect
    const cancel = new AbortController()
    const lease = new AbortController()
    // A kind without a deadline (a turn) runs as long as it needs; its lease is still renewed, so a lost one ends it.
    const timeout = this.outbox.kindSpec[effect.kind]?.deadline === false ? undefined : AbortSignal.timeout(effect.timeoutMs)
    const signal = AbortSignal.any([stopSignal, cancel.signal, lease.signal, ...(timeout ? [timeout] : [])])
    this.running.set(effectId, cancel)
    const renewLease = (): boolean => {
      let renewed = false
      try {
        renewed = this.outbox.renewLease(effectId, this.owner, this.now())
      } catch {
        renewed = false
      }
      if (!renewed && !lease.signal.aborted) lease.abort(new LeaseLostError())
      return renewed
    }
    const renewer = setInterval(renewLease, Math.max(1, Math.floor(effect.timeoutMs / 3)))
    let error: string | null = null
    let deferred: EffectDeferredError | null = null
    try {
      const executor = this.executors[effect.kind]
      if (!executor) error = 'no executor'
      else {
        const work = Promise.resolve().then(() => {
          signal.throwIfAborted()
          return executor(effect, { signal, renewLease })
        })
        this.executing.add(work)
        const settled = (): void => {
          this.executing.delete(work)
        }
        void work.then(settled, settled)
        await raceAbort(work, signal)
      }
    } catch (cause) {
      if (cause instanceof EffectDeferredError && !signal.aborted) deferred = cause
      else error = timeout?.aborted ? 'timeout' : messageOf(cause)
    } finally {
      clearInterval(renewer)
      this.running.delete(effectId)
    }

    let settlement: EffectSettlement
    try {
      if (deferred) {
        const now = this.now()
        settlement = this.outbox.defer(effectId, this.owner, now, addMs(now, deferred.delayMs), deferred.reason)
      } else if (error === null) settlement = this.outbox.succeed(effectId, this.owner, this.now())
      else if (lease.signal.aborted) {
        console.warn(`[effect-worker] lost the lease on ${effectId}; discarding the result`)
        return
      } else if (stopSignal.aborted) return
      else if (cancel.signal.aborted)
        settlement = this.outbox.cancel(effectId, this.now(), 'cancelled', this.owner)
      else settlement = this.outbox.fail(effectId, this.owner, this.now(), error)
    } catch (cause) {
      console.warn(`[effect-worker] settling ${effectId} failed: ${messageOf(cause)}`)
      return
    }
    // A cancel that reached the row first (a Stop or a delegation cancel) already settled it.
    if (!settlement.settled && !(cancel.signal.aborted && settlement.status === 'cancelled'))
      console.warn(
        `[effect-worker] lost the lease on ${effectId} (now ${String(settlement.status)}); discarding the result`
      )
  }
}

function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => undefined)
    return Promise.reject(signal.reason as Error)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason as Error)
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (cause: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(cause as Error)
      }
    )
  })
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
