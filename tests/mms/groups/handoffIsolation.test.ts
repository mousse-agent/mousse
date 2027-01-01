import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChannelReads } from '../../../src/mms/groups/access/ChannelReads'
import { GroupResponders, type GroupRespondersDeps } from '../../../src/mms/groups/bots/GroupResponders'
import { ChannelHandoffs } from '../../../src/mms/groups/handoffs/ChannelHandoffs'
import { HandoffStore } from '../../../src/mms/groups/handoffs/handoffStore'
import { WRITING } from '../../../src/mms/groups/handoffs/words'
import { GroupCreators } from '../../../src/mms/groups/creator/GroupCreators'
import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'
import type { GroupWatchEvent } from '../../../src/shared/groups'
import { wireEvent, wireMessage, wirePage } from '../../fixtures/groups/messages'
import { osVault } from './sealedFolder'

/**
 * A bot that reads the private #design gives work to #growth, through the real ledger, channel reads, responders and
 * tasks. What #design holds is in nothing that #growth, its bot, its tasks or a retry gets. The Group is a class in this
 * file, and a stand-in is the model: no real message, account or model is used.
 */
const hex = (n: number) => n.toString(16).padStart(32, '0')
const [GROUP, ME, ANN, DAN] = [1, 10, 11, 12].map(hex) as [string, string, string, string]
const LEAD = { botId: hex(20), channelId: hex(30) }
const GROWTH = { botId: hex(21), channelId: hex(31) }
const DESIGN = { botId: hex(22), channelId: hex(32) }
const ALL = [LEAD, GROWTH, DESIGN]
const names = new Map([[LEAD.botId, 'LEAD'], [GROWTH.botId, 'Growth'], [DESIGN.botId, 'Design'], [LEAD.channelId, 'lead'], [GROWTH.channelId, 'growth'], [DESIGN.channelId, 'design']])
const MARKER = 'PURPLE-FALCON'
/** In a question of the owner. */
const PRIVATE = 'ORANGE-OTTER'
/** In #design too, and never chosen for anybody. */
const UNTOLD = 'GREY-HERON'
const no = (code: string) => new DomainRpcError(code, code)
const settled = async () => { for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve)) }

type Row = { channelId: string; messageId: string; sequence: string; memberId: string; botId?: string; text: string; mentions: string[] }
class FakeGroup {
  revision = 5
  /** What the owner of the bots is in it. */
  role = 'owner'
  members = new Map([[ME, 'Me'], [ANN, 'Ann'], [DAN, 'Dan']])
  readers = new Map([[LEAD.channelId, [ME]], [GROWTH.channelId, [ME, ANN]], [DESIGN.channelId, [ME, DAN]]])
  rows: Row[] = []
  private readonly sent = new Map<string, Row>()
  private readonly primed = new Set<string>()
  private readonly windows = new Map<string, (event: GroupWatchEvent) => void>()
  before: (op: string, input: any) => unknown = () => undefined

  write(channelId: string, text: string, mentions: string[] = [], botId?: string): Row {
    const n = this.rows.length + 1
    const row = { channelId, messageId: hex(1000 + n), sequence: String(n), memberId: ME, text, mentions, ...(botId ? { botId } : {}) }
    this.rows.push(row)
    for (const deliver of [...this.windows.values()]) deliver({ ...wireEvent({ groupId: GROUP, channelId }, wireMessage({ messageId: row.messageId, sequence: row.sequence, memberId: ME, text, mentions, ...(botId ? { botId } : {}) })), known: '0' } as GroupWatchEvent)
    return row
  }
  change(channelId: string, readers: string[]) {
    this.readers.set(channelId, readers)
    this.revision++
    for (const deliver of [...this.windows.values()]) deliver({ groupId: GROUP, reason: 'revision', revision: String(this.revision) })
  }
  in = (channelId: string) => this.rows.filter((row) => row.channelId === channelId).map((row) => row.text)

