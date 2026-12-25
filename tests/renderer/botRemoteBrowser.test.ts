// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { RemoteBotBrowserControl, RemoteBotBrowserViewResult } from '../../src/shared/bots/personal/remoteBrowser'
import type { NativeBrowserApi } from '../../src/shared/nativeBrowser'
import type { RemoteBrowserTransport } from '../../src/renderer/components/bots/BotRemoteBrowser'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia

const { BotRemoteBrowser, normalizedPoint } = await import('../../src/renderer/components/bots/BotRemoteBrowser')
const { BotSidePanel, REMOTE_SIDE_VIEWS, forgetBotSides, useBotSidePanel } = await import('../../src/renderer/components/bots/BotSidePanel')
const { usePanelTargetStore } = await import('../../src/renderer/stores/panelTargetStore')
const { useNativeBrowserStore } = await import('../../src/renderer/stores/nativeBrowserStore')
const { useAppStore } = await import('../../src/renderer/stores/appStore')

const TINY_JPEG_B64 = btoa(String.fromCharCode(
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48,
  0x00, 0x48, 0x00, 0x00, 0xff, 0xd9
))

const remoteBot = {
  id: 'nod_0123456789abcdefghjkmnpqrs:bot-a',
  name: 'Alpha',
  unread: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  lives: { node: 'nod_0123456789abcdefghjkmnpqrs', name: 'Mac mini' }
} as unknown as BotSummary

const localBot = {
  id: 'bot-local',
  name: 'Local',
  homeThreadId: 'home-1',
  unread: 0,
  createdAt: '2026-12-01T00:00:00.000Z'
} as unknown as BotSummary

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

let root: Root
let host: HTMLElement
let slot: HTMLElement
let nativeCalls: string[]
let origVisibility: PropertyDescriptor | undefined

beforeEach(() => {
  nativeCalls = []
  useAppStore.setState({ profileId: 'p1', sidebarMode: 'chats' })
  useNativeBrowserStore.setState({ profileId: 'p1', byThread: {}, panelShowing: true })
  const nativeApi: NativeBrowserApi = {
    state: async (threadId) => { nativeCalls.push(`state ${threadId}`); return { profileId: 'p1', threadId, tabs: [], selectedId: null } },
    open: async (threadId) => { nativeCalls.push(`open ${threadId}`); return { profileId: 'p1', threadId, tabs: [], selectedId: null } },
    select: async (threadId) => ({ profileId: 'p1', threadId, tabs: [], selectedId: null }),
    close: async (threadId) => ({ profileId: 'p1', threadId, tabs: [], selectedId: null }),
    navigate: async () => {},
    history: async () => {},
    place: async () => {},
    onState: () => () => {}
  }
  ;(window as unknown as { mousse: unknown }).mousse = {
    nativeBrowser: nativeApi,
    platformRequest: { request: async () => ({ tabs: [] }) }
  }
  host = document.createElement('div')
  slot = document.createElement('div')
  document.body.append(host, slot)
  usePanelTargetStore.getState().setSlot(slot)
  root = createRoot(host)
  origVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  slot.remove()
  usePanelTargetStore.getState().setSlot(null)
  forgetBotSides()
  if (origVisibility) Object.defineProperty(document, 'visibilityState', origVisibility)
  else delete (document as { visibilityState?: string }).visibilityState
  delete (window as unknown as { mousse?: unknown }).mousse
})

function SidePanelHost({ bot, views }: { bot: BotSummary; views?: typeof REMOTE_SIDE_VIEWS }) {
  const side = useBotSidePanel(bot.id)
  return createElement(BotSidePanel, { bot, state: side, folder: null, file: null, onFile: () => {}, ...(views ? { views } : {}) })
}

describe('remote vs local browser in BotSidePanel', () => {
  it('uses BotRemoteBrowser for remote bots without touching nativeBrowser or rendering an address bar', async () => {
    act(() => root.render(createElement(SidePanelHost, { bot: remoteBot, views: REMOTE_SIDE_VIEWS })))
    await settle()
    const picker = [...slot.querySelectorAll<HTMLButtonElement>('.surface-picker .surface-menu-row')]
    const browserBtn = picker.find((row) => row.textContent?.trim() === 'Browser')
    expect(browserBtn).toBeDefined()
    await act(async () => browserBtn!.click())
    await settle()
    expect(slot.querySelector('.remote-browser')).not.toBeNull()
    expect(slot.querySelector('input[aria-label="Web address"]')).toBeNull()
    expect(nativeCalls).toEqual([])
  })

  it('keeps local bots on NativeBrowserPanel', async () => {
    act(() => root.render(createElement(SidePanelHost, { bot: localBot })))
    await settle()
    const picker = [...slot.querySelectorAll<HTMLButtonElement>('.surface-picker .surface-menu-row')]
    const browserBtn = picker.find((row) => row.textContent?.trim() === 'Browser')!
    await act(async () => browserBtn.click())
    await settle()
    expect(nativeCalls).toEqual(['state home-1', 'open home-1'])
    expect(slot.querySelector('.remote-browser')).toBeNull()
  })
})

