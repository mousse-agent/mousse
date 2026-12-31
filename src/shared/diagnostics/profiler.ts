/**
 * The profiler (Settings → Labs): the memory monitor of `memory.ts`, off until a person turns it on, and the tools
 * agents use to read it while it is on. Off, nothing samples, logs or shows. Everything the tools return is numbers and fixed
 * names, as in the memory log; a per-thread entry carries its thread id, and its title only for a thread of the
 * calling agent's own profile.
 */

/** The agent tools. */
export const PROFILER_TOOL_NAMES = [
  'profiler_overview',
  'profiler_service_breakdown',
  'profiler_window_breakdown',
  'profiler_gpu_hints',
  'profiler_children',
  'profiler_sample_now',
  'profiler_watch',
  'profiler_heap_summary'
] as const
export type ProfilerToolName = (typeof PROFILER_TOOL_NAMES)[number]

export interface ProfilerSettings {
  /**
   * The only switch. Off: nothing samples, logs or shows, and the agent tools say so. On: every agent may call every
   * profiler tool. Its "Memory notices" switch is `notifications.memoryNotices`, where earlier builds kept it, so a person
   * who turned the notices off keeps them off. Earlier builds also kept an "agents may read it" switch and one switch
   * per tool; a stored value of either is ignored.
   */
  enabled: boolean
}

/** The stored settings with defaults filled in: off. */
export function normalizeProfilerSettings(raw?: Partial<ProfilerSettings> | null): ProfilerSettings {
  return { enabled: raw?.enabled === true }
}

/** Whether an agent may use `name` now: the profiler is on and `name` is one of its tools. */
export function profilerToolAllowed(settings: ProfilerSettings | undefined, name: string): boolean {
  return settings?.enabled === true && (PROFILER_TOOL_NAMES as readonly string[]).includes(name)
}

/** Why a tool is refused, for the agent. */
export function profilerToolRefusal(settings: ProfilerSettings | undefined, name: string): string | undefined {
  if (!settings?.enabled) return 'The profiler is off. The person can turn it on in Settings → Labs.'
  if (!profilerToolAllowed(settings, name)) return `${name} is not a profiler tool.`
  return undefined
}

/** The profiler's state the service reports to the desktop app, which reports its processes only while it is on. */
export interface ProfilerState {
  enabled: boolean
}

/** One window's counters, read on demand (never per frame) when the profiler samples or a tool asks. */
export interface WindowCounters {
  /** The window's content size in DIP, its display's scale factor, and whether it is shown. */
  w?: number
  h?: number
  scale?: number
  visible?: boolean
  domNodes: number
  /** Assistant turns and message rows mounted in the transcript now (the rest are virtualized away). */
  mountedTurns: number
  mountedRows: number
  /** `<img>` elements, and their decoded size estimated at 4 bytes a pixel. */
  images: number
  imagesDecodedMbEstimated: number
  /** Blink's decoded image cache, measured. */
  imageCacheMb?: number
  canvases: number
  /** The canvases' backing stores, estimated at 4 bytes a pixel. */
  canvasMbEstimated: number
  webglContexts: number
  /** In-app browser processes this window shows now (tabs that share a process count once); the loaded tabs off screen are in `views`. */
  browserTabs: number
  jsHeapUsedMb: number
  jsHeapTotalMb: number
  /** Named caches of the window's code, each with its entries and, when it has them, its limit, `kbEstimated` and `limitKb` (see `WindowCacheSize`). */
  caches: Record<string, WindowCacheSize>
}

/**
 * A window cache's size: its entries and their limit, and for a cache bounded by size, the KB its entries are
 * estimated to hold and its budget.
 */
export interface WindowCacheSize {
  entries: number
  limit?: number
  kbEstimated?: number
  limitKb?: number
}

/** The window cache fields a service from before them refuses as unknown. */
export const NEWER_WINDOW_CACHE_FIELDS = ['kbEstimated', 'limitKb'] as const

/** An applet or in-app browser view the app's main process holds, by size in DIP. */
export interface AppViewInfo {
  role: 'applet' | 'browser'
  w: number
  h: number
  visible: boolean
}