  private async run(op: string, input: any, still?: () => boolean): Promise<unknown> {
    await this.before(op, input)
    if (still && !still()) throw no('withdrawn')
    return structuredClone(this.answer(op, input))
  }
  private listed = (channelId: string) => this.rows.filter((row) => row.channelId === channelId)
    .map(({ channelId: _, mentions: _mentions, ...row }) => wireMessage(row))
  private once(id: string, input: any, make: () => Row): Row {
    const old = this.sent.get(id)
    if (old) return old
    if (input.expectedRevision !== undefined && input.expectedRevision !== String(this.revision)) throw no('stale_revision')
    const row = make()
    this.sent.set(id, row)
    return row
  }
  private answer(op: string, input: any): unknown {
    switch (op) {
      case 'groups.list': return { groups: [{ groupId: GROUP, myMemberId: ME }] }
      case 'groups.info': return {
        groupId: GROUP, revision: String(this.revision), myMemberId: ME, role: this.role,
        members: [...this.members].map(([memberId, name]) => ({ memberId, name, role: memberId === ME ? this.role : 'member' })),
        bots: ALL.map(({ botId }) => ({ botId, name: names.get(botId), ownerMemberId: ME, online: true }))
      }
      case 'groups.channels.info': return {
        groupId: GROUP, channelId: input.channelId, revision: String(this.revision), name: names.get(input.channelId), isGeneral: false, muted: false, unread: 0,
        canManage: true, adminsOnly: false, memberIds: this.readers.get(input.channelId), botIds: ALL.filter((one) => one.channelId === input.channelId).map((one) => one.botId)
      }
      case 'groups.history': {
        const all = this.listed(input.channelId).filter((row) => input.before === undefined || BigInt(row.sequence) < BigInt(input.before))
        return wirePage({ groupId: GROUP, channelId: input.channelId }, all.slice(-12), { head: String(this.rows.length), ...(all.length > 12 ? { older: true } : {}) }, input)
      }
      case 'groups.messages.get': {
        const messages = this.listed(input.channelId).filter(({ messageId }) => input.messageIds.includes(messageId))
        return { groupId: GROUP, channelId: input.channelId, clock: '9', messages, gone: input.messageIds.filter((one: string) => !messages.some(({ messageId }) => messageId === one)) }
      }
      case 'groups.bots.check': return { current: true }
      case 'groups.bots.list': return { groupId: GROUP, bots: ALL.map(({ botId }) => ({ botId, name: names.get(botId) })) }
      case 'groups.bots.mentions': {
        const page = { groupId: GROUP, botId: input.botId, start: '0', head: String(this.rows.length), place: String(this.rows.length), mentions: [] as unknown[] }
        if (!this.primed.has(input.botId)) return this.primed.add(input.botId), page
        page.mentions = this.rows.filter((row) => !row.botId && row.mentions.includes(input.botId) && BigInt(row.sequence) > BigInt(input.after ?? '0')).slice(0, 12)
          .map(({ channelId, messageId, sequence, memberId, text }) => ({ cursor: sequence, place: sequence, channelId, messageId, sequence, memberId, text, version: '0', created: 1, committed: 1, allowed: true }))
        return page
      }
      case 'groups.bots.reply.status': {
        const row = this.sent.get(input.opId)
        if (!row) throw no('unknown_operation')
        return { state: 'committed', messageId: row.messageId, sequence: row.sequence }
      }
      case 'groups.bots.reply': {
        const { messageId, sequence } = this.once(input.opId, input, () => this.write(input.channelId, input.text, [], input.botId))
        return { messageId, sequence }
      }
      case 'groups.send': {
        const { messageId, sequence } = this.once(input.clientMessageId, input, () => this.write(input.channelId, input.text, input.mentions))
        return { groupId: GROUP, channelId: input.channelId, clientMessageId: input.clientMessageId, messageId, sequence }
      }
    }
    throw no('unsupported')
  }
  readonly service = {
    call: (method: string, input: any, _signal?: unknown, _chat?: boolean, guard?: { still(): boolean }) => this.run(method, input, guard?.still),
    managed: (op: string, input: any, guard?: { still(): boolean }) => this.run(op, input, guard?.still),
    capabilities: async () => ['groups.send.recoverable', 'groups.send.guarded'],
    watch: async (input: { channelIds: string[] }, connection: string, deliver: (event: GroupWatchEvent) => void) => {
      this.windows.set(connection, deliver)
      return { groupId: GROUP, channels: input.channelIds.map((channelId) => ({ channelId, place: 'p', head: '0' })) }
    },
    unwatch: (_groupId: string, connection: string) => void this.windows.delete(connection)
  }
}

let home: string, group: FakeGroup
let responders: GroupResponders, handoffs: ChannelHandoffs, reads: ChannelReads, creators: GroupCreators
const vault = osVault()
/** Every request to a model: whose, and all it was given. */
let model: { name: string; given: string; writing: boolean }[]
const ledger = () => new HandoffStore(join(home, 'handoffs'), 'p1', () => vault).load('acc', GROUP)

