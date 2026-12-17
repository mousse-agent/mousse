// @vitest-environment jsdom
/**
 * Resume in the desktop's watched browsers (a thread's Browser panel, a bot's): the agent's ask on the page shown is said
 * on the line under the picture, with how many more wait on other pages, and the take-over toggle shows that page as
 * the person's. Its hand back is the Resume: it takes the page here first if this window does not hold it, sends what
 * the person typed first, answers that ask alone, and then gives back that same hold. A hand back with no ask on the
 * page shown, a message or hiding the view never answers one; a refused or late Resume is never sent again and never
 * releases a hold this window took since.
 */
import { act, createElement, Fragment, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserPanel } from '../../src/renderer/components/BrowserPanel'
import { BotSidePanel, useBotSidePanel } from '../../src/renderer/components/bots/BotSidePanel'
import { BotPanelSlot } from '../../src/renderer/components/bots/BotPanelSlot'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { setThreadBrowserTransport, useThreadBrowserStore } from '../../src/renderer/stores/threadBrowserStore'
import { setBotBrowserTransport, useBotBrowser, useBotBrowserStore } from '../../src/renderer/stores/botBrowserStore'
import type { ThreadBrowserFrameEvent, ThreadBrowserView } from '../../src/shared/browser/threadView'
import type { BotBrowserView } from '../../src/shared/bots/personal/browser'
import type { BotSummary } from '../../src/shared/bots/personal/chat'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

let root: Root
let host: HTMLElement
let view: ThreadBrowserView
let calls: Array<{ method: string; params: Record<string, unknown> }>
let pushFrame: ((event: ThreadBrowserFrameEvent) => void) | undefined
/** The next Resume: held until released, or refused. */
let resumeGate: Promise<void> | undefined
let refuseResume: { code: string; message: string } | undefined
let takes = 0
const threadInitial = useThreadBrowserStore.getInitialState()
const botInitial = useBotBrowserStore.getInitialState()
const tab = (id: string) => ({ id, url: `https://example.test/${id}`, title: `Page ${id}` })
const REASON = 'Check the form'
const ASKS = [{ requestId: 'ask_2', tabId: 'tab_2', reason: REASON }, { requestId: 'ask_1', tabId: 'tab_1', reason: REASON }]

beforeEach(() => {
  view = { open: true, control: 'bot', tabId: 'tab_1', tab: { url: 'https://example.test/tab_1', title: 'Page tab_1' }, tabs: [tab('tab_1'), tab('tab_2')], tabOperations: ['show', 'new', 'close'], hostAsks: ASKS, ask: { tabId: 'tab_1', requestId: 'ask_1' }, asks: REASON }
  calls = []
  pushFrame = undefined
  resumeGate = undefined
  refuseResume = undefined
  takes = 0
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request: vi.fn(async () => ({ allowed: true, pending: [] })) },
    inAppBrowser: { registerTab: vi.fn(async () => ({ uiTabId: 'ui' })), onState: () => () => {} },
    browser: { onViewFrame: () => () => {} },
    personalBots: { onBrowserFrame: () => () => {} }
  }
  setThreadBrowserTransport((async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params })
    if (method === 'browser.view.hold') {
      const request = params.request as { op: string }
      if (request.op === 'take') view = { ...view, control: 'owner', holder: 'this-view' }
      if (request.op === 'release') view = { ...view, control: 'bot', holder: 'bot' }
      // Each take gets a hold of its own, as the host gives.
      return { browser: view, ...(request.op === 'take' ? { hold: { id: `hold_${++takes}`, lastSeq: 0, computer: 'This PC' } } : {}) }
    }
    if (method === 'browser.view.resume') {
      const gate = resumeGate
      if (gate) await gate
      if (refuseResume) throw Object.assign(new Error(refuseResume.message), { code: refuseResume.code })
      const { ask: _answered, asks: _reason, ...rest } = view
      view = { ...rest, hostAsks: ASKS.filter((ask) => ask.requestId !== params.requestId) }
      return { browser: view }
    }
    if (method === 'browser.view.tab' && (params.request as { op: string }).op === 'new') {
      const { ask: _a, asks: _r, ...rest } = view
      view = { ...rest, tabs: [...view.tabs!, tab('tab_new')], tabId: 'tab_new', control: 'owner', holder: 'this-view' }
      return { browser: view, hold: { id: 'hold_new', lastSeq: 0, computer: 'This PC' } }
    }
    if (method === 'browser.view.send') return { acks: (params.inputs as Array<{ seq: number }>).map((sent) => ({ seq: sent.seq, status: 'applied' })), lastSeq: (params.inputs as Array<{ seq: number }>).at(-1)!.seq }
    if (method === 'browser.view.unwatch') return { ok: true }
    return { browser: view }
  }) as never, (listener) => {
    pushFrame = listener
    return () => { pushFrame = undefined }
  })
  useAppStore.setState({ profileId: 'profile_a', activeThreadId: 'thread_a', sidebarMode: 'projects', mainView: 'browser', mainAreaOpen: true,
    openedSurfaceKinds: ['browser'], browserTabs: [], browserActiveTabByThread: {}, turnStates: {} })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setThreadBrowserTransport(null)
  setBotBrowserTransport(null)
  useThreadBrowserStore.setState(threadInitial)
  useBotBrowserStore.setState(botInitial)
})

