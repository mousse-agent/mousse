/**
 * Groups whose server gives no answer, and how Mousse finds out that it does again: the timer alone, the service with a
 * chat client in front of a server that is off, and the bots. How they are joined is in `groupsAtStart.test.ts`.
 */
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { SilentGroups } from '../../../src/mms/groups/silentGroups'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'

const hex = (n: number) => n.toString(16).padStart(32, '0')
const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE

beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }))
afterEach(() => void vi.useRealTimers())

describe('the timer', () => {
  /** `random` 0 makes every pause as long as it can be. */
  function setup({ takes = 0, random = 0 } = {}) {
    const start = Date.now()
    const asked: { groupId: string; at: number }[] = []
    const back: { groupId: string; list: boolean; at: number }[] = []
    const up = new Set<string>()
    const silent = new SilentGroups({
      ask: async (groupId) => {
        asked.push({ groupId, at: Date.now() - start })
        if (takes) await new Promise((resolve) => setTimeout(resolve, takes))
        return up.has(groupId)
      },
      back: (groupId, list) => void back.push({ groupId, list, at: Date.now() - start })
    }, () => random)
    const within = (from: number, to: number) => asked.filter(({ at }) => at >= from && at < to).length
    return { silent, asked, back, up, within }
  }

  it('finds a server back within 15 seconds after 2 minutes, and within a minute after a day', async () => {
    for (const [away, late] of [[2 * MINUTE, 15 * SECOND], [24 * HOUR, MINUTE]] as const) {
      const t = setup()
      t.silent.lost('a')
      await vi.advanceTimersByTimeAsync(away)
      expect(t.back).toEqual([])
      t.up.add('a')
      await vi.advanceTimersByTimeAsync(late)
      expect(t.back).toEqual([{ groupId: 'a', list: true, at: expect.any(Number) }])
      const { length } = t.asked
      await vi.advanceTimersByTimeAsync(24 * HOUR)
      expect(t.asked).toHaveLength(length)
    }
  })

  it.each([1, 40])('asks once a minute for %s Groups that are silent all day, never two at once', async (groups) => {
    for (const [random, most] of [[0, 60], [1, 80]] as const) {
      const t = setup({ random })
      for (let n = 0; n < groups; n++) t.silent.lost(`g${n}`)
      await vi.advanceTimersByTimeAsync(24 * HOUR)
      expect(t.within(0, HOUR)).toBeLessThanOrEqual(120)
      for (let hour = 1; hour < 24; hour++) expect(t.within(hour * HOUR, (hour + 1) * HOUR)).toBeLessThanOrEqual(most + 1)
      expect(new Set(t.asked.map(({ groupId }) => groupId)).size).toBe(groups)
      for (const [n, { at }] of t.asked.entries()) if (n) expect(at - t.asked[n - 1]!.at).toBeGreaterThanOrEqual(1.5 * SECOND)
      t.silent.clear()
    }
  })

  it('leaves most of the time to other Groups when a server does not even refuse', async () => {
    const t = setup({ takes: 10 * SECOND, random: 1 })
    t.silent.lost('a')
    await vi.advanceTimersByTimeAsync(24 * HOUR)
    expect(t.within(12 * HOUR, 13 * HOUR) * 10 * SECOND).toBeLessThan(HOUR / 8)
    t.silent.clear()
  })

  it('does not let a server that is off for good delay one that fell silent later', async () => {
    const t = setup()
    for (let n = 0; n < 20; n++) t.silent.lost(`old${n}`)
    await vi.advanceTimersByTimeAsync(3 * HOUR)
    t.silent.lost('new')
    await vi.advanceTimersByTimeAsync(2 * MINUTE)
    t.up.add('new')
    await vi.advanceTimersByTimeAsync(15 * SECOND)
    expect(t.back.map(({ groupId }) => groupId)).toEqual(['new'])
    t.silent.clear()
  })

  it('has the windows list once for all Groups of a server, and once more for one that a list still showed silent', () => {
    const t = setup()
    for (const id of ['a', 'b', 'c']) t.silent.lost(id, true)
    t.silent.answered('a')
    t.silent.answered('b', true)
    expect(t.back).toMatchObject([{ groupId: 'a', list: true }, { groupId: 'b', list: false }])
    t.silent.lost('c', true)
    t.silent.answered('c')
    t.silent.answered('c')
    expect(t.back.slice(2)).toMatchObject([{ groupId: 'c', list: true }])
  })

  it('does not go round in circles with a Group that answers one request and not the list', async () => {
    const t = setup()
    t.silent.lost('a', true)
    // Each time the windows list again, the row is silent still, and a window's other request works.
    t.up.add('a')
    let seen = 0
    for (let second = 0; second < 3600; second++) {
      await vi.advanceTimersByTimeAsync(SECOND)
      for (; seen < t.back.length; seen++) {
        t.silent.lost('a', true)
        t.silent.answered('a')
      }
    }
    expect(t.back.length).toBeLessThan(110)
    t.silent.clear()
  })
})

