import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GroupReceipt, GroupSend } from '../../src/shared/groups'
import { createGroupOutbox, GIVE_UP_MS, groupTimeline, type Outgoing } from '../../src/renderer/stores/groupOutbox'

const input = (n: number, text = 'Message ' + n): GroupSend => ({
  groupId: 'g', channelId: 'c', clientMessageId: 'id-' + n, text, mentions: []
})
const receipt = (sent: GroupSend, sequence: number): GroupReceipt => ({
  groupId: 'g', channelId: 'c', clientMessageId: sent.clientMessageId, messageId: 'server-' + sent.clientMessageId, sequence: String(sequence)
})
const history = (sequence: number, text: string, messageId = 'other-' + sequence, memberId = 'me') => ({
  messageId, sequence: String(sequence), memberId, text
})
const refuse = (code: string) => Object.assign(new Error(), { code })

let online: boolean
let behind: boolean
/** The server: it answers a repeated ID with the first receipt, as the Group's client does. */
let accepted: Map<string, GroupReceipt>
let deliver: (sent: GroupSend) => Promise<GroupReceipt>
const accept = (sent: GroupSend) => {
  if (!accepted.has(sent.clientMessageId)) accepted.set(sent.clientMessageId, receipt(sent, accepted.size + 11))
  return accepted.get(sent.clientMessageId)!
}
const send = vi.fn((sent: GroupSend) => deliver(sent))
const denied = vi.fn()
const failedIn = vi.fn()
let outbox: ReturnType<typeof createGroupOutbox>
const queue = () => outbox.store.getState().channels.get('c') ?? []
const states = () => queue().map((m) => m.state)
const shown = (messages: Parameters<typeof groupTimeline>[0] = []) =>
  groupTimeline(messages, queue(), outbox.store.getState().written, 'me')
const texts = (messages?: Parameters<typeof groupTimeline>[0]) => shown(messages).map((r) => r.message.text)
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  online = true
  behind = false
  accepted = new Map()
  deliver = async (sent) => accept(sent)
  send.mockClear()
  denied.mockClear()
  failedIn.mockClear()
  outbox = createGroupOutbox({ online: () => online, send, sent: () => {}, denied, failed: failedIn, behind: () => behind })
  outbox.read('c', '10')
})
afterEach(() => {
  outbox.park()
  vi.useRealTimers()
})

it('delivers a burst once each, in the order written', async () => {
  for (let n = 1; n <= 20; n++) outbox.add('c', input(n))
  expect(texts()).toHaveLength(20)
  expect(send).toHaveBeenCalledTimes(1)
  await pass(0)
  expect(send.mock.calls.map(([sent]) => sent.clientMessageId)).toEqual(Array.from({ length: 20 }, (_, i) => 'id-' + (i + 1)))
  expect(new Set(states())).toEqual(new Set(['sent']))
})

it('sends again under the same ID after a lost answer, so the message exists once', async () => {
  deliver = async (sent) => {
    accept(sent)
    throw refuse('offline')
  }
  outbox.add('c', input(1))
  await pass(0)
  expect(states()).toEqual(['queued'])
  deliver = async (sent) => accept(sent)
  await pass(1000)
  expect(accepted.size).toBe(1)
  expect(queue()[0]).toMatchObject({ state: 'sent', messageId: 'server-id-1', sequence: '11' })
})

it('gives up at once on more files than one message can name, and goes on with the next; a full disk is tried again', async () => {
  const files = [{ fileId: 'f', name: 'a.txt', type: 'text/plain', size: '1' }]
  deliver = async (sent) => {
    if (sent.clientMessageId === 'id-1') throw refuse('limit')
    throw refuse('storage_unavailable')
  }
  outbox.add('c', { ...input(1), files })
  outbox.add('c', { ...input(2), files })
  await pass(0)
  expect(queue()).toMatchObject([{ state: 'failed', tooManyFiles: true }, { state: 'queued' }])
  deliver = async (sent) => accept(sent)
  await pass(1000)
  expect(states()).toEqual(['failed', 'sent'])
})

