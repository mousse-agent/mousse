// @vitest-environment jsdom
/**
 * A bot's question in its chat (#1123), in the chat the owner uses: the question's bubble with its answers as quick
 * replies under it and a field for the owner's own words, a tap that answers it and leaves a quiet line, and buttons that
 * stay available after a failed answer. A reply that asks several questions answers each under its number. A card of a thread's questions
 * (docs/plans/owner-answer-relay.md) sends nothing until each question has an answer, then all of them together, each
 * to its own question.
 *
 * The needs-you slot (docs/plans/bot-one-person.md): what waits on the owner shows above the message box one item at a
 * time, the oldest first, and the history never carries live buttons. Typed words go straight to a job only while its one
 * plain question is all that waits ("Answering"); otherwise they are a chat message.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import type { BotChatMessage, BotChatQuestion } from '../../src/shared/bots/personal/chat'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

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
/** Words in a field, as typing leaves them. */
const type = async (field: HTMLTextAreaElement, value: string) => { await act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value)
  field.dispatchEvent(new Event('input', { bubbles: true }))
}) }
/** A key in a field; whether the page took it, so that the browser does nothing of its own with it. */
const key = async (field: HTMLTextAreaElement, name: string, over: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...over })
  await act(async () => { field.dispatchEvent(event) })
  return event.defaultPrevented
}
/** One message that asks three questions. */
const three = (status: 'open' | 'answered' = 'open', over: Partial<BotChatQuestion> = {}): BotChatMessage => {
  const words = 'I found two.\n\n1. Which flat?\n2. Which day?\n3. What budget?'
  const ask = (id: string, asked: string, ...labels: string[]): BotChatQuestion => ({ questionId: id, words: asked, choices: labels.map((label) => ({ label })), other: true, status, ...over })
  const questions = [ask('q_1', 'Which flat?', 'Flat A', 'Flat B'), ask('q_2', 'Which day?', 'Saturday', 'Sunday'), ask('q_3', 'What budget?', '£1,900', '£2,100')]
  return message(2, { id: 'rb', text: `${words}\n\n1. Flat A · Flat B`, plainFrom: words.length, question: questions[0]!, questions })
}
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
    const field = second.querySelector<HTMLTextAreaElement>('textarea')!
    await type(field, '   ')
    expect(send().disabled).toBe(true)
    await type(field, words)
    // The words have the row, and the card's one Send sends them.
    expect(button('No', second)).toBeUndefined()
    expect(second.querySelector('.bot-answer-send')).toBeNull()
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
    expect(fake.client.answerQuestion).toHaveBeenCalledWith('flats', 'q_2', { choice: 'Sunday' }, expect.any(String))
  })

  it('the field under a question takes its whole row while it has words, gives it back when emptied, and answers that question alone', async () => {
    await open([three()])
    const composer = host.querySelector<HTMLTextAreaElement>('.bot-input-area textarea.composer-input')!
    const row = (number: number) => host.querySelector<HTMLElement>(`[role="group"][aria-label="Question ${number}"]`)!
    const field = (number: number) => row(number).querySelector<HTMLTextAreaElement>('textarea')!
    const labels = (number: number) => [...row(number).querySelectorAll('.bot-question-label')].map((label) => label.textContent)
    // Each question's number once, with its words; the field is named by the question it answers.
    expect(row(2).textContent).toBe('2. Which day?SaturdaySunday')
    expect(field(2).getAttribute('aria-label')).toBe('Your answer: Which day?')
    expect(field(2).placeholder).toBe('Other…')
    await type(field(2), 'Sunday after')
    expect(labels(2)).toEqual([])
    expect(labels(1)).toEqual(['Flat A', 'Flat B'])
    await key(field(2), 'Escape')
    expect(field(2).value).toBe('')
    expect(labels(2)).toEqual(['Saturday', 'Sunday'])
    // Blank words are no answer, and Shift+Enter starts a new line.
    await type(field(2), '  ')
    expect(await key(field(2), 'Enter')).toBe(true)
    expect(button('Send', row(2))!.disabled).toBe(true)
    await type(field(2), 'Sunday afternoon')
    expect(await key(field(2), 'Enter', { shiftKey: true })).toBe(false)
    expect(fake.client.answerQuestion).not.toHaveBeenCalled()
    await act(async () => field(2).focus())
    await key(field(2), 'Enter')
    await settle()
    expect(fake.client.answerQuestion).toHaveBeenCalledExactlyOnceWith('flats', 'q_2', { text: 'Sunday afternoon' }, expect.any(String))
    // The others stay open, the next one has the focus, and the message box was never part of it.
    expect(row(2)).toBeNull()
    expect(labels(1)).toEqual(['Flat A', 'Flat B'])
    await act(async () => { await new Promise((resolve) => window.requestAnimationFrame(resolve)) })
    expect(document.activeElement).toBe(field(1))
    await type(field(3), 'About £2,000')
    await click(button('Send', row(3)))
    await settle()
    expect(fake.client.answerQuestion).toHaveBeenLastCalledWith('flats', 'q_3', { text: 'About £2,000' }, expect.any(String))
    expect(composer.value).toBe('')
    expect(fake.client.send).not.toHaveBeenCalled()
  })

  // The rows' fields stand before the message box in the page: Reply must still land in the box, whose words go to the
  // message and so to every question it asked.
  it('Reply on the message goes to the message box, not into a question\'s field', async () => {
    await open([three()])
    await click(transcript().querySelector('[data-message-id="rb"] .bot-message-arrow'))
    await click([...document.querySelectorAll('.bot-message-menu [role="menuitem"]')].find((item) => item.textContent === 'Reply'))
    await act(async () => { await new Promise((resolve) => window.requestAnimationFrame(resolve)) })
    const box = host.querySelector<HTMLTextAreaElement>('.bot-input-area textarea.composer-input')!
    expect(document.activeElement).toBe(box)
    await type(box, 'Flat A on Sunday, up to £2,000')
    await key(box, 'Enter')
    await settle()
    expect(fake.client.send).toHaveBeenCalledExactlyOnceWith('flats', 'Flat A on Sunday, up to £2,000', expect.any(String), [], 'rb')
    expect(fake.client.answerQuestion).not.toHaveBeenCalled()
  })

  it('words that did not go through stay in the field', async () => {
    await open([bubble()])
    const field = () => host.querySelector<HTMLTextAreaElement>('.bot-answer textarea')!
    vi.mocked(fake.client.answerQuestion).mockRejectedValueOnce(new Error('No answer'))
    await type(field(), 'The one near the park')
    await key(field(), 'Enter')
    await settle()
    expect(field().value).toBe('The one near the park')
    expect(field().readOnly).toBe(false)
    await key(field(), 'Escape')
    expect(button('Flat A')).toBeDefined()
  })

  it('skipped questions leave one line: "Skipped" when all were, else their numbers', async () => {
    const lines = () => [...transcript().querySelectorAll('.bot-question-settled')].map((line) => line.textContent)
    await open([three()])
    await click(button('Flat B', host.querySelector<HTMLElement>('[aria-label="Question 1"]')!))
    await settle()
    await click(button('Skip'))
    await settle()
    expect(fake.client.skipQuestion).toHaveBeenCalledTimes(2)
    expect(lines()).toEqual(['2 and 3 · Skipped'])
    fake.chats.flats = [three('answered', { skipped: true })]
    await act(async () => useBotsStore.getState().loadChat('flats'))
    await settle()
    expect(lines()).toEqual(['Skipped'])
  })

  it('two jobs that both ask: one in the slot at a time, the oldest first, the next once it is skipped; no buttons in the history', async () => {
    const flat = { questionId: 'q_flat', words: 'Which flat?', choices: [{ label: 'Flat A' }, { label: 'Flat B' }], other: true, status: 'open' as const, work: true as const }
    const movers = { questionId: 'q_movers', words: 'Book the cheaper movers?', choices: [{ label: 'Yes' }, { label: 'No' }], other: true, status: 'open' as const, work: true as const }
    const closed = { questionId: 'q_old', words: 'Which day?', choices: [{ label: 'Saturday' }, { label: 'Sunday' }], other: true, status: 'moved_on' as const }
    await open([
      message(1, { id: 'old', text: 'Which day?', question: closed }),
      message(2, { id: 'w1', text: 'Which flat?', activationId: 'work-1', question: flat }),
      message(3, { id: 'w2', text: 'Book the cheaper movers?', activationId: 'work-2', question: movers })
    ])
    const slot = () => host.querySelector<HTMLElement>('section[aria-label="Needs you"]')!
    // The history has no answers to tap, the closed question included; it says how that one ended.
    expect(transcript().querySelectorAll('[role="group"][aria-label="Answers"]')).toHaveLength(0)
    expect(transcript().querySelector('[data-message-id="old"]')?.parentElement?.textContent).toContain('You wrote something else')
    expect(slot().querySelectorAll('[role="group"][aria-label="Answers"]')).toHaveLength(1)
    expect(slot().textContent).toContain('Which flat?')
    expect(slot().textContent).not.toContain('Book the cheaper movers?')
    await click(button('Skip', slot()))
    await settle()
    expect(fake.client.skipQuestion).toHaveBeenCalledExactlyOnceWith('flats', 'q_flat')
    expect(slot().textContent).toContain('Book the cheaper movers?')
    expect(transcript().textContent).toContain('Skipped')
    await click(button('Yes', slot()))
    await settle()
    expect(fake.client.answerQuestion).toHaveBeenCalledExactlyOnceWith('flats', 'q_movers', { choice: 'Yes' }, expect.any(String))
    expect(slot().hidden).toBe(true)
  })

  // Typed words go to a job only while its one plain question is all that waits: anything else is a chat message, so
  // the owner's words never answer something they didn't mean to.
  it('"Answering" sends typed words to the one waiting job question; × or a second thing waiting sends them to the chat', async () => {
    const flat = { questionId: 'q_flat', words: 'Which flat?', choices: [{ label: 'Flat A' }, { label: 'Flat B' }], other: true, status: 'open' as const, work: true as const }
    const answering = () => host.querySelector<HTMLElement>('.bot-input-area [role="status"][aria-label^="Answering"]')
    // Typed into the message box and sent with Enter, as the owner does.
    const sendTyped = async (words: string) => {
      const box = host.querySelector<HTMLTextAreaElement>('.bot-input-area textarea.composer-input')!
      await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, words); box.dispatchEvent(new Event('input', { bubbles: true })) })
      await act(async () => { box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
      await settle()
    }
    await open([message(2, { id: 'w1', text: 'Which flat?', activationId: 'work-1', question: flat })])
    expect(answering()?.getAttribute('aria-label')).toBe('Answering: Which flat?')
    await sendTyped('The one near the park')
    expect(fake.client.send).toHaveBeenLastCalledWith('flats', 'The one near the park', expect.any(String), [], 'w1')
    fake.chats.flats = [message(2, { id: 'w1', text: 'Which flat?', activationId: 'work-1', question: flat }), message(3, { id: 'w3', text: 'Which flat, again?', activationId: 'work-3', question: { ...flat, questionId: 'q_again' } })]
    await act(async () => useBotsStore.getState().loadChat('flats'))
    await settle()
    // Two things wait: no "Answering", and the words are a chat message.
    expect(answering()).toBeNull()
    await sendTyped('Hello')
    expect(fake.client.send).toHaveBeenLastCalledWith('flats', 'Hello', expect.any(String), [], undefined)
    // The second is answered on another device: the first is all that waits again.
    fake.chats.flats = [message(2, { id: 'w1', text: 'Which flat?', activationId: 'work-1', question: flat }), message(3, { id: 'w3', text: 'Which flat, again?', activationId: 'work-3', question: { ...flat, questionId: 'q_again', status: 'answered' } })]
    await act(async () => useBotsStore.getState().loadChat('flats'))
    await settle()
    expect(answering()).not.toBeNull()
    // × writes to the chat instead.
    await click(button('Write to the chat instead'))
    expect(answering()).toBeNull()
    await sendTyped('Something else')
    expect(fake.client.send).toHaveBeenLastCalledWith('flats', 'Something else', expect.any(String), [], undefined)
    // A chat question never takes typed words this way: the chat reads them.
    fake.chats.flats = [message(2, { id: 'w1', text: 'Which flat?', activationId: 'work-1', question: { ...flat, status: 'answered' } }), message(4, { id: 'c1', text: 'Which flat?', question: { ...flat, questionId: 'q_chat', work: undefined } })]
    await act(async () => useBotsStore.getState().loadChat('flats'))
    await settle()
    expect(answering()).toBeNull()
  })

  // The slot shows what the service says waits, not what the loaded page holds: a permission ask 50 messages back still
  // shows, first, and the job's question is then not all that waits, so typed words stay a chat message.
  it('an open item older than the loaded page still shows in the slot, oldest first, and keeps "Answering" off', async () => {
    const flat = { questionId: 'q_flat', words: 'Which flat?', choices: [{ label: 'Flat A' }, { label: 'Flat B' }], other: true, status: 'open' as const, work: true as const }
    const ask = { askId: 'k1', title: 'use the browser', note: 'Its own browser.', status: 'open' as const }
    const rows = [
      message(1, { id: 'ask', text: 'Wants to use the browser', at: '2026-12-01T09:00:00.000Z', ask }),
      ...Array.from({ length: 49 }, (_, index) => message(index + 2, { at: '2026-12-01T09:30:00.000Z' })),
      message(51, { id: 'w1', text: 'Which flat?', at: '2026-12-01T10:00:00.000Z', activationId: 'work-1', question: flat })
    ]
    await open(rows)
    const slot = () => host.querySelector<HTMLElement>('section[aria-label="Needs you"]')!
    const answering = () => host.querySelector<HTMLElement>('.bot-input-area [role="status"][aria-label^="Answering"]')
    // The newest page is loaded; the ask is not in it.
    expect(transcript().querySelector('[data-message-id="ask"]')).toBeNull()
    expect(transcript().querySelector('[data-message-id="w1"]')).not.toBeNull()
    expect(slot().textContent).toContain('use the browser')
    expect(slot().textContent).not.toContain('Which flat?')
    expect(slot().textContent).toContain('1 more waiting for you')
    expect(answering()).toBeNull()
    // Once the ask is settled, the job's question is all that waits.
    fake.chats.flats = [{ ...rows[0]!, ask: { ...ask, status: 'allowed' as const } }, ...rows.slice(1)]
    await act(async () => useBotsStore.getState().loadChat('flats'))
    await settle()
    expect(slot().textContent).toContain('Which flat?')
    expect(answering()?.getAttribute('aria-label')).toBe('Answering: Which flat?')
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
