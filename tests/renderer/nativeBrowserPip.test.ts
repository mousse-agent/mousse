// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NativeBrowserApi, NativeBrowserPlaceRequest, NativeBrowserState, NativeBrowserTab } from '../../src/shared/nativeBrowser'
import type { BotPanelBinding } from '../../src/renderer/stores/panelTargetStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia

const { NativeBrowserPip } = await import('../../src/renderer/components/NativeBrowserPip')
const { NativeBrowserPanel } = await import('../../src/renderer/components/NativeBrowserPanel')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const {
  registerBotBrowserOpener,
  resolveNativePipTab,
  useNativeBrowserStore
} = await import('../../src/renderer/stores/nativeBrowserStore')
const { previewKey, usePanelTargetStore } = await import('../../src/renderer/stores/panelTargetStore')

const tab = (id: string, title = id, url = `https://example.com/${id}`): NativeBrowserTab => ({
  id, url, title, loading: false, canGoBack: false, canGoForward: false
})

const rect = (x: number, y: number, width: number, height: number): DOMRect =>
  ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON: () => ({}) }) as DOMRect

const initialApp = useAppStore.getState()

let root: Root
let host: HTMLElement
let places: NativeBrowserPlaceRequest[]
let closed: string[]
let selected: string[]
let controlled: string[]
let controlGate: Promise<void> | null
let byThread: Record<string, NativeBrowserState>
let origGetBoundingClientRect: typeof HTMLElement.prototype.getBoundingClientRect
let origGetClientRects: typeof HTMLElement.prototype.getClientRects

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

beforeEach(() => {
  places = []
  closed = []
  selected = []
  controlled = []
  controlGate = null
  byThread = {
    t1: { profileId: 'p1', threadId: 't1', tabs: [tab('a', 'Tab A'), tab('b', 'Tab B')], selectedId: 'a' },
    t2: { profileId: 'p1', threadId: 't2', tabs: [], selectedId: null },
    home: { profileId: 'p1', threadId: 'home', tabs: [tab('bot-tab', 'Bot page')], selectedId: 'bot-tab' }
  }
  const api: NativeBrowserApi = {
    state: async (threadId) => byThread[threadId] ?? { profileId: useAppStore.getState().profileId, threadId, tabs: [], selectedId: null },
    open: async (threadId) => byThread[threadId]!,
    select: async (threadId, tabId) => {
      selected.push(`${threadId}:${tabId}`)
      const next = { ...byThread[threadId]!, selectedId: tabId }
      byThread[threadId] = next
      return next
    },
    close: async (threadId, tabId) => {
      closed.push(`${threadId}:${tabId}`)
      return byThread[threadId]!
    },
    navigate: async () => {},
    history: async () => {},
    control: async (threadId, tabId, op, epoch) => {
      controlled.push(`${threadId}:${tabId}:${op}:${epoch}`)
      if (controlGate) await controlGate
      const next = { ...byThread[threadId]!, controls: op === 'take' ? { [tabId]: { holder: 'you' as const, epoch: epoch + 1 } } : { [tabId]: { holder: 'agent' as const, epoch: epoch + 1 } } }
      byThread[threadId] = next
      return next
    },
    place: async (placement) => { places.push(placement) },
    onState: () => () => {}
  }
  ;(window as unknown as { mousse: unknown }).mousse = { nativeBrowser: api }

  origGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect
  origGetClientRects = HTMLElement.prototype.getClientRects
  HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.classList.contains('native-browser-pip-viewport')) return rect(400, 48, 320, 200)
    if (this.dataset.testOverlay === 'cover') return rect(390, 40, 340, 220)
    if (this.dataset.testOverlay === 'apart') return rect(0, 0, 100, 100)
    return rect(0, 0, 0, 0)
  }
  HTMLElement.prototype.getClientRects = function () {
    const r = this.getBoundingClientRect()
    return (r.width > 0 && r.height > 0 ? [r] : []) as unknown as DOMRectList
  }

  useAppStore.setState({
    profileId: 'p1',
    activeThreadId: 't1',
    threads: [
      { id: 't1', projectId: null, name: 'One', startedAt: '2026-12-01T00:00:00.000Z' },
      { id: 't2', projectId: null, name: 'Two', startedAt: '2026-12-01T00:00:00.000Z' }
    ] as never,
    mainView: 'git',
    mainAreaOpen: false
  })
  useNativeBrowserStore.setState({
    profileId: 'p1',
    byThread: { ...byThread },
    panelShowing: false,
    pipDismissed: {},
    threadPanel: null,
    botBrowserOpener: null
  })
  usePanelTargetStore.setState({ bot: null, slot: null, previewDismissed: {} })

  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.querySelectorAll('[data-test-overlay]').forEach((el) => el.remove())
  HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect
  HTMLElement.prototype.getClientRects = origGetClientRects
  useAppStore.setState(initialApp, true)
  delete (window as unknown as { mousse?: unknown }).mousse
})

