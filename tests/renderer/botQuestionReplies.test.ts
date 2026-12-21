// @vitest-environment jsdom
/**
 * A bot's question in its chat (#1123), in the chat the owner uses: the question's bubble with its answers as quick
 * replies under it and "Other…", a tap that answers it and leaves a quiet line, "Other…" that replies to it from the
 * composer, and buttons that stay available after a failed answer. A reply that asks several questions answers each
 * under its number. A card of a thread's questions
 * (docs/plans/owner-answer-relay.md) sends nothing until each question has an answer, then all of them together, each
 * to its own question.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'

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

let root: Root
let host: HTMLElement
let fake: FakeBots
const chatsInitial = useChatsStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()

const flats = summary('flats', { name: 'Flat finder' })
const QUESTION_TEXT = 'Which flat should I book a viewing for?'
const PLAIN = 'Flat A · Flat B · Something else'
/** A question's bubble as the service sends it: its words, then its answers as text from `plainFrom`. */
const bubble = (over: Partial<BotChatMessage> = {}, status: 'open' | 'moved_on' | 'answered' | 'withdrawn' = 'open'): BotChatMessage => message(2, {
  id: 'qb', text: `${QUESTION_TEXT}\n\n${PLAIN}`, plainFrom: QUESTION_TEXT.length,
  question: { questionId: 'q_1', choices: [{ label: 'Flat A', detail: '2 bed, Hackney, £1,900' }, { label: 'Flat B' }], other: true, status },
  ...over
})

const transcript = () => host.querySelector<HTMLElement>('.chat-transcript')!
const button = (label: string, scope: ParentNode = host) => [...scope.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.getAttribute('aria-label') === label || element.textContent === label || element.querySelector('.bot-question-label')?.textContent === label)
const click = async (element: Element | undefined | null) => { await act(async () => { (element as HTMLElement).click() }); await act(async () => {}) }
const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }

async function open(rows: BotChatMessage[]) {
  fake.bots = [flats]
  fake.chats.flats = rows
  await act(async () => useChatsStore.getState().activate('p1'))
  await act(async () => root.render(createElement(ChatWorkspace)))
  await act(async () => useChatsStore.getState().openBot(flats.id))
  await settle()
}

beforeEach(() => {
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
})

