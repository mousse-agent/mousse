// @vitest-environment jsdom
/**
 * Pages and panels that are not on the first paint load as their own chunks (lib/lazySurfaces). They still
 * render where they did, once their chunk arrives, and each one's import resolves to the component it names.
 * A chunk that fails to load shows a retryable state in its place instead of blanking the window.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
vi.mock('../../src/renderer/components/ui/Toast', () => ({ ToastHost: () => null }))
vi.mock('../../src/renderer/components/ThreadsSidebar', () => ({ ThreadsSidebar: stub('threads-sidebar') }))
vi.mock('../../src/renderer/components/OrchestratorChat', () => ({ OrchestratorChat: stub('conversation') }))
vi.mock('../../src/renderer/components/MainViewTabs', () => ({ MainViewTabs: () => null }))
vi.mock('../../src/renderer/components/sideCard/ThreadSideCard', () => ({ ThreadSideCard: () => null }))
vi.mock('../../src/renderer/components/QuickActionEditor', () => ({ QuickActionEditorHost: () => null }))
vi.mock('../../src/renderer/components/WorkspaceLoading', () => ({ WorkspaceLoading: () => null }))
vi.mock('../../src/renderer/commands/useAppCommands', () => ({ useAppCommands: () => {} }))
vi.mock('../../src/renderer/commands/useCommandShortcuts', () => ({ useCommandShortcuts: () => {} }))
// The split-out surfaces, reached only through their dynamic imports.
vi.mock('../../src/renderer/components/AutomationsPage', () => ({ AutomationsPage: stub('automations-page') }))
vi.mock('../../src/renderer/components/SubscriptionUsagePage', () => ({ SubscriptionUsagePage: stub('usage-page') }))
vi.mock('../../src/renderer/components/chats/ChatWorkspace', () => ({ ChatWorkspace: stub('chats') }))
vi.mock('../../src/renderer/components/bots/NewBotDialog', () => ({ NewBotDialogHost: stub('new-bot') }))
vi.mock('../../src/renderer/components/SettingsPage', () => ({ SettingsPage: stub('settings') }))
// The Files tab handles file links once it has mounted, as the real one does.
const fileLinks = vi.hoisted(() => [] as unknown[])
vi.mock('../../src/renderer/components/FilesPanel', async () => {
  const { createElement: element, useEffect } = await import('react')
  const { registerFileLinkOpener } = await import('../../src/renderer/services/fileLinks')
  const openSequence = { current: 0 }
  return {
    FilesPanel: () => {
      // Like the real tab: an open waits for the files root, and one that starts meanwhile replaces it.
      useEffect(() => registerFileLinkOpener(async (detail) => {
        const sequence = ++openSequence.current
        await new Promise((done) => setTimeout(done, 0))
        if (openSequence.current === sequence) fileLinks.push(detail)
      }), [])
      return element('div', { 'data-testid': 'files' })
    }
  }
})
// Reloading is the person's choice; here it only records that it was asked for.
const reloads = vi.hoisted(() => ({ count: 0, outcome: 'reloaded' as 'reloaded' | 'unsaved' }))
vi.mock('../../src/renderer/services/reloadWindow', () => ({
  reloadWindow: async () => { reloads.count += 1; return reloads.outcome },
  registerAutosaveFlush: () => () => {}
}))
vi.mock('../../src/renderer/components/ProjectTerminalPanel', () => ({ ProjectTerminalPanel: stub('terminal') }))
vi.mock('../../src/renderer/components/BrowserPanel', () => ({ BrowserPanel: stub('browser') }))
vi.mock('../../src/renderer/components/changes/ChangesPanel', () => ({ ChangesPanel: stub('changes') }))
vi.mock('../../src/renderer/components/PullRequestPanel', () => ({ PullRequestPanel: stub('pull-request') }))
vi.mock('../../src/renderer/components/DocumentPanel', () => ({ DocumentPanel: stub('documents') }))
vi.mock('../../src/renderer/components/sideChats/SideChatsPanel', () => ({ SideChatsPanel: stub('side-chats') }))

/** Every bridge call stays pending and every subscription returns a no-op unsubscribe. */
function pendingBridge(): unknown {
  const pending: Record<string, unknown> & (() => void) = Object.assign(() => {}, {})
  pending.then = () => pending
  pending.catch = () => pending
  pending.finally = () => pending
  const node = (): unknown => new Proxy(() => {}, {
    get: (_target, key) => (key === 'then' ? undefined : node()),
    apply: () => pending
  })
  return node()
}

const { default: App } = await import('../../src/renderer/App')
const { MainViewPanel } = await import('../../src/renderer/components/MainViewPanel')
const { BrowserPanelDock } = await import('../../src/renderer/components/BrowserDock')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useBotsStore } = await import('../../src/renderer/stores/botsStore')
const surfaces = await import('../../src/renderer/lib/lazySurfaces')
const { failedChunkUrl, lazyNamed, preloadWhenIdle } = await import('../../src/renderer/lib/lazyComponent')

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  ;(window as unknown as { mousse: unknown }).mousse = pendingBridge()
  useAppStore.setState({
    profileReady: true,
    workspaceReady: true,
    scheduledOpen: false,
    usageOpen: false,
    settingsOpen: false,
    sidebarMode: 'projects',
    threadsSidebarOpen: true,
    threadsSidebarWidth: 300,
    mainAreaOpen: true,
    mainAreaWidth: 640,
    activeThreadId: 'thread_a',
    mainView: 'git',
    openedSurfaceKinds: ['git'],
    projectTerminalTabs: [],
    browserTabs: [],
    documentTabs: []
  })
  useBotsStore.setState({ newBotOpen: false })
  surfaces.useKeptPanels.setState({ files: false, terminal: false, browser: false })
  fileLinks.length = 0
  reloads.count = 0
  reloads.outcome = 'reloaded'
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

describe('a chunk that fails to load', () => {
  const page = () => createElement('div', { 'data-testid': 'loaded' }, 'Loaded')
  const failingOnce = () => {
    const state = { attempts: 0 }
    const Page = lazyNamed(async () => {
      state.attempts += 1
      if (state.attempts === 1) throw new TypeError('Failed to fetch dynamically imported module')
      return { Page: page }
    }, 'Page')
    return { state, Page }
  }

  it("retries the failed chunk under a new URL only when it is one of the window's own files", () => {
    const base = 'file:///C:/app/out/renderer/index.html'
    const failed = (url: string) => new TypeError(`Failed to fetch dynamically imported module: ${url}`)
    expect(failedChunkUrl(failed('file:///C:/app/out/renderer/assets/SettingsPage-X1.js'), base))
      .toBe('file:///C:/app/out/renderer/assets/SettingsPage-X1.js')
    // A retry's own failure names the URL with its query; the chunk is the same.
    expect(failedChunkUrl(failed('file:///C:/app/out/renderer/assets/SettingsPage-X1.js?retry=2'), base))
      .toBe('file:///C:/app/out/renderer/assets/SettingsPage-X1.js')
    expect(failedChunkUrl(failed('https://example.com/assets/evil.js'), base)).toBeUndefined()
    expect(failedChunkUrl(new Error('offline'), base)).toBeUndefined()
    expect(failedChunkUrl('not an error', base)).toBeUndefined()
  })
})
