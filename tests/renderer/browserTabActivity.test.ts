// @vitest-environment jsdom
/**
 * A thread agent uses the in-app browser with nothing to allow: the toolbar's take-over toggle says who has the tab
 * and takes it over or hands it straight back, a shield over the page takes the person's first touch while an agent
 * step runs (main then gives the tab back to them), and the person's use of the toolbar, address bar and picker is
 * reported so the agent gives way.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserPanel } from '../../src/renderer/components/BrowserPanel'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { BrowserTabRequests } from '../../src/shared/browser/tabRequests'
import type { AttachedTabActivity } from '../../src/shared/browser/attached'
import type { InAppBrowserActivity, InAppBrowserState, InAppBrowserTabCommand } from '../../src/shared/browser/inApp'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

let root: Root
let host: HTMLElement
let access: BrowserTabRequests
let request: ReturnType<typeof vi.fn>
let emit: (state: InAppBrowserState) => void
let command: (command: InAppBrowserTabCommand) => void
let reported: InAppBrowserActivity[]
let resumeAgent: ReturnType<typeof vi.fn>
let tabId: string

beforeEach(() => {
  access = { tabRequests: [] }
  reported = []
  resumeAgent = vi.fn(async () => {})
  request = vi.fn(async () => access)
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request },
    inAppBrowser: {
      registerTab: vi.fn(async () => ({ uiTabId: 'ui' })),
      resumeAgent,
      reportActivity: vi.fn(async (activity: InAppBrowserActivity) => { reported.push(activity) }),
      setTabOwner: vi.fn(async () => {}),
      onState: (listener: typeof emit) => { emit = listener; return () => {} },
      onTabCommand: (listener: typeof command) => { command = listener; return () => {} }
    }
  }
  useAppStore.setState({
    profileId: 'profile_a', activeThreadId: 'thread_a', sidebarMode: 'projects', mainView: 'browser', mainAreaOpen: true,
    openedSurfaceKinds: ['browser'], browserTabs: [], browserActiveTabByThread: {}, turnStates: {}
  })
  tabId = useAppStore.getState().addBrowserTab('thread_a')
  useAppStore.getState().updateBrowserTab(tabId, { url: 'https://example.test/', title: 'Example' })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve() })
const show = async () => { act(() => root.render(createElement(BrowserPanel))); await settle() }
const state = (activity: AttachedTabActivity, owner: InAppBrowserState['owner'] = 'agent', sessionId = 'session_1'): InAppBrowserState =>
  ({ profileId: 'profile_a', uiTabId: tabId, threadId: 'thread_a', sessionId, owner, lifecycle: 'agent-controlled', generation: 1, activity })
const shield = () => host.querySelector<HTMLElement>('.browser-agent-shield')
const toolbar = () => host.querySelector<HTMLElement>('.browser-toolbar')!
const toggle = () => host.querySelector<HTMLButtonElement>('.browser-toolbar button[aria-label="Take over"]')
/** A press on the toggle as a pointer makes it: down in the toolbar first, then the click. */
const press = async () => {
  await act(async () => {
    toggle()!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    toggle()!.click()
  })
  await settle()
}

describe('a thread agent in the in-app browser', () => {
  it('needs nothing allowed: no switch and no consent panel', async () => {
    await show()
    expect(host.querySelector('[role="switch"]')).toBeNull()
    expect(host.querySelector('[aria-label="Agent browser access request"]')).toBeNull()
    expect(host.querySelector('[data-mousse-decision]')).toBeNull()
    expect(host.querySelector('[inert]')).toBeNull()
  })

  it('opens the tab an agent waits for', async () => {
    access = { tabRequests: [{ requestId: 'request_1', threadId: 'thread_b' }] }
    await show()
    expect(useAppStore.getState().browserTabs.map((tab) => tab.ownerThreadId)).toEqual(['thread_a', 'thread_b'])
  })
})

