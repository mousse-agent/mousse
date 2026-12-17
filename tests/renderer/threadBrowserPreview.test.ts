// @vitest-environment jsdom
/**
 * The agent's browser as a live preview over a thread's chat, as a bot's browser has one: shown while the agent has a
 * browser open (here or on the thread's computer), watched small, Expand opens it in the Browser panel where the person
 * can use it, Dismiss leaves a chip that brings it back. A page on another computer is never asked for its icon here.
 */
import { act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadBrowserLayer, ThreadBrowserPreview } from '../../src/renderer/components/browser/ThreadBrowserView'
import { MainViewTabs } from '../../src/renderer/components/MainViewTabs'
import { surfaceTabItems } from '../../src/renderer/lib/surfaces'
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
const watches = () => calls.filter((call) => call.method === 'browser.view.watch').map((call) => call.params)

describe('the agent\'s browser previewed over a thread\'s chat', () => {
  it('shows a thread on another computer\'s browser live, small, without asking its page for an icon, and Expand opens it in the Browser panel', async () => {
    // The panel is collapsed (the preview steps aside while any panel shows); its Browser view has no tab of its own.
    useAppStore.setState({ activeThreadId: REMOTE, mainView: 'browser', mainAreaOpen: false, openedSurfaceKinds: ['browser'], browserTabs: [] })
    await act(async () => root.render(createElement(Chat, { threadId: REMOTE, remote: true })))
    await settle()
    // It sits over the transcript, above the composer (the chat ends at 640 px, its composer starts at 552).
    expect(host.querySelector<HTMLElement>('.thread-browser-preview-area')!.style.bottom).toBe('88px')
    const preview = host.querySelector<HTMLElement>('.thread-browser-preview-area .browser-preview')!
    expect(preview.getAttribute('aria-label')).toBe('The agent\'s browser')
    expect(preview.querySelector('figcaption')?.textContent).toContain('Dev server')
    expect(preview.querySelector('figcaption img')).toBeNull()
    expect(preview.querySelector('.watched-browser-frame img')?.getAttribute('src')).toBe(`data:image/jpeg;base64,${FRAME.data}`)
    expect(watches()).toEqual([expect.objectContaining({ threadId: REMOTE, width: 480, fps: 5 })])

    await act(async () => button('Expand The agent\'s browser')!.click())
    expect(useThreadBrowserStore.getState().pane).toBe(REMOTE)
    expect(useAppStore.getState()).toMatchObject({ mainView: 'browser', mainAreaOpen: true })
    // The Browser view has a tab, so the panel shows it (with the agent's browser over it), not its empty picker.
    const app = useAppStore.getState()
    expect(surfaceTabItems({ opened: app.openedSurfaceKinds, terminals: [], documents: [], browsers: app.browserTabs.filter((tab) => tab.ownerThreadId === REMOTE) }).map((item) => item.view)).toContain('browser')
    await settle()
    // The Browser panel shows it now: the preview steps aside.
    expect(host.querySelector('.browser-preview')).toBeNull()
  })

  it('asks a page of this computer for its icon, and Dismiss leaves a chip that brings it back', async () => {
    await act(async () => root.render(createElement(Chat, { threadId: 'thread_local', remote: false })))
    await settle()
    expect(host.querySelector('.browser-preview figcaption img')?.getAttribute('src')).toBe('https://shop.example.com/favicon.ico')
    await act(async () => button('Dismiss browser preview')!.click())
    expect(host.querySelector('.browser-preview')).toBeNull()
    await act(async () => button('Show browser preview')!.click())
    await settle()
    expect(host.querySelector('.browser-preview')).not.toBeNull()
    // Dismissed again; the browser closes, and the agent opens one again: its preview shows.
    await act(async () => button('Dismiss browser preview')!.click())
    const views = () => useThreadBrowserStore.getState().views
    await act(async () => useThreadBrowserStore.setState({ views: { ...views(), thread_local: { ...views().thread_local!, open: false } } }))
    await settle()
    await act(async () => useThreadBrowserStore.setState({ views: { ...views(), thread_local: { ...views().thread_local!, open: true } } }))
    await settle()
    expect(host.querySelector('.browser-preview')).not.toBeNull()
  })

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

  it('shows nothing and watches nothing while the agent has no browser open', async () => {
    await act(async () => root.render(createElement(Chat, { threadId: 'thread_none', remote: false })))
    await settle()
    expect(host.querySelector('.thread-browser-preview-area')).toBeNull()
    expect(watches()).toEqual([])
    expect(calls.map((call) => call.method)).toContain('browser.view.get')
  })

  it('steps aside for a tab of the panel’s own the person adds or picks, which shows its own page', async () => {
    useAppStore.setState({ activeThreadId: REMOTE, mainView: 'browser', mainAreaOpen: false, openedSurfaceKinds: ['browser'], browserTabs: [] })
    // The chat with its preview, and the Browser panel's layer where the agent's browser opens.
    await act(async () => root.render(createElement('div', null,
      createElement(Chat, { threadId: REMOTE, remote: true }),
      createElement(MainViewTabs),
      createElement(ThreadBrowserLayer, { threadId: REMOTE }))))
    await settle()
    await act(async () => button("Expand The agent's browser")!.click())
    await settle()
    expect(host.querySelector('.thread-browser-layer')).not.toBeNull()
    // Add panel, New browser tab: that tab is the person's own, and its page shows, not the agent's.
    await act(async () => { useAppStore.getState().addBrowserTab(REMOTE) })
    await settle()
    expect(host.querySelector('.thread-browser-layer')).toBeNull()
    expect(useThreadBrowserStore.getState().pane).toBeNull()
    // Opened again over that tab, then the tab Expand added is picked: it steps aside again.
    await act(async () => useThreadBrowserStore.getState().openPane(REMOTE))
    await settle()
    expect(host.querySelector('.thread-browser-layer')).not.toBeNull()
    const first = useAppStore.getState().browserTabs.find((tab) => tab.ownerThreadId === REMOTE)!.id
    await act(async () => useAppStore.getState().setActiveBrowserTab(REMOTE, first))
    await settle()
    expect(host.querySelector('.thread-browser-layer')).toBeNull()
    // The agent's view again, from the tab just left: no tab of the person's looks shown under it, and clicking that
    // same tab shows its page.
    await act(async () => useThreadBrowserStore.getState().openPane(REMOTE))
    await settle()
    expect(host.querySelector('.thread-browser-layer')).not.toBeNull()
    expect(host.querySelector('.main-view-tab.is-browser.active')).toBeNull()
    const tabs = [...host.querySelectorAll<HTMLButtonElement>('.main-view-tab.is-browser .main-view-tab-select')]
    expect(tabs).toHaveLength(2)
    await act(async () => tabs[0]!.click())
    await settle()
    expect(host.querySelector('.thread-browser-layer')).toBeNull()
    expect(host.querySelectorAll('.main-view-tab.is-browser.active')).toHaveLength(1)
  })

  it('watches no picture while any panel shows, Files included, and comes back once it collapses; a Dismiss lasts until the panel opens and collapses again', async () => {
    useAppStore.setState({ activeThreadId: REMOTE, mainView: 'files', mainAreaOpen: true, openedSurfaceKinds: ['files'] })
    await act(async () => root.render(createElement(Chat, { threadId: REMOTE, remote: true })))
    await settle()
    expect(watches()).toHaveLength(0)
    expect(host.querySelector('.browser-preview')).toBeNull()
    await act(async () => useAppStore.getState().setMainAreaOpen(false))
    await settle()
    expect(watches().length).toBeGreaterThan(0)
    expect(host.querySelector('.browser-preview')).not.toBeNull()
    // Dismissed: it stays dismissed, closes no page, and comes back after the panel opens and collapses.
    await act(async () => button('Dismiss browser preview')!.click())
    await settle()
    expect(button('Show browser preview')).toBeDefined()
    await act(async () => useAppStore.getState().setMainAreaOpen(true))
    await settle()
    await act(async () => useAppStore.getState().setMainAreaOpen(false))
    await settle()
    expect(button('Show browser preview')).toBeUndefined()
    expect(host.querySelector('.browser-preview')).not.toBeNull()
    expect(calls.map((call) => call.method)).not.toContain('browser.view.close')
  })
})
