import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { create } from 'zustand'
import type { GitFolderHead, GitThreadHead, Thread } from '../../shared/types'
import { folderKey } from '../lib/activeProject'
import { followFolder } from '../lib/filesChanged'
import { useAppStore } from '../stores/appStore'
import { useGitStatusStore } from '../stores/gitStatusStore'

/**
 * The branch a thread's card names: the branch of the thread's own worktree, else of its project's folder. The daemon
 * reads it from Git's files (`git.heads`), never with a Git process, and the cards shown are read together in one call:
 * when they first show, and when the service says a folder's branch or a thread's worktree changed (`filesChanged`). A
 * newer read of a project's folder by the Git panel wins. A read that fails changes nothing shown, and is made again a
 * moment later.
 *
 * A worktree that is not on disk (being set up, retired by a storage rule) names the branch Mousse recorded for it:
 * nothing here sets a worktree up or brings one back.
 */

/**
 * A folder's branch as last read: null when it is not a repository or has no branch checked out.
 * A thread with no worktree of its own reads as `project`: its card names its project's branch.
 */
interface BranchRead {
  branch: string | null
  /** HEAD names a commit (this one, its short id; '' when not known) instead of a branch. Never a failed read. */
  detachedAt?: string
  /** The folder is a Git repository (only on a project's read). */
  repo?: boolean
  /** The thread works in its own worktree (only on a thread's read). */
  own?: boolean
  /** The thread has no worktree of its own (only on a thread's read). */
  project?: boolean
  readAt: number
}

const useBranchReads = create<Record<string, BranchRead>>(() => ({}))
/** What a key reads: a project's folder, or a thread's own worktree in its project. */
interface Target {
  projectId: string
  threadId?: string
}
/** The keys mounted cards show, with how many show each and what each reads. */
const watched = new Map<string, { count: number; target: Target; stop: () => void }>()

const projectKey = (projectId: string) => JSON.stringify(['project', projectId])
const threadKey = (threadId: string, projectId: string) => JSON.stringify(['thread', threadId, projectId])

/** Keys waiting for the next read; every card that asks before it starts is read in the same call. */
const pending = new Set<string>()
let flushing: ReturnType<typeof setTimeout> | undefined
let readCount = 0
/** The number of the read whose answer each key shows: an older read's late answer never replaces a newer one's. */
const shownRead = new Map<string, number>()

/** The window shows its warm start and does not know its profile yet: nothing is read for its threads until it does. */
const warmOnly = (state: ReturnType<typeof useAppStore.getState>): boolean => !state.profileReady && state.warmView !== null

function request(keys: Iterable<string>) {
  for (const key of keys) pending.add(key)
  if (flushing === undefined && pending.size) flushing = setTimeout(flush, 0)
}

// A failed read (`error`) answers nothing: the card keeps what it shows.
function fromProject(head: GitFolderHead | undefined): Omit<BranchRead, 'readAt'> | undefined {
  if (!head || 'error' in head) return undefined
  return { branch: head.repo ? head.branch : null, repo: head.repo, ...(head.repo && head.detachedAt !== undefined ? { detachedAt: head.detachedAt } : {}) }
}

function fromThread(head: GitThreadHead | undefined): Omit<BranchRead, 'readAt'> | undefined {
  if (!head || 'error' in head || ('own' in head && head.unavailable)) return undefined
  return 'project' in head ? { branch: null, project: true } : { branch: head.branch, own: true, ...(head.detachedAt !== undefined ? { detachedAt: head.detachedAt } : {}) }
}

/** Whether a read names what the card already shows. */
const sameRead = (read: Omit<BranchRead, 'readAt'>, shown: BranchRead | undefined): shown is BranchRead =>
  shown !== undefined && read.branch === shown.branch && read.detachedAt === shown.detachedAt && read.repo === shown.repo &&
  read.own === shown.own && read.project === shown.project

function flush() {
  flushing = undefined
  const api = window.mousse?.git
  // Until the profile is known the keys wait; every card is told to read once it is (`filesChanged`).
  if (!api?.heads || warmOnly(useAppStore.getState())) return
  const reads = [...pending].flatMap((key) => {
    const entry = watched.get(key)
    return entry ? [{ key, ...entry.target }] : []
  })
  pending.clear()
  if (!reads.length) return
  const count = ++readCount
  const threadIds = new Set<string>()
  const projectIds = new Set<string>()
  for (const { threadId, projectId } of reads) {
    if (threadId) threadIds.add(threadId)
    else projectIds.add(projectId)
  }
  void api.heads({ threadIds: [...threadIds], projectIds: [...projectIds] }).then((result) => {
    const now = Date.now()
    const shown = useBranchReads.getState()
    const changes: Record<string, BranchRead> = {}
    const failed: string[] = []
    for (const { key, threadId, projectId } of reads) {
      if ((shownRead.get(key) ?? 0) > count) continue
      const read = threadId ? fromThread(result.threads[threadId]) : fromProject(result.projects[projectId])
      if (!read) { failed.push(key); continue }
      shownRead.set(key, count)
      // A read that finds nothing changed leaves the card alone (no re-render), unless the Git panel read the project's
      // folder since: then this newer read is dated now, so the panel's older answer does not win over it.
      const panelAt = threadId ? 0 : useGitStatusStore.getState().entries[folderKey({ projectId, workspaceThreadId: null })!]?.fetchedAt ?? 0
      const known = shown[key]
      if (sameRead(read, known) && panelAt <= known.readAt) continue
      changes[key] = { ...read, readAt: now }
    }
    if (Object.keys(changes).length) useBranchReads.setState(changes)
    readAgain(failed)
  }, () => readAgain(reads.map(({ key }) => key)))
}

