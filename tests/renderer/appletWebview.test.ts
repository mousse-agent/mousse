// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppletCard } from '../../src/renderer/components/applets/AppletCard'
import { AppletPanelView } from '../../src/renderer/components/applets/AppletPanelView'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { AppletReference } from '../../src/shared/applets'
import type { AppletUiEvent } from '../../src/shared/appletRuntime'
import { newId } from '../../src/shared/net'
import { qualifyId } from '../../src/shared/threadRef'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/**
 * An applet card draws its page in a `<webview>` whose address main minted for the mount. What the card decides:
 * when to start the page, when to tell main it is out of sight, what to do when main releases or stops it, and how a
 * wheel turn the page could not use reaches the conversation's own listeners.
 */
const reference: AppletReference = { appletId: 'applet-1', revisionId: 'rev-1', sourceHash: 'hash-1', title: 'Totals', description: 'A short applet' }
const node = newId('node')
const remoteThread = qualifyId(node, 'thread-1')
const offline = { code: 'computer_offline', message: 'ANIMATRIX is offline.', details: { node, name: 'ANIMATRIX' } }

let app: HTMLElement
let scroller: HTMLElement
let row: HTMLElement
let root: Root
let listeners: Array<(event: AppletUiEvent) => void> = []
let observers: Array<{ callback: IntersectionObserverCallback; options?: IntersectionObserverInit }> = []
let api: Record<string, ReturnType<typeof vi.fn>>
let mints = 0
const initialStore = useAppStore.getState()
const initialComputers = useComputersStore.getState()

const emit = (event: Omit<AppletUiEvent, 'runtimeId'>, runtimeId = `runtime-${mints}`) =>
  act(async () => { for (const listener of [...listeners]) listener({ runtimeId, ...event }) })
/** The card comes near the screen (true) or leaves it (false). */
const near = (value: boolean) =>
  act(async () => { for (const { callback } of observers) callback([{ isIntersecting: value } as IntersectionObserverEntry], {} as IntersectionObserver) })
const webview = () => app.querySelector('webview') as HTMLElement | null
const setOnline = (online: boolean) => useComputersStore.setState({ byNode: { [node]: { node, name: 'ANIMATRIX', online } } })
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

beforeEach(() => {
  listeners = []
  observers = []
  mints = 0
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) { observers.push({ callback, options }) }
    observe() {}
    disconnect() {}
  })
  api = {
    mount: vi.fn(async () => { mints += 1; return { runtimeId: `runtime-${mints}`, src: `mousse-applet://runtime/${mints}` } }),
    unmount: vi.fn(async () => {}),
    visible: vi.fn(async () => {}),
    appearance: vi.fn(async () => {}),
    onEvent: vi.fn((listener: (event: AppletUiEvent) => void) => {
      listeners.push(listener)
      return () => { listeners = listeners.filter((item) => item !== listener) }
    }),
    get: vi.fn(),
    export: vi.fn()
  }
  ;(window as unknown as { mousse: unknown }).mousse = { applets: api }
  useAppStore.setState({ activeThreadId: 'thread-1', profileId: 'profile-1' })
  app = document.createElement('div')
  scroller = document.createElement('div')
  scroller.className = 'an-message-list'
  row = document.createElement('div')
  scroller.appendChild(row)
  app.appendChild(scroller)
  document.body.appendChild(app)
  root = createRoot(row)
})

