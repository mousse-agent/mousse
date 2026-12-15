// @vitest-environment jsdom
/**
 * An agent's ask that the host tells for the page it follows now, before the stream names that page (one update with
 * `hostAsks`, `ask: { tabId }` and `asks`, no `tabId`): it is kept for its own page, said and offered for Resume once that
 * page is shown, and counted as one more elsewhere until then. Only a close of the last page or `ask: null` clears it.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserPanel } from '../../src/renderer/components/BrowserPanel'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { setThreadBrowserTransport, useThreadBrowserStore } from '../../src/renderer/stores/threadBrowserStore'
import { setBotBrowserTransport, useBotBrowser, useBotBrowserStore } from '../../src/renderer/stores/botBrowserStore'
import type { ThreadBrowserFrameEvent, ThreadBrowserView } from '../../src/shared/browser/threadView'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

let root: Root
let host: HTMLElement
let view: ThreadBrowserView
let calls: Array<{ method: string; params: Record<string, unknown> }>
let pushFrame: ((event: ThreadBrowserFrameEvent) => void) | undefined
/** The next Resume: held until released, or refused. */
let resumeGate: Promise<void> | undefined
let refuseResume: { code: string; message: string } | undefined
let takes = 0
const threadInitial = useThreadBrowserStore.getInitialState()
const botInitial = useBotBrowserStore.getInitialState()
const tab = (id: string) => ({ id, url: `https://example.test/${id}`, title: `Page ${id}` })
const REASON = 'Check the form'
const ASKS = [{ requestId: 'ask_2', tabId: 'tab_2', reason: REASON }, { requestId: 'ask_1', tabId: 'tab_1', reason: REASON }]

beforeEach(() => {
  view = { open: true, control: 'bot', tabId: 'tab_1', tab: { url: 'https://example.test/tab_1', title: 'Page tab_1' }, tabs: [tab('tab_1'), tab('tab_2')], tabOperations: ['show', 'new', 'close'], hostAsks: ASKS, ask: { tabId: 'tab_1', requestId: 'ask_1' }, asks: REASON }
  calls = []
  pushFrame = undefined
  resumeGate = undefined
  refuseResume = undefined
  takes = 0
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request: vi.fn(async () => ({ allowed: true, pending: [] })) },
    inAppBrowser: { registerTab: vi.fn(async () => ({ uiTabId: 'ui' })), onState: () => () => {} },
    browser: { onViewFrame: () => () => {} },
    personalBots: { onBrowserFrame: () => () => {} }
  }
  setThreadBrowserTransport((async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params })
    if (method === 'browser.view.hold') {
      const request = params.request as { op: string }
      if (request.op === 'take') view = { ...view, control: 'owner', holder: 'this-view' }
      if (request.op === 'release') view = { ...view, control: 'bot', holder: 'bot' }
      // Each take gets a hold of its own, as the host gives.
      return { browser: view, ...(request.op === 'take' ? { hold: { id: `hold_${++takes}`, lastSeq: 0, computer: 'This PC' } } : {}) }
    }
    if (method === 'browser.view.resume') {
      const gate = resumeGate
      if (gate) await gate
      if (refuseResume) throw Object.assign(new Error(refuseResume.message), { code: refuseResume.code })
      const { ask: _answered, asks: _reason, ...rest } = view
      view = { ...rest, hostAsks: ASKS.filter((ask) => ask.requestId !== params.requestId) }
      return { browser: view }
    }
    if (method === 'browser.view.tab' && (params.request as { op: string }).op === 'new') {
      const { ask: _a, asks: _r, ...rest } = view
      view = { ...rest, tabs: [...view.tabs!, tab('tab_new')], tabId: 'tab_new', control: 'owner', holder: 'this-view' }
      return { browser: view, hold: { id: 'hold_new', lastSeq: 0, computer: 'This PC' } }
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
  setBotBrowserTransport(null)
  useThreadBrowserStore.setState(threadInitial)
  useBotBrowserStore.setState(botInitial)
})

