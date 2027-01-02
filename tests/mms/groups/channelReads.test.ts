/**
 * A bot reads another channel only as its owner approved, and only while nobody learns through it what the card did not say.
 * Inputs: the approval (none, one, taken away, repeated, after a restart), who is in either channel (owner, bot, others, another
 * bot's owner), the account, a Group that changes or fails at each read, and an approval file that can't be opened.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import type { GroupSetupPlan } from '../../../src/shared/groupSetup'
import { createChannelAccessSection } from '../../../src/mms/groups/access/accessSection'
import { ChannelReads, type ReadApproval } from '../../../src/mms/groups/access/ChannelReads'
import { registerAccess } from '../../../src/mms/groups/access/registerAccess'
import type { SetupStepRun } from '../../../src/mms/groups/setup/section'
import { DomainHandlerRegistry, DomainRpcError, type DomainConnectionContext } from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'
import { wireMessage, wirePage } from '../../fixtures/groups/messages'
import { osVault } from './sealedFolder'

const id = (c: string) => c.repeat(32)
const [GROUP, HQ, DESIGN, GROWTH, ME, ANN, BO, LEAD, OTHER] = ['a', 'b', 'c', 'd', '1', '2', '3', 'e', 'f'].map(id)
const no = (code: string) => new DomainRpcError(code, code)
type Row = { memberId: string; botId?: string; text: string }

let root: string
let at: ReturnType<typeof world>
let account: string | undefined
let vault: ReturnType<typeof osVault>
let changed: ReturnType<typeof vi.fn>

function world() {
  const state = {
    revision: 5,
    me: ME,
    members: new Map([[ME, 'Me'], [ANN, 'Ann'], [BO, 'Bo']]),
    bots: new Map([[LEAD, { owner: ME, inactive: false }]]),
    channels: new Map([
      [HQ, { name: 'hq', memberIds: [ME], botIds: [LEAD] }],
      [DESIGN, { name: 'design', memberIds: [ME, ANN], botIds: [] as string[] }],
      [GROWTH, { name: 'growth', memberIds: [ME, BO], botIds: [] as string[] }]
    ]),
    rows: new Map<string, Row[]>([[DESIGN, [{ memberId: ANN, text: 'logo is ready' }]], [GROWTH, [{ memberId: ME, text: 'my own note' }]]]),
    asked: [] as string[],
    /** Before an answer is made, and after it: a throw there loses the answer. */
    before: (_method: string, _channelId?: string): void => {},
    after: (_method: string): void => {}
  }
  const call = async (method: string, input: any, _signal?: unknown, _chat?: boolean, guard?: { still(): boolean }) => {
    if (guard && !guard.still()) throw no('withdrawn')
    state.before(method, input.channelId)
    state.asked.push(method)
    const answer = reply(method, input)
    state.after(method)
    return structuredClone(answer)
  }
  const reply = (method: string, input: any) => {
    const revision = String(state.revision)
    if (method === 'groups.info') return {
      groupId: GROUP, revision, myMemberId: state.me, channels: [...state.channels].map(([channelId, { name }]) => ({ channelId, name })),
      members: [...state.members].map(([memberId, name]) => ({ memberId, name, role: 'member' })),
      bots: [...state.bots].map(([botId, { owner, inactive }]) => ({ botId, name: 'Bot ' + botId[0], ownerMemberId: owner, online: true, ...(inactive ? { inactive: true } : {}) }))
    }
    const channel = state.channels.get(input.channelId)
    if (!channel?.memberIds.includes(state.me)) throw no('access_denied')
    if (method === 'groups.channels.info')
      return { groupId: GROUP, channelId: input.channelId, revision, isGeneral: false, unread: 0, canManage: true, adminsOnly: false, muted: false, ...channel }
    if (method === 'groups.channels.update') {
      if (input.expectedRevision !== revision) throw no('stale_revision')
      Object.assign(channel, { memberIds: input.memberIds, botIds: input.botIds })
      return { revision: String(++state.revision), channelId: input.channelId }
    }
    if (method !== 'groups.history') throw new Error('Not used here: ' + method)
    const rows = state.rows.get(input.channelId) ?? []
    const end = input.before === undefined ? rows.length : Math.min(rows.length, Number(BigInt(input.before) - 1n))
    const start = Math.max(0, end - 12)
    const messages = rows.slice(start, end).map((row, i) => wireMessage({ ...row, messageId: id('9'), sequence: String(start + i + 1) }))
    return wirePage({ groupId: GROUP, channelId: input.channelId }, messages, { head: String(rows.length), ...(start ? { older: true } : {}) }, input)
  }
  return Object.assign(state, { groups: { call } as never })
}

