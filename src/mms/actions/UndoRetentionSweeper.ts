import type { ResourceLifecycleStore } from '../lifecycle/ResourceLifecycleStore'
import { ThreadWorkspaceManager } from '../workspace/ThreadWorkspaceManager'
import { releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../queue/ThreadExecutionLease'
import { inBackgroundGitLane } from '../git/gitSpawn'
import { UndoRetentionService } from './UndoRetentionService'
import { ReceiptRefReleaseService } from './ReceiptRefReleaseService'
import { releaseSnapshotRefs } from './SnapshotRefReleaseService'
import { waitForFolderAccess } from '../files/folderAccess'
import { expirePreservedFiles } from './preservedFiles'
import { dispatchKeptFilesOwners, projectKeptFilesOwners, resumeProjectClockHeld } from './keptCopies'
import { withGitMutationLocks } from './GitOperationCoordinator'
import { existsSync } from 'node:fs'
import { gitCommonDirAsync } from '../lifecycle/canonicalPath'
import { packMousseRefs, type PackOutcome } from './packMousseRefs'
import { discoverOwnershipFacts } from '../lifecycle/ownershipDiscovery'
import type { OwnershipFacts } from '../lifecycle/ResourceInventory'
import type { TaskLifecycleRecord } from '../../shared/resourceLifecycle'

/** Resolves on a later turn of the event loop, after whatever is waiting to run. */
const nextTurn = (): Promise<void> => new Promise((resume) => setImmediate(resume))

/** A thread whose expired receipts are released after the batch has swept. */
interface PendingRelease { task: TaskLifecycleRecord; worktreePath: string; expired: number; preserved: { expired?: number; reason?: string } }

export interface UndoRetentionSweeperOptions {
  intervalMs: number
  tasksPerBatch: number
  /**
   * When the first pass runs after `start`. It is never part of starting up: the pass runs Git in each
   * thread's folder, and a folder on a volume that is slow to answer would hold the daemon before it is ready.
   */
  firstPassAfterMs?: number
}

/**
 * Small rotating idle-task batches. Shutdown cancels lease waits and awaits completion. Files a restore or a Discard
 * kept (`refs/mousse/preserved/`) expire here too, once they are older than their owner's Undo retention window; never
 * in the first pass after `start`. The owners are the active threads, each
 * project's owner, which owns the copies a Discard kept in the person's own checkout (`projectKeptFilesOwner`), and
 * each dispatch's owner, which owns the copy of its worktree's ignored files (`dispatchKeptFilesOwner`). A thread whose
 * folder (or its repository's Git directory) is on a volume that is not answering, such as one macOS is still asking
 * about, is skipped until a later pass: its Git calls would block the daemon.
 */
export class UndoRetentionSweeper {
  private timer?: ReturnType<typeof setInterval>
  private first?: ReturnType<typeof setTimeout>
  private pending?: Promise<void>
  private readonly abort = new AbortController()
  private cursor = 0
  private passes = 0
  readonly outcomes = new Map<string, { at: string; expired?: number; releasedRefs?: number; expiredPreservedRefs?: number; oldestPendingReleaseAgeMs?: number | null; reason?: string }>()
  /** What the last pass did with each repository's loose `refs/mousse/` refs (`packMousseRefs`), by common directory. */
  readonly packs = new Map<string, { at: string; outcome?: PackOutcome; reason?: string }>()
  constructor(private readonly store: ResourceLifecycleStore, private readonly options: UndoRetentionSweeperOptions = { intervalMs: 60 * 60 * 1000, tasksPerBatch: 20, firstPassAfterMs: 2 * 60 * 1000 }) {}
  start(): void {
    if (this.timer || this.abort.signal.aborted) return
    this.timer = setInterval(() => { void inBackgroundGitLane(() => this.tick()) }, this.options.intervalMs)
    this.timer.unref()
    this.first = setTimeout(() => { void inBackgroundGitLane(() => this.tick()) }, this.options.firstPassAfterMs ?? 0)
    this.first.unref()
  }
  stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    if (this.first) clearTimeout(this.first)
    this.timer = undefined
    this.first = undefined
    this.abort.abort()
    return this.pending ?? Promise.resolve()
  }
  tick(): Promise<void> {
    if (this.pending) return this.pending
    if (this.abort.signal.aborted) return Promise.resolve()
    const run = this.run()
    this.pending = run.finally(() => { this.pending = undefined })
    return this.pending
  }
  private async run(): Promise<void> {
    let tasks
    try { tasks = this.store.list().filter((task) => task.state === 'active') }
    catch { return } // Unknown ownership disables sweeping; inventory exposes its source error.
    // The first pass belongs to starting up: kept files are not looked at until a later one.
    const startup = this.passes++ === 0
    const batch = Math.min(tasks.length, this.options.tasksPerBatch)
    /** A checkout of each repository this pass swept, whose loose Mousse refs are packed after it. */
    const repositories = new Map<string, string>()
    /** Threads with expired receipts to release once the batch has swept (`releaseReceipts`). */
    const receipts: PendingRelease[] = []
    for (let i = 0; i < batch && !this.abort.signal.aborted; i++) {
      // Each thread's synchronous reads and Git calls get a turn of their own, so the batch never holds the main thread.
      if (i > 0) await nextTurn()
      const task = tasks[this.cursor++ % tasks.length]!
      let lease
      // Kept files have their own outcome: a failure there never holds back the receipt release, nor is hidden by one.
      let preserved: { expired?: number; reason?: string } = {}
      try {
        lease = tryAcquireExecutionLease(task.location, { source: 'undo-retention-sweep' })
        if (!lease) continue
        const workspace = await new ThreadWorkspaceManager(task.location).loadOrSnapshotAsync()
        if (!workspace || workspace.lifecycle !== 'ready') continue
        // Everything below runs Git synchronously in the thread's folder: a volume that does not answer is left for a later pass.
        await waitForFolderAccess([task.location, workspace.worktreePath], { whenNotAnswering: 'fail', signal: this.abort.signal })
        const commonDir = workspace.snapshotOnly ? undefined : await gitCommonDirAsync(workspace.worktreePath)
        if (commonDir && !repositories.has(commonDir)) repositories.set(commonDir, workspace.worktreePath)
        const result = await new UndoRetentionService(task.location).sweep(workspace.worktreePath, this.abort.signal, lease)
        if (!result.suspended && !startup) {
          try {
            const expiry = await expirePreservedFiles(task.location, workspace.worktreePath, { signal: this.abort.signal, heldThreadLease: lease })
            preserved = { expired: expiry.expiredRefs.length, ...(expiry.skipped ? { reason: `Kept files: ${expiry.skipped}` } : {}) }
          }
          catch (error) { preserved = { reason: `Kept files: ${error instanceof Error ? error.message : String(error)}` } }
        }
        // Receipts to release wait until the whole batch has swept: ownership across profiles is then discovered once,
        // with no thread or repository lease held, and each release uses it (`releaseReceipts`).
        if (!result.suspended && !workspace.snapshotOnly && new ReceiptRefReleaseService(this.store, task.taskId).hasWork()) {
          receipts.push({ task, worktreePath: workspace.worktreePath, expired: result.expired.length, preserved })
          continue
        }
        // A folder with no worktree keeps its snapshots in a store of Mousse's own, which is also tidied after the release.
        const released = result.suspended || !workspace.snapshotOnly ? undefined : await releaseSnapshotRefs(task.location, { signal: this.abort.signal, heldThreadLease: lease })
        const reasons = result.suspended ? ['Clock review required'] : [...(released?.retained.map((item) => item.reason) ?? []), ...(preserved.reason ? [preserved.reason] : [])]
        this.outcomes.set(task.taskId, { at: new Date().toISOString(), expired: result.expired.length, releasedRefs: released?.releasedRefs.length ?? 0,
          ...(result.suspended && !workspace.snapshotOnly ? { oldestPendingReleaseAgeMs: new ReceiptRefReleaseService(this.store, task.taskId).oldestPendingReleaseAgeMs() } : {}),
          ...(preserved.expired !== undefined ? { expiredPreservedRefs: preserved.expired } : {}), ...(reasons.length ? { reason: reasons.join('; ') } : {}) })
      } catch (error) {
        this.outcomes.set(task.taskId, { at: new Date().toISOString(), ...(preserved.expired !== undefined ? { expiredPreservedRefs: preserved.expired } : {}),
          reason: [error instanceof Error ? error.message : String(error), ...(preserved.reason ? [preserved.reason] : [])].join('; ') })
      } finally { if (lease) releaseExecutionLeaseHandle(lease) }
    }
    await this.releaseReceipts(receipts)
    await this.sweepKeptCopyOwners(startup)
    await this.packRepositories(repositories)
  }

  /**
   * The receipt releases the batch found work for. Who claims what across every profile is discovered once, here, with
   * no thread or repository lease held; each thread's release then takes its thread's lease and, in short holds, its
   * repository's (`ReceiptRefReleaseService.release`). A thread that became busy meanwhile is left for a later run.
   */
  private async releaseReceipts(pending: PendingRelease[]): Promise<void> {
    if (!pending.length || this.abort.signal.aborted) return
    let discovery: OwnershipFacts | undefined
    try { discovery = await discoverOwnershipFacts(this.store) } catch { discovery = undefined }
    for (const [index, { task, worktreePath, expired, preserved }] of pending.entries()) {
      if (index > 0) await nextTurn()
      if (this.abort.signal.aborted) return
      let lease
      const service = new ReceiptRefReleaseService(this.store, task.taskId)
      let oldestPendingReleaseAgeMs: number | null | undefined
      try {
        oldestPendingReleaseAgeMs = service.oldestPendingReleaseAgeMs()
        lease = tryAcquireExecutionLease(task.location, { source: 'undo-retention-sweep' })
        if (!lease) {
          this.outcomes.set(task.taskId, { at: new Date().toISOString(), expired, releasedRefs: 0, oldestPendingReleaseAgeMs, ...(preserved.expired !== undefined ? { expiredPreservedRefs: preserved.expired } : {}), reason: ['Thread is in use; its receipts are released on a later run', ...(preserved.reason ? [preserved.reason] : [])].join('; ') })
          continue
        }
        await waitForFolderAccess([task.location, worktreePath], { whenNotAnswering: 'fail', signal: this.abort.signal })
        // A release that had to discover again hands its newer facts on, so the next thread does not discover once more
        // from the older ones.
        const released = await service.release(worktreePath, { signal: this.abort.signal, heldThreadLease: lease, ...(discovery ? { discovery } : {}), onDiscovery: (fresh) => { discovery = fresh } })
        const reasons = [...released.retained.map((item) => item.reason), ...(preserved.reason ? [preserved.reason] : [])]
        this.outcomes.set(task.taskId, { at: new Date().toISOString(), expired, releasedRefs: released.releasedRefs.length, oldestPendingReleaseAgeMs: released.oldestPendingReleaseAgeMs, ...(preserved.expired !== undefined ? { expiredPreservedRefs: preserved.expired } : {}), ...(reasons.length ? { reason: reasons.join('; ') } : {}) })
      } catch (error) {
        this.outcomes.set(task.taskId, { at: new Date().toISOString(), ...(oldestPendingReleaseAgeMs !== undefined ? { oldestPendingReleaseAgeMs } : {}), ...(preserved.expired !== undefined ? { expiredPreservedRefs: preserved.expired } : {}), reason: [error instanceof Error ? error.message : String(error), ...(preserved.reason ? [preserved.reason] : [])].join('; ') })
      } finally { if (lease) releaseExecutionLeaseHandle(lease) }
    }
  }

  /**
   * After the pass's releases: each swept repository's loose `refs/mousse/` refs, packed once there are enough of them
   * (`packMousseRefs`). One repository at a time, each under its own lease, and only those this pass swept.
   */
  private async packRepositories(repositories: Map<string, string>): Promise<void> {
    for (const [commonDir, checkout] of repositories) {
      if (this.abort.signal.aborted) return
      try { this.packs.set(commonDir, { at: new Date().toISOString(), outcome: await packMousseRefs(checkout, { signal: this.abort.signal }) }) }
      catch (error) { this.packs.set(commonDir, { at: new Date().toISOString(), reason: error instanceof Error ? error.message : String(error) }) }
    }
  }

  /**
   * The copies each project keeps for the person's own checkout, and each dispatch for its worktree's ignored files, in
   * every folder they were kept in. As for a thread, the start-up pass only moves the owner's retention clock (starting
   * it the first time); nothing expires in it. A clock that jumped resumes without a person (`resumeProjectClockHeld`),
   * with the jump not counted.
   */
  private async sweepKeptCopyOwners(startup: boolean): Promise<void> {
    const owners = [
      ...projectKeptFilesOwners(this.store.profileHome).map(({ projectId, owner, folders }) => ({ name: `project:${projectId}`, owner, folders })),
      ...dispatchKeptFilesOwners(this.store.profileHome).map(({ dispatchId, owner, folders }) => ({ name: `dispatch:${dispatchId}`, owner, folders }))
    ]
    for (const { name, owner, folders } of owners) {
      for (const folder of folders) {
        if (this.abort.signal.aborted) return
        // A folder that is gone, or on a drive that is not connected, keeps its copies until it is back.
        if (!existsSync(folder)) continue
        const key = `${name}:${folder}`
        let lease
        try {
          lease = tryAcquireExecutionLease(owner, { source: 'undo-retention-sweep' })
          if (!lease) continue
          let clock = await new UndoRetentionService(owner).sweep(folder, this.abort.signal, lease)
          // No person reviews a project's or a dispatch's clock: it resumes at once, and the time it jumped is not counted.
          if (clock.suspended) {
            await withGitMutationLocks(owner, folder, 'kept-copies-clock', () => resumeProjectClockHeld(owner), this.abort.signal, lease)
            clock = await new UndoRetentionService(owner).sweep(folder, this.abort.signal, lease)
          }
          if (clock.suspended) { this.outcomes.set(key, { at: new Date().toISOString(), reason: 'Clock review required' }); continue }
          if (startup) continue
          const expiry = await expirePreservedFiles(owner, folder, { signal: this.abort.signal, heldThreadLease: lease })
          this.outcomes.set(key, { at: new Date().toISOString(), expiredPreservedRefs: expiry.expiredRefs.length, ...(expiry.skipped ? { reason: `Kept files: ${expiry.skipped}` } : {}) })
        } catch (error) {
          this.outcomes.set(key, { at: new Date().toISOString(), reason: `Kept files: ${error instanceof Error ? error.message : String(error)}` })
        } finally { if (lease) releaseExecutionLeaseHandle(lease) }
      }
    }
  }
}
