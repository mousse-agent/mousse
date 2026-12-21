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
import { DEFAULT_BOT_PANEL_WIDTH, useBotPanelWidth, usePanelTargetStore } from '../../src/renderer/stores/panelTargetStore'
import { BotSidePanel, forgetBotSides, useBotSidePanel } from '../../src/renderer/components/bots/BotSidePanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia

const P1 = 'prf_ws_one'
const P2 = 'prf_ws_two'
const keyOf = (profileId: string) => `mousse-profile-${profileId}-workspace`

const botA = { id: 'bot-a', name: 'Alpha', homeThreadId: 'home-a', unread: 0, createdAt: '2026-12-01T00:00:00.000Z' } as unknown as BotSummary
const botB = { id: 'bot-b', name: 'Beta', homeThreadId: 'home-b', unread: 0, createdAt: '2026-12-01T00:00:00.000Z' } as unknown as BotSummary

let root: Root
let host: HTMLElement
let slot: HTMLElement

beforeEach(() => {
  window.localStorage.clear()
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
  forgetBotSides()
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
      setWidth!(460)
    })
    await settle()
    expect(useAppStore.getState().botPanelById['bot-a']).toEqual({ open: true, view: 'files', width: 460 })

    // Switching to bot B shows B's own defaults.
    act(() => root.render(createElement(Harness, { bot: botB })))
    await settle()
    expect(latestSide!.open).toBe(false)
    expect(latestWidth).toBe(DEFAULT_BOT_PANEL_WIDTH)

    // Thread state stayed completely untouched while working in Chats.
    expect({
      activeThreadId: useAppStore.getState().activeThreadId,
      mainAreaOpen: useAppStore.getState().mainAreaOpen,
      mainView: useAppStore.getState().mainView,
      mainAreaWidth: useAppStore.getState().mainAreaWidth,
      sideCardOn: useAppStore.getState().sideCardOn
    }).toEqual(threadBefore)

    // Simulate reload via profile switch and back: bot A restores open on files at width 460.
    act(() => root.render(createElement('div')))
    useAppStore.getState().activateProfile(P2)
    expect(useAppStore.getState().botPanelById).toEqual({})
    useAppStore.getState().activateProfile(P1)
    act(() => root.render(createElement(Harness, { bot: botA })))
    await settle()
    expect(latestSide!.open).toBe(true)
    expect(latestSide!.view).toBe('files')
    expect(latestWidth).toBe(460)
  })

  it('never resurrects transient terminal, thread, or extensionPanel sessions from saved workspace', () => {
    window.localStorage.setItem(keyOf(P2), JSON.stringify({
      botPanelById: {
        'bot-t': { open: true, view: 'terminal', width: 420 },
        'bot-th': { open: true, view: 'thread', width: 430 },
        'bot-ext': { open: true, view: 'extensionPanel', width: 440 }
      }
    }))
    useAppStore.getState().activateProfile(P2)
    expect(useAppStore.getState().botPanelById).toEqual({
      'bot-t': { open: true, view: null, width: 420 },
      'bot-th': { open: true, view: null, width: 430 },
      'bot-ext': { open: true, view: null, width: 440 }
    })
  })
})
