import { execFile } from 'node:child_process'
import type { WindowsProviderTree } from './windowsProviderProcess'
import { descendantsOf, killProcessTree } from './processTree.mjs'
import { anchoredTree, readProcessEntries, startDisproved, type ProcessEntry } from '../git/stoppedGitTree'

/**
 * Stop's last resort for the commands an agent runs (issue #417). A runtime ends the command it is
 * running when its turn is interrupted, but not always: Codex keeps a command it runs as a
 * background terminal after `turn/interrupt`, and a Claude Code process that does not exit leaves
 * its shells. Stop gives the runtime `STOP_GRACE_MS` to end them, then kills what is left with
 * everything it started.
 */

/** How long Stop gives a runtime to end a running command after interrupting it, before the command is killed. */
export const STOP_GRACE_MS = 1_500
/** After a kill, how long the killed processes may take to be gone before they count as survivors. */
export const STOP_SETTLE_MS = 1_000
/**
 * How long one look at the process list may take while Stop ends a tree: as long as the synchronous reads it replaced
 * allowed. Nothing waits on it but the Stop itself, so a busy computer's slow `ps` still finds the tree.
 */
export const STOP_LIST_TIMEOUT_MS = 5_000

/** The process list Stop's reaper reads by default. */
function stopProcessList(): Promise<ProcessEntry[] | undefined> {
  return readProcessEntries(STOP_LIST_TIMEOUT_MS)
}

/** One process with its parent and full command line. */
export interface ListedProcess {
  pid: number
  ppid: number
  command: string
}

const WINDOWS_LIST_SCRIPT = [
  '$OutputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false',
  "$ErrorActionPreference = 'Stop'",
  "Get-CimInstance -ClassName Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ($_.CommandLine -replace '[\\r\\n]+', ' ') }"
].join('; ')

/** The command that lists every process as `pid ppid command line`, one per line. */
export function processListCommand(platform: NodeJS.Platform = process.platform): { file: string; args: string[] } {
  if (platform === 'win32') return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_LIST_SCRIPT] }
  // `-ww`: the whole command line, however long.
  return { file: 'ps', args: ['-A', '-ww', '-o', 'pid=,ppid=,args='] }
}

/** The command that ends `pid` and everything below it on Windows. */
export function windowsTreeKillCommand(pid: number): { file: string; args: string[] } {
  return { file: 'taskkill', args: ['/PID', String(pid), '/T', '/F'] }
}

export function parseProcessList(stdout: string): ListedProcess[] {
  const listed: ListedProcess[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s?(.*)$/.exec(line)
    if (!match) continue
    listed.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3]!.trim() })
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

/** Every process with its command line, read without blocking the daemon's loop; undefined when it cannot be read. */
export async function listProcesses(platform: NodeJS.Platform = process.platform): Promise<ListedProcess[] | undefined> {
  const { file, args } = processListCommand(platform)
  try {
    const listed = parseProcessList(await run(file, args))
    return listed.length ? listed : undefined
  } catch {
    return undefined
  }
}

/** Letters and digits only: a command compares the same however a shell, `ps` or Windows quoted and escaped it. */
function comparable(text: string): string {
  return text.replace(/[^\p{L}\p{N}]+/gu, '')
}

/** POSIX shell words of `text` (quotes and backslashes resolved), or undefined when it does not parse. */
function shellWords(text: string): string[] | undefined {
  const words: string[] = []
  let current = ''
  let started = false
  let quote: "'" | '"' | undefined
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!
    if (quote === "'") {
      if (char === "'") quote = undefined
      else current += char
      continue
    }
    if (quote === '"') {
      if (char === '"') quote = undefined
      else if (char === '\\' && index + 1 < text.length && '"\\$`'.includes(text[index + 1]!)) current += text[++index]
      else current += char
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      started = true
    } else if (char === '\\' && index + 1 < text.length) {
      current += text[++index]
      started = true
    } else if (/\s/.test(char)) {
      if (started) words.push(current)
      current = ''
      started = false
    } else {
      current += char
      started = true
    }
  }
  if (quote) return undefined
  if (started) words.push(current)
  return words
}

