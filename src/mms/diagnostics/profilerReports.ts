/**
 * What the profiler's agent tools return, built from the monitor's samples: numbers and fixed names only, as in the
 * memory log. A thread is named by its id only, and only when it is a thread of the caller's own profile; other
 * profiles count only in totals. Pure, so each shape is tested without a service.
 */
import {
  appMb,
  largestOfKind,
  memoryTable,
  memoryTotals,
  MEMORY_TOTAL_SCOPE,
  serviceMb,
  type AppHints,
  type MemoryDetail,
  type MemorySample,
  type MemoryStatus,
  type MemoryThresholds,
  type ServiceCounts
} from '../../shared/diagnostics/memory'
import type { AppViewInfo, WindowCounters } from '../../shared/diagnostics/profiler'
import type { AppWindowDetail } from './MemoryMonitor'
import type { ThreadMemory } from './profilerService'
import type { ChildTreeReading } from './processDescendants'

const UNITS = `${MEMORY_TOTAL_SCOPE} MB fields use 1024^2 bytes. privateMb is a legacy field: desktop footprint on macOS, private bytes on Windows, platform-specific private/anonymous counters where available on Linux; never an RSS fallback. app.totalMb, appMb, serviceMb, gpuMb, largestWindowMb and trends retain the legacy alert measure (private/footprint with RSS fallback; app includes children and excludes service); do not use them as resident or private totals. Use memoryTotals or the explicit WorkingSetMb fields. CPU is percent of one core since the previous sample.`

function r1(n: number): number {
  return Math.round(n * 10) / 10
}

/** A fixed name (`claude`, `old_space`); anything else, such as a path, becomes `other`. */
function fixedName(value: string): string {
  return /^[a-z][a-z0-9_-]{0,39}$/.test(value) ? value : 'other'
}

function processRows(sample: MemorySample) {
  return memoryTable(sample).map((row) => ({
    label: row.label,
    group: row.group,
    ...(row.private !== undefined ? { privateMb: row.private } : {}),
    ...(row.rss !== undefined ? { workingSetMb: row.rss } : {}),
    ...(row.cpu !== undefined ? { cpuPercent: row.cpu } : {}),
    ...(row.heapUsed !== undefined ? { heapUsedMb: row.heapUsed } : {}),
    ...(row.heapTotal !== undefined ? { heapTotalMb: row.heapTotal } : {}),
    ...(row.detail !== undefined ? { detail: row.detail } : {})
  }))
}

/** `profiler_overview`. */
export function overviewReport(status: MemoryStatus, thresholds: MemoryThresholds, now: number) {
  const sample = status.sample
  if (!sample) return { profiler: 'on', sample: null, note: 'No sample yet. Call profiler_sample_now.' }
  const service = serviceMb(sample)
  const trend = status.trend.slice(-24)
  const stepMinutes = trend.length > 1 ? Math.round((trend[trend.length - 1].t - trend[0].t) / (trend.length - 1) / 60_000) : null
  return {
    profiler: 'on',
    sampledSecondsAgo: Math.max(0, Math.round((now - sample.t) / 1000)),
    serviceUptimeMinutes: Math.round(sample.up / 60),
    activeTurns: sample.counts.activeTurns,
    processes: processRows(sample),
    childrenSampledSecondsAgo: childReadingAge(sample, now),
    memoryTotals: memoryTotals(sample),
    service: {
      mb: service,
      baselineMb: status.baselineMb,
      timesBaseline: status.baselineMb ? r1(service / status.baselineMb) : null,
      growthMbPerHour: status.growthMbPerHour,
      limits: { idleMb: thresholds.servicePrivateMb, severeMb: thresholds.serviceSevereMb, baselineFactor: thresholds.serviceBaselineFactor }
    },
    app: { metric: 'legacy-mixed-alert-measure', totalMb: appMb(sample), gpuMb: largestOfKind(sample, 'gpu'), largestWindowMb: largestOfKind(sample, 'renderer') },
    trend: {
      everyMinutes: stepMinutes,
      serviceMb: trend.map((p) => Math.round(p.service)),
      appMb: trend.map((p) => (p.app === null ? null : Math.round(p.app))),
      gpuMb: trend.map((p) => (p.gpu === null ? null : Math.round(p.gpu)))
    },
    breaches: status.breaches.map((b) => ({ kind: b.kind, summary: b.summary, ...(b.severe ? { severe: true } : {}) })),
    units: UNITS
  }
}

