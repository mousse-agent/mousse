// @vitest-environment jsdom
/**
 * A bot's side panel, Browser: as in a thread's panel, each page of the bot's own browser is a tab of the panel's strip,
 * named by its page. Choosing one shows it, its close button closes it, and Browser in the picker opens another (the
 * owner's own) once the Browser tab is there. A thread the bot started whose agent has a browser has a tab after them,
 * labelled with the thread's title: choosing it shows that thread's browser, and Take over there takes that thread's
 * browser. A started thread with no browser has no tab.
 */
import { act, createElement, Fragment, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BotSidePanel, useBotSidePanel } from '../../src/renderer/components/bots/BotSidePanel'
import { BotPanelSlot } from '../../src/renderer/components/bots/BotPanelSlot'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { setBotBrowserTransport, useBotBrowser, useBotBrowserStore } from '../../src/renderer/stores/botBrowserStore'
import { setThreadBrowserTransport, useThreadBrowserStore } from '../../src/renderer/stores/threadBrowserStore'
import type { BotBrowserView } from '../../src/shared/bots/personal/browser'
import type { BotLaunchedThread, BotSummary } from '../../src/shared/bots/personal/chat'
import type { ThreadBrowserView } from '../../src/shared/browser/threadView'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

let root: Root
let host: HTMLElement
let threadViews: Record<string, ThreadBrowserView>
let botView: BotBrowserView | undefined
let calls: Array<{ method: string; params: Record<string, unknown> }>
const threadInitial = useThreadBrowserStore.getInitialState()
const botInitial = useBotBrowserStore.getInitialState()

const launched = (threadId: string, title: string): BotLaunchedThread => ({ threadId, title, status: 'running', startedAt: '2026-11-27T06:10:00.000Z', updatedAt: '2026-11-27T06:11:00.000Z' })
const bot = { id: 'bot_a', name: 'MoussePRBot', threads: [launched('thread_app', 'GitHub App setup'), launched('thread_docs', 'Docs pass')] } as unknown as BotSummary
const page = (id: string, url: string, title: string) => ({ id, url, title })

/** The panel state the chat holds (its header's Show/Hide side panel drives it). */
let shownSide: ReturnType<typeof useBotSidePanel> | undefined
function Harness() {
  const side = useBotSidePanel(bot.id)
  shownSide = side
  const browser = useBotBrowser(bot.id)
  useEffect(() => { side.show('browser') }, [])
  return createElement(Fragment, null, createElement(BotSidePanel, { bot, state: side, browser, folder: null, file: null, onFile: () => undefined }), createElement(BotPanelSlot))
}

beforeEach(() => {
  // A bot's chat is the panel's target only while Chats is on screen.
  useAppStore.setState({ sidebarMode: 'chats' })
  threadViews = {
    thread_app: { open: true, control: 'bot', tab: { url: 'https://github.com/settings/apps/new', title: 'Register new GitHub App' } },
    thread_docs: { open: false, control: 'bot' }
  }
  botView = { open: true, control: 'bot', activations: ['act_1'], tab: { url: 'https://example.com/', title: 'Example' }, tabId: 'tab_1', tabs: [page('tab_1', 'https://example.com/', 'Example')] }
  calls = []
  ;(window as unknown as { mousse: unknown }).mousse = { platformRequest: { request: vi.fn(async () => ({ ok: true })) }, browser: { onViewFrame: () => () => {} }, personalBots: { onBrowserFrame: () => () => {} } }
  setThreadBrowserTransport((async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params })
    const threadId = params.threadId as string
    if (method === 'browser.view.hold') {
      threadViews[threadId] = { ...threadViews[threadId]!, control: 'owner', holder: 'this-view' }
      return { browser: threadViews[threadId], hold: { id: 'hold_1', lastSeq: 0, computer: 'This PC' } }
    }
    if (method === 'browser.view.unwatch') return { ok: true }
    if (method === 'browser.view.close') threadViews[threadId] = { open: false, control: 'bot' }
    return { browser: threadViews[threadId] }
  }) as never)
  setBotBrowserTransport((async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params })
    if (method === 'bots.browser.unwatch') return { ok: true }
    if (!botView) throw Object.assign(new Error('No browser yet'), { code: 'not_found' })
    if (method === 'bots.browser.tab') {
      const request = params.request as { op: string; tabId?: string }
      const tabs = botView.tabs ?? []
      if (request.op === 'show') botView = { ...botView, tabId: request.tabId! }
      if (request.op === 'close') {
        const left = tabs.filter((tab) => tab.id !== request.tabId)
        botView = left.length ? { ...botView, tabs: left, tabId: botView.tabId === request.tabId ? left[0]!.id : botView.tabId! } : { open: false, control: 'bot', activations: botView.activations }
      }
      if (request.op === 'new') {
        botView = { ...botView, control: 'owner', holder: 'this-view', tabs: [...tabs, page('tab_new', 'about:blank', '')], tabId: 'tab_new' }
        return { browser: botView, hold: { id: 'hold_2', lastSeq: 0, computer: 'This PC' } }
      }
    }
    return { browser: botView }
  }) as never)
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
})

