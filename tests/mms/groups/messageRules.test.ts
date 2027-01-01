import { expect, it } from 'vitest'
import { validInput, validReply, watchEvent } from '../../../src/mms/groups/validation'
import type { GroupMessage } from '../../../src/shared/groupMessages'
import { wireEvent, wireMessage, wirePage } from '../../fixtures/groups/messages'

const id = (n: number) => n.toString(16).padStart(32, '0')
const channel = { groupId: 'a'.repeat(32), channelId: 'c'.repeat(32) }
const ME = 'b'.repeat(32), BOT = 'e'.repeat(32)
const said = (sequence: number, more: Partial<GroupMessage> = {}) => wireMessage({ sequence: String(sequence), ...more })
const reply = (sequence: number, more: Partial<GroupMessage> = {}) => said(sequence, { parentId: id(1), ...more })
const opened = (page: unknown) => validReply('groups.open', channel, page)

/**
 * What the Group's client may answer. A page that is taken for more than it is would leave a hole in the channel, so it
 * has to be the list that was asked for, in order, and inside its own bounds. Inputs: every detail a message can have,
 * then one that is wrong.
 */
it('takes a message with all it can have, and none with something else in it', () => {
  const chosen = reply(5, { botId: BOT })
  const full = said(6, {
    clock: '9', botId: BOT, edited: 1, mentions: [BOT], people: [ME], everyone: 'here', files: [{ index: 0, name: 'plan.pdf', type: 'application/pdf', size: '12', sha256: 'a'.repeat(64) }],
    reactions: [{ emoji: '👍🏽', memberIds: [ME] }, { emoji: '!', memberIds: [ME, BOT] }],
    replies: { count: 3, lastSequence: '8', lastAt: 1, writers: [{ memberId: ME }, { memberId: ME, botId: BOT }], following: true, unread: 2 },
    answer: { version: 'v1', state: 'chosen', by: ME, at: 1, message: chosen }, question: { messageId: id(2), changed: true }
  })
  expect(opened(wirePage(channel, [full]))).toBe(true)
  expect(opened(wirePage(channel, [said(6, { text: '', removed: { by: ME, at: 1 } })]))).toBe(true)
  expect(opened(wirePage(channel, [said(6, { answer: { version: 'v2', state: 'none' } })]))).toBe(true)
  for (const wrong of [
    { clock: undefined }, { version: '' }, { created: 'now' }, { committed: undefined }, { extra: true }, { alsoInChannel: true }, { everyone: 'all' }, { removed: { by: ME } },
    { reactions: [{ emoji: 'ok', memberIds: [ME] }] }, { reactions: [{ emoji: '👍', memberIds: [] }] }, { reactions: [{ emoji: '👍', memberIds: [ME] }, { emoji: '👍', memberIds: [BOT] }] },
    { answer: { version: 'v1', state: 'maybe' } }, { answer: { version: 'v1', state: 'chosen', message: { ...chosen, answer: { version: 'v1', state: 'none' } } } },
    { question: { messageId: id(2), changed: false } }, { replies: { count: 1 } },
    // Only a live message can lack a part.
    { partial: ['text'] }
  ])
    expect(opened({ ...wirePage(channel, [full]), messages: [{ ...full, ...wrong }] }), JSON.stringify(wrong)).toBe(false)
})

it('takes only the page that was asked for, whole and in order', () => {
  const older = { ...channel, before: '9' }, newer = { ...channel, after: '4' }, around = { ...channel, around: id(6) }, under = { ...channel, parentId: id(1) }
  const page = (messages: GroupMessage[], more = {}) => wirePage(channel, messages, { head: '20', clock: '20', ...more })
  for (const [name, method, input, answer, valid] of [
    ['older ones', 'groups.history', older, page([said(5), said(8)], { from: '5', to: '8', older: true }), true],
    ['one that is not older', 'groups.history', older, page([said(9)]), false],
    ['none of the older ones, and that there are some', 'groups.history', older, page([], { from: '8', to: '8', older: true }), true],
    ['the same page for ever', 'groups.history', older, page([], { from: '9', to: '9', older: true }), false],
    ['newer ones', 'groups.history', newer, page([said(5), said(8)], { from: '5' }), true],
    ['one that is not newer', 'groups.history', newer, page([said(4)]), false],
    ['some around a message', 'groups.history', around, page([said(5), said(6)]), true],
    ['some around another one', 'groups.history', around, page([said(5)]), false],
    ['replies a link leads into', 'groups.history', around, page([reply(6)], { parentId: id(1), parent: said(1) }), true],
    ['nothing', 'groups.open', channel, page([]), true],
    ['the messages with unread replies', 'groups.open', channel, page([said(5)], { repliesTo: [id(5), id(1)] }), true],
    ['more of them than there can be', 'groups.open', channel, page([said(5)], { repliesTo: Array.from({ length: 9 }, (_, n) => id(n)) }), false],
    ['a reply that stands in the channel too', 'groups.open', channel, page([reply(5, { alsoInChannel: true })], { parents: [{ messageId: id(1), expired: true }] }), true],
    ['a reply that does not', 'groups.open', channel, page([reply(5)]), false],
    ['replies nobody asked for', 'groups.open', channel, page([reply(5)], { parentId: id(1), parent: said(1) }), false],
    ['replies', 'groups.open', under, page([reply(5)], { parentId: id(1), parent: said(1) }), true],
    ['replies of another message', 'groups.open', under, page([], { parentId: id(2), parent: said(2) }), false],
    ['another parent', 'groups.open', under, page([reply(5)], { parentId: id(1), parent: said(2) }), false],
    ['out of order', 'groups.open', channel, page([said(6), said(5)]), false],
    ['one twice', 'groups.open', channel, page([said(6), said(7, { messageId: id(6) })]), false],
    ['outside its bounds', 'groups.open', channel, page([said(5)], { from: '6' }), false],
    ['one that expired', 'groups.open', channel, page([said(5)], { floor: '5' }), false],
    ['one after them', 'groups.open', channel, page([said(6)], { floor: '5' }), true],
    ['more removed than there is', 'groups.open', channel, page([], { floor: '21' }), false],
    ['one changed after the page', 'groups.open', channel, page([said(5, { clock: '21' })]), false],
    ['another channel', 'groups.open', channel, { ...page([]), channelId: ME }, false]
  ] as const)
    expect(validReply(method, input as never, answer), name).toBe(valid)
})