it('says a message was not sent only after its quiet retries, and never claims delivery', async () => {
  deliver = async () => {
    throw refuse('unavailable')
  }
  outbox.add('c', input(1))
  outbox.add('c', input(2))
  await pass(GIVE_UP_MS / 2)
  expect(states()).toEqual(['queued', 'queued'])
  await pass(GIVE_UP_MS)
  expect(states()).toEqual(['failed', 'failed'])
  const tried = send.mock.calls.length
  await pass(10 * GIVE_UP_MS)
  expect(send).toHaveBeenCalledTimes(tried)
  deliver = async (sent) => accept(sent)
  outbox.retry('c', 'id-1')
  await pass(0)
  expect(queue().map((m) => [m.input.clientMessageId, m.state])).toEqual([['id-2', 'failed'], ['id-1', 'sent']])
})

it('keeps a message as long as its Group’s server needs an update, and sends it and those after it by itself then', async () => {
  let code = 'server_update_required'
  deliver = async () => {
    throw refuse(code)
  }
  outbox.add('c', input(1))
  outbox.add('c', input(2))
  await pass(10 * GIVE_UP_MS)
  expect(queue()).toMatchObject([{ state: 'queued', maybe: undefined }, { state: 'queued' }])
  // It can take days: it asks ever more rarely.
  expect(send.mock.calls.length).toBeLessThan(8)
  // The server is replaced now, which takes longer than any other message waits.
  code = 'unavailable'
  outbox.add('c', input(3))
  await pass(2 * GIVE_UP_MS)
  expect(states()).toEqual(['queued', 'queued', 'queued'])
  expect(failedIn).not.toHaveBeenCalled()
  deliver = async (sent) => accept(sent)
  outbox.updated('another')
  await pass(0)
  expect(states()).toEqual(['queued', 'queued', 'queued'])
  outbox.updated('g')
  await pass(0)
  expect([...accepted.keys()]).toEqual(['id-1', 'id-2', 'id-3'])
  expect(states()).toEqual(['sent', 'sent', 'sent'])
  // The next one is like any other again.
  online = false
  outbox.add('c', input(4))
  await pass(2 * GIVE_UP_MS)
  expect(states().at(-1)).toBe('failed')
})

it('keeps a message as long as Mousse is too old for its Group, and gives up in time one that only its server is too old for', async () => {
  deliver = async () => {
    throw refuse('update_required')
  }
  outbox.add('c', input(1))
  await pass(2000)
  // The live updates say it a moment later.
  behind = true
  outbox.add('c', input(2))
  await pass(20 * GIVE_UP_MS)
  expect(queue()).toMatchObject([{ state: 'queued', maybe: undefined }, { state: 'queued' }])
  expect(failedIn).not.toHaveBeenCalled()
  // It can take days: it asks ever more rarely.
  expect(send.mock.calls.length).toBeLessThan(10)
  behind = false
  outbox.add('other', input(3))
  await pass(2 * GIVE_UP_MS)
  expect(outbox.store.getState().channels.get('other')).toMatchObject([{ state: 'failed', maybe: undefined }])
})

it('holds messages while offline, and fails them visibly when it stays offline', async () => {
  online = false
  outbox.add('c', input(1))
  await pass(5000)
  expect(send).not.toHaveBeenCalled()
  expect(states()).toEqual(['queued'])
  await pass(GIVE_UP_MS + 8000)
  expect(send).not.toHaveBeenCalled()
  expect(queue()[0]).toMatchObject({ state: 'failed' })
  expect(queue()[0]!.maybe).toBeFalsy()
})

it('sends nothing between an interruption and the next list, and holds those of a channel it leaves out', async () => {
  const held = Promise.withResolvers<GroupReceipt>()
  deliver = () => held.promise
  outbox.add('c', input(1))
  outbox.add('gone', input(2))
  outbox.interrupt()
  await pass(5000)
  expect(send).toHaveBeenCalledTimes(2)
  // An answer to the interrupted attempt confirms nothing any more.
  held.resolve(receipt(input(1), 99))
  await pass(0)
  expect(states()).toEqual(['queued'])
  deliver = async (sent) => accept(sent)
  outbox.listed(new Set(['c']))
  await pass(0)
  expect(states()).toEqual(['sent'])
  await pass(5000)
  expect(send.mock.calls.map(([sent]) => sent.clientMessageId)).toEqual(['id-1', 'id-2', 'id-1'])
  // Left out of one list only: it goes out once the channel is listed again.
  outbox.listed(new Set(['c', 'gone']))
  await pass(8000)
  expect(send.mock.calls.at(-1)![0].clientMessageId).toBe('id-2')
  expect(outbox.store.getState().channels.get('gone')![0]!.state).toBe('sent')
})

