import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { access, lstat, stat, statfs } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { TaskLifecycleRecord } from '../../shared/resourceLifecycle'
import { storagePolicyHasRule, STORAGE_POLICY_DEFAULTS, type StorageCleanupItem, type StorageCleanupReport, type StoragePolicy, type StorageWorktreeAction, type StorageWorktreeList, type StorageWorktreeRow } from '../../shared/storage'
import type { Thread } from '../../shared/types'
import type { ThreadWorkspaceMetadata } from '../../shared/workspace'
import { expireTrashedSnapshotRefs, trashRemovedProjectStores } from '../actions/SnapshotRefReleaseService'
import { inBackgroundGitLane } from '../git/gitSpawn'
import { acquireRepositoryLease } from '../git/RepositoryLease'
import { resolveRepositoryIdentityAsync } from '../git/RepositoryIdentity'
import { releaseExecutionLeaseHandle, STORAGE_CLEANUP_LEASE_SOURCE, tryAcquireExecutionLease } from '../queue/ThreadExecutionLease'
import { expireSnapshotTrash } from '../workspace/SnapshotWorkspace'
import { checkTrimFolders, deleteAside, deleteTrimLeftovers, moveTrimFoldersAside, readMountPoints, TrimJournal, trimJournalPath, writeTrimNote, type TrimCheck, type TrimFolder, type TrimNote } from '../worktree/dependencyTrim'
import { readOutsideUse, type OutsideUse } from '../worktree/outsideUse'
import { deleteFolder, dropThreadRefs, folderFacts, forgetTarget, overLimitFolders, removeTarget, unclaimedFolders, type UnclaimedFolder } from '../worktree/storagePage'
import { lookAtWorktree } from '../worktree/worktreeActivity'
import { addWorktree, worktreeCheckoutPlan } from '../worktree/worktreeCheckout'
import { disconnectedWorktreeFolder, worktreeRegistrationOf } from '../worktree/worktreeLayout'
import type { WorktreeList, WorktreeRecord } from '../worktree/WorktreeList'
import { bringBackSavedAsync, dropSave, finishSweepsAsync, LOCKED_REASON, saveProblemAsync, sweepWorktreeAsync, worktreeLockedAsync } from '../worktree/worktreeSave'
import { measureTree, skipKey, type LinkedFile } from './diskMeasure'
import type { ResourceLifecycleStore } from './ResourceLifecycleStore'
import { linkedSets, sharedCaches } from './sharedCaches'
import { StorageFacts, type FolderFacts } from './StorageFacts'
import type { PolicySnapshot, StoragePolicyStore } from './StoragePolicyStore'
import { CacheTotal, dueForRemoval, lastUse, letBe, planCleanup, plural, SETTLE_MS, trimmable, type PlanEntry, type WorktreeDecision, type WorktreeFacts } from './storagePlan'
import { mayDeleteInAsync } from './verifiedDelete'

const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS
const FIRST_RUN_DELAY_MS = 5 * 60_000
const RUN_INTERVAL_MS = HOUR_MS
const POLICY_CHANGE_DELAY_MS = 60_000
const REPOSITORY_LEASE_WAIT_MS = 2_000
const MEASURE_BUDGET_MS = 20_000
/** A worktree is measured again once it was used and left alone for an hour, or after this long while it is in use. */
const MEASURE_AGAIN_IN_USE_MS = 6 * HOUR_MS
const MEASURE_AGAIN_MS = DAY_MS
/**
 * How many worktrees one scheduled run saves and removes, the longest unused first. The rest wait for the next hour, so a
 * change of the rules, or of what counts as use, never clears a computer in one go.
 */
const SCHEDULED_REMOVALS = 10
/** A confirmed Remove or Forget whose target is not what the page showed. */
const CHANGED_SINCE_LISTED = 'Changed since the list was shown; check again'
/** How often free space is read for the low disk rule, besides every cleanup run. */
const LOW_DISK_CHECK_MS = 10 * 60_000
/** A drive that stays low with nothing left to trim is let be for this long. */
const LOW_DISK_QUIET_MS = HOUR_MS
/** Two trims in a row that give back less than this part of what they should mean something else holds the space. */
const LOW_DISK_YIELD = 0.25
const GB = 1024 ** 3
/** How long after a delete answers its worktrees are saved and deleted (`sweepDeletedSoon`). */
const DELETED_SWEEP_AFTER_MS = 500
const ENDED_THREAD = 'Its thread was deleted'
const ENDED_DISPATCH = 'Its dispatch ended'
/** No failure to remember: the next look sees what it holds now. */
const USED_SINCE = 'It was used since it was checked'

/** Whether `path` is there, as `existsSync` answers; read without blocking. */
const present = (path: string): Promise<boolean> => access(path).then(() => true, () => false)
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)
const samePath = (a: string, b: string): boolean => process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b)
const yieldToLoop = (): Promise<void> => new Promise<void>((resolveYield) => setImmediate(resolveYield))

export interface StorageCleanupDeps {
  store: ResourceLifecycleStore
  threads: { getThread(threadId: string): Pick<Thread, 'id' | 'name' | 'projectId' | 'createdAt'> | undefined }
  policy: StoragePolicyStore
  installationHome: string
  now?: () => number
  /**
   * The installation's worktree list (`WorktreeList`): the rules act on this profile's records on it, and ask it whether
   * any profile uses a worktree (`WorktreeList.inUse`). Without it, no rule does anything.
   */
  worktreeList?: WorktreeList
  /** Told after every run with its report, so disk usage can be measured again when a run freed space. */
  onRunComplete?: (report: StorageCleanupReport) => void
  /** Stops disk measurement until the returned function is called. Held while folders are renamed and deleted. */
  quiesceDisk?: () => Promise<() => void>
  /** Test seam: the bytes free for this process on the drive holding `path`, or undefined when unreadable. Defaults to `statfs`. */
  freeSpace?: (path: string) => Promise<number | undefined>
  /** Test seam; defaults to `measureTree`. */
  measure?: typeof measureTree
  /** Test seam; defaults to `readOutsideUse`. */
  outsideUse?: () => Promise<OutsideUse>
  /** The folder names the worktree's project adds to the ones trimmed (Settings → Storage → Extra folders to trim). */
  extraTrimFolders?(record: WorktreeRecord): readonly string[]
  /** Deletes the spare worktrees that are over a limit (`tidySpares`), before any rule trims or removes a worktree. */
  tidySpares?(): Promise<void>
  /** Told when an action on the Storage page freed space, so disk usage is measured again. */
  onSpaceChanged?(): void
}

/** What a trim moved out of a worktree and deleted, and what it could not. */
interface TrimmedFolders { gone: string[]; skipped: string[]; bytes: number; approximate: boolean; failed?: string }
/** Why folders are trimmed, as the thread's next turn is told (`TrimNote`). */
type TrimWhy = Pick<TrimNote, 'days' | 'lowDiskGb' | 'cacheGb'>

/** With the settings unreadable no rule is on; what deleted threads left still goes. */
const NO_RULES: StoragePolicy = { ...STORAGE_POLICY_DEFAULTS, worktrees: { removeDays: null, subagentDays: null, cacheGb: null, lowDiskFreeGb: null } }

/** When an install or a build last changed one of these `folders` of a worktree, which nothing Git lists tells. */
async function builtAt(root: string, folders: readonly string[]): Promise<number> {
  return Math.max(0, ...await Promise.all(folders.map((folder) => lstat(join(root, folder)).then(({ mtimeMs }) => mtimeMs, () => 0))))
}

function readWorkspaceFile(location: string): ThreadWorkspaceMetadata | undefined {
  const path = join(location, 'workspace.json')
  if (!existsSync(path)) return undefined
  const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<ThreadWorkspaceMetadata>
  if (typeof value.worktreePath !== 'string' || typeof value.branch !== 'string' || typeof value.repositoryId !== 'string' || typeof value.headSha !== 'string' || !isAbsolute(value.worktreePath)) throw new Error('Workspace record is invalid')
  return value as ThreadWorkspaceMetadata
}