const settle = () => act(async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve() })
const button = (name: string) => [...host.querySelectorAll('button')].find((entry) => entry.textContent === name || entry.getAttribute('aria-label') === name)
const note = () => host.querySelector('.watched-browser-note')?.textContent ?? ''
const methods = () => calls.map((call) => call.method)
const resumes = () => calls.filter((call) => call.method === 'browser.view.resume').map((call) => call.params)
const releases = () => calls.filter((call) => call.method === 'browser.view.hold' && (call.params.request as { op: string }).op === 'release').map((call) => (call.params.request as { holdId: string }).holdId)
const state = () => useThreadBrowserStore.getState()
const toggle = () => host.querySelector<HTMLButtonElement>('.watched-browser-bar button[aria-label="Take over"]')
const pressed = () => toggle()?.getAttribute('aria-pressed') === 'true'
const press = () => act(() => toggle()!.click())

async function openView(): Promise<void> {
  act(() => root.render(createElement(BrowserPanel)))
  await vi.waitFor(() => expect(button('View')).toBeDefined())
  act(() => button('View')!.click())
  await settle()
  await vi.waitFor(() => expect(methods()).toContain('browser.view.watch'))
}
const watchId = () => calls.find((call) => call.method === 'browser.view.watch')!.params.watchId as string
const push = (event: Partial<ThreadBrowserFrameEvent>) => act(() => pushFrame!({ threadId: 'thread_a', watchId: watchId(), ...event }))
const take = () => act(async () => { await state().takeOver('thread_a') })