it.each([
  ['soon', 5000, 'sent', 2],
  ['long after', GIVE_UP_MS, 'failed', 1]
])('hands over what was not delivered, and goes on with it when taken up %s', async (_when, away, state, attempts) => {
  deliver = () => new Promise(() => {})
  outbox.add('c', input(1))
  expect(outbox.sending()).toBe(true)
  const parked = outbox.park()
  await pass(away)
  expect(send).toHaveBeenCalledTimes(1)
  deliver = async (sent) => accept(sent)
  outbox = createGroupOutbox({ online: () => online, send, sent: () => {}, denied, failed: failedIn }, parked)
  await pass(1000)
  // Nothing goes out before this profile's Groups are listed.
  expect(send).toHaveBeenCalledTimes(1)
  outbox.listed(new Set(['c']))
  await pass(0)
  expect(queue()[0]).toMatchObject({ state, input: { clientMessageId: 'id-1' }, maybe: true })
  expect(send).toHaveBeenCalledTimes(attempts)
})

it('never sends a message by itself after a long wait, and tells when it gives up', async () => {
  outbox.add('c', input(1))
  const parked = outbox.park()
  outbox = createGroupOutbox({ online: () => online, send, sent: () => {}, denied, failed: failedIn }, parked)
  outbox.add('gone', input(2))
  send.mockClear()
  // Taken up in time, but the Groups are listed only an hour later, and one list leaves a channel out.
  await pass(3_600_000)
  // The first may have arrived before it was handed over; the second never went out.
  expect(failedIn.mock.calls.sort()).toEqual([['c', true, input(1)], ['gone', false, input(2)]])
  outbox.listed(new Set(['c']))
  await pass(GIVE_UP_MS)
  expect(send).not.toHaveBeenCalled()
  expect(states()).toEqual(['failed'])
  outbox.retry('c', 'id-1')
  await pass(0)
  expect(send).toHaveBeenCalledTimes(1)
  expect(states()).toEqual(['sent'])
})

it('lets the delivery of one held message release no other past its time', async () => {
  online = false
  outbox.add('c', input(1))
  outbox.add('c', input(2))
  const parked = outbox.park()
  online = true
  const slow = Promise.withResolvers<GroupReceipt>()
  deliver = () => slow.promise
  outbox = createGroupOutbox({ online: () => online, send, sent: () => {}, denied, failed: failedIn }, parked)
  await pass(GIVE_UP_MS - 1000)
  outbox.listed(new Set(['c']))
  await pass(0)
  expect(send).toHaveBeenCalledTimes(1)
  await pass(2000)
  slow.resolve(accept(input(1)))
  await pass(0)
  expect(states()).toEqual(['sent', 'failed'])
  expect(send).toHaveBeenCalledTimes(1)
})

it.each(['a retry pause', 'an attempt'])('sends nothing late that was written during %s in which the computer slept', async (during) => {
  const answer = Promise.withResolvers<GroupReceipt>()
  deliver = () => (during === 'an attempt' ? answer.promise : Promise.reject(refuse('unavailable')))
  outbox.add('c', input(1))
  await pass(500)
  outbox.add('c', input(2))
  vi.setSystemTime(Date.now() + 3_600_000)
  deliver = async (sent) => accept(sent)
  answer.resolve(accept(input(1)))
  await pass(1000)
  expect(states()).toEqual([during === 'an attempt' ? 'sent' : 'failed', 'failed'])
  expect(send).toHaveBeenCalledTimes(1)
})

