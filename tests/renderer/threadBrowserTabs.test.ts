// @vitest-environment jsdom
/**
 * A thread agent's browser tabs in its Browser panel, where the host offers tab operations (`tabOperations`, the pilot):
 * the strip names the computer the pages run on and offers Show, New and Close only as offered. Opening or watching the
 * view never creates, shows or resizes a tab, and the whole browser has no Close. A tab leaves the list only once the
 * host answers that it closed; a refused call is never sent again by itself. Input made on a tab reaches the host before
 * the person shows another. Losing the right to use it takes the controls away at once. A host that offers nothing keeps
 * the panel as it was.
 */
import { act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserPanel } from '../../src/renderer/components/BrowserPanel'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { setThreadBrowserTransport, useThreadBrowserStore, useThreadBrowserWatch } from '../../src/renderer/stores/threadBrowserStore'
import type { ThreadBrowserFrameEvent, ThreadBrowserView } from '../../src/shared/browser/threadView'
import type { WatchedBrowserTab } from '../../src/shared/browser/watched'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

let root: Root
let host: HTMLElement
let view: ThreadBrowserView
let calls: Array<{ method: string; params: Record<string, unknown> }>
/** The host's answer to the next tab call: refuse it once. */
let refuseNextTab: string | undefined
let pushFrame: ((event: ThreadBrowserFrameEvent) => void) | undefined
const initial = useThreadBrowserStore.getInitialState()

const tab = (id: string): WatchedBrowserTab => ({ id, url: `https://example.test/${id}`, title: `Page ${id}` })

beforeEach(() => {
  view = { open: true, control: 'bot', tabId: 'tab_1', tab: { url: 'https://example.test/tab_1', title: 'Page tab_1' }, tabs: [tab('tab_1'), tab('tab_2')], tabOperations: ['show', 'new', 'close'] }
  calls = []
  refuseNextTab = undefined
  pushFrame = undefined
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request: vi.fn(async () => ({ allowed: true, pending: [] })) },
    inAppBrowser: { registerTab: vi.fn(async () => ({ uiTabId: 'ui' })), onState: () => () => {} },
    browser: { onViewFrame: () => () => {} }
  }
  setThreadBrowserTransport((async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params })
    if (method === 'browser.view.tab') {
      if (refuseNextTab) {
        const message = refuseNextTab
        refuseNextTab = undefined
        throw Object.assign(new Error(message), { code: 'stale_ref' })
      }
      const request = params.request as { op: string; tabId?: string }
      if (request.op === 'show') view = { ...view, tabId: request.tabId! }
      if (request.op === 'close') {
        const tabs = view.tabs!.filter((entry) => entry.id !== request.tabId)
        view = { ...view, tabs, ...(view.tabId === request.tabId ? { tabId: tabs[0]?.id } : {}) }
      }
      if (request.op === 'new') {
        view = { ...view, tabs: [...view.tabs!, tab('tab_new')], tabId: 'tab_new', control: 'owner', holder: 'this-view' }
        return { browser: view, hold: { id: 'hold_new', lastSeq: 0, computer: 'This Mac' } }
      }
      return { browser: view }
    }
    if (method === 'browser.view.hold') {
      const request = params.request as { op: string }
      if (request.op === 'take') view = { ...view, control: 'owner', holder: 'this-view' }
      if (request.op === 'release') view = { ...view, control: 'bot', holder: 'bot' }
      return { browser: view, ...(request.op === 'take' ? { hold: { id: 'hold_1', lastSeq: 0, computer: 'This Mac' } } : {}) }
    }
    if (method === 'browser.view.send') return { acks: (params.inputs as Array<{ seq: number }>).map((sent) => ({ seq: sent.seq, status: 'applied' })), lastSeq: (params.inputs as Array<{ seq: number }>).at(-1)!.seq }
    if (method === 'browser.view.unwatch') return { ok: true }
    return { browser: view }
  }) as never, (listener) => {
    pushFrame = listener
    return () => { pushFrame = undefined }
  })
  useAppStore.setState({ profileId: 'profile_a', activeThreadId: 'thread_a', sidebarMode: 'projects', mainView: 'browser', mainAreaOpen: true,
    openedSurfaceKinds: ['browser'], browserTabs: [], browserActiveTabByThread: {}, turnStates: {} })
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

const settle = () => act(async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve() })
const button = (name: string) => [...host.querySelectorAll('button')].find((entry) => entry.textContent === name || entry.getAttribute('aria-label') === name)
const tabButtons = () => [...host.querySelectorAll<HTMLButtonElement>('.watched-browser-tabs [role="tab"]')]
const tabCalls = () => calls.filter((call) => call.method === 'browser.view.tab').map((call) => call.params.request)

async function openView(): Promise<void> {
  act(() => root.render(createElement(BrowserPanel)))
  await vi.waitFor(() => expect(button('View')).toBeDefined())
  act(() => button('View')!.click())
  await settle()
  await vi.waitFor(() => expect(calls.map((call) => call.method)).toContain('browser.view.watch'))
}

