import { knownAppError } from '../../shared/errors'
import { getMousseHomeDir } from '../data/paths'
import { createInstallationPaths } from '../profiles/paths'
import { ProfileManager } from '../profiles/ProfileManager'
import { chosenFolderPlace, disconnectedWorktreeFolder, driveNotConnectedText, isThreadWorktreePlace, worktreeContainers } from '../worktree/worktreeLayout'
import { existsSync, lstatSync, readFileSync, readdirSync, realpath as realpathCallback, renameSync, statSync, unlinkSync, type Dirent } from 'node:fs'
import { access, lstat, readdir, stat } from 'node:fs/promises'
import { promisify } from 'node:util'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { TaskLifecycleRecord } from '../../shared/resourceLifecycle'
import { REPORT_ENTRY_LIMIT, storagePolicyRemoves, storagePolicyTrims, STORAGE_PLAN_TTL_MS, type StorageCleanupItem, type StorageCleanupPlanItem, type StorageCleanupPlanToken, type StorageCleanupReport, type StoragePolicy } from '../../shared/storage'
import type { Thread } from '../../shared/types'
import type { ThreadWorkspaceMetadata } from '../../shared/workspace'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { ThreadJournal } from '../data/ThreadJournal'
import { isIntegratedAsync, primaryRemoteAsync, resolveDefaultBranchAsync } from '../git/defaultBranch'
import { operationInProgressAsync } from '../actions/git'
import { publishedRef } from '../actions/snapshots'
import { readOnlyGitAsync, runReadOnlyGitAsync } from '../git/readOnlyGit'
import { LISTING_MAX_BUFFER } from '../git/runGitProcess'
import { acquireRepositoryLease } from '../git/RepositoryLease'
import { resolveRepositoryIdentityAsync } from '../git/RepositoryIdentity'
import { isExecutionLeaseHeld, releaseExecutionLeaseHandle, STORAGE_CLEANUP_LEASE_SOURCE, tryAcquireExecutionLease, type ThreadLeaseHandle } from '../queue/ThreadExecutionLease'
import { MOUSSE_CONTROL_FILE_PATHS } from '../worktree/controlFiles'
import { IGNORED_COPY_LIMITS, IGNORED_LISTING_ARGS, isRebuildableFolderEntry, measureIgnoredAsync, parseIgnoredListing, sizeText } from '../worktree/ignoredContent'
import { checkTrimFolders, deleteAside, deleteTrimLeftovers, measureTrimFolders, moveTrimFoldersAside, readMountPoints, TrimJournal, trimJournalPath, writeTrimNote, type TrimFolder } from '../worktree/dependencyTrim'
import { measureTree, type Measurement } from './diskMeasure'
import { claimOverlapsPath, getExternalResourceClaims, repositoryTargetAsync, unverifiedOwnerOver } from './LifecycleClaims'
import { canonicalPathAsync, gitCommonDirAsync, pathsOverlap } from './canonicalPath'
import type { ResourcePurgeService } from './ResourcePurgeService'
import { assertLifecyclePath, ResourceLifecycleStore } from './ResourceLifecycleStore'
import type { PolicySnapshot, StoragePolicyStore } from './StoragePolicyStore'
import { WORKTREE_TRASH_QUIET_MS, WorktreeRetirementService } from './WorktreeRetirementService'
import { expireSnapshotTrash, readSnapshotWorkspaceRecord, removeThreadSnapshots, snapshotWorkspacePath, threadStorePath } from '../workspace/SnapshotWorkspace'
import { expireTrashedSnapshotRefs, threadStoreKeptFilesAsync, trashRemovedProjectStores } from '../actions/SnapshotRefReleaseService'
import { WorktreeManager } from '../worktree/WorktreeManager'
import { CLEANUP_QUIET_MS, cleanupRecordFor, DELETING_NAME, listCleanupRecords, onlyInFolderAsync, resumeCleanupAsync, type CleanupRecord } from '../worktree/verifiedCleanup'
import { forgetKeptWorktree, listKeptWorktrees, type KeptWorktree } from './keptWorktrees'
import { dispatchKeptFilesOwner, projectKeptFilesOwners, registerDispatchKeptFilesFolder } from '../actions/keptCopies'
import { inBackgroundGitLane } from '../git/gitSpawn'
import type { PendingDeleteOutcome } from './threadDelete'

const DAY_MS = 86_400_000
const FIRST_RUN_DELAY_MS = 5 * 60_000
const RUN_INTERVAL_MS = 60 * 60_000
const POLICY_CHANGE_DELAY_MS = 60_000
/** How long the purge of an admitted delete waits, so the delete's reply is not held behind its first synchronous steps. */
const PURGE_AFTER_REPLY_MS = 150
const SCHEDULED_BATCH = 20
const REPOSITORY_LEASE_WAIT_MS = 2_000
const MEASURE_BUDGET_MS = 20_000
const TERMINAL_OPERATION_STATES = new Set(['completed', 'failed', 'cancelled'])
/** A remembered "keep" for a deleted thread's worktree is looked at again after this long, whatever else is unchanged. */
const KEEP_MEMO_TTL_MS = 7 * DAY_MS
/** Errors that mean "not now" rather than "this failed": the profile or the task is busy. They are kept and retried. */
const BUSY_REASON = /^Cannot trash thread:|Cleanup owns this task|is still active|execution lease busy|Repository is busy/i
/** Keep reasons that can differ on the next look, so they are not remembered. */
const TRANSIENT_REASON = /Settings changed|Commit changed|in use|busy|owns this task|still active|lease|working in this|open in this|folder is in this/i
const IN_USE_REASON = 'Files in this worktree are in use'
/** `realpathSync` without blocking (the same answers, unlike `fs/promises`' native one). */
const realpathLike = promisify(realpathCallback)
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
  purge: ResourcePurgeService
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
  /** Told after every run with its report, so disk usage can be measured again when a run freed space. */
  onRunComplete?: (report: StorageCleanupReport) => void
  /** Told when the purge queue (`purgeDeleted`) removed a deleted thread, outside a run. */
  onDeletesPurged?: () => void
  /** Stops disk measurement until the returned function is called. A run and an immediate removal hold it while they rename and delete. */
  quiesceDisk?: () => Promise<() => void>
  /** Test seam; defaults to `measureTree`. */
  measure?: typeof measureTree
  /** Test seam: returns why the checkout cannot be removed right now (files in use), or undefined. Defaults to a rename probe on Windows. */
  probeRemoval?: (worktreePath: string) => string | undefined
  /**
   * The deletes left in the trash, which cleanup finishes (`ThreadDeleter.finishPending`): the one a Delete just
   * admitted at once (`purgeDeleted`), and any that are left at every pass. `returned` is told of one that went back to
   * Archived because it could not be finished, with why, so the person sees it.
   */
  deletes?: {
    finish(only?: ReadonlySet<string>): Promise<PendingDeleteOutcome[]>
    returned?(taskId: string, reason: string): void
  }
}

/** What evaluation decided about one worktree, before any lease is taken. */
type Verdict =
  | { keep: string }
  | { rule: 'worktree-inactive' | 'worktree-merged'; reason: string; head: string; workspace: ThreadWorkspaceMetadata; policyDigest: string; inactiveDays: number | null; measurement: Measurement }
interface Evaluation { record: TaskLifecycleRecord; label: string; projectId?: string; verdict: Verdict }

/** What evaluation decided about the worktree of a deleted thread. `remember` keeps a content-based keep for later runs. */
type DeletedVerdict =
  | { skip: true }
  | { keep: string; remember: boolean; fingerprint?: string }
  | { remove: true; head: string; workspace: ThreadWorkspaceMetadata; measurement: Measurement }

/** The records whose `workspace.json` names one worktree folder; almost always one. `days` is each one's trim rule. */
interface TrimGroup { path: string; members: Array<{ record: TaskLifecycleRecord; workspace: ThreadWorkspaceMetadata; days: number | null }> }
/** What evaluation decided about trimming one worktree. `skip`: nothing to say (used recently, nothing to trim). */
type TrimVerdict = { skip: true } | { keep: string } | { trim: TrimFolder[]; ageDays: number; days: number }

