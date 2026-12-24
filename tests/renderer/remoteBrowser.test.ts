// @vitest-environment jsdom
/**
 * A browser of another computer in its panel here, a bot's or a thread's (issue #2726): its pictures and state from
 * `browser.remote.view`, and what the person does through `browser.remote.control`, under the bot's or thread's
 * qualified id. Opening one never opens a native tab here.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { BrowserTarget, BrowserViewState, RemoteBrowserNews } from '../../src/shared/browserView'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia

const { RemoteBrowser, normalizedPoint } = await import('../../src/renderer/components/RemoteBrowser')
const { BotSidePanel, REMOTE_SIDE_VIEWS, forgetBotSides, useBotSidePanel } = await import('../../src/renderer/components/bots/BotSidePanel')
const { usePanelTargetStore } = await import('../../src/renderer/stores/panelTargetStore')
const { useNativeBrowserStore } = await import('../../src/renderer/stores/nativeBrowserStore')
const { openSurface, surfaceTabItems } = await import('../../src/renderer/lib/surfaces')
const { useAppStore } = await import('../../src/renderer/stores/appStore')

const NODE = 'nod_0123456789abcdefghjkmnpqrs'
const THREAD: BrowserTarget = { threadId: `${NODE}:thr-1` }
const BOT: BrowserTarget = { botId: `${NODE}:bot-a` }
const settle = (ms = 0) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)) })

/** The other computer: what it shows now, told to whoever asks (`tell`), and what it was asked to do. */
function otherComputer() {
  let at = 1
  let drawn = 1
  let n = 1
  let wake = () => {}
  const news = {
    browser: {
      open: true, holder: 'bot', canUse: true, tabId: 'tab-1', tabs: [{ id: 'tab-1', url: 'https://example.test/', title: 'Inbox' }],
      tabOperations: ['show', 'close'], loading: false, viewport: { width: 400, height: 200 }, hostAsks: []
    } as BrowserViewState,
    chosen: undefined as string | undefined,
    fails: undefined as { code: string; message: string } | undefined
  }
  const asked: BrowserTarget[] = []
  const did: Array<Record<string, unknown>> = []
  let answer = async (): Promise<unknown> => ({})
  const fail = () => Object.assign(new Error(news.fails!.message), { code: news.fails!.code })
  return {
    news, asked, did,
    answers: (next: () => Promise<unknown>) => { answer = next },
    /** Something changed there; with a new picture unless told otherwise. */
    tell: (change: Partial<BrowserViewState> = {}, picture = true) => {
      news.browser = { ...news.browser, ...change }
      at += 1
      if (picture) { drawn = at; n += 1 }
      wake()
    },
    get picture() { return n },
    view: async (on: BrowserTarget, since: number): Promise<RemoteBrowserNews> => {
      asked.push(on)
      if (news.fails) throw fail()
      if (since >= at) await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, 2_000) })
      if (news.fails) throw fail()
      return {
        at, browser: news.browser, ...(news.chosen ? { chosen: news.chosen } : {}),
        ...(drawn > since ? { picture: { n, tabId: news.browser.tabId!, mimeType: 'image/jpeg', width: 200, height: 100, data: 'AAAA' } } : {})
      }
    },
    control: async (on: BrowserTarget, action: object) => {
      did.push({ ...on, ...action })
      return answer()
    }
  }
}

let root: Root
let host: HTMLElement
let slot: HTMLElement
let native: string[]
let there: ReturnType<typeof otherComputer>

beforeEach(() => {
  native = []
  there = otherComputer()
  useAppStore.setState({ profileId: 'p1', sidebarMode: 'chats' })
  useNativeBrowserStore.setState({ profileId: 'p1', byThread: {}, panelShowing: true })
  const none = (threadId: string) => ({ profileId: 'p1', threadId, tabs: [], selectedId: null })
  ;(window as unknown as { mousse: unknown }).mousse = {
    nativeBrowser: {
      state: async (threadId: string) => { native.push(`state ${threadId}`); return none(threadId) },
      open: async (threadId: string) => { native.push(`open ${threadId}`); return none(threadId) },
      select: async (threadId: string) => none(threadId), close: async (threadId: string) => none(threadId),
      navigate: async () => {}, history: async () => {}, place: async () => {}, onState: () => () => {}
    },
    platformRequest: {
      request: async (method: string, { since, threadId, botId, ...action }: Record<string, unknown>) => {
        const on = (threadId ? { threadId } : { botId }) as BrowserTarget
        if (method === 'browser.remote.view') return there.view(on, since as number)
        if (method === 'browser.remote.control') return there.control(on, action)
        return {}
      }
    }
  }
  host = document.createElement('div')
  slot = document.createElement('div')
  document.body.append(host, slot)
  usePanelTargetStore.getState().setSlot(slot)
  root = createRoot(host)
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  slot.remove()
  usePanelTargetStore.getState().setSlot(null)
  forgetBotSides()
  delete (document as { visibilityState?: string }).visibilityState
  delete (window as unknown as { mousse?: unknown }).mousse
})

