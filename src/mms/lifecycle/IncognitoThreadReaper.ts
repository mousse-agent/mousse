import type { Thread } from '../../shared/types'

/**
 * Deletes incognito chats (`Thread.incognito`, issue #3164) once no window shows them.
 *
 * It works from what is, not from what happened: one check (`check`) looks at every incognito chat it knows, in any
 * state (`rootState`): listed, archived, or on its way into or out of the trash. It makes sure a delete runs for each
 * that no window shows and whose deadline has passed, and for each whose delete was committed. It runs every
 * `INCOGNITO_CHECK_MS`, at the next deadline, and soon after an event that may change the answer (a window shows or
 * leaves a thread of it, a connection closes, a chat is made, a thread goes to or comes back from the trash, a delete
 * ends). Events only make it run sooner, so a lost event, or a delete that failed or stopped halfway, is picked up by a
 * later check.
 * - The chats it knows are kept in memory: every one a full scan finds (`scanRoots`: at start, tried again every
 *   `INCOGNITO_CHECK_MS` until it succeeds, then every `INCOGNITO_RESCAN_MS` as a backstop), each made or forked since
 *   (`created`), and each a trash or restore names (`listChanged`). One is dropped once it is purged or kept. A check
 *   costs what those chats cost, never the profile's history; with none, only the backstop scan's timer runs.
 * - One deadline per chat; every thread of it (subagents, side chats, workflow agents: `rootOf`) counts with it. A
 *   window that shows the chat clears the deadline. The last window leaving sets it `INCOGNITO_LEAVE_MS` ahead. A
 *   connection that closes is owed `INCOGNITO_RECONNECT_MS`, also while another window still shows the chat, and a
 *   deadline is never sooner than what is still owed; a window showing the chat again ends what was owed. A chat no
 *   window shows that has no deadline yet (at start, one just made, one coming back from the trash, one an event was
 *   lost for) gets `INCOGNITO_RECONNECT_MS`. That wait is the only undo.
 * - A delete starts by recording itself for the whole family (`commit`): from then on it only goes forward, whatever a
 *   window shows, and nothing of it is put back. It then ends what the chat runs: what a move left halfway into or out
 *   of the trash is moved on, its questions, terminals, launches on other computers and workflow runs end (`quiesce`),
 *   then every run of every thread of it (`stop`). It then goes without archiving (`deleteForGood`). A delete that fails
 *   is tried again `INCOGNITO_RETRY_MS` later. Deletes run one at a time.
 * - A chat whose flag was cleared (it was kept) is never deleted here, nor is any thread without the flag.
 */

/**
 * Where an incognito chat is: `listed` (archived included), `committed` (its delete was recorded for the whole family:
 * it only goes forward, wherever its threads are), `returning` (on its way out of the trash), or `gone` (purged, kept,
 * or not an incognito chat).
 */
export type IncognitoRootState = 'listed' | 'committed' | 'returning' | 'gone'

export interface IncognitoReaperDeps {
  /** Every incognito chat (a root: no lineage) that is not purged, in any state: a full scan. */
  scanRoots(): readonly string[]
  /** Where the incognito chat `rootId` is, read by its id alone (`IncognitoRootState`). */
  rootState(rootId: string): IncognitoRootState
  /** The incognito chat a listed thread is, or belongs to (subagent, side chat, workflow agent); undefined for any other. */
  rootOf(threadId: string): string | undefined
  listThreads(): readonly Thread[]
  /** Whether a window shows this thread now (`ThreadResidency.isViewed`). */
  isViewed(threadId: string): boolean
  /** Records the chat's delete for its whole family (`ThreadDeleter.commit`): the commit point. */
  commit(threadId: string): void
  /** Stops every run of the thread and of every thread it owns, queued and paused ones too, and clears their queues. */
  stop(threadId: string): Promise<void>
  /**
   * Moves on what a move left halfway into or out of the trash, then ends what is not a run but would refuse the delete:
   * questions, open terminals, launches on other computers, workflow runs.
   */
  quiesce(threadId: string): Promise<void> | void
  /** Deletes the chat and its subagent threads for good, as committed, without archiving it. */
  deleteForGood(threadId: string): Promise<void>
  log?(message: string, details: Record<string, unknown>): void
  now?(): number
  timers?: {
    setTimeout(run: () => void, ms: number): unknown
    clearTimeout(handle: unknown): void
  }
}

/** How long after the last window leaves an incognito chat it is deleted: the time a window's Undo has. */
export const INCOGNITO_LEAVE_MS = 6_000
/** How long an incognito chat no window shows waits for a window to (re)connect: at start, after a lost connection, once made. */
export const INCOGNITO_RECONNECT_MS = 30_000
/** How soon a delete that was refused is tried again. */
export const INCOGNITO_RETRY_MS = 60_000
/** How often the check runs when no event asks for it sooner, and how soon a full scan that failed is tried again. */
export const INCOGNITO_CHECK_MS = 30_000
/**
 * How often a full scan finds the incognito chats again, as a backstop for one no event named (a fork published again
 * by a replay, which emits nothing): the only work that grows with the profile's history.
 */
