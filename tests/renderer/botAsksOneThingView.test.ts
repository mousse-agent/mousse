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
import { nextAloud, quietLine } from '../../src/renderer/components/bots/botChatShape'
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

it('a voice chat says what is asked during it one at a time, the next once the last is answered', () => {
  const [old, first, second] = [waits(1, 'Old?', 'Yes'), waits(2, 'First?', 'Yes'), waits(3, 'Second?', 'Yes')]
  const before = new Set([old!.id])
  expect(nextAloud({ before }, [old!])).toBeUndefined()
  expect(nextAloud({ before }, [old!, first!, second!])).toBe('m2')
  const { waiting: _waiting, ...said } = first!
  expect(nextAloud({ before, said: 'm2' }, [old!, second!, { ...said, seq: 9 }])).toBeUndefined()
  expect(nextAloud({ before, said: 'm2' }, [old!, second!])).toBe('m3')
  // The computer could not be reached for it: it is said once it can, not skipped with all after it.
  expect(nextAloud({ before, said: 'm2' }, [old!, first!, second!])).toBe('m2')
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

it('a picked row that could not come says so, and trying again clears that', async () => {
  await openChat([owner(1), waits(3, 'Is the tile right?', 'Looks good'), waits(4, 'Keep the old name?', 'Keep it')])
  vi.mocked(fake.client.bringUp).mockRejectedValueOnce(new Error('No answer'))
  await act(async () => { await useBotsStore.getState().bringUp('pip', 'm3') })
  expect(useBotsStore.getState().error).toBe('No answer')
  await act(async () => { await useBotsStore.getState().bringUp('pip', 'm3') })
  expect(useBotsStore.getState().error).toBeNull()
})

it('answers picked for a card and not sent yet are there again after another thing was looked at', async () => {
  const card = aside(4, { aside: undefined, question: { questionId: 'q_card', choices: [], other: false, status: 'open', thread: { threadId: 't1', title: 'Pictures', card: [{ choices: ['Initials', 'Shapes'] }, { choices: ['Yes', 'No'] }] } } })
  await openChat([owner(1), waits(3, 'Is the tile right?', 'Looks good'), card])
  const pick = (label: string) => [...slot().querySelectorAll<HTMLButtonElement>('.bot-card-replies button')].find((one) => one.textContent === label)
  if (!pick('Shapes')) { await act(async () => more()!.click()); await act(async () => rows()[0]!.querySelector<HTMLButtonElement>('.bot-needs-you-row')!.click()) }
  await act(async () => pick('Shapes')!.click())
  for (let turn = 0; turn < 2; turn++) {
    await act(async () => more()!.click())
    await act(async () => rows()[0]!.querySelector<HTMLButtonElement>('.bot-needs-you-row')!.click())
    await settle()
    if (!turn) expect(pick('Shapes')).toBeUndefined()
  }
  expect(pick('Shapes')!.getAttribute('aria-pressed')).toBe('true')
})

it('words typed under a question and not sent yet are there again after another thing, and another chat, was looked at', async () => {
  await openChat([owner(1), waits(3, 'Is the tile right?', 'Looks good'), waits(4, 'Keep the old name?', 'Keep it')])
  const field = () => slot().querySelector<HTMLTextAreaElement>('.bot-answer textarea')!
  const other = async () => {
    await act(async () => more()!.click())
    await act(async () => rows()[0]!.querySelector<HTMLButtonElement>('.bot-needs-you-row')!.click())
    await settle()
  }
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field(), 'Only for'); field().dispatchEvent(new Event('input', { bubbles: true })) })
  await other()
  expect(field().value).toBe('')
  await other()
  expect(field().value).toBe('Only for')
  await act(async () => root.render(null))
  await act(async () => root.render(createElement(ChatWorkspace)))
  await act(async () => useChatsStore.getState().openBot('pip'))
  await settle()
  if (slot().querySelector('.bot-needs-you-words')?.textContent !== 'Keep the old name?') await other()
  expect(field().value).toBe('Only for')
})

it('a row\'s own button answers it from the list, which stays open for the next', async () => {
  await openChat([owner(1), waits(3, 'Is the tile right?', 'Looks good'), waits(4, 'Keep the old name?', 'Keep it'), waits(5, 'Ship it?', 'Ship')])
  await act(async () => more()!.click())
  await act(async () => rows()[0]!.querySelector<HTMLButtonElement>('.bot-needs-you-quick')!.click())
  await settle()
  expect(fake.calls).toContainEqual(['answerQuestion', 'pip', 'q_4', { choice: 'Keep it' }])
  expect(rows().map((row) => row.textContent)).toEqual(['Is the tile right?Looks good'])
})