it.each([
  ...['offline', 'timeout', 'unavailable', 'access_denied', 'something_else'].flatMap((code) => [[code, 'before'], [code, 'during']]),
  ['an interruption', 'before'],
  ['an interruption', 'during']
])('sends nothing late when an attempt the computer slept through ends with %s, for a message written %s it', async (end, written) => {
  const answer = Promise.withResolvers<GroupReceipt>()
  deliver = () => answer.promise
  outbox.add('c', input(1))
  if (written === 'during') await pass(500)
  outbox.add('c', input(2))
  vi.setSystemTime(Date.now() + 3_600_000)
  deliver = async (sent) => accept(sent)
  if (end === 'an interruption') {
    outbox.interrupt()
    outbox.listed(new Set(['c']))
  } else answer.reject(refuse(end))
  await pass(10_000)
  expect(states()).toEqual(['failed', 'failed'])
  expect(send).toHaveBeenCalledTimes(1)
})

it('sends nothing late after the computer slept between two attempts', async () => {
  deliver = async () => {
    throw refuse('unavailable')
  }
  outbox.add('c', input(1))
  outbox.add('c', input(2))
  await pass(0)
  vi.setSystemTime(Date.now() + 3_600_000)
  deliver = async (sent) => accept(sent)
  await pass(1000)
  expect(states()).toEqual(['failed', 'failed'])
  expect(send).toHaveBeenCalledTimes(1)
})

it('still tries a message once that waited its whole time behind a slow one', async () => {
  const slow = Promise.withResolvers<GroupReceipt>()
  deliver = () => slow.promise
  outbox.add('c', input(1))
  outbox.add('c', input(2))
  await pass(GIVE_UP_MS + 1000)
  deliver = async (sent) => accept(sent)
  slow.resolve(accept(input(1)))
  await pass(0)
  expect(states()).toEqual(['sent', 'sent'])
})

it('shows a refusal at once and goes on with the next message', async () => {
  deliver = async (sent) => {
    if (sent.clientMessageId === 'id-1') throw refuse('access_denied')
    return accept(sent)
  }
  outbox.add('c', input(1))
  outbox.add('c', input(2))
  await pass(0)
  expect(states()).toEqual(['failed', 'sent'])
  expect(queue()[0]!.maybe).toBeFalsy()
  expect(denied).toHaveBeenCalledWith('c')
  // The failed one keeps its place, also once the other is read back and the channel goes on.
  outbox.settle('c', '11')
  expect(texts([history(10, 'Before', 'b', 'jo'), history(11, 'Message 2', 'server-id-2'), history(12, 'After', 'a', 'jo')])).toEqual([
    'Before', 'Message 1', 'Message 2', 'After'
  ])
})

it.each(['answered', 'refused', 'failed', 'interrupted'])('keeps the row of a message found on a page before its attempt is %s, and sends the next one', async (end) => {
  const answer = Promise.withResolvers<GroupReceipt>()
  deliver = () => answer.promise
  outbox.add('c', input(1, 'Same'))
  outbox.add('c', input(2, 'Same'))
  const keys = shown().map((r) => r.key)
  expect(keys).toEqual(['id-1', 'id-2'])
  // Only the first went out, so only that one can have arrived.
  expect(outbox.unsure('c')).toEqual(['id-1'])
  const page = [history(11, 'Same', 'server-id-1')]
  outbox.arrived('c', page.map((m) => ({ ...m, clientMessageId: 'id-1' })))
  expect(shown(page).map((r) => [r.key, !!r.outgoing])).toEqual([['id-1', false], ['id-2', true]])
  expect(outbox.unsure('c')).toEqual([])
  deliver = async (sent) => accept(sent)
  const first = accept(input(1))
  if (end === 'answered') answer.resolve(first)
  else if (end === 'interrupted') {
    outbox.interrupt()
    outbox.listed(new Set(['c']))
  } else answer.reject(refuse(end === 'refused' ? 'access_denied' : 'unavailable'))
  await pass(0)
  expect(states()).toEqual(['sent', 'sent'])
  expect(send.mock.calls.map(([sent]) => sent.clientMessageId)).toEqual(['id-1', 'id-2'])
  expect(failedIn).not.toHaveBeenCalled()
  const both = [...page, history(12, 'Same', 'server-id-2')]
  expect(shown(both).map((r) => r.key)).toEqual(keys)
  outbox.settle('c', '12')
  expect(queue()).toEqual([])
  expect(shown(both).map((r) => r.key)).toEqual(keys)
})