/** What the page says when a Trim found nothing to trim: no failure, and why when a folder was passed over. */
function nothingToTrim(skipped: ReadonlyArray<{ reason: string }>): string {
  return skipped.length ? `Nothing to trim: ${skipped[0]!.reason}.` : 'Nothing to trim.'
}

function namedFolders(folders: readonly string[]): string {
  return `${folders.slice(0, 3).join(', ')}${folders.length > 3 ? ` and ${folders.length - 3} more` : ''}`
}

/**
 * The service's storage cleanup. A run looks at every worktree once and keeps what it finds (`StorageFacts`), decides from
 * that what is due (`planCleanup`), then saves and removes, and trims. Before a folder is touched, its thread's lease is
 * held and the checks are repeated: the same files as the look saw, and nothing in Mousse or outside it uses the folder.
 * The Storage page shows the same decisions from what the last run kept, and looks at nothing itself.
 *
 * Deleted threads' and ended dispatch jobs' worktrees are saved and deleted whatever rules are on. A saved worktree comes
 * back on use (`worktreeSave.ts`).
 */
export class StorageCleanupService {
  private current?: Promise<StorageCleanupReport>
  private currentTrigger?: StorageCleanupReport['trigger']
  /** A manual run waiting for the scheduled run in progress to finish. */
  private queuedManual?: Promise<StorageCleanupReport>
  private firstRun?: ReturnType<typeof setTimeout>
  private interval?: ReturnType<typeof setInterval>
  private afterPolicyChange?: ReturnType<typeof setTimeout>
  private lowDiskTimer?: ReturnType<typeof setInterval>
  private stopping = false
  private now: () => number
  private readonly measure: typeof measureTree
  private readonly freeSpace: (path: string) => Promise<number | undefined>
  private readonly facts: StorageFacts
  private readonly journal: TrimJournal
  /** The last change on disk asked for, which the next one waits for ({@link onDisk}). */
  private diskTurn: Promise<unknown> = Promise.resolve()
  /** Drives found low with nothing left to trim, or where trimming gives nothing back, until when they are let be. */
  private readonly lowDiskQuiet = new Map<number, number>()
  /** The save and delete of deleted threads' worktrees a delete asked for (`sweepDeletedSoon`), waiting or running. */
  private deletedSweep?: { timer?: ReturnType<typeof setTimeout>; running?: Promise<void>; again?: boolean }