describe('a thread\'s browser tabs, where its host offers them', () => {
  it('names the host, and opening the view creates, shows and closes nothing; the whole browser has no Close', async () => {
    act(() => root.render(createElement(BrowserPanel)))
    await vi.waitFor(() => expect(button('View')).toBeDefined())
    expect(button('Close the agent\'s browser')).toBeUndefined()
    act(() => button('View')!.click())
    await settle()
    await vi.waitFor(() => expect(tabButtons()).toHaveLength(2))
    expect(host.querySelector('.watched-browser-tabs-host')!.textContent).toBe('This computer')
    expect(tabButtons().map((entry) => entry.getAttribute('aria-selected'))).toEqual(['true', 'false'])
    expect(button('New tab on This computer')).toBeDefined()
    expect(button('Close Page tab_2')).toBeDefined()
    expect(tabCalls()).toEqual([])
  })

  it('shows, opens and closes a tab only on the person\'s click, as this window\'s view', async () => {
    await openView()
    await vi.waitFor(() => expect(tabButtons()).toHaveLength(2))
    act(() => tabButtons()[1]!.click())
    await vi.waitFor(() => expect(tabButtons()[1]!.getAttribute('aria-selected')).toBe('true'))
    act(() => button('New tab on This computer')!.click())
    await vi.waitFor(() => expect(tabButtons()).toHaveLength(3))
    const viewIds = new Set(calls.filter((call) => call.method === 'browser.view.tab').map((call) => call.params.viewId))
    expect(viewIds.size).toBe(1)
    expect(tabCalls()).toEqual([{ op: 'show', tabId: 'tab_2' }, expect.objectContaining({ op: 'new' })])
    // A new tab is this window's: the host's hold is adopted.
    expect(useThreadBrowserStore.getState().holds.thread_a?.id).toBe('hold_new')
  })

  it('removes a tab only once the host answers it closed, and never sends a refused Close again by itself', async () => {
    await openView()
    await vi.waitFor(() => expect(tabButtons()).toHaveLength(2))
    refuseNextTab = 'The page asked to stay'
    act(() => button('Close Page tab_2')!.click())
    await vi.waitFor(() => expect(useThreadBrowserStore.getState().error).toBe('The page asked to stay'))
    expect(tabButtons()).toHaveLength(2)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(tabCalls()).toEqual([{ op: 'close', tabId: 'tab_2' }])
    act(() => button('Close Page tab_2')!.click())
    await vi.waitFor(() => expect(tabButtons()).toHaveLength(1))
    expect(tabCalls()).toEqual([{ op: 'close', tabId: 'tab_2' }, { op: 'close', tabId: 'tab_2' }])
  })

  it('sends what the person typed on a tab before showing another', async () => {
    await openView()
    await act(async () => { await useThreadBrowserStore.getState().takeOver('thread_a') })
    const typed = useThreadBrowserStore.getState().send('thread_a', { kind: 'type', text: 'draft' })
    await act(async () => { await useThreadBrowserStore.getState().tab('thread_a', { op: 'show', tabId: 'tab_2' }) })
    await typed.done
    const order = calls.map((call) => call.method).filter((method) => method === 'browser.view.send' || method === 'browser.view.tab')
    expect(order).toEqual(['browser.view.send', 'browser.view.tab'])
  })

  it('takes the controls away at once when the host offers none any more, and keeps the tabs listed', async () => {
    await openView()
    await vi.waitFor(() => expect(button('New tab on This computer')).toBeDefined())
    const watchId = calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
    // The host's later answers say the same.
    view = { ...view, tabOperations: [] }
    act(() => pushFrame!({ threadId: 'thread_a', watchId, tabOperations: [] }))
    await vi.waitFor(() => expect(button('New tab on This computer')).toBeUndefined())
    expect(button('Close Page tab_2')).toBeUndefined()
    expect(tabButtons()).toHaveLength(2)
    expect(tabButtons().every((entry) => entry.disabled)).toBe(true)
    act(() => tabButtons()[1]!.click())
    await settle()
    expect(tabCalls()).toEqual([])
  })

  it('offers Open tab in an empty browser, and only when New is offered', async () => {
    view = { ...view, tabs: [], tabId: undefined as never }
    await openView()
    await vi.waitFor(() => expect(button('Open tab')).toBeDefined())
    act(() => button('Open tab')!.click())
    await vi.waitFor(() => expect(tabCalls()).toEqual([expect.objectContaining({ op: 'new' })]))
  })
})

describe('a thread\'s browser whose host offers no tab operations', () => {
  it('stays as it was: no strip, its whole-browser Close, and no tab call', async () => {
    const { tabOperations: _none, ...plain } = view
    view = plain
    await openView()
    expect(host.querySelector('.watched-browser-tabs')).toBeNull()
    act(() => button('Close the browser view')!.click())
    await settle()
    await vi.waitFor(() => expect(button('Close the agent\'s browser')).toBeDefined())
    expect(tabCalls()).toEqual([])
  })
})

describe('watching a thread\'s browser at a size', () => {
  function Watcher({ size }: { size: boolean }) {
    const ref = useRef<HTMLDivElement>(null)
    useThreadBrowserWatch('thread_a', ref, { width: 800, fps: 5, ...(size ? { page: { width: 800, height: 600, scale: 1 } } : {}) })
    return createElement('div', { ref })
  }
  const watchParams = () => calls.filter((call) => call.method === 'browser.view.watch').map((call) => call.params)

  it('never lays a pilot host\'s page out at this view\'s size', async () => {
    await act(async () => { await useThreadBrowserStore.getState().load('thread_a', false) })
    act(() => root.render(createElement(Watcher, { size: true })))
    await vi.waitFor(() => expect(watchParams()).toHaveLength(1))
    expect(watchParams()[0]).not.toHaveProperty('page')
  })

  it('still sends its size to a host that offers no tab operations', async () => {
    const { tabOperations: _none, ...plain } = view
    view = plain
    await act(async () => { await useThreadBrowserStore.getState().load('thread_a', false) })
    act(() => root.render(createElement(Watcher, { size: true })))
    await vi.waitFor(() => expect(watchParams()).toHaveLength(1))
    expect(watchParams()[0]).toMatchObject({ page: { width: 800, height: 600, scale: 1 } })
  })
})
