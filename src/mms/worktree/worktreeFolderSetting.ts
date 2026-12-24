import { join, resolve } from 'node:path'
import type { WorktreeFolderEntry } from '../../shared/settings'
import type { WorktreeFolderStatus } from '../../shared/storage'
import type { SettingsStore } from '../settings/SettingsStore'
import { checkWorktreeFolder, folderConnected, setWorktreeFolders, shortWorktreeRoot, worktreeFolderStillNeeded } from './worktreeLayout'
import { removeSparesIn, tidySpares } from './spareWorktree'
import type { WorktreeList } from './WorktreeList'

/** What Settings → Storage shows of the worktree folder. Each folder is looked at once its volume answers, never waited on. */
export async function worktreeFolderStatus(settings: SettingsStore, home: string, profileHome = home): Promise<WorktreeFolderStatus> {
  const { worktreeFolder, previousWorktreeFolders } = settings.get().storage
  return {
    folder: worktreeFolder?.path ?? null,
    // On Windows new worktrees go to the profile's short folder by default (`shortWorktreeRoot`).
    defaultFolder: shortWorktreeRoot(profileHome)?.path ?? join(home, 'repositories'),
    connected: worktreeFolder ? await folderConnected(worktreeFolder.path) : true,
    previous: await Promise.all(previousWorktreeFolders.map(async (entry) => ({ folder: entry.path, connected: await folderConnected(entry.path) })))
  }
}

/**
 * The person chose where new worktrees go: `folder`, checked and marked first (`checkWorktreeFolder`), or null for
 * Mousse's own. Worktrees already made stay where they are: the folder they are in stays known, so they stay Mousse's,
 * while it is not connected, holds anything of Mousse's, or any record names a path in it (`namedPaths`).
 */
export async function chooseWorktreeFolder(settings: SettingsStore, profileHome: string, home: string, folder: string | null, namedPaths: () => Promise<string[]>): Promise<WorktreeFolderStatus> {
  const { worktreeFolder, previousWorktreeFolders } = settings.get().storage
  // A folder chosen before keeps the id it was chosen with.
  const stored = folder === null ? [] : [worktreeFolder, ...previousWorktreeFolders].filter((entry): entry is WorktreeFolderEntry => Boolean(entry) && resolve(entry!.path) === resolve(folder)).map((entry) => entry.id)
  const next = folder === null ? null : await checkWorktreeFolder(folder, home, stored)
  const candidates: WorktreeFolderEntry[] = []
  for (const entry of [worktreeFolder, ...previousWorktreeFolders]) if (entry && entry.path !== next?.path && !candidates.some((other) => other.path === entry.path)) candidates.push(entry)
  const named = await namedPaths()
  // A folder is not kept known for a spare alone.
  for (const { path } of candidates) await removeSparesIn(home, path, profileHome)
  const previous: WorktreeFolderEntry[] = []
  for (const candidate of candidates) if (await worktreeFolderStillNeeded(candidate, named)) previous.push(candidate)
  const saved = settings.set({ storage: { worktreeFolder: next, previousWorktreeFolders: previous } })
  setWorktreeFolders(profileHome, saved.storage)
  void tidySpares(home)
  return await worktreeFolderStatus(settings, home, profileHome)
}

/**
 * Every worktree path on the worktree list, whatever its state (a saved one comes back to its path): a chosen folder
 * that holds any of them stays known. Every worktree Mousse makes is on the list (`WorktreeList`).
 */
export async function recordedWorktreePaths(list: Pick<WorktreeList, 'list'>): Promise<string[]> {
  return (await list.list()).map((record) => record.path)
}
