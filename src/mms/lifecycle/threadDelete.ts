import type { Starter } from '../../shared/access'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { DomainRpcError } from '../protocol/domainRegistry'
import type { TaskLifecycleRecord } from '../../shared/resourceLifecycle'
import type { Thread } from '../../shared/types'
import type { ResourceLifecycleStore } from './ResourceLifecycleStore'
import { deleteStep } from './deleteTiming'

/**
 * Deleting a thread for good, with its subagent threads. A thread is archived first. The delete:
 *
 * 1. checks the whole request before anything changes: the thread is archived, its generation is the one asked for,
 *    and nothing runs in it or its subagent threads (`ThreadDeleteDeps.assertIdle`); a refusal changes nothing;
 * 2. records the delete for the whole family at once: each thread's lifecycle record says `deleting`, a fence no writer
 *    passes, which every later step and the next start read;
 * 3. hands the threads' worktrees to the worktree list as the deleted thread's (`handWorktrees`): storage cleanup saves
 *    and deletes them soon, and the saved work stays until the person forgets it;
 * 4. moves each thread's folder aside into the trash (`moveAside`), answers, and deletes the threads' data in the
 *    background (`finishPending`).
 *
 * Nothing of a thread is deleted until its worktrees are the deleted thread's. A delete a stop cut short is finished at
 * the next start for every thread whose record says `deleting`, so no other record of the delete is kept. A thread in
 * the trash an older version kept (`trashed`) is never deleted here: the start puts it back in Archived.
 */

export const ARCHIVE_BEFORE_DELETE = 'Archive the thread before deleting it.'

/** How long a step refused for a passing reason is tried again; a refusal still there after it is reported. */
export const BUSY_RETRY_MS = 5_000

/** How long the background delete waits after a delete answered, so its reply and the lists it changed go out first. */
const FINISH_AFTER_REPLY_MS = 150
/**
 * A thread whose data could not all be deleted (a file another program holds open) is tried again this much later, a
 * few times; after that its folder waits in the trash for the next start.
 */
const RETRY_AFTER_MS = 60_000
const RETRIES = 3

export interface DeleteOptions {
  /**
   * Mousse's own delete (a deleted bot's home thread, a failed pull-request start): the thread is archived first
   * instead of the delete being refused.
   */
  internal?: boolean
  /** The thread's expiry passed, or an incognito chat nobody shows (`IncognitoThreadReaper`): it goes where it is, never archived first. */
  expiry?: boolean
  /** Asked once more as the delete is recorded, after any wait: false refuses it. */
  allowed?: () => boolean
  operationId?: string
  expectedGeneration?: number
  /** Who deletes it: what it started on other computers is stopped there only as theirs. */
  by?: Starter
}

/** Who a deleted thread's worktrees belong to now: the thread the person deleted, by its id and name. */
export interface DeletedThread { threadId: string; name: string }

export interface ThreadDeleteDeps {
  store: ResourceLifecycleStore
  getThread(threadId: string): Thread | undefined
  listThreads(): Thread[]
  /** Archives a thread a person started; a subagent thread or an owned thread is left as it is. */
  archive(threadId: string): void
  /**
   * Refuses while anything runs in these threads or the threads they own, or other work the delete touches: a turn, a
   * terminal, a question, an agent, chat or workflow, a thread they launched, the profile shutting down
   * (`MmsProfileServices.assertDeletable`).
   */
  assertIdle(threadIds: readonly string[]): void
  /**
   * Waits up to `budgetMs` for the requests this delete touches to settle: the profile's, and those of its threads. The
   * move refuses while one is in flight, and a window still shows the thread for a moment, so its reads keep arriving.
   */
  settle?(threadId: string, budgetMs: number): Promise<void>
  /**
   * Moves the folder of a thread whose record says `deleting` into the trash (`ResourceLifecycleCoordinator.trash`), or
   * finishes a move a stop cut short; it stays `deleting`.
   */
  moveAside(threadId: string, operationId?: string, by?: Starter): Promise<TaskLifecycleRecord>
  /** Puts a thread an older version left in its trash back where it was (`ResourceLifecycleCoordinator.restore`). */
  restore(threadId: string): Promise<unknown>
  /**
   * Hands every worktree of these threads (and their workflow agents) on the worktree list to `owner`. `complete`: the
   * list's start check (which adds worktrees an older version made) has run first, as before any data of them goes.
   */
  handWorktrees(threadIds: readonly string[], owner: DeletedThread, options?: { complete?: boolean }): Promise<void>
  /** Tells storage cleanup that worktrees were handed over, so it saves and deletes them soon. */
  worktreesHanded?(): void
  /**
   * Deletes what the thread keeps outside its folder (copies of its files, its rows in the run database, its scheduled
   * jobs and workflow records). Safe to run again; a failure leaves the thread's folder aside for the next try.
   */
  removeOwnData(taskId: string, location: string): Promise<void>
  /** Told once a thread's data is gone and its record says purged (search rows, runtime, caches). */
  purged(record: TaskLifecycleRecord): Promise<void> | void
  log?(message: string, details: Record<string, unknown>): void
}

