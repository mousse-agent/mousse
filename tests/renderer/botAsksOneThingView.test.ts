// @vitest-environment jsdom
/**
 * A bot that asks like a coworker (docs/plans/bot-asks-one-thing.md), in the app window: what it says of its own accord
 * is one quiet line in the chat, and what it asks of its own accord waits in the list above the message box until the
 * owner picks it or comes back to the chat.
 *
 * Inputs to the quiet line (`quietLine`): one short paragraph, several, a long one, a picture; what is never one (an
 * answer to the owner, a question, a card, a file, what a schedule brought, an error, another bot's message).
 * Inputs to the list: opening the chat, coming back to the window, one or several waiting, a picked row, a tapped answer.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import { quietLine } from '../../src/renderer/components/bots/botChatShape'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const aside = (seq: number, over: Partial<BotChatMessage> = {}): BotChatMessage => message(seq, { aside: true, text: `Update ${seq} is done.`, ...over })
const owner = (seq: number): BotChatMessage => message(seq, { author: 'owner', text: `Owner ${seq}` })
/** A question the bot asked of its own accord, still only on the list. */
const waits = (seq: number, words: string, first: string): BotChatMessage => aside(seq, {
  text: `About it.\n\n${words}\n\n${first} · Later`, plainFrom: `About it.\n\n${words}`.length, waiting: true,
  question: { questionId: `q_${seq}`, words, choices: [{ label: first }, { label: 'Later' }], other: true, status: 'open' }
})

describe('what the chat shows as one quiet line', () => {
  it.each<[string, BotChatMessage, { line?: string } | undefined]>([
    ['one short sentence is the whole line', aside(1), {}],
    ['its links stay in it', aside(1, { text: 'The nightly is out: [446](https://example.com).' }), {}],
    ['more than a paragraph opens from its first line', aside(1, { text: 'Prices: the **V15** is cheapest.\n\nIt is £399 there.' }), { line: 'Prices: the V15 is cheapest.' }],
    ['one long paragraph too', aside(1, { text: `${'word '.repeat(60)}end.` }), { line: `${'word '.repeat(48).trimEnd().slice(0, 239)}…` }],
    ['an answer to the owner', message(1, { text: 'Two calls.' }), undefined],
    ['one that asks', { ...waits(1, 'Right?', 'Yes'), waiting: undefined }, undefined],
    ['one with a picture', aside(1, { text: 'New tile: ![tile](/tmp/t.png)' }), undefined],
    ['one with a file', aside(1, { attachments: [{ name: 'plan.md', path: '/f/plan.md' }] }), undefined],
    ['what a schedule brought', aside(1, { scheduled: true }), undefined],
    ['an error', aside(1, { kind: 'error', error: { code: 'x', text: 'Stuck.' } as BotChatMessage['error'] }), undefined],
    ['the owner\'s own words', owner(1), undefined]
  ])('%s', (_name, one, shown) => {
    expect(quietLine({ kind: 'message', message: one })).toEqual(shown)
  })
})

const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')

let root: Root
let host: HTMLElement
let fake: FakeBots
const chatsInitial = useChatsStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()
const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }

beforeEach(() => {
  fake = fakeBots()
  installPreload(fake)
  setBotsClient(fake.client)
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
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
  vi.restoreAllMocks()
})

const slot = () => host.querySelector<HTMLElement>('.bot-needs-you')!
const more = () => slot().querySelector<HTMLButtonElement>('.bot-needs-you-more')
const rows = () => [...slot().querySelectorAll<HTMLElement>('.bot-needs-you-list > li')].sort((a, b) => Number(a.style.order) - Number(b.style.order))
const transcript = () => host.querySelector<HTMLElement>('.chat-transcript')!
async function openChat(messages: BotChatMessage[]) {
  const pip = summary('pip', { name: 'Pip', unread: 1 })
  fake.bots = [pip]
  fake.chats.pip = messages
  await act(async () => useChatsStore.getState().activate('p1'))
  await act(async () => root.render(createElement(ChatWorkspace)))
  await act(async () => useChatsStore.getState().openBot(pip.id))
  await settle()
}

