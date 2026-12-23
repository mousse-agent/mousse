// Kills a process and everything it started, across process groups. Plain JavaScript so the
// runtime check script (scripts/check-pi-runtime-install.mjs) uses the same code as the app.
// The process list is read by a child process the kill awaits, never synchronously: Stop kills on
// the daemon's main thread, and a `ps` that takes seconds on a busy computer held every thread.
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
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
 * When each of `pids` started, as opaque values that differ for a reused pid, read without
 * blocking. On Linux the start ticks in `/proc/<pid>/stat`: counted from boot, so a change of the
 * clock never moves them, unlike the time `ps` prints. Elsewhere the `started` that `list` shows,
 * the start time the system recorded. A pid that is not running has none.
 */
export async function readStartTimes(pids, list, platform = process.platform) {
  if (platform !== 'linux') return new Map(pids.map((pid) => [pid, list?.find((entry) => entry.pid === pid)?.started]))
  return new Map(await Promise.all(pids.map(async (pid) => {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
      // The command name (field 2) may hold spaces and parentheses; the fields after it do not.
      return [pid, `proc:${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`]
    } catch {
      return [pid, undefined]
    }
  })))
}

/** The kills under way, each as the step that ends at once what it has frozen so far: run when Mousse exits before they are through. */
const underWay = new Set()
const endAll = () => { for (const end of underWay) end() }
const begun = (end) => { if (underWay.add(end).size === 1) process.on('exit', endAll) }
const through = (end) => { if (underWay.delete(end) && !underWay.size) process.off('exit', endAll) }

