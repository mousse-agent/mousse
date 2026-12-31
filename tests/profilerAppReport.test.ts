import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => {
  const listeners = new Map<string, (...args: unknown[]) => void>()
  const sent: Array<{ channel: string; payload: unknown }> = []
  const windowContents = { id: 7, isDestroyed: () => false, send: (channel: string, payload: unknown) => sent.push({ channel, payload }), getOSProcessId: () => 4242, getType: () => 'window' }
  const win = { isDestroyed: () => false, webContents: windowContents, getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }), isVisible: () => true, isMinimized: () => false }
  /** Live web contents besides the window's: in-app browser tabs, by the process each runs in. */
  const contents: unknown[] = []
  return {
    listeners,
    sent,
    windowContents,
    contents,
    getAppMetrics: vi.fn(() => [{ pid: 1, type: 'Browser', memory: { workingSetSize: 200 * 1024, privateBytes: 150 * 1024 }, cpu: { percentCPUUsage: 1 } }]),
    readFootprintsMb: vi.fn(async (_pids: number[]): Promise<Map<number, number> | null> => null),
    module: {
      app: { getAppMetrics: () => electron.getAppMetrics() },
      BrowserWindow: { getAllWindows: () => [win], fromWebContents: (contents: unknown) => contents === windowContents ? win : null },
      clipboard: { writeText: vi.fn() },
      shell: { openExternal: vi.fn() },
      screen: { getDisplayMatching: () => ({ scaleFactor: 1.5 }) },
      webContents: { getAllWebContents: () => contents },
      ipcMain: {
        on: (channel: string, listener: (...args: unknown[]) => void) => listeners.set(channel, listener),
        removeListener: (channel: string) => listeners.delete(channel)
      }
    }
  }
})
vi.mock('electron', () => electron.module)
// `top`, which reads footprints on macOS, is scripted: its output is tested in appProcessMemory.test.ts.
vi.mock('../src/mms/diagnostics/processMemory', () => ({ readFootprintsMb: (pids: number[]) => electron.readFootprintsMb(pids) }))

import { registerMemoryDiagnosticsIpc } from '../src/main/diagnostics/memoryIpc'
import { markWebContentsRole } from '../src/main/diagnostics/webContentsRoles'

class FakeService extends EventEmitter {
  enabled = false
  requests: Array<{ method: string; params: unknown }> = []
  async request<T>(method: string, params?: unknown): Promise<T> {
    this.requests.push({ method, params })
    if (method === 'diagnostics.memory.state') return { enabled: this.enabled } as T
    if (method === 'diagnostics.memory.appReport' && !this.enabled) throw Object.assign(new Error('off'), { code: 'unavailable' })
    return { ok: true } as T
  }
  reports() {
    return this.requests.filter((r) => r.method === 'diagnostics.memory.appReport')
  }
}

/** The window's preload answers main's collect request. */
function answerCollects(): void {
  electron.sent.splice(0).forEach(({ channel, payload }) => {
    if (channel !== 'diagnostics:collectMemory') return
    const request = payload as { requestId: string; detail: boolean }
    electron.listeners.get('diagnostics:windowMemory')!({ sender: electron.windowContents }, {
      requestId: request.requestId,
      usedHeapKb: 50_000,
      totalHeapKb: 80_000,
      canvases: 1,
      webglContexts: 0,
      ...(request.detail ? { counters: { domNodes: 3000, mountedTurns: 4, mountedRows: 20, images: 1, imagesDecodedMbEstimated: 0.5, canvases: 1, canvasMbEstimated: 0.2, webglContexts: 0, browserTabs: 0, jsHeapUsedMb: 48.8, jsHeapTotalMb: 78.1, caches: { codeHighlight: { entries: 3, limit: 100 }, markdown: { entries: 9, kbEstimated: 1_536.4, limitKb: 10_240, text: '# Plan' }, 'C:/Users/alice': { entries: 1 } } } } : {})
    })
  })
}

