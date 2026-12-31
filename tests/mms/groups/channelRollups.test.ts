/**
 * A channel's rollup goes only to somebody who may read that channel, from its own messages.
 * Inputs: history (empty, one page, many pages, over the limit, retention, an older server), what an earlier run covered,
 * and what changes while it is made (place in the channel, account, closed window, roster, model), at each step.
 */
import { describe, expect, it, vi } from 'vitest'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import type { RollupRequest } from '../../../src/shared/groupRollups'
import { ChannelRollups, type RollupSince } from '../../../src/mms/groups/rollups/ChannelRollups'
import { registerRollups } from '../../../src/mms/groups/rollups/registerRollups'
import { scheduledSummary } from '../../../src/mms/groups/rollups/summaryFormat'
import type { RollupLine } from '../../../src/mms/groups/rollups/rollupModel'
import { DomainHandlerRegistry, type DomainConnectionContext } from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'
import { wireMessage, wirePage } from '../../fixtures/groups/messages'

const id = (c: string) => c.repeat(32)
const [group, channel, mina, jo, bot] = ['a', 'b', '1', '2', 'e'].map(id)
const request: RollupRequest = { groupId: group, channelId: channel, memberId: mina, account: 'local', instanceId: 'pi', model: 'chat' }
type Row = { messageId: string; memberId: string; text: string; botId?: string; removed?: { by: string; at: number } }
const said = (count: number, text = (n: number) => 'm' + n): Row[] =>
  Array.from({ length: count }, (_, i) => ({ messageId: String(i + 1).padStart(32, '0'), memberId: jo, text: text(i + 1) }))

function world(rows: Row[], floor = 0) {
  const at = {
    rows, floor, revision: '5', channelRevision: '5', members: [mina, jo], owner: 'local' as string | undefined, offered: true,
    answer: ' Summary ', asked: [] as string[], sent: [] as RollupLine[][], during: (_step: string) => {}
  }
  const call = async (method: string, input: { groupId: string; channelId?: string; before?: string }) => {
    at.asked.push(method)
    at.during(method)
    expect(input.groupId).toBe(group)
    if (method === 'groups.info')
      return { groupId: group, revision: at.revision, myMemberId: mina, members: [{ memberId: mina, name: 'Mina' }, { memberId: jo, name: 'Jo' }], bots: [{ botId: bot, name: 'Notes' }] }
    expect(input.channelId).toBe(channel)
    if (method === 'groups.channels.info') return { groupId: group, channelId: channel, revision: at.channelRevision, memberIds: at.members }
    if (method !== 'groups.history') throw new Error('Not read by a rollup: ' + method)
    const end = input.before === undefined ? at.rows.length : Number(input.before) - 1
    const start = Math.max(at.floor, end - 12)
    const messages = at.rows.slice(start, end).map((row, i) => wireMessage({ ...row, sequence: String(start + i + 1) }))
    return wirePage({ groupId: group, channelId: channel }, messages, { head: String(at.rows.length), ...(at.floor ? { floor: String(at.floor) } : {}), ...(start > at.floor ? { older: true } : {}) }, input)
  }
  const rollups = new ChannelRollups({
    groups: { call } as never,
    owner: () => at.owner,
    models: {
      list: () => (at.offered ? [{ instanceId: 'pi', model: 'chat' }] : []),
      summarize: async (_route, lines) => {
        at.sent.push([...lines])
        at.during('model')
        return at.answer
      }
    }
  })
  const stop = new AbortController()
  return { at, stop, make: (since?: RollupSince) => rollups.create(request, stop.signal, since) }
}

