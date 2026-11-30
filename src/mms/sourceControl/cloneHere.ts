import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { mkdir, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { UserAction } from '../git/gitPolicy'
import type { ExecutableRunner } from '../git/ghRunner'
import { execRunner } from '../git/ghRunner'
import { DomainRpcError } from '../protocol/domainRegistry'
import { hasHiddenSegment, isNetworkOrDevicePath, remoteFolderProblem } from '../bridge/remote/remoteFolders'
import type { FolderRuleEnvironment } from '../files/sensitiveFolders'
import type { Project } from '../../shared/types'

/** What `cloneHere` needs of the profile: its GitHub clone, its projects, and its data folders. */
export interface CloneHereServices {
  clone(input: { repository: string; destination: string }, userRequested: UserAction): Promise<string>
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
}

export interface CloneHereResult {
  project: Project
  /** The branch the checkout is on, when the one asked for was there and is now checked out. */
  branch?: string
}

const refuse = (message: string) => new DomainRpcError('project_refused', message)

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
 * Clones a repository into a new folder on this computer and adds it as a project, for a window on another computer.
 * The folders the clone goes in are made when they are not there yet; the new folder must not exist, or be empty, and
 * must be one that computer could open as a project (`remoteFolderProblem`). With `branch`, the checkout moves to it
 * when the remote has it, and stays on the default branch otherwise. A clone that fails leaves nothing of its own: Git
 * removes the folder it was making, and the folders this call made go too, innermost first, each only while it is empty
 * (another clone into the same new folder may have put its project there meanwhile).
 */
export async function cloneHere(
  input: { repository: string; path: string; branch?: string },
  services: CloneHereServices,
  userRequested: UserAction
): Promise<CloneHereResult> {
  const path = input.path.trim()
  if (!path || path.includes('\0')) throw refuse('Choose a folder for the clone.')
  if (isNetworkOrDevicePath(path)) throw refuse('Network and device paths cannot be used from another computer.')
  if (!isAbsolute(path)) throw refuse('Choose a folder for the clone, by its full path.')
  const lexical = resolve(path)
  // On Windows a ":" past the drive names a stream: `gcloud::$INDEX_ALLOCATION` is the folder `gcloud`, spelled so the
  // checks below, which compare names, would not know it.
  if (process.platform === 'win32' && lexical.slice(2).includes(':')) throw refuse('A folder name cannot have ":" in it.')
  const parent = dirname(lexical)
  if (parent === lexical) throw refuse('Pick a folder, not the root of the disk.')
  const { real: realBase, missing } = existingAncestor(parent)
  if (isNetworkOrDevicePath(realBase)) throw refuse('Network and device paths cannot be used from another computer.')
  const destination = join(realBase, ...missing, basename(lexical))
  // A hidden folder is not offered when browsing, so naming one does not clone into it or make it either.
  const full = services.fullControl === true
  if (!full && (hasHiddenSegment(lexical) || hasHiddenSegment(destination))) throw refuse('Hidden folders cannot be used from another computer.')
  const problem = full ? undefined : remoteFolderProblem([lexical, destination], services.homes, services.rules)
  if (problem?.kind === 'data') throw refuse('That folder is part of the Mousse data folder, or contains it.')
  if (problem) throw refuse(`That folder holds ${problem.holds}, or is inside or above a folder that does, so another computer cannot use it.`)
  const existed = existsSync(destination)
  if (existed && readdirSync(destination).length > 0) throw refuse('That folder is not empty. Choose a new or empty folder.')

  // The outermost folder this call made, when the folder it goes in was not there.
  let made: string | undefined
  if (missing.length > 0) {
    try {
      made = await mkdir(dirname(destination), { recursive: true })
    } catch {
      throw refuse('The folder it goes in cannot be made on this computer.')
    }
  }
  const unmake = () => (made ? removeEmptyFolders(dirname(destination), made) : Promise.resolve())
  try {
    await services.clone({ repository: input.repository, destination }, userRequested)
  } catch (error) {
    await unmake()
    throw error
  }
  try {
    let branch: string | undefined
    if (input.branch) {
      try {
        // Git makes the branch from the remote's when it has one; with none, the clone stays on its default branch.
        await (services.run ?? execRunner)('git', ['checkout', input.branch], { cwd: destination, userRequested })
        branch = input.branch
      } catch {
        branch = undefined
      }
    }
    const project = services.openProject(destination)
    return { project, ...(branch ? { branch } : {}) }
  } catch (error) {
    // Nothing half made: the folders this call made go, and an empty folder that was there is left empty.
    await rm(destination, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)
    await unmake()
    if (existed) await mkdir(destination, { recursive: true }).catch(() => undefined)
    throw error
  }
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
