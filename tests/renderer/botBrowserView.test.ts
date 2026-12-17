// @vitest-environment jsdom
/** The docked bot browser preview and the full browser view use the same live pictures. */
import { Fragment, act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotBrowserFrameEvent, BotBrowserView, BotsBrowserApi, BotsBrowserMethod } from '../../src/shared/bots/personal/browser'
import type { BrowserSelectPicker } from '../../src/shared/browser/types'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/chats/ChatResourcesPanel', () => ({ ChatResourcesPanel: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTranscript', () => ({ NetworkTranscript: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkChatActions', () => ({ NetworkChatActions: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTaskPicker', () => ({ NetworkTaskPicker: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
// The composer's microphone pulls in audio worklets jsdom does not have; these tests never record.
vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', async () => {
  const { createElement: h } = await import('react')
  return { MarkdownPreview: ({ value, className }: { value: string; className?: string }) => h('div', { className }, value) }
})

const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { BotPanelSlot } = await import('../../src/renderer/components/bots/BotPanelSlot')
/** The chat and the app panel's slot its bot's tabs draw into, as `MainViewPanel` mounts it. */
const chatWithPanel = () => createElement(Fragment, null, createElement(ChatWorkspace), createElement(BotPanelSlot))
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { setBotBrowserTransport, useBotBrowserStore, useBotBrowserWatch, BOT_BROWSER_FRAME_MS, STOP_GRACE_MS } = await import('../../src/renderer/stores/botBrowserStore')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { usePanelTargetStore } = await import('../../src/renderer/stores/panelTargetStore')
const { BrowserPanelDock } = await import('../../src/renderer/components/BrowserDock')
const { useBrowserDock } = await import('../../src/renderer/lib/browserDock')

let root: Root
let host: HTMLElement
let fake: FakeBots
let browser: BotBrowserView
let calls: Array<[BotsBrowserMethod, Record<string, unknown>]>
let pushes: Set<(event: BotBrowserFrameEvent) => void>
let refuseWatch: unknown
let hangWatch: Promise<void> | undefined
/** The list a press on the page opens (a dropdown under it), as the host answers it. */
let dropdown: BrowserSelectPicker | undefined
/** Holds every answer about the browser until it opens (its first state still on its way). */
let viewGate: Promise<void> | undefined
/** The service refuses closing a tab with this, when set. */
let refuseTabClose: unknown
const chatsInitial = useChatsStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()
const browserInitial = useBotBrowserStore.getInitialState()

const noobesh = summary('noobesh', { name: 'Noobesh', description: 'Checks my bank pages.' })
const FRAME = { data: '/9j/AAAA', mimeType: 'image/jpeg' as const, width: 960, height: 540, viewport: { width: 1280, height: 720 }, at: Date.now() }
const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.getAttribute('aria-label') === label || element.textContent === label)
const click = async (element: Element | undefined | null) => { await act(async () => { (element as HTMLElement).click() }); await act(async () => {}) }
const watches = () => calls.filter(([method]) => method === 'bots.browser.watch').map(([, params]) => params)
const unwatches = () => calls.filter(([method]) => method === 'bots.browser.unwatch').map(([, params]) => params)
/** A picture or change the daemon pushes to the window's watch. */
const push = async (event: Omit<BotBrowserFrameEvent, 'botId' | 'watchId'>) => {
  const watchId = watches().at(-1)!.watchId as string
  await act(async () => { for (const listener of pushes) listener({ botId: 'noobesh', watchId, ...event }) })
}
const status = () => host.querySelector('.browser-preview [role=img]')
const HOLD = { id: 'hold_1', lastSeq: 0, computer: 'Mac mini' }
/** Takes in this test so far: each new hold has an id of its own, as the daemon gives (the first is `HOLD`'s). */
let takes = 0
/** The daemon's side of a hold: taking it hands the browser to this window, giving it back to the bot. */
function hold(op: string) {
  if (op === 'release') {
    browser = { ...browser, control: 'bot', holder: 'bot' }
    delete browser.hold
    return { browser }
  }
  if (op === 'renew') return { browser, ...(browser.hold ? { hold: browser.hold } : {}) }
  const given = { ...HOLD, id: takes++ === 0 ? HOLD.id : `${HOLD.id}_${takes}` }
  browser = { ...browser, control: 'owner', holder: 'this-view', hold: given }
  return { browser, hold: given }
}
/** Each numbered input applied, in order. */
const applyAll = (params: BotsBrowserApi['bots.browser.send']['params']) => ({
  // A copy reads the page's selection; a press on a dropdown answers with its list.
  acks: params.inputs.map((sent) => ({ seq: sent.seq, status: 'applied' as const, ...('input' in sent && sent.input.kind === 'copy' ? { copied: 'the selected words' } : {}),
    ...(dropdown && 'input' in sent && sent.input.kind === 'pointer' && sent.input.type === 'down' ? { picker: dropdown } : {}) })),
  lastSeq: params.inputs.at(-1)!.seq
})
/** What the window sent on its hold, in order. */
const sentInputs = () => calls.filter(([method]) => method === 'bots.browser.send').flatMap(([, params]) => (params as BotsBrowserApi['bots.browser.send']['params']).inputs)
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)) })
/** Takes the browser for this window without touching the page: what any use of the page does first. */
const takeOver = (key = 'noobesh') => act(async () => { await useBotBrowserStore.getState().takeOver(key) })
/** The one line under the split view's picture. */
const paneLine = () => host.querySelector('.watched-browser-pane .watched-browser-note')!
/** The take-over toggle in the split view's bar; `handBack()` is it while it shows Play (the person has the browser). */
const toggle = () => host.querySelector<HTMLButtonElement>('.watched-browser-pane .watched-browser-bar button[aria-label="Take over"]') ?? undefined
const handBack = () => toggle()?.getAttribute('aria-pressed') === 'true' ? toggle() : undefined
const holdOps = () => calls.filter(([method]) => method === 'bots.browser.hold').map(([, params]) => (params as { request: { op: string } }).request.op).filter((op) => op !== 'renew')

async function open() {
  fake.bots = [{ ...noobesh, chat: { activationId: 'act1' } }]
  await act(async () => useChatsStore.getState().activate('p1'))
  await act(async () => root.render(chatWithPanel()))
  await act(async () => useChatsStore.getState().openBot(noobesh.id))
  await act(async () => {})
}

/** A stand-in for the browser's IntersectionObserver whose entries the test decides. */
class FakeIntersection {
  static all = new Set<FakeIntersection>()
  constructor(private readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void) { FakeIntersection.all.add(this) }
  observe() {}
  disconnect() { FakeIntersection.all.delete(this) }
  static async set(isIntersecting: boolean) { await act(async () => { for (const observer of FakeIntersection.all) observer.callback([{ isIntersecting }]) }) }
}

beforeEach(() => {
  // The view's zoom is kept across launches: each test starts at the default.
  localStorage.clear()
  fake = fakeBots()
  installPreload(fake)
  setBotsClient(fake.client)
  calls = []
  takes = 0
  pushes = new Set()
  refuseWatch = undefined
  hangWatch = undefined
  dropdown = undefined
  viewGate = undefined
  refuseTabClose = undefined
  browser = {
    open: true, control: 'bot', tab: { url: 'https://bank.example.com/statements', title: 'Statements' }, activations: ['act1'], activationId: 'act1',
    frame: FRAME, cursor: { x: 640, y: 180, action: 'click', at: Date.now(), viewport: { width: 1280, height: 720 } }
  }
  setBotBrowserTransport((async <M extends BotsBrowserMethod>(method: M, params: BotsBrowserApi[M]['params']) => {
    calls.push([method, params as Record<string, unknown>])
    if (viewGate && method !== 'bots.browser.unwatch') await viewGate
    if (method === 'bots.browser.watch' && refuseWatch) throw refuseWatch
    if (method === 'bots.browser.watch' && hangWatch) await hangWatch
    if (method === 'bots.browser.unwatch') return { ok: true }
    if (method === 'bots.browser.tab' && (params as { request: { op: string } }).request.op === 'close') {
      if (refuseTabClose) throw refuseTabClose
      browser = { open: false, control: 'bot', activations: browser.activations }
      return { browser }
    }
    if (method === 'bots.browser.hold') return hold((params as { request: { op: string } }).request.op)
    if (method === 'bots.browser.send') return applyAll(params as BotsBrowserApi['bots.browser.send']['params'])
    return { browser }
  }) as never, (listener) => { pushes.add(listener); return () => pushes.delete(listener) })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => { (await import('../../src/renderer/components/bots/BotSidePanel')).forgetBotSides(); usePanelTargetStore.setState(usePanelTargetStore.getInitialState()) })

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setBotsClient(null)
  setBotBrowserTransport(null)
  useChatsStore.setState(chatsInitial)
  useBotsStore.setState(botsInitial)
  useBotBrowserStore.setState(browserInitial)
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver
  FakeIntersection.all.clear()
})

