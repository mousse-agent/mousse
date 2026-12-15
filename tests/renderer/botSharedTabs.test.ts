// @vitest-environment jsdom
/**
 * A bot of this computer and its owner share one list of in-app tabs, the bot's own partition's. Its side panel and the
 * preview above its chat's composer read that one list: each tab says who has it ("You" or the bot's name), the
 * toolbar's handover shares a tab with the bot or takes it back (and tells the bot's runs so, `setBotTab`), and the
 * preview shows the tab in front once it has a page, or any tab while the bot's browser works. Expand opens that tab.
 */
import { act, createElement, Fragment, useEffect, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BotSidePanel, useBotSidePanel } from '../../src/renderer/components/bots/BotSidePanel'
import { BotPanelSlot } from '../../src/renderer/components/bots/BotPanelSlot'
import { BotBrowserPreview } from '../../src/renderer/components/bots/BotBrowser'
import { BrowserPanelDock } from '../../src/renderer/components/BrowserDock'
import { useBrowserDock } from '../../src/renderer/lib/browserDock'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { usePanelTargetStore } from '../../src/renderer/stores/panelTargetStore'
import { useBotsStore } from '../../src/renderer/stores/botsStore'
import { setBotBrowserTransport, useBotBrowser, useBotBrowserStore } from '../../src/renderer/stores/botBrowserStore'
import { setThreadBrowserTransport, useThreadBrowserStore } from '../../src/renderer/stores/threadBrowserStore'
import type { BotBrowserView } from '../../src/shared/bots/personal/browser'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { InAppBrowserTabCommand } from '../../src/shared/browser/inApp'

vi.mock('../../src/renderer/components/bots/BotAboutPanel', () => ({ BotAboutPanel: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

const PROFILE = '22222222-2222-4222-8222-222222222222'
const HOME = '33333333-3333-4333-8333-333333333333'
const quiet = { id: 'quiet', name: 'Quiet', homeThreadId: HOME } as unknown as BotSummary
let root: Root
let host: HTMLElement
let botView: BotBrowserView | undefined
/** Holds the bot's browser state until it settles (its view still on its way). */
let botGate: Promise<void> | undefined
let setBotTab: ReturnType<typeof vi.fn>
let captureTab: ReturnType<typeof vi.fn>
const threadInitial = useThreadBrowserStore.getInitialState()
const botInitial = useBotBrowserStore.getInitialState()
const botsInitial = useBotsStore.getState()
const panelTargetInitial = usePanelTargetStore.getInitialState()
const realRect = HTMLElement.prototype.getBoundingClientRect

function SidePanel({ bot }: { bot: BotSummary }) {
  const side = useBotSidePanel(bot.id)
  const browser = useBotBrowser(bot.id)
  useEffect(() => { side.show('browser') }, [])
  return createElement('div', { className: 'app-workspace' },
    createElement(Fragment, null, createElement(BotSidePanel, { bot, state: side, browser, folder: null, file: null, onFile: () => undefined }), createElement(BotPanelSlot)),
    createElement(BrowserPanelDock))
}

function Preview({ bot }: { bot: BotSummary }) {
  const anchor = useRef<HTMLDivElement>(null)
  return createElement('div', { ref: anchor }, createElement(BotBrowserPreview, { bot, anchor }))
}

beforeEach(() => {
  usePanelTargetStore.setState(panelTargetInitial)
  // A bot's chat is the panel's target only while Chats is on screen.
  useAppStore.setState({ sidebarMode: 'chats' })
  botView = { open: false, control: 'bot', activations: [] }
  botGate = undefined
  setBotTab = vi.fn(async () => undefined)
  captureTab = vi.fn(async () => ({ data: '/9j/TAB', width: 480, height: 300 }))
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request: vi.fn(async () => ({ tabRequests: [] })) },
    browser: { onViewFrame: () => () => {}, purgeDeletedBots: vi.fn(async () => 0) },
    personalBots: { onBrowserFrame: () => () => {} },
    inAppBrowser: {
      registerTab: vi.fn(async () => ({ uiTabId: 'ui' })), setTabOwner: vi.fn(async () => undefined), selectTab: vi.fn(async () => undefined),
      setBotTab, captureTab, onState: () => () => {},
      onTabCommand: (_listener: (command: InAppBrowserTabCommand) => void) => () => {}
    }
  }
  setThreadBrowserTransport((async (method: string) => (method === 'browser.view.unwatch' ? { ok: true } : { browser: undefined })) as never)
  setBotBrowserTransport((async (method: string) => {
    await botGate
    return method === 'bots.browser.unwatch' ? { ok: true } : { browser: botView }
  }) as never)
  useAppStore.setState({ profileId: PROFILE, activeThreadId: null, browserTabs: [], browserActiveTabByThread: {}, turnStates: {} })
  useBotsStore.setState({ bots: [quiet] } as never)
  useBrowserDock.setState({ claim: null })
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.classList.contains('browser-dock-slot')) return { left: 600, top: 40, width: 380, height: 600, right: 980, bottom: 640, x: 600, y: 40, toJSON() {} } as DOMRect
    return realRect.call(this)
  }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => { (await import('../../src/renderer/components/bots/BotSidePanel')).forgetBotSides() })

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setThreadBrowserTransport(null)
  setBotBrowserTransport(null)
  useThreadBrowserStore.setState(threadInitial)
  useBotBrowserStore.setState(botInitial)
  useBotsStore.setState(botsInitial)
  HTMLElement.prototype.getBoundingClientRect = realRect
})