it('never takes a message for one written here by its words, its author or its place', () => {
  const waiting: Outgoing = { input: input(1, 'ok'), state: 'queued', since: 0, after: '10', maybe: true }
  for (const state of ['queued', 'failed'] as const)
    expect(groupTimeline([history(11, 'ok')], [{ ...waiting, state }], new Map(), 'me').map((r) => r.outgoing?.state)).toEqual([undefined, state])
})

it('puts a confirmed message where the server put it', async () => {
  outbox.add('c', input(1))
  await pass(0)
  expect(texts([history(10, 'Before', 'b', 'jo'), history(12, 'After', 'a', 'jo')])).toEqual(['Before', 'Message 1', 'After'])
})

it('keeps a failed message above an answer sent on a path of its own after it', async () => {
  deliver = async () => { throw refuse('access_denied') }
  outbox.add('c', input(1, 'Failed'))
  await pass(0)
  expect(states()).toEqual(['failed'])
  const answer = input(2, '> Which?\n\nBlue')
  outbox.delivered('c', answer, receipt(answer, 12))
  expect(texts([history(11, 'Which?', 'q', 'jo'), history(12, answer.text, 'server-id-2')])).toEqual(['Which?', 'Failed', answer.text])
  // Tried again, it is the newest message.
  deliver = async (sent) => receipt(sent, 13)
  outbox.retry('c', 'id-1')
  await pass(0)
  expect(texts([history(12, answer.text, 'server-id-2')])).toEqual([answer.text, 'Failed'])
})

it('does not take such an answer for a message of the same text that is still on its way', async () => {
  deliver = () => new Promise(() => {})
  outbox.add('c', input(1, 'Same'))
  await pass(0)
  const answer = input(2, 'Same')
  const history12 = [history(12, 'Same', 'server-id-2')]
  outbox.delivered('c', answer, receipt(answer, 12))
  expect(shown(history12).map((r) => [r.key, !!r.outgoing])).toEqual([['id-2', false], ['id-1', true]])
})

it('holds the messages of a Group that refuses, and letting them go interrupts no other Group', async () => {
  const other = (n: number): GroupSend => ({ ...input(n), groupId: 'other', channelId: 'o' })
  const answer = Promise.withResolvers<GroupReceipt>()
  deliver = (sent) => (sent.groupId === 'other' ? answer.promise : Promise.resolve(accept(sent)))
  outbox.refuse('g')
  outbox.add('c', input(1))
  outbox.add('o', other(2))
  await pass(5000)
  expect(send.mock.calls.map(([sent]) => sent.groupId)).toEqual(['other'])
  outbox.admit('g')
  answer.resolve({ ...receipt(other(2), 12), groupId: 'other', channelId: 'o' })
  await pass(10_000)
  expect(send.mock.calls.map(([sent]) => sent.groupId)).toEqual(['other', 'g'])
  expect(outbox.store.getState().channels.get('o')?.[0]?.state).toBe('sent')
})

it('sends the messages of an account for that one alone, also from an earlier window', async () => {
  online = false
  outbox.own('mina')
  outbox.add('c', input(1))
  outbox.own('jo')
  outbox.add('c', input(2))
  expect(texts()).toEqual(['Message 2'])
  // While it is not known, nobody's are shown or sent. What is written then belongs to the last one, if they are back.
  outbox.own(undefined)
  expect(texts()).toEqual([])
  outbox.add('c', input(3))
  online = true
  expect(outbox.own('jo')).toBe(true)
  outbox.listed(new Set(['c']))
  await pass(5000)
  expect(send.mock.calls.map(([sent]) => sent.clientMessageId)).toEqual(['id-2', 'id-3'])
  outbox = createGroupOutbox({ online: () => online, send, sent: () => {}, denied, failed: failedIn }, outbox.park())
  outbox.listed(new Set(['c']))
  await pass(5000)
  expect(texts()).toEqual([])
  expect(outbox.sending()).toBe(true)
  expect(send).toHaveBeenCalledTimes(2)
  outbox.own('mina')
  outbox.listed(new Set(['c']))
  await pass(5000)
  expect(send.mock.calls.map(([sent]) => sent.clientMessageId)).toEqual(['id-2', 'id-3', 'id-1'])
})

