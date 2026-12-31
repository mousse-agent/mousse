import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GroupInfo } from '../../src/shared/groups'
import { otherGroups } from '../../src/renderer/stores/otherGroups'
import { wireEvent, wireMessage } from '../fixtures/groups/messages'

const group = (groupId: string) => ({ groupId, channelIds: [groupId + '-1'] })
const refusal = (code: string) => Object.assign(new Error(code), { code })
const word = (sequence = '2') => ({ ...wireEvent({ groupId: 'a', channelId: 'a-1' }, wireMessage({ sequence })), known: '1' })
const settle = () => vi.advanceTimersByTimeAsync(0)

function setup() {
  let held = false
  const watch = vi.fn(async (_id: string, _channels: string[]): Promise<object> => ({}))
  const read = vi.fn(async (groupId: string) => ({ groupId }) as GroupInfo)
  const unwatch = vi.fn()
  const show = vi.fn()
  const others = otherGroups({ watch, note: () => {}, read, unwatch, show, held: () => held })
  return { others, watch, read, unwatch, show, hold: (now: boolean) => (held = now) }
}
beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

it('watches each listed Group but the shown one, reads each once, and asks nothing more for a day', async () => {
  const t = setup()
  const groups = Array.from({ length: 12 }, (_, i) => group('g' + i))
  t.others.follow(groups, 'g3')
  await settle()
  const rest = groups.map((g) => g.groupId).filter((id) => id !== 'g3')
  expect(t.watch.mock.calls.map(([id]) => id)).toEqual(rest)
  expect(t.read.mock.calls.map(([id]) => id)).toEqual(rest)
  // Listed again, as every change of the store does.
  t.others.follow(groups, 'g3')
  await vi.advanceTimersByTimeAsync(24 * 3_600_000)
  expect(t.watch).toHaveBeenCalledTimes(11)
  expect(t.read).toHaveBeenCalledTimes(11)
})

it('sends one request at a time, and none while the shown Group starts', async () => {
  const t = setup()
  const first = Promise.withResolvers<object>()
  t.watch.mockReturnValueOnce(first.promise)
  t.hold(true)
  t.others.follow([group('a'), group('b')], null)
  await settle()
  expect(t.watch).not.toHaveBeenCalled()
  t.hold(false)
  t.others.follow([group('a'), group('b')], null)
  await settle()
  expect(t.watch).toHaveBeenCalledTimes(1)
  first.resolve({})
  await settle()
  expect(t.watch).toHaveBeenCalledTimes(2)
})

it('reads again for a word that came during a read, and shows only the later answer', async () => {
  const t = setup()
  t.others.follow([group('a')], null)
  await settle()
  t.show.mockClear()
  t.read.mockClear()
  const old = Promise.withResolvers<GroupInfo>()
  t.read.mockReturnValueOnce(old.promise)
  t.others.changed(word())
  t.others.changed(word())
  t.others.changed(word())
  old.resolve({ groupId: 'a', name: 'old' } as GroupInfo)
  await settle()
  expect(t.read).toHaveBeenCalledTimes(2)
  expect(t.show.mock.calls).toEqual([[{ groupId: 'a' }]])
})

it('tries only the connection again after a loss, and reads once when it is back', async () => {
  const t = setup()
  t.others.follow([group('a')], null)
  await settle()
  t.read.mockClear()
  t.watch.mockClear()
  t.watch.mockRejectedValueOnce(refusal('unavailable'))
  t.others.changed({ groupId: 'a', reason: 'ended', error: 'unavailable' })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.watch).toHaveBeenCalledTimes(1)
  expect(t.read).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(t.watch).toHaveBeenCalledTimes(2)
  expect(t.read).toHaveBeenCalledTimes(1)
})

it.each(['access_denied', 'pass_required', 'limit'])('asks nothing by itself after %s, and again at a word', async (code) => {
  const t = setup()
  t.watch.mockRejectedValueOnce(refusal(code))
  t.others.follow([group('a')], null)
  await vi.advanceTimersByTimeAsync(24 * 3_600_000)
  expect(t.watch).toHaveBeenCalledTimes(1)
  t.others.wake()
  await settle()
  expect(t.watch).toHaveBeenCalledTimes(2)
})

