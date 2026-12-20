// @vitest-environment jsdom
/**
 * "Allow for this chat" (issue #2490 stage 2) in the chat of a bot of another computer: the composer's link button
 * picks bots here and allows the chat for them; the line above the composer then says who it can reach, the time left
 * and End access, which ends it. Another window's grant shows as a status line only, an end this window did not ask for
 * says why, and a computer from before grants shows no button. What the daemon refuses is said in its words.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, summary, type FakeBots } from './fakeBotsClient'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/chats/ChatResourcesPanel', () => ({ ChatResourcesPanel: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTranscript', () => ({ NetworkTranscript: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkChatActions', () => ({ NetworkChatActions: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTaskPicker', () => ({ NetworkTaskPicker: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')

const MAC = 'nod_mac'
const NOW = Date.parse('2026-12-01T10:00:00.000Z')
const loki = summary(`${MAC}:loki`, { name: 'Loki', lives: { node: MAC, name: 'Mac mini' } })
const alpha = summary('alpha', { name: 'Alpha' })
const beta = summary('beta', { name: 'Beta' })

let root: Root
let host: HTMLElement
let fake: FakeBots
const chatsInitial = useChatsStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()

const settle = async () => { for (let turn = 0; turn < 6; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const linkButton = () => host.querySelector<HTMLButtonElement>('.bot-grant-button')
const picker = () => host.querySelector<HTMLElement>('.bot-grant-pick')
const row = (name: string) => [...picker()!.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')].find((button) => button.textContent === name)!
const allowButton = () => [...picker()!.querySelectorAll('button')].find((button) => button.textContent === 'Allow for this chat')!

async function open() {
  fake.bots = [loki, alpha, beta]
  fake.chats[loki.id] = []
  await act(async () => useChatsStore.getState().activate('p1'))
  await act(async () => root.render(createElement(ChatWorkspace)))
  await act(async () => useChatsStore.getState().openBot(loki.id))
  await settle()
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  fake = fakeBots()
  installPreload(fake)
  setBotsClient(fake.client)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setBotsClient(null)
  useChatsStore.setState(chatsInitial)
  useBotsStore.setState(botsInitial)
  vi.useRealTimers()
})

describe('Allow for this chat', () => {
  it('a bot made private while the pick is open leaves the pick, and Allow sends only the others', async () => {
    const gamma = summary('gamma', { name: 'Gamma' })
    fake.grants[loki.id] = { active: true, mine: true, recipients: [{ botId: 'alpha', name: 'Alpha' }, { botId: 'beta', name: 'Beta' }], endsAt: new Date(NOW + 10 * 60_000).toISOString() }
    await open()
    fake.bots = [loki, alpha, beta, gamma]
    await act(async () => linkButton()!.click())
    await settle()
    expect(row('Alpha').getAttribute('aria-checked')).toBe('true')
    // Alpha is made private in another window: the grant ends, and Alpha no longer takes these.
    fake.devices.alpha = { access: { mode: 'this_computer' }, devices: [], offers: false }
    fake.grants[loki.id] = { active: false, recipients: [], ended: 'private' }
    await act(async () => fake.emit.grant(loki.id))
    await settle()
    expect([...picker()!.querySelectorAll('[role="checkbox"]')].map((button) => button.textContent)).toEqual(['Beta', 'Gamma'])
    await act(async () => allowButton().click())
    await settle()
    expect(fake.client.grantOpen).toHaveBeenCalledWith(loki.id, ['beta'])
  })
})
