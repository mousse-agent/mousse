// @vitest-environment jsdom
/**
 * New windows of the Browser panel's pages open as tabs of the panel, never windows of their own. A sign-in popup is a
 * popup tab right after its opener, shown and placed where its page goes (main lays the page there); it closes, and
 * its opener shows again, when the page closes itself. A link to a new tab opens an ordinary tab after its opener, in
 * front or behind. Both keep the opener's thread and session.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserPanel } from '../../src/renderer/components/BrowserPanel'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { BrowserTabState } from '../../src/shared/types'
import type { InAppBrowserPopupEvent } from '../../src/shared/browser/inApp'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

const THREAD = 'thread_1'
let root: Root
let host: HTMLElement
let popupEvent: (event: InAppBrowserPopupEvent) => void
let api: Record<string, ReturnType<typeof vi.fn>>
const realRect = HTMLElement.prototype.getBoundingClientRect
const realFromPoint = document.elementFromPoint

const tab = (id: string, extra: Partial<BrowserTabState> = {}): BrowserTabState => ({
  id, url: 'https://mail.example.com/', title: id, ownerThreadId: THREAD, zoomFactor: 1, deviceToolbarOpen: false, devicePreset: 'responsive', ...extra
})

/** The tab's webview, ready as a guest is (its page is `webContentsId`), and told so. */
function ready(id: string, webContentsId: number): void {
  const webview = host.querySelector<HTMLElement>(`webview[data-browser-tab-id="${id}"]`)!
  Object.assign(webview, {
    getURL: () => 'https://mail.example.com/', getTitle: () => id, canGoBack: () => false, canGoForward: () => false,
    isLoading: () => false, setZoomFactor: () => {}, getWebContentsId: () => webContentsId
  })
  act(() => { webview.dispatchEvent(new Event('dom-ready')) })
}
const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) })
const tabs = () => useAppStore.getState().browserTabs
const shown = () => useAppStore.getState().browserActiveTabByThread[THREAD]
const place = () => host.querySelector<HTMLElement>('.browser-popup-place')
const lastView = () => api.setPopupView.mock.calls.at(-1)?.[0]

beforeEach(() => {
  api = {
    registerTab: vi.fn(async () => ({ uiTabId: 'ui' })), setTabOwner: vi.fn(async () => undefined), selectTab: vi.fn(async () => undefined),
    setPopupView: vi.fn(async () => undefined), popupCommand: vi.fn(async () => undefined), closePopup: vi.fn(async () => undefined)
  }
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request: vi.fn(async () => ({ tabRequests: [] })) },
    inAppBrowser: { ...api, onState: () => () => {}, onTabCommand: () => () => {}, onPopup: (listener: typeof popupEvent) => { popupEvent = listener; return () => {} } },
    browser: { onViewFrame: () => () => {} }
  }
  useAppStore.setState({
    profileId: 'profile_a', activeThreadId: THREAD, sidebarMode: 'projects', mainView: 'browser', mainAreaOpen: true,
    openedSurfaceKinds: ['browser'], browserTabs: [tab('mail'), tab('docs')], browserActiveTabByThread: { [THREAD]: 'mail' }, turnStates: {}
  })
  // Where the popup's page goes: a laid-out place nothing covers.
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.classList.contains('browser-popup-place')) return { left: 900, top: 120, width: 600, height: 700, right: 1500, bottom: 820, x: 900, y: 120, toJSON() {} } as DOMRect
    return realRect.call(this)
  }
  document.elementFromPoint = () => place()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  HTMLElement.prototype.getBoundingClientRect = realRect
  document.elementFromPoint = realFromPoint
})

async function openSignIn() {
  act(() => root.render(createElement(BrowserPanel)))
  ready('mail', 7)
  await settle()
  act(() => popupEvent({ kind: 'opened', popupId: 'popup_1', openerWebContentsId: 7, webContentsId: 21, url: 'https://accounts.example.com/signin' }))
  await settle()
  return tabs().find((entry) => entry.popupId === 'popup_1')!
}

