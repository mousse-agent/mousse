import { disconnectedWorktreeFolder, worktreeContainers, worktreeRegistrationOf } from '../worktree/worktreeLayout'
import { worktreeLastUsed, type WorktreeList, type WorktreeRecord } from '../worktree/WorktreeList'
import { bringBackSavedAsync, dropSave, finishSweepsAsync, saveProblemAsync, sweepWorktreeAsync } from '../worktree/worktreeSave'
import { deleteFolder, dropThreadRefs, folderFacts, overLimitFolders, unclaimedFolders, type UnclaimedFolder } from '../worktree/storagePage'
import { addWorktree, worktreeCheckoutPlan } from '../worktree/worktreeCheckout'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, renameSync, unlinkSync, type Dirent } from 'node:fs'
import { access, readdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { TaskLifecycleRecord } from '../../shared/resourceLifecycle'
import { REPORT_ENTRY_LIMIT, storagePolicyRemoves, storagePolicySavesWorktrees, storagePolicyTrims, type StorageCleanupItem, type StorageCleanupReport, type StorageLastCheck, type StoragePolicy, type StorageWorktreeAction, type StorageWorktreeList, type StorageWorktreeRow } from '../../shared/storage'
import type { Thread } from '../../shared/types'
import type { ThreadWorkspaceMetadata } from '../../shared/workspace'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { acquireRepositoryLease } from '../git/RepositoryLease'
import { resolveRepositoryIdentityAsync } from '../git/RepositoryIdentity'
import { isExecutionLeaseHeld, releaseExecutionLeaseHandle, STORAGE_CLEANUP_LEASE_SOURCE, tryAcquireExecutionLease } from '../queue/ThreadExecutionLease'
import { checkTrimFolders, deleteAside, deleteTrimLeftovers, measureTrimFolders, moveTrimFoldersAside, readMountPoints, TrimJournal, trimJournalPath, writeTrimNote, type TrimFolder } from '../worktree/dependencyTrim'
import { measureTree, type Measurement } from './diskMeasure'
import { canonicalPathAsync, pathsOverlap } from './canonicalPath'
import { ResourceLifecycleStore } from './ResourceLifecycleStore'
import type { PolicySnapshot, StoragePolicyStore } from './StoragePolicyStore'
import { WORKTREE_TRASH_QUIET_MS, WorktreeRetirementService } from './WorktreeRetirementService'
import { expireSnapshotTrash } from '../workspace/SnapshotWorkspace'
import { expireTrashedSnapshotRefs, trashRemovedProjectStores } from '../actions/SnapshotRefReleaseService'
import { WorktreeManager } from '../worktree/WorktreeManager'
import { CLEANUP_QUIET_MS, cleanupRecordFor, DELETING_NAME, listCleanupRecords, onlyInFolderAsync, resumeCleanupAsync, type CleanupRecord } from '../worktree/verifiedCleanup'
import { forgetKeptWorktree, listKeptWorktrees, type KeptWorktree } from './keptWorktrees'
import { dispatchKeptFilesOwner, projectKeptFilesOwners, registerDispatchKeptFilesFolder } from '../actions/keptCopies'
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
const IN_USE_REASON = 'Files in this worktree are in use'
/** Whether `path` is there, as `existsSync` answers; read without blocking. */
const present = (path: string): Promise<boolean> => access(path).then(() => true, () => false)
/**
 * On Windows a directory cannot be renamed while a process has its working directory inside it or holds
 * a file in it open without delete sharing, which is also what makes `git worktree remove` stop partway.
 * Renaming the checkout away and straight back therefore tells, before anything is deleted, whether the
 * removal can finish. Elsewhere an open file does not block removal, so nothing is probed. It stays synchronous: the
 * folder is away only within this one call, so nothing else ever finds the checkout missing (Windows only, and only
 * a rename within Mousse's own folder).
 */
function probeRemovable(path: string): string | undefined {
  if (process.platform !== 'win32') return undefined
  const probe = `${path}.probe-${process.pid}`
  try { renameSync(path, probe) } catch { return IN_USE_REASON }
  for (let attempt = 0; ; attempt++) {
    try { renameSync(probe, path); return undefined }
    catch (error) {
      if (attempt >= 20) throw new Error(`The worktree was moved to ${probe} while checking it and could not be moved back: ${(error as Error).message}`)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    }
  }
}

/** Written when a rule retires a worktree; `workspace.getStatus` reads it and a restore removes it. */
export interface CleanupMarker { retiredAt: string; rule: StorageCleanupItem['rule'] }

/**
 * Not under `workspaces/<taskId>/`: the resource inventory reads every `.json` file there as a
 * reconstruction manifest and would block the thread's trash and purge on an unknown one.
 */
export function cleanupMarkerPath(store: ResourceLifecycleStore, taskId: string): string {
  return join(store.root, 'storage-cleanup', `${taskId}.json`)
}
export function readCleanupMarker(store: ResourceLifecycleStore, taskId: string): CleanupMarker | undefined {
  const path = cleanupMarkerPath(store, taskId)
  try { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as CleanupMarker : undefined } catch { return undefined }
}
export function clearCleanupMarker(store: ResourceLifecycleStore, taskId: string): void {
  try { unlinkSync(cleanupMarkerPath(store, taskId)) } catch { /* Absent already. */ }
}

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
  /** Test seam; defaults to `measureTree`. */
  measure?: typeof measureTree
  /** Test seam: returns why the checkout cannot be removed right now (files in use), or undefined. Defaults to a rename probe on Windows. */
  probeRemoval?: (worktreePath: string) => string | undefined
  /** The folder names the worktree's project adds to the ones trimmed (Settings → Storage → Extra folders to trim). */
  extraTrimFolders?(record: WorktreeRecord): readonly string[]
  /** Told when an action on the Storage page freed space, so disk usage is measured again. */
  onSpaceChanged?(): void
}