describe('the service', () => {
  const A = hex(0xa1)
  const B = hex(0xb1)
  const CHANNEL = hex(0xc1)
  /** A chat client whose Groups are on servers that can be off. */
  function setup(state: Record<string, string | undefined>, held?: (op: string, input: { channelIds?: string[] }) => Promise<unknown> | undefined) {
    const requests: { op: string; groupId?: string }[] = []
    const row = (groupId: string) => state[groupId]
      ? { groupId, name: 'Group', unreachable: state[groupId], channels: [] }
      : { groupId, name: 'Group', revision: '1', role: 'member', myMemberId: hex(0xe1), membersCanAddChannels: true, membersCanInvite: true, channels: [{ channelId: CHANNEL, name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }] }
    const answer = (op: string, input: { version?: number; groupId?: string; channelIds?: string[] }) => {
      if (op === 'hello') return { result: { version: input.version, capabilities: ['groups.list', 'groups.info', 'groups.channels.info', 'groups.open', 'groups.send', 'groups.features', 'groups.watch', 'groups.unwatch', 'groups.audience', 'groups.rights.answer', 'groups.bots.reply.checked', 'groups.rights.read'] } }
      if (op === 'groups.list') return { result: { groups: Object.keys(state).map(row) } }
      const code = state[input.groupId!]
      if (code) return { error: code }
      if (op === 'groups.features') return { result: { methods: ['groups.rights.read'] } }
      if (op === 'groups.watch') return { result: { groupId: input.groupId, watchId: String(requests.length), revision: '1', channels: input.channelIds!.map((channelId) => ({ channelId, place: 'p', head: '4' })) } }
      if (op === 'groups.unwatch') return { result: { groupId: input.groupId, unwatched: true } }
      // A refusal is an answer of its server as well.
      return { error: 'server_update_required' }
    }
    const invalidate = vi.fn()
    const groups = new GroupService('p', 'home', invalidate, () => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        kill: () => child.emit('close'),
        stdin: new Writable({
          write(bytes: Buffer, _encoding, done) {
            const { id, op, input } = JSON.parse(bytes.subarray(5).toString())
            requests.push({ op, groupId: input.groupId })
            done()
            void Promise.resolve(held?.(op, input)).then(() => child.stdout.emit('data', Buffer.from(jsonFrame({ re: id, ...answer(op, input) }))))
          }
        })
      })
      return child as never
    })
    const answers: string[] = []
    groups.onAnswers = (groupId) => void answers.push(groupId)
    const lists = () => invalidate.mock.calls.filter(([reason]) => reason === 'list').length
    /** How often a Group was asked for, apart from the list. */
    const asked = (groupId: string) => requests.filter((one) => one.groupId === groupId).length
    return { groups, state, requests, answers, lists, asked }
  }
  const passes = async (ms: number) => {
    for (let left = ms; left > 0; left -= SECOND) {
      await vi.advanceTimersByTimeAsync(Math.min(left, SECOND))
      for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve))
    }
  }

  it.each(['unavailable', 'busy'])('says that a Group listed as %s is back, with no channel open and no press', async (code) => {
    const t = setup({ [A]: code, [B]: undefined })
    await t.groups.call('groups.list', {})
    await passes(2 * MINUTE)
    expect(t.lists()).toBe(0)
    t.state[A] = undefined
    await passes(15 * SECOND)
    expect(t.lists()).toBe(1)
    expect(t.answers).toEqual([A])
    const { length } = t.requests
    await passes(10 * MINUTE)
    expect(t.requests).toHaveLength(length)
    expect(t.asked(B)).toBe(0)
    await t.groups.close()
  })

  it.each<[string, (groups: GroupService) => Promise<unknown>]>([
    ['a list', (groups) => groups.call('groups.list', {})],
    ['a bot', (groups) => groups.managed('groups.features', { groupId: A }).catch(() => undefined)]
  ])('says that a Group is back once its own server took its address again from one it does not trust, heard from %s', async (_, first) => {
    // Another server answers at the Group's address: the client refuses it, and that is no answer of the Group's server.
    const t = setup({ [A]: 'trust_failed' })
    await first(t.groups)
    await passes(2 * MINUTE)
    expect(t.asked(A)).toBeGreaterThan(2)
    expect(t.lists()).toBe(0)
    expect(t.answers).toEqual([])
    t.state[A] = undefined
    await passes(15 * SECOND)
    expect(t.lists()).toBe(1)
    expect(t.answers).toEqual([A])
    const { length } = t.requests
    await passes(10 * MINUTE)
    expect(t.requests).toHaveLength(length)
    await t.groups.close()
  })

  it.each(['access_denied', 'server_update_required', 'update_required', 'pass_required'])('asks nothing for a Group listed as %s, also while another one is silent', async (code) => {
    const t = setup({ [A]: code, [B]: 'unavailable' })
    await t.groups.call('groups.list', {})
    await passes(10 * MINUTE)
    expect(t.asked(A)).toBe(0)
    expect(t.asked(B)).toBeGreaterThan(10)
    await t.groups.close()
  })

  it('stops asking for a Group that was taken from the person or needs an update meanwhile, and has the row say so', async () => {
    for (const code of ['access_denied', 'server_update_required']) {
      const t = setup({ [A]: 'unavailable' })
      await t.groups.call('groups.list', {})
      await passes(MINUTE)
      t.state[A] = code
      await passes(10 * SECOND)
      expect(t.lists()).toBe(1)
      await t.groups.call('groups.list', {})
      const asked = t.asked(A)
      await passes(10 * MINUTE)
      expect(t.asked(A)).toBe(asked)
      await t.groups.close()
    }
  })

  it.each<[string, (groups: GroupService) => Promise<unknown>]>([
    ['a bot', (groups) => groups.managed('groups.features', { groupId: A })],
    ['a live connection', (groups) => groups.watch({ groupId: A, channelIds: [CHANNEL] }, 'w1', () => undefined)],
    ['a list', (groups) => groups.call('groups.list', {})]
  ])('says it at once when a request of %s works before the timer asks', async (_, request) => {
    const t = setup({ [A]: 'unavailable' })
    await t.groups.call('groups.list', {})
    await passes(10 * MINUTE)
    t.state[A] = undefined
    await request(t.groups)
    await passes(1)
    expect(t.answers).toEqual([A])
    expect(t.lists()).toBe(1)
    await t.groups.close()
  })

  it('hears from a bot that a server is off when no window ever listed the Groups', async () => {
    const t = setup({ [A]: 'unavailable' })
    await expect(t.groups.managed('groups.features', { groupId: A })).rejects.toMatchObject({ code: 'unavailable' })
    await passes(2 * MINUTE)
    t.state[A] = undefined
    await passes(15 * SECOND)
    expect(t.answers).toEqual([A])
    await t.groups.close()
  })

  it('tells a bot what it may do as soon as the live connection is made again, as when a window joins it', async () => {
    let go = () => {}
    const waits = new Promise<void>((resolve) => (go = resolve))
    const t = setup({ [A]: undefined }, (op, input) => (op === 'groups.watch' && input.channelIds!.length === 2 ? waits : undefined))
    await t.groups.watch({ groupId: A, channelIds: [CHANNEL] }, 'bot', () => undefined)
    const window = t.groups.watch({ groupId: A, channelIds: [CHANNEL, hex(0xc2)] }, 'window', () => undefined)
    await passes(1)
    const rights = t.groups.responderRights(A)
    rights.catch(() => undefined)
    await passes(1)
    go()
    await window
    await expect(rights).resolves.toMatchObject({ mode: 'checked' })
    expect((await rights).still()).toBe(true)
    await t.groups.close()
  })

  it('tells a bot what it may do as soon as another one started the live connection, also when that began after it asked', async () => {
    for (const first of ['watch', 'rights']) {
      let go = () => {}
      const waits = new Promise<void>((resolve) => (go = resolve))
      const t = setup({ [A]: undefined }, (op) => (op === (first === 'watch' ? 'groups.watch' : 'groups.features') ? waits : undefined))
      const watch = () => t.groups.watch({ groupId: A, channelIds: [CHANNEL] }, 'other bot', () => undefined)
      const early = first === 'watch' ? watch() : undefined
      if (early) await passes(1)
      const rights = t.groups.responderRights(A)
      rights.catch(() => undefined)
      await passes(1)
      const live = early ?? watch()
      await passes(1)
      go()
      await live
      await expect(rights, first).resolves.toMatchObject({ mode: 'checked' })
      expect((await rights).still(), first).toBe(true)
      await t.groups.close()
    }
  })

  it('asks for nothing of an account that left', async () => {
    const t = setup({ [A]: 'unavailable' })
    await t.groups.call('groups.list', {})
    await t.groups.retire()
    const { length } = t.requests
    await passes(10 * MINUTE)
    expect(t.requests).toHaveLength(length)
    await t.groups.close()
  })
})
