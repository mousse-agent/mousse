// @vitest-environment jsdom
/**
 * #3033: a bot's chat and the app panel, both real. The bot's tabs show in the one panel with the panel's own tab strip
 * (`PanelTabStrip`, the one a thread's panel uses): arrows, Home and End, middle click, focus after a close, and + with its
 * menu. Dismissing the floating preview is the bot's, until its panel opens and closes; closing a page of a browser on
 * another computer waits for that browser to confirm it is gone.
 */
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotBrowserView, BotsBrowserApi, BotsBrowserMethod } from '../../src/shared/bots/personal/browser'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

vi.mock('../../src/renderer/components/chats/ChatResourcesPanel', () => ({ ChatResourcesPanel: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTranscript', () => ({ NetworkTranscript: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkChatActions', () => ({ NetworkChatActions: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTaskPicker', () => ({ NetworkTaskPicker: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/FilesPanel', () => ({ FilesPanel: () => null }))
vi.mock('../../src/renderer/components/ProjectTerminalPanel', () => ({ ProjectTerminalPanel: () => null }))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', async () => {
  const { createElement: h } = await import('react')
  return { MarkdownPreview: ({ value, className }: { value: string; className?: string }) => h('div', { className }, value) }
})

const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { MainViewTabs } = await import('../../src/renderer/components/MainViewTabs')
const { MainViewPanel } = await import('../../src/renderer/components/MainViewPanel')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { setBotBrowserTransport, useBotBrowserStore } = await import('../../src/renderer/stores/botBrowserStore')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useBotPanelTarget, usePanelTargetStore } = await import('../../src/renderer/stores/panelTargetStore')

/** The workspace as App lays it: the chat, then the panel area with its strip and its one panel, for the target App picks. */
function Workspace() {
  const bot = useBotPanelTarget()
  return createElement(Fragment, null,
    createElement(ChatWorkspace),
    createElement('main', { className: 'main-area' },
      createElement(MainViewTabs, { botTarget: bot?.botId ?? null }),
      createElement(MainViewPanel, { open: true, botTarget: bot?.botId ?? null })))
}

const FRAME = { data: '/9j/AAAA', mimeType: 'image/jpeg' as const, width: 960, height: 540, viewport: { width: 1280, height: 720 }, at: Date.now() }
const page = (id: string, title: string) => ({ id, url: `https://${id}.example.com/`, title })
const noobesh = summary('noobesh', { name: 'Noobesh' })
let fake: FakeBots
let browser: BotBrowserView
let calls: Array<[string, Record<string, unknown>]>
/** What the page answers a close: 'confirm' (gone), 'stay' (its leave prompt kept it), or a hold until released. */
let closeAnswer: 'confirm' | 'stay'
let closeGate: Promise<void> | undefined
let root: Root
let host: HTMLElement
const initial = { chats: useChatsStore.getInitialState(), bots: useBotsStore.getInitialState(), browser: useBotBrowserStore.getInitialState(), target: usePanelTargetStore.getInitialState() }

const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) })
const click = async (element: Element | null | undefined) => { await act(async () => { (element as HTMLElement).click() }); await settle() }
const button = (label: string, scope: ParentNode = document) => [...scope.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.getAttribute('aria-label') === label || entry.textContent === label)
const panel = () => host.querySelector<HTMLElement>('main.main-area aside.bot-side:not([inert])')
const names = () => [...(panel()?.querySelectorAll('.main-view-tab-label') ?? [])].map((entry) => entry.textContent)

async function open() {
  fake.bots = [{ ...noobesh, chat: { activationId: 'act1' } }]
  fake.chats.noobesh = [message(1, { text: 'On it.', activationId: 'act1' })]
  await act(async () => useChatsStore.getState().activate('p1'))
  await act(async () => root.render(createElement(Workspace)))
  await act(async () => useChatsStore.getState().openBot(noobesh.id))
  await settle()
}

beforeEach(() => {
  localStorage.clear()
  fake = fakeBots()
  installPreload(fake)
  setBotsClient(fake.client)
  calls = []
  closeAnswer = 'confirm'
  closeGate = undefined
  browser = { open: true, control: 'bot', activations: ['act1'], activationId: 'act1', tab: { url: 'https://mail.example.com/', title: 'Mail' }, tabId: 'mail',
    tabs: [page('mail', 'Mail'), page('docs', 'Docs')], frame: FRAME }
  setBotBrowserTransport((async <M extends BotsBrowserMethod>(method: M, params: BotsBrowserApi[M]['params']) => {
    calls.push([method, params as Record<string, unknown>])
    if (method === 'bots.browser.unwatch') return { ok: true }
    const request = (params as { request?: { op: string; tabId?: string } }).request
    if (method === 'bots.browser.tab' && request?.op === 'close') {
      if (closeGate) await closeGate
      if (closeAnswer === 'confirm') {
        const left = (browser.tabs ?? []).filter((entry) => entry.id !== request.tabId)
        browser = { ...browser, tabs: left, tabId: left[0]?.id ?? '' }
      }
      return { browser }
    }
    if (method === 'bots.browser.tab' && request?.op === 'show') browser = { ...browser, tabId: request.tabId! }
    return { browser }
  }) as never, () => () => {})
  useAppStore.setState({ sidebarMode: 'chats', profileId: 'p1', activeThreadId: 't1', mainView: 'files', mainAreaOpen: true, openedSurfaceKinds: ['files'] })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => { (await import('../../src/renderer/components/bots/BotSidePanel')).forgetBotSides() })

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setBotsClient(null)
  setBotBrowserTransport(null)
  useChatsStore.setState(initial.chats)
  useBotsStore.setState(initial.bots)
  useBotBrowserStore.setState(initial.browser)
  usePanelTargetStore.setState(initial.target)
})

describe("a bot's tabs in the one app panel", () => {
  it('closing a page of a watched browser waits for it to be gone, and keeps the tab when the page stays', async () => {
    await open()
    await click(button('Show side panel'))
    expect(names()).toEqual(['Mail', 'Docs'])
    // The page asks to stay (a draft kept): its tab stays.
    closeAnswer = 'stay'
    await click(button('Close Docs', panel()!))
    expect(calls.filter(([method]) => method === 'bots.browser.tab').map(([, params]) => params.request)).toContainEqual({ op: 'close', tabId: 'docs' })
    expect(names()).toEqual(['Mail', 'Docs'])
    // Confirmed later: the tab goes only once the browser says the page is gone.
    closeAnswer = 'confirm'
    let release!: () => void
    closeGate = new Promise((resolve) => { release = resolve })
    await click(button('Close Docs', panel()!))
    expect(names()).toEqual(['Mail', 'Docs'])
    await act(async () => { release(); await closeGate })
    await settle()
    expect(names()).toEqual(['Mail'])
  })
})