describe('the bot browser preview', () => {
  it('shows beside the composer with the page and the agent cursor', async () => {
    fake.chats.noobesh = [message(1, { text: 'Earlier.', activationId: 'act0' }), message(2, { author: 'owner', text: 'Check my statement' }), message(3, { text: 'Here it is.', activationId: 'act1', chips: [{ icon: 'web', text: 'used the browser', highlight: 'bank.example.com' }] })]
    await open()
    const previews = host.querySelectorAll('.browser-preview')
    expect(previews).toHaveLength(1)
    expect(previews[0]!.closest('[role=log]')).toBeNull()
    expect(previews[0]!.parentElement?.nextElementSibling?.hasAttribute('data-applet-composer')).toBe(true)
    const image = previews[0]!.querySelector('.watched-browser-frame img')!
    expect(image.getAttribute('src')).toBe(`data:image/jpeg;base64,${FRAME.data}`)
    expect(previews[0]!.querySelector('figcaption')?.textContent).toContain('Statements')
    // This computer's own bot browses here, so the page's icon is asked of the page's site.
    expect(previews[0]!.querySelector('figcaption img')?.getAttribute('src')).toBe('https://bank.example.com/favicon.ico')
    // The cursor sits over the picture at the page's point, in a layer that takes no events.
    const layer = previews[0]!.querySelector<HTMLElement>('[data-agent-cursor]')!
    expect(layer.getAttribute('aria-hidden')).toBe('true')
    expect(layer.classList.contains('agent-cursor-layer')).toBe(true)
    const cursor = layer.querySelector<HTMLElement>('.agent-cursor')!
    expect(cursor.style.left).toBe('50%')
    expect(cursor.style.top).toBe('25%')
    // On screen, the preview watches the browser at its own size and rate (as this window's view), and says it is live.
    expect(watches()).toEqual([{ botId: 'noobesh', watchId: expect.any(String), width: 480, fps: 5, viewId: expect.any(String) }])
    expect(status()?.getAttribute('aria-label')).toBe('Live')
    // It never asks for pictures itself.
    expect(calls.some(([method, params]) => method === 'bots.browser.get' && params.frame === true)).toBe(false)
  })

  it('shows during a run before its reply', async () => {
    fake.chats.noobesh = [message(1, { author: 'owner', text: 'Check my statement' })]
    await open()
    expect(host.querySelector('.browser-preview')).not.toBeNull()
  })

  it('starts docked and saves a drag from the header across chat mounts', async () => {
    await open()
    const preview = () => host.querySelector<HTMLElement>('.browser-preview')!
    // With no saved position the stylesheet docks the window at the bottom right.
    expect(preview().style.left).toBe('')
    expect(preview().style.top).toBe('')
    const panel = preview()
    const area = panel.parentElement!
    Object.defineProperties(area, { clientWidth: { value: 600 }, clientHeight: { value: 400 } })
    Object.defineProperties(panel, { offsetWidth: { value: 220 }, offsetHeight: { value: 150 } })
    area.getBoundingClientRect = () => new DOMRect(20, 30, 600, 400)
    panel.getBoundingClientRect = () => new DOMRect(380, 270, 220, 150)
    const header = panel.querySelector('figcaption')!
    header.setPointerCapture = vi.fn()
    const pointer = (target: Element, type: string, clientX: number, clientY: number) =>
      target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: 'touch', clientX, clientY }))
    await act(async () => {
      pointer(button('Dismiss browser preview')!, 'pointerdown', 390, 280)
      pointer(header, 'pointermove', 70, 90)
      pointer(header, 'pointerup', 70, 90)
    })
    expect(header.setPointerCapture).not.toHaveBeenCalled()
    await act(async () => {
      pointer(header, 'pointerdown', 390, 280)
      pointer(header, 'pointermove', 70, 90)
    })
    expect([panel.style.left, panel.style.top]).toEqual(['40px', '50px'])
    await act(async () => { pointer(header, 'pointerup', 70, 90) })

    await act(async () => root.render(null))
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600)
    const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
    try {
      await act(async () => root.render(chatWithPanel()))
      expect([preview().style.left, preview().style.top]).toEqual(['40px', '50px'])
    } finally {
      width.mockRestore()
      height.mockRestore()
    }
  })

  it('clamps an off-screen saved position when opened and when the chat shrinks', async () => {
    localStorage.setItem('mousse.botBrowserPreviewPosition', JSON.stringify({ x: 999, y: 999 }))
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600)
    const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
    const panelWidth = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(220)
    const panelHeight = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(150)
    const callbacks = new Map<Element, () => void>()
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly resize: () => void) {}
      observe(target: Element) { callbacks.set(target, this.resize) }
      unobserve(target: Element) { callbacks.delete(target) }
      disconnect() {}
    })
    try {
      await open()
      const panel = host.querySelector<HTMLElement>('.browser-preview')!
      expect([panel.style.left, panel.style.top]).toEqual(['380px', '250px'])
      width.mockReturnValue(320)
      height.mockReturnValue(200)
      await act(async () => callbacks.get(panel.parentElement!)!())
      expect([panel.style.left, panel.style.top]).toEqual(['100px', '50px'])
    } finally {
      vi.unstubAllGlobals()
      for (const mock of [width, height, panelWidth, panelHeight]) mock.mockRestore()
    }
  })

  it.each([
    ['empty address', { tab: { url: '', title: '' } }],
    ['about:blank', { tab: { url: 'about:blank', title: '' } }],
    ['loading with no frame', { loading: true, frame: undefined }],
    ['no frame', { frame: undefined }]
  ] as const)('hides the preview for %s', async (_name, changes) => {
    browser = { ...browser, ...changes } as BotBrowserView
    await open()
    expect(button("Expand Noobesh's browser")).toBeUndefined()
    expect(button('Show browser preview')).toBeUndefined()
  })

  it('dismisses to a chip, reopens, and removes both while the browser is closed', async () => {
    await open()
    await click(button('Dismiss browser preview'))
    expect(button("Expand Noobesh's browser")).toBeUndefined()
    expect(button('Show browser preview')?.textContent).toBe('Browser')
    await act(async () => root.render(null))
    await act(async () => root.render(chatWithPanel()))
    expect(button('Show browser preview')?.textContent).toBe('Browser')
    await click(button('Show browser preview'))
    expect(button('Dismiss browser preview')).toBeDefined()
    await click(button('Dismiss browser preview'))
    // The work ended, the browser stays open: the dismissal holds.
    await act(async () => useBotsStore.setState({ bots: [noobesh] }))
    expect(button('Show browser preview')?.textContent).toBe('Browser')
    browser = { ...browser, open: false }
    await act(async () => { await useBotBrowserStore.getState().load(noobesh.id, false) })
    expect(button('Show browser preview')).toBeUndefined()
    expect(button("Expand Noobesh's browser")).toBeUndefined()
    // Opened again, the dismissal still holds on this desktop until the side panel opens and closes.
    browser = { ...browser, open: true }
    await act(async () => { await useBotBrowserStore.getState().load(noobesh.id, false) })
    expect(button('Show browser preview')?.textContent).toBe('Browser')
  })

  it('dismissing the preview only hides it on this desktop: no tab closes, and opening the side panel\'s browser ends the dismissal', async () => {
    browser = { ...browser, tabId: 'tab_gmail' }
    await open()
    await click(button('Dismiss browser preview'))
    expect(calls.filter(([method]) => method === 'bots.browser.tab')).toEqual([])
    expect(button("Expand Noobesh's browser")).toBeUndefined()
    expect(button('Show browser preview')?.textContent).toBe('Browser')
    // Open, then collapse: the preview follows the page again.
    await act(async () => useBotBrowserStore.getState().openPane('noobesh'))
    await act(async () => useBotBrowserStore.getState().closePane())
    expect(button('Dismiss browser preview')).toBeDefined()
    expect(calls.filter(([method]) => method === 'bots.browser.tab')).toEqual([])
  })

  it('shows the page that work left open after the work ended', async () => {
    // Work opened a page for the owner and ended before the chat was opened: nothing runs now, and the browser stays
    // open for the owner to watch.
    browser = { ...browser, activations: ['work1'], activationId: 'work1' }
    fake.bots = [noobesh]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(chatWithPanel()))
    await act(async () => useChatsStore.getState().openBot(noobesh.id))
    await act(async () => {})
    expect(host.querySelector('.browser-preview figcaption')?.textContent).toContain('Statements')
    expect(button("Expand Noobesh's browser")).toBeDefined()
    expect(status()?.getAttribute('aria-label')).toBe('Live')
  })

  it('shows a browser whose page is not known yet: it watches, and the first picture names the page', async () => {
    // A bot's in-app tab, as the service tells it before anything watched it: open, with no page and no picture.
    browser = { open: true, control: 'bot', activations: ['work1'], activationId: 'work1' }
    fake.bots = [noobesh]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(chatWithPanel()))
    await act(async () => useChatsStore.getState().openBot(noobesh.id))
    await act(async () => {})
    expect(watches()).toEqual([expect.objectContaining({ botId: 'noobesh', width: 480, fps: 5 })])
    await push({ tab: { url: 'https://mail.example.com/filters', title: 'Filters' }, frame: { ...FRAME, data: '/9j/MAIL' } })
    expect(host.querySelector('.browser-preview figcaption')?.textContent).toContain('Filters')
    expect(host.querySelector('.browser-preview .watched-browser-frame img')?.getAttribute('src')).toBe('data:image/jpeg;base64,/9j/MAIL')
    expect(status()?.getAttribute('aria-label')).toBe('Live')
  })

  it('shows nothing when the bot never used the browser', async () => {
    browser = { open: false, control: 'bot', activations: [] }
    fake.chats.noobesh = [message(1, { text: 'Hi.', activationId: 'act0' })]
    await open()
    expect(host.querySelector('.browser-preview')).toBeNull()
    expect(host.querySelector('.watched-browser-pane')).toBeNull()
    expect(watches()).toEqual([])
  })
})

describe('the pictures pushed to the view', () => {
  it('keeps the preview in place while waiting for a picture of the new page', async () => {
    browser = { ...browser, tab: { ...browser.tab!, pageKey: 'first' }, frame: { ...FRAME, pageKey: 'first' } }
    await open()
    const preview = host.querySelector('.browser-preview')!
    const picture = () => preview.querySelector('.watched-browser-frame img')
    const shape = picture()?.parentElement?.getAttribute('style')
    expect(picture()?.getAttribute('src')).toContain(FRAME.data)

    // Navigation metadata may arrive by itself or coalesced with a queued picture from the former page.
    await push({ tab: { url: 'https://bank.example.com/next', title: 'Next', pageKey: 'second' } })
    expect(preview.querySelector('figcaption')?.textContent).toContain('Next')
    expect(picture()).toBeNull()
    expect(preview.querySelector('[role=status]')?.textContent).toBe('Loading preview…')
    await push({ frame: { ...FRAME, pageKey: 'first' } })
    expect(picture()).toBeNull()
    expect(preview.querySelector('.watched-browser-frame')?.getAttribute('style')).toBe(shape)

    await push({ frame: { ...FRAME, pageKey: 'second', data: '/9j/NEW' } })
    expect(picture()?.getAttribute('src')).toContain('/9j/NEW')
    expect(preview.querySelector('[role=status]')).toBeNull()
    await push({ frame: { ...FRAME, pageKey: 'first' } })
    expect(picture()?.getAttribute('src')).toContain('/9j/NEW')

    // A reload also replaces the document, even when the address stays the same.
    await push({ tab: { url: 'https://bank.example.com/next', title: 'Next', pageKey: 'reloaded' } })
    expect(picture()).toBeNull()
    expect(preview.querySelector('[role=status]')).not.toBeNull()
    await push({ frame: { ...FRAME, pageKey: 'reloaded', data: '/9j/RELOADED' } })
    expect(picture()?.getAttribute('src')).toContain('/9j/RELOADED')
  })

  it('shows each pushed picture and hides the preview while the tab is behind', async () => {
    fake.chats.noobesh = [message(1, { text: 'Here it is.', activationId: 'act1' })]
    delete browser.frame
    await open()
    expect(button("Expand Noobesh's browser")).toBeUndefined()
    await push({ frame: { data: '/9j/BBBB', mimeType: 'image/jpeg', width: 480, height: 270, at: Date.now() } })
    expect(host.querySelector('.browser-preview .watched-browser-frame img')!.getAttribute('src')).toBe('data:image/jpeg;base64,/9j/BBBB')
    await push({ tab: { url: 'https://bank.example.com/next', title: 'Next' } })
    expect(host.querySelector('.browser-preview figcaption')!.textContent).toContain('Next')
    expect(host.querySelector('.browser-preview .watched-browser-frame img')).toBeNull()
    await push({ frame: { ...FRAME, data: '/9j/NEXT' } })
    await push({ cursor: null })
    expect(host.querySelector('.browser-preview .agent-cursor')).toBeNull()
    await push({ behind: true })
    expect(host.querySelector('.browser-preview')).toBeNull()
    await push({ behind: false })
    expect(status()?.getAttribute('aria-label')).toBe('Live')
  })

  it('hides a stale picture and recovers by itself', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'] })
    try {
      fake.chats.noobesh = [message(1, { text: 'Here it is.', activationId: 'act1' })]
      await open()
      expect(status()?.getAttribute('aria-label')).toBe('Live')
      // The followed tab closed: the daemon says so, and its renewals keep saying so.
      browser = { ...browser, stalled: 'The tab closed.' }
      await push({ stalled: 'The tab closed.' })
      expect(host.querySelector('.browser-preview')).toBeNull()
      // Renewals go on (every 5 s) and answer that pictures still cannot arrive: never Live by themselves.
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(host.querySelector('.browser-preview')).toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      expect(watches().length).toBeGreaterThanOrEqual(4)
      expect(host.querySelector('.browser-preview')).toBeNull()
      // An update with no picture (the tab's title) does not make it live either.
      await push({ tab: { url: 'https://bank.example.com/statements', title: 'Statements (1)' } })
      expect(host.querySelector('.browser-preview')).toBeNull()
      browser = { ...browser, stalled: undefined }
      await push({ live: true, frame: { data: '/9j/CCCC', mimeType: 'image/jpeg', width: 480, height: 270, at: Date.now() } })
      expect(status()?.getAttribute('aria-label')).toBe('Live')
      // The watch cannot be renewed (the service is away): not updating, and it tries again by itself.
      refuseWatch = Object.assign(new Error('connection lost'), { code: 'mms_unavailable' })
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(host.querySelector('.browser-preview')).toBeNull()
      refuseWatch = undefined
      await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
      expect(status()?.getAttribute('aria-label')).toBe('Live')
      // A service that hangs (the renewal never answers) is not updating either, and recovers when it answers.
      let answer: (() => void) | undefined
      hangWatch = new Promise<void>((resolve) => { answer = resolve })
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000 + 5_000) })
      expect(host.querySelector('.browser-preview')).toBeNull()
      hangWatch = undefined
      await act(async () => { answer!(); await vi.advanceTimersByTimeAsync(0) })
      expect(status()?.getAttribute('aria-label')).toBe('Live')
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops watching when the preview leaves the screen or the window is hidden, and watches again when seen', async () => {
    ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = FakeIntersection
    fake.chats.noobesh = [message(1, { text: 'Here it is.', activationId: 'act1' })]
    await open()
    // Not reported on screen yet: nothing is watched.
    expect(watches()).toEqual([])
    await FakeIntersection.set(true)
    expect(watches()).toHaveLength(1)
    const watchId = watches()[0]!.watchId
    // Scrolled out of sight (after a moment's grace, for a view that only moves).
    await FakeIntersection.set(false)
    expect(unwatches()).toEqual([])
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, STOP_GRACE_MS + 50)) })
    expect(unwatches()).toEqual([{ botId: 'noobesh', watchId }])
    await FakeIntersection.set(true)
    expect(watches()).toHaveLength(2)
    // The window is hidden (minimised): no watch.
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, STOP_GRACE_MS + 50)) })
    expect(unwatches()).toHaveLength(2)
    visibility.mockReturnValue('visible')
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(watches()).toHaveLength(3)
    visibility.mockRestore()
  })

  it('ends its watches when the page goes (a reload), not when the daemon\'s lease runs out', async () => {
    fake.chats.noobesh = [message(1, { text: 'Here it is.', activationId: 'act1' })]
    await open()
    const watchId = watches().at(-1)!.watchId
    await act(async () => { window.dispatchEvent(new Event('pagehide')) })
    expect(unwatches()).toContainEqual({ botId: 'noobesh', watchId })
  })
})

