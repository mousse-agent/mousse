import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  MAX_WAKE_BRIEF_CHARS,
  pendingWakeKey,
  wakeDeadline,
  wakeEventLabel,
  wakeFiredLabel,
  wakeInput,
  type BotWakeEvent,
  type BotWakeFired,
  type PullRequestWakeOn,
  type ThreadWakeOn
} from '../../shared/bots/personal/wakes'
import { notice } from '../../shared/mousseContext'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { clockTime } from '../bots/chat/projection'
import {
  pullRequestWakeEvent,
  threadWakeEvent,
  type WakePullRequestState,
  type WakeThreadState
} from '../bots/wakeSources'
import type { ThreadWakePayload } from '../run/types'
import { WakeDetector, type WakeCheckOnly } from './wakeDetector'

/**
 * A thread agent's wake-ups (`wake`): it carries on later in its own thread without the person writing, at a time, when
 * another thread is done, finishes its turn or is archived, or when a pull request merges, its checks settle or it gets a review. The same tool,
 * limits and decisions as a personal bot's wakes (`shared/bots/personal/wakes`, `bots/wakeSources`); only where they are
 * kept and how they are said differ:
 *
 * - they are kept in one small file per profile, so a daemon restart keeps them, and a time that passed while Mousse was
 *   off or the computer slept fires at the next start or tick (said late);
 * - a due wake goes to the thread's inbox (`post`), the path agents' notes and monitor events take: an idle thread starts
 *   a turn no person started, a running turn takes it as a steer or with its next Mousse tool call, and it waits while
 *   the thread waits on a person's answer. It grants nothing and changes no permission mode;
 * - once posted it is the run engine's, which keeps it across restarts; the file then drops it. A crash between the two
 *   posts it again under the same key, which the inbox takes once.
 *
 * Wakes on a thread or a pull request are looked at by the poll bots' wakes use too (`WakeDetector`).
 *
 * Duplicate pending wakes are refused. A wake on an event gives up after its hours and still wakes once.
 * Nothing here runs at a turn's start: timers run only while a wake waits.
 */

/** How often waiting wakes are looked at: what a timer paused by sleep catches up within, and thread events between run ends. */
export const THREAD_WAKE_TICK_MS = 30_000
/** A time wake fired this much after its time is said to be late (Mousse was off, or the computer slept). */
const LATE_MS = 60_000

/** A time wake this close keeps its thread Waiting; one further off leaves it Done until then. */
export const WAKE_SOON_MS = 15 * 60_000

export class ThreadWakeError extends Error {}

/**
 * Whether `wake` keeps its thread Waiting rather than Done: a time wake due within `WAKE_SOON_MS`, or a wake on an event
 * that comes without a person (a pull request's checks or a review, another thread's turn or its end). One that waits
 * for a merge or an archive waits on a person, and one far off is a later follow-up: the thread shows Done meanwhile.
 */
export function wakeKeepsThreadWaiting(wake: Pick<ThreadWake, 'dueAt' | 'event'>, now: number): boolean {
  const event = wake.event
  if (!event) return Date.parse(wake.dueAt) - now <= WAKE_SOON_MS
  if (event.kind === 'pr') return event.on === 'checks' || event.on === 'review'
  return event.on !== 'archived'
}

/** A wake the file keeps until it fires or is cancelled. */
export interface ThreadWake {
  id: string
  threadId: string
  brief: string
  setAt: string
  /** A time wake's time; a wake on an event gives up then. */
  dueAt: string
  event: Extract<BotWakeEvent, { kind: 'thread' | 'pr' }> | null
  /** The run that set it (`ThreadWakePayload.setByRun`). */
  setByRun?: string
}

/** One wake as the tools and the app show it. */
export interface ThreadWakeView {
  wakeId: string
  brief: string
  setAt: string
  dueAt: string
  /** What it waits for ("when acme/app#12 merges"); absent for a time wake. */
  waitsFor?: string
}

interface StoredRecord {
  version: 1
  wakes: ThreadWake[]
}