const show = async (on: BrowserTarget, visible = true) => {
  act(() => root.render(createElement(RemoteBrowser, { on, name: 'Alpha', computer: 'Mac mini', follow: 'Follow agent', visible })))
  await settle()
}
const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find((one) => one.textContent?.trim() === label || one.getAttribute('aria-label') === label)
const press = async (label: string) => {
  await act(async () => button(label)!.click())
  await settle()
}
const drawn = async (event: 'load' | 'error' = 'load') => {
  act(() => host.querySelector('img')!.dispatchEvent(new Event(event)))
  await settle()
}
const type = async (text: string) => {
  const input = host.querySelector<HTMLInputElement>('input[aria-label="Text to type"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => { input.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
  await settle()
  return input
}

describe.each([THREAD, BOT])('the browser of another computer %o', (on) => {
  it('shows its picture and tabs, and lets a person use it only once that computer says they have control', async () => {
    await show(on)
    expect(there.asked[0]).toEqual(on)
    expect(host.querySelector('img')!.getAttribute('alt')).toBe('Alpha’s browser: Inbox')
    await drawn()
    // Pressed without control: nothing is sent, and Take control lights up.
    act(() => host.querySelector('img')!.click())
    expect(host.querySelector('.is-calling')?.textContent).toBe('Take control')
    expect(there.did).toEqual([])
    await press('Take control')
    expect(there.did).toEqual([{ ...on, op: 'take' }])
    expect(button('Enter')).toBeUndefined()
    act(() => there.tell({ holder: 'this-view' }))
    await settle()
    // The same picture again needs no load to be on screen; a new one does.
    expect(button('Enter')!.disabled).toBe(false)
    const input = await type('hello')
    expect(input.value).toBe('')
    host.querySelector('img')!.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 50 }) as DOMRect
    await act(async () => { host.querySelector('img')!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 50, clientY: 10 })) })
    await settle()
    await press('Enter')
    // A tap at the page's own pixels, on the picture it was made on.
    expect(there.did.slice(1)).toEqual([
      { ...on, op: 'input', picture: there.picture, input: { kind: 'type', text: 'hello' } },
      { ...on, op: 'input', picture: there.picture, input: { kind: 'click', x: 200, y: 40 } },
      { ...on, op: 'input', picture: there.picture, input: { kind: 'key', key: 'Enter' } }
    ])
    await press('Hand back')
    expect(there.did.at(-1)).toEqual({ ...on, op: 'release' })
    act(() => there.tell({ holder: 'bot' }))
    await settle()
    expect(button('Take control')).toBeDefined()
  })

  it('says why an action failed, and never repeats it', async () => {
    there.news.browser.holder = 'this-view'
    await show(on)
    // Nothing goes to a page whose picture is not on screen.
    expect(button('Enter')!.disabled).toBe(true)
    await drawn('error')
    expect(button('Enter')!.disabled).toBe(true)
    await drawn()
    there.answers(async () => { throw Object.assign(new Error('Mac mini is offline.'), { code: 'computer_offline' }) })
    await press('Enter')
    await settle(60)
    expect(there.did).toHaveLength(1)
    expect(host.querySelector('[role="alert"]')!.textContent).toBe('Mac mini is offline.')
  })

  it('shows one tab or follows the agent, and closes the tab on screen', async () => {
    there.news.browser.tabs.push({ id: 'tab-2', url: 'https://two.test/', title: '' })
    await show(on)
    await drawn()
    await press('two.test')
    there.news.chosen = 'tab-2'
    act(() => there.tell({ tabId: 'tab-2' }))
    await settle()
    expect(button('two.test')!.getAttribute('aria-pressed')).toBe('true')
    await press('Close two.test')
    await press('Follow agent')
    expect(there.did).toEqual([{ ...on, op: 'show', tabId: 'tab-2' }, { ...on, op: 'close', tabId: 'tab-2' }, { ...on, op: 'show' }])
  })

  it('shows an agent’s question, and answers it without taking control', async () => {
    await show(on)
    await drawn()
    act(() => there.tell({ ask: { tabId: 'tab-1', requestId: 'ask_42' }, hostAsks: [{ tabId: 'tab-1', requestId: 'ask_42', reason: 'Complete the 2FA check' }] }, false))
    await settle()
    expect(host.textContent).toContain('Complete the 2FA check')
    await press('Resume')
    expect(there.did).toEqual([{ ...on, op: 'resume', requestId: 'ask_42' }])
  })

  it('offers a device that may only watch nothing to press, and one refused stops asking', async () => {
    there.news.browser.canUse = false
    await show(on)
    await drawn()
    expect(host.textContent).toContain('View only')
    for (const label of ['Take control', 'Close Inbox', 'Resume']) expect(button(label), label).toBeUndefined()
    // Out of sight: the picture goes, and nothing more is asked for.
    await show(on, false)
    expect(host.querySelector('img')).toBeNull()
    act(() => there.tell())
    await settle(60)
    const before = there.asked.length
    await settle(60)
    expect(there.asked.length).toBe(before)
    there.news.fails = { code: 'computer_forbidden', message: 'Access revoked.' }
    await show(on)
    expect(host.textContent).toContain('Access revoked.')
    const refused = there.asked.length
    await settle(60)
    expect(there.asked.length).toBe(refused)
  })
})

