// @vitest-environment jsdom
/**
 * "While you were away" in a bot's chat (docs/plans/bot-one-person.md, "The bot notices you"; rule 9 of #3620): the
 * bot's updates the owner had not read when they came back show in one view, one line each, opening into the message.
 * Display only: the messages stay as they are.
 *
 * Inputs to the grouping (`awayGroup`): an update in the span, one outside it, one before it; what never groups (a
 * reply to the owner, a question or other needs-you item, what a schedule brought, an error); fewer than two updates;
 * something that never groups between updates (the view stays one).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import { awayGroup, type BotChatRow } from '../../src/renderer/components/bots/botChatShape'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/chats/ChatResourcesPanel', () => ({ ChatResourcesPanel: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTranscript', () => ({ NetworkTranscript: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkChatActions', () => ({ NetworkChatActions: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTaskPicker', () => ({ NetworkTaskPicker: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const update = (seq: number, over: Partial<BotChatMessage> = {}): BotChatMessage => message(seq, { kind: 'run_report', text: `Update ${seq}: done.\n\nMore about it.`, ...over })
const owner = (seq: number): BotChatMessage => message(seq, { author: 'owner', text: `Owner ${seq}` })
const question = { questionId: 'q_1', choices: [{ label: 'Yes' }], other: true, status: 'open' as const }
const rowsOf = (messages: BotChatMessage[]): BotChatRow[] => messages.map((one) => ({ kind: 'message', message: one }))
/** The ids of the grouped rows, in the order drawn, and the ids of all rows. */
function grouped(messages: BotChatMessage[], away: { from: number; to: number } | undefined) {
  const { rows, group } = awayGroup(rowsOf(messages), away)
  const ids = rows.map((row) => (row.kind === 'message' ? row.message.id : row.id))
  return { inView: group ? ids.slice(group.start, group.end) : [], order: ids }
}

describe('what groups into "While you were away"', () => {
  it.each<[string, BotChatMessage[], { from: number; to: number } | undefined, string[]]>([
    ['nothing came while away', [owner(1), update(2), update(3)], undefined, []],
    ['updates in the span group', [owner(1), update(2), update(3), update(4)], { from: 2, to: 4 }, ['m2', 'm3', 'm4']],
    ['one before the span stays out', [update(1), update(2), update(3)], { from: 2, to: 3 }, ['m2', 'm3']],
    ['one alone is not a view', [owner(1), update(2)], { from: 2, to: 2 }, []],
    ['a question needs the owner: never grouped', [update(2), update(3, { question }), update(4)], { from: 2, to: 4 }, ['m2', 'm4']],
    ['an open held action needs the owner: never grouped', [update(2), update(3, { action: { actionId: 'a', status: 'open' } as BotChatMessage['action'] }), update(4)], { from: 2, to: 4 }, ['m2', 'm4']],
    ['what a schedule brought: never grouped', [update(2), update(3, { scheduled: true }), update(4)], { from: 2, to: 4 }, ['m2', 'm4']],
    ['an error: never grouped', [update(2), update(3, { kind: 'error', error: { code: 'x', text: 'Stuck.' } as BotChatMessage['error'] }), update(4)], { from: 2, to: 4 }, ['m2', 'm4']],
    ['the owner\'s own message: never grouped', [update(2), owner(3), update(4)], { from: 2, to: 4 }, ['m2', 'm4']],
    ['the bot\'s reply to the owner: never grouped', [update(2), message(3, { text: 'Hi! What should I call you?' }), update(4)], { from: 2, to: 4 }, ['m2', 'm4']]
  ])('%s', (_name, messages, away, inView) => {
    expect(grouped(messages, away).inView).toEqual(inView)
  })

  it('something between updates that never groups comes after the one view, and every row stays', () => {
    const { inView, order } = grouped([owner(1), update(2), update(3, { scheduled: true }), update(4)], { from: 2, to: 4 })
    expect(inView).toEqual(['m2', 'm4'])
    expect(order).toEqual(['m1', 'm2', 'm4', 'm3'])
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

// The owner comes back to a chat with three reports, a schedule's digest and a question they had not read: the reports
// show as one view of opening lines, still there once the chat is marked read; the digest and the question show as they
// are. A report opens into its whole message.
it('back to a chat, its unread reports show in one view, each opening into its message', async () => {
  const flats = summary('flats', { name: 'Flat finder', unread: 5 })
  fake.bots = [flats]
  fake.chats.flats = [
    owner(1),
    update(2, { text: 'Prices: the V15 is cheapest at Argos.\n\nIt is £399 there.' }),
    update(3, { text: 'Trains: the 08:12 gets you there by 10.' }),
    update(4, { text: 'Morning digest: 3 new listings.', scheduled: true }),
    update(5, { text: 'Hotels: two near the station.' }),
    message(6, { text: 'Which hotel?', question })
  ]
  await act(async () => useChatsStore.getState().activate('p1'))
  await act(async () => root.render(createElement(ChatWorkspace)))
  await act(async () => useChatsStore.getState().openBot(flats.id))
  await settle()
  const transcript = host.querySelector<HTMLElement>('.chat-transcript')!
  expect(fake.calls).toContainEqual(['markRead', 'flats', 6])
  expect(transcript.querySelectorAll('.bot-away-line')).toHaveLength(1)
  const lines = [...transcript.querySelectorAll<HTMLButtonElement>('.bot-away-item button')]
  expect(lines.map((line) => line.textContent)).toEqual(['Prices: the V15 is cheapest at Argos.', 'Trains: the 08:12 gets you there by 10.', 'Hotels: two near the station.'])
  // Only their lines show until one is opened; the digest shows whole, as its own message.
  expect(transcript.textContent).not.toContain('It is £399 there.')
  expect(transcript.querySelector('[data-message-id="m4"]')?.textContent).toContain('Morning digest: 3 new listings.')
  await act(async () => lines[0]!.click())
  expect(lines[0]!.getAttribute('aria-expanded')).toBe('true')
  expect(transcript.querySelector('[data-message-id="m2"]')?.textContent).toContain('It is £399 there.')
})
