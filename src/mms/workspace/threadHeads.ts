import { readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { GitFolderHead, GitThreadHead } from '../../shared/types'
import { volumeKey, waitForFolderAccess } from '../files/folderAccess'
import { folderBranch } from '../git/gitHead'
import type { WorktreeRetirementService } from '../lifecycle/WorktreeRetirementService'
import type { ThreadWorkspaceMetadata } from '../../shared/workspace'

/**
 * The branches the sidebar's thread cards name (`git.heads`), without a Git process in steady state: a project's
 * folder and a thread's own worktree are read from Git's files (`gitHead`), and a worktree that is not on disk (being
 * set up, retired by a storage rule) names the branch Mousse recorded for it. Mousse's own changes to a thread's branch
 * (its worktree is made, its branch is renamed) are pushed as `git.headsChanged` (`noteThreadBranchChanged`).
 */

const listeners = new Set<(threadId: string) => void>()

/** Calls `listener` with the thread whose recorded branch Mousse just changed. Returns the unsubscribe. */
export function onThreadBranchChanged(listener: (threadId: string) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Mousse made the thread's worktree, or renamed its branch: windows read its card's branch again. Never throws. */
export function noteThreadBranchChanged(threadId: string): void {
  for (const listener of listeners) {
    try { listener(threadId) } catch { /* A window reads it again on its next focus. */ }
  }
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * How long a read may run on its drive, counted from when it is admitted (never while it waits for a slot): past it,
 * the read answers that the drive is not answering and finishes in the background.
 */
export const HEAD_ANSWER_MS = 2_000
/** Reads running at once on one drive: a drive that hangs holds at most this many of Node's few file threads. */
const PER_DRIVE = 2

interface Waiter {
  /** Admits the read to the slot a finished read hands on. */
  start: () => void
  /** The drive stalled while the read waited: it answers that the drive is not answering. */
  stall: () => void
}
/**
 * A drive's slots and queue. `late` counts the reads running on it past their budget: while there is one, the drive
 * counts as stalled. A read past its budget that finishes after all takes its count back with it.
 */
interface Drive { running: number; late: number; queue: Set<Waiter> }
const drives = new Map<string, Drive>()
const notAnswering = (volume: string): string => `The drive at ${volume} is not answering.`

/** Number of branch reads waiting for a slot on this path's drive. */
export function pendingHeadReads(path: string): number {
  return drives.get(volumeKey(path))?.queue.size ?? 0
}

/**
 * Runs `work`, which reads files on `path`'s drive, at most {@link PER_DRIVE} at a time per drive. Its budget
 * ({@link HEAD_ANSWER_MS}) starts when it is admitted. A read still running past its budget answers `stalled` and marks
 * the drive stalled until it finishes: then the reads waiting on that drive, and new ones, answer `stalled` at once
 * (the drive really hangs, so they would hang too). Waiting behind reads that answer in time never fails a read. A
 * fresh read (Retry) may still take a free slot on a stalled drive.
 *
 * `access` is a folder whose volume must answer first (`waitForFolderAccess`): that wait can queue behind another
 * check of the same volume and has its own bound, so it runs after admission and before the budget starts. When it
 * fails (the volume is not answering), the read answers `stalled` with its reason.
 */
async function onDrive<T>(path: string, work: () => Promise<T>, stalled: (reason: string) => T, fresh = false, access?: string): Promise<T> {
  const key = volumeKey(path)
  let drive = drives.get(key)
  if (!drive) drives.set(key, drive = { running: 0, late: 0, queue: new Set() })
  const d = drive
  const free = d.running < PER_DRIVE
  if (d.late > 0 && !(fresh && free)) return stalled(notAnswering(key))
  if (free) d.running++
  else {
    // A read that ends hands its slot to the first waiter, so no read arriving meanwhile takes it.
    const admitted = await new Promise<boolean>((done) => { d.queue.add({ start: () => done(true), stall: () => done(false) }) })
    if (!admitted) return stalled(notAnswering(key))
  }
  let late = false
  const release = () => {
    if (late) d.late--
    const next = d.queue.values().next().value
    if (next) {
      d.queue.delete(next)
      next.start()
    } else d.running--
  }
  if (access) {
    try {
      await waitForFolderAccess([resolve(access)], { whenNotAnswering: 'fail' })
    } catch (error) {
      release()
      return stalled(errorText(error))
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const overBudget = new Promise<'late'>((done) => { timer = setTimeout(() => done('late'), HEAD_ANSWER_MS) })
  try {
    const answer = await Promise.race([work().finally(release), overBudget])
    if (answer !== 'late') return answer
    late = true
    d.late++
    // Everything waiting on this drive would wait on the read that hangs.
    const waiting = [...d.queue]
    d.queue.clear()
    for (const waiter of waiting) waiter.stall()
    return stalled(notAnswering(key))
  } finally {
    clearTimeout(timer)
  }
}

/** A folder's branch from Git's files; a folder whose drive does not answer, or that cannot be read, says why. */
export async function folderHead(path: string): Promise<GitFolderHead> {
  return onDrive(path, async () => {
    try {
      return await folderBranch(path)
    } catch (error) {
      return { error: errorText(error) }
    }
  }, (reason) => ({ error: reason }), false, path)
}

const missingFile = (error: NodeJS.ErrnoException): undefined => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
  throw error
}

/** The project-folder record takes precedence, as in `ThreadWorkspaceManager.workspacePath`. */
export async function readWorkspaceRecord(threadDirectory: string): Promise<ThreadWorkspaceMetadata | undefined> {
  for (const name of ['project-folder.json', 'workspace.json']) {
    const text = await readFile(join(threadDirectory, name), 'utf8').catch(missingFile)
    if (text === undefined) continue
    const record = JSON.parse(text) as ThreadWorkspaceMetadata
    if (!record || typeof record.worktreePath !== 'string') throw new Error('The thread’s workspace record is unreadable.')
    return record
  }
  return undefined
}

async function readPlacement(threadDirectory: string): Promise<'worktree' | 'project-folder'> {
  const text = await readFile(join(threadDirectory, 'meta.json'), 'utf8').catch(missingFile)
  return text !== undefined && (JSON.parse(text) as { worktreeEnabled?: unknown }).worktreeEnabled === false ? 'project-folder' : 'worktree'
}

const WORKTREE_NOT_A_CHECKOUT = 'The worktree folder is not a Git checkout.'

type ThreadLocation = { directory: string; placement?: 'worktree' | 'project-folder' }

/**
 * Looks up the thread and checks its workspace record around the branch read. Each step occupies a slot on its own
 * drive, with its own budget from when it is admitted. No reads create, register, or restore a worktree.
 */
export async function threadHead(profileHome: string, locate: () => Promise<ThreadLocation | undefined>, retirement: WorktreeRetirementService, fresh = false): Promise<GitThreadHead> {
  const error = (reason: string) => ({ error: reason })
  try {
    const known = await onDrive<ThreadLocation | ReturnType<typeof error> | undefined>(profileHome, locate, error, fresh)
    if (!known) return { error: 'Thread not found' }
    if ('error' in known) return known

    const state = await onDrive<{ record?: ThreadWorkspaceMetadata; project: boolean; rebuilding: boolean } | ReturnType<typeof error>>(known.directory, async () => {
      const record = await readWorkspaceRecord(known.directory)
      const project = record ? record.kind === 'project-folder' : (known.placement ?? await readPlacement(known.directory)) === 'project-folder'
      const rebuilding = !project && record?.lifecycle === 'ready' &&
        (record.rebuilding === true || await retirement.rebuildUnfinishedAsync(record.threadId, record.worktreePath))
      return { record, project, rebuilding }
    }, error, fresh)
    if ('error' in state) return state
    if (state.project) return { project: true }
    const { record } = state
    if (!record) return { own: true, branch: null, generation: 0, lifecycle: 'unprovisioned' }
    const recorded = { own: true as const, branch: record.branch || null, generation: record.generation ?? 0, lifecycle: record.lifecycle }
    if (record.lifecycle !== 'ready') return recorded
    const missing = { ...recorded, missing: true as const }
    if (state.rebuilding) return missing

    const unavailable = (reason: string) => ({ ...recorded, unavailable: reason })
    const head = await onDrive<GitThreadHead>(record.worktreePath, async () => {
      try {
        const info = await stat(record.worktreePath).catch(missingFile)
        if (!info) return missing
        if (!info.isDirectory()) return unavailable(WORKTREE_NOT_A_CHECKOUT)

        const checked = await folderBranch(record.worktreePath, { requireRoot: true })
        if (!checked.repo) return unavailable(WORKTREE_NOT_A_CHECKOUT)
        const sub = record.projectRelativeSubdirectory
        const folder = !sub || sub === '.' ? record.worktreePath : join(record.worktreePath, sub)
        return { ...recorded, branch: checked.branch, ...(checked.detachedAt !== undefined ? { detachedAt: checked.detachedAt } : {}), folder }
      } catch (failure) {
        return unavailable(errorText(failure))
      }
    }, unavailable, fresh, record.worktreePath)
    if (!('folder' in head) || !head.folder) return head
    return await onDrive<GitThreadHead>(known.directory, async () => {
      if (await retirement.rebuildUnfinishedAsync(record.threadId, record.worktreePath)) return missing
      const current = await readWorkspaceRecord(known.directory)
      if (current?.lifecycle !== 'ready' || current.rebuilding || (current.generation ?? 0) !== recorded.generation || current.worktreePath !== record.worktreePath) return missing
      return head
    }, unavailable, fresh)
  } catch (failure) {
    return error(errorText(failure))
  }
}