describe('BotRemoteBrowser', () => {
  it('normalizes pointer coordinates within [0, 1]', () => {
    expect(normalizedPoint(50, 25, { left: 0, top: 0, width: 100, height: 100 })).toEqual({ x: 0.5, y: 0.25 })
    expect(normalizedPoint(-10, 200, { left: 0, top: 0, width: 100, height: 100 })).toEqual({ x: 0, y: 1 })
    expect(normalizedPoint(10, 10, { left: 0, top: 0, width: 0, height: 100 })).toBeUndefined()
  })

  it('requires explicit take control on a fresh frame, sends input with matching epoch, and drops on revoke or error without retry', async () => {
    let nextView: RemoteBotBrowserViewResult = {
      tabs: [{ id: 'tab-1', title: 'Inbox' }],
      frame: { tabId: 'tab-1', mimeType: 'image/jpeg', width: 200, height: 100, documentVersion: 5, data: TINY_JPEG_B64, control: { epoch: 1, held: false } }
    }
    const controlCalls: unknown[] = []
    let nextControl: () => Promise<RemoteBotBrowserControl> = async () => ({ epoch: 2, held: true })
    const transport: RemoteBrowserTransport = {
      view: vi.fn(async () => nextView),
      control: vi.fn(async (params) => {
        controlCalls.push(params)
        return nextControl()
      })
    }

    act(() => root.render(createElement(BotRemoteBrowser, { bot: remoteBot, visible: true, transport })))
    await settle()
    expect(host.querySelector('button[aria-label="Enter"]')).toBeNull()
    expect(host.textContent).toContain('Take control')

    // Take control; next frame confirms held at epoch 2.
    nextView = {
      tabs: [{ id: 'tab-1', title: 'Inbox' }],
      frame: { tabId: 'tab-1', mimeType: 'image/jpeg', width: 200, height: 100, documentVersion: 5, data: TINY_JPEG_B64, control: { epoch: 2, held: true } }
    }
    await act(async () => {
      [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Take control')!.click()
    })
    await settle()
    expect(controlCalls[0]).toEqual({ botId: remoteBot.id, tabId: 'tab-1', epoch: 1, documentVersion: 5, op: 'take' })

    const enter = host.querySelector<HTMLButtonElement>('button[aria-label="Enter"]')!
    expect(enter.disabled).toBe(true)
    act(() => host.querySelector('img')!.dispatchEvent(new Event('error')))
    expect(enter.disabled).toBe(true)
    act(() => host.querySelector('img')!.dispatchEvent(new Event('load')))
    expect(enter.disabled).toBe(false)

    // Type text (clears input immediately) and press Enter.
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Text to type"]')!
    expect(input).not.toBeNull()
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'hello')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      input.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await settle()
    expect(input.value).toBe('')
    expect(controlCalls[1]).toEqual({
      botId: remoteBot.id,
      tabId: 'tab-1',
      epoch: 2,
      documentVersion: 5,
      op: 'input',
      input: { kind: 'text', text: 'hello' }
    })

    // Connection loss on control drops control and never retries automatically.
    const callsBeforeError = controlCalls.length
    nextControl = async () => { throw Object.assign(new Error('Mac mini is offline.'), { code: 'computer_offline' }) }
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Enter"]')!.click())
    await settle()
    expect(controlCalls.length).toBe(callsBeforeError + 1)
    expect(host.querySelector('input[aria-label="Text to type"]')).toBeNull()
    expect(host.textContent).toContain('Mac mini is offline.')
  })

  it('sends presses at once and in order while a picture is awaited, and keeps control when the page moved under one', async () => {
    const picture = (epoch: number, held: boolean): RemoteBotBrowserViewResult => ({
      tabs: [{ id: 'tab-1', title: 'Inbox' }],
      frame: { tabId: 'tab-1', mimeType: 'image/jpeg', width: 200, height: 100, documentVersion: 5, data: TINY_JPEG_B64, control: { epoch, held } }
    })
    const views = [picture(1, false), picture(2, true)]
    const sent: string[] = []
    const answers: Array<(error?: Error) => void> = []
    const transport: RemoteBrowserTransport = {
      // The page stands still from then on: no newer picture comes.
      view: () => (views.length ? Promise.resolve(views.shift()!) : new Promise(() => undefined)),
      control: (params) => {
        if (params.op !== 'input') return Promise.resolve({ epoch: 2, held: true })
        sent.push(params.input.kind === 'key' ? params.input.key : params.input.kind)
        return new Promise((resolve, reject) => answers.push((error) => (error ? reject(error) : resolve({ epoch: 2, held: true }))))
      }
    }
    const press = (label: string) => act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click())
    act(() => root.render(createElement(BotRemoteBrowser, { bot: remoteBot, visible: true, transport })))
    await settle()
    act(() => host.querySelector('img')!.dispatchEvent(new Event('load')))
    await act(async () => {
      [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Take control')!.click()
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 150)) })
    await press('Tab')
    expect(sent).toEqual(['Tab'])
    await press('Enter')
    expect(sent).toEqual(['Tab'])
    await act(async () => answers[0]!(Object.assign(new Error('The page changed. Look again.'), { code: 'stale_document' })))
    expect(sent).toEqual(['Tab', 'Enter'])
    await act(async () => answers[1]!())
    expect(host.querySelector('button[aria-label="Enter"]')).not.toBeNull()
  })

  it('shows view-only without controls when frame.control is absent, stops on denied and hidden', async () => {
    let viewImpl: () => Promise<RemoteBotBrowserViewResult> = async () => ({
      tabs: [{ id: 'tab-1', title: 'Readonly' }],
      frame: { tabId: 'tab-1', mimeType: 'image/jpeg', width: 200, height: 100, documentVersion: 1, data: TINY_JPEG_B64 }
    })
    const viewSpy = vi.fn(async () => viewImpl())
    const transport: RemoteBrowserTransport = { view: viewSpy, control: vi.fn(async () => ({ epoch: 1, held: false })) }

    act(() => root.render(createElement(BotRemoteBrowser, { bot: remoteBot, visible: true, transport })))
    await settle()
    expect(host.textContent).toContain('View only')
    expect(host.textContent).not.toContain('Take control')

    // Becoming hidden clears frame and stops requesting.
    act(() => root.render(createElement(BotRemoteBrowser, { bot: remoteBot, visible: false, transport })))
    await settle()
    expect(host.querySelector('img')).toBeNull()
    const countWhenHidden = viewSpy.mock.calls.length
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)) })
    expect(viewSpy.mock.calls.length).toBe(countWhenHidden)

    // Denied stops polling and displays error message.
    viewImpl = async () => { throw Object.assign(new Error('Access revoked.'), { code: 'computer_forbidden' }) }
    act(() => root.render(createElement(BotRemoteBrowser, { bot: remoteBot, visible: true, transport })))
    await settle()
    expect(host.textContent).toContain('Access revoked.')
    const countWhenDenied = viewSpy.mock.calls.length
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)) })
    expect(viewSpy.mock.calls.length).toBe(countWhenDenied)
  })

  it('shows ask text and Resume only when the device may control, and sends op: resume', async () => {
    const controlCalls: unknown[] = []
    let hasControl = false
    let ask: { requestId: string; reason: string } | undefined = { requestId: 'ask_42', reason: 'Complete the 2FA check' }
    const transport: RemoteBrowserTransport = {
      view: async () => ({
        tabs: [{ id: 'tab-1', title: 'Login' }],
        frame: {
          tabId: 'tab-1',
          mimeType: 'image/jpeg',
          width: 200,
          height: 100,
          documentVersion: 2,
          data: TINY_JPEG_B64,
          ...(hasControl ? { control: { epoch: 5, held: false } } : {}),
          ...(hasControl && ask ? { ask } : {})
        }
      }),
      control: async (params) => {
        controlCalls.push(params)
        ask = undefined
        return { epoch: 6, held: false }
      }
    }

    // View-only: no ask bar or Resume button.
    act(() => root.render(createElement(BotRemoteBrowser, { bot: remoteBot, visible: true, transport })))
    await settle()
    expect(host.textContent).not.toContain('Complete the 2FA check')
    expect(host.textContent).not.toContain('Resume')

    // Controlling device: ask text and Resume appear, and clicking Resume sends op: 'resume' with requestId.
    hasControl = true
    act(() => root.render(createElement(BotRemoteBrowser, { bot: remoteBot, visible: false, transport })))
    await settle()
    act(() => root.render(createElement(BotRemoteBrowser, { bot: remoteBot, visible: true, transport })))
    await settle()
    expect(host.textContent).toContain('Complete the 2FA check')
    const resumeBtn = [...host.querySelectorAll('button')].find((btn) => btn.textContent?.trim() === 'Resume')
    expect(resumeBtn).toBeDefined()
    await act(async () => { resumeBtn!.click() })
    await settle()
    expect(controlCalls).toEqual([{
      botId: remoteBot.id,
      tabId: 'tab-1',
      epoch: 5,
      documentVersion: 2,
      op: 'resume',
      requestId: 'ask_42'
    }])
  })
})
