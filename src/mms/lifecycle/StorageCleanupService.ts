import { disconnectedWorktreeFolder, isReservedInRepositoryFolder, worktreeContainers, worktreeRegistrationOf } from '../worktree/worktreeLayout'
import { worktreeLastUsed, type WorktreeList, type WorktreeRecord } from '../worktree/WorktreeList'
import { bringBackSavedAsync, dropSave, finishSweepsAsync, LOCKED_REASON, saveProblemAsync, sweepWorktreeAsync, worktreeLockedAsync } from '../worktree/worktreeSave'
import { deleteFolder, dropThreadRefs, folderFacts, forgetTarget, overLimitFolders, removeTarget, unclaimedFolders, type UnclaimedFolder } from '../worktree/storagePage'
import { addWorktree, worktreeCheckoutPlan } from '../worktree/worktreeCheckout'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, type Dirent } from 'node:fs'
import { access, readdir, stat, statfs } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { TaskLifecycleRecord } from '../../shared/resourceLifecycle'
import { REPORT_ENTRY_LIMIT, storagePolicyRemoves, storagePolicySavesWorktrees, storagePolicyTrims, type StorageCleanupItem, type StorageCleanupReport, type StorageLastCheck, type StoragePolicy, type StorageWorktreeAction, type StorageWorktreeList, type StorageWorktreeRow } from '../../shared/storage'
import type { Thread } from '../../shared/types'
import type { ThreadWorkspaceMetadata } from '../../shared/workspace'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { acquireRepositoryLease } from '../git/RepositoryLease'
import { resolveRepositoryIdentityAsync } from '../git/RepositoryIdentity'
import { isExecutionLeaseHeld, releaseExecutionLeaseHandle, STORAGE_CLEANUP_LEASE_SOURCE, tryAcquireExecutionLease } from '../queue/ThreadExecutionLease'
import { checkTrimFolders, deleteAside, deleteTrimLeftovers, moveTrimFoldersAside, readMountPoints, TrimJournal, trimJournalPath, writeTrimNote, type TrimFolder } from '../worktree/dependencyTrim'
import { measureTree, type Measurement } from './diskMeasure'
import { canonicalPathAsync, pathsOverlap } from './canonicalPath'
import type { ResourceLifecycleStore } from './ResourceLifecycleStore'
import type { PolicySnapshot, StoragePolicyStore } from './StoragePolicyStore'
import { expireSnapshotTrash } from '../workspace/SnapshotWorkspace'
import { expireTrashedSnapshotRefs, trashRemovedProjectStores } from '../actions/SnapshotRefReleaseService'
import { inBackgroundGitLane } from '../git/gitSpawn'

const DAY_MS = 86_400_000
const FIRST_RUN_DELAY_MS = 5 * 60_000
const RUN_INTERVAL_MS = 60 * 60_000
const POLICY_CHANGE_DELAY_MS = 60_000
const REPOSITORY_LEASE_WAIT_MS = 2_000
const MEASURE_BUDGET_MS = 20_000
/** How long the Storage page's list may spend measuring sizes in one call; the rest show none until the next. */
const PAGE_MEASURE_BUDGET_MS = 8_000
/** How long a size and last-used time measured for the page stand. */
const PAGE_MEASURE_TTL_MS = 10 * 60_000
/** A confirmed Remove or Forget whose target is not what the page showed. */
const CHANGED_SINCE_LISTED = 'Changed since the list was shown; check again'
/** How often free space is read for the low disk rule, besides every cleanup run. */
const LOW_DISK_CHECK_MS = 10 * 60_000
/** The low disk rule trims only worktrees unused at least this long, whatever their rule's days. */
const LOW_DISK_MIN_UNUSED_MS = 60 * 60_000
const GB = 1024 ** 3
/** Whether `path` is there, as `existsSync` answers; read without blocking. */
const present = (path: string): Promise<boolean> => access(path).then(() => true, () => false)
export interface StorageCleanupDeps {
  store: ResourceLifecycleStore
  threads: { getThread(threadId: string): Pick<Thread, 'id' | 'name' | 'projectId' | 'createdAt'> | undefined }
  policy: StoragePolicyStore
  /** Why a thread is not idle (`threadHasPendingWork`), or undefined. */
  idle(threadId: string): string | undefined
  /**
   * Why others use the folder `path` (a worktree a rule would remove), or undefined: a project's folder is in it, or a
   * turn or terminal of a thread other than `exceptThreadId` and its subagents works in it. Removing the folder would
   * pull it out from under them, and `idle` looks only at the thread itself. Without it, nothing else is checked.
   */
  otherWork?(path: string, exceptThreadId?: string): string | undefined
  installationHome: string
  codeHost?: { cachedDefaultBranch(cwd: string): string | undefined }
  now?: () => number
  /**
   * The installation's worktree list (`WorktreeList`): the trim and remove rules act on this profile's records on it, and
   * ask it whether any profile uses a worktree. Without it, neither rule does anything.
   */
  worktreeList?: WorktreeList
  /** Told after every run with its report, so disk usage can be measured again when a run freed space. */
  onRunComplete?: (report: StorageCleanupReport) => void
  /** Stops disk measurement until the returned function is called. A run and an immediate removal hold it while they rename and delete. */
  quiesceDisk?: () => Promise<() => void>
  /** Test seam: the bytes free for this process on the drive holding `path`, or undefined when unreadable. Defaults to `statfs`. */
  freeSpace?: (path: string) => Promise<number | undefined>
  /** Test seam; defaults to `measureTree`. */
  measure?: typeof measureTree
  /** The folder names the worktree's project adds to the ones trimmed (Settings → Storage → Extra folders to trim). */
  extraTrimFolders?(record: WorktreeRecord): readonly string[]
  /** Deletes the spare worktrees that are over a limit (`tidySpares`), before any rule trims or removes a worktree. */
  tidySpares?(): Promise<void>
  /** Told when an action on the Storage page freed space, so disk usage is measured again. */
  onSpaceChanged?(): void
}


/** What evaluation decided about trimming one listed worktree. `skip`: nothing to say (used recently, nothing to trim). */
type TrimVerdict = { skip: true } | { keep: string } | { trim: TrimFolder[]; ageDays: number; days: number; task: TaskLifecycleRecord }
/**
 * What evaluation decided about saving and removing one listed worktree. `task`: the owner thread whose lease the sweep
 * takes; a deleted thread's or an ended dispatch job's worktree has none.
 */
type UnusedVerdict = { skip: true } | { keep: string } | { remove: true; ageDays: number; days: number; task?: TaskLifecycleRecord; measurement: Measurement }
/** What a trim moved out of a worktree and deleted, and what it could not. */
interface TrimmedFolders { gone: string[]; skipped: string[]; bytes: number; files: number; estimated: boolean; partial: boolean; failed?: string }

