// @vitest-environment jsdom
/**
 * Workspace panel persistence: each profile remembers right panel open/closed, view, width, and info card preference
 * per thread and per bot inside the single `mousse-profile-<id>-workspace` localStorage record, across switches and
 * reloads, without resurrecting dead transient sessions or mutating threads while viewing bots in Chats.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { openPullRequestTabs, withPullRequestOpen } from '../../src/renderer/lib/openPullRequests'
import { surfaceTabItems } from '../../src/renderer/lib/surfaces'
import { DEFAULT_BOT_PANEL_WIDTH, useBotPanelWidth, usePanelTargetStore } from '../../src/renderer/stores/panelTargetStore'
import { BotSidePanel, forgetBotSides, useBotSidePanel } from '../../src/renderer/components/bots/BotSidePanel'
import { useBotTerminals } from '../../src/renderer/stores/botTerminalsStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia

const P1 = 'prf_ws_one'
const P2 = 'prf_ws_two'
const keyOf = (profileId: string) => `mousse-profile-${profileId}-workspace`

const botA = { id: 'bot-a', name: 'Alpha', homeThreadId: 'home-a', unread: 0, createdAt: '2026-12-01T00:00:00.000Z' } as unknown as BotSummary
const botB = { id: 'bot-b', name: 'Beta', homeThreadId: 'home-b', unread: 0, createdAt: '2026-12-01T00:00:00.000Z' } as unknown as BotSummary

let root: Root
let host: HTMLElement
let slot: HTMLElement

let hasHomeABrowserTab = false
beforeEach(() => {
  hasHomeABrowserTab = false
  window.localStorage.clear()
  ;(window as unknown as { mousse: unknown }).mousse = {
    nativeBrowser: {
      state: async (threadId: string) => ({
        profileId: useAppStore.getState().profileId,
        threadId,
        tabs: hasHomeABrowserTab && threadId === 'home-a' ? [{ id: 'tab-a', url: 'https://example.com/', title: 'Example', loading: false, canGoBack: false, canGoForward: false }] : [],
        selectedId: hasHomeABrowserTab && threadId === 'home-a' ? 'tab-a' : null
      }),
      open: async (threadId: string) => ({ profileId: useAppStore.getState().profileId, threadId, tabs: [], selectedId: null }),
      select: async (threadId: string) => ({ profileId: useAppStore.getState().profileId, threadId, tabs: [], selectedId: null }),
      close: async (threadId: string) => ({ profileId: useAppStore.getState().profileId, threadId, tabs: [], selectedId: null }),
      navigate: async () => {},
      history: async () => {},
      control: async (threadId: string) => ({ profileId: useAppStore.getState().profileId, threadId, tabs: [], selectedId: null }),
      place: async () => {},
      onState: () => () => {}
    }
  }
  useAppStore.getState().activateProfile(P1)
  useAppStore.setState({
    activeThreadId: null,
    sidebarMode: 'projects',
    mainAreaOpen: false,
    mainAreaWidth: null,
    mainView: 'browser',
    openedSurfaceKinds: [],
    viewedPullRequest: null,
    sideCardOn: true,
    sideCardOverlayOpen: false,
    panelByThread: {},
    botPanelById: {}
  })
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
  useBotTerminals.setState({ terminals: {}, front: null })
  forgetBotSides()
  delete (window as unknown as { mousse?: unknown }).mousse
})

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

describe('per-thread workspace persistence', () => {
  it('saves open state, view, width, and info card preference per thread and restores after reload', () => {
    useAppStore.setState({ activeThreadId: 't1', mainAreaOpen: true, mainView: 'git', openedSurfaceKinds: ['git'], mainAreaWidth: 520, sideCardOn: false })
    // Switch to t2: t2 gets defaults; t1 keeps its saved preferences.
    useAppStore.setState({ activeThreadId: 't2' })
    expect(useAppStore.getState()).toMatchObject({
      mainAreaOpen: false,
      mainView: 'browser',
      mainAreaWidth: null,
      sideCardOn: true
    })
    useAppStore.setState({ mainAreaOpen: false, sideCardOn: false, mainAreaWidth: 610 })

    // Switch back to t1: t1's own preferences come back; t2's are saved in localStorage.
    useAppStore.setState({ activeThreadId: 't1' })
    expect(useAppStore.getState()).toMatchObject({
      mainAreaOpen: true,
      mainView: 'git',
      mainAreaWidth: 520,
      sideCardOn: false
    })

    // Simulate profile switch + reload from localStorage (transient overlay never persisted).
    useAppStore.setState({ sideCardOverlayOpen: true })
    const raw = JSON.parse(window.localStorage.getItem(keyOf(P1))!)
    expect(raw.sideCardOverlayOpen).toBeUndefined()
    useAppStore.getState().activateProfile(P2)
    expect(useAppStore.getState()).toMatchObject({
      mainAreaOpen: false,
      mainAreaWidth: null,
      sideCardOn: true,
      panelByThread: {}
    })
    useAppStore.getState().activateProfile(P1)
    useAppStore.setState({ activeThreadId: 't1' })
    expect(useAppStore.getState()).toMatchObject({
      mainAreaOpen: true,
      mainView: 'git',
      mainAreaWidth: 520,
      sideCardOn: false
    })
    useAppStore.setState({ activeThreadId: 't2' })
    expect(useAppStore.getState()).toMatchObject({
      mainAreaOpen: false,
      mainView: 'browser',
      mainAreaWidth: 610,
      sideCardOn: false
    })
  })

  it('a new thread keeps the info card as in the thread it is opened from; other threads keep their own', () => {
    const row = (id: string, startedAt?: string) => ({ id, name: 'New thread', ...(startedAt ? { startedAt } : {}) }) as never
    const cardIn = (id: string | null, more = {}) => {
      useAppStore.setState({ activeThreadId: id, ...more })
      return useAppStore.getState().sideCardOn
    }
    const at = '2026-12-01T00:00:00.000Z'
    useAppStore.setState({
      threads: [row('closed', at), row('open', at), row('empty'), row('draft')],
      composerDrafts: { draft: 'half a question' },
      newChats: {},
      activeThreadId: 'closed',
      sideCardOn: false
    })
    // The blank composer, the thread made for it, and the chat its first message starts.
    expect(cardIn(null)).toBe(false)
    expect(cardIn('made', { threads: [...useAppStore.getState().threads, row('made')] })).toBe(false)
    expect(cardIn('sent', { newChats: { sent: { thread: row('sent') } } })).toBe(false)
    expect(cardIn('open')).toBe(true)
    // An empty thread that New thread opens again follows the thread left, both ways.
    expect(cardIn('empty')).toBe(true)
    expect(cardIn('closed')).toBe(false)
    expect(cardIn('empty')).toBe(false)
    expect(cardIn('open')).toBe(true)
    expect(cardIn('empty')).toBe(true)
    // A draft with text is a thread of its own.
    expect(cardIn('closed')).toBe(false)
    expect(cardIn('draft')).toBe(true)
  })

  it('loads legacy workspaces missing width, sideCardOn, and botPanelById with defaults', () => {
    window.localStorage.setItem(keyOf(P2), JSON.stringify({
      mainView: 'files',
      mainAreaOpen: true,
      openedSurfaceKinds: ['files'],
      panelThreadId: 'legacy-1',
      panelByThread: {}
    }))
    useAppStore.getState().activateProfile(P2)
    useAppStore.setState({ activeThreadId: 'legacy-1' })
    expect(useAppStore.getState()).toMatchObject({
      mainAreaOpen: true,
      mainView: 'files',
      mainAreaWidth: null,
      sideCardOn: true,
      botPanelById: {}
    })
  })
})

describe('the pull requests and issues open in a thread', () => {
  const page = (number: number, kind?: 'issue') => ({ host: 'github.com', nameWithOwner: 'acme/app', number, ...(kind ? { kind } : {}) })
  const tabs = () => {
    const { openedSurfaceKinds: opened, openPullRequests, viewedPullRequest } = useAppStore.getState()
    return surfaceTabItems({ opened, terminals: [], documents: [], pullRequests: openPullRequestTabs({ openPullRequests, viewedPullRequest }) }).map(({ label }) => label)
  }

  it('come back with it after a reload, and not in another thread', () => {
    useAppStore.setState({ activeThreadId: 't1', mainAreaOpen: true })
    for (const open of [{ ...page(7), title: 'Fix the lamp' }, { ...page(9, 'issue'), title: 'The door' }]) {
      useAppStore.setState((state) => withPullRequestOpen(state, open))
      useAppStore.getState().openSurfaceKind('pullRequest')
    }
    useAppStore.setState({ activeThreadId: 't2' })
    expect(tabs()).toEqual([])
    useAppStore.getState().activateProfile(P2)
    useAppStore.getState().activateProfile(P1)
    useAppStore.setState({ activeThreadId: 't1' })
    expect(tabs()).toEqual(['GitHub', '#7 Fix the lamp', '#9 The door'])
    expect(useAppStore.getState()).toMatchObject({ mainView: 'pullRequest', viewedPullRequest: page(9, 'issue') })
  })

  it('a panel saved before they had tabs comes back with the one it showed, or with the lists', () => {
    window.localStorage.setItem(keyOf(P2), JSON.stringify({
      mainView: 'pullRequest', mainAreaOpen: true, openedSurfaceKinds: ['git', 'pullRequest'], panelThreadId: 'old', viewedPullRequest: page(7),
      panelByThread: { older: { open: true, view: 'pullRequest', openedSurfaceKinds: ['pullRequest'] } }
    }))
    useAppStore.getState().activateProfile(P2)
    useAppStore.setState({ activeThreadId: 'old' })
    expect(tabs()).toEqual(['Changes', 'GitHub', '#7'])
    expect(useAppStore.getState().viewedPullRequest).toEqual(page(7))
    useAppStore.setState({ activeThreadId: 'older' })
    expect(tabs()).toEqual(['GitHub'])
    expect(useAppStore.getState()).toMatchObject({ mainView: 'pullRequest', viewedPullRequest: null })
  })
})

describe('per-bot workspace persistence', () => {
  let latestSide: ReturnType<typeof useBotSidePanel> | undefined
  let latestWidth: number | null = null
  let setWidth: ((width: number | null) => void) | undefined
  function Harness({ bot }: { bot: BotSummary }) {
    latestSide = useBotSidePanel(bot.id)
    ;[latestWidth, setWidth] = useBotPanelWidth(bot.id)
    return createElement(BotSidePanel, { bot, state: latestSide, folder: null, file: null, onFile: () => {} })
  }

  it('persists bot open state, durable view, and width per profile without mutating the active thread', async () => {
    hasHomeABrowserTab = true
    useAppStore.setState({ activeThreadId: 'thread-x', mainAreaOpen: true, mainView: 'git', mainAreaWidth: 500, sideCardOn: false, sidebarMode: 'chats' })
    const threadBefore = {
      activeThreadId: useAppStore.getState().activeThreadId,
      mainAreaOpen: useAppStore.getState().mainAreaOpen,
      mainView: useAppStore.getState().mainView,
      mainAreaWidth: useAppStore.getState().mainAreaWidth,
      sideCardOn: useAppStore.getState().sideCardOn
    }

    act(() => root.render(createElement(Harness, { bot: botA })))
    await settle()
    expect(latestWidth).toBe(DEFAULT_BOT_PANEL_WIDTH)
    act(() => {
      latestSide!.pick('files')
      latestSide!.show('browser')
      setWidth!(460)
    })
    await settle()
    expect(latestSide!.tabs.map((tab) => tab.view)).toEqual(['browser', 'files'])
    expect(latestSide!.view).toBe('browser')
    expect(useAppStore.getState().botPanelById['bot-a']?.width).toBe(460)

    // Switching to bot B shows B's own defaults; returning to bot A preserves both tabs in order.
    act(() => root.render(createElement(Harness, { bot: botB })))
    await settle()
    expect(latestSide!.open).toBe(false)
    expect(latestWidth).toBe(DEFAULT_BOT_PANEL_WIDTH)

    act(() => root.render(createElement(Harness, { bot: botA })))
    await settle()
    expect(latestSide!.open).toBe(true)
    expect(latestSide!.tabs.map((tab) => tab.view)).toEqual(['browser', 'files'])
    expect(latestSide!.view).toBe('browser')

    // Thread state stayed completely untouched while working in Chats.
    expect({
      activeThreadId: useAppStore.getState().activeThreadId,
      mainAreaOpen: useAppStore.getState().mainAreaOpen,
      mainView: useAppStore.getState().mainView,
      mainAreaWidth: useAppStore.getState().mainAreaWidth,
      sideCardOn: useAppStore.getState().sideCardOn
    }).toEqual(threadBefore)

    // Simulate reload via profile switch and back: bot A restores ordered durable tabs and width.
    act(() => root.render(createElement('div')))
    useAppStore.getState().activateProfile(P2)
    expect(useAppStore.getState().botPanelById).toEqual({})
    useAppStore.getState().activateProfile(P1)
    act(() => root.render(createElement(Harness, { bot: botA })))
    await settle()
    expect(latestSide!.open).toBe(true)
    expect(latestSide!.tabs.map((tab) => tab.view)).toEqual(['browser', 'files'])
    expect(latestSide!.view).toBe('browser')
    expect(latestWidth).toBe(460)
  })

  it('keeps two live terminals with the second active across bot switches, without persisting terminal ids', async () => {
    useBotTerminals.setState({
      terminals: {
        'term-1': { id: 'term-1', botId: botA.id, node: null, ptyId: 'p1', cwd: '/tmp' },
        'term-2': { id: 'term-2', botId: botA.id, node: null, ptyId: 'p2', cwd: '/tmp' }
      } as never,
      front: null
    })
    act(() => root.render(createElement(Harness, { bot: botA })))
    await settle()
    expect(latestSide!.tabs.map((tab) => tab.terminal)).toEqual(['term-1', 'term-2'])
    act(() => latestSide!.select(latestSide!.tabs[1]!.id))
    await settle()
    expect(latestSide!.tabs.find((tab) => tab.id === latestSide!.active)?.terminal).toBe('term-2')

    // Serialized workspace never writes terminal ids.
    const savedRaw = window.localStorage.getItem(keyOf(P1)) ?? ''
    expect(savedRaw).not.toContain('term-1')
    expect(savedRaw).not.toContain('term-2')

    // Switch bots and return: both live terminals keep their order and term-2 stays selected.
    act(() => root.render(createElement(Harness, { bot: botB })))
    await settle()
    act(() => root.render(createElement(Harness, { bot: botA })))
    await settle()
    expect(latestSide!.open).toBe(true)
    expect(latestSide!.tabs.map((tab) => tab.terminal)).toEqual(['term-1', 'term-2'])
    expect(latestSide!.tabs.find((tab) => tab.id === latestSide!.active)?.terminal).toBe('term-2')
  })

  it('preserves an open empty picker when switching bots', async () => {
    act(() => root.render(createElement(Harness, { bot: botA })))
    await settle()
    act(() => latestSide!.toggle())
    await settle()
    expect(latestSide!.open).toBe(true)
    expect(latestSide!.view).toBeNull()

    act(() => root.render(createElement(Harness, { bot: botB })))
    await settle()
    expect(latestSide!.open).toBe(false)

    act(() => root.render(createElement(Harness, { bot: botA })))
    await settle()
    expect(latestSide!.open).toBe(true)
    expect(latestSide!.view).toBeNull()
  })

  it('never resurrects transient terminal, thread, or extensionPanel sessions from saved workspace', () => {
    window.localStorage.setItem(keyOf(P2), JSON.stringify({
      botPanelById: {
        'bot-t': { open: true, tabs: [{ id: 1, view: 'terminal', terminal: 'term-dead' }, { id: 2, view: 'files' }], active: 1, width: 420 },
        'bot-th': { open: true, tabs: [{ id: 1, view: 'thread' }], active: 1, width: 430 },
        'bot-ext': { open: true, tabs: [{ id: 1, view: 'extensionPanel', session: 'ext-dead' }], active: 1, width: 440 }
      }
    }))
    useAppStore.getState().activateProfile(P2)
    expect(useAppStore.getState().botPanelById).toEqual({
      'bot-t': { open: true, tabs: [{ id: 2, view: 'files' }], active: 2, width: 420 },
      'bot-th': { open: true, width: 430 },
      'bot-ext': { open: true, width: 440 }
    })
  })
})
