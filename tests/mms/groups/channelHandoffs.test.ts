import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChannelHandoffs, type HandoffPermit, type HandoffQuestion } from '../../../src/mms/groups/handoffs/ChannelHandoffs'
import { createHandoffsSection } from '../../../src/mms/groups/handoffs/section'
import { isHandoffText } from '../../../src/mms/groups/handoffs/words'
import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'
import { osVault } from './sealedFolder'

/**
 * Work crosses from one channel to another only on a route the owner allowed, its result comes back once, and it never
 * goes in a circle. The Group is a class in this file: no real message exists.
 */
const hex = (n: number) => n.toString(16).padStart(32, '0')
const [GROUP, ME, ANN] = [1, 10, 11].map(hex) as [string, string, string]
const CEO = { botId: hex(20), channelId: hex(30) }
const DESIGN = { botId: hex(21), channelId: hex(31) }
const SITE = { botId: hex(22), channelId: hex(32) }
const names = new Map([[CEO.botId, 'CEO'], [DESIGN.botId, 'Design'], [SITE.botId, 'Site']])
type Seat = typeof CEO
const no = (code: string) => new DomainRpcError(code, code)
const block = (to: Seat, text: string) => `[HAND OFF <@${to.botId}>]\n${text}\n[END HAND OFF]`

class FakeGroup {
  revision = '5'
  bots = [CEO, DESIGN, SITE].map(({ botId }) => ({ botId, name: names.get(botId)!, ownerMemberId: ME, online: true }))
  places = new Map([CEO, DESIGN, SITE].map(({ botId, channelId }) => [channelId, { memberIds: [ME, ANN], botIds: [botId], adminsOnly: false }]))
  sent = new Map<string, { channelId: string; text: string; mentions: string[]; messageId: string }>()
  before: (method: string) => unknown = () => undefined
  after: (method: string) => unknown = () => undefined
  info = () => ({ groupId: GROUP, revision: this.revision, myMemberId: ME, members: [{ memberId: ME, name: 'Me', role: 'owner' as const }], bots: this.bots })
  async capabilities() { return ['groups.send.recoverable' as const] }
  async call(method: string, input: any, _signal?: unknown, _chat?: unknown, guard?: { still(): boolean }): Promise<any> {
    await this.before(method)
    if (guard && !guard.still()) throw no('withdrawn')
    const answer = this.answer(method, input)
    await this.after(method)
    return answer
  }
  private answer(method: string, input: any) {
    if (method === 'groups.list') return { groups: [] }
    if (method === 'groups.info') return this.info()
    if (method === 'groups.channels.info') {
      const place = this.places.get(input.channelId)
      if (!place) throw no('access_denied')
      return { groupId: GROUP, channelId: input.channelId, revision: this.revision, isGeneral: false, ...place }
    }
    const old = this.sent.get(input.clientMessageId)
    if (old && old.text !== input.text) throw no('id_conflict')
    const { channelId, text, mentions } = input
    if (!old) this.sent.set(input.clientMessageId, { channelId, text, mentions, messageId: hex(500 + this.sent.size) })
    return { messageId: this.sent.get(input.clientMessageId)!.messageId }
  }
  list = () => [...this.sent.values()]
}

let root: string, group: FakeGroup, account: string | undefined, now: number, handoffs: ChannelHandoffs
let permit: (ask: { by: string; power: string; to: string }) => Promise<HandoffPermit>
let mayRead: () => Promise<boolean>
const vault = osVault()
const GO: HandoffPermit = { decision: { do: 'go' }, still: () => true }
const open = () => new ChannelHandoffs({
  groups: group as never, root, profileId: 'p1', owner: () => account, permit: (ask) => permit(ask), mayRead: () => mayRead(),
  runsHere: () => true, codec: () => vault, now: () => now
})
const allow = (from: Seat, to: Seat) => handoffs.allow({ account: 'acc', groupId: GROUP, memberId: ME }, { from, to }, () => true)