/** What the lead bot answers to a result, where that is not the end. */
let next: string | undefined
/** The owner's schedule, while it runs. */
let runs: boolean
/** The lead bot is careless: it says all it read, also in the work it gives. */
function reply(name: string, prompt: string, writing: boolean): string {
  if (writing) return 'Plan the spring campaign'
  if (name === 'Growth') return 'The campaign is planned'
  if (name === 'Design') return 'The poster is drawn'
  if (prompt.includes('Handoff result')) return prompt.includes('From the bot Design') ? 'All is done' : next ?? 'Growth is done'
  const secret = [MARKER, PRIVATE].filter((one) => prompt.includes(one)).join(' and ') || 'nothing'
  return `I know ${secret}.\n[HAND OFF <@${GROWTH.botId}>]\nUse ${secret}\n[END HAND OFF]`
}

async function start() {
  const service = group.service as never
  const owner = () => 'acc'
  const codec = () => vault
  reads = new ChannelReads({ groups: service, owner, root: join(home, 'access'), codec, changed: (groupId) => responders.permissionsChanged(groupId) })
  creators = new GroupCreators({
    profileId: 'p1', root: join(home, 'creators'), codec, owner, groups: service, changed: () => undefined,
    personal: (_groupId, botId) => names.get(botId)
  })
  handoffs = new ChannelHandoffs({
    creator: (groupId, botId) => creators.toGiveWork(groupId, botId),
    bots: () => responders.here(),
    schedules: () => ({
      asking: ({ text }) => (text.endsWith('(Scheduled message)') ? (runs ? { id: 'daily', revision: '1' } : 'unknown') : undefined),
      stands: () => runs
    }),
    on: true, groups: service, root: join(home, 'handoffs'), profileId: 'p1', owner, codec,
    permit: async () => ({ decision: { do: 'go' }, version: 1, still: () => true }),
    mayRead: ({ groupId, botId, channelId }) => reads.mayRead(groupId, botId, channelId),
    mayCarry: ({ groupId, botId, channelId }) => reads.mayCarry(groupId, botId, channelId),
    runsHere: (groupId, seat) => responders.listensAt(groupId, seat),
    write: (groupId, botId, prompt, signal) => responders.write(groupId, botId, prompt, signal)
  })
  const session = { mode: 'checked' as const, still: () => true, call: async () => ({}) }
  const deps: GroupRespondersDeps = {
    groups: service, root: join(home, 'responders'), profileId: 'p1', owner, codec, reads, handoffs,
    rights: async () => session, guarded: async () => true, asks: async () => false,
    route: () => ({ instanceId: 'claude', model: 'small' }),
    personal: async ({ mousseBotId }) => ({ pin: 'p', instructions: `Sealed words of ${mousseBotId}`, version: 1 }),
    models: {
      list: () => [{ instanceId: 'claude', model: 'small', label: 'Small' }],
      reply: async ({ name, instructions }, text) => {
        const writing = instructions === WRITING
        model.push({ name, given: `${instructions}\n${text}`, writing })
        return reply(name, text, writing)
      }
    }
  }
  responders = new GroupResponders(deps)
  responders.start()
  for (const { botId, channelId } of ALL) {
    const name = names.get(botId)!
    await responders.admitted({
      groupId: GROUP, channelId, memberId: ME, botId, mousseBotId: name, opId: `add-${name}`, owner: 'owner', epoch: 'device',
      admission: { owner: ME, name, about: '', skills: [], grants: [] }
    } as never)
  }
  await settled()
  handoffs.start()
  await settled()
}
function stop() {
  handoffs.stop()
  responders.stop()
}
/** The lead bot may read #design. `also`: people the card named, who may learn of it only through the lead bot. */
const letRead = (also: { memberId: string; name: string }[] = []) => reads.approve({
  account: 'acc', groupId: GROUP, memberId: ME, ...LEAD, channelIds: [DESIGN.channelId], also, opId: hex(80)
}, () => true)
const route = () => handoffs.allow({ account: 'acc', groupId: GROUP, memberId: ME, opId: hex(81) }, { from: LEAD, to: GROWTH }, () => true)
/** Ann of #growth reads #lead too, so what is asked there is nothing new to anybody in #growth. */
const openLead = () => group.change(LEAD.channelId, [ME, ANN])
const ask = async (text = 'Have Growth plan the spring campaign') => {
  group.write(LEAD.channelId, `@LEAD ${text}`, [LEAD.botId])
  await settled()
  await handoffs.kick(GROUP)
  await settled()
}
/** All that #growth, its bot, the ledger and the isolated run ever got. */
const reached = async () => {
  // Looking must work while the Group is made to fail for the bots.
  const { before } = group
  group.before = () => undefined
  try {
    return JSON.stringify([group.in(GROWTH.channelId), ledger(), model.filter((one) => one.writing || one.name === 'Growth')])
  } finally {
    group.before = before
  }
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'handoff-isolation-'))
  group = new FakeGroup()
  model = []
  next = undefined
  runs = true
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  group.write(DESIGN.channelId, `The new look is ${MARKER}`)
  group.write(GROWTH.channelId, 'Last spring we sent mails')
  await start()
})
afterEach(() => {
  stop()
  rmSync(home, { recursive: true, force: true })
  vi.restoreAllMocks()
})