const settle = () => act(async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve() })
const button = (name: string) => [...host.querySelectorAll('button')].find((entry) => entry.textContent === name || entry.getAttribute('aria-label') === name)
const note = () => host.querySelector('.watched-browser-note')?.textContent ?? ''
const methods = () => calls.map((call) => call.method)
const resumes = () => calls.filter((call) => call.method === 'browser.view.resume').map((call) => call.params)
const releases = () => calls.filter((call) => call.method === 'browser.view.hold' && (call.params.request as { op: string }).op === 'release').map((call) => (call.params.request as { holdId: string }).holdId)
const state = () => useThreadBrowserStore.getState()

async function openView(): Promise<void> {
  act(() => root.render(createElement(BrowserPanel)))
  await vi.waitFor(() => expect(button('View')).toBeDefined())
  act(() => button('View')!.click())
  await settle()
  await vi.waitFor(() => expect(methods()).toContain('browser.view.watch'))
}
const watchId = () => calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
const push = (event: Partial<ThreadBrowserFrameEvent>) => act(() => pushFrame!({ threadId: 'thread_a', watchId: watchId(), ...event }))
const take = () => act(async () => { await state().takeOver('thread_a') })

const shownView = () => Object.values(state().views)[0] as { tabId?: string; ask?: unknown } | undefined
const ASK2 = { hostAsks: [{ requestId: 'ask_2', tabId: 'tab_2', reason: REASON }], ask: { tabId: 'tab_2', requestId: 'ask_2' }, asks: REASON }
const TO2 = { tabId: 'tab_2', tab: { url: 'https://example.test/tab_2', title: 'Page tab_2' } }

describe('an ask the host tells before the stream names the page it is on (the browser moved to tab_2 by itself)', () => {
  beforeEach(() => { view = { ...view, hostAsks: [], ask: undefined, asks: undefined } })

  it('passive view: ask for tab_2 (no tabId), then the stream names tab_2', async () => {
    await openView()
    push(ASK2)
    push(TO2)
    await settle()
    expect(shownView()?.tabId).toBe('tab_2')
    expect(shownView()?.ask).toEqual({ tabId: 'tab_2', requestId: 'ask_2' })
    expect(note()).toContain(`The agent asks: ${REASON}`)
  })

  it('control: the stream names tab_2 first, then the ask', async () => {
    await openView()
    push(TO2)
    push(ASK2)
    await settle()
    expect(shownView()?.tabId).toBe('tab_2')
    expect(shownView()?.ask).toEqual({ tabId: 'tab_2', requestId: 'ask_2' })
  })

  it('the ask comes in the same event as tab_2', async () => {
    await openView()
    push({ ...TO2, ...ASK2 })
    await settle()
    expect(shownView()?.ask).toEqual({ tabId: 'tab_2', requestId: 'ask_2' })
  })
})

describe('an ask for a page not shown yet', () => {
  beforeEach(() => { view = { ...view, hostAsks: [], ask: undefined, asks: undefined } })
  it('is not said as the shown page\'s and counts as one more elsewhere, until that page is shown', async () => {
    await openView()
    push(ASK2)
    await settle()
    expect(shownView()?.tabId).toBe('tab_1')
    expect(note()).not.toContain('The agent asks')
    expect(host.querySelector('.watched-browser-asks')?.textContent).toBe('+1')
    push(TO2)
    await settle()
    expect(note()).toContain(`The agent asks: ${REASON}`)
    expect(host.querySelector('.watched-browser-asks')).toBeNull()
  })
  it('a close of the last page still clears it', async () => {
    await openView()
    push(ASK2)
    push({ tabs: [], hostAsks: [], ask: null, asks: null } as never)
    await settle()
    expect(shownView()?.ask).toBeUndefined()
  })
})