/**
 * A refusal that ends by itself within moments: another request in flight (a window's read of the thread it still
 * shows), or a thread's lease its stopped turn is letting go. Work that stays (a terminal, a question, an agent, a
 * workflow, another thread's turn) is refused at once.
 */
function isPassingBusy(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'LeaseBusyError') return true
  const code = (error as { code?: unknown }).code
  return (code === 'busy' || code === 'profile_busy') && /requests are still active/.test(error.message)
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

export class ThreadDeleter {
  /** Incognito chats whose delete started (`commit`): from then on it only goes forward, whatever a window does. */
  private readonly committedRoots = new Set<string>()
  /** Threads moved aside whose data the background delete still has to delete. */
  private readonly queue = new Set<string>()
  private draining?: Promise<void>
  private stopped = false
  /** Threads whose background delete failed, with how many times, and the timer that tries them again. */
  private readonly failures = new Map<string, number>()
  private retry?: ReturnType<typeof setTimeout>

  constructor(private readonly deps: ThreadDeleteDeps, private readonly busyRetryMs = BUSY_RETRY_MS) {}

  /** Records that an incognito chat's delete started, for the chat and every thread of it. */
  commit(threadId: string): void {
    this.committedRoots.add(threadId)
    for (const id of this.subagentsOf(threadId)) this.committedRoots.add(id)
  }

  /** Whether an incognito chat's delete started (`commit`), or the thread's delete is recorded or done. */
  committed(taskId: string): boolean {
    if (this.committedRoots.has(taskId)) return true
    const state = this.deps.store.get(taskId)?.state
    return state === 'deleting' || state === 'purged'
  }

  private isArchived(thread: Pick<Thread, 'id' | 'archivedAt' | 'lineage'>): boolean {
    if (thread.archivedAt) return true
    const root = thread.lineage?.rootThreadId
    return Boolean(root && root !== thread.id && this.deps.getThread(root)?.archivedAt)
  }

  /**
   * The listed subagent threads under `threadId`, deepest first. One a thread of the family owns (`parentTaskId`)
   * moves with its owner's delete and is not listed here.
   */
  subagentsOf(threadId: string): string[] {
    const children = new Map<string, string[]>()
    for (const thread of this.deps.listThreads()) {
      const parent = thread.lineage?.parentThreadId
      if (parent && parent !== thread.id) children.set(parent, [...children.get(parent) ?? [], thread.id])
    }
    const family = new Set([threadId]), order: string[] = []
    const visit = (id: string): void => {
      for (const child of children.get(id) ?? []) {
        if (family.has(child)) continue
        family.add(child)
        visit(child)
        order.push(child)
      }
    }
    visit(threadId)
    return order.filter((id) => !this.ownedWithin(id, family))
  }

  /** True when `taskId`'s lifecycle owner chain reaches one of `ids`: it moves and goes with that owner. */
  private ownedWithin(taskId: string, ids: ReadonlySet<string>): boolean {
    const seen = new Set<string>()
    for (let owner = this.deps.store.get(taskId)?.parentTaskId; owner && !seen.has(owner); owner = this.deps.store.get(owner)?.parentTaskId) {
      if (ids.has(owner)) return true
      seen.add(owner)
    }
    return false
  }

  /** The threads `taskId` owns (`parentTaskId`), however deep, deepest first, that are not gone yet. */
  private ownedBy(taskId: string): TaskLifecycleRecord[] {
    const records = this.deps.store.list()
    const children = new Map<string, TaskLifecycleRecord[]>()
    for (const record of records) {
      if (record.parentTaskId && record.state !== 'purged') children.set(record.parentTaskId, [...children.get(record.parentTaskId) ?? [], record])
    }
    const order: TaskLifecycleRecord[] = [], seen = new Set([taskId])
    const visit = (id: string): void => {
      for (const child of children.get(id) ?? []) {
        if (seen.has(child.taskId)) continue
        seen.add(child.taskId)
        visit(child.taskId)
        order.push(child)
      }
    }
    visit(taskId)
    return order
  }

