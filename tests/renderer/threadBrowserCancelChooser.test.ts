// @vitest-environment jsdom
/**
 * The Cancel on a page's file request in a thread's Browser panel, through the mounted panel and its store: it names the
 * picker shown when the person clicked it (`chooserId`, when the host numbers pickers), even if the next update shows
 * another, so the host refuses it for a picker that replaced the first. A host that numbers none gets the plain Cancel.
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

it.each([true, false])('Cancel names the picker on screen even if the next update replaces it (numbered=%s)', async (numbered) => {
  await openView()
  await act(async () => { await useThreadBrowserStore.getState().takeOver('thread_a') })
  const watchId = calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
  const show = (id: number) => act(() => pushFrame!({ threadId: 'thread_a', watchId, chooser: { multiple: false, site: 'demo.test', ...(numbered ? { id } : {}) } }))
  show(41)
  expect(host.textContent).toContain('demo.test asks for a file.')
  act(() => button('Cancel')!.click())
  show(42)
  const sent = () => calls.filter((call) => call.method === 'browser.view.send').flatMap((call) => call.params.inputs as Array<{ input: { kind: string } }>).map((entry) => entry.input).filter((input) => input.kind === 'files')
  await vi.waitFor(() => expect(sent()).toHaveLength(1))
  expect(sent()).toEqual([{ kind: 'files', ...(numbered ? { chooserId: 41 } : {}) }])
})
