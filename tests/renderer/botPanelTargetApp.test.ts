// @vitest-environment jsdom
/**
 * #3033: one app panel for threads and bots. A bot's chat in Chats makes the bot the panel's target: the panel area
 * opens and closes with the bot's own tabs, keeps the bot's own width, takes the chat's place when its browser is full
 * screen, and never changes the thread's panel state or leaves Chats. Only one panel is mounted throughout.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitSetup } from '../../src/shared/gitSetup'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const stub = (testId: string) => () => createElement('div', { 'data-testid': testId })
// The composer's microphone needs audio APIs jsdom lacks; the warm start's composer is in App's own chunk.
vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/services/navigationGuards', () => ({ confirmNavigation: vi.fn(async () => true) }))
vi.mock('../../src/renderer/components/downloads/DownloadsIndicator', () => ({ DownloadsIndicator: () => null }))
vi.mock('../../src/renderer/components/TitleBar', () => ({ TitleBar: () => null }))
vi.mock('../../src/renderer/components/LinuxWindowResizeHandles', () => ({ LinuxWindowResizeHandles: () => null }))
vi.mock('../../src/renderer/components/CommandPalette', () => ({ CommandPalette: () => null }))
vi.mock('../../src/renderer/components/ThreadRenameDialog', () => ({ ThreadRenameDialog: () => null }))
vi.mock('../../src/renderer/components/ui/Toast', async (importOriginal) => ({ ...(await importOriginal<object>()), ToastHost: () => null }))
vi.mock('../../src/renderer/components/AutomationsPage', () => ({ AutomationsPage: () => null }))
vi.mock('../../src/renderer/components/ThreadsSidebar', () => ({ ThreadsSidebar: stub('threads-sidebar') }))
vi.mock('../../src/renderer/components/OrchestratorChat', () => ({ OrchestratorChat: stub('conversation') }))
// A bot's chat: binds the panel to its bot while `chat` says so, and draws its tabs into the panel's slot.
vi.mock('../../src/renderer/components/chats/ChatWorkspace', async () => {
  const { createElement: h, useLayoutEffect } = await import('react')
  const { createPortal } = await import('react-dom')
  const { usePanelTargetStore } = await import('../../src/renderer/stores/panelTargetStore')
  const { useChat } = await import('./botPanelTargetChat')
  function ChatWorkspace() {
    const chat = useChat()
    const slot = usePanelTargetStore((s) => s.slot)
    useLayoutEffect(() => {
      if (!chat) return
      usePanelTargetStore.getState().bind(chat)
      return () => usePanelTargetStore.getState().unbind(chat.botId)
    }, [chat])
    return h('div', { 'data-testid': 'chats' }, chat && slot ? createPortal(h('aside', { 'data-testid': 'bot-tabs' }, chat.botId), slot) : null)
  }
  return { ChatWorkspace, ChatDialogsHost: () => null }
})
vi.mock('../../src/renderer/components/FilesPanel', () => ({ FilesPanel: () => null }))
vi.mock('../../src/renderer/components/ProjectTerminalPanel', () => ({ ProjectTerminalPanel: () => null }))
vi.mock('../../src/renderer/components/sideCard/ThreadSideCard', () => ({ ThreadSideCard: () => null }))
vi.mock('../../src/renderer/components/QuickActionEditor', () => ({ QuickActionEditorHost: () => null }))
vi.mock('../../src/renderer/commands/useAppCommands', () => ({ useAppCommands: () => {} }))
vi.mock('../../src/renderer/commands/useCommandShortcuts', () => ({ useCommandShortcuts: () => {} }))

/** Every bridge call stays pending. */
let selected: ((payload: { id: string }) => void) | undefined
let openThread: ((threadId: string) => void) | undefined
function bridge(git?: {
  initial: GitSetup
  subscribe: (listener: (setup: GitSetup) => void) => void
  listProfiles: () => Promise<unknown>
  platform?: 'win32' | 'linux' | 'darwin'
  install?: () => Promise<boolean>
}): unknown {
  const pending: Record<string, unknown> & (() => void) = Object.assign(() => {}, {})
  pending.then = () => pending
  pending.catch = () => pending
  pending.finally = () => pending
  const node = (path: string): unknown => new Proxy(() => {}, {
    get: (_target, key) => {
      if (key === 'then') return undefined
      if (!path && key === 'platform' && git) return git.platform ?? 'win32'
      if (path === 'app' && key === 'installGit' && git?.install) return git.install
      if (path === 'app' && key === 'gitSetup' && git) return async () => git.initial
      if (path === 'app' && key === 'onGitSetupChanged' && git) return (listener: (setup: GitSetup) => void) => {
        git.subscribe(listener)
        return () => {}
      }
      if (path === 'profiles' && key === 'list' && git) return git.listProfiles
      if (path === 'threads' && key === 'onSelected') return (listener: typeof selected) => { selected = listener; return () => { selected = undefined } }
      if (path === 'app' && key === 'onOpenThread') return (listener: typeof openThread) => { openThread = listener; return () => { openThread = undefined } }
      if (path === 'threads' && key === 'select') return async () => undefined
      return node(String(key))
    },
    apply: () => pending
  })
  return node('')
}

const { default: App } = await import('../../src/renderer/App')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { usePanelTargetStore, DEFAULT_BOT_PANEL_WIDTH } = await import('../../src/renderer/stores/panelTargetStore')
const { setChat } = await import('./botPanelTargetChat')

