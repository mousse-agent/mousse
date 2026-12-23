import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, type BigIntStats } from 'node:fs'
import { mkdir, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { UserAction } from '../git/gitPolicy'
import { execRunner, processMessage, type ExecutableRunner } from '../git/ghRunner'
import { DomainRpcError } from '../protocol/domainRegistry'
import { hasHiddenSegment, isNetworkOrDevicePath, remoteFolderProblem } from '../bridge/remote/remoteFolders'
import type { FolderRuleEnvironment } from '../files/sensitiveFolders'
import type { Live } from '../git/GitService'
import { CLONE_SILENCE_MS, type CloneFollow } from '../git/GitHubService'
import { cloneProgressOf } from '../git/cloneOutput'
import type { GitLine } from '../git/gitProcess'
import { cloneFailureReason, cloneFailureText, cloneVerdict } from '../../shared/cloneFailure'
import type { CloneProgress } from '../../shared/cloneProgress'
import { redactSecrets } from '../../shared/errors'
import { redactGitText } from '../../shared/gitText'
import type { Project } from '../../shared/types'

/** What `cloneHere` needs of the profile: its GitHub clone, its projects, and its data folders. */
export interface CloneHereServices {
  clone(input: { repository: string; destination: string }, userRequested: UserAction, follow: CloneFollow): Promise<string>
  openProject(path: string): Project
  /** The Mousse data folders (the profile's and the installation's), which no project may be in or hold. */
  homes: readonly string[]
  rules?: FolderRuleEnvironment
  run?: ExecutableRunner
  /**
   * The asking device has Full control here (`BridgeCaller.fullControl`): shell access as the owner already, so the
   * hidden, credential, home and Mousse-data folder rules are skipped. Network and device paths stay refused.
   */
  fullControl?: boolean
  /** A window of this computer asks: any folder its user can write to will do, on a network drive too. */
  local?: boolean
  /** Where the clone reports how far it is, and what stops it. */
  live?: Pick<Live, 'signal' | 'line' | 'progress' | 'stopCancelling'>
}

export interface CloneHereResult {
  project: Project
  /** The branch the checkout is on, when the one asked for was there and is now checked out. */
  branch?: string
}

const refuse = (message: string) => new DomainRpcError('project_refused', message)

/** How many of Git's last lines a failure carries: as many as an error's details keep (`safeErrorDetails`). */
const FAILURE_LINES = 16

/**
 * What Git printed, without its progress and without secrets, its end last. Progress goes first and each line is
 * redacted alone: redacting shortens a long text at its end, which is where Git says why it failed.
 */
function gitOutputOf(error: unknown): string[] {
  const tokens = [process.env.GH_TOKEN, process.env.GITHUB_TOKEN, process.env.GH_ENTERPRISE_TOKEN, process.env.GITHUB_ENTERPRISE_TOKEN]
    .filter((token): token is string => Boolean(token))
  return stripVTControlCharacters(processMessage(error).replace(/^GitHub clone failed: /, '')).replace(/\r/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .split('\n')
    .filter((line) => line.trim() && !(cloneProgressOf(line) && !line.trim().startsWith('Cloning into ')))
    .map((line) => redactGitText(redactSecrets(line, tokens)).trim())
}

function cloneFailure(error: unknown): DomainRpcError {
  const lines = gitOutputOf(error)
  const stalled = [error, (error as { cause?: unknown } | undefined)?.cause].some((link) => (link as { stalled?: unknown } | undefined)?.stalled === true)
  const reason = stalled ? 'stalled' : cloneFailureReason(lines.join('\n'))
  return new DomainRpcError('clone_failed', cloneFailureText(reason, undefined, cloneVerdict(lines)), { reason, gitOutput: lines.slice(-FAILURE_LINES) })
}

const entryAt = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false })

function sameDirectory(current: BigIntStats | undefined, expected: BigIntStats): boolean {
  return current?.isDirectory() === true && current.dev === expected.dev && current.ino === expected.ino
}

function emptyDestination(path: string): BigIntStats | undefined {
  try {
    const entry = entryAt(path)
    if (!entry) return undefined
    if (!entry.isDirectory()) throw refuse('Choose a normal folder for the clone.')
    if (readdirSync(path).length > 0) throw refuse('That folder is not empty. Choose a new or empty folder.')
    return entry
  } catch (error) {
    if (error instanceof DomainRpcError) throw error
    throw refuse('That folder could not be read on this computer.')
  }
}