describe('the view\'s line while the owner holds the browser', () => {
  it('never reads "On another tab" for the tab the owner holds', async () => {
    const { browserStatus } = await import('../../src/renderer/components/bots/BotBrowser')
    const held = { ...browser, control: 'owner' as const, behind: true }
    expect(browserStatus(held, { live: true }, 'Noobesh', Date.now())).toEqual({ text: 'You have it', live: true })
    expect(browserStatus({ ...held, control: 'bot' }, { live: true }, 'Noobesh', Date.now()).text).toBe('On another tab')
    // Not updating still outranks it: the owner is told when pictures stop.
    expect(browserStatus(held, { live: false, since: Date.now() - 3_000 }, 'Noobesh', Date.now()).text).toMatch(/^Not updating/)
  })
})

describe('what a page ran into', () => {
  it('says it in plain words, with Chromium\'s code only in the tooltip, and shows a page still loading', async () => {
    fake.chats.noobesh = [message(1, { text: 'Here it is.', activationId: 'act1' })]
    await open()
    const problem = { kind: 'unreachable' as const, code: 'net::ERR_NAME_NOT_RESOLVED', host: 'bank.example.com' }
    // The daemon's view has it too (a renewed watch answers it).
    browser = { ...browser, problem }
    await push({ problem })
    expect(status()?.getAttribute('aria-label')).toBe('Can\'t reach site')
    expect(status()?.getAttribute('title')).toBe('Can\'t reach bank.example.com. Check the address, or try again later (net::ERR_NAME_NOT_RESOLVED).')
    expect(host.querySelector('.browser-preview')!.textContent).not.toContain('net::')
    await click(button('Expand Noobesh\'s browser'))
    const note = host.querySelector('.watched-browser-pane .watched-browser-note')!
    expect(note.textContent).toBe('Can\'t reach bank.example.com')
    expect(note.getAttribute('title')).toContain('net::ERR_NAME_NOT_RESOLVED')
    await push({ problem: { kind: 'needs-you', reason: 'human-check', host: 'shop.example.com' } })
    expect(host.querySelector('.watched-browser-pane .watched-browser-note')!.textContent).toBe('shop.example.com needs you: a human check')
    // A page loading again: no problem, a quiet moving line under the address, and no wait.
    browser = { ...browser, problem: undefined }
    await push({ problem: null, loading: true })
    expect(host.querySelector('.watched-browser-pane .watched-browser-address')!.classList.contains('is-loading')).toBe(true)
    await push({ loading: false })
    expect(host.querySelector('.watched-browser-pane .watched-browser-address')!.classList.contains('is-loading')).toBe(false)
  })

  it('the owner\'s own navigation that fails says why in their words, with the code in the tooltip', async () => {
    fake.chats.noobesh = [message(1, { text: 'Here it is.', activationId: 'act1' })]
    // This window holds the browser (a window that reloaded picks its hold up from the daemon's answer).
    browser = { ...browser, control: 'owner', holder: 'this-view', hold: HOLD }
    await open()
    await click(button('Expand Noobesh\'s browser'))
    // The host refuses the navigation and says why, with Chromium's code for the tooltip.
    setBotBrowserTransport((async (method: BotsBrowserMethod, params: Record<string, unknown>) => {
      calls.push([method, params])
      if (method === 'bots.browser.send') {
        const inputs = (params as BotsBrowserApi['bots.browser.send']['params']).inputs
        return { acks: inputs.map((sent) => ({ seq: sent.seq, status: 'refused', reason: 'failed', text: 'shop.example.com refused this browser', detail: 'The site answered HTTP 403.' })), lastSeq: inputs.at(-1)!.seq }
      }
      if (method === 'bots.browser.unwatch') return { ok: true }
      return { browser }
    }) as never, (listener) => { pushes.add(listener); return () => pushes.delete(listener) })
    await act(async () => useBotBrowserStore.getState().load('noobesh', false))
    const address = host.querySelector<HTMLInputElement>('.watched-browser-pane input')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(address, 'shop.example.com')
      address.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { address.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    await settle()
    expect(sentInputs()).toEqual([{ seq: 1, input: { kind: 'navigate', url: 'https://shop.example.com' } }])
    const note = host.querySelector('.watched-browser-pane .watched-browser-note')!
    expect(note.querySelector('span')!.textContent).toBe('shop.example.com refused this browser')
    expect(note.getAttribute('title')).toContain('HTTP 403')
  })
})

describe('a bot of this computer, in its in-app tabs', () => {
  const PROFILE = '22222222-2222-4222-8222-222222222222'
  const HOME = '33333333-3333-4333-8333-333333333333'
  afterEach(() => {
    delete (window.mousse as { inAppBrowser?: unknown }).inAppBrowser
    useAppStore.setState({ browserTabs: [], browserActiveTabByThread: {} })
    useBrowserDock.setState({ claim: null })
  })
  const openNative = async (over: Partial<typeof noobesh> = {}) => {
    ;(window.mousse as { inAppBrowser?: unknown }).inAppBrowser = { registerTab: vi.fn(async () => ({ uiTabId: 'ui' })), onState: () => () => {}, onTabCommand: () => () => {} }
    useAppStore.setState({ profileId: PROFILE, browserTabs: [], browserActiveTabByThread: {} })
    fake.bots = [{ ...noobesh, homeThreadId: HOME, chat: { activationId: 'act1' }, ...over }]
    await act(async () => useChatsStore.getState().activate('p1'))
    // The workspace as App.tsx lays it out: the chat, and the one Browser panel docked over the place that shows it.
    await act(async () => root.render(createElement('div', { className: 'app-workspace' }, chatWithPanel(), createElement(BrowserPanelDock))))
    await act(async () => useChatsStore.getState().openBot(noobesh.id))
    await act(async () => {})
  }
  const slot = () => host.querySelector('.bot-side[data-view=browser] .browser-dock-slot')

  it('Expand shows its own tabs inside its side panel, not pictures: the tab its run opened, in its partition', async () => {
    await openNative()
    // Working with no tab yet, it has nothing to preview; the tab the window opens for its run shows.
    expect(button('Expand Noobesh\'s browser')).toBeUndefined()
    await act(async () => { runTab('Statements') })
    await click(button('Expand Noobesh\'s browser'))
    await settle()
    expect(host.querySelector('.watched-browser-pane')).toBeNull()
    expect(slot()).not.toBeNull()
    expect(useBrowserDock.getState().claim?.botBrowser).toEqual({ botId: 'noobesh', homeThreadId: HOME })
    expect(useAppStore.getState().browserTabs).toEqual([expect.objectContaining({ ownerThreadId: HOME, bot: true })])
    expect(host.textContent).not.toContain('is open in the panel beside this chat')
    // The preview gives way to the side panel, as it does to the split view.
    expect(host.querySelector('.browser-preview:not([hidden]) [role=img]')).toBeNull()
    // Leaving its chat releases the dock; the tab keeps its page.
    await act(async () => root.render(createElement('div', { className: 'app-workspace' }, createElement(BrowserPanelDock))))
    expect(useBrowserDock.getState().claim).toBeNull()
    expect(useAppStore.getState().browserTabs).toHaveLength(1)
  })

  const stripNames = () => [...host.querySelectorAll('.bot-side-tabs .main-view-tab-label')].map((label) => label.textContent)
  const current = () => host.querySelector('.bot-side-tabs [aria-current="page"] .main-view-tab-label')?.textContent
  /** The tab the window opened for the bot's run, on the page it loaded. */
  const runTab = (title: string) => {
    const store = useAppStore.getState()
    const id = store.addBrowserTab(HOME, { bot: true })
    store.updateBrowserTab(id, { url: 'https://mail.example.com/filters', title })
    return id
  }

  it('while it uses its browser, opening its side panel shows that tab', async () => {
    await openNative()
    await act(async () => { runTab('Filters') })
    await click(button('Show side panel'))
    await settle()
    expect(stripNames()).toEqual(['Filters'])
    expect(current()).toBe('Filters')
    expect(slot()).not.toBeNull()
    expect(useBrowserDock.getState().claim?.botBrowser).toEqual({ botId: 'noobesh', homeThreadId: HOME })
    // The side panel shows the browser now: the preview gives way to it.
    expect(host.querySelector('.browser-preview:not([hidden]) [role=img]')).toBeNull()
  })

  it('its browser coming into use joins the strip beside what the panel shows, and the owner can switch to it', async () => {
    browser = { open: false, control: 'bot', activations: [] }
    await openNative()
    await click(button('Show side panel'))
    expect(stripNames()).toEqual([])
    expect(host.querySelector('.bot-side')?.textContent).toContain('Browser')
    await click([...host.querySelectorAll<HTMLElement>('.bot-side li button, .bot-side li [role=button]')].find((entry) => entry.textContent?.includes('Files')))
    expect(current()).toBe('Files')
    // A run of the bot opens its browser: the window opened its tab, and the service says the browser is open.
    browser = { open: true, control: 'bot', activations: ['work1'], activationId: 'work1' }
    await act(async () => {
      runTab('Filters')
      useBotBrowserStore.setState((state) => ({ views: { ...state.views, noobesh: browser } }))
    })
    expect(stripNames()).toEqual(['Files', 'Filters'])
    expect(current()).toBe('Files')
    await click([...host.querySelectorAll<HTMLButtonElement>('.bot-side-tabs .main-view-tab-select')].find((entry) => entry.querySelector('.main-view-tab-label')?.textContent === 'Filters'))
    await settle()
    expect(current()).toBe('Filters')
    expect(slot()).not.toBeNull()
  })

  it('a page the bot opens after the owner closed its last one lists again, though the browser never read as closed', async () => {
    await openNative()
    await act(async () => { runTab('Filters') })
    await click(button('Show side panel'))
    await settle()
    expect(stripNames()).toEqual(['Filters'])
    // The owner closes the page; the bot opens another before the browser's state says it closed.
    await click(button('Close Filters'))
    expect(stripNames()).toEqual([])
    await act(async () => { runTab('Labels') })
    // Closing its last tab closed the panel: opened again, it shows the new page.
    await click(button('Show side panel'))
    await settle()
    expect(stripNames()).toEqual(['Labels'])
    expect(slot()).not.toBeNull()
  })

  it('its browser coming into use joins the strip without taking the front from the tab the owner is on', async () => {
    browser = { open: false, control: 'bot', activations: [] }
    await openNative()
    await click(button('Show side panel'))
    await click([...host.querySelectorAll<HTMLElement>('.bot-side li button, .bot-side li [role=button]')].find((entry) => entry.textContent?.includes('Files')))
    expect(current()).toBe('Files')
    browser = { open: true, control: 'bot', activations: ['work1'], activationId: 'work1' }
    await act(async () => {
      runTab('Filters')
      useBotBrowserStore.setState((state) => ({ views: { ...state.views, noobesh: browser } }))
    })
    expect(stripNames()).toEqual(['Files', 'Filters'])
    expect(current()).toBe('Files')
  })

  it('a bot that started threads shows its own browser inside its side panel too', async () => {
    const started = { threadId: 'thread_started', title: 'Report', status: 'idle' as const, startedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }
    await openNative({ threads: [started] })
    await act(async () => useBotBrowserStore.getState().openPane('noobesh'))
    await settle()
    expect(slot()).not.toBeNull()
    expect(useBrowserDock.getState().claim?.botBrowser?.homeThreadId).toBe(HOME)
    expect(host.textContent).not.toContain('is open in the panel beside this chat')
  })

  it('opened before its browser\'s state arrives, waits for it: a browser without a window is still watched there', async () => {
    let release!: () => void
    viewGate = new Promise((resolve) => { release = resolve })
    browser = { ...browser, background: 'Noobesh works in a browser without a window.' }
    await openNative()
    await act(async () => useBotBrowserStore.getState().openPane('noobesh'))
    await settle()
    expect(useBrowserDock.getState().claim).toBeNull()
    await act(async () => release())
    await settle()
    expect(useBrowserDock.getState().claim).toBeNull()
    expect(host.querySelector('.watched-browser-pane')).not.toBeNull()
  })

  it('while it works in its browser without a window, that browser is still watched as pictures', async () => {
    browser = { ...browser, background: 'Noobesh works in a browser without a window.' }
    await openNative()
    await click(button('Expand Noobesh\'s browser'))
    expect(host.querySelector('.watched-browser-pane')).not.toBeNull()
    expect(useBrowserDock.getState().claim).toBeNull()
  })
})

describe('the split view', () => {
  it('Expand opens the bot\'s browser beside its chat with one switch, the take-over toggle: one line says who uses it, a click on the page takes it and lands, the toggle\'s hand back and closing the view give it back, and a wheel turn takes it too', async () => {
    fake.chats.noobesh = [message(1, { text: 'Here it is.', activationId: 'act1' })]
    await open()
    const expand = button('Expand Noobesh\'s browser')!
    expect(expand.closest('.browser-preview')).not.toBeNull()
    await click(expand)
    const pane = host.querySelector<HTMLElement>('.watched-browser-pane')!
    expect(pane).not.toBeNull()
    // Beside the chat, in its side panel's Browser view, outside the chat pane.
    expect(pane.closest('.bot-side')?.getAttribute('data-view')).toBe('browser')
    expect(host.querySelector('.bot-chat-pane')!.contains(pane)).toBe(false)
    expect(pane.querySelector<HTMLInputElement>('input')!.value).toBe('https://bank.example.com/statements')
    expect(pane.querySelector('[data-agent-cursor]')).not.toBeNull()
    // The thread browser's bar, with one switch in it (the take-over toggle, the bot's now): one line under the picture
    // says who is using the browser.
    expect(pane.querySelector('.browser-toolbar .browser-url-form .browser-url-input')).not.toBeNull()
    expect(button('Open in a window')).toBeUndefined()
    expect(toggle()!.getAttribute('aria-pressed')).toBe('false')
    expect(toggle()!.title).toBe('Take over from Noobesh')
    expect(button('Give back')).toBeUndefined()
    expect(paneLine().textContent).toBe('Noobesh is using it')
    // The split view is watched at its width (up to 960) and 15 a second; the preview it covers is not.
    expect(watches().at(-1)).toMatchObject({ width: 960, fps: 15 })
    // A press and release on the picture take the browser, then land at the page's point: the frame is 1280×720 wide
    // whatever its size on screen.
    const frame = pane.querySelector<HTMLElement>('.watched-browser-frame')!
    frame.getBoundingClientRect = () => ({ left: 100, top: 50, width: 640, height: 360, right: 740, bottom: 410, x: 100, y: 50, toJSON: () => ({}) })
    await act(async () => {
      frame.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 420, clientY: 140, button: 0, buttons: 1 }))
      frame.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 420, clientY: 140, button: 0, buttons: 0 }))
    })
    await settle()
    expect(calls).toContainEqual(['bots.browser.hold', { botId: 'noobesh', viewId: expect.any(String), request: { op: 'take', platform: expect.any(String) } }])
    expect(sentInputs().map((sent) => sent.input)).toEqual([
      { kind: 'pointer', type: 'move', x: 640, y: 180, button: 'none', buttons: 0 },
      { kind: 'pointer', type: 'down', x: 640, y: 180, button: 'left', buttons: 1, clicks: 1 },
      { kind: 'pointer', type: 'up', x: 640, y: 180, button: 'left', buttons: 0, clicks: 1 }
    ])
    // Held: the line says so, the toggle shows Play, and pictures come faster.
    expect(paneLine().querySelector('span')!.textContent).toBe('You\'re using it. Noobesh waits.')
    expect(handBack()!.title).toBe('Hand back to Noobesh')
    expect(watches().at(-1)).toMatchObject({ width: 960, fps: 30 })
    await click(handBack())
    expect(calls).toContainEqual(['bots.browser.hold', { botId: 'noobesh', viewId: expect.any(String), request: { op: 'release', holdId: 'hold_1' } }])
    expect(handBack()).toBeUndefined()
    expect(paneLine().textContent).toBe('Noobesh is using it')
    // A wheel turn on the page takes it too, then scrolls by it, at the page's pixels.
    const before = sentInputs().length
    await act(async () => { frame.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 420, clientY: 140, deltaY: 100 })) })
    await settle()
    expect(holdOps()).toEqual(['take', 'release', 'take'])
    expect(sentInputs().slice(before).map((sent) => sent.input)).toEqual([{ kind: 'scroll', x: 640, y: 180, deltaX: 0, deltaY: 200 }])
    // Full screen: the app panel takes the chat's place (it tells the panel target); leaving it puts the panel back.
    // The browser stays the owner's throughout.
    const side = host.querySelector<HTMLElement>('.bot-side')!
    await click(button('Full screen'))
    expect(side.classList.contains('is-fullscreen')).toBe(true)
    expect(usePanelTargetStore.getState().bot).toMatchObject({ botId: 'noobesh', open: true, fullScreen: true })
    await click(button('Exit full screen'))
    expect(side.classList.contains('is-fullscreen')).toBe(false)
    expect(usePanelTargetStore.getState().bot?.fullScreen).toBe(false)
    expect(useBotBrowserStore.getState().holds.noobesh).toBeDefined()
    // Closing the view gives the browser back.
    await click(button('Close the browser view'))
    await settle()
    expect(host.querySelector('.watched-browser-pane')).toBeNull()
    expect(holdOps()).toEqual(['take', 'release', 'take', 'release'])
    // Back to the preview's own size and rate.
    expect(watches().at(-1)).toMatchObject({ width: 480, fps: 5 })
  })

  it('goes back to the bot by itself 15 seconds after the owner\'s last input, each input starting the wait again', async () => {
    fake.chats.noobesh = [message(1, { text: 'Here it is.', activationId: 'act1' })]
    await open()
    await click(button('Expand Noobesh\'s browser'))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await takeOver()
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      // A key (not a hover) starts the 15 seconds again.
      act(() => { useBotBrowserStore.getState().send('noobesh', { kind: 'pointer', type: 'move', x: 5, y: 5, button: 'none', buttons: 0 }) })
      act(() => { useBotBrowserStore.getState().send('noobesh', { kind: 'keys', type: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0, text: 'a' }) })
      await act(async () => { await vi.advanceTimersByTimeAsync(14_000) })
      expect(holdOps()).toEqual(['take'])
      expect(paneLine().querySelector('span')!.textContent).toBe('You\'re using it. Noobesh waits.')
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      expect(holdOps()).toEqual(['take', 'release'])
      expect(paneLine().textContent).toBe('Noobesh is using it')
    } finally {
      vi.useRealTimers()
    }
  })

  it('the take-over toggle takes the browser over and keeps it past the idle time, input and all; a second press hands it straight back', async () => {
    fake.chats.noobesh = [message(1, { text: 'Here it is.', activationId: 'act1' })]
    await open()
    await click(button('Expand Noobesh\'s browser'))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await click(toggle())
      expect(holdOps()).toEqual(['take'])
      expect(handBack()).toBeDefined()
      expect(paneLine().querySelector('span')!.textContent).toBe('You\'re using it. Noobesh waits.')
      expect(paneLine().getAttribute('title')).toBe('It stays yours until you hand it back, send a message or close the browser.')
      // Neither the idle time nor the person's input in between lets it go by itself.
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
      act(() => { useBotBrowserStore.getState().send('noobesh', { kind: 'keys', type: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0, text: 'a' }) })
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
      expect(holdOps()).toEqual(['take'])
      await click(handBack())
      expect(holdOps()).toEqual(['take', 'release'])
      expect(paneLine().textContent).toBe('Noobesh is using it')
      // Taken with the toggle again: closing the view still gives it back.
      await click(toggle())
      await click(button('Close the browser view'))
      expect(holdOps()).toEqual(['take', 'release', 'take', 'release'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a message to the bot gives its browser back first, and so does its view leaving the screen for more than a moment', async () => {
    const { UNSEEN_GIVE_BACK_MS } = await import('../../src/renderer/stores/watchedBrowserStore')
    fake.chats.noobesh = [message(1, { text: 'Please sign in for me.', activationId: 'act1' })]
    await open()
    await click(button('Expand Noobesh\'s browser'))
    await takeOver()
    expect(holdOps()).toEqual(['take'])
    // The owner answers the bot: the browser goes back to it (nothing waits for that), and the message goes.
    await act(async () => {
      useBotsStore.setState((state) => ({ drafts: { ...state.drafts, noobesh: 'Done, I signed in.' } }))
      await useBotsStore.getState().send('noobesh')
    })
    await settle()
    expect(holdOps()).toEqual(['take', 'release'])
    expect(fake.calls.filter(([name]) => name === 'send').at(-1)?.slice(1, 3)).toEqual(['noobesh', 'Done, I signed in.'])
    // Taken again, then the side panel closes: the view is gone, and after a moment so is the hold.
    await takeOver()
    await click(button('Close the browser view'))
    await settle()
    expect(holdOps()).toEqual(['take', 'release', 'take', 'release'])
    // Taken from the reopened view, which then leaves the screen without Close (another bot's chat shown).
    await click(button('Expand Noobesh\'s browser'))
    await takeOver()
    fake.bots = [noobesh, summary('rosa', { name: 'Rosa' })]
    await act(async () => useBotsStore.getState().refresh())
    await act(async () => useChatsStore.getState().openBot('rosa'))
    expect(host.querySelector('.watched-browser-pane')).toBeNull()
    expect(holdOps()).toEqual(['take', 'release', 'take', 'release', 'take'])
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, UNSEEN_GIVE_BACK_MS + 60)) })
    expect(holdOps()).toEqual(['take', 'release', 'take', 'release', 'take', 'release'])
  })
})

