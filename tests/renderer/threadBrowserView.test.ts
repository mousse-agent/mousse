// @vitest-environment jsdom
/**
 * A thread agent's browser without a window, in that thread's Browser panel: one line while the agent
 * has one open (nothing streams), View opens it over the tabs and watches it, using its page (a key, a
 * click) hands it to this window, what the person types goes to that thread's browser, and the take-over
 * toggle's hand back or closing the view returns it. While the agent asks for the person the page is theirs
 * at once. A thread with no such browser shows no line.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserPanel } from '../../src/renderer/components/BrowserPanel'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { setThreadBrowserTransport, useThreadBrowserStore } from '../../src/renderer/stores/threadBrowserStore'
import type { ThreadBrowserView } from '../../src/shared/browser/threadView'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

let root: Root
let host: HTMLElement
let views: Record<string, ThreadBrowserView>
let calls: Array<{ method: string; params: Record<string, unknown> }>
/** Each take gets a hold of its own, as the daemon gives. */
let takes = 0
const initial = useThreadBrowserStore.getInitialState()

const agentHas: ThreadBrowserView = { open: true, control: 'bot', tab: { url: 'https://shop.example.com/cart', title: 'Cart' } }

beforeEach(() => {
  views = { thread_a: agentHas, thread_b: { open: false, control: 'bot' } }
  calls = []
  takes = 0
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request: vi.fn(async () => ({ allowed: true, pending: [] })) },
    inAppBrowser: { registerTab: vi.fn(async () => ({ uiTabId: 'ui' })), onState: () => () => {} },
    browser: { onViewFrame: () => () => {} }
  }
  setThreadBrowserTransport((async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params })
    const threadId = params.threadId as string
    if (method === 'browser.view.hold') {
      const request = params.request as { op: string }
      if (request.op === 'take') views[threadId] = { ...views[threadId]!, control: 'owner', holder: 'this-view' }
      if (request.op === 'release') views[threadId] = { ...views[threadId]!, control: 'bot', holder: 'bot' }
      return { browser: views[threadId], ...(request.op === 'take' ? { hold: { id: `hold_${++takes}`, lastSeq: 0, computer: 'This Mac' } } : {}) }
    }
    if (method === 'browser.view.send') return { acks: (params.inputs as Array<{ seq: number }>).map((sent) => ({ seq: sent.seq, status: 'applied' })), lastSeq: (params.inputs as Array<{ seq: number }>).at(-1)!.seq }
    if (method === 'browser.view.unwatch') return { ok: true }
    if (method === 'browser.view.close') views[threadId] = { open: false, control: 'bot' }
    return { browser: views[threadId] }
  }) as never)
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
  useThreadBrowserStore.setState(initial)
})

const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve() })
const button = (name: string) => [...host.querySelectorAll('button')].find((entry) => entry.textContent === name || entry.getAttribute('aria-label') === name)
const methods = () => calls.map((call) => call.method)
const toggle = () => host.querySelector<HTMLButtonElement>('.watched-browser-bar button[aria-label="Take over"]')

