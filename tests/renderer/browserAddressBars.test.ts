// @vitest-environment jsdom
/**
 * The Browser panel's own address bar and a thread agent's watched browser read a typed address the same way: a bare
 * bracketed IPv6 or localhost address loads over HTTP, an explicit HTTPS address stays HTTPS, and words are a search.
 * (The rule itself is a table in tests/browserAddress.test.ts; a bot's browser keeps its own, in botBrowserView.)
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserPanel } from '../../src/renderer/components/BrowserPanel'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { setThreadBrowserTransport, useThreadBrowserStore } from '../../src/renderer/stores/threadBrowserStore'
import type { ThreadBrowserView } from '../../src/shared/browser/threadView'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

const TYPED: Array<[string, string]> = [
  ['[::1]:8317/path?ready=1', 'http://[::1]:8317/path?ready=1'],
  ['localhost:8317', 'http://localhost:8317'],
  ['127.0.0.1:8317', 'http://127.0.0.1:8317'],
  ['https://[::1]:8317/', 'https://[::1]:8317/'],
  ['docs.example.com', 'https://docs.example.com'],
  ['hello world', 'https://www.google.com/search?q=hello%20world']
]

let root: Root
let host: HTMLElement
const initial = useThreadBrowserStore.getInitialState()

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setThreadBrowserTransport(null)
  useThreadBrowserStore.setState(initial)
})

const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve() })

async function typeAndGo(input: HTMLInputElement, text: string) {
  act(() => {
    input.dispatchEvent(new FocusEvent('focus'))
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => { input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
  await settle()
}

describe('a typed address', () => {
  it('in the Browser panel\'s address bar', async () => {
    ;(window as unknown as { mousse: unknown }).mousse = {
      platformRequest: { request: vi.fn(async () => ({ allowed: false, pending: [] })) },
      inAppBrowser: { registerTab: vi.fn(async () => ({ uiTabId: 'ui' })), onState: () => () => {} }
    }
    useAppStore.setState({ profileId: 'profile_a', activeThreadId: 'thread_a', sidebarMode: 'projects', mainView: 'browser', mainAreaOpen: true,
      openedSurfaceKinds: ['browser'], browserTabs: [], browserActiveTabByThread: {}, turnStates: {} })
    useAppStore.getState().addBrowserTab('thread_a')
    const tabId = useAppStore.getState().browserTabs[0].id
    act(() => root.render(createElement(BrowserPanel)))
    await settle()
    const webview = host.querySelector(`webview[data-browser-tab-id="${tabId}"]`) as HTMLElement & Record<string, unknown>
    const loadURL = vi.fn(async () => {})
    Object.assign(webview, { loadURL, getURL: () => 'about:blank', getTitle: () => '', canGoBack: () => false, canGoForward: () => false, isLoading: () => false, setZoomFactor: () => {}, getWebContentsId: () => 7 })
    act(() => { webview.dispatchEvent(new Event('dom-ready')) })
    await settle()

    const input = host.querySelector<HTMLInputElement>('input[aria-label="Browser address"]')!
    for (const [typed] of TYPED) await typeAndGo(input, typed)
    expect(loadURL.mock.calls.map(([url]) => url)).toEqual(TYPED.map(([, url]) => url))
  })

  it('in a thread agent\'s watched browser', async () => {
    const views: Record<string, ThreadBrowserView> = { thread_a: { open: true, control: 'bot', tab: { url: 'https://shop.example.com/cart', title: 'Cart' } } }
    const navigated: string[] = []
    ;(window as unknown as { mousse: unknown }).mousse = {
      platformRequest: { request: vi.fn(async () => ({ allowed: true, pending: [] })) },
      inAppBrowser: { registerTab: vi.fn(async () => ({ uiTabId: 'ui' })), onState: () => () => {} },
      browser: { onViewFrame: () => () => {} }
    }
    setThreadBrowserTransport((async (method: string, params: Record<string, unknown>) => {
      const threadId = params.threadId as string
      if (method === 'browser.view.hold') {
        const request = params.request as { op: string }
        if (request.op === 'take') views[threadId] = { ...views[threadId]!, control: 'owner', holder: 'this-view' }
        return { browser: views[threadId], ...(request.op === 'take' ? { hold: { id: 'hold_1', lastSeq: 0, computer: 'mac-mini' } } : {}) }
      }
      if (method === 'browser.view.send') {
        const inputs = params.inputs as Array<{ seq: number; input: { kind: string; url?: string } }>
        for (const { input } of inputs) if (input.kind === 'navigate') navigated.push(input.url!)
        return { acks: inputs.map((sent) => ({ seq: sent.seq, status: 'applied' })), lastSeq: inputs.at(-1)!.seq }
      }
      if (method === 'browser.view.unwatch') return { ok: true }
      return { browser: views[threadId] }
    }) as never)
    useAppStore.setState({ profileId: 'profile_a', activeThreadId: 'thread_a', sidebarMode: 'projects', mainView: 'browser', mainAreaOpen: true,
      openedSurfaceKinds: ['browser'], browserTabs: [], browserActiveTabByThread: {}, turnStates: {} })
    act(() => root.render(createElement(BrowserPanel)))
    const view = await vi.waitFor(() => {
      const button = [...host.querySelectorAll('button')].find((entry) => entry.textContent === 'View')
      expect(button).toBeDefined()
      return button!
    })
    act(() => view.click())
    await settle()

    const input = host.querySelector<HTMLInputElement>('input[aria-label="The agent\'s browser address"]')!
    for (const [typed] of TYPED) await typeAndGo(input, typed)
    await vi.waitFor(() => expect(navigated).toEqual(TYPED.map(([, url]) => url)))
  })
})