  /**
   * Runs a step that refuses while the profile is busy once other requests settled, and again while it is refused for a
   * passing reason, until `busyRetryMs` has passed. `attempt` counts from 0, so a retry can leave out what belonged to
   * the first try (the caller's operation id, which the refusal used up).
   */
  private async whenSettled<T>(threadId: string, step: (attempt: number) => Promise<T>): Promise<T> {
    const until = Date.now() + this.busyRetryMs
    for (let attempt = 0; ; attempt++) {
      await deleteStep('settle', () => this.deps.settle?.(threadId, Math.max(1, Math.min(2_000, until - Date.now()))))
      try {
        return await step(attempt)
      } catch (error) {
        if (!isPassingBusy(error) || Date.now() >= until) throw error
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
  }

  /**
   * Deletes `threadId` and its subagent threads for good (see the top of this file). A thread whose delete is already
   * recorded (a delete a stop cut short) is finished, so pressing Delete again works.
   */
  async delete(threadId: string, options: DeleteOptions = {}): Promise<TaskLifecycleRecord> {
    const listed = this.deps.getThread(threadId)
    if (!listed) {
      const record = this.deps.store.get(threadId)
      if (record?.state === 'deleting') {
        this.finishLater([threadId])
        return record
      }
      if (record?.state === 'purged') return record
      throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
    }
    if (options.internal && !options.expiry && !listed.archivedAt) this.deps.archive(threadId)
    const members = [threadId, ...this.subagentsOf(threadId)]
    // Everything that would refuse the delete is checked before anything changes; the records are then marked with
    // nothing awaited in between, so the whole family is recorded, or none of it.
    await deleteStep('idle', () => this.whenSettled(threadId, async () => {
      if (!options.expiry && !this.isArchived(this.deps.getThread(threadId) ?? listed)) throw new DomainRpcError('thread_not_archived', ARCHIVE_BEFORE_DELETE, { threadId })
      const record = this.deps.store.get(threadId)
      if (options.expectedGeneration !== undefined && record && record.generation !== options.expectedGeneration)
        throw new DomainRpcError('stale', 'The thread changed since this delete was asked for.', { threadId })
      for (const id of members) {
        const state = this.deps.store.get(id)?.state ?? 'active'
        if (state !== 'active' && state !== 'deleting') throw new DomainRpcError('thread_delete_pending', 'This thread is being moved; try again in a moment.', { threadId: id })
      }
      this.deps.assertIdle(members)
      if (options.allowed && !options.allowed()) throw new DomainRpcError('stale', 'The thread changed since this delete was asked for.', { threadId })
      this.record(members)
    }))
    const owner: DeletedThread = { threadId, name: listed.name || threadId }
    await this.hand(members, owner)
    for (const id of [...members.slice(1), threadId]) {
      // A move that fails (a file held open) leaves the thread `deleting`: the background delete finishes it.
      try { await deleteStep('trash', () => this.deps.moveAside(id, id === threadId ? options.operationId : undefined, options.by)) }
      catch (error) { this.deps.log?.('a deleted thread\'s folder could not be moved aside yet; its delete goes on', { threadId: id, error: messageOf(error) }) }
    }
    this.finishLater(members)
    return this.deps.store.require(threadId)
  }

  /** Records the delete of these threads: each record that is not yet says `deleting`, and no writer passes it. */
  private record(threadIds: readonly string[]): void {
    for (const id of threadIds) this.deps.store.update(id, (current) => { if (current.state === 'active') current.state = 'deleting' })
  }

  /**
   * Hands the worktrees of `threadIds` and the threads they own to `owner`. A failure is logged: the background delete
   * hands them again before it deletes anything, and leaves the thread in the trash until it can.
   */
  private async hand(threadIds: readonly string[], owner: DeletedThread, complete = false): Promise<boolean> {
    const ids = [...new Set(threadIds.flatMap((id) => [id, ...this.ownedBy(id).map((task) => task.taskId)]))]
    try {
      await deleteStep('handWorktrees', () => this.deps.handWorktrees(ids, owner, { complete }))
    } catch (error) {
      this.deps.log?.('a deleted thread\'s worktrees could not be handed to the worktree list yet; its data is kept until they are', { threadId: owner.threadId, error: messageOf(error) })
      return false
    }
    try { this.deps.worktreesHanded?.() } catch { /* Cleanup's next run finds them anyway. */ }
    return true
  }

  /** Deletes the data of these threads, now in the trash, in the background, one thread at a time. */
  finishLater(threadIds: readonly string[]): void {
    if (this.stopped) return
    for (const id of threadIds) this.queue.add(id)
    if (this.draining) return
    this.draining = (async () => {
      await new Promise<void>((resolve) => { const timer = setTimeout(resolve, FINISH_AFTER_REPLY_MS); timer.unref?.() })
      while (this.queue.size && !this.stopped) {
        const [next] = this.queue
        this.queue.delete(next!)
        try {
          await this.finishOne(next!)
          this.failures.delete(next!)
        } catch (error) { this.failed(next!, error) }
      }
    })().finally(() => {
      this.draining = undefined
      if (this.queue.size && !this.stopped) this.finishLater([])
    })
  }

  /** A thread whose data could not all be deleted is tried again a minute later, a few times, then at the next start. */
  private failed(threadId: string, error: unknown): void {
    const tries = (this.failures.get(threadId) ?? 0) + 1
    this.failures.set(threadId, tries)
    const again = tries < RETRIES && !this.stopped
    this.deps.log?.(again ? 'a deleted thread\'s data could not all be deleted yet; it is tried again in a minute' : 'a deleted thread\'s data could not all be deleted yet; the next start tries again', { threadId, error: messageOf(error) })
    if (!again || this.retry) return
    this.retry = setTimeout(() => {
      this.retry = undefined
      const due = [...this.failures].filter(([, count]) => count < RETRIES).map(([id]) => id)
      if (due.length) this.finishLater(due)
    }, RETRY_AFTER_MS)
    this.retry.unref?.()
  }

  /** Resolves once the background delete has nothing left to do (tests and shutdown). */
  async settled(): Promise<void> {
    while (this.draining) await this.draining.catch(() => undefined)
  }

  /** Stops the background delete after the thread it is on; what is left is finished at the next start. */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.retry) clearTimeout(this.retry)
    this.retry = undefined
    this.queue.clear()
    await this.settled()
  }

