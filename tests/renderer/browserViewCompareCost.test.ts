// @vitest-environment jsdom
/**
 * Pictures arrive many times a second; a view kept as it was between them is never read again to compare it. A watched
 * thread browser with 2, 13 or 64 tabs (long addresses) takes 120 pictures without reading a tab's title, while a
 * changed tab list is still taken.
 */
import { act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setThreadBrowserTransport, useThreadBrowser, useThreadBrowserStore, useThreadBrowserWatch } from '../../src/renderer/stores/threadBrowserStore'
import type { ThreadBrowserFrameEvent, ThreadBrowserView } from '../../src/shared/browser/threadView'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const THREAD = 'thread_a'
let root: Root
let host: HTMLElement
let view: ThreadBrowserView
let push: ((event: ThreadBrowserFrameEvent) => void) | undefined
let watchId: string | undefined
const initial = useThreadBrowserStore.getInitialState()

beforeEach(() => {
  push = undefined
  watchId = undefined
  ;(window as unknown as { mousse: unknown }).mousse = { platformRequest: { request: vi.fn(async () => ({})) }, browser: { onViewFrame: () => () => {} } }
  setThreadBrowserTransport((async (method: string, params: Record<string, unknown>) => {
    if (method === 'browser.view.watch') watchId = params.watchId as string
    if (method === 'browser.view.unwatch') return { ok: true }
    return { browser: view }
  }) as never, (listener) => {
    push = listener
    return () => { push = undefined }
  })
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

function Watched() {
  const ref = useRef<HTMLDivElement>(null)
  useThreadBrowserWatch(THREAD, ref, { width: 800, fps: 15 })
  const shown = useThreadBrowser(THREAD)
  return createElement('div', { ref }, shown?.tabs?.length ?? 0)
}

for (const [count, width] of [[2, 24], [13, 3_900], [64, 3_900]] as const)
  it(`takes 120 pictures with ${count} unchanged tabs without reading them again`, async () => {
    let reads = 0
    const tabs = Array.from({ length: count }, (_, at) => ({ id: `p${at + 1}`, url: `https://example.test/${'x'.repeat(width)}?${at}`, get title() { reads += 1; return `Page p${at + 1}` } }))
    view = { open: true, control: 'bot', tabId: 'p1', tabs, tabOperations: ['show', 'new', 'close'] }
    act(() => root.render(createElement(Watched)))
    await vi.waitFor(() => expect(watchId).toBeDefined())
    await vi.waitFor(() => expect(useThreadBrowserStore.getState().views[THREAD]?.tabs).toHaveLength(count))
    reads = 0
    const start = performance.now()
    act(() => {
      for (let at = 1; at <= 120; at += 1) push!({ threadId: THREAD, watchId: watchId!, frame: { data: `A${at}`, mimeType: 'image/jpeg', width: 800, height: 600, at, id: at } })
    })
    const perUpdate = (performance.now() - start) / 120
    expect(reads).toBe(0)
    expect(useThreadBrowserStore.getState().views[THREAD]?.frame?.data).toBe('A120')
    // Generous: a whole-view compare of 64 long tabs took about 0.4 ms an update; field-wise it is far below that.
    expect(perUpdate).toBeLessThan(5)
    // A list given again with a change is still taken.
    const changed = tabs.map((tab, at) => (at === 1 ? { id: tab.id, url: tab.url, title: 'Revised' } : tab))
    act(() => push!({ threadId: THREAD, watchId: watchId!, tabs: changed }))
    expect(useThreadBrowserStore.getState().views[THREAD]?.tabs?.[1]?.title).toBe('Revised')
  })
