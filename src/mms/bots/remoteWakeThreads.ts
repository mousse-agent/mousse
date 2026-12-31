import type { Starter } from '../../shared/access'
import { parseQualifiedId } from '../../shared/threadRef'
import { STAYS_HERE } from '../access/workExit'
import type { RemoteThreadAt } from '../orchestrator/RemoteLaunchedThreads'
import type { RunWaitReply } from '../run/runWait'
import type { WakeThreadState } from './wakeSources'

/**
 * How a personal bot's wake sees a thread on another computer (a qualified id, `<node>:<thread id>`). A thread here is
 * read from this computer's stores (`wakeThreadState`); one there only through the routed reads `thread_wait` makes
 * (`RemoteLaunchedThreads.follow`). Those are async, and the wake detector reads a thread's state at once, so:
 *
 * - **A cache, kept fresh by one loop per watched thread.** `prime` reads the thread once (when a wake is set), and a loop
 *   then follows its run there for as long as a waiting wake still names the thread (`wanted`). `state` answers from what
 *   the loop saw; a thread nothing read yet (after a restart) starts its loop and is undefined until it answers.
 * - **A run's end is pushed.** When the followed run ends there, `ended` is called with the thread's qualified id, as a
 *   run's end here calls `threadRunEnded`, so the wakes on it are looked at then, not at the next tick.
 * - **Never a false end.** A computer that does not answer is asked again later (backing off up to `maxRetryMs`). Only a
 *   refusal of this device (`REMOTE_READ_ENDS`) makes the thread unreachable, which ends the wakes on it with that reason.
 */

/** What the follower needs of the routed reads. */
export interface RemoteWakeReads {
  follow(target: RemoteThreadAt, request: { runId?: string; timeoutMs: number; signal?: AbortSignal; known?: boolean }): Promise<RunWaitReply>
}

export interface RemoteWakeThreadsDeps {
  /** The routed reads; undefined while this computer is not connected to its other computers. */
  reads(): RemoteWakeReads | undefined
  /** The computer's name, for refusals and the reads; and the thread's title when this computer launched it. */
  describe(node: string, remoteThreadId: string): { computer?: string; title?: string }
  /** Whose waiting wake still names the thread, so whose reads they are; undefined: none does, and its loop ends. */
  wanted(threadId: string): Starter | undefined
  /** A run of the thread ended there (or the thread became unreachable): the wakes on it look now. */
  ended(threadId: string, ended?: { status: string; runId?: string; endedAt?: string }): void
  now?: () => number
  /** One follow of the run lasts at most this long before the loop reads `wanted` again. */
  sliceMs?: number
  /** How long a loop waits between reads while the thread is idle or about to start a run. */
  idleMs?: number
  /** The first wait after a read that did not reach the computer; it doubles up to `maxRetryMs`. */
  retryMs?: number
  maxRetryMs?: number
}

/** Refusals that make the thread unreachable: that computer will not answer this one. */
export const REMOTE_READ_ENDS: ReadonlySet<string> = new Set(['computer_not_shared', 'computer_outdated', 'computer_not_used', 'computer_needs_update', 'remote_thread_not_found', 'remote_thread_gone', 'unknown_computer', STAYS_HERE])
/** Refusals that say the thread is gone there (deleted, or made private): the wakes on it end so. */
export const REMOTE_THREAD_GONE: ReadonlySet<string> = new Set(['remote_thread_not_found', 'remote_thread_gone'])
export const DEFAULT_SLICE_MS = 10 * 60_000
export const DEFAULT_IDLE_MS = 15_000
export const DEFAULT_RETRY_MS = 5_000
export const DEFAULT_MAX_RETRY_MS = 5 * 60_000
/** A prime read waits this long at most: it asks how the thread stands, never for its run to end. */
const PRIME_MS = 1

const codeOf = (error: unknown): string => String((error as { code?: unknown } | null)?.code ?? 'remote_error')
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

interface Seen {
  state: WakeThreadState
  /** Runs seen ending there, by id: a wake waiting on one of them fires with its outcome. */
  endedRuns: Map<string, { status: string; endedAt: string; runId?: string }>
}

export class RemoteWakeThreads {
  private readonly seen = new Map<string, Seen>()
  private readonly loops = new Map<string, AbortController>()
  private readonly wakers = new Set<() => void>()
  private stopped = false

  constructor(private readonly deps: RemoteWakeThreadsDeps) {}