describe('where it opens', () => {
  function SidePanelHost({ bot, views }: { bot: BotSummary; views?: typeof REMOTE_SIDE_VIEWS }) {
    const side = useBotSidePanel(bot.id)
    return createElement(BotSidePanel, { bot, state: side, folder: null, file: null, onFile: () => {}, ...(views ? { views } : {}) })
  }
  const openBrowser = async (bot: Partial<BotSummary>, views?: typeof REMOTE_SIDE_VIEWS) => {
    act(() => root.render(createElement(SidePanelHost, { bot: { unread: 0, createdAt: '2026-12-01T00:00:00.000Z', ...bot } as BotSummary, views })))
    await settle()
    const row = [...slot.querySelectorAll<HTMLButtonElement>('.surface-picker .surface-menu-row')].find((one) => one.textContent?.trim() === 'Browser')!
    await act(async () => row.click())
    await settle()
  }

  it('is the panel of a bot of another computer; a bot of this one has the native browser', async () => {
    await openBrowser({ id: BOT.botId!, name: 'Alpha', lives: { node: NODE, name: 'Mac mini' } } as never, REMOTE_SIDE_VIEWS)
    expect(slot.querySelector('.remote-browser')).not.toBeNull()
    expect(slot.querySelector('input[aria-label="Web address"]')).toBeNull()
    expect(native).toEqual([])
    act(() => root.unmount())
    root = createRoot(host)
    await openBrowser({ id: 'bot-local', name: 'Local', homeThreadId: 'home-1' })
    expect(native).toEqual(['state home-1', 'open home-1'])
    expect(slot.querySelector('.remote-browser')).toBeNull()
  })

  it('is one Browser tab of a thread of another computer, never a native tab here', async () => {
    useAppStore.setState({ activeThreadId: THREAD.threadId!, threads: [{ id: THREAD.threadId, node: NODE, name: 'Shop' } as never], openedSurfaceKinds: [] })
    openSurface('browser')
    await settle()
    expect(native).toEqual([])
    const state = useAppStore.getState()
    expect(state.mainView).toBe('browser')
    expect(surfaceTabItems({ opened: state.openedSurfaceKinds, terminals: [], documents: [], remoteBrowser: true }).map((item) => item.key)).toEqual(['browser'])
    expect(surfaceTabItems({ opened: ['browser'], terminals: [], documents: [] })).toEqual([])
  })

  it('places a press within the picture', () => {
    expect(normalizedPoint(50, 25, { left: 0, top: 0, width: 100, height: 100 })).toEqual({ x: 0.5, y: 0.25 })
    expect(normalizedPoint(-10, 200, { left: 0, top: 0, width: 100, height: 100 })).toEqual({ x: 0, y: 1 })
    expect(normalizedPoint(10, 10, { left: 0, top: 0, width: 0, height: 100 })).toBeUndefined()
  })
})
