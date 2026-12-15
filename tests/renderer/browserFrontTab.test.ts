// @vitest-environment jsdom
/**
 * The tab a thread shows is the one its agent works in: the window tells main (`browser:select-tab`) on load and on
 * each switch. A tab kept in every thread is not reported, so it stays free for any thread's agent.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserPanel } from '../../src/renderer/components/BrowserPanel'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { BrowserTabState } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

let root: Root
let host: HTMLElement
let selectTab: ReturnType<typeof vi.fn>

const tab = (id: string, ownerThreadId: string | null): BrowserTabState => ({
  id, url: 'http://127.0.0.1/', title: id, ownerThreadId, zoomFactor: 1, deviceToolbarOpen: false, devicePreset: 'responsive'
} as BrowserTabState)

/** The tab's webview, made ready as a guest is, and told so. */
function ready(id: string, url = 'http://127.0.0.1/'): void {
  const webview = host.querySelector<HTMLElement>(`webview[data-browser-tab-id="${id}"]`)
  if (!webview) return
  Object.assign(webview, {
    getURL: () => url, getTitle: () => id, canGoBack: () => false, canGoForward: () => false,
    isLoading: () => false, setZoomFactor: () => {}, getWebContentsId: () => 7
  })
  act(() => { webview.dispatchEvent(new Event('dom-ready')) })
}
const settle = () => act(async () => { for (let i = 0; i < 4; i += 1) await Promise.resolve() })

beforeEach(() => {
  selectTab = vi.fn(async () => undefined)
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request: vi.fn(async () => ({ tabRequests: [] })) },
    inAppBrowser: { registerTab: vi.fn(async () => ({ uiTabId: 'ui' })), setTabOwner: vi.fn(async () => undefined), selectTab, onState: () => () => {} },
    browser: { onViewFrame: () => () => {} }
  }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe("a thread's front browser tab", () => {
  it('shows a background Google redirect only on selection and restarts from the original opener', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const shop = 'https://shop.example/login?private=1'
    let send!: (command: { kind: 'open'; openerLocalTabId: string; url: string; activate: boolean }) => void
    window.mousse.inAppBrowser.onTabCommand = (handler) => { send = handler; return () => {} }
    useAppStore.setState({
      profileId: 'profile_a', activeThreadId: 'thread_1', sidebarMode: 'projects', mainView: 'browser', mainAreaOpen: true,
      openedSurfaceKinds: ['browser'], browserTabs: [{ ...tab('shop', 'thread_1'), url: shop }],
      browserActiveTabByThread: { thread_1: 'shop' }, turnStates: {}
    })
    act(() => root.render(createElement(BrowserPanel)))
    ready('shop', shop)
    act(() => send({ kind: 'open', openerLocalTabId: 'shop', url: 'https://broker.example/start', activate: false }))
    const id = useAppStore.getState().browserTabs[1].id
    const google = 'https://accounts.google.com/v3/signin/identifier?state=private'
    ready(id, google)
    const action = () => Array.from(host.querySelectorAll('button')).find((el) => el.textContent === 'Open in browser')
    expect(action()).toBeUndefined()
    ready('shop', 'https://unrelated.example/')
    act(() => useAppStore.getState().setActiveBrowserTab('thread_1', id))
    ready(id, google)
    await settle()
    expect(open).not.toHaveBeenCalled()
    expect(action()).toBeDefined()
    act(() => action()!.click())
    expect(open).toHaveBeenCalledWith('https://shop.example/', '_blank', 'noopener,noreferrer')
    act(() => host.querySelector(`webview[data-browser-tab-id="${id}"]`)!.dispatchEvent(new Event('did-start-loading')))
    expect(action()).toBeUndefined()
    open.mockRestore()
  })

  it('is reported for the thread when it loads and again when the person switches tabs', async () => {
    useAppStore.setState({
      profileId: 'profile_a', activeThreadId: 'thread_1', sidebarMode: 'projects', mainView: 'browser', mainAreaOpen: true,
      openedSurfaceKinds: ['browser'], browserTabs: [tab('first', 'thread_1'), tab('second', 'thread_1')],
      browserActiveTabByThread: { thread_1: 'second' }, turnStates: {}
    })
    act(() => root.render(createElement(BrowserPanel)))
    ready('first'); ready('second')
    await settle()
    expect(selectTab.mock.calls.map(([input]) => input)).toEqual([{ localTabId: 'second', threadId: 'thread_1' }])
    act(() => useAppStore.getState().setActiveBrowserTab('thread_1', 'first'))
    ready('first')
    await settle()
    expect(selectTab).toHaveBeenLastCalledWith({ localTabId: 'first', threadId: 'thread_1' })
    expect(selectTab).toHaveBeenCalledTimes(2)
  })

  it('is not reported when it is kept in every thread', async () => {
    useAppStore.setState({
      profileId: 'profile_a', activeThreadId: 'thread_1', sidebarMode: 'projects', mainView: 'browser', mainAreaOpen: true,
      openedSurfaceKinds: ['browser'], browserTabs: [tab('shared', null)], browserActiveTabByThread: { thread_1: 'shared' }, turnStates: {}
    })
    act(() => root.render(createElement(BrowserPanel)))
    ready('shared')
    await settle()
    expect(selectTab).not.toHaveBeenCalled()
  })
})
