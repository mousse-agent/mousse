import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryMonitor, type ServiceCountsReading } from '../src/mms/diagnostics/MemoryMonitor'
import { MemoryLog, readMemoryLog, samplesOf } from '../src/mms/diagnostics/memoryLog'
import { resetLiveCounts } from '../src/mms/diagnostics/liveCounts'
import { registerMemoryDiagnosticsMethods, validateAppReport, type MemoryMonitorHolder } from '../src/mms/diagnostics/memoryDomain'
import { HEAP_SNAPSHOT_RELATIVE_DIR, writeHeapSnapshotFile } from '../src/mms/diagnostics/heapSnapshot'
import { DomainHandlerRegistry } from '../src/mms/protocol/domainRegistry'
import { resolveMemoryThresholds, type MemoryNotice } from '../src/shared/diagnostics/memory'
import type { HandlerContext } from '../src/mms/protocol/handlers'

const MIN = 60_000
const T0 = Date.UTC(2026, 10, 11, 8, 0, 0)
const homes: string[] = []

function home(name = 'alice'): string {
  // A home whose path holds a username, to prove none of it reaches the log or the report.
  const dir = mkdtempSync(join(tmpdir(), `mousse-mem-${name}-`))
  homes.push(dir)
  return dir
}

afterEach(() => {
  resetLiveCounts()
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const READING: ServiceCountsReading = {
  counts: { sqliteConnections: 2, workerThreads: 2, loadedThreads: 1, threadRuntimes: 1, threadCacheThreads: 1, threadCacheMb: 0.5, replayEvents: 12, ptys: 0, fileWatchers: 1, profiles: 1, activeTurns: 0 },
  workerHeaps: [4 * 1024 * 1024]
}

function monitorAt(dir: string, opts: { mb: () => number; now: { t: number }; notices?: MemoryNotice[]; thresholds?: string }) {
  return new MemoryMonitor({
    homeDir: dir,
    version: '0.1.3',
    thresholds: resolveMemoryThresholds(opts.thresholds ?? '{"serviceSustainMinutes":3,"servicePrivateMb":500,"serviceSevereMb":900}'),
    readCounts: async () => READING,
    readReplayBytes: () => 2 * 1024 * 1024,
    onNotice: (notice) => opts.notices?.push(notice),
    now: () => opts.now.t,
    uptime: () => (opts.now.t - T0) / 1000 + 100,
    sampleProcess: async () => ({ rss: opts.mb() + 40, private: opts.mb(), heapUsed: 60, heapTotal: 80, external: 4, arrayBuffers: 1 }),
    readDetail: () => ({ heapSpaces: { old_space: 50 }, heap: { totalHeapSize: 80, usedHeapSize: 60, heapSizeLimit: 4096, mallocedMemory: 1, externalMemory: 4, nativeContexts: 1, detachedContexts: 0 } }),
    readChildren: async () => [{ kind: 'claude', mb: 210 }],
    childCount: () => 1,
    log: new MemoryLog(dir, { flushIntervalMs: 1 })
  })
}

async function run(monitor: MemoryMonitor, now: { t: number }, minutes: number): Promise<void> {
  for (let i = 0; i < minutes; i++) {
    await monitor.tick()
    now.t += MIN
  }
}

describe('memory monitor', () => {
  it('logs one line of numbers a minute, and only numbers', async () => {
    const dir = home()
    const now = { t: T0 }
    const monitor = monitorAt(dir, { mb: () => 150, now })
    await run(monitor, now, 6)
    monitor.stop()
    const lines = readMemoryLog(join(dir, 'diagnostics', 'memory.jsonl'))
    const samples = samplesOf(lines)
    expect(samples).toHaveLength(6)
    expect(samples[0]).toMatchObject({ t: T0, service: { private: 150, rss: 190 }, counts: { loadedThreads: 1, providerProcesses: 1 }, workers: [4], replayMb: 2, children: [{ kind: 'claude', mb: 210 }] })
    // Child rows stay in every sample; their memory and replay size refresh every fifth sample.
    expect(samples[1].children).toEqual([{ kind: 'claude', mb: 210 }])
    expect(samples[1].replayMb).toBeUndefined()
    expect(samples[5].replayMb).toBe(2)
    const text = readFileSync(join(dir, 'diagnostics', 'memory.jsonl'), 'utf8')
    expect(text).not.toContain('alice')
    expect(text).not.toContain(dir)
    expect(monitor.status()).toMatchObject({ breaches: [], notice: null, logFile: 'diagnostics/memory.jsonl' })
  })

  it('never writes a heap snapshot by itself, however severe', async () => {
    const dir = home()
    const now = { t: T0 }
    const monitor = monitorAt(dir, { mb: () => 2_000, now })
    await run(monitor, now, 20)
    monitor.stop()
    expect(readdirSync(join(dir, 'diagnostics')).filter((name) => name.includes('heap'))).toEqual([])
  })

  it('writes a heap snapshot only when asked, confirmed and idle, outside the numbers-only log', async () => {
    const dir = home()
    const now = { t: T0 }
    const monitor = monitorAt(dir, { mb: () => 150, now })
    let active = 1
    const holder: MemoryMonitorHolder = {
      monitor,
      activeTurns: () => active,
      writeHeapSnapshot: () => writeHeapSnapshotFile(dir, now.t, (file) => { writeFileSync(file, '{"snapshot":{}}'); return file })
    }
    const registry = new DomainHandlerRegistry()
    registerMemoryDiagnosticsMethods(registry, holder)
    const ctx = (clientType: 'cli' | 'bridge') => ({ connection: { id: 'c1', capabilities: new Set<string>(), clientType } }) as unknown as HandlerContext
    await expect(registry.dispatch(ctx('cli'), 'diagnostics.memory.heapSnapshot', {})).rejects.toMatchObject({ code: 'confirm_required' })
    await expect(registry.dispatch(ctx('cli'), 'diagnostics.memory.heapSnapshot', { confirm: true })).rejects.toMatchObject({ code: 'busy' })
    await expect(registry.dispatch(ctx('bridge'), 'diagnostics.memory.heapSnapshot', { confirm: true })).rejects.toMatchObject({ code: 'forbidden' })
    active = 0
    const written = await registry.dispatch(ctx('cli'), 'diagnostics.memory.heapSnapshot', { confirm: true }) as { file: string; mb: number }
    expect(written.file).toMatch(new RegExp(`^${HEAP_SNAPSHOT_RELATIVE_DIR}/heap-.*\\.heapsnapshot$`))
    expect(readdirSync(join(dir, HEAP_SNAPSHOT_RELATIVE_DIR))).toHaveLength(1)
    // Only this user may read it (POSIX modes; Windows has no such bits).
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, HEAP_SNAPSHOT_RELATIVE_DIR)).mode & 0o777).toBe(0o700)
      expect(statSync(join(dir, written.file)).mode & 0o777).toBe(0o600)
    }
    // Only two are kept.
    for (let i = 1; i <= 3; i++) { now.t += 1_000; await registry.dispatch(ctx('cli'), 'diagnostics.memory.heapSnapshot', { confirm: true }) }
    expect(readdirSync(join(dir, HEAP_SNAPSHOT_RELATIVE_DIR))).toHaveLength(2)
    await monitor.flush()
    const line = readMemoryLog(join(dir, 'diagnostics', 'memory.jsonl')).find((entry) => entry.type === 'heap-snapshot')
    expect(line).toMatchObject({ type: 'heap-snapshot', file: written.file })
    monitor.stop()
  })

  it('builds an issue with no home path, username or thread title', async () => {
    const dir = home('bob')
    const now = { t: T0 }
    const monitor = monitorAt(dir, { mb: () => 600, now })
    await run(monitor, now, 5)
    monitor.acceptAppReport('c1', [
      { kind: 'main', role: 'main', rss: 200, private: 150 },
      { kind: 'renderer', role: 'window', rss: 500, private: 420, heapUsed: 90, heapTotal: 120 },
      { kind: 'gpu', role: 'gpu', rss: 400, private: 334, cpu: 2 }
    ], { windows: [{ w: 1200, h: 800, scale: 2, visible: true }], surfaceMb: 14.6, acrylic: false, views: { applet: 1, browser: 0, devtools: 0 }, webglContexts: 2, canvases: 2 })
    await run(monitor, now, 1)
    const issue = await monitor.issue()
    monitor.stop()
    const everything = `${issue.title}\n${issue.body}\n${decodeURIComponent(issue.url)}`
    expect(issue.title).toContain('Service 600 MB')
    expect(issue.body).toContain('| Window | 420 | 500 | - | 90 | 120 |')
    expect(issue.body).toContain('| GPU | 334 | 400 | 2 | - | - |')
    expect(issue.body).toContain('WebGL contexts 2')
    expect(monitor.status().sample?.hints?.surfaceMb).toBe(14.6)
    for (const personal of [dir, 'bob', 'Fix the login page', 'mousse-agent/secret-project', process.env.USERNAME, process.env.USER]) {
      if (personal) expect(everything).not.toContain(personal)
    }
  })

  it('takes only known process kinds, roles and numbers from the app', () => {
    expect(validateAppReport({ processes: [{ kind: 'renderer', role: 'applet', rss: 12.34, private: 10, cpu: 0.25 }] }))
      .toEqual({ processes: [{ kind: 'renderer', role: 'applet', rss: 12.3, private: 10, cpu: 0.3 }] })
    expect(() => validateAppReport({ processes: [{ kind: 'renderer', rss: 1, title: 'My thread' }] })).toThrow(/Unexpected field/)
    expect(() => validateAppReport({ processes: [{ kind: 'C:/x', rss: 1 }] })).toThrow(/Unknown process kind/)
    expect(() => validateAppReport({ processes: [{ kind: 'renderer', role: 'https://example.com', rss: 1 }] })).toThrow(/Unknown process role/)
    expect(() => validateAppReport({ processes: [{ kind: 'main', rss: '1' }] })).toThrow()
    const hints = { windows: [{ w: 800, h: 600, scale: 1.25, visible: false }], surfaceMb: 0, acrylic: true, views: { applet: 0, browser: 1, devtools: 0 }, webglContexts: 0, canvases: 1 }
    expect(validateAppReport({ processes: [], hints }).hints).toEqual(hints)
    expect(() => validateAppReport({ processes: [], hints: { ...hints, title: 'x' } })).toThrow(/Unexpected field/)
    expect(() => validateAppReport({ processes: [], hints: { ...hints, windows: [{ w: 1, h: 1, scale: 1, visible: true, url: 'x' }] } })).toThrow(/Unexpected field/)
  })
})
