import { describe, expect, it } from 'vitest'
import { LargeReplies } from '../../../src/mms/groups/largeReplies'
import type { DomainConnectionContext } from '../../../src/mms/protocol/domainRegistry'
import { GROUP_LARGE_REPLIES, wholeGroupReply, type GroupLargeReply } from '../../../src/shared/groupLargeReplies'

function connection(...capabilities: string[]) {
  const closing = new AbortController()
  return { closing, on: { id: 'w', capabilities: new Set(capabilities), lifetime: closing.signal, binding: { profileId: 'one', epoch: 1 } } as DomainConnectionContext }
}
const list = { members: ['Mina "M" 😀', 'Jo', 'Sam'] }
const refused = expect.objectContaining({ code: 'unavailable' })

describe('answers read in parts', () => {
  it('joins to the whole answer, wherever a part ends, and each is let go once read', async () => {
    for (let size = 1; size < 60; size++) {
      const large = new LargeReplies(size)
      const { on } = connection(GROUP_LARGE_REPLIES)
      const answer = large.answer(on, list)
      expect(await wholeGroupReply(answer, async (input) => large.part(on, input))).toEqual(list)
      const held = (answer as GroupLargeReply).largeReply
      if (held) expect(() => large.part(on, { id: held.id, n: 0 })).toThrow(refused)
    }
  })

  it('is only for a client that can join them, and only when it is too large', () => {
    const large = new LargeReplies(10)
    expect(large.answer(connection().on, list)).toBe(list)
    expect(large.answer(undefined, list)).toBe(list)
    const { on } = connection(GROUP_LARGE_REPLIES)
    expect(large.answer(on, { a: 1 })).toEqual({ a: 1 })
    expect(large.answer(on, list)).toHaveProperty('largeReply')
  })

  it('belongs to one connection on one profile, and ends with it', () => {
    const large = new LargeReplies(10)
    const mine = connection(GROUP_LARGE_REPLIES)
    const { id } = (large.answer(mine.on, list) as GroupLargeReply).largeReply
    expect(() => large.part(connection(GROUP_LARGE_REPLIES).on, { id, n: 0 })).toThrow(refused)
    expect(() => large.part(mine.on, { id, n: 99 })).toThrow(refused)
    expect(large.part(mine.on, { id, n: 0 }).part).toHaveLength(10)
    mine.closing.abort()
    expect(() => large.part(mine.on, { id, n: 1 })).toThrow(refused)
    // An answer made as the connection closes is not kept either.
    expect(large.answer(mine.on, list)).toBe(list)
  })

  it('is never read by another profile of the same connection', () => {
    const large = new LargeReplies(10)
    const { on } = connection(GROUP_LARGE_REPLIES)
    // A connection that names no profile works on the only one, and may name another later without closing.
    for (const binding of [{ profileId: 'two', epoch: 1 }, { profileId: 'one', epoch: 2 }, undefined]) {
      const { id } = (large.answer(on, list) as GroupLargeReply).largeReply
      expect(() => large.part({ ...on, binding }, { id, n: 0 })).toThrow(refused)
      expect(large.part(on, { id, n: 0 }).part).toHaveLength(10)
    }
  })

  it('keeps a bounded amount, letting go of what was read longest ago, and always the newest', () => {
    const size = JSON.stringify(list).length
    const large = new LargeReplies(10, 2 * size)
    const { on } = connection(GROUP_LARGE_REPLIES)
    const ask = (value: unknown = list) => (large.answer(on, value) as GroupLargeReply).largeReply.id
    const [first, second] = [ask(), ask()]
    large.part(on, { id: first, n: 0 })
    const third = ask()
    expect(() => large.part(on, { id: second, n: 0 })).toThrow(refused)
    expect(large.part(on, { id: first, n: 1 }).part).toHaveLength(10)
    expect(large.part(on, { id: third, n: 0 }).part).toHaveLength(10)
    // One larger than all of that is still answered: this never limits a Group.
    const whole = ask([list, list, list])
    expect(large.part(on, { id: whole, n: 0 }).part).toHaveLength(10)
    expect(() => large.part(on, { id: first, n: 2 })).toThrow(refused)
  })

  it('keeps few unread: the oldest goes first', () => {
    const large = new LargeReplies(10)
    const { on } = connection(GROUP_LARGE_REPLIES)
    const ids = Array.from({ length: 9 }, () => (large.answer(on, list) as GroupLargeReply).largeReply.id)
    expect(() => large.part(on, { id: ids[0]!, n: 0 })).toThrow(refused)
    for (const id of ids.slice(1)) expect(large.part(on, { id, n: 0 }).part).toHaveLength(10)
  })
})