describe('Resume in a thread\'s browser', () => {
  it('says the shown page\'s ask and how many more wait; the hand back sends typed input first, answers that ask, then gives back that hold', async () => {
    await openView()
    expect(note()).toContain(`The agent asks: ${REASON}`)
    expect(host.querySelector('.watched-browser-asks')?.textContent).toBe('+1')
    // The agent waits for the person on this page: the toggle shows it as theirs (Play), and there is no other button.
    expect(pressed()).toBe(true)
    expect(button('Resume The agent')).toBeUndefined()
    expect(button('Give back')).toBeUndefined()
    await take()
    expect(pressed()).toBe(true)
    state().send('thread_a', { kind: 'type', text: 'done' })
    press()
    await vi.waitFor(() => expect(releases()).toEqual(['hold_1']))
    const order = methods().filter((method) => ['browser.view.send', 'browser.view.resume', 'browser.view.hold'].includes(method)).slice(-3)
    expect(order).toEqual(['browser.view.send', 'browser.view.resume', 'browser.view.hold'])
    expect(resumes()).toEqual([expect.objectContaining({ threadId: 'thread_a', holdId: 'hold_1', requestId: 'ask_1', viewId: expect.any(String) })])
    expect(state().holds.thread_a).toBeUndefined()
    expect(pressed()).toBe(false)
  })

  it('a hand back while this window does not hold the page takes it first, then answers its ask and gives that hold back', async () => {
    await openView()
    expect(state().holds.thread_a).toBeUndefined()
    press()
    await vi.waitFor(() => expect(releases()).toEqual(['hold_1']))
    const order = calls.filter((call) => ['browser.view.resume', 'browser.view.hold'].includes(call.method))
      .map((call) => call.method === 'browser.view.hold' ? (call.params.request as { op: string }).op : 'resume')
    expect(order).toEqual(['take', 'resume', 'release'])
    expect(resumes()).toEqual([expect.objectContaining({ holdId: 'hold_1', requestId: 'ask_1' })])
    expect(pressed()).toBe(false)
  })

  it('a hand back answers only the shown page\'s own ask: with the ask on another page, or none, it only gives the hold back', async () => {
    await openView()
    await take()
    // The ask is on the other page: the hand back answers nothing here, though the reasons read the same.
    push({ ask: { tabId: 'tab_2', requestId: 'ask_2' } })
    expect(pressed()).toBe(true)
    press()
    await vi.waitFor(() => expect(releases()).toEqual(['hold_1']))
    expect(resumes()).toEqual([])
    await take()
    expect(state().holds.thread_a?.id).toBe('hold_2')
    // An ask-only change back to this page makes it the person's again; null clears it, and the reason with it.
    push({ ask: { tabId: 'tab_1', requestId: 'ask_1' } })
    push({ ask: null, asks: null, hostAsks: [] })
    expect(note()).not.toContain('asks:')
    expect(host.querySelector('.watched-browser-asks')).toBeNull()
    expect(pressed()).toBe(true)
    press()
    await vi.waitFor(() => expect(releases()).toEqual(['hold_1', 'hold_2']))
    expect(resumes()).toEqual([])
  })

  it('goes when another page is shown, and an older host that names no ask is never answered by a hand back', async () => {
    await openView()
    await take()
    push({ tabId: 'tab_2', tab: { url: 'https://example.test/tab_2', title: 'Page tab_2' } })
    expect(state().views.thread_a?.ask).toBeUndefined()
    act(() => root.unmount())
    root = createRoot(host)
    useThreadBrowserStore.setState(threadInitial)
    const { ask: _a, hostAsks: _h, asks: _r, tabOperations: _o, ...older } = view
    view = { ...older, open: true, control: 'bot', holder: 'bot', tabId: 'tab_1', tabs: [tab('tab_1')] }
    await openView()
    expect(pressed()).toBe(false)
    await take()
    press()
    await vi.waitFor(() => expect(releases()).toHaveLength(1))
    expect(resumes()).toEqual([])
  })

  it('sends one Resume however often it is asked for, and a refused one is said, read again, and not sent again', async () => {
    await openView()
    await take()
    let release!: () => void
    resumeGate = new Promise<void>((resolve) => { release = resolve })
    refuseResume = { code: 'stale_ask', message: 'The agent no longer asks on this page.' }
    press()
    act(() => { void state().resume('thread_a') })
    await vi.waitFor(() => expect(resumes()).toHaveLength(1))
    // On its way: the toggle cannot be pressed again.
    expect(toggle()!.disabled).toBe(true)
    const reads = calls.filter((call) => call.method === 'browser.view.get').length
    await act(async () => { release(); await Promise.resolve() })
    await vi.waitFor(() => expect(state().error).toBe('The agent no longer asks on this page.'))
    await vi.waitFor(() => expect(calls.filter((call) => call.method === 'browser.view.get').length).toBeGreaterThan(reads))
    expect(resumes()).toHaveLength(1)
    expect(releases()).toEqual([])
    expect(state().holds.thread_a?.id).toBe('hold_1')
  })

  it('a Resume answered after a New moved this window\'s hold releases nothing of the new page', async () => {
    await openView()
    await take()
    let release!: () => void
    resumeGate = new Promise<void>((resolve) => { release = resolve })
    press()
    await vi.waitFor(() => expect(resumes()).toHaveLength(1))
    await act(async () => { await state().tab('thread_a', { op: 'new' }) })
    expect(state().holds.thread_a?.id).toBe('hold_new')
    await act(async () => { release(); await Promise.resolve() })
    await settle()
    expect(releases()).toEqual([])
    expect(state().holds.thread_a?.id).toBe('hold_new')
  })

  it('a Resume answered after the connection dropped releases nothing and is not sent again', async () => {
    await openView()
    await take()
    let release!: () => void
    resumeGate = new Promise<void>((resolve) => { release = resolve })
    press()
    await vi.waitFor(() => expect(resumes()).toHaveLength(1))
    push({ stalled: 'offline' })
    expect(state().holds.thread_a).toBeUndefined()
    push({ live: true })
    await act(async () => { release(); await Promise.resolve() })
    await settle()
    expect(releases()).toEqual([])
    expect(resumes()).toHaveLength(1)
  })

  it('an old peer that refuses the method is said, and nothing is guessed or retried', async () => {
    await openView()
    await take()
    refuseResume = { code: 'computer_outdated', message: 'Update Mousse on that computer.' }
    press()
    await vi.waitFor(() => expect(state().error).toBe('Update Mousse on that computer.'))
    expect(resumes()).toHaveLength(1)
    expect(releases()).toEqual([])
  })
})