  /**
   * At start: every thread whose delete is recorded (`deleting`, also one an older version's delete left:
   * `asCurrentRecord`) is finished in the background. A thread in the trash an older version kept (`trashed`) goes back
   * to Archived instead, owners first, unless `skip` names it (the old trash's one-time move still waits for it).
   */
  async finishPending(skip: ReadonlySet<string> = new Set()): Promise<{ finishing: string[]; returned: string[] }> {
    const records = this.deps.store.list()
    const byId = new Map(records.map((record) => [record.taskId, record]))
    // An owned thread goes, or comes back, with its owner when its owner is in the same state.
    const top = (state: string) => records.filter((record) => record.state === state && !skip.has(record.taskId) && byId.get(record.parentTaskId ?? '')?.state !== state)
    const finishing = top('deleting').map((record) => record.taskId)
    if (finishing.length) this.finishLater(finishing)
    const returned: string[] = []
    for (const record of top('trashed')) {
      try {
        await this.deps.restore(record.taskId)
        if (this.deps.store.get(record.taskId)?.state !== 'active') continue
        try { this.deps.archive(record.taskId) } catch { /* It is listed again either way. */ }
        returned.push(record.taskId)
      } catch (error) {
        this.deps.log?.('a thread in the trash an older version kept could not go back to Archived; the next start tries again', { threadId: record.taskId, error: messageOf(error) })
      }
    }
    return { finishing, returned }
  }

  /**
   * Deletes one thread in the trash and the threads it owns: their worktrees go to the list first (again: a stop may
   * have come between), then what each keeps outside its folder, then the folder; the owned threads first, the thread
   * last, each recorded as purged as soon as its data is gone.
   */
  private async finishOne(taskId: string): Promise<void> {
    let record = this.deps.store.get(taskId)
    if (record?.state !== 'deleting') return
    if (!await this.hand([taskId], await this.deletedOwnerOf(record), true)) return
    // Its folder goes aside first, also when a stop cut the move short, so no move is left half done in its record.
    record = await this.deps.moveAside(taskId)
    for (const task of [...this.ownedBy(taskId), record]) {
      const current = this.deps.store.get(task.taskId)
      if (!current || current.state === 'purged') continue
      await this.deps.removeOwnData(current.taskId, current.location)
      // Only a folder inside the profile's own thread and trash folders, reached through no link.
      this.deps.store.assertTaskLocation(current.location)
      await deleteStep('removeFolder', () => rm(current.location, { recursive: true, force: true, maxRetries: 3 }))
      const purged = this.deps.store.update(current.taskId, (latest) => {
        if (latest.state === 'purged') return
        latest.state = 'purged'
        latest.generation++
        delete latest.blockedReason
      })
      await this.deps.purged(purged)
    }
  }

  /** The thread a delete left in the trash, by the name its folder still holds. */
  private async deletedOwnerOf(record: TaskLifecycleRecord): Promise<DeletedThread> {
    try {
      const meta = JSON.parse(await readFile(join(record.location, 'meta.json'), 'utf8')) as { id?: unknown; name?: unknown }
      if (meta.id === record.taskId && typeof meta.name === 'string' && meta.name.trim()) return { threadId: record.taskId, name: meta.name }
    } catch { /* Named by its id. */ }
    return { threadId: record.taskId, name: record.taskId }
  }
}
