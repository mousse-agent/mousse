// @vitest-environment jsdom
/**
 * A bot's in-app tab in this window: a bot run's tab request (or its own `browser_tabs` new) opens a tab of the bot's
 * home thread in the bot's own partition, even with no thread on screen and the Browser panel never opened; and a
 * deleted bot's tabs close before its data is erased.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserPanelDock } from '../../src/renderer/components/BrowserDock'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { botBrowserPartition } from '../../src/shared/browser/botTabs'
import type { BrowserTabRequests } from '../../src/shared/browser/tabRequests'
import type { InAppBrowserTabCommand } from '../../src/shared/browser/inApp'

vi.mock('../../src/renderer/components/FilesPanel', () => ({ FilesPanel: () => null }))
vi.mock('../../src/renderer/components/ProjectTerminalPanel', () => ({ ProjectTerminalPanel: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

const profileId = '22222222-2222-4222-8222-222222222222'
const HOME = '33333333-3333-4333-8333-333333333333'
let root: Root
let host: HTMLElement
let access: BrowserTabRequests
let request: ReturnType<typeof vi.fn>
let tabCommand: (command: InAppBrowserTabCommand) => void
let purge: ReturnType<typeof vi.fn>

beforeEach(() => {
  access = { tabRequests: [] }
  tabCommand = () => {}
  request = vi.fn(async () => access)
  purge = vi.fn(async () => 1)
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request },
    browser: { purgeDeletedBots: purge },
    inAppBrowser: {
      registerTab: vi.fn(async () => ({ uiTabId: 'ui' })),
      onState: () => () => {},
      onTabCommand: (listener: (command: InAppBrowserTabCommand) => void) => { tabCommand = listener; return () => {} }
    }
  }
  useAppStore.setState({
    profileId, activeThreadId: null, sidebarMode: 'projects', mainView: 'files', mainAreaOpen: true,
    openedSurfaceKinds: ['files'], browserTabs: [], browserActiveTabByThread: {}, turnStates: {}
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const settle = () => act(async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) })
const partitions = () => [...host.querySelectorAll('webview')].map((webview) => webview.getAttribute('partition'))

describe('a bot\'s in-app tab', () => {
  it('opens in the bot\'s own partition when its run asks, though the Browser panel was never opened', async () => {
    access = { tabRequests: [{ requestId: 'request_1', threadId: HOME, bot: true }] }
    act(() => root.render(createElement(BrowserPanelDock)))
    await vi.waitFor(async () => {
      await settle()
      expect(useAppStore.getState().browserTabs).toEqual([expect.objectContaining({ ownerThreadId: HOME, bot: true })])
    })
    await vi.waitFor(async () => { await settle(); expect(partitions()).toEqual([botBrowserPartition(profileId, HOME)]) })
    // The window tells the service it is on screen, so the bot uses its in-app tabs rather than a background browser.
    expect(request).toHaveBeenCalledWith('browser.tabRequests', { profileId, visible: true })
  })

  it('a tab the bot opens itself (browser_tabs new) is in its partition too; a thread\'s tab is not', async () => {
    useAppStore.getState().addBrowserTab('thread_x')
    act(() => root.render(createElement(BrowserPanelDock)))
    await settle()
    act(() => tabCommand({ kind: 'open', requestId: 'open_1', threadId: HOME, activate: false, bot: true }))
    await settle()
    expect(partitions()).toEqual([`persist:mousse-profile-${profileId}`, botBrowserPartition(profileId, HOME)])
  })

  it('a deleted bot\'s tabs close, then its data is erased', async () => {
    useAppStore.getState().addBrowserTab(HOME, { bot: true })
    access = { tabRequests: [], botPurges: [botBrowserPartition(profileId, HOME)!] }
    act(() => root.render(createElement(BrowserPanelDock)))
    await vi.waitFor(async () => { await settle(); expect(useAppStore.getState().browserTabs).toEqual([]) })
    // A closed tab keeps its page for a moment: its data is erased only once that page is gone.
    expect(purge).not.toHaveBeenCalled()
    await vi.waitFor(async () => { await settle(); expect(purge).toHaveBeenCalled() }, { timeout: 4_000 })
    expect(document.querySelector('webview')).toBeNull()
  })
})