it('gives a message written while nobody was known to no one, and does not send it again by itself', async () => {
  deliver = async () => {
    throw refuse('unavailable')
  }
  outbox.add('c', input(1))
  await pass(0)
  outbox.interrupt(true)
  outbox.listed(new Set(['c']))
  await pass(5000)
  expect(states()).toEqual(['failed'])
  expect(send).toHaveBeenCalledOnce()
  expect(outbox.own('mina')).toBe(false)
  expect(texts()).toEqual([])
})

it('goes by the newest list at once, also for a message added after it, and lets a channel that no list had yet send', async () => {
  deliver = async (sent) => ({ ...accept(sent), groupId: sent.groupId })
  outbox.listed(new Set(['c', 'd']))
  outbox.allow(new Set(['d']), ['saved-late'])
  outbox.add('c', input(1))
  outbox.add('saved-late', { ...input(2), groupId: 'late' })
  outbox.add('new', { ...input(3), groupId: 'new' })
  outbox.add('d', { ...input(4), groupId: 'd' })
  await pass(5000)
  expect(send.mock.calls.map(([sent]) => sent.groupId)).toEqual(['new', 'd'])
  expect([...outbox.store.getState().missing]).toEqual(['c', 'saved-late'])
  // One more list without it changes nothing. One that has it lets it go.
  outbox.listed(new Set(['d']))
  await pass(5000)
  expect(send).toHaveBeenCalledTimes(2)
  outbox.allow(new Set(['c', 'd', 'new', 'saved-late']))
  await pass(8000)
  expect(send.mock.calls.map(([sent]) => sent.groupId).slice(2).sort()).toEqual(['g', 'late'])
  expect(outbox.store.getState().missing.size).toBe(0)
})

it('lets a list end no attempt under way', async () => {
  let answer = () => {}
  deliver = (sent) => new Promise((resolve) => (answer = () => resolve(accept(sent))))
  outbox.listed(new Set(['c']))
  outbox.add('c', input(1))
  outbox.listed(new Set(['c']))
  await pass(1000)
  answer()
  await pass(0)
  expect(states()).toEqual(['sent'])
  expect(send).toHaveBeenCalledOnce()
})

it.each([['the same account', 'mina', true], ['another account', 'jo', false], ['a service that names none', '', false]])(
  'keeps a message written while nobody was known for the account from before, also past a switch of profile: %s signs in',
  async (_who, next, theirs) => {
    online = false
    outbox.own('mina')
    outbox.own(undefined)
    outbox.add('c', input(1))
    online = true
    outbox = createGroupOutbox({ online: () => online, send, sent: () => {}, denied, failed: failedIn }, outbox.park())
    // Until it is known who is there, it is neither shown nor sent. Closing the window loses it all the same.
    outbox.listed(new Set(['c']))
    await pass(5000)
    expect([texts(), send.mock.calls, outbox.sending()]).toEqual([[], [], true])
    expect(outbox.own(next)).toBe(theirs)
    outbox.listed(new Set(['c']))
    await pass(5000)
    expect(texts()).toEqual(theirs ? ['Message 1'] : [])
    expect(send).toHaveBeenCalledTimes(theirs ? 1 : 0)
    expect(outbox.sending()).toBe(false)
  }
)

