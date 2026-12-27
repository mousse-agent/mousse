import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * Directories whose files hold secrets or private request data.
 *
 * On POSIX the mode bits do the work (`0700` here, `0600` on the files). On Windows those bits mean nothing and a
 * new folder inherits its parent's access list, which on many drives lets other accounts read or replace files.
 * `ensurePrivateDirectory` removes the inherited entries and grants the folder to the current account (and
 * SYSTEM) only, with inheritance to what is created inside, including the temporary files of a replacement. What is
 * already inside is set back to inheriting that list, which also repairs files an older Mousse left with an empty one.
 * It throws when that cannot be done, so a caller never stores a secret where others can read it.
 */

const SYSTEM_SID = '*S-1-5-18'
const restricted = new Set<string>()
/** When a refused read last tried to repair a folder: a repair that fails is not run again on every read. */
const readRepairs = new Map<string, number>()
const READ_REPAIR_RETRY_MS = 60_000
let currentSid: string | undefined

function systemExecutable(name: string): string {
  const windowsRoot = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows'
  if (!/^[a-z]:[\\/]/i.test(windowsRoot)) throw new Error('Windows system directory must be an absolute local path.')
  const system32 = realpathSync.native(join(windowsRoot, 'System32'))
  const executable = realpathSync.native(join(system32, name))
  if (!executable.toLowerCase().startsWith(system32.toLowerCase())) throw new Error('Windows utility is outside the system directory.')
  return executable
}

function currentUserSid(): string {
  if (currentSid) return currentSid
  const out = execFileSync(systemExecutable('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 15_000 })
  const sid = /"(S-1-[\d-]+)"\s*$/m.exec(out.trim())?.[1]
  if (!sid) throw new Error('Could not read the current Windows account.')
  currentSid = sid
  return sid
}

function icacls(...args: string[]): void {
  execFileSync(systemExecutable('icacls.exe'), [...args, '/Q'], { windowsHide: true, stdio: 'pipe', timeout: 30_000 })
}

/**
 * Makes everything inside `directory` inherit its access list and nothing else. Granting the folder's `(OI)(CI)`
 * entries to files directly leaves them an empty list no one can read. Folder by folder instead of icacls' `/T`, which
 * follows links to folders outside; `/L` keeps a linked file's target as it is.
 */
function inheritInside(directory: string): void {
  icacls(join(directory, '*'), '/reset', '/L')
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) inheritInside(join(directory, entry.name))
  }
}

/** Creates `directory` and makes it private to this account. */
export function ensurePrivateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') return
  const target = resolve(directory)
  if (restricted.has(target)) return
  if (lstatSync(target).isSymbolicLink()) throw new Error(`Private folder is a link: ${target}`)
  try {
    // The folder first, so what is inside never inherits a wider list.
    icacls(target, '/inheritance:r', '/grant:r', `*${currentUserSid()}:(OI)(CI)F`, `${SYSTEM_SID}:(OI)(CI)F`)
    inheritInside(target)
  } catch (error) {
    throw new Error(`Cannot make ${target} private to this Windows account.`, { cause: error })
  }
  restricted.add(target)
}

/**
 * Reads a file of a private folder. On Windows a refused read repairs the folder's access, at most once a minute, and
 * tries again; a file that still can't be read throws, so a caller can tell it from an absent one.
 */
export function readPrivateFile(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    const directory = resolve(dirname(path))
    if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) throw error
    if (Date.now() - (readRepairs.get(directory) ?? -Infinity) < READ_REPAIR_RETRY_MS) throw error
    readRepairs.set(directory, Date.now())
    ensurePrivateDirectory(directory)
    return readFileSync(path, 'utf8')
  }
}
