// @vitest-environment jsdom
/**
 * A bot's side panel browses as its home thread, in main's native tabs: Browser opens a tab of that thread, each tab is a
 * strip tab, and the last one closed takes the Browser place with it. Remote bots never open a local native tab.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { NativeBrowserApi, NativeBrowserState } from '../../src/shared/nativeBrowser'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia

const { BotSidePanel, useBotSidePanel, forgetBotSides } = await import('../../src/renderer/components/bots/BotSidePanel')
const { MainViewPanel } = await import('../../src/renderer/components/MainViewPanel')
const { usePanelTargetStore, useBotPanelTarget, currentPanelTarget } = await import('../../src/renderer/stores/panelTargetStore')
const { useInboxStore } = await import('../../src/renderer/components/automations/inbox/inboxStore')
const { useNativeBrowserStore } = await import('../../src/renderer/stores/nativeBrowserStore')
const { useAppStore } = await import('../../src/renderer/stores/appStore')

const HOME = 'home-thread-1'
let root: Root
let host: HTMLElement
let slot: HTMLElement
let calls: string[]
let state: NativeBrowserState
/** Main's push of a thread's tabs (`browser:changed`); the store follows it once per window page, so it outlives a test. */
let push: ((next: NativeBrowserState) => void) | undefined
/** Holds main's reply to an open until the test lets it through; absent, the reply comes at once. */
let openReply: Promise<void> | undefined

beforeEach(() => {
  useAppStore.setState({ profileId: 'prf_one', sidebarMode: 'chats' })
  useNativeBrowserStore.setState({ profileId: null, byThread: {}, panelShowing: true })
  calls = []
  openReply = undefined
  state = { profileId: 'prf_one', threadId: HOME, tabs: [], selectedId: null }
  const page = (id: string) => ({ id, url: '', title: '', loading: false, canGoBack: false, canGoForward: false })
  // Main's side as far as the panel sees it: it answers for the thread named, and lists the tabs it keeps.
  const api: NativeBrowserApi = {
    state: async (threadId) => { calls.push(`state ${threadId}`); return { ...state, threadId } },
    open: async (threadId) => {
      const id = `tab-${state.tabs.length + 1}`
      calls.push(`open ${threadId}`)
      state = { ...state, tabs: [...state.tabs, page(id)], selectedId: id }
      // As main does: the window hears of the new tab before the open's own reply.
      push?.(state)
      await openReply
      return state
    },
    select: async (threadId, id) => { calls.push(`select ${threadId} ${id}`); state = { ...state, selectedId: id }; return state },
    close: async (threadId, id) => {
      calls.push(`close ${threadId} ${id}`)
      const tabs = state.tabs.filter((entry) => entry.id !== id)
      state = { ...state, tabs, selectedId: tabs[0]?.id ?? null }
      return state
    },
    navigate: async () => {},
    history: async () => {},
    place: async () => {},
    onState: (listener) => { push = listener; return () => {} }
  }
  ;(window as unknown as { mousse: unknown }).mousse = { nativeBrowser: api }
  host = document.createElement('div')
  slot = document.createElement('div')
  document.body.append(host, slot)
  usePanelTargetStore.getState().setSlot(slot)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  slot.remove()
  usePanelTargetStore.getState().setSlot(null)
  forgetBotSides()
  delete (window as unknown as { mousse?: unknown }).mousse
})

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
const text = (node: Element | null | undefined) => node?.textContent?.trim()
const pickerRows = () => [...slot.querySelectorAll('.surface-picker .surface-menu-row')].map((row) => text(row))
const stripTabs = () => [...slot.querySelectorAll<HTMLElement>('.main-view-tab')]

let side: ReturnType<typeof useBotSidePanel> | undefined
function Panel({ bot }: { bot: BotSummary }) {
  side = useBotSidePanel(bot.id)
  return createElement(BotSidePanel, { bot, state: side, folder: null, file: null, onFile: () => {} })
}

const localBot = { id: 'bot-a', name: 'Alpha', homeThreadId: HOME, unread: 0, createdAt: '2026-12-01T00:00:00.000Z' } as unknown as BotSummary