export const INCOGNITO_RESCAN_MS = 10 * 60_000

/** What an agent in an incognito chat is told when it asks to start a thread that is not a subagent. */
/** Why an incognito chat does not run on an agent that keeps its own history (`HarnessDriver.incognito`). */
export const INCOGNITO_AGENT_REFUSAL = "This agent keeps its own history, so it can't run incognito chats."
/** The error code of that refusal, for a window to tell it apart. */
export const INCOGNITO_AGENT_CODE = 'incognito_agent_unsupported'

export const INCOGNITO_LAUNCH_REFUSAL = 'This is an incognito chat: it is deleted when the person leaves it, so it cannot start threads that would outlive it. Use a subagent (thread_create with kind "subagent") instead.'
/** What an agent in an incognito chat is told when it asks for a scheduled job or an automation. */
export const INCOGNITO_AUTOMATION_REFUSAL = 'This is an incognito chat: it is deleted when the person leaves it, so it cannot create or change scheduled jobs or automations.'
/** What an agent in an incognito chat is told when it asks to message a bot or a thread outside its own chat. */
export const INCOGNITO_SEND_REFUSAL = 'This is an incognito chat: what is said in it stays in it, so it cannot message bots or change threads outside this chat. Tell the person instead.'

/** Why a window stopped showing a thread (`ThreadResidency.onViewChange`). */
export type ViewEndCause = 'left' | 'connection-closed'

export class IncognitoThreadReaper {
  /** The incognito chats it knows (roots): found by a scan, made or forked since, named by a trash or restore; dropped once purged or kept. */
  private readonly roots = new Set<string>()
  /** Each chat's deadline: when it may be deleted, and the wait it was given (`pending`). None while a window shows it. */
  private readonly deadlines = new Map<string, { at: number; wait: number }>()
  /** When a committed delete that failed is tried again, by chat. */
  private readonly retryAt = new Map<string, number>()
  /** Until when windows whose connection closed are owed a wait, by chat. */
  private readonly owedUntil = new Map<string, number>()
  /** The delete running or waiting its turn for a chat, at most one. `stop` waits for them, so none outlives the profile's storage. */
  private readonly active = new Map<string, Promise<void>>()
  /**
   * The last delete asked for: each waits for the one before it. Two chats' moves through the trash at once refuse each
   * other's purge (the files a purge froze change, a peer's folder cannot be proven), as the expiry pass's one at a time
   * avoids.
   */
  private turn: Promise<void> = Promise.resolve()
  /** Chats whose last refusal was logged, so a delete refused every minute is logged once. */
  private readonly reported = new Set<string>()
  private stopped = true
  /** When the next full scan is due: at start, `INCOGNITO_CHECK_MS` after one that failed, `INCOGNITO_RESCAN_MS` after one that did not. */
  private scanAt = 0
  private timer: unknown
  private timerAt = Infinity

  constructor(private readonly deps: IncognitoReaperDeps) {}

  private get clock() {
    return this.deps.timers ?? { setTimeout: (run: () => void, ms: number) => setTimeout(run, ms), clearTimeout: (handle: unknown) => clearTimeout(handle as NodeJS.Timeout) }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /** The service started: the check runs now, with a full scan first, so each incognito chat gets its deadline. */
  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.scanAt = this.now()
    this.check()
  }

  /**
   * No check runs and no delete starts; one already on its way stops at its next step (its record stays, so the next
   * start finishes it) and is waited for, so the profile closes its storage after it (`MmsProfileServices.finishStop`).
   */
  async stop(): Promise<void> {
    this.stopped = true
    this.disarm()
    await Promise.allSettled([...this.active.values()])
  }

  /** The chats waiting for their deadline, by id, each with the wait it was given in ms (tests, diagnostics). */
  pending(): Record<string, number> {
    const now = this.now()
    return Object.fromEntries([...this.deadlines].filter(([, { at }]) => at > now).map(([threadId, { wait }]) => [threadId, wait]))
  }

  /** A thread was made: an incognito chat no window shows yet is deleted unless one shows it within the grace. */
  created(thread: Thread): void {
    if (this.stopped || thread.incognito !== true || thread.lineage) return
    this.roots.add(thread.id)
    if (!this.familyViewed(thread.id)) this.setDeadline(thread.id, INCOGNITO_RECONNECT_MS)
    this.nudge()
  }

