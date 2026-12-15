// @vitest-environment jsdom
/**
 * A thread agent's browser tabs in its Browser panel, where the host offers tab operations (`tabOperations`, the pilot):
 * the strip names the computer the pages run on and offers Show, New and Close only as offered. Opening or watching the
 * view never creates, shows or resizes a tab, and the whole browser has no Close. A tab leaves the list only once the
 * host answers that it closed; a refused call is never sent again by itself. Input made on a tab reaches the host before
 * the person shows another. Losing the right to use it takes the controls away at once. A host that offers nothing keeps
 * the panel as it was.
 */
import { act, createElement, Fragment, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserPanel as AppBrowserPanel } from '../../src/renderer/components/BrowserPanel'
import { ThreadBrowserTestStrip } from './support/threadBrowserTestStrip'

/** The Browser panel, with a stand-in for the app strip's shared pages (the store's tab operations by click). */
function BrowserPanel() {
  return createElement(Fragment, null, createElement(AppBrowserPanel), createElement(ThreadBrowserTestStrip, { threadId: 'thread_a' }))
}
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
/** Holds the host's answer to tab calls until released. */
let delay: Promise<void> | undefined
/** Holds the answer to the next read (`get`) or watch until released; the answer is the host's state when it was asked. */
let blockNextRead: Promise<void> | undefined
let blockNextWatch: Promise<void> | undefined
let pushFrame: ((event: ThreadBrowserFrameEvent) => void) | undefined
const initial = useThreadBrowserStore.getInitialState()

const tab = (id: string): WatchedBrowserTab => ({ id, url: `https://example.test/${id}`, title: `Page ${id}` })

beforeEach(() => {
  view = { open: true, control: 'bot', tabId: 'tab_1', tab: { url: 'https://example.test/tab_1', title: 'Page tab_1' }, tabs: [tab('tab_1'), tab('tab_2')], tabOperations: ['show', 'new', 'close'] }
  calls = []
  refuseNextTab = undefined
  delay = undefined
  blockNextRead = undefined
  blockNextWatch = undefined
  pushFrame = undefined
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request: vi.fn(async () => ({ allowed: true, pending: [] })) },
    inAppBrowser: { registerTab: vi.fn(async () => ({ uiTabId: 'ui' })), onState: () => () => {} },
    browser: { onViewFrame: () => () => {} }
  }
  setThreadBrowserTransport((async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params })
    if (method === 'browser.view.watch' && blockNextWatch) {
      const browser = view
      const delayed = blockNextWatch
      blockNextWatch = undefined
      await delayed
      return { browser }
    }
    if (method === 'browser.view.get' && blockNextRead) {
      const browser = view
      const delayed = blockNextRead
      blockNextRead = undefined
      await delayed
      return { browser }
    }
    if (method === 'browser.view.tab') {
      if (refuseNextTab) {
        const message = refuseNextTab
        refuseNextTab = undefined
        throw Object.assign(new Error(message), { code: 'stale_ref' })
      }
      const request = params.request as { op: string; tabId?: string }
      if (request.op === 'show') view = { ...view, tabId: request.tabId! }
      if (request.op === 'close' && (request as { answer?: { leave: boolean } }).answer?.leave === false) {
        const { closePrompt: _stay, ...rest } = view
        view = rest
      } else if (request.op === 'close') {
        const tabs = view.tabs!.filter((entry) => entry.id !== request.tabId)
        view = { ...view, tabs, ...(view.tabId === request.tabId ? { tabId: tabs[0]?.id } : {}) }
      }
      if (request.op === 'new') {
        view = { ...view, open: true, tabs: [...(view.tabs ?? []), tab('tab_new')], tabId: 'tab_new', control: 'owner', holder: 'this-view' }
        const answer = view
        if (delay) await delay
        return { browser: answer, hold: { id: 'hold_new', lastSeq: 0, computer: 'This Mac' } }
      }
      const answer = view
      if (delay) await delay
      return { browser: answer }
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
  it('opening the view creates, shows and closes nothing; the whole browser has no Close', async () => {
    act(() => root.render(createElement(BrowserPanel)))
    await vi.waitFor(() => expect(button('View')).toBeDefined())
    expect(button('Close the agent\'s browser')).toBeUndefined()
    act(() => button('View')!.click())
    await settle()
    await vi.waitFor(() => expect(tabButtons()).toHaveLength(2))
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
    expect(tabButtons().every((entry) => entry.getAttribute('aria-disabled') === 'true')).toBe(true)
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

describe('a thread\'s browser tabs while an operation is on its way, or the host changes', () => {
  const holdCalls = () => calls.filter((call) => call.method === 'browser.view.hold').map((call) => call.params.request as { op: string; holdId?: string })

  it.each(['the offer changed', 'the connection dropped and came back'] as const)('never takes a New answered after %s: its hold goes back once, and nothing is shown', async (change) => {
    await openView()
    let release!: () => void
    delay = new Promise((resolve) => { release = resolve })
    act(() => button('New tab on This computer')!.click())
    await vi.waitFor(() => expect(tabCalls()).toHaveLength(1))
    const watchId = calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
    view = { ...view, control: 'bot', holder: 'bot', tabOperations: [] }
    if (change === 'the offer changed') act(() => pushFrame!({ threadId: 'thread_a', watchId, tabOperations: [] }))
    else {
      act(() => pushFrame!({ threadId: 'thread_a', watchId, stalled: 'offline' }))
      act(() => pushFrame!({ threadId: 'thread_a', watchId, live: true, tabOperations: [] }))
    }
    await act(async () => { release() })
    await settle()
    expect(useThreadBrowserStore.getState().holds.thread_a).toBeUndefined()
    expect(holdCalls()).toEqual([{ op: 'release', holdId: 'hold_new' }])
    expect(button('New tab on This computer')).toBeUndefined()
  })

  it('keeps the newer hold when an old answer brings one back', async () => {
    await openView()
    let release!: () => void
    delay = new Promise((resolve) => { release = resolve })
    act(() => button('New tab on This computer')!.click())
    await vi.waitFor(() => expect(tabCalls()).toHaveLength(1))
    const watchId = calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
    act(() => pushFrame!({ threadId: 'thread_a', watchId, stalled: 'offline' }))
    act(() => pushFrame!({ threadId: 'thread_a', watchId, live: true }))
    delay = undefined
    await act(async () => { await useThreadBrowserStore.getState().takeOver('thread_a') })
    expect(useThreadBrowserStore.getState().holds.thread_a?.id).toBe('hold_1')
    await act(async () => { release() })
    await settle()
    expect(useThreadBrowserStore.getState().holds.thread_a?.id).toBe('hold_1')
    expect(holdCalls().filter((request) => request.op === 'release')).toEqual([{ op: 'release', holdId: 'hold_new' }])
  })

  it('sends what was pasted before a Show, and nothing pasted while it is on its way', async () => {
    await openView()
    await act(async () => { await useThreadBrowserStore.getState().takeOver('thread_a') })
    const paste = (text: string) => {
      const event = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } })
      host.querySelector('textarea.watched-browser-keys')!.dispatchEvent(event)
    }
    const pasted = () => calls.filter((call) => call.method === 'browser.view.send').flatMap((call) => call.params.inputs as Array<{ input: { text?: string } }>).map((entry) => entry.input.text)
    await act(async () => paste('before'))
    await vi.waitFor(() => expect(pasted()).toEqual(['before']))
    let release!: () => void
    delay = new Promise((resolve) => { release = resolve })
    act(() => tabButtons()[1]!.click())
    await vi.waitFor(() => expect(tabCalls()).toEqual([{ op: 'show', tabId: 'tab_2' }]))
    await act(async () => paste('during'))
    await settle()
    await act(async () => { release() })
    await settle()
    expect(pasted()).toEqual(['before'])
    // Once shown, input goes again, to the tab now shown.
    await act(async () => paste('after'))
    await vi.waitFor(() => expect(pasted()).toEqual(['before', 'after']))
  })

  it('a Show lost with the connection never keeps input waiting, and its late answer frees no later Show', async () => {
    await openView()
    await act(async () => { await useThreadBrowserStore.getState().takeOver('thread_a') })
    let releaseFirst!: () => void
    delay = new Promise((resolve) => { releaseFirst = resolve })
    act(() => tabButtons()[1]!.click())
    await vi.waitFor(() => expect(tabCalls()).toHaveLength(1))
    const watchId = calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
    act(() => pushFrame!({ threadId: 'thread_a', watchId, stalled: 'offline' }))
    // The hold went with the connection; take it again and Show again, held up too.
    await act(async () => { await useThreadBrowserStore.getState().takeOver('thread_a') })
    let releaseSecond!: () => void
    delay = new Promise((resolve) => { releaseSecond = resolve })
    const second = useThreadBrowserStore.getState().tab('thread_a', { op: 'show', tabId: 'tab_1' })
    await vi.waitFor(() => expect(tabCalls()).toHaveLength(2))
    await act(async () => { releaseFirst() })
    await settle()
    const typed = useThreadBrowserStore.getState().send('thread_a', { kind: 'type', text: 'x' })
    expect(await typed.done).toMatchObject({ status: 'refused', reason: 'page-changed' })
    await act(async () => { releaseSecond(); await second })
    const after = useThreadBrowserStore.getState().send('thread_a', { kind: 'type', text: 'y' })
    expect(await after.done).toMatchObject({ status: 'applied' })
  })

  it('shows no picture of the tab left behind, even with the same address, and ignores one that arrives late', async () => {
    view = { ...view, tabs: view.tabs!.map((entry) => ({ ...entry, url: 'https://example.test/same' })), tab: { url: 'https://example.test/same', title: 'Same' } }
    await openView()
    const watchId = calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
    const image = () => host.querySelector('.watched-browser-frame img')?.getAttribute('src') ?? ''
    act(() => pushFrame!({ threadId: 'thread_a', watchId, frame: { data: 'QUFB', mimeType: 'image/jpeg', width: 1, height: 1, at: 1, pageKey: 'page_1' } }))
    expect(image()).toContain('QUFB')
    act(() => tabButtons()[1]!.click())
    await vi.waitFor(() => expect(tabButtons()[1]!.getAttribute('aria-selected')).toBe('true'))
    expect(image()).not.toContain('QUFB')
    act(() => pushFrame!({ threadId: 'thread_a', watchId, frame: { data: 'QUFB', mimeType: 'image/jpeg', width: 1, height: 1, at: 2, pageKey: 'page_1' } }))
    expect(image()).not.toContain('QUFB')
    act(() => pushFrame!({ threadId: 'thread_a', watchId, frame: { data: 'QkJC', mimeType: 'image/jpeg', width: 1, height: 1, at: 3, pageKey: 'page_2' } }))
    expect(image()).toContain('QkJC')
  })
})