const open = () => new ChannelReads({ groups: at.groups, owner: () => account, root: join(root, 'access'), codec: () => vault, changed })
const approval = (more: Partial<ReadApproval> = {}): ReadApproval => ({
  account: 'local', groupId: GROUP, memberId: ME, botId: LEAD, channelId: HQ, channelIds: [DESIGN, GROWTH], also: [], opId: 'op-1', ...more
})
const yes = () => true
const approved = async (more?: Partial<ReadApproval>) => {
  const reads = open()
  await reads.approve(approval(more), yes)
  return reads
}
const words = (reads: ChannelReads) => reads.words(GROUP, LEAD, String(at.revision), yes)

beforeEach(() => {
  root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'reads-'))
  at = world()
  account = 'local'
  vault = osVault()
  changed = vi.fn()
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('Which channels a bot may read', () => {
  it('its own, and others only once its owner approved each', async () => {
    const reads = open()
    expect(await reads.mayRead(GROUP, LEAD, HQ)).toBe(true)
    expect(await reads.mayRead(GROUP, LEAD, DESIGN)).toBe(false)
    expect(await words(reads)).toBeUndefined()
    await reads.approve(approval({ channelIds: [DESIGN] }), yes)
    expect(await reads.mayRead(GROUP, LEAD, DESIGN)).toBe(true)
    expect(await reads.mayRead(GROUP, LEAD, GROWTH)).toBe(false)
    expect(await reads.mayRead(GROUP, OTHER, DESIGN)).toBe(false)
    expect(await reads.readable(GROUP, LEAD)).toEqual([DESIGN])
  })

  it.each<[string, () => void]>([
    ['the owner is taken out of it', () => { at.channels.get(DESIGN)!.memberIds = [ANN] }],
    ['the owner is taken out of the bot’s channel', () => { at.channels.get(HQ)!.memberIds = [ANN] }],
    ['someone who can’t read it joins the bot’s channel', () => { at.channels.get(HQ)!.memberIds.push(BO) }],
    ['a bot of someone who can’t read it joins the bot’s channel', () => {
      at.bots.set(OTHER, { owner: BO, inactive: false })
      at.channels.get(HQ)!.botIds.push(OTHER)
    }],
    ['the bot leaves its channel', () => { at.channels.get(HQ)!.botIds = [] }],
    ['the bot is removed', () => { at.bots.delete(LEAD) }],
    ['the bot is inactive', () => { at.bots.get(LEAD)!.inactive = true }],
    ['the bot is someone else’s', () => { at.bots.get(LEAD)!.owner = ANN }],
    ['this person joined again as another member', () => {
      at.me = ANN
      at.channels.get(HQ)!.memberIds.push(ANN)
    }]
  ])('no more once %s', async (_, happens) => {
    const reads = await approved({ channelIds: [DESIGN] })
    happens()
    at.revision++
    expect(await reads.mayRead(GROUP, LEAD, DESIGN)).toBe(false)
    expect(await reads.readable(GROUP, LEAD)).toEqual([])
    const given = await words(reads).catch((error) => error.code)
    expect(JSON.stringify(given ?? '')).not.toContain('logo')
  })

  it('still when someone joins who reads both, or whom the card named', async () => {
    at.channels.get(HQ)!.memberIds.push(ANN, BO)
    const reads = open()
    await expect(reads.approve(approval({ channelIds: [DESIGN] }), yes)).rejects.toMatchObject({ code: 'access_denied', message: 'Bo is in #hq and can’t read #design.' })
    expect(reads.pin(GROUP, LEAD)).toBeUndefined()
    // Named for one channel, not for another one approved before or after.
    await reads.approve(approval({ channelIds: [DESIGN], also: [{ memberId: BO, name: 'Bo' }] }), yes)
    expect(await reads.readable(GROUP, LEAD)).toEqual([DESIGN])
    await expect(reads.approve(approval({ channelIds: [GROWTH], opId: 'op-2' }), yes)).rejects.toMatchObject({ code: 'access_denied' })
  })

  it('takes nobody for the person on the card who only has their name, or lost it', async () => {
    at.channels.get(HQ)!.memberIds.push(BO)
    const also = [{ memberId: BO, name: 'Bo' }]
    at.members.set(BO, 'Boris')
    await expect(open().approve(approval({ channelIds: [DESIGN], also }), yes)).rejects.toMatchObject({ code: 'access_denied' })
    at.members.set(BO, 'Bo').set(ANN, 'Bo')
    await expect(open().approve(approval({ channelIds: [DESIGN], also }), yes)).rejects.toMatchObject({ code: 'access_denied' })
  })

  it.each(['groups.info', 'groups.channels.info'])('is not known, and never yes, while %s fails or the Group keeps changing', async (method) => {
    const reads = await approved()
    at.before = (asked) => { if (asked === method) throw no('offline') }
    await expect(reads.mayRead(GROUP, LEAD, DESIGN)).rejects.toMatchObject({ code: 'offline' })
    at.before = (asked) => { if (asked === 'groups.channels.info') at.revision++ }
    await expect(reads.mayRead(GROUP, LEAD, DESIGN)).rejects.toMatchObject({ code: 'cannot_check' })
  })

  it('is asked for the account that approved it only', async () => {
    const reads = await approved()
    account = 'someone'
    expect(await reads.mayRead(GROUP, LEAD, DESIGN)).toBe(false)
    expect(reads.list(GROUP)).toEqual({ account: 'someone', bots: [] })
    account = undefined
    await expect(reads.mayRead(GROUP, LEAD, DESIGN)).rejects.toMatchObject({ code: 'unavailable' })
  })
})

