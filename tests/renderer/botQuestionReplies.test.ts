// @vitest-environment jsdom
/**
 * A bot's question in its chat (#1123), in the chat the owner uses: the question's bubble with its answers as quick
 * replies under it and "Other…", a tap that answers it and leaves a quiet line, "Other…" that replies to it from the
 * composer, buttons that stay (quieter) once the owner moved on, and the text alone from a service that has no
 * questions or whose answers can't be sent here.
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
const answers = (scope: ParentNode = transcript()) => [...scope.querySelectorAll('.bot-question-replies button')].map((element) => element.textContent)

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

  it('a service that lacks the method: the buttons go, and the question shows its answers as text to reply to', async () => {
    await open([bubble()])
    fake.client.answerQuestion = vi.fn(async () => { throw Object.assign(new Error('Method not found'), { code: 'method_not_found' }) })
    await click(button('Flat A'))
    await settle()
    expect(answers()).toEqual([])
    expect(transcript().querySelector('[data-message-id="qb"] .bot-bubble')?.textContent).toContain(PLAIN)
    expect(host.querySelector('.bot-input-area .composer-notice[data-tone="error"]')).toBeNull()
  })
})