/**
 * POSIX: a child may start helpers in their own process group (Pi's shell runs `detached`), so
 * killing the child's group alone would leave them running, and once the child is gone their
 * parent links are lost. So:
 *
 * 1. Before any wait, in the same step as the check of the child's handle, the child's group is
 *    frozen (the child alone when it leads none). A frozen tree cannot exit by itself, start
 *    helpers or change groups, so the reads below see it as it stays.
 * 2. The table is read, and every descendant not in that group is frozen with its own group (alone
 *    when in no group of its own), reading again until no new descendant appears.
 * 3. Every descendant group is killed, then the child's group (or the child), then the descendants
 *    frozen alone.
 *
 * Nothing is signalled on what an earlier answer showed: each batch of signals is sent in the same
 * synchronous step as the check that allows it.
 * - The child goes by its handle (`options.exited`, true once Node has reaped it, after which its
 *   pid may be another program's). Without a handle (undefined), the caller vouches for the pid at
 *   the call, and later checks go by the child's start time read once it is frozen.
 * - A child the handle shows exited is never signalled. Its group is frozen and killed only while
 *   the latest table shows no process at its pid and a member of the group: a group's id is not
 *   reused while it has members.
 * - Any other group goes by the latest table showing a member of it; a process signalled alone by
 *   its start time, read once it is frozen and again right before the kill
 *   (`options.starts`, default {@link readStartTimes}).
 * Whatever this kill froze is killed in the end unless it provably went meanwhile (its start time
 * changed, or its handle shows it exited with nothing left in its group); a group nothing can tell
 * about any more is resumed. Nothing is left stopped, also when Mousse exits before the kill is through: what it froze
 * so far is ended (or, by the same rule, resumed) as the process exits. (A Mousse that is itself killed runs nothing
 * any more.)
 * The last step goes by the latest table that could be read, and no table is read after the kills.
 *
 * A group with the child's pid as its id is never Mousse's own: a pid is not handed out while it is
 * a live group's id, and Mousse's group lives while Mousse runs. Descendants in Mousse's group are
 * signalled alone, never by group. Windows: `taskkill /T` follows parent links regardless of
 * groups; it is not started once the handle shows the child exited.
 *
 * Every read is awaited (`options.table`, default {@link readProcessTable}). Resolves once the
 * signals are sent.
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
  const readTable = options.table ?? (() => readProcessTable(run))
  const readStarts = options.starts ?? ((pids, list) => readStartTimes(pids, list, platform))
  // A read that fails is no answer: it never stops the kill halfway, with something left frozen.
  const table = async () => { try { return (await readTable()) ?? undefined } catch { return undefined } }
  const starts = async (pids, list) => { try { return await readStarts(pids, list) } catch { return new Map() } }
  const self = options.self ?? process.pid
  if (pid === self) return

  // 1. The handle, then the first freeze, in one step.
  const reaped = exited() === true
  /** What step 1 froze: the child's group, the child alone, or nothing (the child was reaped already). */
  let frozen = 'nothing'
  /** The groups of descendants that step 2 froze. */
  const groups = new Set()
  /** Descendants frozen alone, by the group they are in. */
  const single = new Map()
  /**
   * Ends what is frozen so far, in one step, with nothing read again: what was frozen a moment ago cannot have ended by
   * itself. A child someone else ended meanwhile, whose group the list does not show as its own, has its group let go.
   */
  const end = () => {
    for (const group of groups) signal(kill, -group, 'SIGKILL')
    if (frozen === 'group') signal(kill, -pid, exited() !== true || orphanedGroup() ? 'SIGKILL' : 'SIGCONT')
    else if (exited() !== true) signal(kill, pid, 'SIGKILL')
    for (const descendant of single.keys()) signal(kill, descendant, 'SIGKILL')
  }
  if (!reaped) {
    if (signal(kill, -pid, 'SIGSTOP')) frozen = 'group'
    else if (signal(kill, pid, 'SIGSTOP')) frozen = 'alone'
    else return
    begun(end)
  } else if (!signal(kill, -pid, 0)) return

  /** The latest table that could be read: every check after step 1 goes by it. */
  let latest
  const anchors = new Map()
  const now = new Map()
  /** Whether `target` is still the process frozen as it: the same start time, or, with none to compare, still listed (no table at all: nothing tells otherwise). */
  const same = (target) => {
    const anchor = anchors.get(target)
    if (anchor !== undefined) return now.get(target) === anchor
    return latest ? latest.some((entry) => entry.pid === target) : true
  }
  /** Whether the child is still the process this kill froze. */
  const childStill = () => {
    const gone = exited()
    if (gone !== undefined) return !gone
    return same(pid)
  }
  /** Whether a reaped child's group is still there as its own: no process at its pid, and a member of it. */
  const orphanedGroup = () => latest !== undefined && !latest.some((entry) => entry.pid === pid) && latest.some((entry) => entry.pgid === pid)

  latest = await table()
  const ownGroup = latest?.find((entry) => entry.pid === self)?.pgid
  if (reaped) {
    if (pid === ownGroup || !orphanedGroup()) return
    if (signal(kill, -pid, 'SIGSTOP')) frozen = 'group'
    else return
    begun(end)
  }
  const inGroup = frozen === 'group'

  // 2. Freeze the rest of the tree batch by batch, each batch by the table just read.
  const seen = new Set([pid])
  for (let round = 0; round < 6; round += 1) {
    const current = round === 0 ? latest : await table()
    if (!current) break
    latest = current
    // The walk starts at the child and at every member of its group: a child that is gone leaves its group's members.
    const roots = [pid, ...(inGroup ? current.filter((entry) => entry.pgid === pid && entry.pid !== pid).map((entry) => entry.pid) : [])]
    const fresh = []
    let added = false
    for (const from of roots) {
      for (const entry of descendantsOf(current, from)) {
        if (entry.pid === self || seen.has(entry.pid)) continue
        seen.add(entry.pid)
        added = true
        if (entry.pgid === pid && inGroup) continue
        if (entry.pgid > 1 && entry.pgid !== ownGroup && entry.pgid !== pid) {
          if (!groups.has(entry.pgid)) {
            groups.add(entry.pgid)
            signal(kill, -entry.pgid, 'SIGSTOP')
          }
          continue
        }
        if (signal(kill, entry.pid, 'SIGSTOP')) {
          single.set(entry.pid, entry.pgid)
          fresh.push(entry.pid)
        }
      }
    }
    // Start times of what was just frozen alone (and of the child, the first time, when no handle tells about it).
    const anchorNow = [...(round === 0 && !reaped && exited() === undefined ? [pid] : []), ...fresh]
    if (anchorNow.length) for (const [target, started] of await starts(anchorNow, current)) anchors.set(target, started)
    if (!added) break
  }

  // 3. The kills, after a last look at what was frozen alone.
  if (anchors.size) for (const [target, started] of await starts([...anchors.keys()], latest)) now.set(target, started)
  // The child went while this kill ran (someone else killed it): whether its group still has members is read afresh.
  if (inGroup && !childStill() && latest?.some((entry) => entry.pid === pid)) latest = (await table()) ?? latest
  const killedGroups = new Set()
  for (const group of groups) {
    if (latest?.some((entry) => entry.pgid === group) && signal(kill, -group, 'SIGKILL')) killedGroups.add(group)
  }
  if (inGroup) {
    if ((!reaped && childStill()) || orphanedGroup()) signal(kill, -pid, 'SIGKILL')
    // The child went and no list could ever tell whether its group still has members: what this kill froze there is let
    // go rather than left stopped.
    else if (!latest) signal(kill, -pid, 'SIGCONT')
  } else if (frozen === 'alone' && childStill()) signal(kill, pid, 'SIGKILL')
  for (const [descendant, group] of single) {
    if (!killedGroups.has(group) && same(descendant)) signal(kill, descendant, 'SIGKILL')
  }
  through(end)
}
