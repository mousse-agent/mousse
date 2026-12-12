import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  getGpuHealthSnapshot,
  handleGpuProcessGone,
  inspectGpuFeatureStatus,
  recordGpuCrash,
  refreshSoftwareRendering,
  resetGpuHealthForTests,
  type GpuFeatureStatus
} from '../src/main/diagnostics/gpuHealth'
import { appHints, readGpuFeatureStatus } from '../src/main/diagnostics/appProcesses'
import { gpuHintsReport } from '../src/mms/diagnostics/profilerReports'
import type { MemorySample } from '../src/shared/diagnostics/memory'

afterEach(() => resetGpuHealthForTests())

/** Tables as Chromium gives them (`app.getGPUFeatureStatus()`), trimmed to the keys that vary. */
const HARDWARE: GpuFeatureStatus = { '2d_canvas': 'enabled', gpu_compositing: 'enabled', rasterization: 'enabled', webgl: 'enabled', video_encode: 'disabled_software', vulkan: 'disabled_off' }
/** `--disable-gpu`, or after the GPU process crashed too often. */
const DISABLED_SOFTWARE: GpuFeatureStatus = { '2d_canvas': 'unavailable_software', gpu_compositing: 'disabled_software', rasterization: 'disabled_software', webgl: 'unavailable_software' }
/** `--use-gl=disabled`: no GL at all. */
const UNAVAILABLE: GpuFeatureStatus = { gpu_compositing: 'unavailable_software', rasterization: 'unavailable_off', webgl: 'unavailable_off' }

describe('inspectGpuFeatureStatus', () => {
  it.each([
    ['hardware', HARDWARE, { hardwareAccelerated: true, softwareFallback: false, compositing: 'enabled', rasterization: 'enabled', webgl: 'enabled' }],
    ['hardware, forced on', { gpu_compositing: 'enabled_force_on', rasterization: 'enabled_on', webgl: 'enabled_readback' }, { hardwareAccelerated: true, softwareFallback: false, webgl: 'enabled_readback' }],
    ['disabled, software', DISABLED_SOFTWARE, { hardwareAccelerated: false, softwareFallback: true, compositing: 'disabled_software', rasterization: 'disabled_software', webgl: 'unavailable_software' }],
    ['unavailable, software', UNAVAILABLE, { hardwareAccelerated: false, softwareFallback: true, compositing: 'unavailable_software', webgl: 'unavailable_off' }],
    ['compositing off', { gpu_compositing: 'disabled_off', rasterization: 'disabled_off_ok' }, { hardwareAccelerated: false, softwareFallback: true, webgl: 'unknown' }],
    ['compositing unavailable, off', { gpu_compositing: 'unavailable_off' }, { hardwareAccelerated: false, softwareFallback: true }],
    // Unknown is neither: no window is told to calm down on a guess.
    ['empty table', {}, { hardwareAccelerated: false, softwareFallback: false, compositing: 'unknown', rasterization: 'unknown', webgl: 'unknown' }],
    ['no table', null, { hardwareAccelerated: false, softwareFallback: false, compositing: 'unknown' }],
    // Rasterisation in software alone does not mean the windows are composited in software.
    ['software raster, GPU compositing', { gpu_compositing: 'enabled', rasterization: 'disabled_software' }, { hardwareAccelerated: true, softwareFallback: false, rasterization: 'disabled_software' }]
  ] as const)('%s', (_name, status, expected) => {
    expect(inspectGpuFeatureStatus(status)).toMatchObject(expected)
  })
})

