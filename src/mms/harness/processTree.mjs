// Kills a process and everything it started, across process groups. Plain JavaScript so the
// runtime check script (scripts/check-pi-runtime-install.mjs) uses the same code as the app.
// The process list is read by a child process the kill awaits, never synchronously: Stop kills on
// the daemon's main thread, and a `ps` that takes seconds on a busy computer held every thread.
import { readFileSync } from 'node:fs'
import { execFile, spawnSync } from 'node:child_process'

/**
 * Every process as `{ pid, ppid, pgid, started }` (POSIX `ps`, Linux and macOS), read without
 * blocking, or undefined when `ps` cannot run. `started` is when it started, opaque and to the
 * second: a pid that is reused gets another value.
 */
export function readProcessTable(run = execFile) {
  return new Promise((resolve) => {
    try {
      // `lstart` last: it holds spaces; the C locale prints it in the one form.
      run('ps', ['-A', '-o', 'pid=,ppid=,pgid=,lstart='], { encoding: 'utf8', timeout: 5_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } }, (error, stdout) => {
        if (error || typeof stdout !== 'string') return resolve(undefined)
        const table = []
        for (const line of stdout.split('\n')) {
          const fields = line.trim().split(/\s+/)
          const [pid, ppid, pgid] = fields.slice(0, 3).map(Number)
          const started = fields.slice(3).join(' ')
          if (Number.isInteger(pid) && Number.isInteger(ppid) && Number.isInteger(pgid)) table.push({ pid, ppid, pgid, ...(started ? { started } : {}) })
        }
        resolve(table.length ? table : undefined)
      })
    } catch {
      resolve(undefined)
    }
  })
}

/**
 * When `pid` started, as an opaque string, or undefined when it is not running: field 22 of
 * `/proc/<pid>/stat` on Linux, `ps -o lstart=` elsewhere. A pid that is reused gets another value.
 * Synchronous (a bot process's record needs it at once); the tree kill below reads `started` from
 * its table instead.
 */
export function readStartTime(pid, run = spawnSync) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    // The command name (field 2) may hold spaces and parentheses; the fields after it do not.
    return `proc:${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`
  } catch {
    /* no procfs */
  }
  try {
    const result = run('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000, windowsHide: true })
    const value = typeof result.stdout === 'string' ? result.stdout.trim() : ''
    return result.status === 0 && value ? `ps:${value}` : undefined
  } catch {
    return undefined
  }
}

/** Every process below `root` in `table`, nearest first. */
export function descendantsOf(table, root) {
  const children = new Map()
  for (const entry of table) {
    if (entry.pid === entry.ppid) continue
    const list = children.get(entry.ppid) ?? []
    list.push(entry)
    children.set(entry.ppid, list)
  }
  const found = []
  const seen = new Set([root])
  const queue = [root]
  while (queue.length) {
    for (const child of children.get(queue.shift()) ?? []) {
      if (seen.has(child.pid)) continue
      seen.add(child.pid)
      found.push(child)
      queue.push(child.pid)
    }
  }
  return found
}

/** `kill`, where a process or group that is already gone (or not ours) is not an error. */
function signal(kill, target, name) {
  try {
    kill(target, name)
    return true
  } catch {
    return false
  }
}

/**
 * POSIX: a child may start helpers in their own process group (Pi's shell runs `detached`), so
 * killing the child's group alone would leave them running, and once the child is gone their
 * parent links are lost. So:
 *
 * 1. A child that is gone with no group left returns at once (no `ps`).
 * 2. The table is read, and the child's group (or the child alone, when it leads none) is frozen.
 * 3. The table is read again and the group of every descendant found is frozen (a descendant in no
 *    group of its own, alone), until a read finds no new descendant.
 * 4. Every descendant group is killed, then the child's group, then the descendants frozen alone.
 *
 * The tree keeps running while the table is read, so nothing is signalled on what an earlier read
 * showed: each batch of signals is sent in the same synchronous step as the check that allows it,
 * with no wait in between.
 * - The child, only while it still runs: by its handle (`options.exited`, true once Node has reaped
 *   it, after which its pid may be another program's), else by the latest table, which must list it
 *   with the start time it had at the first read.
 * - The child's group, while the child runs, or once it is gone while the latest table lists another
 *   member of it and no other program at the child's pid: a group's id is not reused while it has
 *   members.
 * - Any other group or process, only while the latest table lists it (a group by a member), a
 *   process with the start time it had when it was found.
 * The last step goes by the latest table that could be read, so a read that fails never leaves a
 * frozen process behind, and no read follows the kills.
 *
 * Mousse's own group is never signalled, neither as a descendant's group nor as the child's.
 * Windows: `taskkill /T` follows parent links regardless of groups; it is not started once the
 * handle shows the child exited.
 *
 * Every read of the table is awaited (`options.table`, default {@link readProcessTable}). Resolves
 * once the signals are sent.
 */
