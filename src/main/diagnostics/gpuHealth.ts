/**
 * Whether Chromium still draws the windows on the GPU. When the GPU process crashes often enough, or the GPU is
 * blocked, Chromium composites and rasterises in software: every animation then repaints on the CPU, and the app
 * feels slow with no other sign. This reads `app.getGPUFeatureStatus()` into a few plain fields, counts GPU process
 * crashes, and tells the windows when software rendering starts or stops (`data-software-rendering` on `<html>`,
 * which calms decorative motion). Pure apart from the crash count, so it is tested without Electron.
 */

/** Chromium's feature status table (`app.getGPUFeatureStatus()`): feature name to a status word. */
export type GpuFeatureStatus = Readonly<Record<string, string>>

export interface GpuFeatureSummary {
  /** The windows are composited on the GPU. */
  hardwareAccelerated: boolean
  /** Compositing fell back to software (the GPU is disabled, blocked or gone). False while the status is unknown. */
  softwareFallback: boolean
  /** Chromium's own words for each, or `unknown` when the table does not have it. */
  compositing: string
  rasterization: string
  webgl: string
}

export interface GpuHealthSnapshot extends GpuFeatureSummary {
  /** GPU process exits other than a clean one, since the app started. */
  crashes: number
  /** When the last of them happened (ms since the epoch), or null. */
  lastCrashAt: number | null
}

const UNKNOWN = 'unknown'

function statusOf(status: GpuFeatureStatus | null | undefined, key: string): string {
  const value = status?.[key]
  return typeof value === 'string' && value.length > 0 ? value : UNKNOWN
}

/**
 * Chromium's words: `enabled`, `enabled_on`, `enabled_force`, `enabled_force_on` and `enabled_readback` run on the GPU;
 * `disabled_software` and `unavailable_software` run in software; `disabled_off`, `disabled_off_ok`, `unavailable_off`
 * and `unavailable_off_ok` do not run at all, which for compositing also means software.
 */
function onGpu(word: string): boolean {
  return word.startsWith('enabled')
}

function offGpu(word: string): boolean {
  return word.startsWith('disabled') || word.startsWith('unavailable')
}

/** Reads Chromium's feature status table. Compositing decides: it is what every frame of every window goes through. */
export function inspectGpuFeatureStatus(status: GpuFeatureStatus | null | undefined): GpuFeatureSummary {
  const compositing = statusOf(status, 'gpu_compositing')
  return {
    hardwareAccelerated: onGpu(compositing),
    softwareFallback: offGpu(compositing),
    compositing,
    rasterization: statusOf(status, 'rasterization'),
    webgl: statusOf(status, 'webgl')
  }
}

let crashes = 0
let lastCrashAt: number | null = null
/** What the windows were last told, so each change is sent once. */
let toldSoftware: boolean | undefined

/** Counts a GPU process crash. */
export function recordGpuCrash(now: number = Date.now()): void {
  crashes += 1
  lastCrashAt = now
}

/** The feature status read now, with the crash count. */
export function getGpuHealthSnapshot(appFeatureStatus: GpuFeatureStatus | null | undefined): GpuHealthSnapshot {
  return { ...inspectGpuFeatureStatus(appFeatureStatus), crashes, lastCrashAt }
}

/** Reads the status where Electron may refuse (before `ready`): a refusal reads as unknown. */
function readStatus(getFeatureStatus: () => GpuFeatureStatus | null | undefined): GpuFeatureStatus | null {
  try {
    return getFeatureStatus() ?? null
  } catch {
    return null
  }
}

/**
 * Tells the windows whether they render in software, when that changed since the last call. Call it once the app is
 * ready and as each window loads (pass `force` for a new window, which has not heard it yet).
 */
export function refreshSoftwareRendering(
  getFeatureStatus: () => GpuFeatureStatus | null | undefined,
  broadcastSoftwareRendering: (software: boolean) => void,
  force = false
): GpuHealthSnapshot {
  const snapshot = getGpuHealthSnapshot(readStatus(getFeatureStatus))
  if (force || snapshot.softwareFallback !== toldSoftware) {
    toldSoftware = snapshot.softwareFallback
    broadcastSoftwareRendering(snapshot.softwareFallback)
  }
  return snapshot
}

/**
 * For `app.on('child-process-gone')` with `details.type === 'GPU'`: counts the crash (a clean exit is not one), then
 * reads the feature status again and tells the windows if they now render in software.
 */
export function handleGpuProcessGone(
  reason: string,
  exitCode: number,
  getFeatureStatus: () => GpuFeatureStatus | null | undefined,
  broadcastSoftwareRendering: (software: boolean) => void,
  now: number = Date.now()
): GpuHealthSnapshot {
  if (reason !== 'clean-exit' || exitCode !== 0) recordGpuCrash(now)
  return refreshSoftwareRendering(getFeatureStatus, broadcastSoftwareRendering)
}

/** For tests: forgets the crashes and what the windows were told. */
export function resetGpuHealthForTests(): void {
  crashes = 0
  lastCrashAt = null
  toldSoftware = undefined
}
