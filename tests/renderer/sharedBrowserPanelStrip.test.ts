// @vitest-environment jsdom
/**
 * #3033: a thread browser whose host lists its pages (the pilot, `tabOperations`) shows them as tabs of the app panel's
 * one strip, beside the window's own private pages, Files and the rest. Mounted as the app mounts it: the strip
 * (`MainViewTabs`), the panel (`MainViewPanel`) and the one Browser panel laid over its place (`BrowserPanelDock`).
 *
 * Inputs: a private page and two shared pages; Show of the page on screen and of another; a Close the page answers with
 * Stay, then with Leave; the last page closed; a Close answered after focus went to a draft; a host that offers no tab
 * operations (unchanged); a bot's panel for a thread the bot started (one mapping for both strips).
 */
import { act, createElement, Fragment, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThreadBrowserView } from '../../src/shared/browser/threadView'
import type { WatchedBrowserTab } from '../../src/shared/browser/watched'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

vi.mock('../../src/renderer/components/FilesPanel', () => ({ FilesPanel: () => null }))
vi.mock('../../src/renderer/components/ProjectTerminalPanel', () => ({ ProjectTerminalPanel: () => null }))

const { MainViewTabs } = await import('../../src/renderer/components/MainViewTabs')
const { MainViewPanel } = await import('../../src/renderer/components/MainViewPanel')
const { BrowserPanelDock } = await import('../../src/renderer/components/BrowserDock')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { setThreadBrowserTransport, useThreadBrowserStore, useThreadBrowser } = await import('../../src/renderer/stores/threadBrowserStore')
const { BotSidePanel, useBotSidePanel, forgetBotSides } = await import('../../src/renderer/components/bots/BotSidePanel')
const { BotPanelSlot } = await import('../../src/renderer/components/bots/BotPanelSlot')
const { openSurface, BROWSER_READ_CAP_MS } = await import('../../src/renderer/lib/surfaces')

const THREAD = 'thread_a'
const page = (id: string): WatchedBrowserTab => ({ id, url: `https://example.test/${id}`, title: `Page ${id}` })
let view: ThreadBrowserView
/** Other threads' browsers, as their hosts answer for them (the thread on screen answers `view`). */
let otherViews: Record<string, ThreadBrowserView>
let calls: Array<{ method: string; params: Record<string, unknown> }>
/** The host's answer to the next Close: the page asks to leave (`ask`), or it closes. */
let closeAnswer: 'ask' | 'close'
let closeGate: Promise<void> | undefined
/** Holds the host's answer to reads (`browser.view.get`) until released. */
let getGate: Promise<void> | undefined
let root: Root
let host: HTMLElement
const appInitial = useAppStore.getState()
const browserInitial = useThreadBrowserStore.getInitialState()
const realRect = HTMLElement.prototype.getBoundingClientRect

const settle = () => act(async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) })
const strips = () => host.querySelectorAll('nav.main-view-tabs')
const sharedTabs = () => [...host.querySelectorAll<HTMLButtonElement>('.main-view-tab.is-shared > .main-view-tab-select')]
const label = (entry: Element) => entry.querySelector('.main-view-tab-label')!.textContent
const current = () => [...host.querySelectorAll<HTMLButtonElement>('nav.main-view-tabs .main-view-tab-select')].filter((entry) => entry.getAttribute('aria-current') === 'page').map(label)
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent === name || entry.getAttribute('aria-label') === name)
const tabCalls = () => calls.filter((call) => call.method === 'browser.view.tab').map((call) => call.params.request)

/** The thread's chat keeps its browser state fresh (`ThreadBrowserPreview` does in the app). */
function ChatKeeper() {
  useThreadBrowser(THREAD)
  return null
}
const Workspace = () => createElement('div', { className: 'app-workspace' },
  createElement(ChatKeeper),
  createElement('main', { className: 'main-area' }, createElement(MainViewTabs), createElement(MainViewPanel, { open: true })),
  createElement(BrowserPanelDock))