describe("a bot's browser in its side panel", () => {
  it('opens tabs of the bot\'s home thread in main and drops the Browser place with the last one', async () => {
    act(() => root.render(createElement(Panel, { bot: localBot })))
    await settle()
    expect(pickerRows()).toEqual(['Browser', 'Terminal', 'Files', 'Agent settings'])
    const browser = [...slot.querySelectorAll<HTMLButtonElement>('.surface-picker .surface-menu-row')].find((row) => text(row) === 'Browser')!
    await act(async () => browser.click())
    await settle()
    expect(calls).toEqual([`state ${HOME}`, `open ${HOME}`])
    expect(stripTabs().map((tab) => [text(tab.querySelector('.main-view-tab-label')), tab.classList.contains('active')])).toEqual([['New tab', true]])
    expect(slot.querySelector('input[aria-label="Web address"]')).not.toBeNull()

    await act(async () => stripTabs()[0]!.querySelector<HTMLButtonElement>('.main-view-tab-close')!.click())
    await settle()
    expect(calls.at(-1)).toBe(`close ${HOME} tab-1`)
    expect(stripTabs()).toEqual([])
    expect(pickerRows()).toContain('Browser')
  })

  it('opens one tab for one Browser picked in the open panel, whichever of main\'s push and reply the panel hears first', async () => {
    for (const pushFirst of [true, false]) {
      forgetBotSides()
      calls = []
      state = { profileId: 'prf_one', threadId: HOME, tabs: [], selectedId: null }
      let reply = () => {}
      openReply = pushFirst ? new Promise<void>((resolve) => { reply = resolve }) : undefined
      act(() => root.render(createElement(Panel, { bot: localBot })))
      await settle()
      // Show side panel: the open panel's picker.
      act(() => side!.toggle())
      const browser = [...slot.querySelectorAll<HTMLButtonElement>('.surface-picker .surface-menu-row')].find((row) => text(row) === 'Browser')!
      await act(async () => browser.click())
      // Main's push is shown before its reply to the open arrives.
      await settle()
      reply()
      await settle()
      expect(calls.filter((call) => call.startsWith('open'))).toEqual([`open ${HOME}`])
      expect(stripTabs().map((tab) => [text(tab.querySelector('.main-view-tab-label')), tab.classList.contains('active')]), `push first: ${pushFirst}`)
        .toEqual([['New tab', true]])
      act(() => root.render(createElement('div')))
    }
  })

  it('shows tabs main already keeps for the home thread, after a reload of the window', async () => {
    state = { ...state, tabs: [{ id: 'kept', url: 'https://example.com/', title: 'Example', loading: false, canGoBack: false, canGoForward: false }], selectedId: 'kept' }
    act(() => root.render(createElement(Panel, { bot: localBot })))
    await settle()
    expect(stripTabs().map((tab) => text(tab.querySelector('.main-view-tab-label')))).toEqual(['Example'])
  })

  it('keeps A selected when B arrives on the home inventory and marks agent activity on B', async () => {
    state = {
      ...state,
      tabs: [{ id: 'a', url: 'https://draft.example/', title: 'Draft A', loading: false, canGoBack: false, canGoForward: false }],
      selectedId: 'a'
    }
    act(() => root.render(createElement(Panel, { bot: localBot })))
    await settle()
    await act(async () => {
      state = {
        ...state,
        tabs: [
          ...state.tabs,
          { id: 'b', url: 'https://work.example/', title: 'Work B', loading: false, canGoBack: false, canGoForward: false }
        ],
        agentTarget: { profileId: 'prf_one', threadId: HOME, tabId: 'b' },
        controls: { b: { holder: 'agent', epoch: 2 } }
      }
      push?.(state)
    })
    await settle()
    expect(stripTabs().map((tab) => [
      text(tab.querySelector('.main-view-tab-label')),
      tab.classList.contains('active'),
      tab.querySelector('.main-view-tab-activity')?.classList.contains('is-working') ?? false
    ])).toEqual([
      ['Draft A', true, false],
      ['Work B', false, true]
    ])
    await act(async () => {
      state = { ...state, controls: { b: { holder: 'asked', epoch: 3, asks: 'Solve the captcha' } } }
      push?.(state)
    })
    await settle()
    expect(stripTabs()[1]!.querySelector('.main-view-tab-activity')?.classList.contains('is-asked')).toBe(true)
  })

  it('respects a restricted remote picker and never requests a local native tab', async () => {
    const remote = { ...localBot, id: 'bot-r', lives: { node: 'nod_0123456789abcdefghjkmnpqrs', name: 'Mac mini' } } as unknown as BotSummary
    act(() => root.render(createElement(function Remote() {
      const side = useBotSidePanel(remote.id)
      return createElement(BotSidePanel, { bot: remote, state: side, folder: null, file: null, onFile: () => {}, views: ['terminal', 'files', 'settings'] })
    })))
    await settle()
    expect(pickerRows()).not.toContain('Browser')
    expect(calls).toEqual([])
  })

  it('shows the bot browser through MainViewPanel even when the thread panel is closed', async () => {
    useAppStore.setState({ profileId: 'prf_one', sidebarMode: 'chats', mainAreaOpen: false, settingsOpen: false, usageOpen: false, scheduledOpen: false })
    useNativeBrowserStore.setState({ profileId: null, byThread: {}, panelShowing: false })
    state = { ...state, tabs: [{ id: 'kept', url: 'https://example.com/', title: 'Example', loading: false, canGoBack: false, canGoForward: false }], selectedId: 'kept' }

    const renderPanel = (props: { open: boolean; closing: boolean; botTarget: string | null }) =>
      act(() => root.render(createElement(MainViewPanel, props)))

    // Bot panel open with thread panel closed: panelShowing must be true.
    renderPanel({ open: true, closing: false, botTarget: localBot.id })
    await settle()
    expect(useNativeBrowserStore.getState().panelShowing).toBe(true)

    // Still gated when closing or covered by an overlay.
    renderPanel({ open: true, closing: true, botTarget: localBot.id })
    await settle()
    expect(useNativeBrowserStore.getState().panelShowing).toBe(false)

    useAppStore.setState({ settingsOpen: true })
    renderPanel({ open: true, closing: false, botTarget: localBot.id })
    await settle()
    expect(useNativeBrowserStore.getState().panelShowing).toBe(false)

    // Thread target stays gated on appStore.mainAreaOpen.
    useAppStore.setState({ settingsOpen: false, mainAreaOpen: false })
    renderPanel({ open: true, closing: false, botTarget: null })
    await settle()
    expect(useNativeBrowserStore.getState().panelShowing).toBe(false)
  })
})