function publish(staged: string, destination: string, initial: BigIntStats | undefined): void {
  let removed: BigIntStats | undefined
  try {
    const parent = dirname(destination)
    if (relative(parent, realpathSync.native(parent)) || !entryAt(staged)?.isDirectory()) {
      throw refuse('The folder the clone goes in changed.')
    }
    const current = emptyDestination(destination)
    if (initial ? !sameDirectory(current, initial) : current !== undefined) {
      throw refuse('That folder changed while Git was cloning. Choose a new or empty folder.')
    }
    if (initial) {
      // Windows cannot rename a directory over an empty one. rmdir also refuses any entries added since the check.
      rmdirSync(destination)
      removed = initial
    }
    // Both folders are on the same volume. The rename cannot replace a file or a directory with files in it.
    renameSync(staged, destination)
  } catch (error) {
    if (removed) {
      // Restore the empty folder if the move failed. mkdir leaves anything that arrived meanwhile alone.
      try { mkdirSync(destination, { mode: Number(removed.mode & 0o777n) }) } catch { /* already replaced or inaccessible */ }
    }
    if (error instanceof DomainRpcError) throw error
    throw refuse('Git finished cloning, but the clone could not be moved into that folder. Choose a new or empty folder and try again.')
  }
}

/**
 * The deepest folder of `folder` and its parents that exists here, by its real path, and the names under it that do
 * not exist yet (outermost first). A file in the way, or a disk that is not there, is refused.
 */
function existingAncestor(folder: string): { real: string; missing: string[] } {
  const missing: string[] = []
  for (let current = folder; ; ) {
    let real: string
    try {
      real = realpathSync.native(current)
    } catch (error) {
      const up = dirname(current)
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || up === current) throw refuse('The folder it goes in cannot be made on this computer.')
      missing.unshift(basename(current))
      current = up
      continue
    }
    if (!statSync(real).isDirectory()) throw refuse('Part of that path is a file, not a folder.')
    return { real, missing }
  }
}

/**
 * Clones a repository into a new folder on this computer and adds it as a project, for a window here or on another
 * computer.
 * The folders the clone goes in are made when they are not there yet; the new folder must not exist, or be empty, and
 * must be one another computer could open as a project when one asks (`remoteFolderProblem`). With `branch`, the checkout moves to it
 * when the remote has it, and stays on the default branch otherwise. Git works in a temporary sibling folder, so a
 * failed or cancelled clone leaves nothing at the chosen path and does not block another attempt there.
 */