/**
 * The script of a command a runtime reported: Codex reports `/bin/zsh -lc 'npm run dev'`, and the
 * shell it starts may differ in its flags (`-c` for `-lc`), so only the script is compared. A command
 * that is not a shell's `-c` (or PowerShell's `-Command`) is compared whole.
 */
export function commandScript(command: string): string {
  const words = shellWords(command.trim())
  if (words && words.length >= 3 && /^(-[A-Za-z]*c|-Command)$/i.test(words[words.length - 2]!)) return words[words.length - 1]!
  return command
}

/** Whether a process running `other` would be taken for one running `command` (`findCommandProcesses`). */
export function commandsAlike(command: string, other: string): boolean {
  return comparable(commandScript(other)).endsWith(comparable(commandScript(command)))
}

/**
 * The processes below `roots` that run one of `commands`: those whose command line ends with the
 * command's script. Only the topmost match of a branch is returned; killing its tree covers the rest.
 */
export function findCommandProcesses(listed: readonly ListedProcess[], roots: readonly number[], commands: readonly string[], self = process.pid): ListedProcess[] {
  const scripts = [...new Set(commands.map((command) => comparable(commandScript(command))).filter(Boolean))]
  if (!scripts.length) return []
  const children = new Map<number, ListedProcess[]>()
  for (const entry of listed) {
    if (entry.pid === entry.ppid) continue
    const list = children.get(entry.ppid) ?? []
    list.push(entry)
    children.set(entry.ppid, list)
  }
  const found: ListedProcess[] = []
  const seen = new Set<number>(roots)
  const queue = [...roots]
  while (queue.length) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (seen.has(child.pid) || child.pid === self) continue
      seen.add(child.pid)
      const line = comparable(child.command)
      if (scripts.some((script) => line.endsWith(script))) found.push(child)
      else queue.push(child.pid)
    }
  }
  return found
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.())

/** Waits up to `ms` for `done`, checking every 50 ms. */
async function until(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  for (;;) {
    if (done()) return true
    if (Date.now() >= deadline) return false
    await sleep(Math.min(50, Math.max(1, deadline - Date.now())))
  }
}

export interface TreeKillPorts {
  platform?: NodeJS.Platform
  /** Kills `pid` and everything it started (POSIX: across process groups; Windows: `taskkill /T /F`). */
  killTree?: (pid: number) => Promise<void> | void
  alive?: (pid: number) => boolean
  settleMs?: number
}

/**
 * Kills `pid` and everything it started, reading the process list with `table` when given; `exited` is the process's
 * handle, when Mousse has one (`processTree.mjs` never signals a pid it shows exited). Never throws: what survives is
 * read afterwards.
 */
async function killTree(pid: number, platform: NodeJS.Platform = process.platform, table?: () => Promise<ProcessEntry[] | undefined>, exited?: () => boolean | undefined): Promise<void> {
  try {
    if (platform === 'win32') {
      if (exited?.() === true) return
      const { file, args } = windowsTreeKillCommand(pid)
      await run(file, args)
    } else await killProcessTree(pid, { platform, ...(table ? { table } : {}), ...(exited ? { exited } : {}) })
  } catch {
    /* already gone, or not ours to end: the caller checks what is left */
  }
}

/**
 * Kills every process below `roots` that runs one of `commands`, with everything it started, and
 * returns those still running afterwards. Throws when the process list cannot be read.
 */
export async function stopCommandProcesses(
  roots: readonly number[],
  commands: readonly string[],
  ports: TreeKillPorts & { list?: () => Promise<ListedProcess[] | undefined> } = {}
): Promise<{ killed: ListedProcess[]; survivors: ListedProcess[] }> {
  const platform = ports.platform ?? process.platform
  const listed = await (ports.list ?? (() => listProcesses(platform)))()
  if (!listed) throw new Error('the running processes could not be listed')
  const killed = findCommandProcesses(listed, roots, commands)
  const isAlive = ports.alive ?? alive
  for (const entry of killed) await (ports.killTree ?? ((pid: number) => killTree(pid, platform)))(entry.pid)
  await until(() => killed.every((entry) => !isAlive(entry.pid)), ports.settleMs ?? STOP_SETTLE_MS)
  return { killed, survivors: killed.filter((entry) => isAlive(entry.pid)) }
}