const MAX_THREADS = 50

/** `profiler_service_breakdown`. */
export function serviceBreakdownReport(input: {
  sample: MemorySample
  detail: MemoryDetail
  thresholds: MemoryThresholds
  threads: ThreadMemory
  cacheLimits: { threads: number; mb: number }
  replayLimitPerProfile: { events: number; mb: number }
}) {
  const { sample, detail, thresholds } = input
  const c: ServiceCounts = sample.counts
  const others = input.threads.others
  const threads = [...input.threads.own].sort((a, b) => (b.cachedBytes ?? -1) - (a.cachedBytes ?? -1) || Number(b.loaded) - Number(a.loaded))
  return {
    service: { mb: serviceMb(sample), workingSetMb: sample.service.rss, ...(sample.service.cpu !== undefined ? { cpuPercent: sample.service.cpu } : {}) },
    heap: {
      usedMb: detail.heap.usedHeapSize,
      totalMb: detail.heap.totalHeapSize,
      limitMb: detail.heap.heapSizeLimit,
      mallocedMb: detail.heap.mallocedMemory,
      externalMb: detail.heap.externalMemory,
      nativeContexts: detail.heap.nativeContexts,
      detachedContexts: detail.heap.detachedContexts
    },
    heapSpacesMb: Object.fromEntries(Object.entries(detail.heapSpaces).map(([name, size]) => [fixedName(name), size])),
    workerHeapsMb: sample.workers ?? [],
    counts: {
      loadedThreads: c.loadedThreads,
      cachedThreads: c.threadCacheThreads,
      threadRuntimes: c.threadRuntimes,
      workerThreads: c.workerThreads,
      sqliteConnections: c.sqliteConnections,
      replayEvents: c.replayEvents,
      terminals: c.ptys,
      fileWatchers: c.fileWatchers,
      childProcesses: c.providerProcesses,
      profiles: c.profiles,
      activeTurns: c.activeTurns
    },
    bounds: { ...thresholds.counts },
    caches: {
      threadDatabase: { threads: c.threadCacheThreads, mb: c.threadCacheMb, maxThreads: input.cacheLimits.threads, maxMb: input.cacheLimits.mb },
      replayBuffer: { events: c.replayEvents, mb: sample.replayMb ?? null, maxEventsPerProfile: input.replayLimitPerProfile.events, maxMbPerProfile: input.replayLimitPerProfile.mb }
    },
    threads: threads.slice(0, MAX_THREADS).map((entry) => ({
      threadId: entry.threadId ?? null,
      loaded: entry.loaded,
      cached: entry.cached,
      turnRunning: entry.turnRunning,
      cachedMb: entry.cachedBytes === null ? null : r1(entry.cachedBytes / 1048576),
      idleMinutes: entry.idleSeconds === null ? null : Math.round(entry.idleSeconds / 60)
    })),
    threadsNotListed: Math.max(0, threads.length - MAX_THREADS),
    // This profile's threads the agent may not see named (private, a bot's, outside its projects): totals only.
    hiddenThreads: { threads: input.threads.hidden?.threads ?? 0, cachedMb: r1((input.threads.hidden?.cachedBytes ?? 0) / 1048576) },
    otherProfiles: { profiles: others.profiles, loadedThreads: others.loadedThreads, cachedThreads: others.cachedThreads, cachedMb: r1(others.cachedBytes / 1048576) },
    bytes:
      'cachedMb is measured: the serialized size of the rows and state the thread database cache holds for the thread. Its objects on the heap take roughly 2 to 3 times that (an estimate). A loaded thread with no cache entry has no measured size.'
  }
}