function renderPip(overrides: Partial<{
  panelOpen: boolean
  panelClosing: boolean
  blocked: boolean
  threadAvailable: boolean
  botTarget: BotPanelBinding | null
}> = {}) {
  act(() => root.render(createElement(NativeBrowserPip, {
    panelOpen: false,
    panelClosing: false,
    blocked: false,
    threadAvailable: true,
    botTarget: null,
    ...overrides
  })))
}

describe('resolveNativePipTab', () => {
  it('prefers a live agent target and falls back to the selected tab', () => {
    const state = byThread.t1!
    expect(resolveNativePipTab(state)).toEqual({ tab: state.tabs[0], isAgentTarget: false })
    expect(resolveNativePipTab(state, 'b')).toEqual({ tab: state.tabs[1], isAgentTarget: true })
    expect(resolveNativePipTab(state, 'closed')).toEqual({ tab: state.tabs[0], isAgentTarget: false })
    expect(resolveNativePipTab({ ...state, tabs: [], selectedId: null }, 'b')).toBeNull()
  })
})

describe('NativeBrowserPip', () => {
  it('stays hidden while open or closing without clearing a panel mount, then mounts PiP once collapsed', async () => {
    renderPip({ panelOpen: true, panelClosing: false })
    await settle()
    expect(host.querySelector('.native-browser-pip')).toBeNull()
    expect(places).toEqual([])

    renderPip({ panelOpen: false, panelClosing: true })
    await settle()
    expect(host.querySelector('.native-browser-pip')).toBeNull()
    expect(places).toEqual([])

    renderPip({ panelOpen: false, panelClosing: false })
    await settle()
    expect(host.querySelector('.native-browser-pip-title')?.textContent).toBe('Tab A')
    expect(places.at(-1)).toEqual({
      threadId: 't1',
      kind: 'pip',
      bounds: { x: 400, y: 48, width: 320, height: 200 }
    })

    // Reopening hides PiP with `{ clear: 'pip' }` so it cannot race with a panel placement.
    renderPip({ panelOpen: true, panelClosing: false })
    await settle()
    expect(host.querySelector('.native-browser-pip')).toBeNull()
    expect(places.at(-1)).toEqual({ clear: 'pip' })
  })

  it('follows the agent target without changing panel selection, and selects it only on explicit reopen', async () => {
    byThread.t1 = { ...byThread.t1!, agentTarget: { profileId: 'p1', threadId: 't1', tabId: 'b' } }
    renderPip()
    await settle()
    expect(host.querySelector('.native-browser-pip-title')?.textContent).toBe('Tab B')
    expect(places.at(-1)).toEqual({
      threadId: 't1',
      kind: 'pip',
      tabId: 'b',
      bounds: { x: 400, y: 48, width: 320, height: 200 }
    })
    expect(selected).toEqual([])
    expect(useNativeBrowserStore.getState().byThread.t1?.selectedId).toBe('a')

    // Explicit click on "Open in panel" moves that previewed page into the panel.
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Open in panel"]')!.click())
    await settle()
    expect(selected).toEqual(['t1:b'])
    expect(useAppStore.getState().mainView).toBe('browser')
    expect(useAppStore.getState().mainAreaOpen).toBe(true)
  })

  it('shows the ask text in PiP and hands back on click', async () => {
    const controls: Array<unknown[]> = []
    ;(window.mousse.nativeBrowser as unknown as { control: (...args: unknown[]) => Promise<unknown> }).control = async (...args: unknown[]) => {
      controls.push(args)
      return byThread.t1!
    }
    byThread.t1 = {
      ...byThread.t1!,
      controls: { a: { holder: 'asked', epoch: 7, asks: 'Solve the captcha' } }
    }
    renderPip()
    await settle()
    expect(host.querySelector('.native-browser-ask-text')?.textContent).toBe('Solve the captcha')
    const handBack = [...host.querySelectorAll<HTMLButtonElement>('button')].find((btn) => btn.textContent === 'Hand back')
    expect(handBack).toBeTruthy()
    await act(async () => handBack!.click())
    await settle()
    expect(controls).toEqual([['t1', 'a', 'release', 7]])
  })

  it('follows a bot run in PiP while keeping its home tab selected', async () => {
    byThread.home = { ...byThread.home!, agentTarget: { profileId: 'p1', threadId: 'run', tabId: 'worker' } }
    byThread.run = { profileId: 'p1', threadId: 'run', tabs: [tab('worker', 'Work')], selectedId: 'worker' }
    const open = vi.fn()
    const unregister = registerBotBrowserOpener('p1', 'bot-a', open)
    try {
      renderPip({ botTarget: { profileId: 'p1', botId: 'bot-a', homeThreadId: 'home', remote: false, open: false, fullScreen: false } })
      await settle()
      expect(places.at(-1)).toMatchObject({ threadId: 'run', tabId: 'worker', kind: 'pip' })
      expect(selected).toEqual([])
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Open in panel"]')!.click())
      expect(open).toHaveBeenCalledWith('run')
      expect(byThread.home.selectedId).toBe('bot-tab')
    } finally {
      unregister()
    }
  })

  it('keeps thread dismissal across tab/thread changes until the same thread opens and closes again', async () => {
    renderPip({ panelOpen: true })
    await settle()
    renderPip({ panelOpen: false })
    await settle()
    expect(host.querySelector('.native-browser-pip')).not.toBeNull()

    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss preview"]')!.click())
    await settle()
    expect(host.querySelector('.native-browser-pip')).toBeNull()
    expect(places.at(-1)).toEqual({ clear: 'pip' })
    expect(closed).toEqual([])

    // Changing agent target while still dismissed does not bring PiP back.
    act(() => useNativeBrowserStore.setState({ byThread: { t1: { ...byThread.t1!, agentTarget: { profileId: 'p1', threadId: 't1', tabId: 'b' } } } }))
    await settle()
    expect(host.querySelector('.native-browser-pip')).toBeNull()

    // Switching to another thread and cycling it does not clear t1's dismissal.
    act(() => useAppStore.setState({ activeThreadId: 't2' }))
    renderPip({ panelOpen: true })
    await settle()
    renderPip({ panelOpen: false })
    await settle()
    act(() => useAppStore.setState({ activeThreadId: 't1' }))
    renderPip({ panelOpen: false })
    await settle()
    expect(host.querySelector('.native-browser-pip')).toBeNull()

    // Opening and closing t1's own panel ends the dismissal.
    renderPip({ panelOpen: true })
    await settle()
    renderPip({ panelOpen: false })
    await settle()
    expect(host.querySelector('.native-browser-pip')).not.toBeNull()
  })

  it('steps aside when a dialog or menu overlaps the PiP viewport and hides when blocked or unavailable', async () => {
    renderPip()
    await settle()
    expect(places.at(-1)).toMatchObject({ kind: 'pip', threadId: 't1' })

    const apart = document.createElement('div')
    apart.setAttribute('role', 'menu')
    apart.dataset.testOverlay = 'apart'
    await act(async () => { document.body.append(apart) })
    await settle()
    expect(places.at(-1)).toMatchObject({ kind: 'pip', threadId: 't1' })

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.dataset.testOverlay = 'cover'
    await act(async () => { document.body.append(dialog) })
    await settle()
    expect(places.at(-1)).toEqual({ clear: 'pip' })
    // Frame stays mounted so removing the dialog restores placement cleanly without a loop.
    expect(host.querySelector('.native-browser-pip')).not.toBeNull()

    await act(async () => { dialog.remove(); apart.remove() })
    await settle()
    expect(places.at(-1)).toMatchObject({ kind: 'pip', threadId: 't1' })

    renderPip({ blocked: true })
    await settle()
    expect(host.querySelector('.native-browser-pip')).toBeNull()
    expect(places.at(-1)).toEqual({ clear: 'pip' })

    renderPip({ blocked: false, threadAvailable: false })
    await settle()
    expect(host.querySelector('.native-browser-pip')).toBeNull()
  })

  it('hides for remote bots, shows for local bots, reopens via bot opener, and shares panelTargetStore dismissal', async () => {
    const remoteBot: BotPanelBinding = { profileId: 'p1', botId: 'bot-r', homeThreadId: 'home', remote: true, open: false, fullScreen: false }
    renderPip({ botTarget: remoteBot })
    await settle()
    expect(host.querySelector('.native-browser-pip')).toBeNull()

    const localBot: BotPanelBinding = { profileId: 'p1', botId: 'bot-a', homeThreadId: 'home', remote: false, open: false, fullScreen: false }
    const openBot = vi.fn()
    const unregister = registerBotBrowserOpener('p1', 'bot-a', openBot)
    try {
      act(() => usePanelTargetStore.getState().bind(localBot))
      renderPip({ botTarget: localBot })
      await settle()
      expect(host.querySelector('.native-browser-pip-title')?.textContent).toBe('Bot page')
      expect(places.at(-1)).toMatchObject({ threadId: 'home', kind: 'pip' })

      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Open in panel"]')!.click())
      expect(openBot).toHaveBeenCalledTimes(1)

      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss preview"]')!.click())
      await settle()
      expect(usePanelTargetStore.getState().previewDismissed[previewKey('p1', 'bot-a')]).toBe(true)
      expect(host.querySelector('.native-browser-pip')).toBeNull()

      // Cycling the bot panel clears the dismissal.
      act(() => usePanelTargetStore.getState().bind({ ...localBot, open: true }))
      act(() => usePanelTargetStore.getState().bind({ ...localBot, open: false }))
      await settle()
      expect(usePanelTargetStore.getState().previewDismissed[previewKey('p1', 'bot-a')]).toBeUndefined()
      expect(host.querySelector('.native-browser-pip')).not.toBeNull()
    } finally {
      unregister()
    }
  })
})