  /**
   * A thread went to or came back from the trash, or was purged (`ThreadDataStore` `list-changed`, `wholeList`): one it
   * does not know is looked up by its id and kept when it is an incognito chat, whatever step of the move it is at, and
   * the check runs soon.
   */
  listChanged(threadId?: string): void {
    if (this.stopped) return
    if (threadId && !this.roots.has(threadId) && this.stateOf(threadId) !== 'gone') this.roots.add(threadId)
    this.nudge()
  }

  /**
   * A window started or stopped showing `threadId` (`ThreadResidency.onViewChange`). A window whose connection closed is
   * owed the wait for its return even while another window still shows the thread (`viewed` true).
   */
  viewChanged(threadId: string, viewed: boolean, cause: ViewEndCause = 'left'): void {
    if (this.stopped) return
    const root = this.rootOf(threadId)
    if (!root) return
    this.roots.add(root)
    if (cause === 'connection-closed') {
      const until = this.now() + INCOGNITO_RECONNECT_MS
      if ((this.owedUntil.get(root) ?? 0) < until) this.owedUntil.set(root, until)
    }
    if (viewed && cause !== 'connection-closed') {
      // Shown: no deadline, and a window that dropped may be the one that came back.
      this.deadlines.delete(root)
      this.owedUntil.delete(root)
    } else if (!viewed && !this.familyViewed(root)) {
      this.setDeadline(root, cause === 'connection-closed' ? INCOGNITO_RECONNECT_MS : INCOGNITO_LEAVE_MS)
    }
    this.nudge()
  }

  /**
   * Deletes the chat now if no window shows it (or its delete was committed), whatever its deadline (tests). Resolves once
   * the delete ended or failed; a delete already on its way is that one.
   */
  reap(rootId: string): Promise<void> {
    const running = this.active.get(rootId)
    if (running) return running
    const state = this.stateOf(rootId)
    if (this.stopped || state === 'gone' || (state !== 'committed' && this.familyViewed(rootId))) return Promise.resolve()
    this.roots.add(rootId)
    this.deadlines.set(rootId, { at: this.now(), wait: 0 })
    return this.ensureDeleting(rootId)
  }

  /**
   * The check, over the chats it knows: one whose delete was committed has it running; any other no window shows gets a
   * deadline, and each whose deadline passed has a delete running. A chat that is gone (purged, kept) is dropped. A full
   * scan comes first when one is due. Then it sleeps until the next deadline or `INCOGNITO_CHECK_MS`; with no chat, until
   * the next scan.
   */
  check(): void {
    if (this.stopped) return
    const now = this.now()
    if (now >= this.scanAt) this.scan(now)
    let next = this.scanAt
    if (this.roots.size) next = Math.min(next, now + INCOGNITO_CHECK_MS)
    // Which chats a window shows, read once for the whole check. Unknown (the list could not be read), no chat whose
    // delete is not committed yet starts one: a failed read is not "nobody looks".
    let shown: Set<string> | undefined
    try {
      shown = this.roots.size ? this.shownRoots() : new Set<string>()
    } catch (error) {
      this.deps.log?.('the threads windows show could not be read; checked again soon', { error: error instanceof Error ? error.message : String(error) })
    }
    for (const root of [...this.roots]) {
      try {
        const state = this.stateOf(root)
        if (state === 'gone') {
          if (!this.active.has(root)) this.drop(root)
          continue
        }
        if (state === 'committed') {
          // Whatever a window shows; one that failed is tried again once its retry wait passed.
          const retry = this.retryAt.get(root) ?? 0
          if (retry > now) next = Math.min(next, retry)
          else void this.ensureDeleting(root) // handles its own errors
          continue
        }
        if (!shown) continue
        if (shown.has(root) || this.deps.isViewed(root)) {
          this.deadlines.delete(root)
          continue
        }
        const deadline = this.deadlines.get(root) ?? this.setDeadline(root, INCOGNITO_RECONNECT_MS)
        if (deadline.at > now) next = Math.min(next, deadline.at)
        else void this.ensureDeleting(root) // handles its own errors
      } catch (error) {
        this.deps.log?.('an incognito chat could not be checked; checked again soon', { threadId: root, error: error instanceof Error ? error.message : String(error) })
      }
    }
    this.arm(next)
  }

