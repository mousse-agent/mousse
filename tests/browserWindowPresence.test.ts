import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { startBrowserWindowPresence, type WindowPresenceService } from '../src/main/browser/windowPresence'
import { BROWSER_WINDOW_PRESENCE_METHOD } from '../src/shared/browser/tabRequests'

function fakeWindow() {
  const window = new EventEmitter() as EventEmitter & { destroyed: boolean; webContents: { id: number; isDestroyed(): boolean } }
  window.destroyed = false
  window.webContents = { id: 7, isDestroyed: () => window.destroyed }
  return Object.assign(window, { isDestroyed: () => window.destroyed })
}

function fakeService(bound = true) {
  const calls: Array<{ method: string; params: unknown; sender?: number }> = []
  let sender: number | undefined
  const service: WindowPresenceService = {
    getWindowBindingForSender: (id) => (bound && id === 7 ? { profileId: 'p1' } : null),
    runWithSender: (contents, fn) => { sender = (contents as unknown as { id: number }).id; try { return fn() } finally { sender = undefined } },
    request: async (method, params) => { calls.push({ method, params, sender }); return { ok: true } as never }
  }
  return { service, calls }
}

describe("the main process's word that a window is alive", () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('beats from the window while it lives, hidden or not, and says it is gone as it closes', async () => {
    const window = fakeWindow()
    const { service, calls } = fakeService()
    startBrowserWindowPresence(window as unknown as BrowserWindow, () => service, 1_000)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(calls).toHaveLength(4)
    expect(calls[0]).toEqual({ method: BROWSER_WINDOW_PRESENCE_METHOD, params: { profileId: 'p1', present: true }, sender: 7 })
    // Closing says the window is gone at once, then nothing more.
    window.emit('close')
    expect(calls).toHaveLength(5)
    expect(calls[4]).toEqual({ method: BROWSER_WINDOW_PRESENCE_METHOD, params: { profileId: 'p1', present: false }, sender: 7 })
    window.emit('closed')
    window.destroyed = true
    await vi.advanceTimersByTimeAsync(5_000)
    expect(calls).toHaveLength(5)
  })

  it('says nothing for a window not bound to a profile yet, and keeps beating through a failed beat', async () => {
    const window = fakeWindow()
    const unbound = fakeService(false)
    startBrowserWindowPresence(window as unknown as BrowserWindow, () => unbound.service, 1_000)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(unbound.calls).toHaveLength(0)

    const failing = fakeService()
    let fail = true
    const request = failing.service.request
    failing.service.request = async (...args) => { if (fail) { fail = false; throw new Error('service restarting') } return request(...args) }
    startBrowserWindowPresence(fakeWindow() as unknown as BrowserWindow, () => failing.service, 1_000)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(failing.calls).toHaveLength(2)
  })
})

