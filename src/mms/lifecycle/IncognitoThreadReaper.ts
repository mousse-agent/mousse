import type { Thread } from '../../shared/types'

/**
 * Deletes incognito chats (`Thread.incognito`, issue #3164) once no window shows them.
 *
 * - A chat is kept while a window shows it or any thread of its family (a subagent, a side chat). When the last window
 *   leaves it, it is deleted `INCOGNITO_LEAVE_MS` later; a window that shows it again before then keeps it.
 * - A window whose connection closed without leaving it first (the connection dropped, or the service restarted) may
 *   open it again: such a chat waits `INCOGNITO_RECONNECT_MS`, as does every incognito chat when the service starts and
 *   one just made that no window shows yet. A window closing or quitting leaves its chats first
 *   (`GuiMmsController.closeWindowSession`).
 * - Before the delete, what it runs ends: its questions, terminals and remote launches (`quiesce`), then its runs and
 *   its subagents' runs (`stop`). The delete then goes without archiving (`deleteForGood`), its subagents and side
 *   chats with it. A delete that is refused is tried again every `INCOGNITO_RETRY_MS` while the chat stays unshown.
 * - A chat whose flag was cleared (it was kept) is never deleted here, nor is any thread without the flag.
 */
export interface IncognitoReaperDeps {
  getThread(threadId: string): Thread | undefined
  listThreads(): readonly Thread[]
  /** Whether a window shows this thread now (`ThreadResidency.isViewed`). */
  isViewed(threadId: string): boolean
  /** An active turn or run in the thread or any thread it owns. */
  runInProgress(threadId: string): boolean
  /** Stops every run in the thread and the threads it owns, and clears their queues. */
  stop(threadId: string): Promise<void>
  /** Ends what is not a run but would refuse the delete: questions, open terminals, launches on other computers. */
  quiesce(threadId: string): Promise<void> | void
  /** Deletes the thread and its subagent threads for good, without archiving it. */
  deleteForGood(threadId: string): Promise<void>
  log?(message: string, details: Record<string, unknown>): void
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
  private readonly deleting = new Set<string>()
  /** Chats whose last refusal was logged, so a delete refused every minute is logged once. */
  private readonly reported = new Set<string>()
  private stopped = true

  constructor(private readonly deps: IncognitoReaperDeps) {}

  private get clock() {
    return this.deps.timers ?? { setTimeout: (run: () => void, ms: number) => setTimeout(run, ms), clearTimeout: (handle: unknown) => clearTimeout(handle as NodeJS.Timeout) }
  }

  /** The service started: every incognito chat no window shows is deleted unless a window shows it within the grace. */
  start(): void {
    if (!this.stopped) return
    this.stopped = false
    for (const thread of this.deps.listThreads()) {
      if (thread.incognito === true && !thread.lineage && !this.familyViewed(thread.id)) this.schedule(thread.id, INCOGNITO_RECONNECT_MS)
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const { handle } of this.timers.values()) this.clock.clearTimeout(handle)
    this.timers.clear()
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

  /** A window started or stopped showing `threadId` (`ThreadResidency.onViewChange`). */
  viewChanged(threadId: string, viewed: boolean, cause: ViewEndCause = 'left'): void {
    if (this.stopped) return
    const root = this.incognitoRoot(threadId)
    if (!root) return
    if (viewed) {
      this.cancel(root)
      return
    }
    if (this.familyViewed(root)) return
    this.schedule(root, cause === 'connection-closed' ? INCOGNITO_RECONNECT_MS : INCOGNITO_LEAVE_MS)
  }

  /** The incognito chat `threadId` is, or belongs to; undefined for any other thread. */
  private incognitoRoot(threadId: string): string | undefined {
    const thread = this.deps.getThread(threadId)
    if (!thread) return undefined
    const rootId = thread.lineage?.rootThreadId ?? thread.id
    const root = rootId === thread.id ? thread : this.deps.getThread(rootId)
    if (!root || root.incognito !== true) return undefined
    return root.id
  }

  /** Whether a window shows the chat or any thread below it. */
  private familyViewed(rootId: string): boolean {
    if (this.deps.isViewed(rootId)) return true
    return this.deps.listThreads().some((thread) => thread.lineage?.rootThreadId === rootId && thread.id !== rootId && this.deps.isViewed(thread.id))
  }

  private schedule(rootId: string, ms: number): void {
    this.cancel(rootId)
    const handle = this.clock.setTimeout(() => {
      if (this.timers.get(rootId)?.handle !== handle) return
      this.timers.delete(rootId)
      void this.reap(rootId)
    }, ms)
    ;(handle as { unref?: () => void } | undefined)?.unref?.()
    this.timers.set(rootId, { handle, ms })
  }

  private cancel(rootId: string): void {
    const timer = this.timers.get(rootId)
    if (!timer) return
    this.clock.clearTimeout(timer.handle)
    this.timers.delete(rootId)
  }

  /** Whether the chat may be deleted now: still incognito, still listed, still unshown. */
  private stillDue(rootId: string): boolean {
    return !this.stopped && this.deps.getThread(rootId)?.incognito === true && !this.familyViewed(rootId)
  }

  /** Deletes the chat now (tests call it through the timer). Resolves once the delete ended or was refused. */
  async reap(rootId: string): Promise<void> {
    if (!this.stillDue(rootId) || this.deleting.has(rootId)) return
    this.deleting.add(rootId)
    try {
      await this.deps.quiesce(rootId)
      if (this.deps.runInProgress(rootId)) {
        await this.deps.stop(rootId)
        await this.deps.quiesce(rootId)
      }
      // A window that showed it again meanwhile keeps it: nothing of it was removed yet.
      if (!this.stillDue(rootId)) return
      await this.deps.deleteForGood(rootId)
      this.reported.delete(rootId)
    } catch (error) {
      if (!this.reported.has(rootId)) {
        this.reported.add(rootId)
        this.deps.log?.('an incognito chat could not be deleted yet; it is tried again', { threadId: rootId, error: error instanceof Error ? error.message : String(error) })
      }
      if (this.stillDue(rootId) && !this.timers.has(rootId)) this.schedule(rootId, INCOGNITO_RETRY_MS)
    } finally {
      this.deleting.delete(rootId)
    }
  }
}