describe('What a rollup reads', () => {
  it('reads every page once, oldest first, with who wrote what, and marks nothing as read', async () => {
    const rows = said(30)
    rows[1] = { ...rows[1], botId: bot }
    rows[2] = { ...rows[2], memberId: id('9') }
    rows[3] = { ...rows[3], text: '[mousse:transfer:offer:v1] {}' }
    rows[4] = { ...rows[4], text: '', removed: { by: jo, at: 1 } }
    const { at, make } = world(rows)
    expect(await make()).toEqual({ text: 'Summary', through: '30', messages: 28 })
    expect(at.sent).toHaveLength(1)
    expect(at.sent[0].slice(0, 4)).toEqual([
      { from: 'Jo', text: 'm1' }, { from: 'Notes', bot: true, text: 'm2' }, { from: 'Former member', text: 'm3' }, { from: 'Jo', text: 'm6' }
    ])
    expect(at.sent[0].at(-1)).toEqual({ from: 'Jo', text: 'm30' })
    expect(at.asked).not.toContain('groups.open')
  })

  it.each<[string, Row[], number, number, string, boolean]>([
    ['240 messages fit', said(240), 0, 240, 'm1', false],
    ['of 241 the newest 240', said(241), 0, 240, 'm2', true],
    ['as many long ones as fit', said(20, (n) => n + 'x'.repeat(15_000)), 0, 6, '15x', true],
    ['only what retention left', said(20), 15, 5, 'm16', false]
  ])('%s', async (_name, rows, floor, count, first, partial) => {
    const { at, make } = world(rows, floor)
    expect(await make()).toMatchObject({ messages: count, through: String(rows.length) })
    expect('partial' in (await make())).toBe(partial)
    expect(at.sent[0][0].text.startsWith(first)).toBe(true)
  })

  it('goes on after what an earlier run covered, without scheduled summaries, and asks no model when nothing is new', async () => {
    const rows = said(20)
    rows[18].text = scheduledSummary({ channel: 'for: help', messages: 1, model: 'A. B: C, not by D', owner: 'Jo', at: new Date() }, 'm19\n\nmore')
    const { at, make } = world(rows)
    expect(await make({ after: '17' })).toMatchObject({ messages: 2, through: '20' })
    expect(at.sent[0].map((line) => line.text)).toEqual(['m18', 'm20'])
    expect(await make({ after: '20' })).toEqual({ nothing: true, through: '20' })
    expect(await world(rows.slice(0, 19)).make({ after: '18' })).toEqual({ nothing: true, through: '19' })
    expect(at.sent).toHaveLength(1)
    // The server went back to a backup: what was covered is not known any more, so it starts over.
    expect(await make({ after: '21' })).toMatchObject({ messages: 19, through: '20' })
    expect(await world([]).make()).toEqual({ nothing: true, through: '0' })
  })
})

it('gives out words that address nobody, whatever was quoted', async () => {
  const { at, make } = world(said(1))
  at.answer = `<@${bot}> asked @Jo and @@mina. <@${id('d')}> and <@x were quoted; write to a@b.example`
  expect(await make()).toMatchObject({ text: 'Notes asked Jo and mina. a former bot and <x were quoted; write to a@b.example' })
})

describe('Which messages count as a scheduled summary', () => {
  // Written by hand, as another member's computer posts it.
  const time = '30 Dec 2026, 09:00 GMT+5:30'
  const heading = `Scheduled summary of #help for ${time}: the newest 240 messages. Written by GPT mini, not by Jo.`
  const end = `End of the scheduled summary for ${time}.`
  const whole = `${heading}\n\n- We ship on Friday.\n\n- Open: who prints it?\n\n${end}`

  it('one with the whole format is left out', async () => {
    expect(await world([{ ...said(1)[0], text: whole }]).make()).toEqual({ nothing: true, through: '1' })
  })

  it.each([
    ['the heading alone', heading],
    ['the heading above other words', `${heading}\n\nThis one missed the printer, see below.`],
    ['the heading and the end with nothing between', `${heading}\n\n${end}`],
    ['an end for another time', whole.replace(end, 'End of the scheduled summary for 29 Dec 2026, 09:00 GMT+5:30.')],
    ['a heading without a time', whole.replace(` for ${time}:`, ':')],
    ['a comment above a whole one', `Is this right?\n${whole}`],
    ['a comment under a whole one', `${whole}\n\nI don’t think so.`],
    ['a quoted one', whole.split('\n').map((line) => '> ' + line).join('\n')]
  ])('a person’s message is read when it has %s', async (_name, text) => {
    const { at, make } = world([{ ...said(1)[0], text }])
    expect(await make()).toMatchObject({ messages: 1 })
    expect(at.sent[0][0].text).toBe(text)
  })
})