function windowEntry(w: WindowCounters, index: number) {
  const { w: width, h, scale, visible, ...counters } = w
  return {
    window: index + 1,
    ...(width !== undefined && h !== undefined ? { size: { w: width, h, scale: scale ?? 1, visible: visible ?? true } } : {}),
    ...counters
  }
}

/** `profiler_window_breakdown`. `detail` is null when no desktop app answered. */
export function windowBreakdownReport(detail: AppWindowDetail | null, sample: MemorySample | null, now: number) {
  if (!detail) return { app: null, note: 'No desktop app answered. Open Mousse and call again.' }
  const windowRows = (sample?.app ?? []).filter((p) => p.role === 'window')
  return {
    reportedSecondsAgo: Math.max(0, Math.round((now - detail.at) / 1000)),
    windows: detail.windows.map(windowEntry),
    windowProcessesMb: windowRows.map((p) => p.private ?? p.rss),
    windowProcesses: windowRows.map((p) => ({
      mb: p.private ?? p.rss,
      ...(p.heapUsed !== undefined ? { jsHeapUsedMb: p.heapUsed, jsHeapTotalMb: p.heapTotal ?? p.heapUsed } : {}),
      ...(p.blinkUsed !== undefined ? { blinkUsedMb: p.blinkUsed, blinkTotalMb: p.blinkTotal ?? p.blinkUsed } : {}),
      ...(p.resourcesMb !== undefined ? { resourceCacheMb: p.resourcesMb } : {})
    })),
    views: viewSummary(detail.views),
    estimates:
      "imagesDecodedMbEstimated and canvasMbEstimated assume 4 bytes a pixel. imageCacheMb, the JS heap, Blink and the resource cache are measured. views.browser lists every loaded in-app browser tab, on screen or not, and browserTabs counts those the window shows now; a tab whose page was unloaded has no process and is in neither. A cache's kbEstimated is an estimate of the heap its entries hold; limitKb is its budget."
  }
}

function viewSummary(views: readonly AppViewInfo[]) {
  const of = (role: AppViewInfo['role']) => views.filter((v) => v.role === role).map(({ w, h, visible }) => ({ w, h, visible }))
  return { applet: of('applet'), browser: of('browser') }
}

/** A Chromium status word (`enabled`, `disabled_software`...); anything else becomes `other`. */
function statusWord(value: unknown): string {
  return typeof value === 'string' && /^[a-z][a-z_]{0,39}$/.test(value) ? value : 'other'
}

/**
 * Whether Chromium still draws the windows on the GPU, from the app's report (main/diagnostics/gpuHealth.ts). Null
 * when the app did not say: an older app, or a service that dropped the field.
 */
export function gpuAccelerationOf(hints: unknown, now: number) {
  const raw = (hints as { gpu?: unknown } | null | undefined)?.gpu as Record<string, unknown> | null | undefined
  if (!raw || typeof raw !== 'object' || typeof raw.hardwareAccelerated !== 'boolean' || typeof raw.softwareFallback !== 'boolean') return null
  const crashes = typeof raw.crashes === 'number' && Number.isFinite(raw.crashes) && raw.crashes >= 0 ? Math.round(raw.crashes) : 0
  const lastCrashAt = typeof raw.lastCrashAt === 'number' && Number.isFinite(raw.lastCrashAt) ? raw.lastCrashAt : null
  return {
    hardwareAccelerated: raw.hardwareAccelerated,
    softwareFallback: raw.softwareFallback,
    compositing: statusWord(raw.compositing),
    rasterization: statusWord(raw.rasterization),
    webgl: statusWord(raw.webgl),
    gpuProcessCrashes: crashes,
    lastCrashSecondsAgo: lastCrashAt === null ? null : Math.max(0, Math.round((now - lastCrashAt) / 1000))
  }
}

