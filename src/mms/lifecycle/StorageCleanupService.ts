import { knownAppError } from '../../shared/errors'
import { chosenFolderHolding, disconnectedWorktreeFolder, worktreeContainers, worktreeRegistrationOf } from '../worktree/worktreeLayout'
import { worktreeLastUsed, type WorktreeList, type WorktreeRecord } from '../worktree/WorktreeList'
import { finishSweepsAsync, saveProblemAsync, sweepWorktreeAsync } from '../worktree/worktreeSave'
import { existsSync, lstatSync, readFileSync, readdirSync, renameSync, unlinkSync, type Dirent } from 'node:fs'
import { access, readdir, statfs } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { TaskLifecycleRecord } from '../../shared/resourceLifecycle'
import { REPORT_ENTRY_LIMIT, storagePolicyRemoves, storagePolicySavesWorktrees, storagePolicyTrims, STORAGE_PLAN_TTL_MS, type StorageCleanupItem, type StorageCleanupPlanItem, type StorageCleanupPlanToken, type StorageCleanupReport, type StoragePolicy } from '../../shared/storage'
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
/** How often free space is read for the low disk rule, besides every cleanup run. */
const LOW_DISK_CHECK_MS = 10 * 60_000
/** The low disk rule trims only worktrees unused at least this long, whatever their rule's days. */
const LOW_DISK_MIN_UNUSED_MS = 60 * 60_000
const GB = 1024 ** 3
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
  /** Test seam: the bytes free for this process on the drive holding `path`, or undefined when unreadable. Defaults to `statfs`. */
  freeSpace?: (path: string) => Promise<number | undefined>
  /** Test seam; defaults to `measureTree`. */
  measure?: typeof measureTree
  /** Test seam: returns why the checkout cannot be removed right now (files in use), or undefined. Defaults to a rename probe on Windows. */
  probeRemoval?: (worktreePath: string) => string | undefined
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

/** One line of a dry run; the shape the Storage page reads. */
export type PlannedCleanup = StorageCleanupPlanItem

/** What a confirmed plan names a listed worktree's removal and its trim by: its record on the worktree list. */
const worktreeKey = (recordId: string): string => `worktree:${recordId}`
const trimKey = (recordId: string): string => `worktree-trim:${recordId}`
/** How long after a delete answers its worktrees are saved and deleted (`sweepDeletedSoon`). */
const DELETED_SWEEP_AFTER_MS = 500
const dispatchWorktreeKey = (dispatchId: string): string => `dispatch-worktree:${dispatchId}`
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

