// @vitest-environment jsdom
/**
 * The one Browser panel (`BrowserPanelDock`): mounted once in the workspace and laid over whichever place claims it (the
 * Projects panel's Browser tab, a bot's side panel). A bot's claim shows only its home thread's tabs; switching places,
 * or no place at all, keeps every page's guest where it is (none reloads); a slot that unmounts after another claimed
 * leaves the newer claim alone.
 */
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MainViewPanel } from '../../src/renderer/components/MainViewPanel'
import { BrowserDockSlot, BrowserPanelDock } from '../../src/renderer/components/BrowserDock'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { claimBrowserDock, releaseBrowserDock, useBrowserDock } from '../../src/renderer/lib/browserDock'
import { BOT_TAB_REGISTER_WAIT_MS, botHasNativeBrowser, type BotBrowserScope } from '../../src/renderer/lib/botNativeBrowser'
import { botBrowserPartition } from '../../src/shared/browser/botTabs'
import { readFileSync } from 'node:fs'

vi.mock('../../src/renderer/components/FilesPanel', () => ({ FilesPanel: () => null }))
vi.mock('../../src/renderer/components/ProjectTerminalPanel', () => ({ ProjectTerminalPanel: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

const profileId = '22222222-2222-4222-8222-222222222222'
const HOME = '33333333-3333-4333-8333-333333333333'
const THREAD = 'thread_x'
const scope: BotBrowserScope = { botId: 'noobesh', homeThreadId: HOME }
let root: Root
let host: HTMLElement
const realRect = HTMLElement.prototype.getBoundingClientRect

beforeEach(() => {
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request: vi.fn(async () => ({ tabRequests: [] })) },
    browser: { purgeDeletedBots: vi.fn(async () => 0) },
    inAppBrowser: {
      registerTab: vi.fn(async () => ({ uiTabId: 'ui' })),
      onState: () => () => {},
      onTabCommand: () => () => {}
    }
  }
  useAppStore.setState({
    profileId, activeThreadId: THREAD, sidebarMode: 'projects', mainView: 'browser', mainAreaOpen: true,
    openedSurfaceKinds: ['browser'], browserTabs: [], browserActiveTabByThread: {}, turnStates: {}
  })
  useBrowserDock.setState({ claim: null })
  // jsdom lays nothing out: a slot is 400×300 at (100, 20) in a 1000×800 workspace.
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.classList.contains('browser-dock-slot')) return { left: 100, top: 20, width: 400, height: 300, right: 500, bottom: 320, x: 100, y: 20, toJSON() {} } as DOMRect
    if (this.classList.contains('app-workspace')) return { left: 0, top: 0, width: 1000, height: 800, right: 1000, bottom: 800, x: 0, y: 0, toJSON() {} } as DOMRect
    return realRect.call(this)
  }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  HTMLElement.prototype.getBoundingClientRect = realRect
})

// The Browser panel is its own chunk: it shows once that loads.
const settle = () => vi.waitFor(async () => {
  await act(async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(host.querySelector('.browser-panel')).not.toBeNull()
})
/** The workspace as App.tsx lays it out: the places that show the browser, then the dock. */
const render = (...places: ReactNode[]) => act(() => root.render(createElement('div', { className: 'app-workspace' },
  createElement('div', { key: 'places' }, ...places), createElement(BrowserPanelDock, { key: 'dock' }))))
const botSlot = (key = 'bot') => createElement(BrowserDockSlot, { key, botBrowser: scope })
const threadSlot = (key = 'thread') => createElement(BrowserDockSlot, { key })
const dockHost = () => host.querySelector<HTMLElement>('.browser-dock-host')!
const docked = () => !dockHost().classList.contains('keep-mounted-layout-inactive')
const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.getAttribute('aria-label') === label || element.textContent?.trim() === label)
const webviews = () => new Map([...host.querySelectorAll('webview')].map((webview) => [webview.getAttribute('data-browser-tab-id'), webview]))

function seed() {
  const store = useAppStore.getState()
  const own = store.addBrowserTab(THREAD)
  store.updateBrowserTab(own, { url: 'https://docs.example.com/', title: 'Docs' })
  const kept = store.addBrowserTab(THREAD)
  store.updateBrowserTab(kept, { url: 'https://kept.example.com/', title: 'Kept', ownerThreadId: null })
  const bot = store.addBrowserTab(HOME, { bot: true })
  store.updateBrowserTab(bot, { url: 'https://mail.example.com/', title: 'Mail' })
  store.setActiveBrowserTab(THREAD, own)
  return { own, kept, bot }
}

