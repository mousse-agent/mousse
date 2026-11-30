import { realpathSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { isInsidePath } from '../../files/pathGuard'
import { currentFolderEnvironment, sensitiveFolderHolding, type FolderRuleEnvironment } from '../../files/sensitiveFolders'

/**
 * A Windows network or device path (`\\host\share`, `\\?\C:\x`, `\\.\pipe\x`). Resolving one makes
 * this computer reach out to a host the caller names, and the lookup blocks until it answers.
 */
export function isNetworkOrDevicePath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && /^[\\/]{2}/.test(path)
}

/**
 * A path with a hidden folder in it (`~/.private-project`, `C:\$Recycle.Bin\x`): folder browsing for another computer
 * does not list these, so they cannot be opened or cloned into by naming them either.
 */
export function hasHiddenSegment(path: string): boolean {
  return path.split(/[\\/]+/).some((segment) => segment.startsWith('.') || segment.startsWith('$'))
}

/** Why another computer may not make `folders` (spellings of one folder: as given, and its real path) a project. */
export type RemoteFolderProblem =
  /** Inside the Mousse data folder, or a folder that holds it (a user's home folder does). */
  | { kind: 'data' }
  /** Holds credentials or settings (`sensitiveFolders`), is inside such a folder, or above one. */
  | { kind: 'sensitive'; holds: string }

/**
 * What keeps another computer from making a folder here a project: the data folder, which holds keys and every
 * profile's data, and the user's credentials and settings, which file tools in a thread there could read or change
 * without asking. `homes` are the Mousse data folders (the profile's and the installation's).
 */
export function remoteFolderProblem(
  folders: readonly string[],
  homes: readonly string[],
  rules: FolderRuleEnvironment = currentFolderEnvironment()
): RemoteFolderProblem | undefined {
  for (const home of homes) {
    let realHome = home
    try {
      realHome = realpathSync.native(home)
    } catch {
      // A home that cannot be resolved is still compared by its own path.
    }
    if ([home, realHome].some((root) => folders.some((folder) => isInsidePath(folder, root) || isInsidePath(root, folder))))
      return { kind: 'data' }
  }
  const holds = sensitiveFolderHolding(folders, rules)
  return holds ? { kind: 'sensitive', holds } : undefined
}

/** Why another computer may not save into a folder here; its words are `BOT_SETUP_REFUSALS`'. */
export type RemoteSaveFolderRefusal =
  | 'save_folder_missing'
  | 'save_folder_network'
  | 'save_folder_hidden'
  | 'save_folder_data'
  | 'save_folder_sensitive'

/**
 * A folder here that another computer names to save something new into (a bot's memory export), by its real path: a
 * full local path to a folder that is there, by the same rules as a folder it makes a project. Not a network or device
 * path, not hidden (browsing does not offer those), and not in or above the data folder or a folder that holds
 * credentials or settings (`remoteFolderProblem`). `path` is a full path.
 */
export function remoteSaveFolder(
  path: string,
  homes: readonly string[],
  rules: FolderRuleEnvironment = currentFolderEnvironment()
): { real: string } | { refused: RemoteSaveFolderRefusal } {
  if (isNetworkOrDevicePath(path)) return { refused: 'save_folder_network' }
  const lexical = resolve(path)
  // On Windows a ":" past the drive names a stream, a spelling of a folder the checks below would not know.
  if (process.platform === 'win32' && lexical.slice(2).includes(':')) return { refused: 'save_folder_missing' }
  let real: string
  try {
    real = realpathSync.native(lexical)
    if (!statSync(real).isDirectory()) return { refused: 'save_folder_missing' }
  } catch {
    return { refused: 'save_folder_missing' }
  }
  if (isNetworkOrDevicePath(real)) return { refused: 'save_folder_network' }
  if (hasHiddenSegment(lexical) || hasHiddenSegment(real)) return { refused: 'save_folder_hidden' }
  const problem = remoteFolderProblem([lexical, real], homes, rules)
  if (problem) return { refused: problem.kind === 'data' ? 'save_folder_data' : 'save_folder_sensitive' }
  return { real }
}