describe('a thread agent\'s browser without a window, in its Browser panel', () => {
  it('shows one line until View; then it is watched, taken by a key on its page, typed into, and given back by the toggle\'s hand back and by closing the view', async () => {
    act(() => root.render(createElement(BrowserPanel)))
    await vi.waitFor(() => expect(host.querySelector('[aria-label="The agent\'s browser"]')?.textContent).toContain('Agent\'s browser'))
    // Nothing streams until the person opens it.
    expect(methods()).not.toContain('browser.view.watch')
    expect(calls.every((call) => call.params.threadId === 'thread_a')).toBe(true)

    act(() => button('View')!.click())
    await settle()
    const pane = host.querySelector<HTMLElement>('aside.watched-browser-pane')!
    expect(pane.getAttribute('aria-label')).toBe('The agent\'s browser')
    await vi.waitFor(() => expect(methods()).toContain('browser.view.watch'))
    expect(host.querySelector('.watched-browser-note')!.textContent).toBe('The agent is using it')
    // One control for who has it, in the bar: the agent has it now.
    expect(toggle()!.getAttribute('aria-pressed')).toBe('false')
    expect(button('Give back')).toBeUndefined()

    // A key on the page (reached with Tab) takes it, and the key reaches this thread's browser, on the hold.
    const page = host.querySelector<HTMLElement>('[aria-label="Use The agent\'s browser"]')!
    expect(page.tabIndex).toBe(0)
    act(() => { page.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', keyCode: 65, bubbles: true, cancelable: true })) })
    await vi.waitFor(() => expect(methods()).toContain('browser.view.send'))
    expect(calls.find((call) => call.method === 'browser.view.hold')!.params).toMatchObject({ threadId: 'thread_a', request: { op: 'take' } })
    const sent = calls.find((call) => call.method === 'browser.view.send')!
    expect(sent.params).toMatchObject({ threadId: 'thread_a', holdId: 'hold_1' })
    expect((sent.params.inputs as Array<{ input: unknown }>).map((entry) => entry.input)).toEqual([
      { kind: 'keys', type: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0, text: 'a' },
      { kind: 'keys', type: 'up', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0 }
    ])
    expect(host.querySelector('.watched-browser-note span')!.textContent).toBe('You\'re using it. The agent waits.')
    expect(toggle()!.getAttribute('aria-pressed')).toBe('true')
    const releases = () => calls.filter((call) => call.method === 'browser.view.hold' && (call.params.request as { op: string }).op === 'release').length

    act(() => toggle()!.click())
    await vi.waitFor(() => expect(releases()).toBe(1))
    await vi.waitFor(() => expect(toggle()!.getAttribute('aria-pressed')).toBe('false'))

    // Taken again, then closed: the view goes, and the browser goes back with it.
    await act(async () => { await useThreadBrowserStore.getState().takeOver('thread_a') })
    act(() => (host.querySelector('[aria-label="Close the browser view"]') as HTMLButtonElement).click())
    await vi.waitFor(() => expect(releases()).toBe(2))
    expect(host.querySelector('aside.watched-browser-pane')).toBeNull()
    expect(button('View')).toBeDefined()
  })

  it('while the agent asks for the person, the line says what it asks and the page is theirs: using it here takes it from no other window', async () => {
    views.thread_a = { ...agentHas, control: 'owner', holder: 'another-view', asks: 'Sign in to the shop.' }
    act(() => root.render(createElement(BrowserPanel)))
    await vi.waitFor(() => expect(button('View')).toBeDefined())
    act(() => button('View')!.click())
    await settle()
    const note = () => host.querySelector('.watched-browser-note')!
    await vi.waitFor(() => expect(note().textContent).toBe('The agent asks for you: Sign in to the shop.'))
    expect(note().getAttribute('title')).toBe('Sign in to the shop. Use the page; the agent has it again when you reply.')
    const page = host.querySelector<HTMLElement>('[aria-label="Use The agent\'s browser"]')!
    const releases = () => calls.filter((call) => call.method === 'browser.view.hold' && (call.params.request as { op: string }).op === 'release').length
    // Asked for, the page is the person's: the toggle shows it so before this window takes it.
    expect(toggle()!.getAttribute('aria-pressed')).toBe('true')
    act(() => { page.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true })) })
    await vi.waitFor(() => expect(useThreadBrowserStore.getState().holds.thread_a).toBeDefined())
    expect(calls.find((call) => call.method === 'browser.view.hold')!.params).toMatchObject({ threadId: 'thread_a', request: { op: 'take', force: true } })
    // The person answers in the thread: the browser goes back to the agent.
    await act(async () => { useThreadBrowserStore.getState().answered('thread_a') })
    await vi.waitFor(() => expect(releases()).toBe(1))
  })

  it('typing in the page\'s prompt dialog stays in its field and takes nothing; its OK takes the browser and answers with the text', async () => {
    views.thread_a = { ...agentHas, dialog: { type: 'prompt', message: 'Your name?', defaultPrompt: '' } }
    act(() => root.render(createElement(BrowserPanel)))
    await vi.waitFor(() => expect(button('View')).toBeDefined())
    act(() => button('View')!.click())
    await settle()
    const field = await vi.waitFor(() => host.querySelector<HTMLInputElement>('input[aria-label="Your answer"]')!)
    const typed = new KeyboardEvent('keydown', { key: 'J', code: 'KeyJ', keyCode: 74, bubbles: true, cancelable: true })
    act(() => { field.dispatchEvent(typed) })
    await settle()
    expect(typed.defaultPrevented).toBe(false)
    expect(methods()).not.toContain('browser.view.hold')
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'Jo')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => button('OK')!.click())
    await vi.waitFor(() => expect(methods()).toContain('browser.view.send'))
    expect(calls.find((call) => call.method === 'browser.view.hold')!.params).toMatchObject({ request: { op: 'take' } })
    const sent = calls.find((call) => call.method === 'browser.view.send')!
    expect((sent.params.inputs as Array<{ input: unknown }>).map((entry) => entry.input)).toEqual([{ kind: 'dialog', accept: true, text: 'Jo' }])
  })

  it('the person closes it from its line, whichever turn opened it: the line goes, and nothing is left open', async () => {
    act(() => root.render(createElement(BrowserPanel)))
    await vi.waitFor(() => expect(button('Close the agent\'s browser')).toBeDefined())
    act(() => button('Close the agent\'s browser')!.click())
    await vi.waitFor(() => expect(host.querySelector('[aria-label="The agent\'s browser"]')).toBeNull())
    expect(calls.filter((call) => call.method === 'browser.view.close').map((call) => call.params)).toEqual([{ threadId: 'thread_a' }])
    expect(useThreadBrowserStore.getState().views.thread_a).toMatchObject({ open: false })
  })

  it('a Close that fails says why on the line, and the browser stays listed', async () => {
    setThreadBrowserTransport((async (method: string, params: Record<string, unknown>) => {
      if (method === 'browser.view.close') throw new Error('The browser did not answer')
      return { browser: views[params.threadId as string] }
    }) as never)
    act(() => root.render(createElement(BrowserPanel)))
    await vi.waitFor(() => expect(button('Close the agent\'s browser')).toBeDefined())
    act(() => button('Close the agent\'s browser')!.click())
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain('The browser did not answer'))
    expect(host.querySelector('[aria-label="The agent\'s browser"]')).not.toBeNull()
  })

  it('offers no Close for a thread of another computer: that computer closes its browser', async () => {
    views['nod_aaaaaaaaaaaaaaaaaaaaaaaaaa:thread_c'] = agentHas
    useAppStore.setState({ activeThreadId: 'nod_aaaaaaaaaaaaaaaaaaaaaaaaaa:thread_c' })
    act(() => root.render(createElement(BrowserPanel)))
    await vi.waitFor(() => expect(button('View')).toBeDefined())
    expect(button('Close the agent\'s browser')).toBeUndefined()
  })

  it('shows no line for a thread whose agent has no browser open', async () => {
    useAppStore.setState({ activeThreadId: 'thread_b' })
    act(() => root.render(createElement(BrowserPanel)))
    await vi.waitFor(() => expect(methods()).toContain('browser.view.get'))
    await settle()
    expect(host.querySelector('[aria-label="The agent\'s browser"]')).toBeNull()
    expect(button('View')).toBeUndefined()
  })
})