  /** A full scan (`scanRoots`); one that fails is tried again `INCOGNITO_CHECK_MS` later, not at once. */
  private scan(now: number): void {
    try {
      for (const root of this.deps.scanRoots()) this.roots.add(root)
      this.scanAt = now + INCOGNITO_RESCAN_MS
    } catch (error) {
      this.scanAt = now + INCOGNITO_CHECK_MS
      this.deps.log?.('the incognito chats could not be listed; tried again soon', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** The check runs soon; with no chat, there is nothing to check until the next scan. */
  private nudge(): void {
    if (!this.roots.size && !this.active.size) return
    this.arm(this.now())
  }

  private arm(at: number): void {
    if (this.stopped || (this.timer !== undefined && this.timerAt <= at)) return
    this.disarm()
    const handle = this.clock.setTimeout(() => {
      if (this.timer !== handle) return
      this.timer = undefined
      this.timerAt = Infinity
      this.check()
    }, Math.max(0, at - this.now()))
    ;(handle as { unref?: () => void } | undefined)?.unref?.()
    this.timer = handle
    this.timerAt = at
  }

  private disarm(): void {
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer)
    this.timer = undefined
    this.timerAt = Infinity
  }

  /** At least `wait` from now, and never sooner than what a window whose connection closed is still owed. */
  private setDeadline(rootId: string, wait: number): { at: number; wait: number } {
    const now = this.now()
    const owed = this.owedUntil.get(rootId) ?? 0
    if (owed <= now) this.owedUntil.delete(rootId)
    const at = Math.max(now + wait, owed)
    const deadline = { at, wait: at - now }
    this.deadlines.set(rootId, deadline)
    return deadline
  }

  /** Purged or kept: nothing more to do for it. */
  private drop(rootId: string): void {
    this.roots.delete(rootId)
    this.retryAt.delete(rootId)
    this.deadlines.delete(rootId)
    this.owedUntil.delete(rootId)
    this.reported.delete(rootId)
  }

  /** As `rootState`; a lookup that fails keeps the chat as it is (`returning`), checked again later. */
  private stateOf(rootId: string): IncognitoRootState {
    try {
      return this.deps.rootState(rootId)
    } catch {
      return 'returning'
    }
  }

  /** As `rootOf`; a lookup that fails is no chat. */
  private rootOf(threadId: string): string | undefined {
    try {
      return this.deps.rootOf(threadId)
    } catch {
      return undefined
    }
  }

  /** The chats a window shows, by root: a window shows one of their listed threads. Read once per check. */
  private shownRoots(): Set<string> {
    const shown = new Set<string>()
    for (const thread of this.deps.listThreads()) {
      if (!this.deps.isViewed(thread.id)) continue
      const root = this.rootOf(thread.id)
      if (root) shown.add(root)
    }
    return shown
  }

  /** Whether a window shows the chat or any thread of it. */
  private familyViewed(rootId: string): boolean {
    if (this.deps.isViewed(rootId)) return true
    return this.deps.listThreads().some((thread) => thread.id !== rootId && this.deps.isViewed(thread.id) && this.rootOf(thread.id) === rootId)
  }

  /**
   * Whether the chat's delete may start now: it was committed, or its deadline passed, no window shows it, and it was not
   * kept (flag cleared).
   */
  private due(rootId: string): boolean {
    if (this.stopped) return false
    const state = this.stateOf(rootId)
    if (state === 'committed') return true
    if (state === 'gone') return false
    const deadline = this.deadlines.get(rootId)
    if (!deadline || deadline.at > this.now()) return false
    try {
      return !this.familyViewed(rootId)
    } catch {
      return false
    }
  }

  /** At most one delete per chat, and one at a time: a second one asked for while it runs or waits is that one. */
  private ensureDeleting(rootId: string): Promise<void> {
    const running = this.active.get(rootId)
    if (running) return running
    // Never rejects: `deleteNow` reports a refused delete itself, and anything else that throws is logged here.
    const deleting = this.turn
      .then(() => this.deleteNow(rootId))
      .finally(() => {
        this.active.delete(rootId)
        // The check decides again: a delete that failed is tried again, one that ended leaves the chat gone.
        this.nudge()
      })
      .catch((error: unknown) => {
        this.deps.log?.('an incognito chat\'s delete ended with an error; the check tries again', { threadId: rootId, error: error instanceof Error ? error.message : String(error) })
      })
    this.active.set(rootId, deleting)
    this.turn = deleting
    return deleting
  }

  private async deleteNow(rootId: string): Promise<void> {
    // The wait before this is the only undo: shown again, or the service stopping, while it waited its turn, it does not start.
    if (!this.due(rootId)) return
    try {
      // The commit point: recorded for the whole family before anything of it ends or moves. From here it only goes
      // forward; a step the service's stop cuts short is finished by the next start.
      this.deps.commit(rootId)
      await this.deps.quiesce(rootId)
      if (this.stopped) return
      await this.deps.stop(rootId)
      if (this.stopped) return
      await this.deps.quiesce(rootId)
      if (this.stopped) return
      await this.deps.deleteForGood(rootId)
      this.drop(rootId)
    } catch (error) {
      if (this.stopped) return
      this.retryAt.set(rootId, this.setDeadline(rootId, INCOGNITO_RETRY_MS).at)
      if (!this.reported.has(rootId)) {
        this.reported.add(rootId)
        this.deps.log?.('an incognito chat could not be deleted yet; it is tried again', { threadId: rootId, error: error instanceof Error ? error.message : String(error) })
      }
    }
  }
}