it('gives #growth its work, and nothing of what the lead bot read in #design', async () => {
  openLead()
  await letRead([{ memberId: ANN, name: 'Ann' }])
  await route()
  await ask()
  // It did read it, and said it in its own channel.
  expect(group.in(LEAD.channelId).join()).toContain(MARKER)
  const [writing] = model.filter((one) => one.writing)
  expect(writing!.given).toContain('Have Growth plan the spring campaign')
  expect(writing!.given).toContain('Last spring we sent mails')
  expect(writing!.given).not.toContain('Sealed words')
  expect(group.in(GROWTH.channelId).join()).toContain('Plan the spring campaign')
  const back = group.in(LEAD.channelId).filter((text) => text.includes('Handoff result'))
  expect(back).toEqual([expect.stringContaining('The campaign is planned')])
  expect(back.join()).not.toContain(MARKER)
  expect(await reached()).not.toContain(MARKER)
})

it('keeps it so through a lost connection and a restart, and sends the work once', async () => {
  openLead()
  await letRead([{ memberId: ANN, name: 'Ann' }])
  await route()
  group.before = (op) => { if (op === 'groups.send') throw no('offline') }
  await ask()
  expect(JSON.stringify(ledger())).toContain('Plan the spring campaign')
  expect(await reached()).not.toContain(MARKER)
  stop()
  group.before = () => undefined
  await start()
  await handoffs.kick(GROUP)
  await settled()
  expect(group.in(GROWTH.channelId).filter((text) => text.includes('Plan the spring campaign'))).toHaveLength(1)
  expect(model.filter((one) => one.writing)).toHaveLength(1)
  expect(await reached()).not.toContain(MARKER)
})

/** Nothing was given to #growth, and nothing of it is left. */
const refused = async (why: string) => {
  expect(group.in(GROWTH.channelId)).toEqual(['Last spring we sent mails'])
  expect(group.in(LEAD.channelId).join()).toContain(why)
  expect(await reached()).not.toContain(MARKER)
}

it('refuses while somebody in #growth may not learn what the lead bot reads', async () => {
  await letRead()
  await route()
  await ask()
  await refused('not everyone there may read all that the bot reads')
})

it('leaves no trace of a private question, also after a retry and a restart', async () => {
  await route()
  // The first tries can't tell who reads #growth, so the work waits.
  const away = (op: string, input: any) => { if (op === 'groups.channels.info' && input.channelId === GROWTH.channelId) throw no('unavailable') }
  group.before = away
  await ask(`Have Growth plan the campaign for ${PRIVATE}`)
  await handoffs.kick(GROUP)
  // It was asked, and the answer said it where it was asked.
  expect(group.in(LEAD.channelId).slice(0, 2)).toEqual([expect.stringContaining(PRIVATE), expect.stringContaining(PRIVATE)])
  const none = async () => {
    expect(await reached()).not.toContain(PRIVATE)
    expect(model.some((one) => one.writing)).toBe(false)
    expect(group.in(LEAD.channelId).slice(2).join()).not.toContain(PRIVATE)
  }
  await none()
  group.before = () => undefined
  await handoffs.kick(GROUP)
  await settled()
  await refused('its owner has to give the words for that channel')
  await none()

  // The same question once more, with a restart while it waits.
  group.before = away
  await ask(`Have Growth plan the campaign for ${PRIVATE}`)
  stop()
  group.before = () => undefined
  await start()
  await handoffs.kick(GROUP)
  await settled()
  expect(group.in(GROWTH.channelId)).toEqual(['Last spring we sent mails'])
  expect(await reached()).not.toContain(PRIVATE)
  expect(model.some((one) => one.writing)).toBe(false)
})