beforeEach(() => {
  view = { open: true, control: 'bot', tabId: 'p1', tab: { url: 'https://example.test/p1', title: 'Page p1' }, tabs: [page('p1'), page('p2')], tabOperations: ['show', 'new', 'close'] }
  calls = []
  otherViews = {}
  closeAnswer = 'close'
  closeGate = undefined
  getGate = undefined
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request: vi.fn(async () => ({ allowed: true, pending: [], tabRequests: [] })) },
    inAppBrowser: { registerTab: vi.fn(async () => ({ uiTabId: 'ui' })), onState: () => () => {}, onTabCommand: () => () => {} },
    browser: { onViewFrame: () => () => {}, purgeDeletedBots: vi.fn(async () => 0) }
  }
  setThreadBrowserTransport((async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params })
    if (method === 'browser.view.unwatch') return { ok: true }
    if (method === 'browser.view.get' && getGate) await getGate
    const other = otherViews[params.threadId as string]
    if (other) return { browser: other }
    if (method === 'browser.view.tab') {
      const request = params.request as { op: string; tabId?: string; answer?: { leave: boolean } }
      if (closeGate) await closeGate
      if (request.op === 'show') view = { ...view, tabId: request.tabId! }
      if (request.op === 'close' && request.answer?.leave === false) {
        const { closePrompt: _stay, ...rest } = view
        view = rest
      } else if (request.op === 'close' && closeAnswer === 'ask' && !request.answer) {
        view = { ...view, closePrompt: { tabId: request.tabId!, reason: 'beforeunload', promptId: 'q1' } }
      } else if (request.op === 'close') {
        const { closePrompt: _done, ...rest } = view
        const tabs = rest.tabs!.filter((entry) => entry.id !== request.tabId)
        view = { ...rest, tabs, ...(rest.tabId === request.tabId ? { tabId: tabs[0]?.id } : {}) }
      }
      if (request.op === 'new') view = { ...view, open: true, tabs: [...(view.tabs ?? []), page('p_new')], tabId: 'p_new' }
      return { browser: view }
    }
    if (method === 'browser.view.hold') return { browser: view }
    return { browser: view }
  }) as never, () => () => {})
  // A private page of this window in the thread, and the Browser view on screen.
  useAppStore.setState({ profileId: 'profile_a', activeThreadId: THREAD, sidebarMode: 'projects', mainView: 'browser', mainAreaOpen: true,
    openedSurfaceKinds: ['browser'], browserTabs: [{ id: 'own_1', ownerThreadId: THREAD, url: 'about:blank', title: 'Mine', zoomFactor: 1, deviceToolbarOpen: false, devicePreset: 'responsive' } as never],
    browserActiveTabByThread: { [THREAD]: 'own_1' }, turnStates: {}, threads: [{ id: THREAD, name: 'A thread', projectId: null } as never] })
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.classList.contains('browser-dock-slot')) return { left: 0, top: 40, width: 600, height: 500, right: 600, bottom: 540, x: 0, y: 40, toJSON() {} } as DOMRect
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
  setThreadBrowserTransport(null)
  useThreadBrowserStore.setState(browserInitial)
  useAppStore.setState(appInitial, true)
  HTMLElement.prototype.getBoundingClientRect = realRect
  forgetBotSides()
})

async function mount() {
  act(() => root.render(createElement(Workspace)))
  await vi.waitFor(async () => {
    await settle()
    expect(sharedTabs()).toHaveLength(2)
  })
}