describe('what comes while a call to the bot is on its way', () => {
  const chat = () => useBotsStore.getState().chats.pip!
  const open = () => chat().open.map((one) => one.id)
  /** Holds the next answer of `call` back: what it answers is settled now, and comes when let go. */
  function hold(call: 'messages' | 'bringUp') {
    const answers = vi.mocked(fake.client[call] as (...args: unknown[]) => Promise<unknown>)
    const real = answers.getMockImplementation()!
    let go!: () => void
    const gate = new Promise<void>((resolve) => { go = resolve })
    answers.mockImplementationOnce(async (...args) => { const answer = structuredClone(await real(...args)); await gate; return answer })
    return () => act(async () => { go(); await settle() })
  }
  const asked = (seq: number, words: string, over: Partial<BotChatMessage> = {}): BotChatMessage => {
    const { waiting: _waiting, ...rest } = waits(seq, words, 'Yes')
    return { ...rest, ...over }
  }
  const answered = (one: BotChatMessage): BotChatMessage => ({ ...one, question: { ...one.question!, status: 'answered', answer: 'Yes' } })

  it('an answered question does not come back with the late answer that brought it up', async () => {
    const release = hold('bringUp')
    await openChat([owner(1), waits(3, 'Ship it?', 'Yes')])
    const up = asked(3, 'Ship it?', { seq: 2001 })
    await act(async () => { fake.emit.message('pip', up); fake.emit.message('pip', answered(up)) })
    await release()
    expect(open()).toEqual([])
    expect(chat().messages.find((one) => one.id === 'm3')?.question?.status).toBe('answered')
  })

  it('a chat read again keeps the question that came meanwhile, and what became of one it holds', async () => {
    await openChat([owner(1), asked(2, 'Ship it?')])
    const release = hold('messages')
    let read!: Promise<void>
    await act(async () => { read = useBotsStore.getState().loadChat('pip'); await settle() })
    await act(async () => { fake.emit.message('pip', waits(2001, 'Keep the old name?', 'Yes')); fake.emit.message('pip', answered(asked(2, 'Ship it?'))) })
    await release()
    await read
    expect(open()).toEqual(['m2001'])
    expect(chat().messages.map((one) => [one.id, one.question?.status])).toEqual([['m1', undefined], ['m2', 'answered']])
  })

  it('an old question let go does not hide the messages between it and what is loaded', async () => {
    const all = [...Array.from({ length: 70 }, (_, index) => (index === 2 ? waits(3, 'Ship it?', 'Yes') : message(index + 1)))]
    vi.mocked(fake.client.bringUp).mockResolvedValue(undefined)
    await openChat(all)
    const oldest = chat().messages[0]!.seq
    expect(oldest).toBeGreaterThan(4)
    const dropped = answered(asked(3, 'Ship it?'))
    fake.chats.pip = all.map((one) => (one.seq === 3 ? dropped : one))
    await act(async () => { fake.emit.message('pip', dropped) })
    expect(open()).toEqual([])
    expect(chat().messages[0]!.seq).toBe(oldest)
    await act(async () => { await useBotsStore.getState().loadOlder('pip') })
    expect(chat().messages.map((one) => one.seq)).toEqual(all.map((one) => one.seq))
  })

  it('an old question let go while its page is read is in the chat, as it is now', async () => {
    const all = [...Array.from({ length: 70 }, (_, index) => (index === 2 ? waits(3, 'Ship it?', 'Yes') : message(index + 1)))]
    vi.mocked(fake.client.bringUp).mockResolvedValue(undefined)
    await openChat(all)
    const release = hold('messages')
    let read!: Promise<unknown>
    await act(async () => { read = useBotsStore.getState().loadOlder('pip'); await settle() })
    await act(async () => { fake.emit.message('pip', answered(asked(3, 'Ship it?'))) })
    await release()
    await read
    expect(open()).toEqual([])
    expect(chat().messages.map((one) => one.seq)).toEqual(all.map((one) => one.seq))
    expect(chat().messages[2]!.question?.status).toBe('answered')
  })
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
