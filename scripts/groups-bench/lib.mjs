// What every part of the Groups bench shares: its two errors, waits and programs that stop when the run is cut short,
// and child processes that end with the run.
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile, spawn } from 'node:child_process'
import { readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { promisify } from 'node:util'
import { groupAlive } from '../../src/mms/bots/supervisor/processScope.ts'

/** Something this computer needs first. The run did not happen: exit status 2. */
export class Missing extends Error {}
/** The run happened and a check did not hold: exit status 1. */
export class Failed extends Error {}

const scope = new AsyncLocalStorage()

/**
 * Runs `act` so that `signal` cuts it short: from then on every wait and program below fails with the signal's reason,
 * and nothing new starts, however deep inside `act` it is.
 */
export const cancellable = (signal, act) => scope.run(signal, act)
/** Runs `act` to its end even when the run around it was cut short: for stopping things. */
const uncut = (act) => scope.run(undefined, act)
export const checkCancelled = () => scope.getStore()?.throwIfAborted()

/** What `promise` gives, or undefined once `ms` passed. Leaves no timer behind to hold the process open. */
export async function within(promise, ms) {
  const signal = scope.getStore()
  let timer, cut
  try {
    return await new Promise((resolve, reject) => {
      Promise.resolve(promise).then(resolve, reject)
      timer = setTimeout(resolve, ms)
      cut = () => reject(signal.reason)
      if (signal?.aborted) cut()
      signal?.addEventListener('abort', cut)
    })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cut)
  }
}

export const sleep = (ms) => within(new Promise(() => {}), ms)

/**
 * Asks `probe` until it gives something other than undefined, for at most `ms`. A probe that throws `Failed` ends the
 * wait at once; any other error counts as "not yet", and the last one is named when time runs out.
 */
export async function until(what, ms, probe, every = 200) {
  const end = Date.now() + ms
  let last
  while (Date.now() < end) {
    checkCancelled()
    try {
      const value = await probe()
      if (value !== undefined) return value
    } catch (error) {
      checkCancelled()
      if (error instanceof Failed) throw error
      last = error
    }
    await sleep(every)
  }
  throw new Failed(`${what}: not within ${Math.round(ms / 1000)} s${last ? ` (${last.message.split('\n')[0]})` : ''}`)
}

const execFileAsync = promisify(execFile)
/** Runs a program to its end, with `input` on its standard input, and gives its output. */
export async function run(program, args, { timeout = 60_000, input = '', ...options } = {}) {
  checkCancelled()
  try {
    const running = execFileAsync(program, args, { timeout, killSignal: 'SIGKILL', maxBuffer: 64 << 20, signal: scope.getStore(), ...options })
    running.child.stdin?.on('error', () => {}).end(input)
    return (await running).stdout
  } catch (error) {
    checkCancelled()
    if (error.code === 'ENOENT') throw new Missing(`${program} was not found`)
    // Only the program's name and what it said: arguments can hold keys.
    const said = String(error.stderr ?? '').trim().split('\n').slice(-3).join(' ').slice(0, 400)
    throw new Error(`${program.split('/').at(-1)} ${error.killed ? `did not end within ${timeout / 1000} s` : `failed (${error.code})`}${said ? ': ' + said : ''}`)
  }
}

