import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { pathsOverlap } from '../lifecycle/canonicalPath'
import { assertGitAllowedAsync, type UserAction } from './gitPolicy'
import { runGit } from './gitProcess'

/** What Trust this folder did: added the folder to Git's `safe.directory`, or found it already there. */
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
 * Whether `path`, the folder Git refused, belongs to the project at `projectPath`: the project's folder, a folder in it,
 * or the repository folder that holds it. Trust this folder never trusts a folder another project's message named.
 */
export function refusedFolderOfProject(path: string, projectPath: string): boolean {
  try {
    return pathsOverlap(resolve(asFolder(path)), resolve(projectPath))
  } catch {
    return false
  }
}

/**
 * Adds `path` to the person's global Git config as a `safe.directory`: the command Git itself suggests when it refuses a
 * folder another account owns, for that one folder. Runs only for the person's request (`action`), through the central
 * Git check; a folder already listed is left as it is, so pressing it twice adds nothing.
 */
export async function trustFolderForGit(path: string, action: UserAction): Promise<TrustFolderResult> {
  if (!path.trim() || /[\r\n\0]/.test(path)) throw new Error('Git named no folder to trust.')
  // Run outside the refused repository, so its ownership plays no part in the command.
  const cwd = homedir()
  const read = ['config', '--global', '--get-all', 'safe.directory']
  await assertGitAllowedAsync({ cwd, args: read })
  const listed = await runGit(cwd, read)
  // Exit 1 with no output: nothing is listed yet.
  if (!listed.ok && listed.code !== 1) throw new Error(`Git couldn't read its safe.directory list: ${listed.output.trim() || `exit ${listed.code}`}`)
  const entries = listed.ok ? listed.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : []
  if (entries.includes(path) || entries.includes('*')) return { path, added: false }
  const add = ['config', '--global', '--add', 'safe.directory', path]
  await assertGitAllowedAsync({ cwd, args: add, userRequested: action })
  const added = await runGit(cwd, add)
  if (!added.ok) throw new Error(`Git couldn't trust ${path}: ${added.output.trim() || `exit ${added.code}`}`)
  return { path, added: true }
}
