import type { Thread } from '../../shared/types'

/**
 * Deletes incognito chats (`Thread.incognito`, issue #3164) once no window shows them.
 *
 * - A chat is kept while a window shows it or any thread of its family (a subagent, a side chat). When the last window
 *   leaves it, it is deleted `INCOGNITO_LEAVE_MS` later; a window that shows it again before then keeps it.
 * - A window whose connection closed without leaving it first (the connection dropped, or the service restarted) may
 *   open it again: it is owed `INCOGNITO_RECONNECT_MS`, also while another window still shows the chat, and the delete
 *   waits at least that long. So does every incognito chat when the service starts, one just made that no window shows
 *   yet, and one put back from the trash. A window closing or quitting leaves its chats first
 *   (`GuiMmsController.closeWindowSession`).
 * - Only the newest wait deletes: a window that shows the chat again, or a newer leave, makes a delete already on its
 *   way stop before any thread of the chat goes to the trash (`deleteForGood`'s `keep`, asked right before each).
 * - Before the delete, what it runs ends: its questions, terminals, launches on other computers and workflow runs
 *   (`quiesce`), then every run of every thread of the family, queued and paused ones too (`stop`). The delete then goes
 *   without archiving (`deleteForGood`), its subagents and side chats with it. A delete that is refused is tried again
 *   every `INCOGNITO_RETRY_MS` while the chat stays unshown.
 * - A chat whose flag was cleared (it was kept) is never deleted here, nor is any thread without the flag.
 */
export interface IncognitoReaperDeps {
  getThread(threadId: string): Thread | undefined
  listThreads(): readonly Thread[]
  /** Whether a window shows this thread now (`ThreadResidency.isViewed`). */
  isViewed(threadId: string): boolean
  /** Stops every run of the thread and of every thread it owns, queued and paused ones too, and clears their queues. */
  stop(threadId: string): Promise<void>
  /** Ends what is not a run but would refuse the delete: questions, open terminals, launches on other computers, workflow runs. */
  quiesce(threadId: string): Promise<void> | void
  /**
   * Deletes the thread and its subagent threads for good, without archiving it. `keep` is asked right before each thread
   * goes to the trash; when it answers true the delete stops there and puts back what it moved.
   */
  deleteForGood(threadId: string, keep: () => boolean): Promise<void>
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

/** What an agent in an incognito chat is told when it asks to start a thread that is not a subagent. */
export const INCOGNITO_LAUNCH_REFUSAL = 'This is an incognito chat: it is deleted when the person leaves it, so it cannot start threads that would outlive it. Use a subagent (thread_create with kind "subagent") instead.'
/** What an agent in an incognito chat is told when it asks for a scheduled job or an automation. */
export const INCOGNITO_AUTOMATION_REFUSAL = 'This is an incognito chat: it is deleted when the person leaves it, so it cannot create or change scheduled jobs or automations.'
/** What an agent in an incognito chat is told when it asks to message a bot or a thread outside its own chat. */
export const INCOGNITO_SEND_REFUSAL = 'This is an incognito chat: what is said in it stays in it, so it cannot message bots or change threads outside this chat. Tell the person instead.'

/** Why a window stopped showing a thread (`ThreadResidency.onViewChange`). */
export type ViewEndCause = 'left' | 'connection-closed'

export class IncognitoThreadReaper {
  /** The delete each chat waits for: its timer, and the wait it was given. */
  private readonly timers = new Map<string, { handle: unknown; ms: number }>()
  /** Bumped by every new wait and every showing again: only a delete started by the newest wait goes ahead. */
  private readonly generations = new Map<string, number>()
  /** Until when a chat is owed a wait: a window whose connection closed may still show it again by then. */
  private readonly owedUntil = new Map<string, number>()
  /** The deletes on their way, by chat: `stop` waits for them, so none outlives the profile's storage. */
  private readonly active = new Map<string, Promise<void>>()
  /** Chats whose last refusal was logged, so a delete refused every minute is logged once. */
  private readonly reported = new Set<string>()
  private stopped = true

  constructor(private readonly deps: IncognitoReaperDeps) {}