it('lets go of a Group no longer listed, and shows nothing asked before a reset', async () => {
  const t = setup()
  t.others.follow([group('a'), group('b')], null)
  await settle()
  t.others.follow([group('a')], null)
  expect(t.unwatch.mock.calls).toEqual([['b']])
  t.show.mockClear()
  const late = Promise.withResolvers<GroupInfo>()
  t.read.mockReturnValueOnce(late.promise)
  t.others.read('a')
  t.others.reset()
  late.resolve({ groupId: 'a' } as GroupInfo)
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(t.show).not.toHaveBeenCalled()
})

it('leaves the watch of a Group that is now shown alone, and takes it back without watching again', async () => {
  const t = setup()
  t.others.follow([group('a')], null)
  await settle()
  t.others.follow([group('a')], 'a')
  expect(t.unwatch).not.toHaveBeenCalled()
  t.others.adopt('a', ['a-1'])
  t.others.follow([group('a')], null)
  await settle()
  expect(t.watch).toHaveBeenCalledTimes(1)
})

it.each(['access_denied', 'trust_failed'])('shows nothing of a Group whose access ended with %s while it was being read, nor reads it again', async (error) => {
  const t = setup()
  t.others.follow([group('a'), group('b')], null)
  await settle()
  t.show.mockClear()
  t.read.mockClear()
  const late = Promise.withResolvers<GroupInfo>()
  t.read.mockReturnValueOnce(late.promise)
  t.others.read('a')
  // One more is due when the refusal comes.
  t.others.read('a')
  t.others.changed({ groupId: 'a', reason: 'ended', error })
  late.resolve({ groupId: 'a', name: 'old' } as GroupInfo)
  await settle()
  expect(t.show).not.toHaveBeenCalled()
  expect(t.read).toHaveBeenCalledTimes(1)
  // Another Group is read as before, and this one once it is allowed again.
  t.others.read('b')
  await settle()
  t.others.wake()
  await settle()
  expect(t.show.mock.calls).toEqual([[{ groupId: 'b' }], [{ groupId: 'a' }]])
})

const DAY = 24 * 3_600_000
/** Watched, read and shown once: what follows is only about the next reads. `at`: when each of them went out. */
async function following(...ids: string[]) {
  const t = setup()
  t.others.follow(ids.map(group), null)
  await settle()
  t.show.mockClear()
  t.read.mockClear()
  const at: number[] = []
  const answers: (object | null)[] = []
  t.read.mockImplementation(async (groupId: string) => {
    at.push(Date.now())
    const error = answers.shift()
    if (error) throw error
    return { groupId } as GroupInfo
  })
  return { ...t, at, answers }
}

it('does a failed read again by itself after waits that grow to a minute, and asks nothing more for a day once it worked', async () => {
  const t = await following('a', 'b')
  t.answers.push(...Array.from({ length: 9 }, () => refusal('busy')))
  const start = Date.now()
  t.others.read('a')
  await vi.advanceTimersByTimeAsync(10 * 60_000)
  expect(t.at).toHaveLength(10)
  expect(t.at[0]).toBe(start)
  const waits = t.at.slice(1).map((now, i) => (now - t.at[i]) / 1000)
  for (const [i, most] of [1, 2, 4, 8, 16, 32, 60, 60, 60].entries()) {
    expect(waits[i]).toBeLessThanOrEqual(most + 0.001)
    expect(waits[i]).toBeGreaterThanOrEqual(most * 0.75 - 0.001)
  }
  expect(t.show.mock.calls).toEqual([[{ groupId: 'a' }]])
  await vi.advanceTimersByTimeAsync(DAY)
  t.others.wake()
  await vi.advanceTimersByTimeAsync(DAY)
  expect(t.at).toHaveLength(10)
  // The next failure starts from a short wait again.
  t.answers.push(refusal('unavailable'))
  t.others.read('a')
  await vi.advanceTimersByTimeAsync(1_000)
  expect(t.at).toHaveLength(12)
})

it('reads for a word that comes just as it found nothing more to do', async () => {
  const t = await following('a')
  t.others.follow([group('a')], null)
  t.others.read('a')
  await settle()
  expect(t.at).toHaveLength(1)
})