describe('a pilot host with no page open', () => {
  it('offers Open tab at startup and after the last page closed, and opens nothing by itself', async () => {
    view = { open: false, control: 'bot', tabs: [], tabOperations: ['new'] }
    act(() => root.render(createElement(BrowserPanel)))
    await vi.waitFor(() => expect(button('Open tab')).toBeDefined())
    await settle()
    expect(tabCalls()).toEqual([])
    act(() => button('Open tab')!.click())
    await vi.waitFor(() => expect(tabCalls()).toEqual([expect.objectContaining({ op: 'new' })]))
    await vi.waitFor(() => expect(tabButtons()).toHaveLength(1))
    // The last page closes: the strip offers Open tab again.
    view = { ...view, tabOperations: ['new', 'close'] }
    await act(async () => { await useThreadBrowserStore.getState().load('thread_a', false) })
    act(() => button('Close Page tab_new')!.click())
    await vi.waitFor(() => expect(tabButtons()).toHaveLength(0))
    view = { ...view, open: false }
    await act(async () => { await useThreadBrowserStore.getState().load('thread_a', false) })
    await vi.waitFor(() => expect(button('Open tab')).toBeDefined())
    expect(tabCalls()).toHaveLength(2)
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

  it('sends no size before it knows the host', async () => {
    act(() => root.render(createElement(Watcher, { size: true })))
    await vi.waitFor(() => expect(watchParams().length).toBeGreaterThan(0))
    expect(watchParams()[0]).not.toHaveProperty('page')
    await settle()
    // A pilot host: it stays passive.
    expect(watchParams().every((entry) => !('page' in entry))).toBe(true)
  })

  it('a cold watch of a legacy host sizes the page once that is known', async () => {
    const { tabOperations: _none, ...plain } = view
    view = plain
    act(() => root.render(createElement(Watcher, { size: true })))
    await vi.waitFor(() => expect(watchParams().some((entry) => 'page' in entry)).toBe(true))
    expect(watchParams()[0]).not.toHaveProperty('page')
    expect(watchParams().find((entry) => 'page' in entry)).toMatchObject({ page: { width: 800, height: 600, scale: 1 } })
  })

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

describe('tab switches that come back or never answer', () => {
  it('shows a fresh picture after going A to B and back to an unchanged A, and keeps same-tab navigation', async () => {
    const doc = (id: string, nav = 'doc') => ({ url: 'https://example.test/same', title: id, pageKey: JSON.stringify([id, 'https://example.test/same', `${nav}_${id}`]) })
    view = { ...view, tab: doc('tab_1'), tabs: ['tab_1', 'tab_2'].map((id) => ({ id, ...doc(id) })) }
    await openView()
    const watchId = calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
    const show = (tabId: string, data: string, at: number, nav?: string) => act(() => pushFrame!({ threadId: 'thread_a', watchId, tab: doc(tabId, nav), tabId, frame: { data, mimeType: 'image/jpeg', width: 1, height: 1, at, pageKey: doc(tabId, nav).pageKey } }))
    const image = () => host.querySelector('.watched-browser-frame img')?.getAttribute('src') ?? ''
    show('tab_1', 'QUFB', 1)
    expect(image()).toContain('QUFB')
    await act(async () => tabButtons()[1]!.click())
    // A late picture of A, before any of B: not shown, and A is not selected again.
    show('tab_1', 'TEFU', 2)
    expect(image()).not.toContain('TEFU')
    expect(tabButtons()[1]!.getAttribute('aria-selected')).toBe('true')
    show('tab_2', 'QkJC', 3)
    expect(image()).toContain('QkJC')
    await act(async () => tabButtons()[0]!.click())
    expect(tabButtons()[0]!.getAttribute('aria-selected')).toBe('true')
    show('tab_1', 'Q0ND', 4)
    expect(image()).toContain('Q0ND')
    // The same tab navigating: its new picture shows.
    show('tab_1', 'RERE', 5, 'next')
    expect(image()).toContain('RERE')
  })

  it('a Show that never answers frees the strip once the connection drops; real clicks work after it comes back, and nothing is sent again', async () => {
    await openView()
    let release!: () => void
    delay = new Promise((resolve) => { release = resolve })
    act(() => tabButtons()[1]!.click())
    await vi.waitFor(() => expect(tabCalls()).toHaveLength(1))
    expect(useThreadBrowserStore.getState().busy).toBe(true)
    const watchId = calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
    act(() => pushFrame!({ threadId: 'thread_a', watchId, stalled: 'offline' }))
    act(() => pushFrame!({ threadId: 'thread_a', watchId, live: true, tabOperations: ['show', 'new', 'close'] }))
    await settle()
    expect(useThreadBrowserStore.getState().busy).toBe(false)
    expect((button('New tab on This computer') as HTMLButtonElement).disabled).toBe(false)
    delay = undefined
    act(() => button('New tab on This computer')!.click())
    await vi.waitFor(() => expect(tabButtons()).toHaveLength(3))
    // The old Show answers at last: it undoes nothing, ends no wait, and is not sent again.
    const selected = () => tabButtons().find((entry) => entry.getAttribute('aria-selected') === 'true')!.textContent
    expect(selected()).toBe('Page tab_new')
    await act(async () => { release() })
    await settle()
    expect(selected()).toBe('Page tab_new')
    expect(tabCalls()).toEqual([{ op: 'show', tabId: 'tab_2' }, expect.objectContaining({ op: 'new' })])
    expect(useThreadBrowserStore.getState().busy).toBe(false)
  })

  it('an older Show answering after a newer one undoes nothing and does not end its wait', async () => {
    await openView()
    let releaseOld!: () => void
    delay = new Promise((resolve) => { releaseOld = resolve })
    const older = useThreadBrowserStore.getState().tab('thread_a', { op: 'show', tabId: 'tab_2' })
    await vi.waitFor(() => expect(tabCalls()).toHaveLength(1))
    let releaseNew!: () => void
    delay = new Promise((resolve) => { releaseNew = resolve })
    const newer = useThreadBrowserStore.getState().tab('thread_a', { op: 'show', tabId: 'tab_1' })
    await vi.waitFor(() => expect(tabCalls()).toHaveLength(2))
    // The fake host answers in order of its own state: the older answer says tab_1 now, as the host has it.
    await act(async () => { releaseOld(); await older })
    expect(useThreadBrowserStore.getState().busy).toBe(true)
    await act(async () => { releaseNew(); await newer })
    expect(useThreadBrowserStore.getState().busy).toBe(false)
    expect(useThreadBrowserStore.getState().views.thread_a?.tabId).toBe('tab_1')
  })
})

describe('a close that does not finish', () => {
  const answerCalls = () => tabCalls().filter((request) => (request as { answer?: unknown }).answer)

  it('asks Stay or Leave for a background tab, keeps the selection, sends the exact answer, and shows the page\'s question once', async () => {
    view = { ...view, closePrompt: { tabId: 'tab_2', reason: 'beforeunload', promptId: 'prompt_1' } }
    await openView()
    await vi.waitFor(() => expect(host.querySelector('.thread-browser-close-prompt')?.textContent).toContain('Page tab_2 asks before it closes'))
    expect(tabButtons()[0]!.getAttribute('aria-selected')).toBe('true')
    expect([...host.querySelectorAll('button')].filter((entry) => entry.textContent === 'Leave')).toHaveLength(1)
    expect([...host.querySelectorAll('button')].filter((entry) => entry.textContent === 'Stay')).toHaveLength(1)
    act(() => button('Stay')!.click())
    await vi.waitFor(() => expect(answerCalls()).toEqual([{ op: 'close', tabId: 'tab_2', answer: { promptId: 'prompt_1', leave: false } }]))
    expect(tabButtons()).toHaveLength(2)
    view = { ...view, closePrompt: { tabId: 'tab_2', reason: 'beforeunload', promptId: 'prompt_1' } }
    await act(async () => { await useThreadBrowserStore.getState().load('thread_a', false) })
    act(() => button('Leave')!.click())
    await vi.waitFor(() => expect(answerCalls()).toHaveLength(2))
    expect(answerCalls()[1]).toEqual({ op: 'close', tabId: 'tab_2', answer: { promptId: 'prompt_1', leave: true } })
  })

  it('shows the shown tab\'s leave question once, and leaves another tab\'s own dialog alone', async () => {
    view = { ...view, closePrompt: { tabId: 'tab_1', reason: 'beforeunload', promptId: 'prompt_1' }, dialog: { type: 'beforeunload', message: 'Leave site?' } }
    await openView()
    await vi.waitFor(() => expect(host.querySelector('.thread-browser-close-prompt')).not.toBeNull())
    expect([...host.querySelectorAll('button')].filter((entry) => entry.textContent === 'Leave')).toHaveLength(1)
    expect(host.querySelector('.watched-browser-dialog')).toBeNull()
    // The question is for tab_2 now; the shown tab's own dialog is its own and stays.
    const watchId = calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
    act(() => pushFrame!({ threadId: 'thread_a', watchId, closePrompt: { tabId: 'tab_2', reason: 'beforeunload', promptId: 'prompt_2' } }))
    await vi.waitFor(() => expect(host.querySelector('.watched-browser-dialog')).not.toBeNull())
  })

  it('takes Stay, Leave and Try again away once Close is not offered, the connection drops, or another window has the browser', async () => {
    view = { ...view, closePrompt: { tabId: 'tab_2', reason: 'beforeunload', promptId: 'prompt_1' } }
    await openView()
    await vi.waitFor(() => expect(button('Leave')).toBeDefined())
    const watchId = calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
    const push = (event: Partial<ThreadBrowserFrameEvent>) => act(() => pushFrame!({ threadId: 'thread_a', watchId, ...event }))
    view = { ...view, tabOperations: [] }
    push({ tabOperations: [] })
    await vi.waitFor(() => expect(button('Leave')).toBeUndefined())
    expect(button('Stay')).toBeUndefined()
    view = { ...view, tabOperations: ['show', 'new', 'close'] }
    push({ tabOperations: ['show', 'new', 'close'] })
    await vi.waitFor(() => expect(button('Leave')).toBeDefined())
    push({ stalled: 'offline' })
    await vi.waitFor(() => expect(button('Leave')).toBeUndefined())
    push({ live: true })
    await vi.waitFor(() => expect(button('Leave')).toBeDefined())
    push({ holder: 'another-view', control: 'owner' })
    await vi.waitFor(() => expect(button('Leave')).toBeUndefined())
    push({ closePrompt: { tabId: 'tab_2', reason: 'stalled' } })
    await vi.waitFor(() => expect(host.querySelector('.thread-browser-close-prompt')?.textContent).toContain('did not close'))
    expect(button('Try again')).toBeUndefined()
    expect(tabCalls()).toEqual([])
  })

  it('says honestly that a stalled or cancelled close did not close, and Try again sends a plain close', async () => {
    view = { ...view, closePrompt: { tabId: 'tab_2', reason: 'stalled' } }
    await openView()
    await vi.waitFor(() => expect(host.querySelector('.thread-browser-close-prompt')?.textContent).toContain('did not close'))
    expect(button('Stay')).toBeUndefined()
    expect(tabButtons()).toHaveLength(2)
    act(() => button('Try again')!.click())
    await vi.waitFor(() => expect(tabCalls()).toEqual([{ op: 'close', tabId: 'tab_2' }]))
    const watchId = calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
    refuseNextTab = undefined
    act(() => pushFrame!({ threadId: 'thread_a', watchId, closePrompt: { tabId: 'tab_1', reason: 'cancelled' } }))
    await vi.waitFor(() => expect(host.querySelector('.thread-browser-close-prompt')?.textContent).toBe('Page tab_1 did not close.Try again'))
    act(() => pushFrame!({ threadId: 'thread_a', watchId, closePrompt: null }))
    await vi.waitFor(() => expect(host.querySelector('.thread-browser-close-prompt')).toBeNull())
  })

  it('a leave question for another view shows no controls here', async () => {
    view = { ...view, closePrompt: { tabId: 'tab_2', reason: 'beforeunload' } }
    await openView()
    await vi.waitFor(() => expect(host.querySelector('.thread-browser-close-prompt')).not.toBeNull())
    expect(button('Stay')).toBeUndefined()
    expect(button('Leave')).toBeUndefined()
  })
})

describe('pictures and tab state around the person\'s quick switches', () => {
  const doc = (id: string, nav = 'doc') => ({ url: 'https://example.test/same', title: id, pageKey: JSON.stringify([id, 'https://example.test/same', `${nav}_${id}`]) })
  const picture = (id: string, nav = 'doc') => ({ data: id === 'tab_1' ? 'QUFB' : id === 'tab_2' ? 'QkJC' : 'Q0ND', mimeType: 'image/jpeg' as const, width: 1, height: 1, at: Date.now(), pageKey: doc(id, nav).pageKey })
  const watchId = () => calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
  const push = (event: Partial<ThreadBrowserFrameEvent>) => act(() => pushFrame!({ threadId: 'thread_a', watchId: watchId(), ...event }))
  const show = (id: string, nav?: string) => push({ tab: doc(id, nav), tabId: id, frame: picture(id, nav) })
  const pictureOnly = (id: string) => push({ frame: picture(id) })
  const select = (index: number) => act(async () => tabButtons()[index]!.click())
  const current = () => useThreadBrowserStore.getState().views.thread_a

  beforeEach(() => {
    view = { ...view, tab: doc('tab_1'), tabs: ['tab_1', 'tab_2'].map((id) => ({ id, ...doc(id) })) }
  })

  it('back to A before B sent a picture: A\'s next picture shows', async () => {
    await openView()
    show('tab_1')
    await select(1)
    await select(0)
    expect(tabCalls()).toHaveLength(2)
    expect(current()?.tabId).toBe('tab_1')
    show('tab_1')
    expect(current()?.frame?.data).toBe('QUFB')
  })

  it('back to A before B\'s delayed picture: neither B\'s tab nor its picture comes back', async () => {
    await openView()
    show('tab_1')
    await select(1)
    await select(0)
    show('tab_2')
    expect(current()?.tabId).toBe('tab_1')
    expect(current()?.frame?.data).not.toBe('QkJC')
    // The page-key-only kind too.
    pictureOnly('tab_2')
    expect(current()?.frame?.data).not.toBe('QkJC')
  })

  it('a picture-only frame of A after a quick B and back is A\'s', async () => {
    await openView()
    pictureOnly('tab_1')
    await select(1)
    await select(0)
    pictureOnly('tab_2')
    expect(current()?.frame?.data).not.toBe('QkJC')
    pictureOnly('tab_1')
    expect(current()?.frame?.data).toBe('QUFB')
  })

  it('a Show B answer that brings A\'s last picture shows none on B', async () => {
    await openView()
    show('tab_1')
    expect(current()?.frame?.data).toBe('QUFB')
    view = { ...view, tab: doc('tab_2'), frame: current()?.frame }
    await select(1)
    expect(current()?.tabId).toBe('tab_2')
    expect(current()?.frame?.data).not.toBe('QUFB')
    show('tab_2')
    expect(current()?.frame?.data).toBe('QkJC')
  })

  it('keeps navigation in the shown tab, and follows the host\'s own change of tab once the choice is reached', async () => {
    await openView()
    show('tab_1')
    show('tab_1', 'next')
    expect(current()?.frame?.pageKey).toBe(doc('tab_1', 'next').pageKey)
    await select(1)
    show('tab_2')
    // The agent moves the browser to tab_1 by itself: followed.
    show('tab_1')
    expect(current()?.tabId).toBe('tab_1')
    expect(current()?.frame?.data).toBe('QUFB')
  })

  it('forgets a choice whose tab closed, and what it knew once the connection drops', async () => {
    await openView()
    show('tab_1')
    await select(1)
    // tab_2 closes before any of it is pictured: the host's tab_1 shows again.
    push({ tabs: [{ id: 'tab_1', ...doc('tab_1') }] })
    show('tab_1')
    expect(current()?.tabId).toBe('tab_1')
    expect(current()?.frame?.data).toBe('QUFB')
    // A choice in place when the connection drops does not outlive it.
    push({ stalled: 'offline' })
    push({ live: true })
    show('tab_1')
    expect(current()?.frame?.data).toBe('QUFB')
  })
})

describe('a tab operation waiting for earlier input', () => {
  it('is not sent once the connection changed while the input drained, and frees the strip', async () => {
    await openView()
    await act(async () => { await useThreadBrowserStore.getState().takeOver('thread_a') })
    let operation!: Promise<void>
    act(() => {
      useThreadBrowserStore.getState().send('thread_a', { kind: 'type', text: 'first' })
      operation = useThreadBrowserStore.getState().tab('thread_a', { op: 'close', tabId: 'tab_2' })
    })
    expect(tabCalls()).toHaveLength(0)
    const watchId = calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
    act(() => pushFrame!({ threadId: 'thread_a', watchId, stalled: 'offline' }))
    act(() => pushFrame!({ threadId: 'thread_a', watchId, live: true }))
    await act(async () => { await operation })
    expect(tabCalls()).toHaveLength(0)
    expect(useThreadBrowserStore.getState().busy).toBe(false)
    expect(tabButtons()).toHaveLength(2)
  })

  it('is not sent once Close stopped being offered while the input drained', async () => {
    await openView()
    await act(async () => { await useThreadBrowserStore.getState().takeOver('thread_a') })
    let operation!: Promise<void>
    act(() => {
      useThreadBrowserStore.getState().send('thread_a', { kind: 'type', text: 'first' })
      operation = useThreadBrowserStore.getState().tab('thread_a', { op: 'close', tabId: 'tab_2' })
    })
    const watchId = calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
    view = { ...view, tabOperations: ['show'] }
    act(() => pushFrame!({ threadId: 'thread_a', watchId, tabOperations: ['show'] }))
    await act(async () => { await operation })
    expect(tabCalls()).toHaveLength(0)
    expect(useThreadBrowserStore.getState().busy).toBe(false)
  })
})

describe('the last tab closing, and opening again', () => {
  const watchId = () => calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
  const push = (event: Partial<ThreadBrowserFrameEvent>) => act(() => pushFrame!({ threadId: 'thread_a', watchId: watchId(), ...event }))
  const picture = (data: string) => ({ data, mimeType: 'image/jpeg' as const, width: 1, height: 1, at: Date.now() })
  const state = () => useThreadBrowserStore.getState()

  it('keeps no hold, picture or late event after the host says it closed, and New then holds the new page', async () => {
    view = { ...view, tabs: [tab('tab_1')] }
    await openView()
    await act(async () => { await state().takeOver('thread_a') })
    push({ frame: picture('T0xE'), tabId: 'tab_1' })
    expect(state().views.thread_a?.frame?.data).toBe('T0xE')
    // The fake host closes its last tab: closed, nothing listed, nobody holds it.
    const close = state().tab('thread_a', { op: 'close', tabId: 'tab_1' })
    view = { open: false, control: 'bot', holder: 'bot', tabs: [], tabOperations: ['show', 'new'] }
    await act(async () => { await close })
    expect(state().holds.thread_a).toBeUndefined()
    expect(state().views.thread_a?.open).toBe(false)
    expect(state().views.thread_a?.frame).toBeUndefined()
    // A picture still on its way from the closed page is not shown.
    push({ frame: picture('TEFURQ'), tabId: 'tab_1' })
    expect(state().views.thread_a?.frame).toBeUndefined()
    // New: the host adds Close back to what it offers while New is on its way; the new hold stays.
    let release!: () => void
    delay = new Promise((resolve) => { release = resolve })
    const reopen = state().tab('thread_a', { op: 'new' })
    await vi.waitFor(() => expect(tabCalls().at(-1)).toMatchObject({ op: 'new' }))
    push({ tabOperations: ['show', 'new', 'close'] })
    await act(async () => { release(); await reopen })
    expect(state().holds.thread_a?.id).toBe('hold_new')
    expect(state().views.thread_a).toMatchObject({ open: true, tabId: 'tab_new' })
    expect(calls.filter((call) => call.method === 'browser.view.hold' && (call.params.request as { op: string }).op === 'release')).toEqual([])
    push({ frame: picture('TkVX'), tabId: 'tab_new' })
    expect(state().views.thread_a?.frame?.data).toBe('TkVX')
  })

  it('the last tab\'s Close answered after the stream already said it stopped: closed, no hold, no picture, no refresh needed', async () => {
    view = { ...view, tabs: [tab('tab_1')] }
    await openView()
    await act(async () => { await state().takeOver('thread_a') })
    push({ frame: picture('T0xE'), tabId: 'tab_1' })
    let release!: () => void
    delay = new Promise((resolve) => { release = resolve })
    const close = state().tab('thread_a', { op: 'close', tabId: 'tab_1' })
    await vi.waitFor(() => expect(tabCalls()).toHaveLength(1))
    view = { open: false, control: 'bot', holder: 'bot', tabs: [], tabOperations: ['show', 'new'] }
    push({ tabs: [], tabOperations: ['show', 'new'] })
    push({ stalled: 'The browser closed.', tabOperations: ['show', 'new'] })
    const reads = calls.filter((call) => call.method === 'browser.view.get').length
    await act(async () => { release(); await close })
    await vi.waitFor(() => expect(state().views.thread_a?.open).toBe(false))
    expect(state().holds.thread_a).toBeUndefined()
    expect(state().views.thread_a?.frame).toBeUndefined()
    // The current state was read once, not left to a later refresh.
    expect(calls.filter((call) => call.method === 'browser.view.get').length).toBe(reads + 1)
  })

  for (const stallFirst of [true, false])
    for (const liveFirst of [true, false])
      it(`closes and reopens with its hold whatever the order: closed stall ${stallFirst ? 'before' : 'after'} the Close answer, pictures back ${liveFirst ? 'before' : 'after'} the New answer`, async () => {
        view = { ...view, tabs: [tab('tab_1')] }
        await openView()
        await act(async () => { await state().takeOver('thread_a') })
        let release!: () => void
        delay = new Promise((resolve) => { release = resolve })
        // The fake host answers the Close with the browser closed, whenever that answer arrives.
        view = { open: false, control: 'bot', holder: 'bot', tabs: [tab('tab_1')], tabOperations: ['show', 'new'] }
        const close = state().tab('thread_a', { op: 'close', tabId: 'tab_1' })
        await vi.waitFor(() => expect(tabCalls()).toHaveLength(1))
        view = { open: false, control: 'bot', holder: 'bot', tabs: [], tabOperations: ['show', 'new'] }
        const closedStall = () => { push({ tabs: [], tabOperations: ['show', 'new'] }); push({ stalled: 'The browser closed.', tabOperations: ['show', 'new'] }) }
        if (stallFirst) closedStall()
        await act(async () => { release(); await close })
        if (!stallFirst) closedStall()
        await vi.waitFor(() => expect(state().views.thread_a?.open).toBe(false))
        expect(state().holds.thread_a).toBeUndefined()
        delay = new Promise((resolve) => { release = resolve })
        const reopen = state().tab('thread_a', { op: 'new' })
        await vi.waitFor(() => expect(tabCalls().at(-1)).toMatchObject({ op: 'new' }))
        const back = () => { push({ tabs: [tab('tab_new')], tabOperations: ['show', 'new', 'close'] }); push({ live: true, tabOperations: ['show', 'new', 'close'] }) }
        if (liveFirst) back()
        await act(async () => { release(); await reopen })
        if (!liveFirst) back()
        await settle()
        expect(state().holds.thread_a?.id).toBe('hold_new')
        expect(state().views.thread_a).toMatchObject({ open: true, tabId: 'tab_new' })
        expect(calls.filter((call) => call.method === 'browser.view.hold' && (call.params.request as { op: string }).op === 'release')).toEqual([])
      })

  it('a real disconnect while New is on its way still voids it, whenever the pictures come back', async () => {
    await openView()
    let release!: () => void
    delay = new Promise((resolve) => { release = resolve })
    const reopen = state().tab('thread_a', { op: 'new' })
    await vi.waitFor(() => expect(tabCalls()).toHaveLength(1))
    push({ stalled: 'offline' })
    push({ live: true, tabOperations: ['show', 'new', 'close'] })
    await act(async () => { release(); await reopen })
    expect(state().holds.thread_a).toBeUndefined()
    expect(calls.filter((call) => call.method === 'browser.view.hold').map((call) => call.params.request)).toEqual([{ op: 'release', holdId: 'hold_new' }])
  })

  it('a New overtaking an old Close answer is not undone by it', async () => {
    view = { ...view, tabs: [tab('tab_1')] }
    await openView()
    let releaseClose!: () => void
    delay = new Promise((resolve) => { releaseClose = resolve })
    const close = state().tab('thread_a', { op: 'close', tabId: 'tab_1' })
    await vi.waitFor(() => expect(tabCalls()).toHaveLength(1))
    view = { open: false, control: 'bot', holder: 'bot', tabs: [], tabOperations: ['show', 'new'] }
    push({ stalled: 'The browser closed.', tabOperations: ['show', 'new'] })
    delay = undefined
    await act(async () => { await state().tab('thread_a', { op: 'new' }) })
    expect(state().holds.thread_a?.id).toBe('hold_new')
    const reads = calls.filter((call) => call.method === 'browser.view.get').length
    await act(async () => { releaseClose(); await close })
    await settle()
    expect(state().views.thread_a).toMatchObject({ open: true, tabId: 'tab_new' })
    expect(state().holds.thread_a?.id).toBe('hold_new')
    expect(calls.filter((call) => call.method === 'browser.view.get').length).toBe(reads)
  })

  it('a New sent while the closed browser\'s pictures stop (as it closed) keeps its hold; a lost connection still drops it', async () => {
    view = { ...view, tabs: [tab('tab_1')] }
    await openView()
    const close = state().tab('thread_a', { op: 'close', tabId: 'tab_1' })
    view = { open: false, control: 'bot', holder: 'bot', tabs: [], tabOperations: ['show', 'new'] }
    await act(async () => { await close })
    let release!: () => void
    delay = new Promise((resolve) => { release = resolve })
    const reopen = state().tab('thread_a', { op: 'new' })
    await vi.waitFor(() => expect(tabCalls().at(-1)).toMatchObject({ op: 'new' }))
    push({ stalled: 'The browser closed.', tabOperations: ['show', 'new'] })
    push({ live: true, tabOperations: ['show', 'new', 'close'] })
    await act(async () => { release(); await reopen })
    expect(state().holds.thread_a?.id).toBe('hold_new')
    // Open again: a real loss of the connection while a New is out still voids it.
    delay = new Promise((resolve) => { release = resolve })
    const again = state().tab('thread_a', { op: 'new' })
    await vi.waitFor(() => expect(tabCalls().filter((request) => request.op === 'new')).toHaveLength(2))
    push({ stalled: 'offline' })
    await act(async () => { release(); await again })
    expect(calls.filter((call) => call.method === 'browser.view.hold' && (call.params.request as { op: string }).op === 'release')).toHaveLength(1)
  })

  it('still drops a New whose operation was taken away while it was on its way, even if given back before the answer', async () => {
    await openView()
    let release!: () => void
    delay = new Promise((resolve) => { release = resolve })
    const reopen = state().tab('thread_a', { op: 'new' })
    await vi.waitFor(() => expect(tabCalls()).toHaveLength(1))
    push({ tabOperations: ['show', 'close'] })
    push({ tabOperations: ['show', 'new', 'close'] })
    await act(async () => { release(); await reopen })
    expect(state().holds.thread_a).toBeUndefined()
    expect(calls.filter((call) => call.method === 'browser.view.hold').map((call) => call.params.request)).toEqual([{ op: 'release', holdId: 'hold_new' }])
  })

  it('a host that offers no tab operations keeps its last picture when it closes, as before', async () => {
    const { tabOperations: _none, ...plain } = view
    view = plain
    await openView()
    push({ frame: picture('T0xE') })
    view = { open: false, control: 'bot' }
    await act(async () => { await state().load('thread_a', false) })
    expect(state().views.thread_a?.frame?.data).toBe('T0xE')
  })
})

describe('a read answered after a newer state', () => {
  const state = () => useThreadBrowserStore.getState()

  it.each(['show', 'new', 'close', 'refresh'] as const)('keeps what %s decided when an older read answers after it', async (kind) => {
    await openView()
    if (kind === 'new') {
      view = { open: false, control: 'bot', holder: 'bot', tabs: [], tabOperations: ['show', 'new'] }
      await act(async () => { await state().load('thread_a', false) })
    }
    let finish!: () => void
    blockNextRead = new Promise<void>((resolve) => { finish = resolve })
    const stale = state().load('thread_a', false)
    if (kind === 'refresh') {
      view = { ...view, tabId: 'tab_2' }
      await act(async () => { await state().load('thread_a', false) })
    } else await act(async () => { await state().tab('thread_a', kind === 'show' ? { op: 'show', tabId: 'tab_2' } : kind === 'new' ? { op: 'new' } : { op: 'close', tabId: 'tab_1' }) })
    const next = kind === 'new' ? 'tab_new' : 'tab_2'
    expect(state().views.thread_a?.tabId).toBe(next)
    await act(async () => { finish(); await stale })
    await settle()
    expect(state().views.thread_a?.tabId).toBe(next)
    if (kind === 'new') expect(state().holds.thread_a?.id).toBe('hold_new')
    if (kind === 'close') expect(state().views.thread_a?.tabs?.map((entry) => entry.id)).toEqual(['tab_2'])
  })

  it.each(['a read', 'a watch renewal'] as const)('keeps a tab the stream listed after %s was sent, when it answers with the older list', async (kind) => {
    // The pilot numbers each list (`tabRevision`): the answer's list read before the page opened is number 1.
    view = { ...view, tabRevision: 1 }
    await openView()
    await settle()
    const watchId = calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
    let finish!: () => void
    const gate = new Promise<void>((resolve) => { finish = resolve })
    let stale: Promise<unknown>
    if (kind === 'a read') {
      blockNextRead = gate
      stale = state().load('thread_a', false)
    } else {
      blockNextWatch = gate
      // The watch is renewed every few seconds while it runs: its answer is held back.
      const renewed = calls.filter((call) => call.method === 'browser.view.watch').length
      await vi.waitFor(() => expect(calls.filter((call) => call.method === 'browser.view.watch').length).toBeGreaterThan(renewed), { timeout: 8000 })
      stale = Promise.resolve()
    }
    // An agent opens a page meanwhile: the stream lists it once (the host does not say an unchanged list again).
    view = { ...view, tabs: [tab('tab_1'), tab('tab_2'), tab('tab_3')], tabRevision: 2 }
    act(() => pushFrame!({ threadId: 'thread_a', watchId: (calls.filter((call) => call.method === 'browser.view.watch').at(-1)!.params.watchId as string), tabs: [tab('tab_1'), tab('tab_2'), tab('tab_3')], tabRevision: 2, tabOperations: ['show', 'new', 'close'] }))
    await settle()
    expect(state().views.thread_a?.tabs?.map((entry) => entry.id)).toEqual(['tab_1', 'tab_2', 'tab_3'])
    // The older answer (its list read before the page opened) lands now.
    view = { ...view, tabs: [tab('tab_1'), tab('tab_2')], tabRevision: 1 }
    await act(async () => { finish(); await stale })
    await settle()
    await settle()
    expect(state().views.thread_a?.tabs?.map((entry) => entry.id)).toEqual(['tab_1', 'tab_2', 'tab_3'])
    expect(state().views.thread_a?.tabRevision).toBe(2)
    expect(tabButtons().map((entry) => entry.textContent)).toEqual(expect.arrayContaining([expect.stringContaining('Page tab_3')]))
  }, 15_000)

  it('takes a read answered before the next decision, and a newer read after it (controls)', async () => {
    await openView()
    view = { ...view, tabId: 'tab_2' }
    await act(async () => { await state().load('thread_a', false) })
    expect(state().views.thread_a?.tabId).toBe('tab_2')
    await act(async () => { await state().tab('thread_a', { op: 'show', tabId: 'tab_1' }) })
    view = { ...view, tabId: 'tab_2' }
    await act(async () => { await state().load('thread_a', false) })
    expect(state().views.thread_a?.tabId).toBe('tab_2')
  })

  function Watch() {
    const ref = useRef(null)
    useThreadBrowserWatch('thread_a', ref, { width: 800, fps: 15 })
    return createElement('div', { ref })
  }

  it.each(['answered before New', 'answered after New', 'answered after a disconnect'] as const)('a watch %s never undoes New nor makes a lost connection live', async (kind) => {
    let release!: () => void
    blockNextWatch = new Promise<void>((resolve) => { release = resolve })
    await act(async () => { await state().load('thread_a', false) })
    await act(async () => { root.render(createElement(Watch)) })
    expect(calls.filter((call) => call.method === 'browser.view.watch')).toHaveLength(1)
    if (kind === 'answered before New') await act(async () => { release() })
    await act(async () => { await state().tab('thread_a', { op: 'new' }) })
    expect(state().holds.thread_a?.id).toBe('hold_new')
    if (kind === 'answered after a disconnect') {
      const watchId = calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
      act(() => pushFrame!({ threadId: 'thread_a', watchId, stalled: 'offline' }))
      expect(state().streams.thread_a?.live).toBe(false)
    }
    if (kind !== 'answered before New') await act(async () => { release() })
    await settle()
    expect(state().views.thread_a?.tabId).toBe('tab_new')
    if (kind === 'answered after a disconnect') {
      expect(state().streams.thread_a?.live).toBe(false)
      expect(state().holds.thread_a).toBeUndefined()
    } else expect(state().holds.thread_a?.id).toBe('hold_new')
  })

  it('a watch renewed after a disconnect makes it live again, and renewals go on', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      await act(async () => { await state().load('thread_a', false) })
      await act(async () => { root.render(createElement(Watch)) })
      await vi.waitFor(() => expect(state().streams.thread_a?.live).toBe(true))
      const watchId = calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
      act(() => pushFrame!({ threadId: 'thread_a', watchId, stalled: 'offline' }))
      expect(state().streams.thread_a?.live).toBe(false)
      const before = calls.filter((call) => call.method === 'browser.view.watch').length
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(calls.filter((call) => call.method === 'browser.view.watch').length).toBeGreaterThan(before)
      await vi.waitFor(() => expect(state().streams.thread_a?.live).toBe(true))
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Show while the stream and the answer cross', () => {
  const state = () => useThreadBrowserStore.getState()
  const B = 'tab_2'
  const url = 'https://example.test/tab_2'
  // As the host sends them: the new tab named with a placeholder page key, then its document's key and picture unnamed.
  const placeholder = { url, title: 'Page tab_2', pageKey: JSON.stringify([B, url, null]) }
  const loaded = { url, title: 'Page tab_2', pageKey: JSON.stringify([B, url, 'document-B']) }
  const offer = ['show', 'new', 'close'] as const
  const watchId = () => calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
  const push = (event: Partial<ThreadBrowserFrameEvent>) => act(() => pushFrame!({ threadId: 'thread_a', watchId: watchId(), ...event }))
  const picture = (data: string, pageKey: string) => ({ data, mimeType: 'image/jpeg' as const, width: 1, height: 1, at: Date.now(), pageKey })
  const alert = () => host.querySelector('[role=alertdialog]')

  it.each(['before', 'after'] as const)('takes B\'s first picture when the stream names B %s the Show answer', async (order) => {
    await openView()
    view = { ...view, tab: placeholder }
    if (order === 'before') push({ tabId: B, tab: placeholder, tabOperations: [...offer] })
    await act(async () => { await state().tab('thread_a', { op: 'show', tabId: B }) })
    if (order === 'after') push({ tabId: B, tab: placeholder, tabOperations: [...offer] })
    push({ tab: loaded, tabOperations: [...offer] })
    push({ frame: picture('QkJC', loaded.pageKey) })
    expect(state().views.thread_a?.tabId).toBe(B)
    expect(state().views.thread_a?.frame?.data).toBe('QkJC')
    expect(state().views.thread_a?.tab?.pageKey).toBe(loaded.pageKey)
  })

  it.each(['before', 'after'] as const)('never shows A\'s alert over B, when it arrives %s the Show answer', async (order) => {
    await openView()
    if (order === 'before') {
      push({ dialog: { type: 'alert', message: 'A only' }, tabOperations: [...offer] })
      expect(alert()?.textContent).toContain('A only')
    }
    view = { ...view, tab: placeholder }
    await act(async () => { await state().tab('thread_a', { op: 'show', tabId: B }) })
    if (order === 'after') push({ dialog: { type: 'alert', message: 'A only' }, tabOperations: [...offer] })
    expect(alert()).toBeNull()
    push({ tabId: B, tab: placeholder, tabOperations: [...offer] })
    push({ frame: picture('QkJC', loaded.pageKey) })
    expect(state().views.thread_a?.frame?.data).toBe('QkJC')
    expect(alert()).toBeNull()
    expect(state().views.thread_a?.dialog).toBeUndefined()
  })

  it('never shows A\'s file request over B, and takes B\'s own once the stream is on B', async () => {
    await openView()
    await act(async () => { await state().takeOver('thread_a') })
    await act(async () => { await state().tab('thread_a', { op: 'show', tabId: B }) })
    push({ chooser: { multiple: false, site: 'a.example' }, tabOperations: [...offer] })
    expect(state().views.thread_a?.chooser).toBeUndefined()
    push({ tabId: B, tab: placeholder, tabOperations: [...offer] })
    push({ chooser: { multiple: true, site: 'b.example' }, tabOperations: [...offer] })
    expect(state().views.thread_a?.chooser).toEqual({ multiple: true, site: 'b.example' })
  })

  it('keeps a prompt of the shown tab, and drops the last tab\'s when the host moves to another (controls)', async () => {
    await openView()
    push({ tabId: 'tab_1', tabOperations: [...offer] })
    push({ dialog: { type: 'confirm', message: 'Still A' }, tabOperations: [...offer] })
    expect(state().views.thread_a?.dialog?.message).toBe('Still A')
    // The agent moves the browser to B by itself: A's dialog goes with A.
    push({ tabId: B, tab: placeholder, tabOperations: [...offer] })
    expect(state().views.thread_a?.tabId).toBe(B)
    expect(state().views.thread_a?.dialog).toBeUndefined()
    push({ dialog: { type: 'alert', message: 'B asks' }, tabOperations: [...offer] })
    expect(state().views.thread_a?.dialog?.message).toBe('B asks')
  })

  it('a lost hold still ends at once while the Show is unconfirmed', async () => {
    await openView()
    await act(async () => { await state().takeOver('thread_a') })
    await act(async () => { await state().tab('thread_a', { op: 'show', tabId: B }) })
    push({ holdEnded: 'expired', holder: 'bot', control: 'bot' })
    expect(state().holds.thread_a).toBeUndefined()
  })
})

describe('an answer that arrives after the stream already showed the new page', () => {
  const state = () => useThreadBrowserStore.getState()
  const B = 'tab_2'
  const url = 'https://example.test/tab_2'
  const placeholder = { url, title: 'Page tab_2', pageKey: JSON.stringify([B, url, null]) }
  const loaded = { url, title: 'B loaded', pageKey: JSON.stringify([B, url, 'document-B']) }
  const offer = ['show', 'new', 'close'] as const
  const watchId = () => calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
  const push = (event: Partial<ThreadBrowserFrameEvent>) => act(() => pushFrame!({ threadId: 'thread_a', watchId: watchId(), ...event }))
  const picture = { data: 'QkJC', mimeType: 'image/jpeg' as const, width: 1, height: 1, at: Date.now(), pageKey: loaded.pageKey }
  const streamB = () => {
    push({ tabId: B, tab: placeholder, tabOperations: [...offer] })
    push({ tab: loaded, tabOperations: [...offer] })
    push({ frame: picture })
    push({ dialog: { type: 'alert', message: 'B only' }, tabOperations: [...offer] })
  }
  const image = () => host.querySelector('.watched-browser-frame img')?.getAttribute('src') ?? ''

  it.each(['immediate', 'delayed'] as const)('a %s Show answer keeps B\'s document, picture and alert', async (order) => {
    await openView()
    view = { ...view, tab: placeholder }
    let release!: () => void
    delay = new Promise<void>((resolve) => { release = resolve })
    const pending = state().tab('thread_a', { op: 'show', tabId: B })
    await vi.waitFor(() => expect(tabCalls()).toContainEqual({ op: 'show', tabId: B }))
    if (order === 'immediate') await act(async () => { release(); await pending })
    streamB()
    if (order === 'delayed') await act(async () => { release(); await pending })
    await settle()
    expect(state().views.thread_a).toMatchObject({ tabId: B, tab: loaded, dialog: { message: 'B only' } })
    expect(image()).toContain('QkJC')
    expect(host.querySelector('[role=alertdialog]')?.textContent).toContain('B only')
    // What follows on B still applies, and the answer's browser-wide news (tabs, offer) was taken.
    push({ dialog: null })
    expect(state().views.thread_a?.dialog).toBeUndefined()
    expect(state().views.thread_a?.tabs?.map((entry) => entry.id)).toEqual(['tab_1', 'tab_2'])
  })

  it('a read sent before the stream showed B\'s page does not erase it', async () => {
    await openView()
    view = { ...view, tabId: B, tab: placeholder }
    let finish!: () => void
    blockNextRead = new Promise<void>((resolve) => { finish = resolve })
    const stale = state().load('thread_a', false)
    streamB()
    await act(async () => { finish(); await stale })
    expect(state().views.thread_a).toMatchObject({ tabId: B, tab: loaded, dialog: { message: 'B only' } })
    expect(state().views.thread_a?.frame?.data).toBe('QkJC')
  })

  it('a quick A, B and back to A answered late keeps no B page over A (control)', async () => {
    await openView()
    push({ tabId: 'tab_1', tabOperations: [...offer] })
    await act(async () => { await state().tab('thread_a', { op: 'show', tabId: B }) })
    let release!: () => void
    delay = new Promise<void>((resolve) => { release = resolve })
    const back = state().tab('thread_a', { op: 'show', tabId: 'tab_1' })
    await vi.waitFor(() => expect(tabCalls()).toHaveLength(2))
    // The stream catches up with the first Show only: B's page.
    streamB()
    await act(async () => { release(); await back })
    expect(state().views.thread_a?.tabId).toBe('tab_1')
    expect(state().views.thread_a?.dialog).toBeUndefined()
    expect(state().views.thread_a?.frame?.data).not.toBe('QkJC')
  })
})

describe('the last tab closing in another view, and a page opening there', () => {
  const state = () => useThreadBrowserStore.getState()
  const offer = ['show', 'new'] as const
  const watchId = () => calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
  const push = (event: Partial<ThreadBrowserFrameEvent>) => act(() => pushFrame!({ threadId: 'thread_a', watchId: watchId(), ...event }))
  const picture = (data: string) => ({ data, mimeType: 'image/jpeg' as const, width: 1, height: 1, at: Date.now() })
  const image = () => host.querySelector('.watched-browser-frame img')?.getAttribute('src') ?? ''

  it('shows it closed at once on the stream\'s empty list: no page, hold or controls, and Open tab works', async () => {
    view = { ...view, tabs: [tab('tab_1')] }
    await openView()
    await act(async () => { await state().takeOver('thread_a') })
    push({ frame: picture('T0xE'), tabId: 'tab_1', dialog: { type: 'alert', message: 'A page' } })
    expect(image()).toContain('T0xE')
    view = { open: false, control: 'bot', holder: 'bot', tabs: [], tabOperations: [...offer] }
    push({ tabs: [], tabOperations: [...offer] })
    await settle()
    expect(state().views.thread_a).toMatchObject({ open: false, tabs: [] })
    expect(state().views.thread_a?.frame).toBeUndefined()
    expect(state().views.thread_a?.tabId).toBeUndefined()
    expect(state().views.thread_a?.dialog).toBeUndefined()
    expect(state().holds.thread_a).toBeUndefined()
    expect(image()).toBe('')
    expect(button('Back')?.hasAttribute('disabled') ?? true).toBe(true)
    expect(tabCalls()).toEqual([])
    // Late news of the closed page shows nothing.
    push({ frame: picture('TGF0ZQ'), tabId: 'tab_1' })
    expect(state().views.thread_a?.frame).toBeUndefined()
    act(() => button('Open tab')!.click())
    await vi.waitFor(() => expect(tabCalls()).toEqual([expect.objectContaining({ op: 'new' })]))
    await vi.waitFor(() => expect(state().holds.thread_a?.id).toBe('hold_new'))
  })

  it('shows a page another view opened, at once and passively', async () => {
    view = { ...view, tabs: [tab('tab_1')] }
    await openView()
    view = { open: false, control: 'bot', holder: 'bot', tabs: [], tabOperations: [...offer] }
    push({ tabs: [], tabOperations: [...offer] })
    view = { open: true, control: 'bot', holder: 'another-view', tabs: [tab('tab_x')], tabId: 'tab_x', tabOperations: [...offer] }
    push({ tabs: [tab('tab_x')], tabOperations: [...offer], holder: 'another-view', control: 'owner' })
    push({ tabId: 'tab_x', tab: { url: 'https://example.test/tab_x', title: 'X' } })
    push({ frame: picture('WFhY') })
    expect(state().views.thread_a).toMatchObject({ open: true, tabId: 'tab_x' })
    expect(image()).toContain('WFhY')
    expect(state().holds.thread_a).toBeUndefined()
    expect(calls.filter((call) => call.method === 'browser.view.hold')).toEqual([])
  })

  it('a stale list of the closed tabs does not open it again', async () => {
    view = { ...view, tabs: [tab('tab_1')], tabRevision: 4 }
    await openView()
    push({ tabs: [], tabRevision: 5, tabOperations: [...offer] })
    // A list from before the close (number 4) comes late.
    push({ tabs: [tab('tab_1')], tabRevision: 4, tabOperations: [...offer] })
    expect(state().views.thread_a?.open).toBe(false)
  })

  it('an empty list from before the person\'s New does not undo it', async () => {
    view = { ...view, tabs: [tab('tab_1')], tabRevision: 7 }
    await openView()
    // The New answer lists the new page (number 9); the stream's empty list from before it (number 8) comes after.
    view = { ...view, tabRevision: 9 }
    await act(async () => { await state().tab('thread_a', { op: 'new' }) })
    expect(state().holds.thread_a?.id).toBe('hold_new')
    push({ tabs: [], tabRevision: 8, tabOperations: [...offer] })
    push({ frame: picture('T0xE'), tabId: 'tab_1' })
    expect(state().views.thread_a).toMatchObject({ open: true, tabId: 'tab_new' })
    expect(state().views.thread_a?.tabs?.map((entry) => entry.id)).toContain('tab_new')
    expect(state().holds.thread_a?.id).toBe('hold_new')
  })

  it('a stall alone, or a host that offers no tab operations, closes nothing (controls)', async () => {
    view = { ...view, tabs: [tab('tab_1')] }
    await openView()
    push({ frame: picture('T0xE'), tabId: 'tab_1' })
    push({ stalled: 'offline' })
    expect(state().views.thread_a?.open).toBe(true)
    expect(state().views.thread_a?.frame?.data).toBe('T0xE')
  })

  it('a host that offers no tab operations keeps its page on an empty list', async () => {
    const { tabOperations: _none, ...plain } = view
    view = plain
    await openView()
    push({ frame: picture('T0xE') })
    push({ tabs: [] })
    expect(state().views.thread_a?.open).toBe(true)
    expect(state().views.thread_a?.frame?.data).toBe('T0xE')
  })
})

describe('lists numbered by the pilot (tabRevision)', () => {
  const state = () => useThreadBrowserStore.getState()
  const watchId = () => calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
  const push = (event: Partial<ThreadBrowserFrameEvent>) => act(() => pushFrame!({ threadId: 'thread_a', watchId: watchId(), ...event }))
  const offer = ['show', 'new', 'close'] as const

  it('takes a newer or equal list from an update or an answer, and never an older one', async () => {
    view = { ...view, tabs: [tab('tab_1'), tab('tab_2')], tabRevision: 3 }
    await openView()
    push({ tabs: [tab('tab_1'), tab('tab_2'), tab('tab_3')], tabRevision: 4, tabOperations: [...offer] })
    expect(state().views.thread_a).toMatchObject({ tabRevision: 4 })
    push({ tabs: [tab('tab_1')], tabRevision: 2, tabOperations: [...offer] })
    expect(state().views.thread_a?.tabs?.map((entry) => entry.id)).toEqual(['tab_1', 'tab_2', 'tab_3'])
    // An answer with an older list keeps the newer one; its other news (the shown tab) is taken.
    view = { ...view, tabs: [tab('tab_1'), tab('tab_2')], tabRevision: 3, tabId: 'tab_2' }
    await act(async () => { await state().load('thread_a', false) })
    expect(state().views.thread_a).toMatchObject({ tabId: 'tab_2', tabRevision: 4 })
    expect(state().views.thread_a?.tabs).toHaveLength(3)
    view = { ...view, tabs: [tab('tab_2')], tabRevision: 6 }
    await act(async () => { await state().load('thread_a', false) })
    expect(state().views.thread_a).toMatchObject({ tabRevision: 6, tabs: [{ id: 'tab_2' }] })
  })

  it('an older empty list never closes the browser; a newer one does', async () => {
    view = { ...view, tabs: [tab('tab_1')], tabRevision: 10 }
    await openView()
    push({ tabs: [], tabRevision: 9, tabOperations: [...offer] })
    expect(state().views.thread_a?.open).toBe(true)
    push({ tabs: [], tabRevision: 11, tabOperations: [...offer] })
    expect(state().views.thread_a?.open).toBe(false)
  })

  it('a host that numbers no list (pilot off, an older host) keeps taking each list as it comes', async () => {
    const { tabOperations: _none, ...plain } = view
    view = { ...plain, tabs: [tab('tab_1'), tab('tab_2')] }
    await openView()
    push({ tabs: [tab('tab_1')] })
    expect(state().views.thread_a?.tabs).toEqual([tab('tab_1')])
    expect(state().views.thread_a?.tabRevision).toBeUndefined()
  })
})
