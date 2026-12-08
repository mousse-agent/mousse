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
const notice = () => host.querySelector<HTMLElement>('.composer-notice[aria-label="Allowed for this chat"], .composer-notice[aria-label="Access ended"]')
const noticeButton = (name: string) => [...notice()!.querySelectorAll('button')].find((button) => (button.getAttribute('aria-label') ?? button.textContent) === name)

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
  it('the link button picks bots here and allows the chat; the line says who and the time left, and End access ends it', async () => {
    await open()
    expect(notice()).toBeNull()
    expect(linkButton()!.getAttribute('aria-label')).toBe('Let Loki message bots here')
    await act(async () => linkButton()!.click())
    await settle()
    expect(fake.client.offerState).toHaveBeenCalledWith(loki.id, [])
    expect(allowButton().disabled).toBe(true)
    await act(async () => row('Alpha').click())
    expect(row('Alpha').getAttribute('aria-checked')).toBe('true')
    expect(row('Beta').getAttribute('aria-checked')).toBe('false')
    await act(async () => allowButton().click())
    await settle()
    expect(fake.client.grantOpen).toHaveBeenCalledWith(loki.id, ['alpha'])
    expect(picker()).toBeNull()
    expect(notice()!.querySelector('.composer-notice-title')!.textContent).toBe('Loki can message Alpha here')
    expect(notice()!.querySelector('.composer-notice-detail')!.textContent).toBe('10 min left')
    expect(linkButton()!.getAttribute('aria-label')).toBe('Change which bots Loki can message')

    await act(async () => noticeButton('End access')!.click())
    await settle()
    expect(fake.client.grantEnd).toHaveBeenCalledWith(loki.id)
    // Ended here: nothing more to say.
    expect(notice()).toBeNull()
    expect(linkButton()!.getAttribute('aria-label')).toBe('Let Loki message bots here')
  })

  it('another window\'s grant shows who it can reach, with no End access and no button', async () => {
    fake.grants[loki.id] = { active: true, recipients: [{ botId: 'alpha', name: 'Alpha' }, { botId: 'beta', name: 'Beta' }], endsAt: new Date(NOW + 5 * 60_000).toISOString() }
    await open()
    expect(notice()!.querySelector('.composer-notice-title')!.textContent).toBe('Loki can message Alpha and Beta here')
    expect(notice()!.querySelector('.composer-notice-detail')!.textContent).toBe('Allowed in another window')
    expect(noticeButton('End access')).toBeUndefined()
    expect(linkButton()).toBeNull()
  })

  it('an end this window did not ask for says why, until dismissed', async () => {
    fake.grants[loki.id] = { active: true, mine: true, recipients: [{ botId: 'alpha', name: 'Alpha' }], endsAt: new Date(NOW + 10 * 60_000).toISOString() }
    await open()
    expect(notice()!.querySelector('.composer-notice-title')!.textContent).toBe('Loki can message Alpha here')
    fake.grants[loki.id] = { active: false, recipients: [], ended: 'idle' }
    await act(async () => fake.emit.grant(loki.id))
    await settle()
    expect(notice()!.querySelector('.composer-notice-title')!.textContent).toBe('Loki can\'t message bots here now')
    expect(notice()!.querySelector('.composer-notice-detail')!.textContent).toBe('Nothing was sent for 10 minutes')
    await act(async () => noticeButton('Dismiss')!.click())
    expect(notice()).toBeNull()
  })

  it('an end while the bot\'s computer is offline is told once it is back', async () => {
    fake.grants[loki.id] = { active: true, mine: true, recipients: [{ botId: 'alpha', name: 'Alpha' }], endsAt: new Date(NOW + 10 * 60_000).toISOString() }
    await open()
    fake.bots = [{ ...loki, lives: { ...loki.lives!, offline: true } }, alpha, beta]
    await act(async () => fake.emit.remote())
    await settle()
    expect(notice()).toBeNull()
    // This computer ends it while that one is away, and says so.
    fake.grants[loki.id] = { active: false, recipients: [], ended: 'offline' }
    await act(async () => fake.emit.grant(loki.id))
    await settle()
    fake.bots = [loki, alpha, beta]
    await act(async () => fake.emit.remote())
    await settle()
    expect(notice()!.querySelector('.composer-notice-detail')!.textContent).toBe('The connection dropped')
  })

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

  it('a computer from before grants shows no button; a refusal is said in the daemon\'s words', async () => {
    fake.grants[loki.id] = { active: false, recipients: [], unsupported: true }
    await open()
    expect(linkButton()).toBeNull()

    act(() => root.unmount())
    root = createRoot(host)
    fake.grants[loki.id] = { active: false, recipients: [] }
    await open()
    vi.mocked(fake.client.grantOpen).mockRejectedValueOnce(Object.assign(new Error('not shown'), { code: 'grant_not_shown' }))
    await act(async () => linkButton()!.click())
    await settle()
    await act(async () => row('Beta').click())
    await act(async () => allowButton().click())
    await settle()
    expect(picker()!.querySelector('[role="alert"]')!.textContent).toBe('Open the chat first, then allow it.')
    expect(notice()).toBeNull()
  })
})
