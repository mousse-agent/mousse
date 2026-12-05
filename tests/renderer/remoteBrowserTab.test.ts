// @vitest-environment jsdom
/**
 * A browser tab of a thread that runs on another computer (issue #2706): its page loads in that computer's session,
 * whose loopback goes to that computer, and no agent of this computer is offered it. A tab of a thread here, a tab
 * kept in every thread, and a tab opened as this computer's own (`local`) browse in this profile's own session. Clear
 * cookies and Clear cache clear the session the open tab browses in.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserPanel } from '../../src/renderer/components/BrowserPanel'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { qualifyId } from '../../src/shared/threadRef'
import type { BrowserTabState } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

const NODE = 'nod_0123456789abcdefghjkmnpqrs'
const REMOTE = qualifyId(NODE, 'thread-1')
let root: Root
let host: HTMLElement
let registerTab: ReturnType<typeof vi.fn>
let clearCookies: ReturnType<typeof vi.fn>
let clearCache: ReturnType<typeof vi.fn>

const tab = (id: string, ownerThreadId: string | null, extra: Partial<BrowserTabState> & { local?: true } = {}): BrowserTabState => ({
  id, url: 'http://localhost:5173/', title: 'Vite', ownerThreadId, zoomFactor: 1, deviceToolbarOpen: false, devicePreset: 'responsive', ...extra
} as BrowserTabState)

function show(threadId: string, tabs: BrowserTabState[]) {
  useAppStore.setState({
    profileId: 'Profile_A', activeThreadId: threadId, sidebarMode: 'projects', mainView: 'browser', mainAreaOpen: true,
    openedSurfaceKinds: ['browser'], browserTabs: tabs, browserActiveTabByThread: { [threadId]: tabs[0]!.id }, turnStates: {}
  })
}

/** The tab's webview, made ready as a guest is (its methods answer), and told so. */
function ready(id: string): HTMLElement {
  const webview = host.querySelector<HTMLElement>(`webview[data-browser-tab-id="${id}"]`)!
  Object.assign(webview, {
    getURL: () => 'http://localhost:5173/', getTitle: () => 'Vite', canGoBack: () => false, canGoForward: () => false,
    isLoading: () => false, setZoomFactor: () => {}, getWebContentsId: () => 7
  })
  act(() => { webview.dispatchEvent(new Event('dom-ready')) })
  return webview
}

beforeEach(() => {
  registerTab = vi.fn(async () => ({ uiTabId: 'ui' }))
  clearCookies = vi.fn(async () => {})
  clearCache = vi.fn(async () => {})
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request: vi.fn(async () => ({ allowed: true, pending: [] })) },
    inAppBrowser: { registerTab, onState: () => () => {} },
    browser: { onViewFrame: () => () => {}, clearCookies, clearCache }
  }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('a browser tab of a thread on another computer', () => {
  it('loads in that computer\'s session and is offered to no agent here', async () => {
    show(REMOTE, [tab('remote', REMOTE)])
    act(() => root.render(createElement(BrowserPanel)))
    const webview = ready('remote')
    expect(webview.getAttribute('partition')).toBe(`persist:mousse-profile-profile_a-on-${NODE}`)
    await act(async () => { await Promise.resolve() })
    expect(registerTab).not.toHaveBeenCalled()
  })

  it.each([
    ['a thread of this computer', 'thread-2', {}],
    ['a tab opened as this computer\'s', REMOTE, { local: true as const }]
  ])('in %s, loads in this profile\'s own session', async (_what, threadId, extra) => {
    show(threadId, [tab('here', threadId, extra)])
    act(() => root.render(createElement(BrowserPanel)))
    const webview = ready('here')
    expect(webview.getAttribute('partition')).toBe('persist:mousse-profile-profile_a')
    if (!('local' in extra)) expect(registerTab).toHaveBeenCalledWith(expect.objectContaining({ localTabId: 'here', threadId }))
  })
})

const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!

/** Clicks the browser menu's `item`, and confirms when it asks. */
async function chooseFromMenu(item: string, confirm?: string) {
  act(() => { host.querySelector<HTMLElement>('button[aria-label="Browser menu"]')!.click() })
  act(() => { button(item).click() })
  if (confirm) act(() => { button(confirm).click() })
  await act(async () => { await Promise.resolve() })
}

describe('clearing browser data', () => {
  it.each([
    ['a thread on another computer', REMOTE, {}, NODE],
    ['a thread of this computer', 'thread-2', {}, undefined],
    ["a tab opened as this computer's", REMOTE, { local: true as const }, undefined]
  ])('in %s, clears the session the tab browses in', async (_what, threadId, extra, node) => {
    show(threadId, [tab('t', threadId, extra)])
    act(() => root.render(createElement(BrowserPanel)))
    ready('t')
    await chooseFromMenu('Clear cookies…', 'Clear cookies')
    await chooseFromMenu('Clear cache')
    expect(clearCookies.mock.calls).toEqual([[node]])
    expect(clearCache.mock.calls).toEqual([[node]])
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Cache cleared')
  })

  it('clears the session of the tab the confirmation was asked for, when another tab became active meanwhile', async () => {
    show(REMOTE, [tab('remote', REMOTE)])
    act(() => root.render(createElement(BrowserPanel)))
    ready('remote')
    await chooseFromMenu('Clear cookies…')
    // An agent opens a tab of this computer and makes it the thread's current tab while the person reads the question.
    act(() => useAppStore.setState({
      browserTabs: [tab('remote', REMOTE), tab('here', REMOTE, { local: true })], browserActiveTabByThread: { [REMOTE]: 'here' }
    }))
    expect(host.querySelector('webview[data-browser-tab-id="here"]')?.getAttribute('partition')).toBe('persist:mousse-profile-profile_a')
    act(() => { button('Clear cookies').click() })
    await act(async () => { await Promise.resolve() })
    expect(clearCookies.mock.calls).toEqual([[NODE]])
  })
})