describe('a sign-in popup of a Browser tab', () => {
  it('opens as a tab right after its opener, in front, with its page placed where it shows and offered to the thread\'s agent', async () => {
    const popup = await openSignIn()
    expect(tabs().map((entry) => entry.id)).toEqual(['mail', popup.id, 'docs'])
    expect(popup).toMatchObject({ ownerThreadId: THREAD, openerTabId: 'mail', url: 'https://accounts.example.com/signin' })
    expect(shown()).toBe(popup.id)
    // Main draws its page: no webview of its own.
    expect(host.querySelector(`webview[data-browser-tab-id="${popup.id}"]`)).toBeNull()
    expect(lastView()).toEqual({ popupId: 'popup_1', bounds: { x: 900, y: 120, width: 600, height: 700 } })
    expect(api.registerTab).toHaveBeenCalledWith({ localTabId: popup.id, webContentsId: 21, threadId: THREAD })

    act(() => popupEvent({ kind: 'state', popupId: 'popup_1', url: 'https://accounts.example.com/consent', title: 'Consent', canGoBack: true, canGoForward: false, loading: false }))
    expect(tabs().find((entry) => entry.id === popup.id)).toMatchObject({ url: 'https://accounts.example.com/consent', title: 'Consent' })
    act(() => (host.querySelector('[aria-label="Back"]') as HTMLButtonElement).click())
    expect(api.popupCommand).toHaveBeenCalledWith({ popupId: 'popup_1', command: 'back' })
  })

  it('closes when its page closes itself, and the opener shows again', async () => {
    const popup = await openSignIn()
    act(() => popupEvent({ kind: 'closed', popupId: 'popup_1' }))
    await settle()
    expect(tabs().map((entry) => entry.id)).toEqual(['mail', 'docs'])
    expect(shown()).toBe('mail')
    expect(tabs().some((entry) => entry.id === popup.id)).toBe(false)
  })

  it('closes its page when its tab is closed, and the opener shows again', async () => {
    const popup = await openSignIn()
    act(() => useAppStore.getState().closeBrowserTab(popup.id))
    await settle()
    expect(api.closePopup).toHaveBeenCalledWith('popup_1')
    expect(shown()).toBe('mail')
  })

  it('goes off screen while another tab shows or the panel\'s menu is open over it', async () => {
    const popup = await openSignIn()
    act(() => (host.querySelector('[aria-label="Browser menu"]') as HTMLButtonElement).click())
    expect(lastView()).toEqual({ popupId: 'popup_1', bounds: null })
    act(() => (host.querySelector('[aria-label="Browser menu"]') as HTMLButtonElement).click())
    expect(lastView()?.bounds).not.toBeNull()
    // A dialog of the app over part of it.
    const dialog = document.createElement('div')
    document.elementFromPoint = (x: number, y: number) => (x > 1200 && y > 600 ? dialog : place())
    act(() => { document.body.append(dialog) })
    // The panel follows its place for a few frames once a dialog mounts.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    expect(lastView()).toEqual({ popupId: 'popup_1', bounds: null })
    dialog.remove()
    document.elementFromPoint = () => place()
    act(() => useAppStore.getState().setActiveBrowserTab(THREAD, 'docs'))
    await settle()
    expect(lastView()).toEqual({ popupId: 'popup_1', bounds: null })
    act(() => useAppStore.getState().setActiveBrowserTab(THREAD, popup.id))
    await settle()
    expect(lastView()?.bounds).toEqual({ x: 900, y: 120, width: 600, height: 700 })
  })

  it('closes when no tab of the window opened it', async () => {
    act(() => root.render(createElement(BrowserPanel)))
    ready('mail', 7)
    await settle()
    act(() => popupEvent({ kind: 'opened', popupId: 'popup_9', openerWebContentsId: 99, webContentsId: 22, url: 'https://accounts.example.com/' }))
    await settle()
    expect(api.closePopup).toHaveBeenCalledWith('popup_9')
    expect(tabs()).toHaveLength(2)
  })
})

describe('a link of a Browser tab to a new tab', () => {
  it('opens an ordinary tab after its opener in the same session, in front, or behind for a background click', async () => {
    act(() => root.render(createElement(BrowserPanel)))
    ready('mail', 7)
    await settle()
    const partition = host.querySelector('webview[data-browser-tab-id="mail"]')!.getAttribute('partition')
    act(() => popupEvent({ kind: 'open-url', openerWebContentsId: 7, url: 'https://docs.example.com/guide' }))
    await settle()
    const opened = tabs()[1]
    expect(opened).toMatchObject({ url: 'https://docs.example.com/guide', ownerThreadId: THREAD, openerTabId: 'mail' })
    expect(opened.popupId).toBeUndefined()
    expect(shown()).toBe(opened.id)
    const webview = host.querySelector(`webview[data-browser-tab-id="${opened.id}"]`)!
    expect(webview.getAttribute('src')).toBe('https://docs.example.com/guide')
    expect(webview.getAttribute('partition')).toBe(partition)

    act(() => useAppStore.getState().setActiveBrowserTab(THREAD, 'mail'))
    act(() => popupEvent({ kind: 'open-url', openerWebContentsId: 7, url: 'https://docs.example.com/later', background: true }))
    await settle()
    expect(tabs().map((entry) => entry.url)).toEqual(['https://mail.example.com/', 'https://docs.example.com/guide', 'https://docs.example.com/later', 'https://mail.example.com/'])
    expect(shown()).toBe('mail')
  })
})