/**
 * What Mousse knows of a process it started, so a delayed kill never reaches another program that was given its pid
 * since: when it was started (the anchor its creation time is checked against, `anchoredTree`), whether it has exited
 * (from Mousse's own handle: a pid is not given to another process while that handle shows it running), and a kill
 * through that handle.
 */
export interface SpawnedRoot {
  windowsTree?: WindowsProviderTree
  spawnedAt?: number
  /** True once the process exited, false while it runs, undefined when the handle cannot tell. */
  exited?: () => boolean | undefined
  /** Ends the process itself through Mousse's handle (no tree). */
  kill?: () => void
}

/** The kill of one process of an anchored tree on Windows: by pid, without `/T` (its descendants were found by identity). */
function killPid(pid: number): Promise<void> {
  return run('taskkill', ['/PID', String(pid), '/F']).then(() => undefined, () => undefined)
}

/**
 * Ends the process `pid` a runtime was asked to close, if it has not ended by itself `graceMs` from
 * now: it and everything it started are killed. On POSIX the process groups below it are noted at
 * the call, so a command group the process left behind when it exited is killed too (its parent link
 * is gone by then). Resolves `ended` when nothing had to be killed, `killed` when everything was, and
 * `survived` when something is still running after the kill.
 *
 * Every look at the process list goes through `table` and is awaited, never read synchronously: Stop
 * runs this on the daemon's main thread, and a `ps` that takes seconds on a busy computer held every
 * thread that long. Since the tree keeps running while the list is read, every kill is decided in the
 * same synchronous step that sends it, by the root's handle or by the list just read (`killGroupsStillTheirs`,
 * `processTree.mjs`), never by an answer from before a wait.
 *
 * With `root` (what Mousse knows of the process it started), the pid is never taken on trust after the grace:
 * - a process its handle shows exited is not killed, whatever now has its pid;
 * - right before the kill the process list is read, and a pid whose creation time is not the anchored one is left alone,
 *   unless (off Windows) its handle shows it still runs;
 * - when the caller passes `close`, the Windows descendants are captured before closing and can outlive the root;
 * - on Windows the tree is the root and the descendants found by identity (`anchoredTree`: parent with the same
 *   creation time, created after it). Each descendant is checked again in a fresh list read right before the kills,
 *   and skipped unless its pid still has the same creation time; the kills by pid all start at once, the root's through
 *   its handle. Without a list, only the root is killed, through its handle.
 */
export async function reapProcessTree(
  pid: number,
  options: TreeKillPorts & {
    graceMs?: number
    root?: SpawnedRoot
    /** Requests shutdown after the reaper has captured the process tree. */
    close?: () => void
    /** The process list used to capture and confirm process identities (tests substitute it). */
    table?: () => Promise<ProcessEntry[] | undefined>
    /** Kills one process by pid on Windows (tests substitute it). */
    killPid?: (pid: number) => Promise<void> | void
  } = {}
): Promise<'ended' | 'killed' | 'survived'> {
  const platform = options.platform ?? process.platform
  const isAlive = options.alive ?? alive
  const root = options.root
  if (root?.windowsTree) return root.windowsTree.stop().then(() => 'ended', () => 'survived')
  /** Whether the root is gone: by Mousse's handle when it can tell, else by its pid. */
  const rootGone = (): boolean => root?.exited?.() ?? !isAlive(pid)
  if (root) return reapAnchored(pid, root, rootGone, options, platform, isAlive)
  const tableOf = options.table ?? stopProcessList
  const groups = platform !== 'win32' && isAlive(pid) ? noteGroups(pid, await tableOf()) : new Map<number, string | undefined>()
  options.close?.()
  // Cheap checks while waiting; the start times are read once, after the grace.
  await until(() => rootGone() && [...groups.keys()].every((pgid) => !groupAlive(pgid)), options.graceMs ?? STOP_GRACE_MS)
  // The root's tree first: it is frozen at once, so a helper it started during the grace is found; then the groups noted
  // at the call that are still theirs, the ones the root left behind.
  const rootLeft = !rootGone()
  if (rootLeft) await (options.killTree ?? ((target: number) => killTree(target, platform, tableOf)))(pid)
  const groupsLeft = platform === 'win32' ? [] : await killGroupsStillTheirs(groups, isAlive, tableOf)
  if (!rootLeft && groupsLeft.length === 0) return 'ended'
  const gone = await until(() => rootGone() && (platform === 'win32' || groupsLeft.every((pgid) => !groupAlive(pgid))), options.settleMs ?? STOP_SETTLE_MS)
  return gone ? 'killed' : 'survived'
}

