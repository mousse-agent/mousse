import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GroupInfo } from '../../src/shared/groups'
import { otherGroups } from '../../src/renderer/stores/otherGroups'

const group = (groupId: string) => ({ groupId, channelIds: [groupId + '-1'] })
const refusal = (code: string) => Object.assign(new Error(code), { code })
const settle = () => vi.advanceTimersByTimeAsync(0)

function setup() {
  let held = false
  const watch = vi.fn(async (_id: string, _channels: string[]): Promise<unknown> => ({}))
  const read = vi.fn(async (groupId: string) => ({ groupId }) as GroupInfo)
  const unwatch = vi.fn()
  const show = vi.fn()
  const others = otherGroups({ watch, read, unwatch, show, held: () => held })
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
  const first = Promise.withResolvers<unknown>()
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
  const word = { groupId: 'a', channelId: 'a-1', reason: 'message', head: '2' } as const
  t.others.changed(word)
  t.others.changed(word)
  t.others.changed(word)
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
