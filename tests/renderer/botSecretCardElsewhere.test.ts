// @vitest-environment jsdom
// A secret a bot of another computer asks for shows its card in this window, and is answered through the bot's calls.
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BotSecretRequests } from '../../src/renderer/components/bots/BotSecretRequests'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const BOT = 'nod_other:bot-1'
const VALUE = 'made-up-key-1234'
const REQUEST = { requestId: 'req-1', threadId: 'home-there', label: 'Weather API key', reason: 'To read the forecast.', name: 'WEATHER_API_KEY', savedExists: false, createdAt: '2026-12-25T10:00:00.000Z' }
let root: Root
let host: HTMLElement
let open: unknown[]
let calls: Array<[string, Record<string, unknown>]>
let changed: (payload: { threadId?: string; botId?: string }) => void
let answer: unknown

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)) })
const card = () => host.querySelector<HTMLElement>('.secret-request-card')
const save = async (value: string) => {
  const field = card()!.querySelector('input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => { [...card()!.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Save securely')!.click() })
  await settle()
}

beforeEach(async () => {
  open = []
  calls = []
  answer = { ok: true, name: 'WEATHER_API_KEY' }
  vi.stubGlobal('mousse', {
    orchestrator: { onSecretRequestsChanged: (listener: typeof changed) => { changed = listener; return () => undefined } },
    platformRequest: {
      request: async (method: string, params: Record<string, unknown>) => {
        calls.push([method, params])
        if (method === 'bots.secrets.requests.list') return { requests: open }
        if ((answer as { ok: boolean }).ok) open = []
        return answer
      }
    }
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(createElement(BotSecretRequests, { homeThreadId: undefined, botName: 'Pip', elsewhere: { botId: BOT, computer: 'Studio' } })))
  await settle()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

it('shows the card when that bot says so, says a refusal in its words, and sends the value once to the bot’s computer', async () => {
  expect(card()).toBeNull()
  open = [REQUEST]
  await act(async () => changed({ botId: BOT }))
  await settle()
  expect(card()!.textContent).toContain('Weather API key')
  expect(card()!.textContent).toContain('Studio')

  answer = { ok: false, code: 'not_found', error: 'This request has ended.' }
  await save(VALUE)
  expect(card()!.textContent).toContain('This request has ended.')

  answer = { ok: true, name: 'WEATHER_API_KEY' }
  calls = []
  await save(VALUE)
  expect(calls.filter(([method]) => method.endsWith('.answer'))).toEqual([['bots.secrets.requests.answer', { botId: BOT, requestId: 'req-1', value: VALUE, keep: 'day' }]])
  expect(card()).toBeNull()
  expect(document.body.innerHTML).not.toContain(VALUE)
})