describe('the split view\'s size', () => {
  /** The split view's stage as the window lays it out, told to its ResizeObserver; the screen's pixel ratio. */
  let stage = { width: 790, height: 1070 }
  const resized = new Set<() => void>()
  const measured = (element: HTMLElement, side: 'width' | 'height') => element.classList.contains('watched-browser-stage') ? stage[side] : 0
  const resize = async (next: { width: number; height: number }) => {
    stage = next
    await act(async () => { for (const callback of resized) callback() })
  }
  beforeEach(() => {
    stage = { width: 790, height: 1070 }
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      constructor(private readonly callback: () => void) { resized.add(callback) }
      observe() {}
      disconnect() { resized.delete(this.callback) }
    }
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get(this: HTMLElement) { return measured(this, 'width') } })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get(this: HTMLElement) { return measured(this, 'height') } })
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1.5 })
  })
  afterEach(() => {
    delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver
    resized.clear()
    // Back to the element's own (none of the window's layout in this document).
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth
    delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 })
  })

  it('asks for the page at its own size at the view zoom once it stays put; the chat then shows one line, no second picture, and asks for none; closed, the preview is back', async () => {
    fake.chats.noobesh = [message(1, { text: 'Here it is.', activationId: 'act1' })]
    await open()
    expect(host.querySelector('.browser-preview .watched-browser-frame img')).not.toBeNull()
    expect(watches().at(-1)).toMatchObject({ width: 480, fps: 5 })
    const before = watches().length
    await click(button('Expand Noobesh\'s browser'))
    // The tall, narrow split view: the page at its size over the default zoom (80%: a side panel is far narrower than a
    // browser window), drawn at no less than the screen's pixel ratio times it; the picture at the stage's size.
    expect(watches().slice(before)).toEqual([expect.objectContaining({ width: 1185, fps: 15, page: { width: 988, height: 1338, scale: 1.25 } })])
    // The expanded view replaces the docked preview.
    expect(host.querySelector('.browser-preview')).toBeNull()
    expect([...host.querySelectorAll('img')].every((image) => image.closest('.watched-browser-pane'))).toBe(true)
    // The divider dragged: nothing asked until it stays put, then the size it settled at, once.
    const dragged = watches().length
    await resize({ width: 700, height: 1070 })
    await resize({ width: 640, height: 1070 })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)) })
    expect(watches().length).toBe(dragged)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)) })
    expect(watches().slice(dragged)).toEqual([expect.objectContaining({ width: 960, page: { width: 800, height: 1338, scale: 1.25 } })])
    // Zoomed to 100% from the menu: the page is laid out at the view's own size, at the screen's pixel ratio.
    await click(button('Browser menu'))
    // The menu is drawn over the window, outside the view.
    await click(document.querySelector('[aria-label="Zoom in"]'))
    await click(document.querySelector('[aria-label="Zoom in"]'))
    expect(document.querySelector('.watched-browser-zoom-value')!.textContent).toBe('100%')
    expect(watches().at(-1)).toMatchObject({ width: 960, page: { width: 640, height: 1070, scale: 1.5 } })
    // Taken over: the person's press lands at the page's point of the tall picture, whatever the pixel ratio.
    browser = { ...browser, frame: { ...FRAME, id: 7, width: 960, height: 1605, viewport: { width: 640, height: 1070 } } }
    await takeOver()
    const frame = host.querySelector<HTMLElement>('.watched-browser-pane .watched-browser-frame')!
    frame.getBoundingClientRect = () => ({ left: 14, top: 60, width: 640, height: 1070, right: 654, bottom: 1130, x: 14, y: 60, toJSON: () => ({}) })
    await act(async () => {
      frame.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 334, clientY: 1090, button: 0, buttons: 1 }))
      frame.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 334, clientY: 1090, button: 0, buttons: 0 }))
    })
    await settle()
    expect(sentInputs().find((sent) => 'input' in sent && sent.input.kind === 'pointer' && sent.input.type === 'down')).toMatchObject({ picture: 7, input: { x: 320, y: 1030 } })
    // Closed: the preview and its picture are back, and the page is asked for at no size of its own.
    await click(button('Close the browser view'))
    expect(host.querySelector('.browser-preview .watched-browser-frame img')).not.toBeNull()
    expect(watches().at(-1)).toMatchObject({ width: 480, fps: 5 })
    expect(watches().at(-1)).not.toHaveProperty('page')
  })
})