/** `profiler_gpu_hints`. */
export function gpuHintsReport(sample: MemorySample, detail: AppWindowDetail | null, now: number = Date.now()) {
  const gpu = (sample.app ?? []).find((p) => p.role === 'gpu' || p.kind === 'gpu')
  const hints: AppHints | undefined = sample.hints
  const acceleration = gpuAccelerationOf(hints, now)
  return {
    gpu: gpu ? { privateMb: gpu.private ?? null, workingSetMb: gpu.rss, ...(gpu.cpu !== undefined ? { cpuPercent: gpu.cpu } : {}) } : null,
    gpuAcceleration: acceleration,
    hints: hints
      ? {
          windows: hints.windows,
          surfaceMb: hints.surfaceMb,
          acrylic: hints.acrylic,
          webglContexts: hints.webglContexts,
          canvases: hints.canvases,
          views: hints.views,
          ...(hints.imagesMb !== undefined ? { decodedImagesMb: hints.imagesMb } : {}),
          ...(hints.footprintMs !== undefined ? { footprintReadMs: hints.footprintMs } : {})
        }
      : null,
    viewSizes: detail ? viewSummary(detail.views) : null,
    note: 'surfaceMb is the shown windows\' pixels at 4 bytes each: about one frame buffer each. Acrylic, WebGL contexts and large views each add GPU memory.'
      + (acceleration?.softwareFallback
        ? ' gpuAcceleration.softwareFallback is true: Chromium composites the windows in software, so every animation and scroll repaints on the CPU. Restarting the app usually brings the GPU back.'
        : '')
  }
}

/** The child tool discovers process trees independently of periodic samples. */
export function childTreeReport({ children, discovery }: ChildTreeReading) {
  const byKind = new Map<string, { count: number; mb: number; unavailable: number; metrics: Set<string> }>()
  const metrics = new Set<string>()
  let measured = 0
  let unavailable = 0
  const processes = children.map((child) => {
    const kind = fixedName(child.kind)
    const metric = child.footprint ? 'footprint' : 'working-set'
    const group = byKind.get(kind) ?? { count: 0, mb: 0, unavailable: 0, metrics: new Set<string>() }
    group.count += 1
    if (child.mb === null) {
      group.unavailable += 1
      unavailable += 1
    } else {
      group.mb += child.mb
      group.metrics.add(metric)
      measured += child.mb
      metrics.add(metric)
    }
    byKind.set(kind, group)
    return { kind, mb: child.mb, metric, relationship: child.relationship }
  })
  const complete = discovery === 'complete'
  const measuredTotalMb = metrics.size === 1 || (complete && children.length === 0) ? r1(measured) : null
  return {
    processes,
    byKind: [...byKind].map(([kind, group]) => {
      const measuredMb = group.metrics.size === 1 ? r1(group.mb) : null
      return {
        kind, count: group.count,
        mb: complete && group.unavailable === 0 ? measuredMb : null,
        measuredMb, unavailable: group.unavailable,
        metric: group.metrics.size > 1 ? 'mixed' : [...group.metrics][0] ?? null
      }
    }).sort((a, b) => (b.measuredMb ?? 0) - (a.measuredMb ?? 0)),
    totalMb: complete && unavailable === 0 ? measuredTotalMb : null,
    measuredTotalMb,
    discovery,
    note: 'Tracked providers and tools plus their current descendants, each counted once. Descendants inherit the nearest tracked kind. Discovery is on demand and best effort. Reparented processes cannot be linked back to former parents. Measured subtotals use compatible readings. Working sets can count shared pages more than once. Descendants are only included in this report.'
  }
}