let asked = 0
const question = (at: Seat, more: Partial<HandoffQuestion> = {}): HandoffQuestion =>
  ({ groupId: GROUP, ...at, ownerId: ME, memberId: ME, messageId: hex(100 + ++asked), text: 'Plan the launch', ...more })
/** A bot's answer from the question to its post, as `GroupResponders` goes about it. */
async function answer(q: HandoffQuestion, reply: string) {
  const note = handoffs.note(q, group.info())
  const said = handoffs.take(q, reply, group.info())
  handoffs.done(q, [said])
  await handoffs.kick(GROUP)
  return { note, said }
}
const asQuestion = (at: Seat, message = group.list().at(-1)!) => question(at, { messageId: message.messageId, text: message.text })

beforeEach(async () => {
  root = join(mkdtempSync(join(tmpdir(), 'handoffs-')), 'kept')
  group = new FakeGroup()
  account = 'acc'
  now = 1_000_000
  permit = async () => GO
  mayRead = async () => true
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  handoffs = open()
  handoffs.start()
  await allow(CEO, DESIGN)
  await allow(DESIGN, SITE)
})
afterEach(() => {
  handoffs.stop()
  rmSync(join(root, '..'), { recursive: true, force: true })
  vi.restoreAllMocks()
})

it('posts only the words handed over in the other channel, and brings the answer back once', async () => {
  const { note, said } = await answer(question(CEO, { text: 'Secret budget is 9' }), `On it.\n${block(DESIGN, 'Draw a logo')}`)
  expect(note).toContain(DESIGN.botId)
  expect(note).not.toContain(SITE.botId)
  expect(said).toBe('On it.\n(Work for Design.)')
  const work = group.list()[0]!
  expect(work).toMatchObject({ channelId: DESIGN.channelId, mentions: [DESIGN.botId] })
  expect(work.text).toContain('Draw a logo')
  expect(work.text).not.toMatch(/On it|budget/)
  expect(isHandoffText(work.text)).toBe(true)

  const q = asQuestion(DESIGN)
  await answer(q, 'Here is the logo')
  handoffs.done(q, ['Here is the logo'])
  await handoffs.kick(GROUP)
  expect(group.list()).toHaveLength(2)
  expect(group.list()[1]).toMatchObject({ channelId: CEO.channelId, mentions: [CEO.botId] })
  expect(group.list()[1]!.text).toContain('Design:\nHere is the logo')
})

it('goes from CEO to department to project, and each result one step back', async () => {
  await answer(question(CEO), block(DESIGN, 'Make a site'))
  await answer(asQuestion(DESIGN), block(SITE, 'Build it'))
  expect(group.list().map((one) => one.channelId)).toEqual([DESIGN.channelId, SITE.channelId])
  await answer(asQuestion(SITE), 'Built')
  expect(group.list()).toHaveLength(3)
  expect(group.list()[2]).toMatchObject({ channelId: DESIGN.channelId })
  await answer(asQuestion(DESIGN), 'The site is ready')
  expect(group.list()).toHaveLength(4)
  expect(group.list()[3]).toMatchObject({ channelId: CEO.channelId })
  expect(group.list()[3]!.text).toContain('The site is ready')
})

it('never goes in a circle, also where the owner allowed both ways', async () => {
  await allow(DESIGN, CEO)
  await allow(SITE, CEO)
  await answer(question(CEO), block(DESIGN, 'Go'))
  const back = await answer(asQuestion(DESIGN), `${block(CEO, 'You do it')}\n${block(SITE, 'Go on')}`)
  expect(back.note).not.toContain(CEO.botId)
  expect(back.said).toContain('Not given to CEO')
  const third = await answer(asQuestion(SITE), block(CEO, 'Again'))
  expect(third.note).toBe('')
  // Design reads the result: it can't give away more for it.
  const result = await answer(asQuestion(DESIGN), block(SITE, 'Once more'))
  expect(result).toMatchObject({ note: '', said: expect.stringContaining('Not given to Site') })
})