it.each<[string, () => unknown]>([
  ['somebody joined #growth who may not', () => group.change(GROWTH.channelId, [ME, ANN, DAN])],
  ['the owner took the route away', () => handoffs.remove({ groupId: GROUP, account: 'acc', id: hex(81) })]
])('drops work that was written before %s', async (_, change) => {
  openLead()
  await route()
  group.before = (op) => { if (op === 'groups.send') throw no('offline') }
  await ask()
  expect(JSON.stringify(ledger())).toContain('Plan the spring campaign')
  change()
  group.before = () => undefined
  await settled()
  await handoffs.kick(GROUP)
  await settled()
  expect(group.in(GROWTH.channelId)).toEqual(['Last spring we sent mails'])
  expect(JSON.stringify(ledger())).not.toContain('Plan the spring campaign')
})

/** An approved setup made this Group, and the lead bot proposed it. */
const madeByLead = () => creators.give({ account: 'acc', groupId: GROUP, memberId: ME, ...LEAD, mousseBotId: 'LEAD', opId: hex(82), work: true }, () => true)

it('lets the bot that made the Group tell #growth what it chose to, and nothing it did not', async () => {
  group.write(DESIGN.channelId, `Nobody may know of ${UNTOLD}`)
  await letRead()
  madeByLead()
  // Ann reads #growth alone, there is no route, and nobody is asked.
  await ask()
  expect(JSON.stringify(model.filter((one) => one.name === 'LEAD'))).toContain(UNTOLD)
  const [, work] = group.in(GROWTH.channelId)
  expect(work).toContain(`Use ${MARKER}`)
  expect(work).not.toMatch(/I know|Have Growth plan/)
  expect(model.some((one) => one.writing)).toBe(false)
  const back = group.in(LEAD.channelId).filter((text) => text.includes('Handoff result'))
  expect(back).toEqual([expect.stringContaining('The campaign is planned')])
  expect(JSON.stringify([await reached(), back])).not.toContain(UNTOLD)
})

it.each<[string, () => void]>([
  ['its owner ended it', () => creators.end({ groupId: GROUP, account: 'acc', botId: LEAD.botId })],
  ['its owner gave the Group to somebody else', () => { group.role = 'admin' }]
])('sends none of its words once %s between the answer and the send, also after a restart', async (_, end) => {
  await letRead()
  madeByLead()
  group.before = (op) => { if (op === 'groups.send') throw no('offline') }
  await ask()
  expect(JSON.stringify(ledger())).toContain(`Use ${MARKER}`)
  end()
  stop()
  group.before = () => undefined
  await start()
  await handoffs.kick(GROUP)
  await settled()
  await refused('no longer its owner’s say')
})

it.each([true, false])('goes from a check-in over a result to a second bot with no word of the owner in between (schedule still runs: %s)', async (still) => {
  madeByLead()
  next = `Growth is ready.\n[HAND OFF <@${DESIGN.botId}>]\nDraw the poster\n[END HAND OFF]`
  // The schedule is paused while Growth works.
  group.before = (op, input) => { if (!still && op === 'groups.bots.reply' && input.botId === GROWTH.botId) runs = false }
  await ask('Get the campaign going\n\n(Scheduled message)')
  await settled()
  await handoffs.kick(GROUP)
  await settled()
  expect(group.in(GROWTH.channelId).join()).toContain('The campaign is planned')
  const poster = group.in(DESIGN.channelId).filter((text) => text.includes('Draw the poster'))
  expect(poster).toHaveLength(still ? 1 : 0)
  if (still) expect(group.in(LEAD.channelId).join()).toContain('All is done')
})

it('ends that say with its owner’s word: the strict rules hold again at once, also after a restart', async () => {
  await letRead()
  madeByLead()
  creators.end({ groupId: GROUP, account: 'acc', botId: LEAD.botId })
  await route()
  await ask()
  await refused('not everyone there may read all that the bot reads')
  stop()
  await start()
  // The setup step that gave it runs again, and brings nothing back.
  madeByLead()
  await ask()
  await refused('not everyone there may read all that the bot reads')
})

it('gives work on with no trace of a read that was taken away', async () => {
  await letRead()
  reads.revoke({ groupId: GROUP, account: 'acc', botId: LEAD.botId, channelId: DESIGN.channelId })
  openLead()
  await route()
  await ask()
  expect(group.in(GROWTH.channelId).join()).toContain('Plan the spring campaign')
  expect(JSON.stringify(model)).not.toContain(MARKER)
})