it('asks for one kind of page at a time, and changes one message of its own', () => {
  const at = { ...channel, messageId: id(1) }, change = { ...at, opId: id(9), createdAt: 5 }
  for (const [method, input, valid] of [
    ['groups.history', channel, true],
    ['groups.history', { ...channel, around: id(1), parentId: id(2) }, true],
    ['groups.history', { ...channel, before: '5', after: '1' }, false],
    ['groups.history', { ...channel, before: '0' }, false],
    ['groups.open', { ...channel, before: '5' }, false],
    ['groups.messages.get', { ...channel, messageIds: Array.from({ length: 64 }, (_, n) => id(n)) }, true],
    ['groups.messages.get', { ...channel, messageIds: Array.from({ length: 65 }, (_, n) => id(n)) }, false],
    ['groups.messages.get', { ...channel, messageIds: [] }, false],
    ['groups.messages.read', { ...channel, sequence: '4', parentId: id(1) }, true],
    ['groups.messages.edit', { ...change, seen: '0', text: 'New words', mentions: [BOT], people: [ME] }, true],
    // Whether it has files, which may stand without words, only its server knows.
    ['groups.messages.edit', { ...change, seen: '0', text: '', mentions: [] }, true],
    ['groups.messages.edit', { ...change, text: 'New words', mentions: [] }, false],
    ['groups.messages.remove', change, true],
    ['groups.messages.remove', at, false],
    ['groups.messages.answer', { ...change, seen: '0', answer: { messageId: id(2), version: '0' } }, true],
    ['groups.messages.answer', { ...change, seen: 'v1', answer: null }, true],
    ['groups.messages.answer', { ...change, seen: 'v1' }, false],
    ...['❤️', '👩‍👩‍👧', '🇳🇱'].map((emoji) => ['groups.react', { ...at, emoji, on: true }, true] as const),
    ...['', 'a', '1️⃣', '👍 ok', '👍👍', '\u00a0', '👍' + '\u0301'.repeat(15), null].map((emoji) => ['groups.react', { ...at, emoji, on: true }, false] as const),
    ['groups.react', { ...at, emoji: '👍' }, false]
  ] as const)
    expect(validInput(method, input as never), method + JSON.stringify(input).slice(0, 200)).toBe(valid)
})

it('takes the answer to a change only for the message that was changed', () => {
  const change = { ...channel, messageId: id(1), opId: id(9), createdAt: 5 }
  const edit = { ...change, seen: '0', text: 'New words', mentions: [] }
  for (const [answer, valid] of [
    [{ state: 'saved', message: said(1, { edited: 6, version: 'v1' }) }, true],
    [{ state: 'changed', message: said(1) }, true],
    [{ state: 'gone', messageId: id(1), reason: 'removed' }, true],
    [{ state: 'saved', message: said(2) }, false],
    [{ state: 'saved' }, false],
    [{ state: 'gone', messageId: id(1), reason: 'lost' }, false]
  ] as const)
    expect(validReply('groups.messages.edit', edit, answer as never), JSON.stringify(answer)).toBe(valid)
  const both = { ...channel, messageIds: [id(1), id(2)] }
  expect(validReply('groups.messages.get', both, { ...channel, clock: '9', messages: [said(1)], gone: [id(2)] })).toBe(true)
  expect(validReply('groups.messages.get', both, { ...channel, clock: '9', messages: [said(1)], gone: [id(1)] })).toBe(false)
  expect(validReply('groups.messages.get', both, { ...channel, clock: '9', messages: [said(3)], gone: [] })).toBe(false)
})

it('hears what happened to messages, each event with the place it leads to', () => {
  const event = { ev: 'groups.changed', watchId: '1', ...wireEvent(channel, reply(5), said(1, { partial: ['answer'] })) }
  expect(watchEvent(event)).toMatchObject({ event: { reason: 'messages', messages: [{ sequence: '5' }, { sequence: '1' }] } })
  expect(watchEvent({ ...event, more: true })).not.toBeNull()
  for (const wrong of [{ place: undefined }, { clock: undefined }, { messages: [{ ...said(1), extra: 1 }] }, { more: false }]) expect(watchEvent({ ...event, ...wrong }), JSON.stringify(wrong)).toBeNull()
  const floor = { ev: 'groups.changed', ...channel, reason: 'reset', cause: 'floor', place: 'p', floor: '4' }
  expect(watchEvent(floor)).not.toBeNull()
  expect(watchEvent({ ...floor, cause: 'gap' })).toBeNull()
  expect(watchEvent({ ev: 'groups.changed', ...channel, reason: 'read', place: 'p', parentId: id(1), maxRead: '5', unread: 0 })).not.toBeNull()
})
