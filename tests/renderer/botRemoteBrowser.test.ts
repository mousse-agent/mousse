// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { RemoteBotBrowserControl, RemoteBotBrowserViewResult } from '../../src/shared/bots/personal/remoteBrowser'
import type { RemoteBrowserTransport } from '../../src/renderer/components/bots/BotRemoteBrowser'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia

const { BotRemoteBrowser } = await import('../../src/renderer/components/bots/BotRemoteBrowser')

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

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

let root: Root
let host: HTMLElement

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('BotRemoteBrowser', () => {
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
})
