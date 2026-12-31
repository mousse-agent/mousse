import { randomBytes } from 'node:crypto'
import { basename, dirname, join, sep } from 'node:path'
import { plainFsPromises } from '../data/plainFs'
import { lifecycleGitAsync } from '../lifecycle/lifecycleGit'
import { canonicalPathAsync, pathsOverlap } from '../lifecycle/canonicalPath'
import { runReadOnlyGitAsync } from '../git/readOnlyGit'
import { LISTING_MAX_BUFFER } from '../git/runGitProcess'
import { IGNORED_LISTING_ARGS, measureIgnoredAsync, parseIgnoredListing } from './ignoredContent'
import { MOUSSE_CONTROL_FILE_PATHS } from './controlFiles'
import { isReservedInRepositoryFolder, worktreeContainers, worktreeRegistrationOf } from './worktreeLayout'

const { lstat, readdir, rename, rm } = plainFsPromises

/**
 * What the Storage page needs beyond the worktree list: the folders in Mousse's worktree folders that no record names,
 * what each holds, the ignored folders that keep a worktree from being saved, and the refs a deleted thread leaves
 * behind once its last saved worktree is forgotten.
 */

const CONTROL_FILES = new Set(MOUSSE_CONTROL_FILE_PATHS)

/** A folder in one of Mousse's worktree folders that no record on the worktree list names. */
export interface UnclaimedFolder {
  path: string
  /** Where it is, as the page shows it: `<container>/<name>`. */
  label: string
}

/**
 * Every folder in Mousse's worktree folders (its own and the chosen ones that are connected) that no record on the
 * worktree list names, whatever the record's state or profile (`listed`: the records' paths). A folder that holds a
 * listed worktree (a thread's folder with its worktree inside) is looked into, one level, so what sits beside the
 * worktree is found too. An empty folder, a link, and a worktree a save is deleting (renamed aside) are left out. Reads
 * only.
 */
export async function unclaimedFolders(home: string, listed: readonly string[]): Promise<UnclaimedFolder[]> {
  const listedReal = await Promise.all(listed.map((path) => canonicalPathAsync(path)))
  const found: UnclaimedFolder[] = []
  const visit = async (directory: string, label: string, depth: number): Promise<void> => {
    // A worktree renamed aside while its save deletes it: Mousse's own, finished by the next run (`finishSweepsAsync`).
    if (/^\..+\.sweep-[0-9a-f]+$/i.test(basename(directory))) return
    let stat
    try { stat = await lstat(directory) } catch { return }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return
    const real = await canonicalPathAsync(directory)
    if (listedReal.some((path) => path === real || pathsOverlap(path, real) && path.length < real.length)) return
    if (listedReal.some((path) => pathsOverlap(path, real))) {
      if (depth >= 1) return
      for (const name of await readdir(directory).catch(() => [] as string[])) await visit(join(directory, name), `${label}/${name}`, depth + 1)
      return
    }
    if (!await hasEntries(directory)) return
    found.push({ path: directory, label })
  }
  for (const { path: folder, kind } of await worktreeContainers(home)) {
    let names: string[]
    try { names = await readdir(folder) } catch { continue }
    for (const name of names.sort()) {
      // A repository's folder in a chosen worktree folder holds its agents' folder and its marker beside the worktrees.
      if (kind === 'folder' && isReservedInRepositoryFolder(name)) continue
      await visit(join(folder, name), `${kind === 'folder' ? basename(folder) : kind}/${name}`, 0)
    }
  }
  return found
}

async function hasEntries(directory: string): Promise<boolean> {
  try { return (await readdir(directory)).length > 0 } catch { return false }
}

/** What the page shows of a folder Mousse did not make. `worktree`: Git registers it as a linked worktree. */
export interface FolderFacts {
  worktree?: { commonDir: string; repositoryId: string }
  /** It has a Git repository of its own (a `.git` folder): removing it deletes that repository too. */
  repository: boolean
  branch?: string
  /** "Clean", "3 changed files", or empty when Git cannot read it. */
  status?: string
  /** The newest change time among its top-level entries (ms). */
  lastChangeAt?: number
}

export async function folderFacts(path: string): Promise<FolderFacts> {
  const facts: FolderFacts = { repository: false }
  const registration = await worktreeRegistrationOf(path)
  if (!('problem' in registration)) facts.worktree = { commonDir: registration.commonDir, repositoryId: registration.repositoryId }
  else facts.repository = Boolean((await lstat(join(path, '.git')).catch(() => undefined))?.isDirectory())
  if (facts.worktree || facts.repository) {
    const branch = await runReadOnlyGitAsync(path, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => undefined)
    if (branch?.status === 0) facts.branch = branch.stdout.trim() === 'HEAD' ? '' : branch.stdout.trim()
    const status = await runReadOnlyGitAsync(path, ['status', '--porcelain=v1', '-z', '--untracked-files=normal'], LISTING_MAX_BUFFER).catch(() => undefined)
    if (status?.status === 0) {
      const changed = status.stdout.split('\0').filter((entry) => entry.length > 3).length
      facts.status = changed ? `${changed} changed ${changed === 1 ? 'file' : 'files'}` : 'Clean'
    }
  }
  let newest = 0
  for (const name of await readdir(path).catch(() => [] as string[])) {
    if (name === '.git') continue
    const entry = await lstat(join(path, name)).catch(() => undefined)
    if (entry && entry.mtimeMs > newest) newest = entry.mtimeMs
  }
  if (newest) facts.lastChangeAt = newest
  return facts
}