afterEach(async () => {
  await act(async () => root.unmount())
  app.remove()
  useAppStore.setState(initialStore, true)
  useComputersStore.setState(initialComputers, true)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const renderCard = async () => {
  await act(async () => root.render(createElement(AppletCard, { reference })))
}

describe('an applet card', () => {
  it('starts its page only once it comes near the conversation, and draws it at the minted address', async () => {
    await renderCard()
    expect(api.mount).not.toHaveBeenCalled()
    expect(observers[0]!.options?.root).toBe(scroller)
    await near(true)
    expect(api.mount).toHaveBeenCalledTimes(1)
    expect(api.mount.mock.calls[0]![0]).not.toHaveProperty('bounds')
    expect(webview()?.getAttribute('src')).toBe('mousse-applet://runtime/1')
    // Main decides the session and what the page may do; the card asks for nothing.
    for (const attribute of ['partition', 'preload', 'webpreferences', 'nodeintegration', 'allowpopups']) expect(webview()!.hasAttribute(attribute)).toBe(false)
  })

  it('tells main when it leaves the screen and comes back, and keeps the same page meanwhile', async () => {
    await renderCard()
    await near(true)
    const drawn = webview()
    await near(false)
    await near(true)
    expect(api.visible.mock.calls.map(([input]) => input)).toEqual([
      { runtimeId: 'runtime-1', visible: false },
      { runtimeId: 'runtime-1', visible: true }
    ])
    expect(webview()).toBe(drawn)
    expect(api.mount).toHaveBeenCalledTimes(1)
  })

  it('drops a released page, and starts a new one at a new address when it is back on screen', async () => {
    await renderCard()
    await near(true)
    await near(false)
    await emit({ type: 'released' })
    await flush()
    expect(webview()).toBeNull()
    expect(api.mount).toHaveBeenCalledTimes(1)
    await near(true)
    await flush()
    expect(api.mount).toHaveBeenCalledTimes(2)
    expect(webview()?.getAttribute('src')).toBe('mousse-applet://runtime/2')
  })

  it('waits without an error while every slot holds an applet on screen, and starts once another applet is released', async () => {
    api.mount.mockImplementationOnce(async () => ({ busy: true }))
    await renderCard()
    await near(true)
    await flush()
    expect(api.mount).toHaveBeenCalledTimes(1)
    expect(app.querySelector('[role="alert"]')).toBeNull()
    expect(webview()).toBeNull()
    await emit({ type: 'released' }, 'runtime-other')
    await flush()
    expect(api.mount).toHaveBeenCalledTimes(2)
    expect(webview()?.getAttribute('src')).toBe('mousse-applet://runtime/1')
  })

  it('asks for its slot as a side panel or transcript applet', async () => {
    await renderCard()
    await near(true)
    expect(api.mount.mock.calls[0]![0]).toMatchObject({ host: 'transcript' })
  })

  it('shows a stopped page as an error, and removes its webview', async () => {
    await renderCard()
    await near(true)
    await emit({ type: 'error', message: 'The applet stopped responding and was stopped.' })
    expect(webview()).toBeNull()
    expect(app.querySelector('[role="alert"]')?.textContent).toContain('stopped responding')
    expect(app.querySelector('[role="alert"] button')?.textContent).toContain('Ask the assistant to fix this')
    expect(api.unmount).toHaveBeenCalledWith({ runtimeId: 'runtime-1' })
  })

  it('retries a failed remote load from the card even when the computer is already shown as online', async () => {
    useAppStore.setState({ activeThreadId: remoteThread })
    setOnline(true)
    api.mount.mockRejectedValueOnce(offline)
    await renderCard()
    await near(true)
    const alert = app.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain("Couldn't reach ANIMATRIX to load this applet.")
    const retry = alert?.querySelector('button')
    expect(retry?.textContent).toBe('Retry')
    await act(async () => retry!.click())
    expect(webview()?.getAttribute('src')).toBe('mousse-applet://runtime/1')
    expect(api.mount).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: remoteThread }))
    expect(app.querySelector('[role="alert"]')).toBeNull()
  })

  it('loads the applet when its computer reconnects and keeps a page that already loaded', async () => {
    useAppStore.setState({ activeThreadId: remoteThread })
    setOnline(false)
    api.mount.mockRejectedValueOnce(offline)
    await renderCard()
    await near(true)
    expect(webview()).toBeNull()
    await act(async () => setOnline(true))
    const drawn = webview()
    expect(drawn).not.toBeNull()
    expect(app.querySelector('[role="alert"]')).toBeNull()
    await act(async () => setOnline(false))
    await act(async () => setOnline(true))
    expect(webview()).toBe(drawn)
    expect(api.mount).toHaveBeenCalledTimes(2)
  })

  it('recovers if the computer reconnects before the failed load finishes', async () => {
    useAppStore.setState({ activeThreadId: remoteThread })
    setOnline(false)
    const pending = Promise.withResolvers<never>()
    api.mount.mockReturnValueOnce(pending.promise)
    await renderCard()
    await near(true)
    await act(async () => setOnline(true))
    await act(async () => pending.reject(offline))
    expect(webview()).not.toBeNull()
    expect(app.querySelector('[role="alert"]')).toBeNull()
    expect(api.mount).toHaveBeenCalledTimes(2)
  })

  it('recovers if the computer drops and reconnects while the load that then fails is in flight', async () => {
    useAppStore.setState({ activeThreadId: remoteThread })
    setOnline(true)
    const pending = Promise.withResolvers<never>()
    api.mount.mockReturnValueOnce(pending.promise)
    await renderCard()
    await near(true)
    await act(async () => setOnline(false))
    await act(async () => setOnline(true))
    await act(async () => pending.reject(offline))
    expect(webview()).not.toBeNull()
    expect(app.querySelector('[role="alert"]')).toBeNull()
    expect(api.mount).toHaveBeenCalledTimes(2)
  })

  it('offers Retry for a failed remote load in the side panel', async () => {
    useAppStore.setState({ activeThreadId: remoteThread })
    setOnline(true)
    api.mount.mockRejectedValueOnce(offline)
    const tab = { id: 'tab-1', applet: { threadId: remoteThread, profileId: 'profile-1', reference } } as unknown as Parameters<typeof AppletPanelView>[0]['tab']
    await act(async () => root.render(createElement(AppletPanelView, { tab, tabs: null })))
    await near(true)
    const retry = app.querySelector('[role="alert"] button')
    expect(retry?.textContent).toBe('Retry')
    await act(async () => (retry as HTMLElement).click())
    expect(api.mount).toHaveBeenCalledTimes(2)
    expect(app.querySelector('[role="alert"]')).toBeNull()
    expect(webview()?.getAttribute('src')).toBe('mousse-applet://runtime/1')
  })

  it('shows a failed preview and its Retry only while the side panel shows the preview, and loads again on return', async () => {
    useAppStore.setState({ activeThreadId: remoteThread })
    setOnline(true)
    api.mount.mockRejectedValueOnce(offline)
    api.get.mockImplementation(async () => ({ source: { html: '<p>Hi</p>', css: '', js: '' } }))
    const tab = { id: 'tab-1', applet: { threadId: remoteThread, profileId: 'profile-1', reference } } as unknown as Parameters<typeof AppletPanelView>[0]['tab']
    await act(async () => root.render(createElement(AppletPanelView, { tab, tabs: null })))
    await near(true)
    expect(app.querySelector('[role="alert"] button')?.textContent).toBe('Retry')
    const toggle = (label: string) => act(async () => (app.querySelector(`button[aria-label="${label}"]`) as HTMLElement).click())
    await toggle('Source')
    expect(app.textContent).toContain('<p>Hi</p>')
    expect(app.querySelector('[role="alert"]')).toBeNull()
    await toggle('Preview')
    await near(true)
    expect(api.mount).toHaveBeenCalledTimes(2)
    expect(app.querySelector('[role="alert"]')).toBeNull()
    expect(webview()?.getAttribute('src')).toBe('mousse-applet://runtime/1')
  })

  it('keeps the failed preview and its Retry when an export from the side panel fails', async () => {
    useAppStore.setState({ activeThreadId: remoteThread })
    setOnline(true)
    api.mount.mockRejectedValueOnce(offline)
    api.export.mockRejectedValueOnce(new Error('Export failed: disk full'))
    const tab = { id: 'tab-1', applet: { threadId: remoteThread, profileId: 'profile-1', reference } } as unknown as Parameters<typeof AppletPanelView>[0]['tab']
    await act(async () => root.render(createElement(AppletPanelView, { tab, tabs: null })))
    await near(true)
    await act(async () => (app.querySelector('button[aria-label="Export HTML"]') as HTMLElement).click())
    await flush()
    const alerts = [...app.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent)
    expect(alerts).toEqual(["Couldn't reach ANIMATRIX to load this applet.Retry", 'Export failed: disk full'])
    await act(async () => (app.querySelector('[role="alert"] button') as HTMLElement).click())
    expect(api.mount).toHaveBeenCalledTimes(2)
    expect(webview()?.getAttribute('src')).toBe('mousse-applet://runtime/1')
  })

  it('offers Retry when the applet\'s computer did not answer in time', async () => {
    useAppStore.setState({ activeThreadId: remoteThread })
    setOnline(true)
    api.mount.mockRejectedValueOnce({ code: 'computer_slow', message: "The applet's computer didn't answer in time.", details: { node } })
    await renderCard()
    await near(true)
    expect(app.querySelector('[role="alert"] button')?.textContent).toBe('Retry')
  })

  it('ignores what another applet reported', async () => {
    await renderCard()
    await near(true)
    await emit({ type: 'error', message: 'not mine' }, 'runtime-other')
    expect(app.querySelector('[role="alert"]')).toBeNull()
    expect(webview()).not.toBeNull()
  })

  it('closes when another thread opens, and never starts there', async () => {
    await renderCard()
    await near(true)
    await act(async () => useAppStore.setState({ activeThreadId: 'thread-2' }))
    await near(true)
    expect(api.unmount).toHaveBeenCalledWith({ runtimeId: 'runtime-1' })
    expect(api.mount).toHaveBeenCalledTimes(1)
    expect(webview()).toBeNull()
  })

  it('closes when the card unmounts (a windowed-out turn)', async () => {
    await renderCard()
    await near(true)
    await act(async () => root.render(null))
    expect(api.unmount).toHaveBeenCalledWith({ runtimeId: 'runtime-1' })
  })

  it("passes a wheel turn the page could not use to the conversation's own wheel listeners", async () => {
    const heard: number[] = []
    scroller.addEventListener('wheel', (event) => heard.push(event.deltaY))
    await renderCard()
    await near(true)
    await emit({ type: 'wheel', deltaY: -120 })
    expect(heard).toEqual([-120])
  })

  it('gives the keyboard back to the thread on Escape in the page', async () => {
    await renderCard()
    await near(true)
    const blur = vi.spyOn(webview()!, 'blur')
    await emit({ type: 'escape' })
    expect(blur).toHaveBeenCalled()
  })
})