export interface ThreadWakesDeps {
  /** Where the wakes are kept. */
  file: string
  /** Puts a wake's notice in the thread's inbox; `key` names it, so the same wake is never posted twice. `setBy`: the runs that set it. */
  post(threadId: string, payload: ThreadWakePayload, key: string, setBy: Array<string | undefined>): void
  /** The thread's wakes changed: the app is told (`thread.backgroundWork`). */
  changed?(threadId: string): void
  /** Whether the thread's wakes keep it Waiting (`wakeKeepsThreadWaiting`); told on each change and tick, once started. */
  holding?(threadId: string, holds: boolean): void
  /** How thread `threadId` stands for the agent of thread `from`, for a wake on run `runId`'s end (`wakeThreadState`). */
  threadState(from: string, threadId: string, runId?: string, settled?: boolean): WakeThreadState
  /** A pull request of one of the person's projects (`pullRequestStateOf`); with `fresh`, as read from then on. */
  pullRequestState(repo: string, number: number, fresh?: { notBefore: number }): Promise<WakePullRequestState | { none: true } | { problem: string }>
  /** Whether the thread still exists (a wake of a deleted one is dropped). */
  threadExists(threadId: string): boolean
  now?(): number
  setTimer?(callback: () => void, ms: number): ReturnType<typeof setTimeout>
  clearTimer?(timer: ReturnType<typeof setTimeout>): void
}

function parseRecord(text: string): StoredRecord {
  try {
    const parsed = JSON.parse(text) as Partial<StoredRecord>
    const wakes = Array.isArray(parsed.wakes) ? parsed.wakes.filter((wake): wake is ThreadWake => Boolean(wake && typeof wake.id === 'string' && typeof wake.threadId === 'string' && typeof wake.dueAt === 'string' && typeof wake.brief === 'string')) : []
    return { version: 1, wakes }
  } catch {
    return { version: 1, wakes: [] }
  }
}

export class ThreadWakes {
  private record: StoredRecord
  private timer: ReturnType<typeof setTimeout> | undefined
  private started = false
  private closed = false
  /** What each wake on an event waits for, looked at as a bot's wakes are. */
  private readonly detector: WakeDetector<ThreadWake>
  /** The threads last told their wakes keep them Waiting (`holding`). */
  private readonly held = new Set<string>()