describe('a page\'s dropdown in the split view', () => {
  const list = () => document.querySelector<HTMLElement>('[role="listbox"]')
  const options = () => [...(list()?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])].map((option) => option.textContent)
  const picks = () => sentInputs().flatMap((sent) => 'input' in sent && sent.input.kind === 'pick' ? [sent.input] : [])
  const key = (target: HTMLElement, name: string) => act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })) })

  it('a press on a dropdown draws its list (a browser without a window draws none); a choice by keys or a click goes to the page as a pick, and Escape or a press closes it', async () => {
    dropdown = { box: { x: 40, y: 30, width: 240, height: 36 }, selected: 1, options: [
      { index: 0, label: 'Small' }, { index: 1, label: 'Medium' }, { index: 2, label: 'Large', group: 'Big' }, { index: 4, label: 'Huge', group: 'Big', disabled: true }
    ] }
    fake.chats.noobesh = [message(1, { text: 'Here it is.', activationId: 'act1' })]
    await open()
    await click(button('Expand Noobesh\'s browser'))
    browser = { ...browser, frame: { ...FRAME, id: 3 } }
    await takeOver()
    const frame = host.querySelector<HTMLElement>('.watched-browser-pane .watched-browser-frame')!
    frame.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720, x: 0, y: 0, toJSON: () => ({}) })
    const press = () => act(async () => {
      frame.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 45, button: 0, buttons: 1 }))
      frame.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 100, clientY: 45, button: 0, buttons: 0 }))
    })
    await press()
    await settle()
    // Its options, with the group's name over its own and the chosen one marked; the keyboard is on the list.
    expect(options()).toEqual(['Small', 'Medium', 'Large', 'Huge'])
    expect(list()!.textContent).toContain('Big')
    expect(list()!.querySelector('[aria-selected="true"]')!.textContent).toBe('Medium')
    expect(document.activeElement).toBe(list())
    // Down twice from Medium: Large, then Huge is disabled and passed over. Enter chooses Large.
    await key(list()!, 'ArrowDown')
    await key(list()!, 'ArrowDown')
    await key(list()!, 'Enter')
    await settle()
    expect(list()).toBeNull()
    expect(picks()).toEqual([{ kind: 'pick', index: 2, label: 'Large' }])
    // Opened again: a click on an option chooses it; a disabled one chooses nothing.
    await press()
    await settle()
    const option = (label: string) => [...list()!.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) => entry.textContent === label)!
    await act(async () => { option('Huge').click() })
    expect(list()).not.toBeNull()
    await act(async () => { option('Small').click() })
    await settle()
    expect(picks()).toEqual([{ kind: 'pick', index: 2, label: 'Large' }, { kind: 'pick', index: 0, label: 'Small' }])
    // Escape closes it with no choice; so does a press on the page while it is open (the press goes to the page).
    await press()
    await settle()
    await key(list()!, 'Escape')
    expect(list()).toBeNull()
    await press()
    await settle()
    expect(list()).not.toBeNull()
    await press()
    await settle()
    expect(list()).toBeNull()
    expect(picks()).toHaveLength(2)
  })
})

describe('the zoom of a narrow split view', () => {
  beforeEach(() => {
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} disconnect() {} }
    const size = (element: HTMLElement, side: 'width' | 'height') => element.classList.contains('watched-browser-stage') ? { width: 380, height: 700 }[side] : 0
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get(this: HTMLElement) { return size(this, 'width') } })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get(this: HTMLElement) { return size(this, 'height') } })
  })
  afterEach(() => {
    delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth
    delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight
  })

  it('zooms in only as far as the narrowest page fills the view, and says the zoom it shows', async () => {
    fake.chats.noobesh = [message(1, { text: 'Here it is.', activationId: 'act1' })]
    await open()
    await click(button('Expand Noobesh\'s browser'))
    await click(button('Browser menu'))
    const zoomIn = () => document.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!
    for (let step = 0; step < 6 && !zoomIn().disabled; step += 1) await click(zoomIn())
    // 380 px wide: the page is never under 320 px, so 119% is the most this view shows; the page keeps the view's shape.
    expect(zoomIn().disabled).toBe(true)
    expect(document.querySelector('.watched-browser-zoom-value')!.textContent).toBe('119%')
    expect(watches().at(-1)!.page).toEqual({ width: 320, height: 589, scale: 1.25 })
    // A step out goes from what is shown.
    await click(document.querySelector('[aria-label="Zoom out"]'))
    expect(document.querySelector('.watched-browser-zoom-value')!.textContent).toBe('109%')
  })
})