describe('Resume in a bot\'s browser', () => {
  let botView: BotBrowserView
  const bot = { id: 'bot_a', name: 'Helper', threads: [] } as unknown as BotSummary
  function Harness() {
    const side = useBotSidePanel(bot.id)
    const browser = useBotBrowser(bot.id)
    useEffect(() => { side.show('browser') }, [])
    return createElement(Fragment, null, createElement(BotSidePanel, { bot, state: side, browser, folder: null, file: null, onFile: () => undefined } as never), createElement(BotPanelSlot))
  }
  beforeEach(() => {
    botView = { open: true, control: 'bot', activations: ['act_1'], tabId: 'tab_1', tab: { url: 'https://example.test/tab_1', title: 'Page tab_1' }, tabs: [tab('tab_1')], tabOperations: ['show', 'new', 'close'], hostAsks: [ASKS[1]!], ask: { tabId: 'tab_1', requestId: 'ask_1' }, asks: REASON } as BotBrowserView
    setBotBrowserTransport((async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params })
      if (method === 'bots.browser.unwatch') return { ok: true }
      if (method === 'bots.browser.hold') {
        const request = params.request as { op: string }
        if (request.op === 'take') botView = { ...botView, control: 'owner', holder: 'this-view' }
        if (request.op === 'release') botView = { ...botView, control: 'bot', holder: 'bot' }
        return { browser: botView, ...(request.op === 'take' ? { hold: { id: 'hold_b', lastSeq: 0, computer: 'This PC' } } : {}) }
      }
      if (method === 'bots.browser.resume') {
        const { ask: _a, asks: _r, ...rest } = botView
        botView = { ...rest, hostAsks: [] } as BotBrowserView
      }
      return { browser: botView }
    }) as never)
  })

  it('the hand back answers the held page\'s ask, then gives back that hold', async () => {
    useAppStore.setState({ sidebarMode: 'chats' })
    act(() => root.render(createElement(Harness)))
    await vi.waitFor(() => expect(host.querySelector('aside.watched-browser-pane')).not.toBeNull())
    await vi.waitFor(() => expect(note()).toContain(`Helper asks: ${REASON}`))
    expect(button('Resume Helper')).toBeUndefined()
    expect(pressed()).toBe(true)
    expect(toggle()!.title).toBe('Hand back to Helper')
    await act(async () => { await useBotBrowserStore.getState().takeOver('bot_a') })
    press()
    await vi.waitFor(() => expect(calls.some((call) => call.method === 'bots.browser.hold' && (call.params.request as { op: string }).op === 'release')).toBe(true))
    const order = calls.map((call) => call.method).filter((method) => method === 'bots.browser.resume' || method === 'bots.browser.hold').slice(-2)
    expect(order).toEqual(['bots.browser.resume', 'bots.browser.hold'])
    expect(calls.find((call) => call.method === 'bots.browser.resume')!.params).toMatchObject({ botId: 'bot_a', holdId: 'hold_b', requestId: 'ask_1' })
    expect(calls.find((call) => call.method === 'bots.browser.hold' && (call.params.request as { op: string }).op === 'release')!.params.request).toEqual({ op: 'release', holdId: 'hold_b' })
    expect(useBotBrowserStore.getState().holds.bot_a).toBeUndefined()
  })
})
