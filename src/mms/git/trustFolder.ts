import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import { canonicalPathAsync, pathsOverlap } from '../lifecycle/canonicalPath'
import { assertGitAllowedAsync, type UserAction } from './gitPolicy'
import { runGit } from './gitProcess'

/** What Trust this folder did: added the folder to Git's `safe.directory`, or found it already trusted. */
export interface TrustFolderResult {
  path: string
  added: boolean
}

/**
 * Git for Windows writes a network folder as `%(prefix)///server/share/…` in its message and in the command it suggests;
 * that is the form `safe.directory` takes, so it is kept for Git, and read without the prefix to compare with a folder.
 */
const PREFIX = '%(prefix)/'
const asFolder = (path: string): string => path.startsWith(PREFIX) ? path.slice(PREFIX.length) : path

/**
 * Whether `path` can be written as one literal `safe.directory` value: an absolute folder, on one line, that Git does
 * not read as a pattern. `*` trusts every folder and a value ending in `/*` every folder under it, so a folder that is
 * itself named `*` is never written.
 */
export function literalSafeDirectory(path: string): boolean {
  if (!path.trim() || /[\r\n\0]/.test(path)) return false
  if (path === '*' || /[\\/]\*$/.test(path)) return false
  return isAbsolute(asFolder(path))
}

/**
 * Whether `path`, the folder Git refused, belongs to the project at `projectPath`: the project's folder, a folder in it,
 * or the repository folder that holds it, with links and junctions resolved on both sides (setup runs Git in the
 * project's real folder, so Git names that one). Trust this folder never trusts a folder another project's message named.
 */
export async function refusedFolderOfProject(path: string, projectPath: string): Promise<boolean> {
  if (!literalSafeDirectory(path)) return false
  try {
    const [refused, project] = await Promise.all([canonicalPathAsync(asFolder(path)), canonicalPathAsync(projectPath)])
    return pathsOverlap(refused, project)
  } catch {
    return false
  }
}

/**
 * The `safe.directory` values Git uses, from `git config --null --get-all`: an empty value clears those before it, as
 * Git reads the list.
 */
export function effectiveSafeDirectories(listing: string): string[] {
  let entries: string[] = []
  for (const value of listing.split('\0').slice(0, -1)) {
    if (value === '') entries = []
    else entries.push(value)
  }
  return entries
}

/**
 * Adds `path` to the person's global Git config as a `safe.directory`: the command Git itself suggests when it refuses a
 * folder another account owns, for that one folder. Runs only for the person's request (`action`), through the central
 * Git check; a folder Git already trusts by that list is left as it is, so pressing it twice adds nothing.
 *
 * `gitCwd` is where the refused Git ran: a relative `GIT_CONFIG_GLOBAL` is read from there, so the folder is written to
 * the same file that Git reads.
 */
export async function trustFolderForGit(path: string, action: UserAction, gitCwd?: string): Promise<TrustFolderResult> {
  if (!literalSafeDirectory(path)) throw new Error('Git named no folder Mousse can trust as it is.')
  // Run outside the refused repository, so its ownership plays no part in the command, unless a relative
  // `GIT_CONFIG_GLOBAL` names the file from where Git ran (Git's own suggestion runs there too).
  const named = process.env.GIT_CONFIG_GLOBAL
  const cwd = named && !isAbsolute(named) && gitCwd ? gitCwd : homedir()
  const read = ['config', '--global', '--null', '--get-all', 'safe.directory']
  await assertGitAllowedAsync({ cwd, args: read })
  const listed = await runGit(cwd, read)
  // Exit 1 with no output: nothing is listed yet.
  if (!listed.ok && listed.code !== 1) throw new Error(`Git couldn't read its safe.directory list: ${listed.output.trim() || `exit ${listed.code}`}`)
  const entries = listed.ok ? effectiveSafeDirectories(listed.stdout) : []
  if (entries.includes(path) || entries.includes('*')) return { path, added: false }
  const add = ['config', '--global', '--add', 'safe.directory', path]
  await assertGitAllowedAsync({ cwd, args: add, userRequested: action })
  const added = await runGit(cwd, add)
  if (!added.ok) throw new Error(`Git couldn't trust ${path}: ${added.output.trim() || `exit ${added.code}`}`)
  return { path, added: true }
}
