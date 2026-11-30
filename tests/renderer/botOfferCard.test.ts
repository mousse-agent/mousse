// @vitest-environment jsdom
/**
 * An offered message (issue #2490) in the chat the owner uses: on the computer it is for, a bot of another computer's
 * message shows the exact words, a pick of this computer's bots (the one the bot named first) and Send, which sends
 * those words and that bot; then one state line. A Send whose answer was lost is looked up before Send comes back; a
 * refusal says why. Anywhere else the offer only says where it waits. Make private closes a bot of this computer to
 * offered messages too, and About's switch opens it again.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AT, fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'
import { offerRowText, plainOffer, type BotOfferCard } from '../../src/shared/bots/personal/offers'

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
const { BotDevicesRow } = await import('../../src/renderer/components/bots/BotDevices')

const MAC = 'nod_mac'
const loki = summary(`${MAC}:loki`, { name: 'Loki', lives: { node: MAC, name: 'Mac mini' } })
const alpha = summary('alpha', { name: 'Alpha', reach: 'chosen' })
const beta = summary('beta', { name: 'Beta' })
const WORDS = 'Build 412 fails:\n**login** page <b>step 3</b>.'
const OFFER = '0d6b3b62-8a5b-4b0c-9f1e-2f6c1d1a7b10'

let root: Root
let host: HTMLElement
let fake: FakeBots
const chatsInitial = useChatsStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()

const settle = async () => { for (let turn = 0; turn < 6; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const card = () => host.querySelector<HTMLElement>('.bot-offer')
const sendButton = () => [...card()!.querySelectorAll('button')].find((button) => /^(Send|Sending…)$/.test(button.textContent ?? ''))
const stateLine = () => card()!.querySelector('.bot-offer-state')?.textContent

/** A row with an offer, as the service sends it: its line, then the offer as text from `plainFrom`. */
function offerRow(offer: Partial<BotOfferCard> = {}): BotChatMessage {
  const full: BotOfferCard = { type: 'offer', offerId: OFFER, message: WORDS, to: 'alpha', computer: 'ANIMATRIX', ...offer }
  const words = offerRowText(full.computer)
  return message(7, { id: `bm_offer_${OFFER}`, kind: 'notice', text: `${words}\n\n${plainOffer(full)}`, plainFrom: words.length, cards: [full] })
}

async function open(bot: typeof loki, rows: BotChatMessage[]) {
  fake.bots = [loki, alpha, beta]
  fake.chats[bot.id] = rows
  await act(async () => useChatsStore.getState().activate('p1'))
  await act(async () => root.render(createElement(ChatWorkspace)))
  await act(async () => useChatsStore.getState().openBot(bot.id))
  await settle()
}

