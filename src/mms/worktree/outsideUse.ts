import { execFile } from 'node:child_process'
import { readdir, readFile, readlink } from 'node:fs/promises'
import { canonicalPathSync, pathWithin } from '../lifecycle/canonicalPath'

/**
 * The programs of this user working in folders now, by each one's current folder: a terminal, a dev server or a build the
 * person runs in the worktree of an idle thread, which Mousse knows nothing of. What Mousse started shows here too.
 *
 * Only the current folder is looked at, not open files, so a program started elsewhere that has one file open in the folder
 * (a log being followed, a database viewer) is missed. Reading open files takes some 20 times as long (0.8 s for 28,000 of
 * them), and on a real computer it named dozens of worktrees nobody worked in, by files Mousse's own programs held open.
 */

/** One look, asked per folder. */
export interface OutsideUse { in(folder: string): string | undefined }

/** A running program: its name as the system tells it, and its current folder as a real path. */
export interface RunningProgram { pid: number; name: string; folder: string }

const LSOF_TIMEOUT_MS = 10_000

/**
 * Throws when the look failed, so that is never taken for "nobody". Windows tells no other program's current folder and
 * refuses to rename one that is in use, so nothing is read there.
 */
export async function readOutsideUse(platform: NodeJS.Platform = process.platform): Promise<OutsideUse> {
  if (platform === 'win32') return { in: () => undefined }
  const programs = await (platform === 'linux' ? readProc() : readLsof())
  // Our own process is always there to be seen: a look without it saw nothing of the others either.
  if (!programs.some(({ pid }) => pid === process.pid)) throw new Error('Could not check which programs are running')
  // Many programs share a folder: the first in each is enough to name.
  const byFolder = new Map<string, string>()
  for (const { pid, name, folder } of programs) if (pid !== process.pid && !byFolder.has(folder)) byFolder.set(folder, name)
  return {
    in(folder) {
      const root = canonicalPathSync(folder)
      for (const [at, name] of byFolder) if (pathWithin(root, at)) return `${name} is running in this folder`
      return undefined
    }
  }
}

/** What a program that ends meanwhile, and one whose folder may not be read, as another user's, answer. */
const NOT_READ = ['ENOENT', 'ESRCH', 'EACCES', 'EPERM']

/** Linux. */
async function readProc(): Promise<RunningProgram[]> {
  const pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name))
  const programs = await Promise.all(pids.map(async (pid) => {
    try {
      // A folder deleted under the program reads `<path> (deleted)`.
      const folder = (await readlink(`/proc/${pid}/cwd`)).replace(/ \(deleted\)$/, '')
      // Node calls its first thread `MainThread` or `node-MainThread`, and that is what the system then calls the program.
      const name = (await readFile(`/proc/${pid}/comm`, 'utf8')).trim().replace(/-?MainThread$/, '') || 'node'
      return [{ pid: Number(pid), name, folder }]
    } catch (error) { if (NOT_READ.includes((error as NodeJS.ErrnoException).code ?? '')) return []; throw error }
  }))
  return programs.flat()
}

/** macOS, which has no `/proc`. In a UTF-8 locale, or `lsof` writes other letters as `\xc3\xa9`; away from any worktree itself. */
function readLsof(): Promise<RunningProgram[]> {
  return new Promise((settle, reject) => {
    execFile('lsof', ['-w', '-a', '-u', String(process.getuid!()), '-d', 'cwd', '-F', 'pcn'], {
      cwd: '/', env: { ...process.env, LC_ALL: 'en_US.UTF-8' }, timeout: LSOF_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8'
    }, (error, stdout) => {
      // It exits 1 when a program ended meanwhile, and what it printed holds. Stopped or not started, the list is not whole.
      if (error && typeof error.code !== 'number') reject(new Error('Could not check which programs are running', { cause: error }))
      else settle(parseLsofPrograms(stdout))
    })
  })
}

/** `lsof -d cwd -F pcn`: for each program the lines `p<pid>`, `c<name>`, `fcwd` and `n<folder>`. */
export function parseLsofPrograms(stdout: string): RunningProgram[] {
  const programs: RunningProgram[] = []
  let pid = 0
  let name = ''
  for (const line of stdout.split('\n')) {
    const value = line.slice(1)
    if (line[0] === 'p') pid = Number(value)
    else if (line[0] === 'c') name = value
    else if (line[0] === 'n') programs.push({ pid, name, folder: value })
  }
  return programs
}