export async function cloneHere(
  input: { repository: string; path: string; branch?: string },
  services: CloneHereServices,
  userRequested: UserAction
): Promise<CloneHereResult> {
  const path = input.path.trim()
  if (!path || path.includes('\0')) throw refuse('Choose a folder for the clone.')
  if (!services.local && isNetworkOrDevicePath(path)) throw refuse('Network and device paths cannot be used from another computer.')
  if (!isAbsolute(path)) throw refuse('Choose a folder for the clone, by its full path.')
  const lexical = resolve(path)
  // On Windows a ":" past the drive names a stream: `gcloud::$INDEX_ALLOCATION` is the folder `gcloud`, spelled so the
  // checks below, which compare names, would not know it.
  if (process.platform === 'win32' && lexical.slice(2).includes(':')) throw refuse('A folder name cannot have ":" in it.')
  const parent = dirname(lexical)
  if (parent === lexical) throw refuse('Pick a folder, not the root of the disk.')
  const { real: realBase, missing } = existingAncestor(parent)
  if (!services.local && isNetworkOrDevicePath(realBase)) throw refuse('Network and device paths cannot be used from another computer.')
  const destination = join(realBase, ...missing, basename(lexical))
  // A hidden folder is not offered when browsing, so naming one does not clone into it or make it either.
  const full = services.fullControl === true || services.local === true
  if (!full && (hasHiddenSegment(lexical) || hasHiddenSegment(destination))) throw refuse('Hidden folders cannot be used from another computer.')
  const problem = full ? undefined : remoteFolderProblem([lexical, destination], services.homes, services.rules)
  if (problem?.kind === 'data') throw refuse('That folder is part of the Mousse data folder, or contains it.')
  if (problem) throw refuse(`That folder holds ${problem.holds}, or is inside or above a folder that does, so another computer cannot use it.`)
  const initial = emptyDestination(destination)
  const destinationParent = dirname(destination)
  const live = services.live
  const cancelled = (): void => { if (live?.signal?.aborted) throw new DomainRpcError('git_cancelled', 'The clone was cancelled.') }
  // What was downloaded stays known through the steps after it, which report no size.
  let received: number | undefined
  const report = (progress: CloneProgress): void => {
    received = progress.receivedBytes ?? received
    live?.progress(received === undefined ? progress : { ...progress, receivedBytes: received })
  }
  const onLine = (line: GitLine): void => {
    const progress = cloneProgressOf(line.text)
    if (progress) report(progress)
    else live?.line(line)
  }
  const follow: CloneFollow = { onLine, ...(live?.signal ? { signal: live.signal } : {}) }
  report({ stage: 'checking' })
  let made: string | undefined
  let scratch: { path: string; entry: BigIntStats } | undefined
  let published = false
  try {
    try {
      if (missing.length > 0) made = await mkdir(destinationParent, { recursive: true })
      if (relative(destinationParent, realpathSync.native(destinationParent))) throw refuse('The folder the clone goes in changed.')
      const path = mkdtempSync(join(destinationParent, '.mousse-clone-'))
      scratch = { path, entry: lstatSync(path, { bigint: true }) }
    } catch (error) {
      if (error instanceof DomainRpcError) throw error
      throw refuse('A temporary folder for the clone could not be made on this computer.')
    }
    const staged = join(scratch.path, 'checkout')
    try {
      await services.clone({ repository: input.repository, destination: staged }, userRequested, follow)
    } catch (error) {
      cancelled()
      throw cloneFailure(error)
    }
    cancelled()
    const branch = await switchBranch(staged, input.branch, services.run ?? execRunner, userRequested, follow).catch((error: unknown) => {
      cancelled()
      throw error
    })
    // Nothing is awaited from here until the folder is in place, so a cancel is either seen here or refused.
    cancelled()
    live?.stopCancelling()
    report({ stage: 'finishing' })
    if (!sameDirectory(entryAt(scratch.path), scratch.entry)) throw refuse('The temporary folder for the clone changed.')
    publish(staged, destination, initial)
    published = true
    try {
      const project = services.openProject(destination)
      return { project, ...(branch ? { branch } : {}) }
    } catch {
      // The clone is complete and visible. It may already contain the user's work, or be registered in memory.
      throw new DomainRpcError('project_registration_failed', 'Git finished cloning, but Mousse could not add it as a project. Open the cloned folder as an existing project.')
    }
  } finally {
    if (scratch) await removeScratch(scratch)
    if (made && !published) await removeEmptyFolders(destinationParent, made)
  }
}

async function switchBranch(path: string, branch: string | undefined, run: ExecutableRunner, userRequested: UserAction, follow: CloneFollow): Promise<string | undefined> {
  if (!branch) return undefined
  try {
    // `switch` can find a remote branch like `checkout` can, and only accepts a branch, never a file path.
    await run('git', ['switch', '--progress', '--', branch], { cwd: path, userRequested, env: { LC_ALL: 'C' }, silenceMs: CLONE_SILENCE_MS, ...follow })
    return branch
  } catch (error) {
    if ((error as { code?: unknown } | undefined)?.code === 128 && processMessage(error) === `fatal: invalid reference: ${branch}`) {
      return undefined
    }
    throw cloneFailure(error)
  }
}

async function removeScratch(scratch: { path: string; entry: BigIntStats }): Promise<void> {
  try {
    if (sameDirectory(entryAt(scratch.path), scratch.entry)) await rm(scratch.path, { recursive: true, force: true, maxRetries: 3 })
  } catch { /* A failed cleanup must keep the original error and the final path usable. */ }
}

/**
 * Removes `innermost` and the folders above it up to `outermost`, innermost first, each only when it is empty: the first
 * one that is not (or cannot be removed) stops it, since the ones above hold it. Nothing outside `outermost` is touched;
 * `outermost` may be written as Windows' `mkdir` returns it, with its long-path prefix (`\\?\C:\...`).
 */
export async function removeEmptyFolders(innermost: string, outermost: string): Promise<void> {
  const top = resolve(outermost.replace(/^\\\\\?\\/, ''))
  let folder = resolve(innermost)
  for (;;) {
    const below = relative(top, folder)
    if (below.startsWith('..') || isAbsolute(below)) return
    try {
      await rmdir(folder)
    } catch {
      return
    }
    if (below === '') return
    folder = dirname(folder)
  }
}

/** A branch name as Git takes it, from another computer's draft. */
export function validBranch(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || value.length > 250 || !/^[A-Za-z0-9._/-]+$/.test(value) || value.startsWith('-') || value.includes('..') || value.endsWith('/') || value.endsWith('.lock')) {
    throw new DomainRpcError('invalid_params', 'branch is not a branch name')
  }
  return value
}
