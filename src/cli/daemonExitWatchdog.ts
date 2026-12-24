import { execFile } from 'node:child_process'
import { Worker } from 'node:worker_threads'
import { getMmsStopRequestPath } from './mmsRuntime'

/**
 * The daemon's exit deadline on its own thread. A stop promises the process ends within
 * `DAEMON_EXIT_DEADLINE_MS`, but that deadline is a timer on the main thread: while the main thread is
 * busy with a long synchronous pass (an ownership scan over every thread, say), the timer cannot fire,
 * and the stop request is not even read. This thread reads the stop request itself and, once a stop
 * has gone on for `ms`, ends the process and the processes it started, as a crash would. What a stop
 * cuts off is recovered at the next start.
 *
 * It counts its own polls, never the clock: time in which the whole process was held (the computer slept, or was too
 * short of memory to run it) is not time the main thread had. A poll that comes late starts the count again, so the
 * main thread gets its full time after such a hold too. A stop request that is gone again was taken back.
 */
export interface DaemonExitWatchdog {
  /** A stop began on the main thread (a signal, a protocol request, an Electron quit). */
  arm(): void
  /** Ends the thread; the process exits by itself. */
  stop(): void
}

export interface DaemonExitWatchdogOptions {
  homeDir: string
  ownerToken: string
  /** From the first sign of a stop to the end of the process, in polls of `pollMs`. */
  ms: number
  /** How often the stop request is read. */
  pollMs?: number
  /** The process to end; this one unless a test names another. */
  pid?: number
}

const WATCHDOG_SOURCE = String.raw`
const { workerData, parentPort } = require('node:worker_threads')
const { readFileSync } = require('node:fs')
const { spawnSync } = require('node:child_process')
const { path, token, ms, pollMs, pid } = workerData
let armed = false
let asked = 0
let last = Date.now()
const end = () => {
  try { process.stderr.write('\nMMS did not exit within ' + Math.round(ms / 1000) + 's of the stop while its work held the main thread; ending it now\n') } catch {}
  if (process.platform === 'win32') {
    // The whole tree: agents, terminals and helpers the daemon started go with it, as a stop would end them.
    try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }) } catch {}
  }
  try { process.kill(pid, 'SIGKILL') } catch {}
}
const requested = () => {
  try {
    return JSON.parse(readFileSync(path, 'utf8')).token === token
  } catch {
    return false
  }
}
const poll = setInterval(() => {
  const late = Date.now() - last > pollMs + 1000
  last = Date.now()
  asked = !late && (armed || requested()) ? asked + pollMs : 0
  if (asked >= ms) { clearInterval(poll); end() }
}, pollMs)
parentPort.on('message', (message) => {
  if (message === 'arm') armed = true
  if (message === 'stop') { clearInterval(poll); parentPort.close() }
})
`

export function startDaemonExitWatchdog(opts: DaemonExitWatchdogOptions): DaemonExitWatchdog {
  const worker = new Worker(WATCHDOG_SOURCE, {
    eval: true,
    workerData: {
      path: getMmsStopRequestPath(opts.homeDir, opts.ownerToken),
      token: opts.ownerToken,
      ms: opts.ms,
      pollMs: opts.pollMs ?? 500,
      pid: opts.pid ?? process.pid
    },
    resourceLimits: { maxOldGenerationSizeMb: 16 }
  })
  // Never keeps the process alive by itself.
  worker.unref()
  worker.on('error', () => undefined)
  return {
    arm: () => worker.postMessage('arm'),
    stop: () => {
      worker.postMessage('stop')
      void worker.terminate().catch(() => undefined)
    }
  }
}

/**
 * Ends another service process the way the watchdog ends its own (`end` above): on Windows its whole tree with
 * `taskkill /T /F`, so the agents, terminals and helpers it started go too; elsewhere with `SIGKILL`. For a service
 * that was asked to stop and is still there long after its watchdog's deadline, because its watchdog cannot run either
 * (the whole process is held). Never this process.
 */
export async function endDaemonProcess(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }, () => resolve())
    })
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    /* already gone */
  }
}