describe('Approving and taking away', () => {
  it('a repeated approval never brings back what its owner took away, also after a restart', async () => {
    const reads = await approved()
    const before = reads.pin(GROUP, LEAD)
    reads.revoke({ groupId: GROUP, account: 'local', botId: LEAD, channelId: DESIGN })
    expect(reads.pin(GROUP, LEAD)).not.toBe(before)
    expect(changed).toHaveBeenLastCalledWith(GROUP)
    for (const now of [reads, open()]) {
      await now.approve(approval(), yes)
      expect(await now.readable(GROUP, LEAD)).toEqual([GROWTH])
    }
    await expect(open().approve(approval({ channelIds: [DESIGN] }), yes)).rejects.toMatchObject({ code: 'id_conflict' })
    // A new card does, and is not taken for the first one.
    await reads.approve(approval({ opId: 'op-2' }), yes)
    expect(await reads.readable(GROUP, LEAD)).toEqual([DESIGN, GROWTH])
    expect(reads.pin(GROUP, LEAD)).not.toBe(before)
  })

  it('adds to what was approved for the same channel, and starts over when the bot answers in another', async () => {
    const reads = await approved({ channelIds: [DESIGN] })
    await reads.approve(approval({ channelIds: [GROWTH], opId: 'op-2' }), yes)
    expect(await reads.readable(GROUP, LEAD)).toEqual([DESIGN, GROWTH])
    at.channels.get(GROWTH)!.botIds.push(LEAD)
    at.channels.get(GROWTH)!.memberIds = [ME]
    await reads.approve(approval({ channelId: GROWTH, channelIds: [HQ], opId: 'op-3' }), yes)
    expect(await reads.readable(GROUP, LEAD)).toEqual([HQ])
  })

  it('writes nothing when the yes ended while the Group was read, or the Group could not be read', async () => {
    const reads = open()
    let still = true
    at.after = (method) => { if (method === 'groups.channels.info') still = false }
    await expect(reads.approve(approval(), () => still)).rejects.toMatchObject({ code: 'withdrawn' })
    at.after = () => { throw no('timeout') }
    await expect(reads.approve(approval(), yes)).rejects.toMatchObject({ code: 'timeout' })
    expect(reads.list(GROUP).bots).toEqual([])
    at.after = () => {}
    await reads.approve(approval(), yes)
    expect(reads.list(GROUP).bots).toHaveLength(1)
  })

  it('stops at once also when that can’t be saved, and says so', async () => {
    const reads = await approved({ channelIds: [DESIGN] })
    const ask = { groupId: GROUP, account: 'local', botId: LEAD, channelId: DESIGN }
    vault.osProtected = () => false
    expect(() => reads.revoke(ask)).toThrow(expect.objectContaining({ code: 'unprotected' }))
    expect(changed).toHaveBeenCalledTimes(2)
    expect(await reads.mayRead(GROUP, LEAD, DESIGN)).toBe(false)
    expect(() => reads.revoke({ ...ask, account: 'other' })).toThrow(expect.objectContaining({ code: 'stale_revision' }))
  })

  it('takes a file it can’t open for neither no approval nor any, and keeps nothing readable in it', async () => {
    await approved()
    const folder = join(root, 'access')
    const [file] = readdirSync(folder)
    expect(readFileSync(join(folder, file!)).toString('latin1')).not.toContain(DESIGN)
    vault = osVault('someone else')
    const reads = open()
    await expect(reads.mayRead(GROUP, LEAD, DESIGN)).rejects.toMatchObject({ code: 'storage_unavailable' })
    expect(() => reads.pin(GROUP, LEAD)).toThrow(expect.objectContaining({ code: 'storage_unavailable' }))
    await expect(reads.approve(approval({ opId: 'op-2' }), yes)).rejects.toMatchObject({ code: 'storage_unavailable' })
    // Leaving the Group needs no vault.
    reads.left(GROUP)
    expect(readdirSync(folder)).toEqual([])
    expect(await reads.mayRead(GROUP, LEAD, DESIGN)).toBe(false)
  })
})