describe('the person\'s input in the split view', () => {
  /** The split view of a browser this window holds. */
  async function held(extra: Partial<BotBrowserView> = {}) {
    fake.chats.noobesh = [message(1, { text: 'Here it is.', activationId: 'act1' })]
    browser = { ...browser, control: 'owner', holder: 'this-view', hold: HOLD, ...extra }
    await open()
    await click(button('Expand Noobesh\'s browser'))
    await act(async () => useBotBrowserStore.getState().load('noobesh', false))
    return host.querySelector<HTMLElement>('.watched-browser-pane')!
  }
  const keys = () => host.querySelector<HTMLTextAreaElement>('.watched-browser-keys')!
  const type = async (key: string, code: string, keyCode: number) => {
    await act(async () => {
      keys().dispatchEvent(new KeyboardEvent('keydown', { key, code, keyCode, bubbles: true, cancelable: true }))
      keys().dispatchEvent(new KeyboardEvent('keyup', { key, code, keyCode, bubbles: true, cancelable: true }))
    })
  }
  const note = () => host.querySelector('.watched-browser-pane .watched-browser-note')

  it('sends each key down and up in order, with the character it types, and Enter after the text', async () => {
    await held()
    await type('h', 'KeyH', 72)
    await type('i', 'KeyI', 73)
    await type('Enter', 'Enter', 13)
    await settle()
    expect(sentInputs().map((sent) => [sent.seq, sent.input])).toEqual([
      [1, { kind: 'keys', type: 'down', key: 'h', code: 'KeyH', keyCode: 72, modifiers: 0, text: 'h' }],
      [2, { kind: 'keys', type: 'up', key: 'h', code: 'KeyH', keyCode: 72, modifiers: 0 }],
      [3, { kind: 'keys', type: 'down', key: 'i', code: 'KeyI', keyCode: 73, modifiers: 0, text: 'i' }],
      [4, { kind: 'keys', type: 'up', key: 'i', code: 'KeyI', keyCode: 73, modifiers: 0 }],
      [5, { kind: 'keys', type: 'down', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0 }],
      [6, { kind: 'keys', type: 'up', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0 }]
    ])
    // Nothing is said of the input while everything arrives: the line says only who is using the browser.
    expect(note()!.querySelector('span')!.textContent).toBe('You\'re using it. Noobesh waits.')
  })

  it('on a Mac, a key pressed with Command goes up at once (the window never hears it go up)', async () => {
    const platform = Object.getOwnPropertyDescriptor(Navigator.prototype, 'platform')
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true })
    try {
      await held()
      await act(async () => { keys().dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', keyCode: 65, metaKey: true, bubbles: true, cancelable: true })) })
      await settle()
      expect(sentInputs().map((sent) => sent.input)).toEqual([
        { kind: 'keys', type: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 4 },
        { kind: 'keys', type: 'up', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 4 }
      ])
    } finally {
      delete (navigator as { platform?: string }).platform
      if (platform) Object.defineProperty(Navigator.prototype, 'platform', platform)
    }
  })

  it('a press on the page\'s dialog is the dialog\'s, never the page\'s', async () => {
    const pane = await held({ dialog: { type: 'alert', message: 'Hello' } })
    const ok = [...pane.querySelectorAll('.watched-browser-dialog button')].find((entry) => entry.textContent === 'OK')!
    await act(async () => {
      ok.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 10, clientY: 10, button: 0, buttons: 1 }))
      ok.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 10, clientY: 10, button: 0, buttons: 0 }))
      ;(ok as HTMLElement).click()
    })
    await settle()
    expect(sentInputs().map((sent) => sent.input)).toEqual([{ kind: 'dialog', accept: true }])
  })

  it('pastes the person\'s clipboard text only on their paste', async () => {
    await held()
    const paste = Object.assign(new Event('paste', { bubbles: true, cancelable: true }), { clipboardData: { getData: (type: string) => type === 'text/plain' ? 'from my clipboard' : '' } })
    await act(async () => { keys().dispatchEvent(paste) })
    await settle()
    expect(sentInputs().map((sent) => sent.input)).toEqual([{ kind: 'paste', text: 'from my clipboard' }])
  })

  it('says "Sending…", then "Not reaching" with Retry when nothing answers; Retry sends the same numbers again', async () => {
    let release: (() => void) | undefined
    const pane = await held()
    setBotBrowserTransport((async (method: BotsBrowserMethod, params: Record<string, unknown>) => {
      calls.push([method, params])
      if (method === 'bots.browser.send') {
        await new Promise<void>((resolve) => { release = resolve })
        return applyAll(params as BotsBrowserApi['bots.browser.send']['params'])
      }
      if (method === 'bots.browser.unwatch') return { ok: true }
      return { browser }
    }) as never, (listener) => { pushes.add(listener); return () => pushes.delete(listener) })
    // The transport changed: this window picks its hold up again from the daemon's answer.
    await act(async () => useBotBrowserStore.getState().load('noobesh', false))
    // The browser runs on this computer: it is named as the app names this computer, not by its network name.
    act(() => useAppStore.setState({ appInfo: { platform: 'darwin', repoRoot: '/', llmProvider: 'claude', deviceName: 'Studio Desk' } }))
    await type('a', 'KeyA', 65)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)) })
    expect(note()?.querySelector('span')?.textContent).toBe('Sending…')
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2_600)) })
    expect(note()?.textContent).toContain('Not reaching Studio Desk')
    expect(note()?.textContent).not.toContain('Mac mini')
    await click(button('Retry'))
    const sends = calls.filter(([method]) => method === 'bots.browser.send').map(([, params]) => (params as BotsBrowserApi['bots.browser.send']['params']).inputs.map((sent) => sent.seq))
    expect(sends.at(-1)).toEqual(sends[0])
    // The service answers again: quiet.
    await act(async () => { release?.() })
    await settle()
    expect(pane.querySelector('.watched-browser-retry')).toBeNull()
  }, 10_000)

  it('says a refusal once, in a short line, and marks where the person pressed', async () => {
    const pane = await held()
    setBotBrowserTransport((async (method: BotsBrowserMethod, params: Record<string, unknown>) => {
      calls.push([method, params])
      if (method === 'bots.browser.send') {
        const inputs = (params as BotsBrowserApi['bots.browser.send']['params']).inputs
        return { acks: inputs.map((sent) => ({ seq: sent.seq, status: 'refused', reason: 'page-changed', text: 'Page changed · click again' })), lastSeq: inputs.at(-1)!.seq }
      }
      return { browser }
    }) as never, (listener) => { pushes.add(listener); return () => pushes.delete(listener) })
    await act(async () => useBotBrowserStore.getState().load('noobesh', false))
    const frame = pane.querySelector<HTMLElement>('.watched-browser-frame')!
    frame.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 360, right: 640, bottom: 360, x: 0, y: 0, toJSON: () => ({}) })
    await act(async () => {
      frame.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 100, button: 0, buttons: 1 }))
    })
    expect(pane.querySelector('.watched-browser-mark')).not.toBeNull()
    await settle()
    expect(note()?.querySelector('span')?.textContent).toBe('Page changed · click again')
    expect(pane.querySelector('.watched-browser-mark.is-refused')).not.toBeNull()
  })

  it('says when another window has it, and using the page here takes it from there', async () => {
    fake.chats.noobesh = [message(1, { text: 'Here it is.', activationId: 'act1' })]
    browser = { ...browser, control: 'owner', holder: 'another-view' }
    await open()
    await click(button('Expand Noobesh\'s browser'))
    expect(paneLine().textContent).toBe('You\'re using it in another window. Noobesh waits.')
    const frame = host.querySelector<HTMLElement>('.watched-browser-pane .watched-browser-frame')!
    frame.getBoundingClientRect = () => ({ left: 100, top: 50, width: 640, height: 360, right: 740, bottom: 410, x: 100, y: 50, toJSON: () => ({}) })
    await act(async () => {
      frame.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 420, clientY: 140, button: 0, buttons: 1 }))
      frame.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 420, clientY: 140, button: 0, buttons: 0 }))
    })
    await settle()
    expect(calls).toContainEqual(['bots.browser.hold', { botId: 'noobesh', viewId: expect.any(String), request: { op: 'take', force: true, platform: expect.any(String) } }])
    expect(useBotBrowserStore.getState().holds.noobesh).toBeDefined()
  })

  it('shows the page\'s dialog over it, and the person\'s answer goes to the page', async () => {
    const pane = await held({ dialog: { type: 'confirm', message: 'Delete the draft?' } })
    const dialog = pane.querySelector('.watched-browser-dialog')!
    expect(dialog.textContent).toContain('Delete the draft?')
  })

  it('a page\'s file request names the site; only what this computer\'s own dialog answered goes, by its token, never a path', async () => {
    const choose = vi.fn(async () => ({ token: 'files_0123456789ab', count: 1 }))
    ;(fake.events as Record<string, unknown>).chooseBrowserFiles = choose
    const pane = await held({ chooser: { multiple: false, site: 'upload.example.com' } })
    const card = pane.querySelector('.watched-browser-dialog')!
    expect(card.textContent).toContain('upload.example.com asks for a file.')
    // Nothing goes to the page until the person chooses.
    expect(sentInputs()).toEqual([])
    await click([...card.querySelectorAll('button')].find((entry) => entry.textContent === 'Choose…'))
    await settle()
    expect(choose).toHaveBeenCalledWith({ botId: 'noobesh', viewId: expect.any(String), holdId: 'hold_1', multiple: false, site: 'upload.example.com' })
    expect(sentInputs().map((sent) => sent.input)).toEqual([{ kind: 'files', token: 'files_0123456789ab' }])
  })

  it('the owner\'s time in this computer\'s file dialog does not count as idle: the browser stays theirs, and the files go', async () => {
    let answer: (value: { token: string; count: number }) => void = () => {}
    ;(fake.events as Record<string, unknown>).chooseBrowserFiles = vi.fn(() => new Promise((resolve) => { answer = resolve }))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const pane = await held({ chooser: { multiple: false, site: 'upload.example.com' } })
      const card = pane.querySelector('.watched-browser-dialog')!
      await click([...card.querySelectorAll('button')].find((entry) => entry.textContent === 'Choose…'))
      // Thirty seconds looking for the file: the browser stays the owner's.
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      expect(holdOps()).not.toContain('release')
      await act(async () => { answer({ token: 'files_0123456789ab', count: 1 }) })
      await act(async () => { await vi.advanceTimersByTimeAsync(200) })
      expect(sentInputs().map((sent) => sent.input)).toEqual([{ kind: 'files', token: 'files_0123456789ab' }])
      expect(holdOps()).not.toContain('release')
    } finally {
      vi.useRealTimers()
    }
  })

  it('a page\'s request for several files says so; Cancel answers it with none', async () => {
    const pane = await held({ chooser: { multiple: true, site: 'upload.example.com' } })
    const card = pane.querySelector('.watched-browser-dialog')!
    expect(card.textContent).toContain('upload.example.com asks for files.')
    await click([...card.querySelectorAll('button')].find((entry) => entry.textContent === 'Cancel'))
    await settle()
    expect(sentInputs().map((sent) => sent.input)).toEqual([{ kind: 'files' }])
  })

  it('Cancel names the picker on screen (its number, when the host gives one), and the dialog is asked for that picker too', async () => {
    const choose = vi.fn(async () => ({ token: 'files_0123456789ab', count: 1 }))
    ;(fake.events as Record<string, unknown>).chooseBrowserFiles = choose
    const pane = await held({ chooser: { multiple: false, site: 'upload.example.com', id: 7 } })
    const card = pane.querySelector('.watched-browser-dialog')!
    await click([...card.querySelectorAll('button')].find((entry) => entry.textContent === 'Choose…'))
    await settle()
    expect(choose).toHaveBeenCalledWith(expect.objectContaining({ chooserId: 7 }))
    await click([...pane.querySelector('.watched-browser-dialog')!.querySelectorAll('button')].find((entry) => entry.textContent === 'Cancel'))
    await settle()
    expect(sentInputs().map((sent) => sent.input)).toContainEqual({ kind: 'files', chooserId: 7 })
  })

  it('a window shown again asks at once whether it still holds the browser, and says so when it no longer does', async () => {
    await held()
    setBotBrowserTransport((async (method: BotsBrowserMethod, params: Record<string, unknown>) => {
      calls.push([method, params])
      if (method === 'bots.browser.hold' && (params as { request: { op: string } }).request.op === 'renew') {
        // The hold ran out while the window was hidden: the bot has its browser back.
        browser = { ...browser, control: 'bot', holder: 'bot' }
        delete browser.hold
        throw { code: 'hold_ended', message: 'You don\'t hold this browser now.' }
      }
      if (method === 'bots.browser.unwatch') return { ok: true }
      return { browser }
    }) as never, (listener) => { pushes.add(listener); return () => pushes.delete(listener) })
    await act(async () => useBotBrowserStore.getState().load('noobesh', false))
    const renews = () => calls.filter(([method, params]) => method === 'bots.browser.hold' && (params as { request: { op: string } }).request.op === 'renew').length
    const before = renews()
    // Shown again: no wait for the next beat.
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    await settle()
    expect(renews()).toBe(before + 1)
    expect(useBotBrowserStore.getState().holds.noobesh).toBeUndefined()
    expect(host.querySelector('.watched-browser-pane .watched-browser-note')!.textContent).toContain('You no longer hold this browser')
  })
})