it('opening the chat asks for one thing, once, and the slot shows what came up; the rest wait behind one line', async () => {
  await openChat([owner(1), message(2), waits(3, 'Is the tile right?', 'Looks good'), waits(4, 'Keep the old name?', 'Keep it')])
  expect(fake.calls.filter(([name]) => name === 'bringUp')).toEqual([['bringUp', 'pip']])
  // It is in the chat now, and the slot is at it, though an older one waits.
  expect(transcript().textContent).toContain('Keep the old name?')
  expect(transcript().textContent).not.toContain('Is the tile right?')
  expect(slot().querySelector('.bot-needs-you-words')?.textContent).toBe('Keep the old name?')
  expect(more()?.textContent).toBe('1 more waiting for you')
  // What is only on the list is in sight too: all of it is read.
  expect(fake.calls.filter(([name]) => name === 'markRead').at(0)).toEqual(['markRead', 'pip', 4])
})

it('coming back to the window asks again; a new message in the chat does not', async () => {
  await openChat([owner(1), waits(3, 'Is the tile right?', 'Looks good'), waits(4, 'Keep the old name?', 'Keep it'), waits(5, 'Ship it?', 'Ship')])
  const asked = () => fake.calls.filter(([name]) => name === 'bringUp').length
  expect(asked()).toBe(1)
  await act(async () => fake.emit.message('pip', message(2000)))
  await settle()
  expect(asked()).toBe(1)
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  await settle()
  expect(asked()).toBe(2)
})

it('a picked row closes the list, comes into the chat and is what the slot shows', async () => {
  await openChat([owner(1), waits(3, 'Is the tile right?', 'Looks good'), waits(4, 'Keep the old name?', 'Keep it'), waits(5, 'Ship it?', 'Ship')])
  await act(async () => more()!.click())
  expect(rows().map((row) => row.textContent)).toEqual(['Keep the old name?Keep it', 'Is the tile right?Looks good'])
  await act(async () => rows()[1]!.querySelector<HTMLButtonElement>('.bot-needs-you-row')!.click())
  await settle()
  expect(fake.calls).toContainEqual(['bringUp', 'pip', 'm3'])
  expect(rows()).toEqual([])
  expect(more()?.getAttribute('aria-expanded')).toBe('false')
  expect(transcript().textContent).toContain('Is the tile right?')
  expect(slot().querySelector('.bot-needs-you-words')?.textContent).toBe('Is the tile right?')
})

it('a row\'s own button answers it from the list, which stays open for the next', async () => {
  await openChat([owner(1), waits(3, 'Is the tile right?', 'Looks good'), waits(4, 'Keep the old name?', 'Keep it'), waits(5, 'Ship it?', 'Ship')])
  await act(async () => more()!.click())
  await act(async () => rows()[0]!.querySelector<HTMLButtonElement>('.bot-needs-you-quick')!.click())
  await settle()
  expect(fake.calls).toContainEqual(['answerQuestion', 'pip', 'q_4', 'Keep it'])
  expect(rows().map((row) => row.textContent)).toEqual(['Is the tile right?Looks good'])
})

it('what the bot says of its own accord is one quiet line; one that says more opens its message', async () => {
  await openChat([owner(1), aside(2, { text: 'The nightly is out.' }), aside(3, { text: 'Prices: the V15 is cheapest.\n\nIt is £399 there.' }), message(4, { text: 'Two calls.' })])
  expect(transcript().querySelector('[data-message-id="m2"]')?.className).toContain('is-quiet')
  expect(transcript().querySelector('[data-message-id="m4"]')?.className).not.toContain('is-quiet')
  const line = transcript().querySelector<HTMLButtonElement>('.bot-quiet-line button')!
  expect(line.textContent).toBe('Prices: the V15 is cheapest.')
  expect(transcript().textContent).not.toContain('It is £399 there.')
  await act(async () => line.click())
  expect(transcript().querySelector('[data-message-id="m3"]')?.textContent).toContain('It is £399 there.')
})
