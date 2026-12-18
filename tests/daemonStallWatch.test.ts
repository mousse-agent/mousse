/** The service's stall watch: a short hold of the main thread gets one line, with no stack, and is rate-capped. */
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { startDaemonStallWatch, type DaemonStallWatch } from '../src/cli/daemonStallWatch'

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
  hold(800)
  await vi.waitFor(() => expect(lines(log)).toHaveLength(1), { timeout: 3_000 })
  const [line] = lines(log)
  expect(line).toMatch(/main thread was held 0\.[6-9] s|main thread was held 1\.\d s/)
  expect(line).toContain('busyMs')
  expect(line).not.toContain('stack')
  // Over the hourly cap: the next short hold is counted, not written.
  hold(800)
  await new Promise((resolve) => setTimeout(resolve, 500))
  expect(lines(log)).toHaveLength(1)
}, 15_000)