it.each(['access_denied', 'trust_failed', 'pass_required', 'limit'])('does not try a read refused with %s by time, only at a word', async (code) => {
  const t = await following('a')
  t.answers.push(refusal(code), refusal(code))
  t.others.read('a')
  await vi.advanceTimersByTimeAsync(DAY)
  expect(t.at).toHaveLength(1)
  t.others.wake()
  await vi.advanceTimersByTimeAsync(DAY)
  expect(t.at).toHaveLength(2)
  t.others.wake()
  await settle()
  expect(t.show.mock.calls).toEqual([[{ groupId: 'a' }]])
})

it.each(['busy', 'access_denied'])('reads again at once when it was told that it may work during a read that then fails with %s', async (code) => {
  const t = await following('a')
  const slow = Promise.withResolvers<GroupInfo>()
  t.read.mockReturnValueOnce(slow.promise)
  t.others.read('a')
  t.others.wake()
  await settle()
  expect(t.at).toHaveLength(0)
  slow.reject(refusal(code))
  await settle()
  expect(t.at).toHaveLength(1)
  expect(t.show.mock.calls).toEqual([[{ groupId: 'a' }]])
})

it.each([
  ['the service', { details: { retryAfterMs: 30_000 } }],
  ['a thrown error', { retryAfter: 30 }]
])('asks nothing before the wait %s passed on from the server is over, whatever is said meanwhile, but reads other Groups', async (_from, said) => {
  const t = await following('a', 'b')
  t.answers.push(Object.assign(refusal('busy'), said))
  t.others.read('a')
  // Also what is said while that read is on its way.
  t.others.read('a')
  await settle()
  for (let second = 0; second < 29; second++) {
    t.others.changed(word(String(second + 1)))
    if (second === 5) t.others.wake()
    await vi.advanceTimersByTimeAsync(1_000)
  }
  expect(t.at).toHaveLength(1)
  t.others.read('b')
  await settle()
  expect(t.show.mock.calls).toEqual([[{ groupId: 'b' }]])
  await vi.advanceTimersByTimeAsync(9_000)
  expect(t.show.mock.calls).toEqual([[{ groupId: 'b' }], [{ groupId: 'a' }]])
  await vi.advanceTimersByTimeAsync(DAY)
  expect(t.at).toHaveLength(3)
})

it.each([
  ['is not listed any more', (t: Awaited<ReturnType<typeof following>>) => t.others.follow([group('b')], null)],
  ['ended with a refusal', (t: Awaited<ReturnType<typeof following>>) => t.others.changed({ groupId: 'a', reason: 'ended', error: 'access_denied' })],
  ['belongs to the profile before', (t: Awaited<ReturnType<typeof following>>) => t.others.reset(true)]
])('gives up a failed read of a Group that %s, waiting or on its way', async (_what, leave) => {
  for (const onItsWay of [false, true]) {
    const t = await following('a', 'b')
    const slow = Promise.withResolvers<GroupInfo>()
    if (onItsWay) t.read.mockReturnValueOnce(slow.promise)
    else t.answers.push(refusal('busy'))
    t.others.read('a')
    await settle()
    leave(t)
    slow.promise.catch(() => {})
    slow.reject(refusal('busy'))
    await vi.advanceTimersByTimeAsync(DAY)
    expect(t.at).toHaveLength(onItsWay ? 0 : 1)
    expect(t.show).not.toHaveBeenCalled()
  }
})

it.each(['access_denied', 'stale_revision'])('reads a Group once after its channels were refused with %s, and watches those it has now', async (code) => {
  const t = setup()
  t.watch.mockRejectedValueOnce(refusal(code))
  t.others.follow([{ groupId: 'a', channelIds: ['one', 'gone'] }], null)
  await settle()
  expect(t.read.mock.calls).toEqual([['a']])
  // Still the same ones, as every change of the store says: nothing is asked again.
  t.others.follow([{ groupId: 'a', channelIds: ['gone', 'one'] }], null)
  await settle()
  expect(t.watch).toHaveBeenCalledTimes(1)
  t.others.follow([{ groupId: 'a', channelIds: ['one'] }], null)
  await settle()
  expect(t.watch.mock.calls.at(-1)).toEqual(['a', ['one']])
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(t.watch).toHaveBeenCalledTimes(2)
})