describe('What a bot is given of other channels', () => {
  it('each channel’s newest messages with who wrote them, and whether others did', async () => {
    const reads = await approved()
    const given = await words(reads)
    expect(given!.others).toBe(true)
    expect(given!.text.split('\n').slice(1).map((line) => JSON.parse(line))).toEqual([
      { channel: 'design', messages: 1 }, { from: 'Ann', text: 'logo is ready' },
      { channel: 'growth', messages: 1 }, { from: 'Me', text: 'my own note' }
    ])
    reads.revoke({ groupId: GROUP, account: 'local', botId: LEAD, channelId: DESIGN })
    expect(await words(reads)).toMatchObject({ carries: true, others: false })
    at.rows.clear()
    // Without a message its name is told still, and so is that a channel can't be read.
    expect(await words(reads)).toMatchObject({ carries: true, others: false, text: expect.stringContaining('growth') })
    at.channels.get(GROWTH)!.memberIds = [BO]
    at.revision++
    expect(await words(reads)).toMatchObject({ carries: true, others: false, text: expect.not.stringContaining('growth') })
  })

  it("takes handoff work or results under the owner's name for others' words", async () => {
    const reads = await approved({ channelIds: [GROWTH] })
    expect(await words(reads)).toMatchObject({ others: false, people: false })
    for (const text of [`Make a page\n\n(Handoff ${id('9')})`, `It is made\n\n(Handoff result ${id('8')})`]) {
      at.rows.set(GROWTH, [{ memberId: ME, text: 'my own note' }, { memberId: ME, text }])
      expect(await words(reads)).toMatchObject({ others: true, people: true })
    }
  })

  it('says when older messages were left out', async () => {
    at.rows.set(DESIGN, Array.from({ length: 25 }, (_, i) => ({ memberId: ANN, text: 'm' + (i + 1) })))
    const reads = await approved({ channelIds: [DESIGN] })
    const lines = (await words(reads))!.text.split('\n').slice(1).map((line) => JSON.parse(line))
    expect(lines[0]).toEqual({ channel: 'design', messages: 24, older: true })
    expect(lines[1].text).toBe('m2')
    expect(lines.at(-1).text).toBe('m25')
  })

  it('a channel whose newest message is too long for its share is told of, and so counts as told', async () => {
    const many = Array.from({ length: 20 }, (_, i) => (i + 32).toString(16).padStart(32, '0'))
    for (const [i, channelId] of many.entries()) {
      at.channels.set(channelId, { name: 'team-' + i, memberIds: [ME], botIds: [] })
      at.rows.set(channelId, [{ memberId: ME, text: 'x'.repeat(4000) }])
    }
    const given = (await words(await approved({ channelIds: many })))!
    expect(given.text).toContain(JSON.stringify({ channel: 'team-0', messages: 0, older: true }))
    expect(given).toMatchObject({ carries: true, others: false })
  })

  it('and they go into another channel only if everyone there may read all of them', async () => {
    const reads = open()
    expect(await reads.mayCarry(GROUP, LEAD, GROWTH)).toBe(true)
    await reads.approve(approval({ channelIds: [DESIGN] }), yes)
    // Bo reads #growth and not #design.
    expect(await reads.mayCarry(GROUP, LEAD, GROWTH)).toBe(false)
    expect(await reads.mayCarry(GROUP, LEAD, DESIGN)).toBe(true)
    at.channels.get(DESIGN)!.memberIds.push(BO)
    expect(await reads.mayCarry(GROUP, LEAD, GROWTH)).toBe(true)
    at.before = () => { throw no('offline') }
    await expect(reads.mayCarry(GROUP, LEAD, GROWTH)).rejects.toMatchObject({ code: 'offline' })
  })

  it('nothing at all when the Group or the approval changes while it reads', async () => {
    const reads = await approved()
    await expect(reads.words(GROUP, LEAD, '4', yes)).rejects.toMatchObject({ code: 'withdrawn' })
    expect(at.asked).not.toContain('groups.history')
    const asked = String(at.revision)
    at.after = (method) => { if (method === 'groups.history') at.revision = 6 }
    await expect(reads.words(GROUP, LEAD, asked, yes)).rejects.toMatchObject({ code: 'withdrawn' })
    at.after = (method) => { if (method === 'groups.history') reads.revoke({ groupId: GROUP, account: 'local', botId: LEAD, channelId: GROWTH }) }
    await expect(words(reads)).rejects.toMatchObject({ code: 'withdrawn' })
  })
})

