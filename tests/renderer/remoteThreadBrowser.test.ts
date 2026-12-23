// @vitest-environment jsdom
/**
 * A thread of another computer shows that computer's browser of it in its Browser panel (issue #2726), drawn as a bot's
 * remote browser is (`RemoteThreadBrowser` over `BotRemoteBrowser`'s viewer): its pictures from
 * `threads.remote.browserView`, and Take control and input through `threads.remote.browserControl`, under the thread's
 * qualified id. Opening Browser there never opens a native tab here.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RemoteBotBrowserViewResult } from '../../src/shared/bots/personal/remoteBrowser'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { RemoteThreadBrowser } = await import('../../src/renderer/components/bots/BotRemoteBrowser')
const { openSurface, surfaceTabItems } = await import('../../src/renderer/lib/surfaces')
const { useAppStore } = await import('../../src/renderer/stores/appStore')

const THREAD = 'nod_0123456789abcdefghjkmnpqrs:thr-1'
const JPEG = btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48, 0x00, 0x48, 0x00, 0x00, 0xff, 0xd9))
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

let root: Root
let host: HTMLElement
let requests: Array<{ method: string; params: Record<string, unknown> }>
let native: string[]
let view: RemoteBotBrowserViewResult

beforeEach(() => {
  requests = []
  native = []
  view = {
    tabs: [{ id: 'tab-1', title: 'Checkout' }],
    frame: { tabId: 'tab-1', mimeType: 'image/jpeg', width: 200, height: 100, documentVersion: 3, data: JPEG, control: { epoch: 4, held: false } }
  }
  ;(window as unknown as { mousse: unknown }).mousse = {
    nativeBrowser: { open: async (threadId: string) => { native.push(threadId); return { profileId: 'p1', threadId, tabs: [], selectedId: null } } },
    platformRequest: {
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params })
        return method === 'threads.remote.browserView' ? view : { epoch: 5, held: true }
      }
    }
  }
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe("a thread of another computer's browser", () => {
  it('shows that computer’s pictures as a bot’s remote browser does, and takes control under the thread’s id', async () => {
    act(() => root.render(createElement(RemoteThreadBrowser, { threadId: THREAD, name: 'Shop', computer: 'Mac mini', visible: true })))
    await settle()
    expect(requests[0]).toEqual({ method: 'threads.remote.browserView', params: { threadId: THREAD } })
    expect(host.querySelector('.remote-browser')).not.toBeNull()
    expect(host.querySelector('img')!.getAttribute('alt')).toBe('Shop’s browser: Checkout')
    expect(host.textContent).toContain('Follow agent')
    act(() => host.querySelector('img')!.dispatchEvent(new Event('load')))
    await act(async () => {
      [...host.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Take control')!.click()
    })
    await settle()
    expect(requests.find((request) => request.method === 'threads.remote.browserControl')).toEqual({
      method: 'threads.remote.browserControl',
      params: { threadId: THREAD, tabId: 'tab-1', epoch: 4, documentVersion: 3, op: 'take' }
    })
  })

  it('asks for pictures up to 10 a second, one request at a time, as a released phone is sent them', async () => {
    let inFlight = 0
    let most = 0
    let asked = 0
    const transport = {
      view: async () => {
        asked += 1
        most = Math.max(most, ++inFlight)
        await new Promise((resolve) => setTimeout(resolve, 20))
        inFlight -= 1
        return view
      },
      control: async () => ({ epoch: 4, held: false })
    }
    act(() => root.render(createElement(RemoteThreadBrowser, { threadId: THREAD, name: 'Shop', computer: 'Mac mini', visible: true, transport })))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    // The first picture shows (an <img> loads); the same picture after it needs no load to show.
    act(() => host.querySelector('img')!.dispatchEvent(new Event('load')))
    asked = 0
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_000)) })
    act(() => root.unmount())
    root = createRoot(host)
    expect(most).toBe(1)
    expect(asked).toBeGreaterThanOrEqual(6)
    expect(asked).toBeLessThanOrEqual(11)
  })

  it('rings Take control when its picture is pressed without it, and sends nothing', async () => {
    act(() => root.render(createElement(RemoteThreadBrowser, { threadId: THREAD, name: 'Shop', computer: 'Mac mini', visible: true })))
    await settle()
    act(() => host.querySelector('img')!.dispatchEvent(new Event('load')))
    expect(host.querySelector('.is-calling')).toBeNull()
    act(() => host.querySelector('img')!.click())
    expect(host.querySelector('.is-calling')?.textContent).toBe('Take control')
    expect(requests.some((request) => request.method === 'threads.remote.browserControl')).toBe(false)
  })

  it('closes the tab it shows from here, under the thread’s id', async () => {
    view = { ...view, frame: { ...view.frame!, control: { epoch: 4, held: false } } }
    act(() => root.render(createElement(RemoteThreadBrowser, { threadId: THREAD, name: 'Shop', computer: 'Mac mini', visible: true })))
    await settle()
    await act(async () => { host.querySelector<HTMLButtonElement>('button[title="Close tab"]')!.click() })
    await settle()
    expect(requests.find((request) => request.method === 'threads.remote.browserControl')).toEqual({
      method: 'threads.remote.browserControl',
      params: { threadId: THREAD, tabId: 'tab-1', epoch: 4, documentVersion: 3, op: 'close' }
    })
  })

  it('opens as one Browser tab of the thread, never a native tab here', async () => {
    useAppStore.setState({ profileId: 'p1', activeThreadId: THREAD, threads: [{ id: THREAD, node: 'nod_0123456789abcdefghjkmnpqrs', name: 'Shop' } as never], openedSurfaceKinds: [] })
    openSurface('browser')
    await settle()
    expect(native).toEqual([])
    const state = useAppStore.getState()
    expect(state.mainView).toBe('browser')
    expect(state.openedSurfaceKinds).toContain('browser')
    expect(surfaceTabItems({ opened: state.openedSurfaceKinds, terminals: [], documents: [], remoteBrowser: true }).map((item) => item.key)).toEqual(['browser'])
    // A thread of this computer never gets this tab: its browser tabs are its native ones.
    expect(surfaceTabItems({ opened: ['browser'], terminals: [], documents: [] })).toEqual([])
  })
})
