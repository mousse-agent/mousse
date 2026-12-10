// @vitest-environment jsdom
/**
 * A bot's own browser in the app's Browser panel (`botBrowser`): only its home thread's tabs show, a new one opens in
 * its partition, nothing offers to share its tabs with every thread, and switching between it and a thread keeps every
 * page's guest where it is (none reloads).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MainViewPanel } from '../../src/renderer/components/MainViewPanel'
import { MainViewTabs } from '../../src/renderer/components/MainViewTabs'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { botHasNativeBrowser, openBotBrowserPanel, type BotBrowserScope } from '../../src/renderer/lib/botNativeBrowser'
import { botBrowserPartition } from '../../src/shared/browser/botTabs'

vi.mock('../../src/renderer/components/FilesPanel', () => ({ FilesPanel: () => null }))
vi.mock('../../src/renderer/components/ProjectTerminalPanel', () => ({ ProjectTerminalPanel: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

const profileId = '22222222-2222-4222-8222-222222222222'
const HOME = '33333333-3333-4333-8333-333333333333'
const THREAD = 'thread_x'
const scope: BotBrowserScope = { botId: 'noobesh', homeThreadId: HOME }
let root: Root
let host: HTMLElement

beforeEach(() => {
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request: vi.fn(async () => ({ tabRequests: [] })) },
    browser: { purgeDeletedBots: vi.fn(async () => 0) },
    inAppBrowser: {
      registerTab: vi.fn(async () => ({ uiTabId: 'ui' })),
      onState: () => () => {},
      onTabCommand: () => () => {}
    }
  }
  useAppStore.setState({
    profileId, activeThreadId: THREAD, sidebarMode: 'projects', mainView: 'browser', mainAreaOpen: true,
    openedSurfaceKinds: ['browser'], browserTabs: [], browserActiveTabByThread: {}, turnStates: {}, botBrowserPanel: null
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

// The Browser panel is its own chunk: it shows once that loads.
const settle = () => vi.waitFor(async () => {
  await act(async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(host.querySelector('.browser-panel')).not.toBeNull()
})
const render = (botBrowser: BotBrowserScope | null) => act(() => root.render(createElement('div', null,
  createElement(MainViewTabs, { botBrowser }), createElement(MainViewPanel, { botBrowser }))))
const tabLabels = () => [...host.querySelectorAll('.main-view-tab .main-view-tab-label')].map((label) => label.textContent)
const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.getAttribute('aria-label') === label || element.textContent?.trim() === label)
const webviews = () => new Map([...host.querySelectorAll('webview')].map((webview) => [webview.getAttribute('data-browser-tab-id'), webview]))

function seed() {
  const store = useAppStore.getState()
  const own = store.addBrowserTab(THREAD)
  store.updateBrowserTab(own, { url: 'https://docs.example.com/', title: 'Docs' })
  const kept = store.addBrowserTab(THREAD)
  store.updateBrowserTab(kept, { url: 'https://kept.example.com/', title: 'Kept', ownerThreadId: null })
  const bot = store.addBrowserTab(HOME, { bot: true })
  store.updateBrowserTab(bot, { url: 'https://mail.example.com/', title: 'Mail' })
  store.setActiveBrowserTab(THREAD, own)
  return { own, kept, bot }
}

describe('a bot\'s browser in the Browser panel', () => {
  it('shows only its home thread\'s tabs, with no element picker and no "Keep tab in every thread"', async () => {
    seed()
    render(scope)
    await settle()
    expect(tabLabels()).toEqual(['Mail'])
    expect(host.querySelector<HTMLInputElement>('.browser-url-input')!.value).toBe('https://mail.example.com/')
    expect(button('Point and click to select element')).toBeUndefined()
    await act(async () => button('Browser menu')!.click())
    expect(document.body.textContent).toContain('Hard reload')
    expect(document.body.textContent).not.toContain('Keep tab in every thread')
    // Clearing reaches the owner's session, not the bot's partition: a bot's tab offers neither.
    expect(document.body.textContent).not.toContain('Clear cookies')
    expect(document.body.textContent).not.toContain('Clear cache')
  })

  it('its tab strip is a tab list: the shown tab selected, arrow keys move between tabs and show them', async () => {
    const { bot } = seed()
    const second = useAppStore.getState().addBrowserTab(HOME, { bot: true })
    useAppStore.getState().setActiveBrowserTab(HOME, bot)
    render(scope)
    await settle()
    const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role=tablist] [role=tab]')]
    expect(tabs.map((tab) => tab.getAttribute('aria-selected'))).toEqual(['true', 'false'])
    expect(tabs[0]!.getAttribute('aria-controls')).toBe(host.querySelector('[role=tabpanel]')!.id)
    await act(async () => { tabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })) })
    expect(useAppStore.getState().browserActiveTabByThread[HOME]).toBe(second)
  })

  it('a bot\'s tab shown in a thread offers no "Keep tab in every thread" either', async () => {
    const { bot } = seed()
    useAppStore.setState({ activeThreadId: HOME })
    // Each thread keeps whether its panel is open: this one's is.
    useAppStore.setState({ mainAreaOpen: true })
    useAppStore.getState().setActiveBrowserTab(HOME, bot)
    render(null)
    await settle()
    await act(async () => button('Browser menu')!.click())
    expect(document.body.textContent).toContain('Hard reload')
    expect(document.body.textContent).not.toContain('Keep tab in every thread')
  })

  it('+ opens a tab of its home thread in its partition', async () => {
    seed()
    render(scope)
    await settle()
    await act(async () => button('New tab in The bot\'s browser')!.click())
    await settle()
    const tabs = useAppStore.getState().browserTabs.filter((tab) => tab.ownerThreadId === HOME)
    expect(tabs).toHaveLength(2)
    expect(tabs.every((tab) => tab.bot)).toBe(true)
    const shown = useAppStore.getState().browserActiveTabByThread[HOME]
    expect(webviews().get(shown!)?.getAttribute('partition')).toBe(botBrowserPartition(profileId, HOME))
  })

  it('opening it with no tabs yet opens one in its partition, to sign in there', async () => {
    openBotBrowserPanel({ id: 'noobesh', homeThreadId: HOME })
    expect(useAppStore.getState().botBrowserPanel).toEqual(scope)
    render(scope)
    await settle()
    expect([...webviews().values()].map((webview) => webview.getAttribute('partition'))).toEqual([botBrowserPartition(profileId, HOME)])
  })

  it('switching between the bot and a thread keeps every page\'s guest in place', async () => {
    const { own, bot } = seed()
    render(null)
    await settle()
    expect(tabLabels()).toEqual(['Docs', 'Kept'])
    render(scope)
    await settle()
    const before = webviews()
    expect(before.get(own)).toBeDefined()
    expect(before.get(bot)?.getAttribute('partition')).toBe(botBrowserPartition(profileId, HOME))
    render(null)
    await settle()
    render(scope)
    await settle()
    const after = webviews()
    // The same elements, never moved or made again: a guest moved or remade loads its page anew.
    expect(after.get(own)).toBe(before.get(own))
    expect(after.get(bot)).toBe(before.get(bot))
    expect(after.get(bot)!.isConnected).toBe(true)
  })

  it('shows whatever the active thread\'s panel was, and only its own tabs of the home thread', async () => {
    seed()
    const store = useAppStore.getState()
    const ordinary = store.addBrowserTab(HOME)
    store.updateBrowserTab(ordinary, { url: 'https://other.example.com/', title: 'Other' })
    useAppStore.setState({ mainAreaOpen: false })
    render(scope)
    await settle()
    expect(tabLabels()).toEqual(['Mail'])
    await act(async () => button('Browser menu')!.click())
    expect(document.body.textContent).toContain('Hard reload')
    // The thread's own panel state is left as it was.
    expect(useAppStore.getState().mainAreaOpen).toBe(false)
  })

  it('closing its last tab closes the panel', async () => {
    seed()
    useAppStore.setState({ botBrowserPanel: scope })
    render(scope)
    await settle()
    await act(async () => button('Close Mail')!.click())
    expect(useAppStore.getState().botBrowserPanel).toBeNull()
    expect(useAppStore.getState().browserTabs.some((tab) => tab.ownerThreadId === HOME)).toBe(false)
  })
})

describe('which bots browse in in-app tabs', () => {
  it('a bot of this computer does; another computer\'s, or one in its browser without a window, is watched as pictures', () => {
    expect(botHasNativeBrowser({ homeThreadId: HOME }, undefined, profileId)).toBe(true)
    expect(botHasNativeBrowser({ homeThreadId: HOME, lives: { node: 'n', name: 'Studio' } } as never, undefined, profileId)).toBe(false)
    expect(botHasNativeBrowser({ homeThreadId: HOME }, { background: 'Works without a window.' }, profileId)).toBe(false)
    expect(botHasNativeBrowser({}, undefined, profileId)).toBe(false)
  })
})