const realPlatform = process.platform

afterEach(() => {
  vi.useRealTimers()
  electron.getAppMetrics.mockClear()
  electron.readFootprintsMb.mockReset()
  electron.readFootprintsMb.mockResolvedValue(null)
  electron.sent.splice(0)
  electron.contents.splice(0)
  Object.defineProperty(process, 'platform', { value: realPlatform })
})

describe("the desktop app's process report", () => {
  it("answers a profiler tool's collect with the request id and each window's counters", async () => {
    vi.useFakeTimers()
    const service = new FakeService()
    service.enabled = true
    const handle = registerMemoryDiagnosticsIpc(() => {}, service, { acrylic: () => true })
    await vi.advanceTimersByTimeAsync(0)
    service.emit('event', { type: 'diagnostics.memory.collect', data: { requestId: 'req-1', windows: true } })
    await vi.advanceTimersByTimeAsync(0)
    expect(electron.sent).toEqual([{ channel: 'diagnostics:collectMemory', payload: { requestId: expect.any(String), detail: true } }])
    answerCollects()
    await vi.advanceTimersByTimeAsync(0)
    const report = service.reports().at(-1)!.params as { requestId: string; windows: Array<Record<string, unknown>>; hints: { acrylic: boolean } }
    expect(report.requestId).toBe('req-1')
    expect(report.hints.acrylic).toBe(true)
    // A cache whose name is not a fixed name is dropped; a cache keeps only its numbers.
    expect(report.windows).toEqual([{ w: 1200, h: 800, scale: 1.5, visible: true, domNodes: 3000, mountedTurns: 4, mountedRows: 20, images: 1, imagesDecodedMbEstimated: 0.5, canvases: 1, canvasMbEstimated: 0.2, webglContexts: 0, browserTabs: 0, jsHeapUsedMb: 48.8, jsHeapTotalMb: 78.1, caches: { codeHighlight: { entries: 3, limit: 100 }, markdown: { entries: 9, kbEstimated: 1_536, limitKb: 10_240 } } }])
    handle.stop()
  })

  it('names an in-app browser tab and the frames in it as such, and only a window as a window', async () => {
    vi.useFakeTimers()
    // Electron answers `window` for the page of every view.
    const view = (id: number, pid: number, framePids: number[] = []) => ({
      id, getOSProcessId: () => pid, getType: () => 'window', isDestroyed: () => false, once: () => undefined,
      mainFrame: { framesInSubtree: [pid, ...framePids].map((osProcessId) => ({ osProcessId })) }
    })
    const tab = view(21, 501, [502])
    markWebContentsRole(tab as never, 'browser', () => ({ width: 1024, height: 768 }), () => false)
    electron.contents.push(electron.windowContents, tab, view(22, 503))
    electron.getAppMetrics.mockReturnValueOnce([4242, 501, 502, 503].map((pid) => ({ pid, type: 'Tab', memory: { workingSetSize: 1024, privateBytes: 1024 }, cpu: { percentCPUUsage: 0 } })))
    const service = new FakeService()
    service.enabled = true
    const handle = registerMemoryDiagnosticsIpc(() => {}, service, { acrylic: () => false })
    await vi.advanceTimersByTimeAsync(0)
    service.emit('event', { type: 'diagnostics.memory.collect', data: { requestId: 'req-2', windows: true } })
    await vi.advanceTimersByTimeAsync(0)
    answerCollects()
    await vi.advanceTimersByTimeAsync(0)
    const report = service.reports().at(-1)!.params as { processes: Array<{ role: string }>; hints: { views: { browser: number } }; views: unknown }
    expect(report.processes.map((entry) => entry.role)).toEqual(['window', 'browser', 'browser', 'renderer'])
    expect(report.hints.views.browser).toBe(1)
    expect(report.views).toEqual([{ role: 'browser', w: 1024, h: 768, visible: false }])
    handle.stop()
  })
})
