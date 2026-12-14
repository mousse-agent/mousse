import { describe, expect, it, vi } from 'vitest'
import { AttachedTabViewer } from '../src/main/browser/automation/tabViewer'
import type { ElectronDebuggerTransport } from '../src/main/browser/automation/debuggerTransport'

function fakeTransport() {
  const listeners = new Map<string, Set<(params: unknown, sessionId?: string) => void>>()
  const sent: string[] = []
  const transport = {
    connected: true,
    async sendBounded<T>(method: string): Promise<T> {
      sent.push(method)
      if (method === 'Page.getLayoutMetrics') {
        return { cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 } } as T
      }
      if (method === 'Page.captureScreenshot') {
        return { data: 'FRAME' } as T
      }
      return {} as T
    },
    on(event: string, listener: (params: unknown, sessionId?: string) => void) {
      let set = listeners.get(event)
      if (!set) { set = new Set(); listeners.set(event, set) }
      set.add(listener)
    },
    off(event: string, listener: (params: unknown, sessionId?: string) => void) {
      listeners.get(event)?.delete(listener)
    }
  } as unknown as ElectronDebuggerTransport
  return { transport, sent }
}

describe('AttachedTabViewer background painting and invalidation', () => {
  it('holds background painting while watched, invalidates on start/resume, and releases on stop and dispose', async () => {
    const { transport } = fakeTransport()
    let visible = true
    let held = 0
    let invalidations = 0
    const release = vi.fn(() => { held -= 1 })
    const holdBackgroundPainting = vi.fn(() => {
      held += 1
      return release
    })
    const viewer = new AttachedTabViewer(transport, {
      key: 'tab_1',
      url: () => 'https://example.test/',
      title: () => 'Example',
      documentId: () => 'doc_1',
      frameId: () => 'frame_1',
      visible: () => visible,
      held: () => false,
      holdBackgroundPainting,
      invalidate: () => { invalidations += 1 }
    })

    const first = await viewer.next({ watchKey: 'w1', afterFrame: 0, afterState: 0, waitMs: 50 }, new AbortController().signal)
    expect(first.tabId).toBe('tab_1')
    expect(holdBackgroundPainting).toHaveBeenCalledTimes(1)
    expect(held).toBe(1)
    expect(invalidations).toBeGreaterThanOrEqual(1)

    // Stopping the only watcher releases the background-painting hold.
    viewer.stop('w1')
    expect(release).toHaveBeenCalledTimes(1)
    expect(held).toBe(0)

    // Resuming after the window was hidden invalidates again and reacquires the hold.
    visible = false
    const paused = await viewer.next({ watchKey: 'w2', afterFrame: 0, afterState: 0, waitMs: 10 }, new AbortController().signal)
    expect(paused.paused).toBeTruthy()
    const beforeResume = invalidations
    visible = true
    await viewer.next({ watchKey: 'w2', afterFrame: 0, afterState: 0, waitMs: 50 }, new AbortController().signal)
    expect(invalidations).toBeGreaterThan(beforeResume)
    expect(held).toBe(1)

    viewer.dispose()
    expect(held).toBe(0)
  })
})