describe('who is using the tab', () => {
  it('shows a shield only while an agent step changes the page, and never makes the toolbar inert', async () => {
    await show()
    act(() => emit(state('idle')))
    expect(shield()).toBeNull()
    expect(host.querySelector('.browser-activity')?.getAttribute('data-state')).toBe('idle')
    act(() => emit(state('agent-busy')))
    expect(shield()).not.toBeNull()
    expect(host.querySelector('.browser-activity')?.getAttribute('data-state')).toBe('agent-busy')
    expect(toolbar().closest('[inert]')).toBeNull()
    expect(toolbar().querySelector('[inert]')).toBeNull()
    act(() => emit(state('agent-waiting')))
    expect(shield()).toBeNull()
    act(() => emit(state('agent-busy', 'disconnected')))
    expect(shield()).toBeNull()
  })

  it.each([
    ['pointer down', (target: HTMLElement) => target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))],
    ['wheel', (target: HTMLElement) => target.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))],
    ['key', (target: HTMLElement) => target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'a' }))]
  ] as const)('reports a %s on the shield as the person\'s input to that tab', async (_name, fire) => {
    await show()
    act(() => emit(state('agent-busy')))
    act(() => { fire(shield()!) })
    expect(reported).toEqual([{ localTabId: tabId, kind: 'input' }])
  })

  it('reports the person\'s clicks and keys in the toolbar, and holds the tab while the address bar has focus', async () => {
    await show()
    act(() => { host.querySelector<HTMLButtonElement>('[aria-label="Reload"]')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
    expect(reported).toEqual([{ localTabId: tabId, kind: 'input' }])
    reported = []
    const address = host.querySelector<HTMLInputElement>('[aria-label="Browser address"]')!
    act(() => address.focus())
    act(() => { address.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'x' })) })
    act(() => address.blur())
    expect(reported).toEqual([
      { localTabId: tabId, kind: 'pin', pin: 'address' },
      { localTabId: tabId, kind: 'input' },
      { localTabId: tabId, kind: 'unpin', pin: 'address' }
    ])
  })

  it('moves the address bar\'s hold to the tab shown while it has focus, and lets go of the one it held', async () => {
    const second = useAppStore.getState().addBrowserTab('thread_a')
    act(() => useAppStore.getState().setActiveBrowserTab('thread_a', tabId))
    await show()
    const address = host.querySelector<HTMLInputElement>('[aria-label="Browser address"]')!
    act(() => address.focus())
    act(() => useAppStore.getState().setActiveBrowserTab('thread_a', second))
    await settle()
    // At once, not when the bar loses focus later: the first tab is free for its agent, the shown one is the person's.
    expect(reported).toEqual([
      { localTabId: tabId, kind: 'pin', pin: 'address' },
      { localTabId: tabId, kind: 'unpin', pin: 'address' },
      { localTabId: second, kind: 'pin', pin: 'address' }
    ])
    act(() => address.blur())
    expect(reported.at(-1)).toEqual({ localTabId: second, kind: 'unpin', pin: 'address' })
    expect(reported).toHaveLength(4)
  })

  it('tells main when a tab is kept in every thread or given back to the thread, once it is registered', async () => {
    await show()
    const webview = host.querySelector(`webview[data-browser-tab-id="${tabId}"]`) as HTMLElement & Record<string, unknown>
    Object.assign(webview, { getURL: () => 'https://example.test/', getTitle: () => 'Example', canGoBack: () => false, canGoForward: () => false, isLoading: () => false, setZoomFactor: () => {}, getWebContentsId: () => 7 })
    act(() => { webview.dispatchEvent(new Event('dom-ready')) })
    await settle()
    const setTabOwner = (window as unknown as { mousse: { inAppBrowser: { setTabOwner: ReturnType<typeof vi.fn> } } }).mousse.inAppBrowser.setTabOwner
    const keep = async () => {
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Browser menu"]')!.click())
      await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')].find((item) => item.textContent?.includes('Keep tab in every thread'))!.click())
      await settle()
    }
    await keep()
    expect(setTabOwner).toHaveBeenLastCalledWith({ localTabId: tabId, threadId: null })
    await keep()
    expect(setTabOwner).toHaveBeenLastCalledWith({ localTabId: tabId, threadId: 'thread_a' })
    expect(setTabOwner).toHaveBeenCalledTimes(2)
  })

  it('registers a tab it opened for an agent as one agents may close, and the person\'s own tab as not', async () => {
    access = { tabRequests: [{ requestId: 'request_1', threadId: 'thread_a' }] }
    await show()
    const agentTab = useAppStore.getState().browserTabs.find((tab) => tab.id !== tabId)!.id
    expect(useAppStore.getState().browserTabs.find((tab) => tab.id === agentTab)).toMatchObject({ agentOpened: true })
    const registerTab = (window as unknown as { mousse: { inAppBrowser: { registerTab: ReturnType<typeof vi.fn> } } }).mousse.inAppBrowser.registerTab
    for (const id of [tabId, agentTab]) {
      const webview = host.querySelector(`webview[data-browser-tab-id="${id}"]`) as HTMLElement & Record<string, unknown>
      Object.assign(webview, { getURL: () => 'about:blank', getTitle: () => '', canGoBack: () => false, canGoForward: () => false, isLoading: () => false, setZoomFactor: () => {}, getWebContentsId: () => 7 })
      act(() => { webview.dispatchEvent(new Event('dom-ready')) })
      await settle()
    }
    const registered = new Map(registerTab.mock.calls.map(([input]: [{ localTabId: string; agentOpened?: boolean }]) => [input.localTabId, input.agentOpened]))
    expect(registered.get(agentTab)).toBe(true)
    expect(registered.get(tabId)).toBeUndefined()
  })

  it('a tab it opened for an agent stays one agents may close after the window reloads (it registers again from the saved tab)', async () => {
    // As restored after a reload: the tab says an agent asked for it; this window's own memory of that is gone.
    const restored = useAppStore.getState().addBrowserTab('thread_a', { agentOpened: true })
    expect(useAppStore.getState().browserTabs.find((tab) => tab.id === restored)).toMatchObject({ agentOpened: true })
    // A tab the person opens is never marked.
    expect(useAppStore.getState().browserTabs.find((tab) => tab.id === tabId)!.agentOpened).toBeUndefined()
    useAppStore.getState().setActiveBrowserTab('thread_a', restored)
    await show()
    const registerTab = (window as unknown as { mousse: { inAppBrowser: { registerTab: ReturnType<typeof vi.fn> } } }).mousse.inAppBrowser.registerTab
    const webview = host.querySelector(`webview[data-browser-tab-id="${restored}"]`) as HTMLElement & Record<string, unknown>
    Object.assign(webview, { getURL: () => 'about:blank', getTitle: () => '', canGoBack: () => false, canGoForward: () => false, isLoading: () => false, setZoomFactor: () => {}, getWebContentsId: () => 7 })
    act(() => { webview.dispatchEvent(new Event('dom-ready')) })
    await settle()
    expect(registerTab.mock.calls.find(([input]: [{ localTabId: string }]) => input.localTabId === restored)?.[0]).toMatchObject({ agentOpened: true })
  })

  it('offers the take-over toggle only while an agent\'s session is on the tab', async () => {
    await show()
    // Who uses a tab with no session arrives too: there is nobody to take it from.
    act(() => emit({ profileId: 'profile_a', uiTabId: tabId, activity: 'user-active' } as InAppBrowserState))
    expect(toggle()).toBeNull()
    act(() => emit(state('idle')))
    expect(toggle()?.getAttribute('aria-pressed')).toBe('false')
    act(() => emit(state('idle', 'disconnected')))
    expect(toggle()).toBeNull()
  })

  it('takes the tab over with the toggle and hands it straight back; a tab the agent handed over is resumed too', async () => {
    await show()
    act(() => emit(state('idle')))
    // A press on the toggle is the take over itself, not the person's use of the toolbar.
    await press()
    expect(reported).toEqual([{ localTabId: tabId, kind: 'take-over' }])
    act(() => emit(state('user-active')))
    expect(toggle()!.getAttribute('aria-pressed')).toBe('true')
    await press()
    expect(reported.at(-1)).toEqual({ localTabId: tabId, kind: 'hand-back' })
    expect(resumeAgent).not.toHaveBeenCalled()
    // The agent waits for the tab: a press hands it back at once.
    act(() => emit(state('agent-waiting')))
    await press()
    expect(reported.at(-1)).toEqual({ localTabId: tabId, kind: 'hand-back' })
    // The agent handed the tab over (`browser_request_human`): the hand back resumes it on that tab.
    act(() => emit(state('waiting-human', 'human')))
    expect(host.querySelector('.browser-activity')?.getAttribute('data-state')).toBe('waiting-human')
    await press()
    expect(reported.at(-1)).toEqual({ localTabId: tabId, kind: 'hand-back' })
    expect(resumeAgent).toHaveBeenCalledWith(tabId)
    expect(reported.filter((entry) => entry.kind === 'input')).toEqual([])
    // Take control is gone from the menu: the toggle is the one control.
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Browser menu"]')!.click())
    const items = [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)
    expect(items).not.toContain('Take control')
    expect(items).not.toContain('Resume agent')
  })
})

