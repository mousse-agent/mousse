// @vitest-environment jsdom
/**
 * A bot of this computer browses in in-app tabs, and its side panel shows them: each tab of its home thread is a tab of
 * the side panel's strip beside Agent settings, Files and Terminal, and the one Browser panel is laid over the side
 * panel's body (`BrowserDockSlot`). There is no second panel beside the chat. Leaving Browser (another tab, a started
 * thread's browser, the panel closed) releases the dock without unmounting the Browser panel, so no page reloads.
 */
import { act, createElement, Fragment, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BotSidePanel, useBotSidePanel } from '../../src/renderer/components/bots/BotSidePanel'
import { BotPanelSlot } from '../../src/renderer/components/bots/BotPanelSlot'
import { BotFilesProvider, BotLink } from '../../src/renderer/components/bots/BotFiles'
import { useBotsStore } from '../../src/renderer/stores/botsStore'
import { BrowserPanelDock } from '../../src/renderer/components/BrowserDock'
import { useBrowserDock } from '../../src/renderer/lib/browserDock'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { setBotBrowserTransport, useBotBrowser, useBotBrowserStore } from '../../src/renderer/stores/botBrowserStore'
import { setThreadBrowserTransport, useThreadBrowserStore } from '../../src/renderer/stores/threadBrowserStore'
import type { BotBrowserView } from '../../src/shared/bots/personal/browser'
import type { BotLaunchedThread, BotSummary } from '../../src/shared/bots/personal/chat'
import type { ThreadBrowserView } from '../../src/shared/browser/threadView'
import { botBrowserPartition } from '../../src/shared/browser/botTabs'
import type { InAppBrowserTabCommand } from '../../src/shared/browser/inApp'