/** What the content checks found in a checkout that has nothing to keep it for the location and content reasons. */
type CheckoutFacts = { head: string; beyondBase: number; integrated: boolean; uncommitted: number }

/** One line of a dry run; the shape the Storage page reads. */
export type PlannedCleanup = StorageCleanupPlanItem

const worktreeKey = (taskId: string): string => `worktree:${taskId}`
const trimKey = (taskId: string): string => `worktree-trim:${taskId}`
export const DELETED_CHAT_CLEANUP_KEY_PREFIX = 'deleted-chat-'
const deletedChatWorktreeKey = (taskId: string): string => `${DELETED_CHAT_CLEANUP_KEY_PREFIX}worktree:${taskId}`
const deletedChatSnapshotKey = (taskId: string): string => `${DELETED_CHAT_CLEANUP_KEY_PREFIX}snapshots:${taskId}`
const dispatchWorktreeKey = (dispatchId: string): string => `dispatch-worktree:${dispatchId}`
const approximate = (measurement: Pick<Measurement, 'estimated' | 'partial'>) => ({
  ...(measurement.estimated || measurement.partial ? { bytesApproximate: true as const } : {}),
  ...(measurement.partial && !measurement.estimated ? { bytesLowerBound: true as const } : {})
})
const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`
/** A trim row's reason: how long the worktree was unused, and which folders went or would go. */
function trimReason(ageDays: number, folders: readonly string[]): string {
  const named = folders.slice(0, 3).join(', ')
  return `Unused for ${plural(Math.floor(ageDays), 'day')}: ${named}${folders.length > 3 ? ` and ${folders.length - 3} more` : ''}`
}
const samePath = (a: string, b: string): boolean => process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b)
function within(root: string, path: string): boolean {
  const rel = relative(process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root), process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`))
}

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

/**
 * Looks for a nested Git repository below `root` without hashing or following links. It is the
 * lease-free pre-check of the verifier's own `walkOwnedContent(root, true)` (which runs again under
 * the leases): the same entry and depth bounds, but no content digests, so an hourly scan of an idle
 * worktree does not read every file. `truncated` means a bound ended the scan.
 */
const yieldToLoop = (): Promise<void> => new Promise<void>((resolveYield) => setImmediate(resolveYield))
/** Entries examined between two turns of the event loop, so a long walk never holds up a request. */
const WALK_YIELD_ENTRIES = 500

export async function findNestedRepository(root: string, skip: ReadonlySet<string> = new Set()): Promise<{ nested?: string; truncated: boolean }> {
  let visited = 0, sinceYield = 0
  const stack: Array<{ path: string; depth: number }> = [{ path: root, depth: 0 }]
  while (stack.length) {
    const { path, depth } = stack.pop()!
    if (depth > 64) return { truncated: true }
    let entries: Dirent[]
    try { entries = await readdir(path, { withFileTypes: true }) } catch { return { truncated: true } }
    sinceYield += entries.length
    if (sinceYield >= WALK_YIELD_ENTRIES) { sinceYield = 0; await yieldToLoop() }
    for (const entry of entries) {
      if (++visited > 100_000) return { truncated: true }
      if (entry.name === '.git') { if (path !== root) return { nested: relative(root, path).split('\\').join('/'), truncated: false }; continue }
      if (entry.isDirectory() && !entry.isSymbolicLink() && !skip.has(relative(root, join(path, entry.name)).split(sep).join('/'))) stack.push({ path: join(path, entry.name), depth: depth + 1 })
    }
  }
  return { truncated: false }
}

const CONTROL_FILE_SET = new Set(MOUSSE_CONTROL_FILE_PATHS)
function isControlDirectoryPrefix(relPath: string): boolean {
  const prefix = `${relPath}/`
  return MOUSSE_CONTROL_FILE_PATHS.some((control) => control.startsWith(prefix))
}

/** Ignored entries that are only Mousse control files do not keep a worktree (the verifier retains them). */
export async function onlyControlFiles(worktree: string, entry: string, listDir: typeof readdir = readdir): Promise<boolean> {
  const path = entry.replace(/\/$/, '')
  if (CONTROL_FILE_SET.has(path)) return true
  if (!entry.endsWith('/') || !isControlDirectoryPrefix(path)) return false
  let foundFile = false
  const stack = [path]
  try {
    while (stack.length) {
      const current = stack.pop()!
      for (const child of await listDir(join(worktree, current), { withFileTypes: true })) {
        const rel = `${current}/${child.name}`
        if (child.isDirectory() && !child.isSymbolicLink()) {
          if (!isControlDirectoryPrefix(rel)) return false
          stack.push(rel)
        } else {
          if (!CONTROL_FILE_SET.has(rel)) return false
          foundFile = true
        }
      }
    }
    return foundFile
  } catch { return false }
}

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
 * the checks are repeated, finishes the deletes left in the trash, trims dependency folders and stores the
 * last report. Retirement is reversible: the worktree moves into the trash
 * and comes back on use, from the trash or, once the trash has deleted it, from its snapshot.
 */