beforeEach(() => {
  // An hour after the offers were made: none is past its time.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.parse(AT) + 60 * 60_000)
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

describe('an offered message on the computer it is for', () => {
  it('shows the exact words, picks the bot the offer named, and Send sends those words to that bot', async () => {
    await open(loki, [offerRow({ forYou: true })])
    // The words as written: no Markdown and no HTML drawn.
    expect(card()!.querySelector('[data-testid="bot-offer-text"]')!.textContent).toBe(WORDS)
    expect(card()!.querySelector('b, strong')).toBeNull()
    expect(card()!.querySelector('[data-testid="bot-offer-to"]')!.textContent).toContain('Alpha')
    await act(async () => sendButton()!.click())
    await settle()
    expect(fake.client.offerSend).toHaveBeenCalledWith({ botId: loki.id, messageId: `bm_offer_${OFFER}`, seq: 7, offerId: OFFER, message: WORDS, to: 'alpha' })
    expect(stateLine()).toBe('Sent to Alpha')
    expect(sendButton()).toBeUndefined()
  })

  it('a Send whose answer was lost is looked up first: one kept shows as sent, with no second Send', async () => {
    await open(loki, [offerRow({ forYou: true })])
    vi.mocked(fake.client.offerSend).mockRejectedValueOnce(Object.assign(new Error('The connection closed.'), { code: 'cancelled' }))
    vi.mocked(fake.client.offerState).mockResolvedValueOnce({ recipients: [{ botId: 'alpha', name: 'Alpha' }], delivered: { [OFFER]: { to: { botId: 'alpha', name: 'Alpha' }, at: '2026-12-01T10:00:00.000Z' } } })
    await act(async () => sendButton()!.click())
    await settle()
    expect(stateLine()).toBe('Sent to Alpha')
    expect(fake.client.offerSend).toHaveBeenCalledTimes(1)
  })

  it('a refusal says why, and Send stays for another try', async () => {
    await open(loki, [offerRow({ forYou: true })])
    vi.mocked(fake.client.offerSend).mockRejectedValueOnce(Object.assign(new Error('changed'), { code: 'offer_changed' }))
    await act(async () => sendButton()!.click())
    await settle()
    expect(card()!.querySelector('[role="alert"]')!.textContent).toBe('This offer changed. Read it again before you send it.')
    expect(sendButton()!.disabled).toBe(false)
  })

  it('one that expired (its time, or the grant it was made under ended) says so, with no Send', async () => {
    vi.mocked(fake.client.offerState).mockResolvedValueOnce({ recipients: [{ botId: 'alpha', name: 'Alpha' }], delivered: {}, expired: [OFFER] })
    await open(loki, [offerRow({ forYou: true, state: 'queued' })])
    expect(stateLine()).toBe('This offer expired.')
    expect(sendButton()).toBeUndefined()
  })

  it('one sent here with no Send (under the chat\'s grant) turns into Sent once the offering computer says so', async () => {
    await open(loki, [offerRow({ forYou: true, state: 'queued' })])
    expect(sendButton()).toBeDefined()
    vi.mocked(fake.client.offerState).mockResolvedValueOnce({ recipients: [{ botId: 'alpha', name: 'Alpha' }], delivered: { [OFFER]: { to: { botId: 'alpha', name: 'Alpha' }, at: '2026-12-01T10:00:00.000Z' } } })
    await act(async () => fake.emit.message(loki.id, offerRow({ forYou: true, state: 'delivered', sentTo: 'Alpha' })))
    await settle()
    expect(stateLine()).toBe('Sent to Alpha')
    expect(sendButton()).toBeUndefined()
  })

  it('one made under a grant that ends here says it expired, though the offering computer is away and says nothing', async () => {
    await open(loki, [offerRow({ forYou: true, state: 'queued' })])
    expect(sendButton()).toBeDefined()
    vi.mocked(fake.client.offerState).mockResolvedValueOnce({ recipients: [{ botId: 'alpha', name: 'Alpha' }], delivered: {}, expired: [OFFER] })
    await act(async () => fake.emit.grant(loki.id))
    await settle()
    expect(stateLine()).toBe('This offer expired.')
    expect(sendButton()).toBeUndefined()
  })

  it('with no bot here that takes offered messages, says where to turn one on', async () => {
    fake.devices.alpha = { access: { mode: 'chosen', nodes: [] }, devices: [], offers: false }
    fake.devices.beta = { access: { mode: 'this_computer' }, devices: [], offers: false }
    await open(loki, [offerRow({ forYou: true })])
    expect(stateLine()).toBe("No bot here takes these. Turn it on in a bot's About.")
    expect(sendButton()).toBeUndefined()
  })
})

describe('an offered message anywhere else', () => {
  it.each([
    ['another device\'s copy', loki, {}, 'Send it from ANIMATRIX'],
    ['the offering bot\'s own computer', alpha, { node: 'nod_pc' }, 'Waiting for you on ANIMATRIX']
  ] as const)('%s shows the words and where it waits, with no Send', async (_where, bot, offer, line) => {
    await open(bot, [offerRow(offer)])
    expect(card()!.querySelector('[data-testid="bot-offer-text"]')!.textContent).toBe(WORDS)
    expect(stateLine()).toBe(line)
    expect(sendButton()).toBeUndefined()
    expect(fake.client.offerState).not.toHaveBeenCalled()
  })

  it.each([
    [{ state: 'queued' }, 'Waiting for you on ANIMATRIX'],
    [{ state: 'delivered', sentTo: 'Alpha' }, 'Sent to Alpha on ANIMATRIX'],
    [{ state: 'busy' }, 'Waiting on ANIMATRIX, which took its limit this hour'],
    [{ state: 'expired' }, 'Expired before it was sent'],
    [{ state: 'unsupported' }, 'Waiting on ANIMATRIX, which won\'t say when it\'s sent']
  ] as const)('the offering bot\'s chat says what the computer it is for said: %o', async (offer, line) => {
    await open(alpha, [offerRow({ node: 'nod_pc', ...offer })])
    expect(stateLine()).toBe(line)
    expect(sendButton()).toBeUndefined()
  })

  it('one still waiting a day later, with no word, says so', async () => {
    vi.setSystemTime(Date.parse(AT) + 25 * 60 * 60_000)
    await open(alpha, [offerRow({ node: 'nod_pc', state: 'queued' })])
    expect(stateLine()).toBe('No word from ANIMATRIX')
  })
})

describe('which bots here take offered messages', () => {
  it('Make private closes a bot of this computer to them first; a bot of another computer is left to its own', async () => {
    await open(alpha, [])
    await act(async () => useBotsStore.getState().makePrivate('alpha'))
    expect(fake.client.setOffers).toHaveBeenCalledWith('alpha', false)
    // Closed before it is private, so it never shows private while it takes them.
    expect(vi.mocked(fake.client.setOffers).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(fake.client.setDevices).mock.invocationCallOrder[0]!)
    await act(async () => useBotsStore.getState().makePrivate(loki.id))
    expect(fake.client.setOffers).toHaveBeenCalledTimes(1)
  })

  it('a bot whose offered messages could not be closed is not made private', async () => {
    await open(alpha, [])
    vi.mocked(fake.client.setOffers).mockRejectedValueOnce(Object.assign(new Error('Bots are unavailable.'), { code: 'bots_unavailable' }))
    await act(async () => useBotsStore.getState().makePrivate('alpha'))
    expect(fake.client.setDevices).not.toHaveBeenCalled()
  })

  it('About\'s switch shows it and opens it again', async () => {
    fake.devices.alpha = { access: { mode: 'this_computer' }, devices: [], offers: false }
    await act(async () => root.render(createElement(BotDevicesRow, { botId: 'alpha', name: 'Alpha' })))
    await settle()
    const toggle = host.querySelector<HTMLElement>('[data-testid="bot-about-offers"] [role="switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    await act(async () => toggle.click())
    await settle()
    expect(fake.client.setOffers).toHaveBeenCalledWith('alpha', true)
    expect(host.querySelector('[data-testid="bot-about-offers"] [role="switch"]')!.getAttribute('aria-checked')).toBe('true')
  })
})
