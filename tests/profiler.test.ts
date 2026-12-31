import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../src/mms/settings/SettingsStore'
import { MemoryMonitor } from '../src/mms/diagnostics/MemoryMonitor'
import { MemoryLog } from '../src/mms/diagnostics/memoryLog'
import { prepareMemoryMonitor, readThreadMemory } from '../src/mms/diagnostics/startMemoryMonitor'
import { setProfilerService, type ProfilerService, type ThreadMemory, type ThreadMemoryEntry } from '../src/mms/diagnostics/profilerService'
import { validateAppReport } from '../src/mms/diagnostics/memoryDomain'
import { HeapSummaryError, analyseHeapSnapshotFile, removeLeftoverSummaryFiles, summarizeHeapSnapshot, takeHeapSummary, type HeapSummary } from '../src/mms/diagnostics/heapSummary'
import { memoryNoticesEnabled } from '../src/renderer/hooks/useMemoryNotices'
import { HEAP_SNAPSHOT_RELATIVE_DIR } from '../src/mms/diagnostics/heapSnapshot'
import { DomainHandlerRegistry } from '../src/mms/protocol/domainRegistry'
import { createAppToolRegistry, type AppToolHost, type ProfilerToolHost } from '../src/mms/run/mcp/appTools'
import type { AppToolTurn, ToolCallContext } from '../src/mms/run/mcp/appTools/types'
import { type ProfilerSettings, type ProfilerToolName } from '../src/shared/diagnostics/profiler'
import { resolveMemoryThresholds } from '../src/shared/diagnostics/memory'
import type { MousseMainService } from '../src/mms/MousseMainService'
import type { MmsProtocolServer } from '../src/mms/protocol/server'

const T0 = Date.UTC(2026, 10, 11, 8, 0, 0)
const homes: string[] = []

/** A home whose path holds a username, to prove none of it reaches a tool's output. */
function home(name = 'alice'): string {
  const dir = mkdtempSync(join(tmpdir(), `mousse-profiler-${name}-`))
  homes.push(dir)
  return dir
}