  private get clock() {
    return this.deps.timers ?? { setTimeout: (run: () => void, ms: number) => setTimeout(run, ms), clearTimeout: (handle: unknown) => clearTimeout(handle as NodeJS.Timeout) }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /** The service started: every incognito chat no window shows is deleted unless a window shows it within the grace. */
  start(): void {
    if (!this.stopped) return
    this.stopped = false
    for (const thread of this.deps.listThreads()) {
      if (thread.incognito === true && !thread.lineage && !this.familyViewed(thread.id)) this.schedule(thread.id, INCOGNITO_RECONNECT_MS)
    }
  }

  /**
   * No new delete starts; one already on its way stops at its next look (`current`, also asked right before the trash)
   * and is waited for, so the profile closes its storage after it (`MmsProfileServices.finishStop`).
   */
  async stop(): Promise<void> {
    this.stopped = true
    for (const { handle } of this.timers.values()) this.clock.clearTimeout(handle)
    this.timers.clear()
    await Promise.allSettled([...this.active.values()])
  }

  /** The chats a delete waits for, by id, each with the wait it was given in ms (tests, diagnostics). */
  pending(): Record<string, number> {
    return Object.fromEntries([...this.timers].map(([threadId, { ms }]) => [threadId, ms]))
  }

  /** A thread was made: an incognito chat no window shows yet is deleted unless one shows it within the grace. */
  created(thread: Thread): void {
    if (this.stopped || thread.incognito !== true || thread.lineage) return
    if (!this.familyViewed(thread.id)) this.schedule(thread.id, INCOGNITO_RECONNECT_MS)
  }

  /**
   * A thread is listed again (put back from the trash, as a delete that failed puts it back): an incognito chat no window
   * shows is deleted again, never left listed or in Archived.
   */
  listedAgain(threadId: string): void {
    if (this.stopped || this.active.has(threadId) || this.timers.has(threadId)) return
    const thread = this.safeThread(threadId)
    if (thread?.incognito !== true || thread.lineage || this.familyViewed(threadId)) return
    this.schedule(threadId, INCOGNITO_RECONNECT_MS)
  }

  /**
   * A window started or stopped showing `threadId` (`ThreadResidency.onViewChange`). A window whose connection closed is
   * owed the wait for its return even while another window still shows the thread (`viewed` true).
   */
  viewChanged(threadId: string, viewed: boolean, cause: ViewEndCause = 'left'): void {
    if (this.stopped) return
    const root = this.incognitoRoot(threadId)
    if (!root) return
    if (cause === 'connection-closed') this.owe(root, INCOGNITO_RECONNECT_MS)
    if (viewed) {
      this.cancel(root)
      return
    }
    if (this.familyViewed(root)) return
    this.schedule(root, cause === 'connection-closed' ? INCOGNITO_RECONNECT_MS : INCOGNITO_LEAVE_MS)
  }

  private owe(rootId: string, ms: number): void {
    const until = this.now() + ms
    if ((this.owedUntil.get(rootId) ?? 0) < until) this.owedUntil.set(rootId, until)
  }

  /** The incognito chat `threadId` is, or belongs to; undefined for any other thread. */
  private incognitoRoot(threadId: string): string | undefined {
    const thread = this.safeThread(threadId)
    if (!thread) return undefined
    const rootId = thread.lineage?.rootThreadId ?? thread.id
    const root = rootId === thread.id ? thread : this.safeThread(rootId)
    if (!root || root.incognito !== true) return undefined
    return root.id
  }

  private safeThread(threadId: string): Thread | undefined {
    try {
      return this.deps.getThread(threadId)
    } catch {
      return undefined
    }
  }

  /** Whether a window shows the chat or any thread below it. */
  private familyViewed(rootId: string): boolean {
    if (this.deps.isViewed(rootId)) return true
    return this.deps.listThreads().some((thread) => thread.lineage?.rootThreadId === rootId && thread.id !== rootId && this.deps.isViewed(thread.id))
  }

  private generationOf(rootId: string): number {
    return this.generations.get(rootId) ?? 0
  }

  private bump(rootId: string): void {
    this.generations.set(rootId, this.generationOf(rootId) + 1)
  }

  /** Waits at least `ms`, and as long as any window whose connection closed is still owed (`owe`). */
  private schedule(rootId: string, ms: number): void {
    this.cancel(rootId)
    const owed = (this.owedUntil.get(rootId) ?? 0) - this.now()
    if (owed <= 0) this.owedUntil.delete(rootId)
    const wait = Math.max(ms, owed)
    const handle = this.clock.setTimeout(() => {
      if (this.timers.get(rootId)?.handle !== handle) return
      this.timers.delete(rootId)
      void this.reap(rootId)
    }, wait)
    ;(handle as { unref?: () => void } | undefined)?.unref?.()
    this.timers.set(rootId, { handle, ms: wait })
  }

  /** No wait for the chat now; a delete already on its way stops before the trash. */
  private cancel(rootId: string): void {
    this.bump(rootId)
    const timer = this.timers.get(rootId)
    if (!timer) return
    this.clock.clearTimeout(timer.handle)
    this.timers.delete(rootId)
  }

  /** Whether the chat may be deleted now: still incognito, still listed, still unshown. */
  private stillDue(rootId: string): boolean {
    if (this.stopped) return false
    try {
      return this.deps.getThread(rootId)?.incognito === true && !this.familyViewed(rootId)
    } catch {
      return false
    }
  }

  /**
   * Deletes the chat now (tests call it through the timer). Resolves once the delete ended, was refused, or was kept; a
   * second call while one is on its way gets that one.
   */
  reap(rootId: string): Promise<void> {
    const onItsWay = this.active.get(rootId)
    if (onItsWay) return onItsWay
    // Only the newest wait deletes: a window showing the chat again, or a newer leave, keeps this delete from going ahead.
    const generation = this.generationOf(rootId)
    const current = (): boolean => this.generationOf(rootId) === generation && this.stillDue(rootId)
    if (!current()) return Promise.resolve()
    const deleting = this.deleteNow(rootId, current).finally(() => this.active.delete(rootId))
    this.active.set(rootId, deleting)
    return deleting
  }

  private async deleteNow(rootId: string, current: () => boolean): Promise<void> {
    try {
      await this.deps.quiesce(rootId)
      await this.deps.stop(rootId)
      await this.deps.quiesce(rootId)
      if (!current()) return
      // Asked again right before each thread of it goes to the trash: a window may show it while the delete waits.
      await this.deps.deleteForGood(rootId, () => !current())
      this.reported.delete(rootId)
      this.owedUntil.delete(rootId)
      this.generations.delete(rootId)
    } catch (error) {
      // Kept (shown again, or a newer wait deletes it): nothing to report or retry.
      if (!current()) return
      if (!this.reported.has(rootId)) {
        this.reported.add(rootId)
        this.deps.log?.('an incognito chat could not be deleted yet; it is tried again', { threadId: rootId, error: error instanceof Error ? error.message : String(error) })
      }
      if (!this.timers.has(rootId)) this.schedule(rootId, INCOGNITO_RETRY_MS)
    }
  }
}
