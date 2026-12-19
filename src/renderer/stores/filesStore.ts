import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import type { HandedFileType } from '../../shared/handedFiles'

/**
 * A file a reply of another computer's thread handed the person, opened read-only in the Files panel. It is read from
 * that computer by the reply and the file's id (`thread.handedFile`), never by its path, so it may lie outside the
 * thread's folder.
 */
export interface HandedFileTarget {
  threadId: string
  messageId: string
  fileId: string
  name: string
  /** Its path on that computer: shown, and what tells its kind; never read here. */
  path: string
  size?: number
  type?: HandedFileType
}

export interface FileTabTarget {
  path: string
  /** Present only when the file was opened outside the thread's folder. */
  root?: string
  /** Present only for a handed file of another computer's thread, which is read by its ids and never by `path`. */
  handed?: HandedFileTarget
}

/** Starts with a character no file path has, so no file of a folder is taken for a handed one. */
const HANDED_TAB_PREFIX = '\0handed:'
const HANDED_TYPES: ReadonlySet<string> = new Set<HandedFileType>(['image', 'pdf', 'text', 'document', 'other'])

/**
 * The tab of a handed file: unique per reply and file, so two handed files of the same name are two tabs. Its last
 * part is the file's name, which the tab shows.
 */
export function handedFileTabPath(file: Pick<HandedFileTarget, 'messageId' | 'fileId' | 'name'>): string {
  const name = file.name.replace(/[\\/]/g, '_') || file.fileId
  return `${HANDED_TAB_PREFIX}${encodeURIComponent(file.messageId)}:${encodeURIComponent(file.fileId)}/${name}`
}

/** A tab of a handed file: never read from disk, even when its target was lost. */
export function isHandedFileTabPath(path: string): boolean {
  return path.startsWith(HANDED_TAB_PREFIX)
}

/** A handed file's target from an open-file link, or undefined when it is not a whole one. */
export function handedFileTarget(value: unknown): HandedFileTarget | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { threadId, messageId, fileId, name, path, size, type } = value as Record<string, unknown>
  if (typeof threadId !== 'string' || !threadId || typeof messageId !== 'string' || !messageId
    || typeof fileId !== 'string' || !fileId || typeof name !== 'string' || typeof path !== 'string' || !path) return undefined
  return {
    threadId, messageId, fileId, name, path,
    ...(typeof size === 'number' ? { size } : {}),
    ...(typeof type === 'string' && HANDED_TYPES.has(type) ? { type: type as HandedFileType } : {})
  }
}

export interface FileWorkspaceSnapshot {
  openPaths: string[]
  activePath: string | null
  targets?: Record<string, FileTabTarget>
}

interface FileWorkspaceState {
  workspaces: Record<string, FileWorkspaceSnapshot>
  openFile: (scope: string, path: string, target?: FileTabTarget, fromBrowsedFolder?: boolean) => void
  rememberTarget: (scope: string, path: string, target: FileTabTarget) => void
  mergeFileAlias: (scope: string, alias: string, path: string) => void
  activateFile: (scope: string, path: string) => void
  /** Hides the preview: the files stay open, and picking one shows it again. */
  deactivateFile: (scope: string) => void
  closeFile: (scope: string, path: string) => void
}

const EMPTY_WORKSPACE: FileWorkspaceSnapshot = { openPaths: [], activePath: null }

/** Files state follows the backend profile and thread checkout, not the visible action tab. */
export function fileWorkspaceScope(
  profileId?: string | null,
  threadId?: string | null,
  projectId?: string | null
): string {
  return `${profileId || 'default'}::${projectId || 'no-project'}::${threadId || 'no-thread'}`
}

export function openFileInSnapshot(snapshot: FileWorkspaceSnapshot, path: string): FileWorkspaceSnapshot {
  return {
    ...snapshot,
    openPaths: snapshot.openPaths.includes(path) ? snapshot.openPaths : [...snapshot.openPaths, path],
    activePath: path
  }
}

export function closeFileInSnapshot(snapshot: FileWorkspaceSnapshot, path: string): FileWorkspaceSnapshot {
  const index = snapshot.openPaths.indexOf(path)
  if (index < 0) return snapshot
  const openPaths = snapshot.openPaths.filter((candidate) => candidate !== path)
  let activePath = snapshot.activePath
  if (activePath === path) activePath = openPaths[Math.min(index, openPaths.length - 1)] ?? null
  const { targets } = snapshot
  if (!targets || !Object.hasOwn(targets, path)) return { ...snapshot, openPaths, activePath }
  const nextTargets = { ...targets }
  delete nextTargets[path]
  return { openPaths, activePath, targets: nextTargets }
}

export function fileTabTarget(workspace: FileWorkspaceSnapshot | undefined, path: string): FileTabTarget | undefined {
  const targets = workspace?.targets
  return targets && Object.hasOwn(targets, path) ? targets[path] : undefined
}

function current(state: FileWorkspaceState, scope: string): FileWorkspaceSnapshot {
  return state.workspaces[scope] ?? EMPTY_WORKSPACE
}

export const useFileWorkspaceStore = create<FileWorkspaceState>()(persist(
  (set) => ({
    workspaces: {},
    openFile: (scope, path, target, fromBrowsedFolder) => set((state) => {
      const workspace = current(state, scope)
      const next = openFileInSnapshot(workspace, path)
      const previous = fileTabTarget(workspace, path)
      // A handed file opened again is read again: its new target tells its tab to.
      if (target && (target.handed || !workspace.openPaths.includes(path) || (fromBrowsedFolder && target.root && !previous?.root))) {
        next.targets = { ...workspace.targets, [path]: target }
      }
      return { workspaces: { ...state.workspaces, [scope]: next } }
    }),
    rememberTarget: (scope, path, target) => set((state) => {
      const workspace = current(state, scope)
      if (!workspace.openPaths.includes(path) || Object.hasOwn(workspace.targets ?? {}, path)) return state
      const next = { ...workspace, targets: { ...workspace.targets, [path]: target } }
      return { workspaces: { ...state.workspaces, [scope]: next } }
    }),
    mergeFileAlias: (scope, alias, path) => set((state) => {
      const workspace = current(state, scope)
      if (!workspace.openPaths.includes(alias) || !workspace.openPaths.includes(path)) return state
      const next = closeFileInSnapshot(workspace, alias)
      if (workspace.activePath === alias) next.activePath = path
      return { workspaces: { ...state.workspaces, [scope]: next } }
    }),
    activateFile: (scope, path) => set((state) => {
      const workspace = current(state, scope)
      if (!workspace.openPaths.includes(path)) return state
      return { workspaces: { ...state.workspaces, [scope]: { ...workspace, activePath: path } } }
    }),
    deactivateFile: (scope) => set((state) => {
      const workspace = current(state, scope)
      if (workspace.activePath === null) return state
      return { workspaces: { ...state.workspaces, [scope]: { ...workspace, activePath: null } } }
    }),
    closeFile: (scope, path) => set((state) => ({
      workspaces: { ...state.workspaces, [scope]: closeFileInSnapshot(current(state, scope), path) }
    }))
  }),
  {
    name: 'mousse-files-workspaces-v2',
    storage: createJSONStorage(() => localStorage),
    partialize: (state) => ({ workspaces: state.workspaces })
  }
))