describe('a thread browser\'s shared pages in the app panel', () => {
  it('lists them in the panel\'s one strip beside the window\'s own page, naming their computer; showing the panel sends nothing', async () => {
    await mount()
    expect(strips()).toHaveLength(1)
    expect(host.querySelector('.watched-browser-tabs')).toBeNull()
    const names = [...host.querySelectorAll('nav.main-view-tabs .main-view-tab-label')].map((entry) => entry.textContent)
    expect(names).toEqual(['Mine', 'Page p1', 'Page p2'])
    expect([...host.querySelectorAll('.main-view-tab.is-shared .main-view-tab-detail')].map((entry) => entry.textContent)).toEqual(['This computer', 'This computer'])
    // The window's own page is on screen; the host was asked nothing.
    expect(current()).toEqual(['Mine'])
    expect(tabCalls()).toEqual([])
  })

  it('choosing a shared page opens the agent\'s view on it, asking Show only for another page; the own page takes the panel back', async () => {
    await mount()
    act(() => sharedTabs()[0]!.click())
    await settle()
    expect(useThreadBrowserStore.getState().pane).toBe(THREAD)
    expect(current()).toEqual(['Page p1'])
    expect(tabCalls()).toEqual([])
    act(() => sharedTabs()[1]!.click())
    await settle()
    expect(tabCalls()).toEqual([{ op: 'show', tabId: 'p2' }])
    expect(current()).toEqual(['Page p2'])
    act(() => [...host.querySelectorAll<HTMLButtonElement>('.main-view-tab-select')].find((entry) => label(entry) === 'Mine')!.click())
    await settle()
    expect(useThreadBrowserStore.getState().pane).toBeNull()
    expect(current()).toEqual(['Mine'])
  })

  it('Close asks the host; Stay keeps the tab, Leave removes it, and only then', async () => {
    closeAnswer = 'ask'
    await mount()
    act(() => sharedTabs()[0]!.click())
    await settle()
    act(() => button('Close Page p1 · This computer')!.click())
    await settle()
    expect(sharedTabs().map(label)).toEqual(['Page p1', 'Page p2'])
    expect(host.querySelector('.main-view-tab.is-shared.is-closing')).not.toBeNull()
    act(() => button('Stay')!.click())
    await settle()
    expect(sharedTabs().map(label)).toEqual(['Page p1', 'Page p2'])
    expect(host.querySelector('.main-view-tab.is-closing')).toBeNull()
    act(() => button('Close Page p1 · This computer')!.click())
    await settle()
    act(() => button('Leave')!.click())
    await settle()
    expect(sharedTabs().map(label)).toEqual(['Page p2'])
    expect(tabCalls()).toEqual([
      { op: 'close', tabId: 'p1' }, { op: 'close', tabId: 'p1', answer: { promptId: 'q1', leave: false } },
      { op: 'close', tabId: 'p1' }, { op: 'close', tabId: 'p1', answer: { promptId: 'q1', leave: true } }
    ])
  })

  it('the last page closed leaves an empty browser with an explicit Open tab, and nothing opens by itself', async () => {
    view = { ...view, tabs: [page('p1')] }
    act(() => root.render(createElement(Workspace)))
    await vi.waitFor(async () => { await settle(); expect(sharedTabs()).toHaveLength(1) })
    act(() => sharedTabs()[0]!.click())
    await settle()
    act(() => button('Close Page p1 · This computer')!.click())
    await settle()
    expect(sharedTabs()).toHaveLength(0)
    await settle()
    expect(tabCalls()).toEqual([{ op: 'close', tabId: 'p1' }])
    act(() => button('Open tab')!.click())
    await settle()
    expect(tabCalls()).toEqual([{ op: 'close', tabId: 'p1' }, expect.objectContaining({ op: 'new' })])
    expect(sharedTabs().map(label)).toEqual(['Page p_new'])
  })

  it('a Close answered after the person moved to a draft leaves focus there', async () => {
    let release!: () => void
    await mount()
    closeGate = new Promise((resolve) => { release = resolve })
    const close = button('Close Page p2 · This computer')!
    close.focus()
    act(() => close.click())
    const draft = document.createElement('textarea')
    host.append(draft)
    draft.focus()
    await act(async () => { release(); await closeGate })
    await settle()
    expect(sharedTabs().map(label)).toEqual(['Page p1'])
    expect(document.activeElement).toBe(draft)
  })

  it('a host that offers no tab operations keeps the panel as it was: no shared tabs, its one line with View', async () => {
    const { tabOperations: _none, ...plain } = view
    view = plain
    act(() => root.render(createElement(Workspace)))
    await vi.waitFor(async () => { await settle(); expect(button('View')).toBeDefined() })
    expect(sharedTabs()).toHaveLength(0)
    expect(strips()).toHaveLength(1)
  })
})