afterEach(() => {
  setProfilerService(null)
  vi.useRealTimers()
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Strings a tool must never return: the home, the user, a prompt, another profile's title, a token. */
const PRIVATE = ['alice', 'Fix the login page', 'Other profile secret', 'sk-ant-api03-SECRET', 'ghp_SECRETTOKEN', '/home/', 'C:\\Users', '\\\\']

function expectNoPrivateData(text: string, dir: string): void {
  expect(text).not.toContain(dir)
  expect(text).not.toContain(dir.replace(/\\/g, '\\\\'))
  for (const value of PRIVATE) expect(text).not.toContain(value)
  for (const value of [process.env.USERNAME, process.env.USER]) if (value && value.length > 2) expect(text).not.toContain(value)
}

describe('profiler settings', () => {
  it('an existing install moves to off quietly, and keeps notices off when they were turned off', () => {
    for (const [legacy, noticesOnceOn] of [[undefined, true], [true, true], [false, false]] as const) {
      const dir = home()
      // An earlier build: its notices switch under notifications, no profiler settings.
      writeFileSync(join(dir, 'mousse.conf'), JSON.stringify({ settings: { notifications: { threadCompletionSound: true, allRemoteThreads: false, ...(legacy === undefined ? {} : { memoryNotices: legacy }) } } }))
      const store = new SettingsStore(MousseConfigStore.loadProfile(dir))
      expect(store.get().experimental.profiler).toEqual({ enabled: false })
      // Nothing shows while the profiler is off.
      expect(memoryNoticesEnabled(store.get())).toBe(false)
      // Turned on later, the notices follow the switch the person left.
      store.set({ experimental: { ...store.get().experimental, profiler: { ...store.get().experimental.profiler, enabled: true } } })
      expect(memoryNoticesEnabled(new SettingsStore(MousseConfigStore.loadProfile(dir)).get())).toBe(noticesOnceOn)
    }
  })
})

/** A service with one profile whose settings are a real store, and a protocol server that records its events. */
function fakeService(dir: string) {
  const settings = new SettingsStore(MousseConfigStore.loadProfile(dir))
  const events: Array<{ type: string; data: unknown }> = []
  const domains = new DomainHandlerRegistry()
  const profile = {
    settings,
    orchestrator: { activeTurnCount: () => 0, loadedSessionCount: () => 0, loadedThreadIds: () => [], isTurnActive: () => false },
    threads: { threadDbCacheStats: () => ({ threads: 0, bytes: 0, coldLoads: 0, stateReads: 0 }), threadDbCacheEntries: () => [] },
    threadRuntimes: { runtimeCount: () => 0 },
    ptyManager: { list: () => [] }
  }
  const mms = { ...profile, domains, getInstallationHost: () => undefined } as unknown as MousseMainService
  const protocolServer = {
    emitInstallationEvent: (type: string, data: unknown) => events.push({ type, data }),
    replayEventCount: () => 0,
    replayBytes: () => 0
  } as unknown as MmsProtocolServer
  return { settings, events, domains, mms, protocolServer }
}

function testMonitor(dir: string, now: { t: number }) {
  return new MemoryMonitor({
    homeDir: dir,
    version: '0.1.3',
    thresholds: resolveMemoryThresholds('{"serviceSustainMinutes":3}'),
    readCounts: async () => ({ counts: { sqliteConnections: 2, workerThreads: 2, loadedThreads: 1, threadRuntimes: 1, threadCacheThreads: 1, threadCacheMb: 0.5, replayEvents: 12, ptys: 0, fileWatchers: 1, profiles: 1, activeTurns: 0 }, workerHeaps: [4 * 1048576] }),
    readReplayBytes: () => 2 * 1048576,
    now: () => now.t,
    uptime: () => (now.t - T0) / 1000 + 100,
    sampleProcess: async () => ({ rss: 190, private: 150, heapUsed: 60, heapTotal: 80, external: 4, arrayBuffers: 1 }),
    readDetail: () => ({ heapSpaces: { old_space: 50, 'C:\\Users\\alice\\space': 1 }, heap: { totalHeapSize: 80, usedHeapSize: 60, heapSizeLimit: 4096, mallocedMemory: 1, externalMemory: 4, nativeContexts: 1, detachedContexts: 0 } }),
    readChildren: async () => [{ kind: 'claude', mb: 210 }, { kind: '/home/alice/.local/bin/sk-ant-api03-SECRET', mb: 12 }],
    childCount: () => 2,
    cpuUsage: () => ({ user: now.t * 100, system: 0 }),
    log: new MemoryLog(dir, { flushIntervalMs: 1 })
  })
}

describe('the profiler in the service', () => {
  it('takes only counters, fixed cache names and view sizes from the app', () => {
    const counters = { domNodes: 1, mountedTurns: 1, mountedRows: 1, images: 0, imagesDecodedMbEstimated: 0, canvases: 0, canvasMbEstimated: 0, webglContexts: 0, browserTabs: 0, jsHeapUsedMb: 1, jsHeapTotalMb: 2, caches: {} }
    expect(validateAppReport({ processes: [], windows: [counters] }).windows).toEqual([counters])
    expect(() => validateAppReport({ processes: [], windows: [{ ...counters, title: 'Fix the login page' }] })).toThrow(/Unexpected field/)
    expect(() => validateAppReport({ processes: [], windows: [{ ...counters, caches: { 'C:/Users/alice': { entries: 1 } } }] })).toThrow(/Unknown cache name/)
    // A cache bounded by size: its estimated KB and budget, whole numbers only.
    const sized = { ...counters, caches: { markdown: { entries: 40, kbEstimated: 1_536, limitKb: 10_240 } } }
    expect(validateAppReport({ processes: [], windows: [sized] }).windows).toEqual([sized])
    expect(() => validateAppReport({ processes: [], windows: [{ ...counters, caches: { markdown: { entries: 1, kbEstimated: 'big' } } }] })).toThrow(/kbEstimated/)
    expect(() => validateAppReport({ processes: [], windows: [{ ...counters, caches: { markdown: { entries: 1, kbEstimated: -1 } } }] })).toThrow(/kbEstimated/)
    expect(() => validateAppReport({ processes: [], windows: [{ ...counters, caches: { markdown: { entries: 1, text: '# Plan' } } }] })).toThrow(/Unexpected field/)
    expect(() => validateAppReport({ processes: [], views: [{ role: 'browser', w: 1, h: 1, visible: true, url: 'https://x' }] })).toThrow(/Unexpected field/)
    expect(() => validateAppReport({ processes: [], requestId: '../../etc' })).toThrow(/requestId/)
  })

  it('lists each thread of the caller\'s profile once, and other profiles only as totals', () => {
    const ownOrchestrator = { loadedThreadIds: () => ['t1', 't2'], isTurnActive: (id: string) => id === 't2' }
    const other = {
      orchestrator: { loadedThreadIds: () => ['private-a', 'private-b'], isTurnActive: () => true },
      threads: { threadDbCacheEntries: () => [{ threadId: 'private-a', bytes: 3 * 1048576, idleMs: 5_000 }, { bytes: 1048576, idleMs: 0 }] }
    }
    const { own: entries, others } = readThreadMemory([{
      orchestrator: ownOrchestrator,
      threads: { threadDbCacheEntries: () => [{ threadId: 't1', bytes: 2 * 1048576, idleMs: 120_000 }, { threadId: 't3', bytes: 1048576, idleMs: 0 }, { bytes: 10, idleMs: 0 }] }
    } as never, other as never], ownOrchestrator, T0)
    // Another profile: totals, with no ids, turn states or idle times.
    expect(others).toEqual({ profiles: 1, loadedThreads: 2, cachedThreads: 2, cachedBytes: 4 * 1048576 })
    expect(JSON.stringify(entries)).not.toContain('private-')
    expect(entries).toEqual(expect.arrayContaining([
      { threadId: 't1', loaded: true, cached: true, turnRunning: false, cachedBytes: 2 * 1048576, idleSeconds: 120 },
      { threadId: 't2', loaded: true, cached: false, turnRunning: true, cachedBytes: null, idleSeconds: null },
      { threadId: 't3', loaded: false, cached: true, turnRunning: false, cachedBytes: 1048576, idleSeconds: 0 },
      { loaded: false, cached: true, turnRunning: false, cachedBytes: 10, idleSeconds: 0 }
    ]))
    expect(entries).toHaveLength(4)
  })
})

/** A profiler service over a real monitor, with threads of this profile and of another one. */
function profilerFixture(dir: string, options: { activeTurns?: number; heap?: () => Promise<HeapSummary> } = {}) {
  const now = { t: Date.now() }
  const monitor = testMonitor(dir, now)
  const own: ThreadMemoryEntry[] = [
    { threadId: 'own-1', loaded: true, cached: true, turnRunning: false, cachedBytes: 3 * 1048576, idleSeconds: 60 },
    { threadId: 'own-2', loaded: true, cached: true, turnRunning: true, cachedBytes: 5 * 1048576, idleSeconds: 30 }
  ]
  const threads = vi.fn((_owner: object): ThreadMemory => ({ own, others: { profiles: 1, loadedThreads: 2, cachedThreads: 1, cachedBytes: 2 * 1048576 } }))
  const collect = vi.fn(async (windows: boolean) => {
    monitor.acceptAppReport('gui', [
      { kind: 'main', role: 'main', rss: 200, private: 150, cpu: 1.5 },
      { kind: 'renderer', role: 'window', rss: 400, private: 320, heapUsed: 90, heapTotal: 120 },
      { kind: 'gpu', role: 'gpu', rss: 380, private: 334, cpu: 3 }
    ], { windows: [{ w: 1400, h: 900, scale: 1.5, visible: true }], surfaceMb: 10.8, acrylic: true, views: { applet: 1, browser: 0, devtools: 0 }, webglContexts: 1, canvases: 2, imagesMb: 4 },
    windows ? { windows: [{ w: 1400, h: 900, scale: 1.5, visible: true, domNodes: 5200, mountedTurns: 8, mountedRows: 40, images: 3, imagesDecodedMbEstimated: 2.4, imageCacheMb: 4, canvases: 2, canvasMbEstimated: 1.1, webglContexts: 1, browserTabs: 1, jsHeapUsedMb: 90, jsHeapTotalMb: 120, caches: { codeHighlight: { entries: 30, kbEstimated: 2_048, limitKb: 51_200 }, markdown: { entries: 12, kbEstimated: 640, limitKb: 10_240 } } }], views: [{ role: 'applet', w: 640, h: 480, visible: true }] } : undefined)
    return true
  })
  const service: ProfilerService = {
    monitor: () => monitor,
    collectApp: collect,
    threads,
    activeTurns: () => options.activeTurns ?? 1,
    heapSummary: options.heap ?? (async () => { throw new Error('not in this test') }),
    refresh: () => {}
  }
  return { monitor, service, now, collect, threads }
}

const ON: ProfilerSettings = { enabled: true }
/** The caller's profile, as the orchestrator the tool host names. */
const OWNER = { profile: 'own' }

/**
 * This profile's threads: `own-1` (the caller), `own-2`, and any `extra` ones, such as the threads that delegated to
 * it or private and bot ones.
 */
function toolsFor(
  settings: () => ProfilerSettings,
  service: ProfilerService | null,
  turnActive = (_: string) => true,
  extra: Record<string, Record<string, unknown>> = {}
) {
  const profiler: () => ProfilerToolHost = () => ({ settings: settings(), service, owner: OWNER, turnActive })
  const metas: Record<string, object> = {
    'own-1': { id: 'own-1', name: 'Speed up startup', ...extra['own-1'] },
    'own-2': { id: 'own-2', name: 'Fix the login page', ...extra['own-2'] }
  }
  for (const [id, meta] of Object.entries(extra)) if (!metas[id]) metas[id] = { id, name: 'Fix the login page', ...meta }
  const host: AppToolHost = {
    delegation: () => undefined as never,
    askUser: async () => ({}),
    tasks: () => undefined,
    profiler,
    threadMeta: (threadId: string) => metas[threadId] as never,
    listThreads: () => Object.values(metas) as never
  } as unknown as AppToolHost
  return createAppToolRegistry({ host }).registry
}

const turn = {
  threadId: 'own-1', runId: 'run-1', turnToken: 'tok', mode: 'agent', modeFacts: { readOnly: false, agent: true, build: false },  subagent: false, actor: { kind: 'main' }, enabledSkills: [], loadedSkills: [], settingsEnabled: () => true
} as unknown as AppToolTurn
function ctx(signal = new AbortController().signal): ToolCallContext {
  return { caller: { threadId: 'own-1', runId: 'run-1', provider: 'claude', accessLevel: 'manage' }, turn, toolCallId: 'call-1', signal, transport: 'mcp' }
}

async function call(registry: ReturnType<typeof toolsFor>, name: ProfilerToolName, args: Record<string, unknown> = {}, context = ctx()) {
  const tool = registry.get(name)!
  const outcome = await tool.handler(args, context)
  return { outcome, value: outcome.isError ? null : JSON.parse(outcome.text) }
}

describe('the profiler tools', () => {
  it('refuse at the call when the profiler went off after listing', async () => {
    const dir = home()
    const { service } = profilerFixture(dir)
    let settings = ON
    const registry = toolsFor(() => settings, service)
    settings = { enabled: false }
    const { outcome } = await call(registry, 'profiler_overview')
    expect(outcome).toMatchObject({ isError: true, text: expect.stringContaining('profiler is off') })
  })

  it('profiler_service_breakdown names only the threads thread_list would show; private and bot ones count in a total', async () => {
    const dir = home()
    const { service } = profilerFixture(dir)
    const entry = (threadId: string | undefined, cachedBytes: number): ThreadMemoryEntry =>
      ({ ...(threadId ? { threadId } : {}), loaded: true, cached: true, turnRunning: true, cachedBytes, idleSeconds: 600 })
    service.threads = () => ({
      own: [
        entry('own-1', 1048576),
        entry('launched-1', 1048576),
        entry('private-1', 2 * 1048576),
        entry('private-child-1', 1048576),
        entry('bot-1', 3 * 1048576),
        entry('elsewhere-1', 4 * 1048576),
        entry('unknown-1', 1048576),
        entry(undefined, 1048576)
      ],
      others: { profiles: 0, loadedThreads: 0, cachedThreads: 0, cachedBytes: 0 }
    })
    const extra = {
      'own-1': { projectId: 'p1' },
      'launched-1': { projectId: 'p2', createdByThreadId: 'own-1' },
      'private-1': { projectId: 'p1', localOnly: true },
      // A subagent of a private thread is private too.
      'private-child-1': { projectId: 'p1', lineage: { parentThreadId: 'private-1', rootThreadId: 'private-1', relationship: 'subagent' } },
      'bot-1': { projectId: 'p1', botOwned: true },
      'elsewhere-1': { projectId: 'p2' }
    }
    const ids = (value: { threads: Array<{ threadId: string }> }) => value.threads.map((row) => row.threadId).sort()
    const { value, outcome } = await call(toolsFor(() => ON, service, undefined, extra), 'profiler_service_breakdown', {}, ctx())
    expect(ids(value)).toEqual(['elsewhere-1', 'launched-1', 'own-1'])
    expect(value.hiddenThreads).toEqual({ threads: 5, cachedMb: 8 })
    for (const id of ['private-', 'bot-1', 'unknown-1']) expect(outcome.text).not.toContain(id)
    expectNoPrivateData(outcome.text, dir)

    // An agent in a private thread sees the private threads, as thread_list shows them to it.
    const privateCaller = { ...extra, 'own-1': { projectId: 'p1', localOnly: true } }
    const fromPrivate = await call(toolsFor(() => ON, service, undefined, privateCaller), 'profiler_service_breakdown', {}, ctx())
    expect(ids(fromPrivate.value)).toEqual(['elsewhere-1', 'launched-1', 'own-1', 'private-1', 'private-child-1'])
    expect(fromPrivate.value.hiddenThreads).toEqual({ threads: 3, cachedMb: 5 })
  })

  it('profiler_service_breakdown never names a bot thread\'s subagents', async () => {
    const dir = home()
    const { service } = profilerFixture(dir)
    const entry = (threadId: string): ThreadMemoryEntry => ({ threadId, loaded: true, cached: true, turnRunning: false, cachedBytes: 1048576, idleSeconds: 60 })
    service.threads = () => ({
      own: [entry('own-1'), entry('bot-1'), entry('bot-sub-1'), entry('bot-sub-sub-1')],
      others: { profiles: 0, loadedThreads: 0, cachedThreads: 0, cachedBytes: 0 }
    })
    const extra = {
      'own-1': { projectId: 'p1' },
      'bot-1': { projectId: 'p1', botOwned: true },
      // A bot thread's subagents inherit its private flag, not botOwned.
      'bot-sub-1': { projectId: 'p1', lineage: { parentThreadId: 'bot-1', rootThreadId: 'bot-1', relationship: 'subagent' } },
      'bot-sub-sub-1': { projectId: 'p1', lineage: { parentThreadId: 'bot-sub-1', rootThreadId: 'bot-1', relationship: 'subagent' } }
    }
    const { value, outcome } = await call(toolsFor(() => ON, service, undefined, extra), 'profiler_service_breakdown', {}, ctx())
    expect(value.threads.map((row: { threadId: string }) => row.threadId)).toEqual(['own-1'])
    expect(value.hiddenThreads).toEqual({ threads: 3, cachedMb: 3 })
    expect(outcome.text).not.toContain('bot-')
  })

  it('reports an unexpected error class only when it is a known one', async () => {
    const dir = home()
    const { service } = profilerFixture(dir)
    const odd = new Error('x')
    odd.name = 'Speedupstartup'
    service.threads = () => { throw odd }
    const { outcome } = await call(toolsFor(() => ON, service), 'profiler_service_breakdown')
    expect(outcome.text).toBe('The profiler could not finish profiler_service_breakdown (Error). Call again in a few seconds.')
    service.threads = () => { throw new RangeError('y') }
    expect((await call(toolsFor(() => ON, service), 'profiler_service_breakdown')).outcome.text).toContain('(RangeError)')
  })

  it('an unexpected error reaches the agent as fixed text, never its message', async () => {
    const dir = home()
    const { service } = profilerFixture(dir)
    service.threads = () => { throw new Error(`EACCES: permission denied, open '${join(dir, 'threads.db')}'`) }
    const { outcome } = await call(toolsFor(() => ON, service), 'profiler_service_breakdown')
    expect(outcome).toEqual({ isError: true, text: 'The profiler could not finish profiler_service_breakdown (Error). Call again in a few seconds.' })
    expectNoPrivateData(outcome.text, dir)
    // A heap summary that fails the same way.
    const settings = ON
    const failing = profilerFixture(dir, { heap: async () => { throw new Error(`EPERM: operation not permitted, unlink '${dir}/x'`) } })
    const heap = await call(toolsFor(() => settings, failing.service), 'profiler_heap_summary')
    expect(heap.outcome).toMatchObject({ isError: true, text: expect.stringContaining('could not finish profiler_heap_summary') })
    expectNoPrivateData(heap.outcome.text, dir)
  })
})

/** A small heap snapshot in V8's format, holding the private strings a real one would. */
function syntheticSnapshot() {
  const nodeFields = ['type', 'name', 'id', 'self_size', 'edge_count', 'trace_node_id', 'detachedness']
  const nodeTypes = ['hidden', 'array', 'string', 'object', 'code', 'closure', 'regexp', 'number', 'native', 'synthetic', 'concatenated string', 'sliced string', 'symbol', 'bigint', 'object shape']
  const edgeTypes = ['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak']
  const strings = ['', '(GC roots)', 'ThreadSession', 'Fix the login page and push to C:\\Users\\alice\\repo', 'sk-ant-api03-SECRET', 'messages', 'weird name/with path', 'Map']
  const T = (name: string) => nodeTypes.indexOf(name)
  // root -> session -> [prompt string, token string, map]; root -weak-> big string (not retained).
  const nodes = [
    [T('synthetic'), 1, 1, 0, 2],
    [T('object'), 2, 3, 10_000, 3],
    [T('string'), 3, 5, 200_000, 0],
    [T('string'), 4, 7, 50_000, 0],
    [T('object'), 7, 9, 64, 0],
    [T('object'), 6, 11, 32, 0]
  ].map((n) => [...n, 0, 0])
  const NF = nodeFields.length
  const E = (type: string, name: number, to: number) => [edgeTypes.indexOf(type), name, to * NF]
  const edges = [E('element', 1, 1), E('weak', 2, 5), E('property', 5, 2), E('property', 5, 3), E('property', 5, 4)]
  return {
    snapshot: { meta: { node_fields: nodeFields, node_types: [nodeTypes], edge_fields: ['type', 'name_or_index', 'to_node'], edge_types: [edgeTypes] }, node_count: nodes.length, edge_count: edges.length },
    nodes: nodes.flat(),
    edges: edges.flat(),
    strings
  }
}

describe('the heap summary', () => {
  it('sums retained sizes by constructor and never reads string content out', () => {
    const summary = summarizeHeapSnapshot(syntheticSnapshot(), 10)
    expect(summary.nodes).toBe(5)
    expect(summary.topRetainers[0]).toMatchObject({ name: 'ThreadSession', count: 1 })
    expect(summary.topRetainers.find((entry) => entry.name === 'ThreadSession')!.retainedMb).toBeCloseTo((10_000 + 200_000 + 50_000 + 64) / 1048576, 1)
    expect(summary.biggestStrings).toEqual([
      { type: 'string', bytes: 200_000, retainedBytes: 200_000, content: 'redacted' },
      { type: 'string', bytes: 50_000, retainedBytes: 50_000, content: 'redacted' }
    ])
    // The weakly held object is not reachable, and a name that is not an identifier is dropped.
    expect(summary.topRetainers.map((entry) => entry.name)).not.toContain('weird name/with path')
    const text = JSON.stringify(summary)
    for (const value of ['Fix the login page', 'sk-ant-api03-SECRET', 'alice', 'messages']) expect(text).not.toContain(value)
  })

  it('analyses a real snapshot in a worker, and deletes the file whatever happens', async () => {
    const dir = home()
    // A real V8 snapshot, of a small worker's heap.
    const file = join(dir, 'real.heapsnapshot')
    await new Promise<void>((resolve, reject) => {
      const worker = new Worker("const v8 = require('node:v8'); const { workerData, parentPort } = require('node:worker_threads'); globalThis.kept = 'Fix the login page ' + 'x'.repeat(5000); v8.writeHeapSnapshot(workerData); parentPort.postMessage('done')", { eval: true, workerData: file })
      worker.once('message', () => { void worker.terminate(); resolve() })
      worker.once('error', reject)
    })
    const summary = await analyseHeapSnapshotFile(file, 10)
    // The file is several of the pieces it is read in; the same as when it is parsed whole.
    expect(statSync(file).size).toBeGreaterThan(2 << 20)
    expect(summary).toEqual(summarizeHeapSnapshot(JSON.parse(readFileSync(file, 'utf8')), 10))
    expect(summary.nodes).toBeGreaterThan(1000)
    expect(summary.byType.map((entry) => entry.type)).toContain('string')
    expect(summary.biggestStrings.length).toBeGreaterThan(0)
    expect(JSON.stringify(summary)).not.toContain('Fix the login page')

    // A buffer over 4 GB keeps its size, and a long text with quotes and brackets moves no name after it.
    const large = syntheticSnapshot()
    large.nodes[4 * large.snapshot.meta.node_fields.length + 3] = 5 * 2 ** 30
    large.strings[4] = `"quoted" [naïve] \\ ${'x'.repeat(100)}`
    writeFileSync(file, JSON.stringify(large))
    const read = await analyseHeapSnapshotFile(file, 10)
    expect(read).toEqual(summarizeHeapSnapshot(large, 10))
    expect(read.topRetainers.find((entry) => entry.name === 'Map')).toMatchObject({ selfMb: 5120 })

    const written: string[] = []
    const result = await takeHeapSummary(dir, 10, { write: (target) => { writeFileSync(target, JSON.stringify(syntheticSnapshot())); written.push(target); return target }, analyse: (target, top) => analyseHeapSnapshotFile(target, top) })
    expect(result.nodes).toBe(5)
    expect(readdirSync(join(dir, HEAP_SNAPSHOT_RELATIVE_DIR))).toEqual([])
    // A parse error comes back by its class alone: its message would quote the file.
    const failed = takeHeapSummary(dir, 10, { write: (target) => { writeFileSync(target, 'not json Fix the login page'); return target } })
    await expect(failed).rejects.toThrow(/heap analysis failed \(SyntaxError\)/)
    await failed.catch((error: Error) => expect(error.message).not.toContain('Fix the login page'))
    expect(readdirSync(join(dir, HEAP_SNAPSHOT_RELATIVE_DIR))).toEqual([])
  })

  it('a folder it cannot create or a file it cannot delete never puts the home path in an error', async () => {
    const dir = home()
    const analyse = async (): Promise<HeapSummary> => ({ nodes: 7, totalMb: 0, byType: [], topRetainers: [], biggestStrings: [] })
    // `diagnostics` is a file: creating the snapshot folder fails with an error naming the path.
    writeFileSync(join(dir, 'diagnostics'), 'not a folder')
    const failed = takeHeapSummary(dir, 10, { write: (target) => target, analyse })
    await expect(failed).rejects.toThrow(new HeapSummaryError('The heap snapshot could not be written.'))
    await failed.catch((caught: Error) => expectNoPrivateData(caught.message, dir))

    // A summary whose file cannot be deleted (here a folder, so the delete throws) still returns its summary.
    const other = home()
    const summary = await takeHeapSummary(other, 10, { write: (target) => { mkdirSync(target); return target }, analyse })
    expect(summary.nodes).toBe(7)
  })

  it('deletes heap summary files a crash left behind, at service start and before each summary, and keeps asked-for snapshots', async () => {
    const dir = home()
    const folder = join(dir, HEAP_SNAPSHOT_RELATIVE_DIR)
    const leave = () => {
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'agent-1700000000000.heapsnapshot'), '{"Fix the login page":1}')
      writeFileSync(join(folder, 'heap-2026-11-11T08-00-00-000Z.heapsnapshot'), '{}')
    }
    leave()
    expect(removeLeftoverSummaryFiles(dir)).toBe(1)
    expect(readdirSync(folder)).toEqual(['heap-2026-11-11T08-00-00-000Z.heapsnapshot'])
    expect(removeLeftoverSummaryFiles(home())).toBe(0)

    // Before a summary: the leftover is gone before the new file is written.
    leave()
    let seen: string[] = []
    await takeHeapSummary(dir, 10, { write: (target) => { seen = readdirSync(folder); writeFileSync(target, '{}'); return target }, analyse: async () => ({ nodes: 0, totalMb: 0, byType: [], topRetainers: [], biggestStrings: [] }) })
    expect(seen).toEqual(['heap-2026-11-11T08-00-00-000Z.heapsnapshot'])

    // At service start, even with the profiler off.
    leave()
    const { mms, protocolServer } = fakeService(dir)
    const handle = prepareMemoryMonitor({ mms, protocolServer, homeDir: dir, version: '0.1.3', env: {}, createMonitor: () => testMonitor(dir, { t: T0 }) })!
    expect(readdirSync(folder)).toEqual(['heap-2026-11-11T08-00-00-000Z.heapsnapshot'])
    handle.stop()
  })
})