/** POSIX: the groups below `pid` in `table` (its own, when it leads one), with their leader's start time when the leader is one of them. */
function noteGroups(pid: number, table: ProcessEntry[] | undefined): Map<number, string | undefined> {
  const groups = new Map<number, string | undefined>()
  const own = table?.find((entry) => entry.pid === process.pid)?.pgid
  const root = table?.find((entry) => entry.pid === pid)
  for (const entry of table ? [...(root ? [root] : []), ...descendantsOf(table, pid)] : []) {
    if (entry.pgid === undefined || entry.pgid <= 1 || entry.pgid === own || groups.has(entry.pgid)) continue
    groups.set(entry.pgid, entry.pgid === entry.pid ? entry.started : undefined)
  }
  return groups
}

/**
 * Kills the noted groups still running as theirs, after the root's tree kill, and returns them. A group is someone else's
 * once its leader runs with another start time. The root's own group (`root`, its id the root's pid) goes by the root's
 * handle: while the root runs it is the tree kill's, never killed here; once the root exited, only while the list shows
 * no process at the root's pid and a member of the group (a group's id is not reused while it has members). The list is
 * read once, only when a check needs it; the checks and the kills are then one synchronous step, so nothing is signalled
 * on an answer from before the read.
 */
async function killGroupsStillTheirs(
  groups: Map<number, string | undefined>,
  isAlive: (pid: number) => boolean,
  tableOf: () => Promise<ProcessEntry[] | undefined>,
  root?: { pid: number; exited: () => boolean | undefined }
): Promise<number[]> {
  const byHandle = (pgid: number): boolean => root !== undefined && pgid === root.pid && root.exited() !== undefined
  const needsList = [...groups].some(([pgid, started]) => groupAlive(pgid) && (byHandle(pgid) ? root!.exited() === true : started !== undefined && isAlive(pgid)))
  const now = needsList ? await tableOf() : undefined
  const theirs = [...groups].filter(([pgid, started]) => {
    if (!groupAlive(pgid)) return false
    if (byHandle(pgid)) {
      if (root!.exited() === false) return false
      return now !== undefined && !now.some((entry) => entry.pid === pgid) && now.some((entry) => entry.pgid === pgid)
    }
    return started === undefined || !isAlive(pgid) || now?.find((entry) => entry.pid === pgid)?.started === started
  }).map(([pgid]) => pgid)
  killGroups(theirs)
  return theirs
}

function killGroups(groups: readonly number[]): void {
  for (const pgid of groups) {
    try {
      process.kill(-pgid, 'SIGKILL')
    } catch {
      /* gone meanwhile */
    }
  }
}

