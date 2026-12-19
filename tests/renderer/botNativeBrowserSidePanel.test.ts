// @vitest-environment jsdom
/**
 * A web link in a bot's chat (#3391), on the native browser, through the real chat (`BotChatView`): a plain click opens a
 * new tab of the bot's own browser (its home thread, in main) on that address, and the chat's side panel then shows the
 * bot's own browser, even while a started thread's browser showed. Ctrl/Cmd+click opens the person's own browser, and
 * so does any link in the chat of a bot of another computer (it has no home thread here).
 */
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { NativeBrowserApi, NativeBrowserState, NativeBrowserTab } from '../../src/shared/nativeBrowser'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia

vi.mock('../../src/renderer/components/bots/BotAboutPanel', () => ({ BotAboutPanel: () => null }))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { BotChatView } = await import('../../src/renderer/components/bots/BotChatView')
const { BotPanelSlot } = await import('../../src/renderer/components/bots/BotPanelSlot')
const { forgetBotSides } = await import('../../src/renderer/components/bots/BotSidePanel')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { useNativeBrowserStore } = await import('../../src/renderer/stores/nativeBrowserStore')
const { useAppStore } = await import('../../src/renderer/stores/appStore')

const HOME = 'home-thread-1'
const STARTED = 'thread-app'
const LINK = 'https://news.example.com/'
let root: Root
let host: HTMLElement
let fake: FakeBots
let calls: string[]
let threads: Record<string, NativeBrowserState>

const page = (id: string, url: string, title: string): NativeBrowserTab => ({ id, url, title, loading: false, canGoBack: false, canGoForward: false })
const loki = summary('loki', { name: 'Loki', homeThreadId: HOME })
const far = summary('far', { name: 'Far', homeThreadId: HOME, lives: { node: 'nod_0123456789abcdefghjkmnpqrs', name: 'Mac mini' } } as Partial<BotSummary>)

beforeEach(() => {
  useAppStore.setState({ profileId: 'prf_one', sidebarMode: 'chats' })
  useNativeBrowserStore.setState({ profileId: null, byThread: {}, panelShowing: true })
  calls = []
  threads = {
    [HOME]: { profileId: 'prf_one', threadId: HOME, tabs: [page('mail', 'https://mail.example.com/', 'Mail')], selectedId: 'mail' },
    [STARTED]: { profileId: 'prf_one', threadId: STARTED, tabs: [page('app', 'https://github.com/settings/apps/new', 'GitHub App setup')], selectedId: 'app' }
  }
  // Main's side as the chat sees it: each thread's own tabs; a new tab is selected, and navigating gives it its page.
  const nativeBrowser: NativeBrowserApi = {
    state: async (threadId) => threads[threadId] ?? { profileId: 'prf_one', threadId, tabs: [], selectedId: null },
    open: async (threadId) => {
      calls.push(`open ${threadId}`)
      const id = `tab-${threads[threadId]!.tabs.length + 1}`
      threads[threadId] = { ...threads[threadId]!, tabs: [...threads[threadId]!.tabs, page(id, '', '')], selectedId: id }
      return threads[threadId]!
    },
    select: async (threadId, id) => { threads[threadId] = { ...threads[threadId]!, selectedId: id }; return threads[threadId]! },
    close: async (threadId) => threads[threadId]!,
    navigate: async (threadId, id, url) => {
      calls.push(`navigate ${threadId} ${id} ${url}`)
      threads[threadId] = { ...threads[threadId]!, tabs: threads[threadId]!.tabs.map((tab) => (tab.id === id ? { ...tab, url, title: 'News' } : tab)) }
    },
    history: async () => {},
    control: async (threadId) => threads[threadId]!,
    place: async () => {},
    onState: () => () => {}
  }
  fake = fakeBots({ bots: [loki, far], chats: {
    loki: [message(1, { id: 'm1', text: `Here is [the news](${LINK}).` })],
    far: [message(1, { id: 'm1', text: `Here is [the news](${LINK}).` })]
  } })
  installPreload(fake, { nativeBrowser: nativeBrowser as unknown as Record<string, unknown> })
  setBotsClient(fake.client)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  forgetBotSides()
  useBotsStore.setState(useBotsStore.getInitialState())
  delete (window as unknown as { mousse?: unknown }).mousse
})

const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) })
const strip = () => [...document.querySelectorAll<HTMLElement>('.bot-side-tabs .main-view-tab, .main-view-tab')]
const names = () => [...new Set(strip().map((tab) => tab.querySelector('.main-view-tab-label')?.textContent))]
const current = () => strip().filter((tab) => tab.classList.contains('active')).map((tab) => tab.querySelector('.main-view-tab-label')?.textContent)
const link = () => [...host.querySelectorAll<HTMLAnchorElement>('a.an-md-link')].find((anchor) => anchor.getAttribute('href') === LINK)!

/** The bot's chat as the app lays it out: the chat with its side panel, and the app panel's slot it draws into. */
async function show(bot: BotSummary) {
  useBotsStore.setState({ bots: [loki, far] })
  await act(async () => { await useBotsStore.getState().loadChat(bot.id) })
  await act(async () => root.render(createElement(Fragment, null, createElement(BotChatView, { bot }), createElement(BotPanelSlot))))
  await settle()
  await vi.waitFor(() => expect(link()).toBeDefined())
}

describe('a web link in a bot chat', () => {
  it("opens a new tab of the bot's own native browser, shown in place of a started thread's browser", async () => {
    await show(loki)
    // The panel shows the browser of a thread the bot started (as from its picture-in-picture).
    act(() => useNativeBrowserStore.getState().botBrowserOpener!.open(STARTED))
    await settle()
    expect(names()).toEqual(['GitHub App setup'])

    await act(async () => { link().click() })
    await settle()
    expect(calls).toEqual([`open ${HOME}`, `navigate ${HOME} tab-2 ${LINK}`])
    // The bot's own browser: its home thread's tabs, the new one in front.
    expect(names()).toEqual(['Mail', 'News'])
    expect(current()).toEqual(['News'])
    expect(threads[STARTED]!.tabs).toHaveLength(1)
  })

  it("opens the person's own browser on Ctrl/Cmd+click, and for a bot of another computer", async () => {
    const external = vi.spyOn(window, 'open').mockReturnValue(null)
    await show(loki)
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }])
      await act(async () => { link().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...modifier })) })
    await act(async () => { await useBotsStore.getState().loadChat(far.id) })
    await act(async () => root.render(createElement(Fragment, null, createElement(BotChatView, { bot: far }), createElement(BotPanelSlot))))
    await settle()
    await vi.waitFor(() => expect(link()).toBeDefined())
    await act(async () => { link().click() })
    expect(external.mock.calls).toEqual([[LINK, '_blank', 'noopener,noreferrer'], [LINK, '_blank', 'noopener,noreferrer'], [LINK, '_blank', 'noopener,noreferrer']])
    expect(calls).toEqual([])
    external.mockRestore()
  })
})
