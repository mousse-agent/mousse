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
const strips = () => host.querySelectorAll('nav.main-view-tabs')
const panel = () => host.querySelector<HTMLElement>('main.main-area aside.bot-side:not([inert])')
const names = () => [...(panel()?.querySelectorAll('.main-view-tab-label') ?? [])].map((entry) => entry.textContent)
const current = () => panel()?.querySelector('[aria-current="page"] .main-view-tab-label')?.textContent
const tabButton = (name: string) => [...panel()!.querySelectorAll<HTMLButtonElement>('.main-view-tab-select')].find((entry) => entry.textContent === name)!
const menuRow = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('.surface-menu-popover [role="menuitem"]')].find((row) => row.textContent === label)
async function addPanel(label: string) {
  await click(button('Add panel', panel()!))
  await click(menuRow(label))
}
const key = async (target: Element, keyName: string) => { await act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key: keyName, bubbles: true, cancelable: true })) }); await settle() }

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
  it('uses the panel\'s own strip: one strip, arrows, Home and End, + and its menu, middle click and focus after a close', async () => {
    await open()
    await click(button('Show side panel'))
    await addPanel('Files')
    // Only one strip is drawn, inside the one panel; the thread's tabs are not.
    expect(strips()).toHaveLength(1)
    expect(panel()!.closest('main.main-area')).not.toBeNull()
    await addPanel('Agent settings')
    // The browser in use lists each of its pages; picking tabs never changed the thread's panel or left Chats.
    expect(names()).toEqual(['Mail', 'Docs', 'Files', 'Agent settings'])
    expect(current()).toBe('Agent settings')
    expect(useAppStore.getState()).toMatchObject({ sidebarMode: 'chats', mainView: 'files' })
    // Arrows, Home and End move between tabs and show the one reached.
    await click(tabButton('Mail'))
    tabButton('Mail').focus()
    await key(tabButton('Mail'), 'ArrowRight')
    expect(current()).toBe('Docs')
    expect(document.activeElement).toBe(tabButton('Docs'))
    await key(tabButton('Docs'), 'Home')
    expect(current()).toBe('Mail')
    await key(tabButton('Mail'), 'End')
    expect(current()).toBe('Agent settings')
    // The menu closes with Escape and gives focus back to +.
    await click(button('Add panel', panel()!))
    expect(menuRow('Terminal')).toBeDefined()
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    expect(menuRow('Terminal')).toBeUndefined()
    expect(document.activeElement).toBe(button('Add panel', panel()!))
    // A middle click closes a tab; closing the tab with focus moves focus to the tab shown next.
    await act(async () => { tabButton('Agent settings').closest('.main-view-tab')!.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true })) })
    await settle()
    expect(names()).toEqual(['Mail', 'Docs', 'Files'])
    await click(tabButton('Files'))
    tabButton('Files').focus()
    await click(button('Close Files', panel()!))
    expect(names()).toEqual(['Mail', 'Docs'])
    expect(document.activeElement?.classList.contains('main-view-tab-select')).toBe(true)
    expect(document.activeElement?.getAttribute('aria-current')).toBe('page')
  })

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

  it('a dismissed preview stays hidden for the bot, whatever its panel shows, until the panel opens and closes; no tab closes', async () => {
    await open()
    await click(button('Dismiss browser preview'))
    expect(button('Show browser preview')).toBeDefined()
    // Another page in front: still dismissed (the bot's, not one page's).
    await act(async () => { browser = { ...browser, tabId: 'docs', tab: { url: 'https://docs.example.com/', title: 'Docs' } }; await useBotBrowserStore.getState().load(noobesh.id, false) })
    expect(button('Dismiss browser preview')).toBeUndefined()
    // The panel opens on Files (not the browser), then closes: the preview is back.
    await click(button('Show side panel'))
    await addPanel('Files')
    expect(button('Show browser preview')).toBeUndefined()
    await click(button('Hide side panel'))
    expect(button('Dismiss browser preview')).toBeDefined()
    expect(calls.some(([method, params]) => method === 'bots.browser.tab' && (params.request as { op: string }).op === 'close')).toBe(false)
  })

  it('leaves the panel to the thread when Chats is not on screen, though the bot\'s chat is still mounted', async () => {
    await open()
    await click(button('Show side panel'))
    await addPanel('Files')
    expect(host.querySelector('.bot-panel-slot')).not.toBeNull()
    await act(async () => useAppStore.setState({ sidebarMode: 'projects' }))
    await settle()
    expect(host.querySelector('.bot-panel-slot')).toBeNull()
    expect(host.querySelector('aside.bot-side')).toBeNull()
    expect(usePanelTargetStore.getState().bot?.botId).toBe('noobesh')
  })

  it('a close answered after the person moved to a draft leaves focus in the draft', async () => {
    await open()
    await click(button('Show side panel'))
    let release!: () => void
    closeGate = new Promise((resolve) => { release = resolve })
    const close = button('Close Docs', panel()!)!
    close.focus()
    await click(close)
    expect(names()).toContain('Docs')
    const draft = document.createElement('textarea')
    host.appendChild(draft)
    draft.focus()
    await act(async () => { release(); await closeGate })
    await settle()
    expect(names()).toEqual(['Mail'])
    expect(document.activeElement).toBe(draft)
  })

  it('a close answered while focus is still on it moves focus to the tab shown next', async () => {
    await open()
    await click(button('Show side panel'))
    let release!: () => void
    closeGate = new Promise((resolve) => { release = resolve })
    const close = button('Close Docs', panel()!)!
    close.focus()
    await click(close)
    await act(async () => { release(); await closeGate })
    await settle()
    expect(names()).toEqual(['Mail'])
    expect(document.activeElement).toBe(tabButton('Mail'))
  })

  it('a cancelled close leaves no claim on focus: a later close from elsewhere moves nothing', async () => {
    await open()
    await click(button('Show side panel'))
    closeAnswer = 'stay'
    const close = button('Close Docs', panel()!)!
    close.focus()
    await click(close)
    expect(names()).toEqual(['Mail', 'Docs'])
    const draft = document.createElement('textarea')
    host.appendChild(draft)
    draft.focus()
    closeAnswer = 'confirm'
    await act(async () => { await useBotBrowserStore.getState().tab(noobesh.id, { op: 'close', tabId: 'docs' }) })
    await settle()
    expect(names()).toEqual(['Mail'])
    expect(document.activeElement).toBe(draft)
  })

  it('a refused close keeps its tab and leaves the panel on the tab the person moved to', async () => {
    await open()
    await click(button('Show side panel'))
    await addPanel('Files')
    await click(tabButton('Mail'))
    let refuse!: (error: Error) => void
    closeGate = new Promise((_resolve, reject) => { refuse = reject })
    await click(button('Close Docs', panel()!))
    await click(tabButton('Files'))
    await act(async () => { refuse(new Error('Offline')); await closeGate!.catch(() => {}) })
    await settle()
    expect(names()).toContain('Docs')
    expect(current()).toBe('Files')
  })

  it('a close answered after the chat moved to another bot changes nothing there', async () => {
    const other = summary('quiet', { name: 'Quiet' })
    await open()
    fake.bots = [...fake.bots, other]
    await act(async () => { await useBotsStore.getState().refresh() })
    await click(button('Show side panel'))
    let release!: () => void
    closeGate = new Promise((resolve) => { release = resolve })
    await click(button('Close Mail', panel()!))
    await act(async () => useChatsStore.getState().openBot(other.id))
    await settle()
    const before = { open: usePanelTargetStore.getState().bot?.open, names: names() }
    await act(async () => { release(); await closeGate })
    await settle()
    expect(usePanelTargetStore.getState().bot?.botId).toBe('quiet')
    expect({ open: usePanelTargetStore.getState().bot?.open, names: names() }).toEqual(before)
  })

  it('the Add panel menu goes when the panel is closed from the keyboard', async () => {
    await open()
    await click(button('Show side panel'))
    await click(button('Add panel', panel()!))
    expect(menuRow('Files')).toBeDefined()
    await click(button('Hide side panel'))
    expect(panel()).toBeNull()
    expect(menuRow('Files')).toBeUndefined()
  })

  it('keeps each bot\'s panel and tab per profile when the person goes to another bot or profile and back', async () => {
    const other = summary('quiet', { name: 'Quiet' })
    await open()
    fake.bots = [...fake.bots, other]
    await act(async () => { await useBotsStore.getState().refresh() })
    await click(button('Show side panel'))
    await addPanel('Files')
    expect(current()).toBe('Files')
    await act(async () => useChatsStore.getState().openBot(other.id))
    await settle()
    // Quiet opens as it was left: never opened, so closed.
    expect(panel()).toBeNull()
    await act(async () => useChatsStore.getState().openBot(noobesh.id))
    await settle()
    expect(current()).toBe('Files')
    expect(names()).toEqual(['Mail', 'Docs', 'Files'])
    // Another profile has its own state for the same bot.
    await act(async () => useAppStore.setState({ profileId: 'p2' }))
    await settle()
    expect(panel()).toBeNull()
    await act(async () => useAppStore.setState({ profileId: 'p1' }))
    await settle()
    expect(current()).toBe('Files')
  })

  it('keeps a dismissed preview of the same bot to its own profile, until that profile\'s panel opens and closes', async () => {
    await open()
    await click(button('Dismiss browser preview'))
    expect(button('Show browser preview')).toBeDefined()
    // Profile 2, the same bot: its preview shows, and its own panel cycle leaves profile 1's dismissal alone.
    await act(async () => useAppStore.setState({ profileId: 'p2' }))
    await settle()
    expect(button('Dismiss browser preview')).toBeDefined()
    await click(button('Show side panel'))
    await click(button('Hide side panel'))
    await click(button('Dismiss browser preview'))
    // Back in profile 1 (remounted as on a profile switch): still dismissed there.
    await act(async () => root.render(null))
    await act(async () => useAppStore.setState({ profileId: 'p1' }))
    await act(async () => root.render(createElement(Workspace)))
    await settle()
    expect(button('Show browser preview')).toBeDefined()
    // Profile 1's own open and close ends its dismissal; profile 2's stays.
    await click(button('Show side panel'))
    await click(button('Hide side panel'))
    expect(button('Dismiss browser preview')).toBeDefined()
    await act(async () => useAppStore.setState({ profileId: 'p2' }))
    await settle()
    expect(button('Show browser preview')).toBeDefined()
  })
})
