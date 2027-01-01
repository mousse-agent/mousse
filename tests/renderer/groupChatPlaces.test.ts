// @vitest-environment jsdom
/**
 * Where messages sit in a Group channel: runs of one sender, day lines and times, as in a bot chat. A wrong one says that
 * a person wrote something they did not, or on a day they did not. Inputs: the sender (a person, a bot, both under one
 * ID), the time (the same minute, each side of ten minutes, each side of midnight), rows that are not
 * shown, what stands under a message (replies, an answer that was chosen), and a message on its way, refused, or confirmed.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fakeBots, installPreload } from './fakeBotsClient'
import { groupQuestionText } from '../../src/shared/groupQuestions'
import { atlas } from '../fixtures/groups/atlas'
import { atlasChat, type SampleMessage } from '../fixtures/groups/chat'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', () => ({ MarkdownPreview: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
const { GroupConversation } = await import('../../src/renderer/components/groups/GroupConversation')
const { placeMessages } = await import('../../src/renderer/components/bots/messageGroups')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useProfileGroups } = await import('../../src/renderer/stores/profileGroups')
const { setBotsClient } = await import('../../src/renderer/stores/botsStore')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement
let root: Root
let profile = 0

function Window({ id }: { id: string }) {
  useProfileGroups(id, true)
  const view = useGroupsStore((s) => s.view)
  const chat = useGroupsStore((s) => s.chat)
  return view && chat ? createElement(GroupConversation, { chat, view }) : null
}
type Row = Partial<SampleMessage> & { text: string }
/** Opens #design with these messages. Jo is the reader. */
async function open(rows: Row[]) {
  const api = atlas()
  const chat = atlasChat(api, {
    messages: rows.map((row, i) => ({ memberId: 'sam', ...row, messageId: 'm' + (i + 1) }))
  })
  api.group.bots = [{ botId: 'sam', name: 'Helper', ownerMemberId: 'jo', online: true }]
  const bots = fakeBots()
  installPreload(bots, { platformRequest: { request: chat.request }, chats: chat.chats })
  setBotsClient(bots.client)
  await act(async () => {
    const id = `places-${++profile}`
    useChatsStore.getState().activate(id)
    root.render(createElement(Window, { id }))
  })
  await act(() => vi.waitFor(() => expect(useGroupsStore.getState().groups.length).toBeGreaterThan(0)))
  await act(() => useGroupsStore.getState().open('atlas', 'design'))
  await act(() => vi.waitFor(() => expect(shown()).not.toEqual([])))
  return chat
}
/** The day lines and messages on screen; `>` opens a run, `@` has a time, `…` is on its way. */
const shown = () =>
  [...host.querySelectorAll<HTMLElement>('.group-transcript > [role="separator"], .group-transcript > article')].map((row) =>
    row.matches('article')
      ? (row.classList.contains('is-group-start') ? '>' : '') +
        row.querySelector('.group-message-text')!.textContent +
        (row.querySelector('time')?.textContent ? '@' : '') +
        (row.querySelector('[aria-label="Sending"]') ? '…' : '')
      : `[${row.textContent}]`
  )
const send = (text: string) =>
  act(async () => {
    const { chat, view } = useGroupsStore.getState()
    chat!.send(view!, text)
  })
const at = (hour: number, minute = 0, second = 0, daysAgo = 0) => {
  const date = new Date()
  date.setDate(date.getDate() - daysAgo)
  date.setHours(hour, minute, second, 0)
  return date.getTime()
}

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useGroupsStore.getState().activate(null)
  setBotsClient(null)
})

