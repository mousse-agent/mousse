import { useEffect, useRef } from 'react'
import type { FileChangeKind, FilesChangedEvent, FollowedFolder, GitScope } from '../../shared/types'
import { isQualifiedId } from '../../shared/threadRef'
import { useAppStore } from '../stores/appStore'

/**
 * The one way this window learns that files changed (`files.changed`), whoever changed them. Whatever shows a folder
 * follows it here while it is on screen and reads it again when told; nothing else keeps a timer for it.
 *
 * The service watches exactly the folders this window names, and none while the window is hidden. Once a folder's watch
 * is up its followers read once more, for what changed since their first read. The one safety net is `nameAgain`: when
 * the window gets focus, shows or has its connection back, every folder is covered again and what is on screen is read
 * once. A thread of another computer needs no naming: its changes come on the stream that brings its messages.
 */

export type FilesChangedListener = (changed: ReadonlySet<FileChangeKind>) => void

interface Follower { folder: FollowedFolder; changed: FilesChangedListener }

/** Within this, the reasons to name every folder again count as one. */
const AGAIN_MS = 20
const EVERYTHING: ReadonlySet<FileChangeKind> = new Set<FileChangeKind>(['files', 'git', 'search'])
const followers = new Set<Follower>()
const listeners = new Set<(event: FilesChangedEvent) => void>()
/** The folders the service watches for this window, as last named to it. */
let named = new Set<string>()
let naming: ReturnType<typeof setTimeout> | undefined
/** Changes may have been missed: the next naming covers every folder again, and all that is shown is read again. */
let missed = false
let stopListening: Array<(() => void) | undefined> | null = null

/** The folder Git state or a file search is read from; null when there is none. */
export function followedFolder(scope: Pick<GitScope, 'projectId' | 'workspaceThreadId'>): FollowedFolder | null {
  if (scope.workspaceThreadId) return { threadId: scope.workspaceThreadId, files: true }
  return scope.projectId ? { projectId: scope.projectId, files: true } : null
}

/**
 * The folders a file search answers from: the thread's own, or its project's while the thread has none. The project's
 * is only named (`files` off), so it is not watched in full for a thread with its own worktree. A thread of another
 * computer brings all of its changes itself.
 */
export function searchedFolders(threadId: string | null | undefined, projectId: string | null | undefined): FollowedFolder[] {
  return [...(threadId ? [{ threadId, files: true }] : []), ...(projectId && !(threadId && isQualifiedId(threadId)) ? [{ projectId, files: !threadId }] : [])]
}

const ofAnotherComputer = ({ threadId, projectId }: FollowedFolder): boolean => isQualifiedId(threadId ?? projectId ?? '')

/** A project here has events of its own, so one that a thread working in its folder has too is not heard twice. */
const about = (folder: FollowedFolder, event: FilesChangedEvent): boolean => Boolean((folder.threadId && folder.threadId === event.threadId) || (folder.root && folder.root === event.root)
  || (folder.projectId && folder.projectId === event.projectId && (!event.threadId || ofAnotherComputer(folder))))

const sameFolder = ({ threadId, projectId, root }: FollowedFolder): string => JSON.stringify([threadId, projectId, root])

/** Every folder followed, once each, with all that its followers want of it. */
function wanted(): Map<string, FollowedFolder> {
  const folders = new Map<string, FollowedFolder>()
  if (document.hidden) return folders
  for (const { folder } of followers) {
    if (ofAnotherComputer(folder)) continue
    const known = folders.get(sameFolder(folder))
    const paths = [...new Set([...known?.paths ?? [], ...folder.paths ?? []])].sort()
    folders.set(sameFolder(folder), { ...folder, files: Boolean(known?.files || folder.files), ...(paths.length ? { paths } : {}) })
  }
  return folders
}

async function name(): Promise<void> {
  naming = undefined
  // A test's page may be gone by now.
  if (typeof document === 'undefined') return
  const state = useAppStore.getState()
  // The warm start does not know its profile, so the service could not find its threads.
  if (!state.profileReady && state.warmView !== null) return
  const again = missed
  missed = false
  const folders = wanted()
  const before = again ? new Set<string>() : named
  const now = named = new Set([...folders.values()].map((folder) => JSON.stringify(folder)))
  // One that failed (no connection) is named again when the window has its connection back.
  await window.mousse?.fs?.follow?.([...folders.values()], again).catch((error) => {
    console.warn('The folders on screen could not be followed:', error)
    if (named === now) named = new Set()
  })
  const fresh = new Set([...folders].filter(([, folder]) => !before.has(JSON.stringify(folder))).map(([key]) => key))
  const elsewhere = again && !document.hidden
  for (const { folder, changed } of [...followers]) if (fresh.has(sameFolder(folder)) || (elsewhere && ofAnotherComputer(folder))) changed(EVERYTHING)
}

function nameSoon(wait = 0): void {
  naming ??= setTimeout(() => void name(), wait)
}

/** A window that comes back shows, gets focus and may reconnect, one after the other: that is one time. */
function nameAgain(): void {
  missed = true
  nameSoon(AGAIN_MS)
}

function listen(): void {
  if (stopListening) return
  const { mousse } = window
  document.addEventListener('visibilitychange', nameAgain)
  window.addEventListener('focus', nameAgain)
  stopListening = [
    mousse?.fs?.onChanged?.((event) => {
      for (const listener of [...listeners]) listener(event)
      const changed = new Set(event.changed)
      for (const follower of [...followers]) if (about(follower.folder, event)) follower.changed(changed)
    }),
    mousse?.app?.onWindowReconnected?.(nameAgain),
    mousse?.app?.onServiceConnectionChanged?.((state) => { if (state === 'ready') nameAgain() }),
    useAppStore.subscribe((state, previous) => { if (state.profileReady !== previous.profileReady || state.profileId !== previous.profileId) nameAgain() }),
    () => document.removeEventListener('visibilitychange', nameAgain),
    () => window.removeEventListener('focus', nameAgain)
  ]
}

/** Tells `changed` when `folder` changes, until the returned function runs. */
export function followFolder(folder: FollowedFolder, changed: FilesChangedListener): () => void {
  listen()
  const follower = { folder, changed }
  followers.add(follower)
  nameSoon()
  return () => { if (followers.delete(follower)) nameSoon() }
}

/** {@link followFolder} while the component shows `folders`; none while null. */
export function useFilesChanged(folders: FollowedFolder | readonly FollowedFolder[] | null, changed: (changed: ReadonlySet<FileChangeKind>, folder: FollowedFolder) => void): void {
  const latest = useRef(changed)
  latest.current = changed
  const key = JSON.stringify(folders === null ? [] : [folders].flat())
  useEffect(() => {
    const stops = (JSON.parse(key) as FollowedFolder[]).map((folder) => followFolder(folder, (kinds) => latest.current(kinds, folder)))
    return () => { for (const stop of stops) stop() }
  }, [key])
}

/** Every change the service tells this window of, whether or not anything here follows its folder. */
export function onFilesChanged(listener: (event: FilesChangedEvent) => void): () => void {
  listen()
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** A test's fresh start. */
export function forgetFollowedFolders(): void {
  for (const stop of stopListening ?? []) stop?.()
  stopListening = null
  followers.clear()
  listeners.clear()
  clearTimeout(naming)
  naming = undefined
  missed = false
  named = new Set()
}