describe('GPU crashes', () => {
  it('counts each crash with the time of the last', () => {
    expect(getGpuHealthSnapshot(HARDWARE)).toMatchObject({ crashes: 0, lastCrashAt: null })
    recordGpuCrash(1_000)
    recordGpuCrash(5_000)
    expect(getGpuHealthSnapshot(HARDWARE)).toMatchObject({ crashes: 2, lastCrashAt: 5_000, hardwareAccelerated: true })
  })

  it('tells the windows once when a crash leaves them in software, and does not count a clean exit', () => {
    let status: GpuFeatureStatus = HARDWARE
    const told: boolean[] = []
    const broadcast = (software: boolean) => told.push(software)
    refreshSoftwareRendering(() => status, broadcast)
    expect(told).toEqual([false])

    // A clean exit: nothing counted, nothing new to say.
    expect(handleGpuProcessGone('clean-exit', 0, () => status, broadcast, 1_000)).toMatchObject({ crashes: 0, softwareFallback: false })
    expect(told).toEqual([false])

    // A crash Chromium recovers from on the GPU: counted, and still nothing new to say.
    expect(handleGpuProcessGone('crashed', 139, () => status, broadcast, 2_000)).toMatchObject({ crashes: 1, lastCrashAt: 2_000, hardwareAccelerated: true })
    expect(told).toEqual([false])

    status = DISABLED_SOFTWARE
    expect(handleGpuProcessGone('crashed', 139, () => status, broadcast, 3_000)).toMatchObject({ crashes: 2, softwareFallback: true })
    expect(told).toEqual([false, true])
    // Told once, not again for the next crash in software.
    handleGpuProcessGone('killed', 9, () => status, broadcast, 4_000)
    expect(told).toEqual([false, true])
    // A new window hears it at once.
    refreshSoftwareRendering(() => status, broadcast, true)
    expect(told).toEqual([false, true, true])
  })

  it('reads an Electron refusal as unknown, and still counts the crash', () => {
    const broadcast = vi.fn()
    const snapshot = handleGpuProcessGone('oom', 1, () => { throw new Error('not ready') }, broadcast, 1_000)
    expect(snapshot).toMatchObject({ crashes: 1, compositing: 'unknown', softwareFallback: false })
    expect(broadcast).toHaveBeenCalledWith(false)
  })
})

describe('GPU acceleration in the profiler', () => {
  const base = { windows: [], acrylic: false, contents: [], reports: [], now: 10_000, freshMs: 1_000 }

  it('reads the feature status where Electron has it, and null where it does not or refuses', () => {
    expect(readGpuFeatureStatus({ getGPUFeatureStatus: () => ({ ...HARDWARE, ignored: 3 }) })).toEqual(HARDWARE)
    expect(readGpuFeatureStatus({})).toBeNull()
    expect(readGpuFeatureStatus({ getGPUFeatureStatus: () => { throw new Error('before ready') } })).toBeNull()
  })

  it('leaves the hints as they were when the app has no status to give', () => {
    expect(appHints(base)).not.toHaveProperty('gpu')
  })

  it.each([
    ['hardware', HARDWARE, { hardwareAccelerated: true, softwareFallback: false, compositing: 'enabled' }, false],
    ['software fallback', DISABLED_SOFTWARE, { hardwareAccelerated: false, softwareFallback: true, compositing: 'disabled_software' }, true]
  ] as const)('profiler_gpu_hints says whether the GPU draws: %s', (_name, status, expected, warns) => {
    recordGpuCrash(4_000)
    const hints = appHints({ ...base, gpuFeatureStatus: status })
    const sample = { t: 10_000, up: 1, service: { rss: 1 }, counts: {}, hints } as unknown as MemorySample
    const report = gpuHintsReport(sample, null, 10_000)
    expect(report.gpuAcceleration).toMatchObject({ ...expected, gpuProcessCrashes: 1, lastCrashSecondsAgo: 6 })
    expect(report.note.includes('softwareFallback is true')).toBe(warns)
  })

  it('says nothing about acceleration when the hints do not carry it', () => {
    const sample = { t: 10_000, up: 1, service: { rss: 1 }, counts: {}, hints: appHints(base) } as unknown as MemorySample
    expect(gpuHintsReport(sample, null, 10_000).gpuAcceleration).toBeNull()
  })
})