describe('an agent\'s tabs', () => {
  it('opens a tab of the agent\'s thread in the background while the person is on another', async () => {
    await show()
    act(() => command({ kind: 'open', requestId: 'open_1', threadId: 'thread_a', activate: false }))
    const tabs = useAppStore.getState().browserTabs
    expect(tabs).toHaveLength(2)
    expect(tabs[1].ownerThreadId).toBe('thread_a')
    expect(useAppStore.getState().browserActiveTabByThread.thread_a).toBe(tabId)
  })

  it('shows the agent\'s new tab when the person is not using the browser', async () => {
    await show()
    act(() => command({ kind: 'open', requestId: 'open_1', threadId: 'thread_a', activate: true }))
    const opened = useAppStore.getState().browserTabs[1].id
    expect(useAppStore.getState().browserActiveTabByThread.thread_a).toBe(opened)
  })

  it('closes a tab main asks to close, and ignores one already gone', async () => {
    const second = useAppStore.getState().addBrowserTab('thread_a')
    await show()
    act(() => command({ kind: 'close', localTabId: second }))
    expect(useAppStore.getState().browserTabs.map((tab) => tab.id)).toEqual([tabId])
    act(() => command({ kind: 'close', localTabId: 'missing' }))
    expect(useAppStore.getState().browserTabs.map((tab) => tab.id)).toEqual([tabId])
  })

  it('shows the agent\'s tab once a session, so its later tabs leave the person\'s view alone', async () => {
    const second = useAppStore.getState().addBrowserTab('thread_a')
    useAppStore.getState().setActiveBrowserTab('thread_a', tabId)
    await show()
    act(() => emit(state('agent-busy')))
    expect(useAppStore.getState().browserActiveTabByThread.thread_a).toBe(tabId)
    act(() => emit({ ...state('agent-busy'), uiTabId: second }))
    expect(useAppStore.getState().browserActiveTabByThread.thread_a).toBe(tabId)
    act(() => emit({ ...state('agent-busy', 'agent', 'session_2'), uiTabId: second }))
    expect(useAppStore.getState().browserActiveTabByThread.thread_a).toBe(second)
  })
})