export class StorageCleanupService {
  private current?: Promise<StorageCleanupReport>
  private currentTrigger?: StorageCleanupReport['trigger']
  /** A manual run waiting for the scheduled run in progress to finish. */
  private queuedManual?: Promise<StorageCleanupReport>
  /** Content-based keeps for deleted threads' worktrees, so a worktree that was kept is not read and hashed again every hour. */
  private readonly keepMemo = new Map<string, { fingerprint: string; reason: string; at: number }>()
  private firstRun?: ReturnType<typeof setTimeout>
  private interval?: ReturnType<typeof setInterval>
  private afterPolicyChange?: ReturnType<typeof setTimeout>
  private stopping = false
  private cursor?: string
  private now: () => number
  private readonly measure: typeof measureTree
  private readonly probeRemoval: (worktreePath: string) => string | undefined
  /** Threads whose delete was just admitted, waiting for the purge queue (`purgeDeleted`). */
  private readonly deleteQueue = new Set<string>()
  private deleteDrain?: Promise<void>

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
    await this.current?.catch(() => undefined)
    await this.queuedManual?.catch(() => undefined)
    this.deleteQueue.clear()
    await this.deleteDrain?.catch(() => undefined)
  }

  /**
   * Purges a delete that was just admitted (`threadIds`: its members), in the background, and returns at once. One
   * delete at a time, in the order they came; a failure stays in the trash for the next pass (`deletes.finish`).
   */
  purgeDeleted(threadIds: readonly string[]): void {
    if (!this.deps.deletes || this.stopping) return
    for (const id of threadIds) this.deleteQueue.add(id)
    this.drainDeletes()
  }

  /** Resolves once the deletes asked for so far are finished or left for the next pass (tests and shutdown). */
  async deletesSettled(): Promise<void> {
    while (this.deleteDrain) await this.deleteDrain.catch(() => undefined)
  }

  private drainDeletes(): void {
    if (this.deleteDrain) return
    const drain = (async () => {
      // The delete's own reply, and the lists it changed, go out first.
      await new Promise<void>((resolve) => setTimeout(resolve, PURGE_AFTER_REPLY_MS).unref?.())
      while (this.deleteQueue.size && !this.stopping) {
        const only = new Set(this.deleteQueue)
        this.deleteQueue.clear()
        try {
          const outcomes = await inBackgroundGitLane(() => this.deps.deletes!.finish(only))
          const items = outcomes.map((outcome) => this.deleteItem(outcome))
          if (items.some((item) => item.outcome === 'removed')) this.deps.onDeletesPurged?.()
        } catch (error) {
          console.warn('a delete could not be finished now; the next storage cleanup tries again', { error: error instanceof Error ? error.message : String(error) })
        }
      }
    })()
    this.deleteDrain = drain.finally(() => {
      this.deleteDrain = undefined
      if (this.deleteQueue.size && !this.stopping) this.drainDeletes()
    })
  }

  /** One finished, kept or given-up delete as a line of the report; a person's delete given up is told to them (`deletes.returned`). */
  private deleteItem(outcome: PendingDeleteOutcome): StorageCleanupItem {
    const { label, projectId } = this.labelFor(outcome.taskId)
    const base = { rule: 'trash' as const, threadId: outcome.taskId, projectId, label, bytes: 0 }
    if (outcome.outcome === 'purged') return { ...base, outcome: 'removed', reason: 'Deleted thread' }
    if (outcome.outcome === 'kept') return { ...base, outcome: 'kept', reason: `Deleted thread waiting to be removed: ${outcome.reason ?? 'tried again at the next pass'}` }
    const reason = outcome.reason ?? 'It could not be deleted.'
    // Only a delete a person asked for is told to them; the report lists every one.
    if (outcome.human) { try { this.deps.deletes?.returned?.(outcome.taskId, reason) } catch { /* The report still says it. */ } }
    return { ...base, outcome: 'failed', reason: `Back in Archived: ${reason}` }
  }

  /** Every delete left in the trash, at every pass whatever rules are on (`deletes.finish`). */
  private async deletePhase(): Promise<StorageCleanupItem[]> {
    if (!this.deps.deletes || this.stopping) return []
    return (await this.deps.deletes.finish()).map((outcome) => this.deleteItem(outcome))
  }

  /** Runs once, a minute after the policy last changed; further changes restart the minute. */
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
    planned.push(...await this.planDeletedThreadWorktrees(snapshot), ...await this.planDeletedChatSnapshots())
    for (const entry of await this.evaluateWorktrees(snapshot, true, now, false)) {
      const base = { threadId: entry.record.taskId, projectId: entry.projectId, label: entry.label }
      planned.push('rule' in entry.verdict
        ? { ...base, key: worktreeKey(entry.record.taskId), rule: entry.verdict.rule, action: 'remove', reason: entry.verdict.reason, bytes: entry.verdict.measurement.bytes, ...approximate(entry.verdict.measurement) }
        : { ...base, rule: 'worktree-inactive', action: 'keep', reason: entry.verdict.keep, bytes: 0 })
    }
    try { planned.push(...await this.planTrim(snapshot.policy, now)) }
    catch (error) { planned.push({ rule: 'worktree-trim', label: 'Dependency folders', action: 'keep', reason: (error as Error).message, bytes: 0 }) }
    try { planned.push(...await this.planDispatchWorktrees()) }
    catch (error) { planned.push({ rule: 'dispatch-worktree', label: 'Dispatch worktrees', action: 'keep', reason: (error as Error).message, bytes: 0 }) }
    try {
      for (const orphan of await this.orphanItems()) planned.push({ rule: orphan.rule, label: orphan.label, action: 'keep', reason: orphan.reason, bytes: orphan.bytes, ...(orphan.bytesApproximate ? { bytesApproximate: true as const } : {}), ...(orphan.bytesLowerBound ? { bytesLowerBound: true as const } : {}) })
    } catch { /* Ownership could not be proven; a run reports nothing here either. */ }
    return distinctRows(planned, (row) => row.action)
  }

  private async planDeletedThreadWorktrees(snapshot: PolicySnapshot): Promise<PlannedCleanup[]> {
    const planned: PlannedCleanup[] = []
    for (const record of this.deletedChatRoots()) {
      const { label, projectId } = this.labelFor(record.taskId)
      const base = { rule: 'worktree-deleted' as const, threadId: record.taskId, projectId, label }
      let verdict: DeletedVerdict
      try { verdict = await this.evaluateDeleted(record, snapshot, false) }
      catch (error) { planned.push({ ...base, action: 'keep', reason: (error as Error).message, bytes: 0 }); continue }
      if ('skip' in verdict) continue
      planned.push('keep' in verdict
        ? { ...base, action: 'keep', reason: verdict.keep, bytes: 0 }
        : { ...base, key: deletedChatWorktreeKey(record.taskId), action: 'remove', reason: 'Thread was deleted', bytes: verdict.measurement.bytes, ...approximate(verdict.measurement) })
      await yieldToLoop()
    }
    return planned
  }

  private async inspectDeletedChatSnapshots(record: TaskLifecycleRecord): Promise<PlannedCleanup | undefined> {
    const key = deletedChatSnapshotKey(record.taskId)
    const base = { rule: 'trash' as const, threadId: record.taskId, label: `Snapshots for ${this.labelFor(record.taskId).label}`, bytes: 0 }
    try {
      this.deps.store.assertTaskIdentity(record.location, record.taskId)
      assertLifecyclePath(record.location, snapshotWorkspacePath(record.location))
      const workspace = readSnapshotWorkspaceRecord(record.location)
      if (workspace?.kind !== 'standalone' || workspace.threadId !== record.taskId) return undefined
      const home = getMousseHomeDir()
      const gitDir = threadStorePath(record.taskId, home)
      assertLifecyclePath(home, gitDir)
      const snapshots = await threadStoreKeptFilesAsync(record.location)
      if (!snapshots) return undefined
      const installation = createInstallationPaths(home)
      const profiles = existsSync(installation.installationManifest) ? ProfileManager.open(installation).list() : []
      // Standalone Git stores are keyed by thread ID in the installation home.
      for (const profile of profiles) {
        if (profile.id === this.deps.store.profileId) continue
        const peer = new ResourceLifecycleStore({ profileId: profile.id, profileHome: join(home, 'profiles', profile.id) }).get(record.taskId)
        if (peer && peer.state !== 'purged')
          return { ...base, action: 'keep', reason: 'Another profile still has this thread.' }
      }
      if (snapshots.refs.some((ref) => ref.discardReason))
        return { ...base, action: 'keep', reason: 'A snapshot may contain the only copy of files.' }
      return { ...base, key, action: 'remove', reason: 'Move this thread’s snapshot store to Trash.' }
    } catch (error) {
      return { ...base, action: 'keep', reason: (error as Error).message }
    }
  }

  private async planDeletedChatSnapshots(): Promise<PlannedCleanup[]> {
    const planned: PlannedCleanup[] = []
    for (const record of this.deps.store.list()) {
      if (record.state !== 'purged' || !record.conversationDeleted) continue
      const item = await this.inspectDeletedChatSnapshots(record)
      if (item) planned.push(item)
    }
    return planned
  }

  private async cleanupDeletedChatSnapshots(allowed: ReadonlySet<string>): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    for (const record of this.deps.store.list()) {
      if (record.state !== 'purged' || !record.conversationDeleted || !allowed.has(deletedChatSnapshotKey(record.taskId))) continue
      const item = await this.inspectDeletedChatSnapshots(record)
      if (!item) continue
      const { action, ...base } = item
      if (action === 'keep') { items.push({ ...base, outcome: 'kept' }); continue }
      try {
        const home = getMousseHomeDir()
        assertLifecyclePath(home, threadStorePath(record.taskId, home))
        removeThreadSnapshots(record.taskId, home)
        items.push({ ...base, outcome: 'removed', reason: 'Snapshot store moved to Trash.' })
      } catch (error) {
        items.push({ ...base, outcome: 'kept', reason: (error as Error).message })
      }
    }
    return items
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
      items.push({ rule: 'worktree-inactive', label: 'Storage settings', bytes: 0, outcome: 'failed', reason: `Storage policy could not be read: ${(error as Error).message}` })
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
      catch (error) { items.push({ rule: 'worktree-inactive', label: 'Worktrees', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
      if (allowed) items.push(...await this.cleanupDeletedChatSnapshots(allowed))
      try { items.push(...await this.dispatchWorktreeItems(allowed)) }
      catch (error) { items.push({ rule: 'dispatch-worktree', label: 'Dispatch worktrees', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
    }
    // Deletes left in the trash are finished whatever rules are on; a confirmed plan touches only what it named.
    if (!allowed) {
      try { items.push(...await this.deletePhase()) }
      catch (error) { items.push({ rule: 'trash', label: 'Deleted threads', bytes: 0, outcome: 'failed', reason: (error as Error).message }) }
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
    if (snapshot && (removes || trigger === 'manual')) {
      try { items.push(...await this.orphanItems()) } catch { /* Ownership could not be proven; nothing is reported. */ }
    }
    const report = this.buildReport(trigger, startedMs, items)
    // An hourly run with no rule on has nothing to say and must not replace the last manual report, unless it finished
    // or gave up a delete.
    if (trigger === 'manual' || hasRule || items.some((item) => item.rule === 'trash' && item.threadId && item.outcome !== 'kept')) {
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

  private async worktreePhase(snapshot: PolicySnapshot, timeRulesEnabled: boolean, now: number, trigger: StorageCleanupReport['trigger'], allowed?: ReadonlySet<string>): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    if (allowed) items.push(...await this.deletedThreadWorktrees(snapshot, allowed))
    const evaluations = await this.evaluateWorktrees(snapshot, timeRulesEnabled, now, trigger === 'schedule', allowed)
    for (const entry of evaluations) {
      if (this.stopping) break
      if ('keep' in entry.verdict) {
        items.push({ rule: 'worktree-inactive', threadId: entry.record.taskId, projectId: entry.projectId, label: entry.label, bytes: 0, outcome: 'kept', reason: entry.verdict.keep })
        continue
      }
      items.push(await this.retire(entry, entry.verdict))
    }
    return items
  }

  private deletedChatRoots(): TaskLifecycleRecord[] {
    return this.deps.store.list().filter((entry) => entry.state === 'purged' && entry.conversationDeleted === true)
  }

  /** Cleans up worktrees explicitly selected after their chats were permanently deleted. */
  private async deletedThreadWorktrees(snapshot: PolicySnapshot, allowed: ReadonlySet<string>): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    for (const record of this.deletedChatRoots()) {
      if (this.stopping) break
      if (!allowed.has(deletedChatWorktreeKey(record.taskId))) continue
      // A policy saved while this loop was waiting on an earlier thread no longer authorizes the rest of it.
      if (this.deps.policy.digest() !== snapshot.digest) {
        items.push({ rule: 'worktree-deleted', label: 'Worktrees of deleted threads', bytes: 0, outcome: 'kept', reason: 'Settings changed since check' })
        break
      }
      const item = await this.retireDeleted(record, snapshot)
      if (item) items.push(item)
      await yieldToLoop()
    }
    return items
  }

  private async deletedFingerprint(record: TaskLifecycleRecord, workspace: ThreadWorkspaceMetadata, snapshot: PolicySnapshot): Promise<string | undefined> {
    try {
      return [snapshot.digest, await readOnlyGitAsync(workspace.worktreePath, ['rev-parse', 'HEAD']), (await stat(workspace.worktreePath)).mtimeMs, statSync(join(record.location, 'workspace.json')).mtimeMs].join('|')
    } catch { return undefined }
  }

  /**
   * The keep reasons for a deleted thread's worktree are the live rule's: where it is, whether it is in
   * use, uncommitted, untracked or ignored content, another repository, and commits that are not in the
   * default branch. A content-based keep is remembered (against HEAD, the folder's and the workspace
   * record's times and the policy) and not looked at again until one of those changes or a week passes,
   * so a worktree kept for its `node_modules` is not read and hashed every hour. Reads only, except for
   * the rename probe a real run makes.
   */
  private async evaluateDeleted(record: TaskLifecycleRecord, snapshot: PolicySnapshot, real: boolean): Promise<DeletedVerdict> {
    let workspace: ThreadWorkspaceMetadata | undefined
    try { workspace = readWorkspaceFile(record.location) } catch (error) { return { keep: (error as Error).message, remember: false } }
    if (!workspace) return { skip: true }
    // On a drive that is not connected: there, out of reach, and kept; never taken for already removed.
    const offline = await disconnectedWorktreeFolder(workspace.worktreePath)
    if (offline) return { keep: driveNotConnectedText(offline), remember: false }
    if (!await present(workspace.worktreePath)) return { skip: true }
    const fingerprint = await this.deletedFingerprint(record, workspace, snapshot)
    const memo = this.keepMemo.get(record.taskId)
    if (fingerprint && memo?.fingerprint === fingerprint && this.now() - memo.at < KEEP_MEMO_TTL_MS) return { keep: memo.reason, remember: false }
    // A thread in the trash is no longer in the live index, so the lookup can fail with "not found": nothing is running for it.
    // The profile-wide idle check inside `retireTrashed` is the authority for a deletion in progress.
    let busy: string | undefined
    try { busy = this.deps.idle(record.taskId) } catch { busy = undefined }
    if (busy) return { keep: busy, remember: false }
    const shared = this.deps.otherWork?.(workspace.worktreePath, record.taskId)
    if (shared) return { keep: shared, remember: false }
    if (isExecutionLeaseHeld(record.location)) return { keep: 'Thread is in use', remember: false }
    if (workspace.lifecycle !== 'ready' || workspace.rebuilding) return { keep: 'Workspace is not ready', remember: true, fingerprint }
    let facts: Awaited<ReturnType<StorageCleanupService['inspectCheckout']>>
    try { facts = await this.inspectCheckout(record, workspace) } catch (error) { return { keep: (error as Error).message, remember: false } }
    if ('keep' in facts) return { keep: facts.keep, remember: true, fingerprint }
    if (real) {
      const inUse = this.probeRemoval(workspace.worktreePath)
      if (inUse) return { keep: inUse, remember: false }
    }
    return { remove: true, head: facts.head, workspace, measurement: await this.measure(workspace.worktreePath, { mode: 'reclaim', budgetMs: MEASURE_BUDGET_MS }) }
  }

  private async retireDeleted(record: TaskLifecycleRecord, snapshot: PolicySnapshot): Promise<StorageCleanupItem | undefined> {
    const { label, projectId } = this.labelFor(record.taskId)
    const base = { rule: 'worktree-deleted' as const, threadId: record.taskId, projectId, label }
    const kept = (reason: string): StorageCleanupItem => ({ ...base, bytes: 0, outcome: 'kept', reason })
    let verdict: DeletedVerdict
    try { verdict = await this.evaluateDeleted(record, snapshot, true) } catch (error) { return kept((error as Error).message) }
    if ('skip' in verdict) return undefined
    if ('keep' in verdict) {
      if (verdict.remember && verdict.fingerprint) this.keepMemo.set(record.taskId, { fingerprint: verdict.fingerprint, reason: verdict.keep, at: this.now() })
      return kept(verdict.keep)
    }
    const { workspace, head, measurement } = verdict
    const path = workspace.worktreePath
    // Runs under the cleanup reservation and the repository lease, right before the checkout is removed.
    // The purge checks its reservation again after this, right before the checkout moves.
    const recheck = async (candidate: string): Promise<string | undefined> => {
      try {
        if (!samePath(candidate, path)) return 'Other worktrees of a deleted thread are removed when it is permanently deleted'
        if (this.deps.policy.digest() !== snapshot.digest) return 'Settings changed since check'
        const placement = await this.placementProblem(workspace, record.taskId)
        if (placement) return placement
        if (await readOnlyGitAsync(path, ['rev-parse', 'HEAD']) !== head) return 'Commit changed since check'
        // Again, with nothing awaited after it: the reads above wait.
        if (this.deps.policy.digest() !== snapshot.digest) return 'Settings changed since check'
        return this.deps.otherWork?.(path, record.taskId) ?? this.probeRemoval(path)
      } catch (error) { return (error as Error).message }
    }
    // The checks that can change without the reads above, once more right before the move, with nothing awaited between
    // them and its start (retirement prepares first): the settings, others' work in it, and on Windows whether a file in it is open.
    const beforeMove = (): string | undefined => {
      try {
        if (this.deps.policy.digest() !== snapshot.digest) return 'Settings changed since check'
        return this.deps.otherWork?.(path, record.taskId) ?? this.probeRemoval(path)
      } catch (error) { return (error as Error).message }
    }
    try { await this.deps.purge.retireTrashed(record.taskId, { recheck, beforeMove }) }
    catch (error) {
      const reason = (error as Error).message
      return BUSY_REASON.test(reason) ? kept(reason) : { ...base, bytes: 0, outcome: 'failed', reason }
    }
    if (!await present(path)) {
      this.keepMemo.delete(record.taskId)
      return { ...base, bytes: measurement.bytes, files: measurement.files, ...approximate(measurement), outcome: 'removed', reason: 'Thread was deleted' }
    }
    if (!await present(join(path, '.git'))) {
      return { ...base, bytes: 0, outcome: 'failed', reason: this.deps.store.get(record.taskId)?.blockedReason ?? 'Worktree was partly removed because files in it were in use; it is rebuilt the next time the thread is used' }
    }
    const reason = this.deps.store.get(record.taskId)?.blockedReason ?? 'Worktree was kept'
    const fingerprint = await this.deletedFingerprint(record, workspace, snapshot)
    if (fingerprint && !TRANSIENT_REASON.test(reason)) this.keepMemo.set(record.taskId, { fingerprint, reason, at: this.now() })
    return kept(reason)
  }

  /**
   * Pre-filter: every reason-producing check runs here with no lease held, so nothing in this phase
   * blocks a thread. A scheduled run looks at one batch per tick; a manual run looks at all of them.
   */
  private async evaluateWorktrees(snapshot: PolicySnapshot, timeRulesEnabled: boolean, now: number, batched: boolean, allowed?: ReadonlySet<string>): Promise<Evaluation[]> {
    const policy = snapshot.policy
    const inactiveOn = policy.worktrees.inactiveDays !== null && timeRulesEnabled
    const mergedOn = policy.worktrees.removeMerged
    if (!inactiveOn && !mergedOn) return []
    // Only live root threads. A trashed record belongs to the deleted-threads rule alone, and a
    // subagent's worktree goes with its thread.
    let candidates = this.deps.store.list().filter((record) => record.state === 'active' && !record.parentTaskId && (!allowed || allowed.has(worktreeKey(record.taskId)))).sort((a, b) => a.taskId.localeCompare(b.taskId))
    const kept: TaskLifecycleRecord[] = []
    for (const record of candidates) {
      let keep: boolean
      try { const workspace = readWorkspaceFile(record.location); keep = workspace === undefined ? false : await present(workspace.worktreePath) || Boolean(await disconnectedWorktreeFolder(workspace.worktreePath)) }
      catch { keep = true }
      if (keep) kept.push(record)
    }
    candidates = kept
    if (batched && candidates.length > SCHEDULED_BATCH) {
      const after = this.cursor ? candidates.findIndex((record) => record.taskId.localeCompare(this.cursor!) > 0) : 0
      const start = after < 0 ? 0 : after
      candidates = [...candidates.slice(start), ...candidates.slice(0, start)].slice(0, SCHEDULED_BATCH)
      this.cursor = candidates.at(-1)?.taskId
    }
    const evaluations: Evaluation[] = []
    for (const record of candidates) {
      if (this.stopping) break
      const { label, projectId } = this.labelFor(record.taskId)
      let verdict: Verdict | undefined
      try { verdict = await this.evaluateOne(record, snapshot, inactiveOn, mergedOn, now) }
      catch (error) { verdict = { keep: (error as Error).message } }
      if (verdict) evaluations.push({ record, label, projectId, verdict })
      // Each candidate runs Git and reads files; let requests, turns and terminals in between.
      await yieldToLoop()
    }
    return evaluations
  }

  private async activityAt(record: TaskLifecycleRecord, workspace: ThreadWorkspaceMetadata, head: string): Promise<number> {
    const times: number[] = [Date.parse(this.deps.threads.getThread(record.taskId)?.createdAt ?? record.createdAt)]
    for (const name of ['messages.json', 'workspace.json', 'thread.db', 'thread.db-wal']) {
      try { times.push(statSync(join(record.location, name)).mtimeMs) } catch { /* No such file: it contributes nothing. */ }
    }
    const journal = new ThreadJournal(record.location, { readOnly: true }).list()
    if (journal.length) times.push(Date.parse(journal[journal.length - 1]!.createdAt))
    times.push(Number(await readOnlyGitAsync(workspace.worktreePath, ['log', '-1', '--format=%ct', head])) * 1000)
    return Math.max(...times.filter(Number.isFinite))
  }

  /**
   * Why the checkout may not be removed because of where it is, or undefined. It must be a real
   * directory (not a symlink or junction), inside the thread's managed folder by name, and still
   * inside the installation once every link above it is resolved. Evaluated again under the leases.
   */
  private async placementProblem(workspace: ThreadWorkspaceMetadata, taskId: string): Promise<string | undefined> {
    const path = workspace.worktreePath
    const folded = (value: string): string => process.platform === 'win32' ? value.toLowerCase() : value
    if ((await lstat(path)).isSymbolicLink() || folded(await realpathLike(path)) !== folded(join(await realpathLike(dirname(path)), basename(path)))) return 'Worktree is a link'
    // Where `worktreeLayout` makes the thread's worktrees: Mousse's own folder, or a worktree folder the person chose.
    if (!isThreadWorktreePlace(path, { home: this.deps.installationHome, repositoryId: workspace.repositoryId, threadId: taskId })) return 'Outside the managed worktree folder'
    // A link anywhere above the checkout (a repository folder that is a junction to another disk) resolves outside the installation,
    // or outside its repository's folder in the chosen worktree folder.
    const chosen = chosenFolderPlace(path)
    const root = chosen ? join(await realpathLike(chosen.folder), basename(chosen.repositoryFolder)) : await realpathLike(this.deps.installationHome)
    if (!within(root, await realpathLike(path))) return 'Outside the managed worktree folder'
    return undefined
  }

  /**
   * The location and content reasons to keep a checkout, in a fixed order, shared by the live-thread rules
   * and the deleted-thread rule: not a repository any more, a link or a place outside Mousse's folders, an
   * unfinished operation, HEAD moved outside a recorded operation, uncommitted/untracked/ignored files,
   * another repository inside it, and commits that are not in the default branch. Reads only. A Git
   * failure throws and the caller keeps the worktree with its message.
   */
  private async inspectCheckout(record: TaskLifecycleRecord, workspace: ThreadWorkspaceMetadata, options: { keepIgnored?: boolean } = {}): Promise<{ keep: string } | CheckoutFacts> {
    const path = workspace.worktreePath
    if (!await present(join(path, '.git'))) return { keep: 'Worktree is partly removed; it is rebuilt the next time the thread is used' }
    const placement = await this.placementProblem(workspace, record.taskId)
    if (placement) return { keep: placement }
    const unfinished = [...new ThreadJournal(record.location, { readOnly: true }).latestByOperation().values()].find((entry) => !TERMINAL_OPERATION_STATES.has(entry.state))
    if (unfinished) return { keep: 'Workspace has an unfinished operation' }
    // HEAD and the branch are the agent's to move; the commits it added are counted below.
    const head = await readOnlyGitAsync(path, ['rev-parse', 'HEAD'])
    // Uncommitted files do not keep a worktree: retiring it saves them as a snapshot first. What a snapshot cannot hold keeps it.
    const changed = (await readOnlyGitAsync(path, ['status', '--porcelain', '--untracked-files=all'], LISTING_MAX_BUFFER)).split(/\r?\n/).filter(Boolean).length
    const operation = await operationInProgressAsync(path)
    if (operation) return { keep: `Has a ${operation} in progress` }
    if (await readOnlyGitAsync(path, ['ls-files', '-u'], LISTING_MAX_BUFFER)) return { keep: 'Has unresolved conflicts' }
    const staged = (await readOnlyGitAsync(path, ['diff', '--cached', '--name-only'], LISTING_MAX_BUFFER)).split(/\r?\n/).filter(Boolean).length
    if (staged) return { keep: `Has staged changes (${plural(staged, 'file')})` }
    if (changed && (await runReadOnlyGitAsync(path, ['config', '--bool', 'core.sparseCheckout'])).stdout.trim() === 'true') return { keep: `Has uncommitted changes in a sparse checkout (${plural(changed, 'file')})` }
    // Cheap checks first: a worktree with ignored files that keep it is kept without walking it for another repository.
    const ignored: string[] = []
    const rebuildable = new Set<string>()
    for (const entry of parseIgnoredListing(await readOnlyGitAsync(path, [...IGNORED_LISTING_ARGS], LISTING_MAX_BUFFER))) {
      if (await onlyControlFiles(path, entry)) continue
      // The live rules' retirement deletes what can be rebuilt and keeps a copy of small ignored files, which Restore
      // writes back (`WorktreeRetirementService.prepare` with `keepIgnored`). A deleted thread's worktree is retired by its
      // delete's own record, which keeps no ignored files, so there every ignored file keeps it.
      if (options.keepIgnored && isRebuildableFolderEntry(entry)) { rebuildable.add(entry.slice(0, -1)); continue }
      ignored.push(entry)
    }
    if (ignored.length && !options.keepIgnored) return { keep: `Has ignored files (${ignored[0]})` }
    if (ignored.length) {
      const measured = await measureIgnoredAsync(path, ignored)
      if ('refused' in measured) return { keep: `Has ignored files that cannot be copied (${measured.refused})` }
      if ('tooLarge' in measured) return { keep: `Has ignored files (${ignored[0]}), more than ${measured.files > IGNORED_COPY_LIMITS.files ? plural(IGNORED_COPY_LIMITS.files, 'file') : sizeText(IGNORED_COPY_LIMITS.bytes)} to keep a copy of` }
    }
    await yieldToLoop()
    const nested = await findNestedRepository(path, rebuildable)
    if (nested.nested) return { keep: 'Contains another repository' }
    if (nested.truncated) return { keep: 'Worktree is too large to check for another repository' }
    const target = workspace.integrationTarget
    if (!target || !/^[a-f0-9]{40,64}$/.test(target.baseSha)) return { keep: 'Integration target is unknown' }
    const beyondBase = Number(await readOnlyGitAsync(path, ['rev-list', '--count', `${target.baseSha}..HEAD`]))
    if (!Number.isSafeInteger(beyondBase)) return { keep: 'Commits beyond the base could not be counted' }
    let integrated = false
    if (beyondBase > 0) {
      const defaults = await resolveDefaultBranchAsync(target.checkoutPath, this.deps.codeHost)
      if (!defaults) return { keep: `Default branch is unavailable; run \`git remote set-head ${await primaryRemoteAsync(target.checkoutPath) ?? '<remote>'} --auto\`` }
      // Ancestry covers a branch that was merged as it is. A publish puts the files into one new commit, so it is also
      // integrated when the files it last published are the ones in HEAD.
      integrated = await isIntegratedAsync(path, head, defaults.refs) || (changed === 0 && await this.publishedAsHead(target.checkoutPath, record.taskId, path))
      if (!integrated) return { keep: `Has ${plural(beyondBase, 'unpublished commit')}` }
    }
    return { head, beyondBase, integrated, uncommitted: changed }
  }

  /** Whether the thread's last publish put exactly the files HEAD has into the primary checkout. Reads only. */
  private async publishedAsHead(primaryCheckout: string, taskId: string, worktree: string): Promise<boolean> {
    const published = await runReadOnlyGitAsync(primaryCheckout, ['rev-parse', '--verify', '-q', `${publishedRef(taskId)}^{tree}`])
    return published.status === 0 && published.stdout.trim() === await readOnlyGitAsync(worktree, ['rev-parse', 'HEAD^{tree}'])
  }

  /** The fixed order of keep reasons; the first match wins. Undefined means skip silently. */
  private async evaluateOne(record: TaskLifecycleRecord, snapshot: PolicySnapshot, inactiveOn: boolean, mergedOn: boolean, now: number): Promise<Verdict | undefined> {
    const policy = snapshot.policy
    const workspace = readWorkspaceFile(record.location)
    if (!workspace) return undefined
    const path = workspace.worktreePath
    const offline = await disconnectedWorktreeFolder(path)
    if (offline) return { keep: driveNotConnectedText(offline) }
    // A worktree folder that is gone has nothing to clean up, whatever its record says (a setup that never finished).
    if (!await present(path)) return undefined
    if (workspace.lifecycle !== 'ready' || workspace.rebuilding) return { keep: 'Workspace is not ready' }
    const busy = this.busyReason(record.taskId)
    if (busy) return { keep: busy }
    const shared = this.deps.otherWork?.(path, record.taskId)
    if (shared) return { keep: shared }
    if (isExecutionLeaseHeld(record.location)) return { keep: 'Thread is in use' }
    const facts = await this.inspectCheckout(record, workspace, { keepIgnored: true })
    if ('keep' in facts) return facts
    const { head, beyondBase, integrated, uncommitted } = facts
    let rule: 'worktree-inactive' | 'worktree-merged' | undefined
    let reason = ''
    const reasons: string[] = []
    if (inactiveOn) {
      const ageDays = Math.max(0, (now - await this.activityAt(record, workspace, head)) / DAY_MS)
      if (ageDays >= policy.worktrees.inactiveDays!) { rule = 'worktree-inactive'; reason = `Inactive for ${Math.floor(ageDays)} days` }
      else reasons.push(`Inactive for ${Math.floor(ageDays)} of ${policy.worktrees.inactiveDays} days`)
    }
    if (!rule && mergedOn) {
      if (beyondBase === 0 || !integrated) reasons.push('No commits to merge yet')
      else if (uncommitted) reasons.push(`Has uncommitted changes (${plural(uncommitted, 'file')})`)
      // A merged thread the person keeps coming back to would be retired, restored by the next status
      // refresh and retired again every hour. A worktree used in the last day (a message, an operation,
      // a commit or a restore) is left alone.
      else if (now - await this.activityAt(record, workspace, head) < DAY_MS) reasons.push('Used within the last day')
      else { rule = 'worktree-merged'; reason = 'Work is merged into the default branch' }
    }
    if (!rule) return { keep: reasons.join('; ') }
    const measurement = await this.measure(path, { mode: 'reclaim', budgetMs: MEASURE_BUDGET_MS })
    return { rule, reason, head, workspace, policyDigest: snapshot.digest, inactiveDays: policy.worktrees.inactiveDays, measurement }
  }

  /**
   * Take the thread lease, then the repository lease (the order `ThreadWorkspaceManager.restore` and
   * `GitOperationCoordinator` use), repeat the checks that can change, and only then prepare and
   * retire. Expected hold time is the re-check plus `prepare` and `retire`, plus up to two seconds
   * waiting for the repository lease. Removed means `retire` moved the folder into the trash; a later
   * run deletes it from there after a snapshot (`worktreeTrashItems`). A folder that cannot be moved
   * (files in use) is kept where it is.
   */
  private async retire(entry: Evaluation, verdict: Extract<Verdict, { rule: unknown }>): Promise<StorageCleanupItem> {
    const { record, label, projectId } = entry
    const { workspace, head, measurement } = verdict
    const base = { rule: verdict.rule, threadId: record.taskId, projectId, label }
    const kept = (reason: string): StorageCleanupItem => ({ ...base, bytes: 0, outcome: 'kept', reason })
    const failed = (reason: string): StorageCleanupItem => ({ ...base, bytes: 0, outcome: 'failed', reason })
    const taskLease = tryAcquireExecutionLease(record.location, { source: STORAGE_CLEANUP_LEASE_SOURCE })
    if (!taskLease) return kept('Thread is in use')
    try {
      const identity = await resolveRepositoryIdentityAsync(workspace.worktreePath, { requireMutationCapability: true })
      let repositoryLease
      try { repositoryLease = await acquireRepositoryLease(identity, { signal: AbortSignal.timeout(REPOSITORY_LEASE_WAIT_MS) }) }
      catch { return kept('Repository is busy') }
      try {
        if (this.deps.policy.digest() !== verdict.policyDigest) return kept('Settings changed since check')
        const busy = this.busyReason(record.taskId)
        if (busy) return kept('Thread became busy')
        const shared = this.deps.otherWork?.(workspace.worktreePath, record.taskId)
        if (shared) return kept(shared)
        const bound = readWorkspaceFile(record.location)
        if (!bound || bound.worktreePath !== workspace.worktreePath || bound.branch !== workspace.branch || bound.headSha !== workspace.headSha || bound.lifecycle !== workspace.lifecycle) return kept('Workspace changed since check')
        const placement = await this.placementProblem(workspace, record.taskId)
        if (placement) return kept(placement)
        if (await readOnlyGitAsync(workspace.worktreePath, ['rev-parse', 'HEAD']) !== head) return kept('Commit changed since check')
        // A manual run evaluates every worktree before it retires the first, so the thread may have been used since.
        if (verdict.rule === 'worktree-inactive' && verdict.inactiveDays !== null && (this.now() - await this.activityAt(record, bound, head)) / DAY_MS < verdict.inactiveDays) return kept('Thread was used since check')
        // The reads above wait: the policy is checked again. The thread cannot start work meanwhile, since cleanup holds its lease.
        if (this.deps.policy.digest() !== verdict.policyDigest) return kept('Settings changed since check')
        const retirement = new WorktreeRetirementService(this.deps.store, { taskLease, repositoryLease })
        await retirement.prepare({ taskId: record.taskId, worktreePath: workspace.worktreePath, branch: workspace.branch, sourcePath: join(record.location, 'workspace.json'), repositoryId: workspace.repositoryId, baseSha: workspace.baseSha, resultSha: head }, { keepIgnored: true })
        let inUse: string | undefined
        try { inUse = this.probeRemoval(workspace.worktreePath) } catch (error) { return failed((error as Error).message) }
        if (inUse) return kept(inUse)
        // Preparing and retiring wait, so the checks above that can change without those reads run once more right before
        // the move, with nothing awaited between them and its start: the outcome they give is the one they gave before.
        let stopped: StorageCleanupItem | undefined
        const stop = (item: StorageCleanupItem): never => { stopped = item; throw new Error(item.reason ?? 'Kept') }
        const beforeMove = (): void => {
          if (this.deps.policy.digest() !== verdict.policyDigest) stop(kept('Settings changed since check'))
          const busyNow = this.busyReason(record.taskId)
          if (busyNow) stop(kept('Thread became busy'))
          const sharedNow = this.deps.otherWork?.(workspace.worktreePath, record.taskId)
          if (sharedNow) stop(kept(sharedNow))
          const boundNow = readWorkspaceFile(record.location)
          if (!boundNow || boundNow.worktreePath !== workspace.worktreePath || boundNow.branch !== workspace.branch || boundNow.headSha !== workspace.headSha || boundNow.lifecycle !== workspace.lifecycle) stop(kept('Workspace changed since check'))
          let inUseNow: string | undefined
          try { inUseNow = this.probeRemoval(workspace.worktreePath) } catch (error) { stop(failed((error as Error).message)) }
          if (inUseNow) stop(kept(inUseNow))
        }
        // The folder moves into the trash in one step or not at all; a folder in use stays where it is.
        try { await retirement.retire(retirement.pathFor(record.taskId, workspace.worktreePath), { beforeMove }) }
        catch (error) { if (stopped) return stopped; throw error }
        try { atomicWriteJsonSync(cleanupMarkerPath(this.deps.store, record.taskId), { retiredAt: new Date(this.now()).toISOString(), rule: verdict.rule } satisfies CleanupMarker) }
        catch { /* The checkout is gone and restorable; only the status note is missing. */ }
        return { ...base, bytes: measurement.bytes, files: measurement.files, ...approximate(measurement), outcome: 'removed', reason: verdict.reason }
      } catch (error) {
        return kept((error as Error).message)
      } finally { repositoryLease.release() }
    } catch (error) {
      return kept((error as Error).message)
    } finally { releaseExecutionLeaseHandle(taskLease) }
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

  // ---- Trim ----

  /**
   * The worktrees a trim rule looks at: the worktree of every active thread record, subagents included, grouped by
   * folder. A project-folder thread works in the person's own folder, which is never trimmed. Records are read in a
   * fixed order, and `allowed` (a confirmed plan) keeps only the worktrees it named.
   */
  private async trimGroups(policy: StoragePolicy, allowed?: ReadonlySet<string>): Promise<TrimGroup[]> {
    const groups = new Map<string, TrimGroup>()
    let read = 0
    for (const record of [...this.deps.store.list()].sort((a, b) => a.taskId.localeCompare(b.taskId))) {
      if (record.state !== 'active') continue
      if (++read % 200 === 0) await yieldToLoop()
      let workspace: ThreadWorkspaceMetadata | undefined
      try { workspace = readWorkspaceFile(record.location) } catch { continue }
      if (!workspace || workspace.kind === 'project-folder') continue
      const key = process.platform === 'win32' ? resolve(workspace.worktreePath).toLowerCase() : resolve(workspace.worktreePath)
      const group = groups.get(key) ?? { path: workspace.worktreePath, members: [] }
      group.members.push({ record, workspace, days: record.parentTaskId ? policy.worktrees.subagentDays : policy.worktrees.trimDays })
      groups.set(key, group)
    }
    return [...groups.values()].filter((group) => !allowed || allowed.has(trimKey(group.members[0]!.record.taskId)))
  }

  /**
   * Whether a worktree is trimmed now, in a fixed order, cheap checks first. Every record that names it must have its
   * rule on and be unused for its number of days (`activityAt`), with nothing running and no other work in the folder.
   * A worktree on a drive that is not connected, gone, not ready, or outside Mousse's worktree folders is skipped
   * without a row; so is one used recently or with nothing to trim. Reads only.
   */
  private async evaluateTrim(group: TrimGroup, mounts: readonly string[] | undefined, now: number): Promise<TrimVerdict> {
    const path = group.path
    if (group.members.some((member) => member.days === null)) return { skip: true }
    if (await disconnectedWorktreeFolder(path)) return { skip: true }
    if (!await present(join(path, '.git'))) return { skip: true }
    for (const { record, workspace } of group.members) {
      if (workspace.lifecycle !== 'ready' || workspace.rebuilding) return { skip: true }
      if (await this.placementProblem(workspace, record.taskId)) return { skip: true }
    }
    const head = await readOnlyGitAsync(path, ['rev-parse', 'HEAD'])
    let ageDays = Infinity
    for (const member of group.members) {
      const age = Math.max(0, (now - await this.activityAt(member.record, member.workspace, head)) / DAY_MS)
      if (age < member.days!) return { skip: true }
      ageDays = Math.min(ageDays, age)
    }
    const check = await checkTrimFolders(path, mounts)
    if (!check.folders.length) return check.skipped.length ? { keep: check.skipped[0]!.reason } : { skip: true }
    const busy = this.trimBusy(group)
    if (busy) return { keep: busy }
    if (group.members.some(({ record }) => isExecutionLeaseHeld(record.location))) return { keep: 'Thread is in use' }
    return { trim: check.folders, ageDays, days: Math.max(...group.members.map((member) => member.days!)) }
  }

  /** Why a worktree is in use now: a record's thread (or its subagents) is busy, or other work is in the folder. */
  private trimBusy(group: TrimGroup): string | undefined {
    for (const { record } of group.members) {
      const busy = this.busyReason(record.taskId)
      if (busy) return busy
      const shared = this.deps.otherWork?.(group.path, record.taskId)
      if (shared) return shared
    }
    return undefined
  }

  private trimBase(group: TrimGroup): { rule: 'worktree-trim'; threadId: string; projectId?: string; label: string } {
    const taskId = group.members[0]!.record.taskId
    return { rule: 'worktree-trim', threadId: taskId, ...this.labelFor(taskId) }
  }

  private async planTrim(policy: StoragePolicy, now: number): Promise<PlannedCleanup[]> {
    if (!storagePolicyTrims(policy)) return []
    const mounts = await readMountPoints()
    const planned: PlannedCleanup[] = []
    for (const group of await this.trimGroups(policy)) {
      if (this.stopping) break
      const base = this.trimBase(group)
      let verdict: TrimVerdict
      try { verdict = await this.evaluateTrim(group, mounts, now) } catch (error) { verdict = { keep: (error as Error).message } }
      if ('keep' in verdict) planned.push({ ...base, action: 'keep', reason: verdict.keep, bytes: 0 })
      else if ('trim' in verdict) {
        const measured = await measureTrimFolders(group.path, verdict.trim, MEASURE_BUDGET_MS, this.measure)
        planned.push({ ...base, key: trimKey(base.threadId), action: 'remove', reason: trimReason(verdict.ageDays, verdict.trim.map(({ folder }) => folder)), bytes: measured.bytes, ...approximate(measured) })
      }
      await yieldToLoop()
    }
    return planned
  }

  /**
   * Trims every worktree the trim rules make due: what a stopped run left renamed aside goes first, then each due worktree
   * in turn (`trim`). A confirmed plan (`allowed`) trims only the worktrees it named.
   */
  private async trimPhase(snapshot: PolicySnapshot, now: number, allowed?: ReadonlySet<string>): Promise<StorageCleanupItem[]> {
    const journal = new TrimJournal(trimJournalPath(this.deps.store.root))
    await deleteTrimLeftovers(journal)
    const mounts = await readMountPoints()
    const items: StorageCleanupItem[] = []
    for (const group of await this.trimGroups(snapshot.policy, allowed)) {
      if (this.stopping) break
      let verdict: TrimVerdict
      try { verdict = await this.evaluateTrim(group, mounts, now) } catch (error) { verdict = { keep: (error as Error).message } }
      if ('keep' in verdict) items.push({ ...this.trimBase(group), bytes: 0, outcome: 'kept', reason: verdict.keep })
      else if ('trim' in verdict) items.push(await this.trim(group, verdict, mounts, journal, snapshot.digest))
      await yieldToLoop()
    }
    return items
  }

  /**
   * Takes the lease of every record that names the worktree, repeats the checks that can change, renames the folders
   * aside and lets the leases go: a turn waits only for the renames. The folders are then measured and deleted, and the
   * next turn in the worktree is told which went (`takeTrimNote`). A folder whose rename fails stays for the next run.
   */
  private async trim(group: TrimGroup, verdict: Extract<TrimVerdict, { trim: unknown }>, mounts: readonly string[] | undefined, journal: TrimJournal, policyDigest: string): Promise<StorageCleanupItem> {
    const base = this.trimBase(group)
    const kept = (reason: string): StorageCleanupItem => ({ ...base, bytes: 0, outcome: 'kept', reason })
    const leases: ThreadLeaseHandle[] = []
    let moved: Awaited<ReturnType<typeof moveTrimFoldersAside>>
    try {
      for (const { record } of group.members) {
        const lease = tryAcquireExecutionLease(record.location, { source: STORAGE_CLEANUP_LEASE_SOURCE })
        if (!lease) return kept('Thread is in use')
        leases.push(lease)
      }
      for (const { record, workspace, days } of group.members) {
        const bound = readWorkspaceFile(record.location)
        if (!bound || !samePath(bound.worktreePath, workspace.worktreePath) || bound.lifecycle !== 'ready' || bound.rebuilding) return kept('Workspace changed since check')
        // A manual run evaluates every worktree before it trims the first, so the thread may have been used since.
        const head = await readOnlyGitAsync(group.path, ['rev-parse', 'HEAD'])
        if ((this.now() - await this.activityAt(record, bound, head)) / DAY_MS < days!) return kept('Thread was used since check')
      }
      const busy = this.trimBusy(group)
      if (busy) return kept(busy)
      // Right before each rename: a policy saved during the run (the rule turned off, say) stops the renames still to come.
      const stillDue = (): string | undefined => this.deps.policy.digest() !== policyDigest ? 'Settings changed since check' : this.trimBusy(group)
      moved = await moveTrimFoldersAside(group.path, verdict.trim, journal, mounts, stillDue)
    } catch (error) {
      return kept((error as Error).message)
    } finally {
      for (const lease of leases) releaseExecutionLeaseHandle(lease)
    }
    // Out of the worktree now, whether or not the delete below finishes: the next turn is told about every one.
    const gone = [...moved.links, ...moved.moved.map(({ folder }) => folder)]
    if (!gone.length) return kept(moved.skipped[0]?.reason ?? 'Nothing was trimmed')
    for (const { record } of group.members) {
      try { writeTrimNote(this.deps.store.root, record.taskId, { trimmedAt: new Date(this.now()).toISOString(), days: verdict.days, folders: gone }) }
      catch { /* The folders are gone; only the note to the next turn is missing. */ }
    }
    let bytes = 0, files = 0
    const measuredAll = { estimated: false, partial: false }
    const failed: string[] = []
    const deadline = this.now() + MEASURE_BUDGET_MS
    for (const { folder, aside } of moved.moved) {
      const measured = await this.measure(aside, { mode: 'reclaim', budgetMs: Math.max(1, deadline - this.now()) })
      try { await deleteAside(aside, journal) }
      catch (error) { failed.push(`${folder}: ${(error as Error).message}`); continue }
      bytes += measured.bytes; files += measured.files
      measuredAll.estimated ||= measured.estimated; measuredAll.partial ||= measured.partial
    }
    if (failed.length) return { ...base, bytes: 0, outcome: 'failed', reason: `Moved out of the worktree but not deleted yet; the next run deletes it (${failed[0]})` }
    return { ...base, bytes, files, ...approximate(measuredAll), outcome: 'removed', reason: trimReason(verdict.ageDays, gone) }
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

  /**
   * Real paths of worktrees directly named by non-purged threads' valid `workspace.json` records in this profile.
   * Any directory overlapping one of these is guaranteed to be claimed by `getExternalResourceClaims` (or to fail
   * ownership proof, which reports nothing), so when every directory in `worktreeContainers` is already covered here
   * the orphan scan skips the installation-wide inventory and Git verification pass.
   */
  private async knownWorkspaceWorktrees(): Promise<string[]> {
    const raw = new Set<string>()
    for (const record of this.deps.store.list()) {
      if (record.state === 'purged') continue
      const path = join(record.location, 'workspace.json')
      try {
        const stat = lstatSync(path)
        if (!relative(this.deps.store.profileHome, path).startsWith('..')) assertLifecyclePath(this.deps.store.profileHome, path)
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 32 * 1024 * 1024) continue
        const value = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
        if (value?.schemaVersion === 1 && value.threadId === record.taskId && typeof value.worktreePath === 'string' && isAbsolute(value.worktreePath)) {
          raw.add(value.worktreePath)
        }
      } catch {
        // Missing, unreadable or malformed: leave unclaimed so the full ownership check judges it.
      }
    }
    return Promise.all([...raw].map((path) => canonicalPathAsync(path)))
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
    const knownClaimed = await this.knownWorkspaceWorktrees()
    const unclaimed: typeof candidates = []
    for (const candidate of candidates) {
      if (this.stopping) return items
      if (knownClaimed.some((claimed) => pathsOverlap(claimed, candidate.real))) continue
      if (!await hasAnyFile(candidate.directory)) continue // An empty leftover folder holds nothing.
      unclaimed.push(candidate)
    }
    if (!unclaimed.length) return items
    const claims = await getExternalResourceClaims(this.deps.store, new Set())
    for (const { folder, repository, kind, name, directory, real } of unclaimed) {
      if (this.stopping) return items
      if (claims.some((claim) => claimOverlapsPath(claim, real))) continue
      const measurement = await this.measure(directory, { mode: 'reclaim', budgetMs: MEASURE_BUDGET_MS })
      if (!measurement.files) continue // An empty leftover folder holds nothing.
      // A thread whose checkout can't be verified may still use a folder of its repository: not called unused, and says why.
      // The repository is the one the folder's checkouts point at now, as well as the one its place is named after.
      let children: string[] = []
      try { children = readdirSync(directory).slice(0, 32) } catch { /* Judged by the folder itself. */ }
      const checkouts = [directory, ...children.map((child) => join(directory, child))]
      const actual = await Promise.all([...new Set((await Promise.all(checkouts.map((checkout) => gitCommonDirAsync(checkout)))).filter((commonDir): commonDir is string => Boolean(commonDir)))].map((commonDir) => repositoryTargetAsync(commonDir)))
      const unverified = unverifiedOwnerOver(claims, { repositoryIds: [repository, ...actual.flatMap((target) => target.repositoryIds)], registeredWorktrees: actual.flatMap((target) => target.registeredWorktrees), path: real })
      items.push({ rule: 'worktree-orphan', label: `${kind === 'folder' ? basename(folder) : kind}/${name}`, bytes: measurement.bytes, files: measurement.files, ...approximate(measurement), outcome: 'kept', reason: unverified ? `${unverified.reason} It may still use this worktree.` : 'No thread uses this worktree' })
    }
    return items
  }
}