/** A sample's headline numbers, for `profiler_sample_now` and each point of `profiler_watch`. */
export function samplePoint(sample: MemorySample) {
  const c = sample.counts
  const totals = memoryTotals(sample)
  return {
    serviceMb: serviceMb(sample),
    serviceHeapMb: sample.service.heapUsed ?? null,
    ...(sample.service.cpu !== undefined ? { serviceCpuPercent: sample.service.cpu } : {}),
    appMb: appMb(sample),
    desktopWorkingSetMb: totals.desktopWorkingSetMb,
    workloadWorkingSetMb: totals.workloadWorkingSetMb,
    measuredWorkingSetMb: totals.measuredWorkingSetMb,
    unavailableChildren: totals.unavailableChildren,
    gpuMb: largestOfKind(sample, 'gpu'),
    largestWindowMb: largestOfKind(sample, 'renderer'),
    loadedThreads: c.loadedThreads,
    cachedThreads: c.threadCacheThreads,
    threadCacheMb: c.threadCacheMb,
    replayEvents: c.replayEvents,
    terminals: c.ptys,
    childProcesses: c.providerProcesses,
    workerThreads: c.workerThreads,
    activeTurns: c.activeTurns
  }
}

type Point = ReturnType<typeof samplePoint>

/** What changed between two points: each number that moved, as `to - from`. */
export function pointChange(from: Point, to: Point): Record<string, number> {
  const out: Record<string, number> = {}
  for (const key of Object.keys(to) as (keyof Point)[]) {
    const a = from[key]
    const b = to[key]
    if (typeof a === 'number' && typeof b === 'number' && a !== b) out[key] = r1(b - a)
  }
  return out
}

/** Age of the child reading at the sample or report time. */
export function childReadingAge(sample: MemorySample, now = sample.t): number | null {
  return sample.childrenAt === undefined ? null : Math.max(0, Math.round((now - sample.childrenAt) / 1000))
}

/** `profiler_sample_now`. */
export function sampleNowReport(sample: MemorySample, previous: MemorySample | null) {
  const point = samplePoint(sample)
  return {
    now: point,
    memoryTotals: memoryTotals(sample),
    processes: processRows(sample),
    childrenSampledSecondsAgo: childReadingAge(sample),
    ...(previous ? { sincePreviousSample: { seconds: Math.round((sample.t - previous.t) / 1000), change: pointChange(samplePoint(previous), point) } } : {}),
    units: UNITS
  }
}

export const WATCH_LIMITS = { minIntervalSeconds: 5, maxIntervalSeconds: 60, maxMinutes: 10, maxPoints: 120 } as const

/** The watch's interval and point count, held to the limits. */
export function watchPlan(intervalSeconds: unknown, minutes: unknown): { intervalSeconds: number; points: number } {
  const interval = typeof intervalSeconds === 'number' && Number.isFinite(intervalSeconds) ? intervalSeconds : 10
  const span = typeof minutes === 'number' && Number.isFinite(minutes) ? minutes : 2
  const every = Math.min(WATCH_LIMITS.maxIntervalSeconds, Math.max(WATCH_LIMITS.minIntervalSeconds, Math.round(interval)))
  const total = Math.min(WATCH_LIMITS.maxMinutes, Math.max(0.5, span)) * 60
  return { intervalSeconds: every, points: Math.min(WATCH_LIMITS.maxPoints, Math.max(2, Math.floor(total / every) + 1)) }
}

/** `profiler_watch`: the points, what changed from first to last, and the numbers that grew most. */
export function watchReport(plan: { intervalSeconds: number }, points: Array<{ atSeconds: number; childrenSampledSecondsAgo?: number | null } & Point>, stopped?: string) {
  const first = points[0]
  const last = points[points.length - 1]
  const change = first && last ? pointChange(first, last) : {}
  const { atSeconds: _a, childrenSampledSecondsAgo: _childAge, ...changeWithoutTime } = change as Record<string, number>
  const grew = Object.entries(changeWithoutTime).filter(([, by]) => by > 0).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, by]) => ({ name, by }))
  return {
    intervalSeconds: plan.intervalSeconds,
    points,
    change: changeWithoutTime,
    grew,
    ...(stopped ? { stopped } : {}),
    units: UNITS
  }
}