let host: HTMLDivElement
let root: Root
const panel = () => host.querySelectorAll<HTMLElement>('main.main-area')
const panelOpen = () => !panel()[0]!.classList.contains('keep-mounted-layout-inactive')
const divider = () => host.querySelector<HTMLElement>('.resizer[aria-label="Resize panels"]')
const chats = () => host.querySelector<HTMLElement>('[data-testid="chats"]')!.closest<HTMLElement>('.keep-mounted-pane')!
const bot = (changes: Partial<{ open: boolean; fullScreen: boolean }> = {}) => ({ profileId: 'p1', botId: 'noobesh', homeThreadId: 'home_1', remote: false, open: true, fullScreen: false, ...changes })

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  ;(window as unknown as { mousse: unknown }).mousse = bridge()
  window.localStorage.clear()
  // The thread's own panel: open on Files at 600px, and none of that may change while the bot is the target.
  useAppStore.setState({ profileReady: true, workspaceReady: true, profileId: 'p1', threadsSidebarView: 'chats', threads: [], activeThreadId: 't1',
    mainView: 'files', mainAreaOpen: false, mainAreaWidth: 600, openedSurfaceKinds: ['files'] })
  useAppStore.getState().setSidebarMode('chats')
  usePanelTargetStore.setState({ bot: null, slot: null })
  setChat(null)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

describe('a bot as the app panel\'s target', () => {
  it('opens the one panel on the bot\'s tabs, at the bot\'s width, and hands it back to the thread unchanged', async () => {
    act(() => root.render(createElement(App)))
    await settle()
    // Chats with no bot chat: no panel shows (as before).
    expect(panel()).toHaveLength(1)
    expect(panelOpen()).toBe(false)
    act(() => setChat(bot()))
    await settle()
    expect(panel()).toHaveLength(1)
    expect(panelOpen()).toBe(true)
    // The bot's tabs are drawn inside the one panel; the thread's tab strip is not shown.
    const tabs = host.querySelector('[data-testid="bot-tabs"]')!
    expect(tabs.closest('main.main-area')).toBe(panel()[0])
    expect(panel()[0]!.querySelector('.main-view-tabs')).toBeNull()
    expect(panel()[0]!.style.width).toBe(`${DEFAULT_BOT_PANEL_WIDTH}px`)
    // Its divider moves the bot's width, kept per profile; the thread's stays.
    const row = { width: 1400, right: 1400, mainWidth: DEFAULT_BOT_PANEL_WIDTH }
    const sidebar = host.querySelector<HTMLElement>('aside.sidebar')!
    sidebar.getBoundingClientRect = () => ({ width: 0 }) as DOMRect
    chats().getBoundingClientRect = () => ({ width: row.width - row.mainWidth }) as DOMRect
    panel()[0]!.getBoundingClientRect = () => ({ right: row.right, width: row.mainWidth }) as DOMRect
    act(() => { divider()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })) })
    expect(panel()[0]!.style.width).toBe(`${DEFAULT_BOT_PANEL_WIDTH + 16}px`)
    expect(window.localStorage.getItem('mousse-profile-p1-mousse:bot-about-width')).toBe(String(DEFAULT_BOT_PANEL_WIDTH + 16))
    expect(useAppStore.getState()).toMatchObject({ mainAreaWidth: 600, mainAreaOpen: false, mainView: 'files', sidebarMode: 'chats' })
    // Closed from the bot's own tabs: the panel closes, the thread's panel state is untouched.
    act(() => setChat(bot({ open: false })))
    // It slides out, then stays mounted out of sight (its tabs keep their state).
    expect(panel()[0]!.classList.contains('is-closing')).toBe(true)
    await vi.waitFor(() => expect(panelOpen()).toBe(false))
    expect(host.querySelector('[data-testid="bot-tabs"]')).not.toBeNull()
    expect(useAppStore.getState()).toMatchObject({ mainAreaOpen: false, sidebarMode: 'chats' })
    // Leaving the bot's chat hands the panel back: the bot's tabs and the slot leave with it.
    act(() => setChat(bot()))
    await settle()
    act(() => setChat(null))
    await settle()
    expect(usePanelTargetStore.getState().bot).toBeNull()
    expect(host.querySelector('.bot-panel-slot')).toBeNull()
    expect(host.querySelector('[data-testid="bot-tabs"]')).toBeNull()
    expect(panel()).toHaveLength(1)
  })

  it('takes the chat\'s place while the bot\'s browser is full screen, with no divider, and puts it back after', async () => {
    act(() => root.render(createElement(App)))
    act(() => setChat(bot()))
    await settle()
    expect(divider()).not.toBeNull()
    act(() => setChat(bot({ fullScreen: true })))
    await settle()
    expect(panel()[0]!.classList.contains('is-fullscreen')).toBe(true)
    expect(chats().hidden).toBe(true)
    expect(divider()).toBeNull()
    act(() => setChat(bot()))
    await settle()
    expect(panel()[0]!.classList.contains('is-fullscreen')).toBe(false)
    expect(chats().hidden).toBe(false)
    expect(divider()).not.toBeNull()
  })

  it('a bot\'s chat bound under Projects does not take the thread\'s panel', async () => {
    act(() => useAppStore.setState({ sidebarMode: 'projects', mainAreaOpen: true }))
    act(() => root.render(createElement(App)))
    await settle()
    act(() => usePanelTargetStore.getState().bind(bot()))
    await settle()
    expect(panel()[0]!.style.width).toBe('600px')
    // The thread's panel shows: no slot for the bot's tabs in it.
    expect(host.querySelector('.bot-panel-slot')).toBeNull()
    act(() => usePanelTargetStore.getState().unbind('noobesh'))
  })
})

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}