/** What evaluation decided about trimming one listed worktree. `skip`: nothing to say (used recently, nothing to trim). */
type TrimVerdict = { skip: true } | { keep: string } | { trim: TrimFolder[]; ageDays: number; days: number; task: TaskLifecycleRecord }
/**
 * What evaluation decided about saving and removing one listed worktree. `task`: the owner thread whose lease the sweep
 * takes; a deleted thread's worktree has none.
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

function trimReason(ageDays: number, folders: readonly string[]): string {
  const named = folders.slice(0, 3).join(', ')
  return `Unused for ${plural(Math.floor(ageDays), 'day')}: ${named}${folders.length > 3 ? ` and ${folders.length - 3} more` : ''}`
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
 * The daemon's storage cleanup rules. It evaluates thread worktrees in a fixed order with a plain
 * reason for every keep, retires a worktree only after the thread and repository leases are held and
 * the checks are repeated, saves then deletes worktrees, trims dependency folders and stores the last report. Retirement is reversible: the worktree moves into the trash
 * and comes back on use, from the trash or, once the trash has deleted it, from its snapshot.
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
  private readonly probeRemoval: (worktreePath: string) => string | undefined
  /** The save and delete of deleted threads' worktrees a delete asked for (`sweepDeletedSoon`), waiting or running. */
  private deletedSweep?: { timer?: ReturnType<typeof setTimeout>; running?: Promise<void>; again?: boolean }

  constructor(private readonly deps: StorageCleanupDeps) {
    this.now = deps.now ?? Date.now
    this.measure = deps.measure ?? measureTree
    this.probeRemoval = deps.probeRemoval ?? probeRemovable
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
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.firstRun) clearTimeout(this.firstRun)
    if (this.interval) clearInterval(this.interval)
    if (this.afterPolicyChange) clearTimeout(this.afterPolicyChange)
    this.firstRun = this.interval = this.afterPolicyChange = undefined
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
      try { items.push(...await this.dispatchWorktreeItems()) }
      catch (error) { items.push({ rule: 'dispatch-worktree', label: 'Dispatch worktrees', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
    }
    // A worktree delete a stop or a file in use cut short is finished whatever rules are on: its save already holds it.
    if (!this.stopping) {
      try { items.push(...await this.finishCutShortSweeps()) }
      catch (error) { items.push({ rule: 'worktree-unused', label: 'Worktrees', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
    }
    // Deleted threads' worktrees are saved and deleted whatever rules are on.
    if (!this.stopping) {
      try { items.push(...await this.deletedPhase()) }
      catch (error) { items.push({ rule: 'worktree-deleted', label: 'Worktrees of deleted threads', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
    }
    // Worktrees already in the trash are settled whatever rules are on now.
    if (!this.stopping) {
      try { items.push(...await this.worktreeTrashItems(startedMs)) }
      catch (error) { items.push({ rule: 'trash', label: 'Worktrees in the trash', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
      try { items.push(...await this.snapshotTrashItems(startedMs)) }
      catch (error) { items.push({ rule: 'trash', label: 'Snapshot stores in the trash', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
      try { items.push(...await this.stoppedCleanupItems(startedMs)) }
      catch (error) { items.push({ rule: 'worktree-orphan', label: 'Agent worktree cleanups', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
    }
    // After the worktree rules, so a worktree they just retired is not trimmed first.
    if (snapshot && storagePolicyTrims(snapshot.policy) && !this.stopping) {
      try { items.push(...await this.trimPhase(snapshot, startedMs)) }
      catch (error) { items.push({ rule: 'worktree-trim', label: 'Dependency folders', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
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
   * Worktrees the rules moved into the trash. One that has waited an hour with nothing in it changing has its files
   * kept and is deleted against that proof (`WorktreeRetirementService.expireTrash`); what cannot be kept keeps it in the
   * trash, with the reason, and one whose delete stopped carries on. Only the repository lease is taken: the thread's own
   * worktree is not the one in the trash.
   */
  private async worktreeTrashItems(now: number): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    const root = join(this.deps.store.root, 'workspaces')
    const reader = new WorktreeRetirementService(this.deps.store)
    let owners: string[]
    try { owners = readdirSync(root) } catch { return items }
    for (const owner of owners) {
      let names: string[]
      try { names = readdirSync(join(root, owner)).filter((name) => name.endsWith('.json')) } catch { continue }
      for (const name of names) {
        if (this.stopping) return items
        const path = join(root, owner, name)
        let manifest: ReturnType<WorktreeRetirementService['load']>
        try { manifest = reader.load(path) } catch { continue }
        if (manifest.state !== 'deleting' && (!manifest.trashPath || !existsSync(manifest.trashPath))) continue
        if (manifest.state === 'trashed' && now - Date.parse(manifest.trashedAt ?? '') < WORKTREE_TRASH_QUIET_MS) continue
        // The repository is found from the folder while it is still a checkout; once its `.git` file is gone, from the
        // repository's own top folder.
        const at = [manifest.deleting?.path, manifest.trashPath].find((folder) => folder && existsSync(join(folder, '.git'))) ?? dirname(manifest.commonDir)
        const { label, projectId } = this.labelFor(manifest.taskId)
        const base = { rule: 'trash' as const, threadId: manifest.taskId, projectId, label: `${label}: worktree in the trash` }
        try {
          let lease
          try { lease = await acquireRepositoryLease(await resolveRepositoryIdentityAsync(at, { requireMutationCapability: true }), { signal: AbortSignal.timeout(REPOSITORY_LEASE_WAIT_MS) }) }
          catch { items.push({ ...base, bytes: 0, outcome: 'kept', reason: 'Repository is busy' }); continue }
          let outcome: Awaited<ReturnType<WorktreeRetirementService['expireTrash']>>
          try { outcome = await new WorktreeRetirementService(this.deps.store, { repositoryLease: lease }).expireTrash(path, { now, inUse: this.probeRemoval }) }
          finally { lease.release() }
          if (!outcome || 'waiting' in outcome) continue
          items.push('removed' in outcome
            ? { ...base, bytes: 0, outcome: 'removed', reason: 'Deleted from the trash after an hour with no changes; its files are kept as a snapshot' }
            : { ...base, bytes: 0, outcome: 'kept', reason: outcome.kept })
        } catch (error) {
          items.push({ ...base, bytes: 0, outcome: 'failed', reason: (error as Error).message })
        }
        await yieldToLoop()
      }
    }
    return items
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
   * worktree has none (`deletedPhase`).
   */
  private ownerTask(record: WorktreeRecord): TaskLifecycleRecord | undefined {
    if (record.owner.kind === 'deleted-thread') return undefined
    const task = this.deps.store.get(this.ownerThread(record))
    return task?.state === 'active' ? task : undefined
  }

  /**
   * Whether this profile's worktree belongs to a thread that is deleted: a deleted thread's (`deleted-thread`), or a
   * thread's, subagent's or workflow agent's whose thread is deleted or being deleted, as when a stop came between the
   * delete and its hand-over. Its work is saved at once, as a deleted thread's (`deletedPhase`).
   */
  private ownerGone(record: WorktreeRecord): boolean {
    if (record.owner.profileId !== this.deps.store.profileId || record.owner.kind === 'dispatch') return false
    if (record.owner.kind === 'deleted-thread') return true
    const state = this.deps.store.get(record.owner.threadId)?.state
    return state === 'deleting' || state === 'purged'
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
    return this.deps.worktreeList?.inUse(record) ?? this.busyReason(this.ownerThread(record)) ?? this.deps.otherWork?.(record.path, this.ownerThread(record))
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

  private listedBase<R extends StorageCleanupItem['rule']>(rule: R, record: WorktreeRecord): { rule: R; threadId: string; projectId?: string; label: string } {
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
    const busy = this.listedInUse(record)
    if (busy) return { keep: busy }
    if (isExecutionLeaseHeld(task.location)) return { keep: 'Thread is in use' }
    return { trim: check.folders, ageDays, days, task }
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
  private async trim(record: WorktreeRecord, verdict: Extract<TrimVerdict, { trim: unknown }>, mounts: readonly string[] | undefined, journal: TrimJournal, policyDigest: string): Promise<StorageCleanupItem> {
    const base = this.listedBase('worktree-trim', record)
    const kept = (reason: string): StorageCleanupItem => ({ ...base, bytes: 0, outcome: 'kept', reason })
    const lease = tryAcquireExecutionLease(verdict.task.location, { source: STORAGE_CLEANUP_LEASE_SOURCE })
    if (!lease) return kept('Thread is in use')
    let trimmed: TrimmedFolders
    try {
      const current = await this.deps.worktreeList!.get(record.id)
      if (!current || current.state.kind !== record.state.kind || !samePath(current.path, record.path)) return kept('Worktree changed since check')
      // A manual run evaluates every worktree before it trims the first, so the thread may have been used since.
      if ((this.now() - await worktreeLastUsed(current)) / DAY_MS < verdict.days) return kept('Thread was used since check')
      const busy = this.listedInUse(current)
      if (busy) return kept(busy)
      // Right before each rename: a policy saved during the run (the rule turned off, say) stops the renames still to come.
      trimmed = await this.trimFolders(current, verdict.trim, verdict.days, mounts, journal, () => this.deps.policy.digest() !== policyDigest ? 'Settings changed since check' : this.listedInUse(current))
    } catch (error) {
      return kept((error as Error).message)
    } finally {
      releaseExecutionLeaseHandle(lease)
    }
    if (!trimmed.gone.length) return kept(trimmed.skipped[0] ?? 'Nothing was trimmed')
    if (trimmed.failed) return { ...base, bytes: 0, outcome: 'failed', reason: `Moved out of the worktree but not deleted yet; the next run deletes it (${trimmed.failed})` }
    return { ...base, bytes: trimmed.bytes, files: trimmed.files, ...approximate(trimmed), outcome: 'removed', reason: trimReason(verdict.ageDays, trimmed.gone) }
  }

  /**
   * Renames the folders aside (`moveTrimFoldersAside`), records the worktree as trimmed and tells its next turn which went,
   * then measures and deletes them. The caller holds the owner thread's lease for the renames.
   */
  private async trimFolders(record: WorktreeRecord, folders: readonly TrimFolder[], days: number, mounts: readonly string[] | undefined, journal: TrimJournal, stillDue: () => string | undefined): Promise<TrimmedFolders> {
    const moved = await moveTrimFoldersAside(record.path, folders, journal, mounts, stillDue)
    // Out of the worktree now, whether or not the delete below finishes: the next turn is told about every one.
    const gone = [...moved.links, ...moved.moved.map(({ folder }) => folder)]
    const result: TrimmedFolders = { gone, skipped: moved.skipped.map(({ reason }) => reason), bytes: 0, files: 0, estimated: false, partial: false }
    if (!gone.length) return result
    if (record.owner.kind === 'thread' || record.owner.kind === 'subagent') {
      try { writeTrimNote(this.deps.store.root, record.owner.threadId, { trimmedAt: new Date(this.now()).toISOString(), days, folders: gone }) }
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
   * already holds its worktree. Only a thread that is there has a lease to take; a deleted one runs nothing.
   */
  private async finishCutShortSweeps(): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    if (!this.deps.worktreeList) return items
    const finished = await finishSweepsAsync(this.deps.worktreeList, (record) => record.owner.kind !== 'dispatch' && record.owner.profileId === this.deps.store.profileId, async (record) => {
      const task = this.ownerTask(record)
      if (!task) return () => undefined
      const lease = tryAcquireExecutionLease(task.location, { source: STORAGE_CLEANUP_LEASE_SOURCE })
      return lease ? () => releaseExecutionLeaseHandle(lease) : undefined
    })
    for (const { record, outcome } of finished) {
      const base = this.listedBase(this.ownerGone(record) ? 'worktree-deleted' : 'worktree-unused', record)
      if ('saved' in outcome) items.push({ ...base, bytes: 0, outcome: 'removed', reason: this.ownerGone(record) ? DELETED_REASON : 'A delete that was cut short is finished; it comes back when the thread is used' })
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
    const base = this.listedBase(this.ownerGone(record) ? 'worktree-deleted' : 'worktree-unused', record)
    const kept = (reason: string): StorageCleanupItem => ({ ...base, bytes: 0, outcome: 'kept', reason })
    // A deleted thread's worktree has no thread lease to take: nothing of the thread runs any more.
    const lease = verdict.task ? tryAcquireExecutionLease(verdict.task.location, { source: STORAGE_CLEANUP_LEASE_SOURCE }) : undefined
    if (verdict.task && !lease) return kept('Thread is in use')
    try {
      let repositoryLease
      try { repositoryLease = await acquireRepositoryLease(await resolveRepositoryIdentityAsync(record.path, { requireMutationCapability: true }), { signal: AbortSignal.timeout(REPOSITORY_LEASE_WAIT_MS) }) }
      catch { return kept('Repository is busy') }
      try {
        // A deleted thread's worktree is due whatever the settings say.
        const settingsChanged = (): string | undefined => policyDigest !== undefined && this.deps.policy.digest() !== policyDigest ? 'Settings changed since check' : undefined
        let current = await list.get(record.id)
        if (!current || current.state.kind !== record.state.kind || !samePath(current.path, record.path)) return kept('Worktree changed since check')
        const changed = settingsChanged()
        if (changed) return kept(changed)
        // A manual run evaluates every worktree before it removes the first, so the thread may have been used since.
        if ((this.now() - await worktreeLastUsed(current)) / DAY_MS < verdict.days) return kept('Thread was used since check')
        const busy = this.listedInUse(current)
        if (busy) return kept(busy)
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
        if ('saved' in swept) return { ...base, bytes: verdict.measurement.bytes, files: verdict.measurement.files, ...approximate(verdict.measurement), outcome: 'removed', reason: this.ownerGone(record) ? DELETED_REASON : unusedReason(verdict.ageDays) }
        if ('cannot' in swept) return kept(swept.cannot)
        if ('restored' in swept) return kept('Worktree changed since check')
        return kept(swept.kept)
      } finally { repositoryLease.release() }
    } catch (error) {
      return kept((error as Error).message)
    } finally { if (lease) releaseExecutionLeaseHandle(lease) }
  }

  // ---- Worktrees of deleted threads ----

  /**
   * This profile's worktrees a deleted thread left (`ownerGone`) that are still there (live or trimmed), in a fixed order.
   * One the person brought back and keeps ready (`restoreWorktree`) stays.
   */
  private async deletedCandidates(): Promise<WorktreeRecord[]> {
    const list = this.deps.worktreeList
    if (!list) return []
    return (await list.list())
      .filter((record) => this.ownerGone(record) && !record.keepReady)
      .filter((record) => record.state.kind === 'live' || record.state.kind === 'trimmed')
      .sort((a, b) => a.path.localeCompare(b.path))
  }

  /**
   * Whether a deleted thread's worktree is saved and deleted now: at once, whatever the settings, once its folder is
   * there on a connected drive and registered by Git, nothing in any profile uses it, and a save can hold it. Reads only.
   */
  private async evaluateDeleted(record: WorktreeRecord, mounts: readonly string[] | undefined): Promise<UnusedVerdict> {
    if (await disconnectedWorktreeFolder(record.path)) return { skip: true }
    if (!await present(join(record.path, '.git'))) return { skip: true }
    const registration = await worktreeRegistrationOf(record.path)
    if ('problem' in registration || registration.repositoryId !== record.repositoryId) return { skip: true }
    const busy = this.listedInUse(record)
    if (busy) return { keep: busy }
    const trim = await checkTrimFolders(record.path, mounts, this.extraTrimFolders(record))
    const cannot = await saveProblemAsync(record.path, trim.folders.map(({ folder }) => folder))
    if (cannot) return { keep: cannot }
    return { remove: true, ageDays: 0, days: 0, measurement: await this.measure(record.path, { mode: 'reclaim', budgetMs: MEASURE_BUDGET_MS }) }
  }

  /**
   * Saves and deletes the worktrees deleted threads left (`sweep`), whatever the settings: a deleted thread's work stays
   * saved until the person forgets it. One in use waits for the next run.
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
      if ('keep' in verdict) items.push({ ...this.listedBase('worktree-deleted', record), bytes: 0, outcome: 'kept', reason: verdict.keep })
      else if ('remove' in verdict) items.push(await this.sweep(record, verdict, undefined, mounts, journal))
      await yieldToLoop()
    }
    return items
  }

  // ---- Worktrees finished dispatches left in place ----

  private dispatchWorktreeBase(kept: KeptWorktree): Pick<StorageCleanupItem, 'rule' | 'label' | 'threadId' | 'projectId'> {
    const thread = kept.threadId ? this.deps.threads.getThread(kept.threadId) : undefined
    return {
      rule: 'dispatch-worktree',
      label: kept.dispatchId,
      ...(thread ? { threadId: thread.id } : {}), ...(thread?.projectId ? { projectId: thread.projectId } : {})
    }
  }

  /**
   * Why a dispatch's worktree was left. For what is left of a cleanup that stopped, exactly which files are only in the
   * folder (written into it after it began), apart from those in its kept copies or its last commit.
   */
  private async dispatchWorktreeReason(kept: KeptWorktree): Promise<string> {
    if (DELETING_NAME.test(basename(kept.path))) {
      const record = await cleanupRecordFor(this.deps.installationHome, kept.path)
      const only = record ? await onlyInFolderAsync(record) : []
      const copies = record ? (record.copy ? 1 : 0) + record.late.length : 0
      return `What is left after its cleanup stopped part way. ${copies ? `Its files are in ${(copies === 1 ? '1 kept copy' : `${copies} kept copies`)} or its last commit` : 'Its files are in its last commit'}${only.length ? `, except ${plural(only.length, 'file')} written into it since, which ${only.length === 1 ? 'is' : 'are'} only in the folder (${only.slice(0, 3).join(', ')}${only.length > 3 ? ', …' : ''}) and ${only.length === 1 ? 'is' : 'are'} copied before it goes` : ''}. Removing it finishes the cleanup.`
    }
    return `Left in place when its dispatch finished, with ${plural(kept.ignoredFiles, 'ignored file')} Mousse could not keep a copy of. Removing it deletes them.`
  }

  /**
   * In a run: each worktree a finished dispatch left in place (`keptWorktrees`) is reported as kept; only the person
   * removes it, from the Storage page (`removeDispatchWorktree`). A record whose folder is gone is forgotten.
   */
  private async dispatchWorktreeItems(): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    for (const kept of listKeptWorktrees(this.deps.store.profileHome)) {
      if (this.stopping) break
      if (!existsSync(kept.path)) { forgetKeptWorktree(this.deps.store.profileHome, kept.dispatchId); continue }
      const measurement = await this.measure(kept.path, { mode: 'reclaim', budgetMs: MEASURE_BUDGET_MS })
      items.push({ ...this.dispatchWorktreeBase(kept), bytes: measurement.bytes, files: measurement.files, ...approximate(measurement), outcome: 'kept', reason: await this.dispatchWorktreeReason(kept) })
    }
    return items
  }

  /**
   * Removes a worktree a finished dispatch left in place, with its ignored files, as the person confirmed. Git's own data
   * of it is kept first, as a copy the dispatch owns. One someone works in, or that still has uncommitted changes, stays.
   */
  async removeDispatchWorktree(dispatchId: string): Promise<void> {
    const kept = listKeptWorktrees(this.deps.store.profileHome).find((entry) => entry.dispatchId === dispatchId)
    if (!kept) throw new Error('This worktree is no longer listed')
    if (!existsSync(kept.path)) { forgetKeptWorktree(this.deps.store.profileHome, kept.dispatchId); return }
    const shared = this.deps.otherWork?.(kept.path)
    if (shared) throw new Error(shared)
    let owner: string | undefined
    try { owner = dispatchKeptFilesOwner(this.deps.store.profileHome, kept.dispatchId) } catch { owner = undefined }
    const result = await new WorktreeManager(kept.repositoryRoot, this.deps.installationHome).cleanupValidatedAgentWorktree(
      { path: kept.path, branch: kept.branch, repositoryRoot: kept.repositoryRoot },
      { safeCheckout: true, ...(owner ? { keepIgnored: { owner, deleteIgnored: true, record: (step) => { if (step.phase === 'keeping') registerDispatchKeptFilesFolder(owner, kept.dispatchId, kept.repositoryRoot) } } } : {}) })
    if (result.success) { forgetKeptWorktree(this.deps.store.profileHome, kept.dispatchId); return }
    if (result.kept?.code === 'uncommitted_changes') throw new Error(`It has uncommitted changes (${result.kept.uncommitted}), so it stays as it is. It can be removed once they are committed or discarded.`)
    throw new Error(result.error ?? 'The worktree could not be removed')
  }

  // ---- Agent worktree cleanups a process left part way ----

  /**
   * An agent's or dispatch's worktree cleanup that a process left part way, or that stopped, leaves its folder renamed
   * to `.deleting-<id>`, with the proof it recorded in Mousse's own folder (`verifiedCleanup.ts`). Each is finished here
   * against that proof: shown to name that folder and to list only held bytes, then compared, deleted entry by entry,
   * and unregistered. One that stopped (files in it kept changing, say) is tried again once nothing has changed in it for
   * an hour, whether a dispatch or an agent made it. One another run has right now is left to it and not reported.
   * A thread's worktree whose cleanup stopped (a pull request thread whose start failed, its copies owned by the
   * thread's project or the thread) is finished the same way, against its record alone (`resumeCleanupAsync`): it is no
   * agent's worktree, so it is never checked as one. Another profile's is left to that profile and not reported.
   */
  private async stoppedCleanupItems(now: number): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    const owners = [...this.deps.store.list().map((task) => task.location), ...projectKeptFilesOwners(this.deps.store.profileHome).map((project) => project.owner)]
    const within = (path: string, folder: string): boolean => { const rel = relative(resolve(folder), resolve(path)); return rel === '' || !rel.startsWith('..') && !isAbsolute(rel) }
    const otherProfile = (path: string): boolean => within(path, join(this.deps.installationHome, 'profiles')) && !within(path, this.deps.store.profileHome)
    for (const record of await listCleanupRecords(this.deps.installationHome)) {
      if (this.stopping) return items
      const agent = record.branch.startsWith('mousse/agent/')
      if (!agent && otherProfile(record.owner)) continue
      const thread = !agent && owners.some((owner) => samePath(owner, record.owner))
      const base = { rule: 'worktree-orphan' as const, label: `${thread ? 'threads' : 'agents'}/${basename(record.worktreePath)}` }
      const since = record.stopped ? Date.parse(record.changedAt ?? record.stopped.at) : Number.NaN
      const stoppedAt = record.stopped ? Date.parse(record.stopped.at) : Number.NaN
      if (record.stopped && now - Math.max(since, stoppedAt) < CLEANUP_QUIET_MS) {
        items.push({ ...base, bytes: 0, outcome: 'kept', reason: `${record.stopped.reason} Cleanup tries again once nothing has changed in it for an hour.` })
        continue
      }
      const measurement = existsSync(record.deletingPath) ? await this.measure(record.deletingPath, { mode: 'reclaim', budgetMs: MEASURE_BUDGET_MS }) : undefined
      const result = thread ? await this.resumeThreadCleanup(record) : await new WorktreeManager(record.repositoryRoot, this.deps.installationHome).cleanupValidatedAgentWorktree(
        { path: record.deletingPath, branch: record.branch, repositoryRoot: record.repositoryRoot }, { safeCheckout: true })
      if (result.kept?.code === 'cleanup_running') continue
      items.push(result.success
        ? { ...base, bytes: measurement?.bytes ?? 0, ...(measurement ? { files: measurement.files, ...approximate(measurement) } : {}), outcome: 'removed', reason: 'Finished a cleanup that stopped part way; its files are in kept copies or its last commit' }
        : { ...base, bytes: 0, outcome: 'kept', reason: (result.error ?? 'Its cleanup could not be finished').replace(/^Kept: /, '') })
      await yieldToLoop()
    }
    return items
  }

  /**
   * Finishes the stopped cleanup of a thread's worktree against its record, owned by that thread, as
   * `cleanupValidatedAgentWorktree` reports it. A folder that went back to its own path is no cleanup's any more.
   */
  private async resumeThreadCleanup(record: CleanupRecord): Promise<{ success: boolean; error?: string; kept?: { code: string } }> {
    const resumed = await resumeCleanupAsync({ home: this.deps.installationHome, id: record.id, owner: record.owner })
    if (resumed === 'gone') return { success: false, kept: { code: 'cleanup_running' } }
    if (resumed === 'restart') return { success: false, error: `It went back to ${record.worktreePath} before its cleanup began, and stays there.` }
    if ('kept' in resumed) return { success: false, error: resumed.kept.reason, kept: resumed.kept }
    return { success: true }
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

  /** Directories in the managed worktree folders that nothing claims. Reported with their size, never removed. */
  private async orphanItems(): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    // A worktree a dispatch left in place has its own row, which can remove it.
    const dispatchKept = new Set(await Promise.all(listKeptWorktrees(this.deps.store.profileHome).map((kept) => canonicalPathAsync(kept.path))))
    // What is left of a rebuild's clear of an earlier rebuild's folder: the next rebuild finishes it, never unused.
    const clearing = new Set(await Promise.all(new WorktreeRetirementService(this.deps.store).clearingFolders().map((path) => canonicalPathAsync(path))))
    // Mousse's own folder and every worktree folder the person chose that is there (`worktreeLayout`). One that is not
    // there (a drive not connected) is not looked at: what is in it is out of reach, never unused.
    const candidates: Array<{ folder: string; repository: string; kind: 'threads' | 'agents' | 'folder'; name: string; directory: string; real: string }> = []
    for (const { path: folder, repository, kind } of await worktreeContainers(this.deps.installationHome)) {
      if (!existsSync(folder)) continue
      for (const name of readdirSync(folder)) {
        if (this.stopping) return items
        // A repository's folder in a chosen worktree folder holds its agents' folder beside the threads' worktrees.
        if (kind === 'folder' && name === 'agents') continue
        const directory = join(folder, name)
        // What is left of a cleanup under way, with its proof in Mousse's folder: finished by `stoppedCleanupItems`, never unused.
        if (DELETING_NAME.test(name) && await cleanupRecordFor(this.deps.installationHome, directory)) continue
        let stat
        try { stat = lstatSync(directory) } catch { continue }
        if (!stat.isDirectory() || stat.isSymbolicLink()) continue
        // Compared by real paths, so a record that names this folder through an alias still claims it.
        const real = await canonicalPathAsync(directory)
        if (dispatchKept.has(real) || clearing.has(real)) continue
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
  private readonly pageMeasures = new Map<string, { at: number; bytes: number; approximate: boolean; lastUsed?: number; cannot?: string | null; overLimit?: string[] }>()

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

  /** Whether the page's Restore can bring the record back now: its thread's, or a deleted thread's or removed folder's save. */
  private restorable(record: WorktreeRecord): boolean {
    if (record.owner.kind === 'thread' || record.owner.kind === 'subagent') return Boolean(this.ownerTask(record)) && record.state.kind !== 'live'
    if (record.owner.kind === 'deleted-thread' || record.owner.kind === 'folder') return record.state.kind === 'saved' || record.state.kind === 'sweeping'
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
        : record.state.kind === 'sweeping' ? 'Being removed; its files are saved'
        : `Saved ${day(record.state.at)}; it comes back when the thread is used`
      return { ...base, group: 'saved', lastUsedAt: record.lastUsedAt, reason, actions: [...restore, ...(record.state.kind === 'saved' ? ['forget' as const] : [])] }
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
    const gone = this.ownerGone(record)
    const removeDays = gone ? 0 : policy ? this.daysFor(record, policy, 'remove') : null
    const trimDays = policy ? this.daysFor(record, policy, 'trim') : null
    const trim: StorageWorktreeAction[] = record.state.kind === 'live' ? ['trim'] : []
    // Whether a save can hold it is looked at only once it is due to be removed: that is when it would keep it.
    if (!record.keepReady && removeDays !== null && ageDays >= removeDays && record.owner.kind !== 'dispatch') {
      if (cached && cached.cannot === undefined) {
        const trimmable = await checkTrimFolders(record.path, await readMountPoints(), this.extraTrimFolders(record)).then((check) => check.folders.map(({ folder }) => folder), () => [] as string[])
        cached.cannot = await saveProblemAsync(record.path, trimmable).catch((error: Error) => error.message) ?? null
        if (cached.cannot) cached.overLimit = await overLimitFolders(record.path, trimmable).catch(() => undefined)
      }
      if (cached?.cannot) {
        const overLimit = cached.overLimit ?? []
        return {
          ...base, ...size, ...used, group: 'cannot-save', reason: cached.cannot, actions: [...trim, 'keepReady', ...(overLimit.length ? ['remove' as const] : [])],
          ...(overLimit.length ? { removeLoses: `${overLimit.slice(0, 3).join(', ')}${overLimit.length > 3 ? ` and ${overLimit.length - 3} more` : ''} (ignored) ${overLimit.length === 1 ? 'is' : 'are'} deleted for good; the rest is saved and comes back with the thread.` } : {})
        }
      }
    }
    const reason = record.keepReady ? 'Kept ready: never trimmed or removed'
      : inUse ? inUse
      : gone ? 'Its thread was deleted; it is saved at the next cleanup'
      : record.owner.kind === 'dispatch' ? 'Used by a dispatch job'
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
      actions: git ? ['trim', 'remove'] : ['remove'], removeLoses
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
   * The Storage page's list: this profile's worktrees on the worktree list, a dispatch's worktree left in place, and the
   * folders in Mousse's worktree folders it did not make. Sizes are measured within a budget and kept a few minutes; a row
   * not measured yet has none. Reads only.
   */
  async worktreeRows(): Promise<StorageWorktreeList> {
    const list = this.deps.worktreeList
    const deadline = this.now() + PAGE_MEASURE_BUDGET_MS
    let policy: StoragePolicy | undefined
    try { policy = this.deps.policy.policy() } catch { policy = undefined }
    const records = list ? await list.list() : []
    const rows: StorageWorktreeRow[] = []
    for (const record of records.filter((entry) => entry.owner.profileId === this.deps.store.profileId).sort((a, b) => a.path.localeCompare(b.path))) {
      try { rows.push(await this.pageRow(record, policy, deadline)) }
      catch (error) { rows.push({ id: record.id, group: 'live', ...this.pageLabel(record), reason: (error as Error).message, actions: [] }) }
      await yieldToLoop()
    }
    const kept = listKeptWorktrees(this.deps.store.profileHome).filter((entry) => existsSync(entry.path))
    for (const entry of kept) {
      const sized = await this.pageMeasure(entry.path, deadline)
      const { rule: _rule, ...owner } = this.dispatchWorktreeBase(entry)
      rows.push({
        id: `dispatch:${entry.dispatchId}`, group: 'cannot-save', ...owner,
        ...(sized ? { bytes: sized.bytes, ...(sized.approximate ? { bytesApproximate: true as const } : {}) } : {}),
        reason: await this.dispatchWorktreeReason(entry), actions: ['remove'], removeLoses: `Its ${plural(entry.ignoredFiles, 'ignored file')} ${entry.ignoredFiles === 1 ? 'is' : 'are'} deleted for good.`
      })
    }
    for (const folder of await unclaimedFolders(this.deps.installationHome, this.claimedPaths(records))) {
      rows.push(await this.unclaimedRow(folder, deadline))
      await yieldToLoop()
    }
    const lastCheck = this.lastCheck()
    return { rows, totalBytes: rows.reduce((total, row) => total + (row.bytes ?? 0), 0), ...(lastCheck ? { lastCheck } : {}), running: this.isRunning() }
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

  /**
   * The folders in the worktree folders Mousse made and claims: the list's worktrees, a dispatch's worktree left in
   * place, and what a rebuild is clearing (the next rebuild finishes it). Any other folder there is not Mousse's.
   */
  private claimedPaths(records: readonly WorktreeRecord[]): string[] {
    return [
      ...records.map((record) => record.path),
      ...listKeptWorktrees(this.deps.store.profileHome).map((entry) => entry.path),
      ...new WorktreeRetirementService(this.deps.store).clearingFolders()
    ]
  }

  /** A folder Mousse did not make that the page listed, found again: never a path the caller made up. */
  private async pageFolder(id: string): Promise<string> {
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
   * again, a trimmed one is there already and is live again), a deleted thread's or a removed folder's save added again
   * at its path and kept ready, so cleanup does not save it again.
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

  /** Trims a worktree's dependency folders now, whatever its age; or those of a Git folder Mousse did not make. */
  async trimWorktree(id: string): Promise<void> {
    await this.afterRun()
    const mounts = await readMountPoints()
    const journal = new TrimJournal(trimJournalPath(this.deps.store.root))
    if (id.startsWith('folder:')) {
      const path = await this.pageFolder(id)
      const busy = this.deps.otherWork?.(path)
      if (busy) throw new Error(busy)
      const check = await checkTrimFolders(path, mounts).catch(() => ({ folders: [], skipped: [] }))
      if (!check.folders.length) throw new Error(check.skipped[0]?.reason ?? 'There is nothing to trim')
      const moved = await moveTrimFoldersAside(path, check.folders, journal, mounts, () => this.deps.otherWork?.(path))
      for (const { aside } of moved.moved) await deleteAside(aside, journal)
      if (!moved.moved.length && !moved.links.length) throw new Error(moved.skipped[0]?.reason ?? 'Nothing was trimmed')
      this.spaceChanged(path)
      return
    }
    const record = await this.pageRecord(id)
    if (record.state.kind !== 'live' && record.state.kind !== 'trimmed') throw new Error(`The worktree is ${record.state.kind}`)
    const check = await checkTrimFolders(record.path, mounts, this.extraTrimFolders(record))
    if (!check.folders.length) throw new Error(check.skipped[0]?.reason ?? 'There is nothing to trim')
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
  }

  /** The person keeps the worktree ready (never trimmed or removed), or no longer does. */
  async keepWorktreeReady(id: string, keepReady: boolean): Promise<void> {
    await this.pageRecord(id)
    await this.deps.worktreeList!.setKeepReady(id, keepReady)
  }

  /**
   * Forgets a saved worktree, as the person confirmed: its record and its save go, so its files are gone for good. When it
   * was the last saved worktree of a deleted thread, that thread's own refs in the repository go too (`dropThreadRefs`).
   */
  async forgetWorktree(id: string): Promise<void> {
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
      if (current?.state.kind !== 'saved') throw new Error('The worktree changed; look again')
      const { save, commonDir } = current.state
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
   * its folder goes, leaving out the ignored folders a save cannot hold; any other folder is deleted), a dispatch's
   * worktree left in place, or a worktree a save cannot hold for its ignored folders (they are deleted, then it is saved
   * and removed).
   */
  async removeWorktree(id: string): Promise<void> {
    await this.afterRun()
    if (id.startsWith('dispatch:')) { await this.removeDispatchWorktree(id.slice('dispatch:'.length)); this.spaceChanged(); return }
    const list = this.deps.worktreeList!
    const mounts = await readMountPoints()
    const journal = new TrimJournal(trimJournalPath(this.deps.store.root))
    if (id.startsWith('folder:')) {
      const path = await this.pageFolder(id)
      const busy = this.deps.otherWork?.(path)
      if (busy) throw new Error(busy)
      const facts = await folderFacts(path)
      if (!facts.worktree) { await deleteFolder(path); this.spaceChanged(path); return }
      const repositoryLease = await acquireRepositoryLease(await resolveRepositoryIdentityAsync(path, { requireMutationCapability: true }), { signal: AbortSignal.timeout(REPOSITORY_LEASE_WAIT_MS) })
      let record: WorktreeRecord | undefined
      try {
        await this.deleteIgnoredFolders(path, await overLimitFolders(path) ?? [], mounts, journal, () => this.deps.otherWork?.(path))
        record = await list.register({ path, repositoryId: facts.worktree.repositoryId, branch: facts.branch ?? '', owner: { kind: 'folder', profileId: this.deps.store.profileId, threadId: `folder-${randomUUID()}`, name: basename(path) } }, this.now())
        const trim = await checkTrimFolders(path, mounts)
        if (trim.folders.length) await this.trimFolders(record, trim.folders, 0, mounts, journal, () => this.deps.otherWork?.(path))
        const current = await list.get(record.id)
        const swept = await sweepWorktreeAsync({ list, record: current ?? record, now: this.now, stillDue: () => this.deps.otherWork?.(path) })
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
    if (!overLimit?.length) throw new Error(await saveProblemAsync(record.path, trimmable) ?? 'It can be saved: it is removed at the next cleanup when unused')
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