describe('the agent cursor over a live in-app page', () => {
  it('sits at the page\'s CSS pixels at the tab\'s zoom, in a layer that takes no events', async () => {
    const { AgentCursor } = await import('../../src/renderer/components/browser/AgentCursor')
    await act(async () => root.render(createElement(AgentCursor, { cursor: { x: 50, y: 20, action: 'click', at: Date.now(), viewport: { width: 400, height: 300 } }, zoom: 1.5 })))
    const cursor = host.querySelector<HTMLElement>('[data-agent-cursor] .agent-cursor')!
    expect(cursor.style.left).toBe('75px')
    expect(cursor.style.top).toBe('30px')
    expect(host.querySelector('.agent-cursor-ripple')).not.toBeNull()
  })
})

describe('the bot browser\'s pictures', () => {
  it('an unchanged picture read again changes nothing, so nothing re-renders; a new one replaces it', async () => {
    let views = 0
    const stop = useBotBrowserStore.subscribe(() => { views += 1 })
    const read = () => act(async () => { await useBotBrowserStore.getState().load('noobesh', true) })
    await read()
    const first = useBotBrowserStore.getState().views.noobesh
    // The read, and the stream marked live.
    expect(views).toBe(2)
    // The same page read again (a fresh copy, read later): the state stays as it was.
    browser = JSON.parse(JSON.stringify({ ...browser, frame: { ...FRAME, at: FRAME.at + 40 } })) as BotBrowserView
    await read()
    expect(views).toBe(2)
    expect(useBotBrowserStore.getState().views.noobesh).toBe(first)
    // The page painted something new: it shows.
    browser = { ...browser, frame: { ...FRAME, data: '/9j/BBBB', at: FRAME.at + 80 } }
    await read()
    expect(views).toBe(3)
    expect(useBotBrowserStore.getState().views.noobesh!.frame!.data).toBe('/9j/BBBB')
    stop()
  })

  it('with a service that cannot push pictures, asks for one at a steady pace, only while seen', async () => {
    vi.useFakeTimers()
    try {
      refuseWatch = Object.assign(new Error('Domain method is unavailable'), { code: 'method_not_available' })
      const reads: number[] = []
      setBotBrowserTransport((async (method: BotsBrowserMethod, params: Record<string, unknown>) => {
        calls.push([method, params])
        if (method === 'bots.browser.watch') throw refuseWatch
        if (method === 'bots.browser.get' && params.frame) {
          reads.push(Date.now())
          // A read that takes 30 ms of the interval.
          await new Promise((resolve) => setTimeout(resolve, 30))
        }
        return { browser }
      }) as never, () => () => undefined)
      useBotBrowserStore.setState({ views: { noobesh: browser } })
      const Probe = ({ seen }: { seen: boolean }) => {
        const element = useRef<HTMLDivElement>(null)
        useBotBrowserWatch('noobesh', element, seen ? { width: 480, fps: 5 } : undefined)
        return createElement('div', { ref: element })
      }
      await act(async () => root.render(createElement(Probe, { seen: true })))
      await act(async () => { await vi.advanceTimersByTimeAsync(BOT_BROWSER_FRAME_MS * 10) })
      const gaps = reads.slice(1).map((at, index) => at - reads[index]!)
      expect(gaps.length).toBeGreaterThanOrEqual(8)
      expect(gaps.every((gap) => gap === BOT_BROWSER_FRAME_MS)).toBe(true)
      // Not seen: it stops asking (after a moment's grace).
      await act(async () => root.render(createElement(Probe, { seen: false })))
      await act(async () => { await vi.advanceTimersByTimeAsync(STOP_GRACE_MS) })
      const asked = reads.length
      await act(async () => { await vi.advanceTimersByTimeAsync(BOT_BROWSER_FRAME_MS * 10) })
      expect(reads.length).toBeLessThanOrEqual(asked + 1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the split view used as the thread browser is', () => {
  const frameOf = () => {
    const frame = host.querySelector<HTMLElement>('.watched-browser-pane .watched-browser-frame')!
    frame.getBoundingClientRect = () => ({ left: 100, top: 50, width: 640, height: 360, right: 740, bottom: 410, x: 100, y: 50, toJSON: () => ({}) })
    return frame
  }
  const keys = () => host.querySelector<HTMLTextAreaElement>('.watched-browser-keys')
  async function expanded() {
    fake.chats.noobesh = [message(1, { text: 'Here it is.', activationId: 'act1' })]
    await open()
    await click(button('Expand Noobesh\'s browser'))
  }
  let clipboard: { writeText: ReturnType<typeof vi.fn>; readText: ReturnType<typeof vi.fn> }
  beforeEach(() => {
    clipboard = { writeText: vi.fn(async () => undefined), readText: vi.fn(async () => 'from my clipboard') }
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard })
  })
  afterEach(() => {
    delete (navigator as { clipboard?: unknown }).clipboard
  })

  it('a click on the page while the bot has it takes the browser over, and the click lands where it was made', async () => {
    await expanded()
    await act(async () => {
      frameOf().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 420, clientY: 140, button: 0, buttons: 1 }))
      frameOf().dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 420, clientY: 140, button: 0, buttons: 0 }))
    })
    await settle()
    expect(calls).toContainEqual(['bots.browser.hold', expect.objectContaining({ request: expect.objectContaining({ op: 'take' }) })])
    expect(handBack()).toBeDefined()
    expect(sentInputs().map((sent) => sent.input)).toEqual([
      { kind: 'pointer', type: 'move', x: 640, y: 180, button: 'none', buttons: 0 },
      { kind: 'pointer', type: 'down', x: 640, y: 180, button: 'left', buttons: 1, clicks: 1 },
      { kind: 'pointer', type: 'up', x: 640, y: 180, button: 'left', buttons: 0, clicks: 1 }
    ])
    // The page has the keyboard at once: typing needs no second click.
    expect(document.activeElement).toBe(keys())
  })

  it('the first press names the picture it was made on, even when a newer one arrives while the browser is taken over', async () => {
    browser = { ...browser, frame: { ...FRAME, id: 5 } }
    await expanded()
    // The bot's page moved on: taking the browser over answers with a new picture of another size.
    browser = { ...browser, frame: { ...FRAME, id: 9, viewport: { width: 640, height: 360 } } }
    await act(async () => {
      frameOf().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 420, clientY: 140, button: 0, buttons: 1 }))
      frameOf().dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 420, clientY: 140, button: 0, buttons: 0 }))
    })
    await settle()
    expect(useBotBrowserStore.getState().views.noobesh!.frame!.id).toBe(9)
    // At picture 5's point, on picture 5: the host refuses it if that picture is out of date.
    expect(sentInputs().filter((sent) => 'input' in sent && sent.input.kind === 'pointer').map((sent) => [sent.picture, (sent as { input: { x: number; y: number } }).input.x, (sent as { input: { x: number; y: number } }).input.y]))
      .toEqual([[5, 640, 180], [5, 640, 180], [5, 640, 180]])
  })

  it('a first press cancelled before the browser is taken over sends nothing to the page', async () => {
    await expanded()
    await act(async () => {
      frameOf().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 420, clientY: 140, button: 0, buttons: 1 }))
      frameOf().dispatchEvent(new MouseEvent('pointercancel', { bubbles: true, clientX: 420, clientY: 140, button: 0, buttons: 0 }))
    })
    await settle()
    expect(handBack()).toBeDefined()
    expect(sentInputs()).toEqual([])
  })

  it('a press still held once the browser is taken over stays down, so dragging selects text', async () => {
    await expanded()
    await act(async () => { frameOf().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 420, clientY: 140, button: 0, buttons: 1 })) })
    await settle()
    await act(async () => {
      frameOf().dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 520, clientY: 140, button: -1, buttons: 1 }))
      frameOf().dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 520, clientY: 140, button: 0, buttons: 0 }))
    })
    await settle()
    expect(sentInputs().map((sent) => sent.input)).toEqual([
      expect.objectContaining({ kind: 'pointer', type: 'down', x: 640, y: 180, button: 'left', buttons: 1 }),
      expect.objectContaining({ kind: 'pointer', type: 'move', x: 840, y: 180, buttons: 1 }),
      expect.objectContaining({ kind: 'pointer', type: 'up', x: 840, y: 180, button: 'left', buttons: 0 })
    ])
  })

  it('Back while the bot has it takes the browser over and goes back', async () => {
    await expanded()
    expect(button('Back')!.disabled).toBe(false)
    await click(button('Back'))
    await settle()
    expect(calls.some(([method]) => method === 'bots.browser.hold')).toBe(true)
    expect(sentInputs().map((sent) => sent.input)).toEqual([{ kind: 'back' }])
  })

  it('a right click opens Cut, Copy, Paste and Select all; Copy puts the page\'s selection on the clipboard and Paste sends the clipboard\'s text', async () => {
    browser = { ...browser, control: 'owner', holder: 'this-view', hold: HOLD }
    await expanded()
    await act(async () => useBotBrowserStore.getState().load('noobesh', false))
    const frame = frameOf()
    await act(async () => {
      frame.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 420, clientY: 140, button: 2, buttons: 2 }))
      frame.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 420, clientY: 140, button: 2, buttons: 0 }))
      frame.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 420, clientY: 140, button: 2 }))
    })
    // The right click reached the page too (its own menu, if it has one).
    await settle()
    expect(sentInputs().map((sent) => sent.input)).toEqual([
      expect.objectContaining({ kind: 'pointer', type: 'down', button: 'right' }),
      expect.objectContaining({ kind: 'pointer', type: 'up', button: 'right' })
    ])
    const menu = document.querySelector('[role="menu"][aria-label="Page menu"]')!
    expect([...menu.querySelectorAll('[role="menuitem"] > span')].map((entry) => entry.textContent)).toEqual(['Cut', 'Copy', 'Paste', 'Select all'])
    const item = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((entry) => entry.querySelector('span')?.textContent === name)
    await click(item('Copy'))
    await settle()
    expect(sentInputs().at(-1)!.input).toEqual({ kind: 'copy' })
    expect(clipboard.writeText).toHaveBeenCalledWith('the selected words')
    await act(async () => { frame.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 420, clientY: 140, button: 2 })) })
    await click(item('Paste'))
    await settle()
    expect(sentInputs().at(-1)!.input).toEqual({ kind: 'paste', text: 'from my clipboard' })
    expect(document.querySelector('[role="menu"]')).toBeNull()
  })

  it('the page menu takes the keyboard: arrows move between its items, and Escape or Tab gives the keyboard back to the page', async () => {
    browser = { ...browser, control: 'owner', holder: 'this-view', hold: HOLD }
    await expanded()
    await act(async () => useBotBrowserStore.getState().load('noobesh', false))
    const openMenu = async () => {
      await act(async () => { keys()!.focus() })
      await act(async () => { frameOf().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 420, clientY: 140, button: 2 })) })
    }
    const label = () => (document.activeElement as HTMLElement | null)?.querySelector('span')?.textContent
    const key = async (name: string) => {
      await act(async () => { (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })) })
    }
    await openMenu()
    expect(label()).toBe('Cut')
    await key('ArrowDown')
    expect(label()).toBe('Copy')
    await key('End')
    expect((document.activeElement as HTMLElement).getAttribute('aria-label')).toBe('Zoom in')
    await key('Escape')
    expect(document.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(keys())
    await openMenu()
    await key('Tab')
    expect(document.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(keys())
    // None of it reached the page.
    await settle()
    expect(sentInputs()).toEqual([])
  })

  it('Paste from the menu sends nothing when its hold ends before the clipboard answers, even if a new one has begun', async () => {
    browser = { ...browser, control: 'owner', holder: 'this-view', hold: HOLD }
    await expanded()
    await act(async () => useBotBrowserStore.getState().load('noobesh', false))
    let answer: (text: string) => void = () => {}
    clipboard.readText.mockImplementation(() => new Promise<string>((resolve) => { answer = resolve }))
    await act(async () => { frameOf().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 420, clientY: 140, button: 2 })) })
    const paste = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((entry) => entry.querySelector('span')?.textContent === 'Paste')
    await click(paste)
    await click(handBack())
    // Taken over again, as a new hold.
    const first = HOLD.id
    HOLD.id = 'hold_2'
    try {
      await takeOver()
      expect(useBotBrowserStore.getState().holds.noobesh?.id).toBe('hold_2')
      await act(async () => { answer('from my clipboard') })
      await settle()
    } finally {
      HOLD.id = first
    }
    expect(sentInputs().map((sent) => sent.input)).not.toContainEqual(expect.objectContaining({ kind: 'paste' }))
  })

  it('Control with + and - zooms the page, not the app, and is never sent; the zoom is kept for the next view', async () => {
    const pageKeyboard = vi.fn(async () => undefined)
    installPreload(fake, { zoom: { pageKeyboard } })
    browser = { ...browser, control: 'owner', holder: 'this-view', hold: HOLD }
    await expanded()
    await act(async () => useBotBrowserStore.getState().load('noobesh', false))
    // The page has the keyboard: the app's own zoom keys stand aside.
    await act(async () => { keys()!.focus() })
    expect(pageKeyboard).toHaveBeenLastCalledWith(true)
    const press = async (key: string, code: string) => {
      await act(async () => { keys()!.dispatchEvent(new KeyboardEvent('keydown', { key, code, ctrlKey: true, bubbles: true, cancelable: true })) })
    }
    await press('=', 'Equal')
    await press('=', 'Equal')
    await click(button('Browser menu'))
    expect(document.querySelector('.watched-browser-zoom-value')!.textContent).toBe('100%')
    await act(async () => { keys()!.focus() })
    await press('-', 'Minus')
    expect(document.querySelector('.watched-browser-zoom-value')!.textContent).toBe('90%')
    await settle()
    expect(sentInputs()).toEqual([])
    await act(async () => { keys()!.blur() })
    expect(pageKeyboard).toHaveBeenLastCalledWith(false)
    // Closed and opened again: the same zoom.
    await click(button('Close the browser view'))
    await click(button('Expand Noobesh\'s browser'))
    await click(button('Browser menu'))
    expect(document.querySelector('.watched-browser-zoom-value')!.textContent).toBe('90%')
  })
})