  constructor(private readonly deps: ThreadWakesDeps) {
    this.detector = new WakeDetector<ThreadWake>({
      waiting: () => this.record.wakes.filter((wake) => wake.event),
      threadState: (wake, threadId, runId, settled) => this.deps.threadState(wake.threadId, threadId, runId, settled),
      pullRequestState: (_wake, repo, number, fresh) => this.deps.pullRequestState(repo, number, fresh),
      // A wake whose pull request was read past its deadline, and shows nothing that happened by then, gives up.
      expire: (wake, _now, why) => !this.closed && this.record.wakes.includes(wake) && this.fire(wake, why),
      // A wake cancelled, or whose thread was stopped, while its event was read stays cancelled.
      fire: (wake, fired) => !this.closed && this.record.wakes.includes(wake) && this.fire(wake, fired),
      now: () => this.now()
    })
    let text = ''
    try {
      text = readFileSync(deps.file, 'utf8')
    } catch {
      text = ''
    }
    this.record = text ? parseRecord(text) : { version: 1, wakes: [] }
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  // ---------------------------------------------------------------- setting and cancelling

  /**
   * `wake`: thread `threadId`'s agent carries on later, at `dueAt` or once `event` happens (giving up after `hours`).
   * Throws `ThreadWakeError`, in words for the agent, when it can't be set.
   */
  async add(threadId: string, input: { brief: string; setByRun?: string; dueAt?: string; event?: { kind: 'thread'; threadId: string; on?: ThreadWakeOn } | { kind: 'pr'; repo: string; number: number; on?: PullRequestWakeOn }; hours?: number }): Promise<{ wakeId: string; dueAt: string; label: string }> {
    const brief = input.brief.trim()
    if (!brief) throw new ThreadWakeError('A wake-up needs a brief: what you will do then.')
    if (brief.length > MAX_WAKE_BRIEF_CHARS) throw new ThreadWakeError(`Keep the brief to ${MAX_WAKE_BRIEF_CHARS.toLocaleString('en-US')} characters: say what to do more briefly, then try again.`)
    let event: ThreadWake['event'] = null
    if (input.event) {
      let checked: ThreadWake['event'] | { problem: string }
      if (input.event.kind === 'thread') {
        if (input.event.threadId === threadId) throw new ThreadWakeError('That is this thread. To carry on after this turn, wake at a time (inMinutes).')
        checked = threadWakeEvent(input.event, this.deps.threadState(threadId, input.event.threadId, undefined, input.event.on === 'settled'), clockTime)
      } else {
        checked = pullRequestWakeEvent(input.event, await this.deps.pullRequestState(input.event.repo, input.event.number), "the person's")
      }
      if ('problem' in checked) throw new ThreadWakeError(checked.problem)
      event = checked
    }
    const now = this.now()
    const setAt = new Date(now).toISOString()
    let dueAt: string
    if (event) {
      const deadline = wakeDeadline(now, input.hours)
      if (!deadline) throw new ThreadWakeError('hours must be positive and give a valid date.')
      dueAt = deadline
    } else {
      const due = Date.parse(input.dueAt ?? '')
      if (!Number.isFinite(due)) throw new ThreadWakeError('A wake-up needs a time or something to wait for.')
      if (due < now - 60_000) throw new ThreadWakeError('That time has passed. Pick a time from now on.')
      dueAt = new Date(Math.max(due, now)).toISOString()
    }
    const key = pendingWakeKey(brief, event, dueAt, setAt)
    const pending = this.record.wakes.find((wake) => wake.threadId === threadId && pendingWakeKey(wake.brief, wake.event, wake.dueAt, wake.setAt) === key)
    if (pending) throw new ThreadWakeError(`This same wake-up is already pending (${pending.id}).`)
    const wake: ThreadWake = { id: `wake-${randomUUID().slice(0, 8)}`, threadId, brief, setAt, dueAt, event, ...(input.setByRun ? { setByRun: input.setByRun } : {}) }
    this.record.wakes.push(wake)
    this.persist()
    this.arm()
    this.deps.changed?.(threadId)
    return { wakeId: wake.id, dueAt, label: event ? wakeEventLabel(event) : '' }
  }

  /** The thread's wakes still to come, soonest first. */
  list(threadId: string): ThreadWakeView[] {
    return this.record.wakes
      .filter((wake) => wake.threadId === threadId)
      .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))
      .map((wake) => ({ wakeId: wake.id, brief: wake.brief, setAt: wake.setAt, dueAt: wake.dueAt, ...(wake.event ? { waitsFor: wakeEventLabel(wake.event) } : {}) }))
  }

  /** Cancels every wake set by a run `by` names, in every thread. No agent is told. */
  cancelSetBy(by: (runId: string | undefined) => boolean): void {
    for (const wake of this.record.wakes.filter((wake) => by(wake.setByRun))) this.cancel(wake.threadId, wake.id)
  }

  /**
   * Whether the thread has a wake-up still to come; with `doneOf`, besides one waiting for that thread to be done (so two
   * threads waiting for each other to be done don't hold each other for ever).
   */
  has(threadId: string, doneOf?: string): boolean {
    return this.record.wakes.some((wake) => wake.threadId === threadId && !(doneOf && wake.event?.kind === 'thread' && wake.event.on === 'settled' && wake.event.threadId === doneOf))
  }

  /** Cancels one of the thread's wakes (the agent's `reminder_cancel`, or the person's Stop on its row). */
  cancel(threadId: string, wakeId: string): boolean {
    const before = this.record.wakes.length
    this.record.wakes = this.record.wakes.filter((wake) => !(wake.threadId === threadId && wake.id === wakeId))
    if (this.record.wakes.length === before) return false
    this.detector.forget(wakeId)
    this.persist()
    this.arm()
    this.deps.changed?.(threadId)
    return true
  }

  /**
   * The thread was stopped, archived or deleted: its wakes are cancelled. With `tell`, its agent is told once, with its
   * next turn (a quiet notice: a Stop never wakes it). How many were cancelled.
   */
  stopThread(threadId: string, tell: boolean, why = 'the thread was stopped'): number {
    const cancelled = this.record.wakes.filter((wake) => wake.threadId === threadId)
    if (!cancelled.length) return 0
    this.record.wakes = this.record.wakes.filter((wake) => wake.threadId !== threadId)
    for (const wake of cancelled) this.detector.forget(wake.id)
    this.persist()
    this.arm()
    if (tell) {
      const briefs = cancelled.map((wake) => `- ${wake.brief}`).join('\n')
      const text = notice({ kind: 'thread_wake' }, [
        `Your ${cancelled.length === 1 ? 'wake-up was' : `${cancelled.length} wake-ups were`} cancelled: ${why}. Set one again only if the person still wants you to follow up.`,
        `What you had written for yourself:\n${briefs}`
      ])
      const payload: ThreadWakePayload = { kind: 'thread_wake', wakeId: cancelled[0]!.id, label: `Cancelled: ${why}`, brief: cancelled.map((wake) => wake.brief).join('\n'), text, attention: 'none' }
      try {
        this.deps.post(threadId, payload, `thread-wake:${cancelled.map((wake) => wake.id).join(',')}:cancelled`, cancelled.map((wake) => wake.setByRun))
      } catch (error) {
        console.warn('a stopped thread could not be told its wake-ups were cancelled', { threadId, error: error instanceof Error ? error.message : String(error) })
      }
    }
    this.deps.changed?.(threadId)
    return cancelled.length
  }

  // ---------------------------------------------------------------- firing

  /** After the daemon is ready: wakes whose time passed while it was off fire now (said late), and the timer starts. */
  start(): void {
    if (this.started || this.closed) return
    this.started = true
    this.tick()
  }

  /**
   * A thread's run ended (`ended`: its outcome, from the run's own terminal event), or it was archived: the wakes waiting
   * on that thread look now, not at the next tick, and fire with that run's outcome though its next run already started.
   */
  threadRunEnded(threadId: string, ended?: WakeCheckOnly['ended']): void {
    if (!this.started || !this.record.wakes.some((wake) => wake.event?.kind === 'thread' && wake.event.threadId === threadId)) return
    void this.pass({ threadId, ...(ended ? { ended } : {}) })
  }

  close(): void {
    this.closed = true
    this.detector.close()
    if (this.timer) (this.deps.clearTimer ?? clearTimeout)(this.timer)
    this.timer = undefined
  }

  /** The next look: at the soonest due time, and at least every tick while any wake waits (a timer paused by sleep catches up). */
  private arm(): void {
    if (this.timer) (this.deps.clearTimer ?? clearTimeout)(this.timer)
    this.timer = undefined
    this.reportHolds()
    if (!this.started || this.closed || !this.record.wakes.length) return
    // A wake on a pull request past its deadline waits for its last read (`WakeDetector.atDeadline`), not for a timer.
    const now = this.now()
    const soonest = Math.min(...this.record.wakes.map((wake) => wake.event?.kind === 'pr' && Date.parse(wake.dueAt) <= now ? now + THREAD_WAKE_TICK_MS : Date.parse(wake.dueAt)))
    const delay = Math.max(0, Math.min(THREAD_WAKE_TICK_MS, soonest - this.now()))
    const timer = (this.deps.setTimer ?? setTimeout)(() => this.tick(), delay)
    ;(timer as { unref?: () => void }).unref?.()
    this.timer = timer
  }

  /**
   * Arms the next look as soon as this one has fired what was due, not when its pull request reads end: a read still
   * under way, or queued behind a slow one, never holds back a time wake. (A wake fired or added meanwhile arms on its
   * own; one a read keeps is looked at again at the next tick.)
   */
  private tick(): void {
    this.timer = undefined
    this.pass().catch((error: unknown) => {
      console.warn('thread wake-ups could not be checked; the next tick tries again', { error: error instanceof Error ? error.message : String(error) })
    })
    this.arm()
  }

  /**
   * Looks at every waiting wake (or only those on thread `only.threadId`): drops those of a deleted thread, fires those
   * whose time came (a wake on a pull request after one more read), then those whose event happened (`WakeDetector`:
   * a thread's end at once, pull requests read in turn, each wake's time looked at again as its read comes).
   */
  private async pass(only?: WakeCheckOnly): Promise<void> {
    if (this.closed) return
    try {
      for (const wake of [...this.record.wakes]) {
        if (only && !(wake.event?.kind === 'thread' && wake.event.threadId === only.threadId)) continue
        if (!this.record.wakes.includes(wake)) continue
        const now = this.now()
        if (!this.deps.threadExists(wake.threadId)) {
          this.drop(wake)
          continue
        }
        if (Date.parse(wake.dueAt) > now) continue
        // A wake on a pull request is read once more at its deadline: it merged between reads still counts.
        if (this.detector.atDeadline(wake)) continue
        const late = !wake.event && now - Date.parse(wake.dueAt) > LATE_MS ? clockTime(wake.dueAt) : undefined
        this.fire(wake, wake.event ? { kind: 'ended', reason: 'expired' } : null, late)
      }
    } catch (error) {
      console.warn('thread wake-ups could not be checked; the next tick tries again', { error: error instanceof Error ? error.message : String(error) })
    }
    await this.detector.check(only)
  }

  /** Posts the wake's notice to its thread's inbox, then forgets it. A failed post keeps it for the next tick (false). */
  private fire(wake: ThreadWake, fired: BotWakeFired | null, late?: string): boolean {
    const text = wakeInput({ thread: true, brief: wake.brief, setAt: wake.setAt, event: wake.event, fired, ...(late ? { late } : {}), clock: clockTime, wakeId: wake.id })
    // A time wake fired late says so on its row too ("Wake-up · was for 19:21").
    const label = !fired && late ? `${wakeFiredLabel(fired)} · was for ${late}` : wakeFiredLabel(fired)
    const payload: ThreadWakePayload = { kind: 'thread_wake', wakeId: wake.id, label, brief: wake.brief, text, attention: 'needed', ...(wake.setByRun ? { setByRun: wake.setByRun } : {}) }
    try {
      this.deps.post(wake.threadId, payload, `thread-wake:${wake.id}`, [wake.setByRun])
    } catch (error) {
      console.warn('a thread wake-up could not be delivered; the next tick tries again', { wakeId: wake.id, error: error instanceof Error ? error.message : String(error) })
      return false
    }
    this.drop(wake)
    return true
  }

  private drop(wake: ThreadWake): void {
    this.record.wakes = this.record.wakes.filter((kept) => kept !== wake)
    this.detector.forget(wake.id)
    this.persist()
    this.reportHolds()
    this.deps.changed?.(wake.threadId)
  }

  /**
   * Tells `holding` which threads' wakes keep them Waiting now, for those that changed. Each tick looks again, so a far
   * wake turns its thread Waiting within a tick of coming within `WAKE_SOON_MS`.
   */
  private reportHolds(): void {
    if (!this.started || this.closed || !this.deps.holding) return
    const now = this.now()
    const holding = new Set(this.record.wakes.filter((wake) => wakeKeepsThreadWaiting(wake, now)).map((wake) => wake.threadId))
    // Kept as told only once the telling worked: one that failed is told again at the next report.
    for (const threadId of [...this.held]) {
      if (!holding.has(threadId) && this.tellHolding(threadId, false)) this.held.delete(threadId)
    }
    for (const threadId of holding) {
      if (!this.held.has(threadId) && this.tellHolding(threadId, true)) this.held.add(threadId)
    }
  }

  private tellHolding(threadId: string, holds: boolean): boolean {
    try {
      this.deps.holding?.(threadId, holds)
      return true
    } catch (error) {
      console.warn('a thread could not be told whether its wake-ups keep it waiting', { threadId, error: error instanceof Error ? error.message : String(error) })
      return false
    }
  }

  // ---------------------------------------------------------------- the file

  private persist(): void {
    try {
      atomicWriteJsonSync(this.deps.file, this.record)
    } catch (error) {
      console.warn('thread wake-ups could not be saved', { error: error instanceof Error ? error.message : String(error) })
    }
  }
}