describe('the docked Browser panel', () => {
  it('a bot\'s slot shows only its home thread\'s tabs, with no element picker and no "Keep tab in every thread"', async () => {
    seed()
    render(botSlot())
    await settle()
    expect(docked()).toBe(true)
    expect(host.querySelector<HTMLInputElement>('.browser-url-input')!.value).toBe('https://mail.example.com/')
    expect(button('Point and click to select element')).toBeUndefined()
    await act(async () => button('Browser menu')!.click())
    expect(document.body.textContent).toContain('Hard reload')
    expect(document.body.textContent).not.toContain('Keep tab in every thread')
    // Clearing reaches the owner's session, not the bot's partition: a bot's tab offers neither.
    expect(document.body.textContent).not.toContain('Clear cookies')
    expect(document.body.textContent).not.toContain('Clear cache')
  })

  it('a bot\'s tab shown in a thread offers no "Keep tab in every thread" either', async () => {
    const { bot } = seed()
    useAppStore.setState({ activeThreadId: HOME })
    useAppStore.getState().setActiveBrowserTab(HOME, bot)
    render(threadSlot())
    await settle()
    await act(async () => button('Browser menu')!.click())
    expect(document.body.textContent).toContain('Hard reload')
    expect(document.body.textContent).not.toContain('Keep tab in every thread')
  })

  it('is laid over the slot that claims it, and kept off screen, faded and inert, while none does', async () => {
    seed()
    render(botSlot())
    await settle()
    expect(dockHost().style).toMatchObject({ left: '100px', top: '20px', width: '400px', height: '300px' })
    expect(dockHost().hasAttribute('inert')).toBe(false)
    render()
    await settle()
    expect(docked()).toBe(false)
    expect(dockHost().hasAttribute('inert')).toBe(true)
  })

  it('moving between a bot\'s slot, a thread\'s and none keeps the panel and every page\'s guest in place', async () => {
    const { own, bot } = seed()
    render(threadSlot())
    await settle()
    const panel = host.querySelector('.browser-panel')
    render(botSlot())
    await settle()
    const before = webviews()
    expect(before.get(own)).toBeDefined()
    expect(before.get(bot)?.getAttribute('partition')).toBe(botBrowserPartition(profileId, HOME))
    render()
    await settle()
    render(threadSlot())
    await settle()
    render(botSlot())
    await settle()
    const after = webviews()
    // The same elements, never moved or made again: a guest moved or remade loads its page anew.
    expect(host.querySelector('.browser-panel')).toBe(panel)
    expect(after.get(own)).toBe(before.get(own))
    expect(after.get(bot)).toBe(before.get(bot))
    expect(after.get(bot)!.isConnected).toBe(true)
  })

  it('a bot asking for a tab after the window reloaded gets its own tab back, loaded out of sight, and no new tab', async () => {
    // A bot's tab restored from before the window reloaded: its page is not loaded, and its side panel is closed.
    const bot = 'bot-tab-restored'
    useAppStore.setState({ browserTabs: [{ id: bot, ownerThreadId: HOME, bot: true, url: 'https://mail.example.com/', title: 'Mail', zoomFactor: 1, deviceToolbarOpen: false, devicePreset: 'responsive' } as never] })
    render(threadSlot())
    await settle()
    // A bot's tab loads at once, out of sight: its page is there for the bot before it asks.
    const loaded = webviews().get(bot)
    expect(loaded?.getAttribute('partition')).toBe(botBrowserPartition(profileId, HOME))
    // The bot's run asks for a tab (`browser.tabRequests`), as its next browser call does once its session is gone.
    const request = (window as unknown as { mousse: { platformRequest: { request: ReturnType<typeof vi.fn> } } }).mousse.platformRequest.request
    // None of its tabs has registered yet (its page is loading again): that tab answers the run once it registers.
    request.mockImplementation(async () => ({ tabRequests: [{ requestId: 'req-bot', threadId: HOME, bot: true, registeredTabs: 0 }] }))
    for (let poll = 0; poll < 3; poll += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 800)) })
    expect(webviews().get(bot)?.getAttribute('partition')).toBe(botBrowserPartition(profileId, HOME))
    expect(useAppStore.getState().browserTabs.map((tab) => tab.id)).toEqual([bot])
    // The same page: asking never loads it anew.
    expect(webviews().get(bot)).toBe(loaded)
  })

  it("a second run of a bot whose only tab another run drives gets a tab of its own", async () => {
    // The bot's one tab is registered and driven by its first run.
    const first = 'bot-tab-first-run'
    useAppStore.setState({ browserTabs: [{ id: first, ownerThreadId: HOME, bot: true, url: 'https://mail.example.com/', title: 'Mail', zoomFactor: 1, deviceToolbarOpen: false, devicePreset: 'responsive' } as never] })
    render(threadSlot())
    await settle()
    // Its second run (the other lane, or a retry after a person took the tab over) asks for a tab.
    const request = (window as unknown as { mousse: { platformRequest: { request: ReturnType<typeof vi.fn> } } }).mousse.platformRequest.request
    request.mockImplementation(async () => ({ tabRequests: [{ requestId: 'req-second-run', threadId: HOME, bot: true, registeredTabs: 1 }] }))
    await vi.waitFor(async () => {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
      expect(useAppStore.getState().browserTabs.filter((tab) => tab.bot && tab.ownerThreadId === HOME)).toHaveLength(2)
    }, { timeout: 3_000 })
    const second = useAppStore.getState().browserTabs.find((tab) => tab.id !== first)!
    expect(webviews().get(second.id)?.getAttribute('partition')).toBe(botBrowserPartition(profileId, HOME))
    // The first run's page stays as it was.
    expect(webviews().get(first)).toBeDefined()
  })

  it('a bot tab that never registers gives way to a new tab after a short wait', async () => {
    const stuck = 'bot-tab-stuck'
    useAppStore.setState({ browserTabs: [{ id: stuck, ownerThreadId: HOME, bot: true, url: 'https://mail.example.com/', title: 'Mail', zoomFactor: 1, deviceToolbarOpen: false, devicePreset: 'responsive' } as never] })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      render(threadSlot())
      await settle()
      const request = (window as unknown as { mousse: { platformRequest: { request: ReturnType<typeof vi.fn> } } }).mousse.platformRequest.request
      request.mockImplementation(async () => ({ tabRequests: [{ requestId: 'req-stuck', threadId: HOME, bot: true, registeredTabs: 0 }] }))
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
      expect(useAppStore.getState().browserTabs).toHaveLength(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(BOT_TAB_REGISTER_WAIT_MS + 1_000) })
      expect(useAppStore.getState().browserTabs.filter((tab) => tab.bot)).toHaveLength(2)
    } finally { vi.useRealTimers() }
  })

  it("after the window reloads with the side panel closed, loads every bot's tab and the thread's tab, and no other", async () => {
    const restored = (id: string, ownerThreadId: string, bot = false) => ({ id, ownerThreadId, ...(bot ? { bot: true } : {}), url: `https://${id}.example.com/`, title: id, zoomFactor: 1, deviceToolbarOpen: false, devicePreset: 'responsive' }) as never
    useAppStore.setState({
      browserTabs: [restored('mail', HOME, true), restored('cal', HOME, true), restored('docs', THREAD), restored('old', THREAD)],
      browserActiveTabByThread: { [THREAD]: 'docs' }
    })
    // No place shows the browser: the Projects panel is closed.
    render()
    await settle()
    expect(docked()).toBe(false)
    expect([...webviews().keys()].sort()).toEqual(['cal', 'docs', 'mail'])
  })

  it('a tab that closes keeps its page for a moment, then lets it go', async () => {
    const { own, kept } = seed()
    render(threadSlot())
    await settle()
    const page = webviews().get(kept)
    expect(page).toBeDefined()
    await act(async () => useAppStore.getState().closeBrowserTab(kept))
    expect(webviews().get(kept)).toBe(page)
    expect(webviews().get(own)).toBeDefined()
    await vi.waitFor(async () => {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)) })
      expect(webviews().has(kept)).toBe(false)
    }, { timeout: 3_000 })
    expect(page!.isConnected).toBe(false)
  })

  it('a hidden tab an agent drives is parked behind the app (drawn, nearly transparent), and the tab on screen is not', async () => {
    let emit: ((state: unknown) => void) | undefined
    ;(window as unknown as { mousse: { inAppBrowser: { onState: unknown } } }).mousse.inAppBrowser.onState = (listener: (state: unknown) => void) => { emit = listener; return () => {} }
    const { own, bot } = seed()
    render(threadSlot())
    await settle()
    const viewport = (id: string) => webviews().get(id)!.closest('.browser-viewport')!
    const drive = (uiTabId: string) => act(async () => emit!({ profileId, uiTabId, sessionId: `sess-${uiTabId}`, owner: 'agent', controlLeaseId: 'l', generation: 1, lifecycle: 'agent-controlled', activity: 'idle' }))
    await drive(bot)
    await drive(own)
    expect(viewport(bot).classList.contains('browser-viewport-parked')).toBe(true)
    expect(viewport(own).classList.contains('browser-viewport-parked')).toBe(false)
    // The panel goes out of sight: the thread's tab is parked too.
    render()
    await settle()
    expect(viewport(own).classList.contains('browser-viewport-parked')).toBe(true)
  })

  it('parks a driven hidden tab, and each hidden layer around it, at opacity 0.01 behind the app, never at 0 or display:none', () => {
    const css = readFileSync('src/renderer/styles/global.css', 'utf8')
    const rule = /\.keep-mounted-layout-inactive:is\(\.browser-viewport-parked, :has\(\.browser-viewport-parked\)\)\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(rule).toMatch(/opacity:\s*0\.01 !important/)
    expect(rule).toMatch(/z-index:\s*-1 !important/)
    expect(rule).not.toMatch(/display|visibility/)
    const nested = /\.keep-mounted-layout-inactive:has\(\.browser-viewport-parked\)\s+\.keep-mounted-layout-inactive:is\(\.browser-viewport-parked, :has\(\.browser-viewport-parked\)\)\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(nested).toMatch(/opacity:\s*1 !important/)
  })

  it('a full screen claim gives the toolbar its full screen button', async () => {
    seed()
    const toggle = vi.fn()
    render(createElement(BrowserDockSlot, { key: 'bot', botBrowser: scope, fullScreen: { on: false, toggle } }))
    await settle()
    await act(async () => button('Full screen')!.click())
    expect(toggle).toHaveBeenCalledTimes(1)
    render(botSlot())
    await settle()
    expect(button('Full screen')).toBeUndefined()
  })
})

