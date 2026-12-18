import { describe, expect, it } from 'vitest'
import { DEFAULT_MEMORY_THRESHOLDS, detectBreaches, memoryIssue, type MemorySample, type ServiceCounts } from '../src/shared/diagnostics/memory'

const MIN = 60_000
const T0 = Date.UTC(2026, 10, 11, 8, 0, 0)

const COUNTS: ServiceCounts = {
  sqliteConnections: 3,
  workerThreads: 2,
  loadedThreads: 1,
  threadRuntimes: 2,
  threadCacheThreads: 1,
  threadCacheMb: 1.5,
  replayEvents: 40,
  ptys: 0,
  fileWatchers: 2,
  providerProcesses: 1,
  profiles: 1,
  activeTurns: 0
}

/** One sample a minute from T0 (service up 10 min at the first), private memory from `mb(i)`, one service run. */
function series(minutes: number, mb: (i: number) => number, counts: (i: number) => Partial<ServiceCounts> = () => ({}), firstUp = 600): MemorySample[] {
  return Array.from({ length: minutes + 1 }, (_, i) => ({
    t: T0 + i * MIN,
    up: firstUp + i * 60,
    run: '100-1',
    service: { rss: mb(i) + 30, private: mb(i), heapUsed: 50, heapTotal: 70 },
    counts: { ...COUNTS, ...counts(i) }
  }))
}

describe('memory issue text', () => {
  const history = series(20, () => 700)
  const sample: MemorySample = {
    ...history[history.length - 1],
    app: [
      { kind: 'main', role: 'main', rss: 210, private: 160, heapUsed: 40, heapTotal: 60, cpu: 1.5 },
      { kind: 'renderer', role: 'window', rss: 400, private: 350 },
      { kind: 'gpu', role: 'gpu', rss: 420, private: 334 }
    ],
    hints: { windows: [{ w: 1600, h: 1000, scale: 1.5, visible: true }], surfaceMb: 13.7, acrylic: true, views: { applet: 2, browser: 0, devtools: 0 }, webglContexts: 1, canvases: 3, imagesMb: 4.2 },
    children: [{ kind: 'claude', mb: 220 }, { kind: 'C:\\Users\\alice\\bin\\tool', mb: 10 }],
    workers: [12.5, 3]
  }
  history[history.length - 1] = sample
  const issue = memoryIssue({
    version: '0.1.3-nightly.20261111',
    os: { platform: 'win32', release: '10.0.26300', arch: 'x64', totalMemMb: 32_768 },
    sample,
    detail: {
      heapSpaces: { old_space: 80.2, code_space: 6.1, '/home/alice/x': 1 },
      heap: { totalHeapSize: 90, usedHeapSize: 70, heapSizeLimit: 4096, mallocedMemory: 2, externalMemory: 5, nativeContexts: 2, detachedContexts: 0 }
    },
    history,
    breaches: detectBreaches(history, DEFAULT_MEMORY_THRESHOLDS, sample.t),
    thresholds: DEFAULT_MEMORY_THRESHOLDS
  })

  it('holds numbers, the version and the OS, and nothing personal', () => {
    expect(issue.title).toBe('Memory: Service 700 MB while idle, above 300 MB for 15 min')
    expect(issue.body).toContain('**Version:** 0.1.3-nightly.20261111')
    expect(issue.body).toContain('| Service | 700 | 730 | - | 50 | 70 |')
    // The agent CLIs and tools are one line of the app, each named in the breakdown below the table.
    expect(issue.body).toContain('| Agents and tools (2) | - | 230 |')
    expect(issue.body).toContain('- Agents and tools (2): claude 220, other 10 MB')
    expect(issue.body).toContain('| Main | 160 | 210 | 1.5 | 40 | 60 |')
    expect(issue.body).toContain('| GPU | 334 | 420 |')
    expect(issue.body).toContain('| Desktop total | - |')
    expect(issue.body).toContain('| Workload total | - |')
    expect(issue.body).toContain('not unique physical RAM')
    expect(issue.body).toContain('Memory is private bytes.')
    expect(issue.body).toContain('**Service at start (idle, minutes 5 to 15):** 400 MB')
    expect(issue.body).toContain('applet views 2')
    expect(`${issue.title}\n${issue.body}\n${decodeURIComponent(issue.url)}`).not.toMatch(/alice|Users|home\/|\\/)
  })
})