describe("a bot's chat as the panel's target", () => {
  const binding = { profileId: 'prf_one', botId: localBot.id, homeThreadId: HOME, remote: false, open: true, fullScreen: false }
  let shown: ReturnType<typeof useBotPanelTarget> | undefined
  function Target() { shown = useBotPanelTarget(); return null }

  afterEach(() => {
    usePanelTargetStore.getState().unbind(localBot.id)
    useInboxStore.setState({ pane: 'run', openRunId: null, inbox: null })
  })

  it("keeps the bot's panel after a run's thread was opened on the Automations page and the page closed", async () => {
    useAppStore.setState({ sidebarMode: 'chats', scheduledOpen: false })
    usePanelTargetStore.getState().bind(binding)
    // The inbox keeps the run it had open after its page closes.
    useInboxStore.setState({ pane: 'run', openRunId: 'run-1', inbox: { runs: [{ id: 'run-1', threadId: 'run-thread' }] } as never })
    act(() => root.render(createElement(Target)))
    expect(shown?.botId).toBe(localBot.id)
    expect(currentPanelTarget()).toMatchObject({ kind: 'bot', botId: localBot.id })
    // While the page is on screen showing that run's thread, the panel serves the thread.
    act(() => useAppStore.setState({ scheduledOpen: true, activeThreadId: 'run-thread' }))
    expect(shown).toBeNull()
    expect(currentPanelTarget()).toEqual({ kind: 'thread', threadId: 'run-thread' })
    act(() => useAppStore.setState({ scheduledOpen: false }))
  })
})
