import { constants, realpathSync } from 'node:fs'
import { lstat, open, readlink, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix, relative, sep, win32 } from 'node:path'
import type { ReviewFileSide, ReviewRange } from '../../shared/review'
import type { TurnFilePresence, TurnFileRead, TurnFileResult } from '../../shared/turnFiles'
import { isNetworkOrDevicePath } from '../bridge/remote/remoteFolders'
import { waitForFolderAccess } from '../files/folderAccess'
import { isInsidePath } from '../files/pathGuard'
import { realPathOrAncestor } from '../files/realPath'
import { isGitName } from '../files/routedGuard'
import { sensitiveFolderContaining, type FolderRuleEnvironment } from '../files/sensitiveFolders'
import { checkRepoPrograms, guardedGit } from './repoPrograms'
import { readFileVersions, readOpenFile } from './reviewDiff'

/**
 * The absolute path of `path` as an agent wrote it: as given when absolute, else inside the thread's `folder`. Null
 * for a relative path of a thread with no folder.
 */
export function turnFilePath(path: string, folder: string | null, platform: NodeJS.Platform = process.platform): string | null {
  const paths = platform === 'win32' ? win32 : posix
  if (paths.isAbsolute(path)) return paths.resolve(path)
  return folder ? paths.resolve(folder, path) : null
}

/** Whether one of `written` (the thread's written paths, as `writtenFilePaths` gives them) is `target`. */
export function threadWroteFile(written: readonly string[], target: string, folder: string | null, platform: NodeJS.Platform = process.platform): boolean {
  const key = (path: string) => (platform === 'win32' ? path.toLowerCase() : path)
  const wanted = key(target)
  return written.some((path) => {
    const resolved = turnFilePath(path, folder, platform)
    return resolved !== null && key(resolved) === wanted
  })
}