const strip = () => [...host.querySelectorAll('.bot-side-tabs .main-view-tab')]
const owners = () => Object.fromEntries(strip().map((entry) => [entry.querySelector('.main-view-tab-label')!.textContent, entry.querySelector('.main-view-tab-owner')?.textContent]))
const button = (name: string) => [...host.querySelectorAll('button')].find((entry) => entry.textContent === name || entry.getAttribute('aria-label') === name)
const settle = () => vi.waitFor(async () => {
  await act(async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(host.querySelector('.browser-panel')).not.toBeNull()
})
const flush = () => act(async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) })
function opened(title: string | null, botHolder?: 'bot' | 'user') {
  const store = useAppStore.getState()
  const id = store.addBrowserTab(HOME, { bot: true })
  if (title) store.updateBrowserTab(id, { url: `https://${title.toLowerCase()}.example.com/`, title })
  if (botHolder) store.updateBrowserTab(id, { botHolder })
  return id
}
/** The tab's webview loads its page and registers, as a guest does. */
function ready(id: string) {
  const webview = host.querySelector<HTMLElement>(`webview[data-browser-tab-id="${id}"]`)!
  Object.assign(webview, {
    getURL: () => tabOf(id).url, getTitle: () => tabOf(id).title, canGoBack: () => false, canGoForward: () => false,
    isLoading: () => false, setZoomFactor: () => {}, getWebContentsId: () => 7
  })
  act(() => { webview.dispatchEvent(new Event('dom-ready')) })
}
const tabOf = (id: string) => useAppStore.getState().browserTabs.find((entry) => entry.id === id)!