describe('The bot that made the Group, asked by its owner', () => {
  const as = (still = yes) => ({ memberId: ME, channelId: HQ, still })
  const given = async (reads: ChannelReads, still?: () => boolean) =>
    (await reads.words(GROUP, LEAD, String(at.revision), yes, as(still)))!.text.split('\n').slice(1).map((line) => JSON.parse(line).channel).filter(Boolean)

  it('reads each channel its owner can at that moment, also one made later, whoever reads its own', async () => {
    const reads = open()
    // Bo reads #hq and not #design.
    at.channels.get(HQ)!.memberIds.push(BO)
    expect(await given(reads)).toEqual(['design', 'growth'])
    at.channels.set(OTHER, { name: 'legal', memberIds: [ME], botIds: [] })
    at.channels.get(GROWTH)!.memberIds = [BO]
    at.revision++
    const words = await reads.words(GROUP, LEAD, String(at.revision), yes, as())
    expect(words!.text).toContain('"legal"')
    expect(words!.text).not.toContain('growth')
    expect(words).toMatchObject({ carries: true, others: true })
    // It is not kept, so the next question of anyone else has nothing of it.
    expect(await reads.words(GROUP, LEAD, String(at.revision), yes)).toBeUndefined()
    expect(await reads.mayRead(GROUP, LEAD, DESIGN)).toBe(false)
  })

  it('gets nothing once that ended, before a read or during one, or when the Group moved on', async () => {
    const reads = open()
    await expect(given(reads, () => false)).rejects.toMatchObject({ code: 'withdrawn' })
    let still = true
    at.after = (method) => { if (method === 'groups.history') still = false }
    await expect(given(reads, () => still)).rejects.toMatchObject({ code: 'withdrawn' })
    at.after = (method) => { if (method === 'groups.history') at.revision++ }
    await expect(given(reads)).rejects.toMatchObject({ code: 'withdrawn' })
  })
})