/** How long after a read that failed (a drive that did not answer, a service restarting) its cards are read again. */
export const FAILED_READ_AGAIN_MS = 5_000

/** Keys whose read failed, waiting for the one timer that reads them again. */
const failedKeys = new Set<string>()

/** A card whose read failed never stays blank or stale until something unrelated happens. */
function readAgain(keys: readonly string[]) {
  if (keys.length && !failedKeys.size) setTimeout(() => {
    const again = [...failedKeys].filter((key) => watched.has(key))
    failedKeys.clear()
    request(again)
  }, FAILED_READ_AGAIN_MS)
  for (const key of keys) failedKeys.add(key)
}

function watch(key: string, target: Target): () => void {
  const known = watched.get(key)
  if (known) known.count++
  else watched.set(key, { count: 1, target, stop: followFolder(target.threadId ? { threadId: target.threadId } : { projectId: target.projectId }, (changed) => {
    if (changed.has('git') || changed.has('folder')) request([key])
  }) })
  if (!useBranchReads.getState()[key]) request([key])
  return () => {
    const entry = watched.get(key)
    if (!entry || --entry.count > 0) return
    watched.delete(key)
    entry.stop()
  }
}

type FolderBranch = { repo: boolean; branch: string | null; detachedAt?: string }

/** Both places a project's branch is read from: the cards' reads and the Git panel's status. */
function subscribeFolderReads(onChange: () => void): () => void {
  const stopReads = useBranchReads.subscribe(onChange)
  const stopStatus = useGitStatusStore.subscribe(onChange)
  return () => {
    stopReads()
    stopStatus()
  }
}

/**
 * What a project's folder shows, from the newer of the cards' read (`key`) and the Git panel's status (`gitKey`), as
 * one string ('' while neither has it). Every row of a project reads it: as a string, a read or a status taken again
 * (each turn's end takes both) redraws none of them unless what they name changed.
 */
function folderReadOf(key: string, gitKey: string | null): string {
  const own = useBranchReads.getState()[key]
  const entry = gitKey ? useGitStatusStore.getState().entries[gitKey] : undefined
  const status = entry?.status
  let read: FolderBranch | undefined
  if (status && (!own || (entry.fetchedAt ?? 0) > own.readAt)) {
    const detached = status.isRepo && status.tracking === 'detached'
    read = { repo: status.isRepo, branch: status.isRepo ? status.branch : null, ...(detached ? { detachedAt: '' } : {}) }
  } else if (own) {
    read = { repo: Boolean(own.repo), branch: own.branch, ...(own.detachedAt !== undefined ? { detachedAt: own.detachedAt } : {}) }
  }
  return read ? JSON.stringify(read) : ''
}

/**
 * A project's folder (nothing to read when null): whether it is a Git repository and its branch; undefined until read.
 * The newer of the cards' read and the Git panel's status, read once if neither has it.
 */
export function useProjectFolderBranch(projectId: string | null): FolderBranch | undefined {
  const key = projectId ? projectKey(projectId) : null
  const gitKey = projectId ? folderKey({ projectId, workspaceThreadId: null }) : null
  const snapshot = () => (key ? folderReadOf(key, gitKey) : '')
  // The same read when drawn to a string (the warm start's copy of the sidebar).
  const read = useSyncExternalStore(subscribeFolderReads, snapshot, snapshot)

  useEffect(() => (key && projectId ? watch(key, { projectId }) : undefined), [key, projectId])

  return useMemo(() => (read ? (JSON.parse(read) as FolderBranch) : undefined), [read])
}

export interface ThreadBranch {
  /** The branch's name; for a detached HEAD, `detached` and the commit. */
  branch: string
  /** The branch is the thread's own worktree's, not its project folder's. */
  worktree: boolean
  /** HEAD names a commit, not a branch. */
  detached?: boolean
}

/** What a card names for a read: its branch, `detached <commit>` for a detached HEAD, else nothing. */
function named(read: { branch: string | null; detachedAt?: string }, worktree: boolean): ThreadBranch | undefined {
  if (read.branch) return { branch: read.branch, worktree }
  if (read.detachedAt !== undefined) return { branch: read.detachedAt ? `detached ${read.detachedAt}` : 'detached', worktree, detached: true }
  return undefined
}

/**
 * The branch a thread's card names, or undefined while unknown and where there is none: a thread without a project or
 * of another computer, a project that is not a Git repository, a folder with no branch checked out.
 */
export function useThreadBranch(thread: Pick<Thread, 'projectId' | 'node' | 'worktreeEnabled'>, threadId: string): ThreadBranch | undefined {
  const projectId = thread.projectId && !thread.node ? thread.projectId : null
  const folder = useProjectFolderBranch(projectId)
  // A thread that chose its project's folder has no worktree to look for; nor does one of a folder known to be without
  // Git. One whose project folder has not answered (a drive asleep) is still read: its worktree may be elsewhere.
  const key = projectId && thread.worktreeEnabled !== false && folder?.repo !== false ? threadKey(threadId, projectId) : null
  const own = useBranchReads((state) => (key ? state[key] : undefined))

  useEffect(() => (key && projectId ? watch(key, { projectId, threadId }) : undefined), [key, projectId, threadId])

  const projectBranch = folder?.repo ? named(folder, false) : undefined
  if (!key) return projectBranch
  // Until the worktree is read, nothing: the project's branch could be the wrong one.
  if (!own) return undefined
  if (own.project) return projectBranch
  return named(own, true)
}