describe('a bot\'s panel, for a thread the bot started', () => {
  it('lists that thread\'s shared pages by the same mapping, and shows one without opening the thread\'s own view', async () => {
    const bot = { id: 'bot_a', name: 'Bot', threads: [{ threadId: THREAD, title: 'Started work', status: 'running', startedAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' }] } as never
    useAppStore.setState({ sidebarMode: 'chats' })
    function Harness() {
      const side = useBotSidePanel('bot_a')
      useThreadBrowser(THREAD)
      useEffect(() => { side.show('browser') }, [])
      return createElement(Fragment, null, createElement(BotSidePanel, { bot, state: side, browser: undefined, file: null, onFile: () => undefined }), createElement(BotPanelSlot))
    }
    act(() => root.render(createElement(Harness)))
    const botTabs = () => [...host.querySelectorAll<HTMLButtonElement>('.bot-side-tabs .main-view-tab-select')]
    await vi.waitFor(async () => { await settle(); expect(botTabs().map(label)).toEqual(['Browser', 'Page p1', 'Page p2']) })
    expect([...host.querySelectorAll('.bot-side-tabs .main-view-tab-detail')].map((entry) => entry.textContent)).toEqual(['Started work', 'Started work'])
    act(() => botTabs()[2]!.click())
    await settle()
    expect(tabCalls()).toEqual([{ op: 'show', tabId: 'p2' }])
    expect(useThreadBrowserStore.getState().pane).toBeNull()
    expect(host.querySelector('.watched-browser-tabs')).toBeNull()
  })
})

/**
 * What the strips cost while pictures stream, and what makes them change. A picture-only update (the same tab list,
 * a fresh but equal `tabOperations`) reads no page title in the strip code; a host change, a switch of thread, an
 * answered close and a changed tab list do change what they show.
 */
describe('the shared pages while pictures stream, and when what they list changes', () => {
  /** Title reads made by the strips' own code (the store's own comparison of views is not theirs). */
  let stripReads = 0
  const counted = (count: number) => Array.from({ length: count }, (_, index) => {
    const id = `p${index + 1}`
    return {
      id, url: `https://example.test/${id}`,
      get title() {
        if (/ThreadBrowserView\.tsx|BotSidePanel\.tsx|MainViewTabs\.tsx|surfaces\.ts/.test(new Error().stack ?? '')) stripReads += 1
        return `Page ${id}`
      }
    }
  })
  const pictures = (threadId: string, count: number) => act(() => {
    for (let index = 0; index < count; index += 1) {
      const current = useThreadBrowserStore.getState().views[threadId]!
      useThreadBrowserStore.setState({ views: { ...useThreadBrowserStore.getState().views, [threadId]: { ...current, tabOperations: [...(current.tabOperations ?? [])], frame: { data: '', mimeType: 'image/jpeg', width: 800, height: 600, viewport: { width: 800, height: 600 }, at: index + 1 } } as ThreadBrowserView } })
    }
  })

  it('in a thread\'s panel: no title is read for pictures, and a changed list, close or switch of thread shows at once', async () => {
    view = { ...view, tabs: counted(13) }
    act(() => root.render(createElement(Workspace)))
    await vi.waitFor(async () => { await settle(); expect(sharedTabs()).toHaveLength(13) })
    stripReads = 0
    pictures(THREAD, 60)
    expect(stripReads).toBe(0)
    expect(sharedTabs()).toHaveLength(13)
    // A close on its way: the tab stays, marked, while pictures keep coming; the host's answer removes it.
    let release!: () => void
    closeGate = new Promise((resolve) => { release = resolve })
    act(() => button('Close Page p2 · This computer')!.click())
    pictures(THREAD, 10)
    expect(sharedTabs().map(label)).toContain('Page p2')
    await act(async () => { release(); await closeGate })
    await settle()
    expect(sharedTabs().map(label)).not.toContain('Page p2')
    // The host renames a page: the strip says so.
    const renamed = [...useThreadBrowserStore.getState().views[THREAD]!.tabs!]
    renamed[0] = { ...page('p1'), title: 'Revised' }
    act(() => useThreadBrowserStore.setState({ views: { [THREAD]: { ...useThreadBrowserStore.getState().views[THREAD]!, tabs: renamed } } }))
    expect(sharedTabs().map(label)[0]).toBe('Revised')
    // Another thread on screen: its pages, none of the first one's.
    otherViews.thread_b = { open: true, control: 'bot', tabId: 'b1', tabs: [page('b1')], tabOperations: ['show'] }
    act(() => useThreadBrowserStore.setState({ views: { ...useThreadBrowserStore.getState().views, thread_b: otherViews.thread_b! } }))
    act(() => useAppStore.setState({ activeThreadId: 'thread_b', threads: [...useAppStore.getState().threads, { id: 'thread_b', name: 'B', projectId: null } as never] }))
    await settle()
    expect(sharedTabs().map(label)).toEqual(['Page b1'])
  })

  it('in a bot\'s panel: no title is read for pictures; a thread of another computer is named by that computer, and a rename shows', async () => {
    const REMOTE = 'nod_0123456789abcdefghjkmnpqrs:thread_r'
    const { useComputersStore } = await import('../../src/renderer/lib/computers')
    const computersInitial = useComputersStore.getState()
    act(() => useComputersStore.setState({ loaded: true, routed: true, byNode: { nod_0123456789abcdefghjkmnpqrs: { node: 'nod_0123456789abcdefghjkmnpqrs', name: 'Studio' } as never } }))
    const bot = { id: 'bot_a', name: 'Bot', threads: [{ threadId: REMOTE, title: 'Remote work', status: 'running', startedAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' }] } as never
    useAppStore.setState({ sidebarMode: 'chats' })
    otherViews[REMOTE] = { open: true, control: 'bot', tabId: 'p1', tabs: counted(13), tabOperations: ['show', 'close'] }
    act(() => useThreadBrowserStore.setState({ views: { [REMOTE]: otherViews[REMOTE]! } }))
    function Harness() {
      const side = useBotSidePanel('bot_a')
      useEffect(() => { side.show('browser') }, [])
      return createElement(Fragment, null, createElement(BotSidePanel, { bot, state: side, browser: undefined, file: null, onFile: () => undefined }), createElement(BotPanelSlot))
    }
    act(() => root.render(createElement(Harness)))
    const pages = () => [...host.querySelectorAll<HTMLButtonElement>('.bot-side-tabs .main-view-tab-select')].slice(1)
    await vi.waitFor(async () => { await settle(); expect(pages()).toHaveLength(13) })
    expect(pages()[0]!.title).toContain('On Studio')
    stripReads = 0
    pictures(REMOTE, 60)
    expect(stripReads).toBe(0)
    act(() => useComputersStore.setState({ byNode: { nod_0123456789abcdefghjkmnpqrs: { node: 'nod_0123456789abcdefghjkmnpqrs', name: 'Studio PC' } as never } }))
    await settle()
    expect(pages()[0]!.title).toContain('On Studio PC')
    act(() => useComputersStore.setState(computersInitial, true))
  })
})

/**
 * Show panel > Browser (the picker's Browser, its command, a link to the Browser view): for a thread whose browser offers
 * tab operations it shows the shared pages, and never opens a private page of this window by itself. A private page
 * comes only from an explicit New tab (the + menu). A thread whose browser offers none keeps opening one, as before.
 */
describe('Browser chosen for a thread whose browser lists its pages', () => {
  const ownTabs = () => useAppStore.getState().browserTabs.filter((tab) => tab.ownerThreadId === THREAD)
  const noOwnPage = () => useAppStore.setState({ browserTabs: [], browserActiveTabByThread: {}, openedSurfaceKinds: [], mainView: 'files', mainAreaOpen: false })

  it('with pages: shows the page the host follows, adds no private tab and asks the host nothing', async () => {
    noOwnPage()
    act(() => root.render(createElement(Workspace)))
    await vi.waitFor(async () => { await settle(); expect(useThreadBrowserStore.getState().views[THREAD]?.tabs).toHaveLength(2) })
    act(() => openSurface('browser'))
    await settle()
    expect(ownTabs()).toEqual([])
    expect(useAppStore.getState()).toMatchObject({ mainView: 'browser', mainAreaOpen: true })
    expect(useThreadBrowserStore.getState().pane).toBe(THREAD)
    expect(current()).toEqual(['Page p1'])
    expect([...host.querySelectorAll('nav.main-view-tabs .main-view-tab-label')].map((entry) => entry.textContent)).toEqual(['Page p1', 'Page p2'])
    expect(tabCalls()).toEqual([])
  })

  it('with no page: the picker\'s Browser adds no private tab, and Open tab stays the explicit way to a page', async () => {
    noOwnPage()
    view = { open: false, control: 'bot', tabOperations: ['show', 'new', 'close'] }
    act(() => root.render(createElement(Workspace)))
    act(() => useAppStore.setState({ mainAreaOpen: true }))
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('.surface-picker')).not.toBeNull() })
    act(() => [...host.querySelectorAll<HTMLButtonElement>('.surface-picker .surface-menu-row')].find((row) => row.textContent?.startsWith('Browser'))!.click())
    await settle()
    expect(ownTabs()).toEqual([])
    expect(tabCalls()).toEqual([])
    expect([...host.querySelectorAll('.surface-picker .surface-menu-row')].some((row) => row.textContent?.startsWith('Open tab'))).toBe(true)
  })

  it('a thread whose browser offers no tab operations: Browser opens a private page, as before', async () => {
    noOwnPage()
    const { tabOperations: _none, ...plain } = view
    view = plain
    act(() => root.render(createElement(Workspace)))
    await vi.waitFor(async () => { await settle(); expect(useThreadBrowserStore.getState().views[THREAD]).toBeDefined() })
    act(() => openSurface('browser'))
    await settle()
    expect(ownTabs()).toHaveLength(1)
    expect(tabCalls()).toEqual([])
  })
})

/**
 * The same choice on a fresh thread, whose chat shows no preview, so nothing has read its browser yet. The panel opens at
 * once; only whether to add a private page waits for the host's read, for at most `BROWSER_READ_CAP_MS`. A pilot thread
 * never gets one; a thread whose read is slow, fails or is offline gets today's private page once the wait is over.
 */
describe('Browser chosen on a fresh thread, before its browser was read', () => {
  const ownTabs = () => useAppStore.getState().browserTabs.filter((tab) => tab.ownerThreadId === THREAD)
  const FreshWorkspace = () => createElement('div', { className: 'app-workspace' },
    createElement('main', { className: 'main-area' }, createElement(MainViewTabs), createElement(MainViewPanel, { open: true })),
    createElement(BrowserPanelDock))
  let release: () => void = () => {}
  /** Mounts the fresh thread with the panel closed and its browser unread, then chooses Browser. */
  const choose = async (read: 'held' | 'answered' | 'refused') => {
    useAppStore.setState({ browserTabs: [], browserActiveTabByThread: {}, openedSurfaceKinds: [], mainView: 'files', mainAreaOpen: false })
    if (read === 'held') getGate = new Promise((resolve) => { release = resolve })
    if (read === 'refused') getGate = Promise.reject(Object.assign(new Error('Mac mini is offline.'), { code: 'computer_offline' }))
    getGate?.catch(() => {})
    act(() => root.render(createElement(FreshWorkspace)))
    await settle()
    expect(useThreadBrowserStore.getState().views[THREAD]).toBeUndefined()
    act(() => openSurface('browser'))
  }

  it('a slow read: the panel opens at once and no private page opens while the host has not answered', async () => {
    await choose('held')
    expect(useAppStore.getState().mainAreaOpen).toBe(true)
    expect(ownTabs()).toEqual([])
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    expect(ownTabs()).toEqual([])
    release()
    await settle()
  })

  it('a pilot thread whose read answers in time: its shared pages, and no private page', async () => {
    await choose('answered')
    expect(useAppStore.getState().mainAreaOpen).toBe(true)
    await vi.waitFor(async () => { await settle(); expect(useThreadBrowserStore.getState().pane).toBe(THREAD) })
    expect(ownTabs()).toEqual([])
    expect(useAppStore.getState().mainView).toBe('browser')
    expect([...host.querySelectorAll('nav.main-view-tabs .main-view-tab-label')].map((entry) => entry.textContent)).toEqual(['Page p1', 'Page p2'])
    expect(tabCalls()).toEqual([])
  })

  it('a pilot thread with no page: the panel offers Open tab, and no private page', async () => {
    view = { open: false, control: 'bot', tabOperations: ['show', 'new', 'close'] }
    await choose('answered')
    await vi.waitFor(async () => { await settle(); expect(useThreadBrowserStore.getState().views[THREAD]).toBeDefined() })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, BROWSER_READ_CAP_MS + 50)) })
    expect(ownTabs()).toEqual([])
    expect([...host.querySelectorAll('.surface-picker .surface-menu-row')].some((row) => row.textContent?.startsWith('Open tab'))).toBe(true)
  })

  it.each([['an offline read', 'refused'], ['a read slower than the wait', 'held']] as const)('%s: a thread not known to list its pages gets its private page once the wait is over', async (_name, read) => {
    const { tabOperations: _none, ...plain } = view
    view = plain
    await choose(read)
    expect(useAppStore.getState().mainAreaOpen).toBe(true)
    expect(ownTabs()).toEqual([])
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, BROWSER_READ_CAP_MS + 50)) })
    expect(ownTabs()).toHaveLength(1)
    release()
    await settle()
  })
})