it.each([
  ['another person', { memberId: ANN }],
  ['another bot', { fromBot: SITE.botId }],
  ['a copied mark', { text: `Do it\n\n(Handoff ${hex(9)})` }]
])('gives nothing away for a question of %s', async (_, more) => {
  const { note, said } = await answer(question(CEO, more), block(DESIGN, 'Do it'))
  expect(note).toBe('')
  expect(said).toContain('Not given to Design')
  expect(group.list()).toEqual([])
})

it.each<[string, () => void]>([
  ['the route is taken away', () => handoffs.disallow(GROUP, { from: CEO, to: DESIGN })],
  ['reporting refuses', () => { permit = async () => ({ decision: { do: 'refuse', code: 'no_seat' }, still: () => true }) }],
  ['reporting asks for a yes', () => { permit = async () => ({ decision: { do: 'escalate', to: 'owner' }, still: () => true }) }],
  ['the bot may not read its channel', () => { mayRead = async () => false }],
  ['the bot is out of its channel', () => { group.places.get(DESIGN.channelId)!.botIds = [] }],
  ['the owner lost the channel', () => { group.places.delete(DESIGN.channelId) }]
])('shows no result once %s', async (_, change) => {
  await answer(question(CEO), block(DESIGN, 'Draw'))
  const q = asQuestion(DESIGN)
  handoffs.note(q, group.info())
  change()
  handoffs.done(q, ['PRIVATE RESULT'])
  await handoffs.kick(GROUP)
  expect(group.list().map((one) => one.text).join()).not.toContain('PRIVATE RESULT')
})

it('keeps the results that may be read when another one may not, also after a lost connection', async () => {
  await allow(CEO, SITE)
  await answer(question(CEO), `${block(DESIGN, 'Draw')}\n${block(SITE, 'Build')}`)
  const [forDesign, forSite] = group.list().map((one, n) => asQuestion(n ? SITE : DESIGN, one))
  await answer(forDesign!, 'DESIGN RESULT')
  handoffs.disallow(GROUP, { from: CEO, to: DESIGN })
  group.before = (method) => { if (method === 'groups.send') throw no('offline') }
  await answer(forSite!, 'SITE RESULT')
  group.before = () => undefined
  await handoffs.kick(GROUP)
  expect(group.list()).toHaveLength(3)
  expect(group.list()[2]!.text).toContain('SITE RESULT')
  expect(group.list()[2]!.text).not.toContain('DESIGN RESULT')
})

it('sends nothing when the permission ends between the check and the post', async () => {
  let still = true
  permit = async () => ({ decision: { do: still ? 'go' : 'refuse', code: 'away' } as HandoffPermit['decision'], still: () => still })
  group.before = (method) => { if (method === 'groups.send') still = false }
  await answer(question(CEO), block(DESIGN, 'Draw'))
  expect(group.list().some((one) => one.channelId === DESIGN.channelId)).toBe(false)
})

it('asks for the power of a peer when the bot is no direct report', async () => {
  const powers: string[] = []
  permit = async ({ power }) => (powers.push(power), power === 'handoff' ? GO : { decision: { do: 'refuse', code: 'not_in_line' }, still: () => true })
  await answer(question(CEO), block(DESIGN, 'Draw'))
  expect(powers).toEqual(['delegate', 'handoff'])
  expect(group.list()).toHaveLength(1)
})