/** How long after a delete answers its worktrees are saved and deleted (`sweepDeletedSoon`). */
const DELETED_SWEEP_AFTER_MS = 500
const approximate = (measurement: Pick<Measurement, 'estimated' | 'partial'>) => ({
  ...(measurement.estimated || measurement.partial ? { bytesApproximate: true as const } : {}),
  ...(measurement.partial && !measurement.estimated ? { bytesLowerBound: true as const } : {})
})
const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`
/** A trim row's reason: how long the worktree was unused, and which folders went or would go. */
function unusedReason(ageDays: number): string {
  return `Unused for ${Math.floor(ageDays)} days; saved and removed, and it comes back when the thread is used`
}
const DELETED_REASON = 'Thread was deleted; its work is saved and can be restored from Storage'
const DISPATCH_REASON = 'Dispatch ended; its work is saved'

function namedFolders(folders: readonly string[]): string {
  return `${folders.slice(0, 3).join(', ')}${folders.length > 3 ? ` and ${folders.length - 3} more` : ''}`
}

/** What the page says when a Trim found nothing to trim: no failure, and why when a folder was passed over. */
function nothingToTrim(skipped: ReadonlyArray<{ reason: string }>): string {
  return skipped.length ? `Nothing to trim: ${skipped[0]!.reason}.` : 'Nothing to trim.'
}

function trimReason(ageDays: number, folders: readonly string[]): string {
  return `Unused for ${plural(Math.floor(ageDays), 'day')}: ${namedFolders(folders)}`
}
const samePath = (a: string, b: string): boolean => process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b)

/**
 * A report's or a dry run's rows with each thread named once: a row repeated exactly is dropped, and threads that share a
 * name are told apart by the start of their id, so two threads never read as one listed twice.
 */
export function distinctRows<T extends { threadId?: string; rule: string; label: string; reason?: string }>(rows: readonly T[], outcome: (row: T) => string): T[] {
  const seen = new Set<string>()
  const unique = rows.filter((row) => {
    if (!row.threadId) return true
    const key = JSON.stringify([row.threadId, row.rule, row.label, outcome(row), row.reason])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const threadsByLabel = new Map<string, Set<string>>()
  for (const row of unique) if (row.threadId) threadsByLabel.set(row.label, (threadsByLabel.get(row.label) ?? new Set()).add(row.threadId))
  return unique.map((row) => row.threadId && threadsByLabel.get(row.label)!.size > 1 ? { ...row, label: `${row.label} (${row.threadId.slice(0, 8)})` } : row)
}

function readWorkspaceFile(location: string): ThreadWorkspaceMetadata | undefined {
  const path = join(location, 'workspace.json')
  if (!existsSync(path)) return undefined
  const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<ThreadWorkspaceMetadata>
  if (typeof value.worktreePath !== 'string' || typeof value.branch !== 'string' || typeof value.repositoryId !== 'string' || typeof value.headSha !== 'string' || !isAbsolute(value.worktreePath)) throw new Error('Workspace record is invalid')
  return value as ThreadWorkspaceMetadata
}

const yieldToLoop = (): Promise<void> => new Promise<void>((resolveYield) => setImmediate(resolveYield))

/** Whether `root` holds at least one non-directory entry (stopping on the first), or exceeds a small directory bound. */
async function hasAnyFile(root: string): Promise<boolean> {
  const stack = [root]
  let dirs = 0
  while (stack.length) {
    if (++dirs > 64) return true
    const current = stack.pop()!
    let entries: Dirent[]
    try { entries = await readdir(current, { withFileTypes: true }) } catch { return true }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) return true
      stack.push(join(current, entry.name))
    }
  }
  return false
}

/**
 * The daemon's storage cleanup rules. It acts on the worktree list in a fixed order with a plain reason for every keep:
 * it trims and saves then deletes unused worktrees after the thread and repository leases are held and the checks are
 * repeated, saves then deletes at once the worktrees of deleted threads and ended dispatch jobs, and stores the last
 * report. A saved worktree comes back on use (`worktreeSave.ts`).
 */
export class StorageCleanupService {
  private current?: Promise<StorageCleanupReport>
  private currentTrigger?: StorageCleanupReport['trigger']
  /** A manual run waiting for the scheduled run in progress to finish. */
  private queuedManual?: Promise<StorageCleanupReport>
  private firstRun?: ReturnType<typeof setTimeout>
  private interval?: ReturnType<typeof setInterval>
  private afterPolicyChange?: ReturnType<typeof setTimeout>
  private stopping = false
  private now: () => number
  private readonly measure: typeof measureTree
  private lowDiskTimer?: ReturnType<typeof setInterval>
  /**
   * Drives found low with nothing left to trim, until when they are not looked at again: a worktree becomes eligible only
   * after an hour unused, so nothing changes sooner, and a low drive is not walked and reported every ten minutes.
   */
  private readonly lowDiskQuiet = new Map<string, number>()
  private readonly freeSpace: (path: string) => Promise<number | undefined>
  /** The save and delete of deleted threads' worktrees a delete asked for (`sweepDeletedSoon`), waiting or running. */
  private deletedSweep?: { timer?: ReturnType<typeof setTimeout>; running?: Promise<void>; again?: boolean }

  constructor(private readonly deps: StorageCleanupDeps) {
    this.now = deps.now ?? Date.now
    this.measure = deps.measure ?? measureTree
    this.freeSpace = deps.freeSpace ?? (async (path) => {
      try { const info = await statfs(path); return Number(info.bavail) * Number(info.bsize) } catch { return undefined }
    })
  }

  /** Test seam: replaces the clock used for ages and report times. */
  setClockForTests(now: () => number): void { this.now = now }

  start(): void {
    if (this.interval || this.firstRun) return
    this.stopping = false
    this.firstRun = setTimeout(() => {
      this.firstRun = undefined
      void inBackgroundGitLane(() => this.run('schedule')).catch(() => undefined)
      this.interval = setInterval(() => { void inBackgroundGitLane(() => this.run('schedule')).catch(() => undefined) }, RUN_INTERVAL_MS)
      this.interval.unref()
    }, FIRST_RUN_DELAY_MS)
    this.firstRun.unref()
    this.lowDiskTimer = setInterval(() => { void this.checkLowDisk().catch(() => undefined) }, LOW_DISK_CHECK_MS)
    this.lowDiskTimer.unref()
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.firstRun) clearTimeout(this.firstRun)
    if (this.interval) clearInterval(this.interval)
    if (this.afterPolicyChange) clearTimeout(this.afterPolicyChange)
    if (this.lowDiskTimer) clearInterval(this.lowDiskTimer)
    this.firstRun = this.interval = this.afterPolicyChange = this.lowDiskTimer = undefined
    if (this.deletedSweep?.timer) clearTimeout(this.deletedSweep.timer)
    await this.current?.catch(() => undefined)
    await this.queuedManual?.catch(() => undefined)
    await this.deletedSweep?.running?.catch(() => undefined)
  }

  /**
   * A delete handed worktrees to the list (`ThreadDeleter`): they are saved and deleted soon, after the delete's reply,
   * whatever rules are on. Requests made while one waits or runs share it, and one made while it runs runs again after.
   */
  sweepDeletedSoon(): void {
    if (this.stopping || !this.deps.worktreeList) return
    const sweep = this.deletedSweep ??= {}
    if (sweep.running) { sweep.again = true; return }
    if (sweep.timer) return
    sweep.timer = setTimeout(() => {
      sweep.timer = undefined
      sweep.running = (async () => {
        // After a run in progress, which may be sweeping the same worktrees.
        while (this.current || this.queuedManual) await (this.queuedManual ?? this.current)!.catch(() => undefined)
        const items = await inBackgroundGitLane(() => this.deletedPhase())
        if (items.some((item) => item.outcome === 'removed')) { try { this.deps.onRunComplete?.(this.buildReport('schedule', this.now(), items)) } catch { /* Only a listener. */ } }
      })().catch((error: unknown) => {
        console.warn('a deleted thread\'s worktrees could not be saved and deleted now; the next storage cleanup tries again', { error: error instanceof Error ? error.message : String(error) })
      }).finally(() => {
        sweep.running = undefined
        if (sweep.again && !this.stopping) { sweep.again = false; this.sweepDeletedSoon() }
      })
    }, DELETED_SWEEP_AFTER_MS)
    sweep.timer.unref?.()
  }

  /** Resolves once the save and delete a delete asked for is done (tests and shutdown). */
  async deletedSettled(): Promise<void> {
    for (;;) {
      const sweep = this.deletedSweep
      if (!sweep?.timer && !sweep?.running) return
      if (sweep.running) await sweep.running.catch(() => undefined)
      else await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  /** Runs once, a minute after the policy last changed; further changes restart the minute. */  /** Runs once, a minute after the policy last changed; further changes restart the minute. */
  scheduleAfterPolicyChange(): void {
    if (this.stopping) return
    if (this.afterPolicyChange) clearTimeout(this.afterPolicyChange)
    this.afterPolicyChange = setTimeout(() => {
      this.afterPolicyChange = undefined
      void inBackgroundGitLane(() => this.run('schedule')).catch(() => undefined)
    }, POLICY_CHANGE_DELAY_MS)
    this.afterPolicyChange.unref()
  }

  /** True while a run is in progress (or queued behind one). Disk usage scans wait for it. */
  isRunning(): boolean { return this.current !== undefined || this.queuedManual !== undefined }

  lastReport(): StorageCleanupReport | null {
    const path = this.reportPath
    try { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as StorageCleanupReport : null } catch { return null }
  }

  /**
   * One run at a time: a request during a run gets that run's report. The exception is a manual run ("Clean up now")
   * asked for during a scheduled one: the manual request follows it and gets its own run. Repeated manual requests share
   * that one queued run.
   */
  run(trigger: StorageCleanupReport['trigger']): Promise<StorageCleanupReport> {
    if (!this.current) return this.begin(trigger)
    if (trigger === 'manual' && this.currentTrigger === 'schedule') {
      this.queuedManual ??= this.current.catch(() => undefined).then(() => this.begin('manual')).finally(() => { this.queuedManual = undefined })
      return this.queuedManual
    }
    return this.current
  }

  private begin(trigger: StorageCleanupReport['trigger']): Promise<StorageCleanupReport> {
    this.currentTrigger = trigger
    const run: Promise<StorageCleanupReport> = this.execute(trigger).finally(() => { if (this.current === run) { this.current = undefined; this.currentTrigger = undefined } })
    this.current = run
    return run
  }

  private get reportPath(): string { return join(this.deps.store.root, 'storage-cleanup-last-run.json') }

  /**
   * Why a live thread is busy, or undefined. A thread the live thread index does not list (its project was removed and
   * added again, say) has nothing running: the lookups behind `idle` fail with "Thread not found" for it, which is no
   * reason to keep its worktree. Its worktree is judged by the same rules, and the thread lease a retirement takes still
   * guards it.
   */
  private busyReason(taskId: string): string | undefined {
    try { return this.deps.idle(taskId) }
    catch (error) { if (!this.deps.threads.getThread(taskId)) return undefined; throw error }
  }

  private labelFor(taskId: string): { label: string; projectId?: string } {
    const thread = this.deps.threads.getThread(taskId)
    if (thread) return { label: thread.name || taskId, ...(thread.projectId ? { projectId: thread.projectId } : {}) }
    try {
      const record = this.deps.store.get(taskId)
      const meta = record && JSON.parse(readFileSync(join(record.location, 'meta.json'), 'utf8')) as { name?: unknown; projectId?: unknown }
      if (meta && typeof meta.name === 'string' && meta.name.trim()) return { label: meta.name, ...(typeof meta.projectId === 'string' ? { projectId: meta.projectId } : {}) }
    } catch { /* The id still identifies it. */ }
    return { label: taskId }
  }

  private async execute(trigger: StorageCleanupReport['trigger']): Promise<StorageCleanupReport> {
    // Disk measurement holds handles that make a worktree look in use to the rename probe; it waits for the run.
    const resume = await this.deps.quiesceDisk?.()
    try { return await this.executeQuiet(trigger) } finally { resume?.() }
  }

  private async executeQuiet(trigger: StorageCleanupReport['trigger']): Promise<StorageCleanupReport> {
    const startedMs = this.now()
    const items: StorageCleanupItem[] = []
    // One snapshot for the whole run: the rules, and the digest that is compared under the leases, come from the same read.
    let snapshot: PolicySnapshot | undefined
    let hasRule = true
    // A rule that removes something, as opposed to trimming: only these need the worktree, dispatch and orphan passes.
    let removes = true
    await this.deps.tidySpares?.()
    try {
      snapshot = this.deps.policy.snapshot()
      removes = storagePolicyRemoves(snapshot.policy)
      hasRule = removes || storagePolicyTrims(snapshot.policy)
    } catch (error) {
      items.push({ rule: 'worktree-unused', label: 'Storage settings', bytes: 0, outcome: 'failed', reason: `Storage policy could not be read: ${(error as Error).message}` })
    }
    if (snapshot && (removes || trigger === 'manual')) {
      try { items.push(...await this.worktreePhase(snapshot, true, startedMs, trigger)) }
      catch (error) { items.push({ rule: 'worktree-unused', label: 'Worktrees', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
    }
    // A worktree delete a stop or a file in use cut short is finished whatever rules are on: its save already holds it.
    if (!this.stopping) {
      try { items.push(...await this.finishCutShortSweeps()) }
      catch (error) { items.push({ rule: 'worktree-unused', label: 'Worktrees', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
    }
    // Deleted threads' and ended dispatch jobs' worktrees are saved and deleted whatever rules are on.
    if (!this.stopping) {
      try { items.push(...await this.deletedPhase()) }
      catch (error) { items.push({ rule: 'worktree-deleted', label: 'Worktrees of deleted threads', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
    }
    // Snapshot stores already in the trash are settled whatever rules are on now.
    if (!this.stopping) {
      try { items.push(...await this.snapshotTrashItems(startedMs)) }
      catch (error) { items.push({ rule: 'trash', label: 'Snapshot stores in the trash', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
    }
    // After the worktree rules, so a worktree they just saved and deleted is not trimmed first.
    if (snapshot && storagePolicyTrims(snapshot.policy) && !this.stopping) {
      try { items.push(...await this.trimPhase(snapshot, startedMs)) }
      catch (error) { items.push({ rule: 'worktree-trim', label: 'Dependency folders', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
    }
    // Last, so the rules above have freed what they free before a low drive is trimmed early.
    if (snapshot && !this.stopping) {
      try { items.push(...await this.lowDiskPhase(snapshot)) }
      catch (error) { items.push({ rule: 'worktree-trim', label: 'Low disk space', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
    }
    if (snapshot && (removes || trigger === 'manual')) {
      try { items.push(...await this.orphanItems()) } catch { /* Ownership could not be proven; nothing is reported. */ }
    }
    const report = this.buildReport(trigger, startedMs, items)
    // An hourly run with no rule on has nothing to say and must not replace the last manual report, unless it finished
    // or gave up a delete.
    if (trigger === 'manual' || hasRule || items.some((item) => item.rule === 'worktree-deleted' && item.outcome !== 'kept')) {
      try { atomicWriteJsonSync(this.reportPath, report) } catch { /* The report is still returned. */ }
    }
    try { this.deps.onRunComplete?.(report) } catch { /* A listener never changes what the run reports. */ }
    return report
  }

  private buildReport(trigger: StorageCleanupReport['trigger'], startedMs: number, allItems: StorageCleanupItem[]): StorageCleanupReport {
    const items = distinctRows(allItems, (row) => row.outcome)
    const rank = { failed: 0, removed: 1, kept: 2 } as const
    const sorted = [...items].sort((a, b) => rank[a.outcome] - rank[b.outcome])
    const removed = sorted.filter((item) => item.outcome === 'removed')
    const approximateRemoved = removed.filter((item) => item.bytesApproximate)
    const bytesApproximate = approximateRemoved.length > 0
    return {
      startedAt: new Date(startedMs).toISOString(),
      completedAt: new Date(this.now()).toISOString(),
      trigger,
      bytesRecovered: removed.reduce((sum, item) => sum + item.bytes, 0),
      bytesApproximate,
      ...(bytesApproximate && approximateRemoved.every((item) => item.bytesLowerBound) ? { bytesLowerBound: true } : {}),
      counts: { removed: removed.length, kept: items.filter((item) => item.outcome === 'kept').length, failed: items.filter((item) => item.outcome === 'failed').length },
      items: sorted.slice(0, REPORT_ENTRY_LIMIT),
      omittedCount: Math.max(0, sorted.length - REPORT_ENTRY_LIMIT)
    }
  }

  // ---- Worktrees ----

  private async worktreePhase(snapshot: PolicySnapshot, timeRulesEnabled: boolean, now: number, _trigger: StorageCleanupReport['trigger']): Promise<StorageCleanupItem[]> {
    return this.unusedPhase(snapshot, now, timeRulesEnabled)
  }

  /**
   * Snapshot stores of folders without Git that went to the trash (a removed project's, once no thread used it; a deleted
   * thread's with no project), and the files deleted threads' restores kept in a shared store: deleted once they have
   * waited as long as a retired worktree.
   */
  private async snapshotTrashItems(now: number): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    const moved = trashRemovedProjectStores()
    if (moved) items.push({ rule: 'trash', label: 'Snapshot stores of removed projects', bytes: 0, outcome: 'removed', reason: `${moved} moved to the trash` })
    for (const entry of expireSnapshotTrash(now)) {
      if (!entry.removed && entry.reason === 'Waiting in the trash') continue
      items.push({ rule: 'trash', label: `Snapshot store in the trash (${entry.name})`, bytes: 0, outcome: entry.removed ? 'removed' : 'kept', reason: entry.reason })
    }
    const refs = await expireTrashedSnapshotRefs(now)
    if (refs.length) items.push({ rule: 'trash', label: 'Files kept by deleted threads’ restores', bytes: 0, outcome: 'removed', reason: `${refs.length} deleted from the trash after an hour` })
    return items
  }

  // ---- Worktrees on the list: trim, and save then delete ----

  /**
   * This profile's records on the installation's worktree list a time rule may act on: live or trimmed, not kept ready,
   * and a thread's, a subagent's or a workflow agent's (a dispatch job's worktree is its own, and a deleted thread's has
   * its own rule: `deletedPhase`). Read in a fixed order.
   */
  private async listCandidates(): Promise<WorktreeRecord[]> {
    const list = this.deps.worktreeList
    if (!list) return []
    return (await list.list())
      .filter((record) => record.owner.profileId === this.deps.store.profileId && record.owner.kind !== 'dispatch' && record.owner.kind !== 'deleted-thread' && record.owner.kind !== 'folder' && !record.keepReady)
      .filter((record) => record.state.kind === 'live' || record.state.kind === 'trimmed')
      .sort((a, b) => a.path.localeCompare(b.path))
  }

  /** The thread a listed worktree works for: its own thread or subagent, or the thread a workflow agent runs in. */
  private ownerThread(record: WorktreeRecord): string {
    return record.owner.kind === 'dispatch' ? record.owner.jobId : record.owner.threadId
  }

  /**
   * The owner thread's lifecycle record while it is active: its folder is where its lease is taken. A deleted thread's
   * worktree and a dispatch job's have none (`deletedPhase`).
   */
  private ownerTask(record: WorktreeRecord): TaskLifecycleRecord | undefined {
    if (record.owner.kind === 'deleted-thread' || record.owner.kind === 'dispatch') return undefined
    const task = this.deps.store.get(this.ownerThread(record))
    return task?.state === 'active' ? task : undefined
  }

  /**
   * Whether this profile's worktree is saved and deleted at once, whatever the settings (`deletedPhase`): a deleted
   * thread's (`deleted-thread`); a thread's, subagent's or workflow agent's whose thread is deleted or being deleted, as
   * when a stop came between the delete and its hand-over; or an ended dispatch job's (`WorktreeList.endDispatch`).
   */
  private dueNow(record: WorktreeRecord): boolean {
    if (record.owner.profileId !== this.deps.store.profileId) return false
    if (record.owner.kind === 'dispatch') return record.owner.endedAt !== undefined
    if (record.owner.kind === 'deleted-thread') return true
    const state = this.deps.store.get(record.owner.threadId)?.state
    return state === 'deleting' || state === 'purged'
  }

  /** The rule and reason a worktree that is due at once (`dueNow`) is reported with. */
  private dueAs(record: WorktreeRecord): { rule: 'worktree-deleted' | 'worktree-unused'; reason: string } {
    return record.owner.kind === 'dispatch' ? { rule: 'worktree-unused', reason: DISPATCH_REASON } : { rule: 'worktree-deleted', reason: DELETED_REASON }
  }

  /** The days a rule waits for this worktree: a subagent's go by the subagent setting, for trimming and removing alike. */
  private daysFor(record: WorktreeRecord, policy: StoragePolicy, rule: 'trim' | 'remove'): number | null {
    if (record.owner.kind === 'subagent') return policy.worktrees.subagentDays
    return rule === 'trim' ? policy.worktrees.trimDays : policy.worktrees.removeDays
  }

  /**
   * Why a listed worktree is in use now, in any profile of the installation (`WorktreeList.inUse`), or by its own thread
   * here; undefined when nothing uses it.
   */
  private listedInUse(record: WorktreeRecord): string | undefined {
    const thread = record.owner.kind === 'dispatch' ? undefined : this.ownerThread(record)
    return this.deps.worktreeList?.inUse(record) ?? (thread ? this.busyReason(thread) : undefined) ?? this.deps.otherWork?.(record.path, thread)
  }

  /**
   * Whether a listed worktree is one a rule may look at, in a fixed order, cheap checks first: on a drive that is connected,
   * there and registered by Git for its repository, and, for a thread's or subagent's, the very worktree its ready
   * workspace record names (not a draft's, not one being rebuilt). Then how long it has been unused (`worktreeLastUsed`).
   * Undefined to skip without a row.
   */
  private async listedAge(record: WorktreeRecord, task: TaskLifecycleRecord, now: number): Promise<number | undefined> {
    if (await disconnectedWorktreeFolder(record.path)) return undefined
    if (!await present(join(record.path, '.git'))) return undefined
    const registration = await worktreeRegistrationOf(record.path)
    if ('problem' in registration || registration.repositoryId !== record.repositoryId) return undefined
    if (record.owner.kind === 'thread' || record.owner.kind === 'subagent') {
      let workspace: ThreadWorkspaceMetadata | undefined
      try { workspace = readWorkspaceFile(task.location) } catch { return undefined }
      if (!workspace || !samePath(workspace.worktreePath, record.path) || workspace.lifecycle !== 'ready' || workspace.rebuilding || workspace.prepared) return undefined
    }
    return Math.max(0, (now - await worktreeLastUsed(record)) / DAY_MS)
  }

  private listedBase<R extends StorageCleanupItem['rule']>(rule: R, record: WorktreeRecord): { rule: R; threadId?: string; projectId?: string; label: string } {
    // A dispatch job is named by its id: it is no thread.
    if (record.owner.kind === 'dispatch') return { rule, label: `Dispatch ${record.owner.jobId}` }
    const threadId = this.ownerThread(record)
    // A deleted thread is named as it was when it was deleted.
    if (record.owner.kind === 'deleted-thread') return { rule, threadId, label: record.owner.name || threadId }
    return { rule, threadId, ...this.labelFor(threadId) }
  }

  /**
   * Whether a listed worktree's dependency folders are trimmed now: its rule is on, it has been unused for that many days,
   * it has a folder to trim, and nothing uses it. Reads only.
   */
  private async evaluateTrim(record: WorktreeRecord, policy: StoragePolicy, mounts: readonly string[] | undefined, now: number): Promise<TrimVerdict> {
    const days = this.daysFor(record, policy, 'trim')
    const task = this.ownerTask(record)
    if (days === null || !task) return { skip: true }
    const ageDays = await this.listedAge(record, task, now)
    if (ageDays === undefined || ageDays < days) return { skip: true }
    const check = await checkTrimFolders(record.path, mounts, this.extraTrimFolders(record))
    if (!check.folders.length) return check.skipped.length ? { keep: check.skipped[0]!.reason } : { skip: true }
    if (await worktreeLockedAsync(record.path)) return { keep: LOCKED_REASON }
    const busy = this.listedInUse(record)
    if (busy) return { keep: busy }
    if (isExecutionLeaseHeld(task.location)) return { keep: 'Thread is in use' }
    return { trim: check.folders, ageDays, days, task }
  }

  /**
   * The low disk look, every ten minutes between cleanup runs (a run makes it too): one read of free space per drive that
   * holds this profile's worktrees, nothing more when there is room. A drive below the setting gets its worktrees trimmed
   * (`lowDiskPhase`) and the report says why. Skipped while a run is under way, which does it. Spare worktrees go first,
   * whatever the setting.
   */
  async checkLowDisk(): Promise<StorageCleanupReport | undefined> {
    const busy = (): boolean => this.stopping || this.current !== undefined || this.queuedManual !== undefined
    if (busy()) return undefined
    await this.deps.tidySpares?.()
    if (busy() || !this.deps.worktreeList) return undefined
    let snapshot: PolicySnapshot
    try { snapshot = this.deps.policy.snapshot() } catch { return undefined }
    if (snapshot.policy.worktrees.lowDiskFreeGb === null) return undefined
    const run = (async () => {
      const startedMs = this.now()
      const items = await inBackgroundGitLane(() => this.lowDiskPhase(snapshot))
      const report = this.buildReport('schedule', startedMs, items)
      if (items.length) {
        try { atomicWriteJsonSync(this.reportPath, report) } catch { /* The report is still returned. */ }
        try { this.deps.onRunComplete?.(report) } catch { /* Only a listener. */ }
      }
      return report
    })()
    this.currentTrigger = 'schedule'
    const current: Promise<StorageCleanupReport> = run.finally(() => { if (this.current === current) { this.current = undefined; this.currentTrigger = undefined } })
    this.current = current
    return current
  }

  /**
   * The low disk rule: for each file system (device) holding this profile's live worktrees with less free than the setting, trims them
   * least recently used first (`worktreeLastUsed`), reading free space again after each, until it has the setting
   * free. Only worktrees unused for an hour and in use in no profile, not kept ready, whatever their rule's days. It only
   * trims: nothing is saved or removed early. A drive left low with nothing to trim is let be for an hour.
   */
  private async lowDiskPhase(snapshot: PolicySnapshot): Promise<StorageCleanupItem[]> {
    const gb = snapshot.policy.worktrees.lowDiskFreeGb
    const list = this.deps.worktreeList
    if (gb === null || !list) return []
    const threshold = gb * GB
    // By the file system each worktree is on (its device), so one volume is one group whatever folders hold its worktrees.
    const drives = new Map<string, WorktreeRecord[]>()
    for (const record of await list.list()) {
      if (record.owner.profileId !== this.deps.store.profileId || record.owner.kind === 'dispatch' || record.owner.kind === 'deleted-thread' || record.keepReady || record.state.kind !== 'live') continue
      const device = await stat(record.path).then((entry) => String(entry.dev), () => undefined)
      if (device === undefined) continue
      let group = drives.get(device)
      if (!group) drives.set(device, (group = []))
      group.push(record)
    }
    const items: StorageCleanupItem[] = []
    for (const [drive, records] of drives) {
      if (this.stopping) break
      const now = this.now()
      if ((this.lowDiskQuiet.get(drive) ?? 0) > now) continue
      // Free space is read on a worktree of the group, so a mount inside a folder reads its own volume.
      const free = await this.freeSpace(records[0]!.path)
      if (free === undefined || free >= threshold) { this.lowDiskQuiet.delete(drive); continue }
      const used: Array<{ record: WorktreeRecord; at: number }> = []
      for (const record of records) {
        const at = await worktreeLastUsed(record).catch(() => undefined)
        if (at !== undefined && now - at >= LOW_DISK_MIN_UNUSED_MS) used.push({ record, at })
      }
      used.sort((a, b) => a.at - b.at)
      const mounts = await readMountPoints().catch(() => undefined)
      const journal = new TrimJournal(trimJournalPath(this.deps.store.root))
      let trimmed = false
      for (const { record } of used) {
        if (this.stopping) break
        let item: StorageCleanupItem | undefined
        // One worktree that cannot be looked at is reported and passed over; the others and the other drives go on.
        try {
          const task = this.ownerTask(record)
          const ageDays = task ? await this.listedAge(record, task, now) : undefined
          if (!task || ageDays === undefined || ageDays * DAY_MS < LOW_DISK_MIN_UNUSED_MS) continue
          const check = await checkTrimFolders(record.path, mounts, this.extraTrimFolders(record))
          if (!check.folders.length || this.listedInUse(record) || isExecutionLeaseHeld(task.location)) continue
          item = await this.trim(record, { trim: check.folders, ageDays, days: LOW_DISK_MIN_UNUSED_MS / DAY_MS, task }, mounts, journal, snapshot.digest, gb)
        } catch (error) {
          item = { ...this.listedBase('worktree-trim', record), bytes: 0, outcome: 'kept', reason: (error as Error).message }
        }
        items.push(item)
        if (item.outcome !== 'removed') continue
        trimmed = true
        // Free space that cannot be read again stops this drive until the next look.
        const after = await this.freeSpace(record.path)
        if (after === undefined || after >= threshold) break
        await yieldToLoop()
      }
      if (!trimmed) this.lowDiskQuiet.set(drive, now + LOW_DISK_MIN_UNUSED_MS)
    }
    return items
  }

  /**
   * Trims every listed worktree the trim rules make due: what a stopped run left renamed aside goes first, then each due
   * worktree in turn (`trim`).
   */
  private async trimPhase(snapshot: PolicySnapshot, now: number): Promise<StorageCleanupItem[]> {
    const journal = new TrimJournal(trimJournalPath(this.deps.store.root))
    await deleteTrimLeftovers(journal)
    const mounts = await readMountPoints()
    const items: StorageCleanupItem[] = []
    for (const record of await this.listCandidates()) {
      if (this.stopping) break
      let verdict: TrimVerdict
      try { verdict = await this.evaluateTrim(record, snapshot.policy, mounts, now) } catch (error) { verdict = { keep: (error as Error).message } }
      if ('keep' in verdict) items.push({ ...this.listedBase('worktree-trim', record), bytes: 0, outcome: 'kept', reason: verdict.keep })
      else if ('trim' in verdict) items.push(await this.trim(record, verdict, mounts, journal, snapshot.digest))
      await yieldToLoop()
    }
    return items
  }

  /**
   * Takes the owner thread's lease, repeats the checks that can change, renames the folders aside and lets the lease go:
   * a turn waits only for the renames. The folders are then measured and deleted, the record says trimmed, and the next
   * turn in the worktree is told which went (`takeTrimNote`). A folder whose rename fails stays for the next run.
   */
  private async trim(record: WorktreeRecord, verdict: Extract<TrimVerdict, { trim: unknown }>, mounts: readonly string[] | undefined, journal: TrimJournal, policyDigest: string, lowDiskGb?: number): Promise<StorageCleanupItem> {
    const base = this.listedBase('worktree-trim', record)
    const kept = (reason: string): StorageCleanupItem => ({ ...base, bytes: 0, outcome: 'kept', reason })
    const lease = tryAcquireExecutionLease(verdict.task.location, { source: STORAGE_CLEANUP_LEASE_SOURCE })
    if (!lease) return kept('Thread is in use')
    let trimmed: TrimmedFolders
    try {
      const current = await this.deps.worktreeList!.get(record.id)
      if (!current || current.state.kind !== record.state.kind || !samePath(current.path, record.path)) return kept('Worktree changed since check')
      if (current.keepReady) return kept('Kept ready')
      // A manual run evaluates every worktree before it trims the first, so the thread may have been used since.
      if ((this.now() - await worktreeLastUsed(current)) / DAY_MS < verdict.days) return kept('Thread was used since check')
      const busy = this.listedInUse(current)
      if (busy) return kept(busy)
      if (await worktreeLockedAsync(current.path)) return kept(LOCKED_REASON)
      // Right before each rename, with nothing awaited after it: a policy saved during the run (the rule turned off, say),
      // Keep ready set, or a changed state since stops the renames still to come.
      const stillDue = (): string | undefined => {
        if (this.deps.policy.digest() !== policyDigest) return 'Settings changed since check'
        const latest = this.deps.worktreeList!.peek(record.id)
        if (!latest || latest.keepReady) return latest ? 'Kept ready' : 'Worktree changed since check'
        if (latest.state.kind !== current.state.kind) return 'Worktree changed since check'
        return this.listedInUse(current)
      }
      trimmed = await this.trimFolders(current, verdict.trim, verdict.days, mounts, journal, stillDue, lowDiskGb)
    } catch (error) {
      return kept((error as Error).message)
    } finally {
      releaseExecutionLeaseHandle(lease)
    }
    if (!trimmed.gone.length) return kept(trimmed.skipped[0] ?? 'Nothing was trimmed')
    if (trimmed.failed) return { ...base, bytes: 0, outcome: 'failed', reason: `Moved out of the worktree but not deleted yet; the next run deletes it (${trimmed.failed})` }
    const reason = lowDiskGb === undefined ? trimReason(verdict.ageDays, trimmed.gone) : `Trimmed because the drive had less than ${lowDiskGb} GB free: ${namedFolders(trimmed.gone)}`
    return { ...base, bytes: trimmed.bytes, files: trimmed.files, ...approximate(trimmed), outcome: 'removed', reason }
  }

  /**
   * Renames the folders aside (`moveTrimFoldersAside`), records the worktree as trimmed and tells its next turn which went,
   * then measures and deletes them. The caller holds the owner thread's lease for the renames.
   */
  private async trimFolders(record: WorktreeRecord, folders: readonly TrimFolder[], days: number, mounts: readonly string[] | undefined, journal: TrimJournal, stillDue: () => string | undefined, lowDiskGb?: number): Promise<TrimmedFolders> {
    const moved = await moveTrimFoldersAside(record.path, folders, journal, mounts, stillDue)
    // Out of the worktree now, whether or not the delete below finishes: the next turn is told about every one.
    const gone = [...moved.links, ...moved.moved.map(({ folder }) => folder)]
    const result: TrimmedFolders = { gone, skipped: moved.skipped.map(({ reason }) => reason), bytes: 0, files: 0, estimated: false, partial: false }
    if (!gone.length) return result
    if (record.owner.kind === 'thread' || record.owner.kind === 'subagent') {
      try { writeTrimNote(this.deps.store.root, record.owner.threadId, { trimmedAt: new Date(this.now()).toISOString(), days, folders: gone, ...(lowDiskGb === undefined ? {} : { lowDiskGb }) }) }
      catch { /* The folders are gone; only the note to the next turn is missing. */ }
    }
    await this.deps.worktreeList!.changeState(record.id, ['live', 'trimmed'], { kind: 'trimmed', at: new Date(this.now()).toISOString() })
    const deadline = this.now() + MEASURE_BUDGET_MS
    for (const { folder, aside } of moved.moved) {
      const measured = await this.measure(aside, { mode: 'reclaim', budgetMs: Math.max(1, deadline - this.now()) })
      try { await deleteAside(aside, journal) }
      catch (error) { result.failed ??= `${folder}: ${(error as Error).message}`; continue }
      result.bytes += measured.bytes; result.files += measured.files
      result.estimated ||= measured.estimated; result.partial ||= measured.partial
    }
    return result
  }

  /**
   * Whether a listed worktree is saved and removed now: its rule is on, it has been unused for that many days, nothing in
   * any profile uses it, and nothing that keeps a save from being made is there (a merge, rebase or conflict, more
   * ignored files than a save holds once its dependency folders are trimmed). Reads only.
   */
  private async evaluateUnused(record: WorktreeRecord, policy: StoragePolicy, mounts: readonly string[] | undefined, now: number): Promise<UnusedVerdict> {
    const days = this.daysFor(record, policy, 'remove')
    const task = this.ownerTask(record)
    if (days === null || !task) return { skip: true }
    const ageDays = await this.listedAge(record, task, now)
    if (ageDays === undefined || ageDays < days) return { skip: true }
    if (await worktreeLockedAsync(record.path)) return { keep: LOCKED_REASON }
    const busy = this.listedInUse(record)
    if (busy) return { keep: busy }
    if (isExecutionLeaseHeld(task.location)) return { keep: 'Thread is in use' }
    const trim = await checkTrimFolders(record.path, mounts, this.extraTrimFolders(record))
    const cannot = await saveProblemAsync(record.path, trim.folders.map(({ folder }) => folder))
    if (cannot) return { keep: cannot }
    return { remove: true, ageDays, days, task, measurement: await this.measure(record.path, { mode: 'reclaim', budgetMs: MEASURE_BUDGET_MS }) }
  }

  /**
   * Finishes the worktree deletes a stop or a file in use cut short, at every run whatever the rules say: each save
   * already holds its worktree. Only a thread that is there has a lease to take; a deleted one, or a dispatch job,
   * runs nothing.
   */
  private async finishCutShortSweeps(): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    if (!this.deps.worktreeList) return items
    const finished = await finishSweepsAsync(this.deps.worktreeList, (record) => record.owner.profileId === this.deps.store.profileId, async (record) => {
      const task = this.ownerTask(record)
      if (!task) return () => undefined
      const lease = tryAcquireExecutionLease(task.location, { source: STORAGE_CLEANUP_LEASE_SOURCE })
      return lease ? () => releaseExecutionLeaseHandle(lease) : undefined
    })
    for (const { record, outcome } of finished) {
      const due = this.dueNow(record) ? this.dueAs(record) : undefined
      const base = this.listedBase(due?.rule ?? 'worktree-unused', record)
      if ('saved' in outcome) items.push({ ...base, bytes: 0, outcome: 'removed', reason: due?.reason ?? 'A delete that was cut short is finished; it comes back when the thread is used' })
      else if ('kept' in outcome) items.push({ ...base, bytes: 0, outcome: 'kept', reason: outcome.kept })
    }
    return items
  }

  /** Saves and removes every listed worktree the rule makes due (`sweep`). */
  private async unusedPhase(snapshot: PolicySnapshot, now: number, timeRulesEnabled: boolean): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    if (!timeRulesEnabled || !storagePolicySavesWorktrees(snapshot.policy)) return items
    const journal = new TrimJournal(trimJournalPath(this.deps.store.root))
    const mounts = await readMountPoints()
    for (const record of await this.listCandidates()) {
      if (this.stopping) break
      let verdict: UnusedVerdict
      try { verdict = await this.evaluateUnused(record, snapshot.policy, mounts, now) } catch (error) { verdict = { keep: (error as Error).message } }
      if ('keep' in verdict) items.push({ ...this.listedBase('worktree-unused', record), bytes: 0, outcome: 'kept', reason: verdict.keep })
      else if ('remove' in verdict) items.push(await this.sweep(record, verdict, snapshot.digest, mounts, journal))
      await yieldToLoop()
    }
    return items
  }

  /**
   * Takes the owner thread's lease, then the repository's (the order a restore takes them), repeats the checks that can
   * change, trims the dependency folders, then saves the worktree and deletes it against the save (`sweepWorktreeAsync`).
   * A turn that wants the thread waits for this and then brings the worktree back. A worktree that cannot be saved stays
   * where it is, trimmed, with the reason.
   */
  private async sweep(record: WorktreeRecord, verdict: Extract<UnusedVerdict, { remove: unknown }>, policyDigest: string | undefined, mounts: readonly string[] | undefined, journal: TrimJournal): Promise<StorageCleanupItem> {
    const list = this.deps.worktreeList!
    const due = this.dueNow(record) ? this.dueAs(record) : undefined
    const base = this.listedBase(due?.rule ?? 'worktree-unused', record)
    const kept = (reason: string): StorageCleanupItem => ({ ...base, bytes: 0, outcome: 'kept', reason })
    // A deleted thread's worktree, or a dispatch job's, has no thread lease to take: nothing of the thread runs any more.
    const lease = verdict.task ? tryAcquireExecutionLease(verdict.task.location, { source: STORAGE_CLEANUP_LEASE_SOURCE }) : undefined
    if (verdict.task && !lease) return kept('Thread is in use')
    try {
      let repositoryLease
      try { repositoryLease = await acquireRepositoryLease(await resolveRepositoryIdentityAsync(record.path, { requireMutationCapability: true }), { signal: AbortSignal.timeout(REPOSITORY_LEASE_WAIT_MS) }) }
      catch { return kept('Repository is busy') }
      try {
        // A deleted thread's or an ended dispatch job's worktree is due whatever the settings say.
        const settingsChanged = (): string | undefined => policyDigest !== undefined && this.deps.policy.digest() !== policyDigest ? 'Settings changed since check' : undefined
        let current = await list.get(record.id)
        if (!current || current.state.kind !== record.state.kind || !samePath(current.path, record.path)) return kept('Worktree changed since check')
        const changed = settingsChanged()
        if (changed) return kept(changed)
        // A manual run evaluates every worktree before it removes the first, so the thread may have been used since. One
        // due at once has no age to compare, and no Git status runs in it (a dispatch's, where no filter may run).
        if (!due && (this.now() - await worktreeLastUsed(current)) / DAY_MS < verdict.days) return kept('Thread was used since check')
        const busy = this.listedInUse(current)
        if (busy) return kept(busy)
        if (await worktreeLockedAsync(current.path)) return kept(LOCKED_REASON)
        // Dependency folders go first, so the delete frees space before the save writes anything.
        const trim = await checkTrimFolders(current.path, mounts, this.extraTrimFolders(current))
        if (trim.folders.length) {
          const trimmed = await this.trimFolders(current, trim.folders, verdict.days, mounts, journal, () => settingsChanged() ?? this.listedInUse(current!))
          if (trimmed.failed || trimmed.gone.length < trim.folders.length) return kept(trimmed.failed ? `A dependency folder could not be deleted (${trimmed.failed})` : trimmed.skipped[0] ?? 'A dependency folder could not be trimmed')
          current = await list.get(record.id)
          if (!current) return kept('Worktree changed since check')
        }
        const swept = await sweepWorktreeAsync({
          list, record: current, now: this.now,
          // Right before the folder is renamed aside, with nothing awaited after it. The rename itself tells files in use.
          stillDue: () => settingsChanged() ?? this.listedInUse(current!)
        })
        if ('saved' in swept) return { ...base, bytes: verdict.measurement.bytes, files: verdict.measurement.files, ...approximate(verdict.measurement), outcome: 'removed', reason: due?.reason ?? unusedReason(verdict.ageDays) }
        if ('cannot' in swept) return kept(swept.cannot)
        if ('restored' in swept) return kept('Worktree changed since check')
        return kept(swept.kept)
      } finally { repositoryLease.release() }
    } catch (error) {
      return kept((error as Error).message)
    } finally { if (lease) releaseExecutionLeaseHandle(lease) }
  }

  // ---- Worktrees of deleted threads and ended dispatch jobs ----

  /**
   * This profile's worktrees due at once (`dueNow`) that are still there (live or trimmed), in a fixed order. One the
   * person brought back and keeps ready (`restoreWorktree`) stays.
   */
  private async deletedCandidates(): Promise<WorktreeRecord[]> {
    const list = this.deps.worktreeList
    if (!list) return []
    return (await list.list())
      .filter((record) => this.dueNow(record) && !record.keepReady)
      .filter((record) => record.state.kind === 'live' || record.state.kind === 'trimmed')
      .sort((a, b) => a.path.localeCompare(b.path))
  }

  /**
   * Whether a deleted thread's or an ended dispatch job's worktree is saved and deleted now: at once, whatever the
   * settings, once its folder is there on a connected drive and registered by Git, nothing in any profile uses it, and a
   * save can hold it (one with more ignored files than a save holds stays where it is, with that reason). Reads only.
   */
  private async evaluateDeleted(record: WorktreeRecord, mounts: readonly string[] | undefined): Promise<UnusedVerdict> {
    if (await disconnectedWorktreeFolder(record.path)) return { skip: true }
    if (!await present(join(record.path, '.git'))) return { skip: true }
    const registration = await worktreeRegistrationOf(record.path)
    if ('problem' in registration || registration.repositoryId !== record.repositoryId) return { skip: true }
    if (await worktreeLockedAsync(record.path)) return { keep: LOCKED_REASON }
    const busy = this.listedInUse(record)
    if (busy) return { keep: busy }
    const trim = await checkTrimFolders(record.path, mounts, this.extraTrimFolders(record))
    const cannot = await saveProblemAsync(record.path, trim.folders.map(({ folder }) => folder))
    if (cannot) return { keep: cannot }
    return { remove: true, ageDays: 0, days: 0, measurement: await this.measure(record.path, { mode: 'reclaim', budgetMs: MEASURE_BUDGET_MS }) }
  }

  /**
   * Saves and deletes the worktrees deleted threads and ended dispatch jobs left (`sweep`), whatever the settings: their
   * work stays saved until the person forgets it. One in use waits for the next run.
   */
  private async deletedPhase(): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    const candidates = await this.deletedCandidates()
    if (!candidates.length) return items
    const journal = new TrimJournal(trimJournalPath(this.deps.store.root))
    const mounts = await readMountPoints()
    for (const record of candidates) {
      if (this.stopping) break
      let verdict: UnusedVerdict
      try { verdict = await this.evaluateDeleted(record, mounts) } catch (error) { verdict = { keep: (error as Error).message } }
      if ('keep' in verdict) items.push({ ...this.listedBase(this.dueAs(record).rule, record), bytes: 0, outcome: 'kept', reason: verdict.keep })
      else if ('remove' in verdict) items.push(await this.sweep(record, verdict, undefined, mounts, journal))
      await yieldToLoop()
    }
    return items
  }

  // ---- Orphans ----

  /** The real paths of every worktree on the worktree list, whatever its state or profile. */
  private async listedWorktreePaths(): Promise<string[]> {
    const list = this.deps.worktreeList
    if (!list) return []
    const paths: string[] = []
    for (const record of await list.list()) {
      paths.push(await canonicalPathAsync(record.path))
      await yieldToLoop()
    }
    return paths
  }

  /**
   * Directories in the managed worktree folders that no record on the worktree list names (an agent's own `git worktree
   * add`, notes, scratch, a folder an older version left): reported with their size, never removed. Read from the list
   * alone, with no thread's records.
   */
  private async orphanItems(): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    // Mousse's own folder and every worktree folder the person chose that is there (`worktreeLayout`). One that is not
    // there (a drive not connected) is not looked at: what is in it is out of reach, never unused.
    const candidates: Array<{ folder: string; repository: string; kind: 'threads' | 'agents' | 'folder'; name: string; directory: string; real: string }> = []
    for (const { path: folder, repository, kind } of await worktreeContainers(this.deps.installationHome)) {
      if (!existsSync(folder)) continue
      for (const name of readdirSync(folder)) {
        if (this.stopping) return items
        // A repository's folder in a chosen worktree folder holds its agents' folder and its spare beside the threads' worktrees.
        if (kind === 'folder' && isReservedInRepositoryFolder(name)) continue
        const directory = join(folder, name)
        let stat
        try { stat = lstatSync(directory) } catch { continue }
        if (!stat.isDirectory() || stat.isSymbolicLink()) continue
        // Compared by real paths, so a record that names this folder through an alias still claims it.
        const real = await canonicalPathAsync(directory)
        candidates.push({ folder, repository, kind, name, directory, real })
      }
    }
    if (!candidates.length) return items
    // Every worktree Mousse makes is on the worktree list, whatever its state: a folder none names is not one of its own.
    const listed = await this.listedWorktreePaths()
    for (const { folder, kind, name, directory, real } of candidates) {
      if (this.stopping) return items
      if (listed.some((path) => pathsOverlap(path, real))) continue
      if (!await hasAnyFile(directory)) continue // An empty leftover folder holds nothing.
      const measurement = await this.measure(directory, { mode: 'reclaim', budgetMs: MEASURE_BUDGET_MS })
      if (!measurement.files) continue // An empty leftover folder holds nothing.
      items.push({ rule: 'worktree-orphan', label: `${kind === 'folder' ? basename(folder) : kind}/${name}`, bytes: measurement.bytes, files: measurement.files, ...approximate(measurement), outcome: 'kept', reason: 'No thread uses this worktree' })
    }
    return items
  }

  // ---- The Storage page: every worktree by state, and what the person does with one ----

  /** A project's own folder names to trim, for the record's thread (none when it cannot be told). */
  private extraTrimFolders(record: WorktreeRecord): readonly string[] {
    try { return this.deps.extraTrimFolders?.(record) ?? [] } catch { return [] }
  }

  /** What the page shows of a record's owner: the thread's name, a dispatch job, or the deleted thread's or folder's. */
  private pageLabel(record: WorktreeRecord): { label: string; threadId?: string; projectId?: string } {
    if (record.owner.kind === 'dispatch') return { label: `Dispatch ${record.owner.jobId}` }
    if (record.owner.kind === 'deleted-thread' || record.owner.kind === 'folder') return { label: record.owner.name || basename(record.path) }
    return { threadId: record.owner.threadId, ...this.labelFor(record.owner.threadId) }
  }

  /** Sizes and last-used times measured for the page, by path, kept a few minutes so the page opens fast again. */
  private readonly pageMeasures = new Map<string, { at: number; bytes: number; approximate: boolean; lastUsed?: number; cannot?: string | null; overLimit?: string[]; trimmable?: number }>()

  private async pageMeasure(path: string, deadline: number): Promise<{ bytes: number; approximate: boolean } | undefined> {
    const cached = this.pageMeasures.get(path)
    if (cached && this.now() - cached.at < PAGE_MEASURE_TTL_MS) return cached
    const budgetMs = deadline - this.now()
    if (budgetMs <= 0) return undefined
    const measured = await this.measure(path, { mode: 'usage', budgetMs: Math.min(budgetMs, MEASURE_BUDGET_MS) })
    const entry = { at: this.now(), bytes: measured.bytes, approximate: measured.estimated || measured.partial }
    this.pageMeasures.set(path, entry)
    return entry
  }

  /**
   * Whether the page's Restore can bring the record back now: its thread's, or the save of a deleted thread's, an ended
   * dispatch job's or a removed folder's worktree.
   */
  private restorable(record: WorktreeRecord): boolean {
    if (record.owner.kind === 'thread' || record.owner.kind === 'subagent') return Boolean(this.ownerTask(record)) && record.state.kind !== 'live'
    if (record.owner.kind === 'deleted-thread' || record.owner.kind === 'folder' || record.owner.kind === 'dispatch') return record.state.kind === 'saved' || record.state.kind === 'sweeping'
    return false
  }

  private async pageRow(record: WorktreeRecord, policy: StoragePolicy | undefined, deadline: number): Promise<StorageWorktreeRow> {
    const { label, threadId, projectId } = this.pageLabel(record)
    const base = { id: record.id, label, ...(threadId ? { threadId } : {}), ...(projectId ? { projectId } : {}), keepReady: record.keepReady }
    const restore: StorageWorktreeAction[] = this.restorable(record) ? ['restore'] : []
    const day = (at: string): string => new Date(at).toISOString().slice(0, 10)
    if (record.state.kind === 'saved' || record.state.kind === 'sweeping') {
      const reason = record.owner.kind === 'deleted-thread' ? `Saved work of deleted thread ${record.owner.name || record.owner.threadId}`
        : record.owner.kind === 'folder' ? `Saved ${day(record.state.at)} when it was removed from Storage`
        : record.owner.kind === 'dispatch' ? `Saved ${day(record.state.at)} when its dispatch ended`
        : record.state.kind === 'sweeping' ? 'Being removed; its files are saved'
        : `Saved ${day(record.state.at)}; it comes back when the thread is used`
      const forget = record.state.kind === 'saved' ? { actions: [...restore, 'forget' as const], confirm: forgetTarget(record.state.save.commit) } : { actions: restore }
      return { ...base, group: 'saved', lastUsedAt: record.lastUsedAt, reason, ...forget }
    }
    if (record.state.kind === 'lost') {
      const thread = record.owner.kind === 'thread' || record.owner.kind === 'subagent'
      return { ...base, group: 'lost', lastUsedAt: record.lastUsedAt, reason: thread ? 'Its folder was deleted outside Mousse; it is rebuilt from the last turn when the thread is used' : 'Its folder was deleted outside Mousse', actions: restore }
    }
    const sized = await this.pageMeasure(record.path, deadline)
    const cached = this.pageMeasures.get(record.path)
    if (cached && cached.lastUsed === undefined) cached.lastUsed = await worktreeLastUsed(record).catch(() => Date.parse(record.lastUsedAt))
    const lastUsed = cached?.lastUsed ?? Date.parse(record.lastUsedAt)
    const ageDays = Math.max(0, (this.now() - lastUsed) / DAY_MS)
    const size = sized ? { bytes: sized.bytes, ...(sized.approximate ? { bytesApproximate: true as const } : {}) } : {}
    const used = { lastUsedAt: new Date(lastUsed).toISOString() }
    const inUse = this.listedInUse(record)
    const due = this.dueNow(record)
    // A dispatch job's worktree is its own while the job runs: nothing on the page acts on it then.
    const running = record.owner.kind === 'dispatch' && !due
    if (running) return { ...base, ...size, ...used, group: 'live', reason: inUse ?? 'Used by a dispatch job', actions: [] }
    const removeDays = due ? 0 : policy ? this.daysFor(record, policy, 'remove') : null
    const trimDays = policy ? this.daysFor(record, policy, 'trim') : null
    const trim: StorageWorktreeAction[] = record.state.kind === 'live' && !record.keepReady ? ['trim'] : []
    // Whether a save can hold it is looked at only once it is due to be removed: that is when it would keep it.
    if (!record.keepReady && removeDays !== null && ageDays >= removeDays) {
      if (cached && cached.cannot === undefined) {
        const trimmable = await checkTrimFolders(record.path, await readMountPoints(), this.extraTrimFolders(record)).then((check) => check.folders.map(({ folder }) => folder), () => [] as string[])
        cached.trimmable = trimmable.length
        cached.cannot = await saveProblemAsync(record.path, trimmable).catch((error: Error) => error.message) ?? null
        if (cached.cannot) cached.overLimit = await overLimitFolders(record.path, trimmable).catch(() => undefined)
      }
      if (cached?.cannot) {
        const overLimit = cached.overLimit ?? []
        return {
          ...base, ...size, ...used, group: 'cannot-save', reason: cached.cannot, actions: [...(cached.trimmable ? trim : []), 'keepReady', ...(overLimit.length ? ['remove' as const] : [])],
          ...(overLimit.length ? { confirm: await removeTarget(record.path, overLimit), removeLoses: `${overLimit.slice(0, 3).join(', ')}${overLimit.length > 3 ? ` and ${overLimit.length - 3} more` : ''} (ignored) ${overLimit.length === 1 ? 'is' : 'are'} deleted for good; the rest is saved and comes back with the thread.` } : {})
        }
      }
    }
    const reason = record.keepReady ? 'Kept ready: never trimmed or removed'
      : inUse ? inUse
      : due ? (record.owner.kind === 'dispatch' ? 'Its dispatch ended; it is saved at the next cleanup' : 'Its thread was deleted; it is saved at the next cleanup')
      : record.state.kind === 'trimmed' ? `Dependency folders trimmed ${day(record.state.at)}${removeDays !== null ? `; saved and removed after ${removeDays} ${removeDays === 1 ? 'day' : 'days'} unused` : ''}`
      : removeDays !== null && ageDays >= removeDays ? 'Saved and removed at the next cleanup'
      : trimDays !== null && ageDays >= trimDays ? 'Trimmed at the next cleanup'
      : 'Used recently'
    return { ...base, ...size, ...used, group: record.state.kind === 'trimmed' ? 'trimmed' : 'live', reason, actions: [...restore, ...trim, 'keepReady'] }
  }

  /** A folder Mousse did not make, as the page shows it, with what Remove deletes for good. */
  private async unclaimedRow(folder: UnclaimedFolder, deadline: number): Promise<StorageWorktreeRow> {
    const facts = await folderFacts(folder.path)
    const sized = await this.pageMeasure(folder.path, deadline)
    const git = Boolean(facts.worktree || facts.repository)
    const overLimit = facts.worktree ? await overLimitFolders(folder.path).catch(() => undefined) : undefined
    // Trim is offered only where there is something on the drop list to trim.
    const trimmable = git && (await checkTrimFolders(folder.path, await readMountPoints()).catch(() => undefined))?.folders.length
    const removeLoses = facts.worktree
      ? `Its files are saved first and come back with Restore${overLimit?.length ? `, except ${overLimit.slice(0, 3).join(', ')} (ignored), deleted for good` : ''}. Its branch stays.`
      : facts.repository ? 'The folder and its own Git repository are deleted for good, with any commit that is only there.'
      : 'The folder and everything in it are deleted for good.'
    return {
      id: `folder:${folder.path}`, group: 'unclaimed', label: folder.label,
      ...(sized ? { bytes: sized.bytes, ...(sized.approximate ? { bytesApproximate: true as const } : {}) } : {}),
      ...(facts.lastChangeAt ? { lastUsedAt: new Date(facts.lastChangeAt).toISOString() } : {}),
      ...(facts.branch !== undefined ? { branch: facts.branch } : {}), ...(facts.status ? { gitStatus: facts.status } : {}),
      reason: facts.worktree ? 'A Git worktree Mousse did not make' : facts.repository ? 'A Git repository Mousse did not make' : 'A folder Mousse did not make',
      actions: trimmable ? ['trim', 'remove'] : ['remove'], removeLoses, confirm: await removeTarget(folder.path, overLimit ?? [])
    }
  }

  /** What the last run trimmed and removed, for the page's header. */
  private lastCheck(): StorageLastCheck | undefined {
    const report = this.lastReport()
    if (!report) return undefined
    const sum = (items: StorageCleanupItem[]) => ({ count: items.length, bytes: items.reduce((total, item) => total + item.bytes, 0) })
    const removed = report.items.filter((item) => item.outcome === 'removed')
    return {
      at: report.completedAt,
      trimmed: sum(removed.filter((item) => item.rule === 'worktree-trim')),
      removed: sum(removed.filter((item) => item.rule === 'worktree-unused' || item.rule === 'worktree-deleted'))
    }
  }

  /**
   * The Storage page's list: this profile's worktrees on the worktree list, and the folders in Mousse's worktree folders
   * it did not make. Sizes are measured within a budget and kept a few minutes; a row
   * not measured yet has none. Reads only.
   */
  async worktreeRows(): Promise<StorageWorktreeList> {
    const list = this.deps.worktreeList
    const deadline = this.now() + PAGE_MEASURE_BUDGET_MS
    let policy: StoragePolicy | undefined
    try { policy = this.deps.policy.policy() } catch { policy = undefined }
    const records = list ? await list.list() : []
    const rows: StorageWorktreeRow[] = []
    for (const listed of records.filter((entry) => entry.owner.profileId === this.deps.store.profileId).sort((a, b) => a.path.localeCompare(b.path))) {
      // A folder deleted outside Mousse since the start-up check shows as lost, as that check would show it.
      const record = (listed.state.kind === 'live' || listed.state.kind === 'trimmed') && list ? await list.observe(listed.id).catch(() => listed) ?? listed : listed
      try { rows.push(await this.pageRow(record, policy, deadline)) }
      catch (error) { rows.push({ id: record.id, group: 'live', ...this.pageLabel(record), reason: (error as Error).message, actions: [] }) }
      await yieldToLoop()
    }
    for (const folder of await unclaimedFolders(this.deps.installationHome, this.claimedPaths(records))) {
      rows.push(await this.unclaimedRow(folder, deadline))
      await yieldToLoop()
    }
    this.listedIds = new Set(rows.map((row) => row.id))
    const lastCheck = this.lastCheck()
    return { rows, totalBytes: rows.reduce((total, row) => total + (row.bytes ?? 0), 0), ...(lastCheck ? { lastCheck } : {}), running: this.isRunning() }
  }

  /** The rows of the latest list: a folder Mousse did not make is acted on only while it is one of them. */
  private listedIds = new Set<string>()

  /** Why any profile uses a folder Mousse did not make (`WorktreeList.pathInUse`), or undefined. */
  private folderInUse(path: string): string | undefined {
    return this.deps.worktreeList ? this.deps.worktreeList.pathInUse(path) : this.deps.otherWork?.(path)
  }

  /** Refuses a confirmed action whose target is not what the page showed; the next list measures that folder again. */
  private assertConfirmed(confirm: string, now: string, path: string): void {
    if (confirm === now) return
    this.pageMeasures.delete(path)
    throw new Error(CHANGED_SINCE_LISTED)
  }

  /** A row's actions wait for a cleanup run in progress, so the two never act on one worktree at once. */
  private async afterRun(): Promise<void> {
    while (this.current || this.queuedManual) await (this.queuedManual ?? this.current)!.catch(() => undefined)
  }

  private async pageRecord(id: string): Promise<WorktreeRecord> {
    const record = await this.deps.worktreeList?.get(id)
    if (!record || record.owner.profileId !== this.deps.store.profileId) throw new Error('This worktree is no longer listed')
    return record
  }

  /** The folders in the worktree folders Mousse made: every worktree on the list. Any other folder there is not Mousse's. */
  private claimedPaths(records: readonly WorktreeRecord[]): string[] {
    return records.map((record) => record.path)
  }

  /** A folder Mousse did not make that the latest list showed, found again: never a path the caller made up. */
  private async pageFolder(id: string): Promise<string> {
    if (!this.listedIds.has(id)) throw new Error('This folder is no longer listed')
    const path = id.slice('folder:'.length)
    const records = this.deps.worktreeList ? await this.deps.worktreeList.list() : []
    const found = (await unclaimedFolders(this.deps.installationHome, this.claimedPaths(records))).find((folder) => samePath(folder.path, path))
    if (!found) throw new Error('This folder is no longer listed')
    return found.path
  }

  private spaceChanged(path?: string): void {
    if (path) this.pageMeasures.delete(path)
    else this.pageMeasures.clear()
    try { this.deps.onSpaceChanged?.() } catch { /* Only a listener. */ }
  }

  /**
   * Brings a worktree back now: a thread's through its own bring back (`restoreThread`: a saved or lost one is added
   * again, a trimmed one is there already and is live again), or the save of a deleted thread's, an ended dispatch job's
   * or a removed folder's worktree added again at its path and kept ready, so cleanup does not save it again.
   */
  async restoreWorktree(id: string, restoreThread: (threadId: string) => Promise<void>): Promise<void> {
    await this.afterRun()
    const list = this.deps.worktreeList!
    const record = await this.pageRecord(id)
    if (!this.restorable(record)) throw new Error('This worktree comes back when its owner uses it')
    if (record.owner.kind === 'thread' || record.owner.kind === 'subagent') {
      await restoreThread(record.owner.threadId)
      const after = await list.get(id)
      if (after?.state.kind === 'trimmed') await list.changeState(id, ['trimmed'], { kind: 'live' })
      this.spaceChanged(record.path)
      return
    }
    if (record.state.kind !== 'saved' && record.state.kind !== 'sweeping') throw new Error('This worktree has no save to bring back')
    const commonDir = record.state.commonDir
    const top = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir
    const repositoryLease = await acquireRepositoryLease(await resolveRepositoryIdentityAsync(top, { requireMutationCapability: true }), { signal: AbortSignal.timeout(REPOSITORY_LEASE_WAIT_MS) })
    try {
      const plan = await worktreeCheckoutPlan(top).catch(() => worktreeCheckoutPlan(top, undefined, { sparse: false }))
      await bringBackSavedAsync({ list, record, add: (target) => addWorktree({ cwd: top, worktreePath: record.path, add: target, plan }) })
      await list.setKeepReady(id, true)
    } finally { repositoryLease.release() }
    this.spaceChanged(record.path)
  }

  /**
   * Trims a worktree's dependency folders now, whatever its age; or those of a Git folder Mousse did not make. Returns a
   * note when there was nothing to trim, which is no failure.
   */
  async trimWorktree(id: string): Promise<string | undefined> {
    await this.afterRun()
    const mounts = await readMountPoints()
    const journal = new TrimJournal(trimJournalPath(this.deps.store.root))
    if (id.startsWith('folder:')) {
      const path = await this.pageFolder(id)
      const busy = this.folderInUse(path)
      if (busy) throw new Error(busy)
      const check = await checkTrimFolders(path, mounts).catch(() => ({ folders: [], skipped: [] }))
      if (!check.folders.length) return nothingToTrim(check.skipped)
      const moved = await moveTrimFoldersAside(path, check.folders, journal, mounts, () => this.folderInUse(path))
      for (const { aside } of moved.moved) await deleteAside(aside, journal)
      if (!moved.moved.length && !moved.links.length) throw new Error(moved.skipped[0]?.reason ?? 'Nothing was trimmed')
      this.spaceChanged(path)
      return undefined
    }
    const record = await this.pageRecord(id)
    if (record.state.kind !== 'live' && record.state.kind !== 'trimmed') throw new Error(`The worktree is ${record.state.kind}`)
    if (record.keepReady) throw new Error('It is kept ready')
    const check = await checkTrimFolders(record.path, mounts, this.extraTrimFolders(record))
    if (!check.folders.length) return nothingToTrim(check.skipped)
    const busy = this.listedInUse(record)
    if (busy) throw new Error(busy)
    const task = this.ownerTask(record)
    if (task) {
      const item = await this.trim(record, { trim: check.folders, ageDays: 0, days: 0, task }, mounts, journal, this.deps.policy.digest())
      if (item.outcome !== 'removed') throw new Error(item.reason)
    } else {
      const trimmed = await this.trimFolders(record, check.folders, 0, mounts, journal, () => this.listedInUse(record))
      if (!trimmed.gone.length) throw new Error(trimmed.skipped[0] ?? 'Nothing was trimmed')
      if (trimmed.failed) throw new Error(`Moved out of the worktree but not deleted yet; the next run deletes it (${trimmed.failed})`)
    }
    this.spaceChanged(record.path)
    return undefined
  }

  /** The person keeps the worktree ready (never trimmed or removed), or no longer does. */
  async keepWorktreeReady(id: string, keepReady: boolean): Promise<void> {
    await this.pageRecord(id)
    await this.deps.worktreeList!.setKeepReady(id, keepReady)
  }

  /**
   * Forgets a saved worktree, as the person confirmed: its record and its save go, so its files are gone for good. When it
   * was the last saved worktree of a deleted thread, that thread's own refs in the repository go too (`dropThreadRefs`).
   * `confirm`: the save the page showed (`forgetTarget`); a different one is refused.
   */
  async forgetWorktree(id: string, confirm: string): Promise<void> {
    await this.afterRun()
    const list = this.deps.worktreeList!
    const record = await this.pageRecord(id)
    if (record.state.kind !== 'saved') throw new Error('Only saved work can be forgotten')
    const task = this.ownerTask(record)
    // A turn that brings the worktree back holds the thread's lease: the save is never dropped under it.
    const lease = task ? tryAcquireExecutionLease(task.location, { source: STORAGE_CLEANUP_LEASE_SOURCE }) : undefined
    if (task && !lease) throw new Error('Thread is in use')
    try {
      const current = await list.get(id)
      if (current?.state.kind !== 'saved') throw new Error(CHANGED_SINCE_LISTED)
      const { save, commonDir } = current.state
      this.assertConfirmed(confirm, forgetTarget(save.commit), current.path)
      await list.forget(id)
      await dropSave(commonDir, save)
      if (current.owner.kind === 'deleted-thread' && !(await list.ownedByDeletedThread(current.owner.profileId, current.owner.threadId)).length) {
        const ids = [...new Set([current.owner.threadId, current.owner.previous.threadId])]
        await dropThreadRefs(commonDir, current.owner.profileId, ids).catch((error: Error) => console.warn('[storage] a deleted thread\'s refs could not be dropped', { error: error.message }))
      }
    } finally { if (lease) releaseExecutionLeaseHandle(lease) }
    this.spaceChanged()
  }

  /**
   * Removes, as the person confirmed: a folder Mousse did not make (a Git worktree is taken on the list and saved before
   * its folder goes, leaving out the ignored folders a save cannot hold; any other folder is deleted), or a worktree a
   * save cannot hold for its ignored folders (they are deleted, then it is saved and removed). `confirm`: the folder and
   * the ignored folders left out that the page showed (`removeTarget`); anything else is refused.
   */
  async removeWorktree(id: string, confirm: string): Promise<void> {
    await this.afterRun()
    const list = this.deps.worktreeList!
    const mounts = await readMountPoints()
    const journal = new TrimJournal(trimJournalPath(this.deps.store.root))
    if (id.startsWith('folder:')) {
      const path = await this.pageFolder(id)
      const busy = this.folderInUse(path)
      if (busy) throw new Error(busy)
      const facts = await folderFacts(path)
      if (!facts.worktree) {
        this.assertConfirmed(confirm, await removeTarget(path), path)
        await deleteFolder(path, mounts)
        this.spaceChanged(path)
        return
      }
      const repositoryLease = await acquireRepositoryLease(await resolveRepositoryIdentityAsync(path, { requireMutationCapability: true }), { signal: AbortSignal.timeout(REPOSITORY_LEASE_WAIT_MS) })
      let record: WorktreeRecord | undefined
      try {
        const leaveOut = await overLimitFolders(path) ?? []
        this.assertConfirmed(confirm, await removeTarget(path, leaveOut), path)
        await this.deleteIgnoredFolders(path, leaveOut, mounts, journal, () => this.folderInUse(path))
        record = await list.register({ path, repositoryId: facts.worktree.repositoryId, branch: facts.branch ?? '', owner: { kind: 'folder', profileId: this.deps.store.profileId, threadId: `folder-${randomUUID()}`, name: basename(path) } }, this.now())
        const trim = await checkTrimFolders(path, mounts)
        if (trim.folders.length) await this.trimFolders(record, trim.folders, 0, mounts, journal, () => this.folderInUse(path))
        const current = await list.get(record.id)
        const swept = await sweepWorktreeAsync({ list, record: current ?? record, now: this.now, stillDue: () => this.folderInUse(path) })
        if (!('saved' in swept)) throw new Error('cannot' in swept ? swept.cannot : 'kept' in swept ? swept.kept : 'The worktree changed since it was checked')
      } catch (error) {
        // Not saved: the folder stays as it was, and is listed again as one Mousse did not make.
        if (record && (await list.get(record.id))?.state.kind !== 'saved' && (await list.get(record.id))?.state.kind !== 'sweeping') await list.forget(record.id)
        throw error
      } finally { repositoryLease.release() }
      this.spaceChanged(path)
      return
    }
    const record = await this.pageRecord(id)
    if (record.state.kind !== 'live' && record.state.kind !== 'trimmed') throw new Error(`The worktree is ${record.state.kind}`)
    const trimmable = (await checkTrimFolders(record.path, mounts, this.extraTrimFolders(record))).folders.map(({ folder }) => folder)
    const overLimit = await overLimitFolders(record.path, trimmable)
    if (!overLimit?.length) { this.pageMeasures.delete(record.path); throw new Error(CHANGED_SINCE_LISTED) }
    this.assertConfirmed(confirm, await removeTarget(record.path, overLimit), record.path)
    const busy = this.listedInUse(record)
    if (busy) throw new Error(busy)
    const task = this.ownerTask(record)
    const lease = task ? tryAcquireExecutionLease(task.location, { source: STORAGE_CLEANUP_LEASE_SOURCE }) : undefined
    if (task && !lease) throw new Error('Thread is in use')
    try { await this.deleteIgnoredFolders(record.path, overLimit, mounts, journal, () => this.listedInUse(record)) }
    finally { if (lease) releaseExecutionLeaseHandle(lease) }
    const item = await this.sweep(record, { remove: true, ageDays: 0, days: 0, task, measurement: await this.measure(record.path, { mode: 'reclaim', budgetMs: MEASURE_BUDGET_MS }) }, undefined, mounts, journal)
    if (item.outcome !== 'removed') throw new Error(item.reason)
    this.spaceChanged(record.path)
  }

  /** Deletes ignored folders (whole, as Git lists them) a save cannot hold, renamed aside first, as a trim does. */
  private async deleteIgnoredFolders(path: string, folders: readonly string[], mounts: readonly string[] | undefined, journal: TrimJournal, stillDue: () => string | undefined): Promise<void> {
    if (!folders.length) return
    const moved = await moveTrimFoldersAside(path, folders.map((folder) => ({ folder, link: false })), journal, mounts, stillDue)
    if (moved.skipped.length) throw new Error(moved.skipped[0]!.reason)
    for (const { aside } of moved.moved) await deleteAside(aside, journal)
  }
}
