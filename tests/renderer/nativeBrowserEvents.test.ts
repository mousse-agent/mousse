// @vitest-environment jsdom
/**
 * What main tells the window about a page (`browser:event`), through the real panel: a press on a page someone else
 * controls turns its control into a lit "Take control" for a moment, and what the person picked on a page goes to the
 * composer of that browser's chat, or says why it could not.
 */
import { readFileSync } from 'node:fs'
import { act, createElement, Fragment, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { NativeBrowserApi, NativeBrowserEvent, NativeBrowserState } from '../../src/shared/nativeBrowser'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
URL.createObjectURL = () => 'blob:picture'

const { NativeBrowserPanel } = await import('../../src/renderer/components/NativeBrowserPanel')
const { PanelTabStrip } = await import('../../src/renderer/components/PanelTabStrip')
const { followNativeBrowser, NUDGE_MS, useNativeBrowserStore } = await import('../../src/renderer/stores/nativeBrowserStore')
const { registerBrowserChat } = await import('../../src/renderer/services/browserChat')
const { showBrowserTab, surfaceTabItems } = await import('../../src/renderer/lib/surfaces')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { isToastShown } = await import('../../src/renderer/components/ui/Toast')
const { Globe } = await import('../../src/renderer/lib/icons')

const tab = { id: 'tab-1', url: 'https://shop.example/', title: 'Cart | Shop', loading: false, canGoBack: false, canGoForward: false, icon: 'data:image/png;base64,AA==' }
const locked: NativeBrowserState = { profileId: 'p1', threadId: 't1', tabs: [tab], selectedId: tab.id, controls: { [tab.id]: { holder: 'agent', epoch: 3 } } }
let say: (event: NativeBrowserEvent) => void
let hear: (state: NativeBrowserState) => void
const calls: unknown[][] = []
let endPick: () => void
const api: NativeBrowserApi = {
  state: async () => locked, open: async () => locked, select: async () => locked, close: async () => locked,
  navigate: async () => {}, history: async () => {}, place: async () => {},
  control: async (...args) => { calls.push(['control', ...args]); return locked },
  pick: (...args) => { calls.push(['pick', ...args]); return args[2] ? new Promise((resolve) => { endPick = resolve }) : (endPick(), Promise.resolve()) },
  onState: (listener) => { hear = listener; return () => {} },
  onEvent: (listener) => { say = listener; return () => {} }
}
;(window as unknown as { mousse: unknown }).mousse = { nativeBrowser: api }
useAppStore.setState({ profileId: 'p1' })
followNativeBrowser()

let root: Root
let host: HTMLElement
const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)

beforeEach(() => {
  vi.useFakeTimers()
  calls.length = 0
  hear(locked)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root.render(createElement(Fragment, null, createElement(NativeBrowserPanel, { threadId: 't1', showing: true }))))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useNativeBrowserStore.setState({ nudge: null })
  vi.useRealTimers()
})