it.each<[string, Row[], string[]]>([
  ['keeps messages in runs by sender', [{ text: 'a' }, { text: 'b' }, { text: 'c', memberId: 'lee' }, { text: 'd', memberId: 'jo' }, { text: 'e', memberId: 'jo' }], ['[Today]', '>a@', 'b@', '>c@', '>d@', 'e@']],
  ['never joins a person and a bot under one ID', [{ text: 'a' }, { text: 'b', botId: 'sam' }, { text: 'c' }], ['[Today]', '>a@', '>b@', '>c@']],
  ['parts one sender at midnight, a minute apart', [{ text: 'a', created: at(23, 59, 30, 1) }, { text: 'b', created: at(0, 0, 30) }], ['[Yesterday]', '>a@', '[Today]', '>b@']],
  ['gives each message of a run its own time', [{ text: 'a', created: at(0, 5) }, { text: 'b', created: at(0, 5, 59) }, { text: 'c', created: at(0, 6) }], ['[Today]', '>a@', 'b@', 'c@']],
  ['opens a new run after more than ten minutes', [{ text: 'a', created: at(0, 5) }, { text: 'b', created: at(0, 15) }, { text: 'c', created: at(0, 25, 1) }], ['[Today]', '>a@', 'b@', '>c@']],
  [
    'places only what shows',
    [
      { text: 'a', created: at(0, 5, 0, 1) },
      // Hidden, by another person on another day: neither parts the run nor brings a day line.
      { text: `[mousse:transfer:offer:v1] ${JSON.stringify({ transferId: 'a'.repeat(32), successorId: 'b'.repeat(32), revision: '1', expires: 1 })}`, memberId: 'lee', created: at(0, 5) },
      { text: 'b', created: at(0, 5, 0, 1) }
    ],
    ['[Yesterday]', '>a@', 'b@']
  ],
  [
    'joins what a question’s hidden answer line stood between',
    [
      { text: groupQuestionText({ question: 'Which?', choices: [{ label: 'One' }], other: false }, 'ask'), botId: 'sam' },
      { text: '> Which?\n\nAnswered by Jo: One', botId: 'sam' },
      { text: 'b', botId: 'sam' }
    ],
    ['[Today]', '>ask@', 'b@']
  ],
  ['says who wrote it again after a message with replies', [{ text: 'a' }, { text: 'b' }, { text: 'reply', memberId: 'lee', parentId: 'm2' }, { text: 'c' }, { text: 'd' }], ['[Today]', '>a@', 'b@', '>c@', 'd@']],
  [
    'says who wrote it again after a message with a chosen answer',
    [
      { text: 'a' },
      { text: 'b', answer: { version: '1', by: 'sam', at: 1, replyId: 'm5', replyVersion: '0' } } as Row,
      { text: 'c' },
      { text: 'd' },
      { text: 'answer', botId: 'sam', question: { messageId: 'm2', version: '0' } } as Row
    ],
    ['[Today]', '>a@', 'b@', '>c@', 'd@', '>answer@']
  ]
])('%s', async (_, rows, expected) => {
  await open(rows)
  expect(shown()).toEqual(expected)
})

it('gives a message on its way the time it was written and a clock, and keeps its row once the server has it', async () => {
  const chat = await open([{ text: 'a', memberId: 'jo', created: at(12, 0, 0, 1) }])
  chat.sending = 'waits'
  await send('b')
  expect(shown()).toEqual(['[Yesterday]', '>a@', '[Today]', '>b@…'])
  const row = host.querySelector('article:last-of-type')
  await act(async () => chat.release())
  await act(() => vi.waitFor(() => expect(shown()).toEqual(['[Yesterday]', '>a@', '[Today]', '>b@'])))
  expect(host.querySelector('article:last-of-type')).toBe(row)
})

it('slides in what comes while the channel is open, once, and nothing it opened with', async () => {
  const moved: (string | null)[] = []
  Element.prototype.animate = function (this: Element) {
    moved.push(this.querySelector('.group-message-text')!.textContent)
  } as never
  try {
    const chat = await open([{ text: 'a' }, { text: 'b' }])
    expect(moved).toEqual([])
    chat.sending = 'waits'
    await send('c')
    expect(moved).toEqual(['c'])
    await act(async () => chat.release())
    await act(() => vi.waitFor(() => expect(host.querySelector('[aria-label="Sending"]')).toBeNull()))
    expect(moved).toEqual(['c'])
  } finally {
    delete (Element.prototype as Partial<Element>).animate
  }
})

it('says that a refused message was not sent', async () => {
  const chat = await open([{ text: 'a', created: at(0, 5) }])
  chat.sending = 'fails'
  await send('b')
  await act(() => vi.waitFor(() => expect(host.querySelector('.bot-not-sent')).not.toBeNull()))
  expect(shown()).toEqual(['[Today]', '>a@', '>b@'])
})

it('counts a gap over messages without times, as those of a private conversation, from the last one known', () => {
  const time = (minute: number) => new Date(at(0, minute)).toISOString()
  const placed = (...times: (string | undefined)[]) => placeMessages(times.map((time) => ({ author: 'a', at: time })))
  const starts = (...times: (string | undefined)[]) => placed(...times).map((p) => p.starts)
  expect(placed(undefined, undefined).map((p) => [p.starts, p.day])).toEqual([[true, undefined], [false, undefined]])
  expect(starts(time(5), undefined, time(15))).toEqual([true, false, false])
  expect(starts(time(5), undefined, time(16))).toEqual([true, false, true])
  // A bot chat's row whose time cannot be read stands alone, as before.
  expect(starts(time(5), 'soon', time(5))).toEqual([true, true, true])
})
