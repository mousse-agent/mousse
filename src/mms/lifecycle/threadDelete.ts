import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { DomainRpcError } from '../protocol/domainRegistry'
import type { TaskLifecycleRecord } from '../../shared/resourceLifecycle'
import { currentLifecycleOperation } from '../../shared/resourceLifecycle'
import type { Thread } from '../../shared/types'
import { assertLifecyclePath, isLifecycleIdentity, type ResourceLifecycleStore } from './ResourceLifecycleStore'
import { withArchivedAt } from '../../shared/archivedAt'
import type { ResourcePurgeService } from './ResourcePurgeService'
import { deleteStep } from './deleteTiming'

/**
 * Deleting a thread for good. A thread is archived first; deleting it moves it and its subagent threads through
 * the trash (which stops and fences them) and the reviewed purge (which removes exactly what its preview lists).
 * Only the threads go: their worktrees, branches, uncommitted files and Git refs stay where they are (`keepWork`), until
 * the person removes them. Only a thread's expiry takes its worktree with it.
 *
 * A delete answers once every member is in the trash with the delete recorded and every check that refuses it today
 * has passed; the purge then runs in the background, owned by storage cleanup (`ThreadDeleteDeps.purgeLater`), which
 * also finishes, at every pass and every start, any delete still in the trash (`finishPending`), as it was asked, or
 * puts it back in Archived when what it asked does not allow it. Only an expiry purges before it answers.
 */

export const ARCHIVE_BEFORE_DELETE = 'Archive the thread before deleting it.'

/** What a delete was asked to do, kept while it runs so a delete cut short finishes the same way. */
export interface DeleteIntent {
  human: boolean
  discard: boolean
  at: string
  /**
   * The thread's expiry asked for it (`Thread.expiresAt`): it goes without being archived, and its purge has the
   * expiry's authority (`ResourcePurgeService.purge`), which holds only while that expiry has passed.
   */
  expiry?: true
  chatOnly?: true
  /**
   * Passes (the purge a delete started, a cleanup pass, a start) that tried to finish this delete and could not: after
   * {@link CUT_SHORT_TRIES} it goes back to Archived. Recorded as `triedAtStart` by versions that tried only at start.
   */
  tries?: number
  triedAtStart?: number
  /**
   * An incognito chat's delete (`ThreadDeleter.commit`), recorded for the whole family at once before anything of it ends
   * or moves: from then on it only goes forward. Any later delete of it reuses this record, nothing of it is put back,
   * and a failure leaves it for the next try (`ThreadDeleter.committed`).
   */
  committed?: true
}

/** What a pass did with one delete left in the trash (`ThreadDeleter.finishPending`). */
export interface PendingDeleteOutcome {
  taskId: string
  /** `purged`: deleted for good. `archived`: put back in Archived (with `reason` when it gave up). `kept`: still in the trash, tried again later. */
  outcome: 'purged' | 'archived' | 'kept'
  reason?: string
  /** A person asked for this delete: only then is the person told when it goes back to Archived. */
  human?: true
}

/**
 * How many passes try to finish a delete left in the trash that keeps being refused (a blocker, a check that fails,
 * a file that stays in use). After that the thread goes back to Archived, where the person sees it again and a new
 * Delete says why it is refused, instead of it waiting in the trash and being tried at every pass for good.
 */
export const CUT_SHORT_TRIES = 3

interface ChatDeleteMember { id: string; operationId: string; expectedGeneration?: number; wasTrashed?: true }
interface ChatDeleteIntent { members: ChatDeleteMember[]; at: string; /** As `DeleteIntent.tries`. */ tries?: number }

/** Whether two records of a chat delete are the same delete (the same operations), whatever their tries. */
const samePlan = (a: ChatDeleteIntent | undefined, b: ChatDeleteIntent): boolean =>
  Boolean(a) && a!.at === b.at && a!.members.map(({ id, operationId }) => `${id}:${operationId}`).join() === b.members.map(({ id, operationId }) => `${id}:${operationId}`).join()

const triesOf = (intent: { tries?: number; triedAtStart?: number }): number => intent.tries ?? intent.triedAtStart ?? 0
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

export interface ThreadDeleteDeps {
  store: ResourceLifecycleStore
  purge: Pick<ResourcePurgeService, 'preview' | 'purge'>
  getThread(threadId: string): Thread | undefined
  listThreads(): Thread[]
  /** `keepWork`: the trash's inventory does not verify the worktrees the delete keeps. */
  trash(threadId: string, operationId?: string, expectedGeneration?: number, keepWork?: boolean, chatOnly?: boolean): Promise<TaskLifecycleRecord>
  restore(threadId: string): Promise<unknown>
  /** Archives a thread a person started; a subagent thread or an owned thread is left as it is. */
  archive(threadId: string): void
  /**
   * Stops what still runs in these threads, their queued messages with it, and waits (within a bound) for it to end:
   * a delete never leaves a turn or its provider running in a thread that is gone.
   */
  stopRuns?(threadIds: readonly string[]): Promise<void>
  /** Whether a turn or run that `stopRuns` would stop is running in any of these threads. */
  isRunning?(threadIds: readonly string[]): boolean
  /**
   * Refuses, before anything stops, what would refuse the trash anyway: the profile shutting down, an open terminal, a
   * pending question, a running agent, chat or workflow in these threads, a thread they launched still running, or
   * other work the delete touches (`MmsProfileServices.deleteGuard`). Their own turns are not refused here: `stopRuns`
   * ends them. `keepWork`: the delete keeps the worktrees and Git refs (every delete but an expiry).
   */
  assertCanStop?(threadIds: readonly string[], options: { keepWork: boolean }): void
  /**
   * Before the Stop: waits briefly for the requests the delete would be refused for, other than these threads' own
   * (which end with the Stop, or are waited for after it), and refuses while one is still open. A request that names a
   * project, a folder or a repository may touch the threads' files; a delete refused for it stops nothing.
   */
  assertRequestsSettled?(threadIds: readonly string[], options: { keepWork: boolean }): Promise<void>
  /** What would refuse a delete that keeps the work, read before anything stops (`ResourcePurgeService.deletePrecheck`). */
  precheck?(threadId: string, options: { soleCopies: boolean }): Promise<{ blockers: string[]; soleCopies: string[] }>
  /**
   * Waits up to `budgetMs` for the requests this delete of `threadId` touches to settle: the profile's, and those of the
   * threads it touches (another thread's requests go on). The trash and the purge each refuse while one is in flight,
   * and a window still shows the thread for a moment, so its reads of it keep arriving meanwhile.
   */
  settle?(threadId: string, budgetMs: number, options: { keepWork: boolean }): Promise<void>
  /**
   * Starts the purge of a delete that was just admitted (`threadIds`: its members, the thread first) in the
   * background, and returns at once: storage cleanup owns it (`StorageCleanupService.purgeDeleted`), and calls
   * `finishPending` with them. Without it a delete purges before it answers.
   */
  purgeLater?(threadIds: readonly string[]): void
}