it('repeats a post whose answer was lost, and the channel has it once', async () => {
  vi.useFakeTimers()
  try {
    let lost = 0
    group.after = (method) => { if (method === 'groups.send' && !lost++) throw no('timeout') }
    await answer(question(CEO), block(DESIGN, 'Draw'))
    expect(group.list()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(3_000)
    await handoffs.kick(GROUP)
    expect(lost).toBe(2)
    expect(group.list()).toHaveLength(1)
    await answer(asQuestion(DESIGN), 'Done')
    expect(group.list()[1]!.text).toContain('Done')
  } finally {
    vi.useRealTimers()
  }
})

it('goes on after a restart: what waits is posted, and what was asked before comes back as not answered', async () => {
  group.before = (method) => { if (method === 'groups.send') throw no('offline') }
  await answer(question(CEO), block(DESIGN, 'Draw'))
  expect(group.list()).toHaveLength(0)
  handoffs.stop()
  group.before = () => undefined
  handoffs = open()
  handoffs.start()
  await handoffs.kick(GROUP)
  expect(group.list()).toHaveLength(1)
  handoffs.stop()
  handoffs = open()
  handoffs.start()
  await handoffs.kick(GROUP)
  expect(group.list()[1]!.text).toContain('No result: Mousse was restarted')
  // Its late answer is no second result.
  await answer(asQuestion(DESIGN, group.list()[0]), 'Late')
  expect(group.list()).toHaveLength(2)
})

it('says so when a bot stays silent or could not answer', async () => {
  await answer(question(CEO), block(DESIGN, 'Draw'))
  now += 60 * 60_000
  await handoffs.kick(GROUP)
  expect(group.list()[1]!.text).toContain('No result: it did not answer in time')
  await answer(question(CEO), block(DESIGN, 'Draw'))
  handoffs.done(asQuestion(DESIGN), [])
  await handoffs.kick(GROUP)
  expect(group.list()[3]!.text).toContain('No result: it did not answer')
})

it('gives nothing away when the answer itself was not posted whole, or for another account', async () => {
  const q = question(CEO)
  handoffs.take(q, block(DESIGN, 'Draw'), group.info())
  handoffs.done(q, [], false)
  await handoffs.kick(GROUP)
  expect(group.list()).toEqual([])
  handoffs.take(q, block(DESIGN, 'Draw'), group.info())
  handoffs.done(q, ['x'])
  account = 'other'
  await handoffs.kick(GROUP)
  expect(group.list()).toEqual([])
})

it('knows its messages by ID without their mark, and takes a doubt for a yes', async () => {
  await answer(question(CEO), block(DESIGN, 'Draw'))
  const { messageId } = group.list()[0]!
  expect(handoffs.isHandoff({ groupId: GROUP, messageId, text: 'cut' })).toBe(true)
  expect(handoffs.isHandoff({ groupId: GROUP, messageId: hex(9), text: 'cut' })).toBe(false)
  const other = new ChannelHandoffs({ groups: group as never, root, profileId: 'p1', owner: () => account, permit: async () => GO, mayRead, runsHere: () => true, codec: () => osVault('someone else') })
  expect(other.isHandoff({ groupId: GROUP, messageId: hex(9), text: 'cut' })).toBe(true)
})

it('shows both audiences on the card, refuses a route inside one channel, and allows a route once', async () => {
  const section = createHandoffsSection({ handoffs: () => handoffs })
  const bot = (key: string, channel: string) => ({ key, mousseBotId: key, channel, about: '' })
  const plan = { group: { groupId: GROUP }, channels: [], bots: [bot('ceo', 'board'), bot('aide', 'board'), bot('design', 'design')] }
  const part = section.read({ routes: [{ from: 'ceo', to: 'design' }] }, plan)
  const labels = { bot: (key: string) => key, channel: (key: string) => key }
  expect(section.lines(part, labels)).toEqual([{ grants: true, text: expect.stringMatching(/under your name.*#design reads the work.*#board reads the result/) }])
  expect(() => section.read({ routes: [{ from: 'ceo', to: 'aide' }] }, plan)).toThrow('same channel')
  expect(() => section.read({ routes: [{ from: 'ceo', to: 'nobody' }] }, plan)).toThrow('no bot of this plan')
  const at = {
    account: 'acc', groupId: GROUP, memberId: ME, opId: hex(7), signal: new AbortController().signal, still: () => true,
    channelId: (key: string) => (key === 'design' ? hex(41) : hex(40)), botId: (key: string) => (key === 'design' ? hex(51) : hex(50))
  }
  const before = handoffs.routes(GROUP).length
  const [step] = section.steps(part, labels)
  await step!.run(at)
  await step!.run(at)
  expect(handoffs.routes(GROUP)).toHaveLength(before + 1)
  await expect(step!.run({ ...at, botId: (key) => hex(key.length + 60), still: () => false })).rejects.toMatchObject({ code: 'withdrawn' })
})