/** `reapProcessTree` of a process Mousse started and knows (`SpawnedRoot`). */
async function reapAnchored(
  pid: number,
  root: SpawnedRoot,
  rootGone: () => boolean,
  options: TreeKillPorts & { graceMs?: number; close?: () => void; table?: () => Promise<ProcessEntry[] | undefined>; killPid?: (pid: number) => Promise<void> | void },
  platform: NodeJS.Platform,
  isAlive: (pid: number) => boolean
): Promise<'ended' | 'killed' | 'survived'> {
  const tableOf = options.table ?? stopProcessList
  const running = platform !== 'win32' && !rootGone()
  // The root's own group is noted from its handle before any wait: Node may reap the root before the list reads its row.
  // While the root runs, a group with its pid as id can only be the one it leads.
  const ownGroup = running && root.exited?.() === false && groupAlive(pid)
  const groups = running ? noteGroups(pid, await tableOf()) : new Map<number, string | undefined>()
  if (ownGroup && !groups.has(pid)) groups.set(pid, undefined)
  const handle = root.exited ? { pid, exited: root.exited } : undefined
  let spawnedAt = root.spawnedAt
  const descendants = new Map<number, string>()
  const noteDescendants = (table: ProcessEntry[]): void => {
    if (spawnedAt === undefined) return
    for (const [target, started] of anchoredTree(table, pid, spawnedAt, 'win32')) {
      if (target !== pid && started !== undefined) descendants.set(target, started)
    }
  }
  if (options.close && platform === 'win32' && !rootGone()) {
    const table = await tableOf()
    // A live child handle can anchor the process when the launcher did not report a spawn time.
    if (spawnedAt === undefined && root.exited?.() === false) spawnedAt = table?.find((entry) => entry.pid === pid)?.startedMs
    if (table) noteDescendants(table)
  }
  options.close?.()
  const treeGone = await until(() => rootGone() && [...groups.keys()].every((pgid) => !groupAlive(pgid)) && [...descendants.keys()].every((target) => !isAlive(target)), options.graceMs ?? STOP_GRACE_MS)
  if (treeGone) return 'ended'
  /** What was killed by pid, the root included when it was. */
  const killed: number[] = []
  if (platform === 'win32' && spawnedAt !== undefined) {
    // Capture any children started during the grace if the root is still present.
    const table = !rootGone() ? await tableOf() : undefined
    if (table) noteDescendants(table)
    const fresh = descendants.size ? await tableOf() : undefined
    const now = new Map((fresh ?? []).map((entry) => [entry.pid, entry]))
    const kill = options.killPid ?? killPid
    const kills: Promise<void>[] = []
    // Confirm every captured identity again, independently of the root, before starting the kills together.
    for (const [target, started] of descendants) {
      if (now.get(target)?.started !== started) continue
      killed.push(target)
      kills.push(Promise.resolve(kill(target)).catch(() => undefined))
    }
    const listed = (fresh ?? table)?.find((entry) => entry.pid === pid)
    if (!rootGone() && (!listed || !startDisproved(listed, spawnedAt))) {
      killed.push(pid)
      if (root.kill) root.kill()
      else kills.push(Promise.resolve(kill(pid)).catch(() => undefined))
    }
    await Promise.all(kills)
    // An unreadable list does not authorize killing a pid or establish that a known child has gone.
    if (!fresh && [...descendants.keys()].some((target) => isAlive(target))) return 'survived'
  } else if (!rootGone()) {
    const listed = (await tableOf())?.find((entry) => entry.pid === pid)
    // A handle that shows it running is proof: the pid goes to no other process before Node reaps it. Only without one
    // does the anchor decide: `ps` works start times out from the boot time, up to 2 s early and off by any clock change.
    if (!rootGone() && (root.exited?.() === false || spawnedAt === undefined || !listed || !startDisproved(listed, spawnedAt))) {
      await (options.killTree ?? ((target: number) => killTree(target, platform, tableOf, root.exited)))(pid)
      killed.push(pid)
    }
  }
  // After the root's tree, as on the reaper's other path: the groups the root left behind.
  const groupsLeft = platform === 'win32' ? [] : await killGroupsStillTheirs(groups, isAlive, tableOf, handle)
  if (killed.length === 0 && groupsLeft.length === 0) return 'ended'
  const killedDescendants = killed.filter((target) => target !== pid)
  const gone = await until(
    () => (!killed.includes(pid) || rootGone()) && killedDescendants.every((target) => !isAlive(target)) && groupsLeft.every((pgid) => !groupAlive(pgid)),
    options.settleMs ?? STOP_SETTLE_MS
  )
  return gone ? 'killed' : 'survived'
}