/** The part of the caller's environment that carries no sign-in, home folder or display. */
export const plainEnv = () => ({ PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' })

/**
 * Starts a program that ends when the bench does, however the bench ends: the kernel kills it with its parent
 * (`setpriv --pdeathsig`). `log` gets its output. The bench ends a program only through what this gives, never by a
 * process number or name it found somewhere.
 *
 * The program and the helpers it starts are a process group of their own. So Ctrl+C in a terminal reaches the bench
 * alone, which then stops each in its order.
 */
export function own(program, args, { log, stdio = ['ignore', 'pipe', 'pipe'], ...options }) {
  checkCancelled()
  const child = spawn('/usr/bin/setpriv', ['--pdeathsig', 'KILL', '--', program, ...args], { stdio, detached: true, ...options })
  child.on('error', (error) => log?.(`could not start: ${error.message}\n`))
  for (const stream of [child.stdout, child.stderr]) if (log) stream?.on('data', (data) => log(String(data)))
  const ended = new Promise((resolve) => child.once('close', resolve))
  const running = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null
  // While anything of the group is left, even a dead helper nobody has collected, the kernel gives its number to nobody
  // else. Once nothing is, `gone` stays true and the number is never used again.
  let gone = child.pid === undefined
  let watch
  const signal = (name) => {
    if (gone) return
    try {
      process.kill(-child.pid, name)
    } catch (error) {
      if (error.code === 'ESRCH') gone = true
    }
    if (gone) clearInterval(watch)
  }
  child.once('exit', (code, by) => {
    log?.(`\nended: ${by ?? 'status ' + code}\n`)
    signal(0)
    if (!gone) watch = setInterval(signal, 50, 0).unref()
  })
  /** Whether everything of the group has ended within `ms`. A dead helper that nobody has collected has ended. */
  const allEnded = async (ms) => {
    for (const end = Date.now() + ms; ; await sleep(50)) {
      if (gone || (!running() && !(await groupAlive(child.pid)))) return true
      if (Date.now() >= end) return false
    }
  }
  let stopping
  return {
    child,
    ended,
    running,
    /** Asks it to end and gives it and its helpers `ms`, then ends what is left of them. Fails if something still runs. */
    stop: (ms = 5000) =>
      (stopping ??= uncut(async () => {
        try {
          if (running()) child.kill('SIGTERM')
          if (await allEnded(ms)) return
          signal('SIGKILL')
          if (!(await allEnded(5000))) throw new Failed(`${program.split('/').at(-1)} did not end`)
        } finally {
          // Nothing looks at the number any more, so nothing may signal it either: `stop` runs once.
          clearInterval(watch)
        }
      }))
  }
}

/** Whether the process `pid`, a child of the bench, is the one that listens on all these loopback ports. */
export function listens(pid, ports) {
  const sockets = new Map()
  for (const row of readFileSync('/proc/net/tcp', 'utf8').trim().split('\n').slice(1)) {
    const [, local, , state, , , , , , inode] = row.trim().split(/\s+/)
    if (state === '0A' && local.startsWith('0100007F:')) sockets.set(parseInt(local.slice(9), 16), `socket:[${inode}]`)
  }
  const open = new Set(
    readdirSync(`/proc/${pid}/fd`).map((fd) => {
      try {
        return readlinkSync(`/proc/${pid}/fd/${fd}`)
      } catch {
        // Closed meanwhile.
        return ''
      }
    })
  )
  return ports.every((port) => open.has(sockets.get(port)))
}

/** Tells the adb server at `socket` of the emulator whose adb port this is, as an emulator does itself when it starts. */
export const announce = (socket, port) =>
  new Promise((resolve, reject) => {
    const words = `host:emulator:${port}`
    const server = connect(socket, () => server.end(words.length.toString(16).padStart(4, '0') + words))
    server.once('error', reject).once('close', resolve).resume()
  })

/**
 * Waits for its turn among every bench on this computer, and gives what ends the turn. It is a name only one process
 * can hold, which the kernel frees when that process ends, so a killed bench never blocks the next.
 */
export const turn = (name, ms) =>
  until('no other bench is starting an emulator', ms, () =>
    new Promise((resolve, reject) => {
      const holder = createServer().once('error', reject)
      holder.listen('\0' + name, () => resolve(() => new Promise((done) => holder.close(done))))
    })
  ).catch((error) => {
    checkCancelled()
    throw new Missing(error.message)
  })

/**
 * Holds `file` until the function it gives is called. Any number can hold it `shared`, or one alone. When that is not
 * possible now, it is `Missing` with `busy`. The kernel frees it when the bench ends, however that is.
 */
export async function hold(file, { shared, busy }) {
  const holder = own('/usr/bin/flock', ['--no-fork', '--nonblock', shared ? '--shared' : '--exclusive', file, '/bin/sh', '-c', 'echo held; exec cat'], { stdio: ['pipe', 'pipe', 'ignore'] })
  const held = new Promise((resolve) => holder.child.stdout.once('data', () => resolve(true)))
  if (await within(Promise.race([held, holder.ended]), 10_000) === true) return () => holder.stop()
  await holder.stop()
  throw new Missing(holder.child.exitCode === 1 ? busy : 'flock and setpriv (util-linux) are needed')
}

/** Whether nothing listens on a loopback port. */
export const portFree = (port) =>
  new Promise((resolve) => {
    const server = createServer().once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
  })

export const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer().once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
