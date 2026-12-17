// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppletCard } from '../../src/renderer/components/applets/AppletCard'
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

/** The card comes near the screen (true) or leaves it (false). */
const near = (value: boolean) =>
  act(async () => { for (const { callback } of observers) callback([{ isIntersecting: value } as IntersectionObserverEntry], {} as IntersectionObserver) })
const webview = () => app.querySelector('webview') as HTMLElement | null
const setOnline = (online: boolean) => useComputersStore.setState({ byNode: { [node]: { node, name: 'ANIMATRIX', online } } })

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
})