  /**
   * Reads the thread there once, keeps what it saw and starts following it: what a wake being set needs now. A refusal
   * comes back as `unreachable`, with the reason in `problem`; a computer that does not answer throws. `starter`: whoever
   * started the turn that sets the wake.
   */
  async prime(threadId: string, starter: Starter): Promise<WakeThreadState & { problem?: string }> {
    const target = this.target(threadId, starter)
    if (!target) return { state: 'unreachable', problem: `${threadId} does not name a thread on another computer.` }
    const reads = this.deps.reads()
    if (!reads) throw Object.assign(new Error('Connecting to your other computers is turned off on this computer.'), { code: 'remote_unavailable' })
    let reply: RunWaitReply
    try {
      reply = await reads.follow(target, { timeoutMs: PRIME_MS })
    } catch (error) {
      if (!REMOTE_READ_ENDS.has(codeOf(error))) throw error
      return { state: 'unreachable', problem: messageOf(error) }
    }
    const seen = this.apply(threadId, reply)
    // The wake is saved only after this returns: its loop follows once before it asks whether a wake still waits.
    this.ensure(threadId, { primedBy: starter })
    return seen
  }

  /**
   * How the thread stands as last seen, for a wake waiting on run `runId`: that run's outcome once it was seen ending,
   * else the thread's state. Undefined while nothing was read; its loop starts then.
   */
  state(threadId: string, runId?: string): WakeThreadState | undefined {
    const seen = this.seen.get(threadId)
    // Followed again after a restart; a thread that refused this computer or is gone there is not asked again.
    // A loop started after a restart follows the run the wake waits for, so a run that ended meanwhile is told as itself.
    if (!seen || (seen.state.state !== 'unreachable' && seen.state.state !== 'deleted')) this.ensure(threadId, runId ? { runId } : {})
    if (!seen) return undefined
    const ended = runId ? seen.endedRuns.get(runId) : undefined
    if (ended) return { ...this.titled(seen.state), state: 'idle', lastRun: ended, busy: seen.state.busy ?? false }
    return seen.state
  }

  /** Cuts every wait short: the computers may answer now. */
  wake(): void {
    for (const waker of [...this.wakers]) waker()
  }

  stop(): void {
    this.stopped = true
    for (const controller of this.loops.values()) controller.abort()
    this.loops.clear()
    this.wake()
  }

  /** The threads followed now (tests). */
  following(): string[] {
    return [...this.loops.keys()]
  }

  private titled(state: WakeThreadState): Pick<WakeThreadState, 'title'> {
    return state.title ? { title: state.title } : {}
  }

  private target(threadId: string, starter: Starter): RemoteThreadAt | undefined {
    const ref = parseQualifiedId(threadId)
    if (!ref) return undefined
    return { node: ref.node, remoteThreadId: ref.id, computer: this.deps.describe(ref.node, ref.id).computer ?? 'that computer', starter }
  }