function realOrSelf(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

/** Whether a segment of `path` is Git's own folder (`.git`, on Windows also under its other spellings). */
function inGitFolder(path: string): boolean {
  return path.split(/[\\/]+/).some((segment) => isGitName(segment))
}

/**
 * Whether another of the user's computers may read `path`, a file the thread's agent wrote (absolute, already matched
 * against the thread's writes): why not (`refusal`), or the real path that was checked (`approved`), which a read of
 * the file's content must still find there (`readTurnFileContent`). A window of this computer reads any such file; a
 * routed call is also refused
 * - a network share or a Windows device path, which would make this computer reach out to (and sign in to) a host;
 * - a file inside Git's own folder (`.git`), as written or by its real path;
 * - a file whose path as written, or its real path with every link and junction followed, lies in a folder of the
 *   user's sign-ins and keys (`sensitiveFolders`), as the routed Files and review reads are;
 * - a file the same way in Mousse's data folders (`dataFolders`: this computer's keys and every profile), unless it is
 *   in the thread's own `folder` both as written and by its real path. A worktree is kept in the data folder by
 *   default off Windows, and the routed Files and review reads open its files too; a `..` or a link that leads out of
 *   it into the data folder is still refused.
 * The content that is then read never follows a link at the file itself, and a folder link that leaves the file's
 * repository reads as absent (`readFileVersions`).
 */
export async function routedTurnFileCheck(
  path: string,
  thread: { folder: string | null; dataFolders: readonly string[] },
  environment?: FolderRuleEnvironment
): Promise<{ refusal: string } | { approved: string }> {
  const refused = (refusal: string) => ({ refusal })
  if (isNetworkOrDevicePath(path, environment?.platform)) return refused('A file on a network share opens only on the computer that runs the thread.')
  // A drive that stopped answering fails the call at once instead of hanging the daemon on the lookup.
  await waitForFolderAccess([dirname(path)])
  let real: string
  try {
    real = realPathOrAncestor(path)
  } catch (error) {
    return refused(error instanceof Error ? error.message : String(error))
  }
  const spellings = [path, real]
  if (spellings.some(inGitFolder)) return refused('Git’s own files (.git) open only on the computer that runs the thread.')
  // `path` has no `..` left (`turnFilePath`); the real paths are compared exactly, as the routed guard does.
  const realFolder = thread.folder === null ? null : realOrSelf(thread.folder)
  const inOwnFolder = thread.folder !== null && realFolder !== null && isInsidePath(path, thread.folder) && isInsidePath(real, realFolder, false)
  for (const folder of thread.dataFolders) {
    const data = [folder, realOrSelf(folder)]
    if (!spellings.some((spelling) => data.some((place) => isInsidePath(spelling, place)))) continue
    // Only a thread folder kept inside the data folder is let through, never one that holds the data folder.
    const keptThere = inOwnFolder && data.some((place) => isInsidePath(realFolder, place) && !isInsidePath(place, realFolder))
    if (!keptThere) return refused('That file is in the Mousse data folder, so another computer cannot reach it.')
  }
  for (const spelling of spellings) {
    const holds = sensitiveFolderContaining(spelling, environment)
    if (holds) return refused(`That folder holds ${holds}, so another computer cannot reach it.`)
  }
  return { approved: real }
}

/**
 * A plain file's content as it is now (`read: 'file'`), bounded as the review reads a file: binary or too large said
 * instead; null when nothing or no file is at `path`, or when it is inside Git's own folder; a link at the file as its
 * link text, never followed. With `approved` (a routed call: the real path `routedTurnFileCheck` allowed) the file is
 * opened first and read only when it is that same file (device and inode), so a link or folder swapped after the
 * check reads nothing.
 */
export async function readTurnFileContent(path: string, approved?: string): Promise<ReviewFileSide> {
  if (inGitFolder(path) || (approved !== undefined && inGitFolder(approved))) return null
  const absent = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
  try {
    const entry = await lstat(path)
    if (entry.isSymbolicLink()) {
      const target = await readlink(path)
      return { content: target, size: Buffer.byteLength(target), symlink: true }
    }
    if (!entry.isFile()) return null
  } catch (error) {
    if (absent(error)) return null
    throw error
  }
  let handle
  try {
    // Never through a link that took the file's place since, where the system can refuse one; the inode check covers the rest.
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch (error) {
    if (absent(error) || (error as NodeJS.ErrnoException).code === 'ELOOP') return null
    throw error
  }
  try {
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile()) return null
    if (approved !== undefined) {
      const checked = await stat(approved, { bigint: true }).catch(() => null)
      if (!checked || checked.dev !== opened.dev || checked.ino !== opened.ino)
        throw new Error('The file changed while it was being opened. Try again.')
    }
    return await readOpenFile(handle)
  } finally {
    await handle.close()
  }
}

/**
 * Where a file a thread's agent wrote stands, read without changing anything (`review.turnFile`). `path` is absolute;
 * the caller has already checked that the thread's Edit or Write calls name it. `read` says how much comes back
 * (`TurnFileRead`): `exists` only whether something is at the path, without Git; `file` adds a plain file's content
 * (`readTurnFileContent`, bound to `approved` for a routed call).
 *
 * The file's own repository is found from its folder, so a file outside the thread's folder is compared with the
 * last commit of whatever repository holds it. Its Git commands run with the repository's programs turned off, as
 * every Git command Mousse runs does (`repoPrograms`). Anything Git cannot answer leaves the file `plain`.
 */
export async function locateTurnFile(path: string, read?: TurnFileRead, approved?: string): Promise<TurnFileResult | TurnFilePresence> {
  // A drive that stopped answering fails the call at once instead of hanging the daemon on the stat.
  await waitForFolderAccess([dirname(path)])
  const plain = async (): Promise<TurnFileResult> =>
    read === 'file' ? { kind: 'plain', path, file: await readTurnFileContent(path, approved) } : { kind: 'plain', path }
  try {
    const entry = await lstat(path)
    if (read === 'exists') return { kind: 'present', path }
    if (!entry.isFile() && !entry.isSymbolicLink()) return await plain()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return { kind: 'missing', path }
    throw error
  }
  let change: Change | null
  try {
    change = await changeOf(path)
  } catch {
    change = null
  }
  if (!change) return await plain()
  try {
    return { kind: 'diff', path, version: await readFileVersions(change.root, change.range, change.gitPath) }
  } catch {
    return await plain()
  }
}

interface Change {
  root: string
  gitPath: string
  range: ReviewRange
}

/** The file's repository, its path there and the range to compare, when Git has a change to show for it. */
async function changeOf(path: string): Promise<Change | null> {
  const folder = dirname(path)
  await checkRepoPrograms(folder)
  const top = (await guardedGit(folder).raw(['rev-parse', '--show-toplevel'])).trim()
  if (!top) return null
  // Both sides through their real paths: a link in either (macOS's /tmp, a Windows junction) must not move the file outside.
  const root = await realpath(top)
  const relativePath = relative(root, join(await realpath(folder), basename(path)))
  if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) return null
  const gitPath = relativePath.split(sep).join('/')
  if (root !== top) await checkRepoPrograms(root)
  const git = guardedGit(root)
  // `!!` is an ignored file, nothing at all is a file that matches the last commit: neither has a change to show.
  const status = await git.raw(['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=all', '--ignore-submodules=all', '--', `:(literal)${gitPath}`])
  if (!status || status.startsWith('!!')) return null
  const head = (await git.raw(['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => '')).trim()
  return { root, gitPath, range: { from: head ? { kind: 'commit', sha: head } : null, to: { kind: 'worktree' } } }
}
