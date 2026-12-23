/** The service's stall watch: a short hold of the main thread gets one line, with no stack, and is rate-capped. */
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { startDaemonStallWatch, type DaemonStallWatch } from '../src/cli/daemonStallWatch'
import { mainThreadHeldMs } from '../src/mms/diagnostics/mainThreadHeld'

let watch: DaemonStallWatch | null = null
let dir = ''
afterEach(() => {
  watch?.stop()
  watch = null
  if (dir) rmSync(dir, { recursive: true, force: true })
})

const hold = (ms: number): void => {
  const until = Date.now() + ms
  while (Date.now() < until) {
    /* the main thread is busy */
  }
}
const lines = (path: string): string[] =>
  existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter((line) => line.includes('[warn:stall]')) : []

it('logs a hold of the main thread under the stall threshold once, with how long and how busy, and no stack', async () => {
  dir = mkdtempSync(join(tmpdir(), 'stall-watch-'))
  const log = join(dir, 'daemon.log')
  watch = startDaemonStallWatch({ logPath: log, heartbeatMs: 50, pollMs: 50, noteMs: 300, thresholdMs: 5_000, maxNotesPerHour: 1 })
  expect(watch).not.toBeNull()
  await new Promise((resolve) => setTimeout(resolve, 300))
  const heldBefore = mainThreadHeldMs()!
  hold(800)
  // The 50 ms heartbeat is at least 750 ms late: the turns' held time counts it (`mainThreadHeld.ts`).
  expect(mainThreadHeldMs()! - heldBefore).toBeGreaterThanOrEqual(700)
  await vi.waitFor(() => expect(lines(log)).toHaveLength(1), { timeout: 3_000 })
  const [line] = lines(log)
  expect(line).toMatch(/main thread was held 0\.[6-9] s|main thread was held 1\.\d s/)
  expect(line).toContain('busyMs')
  expect(line).not.toContain('stack')
  // Over the hourly cap: the next short hold is counted, not written.
  hold(800)
  await new Promise((resolve) => setTimeout(resolve, 500))
  expect(lines(log)).toHaveLength(1)
  // A stopped watch counts nothing: a turn's lines then carry no held time.
  watch!.stop()
  watch = null
  expect(mainThreadHeldMs()).toBeUndefined()
}, 15_000)

it('still logs duration when capped, and samples stack for a 12 s hold over the cap', async () => {
  dir = mkdtempSync(join(tmpdir(), 'stall-watch-cap-'))
  const log = join(dir, 'daemon.log')
  const wait = (ms: number): void => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  }
  watch = startDaemonStallWatch({
    logPath: log,
    heartbeatMs: 50,
    pollMs: 50,
    noteMs: 100_000,
    thresholdMs: 300,
    maxPerHour: 1,
    resampleMs: 15_000
  })
  expect(watch).not.toBeNull()
  await new Promise((resolve) => setTimeout(resolve, 200))

  // First stall consumes the hourly sampling budget (maxPerHour: 1).
  wait(450)
  await vi.waitFor(() => expect(lines(log).some((l) => l.includes('"stack"'))).toBe(true), { timeout: 5_000 })
  await vi.waitFor(() => expect(lines(log).some((l) => l.includes('"samples":1'))).toBe(true), { timeout: 5_000 })
  const afterFirst = lines(log).length

  // Second stall is over the cap and below 10 s: no stack, but MUST still log its closing duration line.
  wait(450)
  await vi.waitFor(() => expect(lines(log).length).toBeGreaterThan(afterFirst), { timeout: 3_000 })
  const cappedLines = lines(log).slice(afterFirst)
  expect(cappedLines.some((l) => l.includes('"stack"'))).toBe(false)
  expect(cappedLines.some((l) => /main thread was held/.test(l) && l.includes('"samples":0'))).toBe(true)
  const afterSecond = lines(log).length

  // Third stall is over the cap and lasts 12 s (>= 10 s severe threshold): MUST log both duration and stack.
  wait(12_000)
  await vi.waitFor(() => {
    const severe = lines(log).slice(afterSecond)
    expect(severe.some((l) => l.includes('"stack"'))).toBe(true)
    expect(severe.some((l) => /main thread was held 1[123]\.\d s/.test(l))).toBe(true)
  }, { timeout: 5_000 })
  const severeLines = lines(log).slice(afterSecond)
  expect(severeLines.some((l) => l.includes('"stack"') && l.includes('"sample":1'))).toBe(true)
  expect(severeLines.some((l) => /main thread was held 1[123]\.\d s/.test(l) && l.includes('"overCap":true'))).toBe(true)
}, 30_000)

it('reads holds on the monotonic clock: a wall clock set back is not a hold', async () => {
  dir = mkdtempSync(join(tmpdir(), 'stall-watch-'))
  const log = join(dir, 'daemon.log')
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    watch = startDaemonStallWatch({ logPath: log, heartbeatMs: 50, pollMs: 50, noteMs: 300, thresholdMs: 1_000 })
    // The wall clock jumps an hour back: with wall-clock stamps the watch would read a one-hour stall.
    vi.setSystemTime(Date.now() - 3_600_000)
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(lines(log)).toEqual([])
  } finally {
    vi.useRealTimers()
  }
}, 15_000)

it('stops its heartbeat when its thread exits or fails on its own', async () => {
  const workers: EventEmitter[] = []
  vi.resetModules()
  vi.doMock('node:worker_threads', () => ({
    Worker: class extends EventEmitter {
      constructor() {
        super()
        workers.push(this)
      }
      unref(): void {}
      terminate(): Promise<number> {
        return Promise.resolve(0)
      }
    }
  }))
  try {
    const { startDaemonStallWatch: start } = await import('../src/cli/daemonStallWatch')
    const cleared = vi.spyOn(globalThis, 'clearInterval')
    for (const event of ['exit', 'error']) {
      cleared.mockClear()
      const started = start({ logPath: join(tmpdir(), 'unused.log') })
      expect(started).not.toBeNull()
      workers.at(-1)!.emit(event, event === 'error' ? new Error('boom') : 1)
      expect(cleared).toHaveBeenCalledTimes(1)
    }
    cleared.mockRestore()
  } finally {
    vi.doUnmock('node:worker_threads')
    vi.resetModules()
  }
})