  /** What a reply says of the thread, kept; a run seen ending is recorded with its outcome. */
  private apply(threadId: string, reply: RunWaitReply): WakeThreadState {
    const ref = parseQualifiedId(threadId)
    const title = ref ? this.deps.describe(ref.node, ref.id).title : undefined
    const named = title ? { title } : {}
    const prior = this.seen.get(threadId)
    const endedRuns = prior?.endedRuns ?? new Map<string, { status: string; endedAt: string; runId?: string }>()
    let state: WakeThreadState
    if (reply.status === 'finished') {
      const lastRun = { status: reply.run?.status ?? 'completed', endedAt: new Date(this.now()).toISOString(), ...(reply.run?.runId ? { runId: reply.run.runId } : {}) }
      if (reply.run?.runId) endedRuns.set(reply.run.runId, lastRun)
      if (reply.continuedFrom) endedRuns.set(reply.continuedFrom, lastRun)
      // A finished run's answer does not say whether a message waits behind it: the thread counts as busy until the next
      // read shows it idle, so a wake on it being done never fires before queued work there ran.
      // A late answer about an earlier run never makes a newer one, seen running since, look finished.
      const newer = prior?.state.state === 'running' && prior.state.runId !== undefined && reply.run?.runId !== undefined && reply.run.runId !== prior.state.runId && reply.continuedFrom !== prior.state.runId
      state = newer ? prior!.state : { state: 'idle', ...named, lastRun, busy: true }
    } else if (reply.status === 'idle') {
      // A run may start and end between two reads: the thread's last run is the one that computer names, when it does.
      const last = reply.lastRun
      const lastRun = !last || last.runId === prior?.state.lastRun?.runId ? prior?.state.lastRun : { status: last.status, runId: last.runId }
      state = { state: 'idle', ...named, ...(lastRun ? { lastRun } : {}), busy: reply.more ?? false }
    } else {
      // Still going, waiting on a person there, or about to start (`pending`).
      state = { state: 'running', ...named, ...(reply.run?.runId ? { runId: reply.run.runId } : {}), busy: true }
    }
    this.seen.set(threadId, { state, endedRuns })
    return state
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private ensure(threadId: string, start: { primedBy?: Starter; runId?: string } = {}): void {
    if (this.stopped || this.loops.has(threadId) || !parseQualifiedId(threadId)) return
    const controller = new AbortController()
    this.loops.set(threadId, controller)
    void this.run(threadId, controller.signal, start)
      .catch((error) => console.warn('a bot wake on a thread on another computer stopped following it', { threadId, error: messageOf(error) }))
      .finally(() => {
        if (this.loops.get(threadId) === controller) this.loops.delete(threadId)
      })
  }

  private pause(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        this.wakers.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      timer.unref?.()
      signal.addEventListener('abort', done, { once: true })
      this.wakers.add(done)
    })
  }

  private async run(threadId: string, signal: AbortSignal, start: { primedBy?: Starter; runId?: string }): Promise<void> {
    const retryMs = this.deps.retryMs ?? DEFAULT_RETRY_MS
    const maxRetryMs = this.deps.maxRetryMs ?? DEFAULT_MAX_RETRY_MS
    let failures = 0
    let primedBy = start.primedBy
    let firstRun = start.runId
    while (!signal.aborted && !this.stopped) {
      // Asked at every round: the wake that waited before may be gone, and one from another device left.
      const starter = primedBy ?? this.deps.wanted(threadId)
      primedBy = undefined
      if (!starter) {
        this.seen.delete(threadId)
        return
      }
      const target = this.target(threadId, starter)!
      const reads = this.deps.reads()
      if (!reads) {
        await this.pause(Math.min(retryMs * 2 ** failures++, maxRetryMs), signal)
        continue
      }
      const running = this.seen.get(threadId)?.state
      const runId = firstRun ?? (running?.state === 'running' ? running.runId : undefined)
      let reply: RunWaitReply
      try {
        reply = await reads.follow(target, { ...(runId ? { runId } : {}), timeoutMs: this.deps.sliceMs ?? DEFAULT_SLICE_MS, signal })
      } catch (error) {
        if (signal.aborted) return
        if (REMOTE_READ_ENDS.has(codeOf(error))) {
          const prior = this.seen.get(threadId)
          this.seen.set(threadId, { state: { state: REMOTE_THREAD_GONE.has(codeOf(error)) ? 'deleted' : 'unreachable' }, endedRuns: prior?.endedRuns ?? new Map() })
          this.deps.ended(threadId)
          return
        }
        await this.pause(Math.min(retryMs * 2 ** failures++, maxRetryMs), signal)
        continue
      }
      failures = 0
      firstRun = undefined
      if (signal.aborted) return
      const before = this.seen.get(threadId)?.state
      const after = this.apply(threadId, reply)
      if (reply.status === 'finished') {
        const ran = reply.run?.runId ?? runId
        // The run that ended, as recorded: a newer run seen running since keeps the thread's state (`apply`).
        const outcome = (ran ? this.seen.get(threadId)?.endedRuns.get(ran) : undefined) ?? after.lastRun
        this.deps.ended(threadId, outcome ? { status: outcome.status, ...(ran ? { runId: ran } : {}), endedAt: outcome.endedAt } : undefined)
        continue
      }
      // Idle: the run ended between reads, or nothing ran. The wakes look now; an idle thread is read again later.
      if (reply.status === 'idle') {
        // Also after a finished run, whose busy the idle answer settles: a wake on the thread being done looks now.
        if (!reply.more && (before?.state !== 'idle' || before.busy !== false)) this.deps.ended(threadId, runId ? { status: after.lastRun?.status ?? 'completed', runId } : undefined)
        await this.pause(this.deps.idleMs ?? DEFAULT_IDLE_MS, signal)
        continue
      }
      // A run about to start, or one waiting on a person there: read again after a short wait, never in a tight loop.
      if (reply.status === 'needs_input' || (reply.status === 'timeout' && !reply.run?.runId)) await this.pause(this.deps.idleMs ?? DEFAULT_IDLE_MS, signal)
    }
  }
}