/** How long a step refused for a passing reason is tried again; a refusal still there after it is reported. */
export const BUSY_RETRY_MS = 5_000

/** How long a delete that `stopBeforeDelete` prepared counts as prepared: its own request follows at once. */
const PREPARED_FOR_MS = 10_000

/**
 * A refusal that ends by itself within moments: another request in flight (a window's read of the thread it still
 * shows), or a thread's lease its stopped turn is letting go. Work that stays (a terminal, a question, an agent, a
 * workflow, another thread's turn) is refused at once, as before.
 */
function isPassingBusy(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'LeaseBusyError') return true
  const code = (error as { code?: unknown }).code
  return (code === 'busy' || code === 'profile_busy') && /requests are still active/.test(error.message)
}

export interface DeleteOptions {
  /** A person in the app confirmed it: only then may unpublished work be discarded. */
  human: boolean
  discard: boolean
  operationId?: string
  expectedGeneration?: number
  /**
   * Mousse's own delete (a deleted bot's home thread, a failed pull-request start): the thread is archived first,
   * and one that holds unpublished work stays in Archived instead of failing.
   */
  internal?: boolean
  /**
   * The thread's expiry passed (`DeleteIntent.expiry`); the daemon's own expiry pass is the only caller, and its
   * incognito pass (`IncognitoThreadReaper`), whose chats hold the same authority while they are incognito.
   */
  expiry?: boolean
}

/** A delete keeps the thread's worktrees, branches and Git refs; only its expiry takes them (`Thread.expiresAt`). */
const keepsWork = (intent: DeleteIntent): boolean => !intent.expiry

interface ThreadMeta { id: string; archivedAt?: string; lineage?: Thread['lineage']; incognito?: Thread['incognito'] }

export class ThreadDeleter {
  constructor(private readonly deps: ThreadDeleteDeps, private readonly busyRetryMs = BUSY_RETRY_MS) {}

  /** Threads whose delete `stopBeforeDelete` already checked and stopped, with when: the delete does not stop them again. */
  private readonly prepared = new Map<string, number>()
  private readonly chatDeletesRunning = new Set<string>()
  /**
   * Members of the delete requests still deciding (checking, trashing): a pass leaves them to the request, which may
   * still put them back. Counted, as two requests may name the same thread.
   */
  private readonly requesting = new Map<string, number>()
  /** Threads a pass is finishing now: a second pass, or Delete pressed again, leaves them to it. */
  private readonly finishing = new Set<string>()

  private async whileRequesting<T>(ids: readonly string[], work: () => Promise<T>): Promise<T> {
    for (const id of ids) this.requesting.set(id, (this.requesting.get(id) ?? 0) + 1)
    try { return await work() } finally {
      for (const id of ids) {
        const left = (this.requesting.get(id) ?? 1) - 1
        if (left > 0) this.requesting.set(id, left)
        else this.requesting.delete(id)
      }
    }
  }

  /** Whether a delete request or another pass is working on any of these threads now. */
  private busyWith(ids: readonly string[]): boolean { return ids.some((id) => this.requesting.has(id) || this.finishing.has(id)) }

  /** Refuses a delete of a thread a pass is purging now: that pass finishes it. */
  private assertNotFinishing(ids: readonly string[], threadId: string): void {
    if (ids.some((id) => this.finishing.has(id))) throw new DomainRpcError('thread_delete_pending', 'This thread is already being deleted.', { threadId })
  }