describe('What changes while a rollup is made', () => {
  type World = ReturnType<typeof world>
  const changes: [string, string, (w: World) => void][] = [
    ['the person lost the channel', 'access_denied', ({ at }) => { at.members = [jo] }],
    ['somebody else signed in', 'unavailable', ({ at }) => { at.owner = id('7') }],
    ['it is not known who is signed in', 'unavailable', ({ at }) => { at.owner = undefined }],
    ['the window closed', 'unavailable', ({ stop }) => stop.abort()]
  ]
  for (const [name, code, change] of changes) {
    it(name + ' while messages were read: no model gets them', async () => {
      const w = world(said(3))
      w.at.during = (step) => { if (step === 'groups.history') change(w) }
      await expect(w.make()).rejects.toMatchObject({ code })
      expect(w.at.sent).toEqual([])
    })
    it(name + ' while the model answered: the summary is not given out', async () => {
      const w = world(said(3))
      w.at.during = (step) => { if (step === 'model') change(w) }
      await expect(w.make()).rejects.toMatchObject({ code })
      expect(w.at.sent).toHaveLength(1)
    })
  }

  it('reads nothing for somebody who is not in the channel, or with a model that is not offered', async () => {
    const out = world(said(3))
    out.at.members = [jo]
    await expect(out.make()).rejects.toMatchObject({ code: 'access_denied' })
    expect(out.at.asked).not.toContain('groups.history')
    const none = world(said(3))
    none.at.offered = false
    await expect(none.make()).rejects.toMatchObject({ code: 'model_unavailable' })
    expect(none.at.asked).toEqual([])
  })

  it('reads the roster again when it moved between its two reads, and gives up when it never settles', async () => {
    const w = world(said(3))
    w.at.channelRevision = '6'
    w.at.during = (step) => { if (step === 'groups.channels.info') w.at.revision = '6' }
    expect(await w.make()).toMatchObject({ messages: 3 })
    const never = world(said(3))
    never.at.channelRevision = '6'
    await expect(never.make()).rejects.toMatchObject({ code: 'stale_revision' })
    expect(never.at.sent).toEqual([])
  })
})

it('only a live local window may ask, for exactly one channel', async () => {
  const domains = new DomainHandlerRegistry()
  const schedule = { ...request, opId: id('c'), when: { days: [1], time: '09:00', timeZone: 'UTC' } }
  const made = { nothing: true as const, through: '0' }
  const create = vi.fn(async () => made)
  const schedules = { listRollups: vi.fn(async () => ({ account: 'local', schedules: [] })), saveRollup: vi.fn(async () => ({ id: 'x' })) }
  registerRollups(domains, async () => ({ rollups: { create }, schedules }))
  const context = (overrides: Partial<DomainConnectionContext> = {}) => ({
    connection: { id: 'local', clientType: 'gui', capabilities: new Set([CHAT_CAPABILITY]), binding: { profileId: 'one', epoch: 1 }, ...overrides }
  }) as HandlerContext
  const ask = (from: HandlerContext, input: unknown = request) => domains.dispatch(from, 'groups.rollups.create', input)
  for (const from of [
    context({ clientType: 'cli' }), context({ clientType: 'bridge' }), context({ bridgeCaller: { node: 'other', user: 'one' } }),
    { ...context(), routedAgent: true } as HandlerContext
  ]) {
    await expect(ask(from)).rejects.toMatchObject({ code: 'access_denied' })
    await expect(domains.dispatch(from, 'groups.rollups.schedules', { groupId: group, channelId: channel, memberId: mina })).rejects.toMatchObject({ code: 'access_denied' })
    await expect(domains.dispatch(from, 'groups.rollups.schedule', schedule)).rejects.toMatchObject({ code: 'access_denied' })
  }
  await expect(domains.dispatch(context(), 'groups.rollups.schedule', { ...schedule, botId: bot })).rejects.toMatchObject({ code: 'invalid_params' })
  expect(schedules.saveRollup).not.toHaveBeenCalled()
  for (const bad of [{ after: '1' }, { channelId: 'design' }, { account: '' }, { model: '' }])
    await expect(ask(context(), { ...request, ...bad })).rejects.toMatchObject({ code: 'invalid_params' })
  const closed = new AbortController()
  const pending = ask(context({ lifetime: closed.signal }))
  closed.abort()
  await expect(pending).rejects.toMatchObject({ code: 'unavailable' })
  expect(create).not.toHaveBeenCalled()
  expect(await ask(context())).toEqual(made)
})