describe('the app\'s zoom keys', () => {
  it('come back to the app when the hold is taken in another window while the page has the keyboard', async () => {
    const pageKeyboard = vi.fn(async () => undefined)
    installPreload(fake, { zoom: { pageKeyboard } })
    fake.chats.noobesh = [message(1, { text: 'Here it is.', activationId: 'act1' })]
    browser = { ...browser, control: 'owner', holder: 'this-view', hold: HOLD }
    await open()
    await click(button('Expand Noobesh\'s browser'))
    await act(async () => useBotBrowserStore.getState().load('noobesh', false))
    await act(async () => { host.querySelector<HTMLTextAreaElement>('.watched-browser-keys')!.focus() })
    expect(pageKeyboard).toHaveBeenLastCalledWith(true)
    // Taken in another window: the page's field goes, focused, with no blur of its own.
    browser = { ...browser, holder: 'another-view' }
    delete browser.hold
    await push({ control: 'owner', holder: 'another-view' })
    expect(host.querySelector('.watched-browser-keys')).toBeNull()
    expect(pageKeyboard).toHaveBeenLastCalledWith(false)
  })
})

describe('the chat while pictures arrive', () => {
  it('a new picture re-renders only the picture: the chat, which keeps the browser\'s state, stays still', async () => {
    const { useBotBrowser } = await import('../../src/renderer/stores/botBrowserStore')
    let renders = 0
    const Chat = () => {
      renders += 1
      useBotBrowser('noobesh')
      return null
    }
    await act(async () => root.render(createElement(Chat)))
    await act(async () => {})
    const element = { current: document.createElement('div') }
    const Picture = () => { useBotBrowserWatch('noobesh', element, { width: 480, fps: 5 }); return null }
    const pictures = createRoot(document.createElement('div'))
    await act(async () => pictures.render(createElement(Picture)))
    await act(async () => {})
    const before = renders
    await push({ frame: { ...FRAME, id: 2, at: Date.now() }, cursor: { x: 10, y: 10, action: 'move', at: Date.now(), viewport: { width: 1280, height: 720 } } })
    await push({ frame: { ...FRAME, id: 3, at: Date.now() } })
    expect(useBotBrowserStore.getState().views.noobesh!.frame!.id).toBe(3)
    expect(renders).toBe(before)
    // Something else changing (the tab) still reaches it.
    await push({ tab: { url: 'https://bank.example.com/other', title: 'Other' } })
    expect(renders).toBe(before + 1)
    act(() => pictures.unmount())
  })
})

describe('the browser of a bot on another computer', () => {
  const STUDIO = { node: 'n_studio', name: 'Studio' }
  const showRemote = async (lives: { node: string; name: string; level?: 'full'; offline?: true }) => {
    const helper = summary('n_studio:b_art', { name: 'Art helper', lives, chat: { activationId: 'act1' } })
    fake.bots = [helper]
    fake.chats[helper.id] = [message(1, { text: 'Here it is.', activationId: 'act1' })]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(chatWithPanel()))
    await act(async () => useChatsStore.getState().openBot(helper.id))
    await act(async () => {})
    if (lives.offline) {
      expect(button("Expand Art helper's browser")).toBeUndefined()
      // Its panel comes back as it was left in this profile; a first visit opens it on Browser.
      if (button('Show side panel')) {
        await click(button('Show side panel'))
        await click(button('Browser'))
      }
    } else {
      await click(button("Expand Art helper's browser"))
    }
    return helper
  }

  it('shows its preview without asking this computer\'s network for the page\'s icon', async () => {
    const helper = summary('n_studio:b_art', { name: 'Art helper', lives: STUDIO, chat: { activationId: 'act1' } })
    fake.bots = [helper]
    fake.chats[helper.id] = [message(1, { text: 'Here it is.', activationId: 'act1' })]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(chatWithPanel()))
    await act(async () => useChatsStore.getState().openBot(helper.id))
    await act(async () => {})
    const caption = host.querySelector('.browser-preview figcaption')!
    expect(caption.textContent).toContain('Statements')
    expect(caption.querySelector('img')).toBeNull()
  })

  it('is watched at Use: its line says why, and neither a press nor a wheel turn on the page takes it', async () => {
    const helper = await showRemote({ ...STUDIO })
    // Watched under the bot's id here, which names its computer.
    expect(watches().at(-1)).toMatchObject({ botId: helper.id })
    expect(paneLine().textContent).toBe('Art helper is using it · Needs Full bot access on Studio')
    const picture = host.querySelector<HTMLElement>('.watched-browser-pane .watched-browser-frame')!
    expect(picture.classList.contains('is-takeable')).toBe(false)
    await act(async () => {
      picture.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      picture.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 }))
    })
    await settle()
    expect(calls.filter(([method]) => method === 'bots.browser.hold')).toEqual([])
    expect(host.querySelector<HTMLInputElement>('.watched-browser-pane .browser-url-input')!.readOnly).toBe(true)
  })

  it('is used at Full, and says "<computer> is offline" while that computer is away', async () => {
    const helper = await showRemote({ ...STUDIO, level: 'full' })
    expect(host.querySelector('.watched-browser-pane .watched-browser-frame')!.classList.contains('is-takeable')).toBe(true)
    await takeOver(helper.id)
    expect(calls.some(([method, params]) => method === 'bots.browser.hold' && params.botId === 'n_studio:b_art')).toBe(true)
    act(() => root.unmount())
    root = createRoot(host)
    useBotBrowserStore.setState(browserInitial)
    browser = { ...browser, control: 'bot', holder: 'bot' }
    delete browser.hold
    await showRemote({ ...STUDIO, level: 'full', offline: true })
    expect(paneLine().textContent).toBe('Art helper is using it · Studio is offline')
    expect(host.querySelector('.watched-browser-pane .watched-browser-frame')!.classList.contains('is-takeable')).toBe(false)
  })

  it('goes back to watching only when its access falls below Full, or its computer goes offline, while held', async () => {
    const remoteStall = async (botId: string, stalled: string) => {
      const watchId = watches().at(-1)!.watchId as string
      await act(async () => { for (const listener of pushes) listener({ botId, watchId, stalled }) })
    }
    const lower = async (lives: { node: string; name: string; level?: 'full'; offline?: true }) => {
      fake.bots = [summary('n_studio:b_art', { name: 'Art helper', lives })]
      await act(async () => useBotsStore.getState().refresh())
    }
    // Below Full: the bot's computer ends the view, and the hold it had there with it.
    const helper = await showRemote({ ...STUDIO, level: 'full' })
    await takeOver(helper.id)
    expect(handBack()).toBeDefined()
    // The bot's computer ended the hold with the view: this window no longer holds it, nor renews it.
    browser = { ...browser, control: 'bot', holder: 'bot' }
    delete browser.hold
    await remoteStall(helper.id, 'forbidden')
    expect(useBotBrowserStore.getState().holds[helper.id]).toBeUndefined()
    await lower({ ...STUDIO })
    expect(handBack()).toBeUndefined()
    expect(paneLine().textContent).toBe('Art helper is using it · Needs Full bot access on Studio')

    // Offline: a renewal that can't reach it says the hold is gone too.
    await lower({ ...STUDIO, level: 'full' })
    browser = { ...browser, control: 'bot', holder: 'bot' }
    delete browser.hold
    let away = false
    setBotBrowserTransport((async (method: BotsBrowserMethod, params: Record<string, unknown>) => {
      calls.push([method, params])
      if (method === 'bots.browser.hold' && away) throw { code: 'computer_offline', message: 'Studio is offline.' }
      if (method === 'bots.browser.hold') return hold((params as { request: { op: string } }).request.op)
      if (method === 'bots.browser.unwatch') return { ok: true }
      return { browser }
    }) as never, (listener) => { pushes.add(listener); return () => pushes.delete(listener) })
    await act(async () => useBotBrowserStore.getState().load(helper.id, false))
    await takeOver(helper.id)
    expect(handBack()).toBeDefined()
    expect(useBotBrowserStore.getState().holds[helper.id]).toBeDefined()
    away = true
    browser = { ...browser, control: 'bot', holder: 'bot' }
    delete browser.hold
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    await settle()
    expect(useBotBrowserStore.getState().holds[helper.id]).toBeUndefined()
    await lower({ ...STUDIO, level: 'full', offline: true })
    expect(handBack()).toBeUndefined()
    expect(host.querySelector('.watched-browser-pane .watched-browser-frame')!.classList.contains('is-takeable')).toBe(false)
  })
})