describe("a bot's side panel and its owner share one tab list", () => {
  it('labels each tab with who has it: You for a tab its owner opened or took back, the bot for one it has', async () => {
    const mine = opened('Mail')
    opened('Bank', 'bot')
    opened('Docs', 'user')
    act(() => useAppStore.getState().setActiveBrowserTab(HOME, mine))
    act(() => root.render(createElement(SidePanel, { bot: quiet })))
    await settle()
    await vi.waitFor(() => expect(owners()).toEqual({ Mail: 'You', Bank: 'Quiet', Docs: 'You' }))
  })

  it("shares the tab in front with the bot from its toolbar, takes it back, and tells the bot's runs each time", async () => {
    const mail = opened('Mail')
    opened('Bank')
    act(() => useAppStore.getState().setActiveBrowserTab(HOME, mail))
    act(() => root.render(createElement(SidePanel, { bot: quiet })))
    await settle()
    ready(mail)
    await flush()
    const group = () => host.querySelector('[aria-label="Who has this tab"]')!
    expect(group().querySelector('.bot-tab-owner')?.textContent).toBe('You')
    expect(setBotTab).toHaveBeenLastCalledWith({ localTabId: mail, blank: false, kept: false })

    await act(async () => button('Share with bot')!.click())
    expect(tabOf(mail).botHolder).toBe('bot')
    expect(useAppStore.getState().browserActiveTabByThread[HOME]).toBe(mail)
    expect(group().querySelector('.bot-tab-owner')?.textContent).toBe('Quiet')
    expect(owners().Mail).toBe('Quiet')

    await act(async () => button('Take back')!.click())
    await flush()
    expect(tabOf(mail).botHolder).toBe('user')
    expect(owners().Mail).toBe('You')
    expect(button('Share with bot')).toBeDefined()
    expect(setBotTab).toHaveBeenLastCalledWith({ localTabId: mail, blank: false, kept: true })

    await act(async () => button('Share with bot')!.click())
    await flush()
    expect(setBotTab).toHaveBeenLastCalledWith({ localTabId: mail, blank: false, kept: false })
  })

  it('shows the in-app tabs before the bot\'s browser state arrives, and pictures for a bot browsing in the background', async () => {
    botGate = new Promise(() => {})
    opened('Mail')
    act(() => root.render(createElement(SidePanel, { bot: quiet })))
    await settle()
    expect(host.querySelector('.bot-side .browser-dock-slot')).not.toBeNull()
    expect(host.querySelector('webview')).not.toBeNull()
    act(() => root.unmount())

    botGate = undefined
    botView = { open: true, control: 'bot', activations: [], background: true } as BotBrowserView
    root = createRoot(host)
    act(() => root.render(createElement(SidePanel, { bot: quiet })))
    await vi.waitFor(async () => {
      await flush()
      expect(useBotBrowserStore.getState().views.quiet?.background).toBe(true)
      expect(host.querySelector('.bot-side .browser-dock-slot')).toBeNull()
    })
  })
})