  constructor(private readonly deps: StorageCleanupDeps) {
    this.now = deps.now ?? Date.now
    this.measure = deps.measure ?? measureTree
    this.freeSpace = deps.freeSpace ?? (async (path) => {
      try { const info = await statfs(path); return Number(info.bavail) * Number(info.bsize) } catch { return undefined }
    })
    this.facts = new StorageFacts(deps.store.root)
    this.journal = new TrimJournal(trimJournalPath(deps.store.root))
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
        const startedMs = this.now()
        const items = await inBackgroundGitLane(() => this.sweepEnded())
        if (items.some((item) => item.outcome === 'removed')) this.tell(this.report('schedule', startedMs, items))
      })().catch((error: unknown) => {
        console.warn('a deleted thread\'s worktrees could not be saved and deleted now; the next storage cleanup tries again', { error: messageOf(error) })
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

  /**
   * One run at a time: a request during a run gets that run's report. The exception is a manual run ("Clean up now")
   * asked for during a scheduled one: the manual request follows it and gets its own run. Repeated manual requests share
   * that one queued run.
   */
  run(trigger: StorageCleanupReport['trigger']): Promise<StorageCleanupReport> {
    if (!this.current) return this.begin(trigger, () => this.execute(trigger))
    if (trigger === 'manual' && this.currentTrigger === 'schedule') {
      this.queuedManual ??= this.current.catch(() => undefined).then(() => this.begin('manual', () => this.execute('manual'))).finally(() => { this.queuedManual = undefined })
      return this.queuedManual
    }
    return this.current
  }

  private begin(trigger: StorageCleanupReport['trigger'], work: () => Promise<StorageCleanupItem[]>): Promise<StorageCleanupReport> {
    const startedMs = this.now()
    this.currentTrigger = trigger
    const run: Promise<StorageCleanupReport> = work().then((items) => {
      const report = this.report(trigger, startedMs, items)
      this.tell(report)
      return report
    }).finally(() => { if (this.current === run) { this.current = undefined; this.currentTrigger = undefined } })
    this.current = run
    return run
  }

  private report(trigger: StorageCleanupReport['trigger'], startedMs: number, items: StorageCleanupItem[]): StorageCleanupReport {
    const count = (outcome: StorageCleanupItem['outcome']): number => items.filter((item) => item.outcome === outcome).length
    return {
      startedAt: new Date(startedMs).toISOString(),
      completedAt: new Date(this.now()).toISOString(),
      trigger,
      bytesRecovered: items.reduce((sum, item) => sum + (item.outcome === 'removed' ? item.bytes : 0), 0),
      counts: { removed: count('removed'), kept: count('kept'), failed: count('failed') },
      items
    }
  }

  private tell(report: StorageCleanupReport): void {
    try { this.deps.onRunComplete?.(report) } catch { /* A listener never changes what the run reports. */ }
  }

  /**
   * One change on disk at a time, a run's or a row's action, with disk measurement stopped: the handles it holds make a
   * worktree look in use to a rename. A run takes a turn per worktree, so an action never waits for the whole run.
   */
  private async onDisk<T>(work: () => Promise<T>): Promise<T> {
    const before = this.diskTurn
    let done!: () => void
    this.diskTurn = new Promise<void>((resolve) => { done = resolve })
    await before
    let resume: (() => void) | undefined
    try {
      resume = await this.deps.quiesceDisk?.()
      return await work()
    } finally { resume?.(); done() }
  }

  private async execute(trigger: StorageCleanupReport['trigger']): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    const part = async (rule: StorageCleanupItem['rule'], label: string, work: () => Promise<StorageCleanupItem[]>): Promise<void> => {
      if (this.stopping) return
      try { items.push(...await work()) }
      catch (error) { items.push({ rule, label, bytes: 0, outcome: 'failed', reason: messageOf(error) }) }
    }
    await this.deps.tidySpares?.()
    await this.facts.ready()
    if (trigger === 'manual') this.facts.tryAll()
    // One snapshot for the whole run: the rules, and the digest compared under the leases, come from the same read.
    let snapshot: PolicySnapshot | undefined
    try { snapshot = this.deps.policy.snapshot() }
    catch (error) { items.push({ rule: 'worktree-unused', label: 'Storage settings', bytes: 0, outcome: 'failed', reason: `Storage policy could not be read: ${messageOf(error)}` }) }
    // What a stop or a file in use cut short is finished whatever rules are on: its save, or its journal, already holds it.
    await part('worktree-unused', 'Worktrees', () => this.finishCutShortSweeps())
    await part('worktree-trim', 'Rebuildable folders', async () => { if (this.journal.list().length) await this.onDisk(() => deleteTrimLeftovers(this.journal)); return [] })
    await part('trash', 'Snapshot stores in the trash', () => this.snapshotTrashItems(this.now()))
    const policy = snapshot?.policy ?? NO_RULES
    await part('worktree-unused', 'Worktrees', async () => { await this.lookAtAll(policy); return [] })
    await part('worktree-unused', 'Worktrees', () => this.removeDue(trigger, policy, snapshot?.digest))
    if (snapshot && storagePolicyHasRule(policy)) {
      const { digest } = snapshot
      await part('worktree-trim', 'Rebuildable folders', () => this.trimDue(policy, digest))
      await part('worktree-trim', 'Low disk space', () => this.lowDiskPhase(policy, digest))
    }
    await this.facts.save()
    return items
  }

  private failed(record: WorktreeRecord, rule: StorageCleanupItem['rule'], reason: string): StorageCleanupItem {
    return { rule, ...this.named(record), bytes: 0, outcome: 'kept', reason }
  }

  /** Keeps what came of a worktree that was due: what it freed, or why it could not go. */
  private keepOutcome(record: WorktreeRecord, item: StorageCleanupItem): StorageCleanupItem {
    const facts = this.facts.get(record.id)
    if (item.outcome === 'removed') {
      this.facts.addFreed(item.rule === 'worktree-trim' ? 'trimmed' : 'removed', item.bytes, this.now())
      if (facts) this.facts.set(record.id, { ...facts, refused: undefined })
    } else if (facts && item.reason !== USED_SINCE) this.facts.set(record.id, { ...facts, refused: { at: this.now(), reason: item.reason } })
    return item
  }

  /** Saves and removes what is due, the longest unused first: everything when a person asks, a few per run on the schedule. */
  private async removeDue(trigger: StorageCleanupReport['trigger'], policy: StoragePolicy, digest: string | undefined): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    const now = this.now()
    let left = trigger === 'manual' ? Infinity : SCHEDULED_REMOVALS
    for (const entry of planCleanup(await this.entries(), policy, now)) {
      if (this.stopping) break
      if (entry.decision.act !== 'remove') {
        if (entry.decision.held) items.push(this.failed(entry.record, this.ruleOf(entry), entry.decision.reason))
        continue
      }
      if (!entry.ended) {
        if (left <= 0 || trigger === 'schedule' && (now - entry.facts!.contentAt < SETTLE_MS || letBe(entry.facts, now))) continue
        left -= 1
      }
      items.push(this.keepOutcome(entry.record, await this.onDisk(() => this.sweep(entry, digest))))
      await yieldToLoop()
    }
    return items
  }

  /**
   * Trims what the limit makes due, now that what could be removed is gone. Decided again after each: another goes for one
   * that could not, and for a removal that waits or was refused.
   */
  private async trimDue(policy: StoragePolicy, digest: string): Promise<StorageCleanupItem[]> {
    const items: StorageCleanupItem[] = []
    const tried = new Set<string>()
    const trimming = { began: false }
    while (!this.stopping) {
      const entries = (await this.entries()).map((entry) => tried.has(entry.record.id) ? { ...entry, busy: entry.busy ?? 'Tried in this run' } : entry)
      const entry = planCleanup(entries, policy, this.now(), trimming).find(({ decision }) => decision.act === 'trim')
      if (!entry) break
      tried.add(entry.record.id)
      trimming.began ||= !entry.decision.held
      const why = entry.decision.held ? { days: this.unusedDays(entry) } : { days: 0, cacheGb: policy.worktrees.cacheGb! }
      items.push(this.keepOutcome(entry.record, await this.onDisk(() => this.trim(entry, why, digest))))
      await yieldToLoop()
    }
    return items
  }

  private unusedDays(entry: PlanEntry): number {
    return Math.max(0, Math.floor((this.now() - lastUse(entry)) / DAY_MS))
  }

  // ---- What each worktree is, and whether it is in use ----

  /**
   * The owner thread's lifecycle record while it is active: its folder is where its lease is taken. A deleted thread's
   * worktree and a dispatch job's have none.
   */
  private ownerTask(record: WorktreeRecord): TaskLifecycleRecord | undefined {
    if (record.owner.kind === 'deleted-thread' || record.owner.kind === 'dispatch') return undefined
    const task = this.deps.store.get(record.owner.threadId)
    return task?.state === 'active' ? task : undefined
  }

  /**
   * Why this profile's worktree is saved and deleted at once, whatever the settings, or undefined: a deleted thread's
   * (`deleted-thread`); a thread's, subagent's or workflow agent's whose thread is deleted or being deleted, as when a
   * stop came between the delete and its hand-over; or an ended dispatch job's (`WorktreeList.endDispatch`).
   */
  private endedReason(record: WorktreeRecord): string | undefined {
    if (record.owner.kind === 'dispatch') return record.owner.endedAt !== undefined ? ENDED_DISPATCH : undefined
    if (record.owner.kind === 'deleted-thread') return ENDED_THREAD
    if (record.owner.kind === 'folder') return undefined
    const state = this.deps.store.get(record.owner.threadId)?.state
    return state === 'deleting' || state === 'purged' ? ENDED_THREAD : undefined
  }

  /**
   * The owner thread's lease, held while its worktree changes, or why it cannot be had. What a deleted thread, a dispatch
   * job or a removed folder left has none to take: nothing of it runs any more.
   */
  private leaseOf(record: WorktreeRecord): { release: () => void } | { busy: string } {
    if (record.owner.kind === 'dispatch' || record.owner.kind === 'folder' || this.endedReason(record)) return { release: () => undefined }
    const task = this.ownerTask(record)
    if (!task) return { busy: 'Its thread is being moved or deleted' }
    const lease = tryAcquireExecutionLease(task.location, { source: STORAGE_CLEANUP_LEASE_SOURCE })
    return lease ? { release: () => releaseExecutionLeaseHandle(lease) } : { busy: 'Thread is in use' }
  }

  private ruleOf(entry: Pick<PlanEntry, 'ended'>): 'worktree-deleted' | 'worktree-unused' {
    return entry.ended === ENDED_THREAD ? 'worktree-deleted' : 'worktree-unused'
  }

  /** This profile's worktrees that have a folder, as the decisions take them. */
  private async entries(): Promise<PlanEntry[]> {
    return (await this.mine()).filter(({ state }) => state.kind === 'live' || state.kind === 'trimmed').map((record) => {
      const facts = this.facts.get(record.id)
      let busy: string | undefined, ended: string | undefined
      // One thread whose records cannot be read keeps its own worktree, and nobody else's.
      try { ended = this.endedReason(record); busy = this.deps.worktreeList!.inUse(record) } catch (error) { busy = messageOf(error) }
      return { record, ...(facts ? { facts } : {}), ...(busy ? { busy } : {}), ...(ended ? { ended } : {}) }
    })
  }

  private async mine(): Promise<WorktreeRecord[]> {
    return (await this.deps.worktreeList?.list() ?? []).filter((record) => record.owner.profileId === this.deps.store.profileId)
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

  /** A record's owner by name: the thread's, a dispatch job, or the deleted thread's or folder's as it was then. */
  private named(record: WorktreeRecord): { label: string; threadId?: string; projectId?: string } {
    if (record.owner.kind === 'dispatch') return { label: `Dispatch ${record.owner.jobId}` }
    if (record.owner.kind === 'folder') return { label: record.owner.name || basename(record.path) }
    if (record.owner.kind === 'deleted-thread') return { threadId: record.owner.threadId, label: record.owner.name || basename(record.path) }
    return { threadId: record.owner.threadId, ...this.labelFor(record.owner.threadId) }
  }

  /** A project's own folder names to trim, for the record's thread (none when it cannot be told). */
  private extraTrimFolders(record: WorktreeRecord): readonly string[] {
    try { return this.deps.extraTrimFolders?.(record) ?? [] } catch { return [] }
  }

  // ---- Looking ----

  /**
   * Looks at every worktree of this profile, and at the folders in the worktree folders Mousse did not make, and keeps
   * what it finds. Reads only, but for a record whose folder is gone, which becomes lost.
   */
  private async lookAtAll(policy: StoragePolicy): Promise<void> {
    const list = this.deps.worktreeList
    if (!list) return
    const mounts = await readMountPoints()
    const ids = new Set<string>()
    for (const listed of await this.mine()) {
      if (this.stopping) return
      ids.add(listed.id)
      const record = await list.observe(listed.id).catch(() => listed)
      if (record) await this.lookAt(record, policy, mounts)
      await yieldToLoop()
    }
    const folders: FolderFacts[] = []
    for (const folder of await unclaimedFolders(this.deps.installationHome, (await list.list()).map(({ path }) => path))) {
      if (this.stopping) return
      try { folders.push(await this.lookAtFolder(folder, mounts)) } catch { /* Gone or changed while it was looked at: the next run lists it. */ }
      await yieldToLoop()
    }
    this.facts.setFolders(folders)
    this.facts.checked(ids, this.now())
    await this.findShared()
    await this.facts.save()
  }

  /** Finds again which files of the rebuildable folders only these worktrees hold, several of them each (`sharedCaches`). */
  private async findShared(): Promise<void> {
    const linked = (await this.entries()).flatMap(({ record, facts }) => facts?.cache?.linked?.length ? [{ record, facts, root: record.path, linked: facts.cache.linked }] : [])
    for (const [index, shared] of (await sharedCaches(linked)).entries()) {
      const { record, facts } = linked[index]!
      this.facts.set(record.id, { ...facts, cache: { ...facts.cache!, shared } })
    }
  }

  private async lookAt(record: WorktreeRecord, policy: StoragePolicy, mounts: readonly string[] | undefined): Promise<void> {
    if (record.state.kind !== 'live' && record.state.kind !== 'trimmed') return
    const now = this.now()
    const before = this.facts.get(record.id) ?? { lookedAt: now, usedAt: 0, content: '', contentAt: now }
    let found: WorktreeFacts
    try { found = await this.look(record, before, policy, mounts, now) }
    catch (error) { found = { ...before, lookedAt: now, kept: `Could not be checked: ${messageOf(error).split('\n')[0]}` } }
    this.facts.set(record.id, found)
  }

  /**
   * Why cleanup may not touch the worktree, whatever its age, or undefined: it is on a drive that is not there, Git does
   * not register it for its repository, its thread's own record does not name it as its ready workspace, or it is locked.
   */
  private async outOfBounds(record: WorktreeRecord, ended: boolean): Promise<string | undefined> {
    if (await disconnectedWorktreeFolder(record.path)) return 'Its drive is not connected'
    if (!await present(join(record.path, '.git'))) return 'Its folder is not a Git worktree any more'
    const registration = await worktreeRegistrationOf(record.path)
    if ('problem' in registration) return registration.problem
    if (registration.repositoryId !== record.repositoryId) return 'It belongs to another repository now'
    if (!ended) {
      const task = this.ownerTask(record)
      if (!task) return 'Its thread is being moved or deleted'
      if (record.owner.kind === 'thread' || record.owner.kind === 'subagent') {
        let workspace: ThreadWorkspaceMetadata | undefined
        try { workspace = readWorkspaceFile(task.location) } catch { /* Said below. */ }
        if (!workspace) return "Its thread's workspace record cannot be read"
        if (!samePath(workspace.worktreePath, record.path)) return 'Its thread works in another folder now'
        if (workspace.lifecycle !== 'ready' || workspace.rebuilding || workspace.prepared) return 'It is being set up'
      }
    }
    return await worktreeLockedAsync(record.path) ? LOCKED_REASON : undefined
  }

  private async look(record: WorktreeRecord, before: WorktreeFacts, policy: StoragePolicy, mounts: readonly string[] | undefined, now: number): Promise<WorktreeFacts> {
    const ended = this.endedReason(record)
    const facts: WorktreeFacts = { ...before, lookedAt: now, kept: undefined, cannotSave: undefined, leaveOut: undefined }
    // A running dispatch job's worktree is its own, and one brought back from a removed folder is the person's.
    if (record.owner.kind === 'dispatch' && !ended || record.owner.kind === 'folder') return this.measured(record, facts, [], async () => [], now)
    facts.kept = await this.outOfBounds(record, Boolean(ended))
    if (facts.kept && facts.kept !== LOCKED_REASON) return facts
    const check = async (deep: boolean): Promise<string[]> => (await checkTrimFolders(record.path, mounts, this.extraTrimFolders(record), deep)).folders.map(({ folder }) => folder)
    const listed = await check(false)
    // No Git status runs in an ended one: it has no age to tell, and in a dispatch's no filter of the repository may run.
    if (!ended) {
      const seen = await lookAtWorktree(record.path, now)
      const used = [before.usedAt, seen.changedAt]
      if (seen.content !== before.content) {
        facts.content = seen.content
        facts.contentAt = now
        facts.refused = undefined
        // Changed since the last look, in a way no file or commit time tells: used by now at the latest.
        if (before.content && seen.changedAt <= before.lookedAt) used.push(now)
      }
      used.push(Math.min(now, await builtAt(record.path, [...listed, ...before.cache?.folders ?? []])))
      facts.usedAt = Math.max(...used)
    }
    const found = await this.measured(record, facts, listed, () => check(true), now)
    if (dueForRemoval({ record, facts, ...(ended ? { ended } : {}) }, policy, now)) {
      const { folders } = found.cache!
      found.cannotSave = await saveProblemAsync(record.path, folders)
      const leaveOut = found.cannotSave ? await overLimitFolders(record.path, folders).catch(() => undefined) : undefined
      if (leaveOut?.length) found.leaveOut = { folders: leaveOut, confirm: await removeTarget(record.path, leaveOut) }
    }
    return found
  }

  /**
   * The facts with what deleting the folder, and its rebuildable folders alone, frees. Those of them that may go (`check`
   * looks through every one that is `listed`) are found, and measured, again only when the worktree was used since.
   */
  private async measured(record: WorktreeRecord, facts: WorktreeFacts, listed: string[], check: () => Promise<string[]>, now: number): Promise<WorktreeFacts> {
    const age = now - (facts.measuredAt ?? -Infinity)
    const used = lastUse({ record, facts })
    const known = facts.cache?.listed
    const stands = known && listed.length === known.length && listed.every((folder) => known.includes(folder)) &&
      age < (used <= facts.measuredAt! ? MEASURE_AGAIN_MS : now - used < HOUR_MS ? MEASURE_AGAIN_IN_USE_MS : 0)
    if (stands) return facts
    const folders = await check()
    const paths = folders.map((folder) => join(record.path, folder))
    const cache = await this.sizeOf(paths)
    const rest = await this.sizeOf([record.path], paths)
    return { ...facts, bytes: rest.bytes, cache: { folders, bytes: cache.bytes, listed, linked: linkedSets(record.path, cache.linked) }, measuredAt: now, approximate: cache.approximate || rest.approximate ? true : undefined }
  }

  /** What deleting `paths`, all on one drive, frees, leaving out what is in `skip`; `linked`: their files with names elsewhere. */
  private async sizeOf(paths: readonly string[], skip: readonly string[] = []): Promise<{ bytes: number; approximate: boolean; linked: Map<number | bigint, LinkedFile> }> {
    const left = new Set(skip.map((path) => skipKey(path)))
    const total = { bytes: 0, approximate: false, linked: new Map<number | bigint, LinkedFile>() }
    const deadline = Date.now() + MEASURE_BUDGET_MS
    for (const path of paths) {
      const measured = await this.measure(path, { mode: 'reclaim', budgetMs: Math.max(1, deadline - Date.now()), skip: left, linked: total.linked })
      total.bytes += measured.bytes
      total.approximate ||= measured.estimated || measured.partial
    }
    return total
  }

  /** A folder Mousse did not make, as the page shows it, with what Remove deletes for good. */
  private async lookAtFolder(folder: UnclaimedFolder, mounts: readonly string[] | undefined): Promise<FolderFacts> {
    const now = this.now()
    const facts = await folderFacts(folder.path)
    const lastUsedAt = facts.lastChangeAt ? new Date(facts.lastChangeAt).toISOString() : undefined
    const before = this.facts.folders.find(({ path }) => samePath(path, folder.path))
    const stands = before && before.row.lastUsedAt === lastUsedAt && now - before.measuredAt < MEASURE_AGAIN_MS
    const size = stands ? { bytes: before.row.bytes ?? 0, approximate: Boolean(before.row.bytesApproximate) } : await this.sizeOf([folder.path])
    const overLimit = facts.worktree ? await overLimitFolders(folder.path).catch(() => undefined) : undefined
    // Trim is offered only where there is something to trim.
    const canTrim = (facts.worktree || facts.repository) && (await checkTrimFolders(folder.path, mounts, [], false).catch(() => undefined))?.folders.length
    const removeLoses = facts.worktree
      ? `Its files are saved first and come back with Restore${overLimit?.length ? `, except ${namedFolders(overLimit)} (ignored), deleted for good` : ''}. Its branch stays.`
      : facts.repository ? 'The folder and its own Git repository are deleted for good, with any commit that is only there.'
      : 'The folder and everything in it are deleted for good.'
    return {
      path: folder.path,
      measuredAt: stands ? before.measuredAt : now,
      row: {
        id: `folder:${folder.path}`, group: 'unclaimed', label: folder.label, bytes: size.bytes, ...(size.approximate ? { bytesApproximate: true } : {}),
        ...(lastUsedAt ? { lastUsedAt } : {}), ...(facts.branch !== undefined ? { branch: facts.branch } : {}), ...(facts.status ? { gitStatus: facts.status } : {}),
        reason: facts.worktree ? 'A Git worktree Mousse did not make' : facts.repository ? 'A Git repository Mousse did not make' : 'A folder Mousse did not make',
        actions: canTrim ? ['trim', 'remove'] : ['remove'], removeLoses, confirm: await removeTarget(folder.path, overLimit ?? [])
      }
    }
  }

  /** Looks again at the one row an action was about, so the list that follows shows it as it is now. */
  private async lookAgain(id: string): Promise<void> {
    const mounts = await readMountPoints()
    const list = this.deps.worktreeList
    if (id.startsWith('folder:')) {
      const others = this.facts.folders.filter(({ row }) => row.id !== id)
      const folder = (await unclaimedFolders(this.deps.installationHome, (await list?.list() ?? []).map(({ path }) => path))).find(({ path }) => `folder:${path}` === id)
      this.facts.setFolders(folder ? [...others, await this.lookAtFolder(folder, mounts)] : [...others])
    } else {
      const record = await list?.get(id)
      if (record) await this.lookAt(record, this.policyOrNone(), mounts)
      await this.findShared()
    }
    await this.facts.save()
  }

  private policyOrNone(): StoragePolicy {
    try { return this.deps.policy.policy() } catch { return NO_RULES }
  }

  // ---- Trimming, and saving then removing ----

  /**
   * Why a worktree that was due is not any more, asked again while its thread's lease is held: its record changed, it is
   * kept ready now, its files or commit are not the ones the look saw, or something in Mousse or outside uses it. A row's
   * action (`asked`) goes ahead on a worktree that was used since: the person chose it.
   */
  private async changedSince(entry: PlanEntry, asked: boolean): Promise<string | undefined> {
    const { record, facts, ended } = entry
    const current = await this.deps.worktreeList!.get(record.id)
    if (!current || current.state.kind !== record.state.kind || !samePath(current.path, record.path)) return 'Worktree changed since check'
    if (current.keepReady && !record.keepReady) return 'Kept ready'
    if (!asked && !ended && (current.lastUsedAt !== record.lastUsedAt || (await lookAtWorktree(current.path)).content !== facts?.content)) return USED_SINCE
    if (await worktreeLockedAsync(current.path)) return LOCKED_REASON
    return await this.usedOutside(current.path) ?? this.deps.worktreeList!.inUse(current)
  }

  /** Whether an install or a build ran since the look, which {@link changedSince} cannot tell. */
  private async builtSince({ record, facts, ended }: PlanEntry, { folders }: TrimCheck, asked: boolean): Promise<boolean> {
    return !asked && !ended && await builtAt(record.path, folders.map(({ folder }) => folder)) > (facts?.lookedAt ?? 0)
  }

  /** Why a program outside Mousse uses the folder at `path`, or undefined. */
  private async usedOutside(path: string): Promise<string | undefined> {
    return (await (this.deps.outsideUse ?? readOutsideUse)()).in(path)
  }

  /**
   * Trims one worktree: takes the owner thread's lease, repeats the checks, renames the folders aside and lets the lease
   * go, so a turn waits only for the renames. The folders are then measured and deleted, the record says trimmed, and the
   * next turn in the worktree is told which went (`takeTrimNote`). A folder whose rename fails stays for the next run.
   */
  private async trim(entry: PlanEntry, why: TrimWhy, digest: string | undefined, asked = false): Promise<StorageCleanupItem> {
    const { record } = entry
    const kept = (reason: string): StorageCleanupItem => this.failed(record, 'worktree-trim', reason)
    const lease = this.leaseOf(record)
    if ('busy' in lease) return kept(lease.busy)
    let moved: Awaited<ReturnType<typeof moveTrimFoldersAside>>
    try {
      const changed = await this.changedSince(entry, asked)
      if (changed) return kept(changed)
      const mounts = await readMountPoints()
      const check = await checkTrimFolders(record.path, mounts, this.extraTrimFolders(record))
      if (!check.folders.length) return kept(nothingToTrim(check.skipped).slice(0, -1))
      if (await this.builtSince(entry, check, asked)) return kept(USED_SINCE)
      moved = await this.moveAside(record, check.folders, why, mounts, this.stillDue(record, digest))
    } catch (error) {
      return kept(messageOf(error))
    } finally { lease.release() }
    const trimmed = await this.deleteMoved(record, moved)
    if (!trimmed.gone.length) return kept(trimmed.skipped[0] ?? 'Nothing was trimmed')
    if (trimmed.failed) return { ...kept(`Moved out of the worktree but not deleted yet; the next run deletes it (${trimmed.failed})`), outcome: 'failed' }
    const days = plural(why.days, 'day')
    const reason = why.lowDiskGb !== undefined ? `The drive had less than ${why.lowDiskGb} GB free` : why.cacheGb !== undefined ? `Rebuildable folders were over the ${why.cacheGb} GB limit` : `Unused for ${days}`
    return { ...kept(`${reason}: ${namedFolders(trimmed.gone)}`), bytes: trimmed.bytes, ...(trimmed.approximate ? { bytesApproximate: true } : {}), outcome: 'removed' }
  }

  /**
   * What stops the renames still to come, asked right before each with nothing awaited after it: a setting saved during
   * the run (the rule turned off, say), Keep ready set since, or something in Mousse using it.
   */
  private stillDue(record: WorktreeRecord, digest: string | undefined): () => string | undefined {
    return () => {
      if (digest !== undefined && this.deps.policy.digest() !== digest) return 'Settings changed since check'
      const latest = this.deps.worktreeList!.peek(record.id)
      if (!latest) return 'Worktree changed since check'
      if (latest.keepReady && !record.keepReady) return 'Kept ready'
      return this.deps.worktreeList!.inUse(latest)
    }
  }

  /**
   * Renames the folders aside (`moveTrimFoldersAside`), records the worktree as trimmed and tells its next turn which went.
   * The caller holds the owner thread's lease.
   */
  private async moveAside(record: WorktreeRecord, folders: readonly TrimFolder[], why: TrimWhy, mounts: readonly string[] | undefined, stillDue: () => string | undefined): ReturnType<typeof moveTrimFoldersAside> {
    const moved = await moveTrimFoldersAside(record.path, folders, this.journal, mounts, stillDue)
    // Out of the worktree now, whether or not the delete that follows finishes: the next turn is told about every one.
    const gone = [...moved.links, ...moved.moved.map(({ folder }) => folder)]
    if (!gone.length) return moved
    if (record.owner.kind === 'thread' || record.owner.kind === 'subagent') {
      try { writeTrimNote(this.deps.store.root, record.owner.threadId, { trimmedAt: new Date(this.now()).toISOString(), folders: gone, ...why }) }
      catch { /* The folders are gone; only the note to the next turn is missing. */ }
    }
    await this.deps.worktreeList!.changeState(record.id, ['live', 'trimmed'], { kind: 'trimmed', at: new Date(this.now()).toISOString() })
    return moved
  }

  /** Measures and deletes what {@link moveAside} moved. Nothing uses it any more, so no lease is needed. */
  private async deleteMoved(record: WorktreeRecord, moved: Awaited<ReturnType<typeof moveTrimFoldersAside>>): Promise<TrimmedFolders> {
    const result: TrimmedFolders = { gone: [...moved.links, ...moved.moved.map(({ folder }) => folder)], skipped: moved.skipped.map(({ reason }) => reason), bytes: 0, approximate: false }
    for (const { folder, aside } of moved.moved) {
      const measured = await this.sizeOf([aside])
      try { await deleteAside(aside, this.journal) }
      catch (error) { result.failed ??= `${folder}: ${messageOf(error)}`; continue }
      result.bytes += measured.bytes
      result.approximate ||= measured.approximate
    }
    const facts = this.facts.get(record.id)
    if (facts?.cache && result.gone.length) {
      const folders = facts.cache.folders.filter((folder) => !result.gone.includes(folder))
      this.facts.set(record.id, { ...facts, cache: folders.length ? { ...facts.cache, folders, bytes: Math.max(0, facts.cache.bytes - result.bytes) } : { folders, bytes: 0 } })
    }
    return result
  }

  /**
   * Saves and removes one worktree: takes the owner thread's lease, repeats the checks, trims the rebuildable folders,
   * then saves the worktree and deletes it against the save (`sweepWorktreeAsync`). A turn that wants the thread waits for
   * this and then brings the worktree back. One that cannot be saved stays where it is, trimmed, with the reason. A deleted
   * thread's or an ended dispatch job's has no lease to take: nothing of it runs any more.
   */
  private async sweep(entry: PlanEntry, digest: string | undefined, asked = false): Promise<StorageCleanupItem> {
    const { record, facts, ended } = entry
    const list = this.deps.worktreeList!
    const kept = (reason: string): StorageCleanupItem => this.failed(record, this.ruleOf(entry), reason)
    const lease = this.leaseOf(record)
    if ('busy' in lease) return kept(lease.busy)
    try {
      const changed = await this.changedSince(entry, asked)
      if (changed) return kept(changed)
      // What an ended thread or dispatch left is due whatever the settings say.
      const stillDue = this.stillDue(record, ended ? undefined : digest)
      const mounts = await readMountPoints()
      const check = await checkTrimFolders(record.path, mounts, this.extraTrimFolders(record))
      if (await this.builtSince(entry, check, asked)) return kept(USED_SINCE)
      // Rebuildable folders go first, so the delete frees space before the save writes anything.
      let trimmed: TrimmedFolders | undefined
      if (check.folders.length) {
        trimmed = await this.deleteMoved(record, await this.moveAside(record, check.folders, { days: this.unusedDays(entry) }, mounts, stillDue))
        if (trimmed.failed || trimmed.gone.length < check.folders.length) return kept(trimmed.failed ? `A rebuildable folder could not be deleted (${trimmed.failed})` : trimmed.skipped[0] ?? 'A rebuildable folder could not be trimmed')
      }
      const current = await list.get(record.id)
      if (!current) return kept('Worktree changed since check')
      // The trim and the save take a while: a program may work in the folder since.
      const swept = await sweepWorktreeAsync({ list, record: current, now: this.now, stillDue, afterSave: () => this.usedOutside(current.path) })
      if ('saved' in swept) {
        const bytes = (facts?.bytes ?? 0) + (trimmed?.bytes ?? 0)
        return { ...kept(ended ? `${ended}; its work is saved` : `Unused for ${plural(this.unusedDays(entry), 'day')}; saved, and it comes back when the thread is used`), bytes, ...(facts?.approximate || trimmed?.approximate ? { bytesApproximate: true } : {}), outcome: 'removed' }
      }
      if (trimmed) this.facts.addFreed('trimmed', trimmed.bytes, this.now())
      return kept('cannot' in swept ? swept.cannot : 'restored' in swept ? 'Worktree changed since check' : swept.kept)
    } catch (error) {
      return kept(messageOf(error))
    } finally { lease.release() }
  }

  /**
   * Finishes the worktree deletes a stop or a file in use cut short, at every run whatever the rules say: each save
   * already holds its worktree. Only a thread that is there has a lease to take; a deleted one, or a dispatch job,
   * runs nothing.
   */
  private async finishCutShortSweeps(): Promise<StorageCleanupItem[]> {
    if (!(await this.mine()).some(({ state }) => state.kind === 'sweeping')) return []
    const finished = await this.onDisk(() => finishSweepsAsync(this.deps.worktreeList!, (record) => record.owner.profileId === this.deps.store.profileId, async (record) => {
      const task = this.ownerTask(record)
      if (!task) return () => undefined
      const lease = tryAcquireExecutionLease(task.location, { source: STORAGE_CLEANUP_LEASE_SOURCE })
      return lease ? () => releaseExecutionLeaseHandle(lease) : undefined
    }))
    return finished.flatMap(({ record, outcome }) => {
      const ended = this.endedReason(record)
      const item = this.failed(record, this.ruleOf({ ...(ended ? { ended } : {}) }), '')
      if ('kept' in outcome) return [{ ...item, reason: outcome.kept }]
      if (!('saved' in outcome)) return []
      const facts = this.facts.get(record.id)
      const reason = ended ? `${ended}; its work is saved` : 'A delete that was cut short is finished; it comes back when the thread is used'
      return [this.keepOutcome(record, { ...item, bytes: facts?.bytes ?? 0, outcome: 'removed', reason })]
    })
  }

  /**
   * Saves and deletes the worktrees deleted threads and ended dispatch jobs left, whatever the settings: their work stays
   * saved until the person forgets it. One in use waits for the next run.
   */
  private async sweepEnded(): Promise<StorageCleanupItem[]> {
    await this.facts.ready()
    const mounts = await readMountPoints()
    for (const { record, ended } of await this.entries()) if (ended && !this.stopping) await this.lookAt(record, NO_RULES, mounts)
    await this.findShared()
    const items = await this.removeDue('schedule', NO_RULES, undefined)
    await this.facts.save()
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

  // ---- Low disk ----

  /**
   * The low disk look, every ten minutes between cleanup runs (a run makes it too): one read of free space per drive that
   * holds something to trim, nothing more when there is room. Skipped while a run is under way, which does it. Spare
   * worktrees go first, whatever the setting.
   */
  async checkLowDisk(): Promise<StorageCleanupReport | undefined> {
    if (this.stopping || this.isRunning()) return undefined
    await this.deps.tidySpares?.()
    if (this.stopping || this.isRunning() || !this.deps.worktreeList) return undefined
    let snapshot: PolicySnapshot
    try { snapshot = this.deps.policy.snapshot() } catch { return undefined }
    if (snapshot.policy.worktrees.lowDiskFreeGb === null) return undefined
    return this.begin('schedule', async () => {
      await this.facts.ready()
      const items = await inBackgroundGitLane(() => this.lowDiskPhase(snapshot.policy, snapshot.digest))
      if (items.length) await this.facts.save()
      return items
    })
  }

  /**
   * The low disk rule: on each file system with less free than the setting, trims the worktrees unused longest until it
   * has the setting free, reading free space again after each. It only trims: nothing is saved or removed early. A drive
   * where two trims in a row give almost nothing back of what they should (something else is filling it) is let be for an
   * hour, and so is one with nothing left to trim: emptying more worktrees would not help. Trims that give back the little
   * they should go on, so packages linked to a store elsewhere can all go for little (the plan says why that is accepted).
   */
  private async lowDiskPhase(policy: StoragePolicy, digest: string): Promise<StorageCleanupItem[]> {
    const gb = policy.worktrees.lowDiskFreeGb
    if (gb === null) return []
    const now = this.now()
    const drives = new Map<number, PlanEntry[]>()
    for (const entry of (await this.entries()).sort((a, b) => lastUse(a) - lastUse(b))) {
      if (!trimmable(entry, now) || letBe(entry.facts, now)) continue
      const device = await stat(entry.record.path).then(({ dev }) => dev, () => undefined)
      if (device !== undefined) drives.set(device, [...drives.get(device) ?? [], entry])
    }
    const items: StorageCleanupItem[] = []
    for (const [drive, entries] of drives) {
      if ((this.lowDiskQuiet.get(drive) ?? 0) > now) continue
      let free = await this.freeSpace(entries[0]!.record.path)
      let poor = 0
      for (const entry of entries) {
        // Free space that cannot be read stops this drive until the next look.
        if (this.stopping || free === undefined || free >= gb * GB || poor >= 2) break
        const item = this.keepOutcome(entry.record, await this.onDisk(() => this.trim(entry, { days: 0, lowDiskGb: gb }, digest)))
        items.push(item)
        if (item.outcome !== 'removed') continue
        const after = await this.freeSpace(entry.record.path)
        poor = after !== undefined && after - free < item.bytes * LOW_DISK_YIELD ? poor + 1 : 0
        free = after
        await yieldToLoop()
      }
      if (free !== undefined && free < gb * GB) this.lowDiskQuiet.set(drive, now + LOW_DISK_QUIET_MS)
    }
    return items
  }

  // ---- The Storage page: every worktree by state, and what the person does with one ----

  /**
   * Whether the page's Restore can bring the record back now: its thread's, or the save of a deleted thread's, an ended
   * dispatch job's or a removed folder's worktree.
   */
  private restorable(record: WorktreeRecord): boolean {
    if (record.owner.kind === 'thread' || record.owner.kind === 'subagent') {
      try { return record.state.kind !== 'live' && Boolean(this.ownerTask(record)) } catch { return false }
    }
    if (record.owner.kind === 'deleted-thread' || record.owner.kind === 'folder' || record.owner.kind === 'dispatch') return record.state.kind === 'saved' || record.state.kind === 'sweeping'
    return false
  }

  /** The row of a worktree that has no folder: saved, being removed, or lost. */
  private goneRow(record: WorktreeRecord): StorageWorktreeRow {
    const restore: StorageWorktreeAction[] = this.restorable(record) ? ['restore'] : []
    const base = { id: record.id, ...this.named(record), keepReady: record.keepReady, lastUsedAt: record.lastUsedAt }
    const { owner, state } = record
    if (state.kind === 'lost' || state.kind === 'live' || state.kind === 'trimmed') {
      const thread = owner.kind === 'thread' || owner.kind === 'subagent'
      return { ...base, group: 'lost', reason: thread ? 'Its folder was deleted outside Mousse; it is rebuilt from the last turn when the thread is used' : 'Its folder was deleted outside Mousse', actions: restore }
    }
    const day = state.at.slice(0, 10)
    const reason = owner.kind === 'deleted-thread' ? `Saved work of deleted thread ${owner.name || owner.threadId}`
      : owner.kind === 'folder' ? `Saved ${day} when it was removed from Storage`
      : owner.kind === 'dispatch' ? `Saved ${day} when its dispatch ended`
      : state.kind === 'sweeping' ? 'Being removed; its files are saved'
      : `Saved ${day}; it comes back when the thread is used`
    return { ...base, group: 'saved', reason, ...(state.kind === 'saved' ? { actions: [...restore, 'forget'], confirm: forgetTarget(state.save.commit) } : { actions: restore }) }
  }

  /** The row of a worktree that has a folder: what the plan says of it, and what the last look found. */
  private folderRow({ record, facts, decision, ended, ...entry }: PlanEntry & { decision: WorktreeDecision }, cacheBytes: number): StorageWorktreeRow {
    const trimmed = record.state.kind === 'trimmed' ? record.state.at.slice(0, 10) : undefined
    const cannotSave = decision.held === 'cannot-save'
    const leaveOut = cannotSave ? facts?.leaveOut : undefined
    // A dispatch job's worktree is its own while the job runs: nothing on the page acts on it then.
    const running = record.owner.kind === 'dispatch' && !ended
    const actions: StorageWorktreeAction[] = running ? [] : [
      ...(this.restorable(record) ? ['restore' as const] : []),
      ...(facts?.cache?.folders.length && !record.keepReady ? ['trim' as const] : []),
      'keepReady', ...(leaveOut ? ['remove' as const] : [])
    ]
    return {
      id: record.id, ...this.named(record), keepReady: record.keepReady,
      group: cannotSave ? 'cannot-save' : decision.act !== 'keep' || decision.held ? 'due' : trimmed ? 'trimmed' : 'live',
      ...(facts?.bytes !== undefined ? { bytes: facts.bytes + cacheBytes, ...(facts.approximate ? { bytesApproximate: true } : {}) } : {}),
      lastUsedAt: new Date(lastUse({ record, facts })).toISOString(),
      reason: trimmed && decision.act === 'keep' && !decision.held && !entry.busy ? `Trimmed ${trimmed}. ${decision.reason}` : decision.reason,
      actions,
      ...(leaveOut ? { confirm: leaveOut.confirm, removeLoses: `${namedFolders(leaveOut.folders)} (ignored) ${leaveOut.folders.length === 1 ? 'is' : 'are'} deleted for good; the rest is saved and comes back with the thread.` } : {})
    }
  }

  /**
   * The Storage page's list: this profile's worktrees on the worktree list, and the folders in Mousse's worktree folders
   * it did not make, from what the last run and the last actions kept. It runs no Git, reads no folder and measures
   * nothing: a worktree not looked at yet says so.
   */
  async worktreeRows(): Promise<StorageWorktreeList> {
    await this.facts.ready()
    const plan = planCleanup(await this.entries(), this.policyOrNone(), this.now())
    const gone = (await this.mine()).filter(({ state }) => state.kind !== 'live' && state.kind !== 'trimmed')
    // A row says what deleting that one frees; what several share comes on top, once.
    const cache = new CacheTotal(plan), own = plan.map((entry) => cache.freedBy(entry))
    const rows = [...plan.map((entry, index) => this.folderRow(entry, own[index]!)), ...gone.map((record) => this.goneRow(record)), ...this.facts.folders.map(({ row }) => row)]
    const { checkedAt } = this.facts
    return {
      rows,
      totalBytes: rows.reduce((total, row) => total + (row.bytes ?? 0), own.reduce((left, bytes) => left - bytes, cache.bytes)),
      cacheBytes: cache.bytes,
      ...(checkedAt !== undefined ? { lastCheck: { at: new Date(checkedAt).toISOString(), ...this.facts.freed(this.now()) } } : {}),
      running: this.isRunning()
    }
  }

  /** Why any profile uses a folder Mousse did not make (`WorktreeList.pathInUse`), or a program outside does. */
  private async folderInUse(path: string): Promise<string | undefined> {
    return await this.usedOutside(path) ?? this.deps.worktreeList!.pathInUse(path)
  }

  /** A row's action: it takes its turn on the disk, and its row is looked at again whether it worked or not. */
  private async acting<T>(id: string, work: () => Promise<T>): Promise<T> {
    await this.facts.ready()
    try { return await this.onDisk(work) }
    finally {
      await this.lookAgain(id).catch((error: unknown) => console.warn('[storage] a row could not be looked at again', { error: messageOf(error) }))
      try { this.deps.onSpaceChanged?.() } catch { /* Only a listener. */ }
    }
  }

  private async pageRecord(id: string): Promise<WorktreeRecord> {
    const record = await this.deps.worktreeList?.get(id)
    if (!record || record.owner.profileId !== this.deps.store.profileId) throw new Error('This worktree is no longer listed')
    return record
  }

  /** A folder Mousse did not make that the list showed, found again: never a path the caller made up. */
  private async pageFolder(id: string): Promise<string> {
    const shown = this.facts.folders.find(({ row }) => row.id === id)
    const records = await this.deps.worktreeList?.list() ?? []
    const found = shown && (await unclaimedFolders(this.deps.installationHome, records.map(({ path }) => path))).find(({ path }) => samePath(path, shown.path))
    if (!found) throw new Error('This folder is no longer listed')
    return found.path
  }

  /**
   * Brings a worktree back now: a thread's through its own bring back (`restoreThread`: a saved or lost one is added
   * again, a trimmed one is there already and is live again), or the save of a deleted thread's, an ended dispatch job's
   * or a removed folder's worktree added again at its path and kept ready, so cleanup does not save it again.
   */
  async restoreWorktree(id: string, restoreThread: (threadId: string) => Promise<void>): Promise<void> {
    await this.acting(id, async () => {
      const list = this.deps.worktreeList!
      const record = await this.pageRecord(id)
      if (!this.restorable(record)) throw new Error('This worktree comes back when its owner uses it')
      if (record.owner.kind === 'thread' || record.owner.kind === 'subagent') {
        await restoreThread(record.owner.threadId)
        // Brought back to be used: its days start again. A trimmed one is live again.
        await list.touch(record.path, this.now())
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
    })
  }

  /**
   * Trims a worktree's rebuildable folders now, whatever its age; or those of a Git folder Mousse did not make. Returns a
   * note when there was nothing to trim, which is no failure.
   */
  async trimWorktree(id: string): Promise<string | undefined> {
    return this.acting(id, async () => {
      if (id.startsWith('folder:')) {
        const mounts = await readMountPoints()
        const path = await this.pageFolder(id)
        const busy = await this.folderInUse(path)
        if (busy) throw new Error(busy)
        const check = await checkTrimFolders(path, mounts).catch(() => ({ folders: [], skipped: [] }))
        if (!check.folders.length) return nothingToTrim(check.skipped)
        const moved = await moveTrimFoldersAside(path, check.folders, this.journal, mounts, () => this.deps.worktreeList!.pathInUse(path))
        for (const { aside } of moved.moved) await deleteAside(aside, this.journal)
        if (!moved.moved.length && !moved.links.length) throw new Error(moved.skipped[0]?.reason ?? 'Nothing was trimmed')
        return undefined
      }
      const record = await this.pageRecord(id)
      if (record.state.kind !== 'live' && record.state.kind !== 'trimmed') throw new Error(`The worktree is ${record.state.kind}`)
      if (record.keepReady) throw new Error('It is kept ready')
      const check = await checkTrimFolders(record.path, await readMountPoints(), this.extraTrimFolders(record))
      if (!check.folders.length) return nothingToTrim(check.skipped)
      const item = await this.trim({ record }, { days: 0 }, undefined, true)
      if (item.outcome !== 'removed') throw new Error(item.reason)
      this.keepOutcome(record, item)
      return undefined
    })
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
    await this.acting(id, async () => {
      const list = this.deps.worktreeList!
      const record = await this.pageRecord(id)
      if (record.state.kind !== 'saved') throw new Error('Only saved work can be forgotten')
      const task = this.ownerTask(record)
      // A turn that brings the worktree back holds the thread's lease: the save is never dropped under it.
      const lease = task ? tryAcquireExecutionLease(task.location, { source: STORAGE_CLEANUP_LEASE_SOURCE }) : undefined
      if (task && !lease) throw new Error('Thread is in use')
      try {
        const current = await list.get(id)
        if (current?.state.kind !== 'saved' || confirm !== forgetTarget(current.state.save.commit)) throw new Error(CHANGED_SINCE_LISTED)
        const { save, commonDir } = current.state
        await list.forget(id)
        await dropSave(commonDir, save)
        if (current.owner.kind === 'deleted-thread' && !(await list.ownedByDeletedThread(current.owner.profileId, current.owner.threadId)).length) {
          const ids = [...new Set([current.owner.threadId, current.owner.previous.threadId])]
          await dropThreadRefs(commonDir, current.owner.profileId, ids).catch((error: Error) => console.warn('[storage] a deleted thread\'s refs could not be dropped', { error: error.message }))
        }
      } finally { if (lease) releaseExecutionLeaseHandle(lease) }
    })
  }

  /**
   * Removes, as the person confirmed: a folder Mousse did not make (a Git worktree is taken on the list and saved before
   * its folder goes, leaving out the ignored folders a save cannot hold; any other folder is deleted), or a worktree a
   * save cannot hold for its ignored folders (they are deleted, then it is saved and removed). `confirm`: the folder and
   * the ignored folders left out that the page showed (`removeTarget`); anything else is refused.
   */
  async removeWorktree(id: string, confirm: string): Promise<void> {
    await this.acting(id, () => id.startsWith('folder:') ? this.removeFolder(id, confirm) : this.removeListed(id, confirm))
  }

  private async removeFolder(id: string, confirm: string): Promise<void> {
    const list = this.deps.worktreeList!
    const mounts = await readMountPoints()
    const path = await this.pageFolder(id)
    const busy = await this.folderInUse(path)
    if (busy) throw new Error(busy)
    const facts = await folderFacts(path)
    const leaveOut = facts.worktree ? await overLimitFolders(path) ?? [] : []
    if (confirm !== await removeTarget(path, leaveOut)) throw new Error(CHANGED_SINCE_LISTED)
    if (!facts.worktree) return deleteFolder(path, mounts)
    const stillDue = (): string | undefined => list.pathInUse(path)
    await this.deleteIgnoredFolders(path, leaveOut, mounts, stillDue)
    const record = await list.register({ path, repositoryId: facts.worktree.repositoryId, branch: facts.branch ?? '', owner: { kind: 'folder', profileId: this.deps.store.profileId, threadId: `folder-${randomUUID()}`, name: basename(path) } }, this.now())
    try {
      const trim = await checkTrimFolders(path, mounts)
      if (trim.folders.length) await this.deleteMoved(record, await this.moveAside(record, trim.folders, { days: 0 }, mounts, stillDue))
      const swept = await sweepWorktreeAsync({ list, record: await list.get(record.id) ?? record, now: this.now, stillDue, afterSave: () => this.usedOutside(path) })
      if (!('saved' in swept)) throw new Error('cannot' in swept ? swept.cannot : 'kept' in swept ? swept.kept : 'The worktree changed since it was checked')
    } catch (error) {
      // Not saved: the folder stays as it was, and is listed again as one Mousse did not make.
      const state = (await list.get(record.id))?.state.kind
      if (state !== 'saved' && state !== 'sweeping') await list.forget(record.id)
      throw error
    }
  }

  private async removeListed(id: string, confirm: string): Promise<void> {
    const mounts = await readMountPoints()
    const record = await this.pageRecord(id)
    if (record.state.kind !== 'live' && record.state.kind !== 'trimmed') throw new Error(`The worktree is ${record.state.kind}`)
    const trimmable = (await checkTrimFolders(record.path, mounts, this.extraTrimFolders(record))).folders.map(({ folder }) => folder)
    const overLimit = await overLimitFolders(record.path, trimmable)
    if (!overLimit?.length || confirm !== await removeTarget(record.path, overLimit)) throw new Error(CHANGED_SINCE_LISTED)
    const ended = this.endedReason(record), facts = this.facts.get(record.id)
    const entry: PlanEntry = { record, ...(facts ? { facts } : {}), ...(ended ? { ended } : {}) }
    const lease = this.leaseOf(record)
    if ('busy' in lease) throw new Error(lease.busy)
    try {
      const changed = await this.changedSince(entry, true)
      if (changed) throw new Error(changed)
      await this.deleteIgnoredFolders(record.path, overLimit, mounts, () => this.deps.worktreeList!.inUse(record))
    } finally { lease.release() }
    const item = await this.sweep(entry, undefined, true)
    if (item.outcome !== 'removed') throw new Error(item.reason)
    this.keepOutcome(record, item)
  }

  /** Deletes ignored folders (whole, as Git lists them) a save cannot hold, renamed aside first, as a trim does. */
  private async deleteIgnoredFolders(path: string, folders: readonly string[], mounts: readonly string[] | undefined, stillDue: () => string | undefined): Promise<void> {
    if (!folders.length) return
    // Before any is moved: what was moved goes, so a Remove that fails after that has deleted some.
    for (const folder of folders) {
      if (!await mayDeleteInAsync(join(path, folder))) throw new Error(`Mousse may not delete files in ${folder}`)
      if (await present(join(path, folder, '.git'))) throw new Error(`${folder} is a Git checkout`)
    }
    const moved = await moveTrimFoldersAside(path, folders.map((folder) => ({ folder, link: false, named: true })), this.journal, mounts, stillDue)
    if (moved.skipped.length) throw new Error(moved.skipped[0]!.reason)
    for (const { aside } of moved.moved) await deleteAside(aside, this.journal)
  }
}