describe('taking a tab over from the desktop', () => {
  it('PiP toggles control: off while the agent holds the shown tab, sends the epoch it shows, then on until handed back', async () => {
    byThread.t1 = { ...byThread.t1!, controls: { a: { holder: 'agent', epoch: 7 } } }
    useNativeBrowserStore.setState((state) => ({ byThread: { ...state.byThread, t1: byThread.t1! } }))
    renderPip()
    await settle()
    const button = () => host.querySelector<HTMLButtonElement>('.native-browser-pip-control')
    expect(button()?.getAttribute('aria-label')).toBe('Control this tab')
    expect(button()?.getAttribute('aria-pressed')).toBe('false')
    expect(button()?.title).toMatch(/agent is using this tab/i)
    await act(async () => { button()!.click() })
    await settle()
    expect(controlled).toEqual(['t1:a:take:7'])
    expect(button()?.getAttribute('aria-pressed')).toBe('true')
    expect(button()?.title).toMatch(/hand it back/i)
    await act(async () => { button()!.click() })
    await settle()
    expect(controlled).toEqual(['t1:a:take:7', 't1:a:release:8'])
  })

  it('keeps keyboard focus on the toggle while a take over is on its way, and sends it once', async () => {
    byThread.t1 = { ...byThread.t1!, controls: { a: { holder: 'agent', epoch: 7 } } }
    useNativeBrowserStore.setState((state) => ({ byThread: { ...state.byThread, t1: byThread.t1! } }))
    renderPip()
    await settle()
    let open!: () => void
    controlGate = new Promise((resolve) => { open = resolve })
    const button = () => host.querySelector<HTMLButtonElement>('.native-browser-pip-control')!
    button().focus()
    await act(async () => { button().click() })
    await act(async () => { button().click() })
    expect(controlled).toEqual(['t1:a:take:7'])
    expect(button().getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(button())
    await act(async () => { open() })
    await settle()
    expect(button().getAttribute('aria-pressed')).toBe('true')
    expect(button().hasAttribute('aria-disabled')).toBe(false)
    expect(document.activeElement).toBe(button())
  })

  it('a tab nobody holds shows no control: browsing it needs nothing', async () => {
    renderPip()
    await settle()
    expect(host.querySelector('.native-browser-pip')).not.toBeNull()
    expect(host.querySelector('.native-browser-pip-control')).toBeNull()
  })

  it('the panel says who holds the tab, keeps its toolbar off it, and takes it over', async () => {
    byThread.t1 = { ...byThread.t1!, tabs: [{ ...byThread.t1!.tabs[0]!, canGoBack: true }, byThread.t1!.tabs[1]!], controls: { a: { holder: 'person', epoch: 3 } } }
    useNativeBrowserStore.setState((state) => ({ byThread: { ...state.byThread, t1: byThread.t1! } }))
    act(() => root.render(createElement(NativeBrowserPanel, { threadId: 't1', showing: true })))
    await settle()
    expect(host.querySelector('.native-browser-toolbar [role="status"]')?.textContent).toBe('Another device has this tab')
    expect(host.querySelector('.native-browser-control-btn')?.getAttribute('aria-pressed')).toBe('false')
    expect(host.querySelector<HTMLInputElement>('.native-browser-address input')?.disabled).toBe(true)
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Back"]')?.disabled).toBe(true)
    await act(async () => { host.querySelector<HTMLButtonElement>('.native-browser-control-btn')!.click() })
    await settle()
    expect(controlled).toEqual(['t1:a:take:3'])
    expect(host.querySelector('.native-browser-toolbar [role="status"]')?.textContent).toBe('You have this tab')
    expect(host.querySelector<HTMLInputElement>('.native-browser-address input')?.disabled).toBe(false)
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Back"]')?.disabled).toBe(false)
    expect(host.querySelector('.native-browser-control-btn')?.getAttribute('aria-pressed')).toBe('true')
  })
})