function namedFolders(folders: readonly string[]): string {
  return `${folders.slice(0, 3).join(', ')}${folders.length > 3 ? ` and ${folders.length - 3} more` : ''}`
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
    this.probeRemoval = deps.probeRemoval ?? probeRemovable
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
   * One run at a time: a request during a run gets that run's report. The exception is a manual run
   * ("Preview cleanup", then confirmed) asked for during a scheduled one: the scheduled run looks at one batch of worktrees,
   * so the manual request follows it and gets its own full run. Repeated manual
   * requests share that one queued run.
   */
  run(trigger: StorageCleanupReport['trigger'], options?: { plan?: StorageCleanupPlanToken }): Promise<StorageCleanupReport> {
    if (options?.plan) return this.runPlanned(options.plan)
    if (!this.current) return this.begin(trigger)
    if (trigger === 'manual' && this.currentTrigger === 'schedule') {
      this.queuedManual ??= this.current.catch(() => undefined).then(() => this.begin('manual')).finally(() => { this.queuedManual = undefined })
      return this.queuedManual
    }
    return this.current
  }

  /** A confirmed plan waits for any run in progress and then gets a run of its own: it is never merged with another request. */
  private async runPlanned(plan: StorageCleanupPlanToken): Promise<StorageCleanupReport> {
    while (this.current || this.queuedManual) await (this.queuedManual ?? this.current)!.catch(() => undefined)
    return this.begin('manual', plan)
  }

  private begin(trigger: StorageCleanupReport['trigger'], plan?: StorageCleanupPlanToken): Promise<StorageCleanupReport> {
    this.currentTrigger = trigger
    const run: Promise<StorageCleanupReport> = this.execute(trigger, plan).finally(() => { if (this.current === run) { this.current = undefined; this.currentTrigger = undefined } })
    this.current = run
    return run
  }

  /**
   * Dry run: what a run would remove or keep now, with the reason and the space it would free. It covers
   * everything a manual run touches (the worktrees of deleted threads, the inactive and merged rules,
   * trimming and unclaimed directories) and applies the same keep reasons.
   * It is read-only: no lease, no lifecycle-record, manifest or Git-ref write, no report and no memo. A removal it lists can still be kept by the checks a run
   * repeats under the thread and repository leases, and by whether files are in use at that moment.
   */
  async plan(now = this.now()): Promise<PlannedCleanup[]> {
    return this.buildPlan(this.deps.policy.snapshot(), now)
  }

  /**
   * The dry run and what a confirmed run is bounded by: the time, the policy it used, and the keys of
   * exactly the items it would remove. `run('manual', { plan })` removes only those, and only while
   * they are still eligible, within ten minutes, under the same policy.
   */
  async planWithToken(now = this.now()): Promise<{ plan: PlannedCleanup[]; token: StorageCleanupPlanToken }> {
    const snapshot = this.deps.policy.snapshot()
    const plan = await this.buildPlan(snapshot, now)
    return { plan, token: { issuedAt: now, expiresAt: now + STORAGE_PLAN_TTL_MS, policyDigest: snapshot.digest, keys: plan.flatMap((item) => item.action === 'remove' && item.key ? [item.key] : []) } }
  }

  private async buildPlan(snapshot: PolicySnapshot, now: number): Promise<PlannedCleanup[]> {
    const planned: PlannedCleanup[] = []
    try { planned.push(...await this.planDeleted()) }
    catch (error) { planned.push({ rule: 'worktree-deleted', label: 'Worktrees of deleted threads', action: 'keep', reason: (error as Error).message, bytes: 0 }) }
    try { planned.push(...await this.planUnused(snapshot.policy, now, true)) }
    catch (error) { planned.push({ rule: 'worktree-unused', label: 'Unused worktrees', action: 'keep', reason: (error as Error).message, bytes: 0 }) }
    try { planned.push(...await this.planTrim(snapshot.policy, now)) }
    catch (error) { planned.push({ rule: 'worktree-trim', label: 'Dependency folders', action: 'keep', reason: (error as Error).message, bytes: 0 }) }
    try { planned.push(...await this.planDispatchWorktrees()) }
    catch (error) { planned.push({ rule: 'dispatch-worktree', label: 'Dispatch worktrees', action: 'keep', reason: (error as Error).message, bytes: 0 }) }
    try {
      for (const orphan of await this.orphanItems()) planned.push({ rule: orphan.rule, label: orphan.label, action: 'keep', reason: orphan.reason, bytes: orphan.bytes, ...(orphan.bytesApproximate ? { bytesApproximate: true as const } : {}), ...(orphan.bytesLowerBound ? { bytesLowerBound: true as const } : {}) })
    } catch { /* Ownership could not be proven; a run reports nothing here either. */ }
    return distinctRows(planned, (row) => row.action)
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

  private async execute(trigger: StorageCleanupReport['trigger'], plan?: StorageCleanupPlanToken): Promise<StorageCleanupReport> {
    // Disk measurement holds handles that make a worktree look in use to the rename probe; it waits for the run.
    const resume = await this.deps.quiesceDisk?.()
    try { return await this.executeQuiet(trigger, plan) } finally { resume?.() }
  }

  private async executeQuiet(trigger: StorageCleanupReport['trigger'], plan?: StorageCleanupPlanToken): Promise<StorageCleanupReport> {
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
    // A confirmed plan authorizes only what it named, only for a short while, and only under the policy it was made with.
    let allowed: ReadonlySet<string> | undefined
    if (plan) {
      // Known errors, so the person reads these two sentences instead of a generic failure.
      if (this.now() > plan.expiresAt) throw knownAppError({ code: 'storage_plan_expired', message: 'This plan has expired. Check what would be removed again.' }, { category: 'invalid', retryable: false })
      if (!snapshot || snapshot.digest !== plan.policyDigest) throw knownAppError({ code: 'storage_plan_stale', message: 'Settings changed since the plan was made. Check what would be removed again.' }, { category: 'invalid', retryable: false })
      allowed = new Set(plan.keys)
    }
    if (snapshot && (removes || trigger === 'manual')) {
      try { items.push(...await this.worktreePhase(snapshot, true, startedMs, trigger, allowed)) }
      catch (error) { items.push({ rule: 'worktree-unused', label: 'Worktrees', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
      try { items.push(...await this.dispatchWorktreeItems(allowed)) }
      catch (error) { items.push({ rule: 'dispatch-worktree', label: 'Dispatch worktrees', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
    }
    // A worktree delete a stop or a file in use cut short is finished whatever rules are on: its save already holds it.
    if (!allowed && !this.stopping) {
      try { items.push(...await this.finishCutShortSweeps()) }
      catch (error) { items.push({ rule: 'worktree-unused', label: 'Worktrees', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
    }
    // Deleted threads' worktrees are saved and deleted whatever rules are on; a confirmed plan touches only what it named.
    if (!this.stopping) {
      try { items.push(...await this.deletedPhase(allowed)) }
      catch (error) { items.push({ rule: 'worktree-deleted', label: 'Worktrees of deleted threads', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
    }
    // Worktrees already in the trash are settled whatever rules are on now; a confirmed plan touches only what it named.
    if (!allowed && !this.stopping) {
      try { items.push(...await this.worktreeTrashItems(startedMs)) }
      catch (error) { items.push({ rule: 'trash', label: 'Worktrees in the trash', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
      try { items.push(...await this.snapshotTrashItems(startedMs)) }
      catch (error) { items.push({ rule: 'trash', label: 'Snapshot stores in the trash', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
      try { items.push(...await this.stoppedCleanupItems(startedMs)) }
      catch (error) { items.push({ rule: 'worktree-orphan', label: 'Agent worktree cleanups', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
    }
    // After the worktree rules, so a worktree they just retired is not trimmed first.
    if (snapshot && storagePolicyTrims(snapshot.policy) && !this.stopping) {
      try { items.push(...await this.trimPhase(snapshot, startedMs, allowed)) }
      catch (error) { items.push({ rule: 'worktree-trim', label: 'Dependency folders', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
    }
    // Last, so the rules above have freed what they free before a low drive is trimmed early.
    if (snapshot && !allowed && !this.stopping) {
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

  private async worktreePhase(snapshot: PolicySnapshot, timeRulesEnabled: boolean, now: number, _trigger: StorageCleanupReport['trigger'], allowed?: ReadonlySet<string>): Promise<StorageCleanupItem[]> {
    return this.unusedPhase(snapshot, now, timeRulesEnabled, allowed)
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
   * its own rule: `deletedPhase`). Read in a fixed order; `allowed` (a confirmed plan) keeps only the keys it named.
   */
  private async listCandidates(key: (record: WorktreeRecord) => string, allowed?: ReadonlySet<string>): Promise<WorktreeRecord[]> {
    const list = this.deps.worktreeList
    if (!list) return []
    return (await list.list())
      .filter((record) => record.owner.profileId === this.deps.store.profileId && record.owner.kind !== 'dispatch' && record.owner.kind !== 'deleted-thread' && !record.keepReady)
      .filter((record) => (record.state.kind === 'live' || record.state.kind === 'trimmed') && (!allowed || allowed.has(key(record))))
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
    const check = await checkTrimFolders(record.path, mounts)
    if (!check.folders.length) return check.skipped.length ? { keep: check.skipped[0]!.reason } : { skip: true }
    const busy = this.listedInUse(record)
    if (busy) return { keep: busy }
    if (isExecutionLeaseHeld(task.location)) return { keep: 'Thread is in use' }
    return { trim: check.folders, ageDays, days, task }
  }

  /**
   * The low disk look, every ten minutes between cleanup runs (a run makes it too): one read of free space per drive that
   * holds this profile's worktrees, nothing more when there is room. A drive below the setting gets its worktrees trimmed
   * (`lowDiskPhase`) and the report says why. Skipped while a run is under way, which does it.
   */
  async checkLowDisk(): Promise<StorageCleanupReport | undefined> {
    if (this.stopping || this.current || this.queuedManual || !this.deps.worktreeList) return undefined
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

  /** The folder whose drive a worktree is on, as free space is read for it: its chosen worktree folder, the home, or its own folder. */
  private driveOf(path: string): string {
    const chosen = chosenFolderHolding(path)
    if (chosen) return chosen
    const home = resolve(this.deps.installationHome)
    return resolve(path).startsWith(home + sep) ? home : dirname(resolve(path))
  }

  /**
   * The low disk rule: for each drive holding this profile's live worktrees with less free than the setting, trims them
   * least recently used first (`worktreeLastUsed`), reading free space again after each, until the drive has the setting
   * free. Only worktrees unused for an hour and in use in no profile, not kept ready, whatever their rule's days. It only
   * trims: nothing is saved or removed early. A drive left low with nothing to trim is let be for an hour.
   */
  private async lowDiskPhase(snapshot: PolicySnapshot): Promise<StorageCleanupItem[]> {
    const gb = snapshot.policy.worktrees.lowDiskFreeGb
    const list = this.deps.worktreeList
    if (gb === null || !list) return []
    const threshold = gb * GB
    const drives = new Map<string, WorktreeRecord[]>()
    for (const record of await list.list()) {
      if (record.owner.profileId !== this.deps.store.profileId || record.owner.kind === 'dispatch' || record.owner.kind === 'deleted-thread' || record.keepReady || record.state.kind !== 'live') continue
      const drive = this.driveOf(record.path)
      drives.set(drive, [...drives.get(drive) ?? [], record])
    }
    const items: StorageCleanupItem[] = []
    for (const [drive, records] of drives) {
      if (this.stopping) break
      const now = this.now()
      if ((this.lowDiskQuiet.get(drive) ?? 0) > now) continue
      const free = await this.freeSpace(drive)
      if (free === undefined || free >= threshold) { this.lowDiskQuiet.delete(drive); continue }
      const used: Array<{ record: WorktreeRecord; at: number }> = []
      for (const record of records) {
        const at = await worktreeLastUsed(record)
        if (now - at >= LOW_DISK_MIN_UNUSED_MS) used.push({ record, at })
      }
      used.sort((a, b) => a.at - b.at)
      const mounts = await readMountPoints()
      const journal = new TrimJournal(trimJournalPath(this.deps.store.root))
      let trimmed = false
      for (const { record } of used) {
        if (this.stopping) break
        const task = this.ownerTask(record)
        const ageDays = task ? await this.listedAge(record, task, now) : undefined
        if (!task || ageDays === undefined || ageDays * DAY_MS < LOW_DISK_MIN_UNUSED_MS) continue
        const check = await checkTrimFolders(record.path, mounts)
        if (!check.folders.length || this.listedInUse(record) || isExecutionLeaseHeld(task.location)) continue
        const item = await this.trim(record, { trim: check.folders, ageDays, days: LOW_DISK_MIN_UNUSED_MS / DAY_MS, task }, mounts, journal, snapshot.digest, gb)
        items.push(item)
        if (item.outcome !== 'removed') continue
        trimmed = true
        const after = await this.freeSpace(drive)
        if (after !== undefined && after >= threshold) break
        await yieldToLoop()
      }
      if (!trimmed) this.lowDiskQuiet.set(drive, now + LOW_DISK_MIN_UNUSED_MS)
    }
    return items
  }

  private async planTrim(policy: StoragePolicy, now: number): Promise<PlannedCleanup[]> {
    if (!storagePolicyTrims(policy)) return []
    const mounts = await readMountPoints()
    const planned: PlannedCleanup[] = []
    for (const record of await this.listCandidates((candidate) => trimKey(candidate.id))) {
      if (this.stopping) break
      const base = this.listedBase('worktree-trim', record)
      let verdict: TrimVerdict
      try { verdict = await this.evaluateTrim(record, policy, mounts, now) } catch (error) { verdict = { keep: (error as Error).message } }
      if ('keep' in verdict) planned.push({ ...base, action: 'keep', reason: verdict.keep, bytes: 0 })
      else if ('trim' in verdict) {
        const measured = await measureTrimFolders(record.path, verdict.trim, MEASURE_BUDGET_MS, this.measure)
        planned.push({ ...base, key: trimKey(record.id), action: 'remove', reason: trimReason(verdict.ageDays, verdict.trim.map(({ folder }) => folder)), bytes: measured.bytes, ...approximate(measured) })
      }
      await yieldToLoop()
    }
    return planned
  }

  /**
   * Trims every listed worktree the trim rules make due: what a stopped run left renamed aside goes first, then each due
   * worktree in turn (`trim`). A confirmed plan (`allowed`) trims only the worktrees it named.
   */
  private async trimPhase(snapshot: PolicySnapshot, now: number, allowed?: ReadonlySet<string>): Promise<StorageCleanupItem[]> {
    const journal = new TrimJournal(trimJournalPath(this.deps.store.root))
    await deleteTrimLeftovers(journal)
    const mounts = await readMountPoints()
    const items: StorageCleanupItem[] = []
    for (const record of await this.listCandidates((candidate) => trimKey(candidate.id), allowed)) {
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
      // A manual run evaluates every worktree before it trims the first, so the thread may have been used since.
      if ((this.now() - await worktreeLastUsed(current)) / DAY_MS < verdict.days) return kept('Thread was used since check')
      const busy = this.listedInUse(current)
      if (busy) return kept(busy)
      // Right before each rename: a policy saved during the run (the rule turned off, say) stops the renames still to come.
      trimmed = await this.trimFolders(current, verdict.trim, verdict.days, mounts, journal, () => this.deps.policy.digest() !== policyDigest ? 'Settings changed since check' : this.listedInUse(current), lowDiskGb)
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
    const busy = this.listedInUse(record)
    if (busy) return { keep: busy }
    if (isExecutionLeaseHeld(task.location)) return { keep: 'Thread is in use' }
    const trim = await checkTrimFolders(record.path, mounts)
    const cannot = await saveProblemAsync(record.path, trim.folders.map(({ folder }) => folder))
    if (cannot) return { keep: cannot }
    return { remove: true, ageDays, days, task, measurement: await this.measure(record.path, { mode: 'reclaim', budgetMs: MEASURE_BUDGET_MS }) }
  }

  private async planUnused(policy: StoragePolicy, now: number, timeRulesEnabled: boolean): Promise<PlannedCleanup[]> {
    if (!timeRulesEnabled || !storagePolicySavesWorktrees(policy)) return []
    const mounts = await readMountPoints()
    const planned: PlannedCleanup[] = []
    for (const record of await this.listCandidates((candidate) => worktreeKey(candidate.id))) {
      if (this.stopping) break
      const base = this.listedBase('worktree-unused', record)
      let verdict: UnusedVerdict
      try { verdict = await this.evaluateUnused(record, policy, mounts, now) } catch (error) { verdict = { keep: (error as Error).message } }
      if ('keep' in verdict) planned.push({ ...base, action: 'keep', reason: verdict.keep, bytes: 0 })
      else if ('remove' in verdict) planned.push({ ...base, key: worktreeKey(record.id), action: 'remove', reason: unusedReason(verdict.ageDays), bytes: verdict.measurement.bytes, ...approximate(verdict.measurement) })
      await yieldToLoop()
    }
    return planned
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

  /** Saves and removes every listed worktree the rule makes due (`sweep`). A confirmed plan removes only what it named. */
  private async unusedPhase(snapshot: PolicySnapshot, now: number, timeRulesEnabled: boolean, allowed?: ReadonlySet<string>): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    if (!timeRulesEnabled || !storagePolicySavesWorktrees(snapshot.policy)) return items
    const journal = new TrimJournal(trimJournalPath(this.deps.store.root))
    const mounts = await readMountPoints()
    for (const record of await this.listCandidates((candidate) => worktreeKey(candidate.id), allowed)) {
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
        const trim = await checkTrimFolders(current.path, mounts)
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

  /** This profile's worktrees a deleted thread left (`ownerGone`) that are still there (live or trimmed), in a fixed order. */
  private async deletedCandidates(allowed?: ReadonlySet<string>): Promise<WorktreeRecord[]> {
    const list = this.deps.worktreeList
    if (!list) return []
    return (await list.list())
      .filter((record) => this.ownerGone(record))
      .filter((record) => (record.state.kind === 'live' || record.state.kind === 'trimmed') && (!allowed || allowed.has(worktreeKey(record.id))))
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
    const trim = await checkTrimFolders(record.path, mounts)
    const cannot = await saveProblemAsync(record.path, trim.folders.map(({ folder }) => folder))
    if (cannot) return { keep: cannot }
    return { remove: true, ageDays: 0, days: 0, measurement: await this.measure(record.path, { mode: 'reclaim', budgetMs: MEASURE_BUDGET_MS }) }
  }

  private async planDeleted(): Promise<PlannedCleanup[]> {
    const mounts = await readMountPoints()
    const planned: PlannedCleanup[] = []
    for (const record of await this.deletedCandidates()) {
      if (this.stopping) break
      const base = this.listedBase('worktree-deleted', record)
      let verdict: UnusedVerdict
      try { verdict = await this.evaluateDeleted(record, mounts) } catch (error) { verdict = { keep: (error as Error).message } }
      if ('keep' in verdict) planned.push({ ...base, action: 'keep', reason: verdict.keep, bytes: 0 })
      else if ('remove' in verdict) planned.push({ ...base, key: worktreeKey(record.id), action: 'remove', reason: DELETED_REASON, bytes: verdict.measurement.bytes, ...approximate(verdict.measurement) })
      await yieldToLoop()
    }
    return planned
  }

  /**
   * Saves and deletes the worktrees deleted threads left (`sweep`), whatever the settings: a deleted thread's work stays
   * saved until the person forgets it. One in use waits for the next run. A confirmed plan removes only what it named.
   */
  private async deletedPhase(allowed?: ReadonlySet<string>): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    const candidates = await this.deletedCandidates(allowed)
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

  private dispatchWorktreeBase(kept: KeptWorktree): Pick<StorageCleanupItem, 'rule' | 'key' | 'label' | 'threadId' | 'projectId'> {
    const thread = kept.threadId ? this.deps.threads.getThread(kept.threadId) : undefined
    return {
      rule: 'dispatch-worktree', key: dispatchWorktreeKey(kept.dispatchId),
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
   * Each worktree a finished dispatch left in place (`keptWorktrees`) is offered for removal: nothing else ever removes
   * it, since no thread's resources name it. It goes only when the person confirms a plan that lists it.
   */
  private async planDispatchWorktrees(): Promise<PlannedCleanup[]> {
    const planned: PlannedCleanup[] = []
    for (const kept of listKeptWorktrees(this.deps.store.profileHome)) {
      if (this.stopping) break
      if (!existsSync(kept.path)) continue
      const measurement = await this.measure(kept.path, { mode: 'reclaim', budgetMs: MEASURE_BUDGET_MS })
      const { rule, key, label, threadId, projectId } = this.dispatchWorktreeBase(kept)
      const shared = this.deps.otherWork?.(kept.path)
      planned.push({ rule, key, label, ...(threadId ? { threadId } : {}), ...(projectId ? { projectId } : {}), action: shared ? 'keep' : 'remove', reason: shared ?? await this.dispatchWorktreeReason(kept), bytes: measurement.bytes, ...approximate(measurement) })
    }
    return planned
  }

  /**
   * In a run: a worktree a finished dispatch left in place is removed, with its ignored files, only when the confirmed
   * plan named it (`allowed`); otherwise it is reported as kept. Git's own data of it is kept first, as a copy the
   * dispatch owns. One that still has uncommitted changes stays, and is reported as kept with the files named.
   * A record whose folder is gone is forgotten.
   */
  private async dispatchWorktreeItems(allowed?: ReadonlySet<string>): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    for (const kept of listKeptWorktrees(this.deps.store.profileHome)) {
      if (this.stopping) break
      if (!existsSync(kept.path)) { forgetKeptWorktree(this.deps.store.profileHome, kept.dispatchId); continue }
      const base = this.dispatchWorktreeBase(kept)
      const measurement = await this.measure(kept.path, { mode: 'reclaim', budgetMs: MEASURE_BUDGET_MS })
      const sized = { bytes: measurement.bytes, files: measurement.files, ...approximate(measurement) }
      if (!allowed?.has(base.key!)) { items.push({ ...base, ...sized, outcome: 'kept', reason: `${await this.dispatchWorktreeReason(kept)} Preview cleanup lists it.` }); continue }
      // Confirmed in a plan, but someone may have started working in it since.
      const shared = this.deps.otherWork?.(kept.path)
      if (shared) { items.push({ ...base, ...sized, outcome: 'kept', reason: shared }); continue }
      // The ignored files go, as confirmed; Git's own data of the worktree is kept, as a copy the dispatch owns.
      let owner: string | undefined
      try { owner = dispatchKeptFilesOwner(this.deps.store.profileHome, kept.dispatchId) } catch { owner = undefined }
      const result = await new WorktreeManager(kept.repositoryRoot, this.deps.installationHome).cleanupValidatedAgentWorktree(
        { path: kept.path, branch: kept.branch, repositoryRoot: kept.repositoryRoot },
        { safeCheckout: true, ...(owner ? { keepIgnored: { owner, deleteIgnored: true, record: (step) => { if (step.phase === 'keeping') registerDispatchKeptFilesFolder(owner, kept.dispatchId, kept.repositoryRoot) } } } : {}) })
      if (result.success) {
        forgetKeptWorktree(this.deps.store.profileHome, kept.dispatchId)
        items.push({ ...base, ...sized,  outcome: 'removed', reason: DELETING_NAME.test(basename(kept.path)) ? 'Cleanup finished, as confirmed; its files are in kept copies or its last commit' : `Removed with its ${plural(kept.ignoredFiles, 'ignored file')}, as confirmed` })
      } else if (result.kept?.code === 'uncommitted_changes') items.push({ ...base, ...sized, outcome: 'kept', reason: `It has uncommitted changes (${result.kept.uncommitted}), so it stays as it is. It can be removed once they are committed or discarded.` })
      else items.push({ ...base, bytes: 0, outcome: 'failed', reason: result.error ?? 'The worktree could not be removed' })
    }
    return items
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
}