describe("the preview of a bot's browser above its chat", () => {
  const preview = () => host.querySelector('.browser-preview')
  const status = () => preview()?.querySelector('.browser-preview-dot')?.getAttribute('title')
  const render = async () => {
    act(() => root.render(createElement(Preview, { bot: quiet })))
    await flush()
  }

  it.each([
    ['no tab', [] as Array<string | null>, false, false],
    ['only a blank tab', [null], false, false],
    ['a blank tab while the bot browses', [null], true, true],
    ['a tab with a page', ['Mail'], false, true]
  ])('with %s: shown %s', async (_name, titles, working, shown) => {
    // The chat watches the bot's browser; here its state is simply known.
    if (working) useBotBrowserStore.setState({ views: { quiet: { open: true, control: 'bot', activations: [] } } } as never)
    for (const title of titles) opened(title)
    await render()
    await vi.waitFor(() => expect(Boolean(preview())).toBe(shown))
  })

  it("shows the tab in front with its picture and who has it", async () => {
    const mail = opened('Mail')
    const bank = opened('Bank', 'bot')
    opened(null)
    act(() => useAppStore.getState().setActiveBrowserTab(HOME, bank))
    await render()
    await vi.waitFor(() => expect(preview()?.querySelector('figcaption')?.textContent).toContain('Bank'))
    expect(status()).toBe('Quiet has this tab')
    expect(captureTab).toHaveBeenCalledWith(bank)
    await vi.waitFor(() => expect(preview()!.querySelector('.watched-browser-frame img')?.getAttribute('src')).toBe('data:image/jpeg;base64,/9j/TAB'))

    act(() => useAppStore.getState().setActiveBrowserTab(HOME, mail))
    await vi.waitFor(() => expect(preview()?.querySelector('figcaption')?.textContent).toContain('Mail'))
    await vi.waitFor(() => expect(status()).toBe('You have this tab'))
  })

  it('dismissing the preview only hides it here: the tab stays open, and the next open and collapse of the side panel shows it again', async () => {
    const mail = opened('Mail', 'bot')
    await render()
    await vi.waitFor(() => expect(preview()).not.toBeNull())
    const labelled = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.getAttribute('aria-label') === label)
    await act(async () => labelled('Dismiss browser preview')!.click())
    // Never a Close: the page stays open, for the bot and in the side panel's tab.
    expect(useAppStore.getState().browserTabs.some((tab) => tab.id === mail)).toBe(true)
    expect(labelled('Show browser preview')).toBeDefined()
    expect(labelled('Dismiss browser preview')).toBeUndefined()
    // Another tab in front stays dismissed: the dismissal is the bot's, not one tab's.
    const bank = opened('Bank', 'bot')
    act(() => useAppStore.getState().setActiveBrowserTab(HOME, bank))
    await flush()
    expect(labelled('Dismiss browser preview')).toBeUndefined()
    // The bot's side panel opens (on any tab: here Agent settings) and closes: the preview follows the tab again.
    const binding = { profileId: useAppStore.getState().profileId, botId: 'quiet', homeThreadId: HOME, remote: false, fullScreen: false }
    act(() => usePanelTargetStore.getState().bind({ ...binding, open: true }))
    expect(labelled('Show browser preview')).toBeUndefined()
    expect(labelled('Dismiss browser preview')).toBeUndefined()
    act(() => usePanelTargetStore.getState().bind({ ...binding, open: false }))
    await vi.waitFor(() => expect(labelled('Dismiss browser preview')).toBeDefined())
    expect(useAppStore.getState().browserTabs.some((tab) => tab.id === mail)).toBe(true)
  })

  it('takes no pictures while the side panel covers the preview or it is dismissed, and takes them again once it shows', async () => {
    const mail = opened('Mail')
    act(() => useBotBrowserStore.getState().openPane('quiet'))
    await render()
    await flush()
    expect(preview()).toBeNull()
    expect(captureTab).not.toHaveBeenCalled()
    act(() => useBotBrowserStore.getState().closePane())
    await vi.waitFor(() => expect(preview()?.querySelector('.watched-browser-frame img')?.getAttribute('src')).toBe('data:image/jpeg;base64,/9j/TAB'))
    expect(captureTab).toHaveBeenCalledWith(mail)
    // Dismissed: no more pictures are asked for.
    await act(async () => button('Dismiss browser preview')!.click())
    captureTab.mockClear()
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_700)) })
    expect(captureTab).not.toHaveBeenCalled()
  })

  it('asks for one picture at a time: the window showing again while one is under way starts no second', async () => {
    const mail = opened('Mail')
    let answer!: () => void
    captureTab.mockImplementation(() => new Promise((resolve) => { answer = () => resolve(null) }))
    await render()
    await vi.waitFor(() => expect(captureTab).toHaveBeenCalledTimes(1))
    for (let i = 0; i < 3; i += 1) act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await flush()
    expect(captureTab).toHaveBeenCalledTimes(1)
    expect(captureTab).toHaveBeenCalledWith(mail)
    await act(async () => answer())
  })

  it('shows the newest tab with a page when the tab in front is blank, and Expand opens that very tab', async () => {
    opened('Mail')
    const bank = opened('Bank')
    const blank = opened(null)
    act(() => useAppStore.getState().setActiveBrowserTab(HOME, blank))
    await render()
    await vi.waitFor(() => expect(preview()?.querySelector('figcaption')?.textContent).toContain('Bank'))
    await act(async () => button("Expand Quiet's browser")!.click())
    expect(useAppStore.getState().browserActiveTabByThread[HOME]).toBe(bank)
    expect(useBotBrowserStore.getState().pane).toBe('quiet')
  })
})
