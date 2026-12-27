// What every part of the Groups bench shares: bounded waits, child processes that end with the run, and its two errors.
import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { promisify } from 'node:util'

/** Something this computer needs first. The run did not happen: exit status 2. */
export class Missing extends Error {}
/** The run happened and a check did not hold: exit status 1. */
export class Failed extends Error {}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** What `promise` gives, or undefined once `ms` passed. Leaves no timer behind to hold the process open. */
export function within(promise, ms) {
  let timer
  const late = new Promise((resolve) => (timer = setTimeout(resolve, ms)))
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

/**
 * Asks `probe` until it gives something other than undefined, for at most `ms`. A probe that throws `Failed` ends the
 * wait at once; any other error counts as "not yet", and the last one is named when time runs out.
 */
export async function until(what, ms, probe, every = 200) {
  const end = Date.now() + ms
  let last
  while (Date.now() < end) {
    try {
      const value = await probe()
      if (value !== undefined) return value
    } catch (error) {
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
  try {
    const running = execFileAsync(program, args, { timeout, killSignal: 'SIGKILL', maxBuffer: 64 << 20, ...options })
    running.child.stdin?.on('error', () => {}).end(input)
    return (await running).stdout
  } catch (error) {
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
 * (`setpriv --pdeathsig`). `log` gets its output.
 */
export function own(program, args, { log, stdio = ['ignore', 'pipe', 'pipe'], ...options }) {
  const child = spawn('/usr/bin/setpriv', ['--pdeathsig', 'KILL', '--', program, ...args], { stdio, ...options })
  child.on('error', (error) => log?.(`could not start: ${error.message}\n`))
  for (const stream of [child.stdout, child.stderr]) if (log) stream?.on('data', (data) => log(String(data)))
  const ended = new Promise((resolve) => child.once('close', resolve))
  child.once('exit', (code, signal) => log?.(`\nended: ${signal ?? 'status ' + code}\n`))
  return {
    child,
    ended,
    running: () => child.exitCode === null && child.signalCode === null,
    /** Asks it to end, then ends it. */
    async stop(ms = 5000) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      if (await within(ended.then(() => true), ms)) return
      child.kill('SIGKILL')
      await within(ended, 2000)
    }
  }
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
