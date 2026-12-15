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
  // The workspace as App.tsx lays it out: the chat (with its side panel), then the one Browser panel.
  return createElement('div', { className: 'app-workspace' },
    createElement(Fragment, null, createElement(BotSidePanel, { bot, state: side, browser, folder: null, file: null, onFile: () => undefined }), createElement(BotPanelSlot)),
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
const button = (name: string) => [...host.querySelectorAll('button')].find((entry) => entry.textContent === name || entry.getAttribute('aria-label') === name)
const homeTabs = () => useAppStore.getState().browserTabs.filter((entry) => entry.ownerThreadId === HOME)
const slot = () => host.querySelector('.bot-side .browser-dock-slot')
const dockHost = () => host.querySelector<HTMLElement>('.browser-dock-host')!
const docked = () => Boolean(useBrowserDock.getState().claim) && !dockHost().classList.contains('keep-mounted-layout-inactive')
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
  it('opens inside the side panel with a tab in its partition, never as a second panel beside the chat', async () => {
    act(() => root.render(createElement(Harness, { bot: quiet })))
    await settle()
    expect(slot()).not.toBeNull()
    expect(useBrowserDock.getState().claim?.element).toBe(slot())
    expect(useBrowserDock.getState().claim?.botBrowser).toEqual({ botId: 'quiet', homeThreadId: HOME })
    expect(docked()).toBe(true)
    expect(host.textContent).not.toContain('is open in the panel beside this chat')
    expect(host.querySelector('.main-area')).toBeNull()
    expect(homeTabs()).toEqual([expect.objectContaining({ bot: true })])
    const webview = host.querySelector('webview')!
    expect(webview.getAttribute('partition')).toBe(botBrowserPartition(PROFILE, HOME))
    expect(host.querySelector('.watched-browser-pane')).toBeNull()
  })

  it('a bot that started threads (Loki) shows its own tabs and the thread\'s browser in the strip, inside the side panel', async () => {
    titled('Mail')
    act(() => root.render(createElement(Harness, { bot: loki })))
    await settle()
    await vi.waitFor(() => expect(names()).toEqual(['Mail', 'GitHub App setup']))
    expect(current()).toEqual(['Mail'])
    expect(slot()).not.toBeNull()
    expect(docked()).toBe(true)
    expect(host.textContent).not.toContain('is open in the panel beside this chat')
    const panel = host.querySelector('.browser-panel')
    const webview = host.querySelector('webview')

    // The thread's browser: the dock is released and the thread's pictures show in the side panel.
    choose('GitHub App setup')
    await vi.waitFor(() => expect(host.querySelector('aside.watched-browser-pane')?.getAttribute('aria-label')).toBe('GitHub App setup: the agent\'s browser'))
    expect(slot()).toBeNull()
    expect(useBrowserDock.getState().claim).toBeNull()
    expect(host.querySelector('.browser-panel')).toBe(panel)

    choose('Mail')
    await settle()
    expect(slot()).not.toBeNull()
    expect(host.querySelector('webview')).toBe(webview)
  })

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

  it('lists its tabs beside the other panel tabs: choosing shows one, Browser in the picker opens another, closing the last closes Browser', async () => {
    const mail = titled('Mail')
    const docs = titled('Docs')
    useAppStore.getState().setActiveBrowserTab(HOME, mail)
    act(() => root.render(createElement(Harness, { bot: quiet })))
    await settle()
    await act(async () => side.show('files'))
    expect(names()).toEqual(['Mail', 'Docs', 'Files'])
    expect(current()).toEqual(['Files'])

    choose('Docs')
    expect(current()).toEqual(['Docs'])
    expect(useAppStore.getState().browserActiveTabByThread[HOME]).toBe(docs)

    // + then Browser: another tab of the bot's, in front.
    await act(async () => button('Add panel')!.click())
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('.surface-menu-popover [role="menuitem"]')].find((row) => row.textContent === 'Browser')!.click())
    await settle()
    expect(homeTabs()).toHaveLength(3)
    expect(names()).toEqual(['Mail', 'Docs', 'Browser 3', 'Files'])
    expect(current()).toEqual(['Browser 3'])

    for (const name of ['Browser 3', 'Docs']) await act(async () => button(`Close ${name}`)!.click())
    expect(names()).toEqual(['Mail', 'Files'])
    // Middle-click closes too; the last one closes the Browser tab, and the panel moves to Files.
    await act(async () => { tab('Mail')!.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true })) })
    expect(homeTabs()).toHaveLength(0)
    expect(names()).toEqual(['Files'])
    expect(useBrowserDock.getState().claim).toBeNull()
  })

  it('with a started thread\'s browser beside it, the last tab closed stays closed: the empty browser offers a new one, and switching back opens none', async () => {
    titled('Mail')
    act(() => root.render(createElement(Harness, { bot: loki })))
    await settle()
    await vi.waitFor(() => expect(names()).toEqual(['Mail', 'GitHub App setup']))
    await act(async () => button('Close Mail')!.click())
    expect(homeTabs()).toHaveLength(0)
    expect(names()).toEqual(['Browser', 'GitHub App setup'])
    await act(async () => side.show('files'))
    await act(async () => side.show('browser'))
    await settle()
    expect(homeTabs()).toHaveLength(0)
    // The browser itself offers a new tab, in the bot's partition.
    await act(async () => host.querySelector<HTMLButtonElement>('.browser-panel .browser-empty-action')!.click())
    expect(homeTabs()).toEqual([expect.objectContaining({ bot: true })])
  })

  it('Browser → Agent settings → Browser, and closing and reopening the panel, release and claim the dock without remaking a page', async () => {
    titled('Mail')
    act(() => root.render(createElement(Harness, { bot: quiet })))
    await settle()
    const panel = host.querySelector('.browser-panel')
    const webview = host.querySelector('webview')
    expect(docked()).toBe(true)

    await act(async () => side.show('settings'))
    expect(useBrowserDock.getState().claim).toBeNull()
    expect(dockHost().classList.contains('keep-mounted-layout-inactive')).toBe(true)
    await act(async () => side.show('browser'))
    expect(docked()).toBe(true)

    await act(async () => side.close())
    expect(useBrowserDock.getState().claim).toBeNull()
    await act(async () => side.show('browser'))
    await settle()
    expect(docked()).toBe(true)
    // Still one tab: showing Browser again does not open another.
    expect(homeTabs()).toHaveLength(1)
    expect(host.querySelector('.browser-panel')).toBe(panel)
    expect(host.querySelector('webview')).toBe(webview)
    expect(webview!.isConnected).toBe(true)
  })

  it('leaves full screen when its last tab closes from elsewhere', async () => {
    const mail = titled('Mail')
    act(() => root.render(createElement(Harness, { bot: quiet })))
    await settle()
    await act(async () => button('Full screen')!.click())
    expect(host.querySelector('.bot-side.is-fullscreen')).not.toBeNull()
    await act(async () => useAppStore.getState().closeBrowserTab(mail))
    expect(host.querySelector('.bot-side.is-fullscreen')).toBeNull()
  })

  it('keeps the Browser tab when its last tab closes while a started thread\'s browser is still being looked up', async () => {
    let release!: () => void
    threadGate = new Promise((resolve) => { release = resolve })
    titled('Mail')
    act(() => root.render(createElement(Harness, { bot: loki })))
    await settle()
    expect(names()).toEqual(['Mail'])
    await act(async () => button('Close Mail')!.click())
    expect(homeTabs()).toHaveLength(0)
    expect(names()).toEqual(['Browser'])
    await act(async () => release())
    await vi.waitFor(() => expect(names()).toEqual(['Browser', 'GitHub App setup']))
    // The closed tab is not opened again.
    expect(homeTabs()).toHaveLength(0)
  })

  it('Expand from the chat shows the bot\'s own browser, though a started thread\'s was chosen last', async () => {
    titled('Mail')
    act(() => root.render(createElement(Harness, { bot: loki })))
    await settle()
    await vi.waitFor(() => expect(names()).toEqual(['Mail', 'GitHub App setup']))
    choose('GitHub App setup')
    await act(async () => side.show('settings'))
    await act(async () => useBotBrowserStore.getState().openPane('loki'))
    await settle()
    expect(current()).toEqual(['Mail'])
    expect(slot()).not.toBeNull()
  })

  it('goes full screen from the browser\'s own toolbar', async () => {
    titled('Mail')
    act(() => root.render(createElement(Harness, { bot: quiet })))
    await settle()
    await act(async () => button('Full screen')!.click())
    expect(host.querySelector('.bot-side.is-fullscreen')).not.toBeNull()
    await act(async () => button('Exit full screen')!.click())
    expect(host.querySelector('.bot-side.is-fullscreen')).toBeNull()
  })
})
