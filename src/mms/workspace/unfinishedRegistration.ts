import { readdir, readFile, realpath, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { withOwnedBranches } from '../git/gitPolicy'
import { branchReflogIdentity } from '../git/branchReflogIdentity'
import { deleteVerifiedBranchAsync, lifecycleReadAsync, readDirectLifecycleRefAsync } from '../lifecycle/lifecycleGit'

/**
 * What a stopped or failed `git worktree add` leaves in the repository, and which of it is Mousse's.
 *
 * Git makes `<common>/worktrees/<name>`, writes `locked` in it, and only then the worktree's folder with its `.git` file,
 * `gitdir`, `commondir`, `HEAD` and settings. Mousse has it write {@link provisionMark} into `locked`, so from Git's first
 * file on a registration says which provision made it. Once Mousse has recorded the registration it takes the lock off.
 * The branch carries the same mark in the first entry of its reflog.
 */
export function provisionMark(operationId: string): string {
  return `mousse: provision ${operationId}`
}

/** What `worktree add --no-checkout` writes into the registration. An `index`, or anything else, came from someone using it. */
const WRITTEN_BY_ADD = new Set(['locked', 'gitdir', 'gitdir.lock', 'commondir', 'HEAD', 'HEAD.lock', 'config.worktree', 'config.worktree.lock', 'refs', 'logs', 'info'])

const missing = (error: NodeJS.ErrnoException): undefined => { if (error.code !== 'ENOENT') throw error; return undefined }
const entries = (path: string): Promise<string[] | undefined> => readdir(path).catch(missing)

async function carriesMark(adminDir: string, operationId: string): Promise<boolean> {
  return (await readFile(join(adminDir, 'locked'), 'utf8').catch(() => '')).trim() === provisionMark(operationId)
}

/** Takes Mousse's own lock off a registration it has recorded. Someone else's lock stays. */
export async function unlockRegistration(adminDir: string, operationId: string): Promise<void> {
  if (await carriesMark(adminDir, operationId)) await unlink(join(adminDir, 'locked')).catch(missing)
}

/**
 * Removes the registration a provision's `git worktree add` left, and the folder whose `.git` file names it, when both
 * hold only what Git wrote. False when they stay: a file in the folder, an index, a ref, or a folder that is not where Git
 * made it (moved, or on a disk that is not there now). A folder that does not name the registration is not touched, and
 * nothing is when a part can't be read (rejects). Called under the repository's lease, once that Git has exited.
 */
export async function removeUnfinishedRegistration(commonDir: string, worktreePath: string, operationId: string): Promise<boolean> {
  const registrations = join(commonDir, 'worktrees')
  for (const name of await entries(registrations) ?? []) {
    const adminDir = join(registrations, name)
    if (!await carriesMark(adminDir, operationId)) continue
    if ((await entries(adminDir))?.some((entry) => !WRITTEN_BY_ADD.has(entry)) || (await entries(join(adminDir, 'refs')))?.length) return false
    if (!await removeFolder(worktreePath, adminDir)) return false
    // The mark goes last, so a removal that is cut short can still be proven and finished.
    // `gitdir` goes first: with it, a folder that is gone would be taken for a moved one.
    await rm(join(adminDir, 'gitdir'), { force: true })
    for (const entry of await entries(adminDir) ?? []) if (entry !== 'locked') await rm(join(adminDir, entry), { recursive: true, force: true })
    await unlink(join(adminDir, 'locked'))
    await rmdir(adminDir)
  }
  return true
}

/**
 * Removes the folder whose `.git` file names `adminDir`. False when that folder holds anything else, and so stays, or is
 * not where Git made it. Only a file that is not there counts as missing: a folder nobody can read may hold anything.
 */
async function removeFolder(worktreePath: string, adminDir: string): Promise<boolean> {
  const dotGit = join(worktreePath, '.git')
  // Git makes the folder, writes `gitdir`, then the folder's `.git` file, then `commondir`.
  const gitdir = await readFile(join(adminDir, 'gitdir'), 'utf8').catch(missing)
  if (gitdir !== undefined) {
    const folder = await realpath(worktreePath).catch(missing)
    if (!folder || await realpath(dirname(resolve(adminDir, gitdir.trim()))).catch(missing) !== folder) return false
  }
  const pointer = await readFile(dotGit, 'utf8').catch(missing)
  if (pointer === undefined) return !(await entries(adminDir))?.includes('commondir')
  // Git writes the file in one go: a stop leaves it whole or empty.
  const named = pointer && await realpath(resolve(worktreePath, pointer.replace(/^gitdir:\s*/, '').trim())).catch(missing)
  if (pointer && named !== await realpath(adminDir)) return gitdir === undefined
  if ((await entries(worktreePath))?.length !== 1) return false
  await unlink(dotGit)
  try {
    await rmdir(worktreePath)
    return true
  } catch {
    // Something was written into it just now: it stays the worktree it was, with that in it.
    await writeFile(dotGit, pointer, { flag: 'wx' }).catch(() => {})
    return false
  }
}

/**
 * Deletes the branch a provision made, while it is still at `head`. The mark proves it; a branch without it stays. So does
 * any with a Git older than 2.34, which answers `update-ref --stdin` only once it ends: the delete would wait 30 seconds.
 */
export async function removeUnusedProvisionBranch(checkoutPath: string, commonDir: string, branch: string, head: string, operationId: string): Promise<void> {
  const ref = `refs/heads/${branch}`
  const made = (): boolean => branchReflogIdentity(commonDir, ref, { message: provisionMark(operationId), creation: true }) !== undefined
  const [major, minor] = (await lifecycleReadAsync(checkoutPath, ['version'])).match(/\d+/g)!.map(Number) as [number, number]
  if (major < 2 || (major === 2 && minor < 34)) return
  if (await readDirectLifecycleRefAsync(checkoutPath, ref) !== head) return
  await withOwnedBranches([branch], () => deleteVerifiedBranchAsync(checkoutPath, ref, head, made))
}