describe('dock claims', () => {
  it('a slot released after another claimed leaves the newer claim', () => {
    const a = document.createElement('div')
    const b = document.createElement('div')
    const first = claimBrowserDock({ element: a, botBrowser: null })
    const second = claimBrowserDock({ element: b, botBrowser: scope })
    releaseBrowserDock(first)
    const claim = useBrowserDock.getState().claim
    expect(claim?.token).toBe(second)
    expect(claim?.element).toBe(b)
    expect(claim?.botBrowser).toEqual(scope)
    releaseBrowserDock(second)
    expect(useBrowserDock.getState().claim).toBeNull()
  })

  it('a slot that unmounts after a newer one mounted leaves the dock to the newer one', async () => {
    seed()
    render(threadSlot('a'))
    await settle()
    // The bot's side panel opens while the Projects slot is still there, then that slot goes.
    render(threadSlot('a'), botSlot('b'))
    expect(useBrowserDock.getState().claim?.botBrowser).toEqual(scope)
    render(botSlot('b'))
    await settle()
    expect(useBrowserDock.getState().claim?.botBrowser).toEqual(scope)
    expect(docked()).toBe(true)
  })
})

describe('the Projects panel\'s Browser tab', () => {
  const renderPanel = (props: { open?: boolean; closing?: boolean } = {}) => render(createElement(MainViewPanel, { key: 'panel', ...props }))

  it('claims the dock for the thread on screen while it shows, and releases it when another tab, a closed panel or the slide out does', async () => {
    seed()
    renderPanel()
    await settle()
    expect(useBrowserDock.getState().claim?.botBrowser).toBeNull()
    expect(docked()).toBe(true)
    expect(host.querySelector<HTMLInputElement>('.browser-url-input')!.value).toBe('https://docs.example.com/')
    const panel = host.querySelector('.browser-panel')

    await act(async () => useAppStore.setState({ mainView: 'git' }))
    expect(useBrowserDock.getState().claim).toBeNull()
    expect(docked()).toBe(false)
    await act(async () => useAppStore.setState({ mainView: 'browser' }))
    expect(docked()).toBe(true)

    renderPanel({ closing: true })
    expect(useBrowserDock.getState().claim).toBeNull()
    renderPanel({ open: false })
    expect(useBrowserDock.getState().claim).toBeNull()
    await act(async () => useAppStore.setState({ mainAreaOpen: false }))
    renderPanel()
    expect(useBrowserDock.getState().claim).toBeNull()
    expect(host.querySelector('.browser-panel')).toBe(panel)
  })
})

describe('which bots browse in in-app tabs', () => {
  it('a bot of this computer does; another computer\'s, or one in its browser without a window, is watched as pictures', () => {
    expect(botHasNativeBrowser({ homeThreadId: HOME }, undefined, profileId)).toBe(true)
    expect(botHasNativeBrowser({ homeThreadId: HOME, lives: { node: 'n', name: 'Studio' } } as never, undefined, profileId)).toBe(false)
    expect(botHasNativeBrowser({ homeThreadId: HOME }, { background: 'Works without a window.' }, profileId)).toBe(false)
    expect(botHasNativeBrowser({}, undefined, profileId)).toBe(false)
  })
})