describe('The part of a setup plan', () => {
  const section = (reads: Pick<ChannelReads, 'approve' | 'carriedOut'> = open()) => createChannelAccessSection({ groups: at.groups, reads, creators: { made: async () => undefined, giveReads: async () => undefined, carriedOut: () => false } })
  const plan: Pick<GroupSetupPlan, 'group' | 'channels' | 'bots'> = {
    group: { groupId: GROUP },
    channels: [{ key: 'hq', name: 'hq' }, { key: 'design', name: 'design' }, { key: 'growth', name: 'growth' }],
    bots: [{ key: 'lead', mousseBotId: 'local', channel: 'hq', about: 'Leads' }]
  }
  const names = { channel: (key: string) => key, bot: () => 'Ada' }
  const ids: Record<string, string> = { hq: HQ, design: DESIGN, growth: GROWTH }
  const run = (more: Partial<SetupStepRun> = {}): SetupStepRun => ({
    account: 'local', groupId: GROUP, mousseBotId: 'local', memberId: ME, channelId: (key) => ids[key]!, botId: () => LEAD,
    opId: id('7'), signal: new AbortController().signal, still: yes, ...more
  })
  const ann = { memberId: ANN, name: 'Ann' }

  it('writes "all" out as the channels of this plan, and names every right it gives', () => {
    const part = section().read({ people: [{ channel: 'growth', ...ann }], reads: [{ bot: 'lead', channels: 'all', also: [ann] }] }, plan)
    expect(part.reads[0]!.channels).toEqual(['design', 'growth'])
    const grants = section().lines(part, names).filter((line) => line.grants).map((line) => line.text)
    expect(grants).toEqual([
      expect.stringMatching(/^Ann can read #growth/),
      expect.stringMatching(/^Ada can read #design and #growth/),
      expect.stringMatching(/^Ann can learn what is in #design and #growth through Ada/)
    ])
  })

  it.each<[string, unknown, Partial<typeof plan>?]>([
    ['an unknown field', { everyone: true }],
    ['a channel that is not in the plan', { reads: [{ bot: 'lead', channels: ['legal'] }] }],
    ['a bot that is not in the plan', { reads: [{ bot: 'cfo', channels: 'all' }] }],
    ['no channel', { reads: [{ bot: 'lead', channels: [] }] }],
    ['the bot’s own channel', { reads: [{ bot: 'lead', channels: ['hq'] }] }],
    ['a bot twice', { reads: [{ bot: 'lead', channels: ['design'] }, { bot: 'lead', channels: ['growth'] }] }],
    ['a name with a line break', { people: [{ channel: 'hq', memberId: ANN, name: 'Ann\nBo' }] }],
    ['someone new to the bot’s channel who would learn of a closed one', { people: [{ channel: 'hq', ...ann }], reads: [{ bot: 'lead', channels: ['design'] }] }],
    ['people in a Group that is not made yet', { people: [{ channel: 'hq', ...ann }] }, { group: { name: 'New' } }]
  ])('refuses %s', (_, part, more) => {
    expect(() => section().read(part, { ...plan, ...more })).toThrow(Error)
  })

  it('adds exactly the people on the card, once, also after a lost answer or a change by someone else', async () => {
    const part = section().read({ people: [{ channel: 'hq', ...ann }] }, plan)
    const [step] = section().steps(part, names)
    let first = true
    at.before = (method) => {
      // Someone else changes the Group between its read and the write.
      if (method === 'groups.channels.update' && first) { first = false; at.revision++ }
    }
    at.after = (method) => { if (method === 'groups.channels.update') throw no('timeout') }
    await expect(step!.run(run())).rejects.toMatchObject({ code: 'timeout' })
    expect(at.channels.get(HQ)).toMatchObject({ memberIds: [ME, ANN], botIds: [LEAD] })
    at.after = () => {}
    const { revision } = at
    await step!.run(run())
    expect(at.revision).toBe(revision)
  })

  it('writes nothing after the yes ended, or for a person whose name is another now', async () => {
    const part = section().read({ people: [{ channel: 'hq', ...ann }] }, plan)
    const [step] = section().steps(part, names)
    await expect(step!.run(run({ still: () => false }))).rejects.toMatchObject({ code: 'withdrawn' })
    at.members.set(ANN, 'Anna')
    await expect(step!.run(run())).rejects.toMatchObject({ code: 'access_denied' })
    expect(at.channels.get(HQ)!.memberIds).toEqual([ME])
  })

  it('lets the bot read what the card says', async () => {
    const reads = open()
    const own = section(reads)
    const [step] = own.steps(own.read({ reads: [{ bot: 'lead', channels: 'all' }] }, plan), names)
    expect(reads.carriedOut('local', GROUP, id('7'))).toBe(false)
    await step!.run(run())
    expect(await reads.readable(GROUP, LEAD)).toEqual([DESIGN, GROWTH])
    expect(open().carriedOut('local', GROUP, id('7'))).toBe(true)
  })
})

it('only a live local window sees or ends them', async () => {
  const domains = new DomainHandlerRegistry()
  const list = vi.fn(() => ({ account: 'local', bots: [] }))
  const revoke = vi.fn(() => ({}))
  const reading = vi.fn(async (_groupId: string) => false)
  registerAccess(domains, async () => ({ list, revoke, reading }))
  const context = (overrides: Partial<DomainConnectionContext> = {}) => ({
    connection: { id: 'local', clientType: 'gui', capabilities: new Set([CHAT_CAPABILITY]), binding: { profileId: 'one', epoch: 1 }, ...overrides }
  }) as HandlerContext
  const end = { groupId: GROUP, account: 'local', botId: LEAD, channelId: DESIGN }
  for (const from of [
    context({ clientType: 'cli' }), context({ bridgeCaller: { node: 'other', user: 'one' } }), { ...context(), routedAgent: true } as HandlerContext
  ]) {
    await expect(domains.dispatch(from, 'groups.access.list', { groupId: GROUP })).rejects.toMatchObject({ code: 'access_denied' })
    await expect(domains.dispatch(from, 'groups.access.revoke', end)).rejects.toMatchObject({ code: 'access_denied' })
  }
  await expect(domains.dispatch(context(), 'groups.access.revoke', { ...end, channelId: 'design' })).rejects.toMatchObject({ code: 'invalid_params' })
  expect(revoke).not.toHaveBeenCalled()
  await domains.dispatch(context(), 'groups.access.revoke', end)
  expect(revoke).toHaveBeenCalledWith(end)
  // Whether it works is asked each time.
  expect(await domains.dispatch(context(), 'groups.access.list', { groupId: GROUP })).toEqual({ account: 'local', bots: [] })
  reading.mockResolvedValue(true)
  expect(await domains.dispatch(context(), 'groups.access.list', { groupId: GROUP })).toEqual({ account: 'local', bots: [], reading: true })
  expect(reading).toHaveBeenLastCalledWith(GROUP)
})

it.each<[string, (() => Promise<boolean>) | undefined, boolean]>([
  ['the client can', async () => true, true], ['it can’t', async () => false, false],
  ['that can’t be told', async () => { throw no('unavailable') }, false], ['nobody says', undefined, false]
])('reading works only when it is known to: %s', async (_, offered, works) => {
  expect(await new ChannelReads({ groups: at.groups, owner: () => account, root, codec: () => vault, reading: offered }).reading(GROUP)).toBe(works)
})