describe('a question in the bot chat', () => {
  it('a second tap while the first is on its way sends nothing more', async () => {
    let finish: (() => void) | undefined
    const held = new Promise<void>((resolve) => { finish = resolve })
    const original = fake.client.answerQuestion
    fake.client.answerQuestion = vi.fn(async (...args: Parameters<typeof original>) => { await held; return original(...args) })
    await open([bubble()])
    await click(button('Flat A'))
    expect(button('Flat B')?.disabled).toBe(true)
    expect(button('Flat A')?.getAttribute('aria-pressed')).toBe('true')
    await click(button('Flat B'))
    finish!()
    await settle()
    expect(fake.client.answerQuestion).toHaveBeenCalledTimes(1)
  })

  it('a card of a thread\'s questions sends nothing until each has an answer, then every answer at once, in its question\'s place', async () => {
    const words = '  Keep them\n for a month  '
    const shown = '1. Which picture style?\n\n2. Keep the old pictures?'
    await open([message(2, {
      id: 'cb', text: `${shown}\n\n1. Initials · Shapes\n2. Yes · No`, plainFrom: shown.length,
      question: { questionId: 'q_card', choices: [], other: false, status: 'open', thread: { threadId: 't1', title: 'Default pictures', card: [{ choices: ['Initials', 'Shapes'] }, { choices: ['Yes', 'No'] }] } }
    })])
    const card = host.querySelector<HTMLElement>('.bot-card-replies')!
    const send = () => button('Send', card)!
    expect(send().disabled).toBe(true)
    await click(button('Shapes', card))
    expect(send().disabled).toBe(true)
    // Question 2 in the owner's own words: blank words are no answer.
    const second = card.querySelector<HTMLElement>('[aria-label="Question 2"]')!
    await click(button('Other…', second))
    const field = second.querySelector<HTMLTextAreaElement>('textarea')!
    const type = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value)
        field.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    await type('   ')
    expect(send().disabled).toBe(true)
    await type(words)
    expect(send().disabled).toBe(false)
    await click(send())
    await settle()
    expect(fake.client.answerQuestion).toHaveBeenCalledTimes(1)
    expect(fake.client.answerQuestion).toHaveBeenCalledWith('flats', 'q_card', [{ choice: 'Shapes' }, { text: words }], expect.any(String))
    // Answered: the card is gone, and the owner's message lists the answers under the bubble's questions.
    expect(host.querySelector('.bot-card-replies')).toBeNull()
    expect(transcript().textContent).toContain('Keep them')
  })

  // A turn posts one message (#3620): a reply that asks two questions shows both in its one bubble, each one's answers
  // under its number. A tap must answer the question it sits under, never the first one.
  it('a reply that asks two questions sends each tap to the question it sits under', async () => {
    const words = 'I found two.\n\n1. Which flat?\n2. Which day?'
    const flat = { questionId: 'q_1', choices: [{ label: 'Flat A' }, { label: 'Flat B' }], other: true, status: 'open' as const }
    const day = { questionId: 'q_2', choices: [{ label: 'Saturday' }, { label: 'Sunday' }], other: true, status: 'open' as const }
    await open([message(2, { id: 'rb', text: `${words}\n\n1. Flat A · Flat B\n\n2. Saturday · Sunday`, plainFrom: words.length, question: flat, questions: [flat, day] })])
    expect(transcript().textContent).toContain('Which day?')
    expect(transcript().textContent).not.toContain('Saturday · Sunday')
    await click(button('Sunday', host.querySelector<HTMLElement>('[aria-label="Question 2"]')!))
    await settle()
    expect(fake.client.answerQuestion).toHaveBeenCalledTimes(1)
    expect(fake.client.answerQuestion).toHaveBeenCalledWith('flats', 'q_2', 'Sunday', expect.any(String))
  })

  // "Other…" under the second question: the owner's words answer that question, not the first (review R6).
  it('"Other…" under the second of two questions sends the reply as an answer to that question', async () => {
    const words = 'I found two.\n\n1. Which flat?\n2. Which day?'
    const flat = { questionId: 'q_1', choices: [{ label: 'Flat A' }, { label: 'Flat B' }], other: true, status: 'open' as const }
    const day = { questionId: 'q_2', choices: [{ label: 'Saturday' }, { label: 'Sunday' }], other: true, status: 'open' as const }
    await open([message(2, { id: 'rb', text: `${words}\n\n1. Flat A · Flat B\n\n2. Saturday · Sunday`, plainFrom: words.length, question: flat, questions: [flat, day] })])
    await click(button('Other…', host.querySelector<HTMLElement>('[aria-label="Question 2"]')!))
    await act(async () => { useBotsStore.getState().setDraft('flats', 'Sunday afternoon') })
    await act(async () => { await useBotsStore.getState().send('flats') })
    await settle()
    expect(fake.client.send).toHaveBeenCalledWith('flats', 'Sunday afternoon', expect.any(String), [], 'rb', { questionId: 'q_2' })
  })

  it('keeps a question answerable when a request fails', async () => {
    await open([bubble()])
    vi.mocked(fake.client.answerQuestion).mockRejectedValueOnce(Object.assign(new Error('Method not found'), { code: 'method_not_found' }))
    await click(button('Flat A'))
    await settle()
    expect(button('Flat A')?.disabled).toBe(false)
    expect(host.querySelector('.bot-input-area .composer-notice[data-tone="error"]')?.textContent).toContain('Method not found')
    await click(button('Flat B'))
    await settle()
    expect(transcript().querySelector('[role="note"]')?.textContent).toContain('Flat B')
  })
})