  /**
   * Runs a step that refuses while the profile is busy once other requests settled, and again while it is refused for a
   * passing reason, until `busyRetryMs` has passed. `attempt` counts from 0, so a step can leave out on a retry what
   * belonged to its first try (the caller's operation id, which the refusal used up). Any other refusal, and a passing
   * one past the budget, is the step's own error.
   */
  private async whenSettled<T>(threadId: string, intent: DeleteIntent, step: (attempt: number) => Promise<T>): Promise<T> {
    const until = Date.now() + this.busyRetryMs
    for (let attempt = 0; ; attempt++) {
      await deleteStep('settle', () => this.deps.settle?.(threadId, Math.max(1, Math.min(2_000, until - Date.now())), { keepWork: keepsWork(intent) }))
      try {
        return await step(attempt)
      } catch (error) {
        if (!isPassingBusy(error) || Date.now() >= until) throw error
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
  }

  /** The members of `threadId`'s delete that are still listed (the thread first). */
  private liveMembers(threadId: string): string[] {
    return [threadId, ...this.subagentsOf(threadId, false)].filter((id) => this.deps.getThread(id))
  }

  /**
   * Everything that would refuse this delete and can be known before anything stops, then the Stop. A refused delete
   * never stops a turn or drops a queue.
   */
  private async checkThenStop(members: readonly string[], intent: DeleteIntent): Promise<void> {
    // With nothing running there is nothing to stop, and the trash and the preview check everything as before.
    if (!members.length || (this.deps.isRunning && !this.deps.isRunning(members))) return
    // Work that refuses it at once is found first; requests that may still settle are waited for, then all is checked again.
    this.deps.assertCanStop?.(members, { keepWork: keepsWork(intent) })
    if (this.deps.assertRequestsSettled) {
      await deleteStep('requestsSettled', () => this.deps.assertRequestsSettled!(members, { keepWork: keepsWork(intent) }))
      this.deps.assertCanStop?.(members, { keepWork: keepsWork(intent) })
    }
    // An expiry takes the thread's files with it as asked; a delete that keeps the work checks what would refuse it.
    if (!intent.expiry && !intent.chatOnly && this.deps.precheck) {
      const precheck = this.deps.precheck
      // Files that may be the only copy refuse only a delete that may not discard them.
      const soleCopies = !(intent.human && intent.discard)
      const found = await deleteStep('precheck', () => Promise.all(members.map(async (id) => ({ id, ...await precheck(id, { soleCopies }) }))))
      for (const member of found) this.refuseFor(member.id, member.blockers, member.soleCopies.length > 0, intent)
    }
    await deleteStep('stopRuns', () => this.deps.stopRuns?.(members))
  }

  /** The refusals a preview, or the check before a Stop, can give. */
  private refuseFor(taskId: string, blockers: readonly string[], soleCopies: boolean, intent: DeleteIntent): void {
    if (blockers.length) throw new DomainRpcError('thread_delete_blocked', `The thread could not be deleted: ${blockers.join('; ')}`, { threadId: taskId })
    if (soleCopies && !(intent.human && intent.discard) && !intent.expiry)
      throw new DomainRpcError('thread_has_unpublished_work', 'The thread has unpublished work. Delete it from the Mousse app.', { threadId: taskId })
  }

  private get intentsPath(): string { return join(this.deps.store.root, 'delete-intents.json') }

  private readIntents(): Record<string, DeleteIntent> {
    const path = this.intentsPath
    assertLifecyclePath(this.deps.store.root, path)
    if (!existsSync(path)) return {}
    try {
      const value = JSON.parse(readFileSync(path, 'utf8')) as unknown
      return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, DeleteIntent> : {}
    } catch { return {} }
  }

  private writeIntents(intents: Record<string, DeleteIntent>): void {
    mkdirSync(this.deps.store.root, { recursive: true })
    atomicWriteJsonSync(this.intentsPath, intents)
  }

  private setIntent(taskId: string, intent: DeleteIntent | undefined): void {
    const intents = this.readIntents()
    if (intent) intents[taskId] = intent
    else delete intents[taskId]
    this.writeIntents(intents)
  }

  /** Whether an incognito chat's delete of `taskId` was recorded (`DeleteIntent.committed`): it only goes forward. */
  committed(taskId: string): boolean {
    return this.readIntents()[taskId]?.committed === true
  }

  /**
   * Records an incognito chat's delete for its whole family (`DeleteIntent.committed`), with an expiry's authority: the
   * commit point, before anything of it ends or moves (`IncognitoThreadReaper`). One already recorded stays as it is.
   */
  commit(threadId: string): void {
    if (this.committed(threadId)) return
    const intent: DeleteIntent = { human: false, discard: false, at: new Date().toISOString(), expiry: true, committed: true }
    const intents = this.readIntents()
    for (const id of [threadId, ...this.subagentsOf(threadId)])
      if (!['purge-started', 'purged'].includes(this.deps.store.get(id)?.state ?? '')) intents[id] = intent
    this.writeIntents(intents)
  }

  /** A thread's meta, also for one that is in the trash and so not listed. */
  private metaOf(taskId: string): ThreadMeta | undefined {
    const listed = this.deps.getThread(taskId)
    if (listed) return listed
    const record = this.deps.store.get(taskId)
    if (!record) return undefined
    try {
      const path = join(record.location, 'meta.json')
      assertLifecyclePath(record.location, path)
      if (!existsSync(path) || !lstatSync(path).isFile() || lstatSync(path).size > 1024 * 1024) return undefined
      const meta = withArchivedAt(JSON.parse(readFileSync(path, 'utf8')) as ThreadMeta)
      return meta.id === taskId ? meta : undefined
    } catch { return undefined }
  }

  /**
   * An incognito chat or a thread of one (`Thread.incognito`): a delete of it that keeps failing stays in the trash and
   * is tried at every pass until it is gone, and one in the trash is never put back in Archived, with or without a
   * recorded delete (`IncognitoThreadReaper` deletes it).
   */
  private goesForGood(taskId: string): boolean {
    const meta = this.metaOf(taskId)
    if (!meta) return false
    if (meta.incognito === true) return true
    const root = meta.lineage?.rootThreadId
    return Boolean(root && root !== taskId && this.metaOf(root)?.incognito === true)
  }

  private isArchived(meta: ThreadMeta): boolean {
    if (meta.archivedAt) return true
    const root = meta.lineage?.rootThreadId
    return Boolean(root && root !== meta.id && this.metaOf(root)?.archivedAt)
  }

  /** True when `taskId`'s lifecycle owner chain reaches one of `ids`: it is trashed and purged with that owner. */
  private ownedWithin(taskId: string, ids: ReadonlySet<string>): boolean {
    const seen = new Set<string>()
    for (let owner = this.deps.store.get(taskId)?.parentTaskId; owner && !seen.has(owner); owner = this.deps.store.get(owner)?.parentTaskId) {
      if (ids.has(owner)) return true
      seen.add(owner)
    }
    return false
  }

  /**
   * The subagent threads under `threadId`, deepest first, each deleted on its own: listed ones and ones a delete
   * cut short left in the trash. One whose lifecycle owner is in the family goes with its owner.
   */
  subagentsOf(threadId: string, includeTrashed = true): string[] {
    const metas = this.deps.listThreads()
    const parents = new Map(metas.map((meta) => [meta.id, meta.lineage?.parentThreadId]))
    for (const record of includeTrashed ? this.deps.store.list() : []) {
      if (parents.has(record.taskId) || (record.state !== 'trashed' && record.state !== 'purge-started')) continue
      // Older, independently trashed subagents may have lineage only in their metadata.
      parents.set(record.taskId, record.parentTaskId ?? this.metaOf(record.taskId)?.lineage?.parentThreadId)
    }
    const children = new Map<string, string[]>()
    for (const [id, parent] of parents) {
      if (parent && parent !== id) children.set(parent, [...(children.get(parent) ?? []), id])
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
    // One already in the trash (a delete of it cut short) does not move with its owner, and the owner's purge leaves it
    // behind, so it is deleted on its own as well.
    const trashed = (id: string): boolean => ['trashed', 'purge-started'].includes(this.deps.store.get(id)?.state ?? '')
    return order.filter((id) => !this.ownedWithin(id, family) || trashed(id))
  }

  /**
   * The delete's Stop, before the delete is admitted: what runs in an archived thread and its subagent threads ends,
   * with their queues. A running turn's own request (the send waiting for it) would otherwise keep the delete from
   * being admitted. A thread that is not archived is left running: its delete is refused.
   */
  async stopBeforeDelete(threadId: string, options: Pick<DeleteOptions, 'human' | 'discard'>): Promise<void> {
    const listed = this.deps.getThread(threadId)
    if (!listed || !this.isArchived(listed)) return
    // A refusal is the delete's answer, with nothing stopped.
    const chatOnly = options.human && options.discard
    await this.checkThenStop(this.liveMembers(threadId), { human: options.human, discard: chatOnly, at: new Date().toISOString(), ...(chatOnly ? { chatOnly: true as const } : {}) })
    this.prepared.set(threadId, Date.now())
  }


  /**
   * Deletes `threadId` and its subagent threads for good. Every member is trashed and checked before anything is
   * purged, so a refusal (not archived, unpublished work, a blocker, busy) puts the whole family back as it was.
   * A thread already in the trash (a delete cut short) is finished, so pressing Delete again works.
   */
  async delete(threadId: string, options: DeleteOptions): Promise<TaskLifecycleRecord> {
    return this.whileRequesting([threadId], () => this.deleteRequested(threadId, options))
  }

  private async deleteRequested(threadId: string, options: DeleteOptions): Promise<TaskLifecycleRecord> {
    const record = this.deps.store.get(threadId)
    const listed = this.deps.getThread(threadId)
    const continuing = !listed && (record?.state === 'trashed' || record?.state === 'purge-started')
    // A committed delete (an incognito chat's) goes on as it was recorded, whoever asks for it again.
    const committed = this.committed(threadId)
    if (listed && options.internal && !options.expiry && !committed && !listed.archivedAt) this.deps.archive(threadId)
    // An expired thread is deleted where it is: it is never archived on its way out.
    if (listed && !options.expiry && !committed && !this.isArchived(this.deps.getThread(threadId) ?? listed)) throw new DomainRpcError('thread_not_archived', ARCHIVE_BEFORE_DELETE, { threadId })
    const pendingChats = this.readChatIntents()
    const pendingRoot = Object.entries(pendingChats).find(([, pending]) => pending.members.some((member) => member.id === threadId))?.[0]
    if (pendingRoot) {
      if (pendingRoot !== threadId) throw new DomainRpcError('thread_delete_pending', 'This thread is already being deleted with its parent.')
      const plan = pendingChats[pendingRoot]!
      const ids = plan.members.map(({ id }) => id)
      this.assertNotFinishing(ids, threadId)
      return this.whileRequesting(ids, () => this.chatDeleteRequested(threadId, plan))
    }
    if (!listed && !continuing) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
    const intent: DeleteIntent = { human: options.human, discard: options.human && options.discard, at: new Date().toISOString(), ...(options.expiry ? { expiry: true as const } : {}) }
    if (listed && intent.discard && !options.expiry && !options.internal && !committed)
      return this.startChatDelete(threadId, options, intent)
    const members = [threadId, ...this.subagentsOf(threadId)]
    this.assertNotFinishing(members, threadId)
    return this.whileRequesting(members, () => this.deleteMembers(threadId, members, listed, continuing, intent, options))
  }

  private async deleteMembers(threadId: string, members: readonly string[], listed: Thread | undefined, continuing: boolean, requested: DeleteIntent, options: DeleteOptions): Promise<TaskLifecycleRecord> {
    // A committed delete is finished with the record it was committed with (an expiry's authority), never put back.
    const recorded = this.readIntents()[threadId]
    const committing = recorded?.committed === true
    const intent: DeleteIntent = committing ? recorded : requested
    const preparedAt = this.prepared.get(threadId)
    this.prepared.delete(threadId)
    const trashedHere: string[] = []
    // Check everything first: the thread, then its subagent threads. Nothing is purged until all of them may go.
    try {
      // What would refuse the delete is checked before the family's turns stop (with their queues); `stopBeforeDelete`
      // did both just before when it ran.
      if (listed && !(preparedAt !== undefined && Date.now() - preparedAt < PREPARED_FOR_MS)) await this.checkThenStop(this.liveMembers(threadId), intent)
      for (const id of members) {
        const current = this.deps.store.get(id)
        if (current?.state === 'purge-started' || current?.state === 'purged') continue
        this.setIntent(id, intent)
        if (!current || current.state === 'active') {
          await this.whenSettled(id, intent, (attempt) => {
            // Unarchived while the delete waited: the thread is in use again, and stays.
            if (id === threadId && listed && !options.expiry && !committing && !this.isArchived(this.deps.getThread(threadId) ?? { id: threadId }))
              throw new DomainRpcError('thread_not_archived', ARCHIVE_BEFORE_DELETE, { threadId })
            return this.deps.trash(id, id === threadId && attempt === 0 ? options.operationId : undefined, id === threadId ? options.expectedGeneration : undefined, keepsWork(intent))
          })
          trashedHere.push(id)
        }
        await this.whenSettled(id, intent, () => this.check(id, intent))
      }
    } catch (error) {
      // A committed delete puts nothing back: what moved stays in the trash, with the delete recorded, for the next try.
      if (committing) throw error
      // Only what this delete trashed goes back, and the thread itself when it was left by an earlier one: a member
      // another delete is working on stays with that delete.
      const back = continuing && !trashedHere.includes(threadId) ? [threadId, ...trashedHere] : trashedHere
      await this.putBack(back)
      // The others keep no consent from this refused delete; a delete still working on them holds its own in memory.
      for (const id of members) if (!back.includes(id)) this.withdrawConsent(id)
      if (options.internal && error instanceof DomainRpcError && error.code === 'thread_has_unpublished_work') {
        // Mousse's own delete keeps a thread with unpublished work in Archived, where the person decides.
        return this.deps.store.require(threadId)
      }
      throw error
    }
    // Admitted: every member is in the trash with its delete recorded. Storage cleanup purges them from here; an expiry,
    // which nobody waits on, purges them before it answers.
    if (this.deps.purgeLater && !intent.expiry) {
      this.deps.purgeLater(members)
      return this.deps.store.require(threadId)
    }
    // Subagent threads first, deepest first; the thread itself last. A failure here leaves the rest in the trash
    // with their intent: Delete again, or the next pass, finishes them.
    for (const id of [...members.slice(1), threadId]) await this.finish(id, intent)
    return this.deps.store.require(threadId)
  }

  private get chatIntentsPath(): string { return join(this.deps.store.root, 'chat-delete-intents.json') }

  private readChatIntents(): Record<string, ChatDeleteIntent> {
    assertLifecyclePath(this.deps.store.root, this.chatIntentsPath)
    if (!existsSync(this.chatIntentsPath)) return Object.create(null) as Record<string, ChatDeleteIntent>
    const intents = JSON.parse(readFileSync(this.chatIntentsPath, 'utf8')) as Record<string, ChatDeleteIntent>
    if (!intents || typeof intents !== 'object' || Array.isArray(intents)) throw new Error('Invalid pending chat deletion record.')
    for (const [root, intent] of Object.entries(intents)) {
      if (!isLifecycleIdentity(root) || !Array.isArray(intent?.members) || intent.members[0]?.id !== root
          || intent.members.some((member) => !isLifecycleIdentity(member?.id) || typeof member.operationId !== 'string'
            || member.wasTrashed !== undefined && (member.wasTrashed !== true || !Number.isSafeInteger(member.expectedGeneration)))
          || new Set(intent.members.map((member) => member.id)).size !== intent.members.length
          || !Number.isFinite(Date.parse(intent.at))) throw new Error('Invalid pending chat deletion record.')
    }
    return Object.assign(Object.create(null), intents) as Record<string, ChatDeleteIntent>
  }

  private storeChatIntent(root: string, intent?: ChatDeleteIntent): void {
    this.deps.store.withGate('_chat-delete', () => {
      const intents = this.readChatIntents()
      if (intent) {
        const ids = new Set(intent.members.map((member) => member.id))
        if (Object.values(intents).some((pending) => pending.members.some((member) => ids.has(member.id))))
          throw new DomainRpcError('thread_delete_pending', 'One of these threads is already being deleted.')
        intents[root] = intent
      } else delete intents[root]
      atomicWriteJsonSync(this.chatIntentsPath, intents)
    })
  }

  private async startChatDelete(threadId: string, options: DeleteOptions, intent: DeleteIntent): Promise<TaskLifecycleRecord> {
    const ids = [threadId, ...this.subagentsOf(threadId)]
    this.assertNotFinishing(ids, threadId)
    return this.whileRequesting(ids, () => this.startChatDeleteRequested(threadId, ids, options, intent))
  }

  private async startChatDeleteRequested(threadId: string, ids: readonly string[], options: DeleteOptions, intent: DeleteIntent): Promise<TaskLifecycleRecord> {
    const preparedAt = this.prepared.get(threadId)
    this.prepared.delete(threadId)
    if (!(preparedAt !== undefined && Date.now() - preparedAt < PREPARED_FOR_MS))
      await this.checkThenStop(ids.filter((id) => this.deps.getThread(id)), { ...intent, chatOnly: true })
    const listed = this.deps.getThread(threadId)
    if (!listed || !this.isArchived(listed)) throw new DomainRpcError('thread_not_archived', ARCHIVE_BEFORE_DELETE, { threadId })
    const members = ids.map((id): ChatDeleteMember => {
      const record = this.deps.store.get(id)
      if (record?.state === 'purge-started')
        throw new DomainRpcError('thread_delete_pending', 'A subagent chat is already being deleted. Retry after that deletion finishes.', { threadId: id })
      return {
        id, operationId: id === threadId && options.operationId ? options.operationId : randomUUID(),
        expectedGeneration: (id === threadId ? options.expectedGeneration : undefined) ?? record?.generation,
        ...(record?.state === 'trashed' ? { wasTrashed: true } : {})
      }
    })
    const plan = { members, at: intent.at }
    // Record the whole family before fencing any member, including descendants whose only link is lineage.
    this.storeChatIntent(threadId, plan)
    return this.chatDeleteRequested(threadId, plan)
  }

  /** A chat delete's request: fenced and checked here, then purged by storage cleanup (or here, without it). */
  private async chatDeleteRequested(root: string, plan: ChatDeleteIntent): Promise<TaskLifecycleRecord> {
    if (!this.deps.purgeLater) return this.finishChatDelete(root, plan)
    const fenced = await this.finishChatDelete(root, plan, { purge: false })
    this.deps.purgeLater(plan.members.map(({ id }) => id))
    return fenced
  }

  /**
   * Fences every member of a chat delete and checks the family, then (`purge`, the default) removes their conversation
   * files. A refusal before removal puts the fenced members back in Archived.
   */
  private async finishChatDelete(root: string, plan: ChatDeleteIntent, options: { purge: boolean; inPass?: boolean } = { purge: true }): Promise<TaskLifecycleRecord> {
    if (this.chatDeletesRunning.has(root)) throw new DomainRpcError('thread_delete_pending', 'This thread is already being deleted.')
    this.chatDeletesRunning.add(root)
    const intent: DeleteIntent = { human: true, discard: true, chatOnly: true, at: plan.at }
    let allFenced = false
    let checkedFamily = false
    try {
      for (const member of plan.members) {
        const record = this.deps.store.get(member.id)
        if (record?.state === 'purged') continue
        if (member.wasTrashed) {
          this.assertExistingTrashFence(member, record)
          continue
        }
        if (record?.state === 'trashed' || record?.state === 'purge-started') {
          const operation = currentLifecycleOperation(record)
          if (!operation?.chatOnly || operation.id !== member.operationId) throw new Error('Another deletion owns this thread.')
          continue
        }
        await this.whenSettled(member.id, intent, () => {
          if (member.id === root && (!record || record.state === 'active')) {
            const thread = this.deps.getThread(root)
            if (!thread || !this.isArchived(thread)) throw new DomainRpcError('thread_not_archived', ARCHIVE_BEFORE_DELETE, { threadId: root })
          }
          return this.deps.trash(member.id, member.operationId, member.expectedGeneration, true, true)
        })
      }
      allFenced = true
      // A refusal found in any separately fenced member must leave the entire family's chat data intact.
      if (plan.members.length > 1) {
        for (const { id } of plan.members) {
          if (this.deps.store.get(id)?.state === 'trashed')
            await this.whenSettled(id, intent, () => this.check(id, intent))
        }
      }
      checkedFamily = true
      if (!options.purge) return this.deps.store.require(root)
      for (const member of [...plan.members.slice(1), plan.members[0]!]) {
        await this.finish(member.id, intent, member.wasTrashed ? member : undefined)
        if (member.wasTrashed) this.setIntent(member.id, undefined)
      }
      const result = this.deps.store.require(root)
      this.dropChatIntent(root, plan)
      return result
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      const ioBusy = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'resource_purge_io_error'
      const records = plan.members.map(({ id }) => this.deps.store.get(id))
      // In a pass the family stays in the trash with its plan: the pass counts the try (`chatRefusedInPass`).
      if (!options.inPass && (!checkedFamily && !(allFenced && ioBusy) || code === 'thread_delete_blocked')
        && records.every((record) => !record || record.state === 'active' || record.state === 'trashed')) {
        // A refusal before removal returns the fenced conversations to Archived.
        const here = records.filter((record): record is TaskLifecycleRecord =>
          record?.state === 'trashed' && currentLifecycleOperation(record)?.chatOnly === true
          && plan.members.some((member) => !member.wasTrashed && member.id === record.taskId
            && currentLifecycleOperation(record)?.id === member.operationId))
        await this.putBack(here.map((record) => record.taskId))
        if (here.every((record) => this.deps.store.get(record.taskId)?.state === 'active')) this.dropChatIntent(root, plan)
      }
      if (allFenced && ioBusy)
        throw new DomainRpcError('thread_delete_pending', 'Some conversation files are in use. Close any apps using them; Mousse tries again at its next storage cleanup.', { threadId: root })
      throw error
    } finally { this.chatDeletesRunning.delete(root) }
  }

  private assertExistingTrashFence(member: ChatDeleteMember, record: TaskLifecycleRecord | undefined): void {
    if (record?.state === 'trashed' && record.generation === member.expectedGeneration) return
    if (record?.state === 'purge-started' && record.purge?.chatOnly && record.purge.operationId === member.operationId
      && record.purge.generation === member.expectedGeneration) return
    throw new DomainRpcError('thread_delete_blocked', 'A subagent chat changed since Delete started.', { threadId: member.id })
  }

  /** Refuses what this delete may not do; the preview is read again right before the purge. */
  private async check(taskId: string, intent: DeleteIntent): Promise<Awaited<ReturnType<ThreadDeleteDeps['purge']['preview']>>> {
    const preview = await this.deps.purge.preview(taskId, { keepWork: keepsWork(intent), ...(intent.chatOnly ? { chatOnly: true as const } : {}) })
    this.refuseFor(taskId, preview.blockers, preview.items.some((item) => item.discardRequired), intent)
    return preview
  }

  /** Purges one trashed thread, or resumes a purge that started. */
  private async finish(taskId: string, intent: DeleteIntent, existingTrash?: ChatDeleteMember): Promise<void> {
    const record = this.deps.store.get(taskId)
    if (record?.state !== 'purged' && existingTrash) this.assertExistingTrashFence(existingTrash, record)
    if (!record || record.state === 'purged') {
      if (!intent.chatOnly) this.setIntent(taskId, undefined)
      return
    }
    if (record.state === 'purge-started' && record.purge) {
      const purge = record.purge
      await this.whenSettled(taskId, intent, () => this.deps.purge.purge({ taskId, operationId: purge.operationId, keepWork: keepsWork(intent), ...(intent.expiry ? { authorization: 'expiry' as const } : {}) }))
    } else if (intent.chatOnly) {
      await this.whenSettled(taskId, intent, () => this.deps.purge.purge({
        taskId, operationId: existingTrash?.operationId ?? randomUUID(), expectedGeneration: record.generation, human: true,
        keepWork: true, ...(existingTrash ? { chatOnly: true as const } : {})
      }))
    } else {
      await this.whenSettled(taskId, intent, async () => {
        const preview = await this.check(taskId, intent)
        await this.deps.purge.purge({ taskId, operationId: randomUUID(), expectedGeneration: preview.generation, previewDigest: preview.digest, discard: intent.discard, human: intent.human, keepWork: keepsWork(intent), ...(intent.expiry ? { authorization: 'expiry' as const } : {}) })
      })
    }
    if (!intent.chatOnly) this.setIntent(taskId, undefined)
  }

  /**
   * A refused delete: these members go back where they were. One that cannot be put back keeps no consent to
   * discard, so no later pass purges unpublished work the dialog said was kept.
   */
  private async putBack(members: readonly string[]): Promise<void> {
    for (const id of members) {
      if (this.deps.store.get(id)?.state === 'trashed') {
        await this.deps.restore(id).catch((error: unknown) => {
          console.warn('a refused delete could not put a thread back; the next pass tries again', { threadId: id, error: error instanceof Error ? error.message : String(error) })
        })
      }
      if (this.deps.store.get(id)?.state === 'trashed') this.withdrawConsent(id)
      else this.setIntent(id, undefined)
    }
  }

  private withdrawConsent(taskId: string): void {
    const intent = this.readIntents()[taskId]
    if (intent && (intent.human || intent.discard)) this.setIntent(taskId, { ...intent, human: false, discard: false })
  }

  /** A restored thread's delete is over: its recorded consent can never be used again. */
  forgetIntent(taskId: string): void {
    if (this.readIntents()[taskId]) this.setIntent(taskId, undefined)
    const chat = this.readChatIntents()[taskId]
    if (chat && !this.chatDeletesRunning.has(taskId) && chat.members.every(({ id }) => this.deps.store.get(id)?.state === 'active'))
      this.storeChatIntent(taskId)
  }

  private dropIntentUnlessTrashed(taskId: string): void {
    const state = this.deps.store.get(taskId)?.state
    if (state === 'trashed' || state === 'purge-started') return
    // A committed delete (an incognito chat's) stays recorded until its thread is gone, wherever a failure left it.
    if (this.committed(taskId) && state && state !== 'purged') return
    this.forgetIntent(taskId)
  }

  /** Changes the record of the chat delete `plan` in place (its tries); a record that is gone, or another delete's, stays as it is. */
  private updateChatIntent(root: string, plan: ChatDeleteIntent, change: (intent: ChatDeleteIntent) => void): void {
    this.deps.store.withGate('_chat-delete', () => {
      const intents = this.readChatIntents()
      const intent = intents[root]
      if (!intent || !samePlan(intent, plan)) return
      change(intent)
      atomicWriteJsonSync(this.chatIntentsPath, intents)
    })
  }

  /** Removes the record of the chat delete `plan`; a newer delete of the same thread keeps its own. */
  private dropChatIntent(root: string, plan: ChatDeleteIntent): void {
    this.deps.store.withGate('_chat-delete', () => {
      const intents = this.readChatIntents()
      if (!samePlan(intents[root], plan)) return
      delete intents[root]
      atomicWriteJsonSync(this.chatIntentsPath, intents)
    })
  }

  /**
   * A pass could not finish the delete of `taskId`, for `error`. It stays in the trash with its delete recorded for the
   * next pass, until {@link CUT_SHORT_TRIES} passes have tried: then it goes back to Archived, and the reason is
   * reported with it. One whose purge started cannot be put back: it is tried again at every pass.
   */
  private async refusedInPass(taskId: string, intent: DeleteIntent, error: unknown): Promise<PendingDeleteOutcome> {
    const reason = messageOf(error)
    const tried = triesOf(intent) + 1
    const forGood = this.goesForGood(taskId)
    if (tried < CUT_SHORT_TRIES || forGood) {
      // The purge may have started meanwhile; the intent is still this delete's.
      const current = this.readIntents()[taskId]
      if (current) this.setIntent(taskId, { ...current, tries: tried, triedAtStart: undefined })
      return { taskId, outcome: 'kept', reason: forGood ? `${reason} (an incognito chat is tried again until it is gone)` : `${reason} (tried ${tried} of ${CUT_SHORT_TRIES} times; then it goes back to Archived)` }
    }
    // A purge that started can't be undone: the next pass finishes it, as before.
    if (this.deps.store.get(taskId)?.state !== 'trashed') return { taskId, outcome: 'kept', reason }
    await this.putBack([taskId])
    if (this.deps.store.get(taskId)?.state !== 'active') return { taskId, outcome: 'kept', reason: `${reason} (and it could not be put back in Archived)` }
    try { this.deps.archive(taskId) } catch { /* It is listed again either way. */ }
    return { taskId, outcome: 'archived', reason: `${CUT_SHORT_TRIES} tries could not delete it: ${reason}` }
  }

  /** As {@link refusedInPass}, for a chat delete: its members fenced by this delete go back together. */
  private async chatRefusedInPass(root: string, plan: ChatDeleteIntent, error: unknown): Promise<PendingDeleteOutcome> {
    const reason = messageOf(error)
    const tried = triesOf(plan) + 1
    const records = plan.members.map(({ id }) => this.deps.store.get(id))
    const nothingRemoved = records.every((record) => !record || record.state === 'active' || record.state === 'trashed')
    const forGood = this.goesForGood(root)
    if (tried < CUT_SHORT_TRIES || !nothingRemoved || forGood) {
      this.updateChatIntent(root, plan, (intent) => { intent.tries = tried })
      return { taskId: root, outcome: 'kept', reason: forGood ? `${reason} (an incognito chat is tried again until it is gone)` : tried < CUT_SHORT_TRIES ? `${reason} (tried ${tried} of ${CUT_SHORT_TRIES} times; then it goes back to Archived)` : reason }
    }
    const fencedHere = records.filter((record): record is TaskLifecycleRecord =>
      record?.state === 'trashed' && currentLifecycleOperation(record)?.chatOnly === true
      && plan.members.some((member) => !member.wasTrashed && member.id === record.taskId && currentLifecycleOperation(record)?.id === member.operationId))
    await this.putBack(fencedHere.map((record) => record.taskId))
    if (fencedHere.every((record) => this.deps.store.get(record.taskId)?.state === 'active')) this.dropChatIntent(root, plan)
    if (this.deps.store.get(root)?.state !== 'active') return { taskId: root, outcome: 'kept', reason: `${reason} (and it could not be put back in Archived)` }
    try { this.deps.archive(root) } catch { /* It is listed again either way. */ }
    return { taskId: root, outcome: 'archived', reason: `${CUT_SHORT_TRIES} tries could not delete it: ${reason}` }
  }

  /**
   * Finishes the deletes left in the trash: the one a delete just admitted (`only`, its members), and at every
   * storage cleanup pass and every start, any that are left (a purge that failed, a quit or crash in between). Each is
   * finished as it was asked, with the consent it recorded and the checks it was admitted with, read again; when that
   * is not allowed (unpublished work without the person's consent) it goes back to Archived. A delete still deciding,
   * or one another pass is finishing, is left to it. `skip` names threads the move to Archived is still bringing back.
   *
   * `atStart`: a thread in the trash with no recorded delete (an older build's trash, one the move to Archived could not
   * bring back) is never purged: it goes back to Archived, or stays where it is when it cannot. A pass leaves it for the
   * start.
   */
  async finishPending(options: { only?: ReadonlySet<string>; skip?: ReadonlySet<string>; atStart?: boolean } = {}): Promise<PendingDeleteOutcome[]> {
    const results: PendingDeleteOutcome[] = []
    const wanted = (id: string): boolean => !options.only || options.only.has(id)
    const pendingChats = this.readChatIntents()
    const chatMembers = new Set(Object.values(pendingChats).flatMap(({ members }) => members.map(({ id }) => id)))
    for (const taskId of Object.keys(pendingChats)) {
      // Read again: one before it in this pass may have taken a while, and this delete may have ended or been asked anew.
      const plan = this.readChatIntents()[taskId]
      if (!plan) continue
      const ids = plan.members.map(({ id }) => id)
      if (!ids.some(wanted) || ids.some((id) => options.skip?.has(id)) || this.chatDeletesRunning.has(taskId) || this.busyWith(ids)) continue
      for (const id of ids) this.finishing.add(id)
      try {
        await this.finishChatDelete(taskId, plan, { purge: true, inPass: true })
        results.push({ taskId, outcome: 'purged', human: true })
      } catch (error) {
        results.push({ ...await this.chatRefusedInPass(taskId, plan, error), human: true })
      } finally {
        for (const id of ids) this.finishing.delete(id)
      }
    }
    // Consent recorded for a delete that is over (the thread was restored, or is gone) is dropped.
    for (const taskId of Object.keys(this.readIntents())) if (wanted(taskId) && !this.busyWith([taskId])) this.dropIntentUnlessTrashed(taskId)
    const tried = new Set<string>([...options.skip ?? [], ...chatMembers])
    for (let progress = true; progress;) {
      progress = false
      const records = this.deps.store.list()
      const byId = new Map(records.map((record) => [record.taskId, record]))
      // A purge that started and stopped (a file in use) is finished from its ledger, without a new check.
      const started = (record: TaskLifecycleRecord): boolean => record.state === 'purge-started' && Boolean(this.readIntents()[record.taskId])
      // An owner first: purging it detaches a child trashed on its own, which the next round finishes.
      const tops = records.filter((record) => (record.state === 'trashed' || started(record)) && !tried.has(record.taskId) && byId.get(record.parentTaskId ?? '')?.state !== 'trashed')
      for (const record of tops) {
        tried.add(record.taskId)
        progress = true
        if (!wanted(record.taskId) || this.busyWith([record.taskId])) continue
        const intent = this.readIntents()[record.taskId]
        if (!intent) {
          if (!options.atStart) continue
          // An incognito chat is never put back: its own pass deletes it from here (`IncognitoThreadReaper`).
          if (this.goesForGood(record.taskId)) {
            results.push({ taskId: record.taskId, outcome: 'kept', reason: 'an incognito chat is deleted by its own pass' })
            continue
          }
          await this.putBack([record.taskId])
          if (this.deps.store.get(record.taskId)?.state === 'active') {
            try { this.deps.archive(record.taskId) } catch { /* It is listed again either way. */ }
            results.push({ taskId: record.taskId, outcome: 'archived' })
          } else results.push({ taskId: record.taskId, outcome: 'kept', reason: 'no delete was asked for, and it could not be put back' })
          continue
        }
        this.finishing.add(record.taskId)
        try {
          results.push({ ...await this.finishOne(record, intent), ...(intent.human ? { human: true as const } : {}) })
        } finally {
          this.finishing.delete(record.taskId)
        }
      }
    }
    return results
  }

  /** One delete of `finishPending`: checked again (unless its purge started), then purged. */
  private async finishOne(record: TaskLifecycleRecord, intent: DeleteIntent): Promise<PendingDeleteOutcome> {
    const taskId = record.taskId
    if (record.state === 'trashed') {
      try {
        await this.check(taskId, intent)
      } catch (error) {
        if (!(error instanceof DomainRpcError && error.code === 'thread_has_unpublished_work') || this.goesForGood(taskId)) return this.refusedInPass(taskId, intent, error)
        await this.putBack([taskId])
        if (this.deps.store.get(taskId)?.state !== 'active') return { taskId, outcome: 'kept', reason: 'could not be put back' }
        try { this.deps.archive(taskId) } catch { /* It is listed again either way. */ }
        return { taskId, outcome: 'archived', reason: 'It has unpublished work, and its delete had no consent to discard it.' }
      }
    }
    try {
      await this.finish(taskId, intent)
      return { taskId, outcome: 'purged' }
    } catch (error) {
      return this.refusedInPass(taskId, intent, error)
    }
  }

  /** At start, after the move of the old trash to Archived: see {@link finishPending}. */
  finishCutShort(skip: ReadonlySet<string> = new Set()): Promise<PendingDeleteOutcome[]> {
    return this.finishPending({ skip, atStart: true })
  }
}