export async function killProcessTree(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return
  const platform = options.platform ?? process.platform
  const run = options.run ?? execFile
  const exited = options.exited ?? (() => undefined)
  if (platform === 'win32') {
    if (exited() === true) return
    await new Promise((resolve) => {
      try {
        run('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 }, () => resolve())
      } catch {
        resolve()
      }
    })
    return
  }
  const kill = options.kill ?? ((target, name) => process.kill(target, name))
  const table = options.table ?? (() => readProcessTable(run))
  const self = options.self ?? process.pid
  if (pid === self) return

  // A reaped child with no group left: nothing to walk.
  if (!signal(kill, pid, 0) && !signal(kill, -pid, 0)) return

  const first = await table()
  /** The latest table that could be read: every check goes by it. */
  let latest = first
  const ownGroup = first?.find((entry) => entry.pid === self)?.pgid
  const child = first?.find((entry) => entry.pid === pid)
  // Without a table, assume the usual case: the child leads its own group (spawned detached).
  const leadsGroup = (child?.pgid ?? pid) === pid && pid !== ownGroup
  /** The latest table's process at the child's pid, when it is the child (the start time it had at the first read). */
  const childListed = () => {
    const entry = latest?.find((candidate) => candidate.pid === pid)
    return entry !== undefined && entry.started === child?.started ? entry : undefined
  }
  /** Whether the child still runs as the process this kill started on. Without a handle or a table, by its pid alone. */
  const childRuns = () => {
    const gone = exited()
    if (gone !== undefined) return !gone
    return latest ? childListed() !== undefined : signal(kill, pid, 0)
  }
  /** Whether the group with the child's pid as its id is still the child's. */
  const childGroup = () => {
    if (!leadsGroup) return false
    if (childRuns()) return true
    if (!latest) return false
    const atPid = latest.find((entry) => entry.pid === pid)
    return (atPid === undefined || atPid === childListed()) && latest.some((entry) => entry.pgid === pid && entry.pid !== pid)
  }
  if (childGroup()) signal(kill, -pid, 'SIGSTOP')
  else if (childRuns()) signal(kill, pid, 'SIGSTOP')

  const groups = new Set()
  /** Descendants no group signal covers, with their start time when found. */
  const single = new Map()
  const seen = new Set()
  // Descendants come from reads after the freeze: one the child started between the first read and
  // the stop (a detached shell) is in them.
  for (let round = 0; round < 5 && first; round += 1) {
    const current = await table()
    if (!current) break
    latest = current
    let added = false
    for (const entry of descendantsOf(current, pid)) {
      if (entry.pid === self || seen.has(entry.pid)) continue
      seen.add(entry.pid)
      added = true
      if (entry.pgid === pid && leadsGroup) continue
      if (entry.pgid > 1 && entry.pgid !== ownGroup && entry.pgid !== pid) {
        if (!groups.has(entry.pgid)) {
          groups.add(entry.pgid)
          signal(kill, -entry.pgid, 'SIGSTOP')
        }
        continue
      }
      if (entry.started === undefined) continue
      single.set(entry.pid, { started: entry.started, pgid: entry.pgid })
      signal(kill, entry.pid, 'SIGSTOP')
    }
    if (!added) break
  }

  const killedGroups = new Set()
  for (const group of groups) {
    if (latest?.some((entry) => entry.pgid === group) && signal(kill, -group, 'SIGKILL')) killedGroups.add(group)
  }
  const childGroupKilled = childGroup() && signal(kill, -pid, 'SIGKILL')
  if (!childGroupKilled && childRuns()) signal(kill, pid, 'SIGKILL')
  for (const [descendant, { started, pgid }] of single) {
    if (killedGroups.has(pgid)) continue
    if (latest?.find((entry) => entry.pid === descendant)?.started === started) signal(kill, descendant, 'SIGKILL')
  }
}
