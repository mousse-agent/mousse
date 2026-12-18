// @vitest-environment jsdom
/**
 * The agent's browser as a live preview over a thread's chat, as a bot's browser has one: shown while the agent has a
 * browser open (here or on the thread's computer), watched small, Expand opens it in the Browser panel where the person
 * can use it, Dismiss leaves a chip that brings it back. A page on another computer is never asked for its icon here.
 */
import { act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadBrowserPreview } from '../../src/renderer/components/browser/ThreadBrowserView'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { setThreadBrowserTransport, useThreadBrowserStore } from '../../src/renderer/stores/threadBrowserStore'
import type { ThreadBrowserView } from '../../src/shared/browser/threadView'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

const REMOTE = 'nod_studio000000000000000000:thread_a'
const FRAME = { data: 'AAAA', mimeType: 'image/jpeg' as const, width: 1280, height: 720, viewport: { width: 1280, height: 720 }, at: Date.now(), id: 1 }
let root: Root
let host: HTMLElement
let views: Record<string, ThreadBrowserView>
let calls: Array<{ method: string; params: Record<string, unknown> }>
const initial = useThreadBrowserStore.getInitialState()
const appInitial = useAppStore.getState()

beforeEach(() => {
  localStorage.clear()
  // The chat ends at 640 px and its composer starts at 552.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const at = this.classList.contains('chat') ? { top: 0, bottom: 640 } : this.classList.contains('chat-input-area') ? { top: 552, bottom: 640 } : { top: 0, bottom: 0 }
    return { ...at, left: 0, right: 0, width: 0, height: at.bottom - at.top, x: 0, y: at.top, toJSON: () => at } as DOMRect
  })
  views = {
    [REMOTE]: { open: true, control: 'bot', tab: { url: 'http://localhost:5173/', title: 'Dev server' }, frame: FRAME },
    thread_local: { open: true, control: 'bot', tab: { url: 'https://shop.example.com/cart', title: 'Cart' }, frame: FRAME },
    thread_none: { open: false, control: 'bot' }
  }
  calls = []
  ;(window as unknown as { mousse: unknown }).mousse = { platformRequest: { request: vi.fn(async () => ({ ok: true })) }, browser: { onViewFrame: () => () => {} } }
  setThreadBrowserTransport((async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params })
    if (method === 'browser.view.unwatch') return { ok: true }
    return { browser: views[params.threadId as string] }
  }) as never)
  useAppStore.setState({ mainView: 'chat', mainAreaOpen: false, openedSurfaceKinds: [] })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  vi.restoreAllMocks()
  act(() => root.unmount())
  host.remove()
  setThreadBrowserTransport(null)
  useThreadBrowserStore.setState(initial)
  useAppStore.setState(appInitial)
})

/** A chat with its composer, and the preview over it. */
function Chat({ threadId, remote }: { threadId: string; remote: boolean }) {
  const area = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLDivElement>(null)
  return createElement('div', { ref: area, className: 'chat' },
    createElement('div', { ref: composer, className: 'chat-input-area' }),
    createElement(ThreadBrowserPreview, { threadId, remote, area, composer }))
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)) })
const button = (name: string) => [...host.querySelectorAll('button')].find((entry) => entry.textContent === name || entry.getAttribute('aria-label') === name)

describe('the agent\'s browser previewed over a thread\'s chat', () => {
  it('its take-over toggle takes the agent\'s browser and keeps it, hands it straight back, and a hold taken there goes back when the preview leaves the screen', async () => {
    const { UNSEEN_GIVE_BACK_MS } = await import('../../src/renderer/stores/watchedBrowserStore')
    let takes = 0
    setThreadBrowserTransport((async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params })
      const threadId = params.threadId as string
      if (method === 'browser.view.hold') {
        const request = params.request as { op: string }
        if (request.op === 'take') views[threadId] = { ...views[threadId]!, control: 'owner', holder: 'this-view' }
        if (request.op === 'release') views[threadId] = { ...views[threadId]!, control: 'bot', holder: 'bot' }
        return { browser: views[threadId], ...(request.op === 'take' ? { hold: { id: `hold_${++takes}`, lastSeq: 0, computer: 'This PC' } } : {}) }
      }
      if (method === 'browser.view.unwatch') return { ok: true }
      return { browser: views[threadId] }
    }) as never)
    const holdOps = () => calls.filter((call) => call.method === 'browser.view.hold').map((call) => (call.params.request as { op: string }).op).filter((op) => op !== 'renew')
    const toggle = () => host.querySelector<HTMLButtonElement>('.browser-preview button[aria-label="Take over"]')
    await act(async () => root.render(createElement(Chat, { threadId: 'thread_local', remote: false })))
    await settle()
    expect(toggle()!.getAttribute('aria-pressed')).toBe('false')
    expect(toggle()!.title).toBe('Take over from the agent')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
      await act(async () => toggle()!.click())
      await wait(50)
      expect(holdOps()).toEqual(['take'])
      expect(toggle()!.getAttribute('aria-pressed')).toBe('true')
      expect(toggle()!.title).toBe('Hand back to the agent')
      // The preview takes no input: the hold it took stays past the idle time all the same.
      await wait(20_000)
      expect(holdOps()).toEqual(['take'])
      await act(async () => toggle()!.click())
      await wait(50)
      expect(holdOps()).toEqual(['take', 'release'])
      expect(toggle()!.getAttribute('aria-pressed')).toBe('false')
      // Taken again, then dismissed: off the screen, the hold goes back after a moment.
      await act(async () => toggle()!.click())
      await wait(50)
      await act(async () => button('Dismiss browser preview')!.click())
      await wait(UNSEEN_GIVE_BACK_MS + 60)
      expect(holdOps()).toEqual(['take', 'release', 'take', 'release'])
    } finally {
      vi.useRealTimers()
    }
  })
})