vi.mock('../../src/renderer/components/bots/BotAboutPanel', () => ({ BotAboutPanel: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

const PROFILE = '22222222-2222-4222-8222-222222222222'
const HOME = '33333333-3333-4333-8333-333333333333'
let root: Root
let host: HTMLElement
let threadViews: Record<string, ThreadBrowserView>
let botView: BotBrowserView
/** Holds every answer about started threads' browsers until it settles (their state still on its way). */
let threadGate: Promise<void> | undefined
let tabCommand: (command: InAppBrowserTabCommand) => void
const threadInitial = useThreadBrowserStore.getInitialState()
const botInitial = useBotBrowserStore.getInitialState()
const realRect = HTMLElement.prototype.getBoundingClientRect

const launched = (threadId: string, title: string): BotLaunchedThread => ({ threadId, title, status: 'running', startedAt: '2026-11-27T06:10:00.000Z', updatedAt: '2026-11-27T06:11:00.000Z' })
const loki = { id: 'loki', name: 'Loki', homeThreadId: HOME, threads: [launched('thread_app', 'GitHub App setup')] } as unknown as BotSummary
const quiet = { id: 'quiet', name: 'Quiet', homeThreadId: HOME } as unknown as BotSummary

let side: ReturnType<typeof useBotSidePanel>
function Harness({ bot }: { bot: BotSummary }) {
  side = useBotSidePanel(bot.id)
  const browser = useBotBrowser(bot.id)
  useEffect(() => { side.show('browser') }, [])
  // The workspace as App.tsx lays it out: the chat (with its side panel, and a web link in it), then the one Browser panel.
  return createElement('div', { className: 'app-workspace' },
    createElement(Fragment, null,
      createElement(BotFilesProvider, { botId: bot.id, open: () => undefined, openBrowser: () => side.show('browser') }, createElement(BotLink, { href: 'https://news.example.com/' }, 'the news')),
      createElement(BotSidePanel, { bot, state: side, browser, folder: null, file: null, onFile: () => undefined }), createElement(BotPanelSlot)),
    createElement(BrowserPanelDock))
}

beforeEach(() => {
  // A bot's chat is the panel's target only while Chats is on screen.
  useAppStore.setState({ sidebarMode: 'chats' })
  threadViews = { thread_app: { open: true, control: 'bot', tab: { url: 'https://github.com/settings/apps/new', title: 'Register new GitHub App' } } }
  botView = { open: false, control: 'bot', activations: [] }
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request: vi.fn(async () => ({ tabRequests: [] })) },
    browser: { onViewFrame: () => () => {}, purgeDeletedBots: vi.fn(async () => 0) },
    personalBots: { onBrowserFrame: () => () => {} },
    inAppBrowser: {
      registerTab: vi.fn(async () => ({ uiTabId: 'ui' })), onState: () => () => {},
      onTabCommand: (listener: (command: InAppBrowserTabCommand) => void) => { tabCommand = listener; return () => {} }
    }
  }
  threadGate = undefined
  setThreadBrowserTransport((async (method: string, params: Record<string, unknown>) => {
    await threadGate
    if (method === 'browser.view.unwatch') return { ok: true }
    return { browser: threadViews[params.threadId as string] }
  }) as never)
  setBotBrowserTransport((async (method: string) => (method === 'bots.browser.unwatch' ? { ok: true } : { browser: botView })) as never)
  useAppStore.setState({ profileId: PROFILE, activeThreadId: null, browserTabs: [], browserActiveTabByThread: {}, turnStates: {} })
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
  HTMLElement.prototype.getBoundingClientRect = realRect
})

const strip = () => [...host.querySelectorAll('.bot-side-tabs .main-view-tab')]
const names = () => strip().map((entry) => entry.querySelector('.main-view-tab-label')!.textContent)
const tab = (name: string) => strip().find((entry) => entry.querySelector('.main-view-tab-label')!.textContent === name)
const choose = (name: string) => act(() => (tab(name)!.querySelector('.main-view-tab-select') as HTMLButtonElement).click())
const current = () => strip().filter((entry) => entry.querySelector('[aria-current="page"]')).map((entry) => entry.querySelector('.main-view-tab-label')!.textContent)
const homeTabs = () => useAppStore.getState().browserTabs.filter((entry) => entry.ownerThreadId === HOME)
/** The Browser panel's chunk loads, and the tab's page with it. */
const settle = () => vi.waitFor(async () => {
  await act(async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(host.querySelector('.browser-panel')).not.toBeNull()
})
function titled(title: string) {
  const store = useAppStore.getState()
  const id = store.addBrowserTab(HOME, { bot: true })
  store.updateBrowserTab(id, { url: `https://${title.toLowerCase()}.example.com/`, title })
  return id
}

describe('a bot of this computer, its browser in its side panel', () => {
  it('opens a link its page sends to a new tab as a tab of its strip next to the page, in its partition; behind it for a background tab', async () => {
    const mail = titled('Mail')
    titled('Docs')
    useAppStore.getState().setActiveBrowserTab(HOME, mail)
    act(() => root.render(createElement(Harness, { bot: quiet })))
    await settle()

    act(() => tabCommand({ kind: 'open', openerLocalTabId: mail, url: 'https://terms.example.com/', activate: true }))
    await settle()
    expect(names()).toEqual(['Mail', 'terms.example.com', 'Docs'])
    expect(current()).toEqual(['terms.example.com'])
    const opened = homeTabs()[1]
    // The bot's own tab: its home thread and partition, never one of the owner's.
    expect(opened).toMatchObject({ bot: true, ownerThreadId: HOME, url: 'https://terms.example.com/' })
    const webview = host.querySelector(`webview[data-browser-tab-id="${opened.id}"]`)!
    expect(webview.getAttribute('partition')).toBe(botBrowserPartition(PROFILE, HOME))
    expect(webview.getAttribute('src')).toBe('https://terms.example.com/')
    expect(useAppStore.getState().browserTabs.filter((entry) => entry.ownerThreadId !== HOME)).toEqual([])

    // A background tab opens after the ones the page opened before, and the page on screen stays.
    choose('Mail')
    act(() => tabCommand({ kind: 'open', openerLocalTabId: mail, url: 'https://help.example.com/', activate: false }))
    await settle()
    expect(names()).toEqual(['Mail', 'terms.example.com', 'help.example.com', 'Docs'])
    expect(current()).toEqual(['Mail'])

    // Closing a tab the page opened shows the page again.
    choose('terms.example.com')
    act(() => useAppStore.getState().closeBrowserTab(opened.id))
    await settle()
    expect(current()).toEqual(['Mail'])
  })

  it("opens a web link in its chat in its own browser while a started thread's browser shows; Ctrl/Cmd+click opens it outside", async () => {
    useBotsStore.setState({ bots: [loki] })
    titled('Mail')
    act(() => root.render(createElement(Harness, { bot: loki })))
    await settle()
    choose('GitHub App setup')
    await settle()
    expect(current()).toEqual(['GitHub App setup'])

    const link = host.querySelector('a.an-md-link') as HTMLAnchorElement
    act(() => { link.click() })
    await settle()
    expect(homeTabs().map((entry) => entry.url)).toEqual(['https://mail.example.com/', 'https://news.example.com/'])
    expect(current()).toEqual(['news.example.com'])

    const external = vi.spyOn(window, 'open').mockReturnValue(null)
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }])
      act(() => { link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...modifier })) })
    expect(external.mock.calls).toEqual([['https://news.example.com/', '_blank', 'noopener,noreferrer'], ['https://news.example.com/', '_blank', 'noopener,noreferrer']])
    expect(homeTabs()).toHaveLength(2)
    external.mockRestore()
    useBotsStore.setState({ bots: [] })
  })
})