/** The panel's strip: each tab's name, and the one in front. */
const strip = () => [...host.querySelectorAll('.bot-side-tabs .main-view-tab')]
const names = () => strip().map((entry) => entry.querySelector('.main-view-tab-label')!.textContent)
const tab = (name: string) => strip().find((entry) => entry.querySelector('.main-view-tab-label')!.textContent === name)
const choose = (name: string) => act(() => (tab(name)!.querySelector('.main-view-tab-select') as HTMLButtonElement).click())
const current = () => strip().filter((entry) => entry.querySelector('[aria-current="page"]')).map((entry) => entry.querySelector('.main-view-tab-label')!.textContent)
const button = (name: string) => [...host.querySelectorAll('button')].find((entry) => entry.textContent === name || entry.getAttribute('aria-label') === name)
const pane = () => host.querySelector('aside.watched-browser-pane')?.getAttribute('aria-label')
const tabCalls = () => calls.filter((call) => call.method === 'bots.browser.tab').map((call) => call.params.request)

describe('a bot\'s Browser in its side panel', () => {
  it('shows each page of the bot\'s browser and each started thread\'s browser as a tab; choosing a thread shows its browser, and using that page takes it', async () => {
    act(() => root.render(createElement(Harness)))
    await vi.waitFor(() => expect(names()).toEqual(['Example', 'GitHub App setup']))
    // The thread whose agent has no browser has no tab; the bot's page is in front.
    expect(current()).toEqual(['Example'])
    expect(pane()).toBe('MoussePRBot\'s browser')

    choose('GitHub App setup')
    await vi.waitFor(() => expect(pane()).toBe('GitHub App setup: the agent\'s browser'))
    expect(current()).toEqual(['GitHub App setup'])

    const page = host.querySelector<HTMLElement>('aside.watched-browser-pane .watched-browser-frame')!
    act(() => { page.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true })) })
    await vi.waitFor(() => expect(calls.find((call) => call.method === 'browser.view.hold')?.params).toMatchObject({ threadId: 'thread_app', request: { op: 'take' } }))
    // Back to the bot's own page.
    choose('Example')
    await vi.waitFor(() => expect(pane()).toBe('MoussePRBot\'s browser'))
  })

  it('shows a started thread\'s browser first while the bot has not used its own, and Browser shows the bot\'s own', async () => {
    botView = undefined
    act(() => root.render(createElement(Harness)))
    await vi.waitFor(() => expect(pane()).toBe('GitHub App setup: the agent\'s browser'))
    expect(names()).toEqual(['Browser', 'GitHub App setup'])
    expect(current()).toEqual(['GitHub App setup'])
    choose('Browser')
    await vi.waitFor(() => expect(host.textContent).toContain('MoussePRBot hasn’t used its browser yet.'))
    expect(current()).toEqual(['Browser'])
  })

  it('the owner closes a started thread\'s browser with its close button: that thread\'s browser closes, and its tab goes', async () => {
    act(() => root.render(createElement(Harness)))
    await vi.waitFor(() => expect(names()).toEqual(['Example', 'GitHub App setup']))
    const close = tab('GitHub App setup')!.querySelector<HTMLButtonElement>('[aria-label="Close GitHub App setup"]')
    expect(close).not.toBeNull()
    act(() => close!.click())
    await vi.waitFor(() => expect(names()).toEqual(['Example']))
    expect(calls.filter((call) => call.method === 'browser.view.close').map((call) => call.params)).toEqual([{ threadId: 'thread_app' }])
    // The bot's own page is untouched.
    expect(tabCalls()).toEqual([])
  })

  it('has no thread tab while no thread it started has a browser', async () => {
    threadViews.thread_app = { open: false, control: 'bot' }
    act(() => root.render(createElement(Harness)))
    await vi.waitFor(() => expect(calls.filter((call) => call.method === 'browser.view.get').map((call) => call.params.threadId)).toEqual(expect.arrayContaining(['thread_app', 'thread_docs'])))
    await act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve() })
    expect(names()).toEqual(['Example'])
    expect(pane()).toBe('MoussePRBot\'s browser')
  })

  it('shows another page when chosen, closes one with its close button, and Browser in the picker opens a new one', async () => {
    botView = { ...botView!, tabs: [page('tab_1', 'https://example.com/', 'Example'), page('tab_2', 'https://news.example.org/today', '')] }
    threadViews.thread_app = { open: false, control: 'bot' }
    act(() => root.render(createElement(Harness)))
    // A page with no title is named by its host.
    await vi.waitFor(() => expect(names()).toEqual(['Example', 'news.example.org']))

    choose('news.example.org')
    await vi.waitFor(() => expect(current()).toEqual(['news.example.org']))
    expect(tabCalls()).toEqual([{ op: 'show', tabId: 'tab_2' }])

    act(() => (tab('Example')!.querySelector('button[aria-label="Close Example"]') as HTMLButtonElement).click())
    await vi.waitFor(() => expect(names()).toEqual(['news.example.org']))
    expect(tabCalls().at(-1)).toEqual({ op: 'close', tabId: 'tab_1' })

    // + opens the picker as a new tab; Browser there opens a new page of the owner's, and the picker gives way.
    act(() => button('Add panel')!.click())
    act(() => [...document.querySelectorAll('.surface-menu-popover .surface-menu-row')].find((row) => row.textContent?.includes('Browser'))!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    // A blank page is named by its place, as a thread's browser tabs are.
    await vi.waitFor(() => expect(names()).toEqual(['news.example.org', 'Browser 2']))
    expect(tabCalls().at(-1)).toMatchObject({ op: 'new' })
    expect(current()).toEqual(['Browser 2'])
    // The owner has their new page: its address is empty and theirs to type.
    await vi.waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('MoussePRBot\'s browser address'))
    expect((document.activeElement as HTMLInputElement).value).toBe('')
  })

  it('opening, showing and closing tabs is using the browser: it goes back 15 seconds after the last of them', async () => {
    botView = { ...botView!, tabs: [page('tab_1', 'https://example.com/', 'Example'), page('tab_2', 'https://news.example.org/today', '')] }
    threadViews.thread_app = { open: false, control: 'bot' }
    act(() => root.render(createElement(Harness)))
    await vi.waitFor(() => expect(names()).toEqual(['Example', 'news.example.org']))
    const holdOps = () => calls.filter((call) => call.method === 'bots.browser.hold').map((call) => (call.params.request as { op: string }).op).filter((op) => op !== 'renew')
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      // A new page of the owner's is theirs.
      act(() => button('Add panel')!.click())
      act(() => [...document.querySelectorAll('.surface-menu-popover .surface-menu-row')].find((row) => row.textContent?.includes('Browser'))!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
      await wait(0)
      await vi.waitFor(() => expect(useBotBrowserStore.getState().holds.bot_a).toBeDefined())
      await wait(10_000)
      choose('Example')
      await wait(10_000)
      act(() => (tab('news.example.org')!.querySelector('button[aria-label="Close news.example.org"]') as HTMLButtonElement).click())
      await wait(14_000)
      // 34 seconds since the new tab, 14 since the last close: still the owner's.
      expect(holdOps()).toEqual([])
      await wait(2_000)
      expect(holdOps()).toEqual(['release'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('closing the last page closes the browser, and its tab with it', async () => {
    threadViews.thread_app = { open: false, control: 'bot' }
    act(() => root.render(createElement(Harness)))
    await vi.waitFor(() => expect(names()).toEqual(['Example']))
    act(() => (tab('Example')!.querySelector('button[aria-label="Close Example"]') as HTMLButtonElement).click())
    await vi.waitFor(() => expect(tabCalls()).toEqual([{ op: 'close', tabId: 'tab_1' }]))
    await vi.waitFor(() => expect(host.querySelector('.bot-side-tabs .main-view-tab')).toBeNull())
  })
})

describe('the bot target in the app panel', () => {
  it('binds the panel once and changes it only when what it shows changes: chat renders that change nothing reach no panel subscriber', async () => {
    const { usePanelTargetStore } = await import('../../src/renderer/stores/panelTargetStore')
    act(() => root.render(createElement(Harness)))
    await vi.waitFor(() => expect(names()).toEqual(['Example', 'GitHub App setup']))
    expect(usePanelTargetStore.getState().bot).toMatchObject({ botId: bot.id, open: true, fullScreen: false })
    // The strip and the view are drawn inside the panel's slot, not beside the chat.
    expect(host.querySelector('.bot-panel-slot > aside.bot-side')).not.toBeNull()
    let changes = 0
    const stop = usePanelTargetStore.subscribe(() => { changes += 1 })
    for (let index = 0; index < 20; index += 1) act(() => root.render(createElement(Harness)))
    expect(changes).toBe(0)
    // Closing the bot's panel is one change; unmounting the chat hands the panel back.
    act(() => shownSide!.close())
    expect(changes).toBe(1)
    expect(usePanelTargetStore.getState().bot?.open).toBe(false)
    stop()
    act(() => root.render(null))
    expect(usePanelTargetStore.getState().bot).toBeNull()
  })
})
