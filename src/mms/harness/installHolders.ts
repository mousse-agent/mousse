import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import type { InstallOwner } from '../../shared/harness/status'
import { windowsTreeKillCommand } from './stopProcesses'

/**
 * Before an owner's update replaces a CLI on Windows, the programs still running from its install
 * folder (issue #2264). Windows refuses to delete a running program, so WinGet fails with "Access is
 * denied" when any file of the package is still open: Codex's app-server is closed first, but a
 * helper it started (`codex-code-mode-host.exe`) can outlive it, and Codex can run outside Mousse.
 */

/** One process running a program from the install folder. */
export interface InstallHolder {
  pid: number
  ppid: number
  /** The program's file name (`codex.exe`). */
  name: string
}

/** Which of the holders Mousse may close, and which belong to another program. */
export interface SortedHolders {
  /** Started by Mousse (below its own process), or left behind by a parent that has exited. */
  closable: InstallHolder[]
  /** Running under another live program: a terminal, an editor, the CLI's own app. */
  outside: InstallHolder[]
}

/** How long closed holders may take to be gone. */
const HOLDERS_SETTLE_MS = 3_000

/**
 * The folder that holds only this package, for owners that give each package its own folder:
 * WinGet's `Packages\<id>_<source>` and Scoop's `apps\<name>`. Undefined for any other owner or
 * path (npm's folder holds every global package; a shim or link is not the package).
 */
export function packageFolder(owner: InstallOwner | undefined, path: string | undefined): string | undefined {
  if (!path) return undefined
  if (owner === 'winget') return /^(.*?[\\/]WinGet[\\/]Packages[\\/][^\\/]+)[\\/]/i.exec(path)?.[1]
  if (owner === 'scoop') return /^(.*?[\\/]scoop[\\/]apps[\\/][^\\/]+)[\\/]/i.exec(path)?.[1]
  return undefined
}

const WINDOWS_LIST_SCRIPT = [
  '$OutputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false',
  "$ErrorActionPreference = 'Stop'",
  "Get-CimInstance -ClassName Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.ExecutablePath }"
].join('; ')

/** Every process as pid, parent pid and program path (empty when Windows does not say). */
export interface RunningProcess {
  pid: number
  ppid: number
  path: string
}

export function parseRunningProcesses(stdout: string): RunningProcess[] {
  const listed: RunningProcess[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s?(.*)$/.exec(line)
    if (match) listed.push({ pid: Number(match[1]), ppid: Number(match[2]), path: match[3]!.trim() })
  }
  return listed
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 15_000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

/** Every running process on Windows; undefined when the list cannot be read. */
async function listRunning(): Promise<RunningProcess[] | undefined> {
  try {
    const listed = parseRunningProcesses(await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_LIST_SCRIPT]))
    return listed.length ? listed : undefined
  } catch {
    return undefined
  }
}

function inside(path: string, folder: string): boolean {
  const key = (value: string) => value.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  return key(path).startsWith(`${key(folder)}\\`)
}

/**
 * Sorts the processes running from `folder`. One below `self` (Mousse's process) was started by
 * Mousse. One whose parent has exited was left behind: it serves nobody, unless it is the CLI itself
 * (`cli`, its file name), which a person may have started from a window that has closed since.
 * Everything else runs under another program, and Mousse leaves it alone.
 */
export function sortHolders(listed: readonly RunningProcess[], folder: string, cli: string, self: number): SortedHolders {
  const byPid = new Map(listed.map((entry) => [entry.pid, entry]))
  const below = (entry: RunningProcess): boolean => {
    const seen = new Set<number>()
    for (let current: RunningProcess | undefined = entry; current && !seen.has(current.pid); current = byPid.get(current.ppid)) {
      if (current.ppid === self) return true
      seen.add(current.pid)
    }
    return false
  }
  const sorted: SortedHolders = { closable: [], outside: [] }
  for (const entry of listed) {
    if (!entry.path || entry.pid === self || !inside(entry.path, folder)) continue
    const holder = { pid: entry.pid, ppid: entry.ppid, name: basename(entry.path) }
    const orphan = !byPid.has(entry.ppid) && holder.name.toLowerCase() !== cli.toLowerCase()
    if (below(entry) || orphan) sorted.closable.push(holder)
    else sorted.outside.push(holder)
  }
  return sorted
}

/** The file names, each once, in the order found. */
function names(holders: readonly InstallHolder[]): string {
  return [...new Set(holders.map((holder) => holder.name))].join(', ')
}

export interface ReleaseFolderPorts {
  list?: () => Promise<RunningProcess[] | undefined>
  kill?: (pid: number) => Promise<void>
  self?: number
  settleMs?: number
  pollMs?: number
}

/**
 * Makes sure nothing runs from `folder` before the update replaces it: closes what Mousse may close
 * (with everything it started), waits for it to go, and throws a short message naming what is left.
 * When the process list cannot be read, the update goes ahead: its own error still says what failed.
 */
export async function releaseInstallFolder(folder: string, cli: string, label: string, ports: ReleaseFolderPorts = {}): Promise<void> {
  const list = ports.list ?? listRunning
  const self = ports.self ?? process.pid
  const kill = ports.kill ?? ((pid: number) => { const { file, args } = windowsTreeKillCommand(pid); return run(file, args).then(() => undefined, () => undefined) })
  const listed = await list()
  if (!listed) return
  const first = sortHolders(listed, folder, cli, self)
  if (first.outside.length) throw outsideError(label, first.outside)
  if (!first.closable.length) return
  for (const holder of first.closable) await kill(holder.pid)
  const deadline = Date.now() + (ports.settleMs ?? HOLDERS_SETTLE_MS)
  for (;;) {
    const now = await list()
    if (!now) return
    const left = sortHolders(now, folder, cli, self)
    if (left.outside.length) throw outsideError(label, left.outside)
    if (!left.closable.length) return
    if (Date.now() >= deadline) throw new Error(`Close ${label} first: Mousse could not close ${names(left.closable)}.`)
    await new Promise((resolve) => setTimeout(resolve, ports.pollMs ?? 200).unref?.())
  }
}

function outsideError(label: string, holders: readonly InstallHolder[]): Error {
  return new Error(`Close ${label} first: it is still running outside Mousse (${names(holders)}).`)
}