it('lights up Take control when a held page is pressed, for a moment, and takes it with one click', async () => {
  expect(button('Take control')).toBeNull()
  act(() => say({ kind: 'blocked', threadId: 't1', tabId: tab.id }))
  expect(button('Take control')!.textContent).toBe('Take control')
  // It is one button throughout: the keyboard stays on it when the cue starts, repeats and ends.
  const control = button('Take control')!
  control.focus()
  act(() => say({ kind: 'blocked', threadId: 't1', tabId: tab.id }))
  act(() => { vi.advanceTimersByTime(NUDGE_MS) })
  expect(button('Take control')).toBeNull()
  expect(document.activeElement).toBe(control)
  // The toolbar the hold turned off points at it too.
  act(() => { host.querySelector('form')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
  await act(async () => { button('Take control')!.click() })
  expect(calls).toEqual([['control', 't1', tab.id, 'take', 3]])
})

it('asks for an address in a new blank tab, and leaves the keyboard alone in one opened for a link', () => {
  const box = document.body.appendChild(document.createElement('textarea'))
  box.focus()
  const on = (id: string, loading: boolean) => act(() => hear({ ...locked, controls: {}, tabs: [{ ...tab, id, url: '', loading }], selectedId: id }))
  on('linked', true)
  expect(document.activeElement).toBe(box)
  on('blank', false)
  expect(document.activeElement).toBe(host.querySelector('form input'))
  box.remove()
})

it('says nothing on a press while the person has the page', () => {
  act(() => hear({ ...locked, controls: { [tab.id]: { holder: 'you', epoch: 4 } } }))
  act(() => say({ kind: 'blocked', threadId: 't1', tabId: tab.id }))
  expect(button('Take control')).toBeNull()
})

it('picks an element from the toolbar until a second press or the pick ends it', async () => {
  const label = 'Pick an element for the chat'
  expect(button(label)!.disabled).toBe(true)
  act(() => hear({ ...locked, controls: {} }))
  await act(async () => { button(label)!.click() })
  expect(button(label)!.getAttribute('aria-pressed')).toBe('true')
  await act(async () => { button(label)!.click() })
  expect(button(label)!.getAttribute('aria-pressed')).toBe('false')
  expect(calls.slice(0, 2)).toEqual([['pick', 't1', tab.id, true], ['pick', 't1', tab.id, false]])
})

it('gives what was picked to the chat of that browser, or says to open it', () => {
  const add = vi.fn()
  const stop = registerBrowserChat('t1', add)
  const event: NativeBrowserEvent = { kind: 'chat', threadId: 't1', text: 'The button', picture: { name: 'button.png', data: new Uint8Array([1, 2]) } }
  act(() => say(event))
  expect(add).toHaveBeenCalledTimes(1)
  const item = add.mock.calls[0]![0]
  expect([item.text, item.file.file.name, item.file.file.type, item.file.file.size]).toEqual(['The button', 'button.png', 'image/png', 2])
  expect(isToastShown('browser-chat')).toBe(false)
  stop()
  act(() => say(event))
  expect(add).toHaveBeenCalledTimes(1)
  expect(isToastShown('browser-chat')).toBe(true)
})

it("names a browser tab shortly beside the site's icon, with the full title in the tooltip", () => {
  const [item] = surfaceTabItems({ opened: [], terminals: [], documents: [], browsers: [tab] })
  expect(item).toMatchObject({ label: 'Cart', title: 'Cart | Shop · https://shop.example/', image: tab.icon })
  act(() => root.render(createElement(PanelTabStrip, {
    tabs: [{ key: 'a', label: item!.label, image: item!.image!, icon: Globe, selected: true, closable: true }], label: 'Tabs', onSelect() {}, onClose() {}
  })))
  expect(host.querySelector('.main-view-tab img')!.getAttribute('src')).toBe(tab.icon)
})

it("lays a tab's close button over the end of its name, never over the controls after it", () => {
  const css = document.head.appendChild(document.createElement('style'))
  css.textContent = readFileSync('src/renderer/styles/app.css', 'utf8').match(/^\.main-view-tab[^{}]*\{[^{}]*\}/gm)!.join('\n')
  const tabOf = (key: string, extra?: ReactNode) => ({ key, label: key, icon: Globe, selected: false, closable: true, ...(extra ? { extra } : {}) })
  act(() => root.render(createElement(PanelTabStrip, {
    tabs: [tabOf('page'), tabOf('notes.md', createElement('button', null, 'Read aloud'))], label: 'Tabs', onSelect() {}, onClose() {}
  })))
  const position = (name: string) => getComputedStyle(host.querySelector(`[aria-label="Close ${name}"]`)!).position
  expect([position('page'), position('notes.md')]).toEqual(['absolute', 'static'])
  css.remove()
})

it('opens the tab a request is about in its own thread, also from a thread shown beside the open one', async () => {
  const thread = (id: string) => ({ id, name: id, projectId: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' })
  const opened: string[] = []
  ;(window as unknown as { mousse: Record<string, unknown> }).mousse.threads = { select: async (id: string) => { opened.push(id) } }
  const select = vi.spyOn(api, 'select')
  useAppStore.setState({ threads: [thread('t1'), thread('sub')] as never, activeThreadId: 't1', mainView: 'git', mainAreaOpen: false })
  const shown = showBrowserTab('sub', 'tab-7')
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  // Its transcript is still coming: the open thread's own panel is left as it is.
  expect(useAppStore.getState()).toMatchObject({ openingThreadId: 'sub', activeThreadId: 't1', mainView: 'git', mainAreaOpen: false })
  await act(async () => { useAppStore.getState().showOpeningThread('sub'); await shown })
  expect(opened).toEqual(['sub'])
  expect(select).toHaveBeenLastCalledWith('sub', 'tab-7')
  expect(useAppStore.getState()).toMatchObject({ activeThreadId: 'sub', mainView: 'browser', mainAreaOpen: true })
  await act(async () => { await showBrowserTab('sub', 'tab-8') })
  expect(opened).toEqual(['sub'])
  select.mockRestore()
})