it('has it kept that a message was given up, again and again until it is, and warns until then', async () => {
  let full = true
  const mark = vi.fn(async () => {
    if (full) throw refuse('storage_unavailable')
    return { order: 1 }
  })
  const make = (parked?: ReturnType<typeof outbox.park>) => createGroupOutbox({ online: () => online, send, sent: () => {}, denied, failed: failedIn, mark }, parked)
  const given = { channel: 'c', input: { ...input(1), createdAt: 1 }, order: 1, state: 'failed' as const, maybe: true, myMemberId: 'me', groupName: 'Atlas', channelName: 'general', unwritten: true as const }
  outbox.park()
  outbox = make()
  outbox.restore([given], [], [])
  outbox.listed(new Set(['c']))
  await pass(0)
  expect([states(), outbox.sending(), mark.mock.calls]).toEqual([['failed'], true, [['id-1', 'failed', true]]])
  await pass(30_000)
  expect([mark.mock.calls.length, outbox.sending()]).toEqual([2, true])
  // A window that is gone asks no more.
  outbox.park()
  await pass(60_000)
  expect(mark).toHaveBeenCalledTimes(2)
  outbox = make()
  outbox.restore([given], [], [])
  await pass(0)
  full = false
  await pass(30_000)
  expect([mark.mock.calls.length, outbox.sending()]).toEqual([4, false])
  await pass(60_000)
  expect(mark).toHaveBeenCalledTimes(4)
  expect(send).not.toHaveBeenCalled()
})

it('retries a 40-mention send with the same ID and mentions after a lost reply so it commits once', async () => {
  const forty = Array.from({ length: 40 }, (_, i) => 'f'.repeat(24) + i.toString(16).padStart(8, '0'))
  const message: GroupSend = { ...input(1, 'All hands'), mentions: forty }
  deliver = async (sent) => {
    accept(sent)
    throw refuse('offline')
  }
  outbox.add('c', message)
  await pass(0)
  expect(states()).toEqual(['queued'])
  deliver = async (sent) => accept(sent)
  await pass(1000)
  expect(send).toHaveBeenCalledTimes(2)
  expect(send.mock.calls.map(([sent]) => [sent.clientMessageId, sent.mentions])).toEqual([
    ['id-1', forty],
    ['id-1', forty]
  ])
  expect(accepted.size).toBe(1)
  expect(queue()[0]).toMatchObject({ state: 'sent', messageId: 'server-id-1', sequence: '11' })
})

it('keeps a 40-mention message and its mentions on invalid_params refusal, and retries the same message after recovery', async () => {
  const forty = Array.from({ length: 40 }, (_, i) => 'f'.repeat(24) + i.toString(16).padStart(8, '0'))
  const message: GroupSend = { ...input(1, 'All hands'), mentions: forty }
  deliver = async () => {
    throw refuse('invalid_params')
  }
  outbox.add('c', message)
  await pass(0)
  expect(accepted.size).toBe(0)
  expect(queue()[0]).toMatchObject({ state: 'failed', tooManyMentions: true, input: message })
  expect(queue()[0]!.maybe).toBeFalsy()
  expect(failedIn).toHaveBeenCalledWith('c', false, message)

  // Still downgraded: Retry refuses again without losing text or mentions.
  outbox.retry('c', 'id-1')
  await pass(0)
  expect(accepted.size).toBe(0)
  expect(queue()[0]).toMatchObject({ state: 'failed', tooManyMentions: true, input: message })

  // After recovery, Retry sends the exact same clientMessageId and 40 mentions once and clears the reason.
  deliver = async (sent) => accept(sent)
  outbox.retry('c', 'id-1')
  await pass(0)
  expect(send).toHaveBeenCalledTimes(3)
  expect(send.mock.calls.map(([sent]) => [sent.clientMessageId, sent.mentions])).toEqual([
    ['id-1', forty],
    ['id-1', forty],
    ['id-1', forty]
  ])
  expect(accepted.size).toBe(1)
  expect(queue()[0]).toMatchObject({ state: 'sent', messageId: 'server-id-1', sequence: '11', input: message })
  expect(queue()[0]!.tooManyMentions).toBeUndefined()

  // An invalid_params refusal at or under 32 mentions is not labelled as tooManyMentions.
  deliver = async () => {
    throw refuse('invalid_params')
  }
  outbox.add('c', { ...input(2, 'Fine'), mentions: forty.slice(0, 32) })
  await pass(0)
  expect(queue()[1]).toMatchObject({ state: 'failed' })
  expect(queue()[1]!.tooManyMentions).toBeUndefined()
})