/**
 * The ignored folders that keep the worktree at `path` from being saved, when it holds more ignored files than a save
 * takes (the 1,000-file and 16 MB limits) once the folders in `trimmed` are gone: every folder Git ignores as a whole.
 * Undefined when the limits are not what keeps it, or when leaving those folders out would still not be enough.
 */
export async function overLimitFolders(path: string, trimmed: readonly string[] = []): Promise<string[] | undefined> {
  const skip = new Set(trimmed)
  const listing = await runReadOnlyGitAsync(path, [...IGNORED_LISTING_ARGS], LISTING_MAX_BUFFER).catch(() => undefined)
  if (listing?.status !== 0) return undefined
  const ignored = parseIgnoredListing(listing.stdout).filter((entry) => !CONTROL_FILES.has(entry.replace(/\/$/, '')) && !skip.has(entry.replace(/\/$/, '')))
  const measured = await measureIgnoredAsync(path, ignored)
  if (!('tooLarge' in measured)) return undefined
  const folders = ignored.filter((entry) => entry.endsWith('/'))
  const files = ignored.filter((entry) => !entry.endsWith('/'))
  // What is left once the folders go must fit in a save.
  const rest = await measureIgnoredAsync(path, files)
  if ('tooLarge' in rest || 'refused' in rest || !folders.length) return undefined
  return folders.map((entry) => entry.slice(0, -1))
}

/**
 * What a confirmed Remove or Forget acts on, as the page listed it (`StorageWorktreeRow.confirm`): the folder's identity
 * (device and inode) and the ignored folders a save leaves out, or the save's commit. The action computes it again and
 * acts only when it is the same.
 */
export async function removeTarget(path: string, leaveOut: readonly string[] = []): Promise<string> {
  const stat = await lstat(path, { bigint: true })
  return JSON.stringify({ folder: `${stat.dev}:${stat.ino}`, leaveOut: [...leaveOut].sort() })
}
export const forgetTarget = (commit: string): string => JSON.stringify({ commit })

/**
 * Deletes a folder Mousse did not make, as the person confirmed: renamed aside in its own folder first (so nothing finds
 * it half deleted), then deleted without following links. A folder that is or holds a mount (on another device than the
 * folder it is in, or in the Linux mount table, `mounts`) is refused: deleting it would reach into another drive. A
 * folder another program holds open on Windows fails the rename and is left as it is.
 */
export async function deleteFolder(path: string, mounts: readonly string[] | undefined): Promise<void> {
  const stat = await lstat(path)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${path} is not a folder`)
  const real = await canonicalPathAsync(path)
  if (stat.dev !== (await lstat(dirname(path))).dev || mounts?.some((mount) => mount === real || mount.startsWith(real + sep))) throw new Error(`${basename(path)} is or holds a mount, so it is not removed`)
  const aside = join(dirname(path), `.${basename(path)}.mousse-remove-${randomBytes(4).toString('hex')}`)
  try { await rename(path, aside) }
  catch (error) { throw new Error(`${basename(path)} could not be removed: files in it may be in use (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})`) }
  await rm(aside, { recursive: true, force: true, maxRetries: 3 })
}

/**
 * The refs of a deleted thread in the repository whose common folder is `commonDir`, which nothing needs once its last
 * saved worktree is forgotten: its pins (`refs/mousse/threads/<id>/`), its publish (`refs/mousse/published/<id>`) and what
 * older versions kept of its retired worktrees (`refs/mousse/lifecycle/<profile>/<id>/`). The results its subagent work
 * left (`refs/mousse/delegations/<id>/`) stay: a parent thread's result notice names them. Each is deleted only while it
 * still names what was read. Returns how many.
 */
export async function dropThreadRefs(commonDir: string, profileId: string, threadIds: readonly string[]): Promise<number> {
  const patterns = threadIds.flatMap((id) => [`refs/mousse/threads/${id}/`, `refs/mousse/published/${id}`, `refs/mousse/lifecycle/${profileId}/${id}/`])
  if (!patterns.length) return 0
  const listed = await lifecycleGitAsync(commonDir, ['for-each-ref', '--format=%(refname) %(objectname)', ...patterns], undefined, LISTING_MAX_BUFFER)
  const refs = listed.split(/\r?\n/).filter(Boolean).map((line) => line.split(' ') as [string, string])
    // `refs/mousse/published/<id>` also matches `refs/mousse/published/<id>/…`; only the thread's own name counts.
    .filter(([ref]) => threadIds.some((id) => ref === `refs/mousse/published/${id}` || [`refs/mousse/threads/${id}/`, `refs/mousse/lifecycle/${profileId}/${id}/`].some((prefix) => ref.startsWith(prefix))))
  if (!refs.length) return 0
  await lifecycleGitAsync(commonDir, ['update-ref', '--stdin'], ['start', ...refs.map(([ref, oid]) => `delete ${ref} ${oid}`), 'prepare', 'commit', ''].join('\n'))
  return refs.length
}
