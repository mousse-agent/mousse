// @vitest-environment jsdom
/**
 * An owner's answer a bot relayed (docs/plans/owner-answer-relay.md), as the thread's chat and the bot's chat show it: the
 * thread's answered-question row with the exact words, who gave them and where, an Open in chat link to that message,
 * and "Forgotten" once the owner forgot it; and the bot's bubble naming the thread its question is from.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '../../src/shared/types'
import type { BotChatQuestion } from '../../src/shared/bots/personal/chat'
import { ownerRelayLine, parseBotMessageLink, botMessageLink } from '../../src/shared/ownerRelay'
import { mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { BotQuestionReplies } from '../../src/renderer/components/bots/BotQuestionReplies'
import { openBotMessage, takeBotMessage } from '../../src/renderer/lib/botMessageLink'
import { useChatsStore } from '../../src/renderer/stores/chatsStore'
import { classifyLink, routeLink } from '../../src/renderer/utils/chatLinks'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement

beforeEach(() => {
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const WORDS = 'Use the\n\n  staging\tdb,   not prod.'
const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 12, 0, n)).toISOString()
const relayRow = (relay: Partial<NonNullable<ChatMessage['ownerRelay']>> = {}): ChatMessage => ({
  id: 'relay-1',
  role: 'system',
  content: ownerRelayLine('alpha'),
  timestamp: at(2),
  ownerRelay: { kind: 'typed', botId: 'b1', botName: 'alpha', messageId: 'bm_1', prompt: 'Which database?', text: WORDS, ...relay }
})
const transcript = (row: ChatMessage): ChatMessage[] => [
  { id: 'u1', role: 'user', content: 'Fix the login page', timestamp: at(0), turnId: 'run-1' },
  { id: 'a1', role: 'assistant', content: 'Asking which database.', timestamp: at(1) },
  row
]
const render = (messages: ChatMessage[]) =>
  act(() => root.render(createElement(MessageList, { messages: mousseToUIMessages(messages), status: 'ready' })))
const opened = () => {
  const row = host.querySelector<HTMLElement>('.an-answered-questions')!
  act(() => row.querySelector<HTMLElement>('button, [role="button"]')!.click())
  return host.querySelector<HTMLElement>('.an-answered-questions')!
}

describe('a relayed owner answer in the thread', () => {
  it('shows the question and the exact words, says the user gave them in their bot chat, and opens that message', async () => {
    const openBot = vi.fn(async (botId: string) => { useChatsStore.setState({ activeBotId: botId }) })
    useChatsStore.setState({ openBot })
    render(transcript(relayRow()))
    // Not a message from the user, and not Mousse's line.
    expect(host.querySelectorAll('.chat-user-bubble')).toHaveLength(1)
    const row = opened()
    expect(row.textContent).toContain('Which database?')
    expect(row.textContent).toContain(`“${WORDS}”`)
    expect(row.textContent).toContain('Answered by you in your chat with alpha')
    const link = [...row.querySelectorAll('button')].find((button) => button.textContent === 'Open in chat')!
    await act(async () => link.click())
    expect(openBot).toHaveBeenCalledWith('b1')
    expect(takeBotMessage('b1')).toBe('bm_1')
  })

  it('shows a tapped option as the option, and once forgotten no words at all', () => {
    render(transcript(relayRow({ kind: 'option', text: undefined, option: { id: 'pg', label: 'Postgres' } })))
    expect(opened().textContent).toContain('Postgres')
    act(() => root.render(createElement('div')))
    render(transcript(relayRow({ text: undefined, forgotten: true })))
    const row = opened()
    expect(row.textContent).toContain('Forgotten')
    expect(row.textContent).not.toContain('staging')
    // Nothing left to open or read aloud.
    expect([...row.querySelectorAll('button')].map((button) => button.textContent)).not.toContain('Open in chat')
    expect(row.textContent).toContain('Answered by you in your chat with alpha')
  })

  it('links to the exact message of the bot chat, also where the asking agent cites the link in its reply', async () => {
    expect(parseBotMessageLink(botMessageLink('b1', 'bm_1'))).toEqual({ botId: 'b1', messageId: 'bm_1' })
    expect(parseBotMessageLink('mousse://bot/b1')).toBeNull()
    expect(classifyLink(botMessageLink('b1', 'bm_1'))).toEqual({ kind: 'bot', botId: 'b1', messageId: 'bm_1' })
    expect(classifyLink('mousse://bot/b1')).toEqual({ kind: 'bot', botId: 'b1' })
    const openBot = vi.fn(async (botId: string) => { useChatsStore.setState({ activeBotId: botId }) })
    useChatsStore.setState({ openBot })
    expect(routeLink(botMessageLink('b1', 'bm_2'))).toBe(true)
    await act(async () => {})
    expect(openBot).toHaveBeenCalledWith('b1')
    expect(takeBotMessage('b1')).toBe('bm_2')
  })

  // The message waits only for the open that asked for it, once that chat is shown.
  it('leaves no message waiting when the person keeps the chat they are on, or a later open overtakes it', async () => {
    useChatsStore.setState({ activeBotId: 'b9', openBot: vi.fn(async () => undefined) })
    await act(async () => { await openBotMessage('b1', 'bm_3') })
    expect(takeBotMessage('b1')).toBeUndefined()
    let accept!: () => void
    useChatsStore.setState({ openBot: vi.fn((botId: string) => new Promise<void>((done) => { accept = () => { useChatsStore.setState({ activeBotId: botId }); done() } })) })
    const first = openBotMessage('b1', 'bm_4')
    const earlier = accept
    const second = openBotMessage('b2', 'bm_5')
    await act(async () => { earlier(); await first })
    expect(takeBotMessage('b1')).toBeUndefined()
    await act(async () => { accept(); await second })
    expect(takeBotMessage('b2')).toBe('bm_5')
  })
})

describe('a thread question in the bot chat', () => {
  const question = (extra: Partial<BotChatQuestion> = {}): BotChatQuestion => ({ questionId: 'q1', choices: [{ label: 'Postgres' }], other: true, status: 'open', thread: { threadId: 't1', title: 'Fix login' }, ...extra })
  it('offers the thread’s choices and a way to reply in words', () => {
    act(() => root.render(createElement(BotQuestionReplies, { question: question(), onAnswer: async () => true, onOther: () => undefined })))
    expect([...host.querySelectorAll('button')].map((button) => button.textContent)).toEqual(['Postgres', 'Other…'])
    act(() => root.render(createElement(BotQuestionReplies, { question: question({ choices: [] }), onAnswer: async () => true, onOther: () => undefined })))
    expect([...host.querySelectorAll('button')].map((button) => button.textContent)).toEqual(['Reply…'])
  })

  it('lists options that can\'t be buttons as the thread wrote them: plain text, spacing and line breaks kept, no Markdown', () => {
    const labels = ['run  tests', 'run tests', 'run\ntests', '**all** of `them` [here](mousse://x)']
    act(() => root.render(createElement(BotQuestionReplies, { question: question({ choices: [], thread: { threadId: 't1', title: 'Fix login', options: labels } }), onAnswer: async () => true, onOther: () => undefined })))
    const items = [...host.querySelectorAll<HTMLElement>('.bot-question-options li')]
    expect(items.map((item) => item.textContent)).toEqual(labels)
    expect(items.every((item) => item.style.whiteSpace === 'pre-wrap')).toBe(true)
    // Markdown punctuation stays text: nothing is drawn bold, as code, or as a link.
    expect(host.querySelector('.bot-question-options strong, .bot-question-options code, .bot-question-options a')).toBeNull()
    expect([...host.querySelectorAll('button')].map((button) => button.textContent)).toEqual(['Reply…'])
  })
})
