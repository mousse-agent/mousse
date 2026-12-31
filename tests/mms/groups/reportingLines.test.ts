import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ReportingLines, type ReportingChange } from '../../../src/mms/groups/reporting/ReportingLines'
import { registerReporting } from '../../../src/mms/groups/reporting/registerReporting'
import { createReportingSection } from '../../../src/mms/groups/reporting/reportingSection'
import type { SetupStepRun } from '../../../src/mms/groups/setup/section'
import { DomainHandlerRegistry, DomainRpcError } from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { validSeats, type ReportingAsk, type ReportingQuestion, type ReportingSeat } from '../../../src/shared/groupReporting'
import { osVault } from './sealedFolder'

/**
 * Who may direct whom, and that only the owner's approved change moves it. Inputs: seats that make no line, a power that
 * is missing at each level, bots that are paused or gone, a Group that changes or can't be read, a lost answer, a
 * restart, two changes at once, a withdrawn yes, another sign-in, a locked keyring and a file somebody else wrote.
 * The Group is a class in this file.
 */
const hex = (n: number) => n.toString(16).padStart(32, '0')
const [GROUP, ME, ANN] = [1, 10, 11].map(hex) as [string, string, string]
const [CEO, DESIGN, SALES, SITE, SHOP] = [20, 21, 22, 23, 24].map(hex) as [string, string, string, string, string]
const channelOf = (botId: string) => hex(parseInt(botId, 16) + 100)
const no = (code: string) => new DomainRpcError(code, code)

class FakeGroup {
  revision = '5'
  channelRevision?: string
  owners = new Map([CEO, DESIGN, SALES, SITE, SHOP].map((id) => [id, ME]))
  inactive = new Set<string>()
  /** Bots that were taken out of their channel. */
  out = new Set<string>()
  before: (method: string) => unknown = () => undefined

  async call(method: string, input: Record<string, any>): Promise<any> {
    await this.before(method)
    if (method === 'groups.info')
      return {
        groupId: GROUP, revision: this.revision, myMemberId: ME, members: [],
        bots: [...this.owners].map(([botId, ownerMemberId]) => ({ botId, name: 'Bot', ownerMemberId, online: true, ...(this.inactive.has(botId) ? { inactive: true } : {}) }))
      }
    const botIds = [...this.owners.keys()].filter((id) => channelOf(id) === input.channelId && !this.out.has(id))
    return { groupId: GROUP, channelId: input.channelId, revision: this.channelRevision ?? this.revision, isGeneral: false, adminsOnly: false, memberIds: [ME], botIds }
  }
}

const seat = (botId: string, kind: ReportingSeat['kind'], reportsTo?: string, powers: ReportingSeat['powers'] = 'inherit'): ReportingSeat =>
  ({ botId, channelId: channelOf(botId), kind, ...(reportsTo ? { reportsTo } : {}), powers })
/** The CEO may do all but hand off. Design gave up its tools. */
const seats = (): ReportingSeat[] => [
  seat(CEO, 'ceo', undefined, ['delegate', 'targets', 'schedule', 'tools']),
  seat(DESIGN, 'department', CEO, ['delegate', 'targets', 'handoff', 'schedule']),
  seat(SALES, 'department', CEO),
  seat(SITE, 'project', DESIGN, ['tools', 'schedule']),
  seat(SHOP, 'project', DESIGN)
]

let root: string, group: FakeGroup, account: string | undefined, vault: ReturnType<typeof osVault>, protectedNow: { protected: boolean }
let changed: string[]
const start = () => new ReportingLines({
  groups: group as never, root, profileId: 'p1', owner: () => account, codec: () => vault, here: () => [CEO, SHOP], changed: (groupId) => changed.push(groupId)
})
const change = (more: Partial<ReportingChange> = {}): ReportingChange =>
  ({ groupId: GROUP, memberId: ME, account: 'acc1', opId: 'op-1', expectedVersion: 0, seats: seats(), ...more })
const yes = () => true
const mayDirect = async (lines: ReportingLines, groupId: string, by: string, to: string) =>
  (await lines.permit({ begun: undefined, groupId, by, power: 'delegate', to })).decision.do === 'go'

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'reporting-')), 'lines')
  group = new FakeGroup()
  account = 'acc1'
  protectedNow = { protected: true }
  vault = osVault('me', protectedNow)
  changed = []
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(join(root, '..'), { recursive: true, force: true })
})

it.each<[string, ReportingSeat[]]>([
  ['no CEO', [seat(DESIGN, 'department', CEO)]],
  ['two CEOs', [seat(CEO, 'ceo', undefined, []), seat(DESIGN, 'ceo', undefined, [])]],
  ['a CEO that inherits', [seat(CEO, 'ceo')]],
  ['a CEO with a manager', [seat(CEO, 'ceo', DESIGN, []), seat(DESIGN, 'department', CEO)]],
  ['a bot with two places', [seat(CEO, 'ceo', undefined, []), seat(DESIGN, 'department', CEO), seat(DESIGN, 'department', CEO)]],
  ['a project under the CEO', [seat(CEO, 'ceo', undefined, []), seat(SITE, 'project', CEO)]],
  ['departments under each other', [seat(CEO, 'ceo', undefined, []), seat(DESIGN, 'department', SALES), seat(SALES, 'department', DESIGN)]]
])('refuses %s', async (_, wrong) => {
  expect(validSeats(wrong)).toBe(false)
  await expect(start().save(change({ seats: wrong }), yes)).rejects.toMatchObject({ code: 'invalid_params' })
})

describe('a decision', () => {
  it.each<[string, ReportingAsk, object]>([
    ['a direct report gets work', { by: CEO, power: 'delegate', to: DESIGN }, { do: 'go' }],
    ['a report further down goes through its manager', { by: CEO, power: 'delegate', to: SITE }, { do: 'refuse', code: 'not_in_line' }],
    ['nobody directs its manager', { by: DESIGN, power: 'delegate', to: CEO }, { do: 'refuse', code: 'not_in_line' }],
    ['another department’s project is not its own', { by: SALES, power: 'delegate', to: SITE }, { do: 'refuse', code: 'not_in_line' }],
    ['a bot without a place has no authority', { by: hex(99), power: 'schedule' }, { do: 'refuse', code: 'no_seat' }],
    ['a power the owner never gave goes to the owner, also when the seat lists it', { by: DESIGN, power: 'handoff', to: SALES }, { do: 'escalate', to: 'owner' }],
    ['a power its manager gave up goes past it to the CEO, also when the seat lists it', { by: SITE, power: 'tools' }, { do: 'escalate', to: CEO }],
    ['a power all of them have', { by: SITE, power: 'schedule' }, { do: 'go' }]
  ])('%s', async (_, ask, decision) => {
    const lines = start()
    await lines.save(change(), yes)
    expect((await lines.permit({ begun: undefined, groupId: GROUP, ...ask })).decision).toEqual(decision)
  })

  it('goes past a manager that is paused, and gives no work to a bot that lost its channel', async () => {
    const lines = start()
    await lines.save(change(), yes)
    group.inactive.add(CEO)
    group.out.add(SHOP)
    expect((await lines.permit({ begun: undefined, groupId: GROUP, by: SITE, power: 'tools' })).decision).toEqual({ do: 'escalate', to: 'owner' })
    expect((await lines.permit({ begun: undefined, groupId: GROUP, by: DESIGN, power: 'delegate', to: SHOP })).decision).toEqual({ do: 'refuse', code: 'away' })
    expect(await mayDirect(lines, GROUP, DESIGN, SITE)).toBe(true)
  })

  it('allows nothing while the Group can’t be read or keeps changing', async () => {
    const lines = start()
    await lines.save(change(), yes)
    group.channelRevision = '4'
    await expect(mayDirect(lines, GROUP, CEO, DESIGN)).rejects.toMatchObject({ code: 'cannot_check' })
    group.before = () => { throw no('offline') }
    await expect(mayDirect(lines, GROUP, CEO, DESIGN)).rejects.toMatchObject({ code: 'offline' })
  })

  it('ends when the owner changes the lines, during the check and after it', async () => {
    const lines = start()
    await lines.save(change(), yes)
    const permit = await lines.permit({ begun: undefined, groupId: GROUP, by: CEO, power: 'delegate', to: DESIGN })
    expect(permit.still()).toBe(true)
    let open!: () => void
    const wait = new Promise<void>((resolve) => (open = resolve))
    group.before = () => wait
    const late = lines.permit({ begun: undefined, groupId: GROUP, by: CEO, power: 'delegate', to: DESIGN })
    // Taking the lines away needs nothing from the Group, so it works offline too.
    await lines.save(change({ opId: 'op-2', expectedVersion: 1, seats: [] }), yes)
    open()
    await expect(late).rejects.toMatchObject({ code: 'stale_revision' })
    expect(permit.still()).toBe(false)
    expect(lines.of(GROUP)).toBeUndefined()
    expect(await mayDirect(lines, GROUP, CEO, DESIGN)).toBe(false)
    expect(changed).toEqual([GROUP, GROUP])
  })
})

describe('a change', () => {
  let approved = true

  it('is made once, also after a restart, and an old one or the same operation for something else is refused', async () => {
    const made = await start().save(change(), yes)
    const lines = start()
    // The answer was lost: the owner’s yes need not be there any more for what is done.
    expect(await lines.save(change(), () => false)).toEqual(made)
    await expect(lines.save(change({ seats: seats().slice(0, 1) }), yes)).rejects.toMatchObject({ code: 'id_conflict' })
    await expect(lines.save(change({ opId: 'op-2' }), yes)).rejects.toMatchObject({ code: 'stale_revision' })
    expect(lines.of(GROUP)).toMatchObject({ version: 1, seats: seats() })
  })

  it('lets one of two changes of the same version win', async () => {
    const lines = start()
    const both = await Promise.allSettled([lines.save(change(), yes), lines.save(change({ opId: 'op-2', seats: seats().slice(0, 1) }), yes)])
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(lines.version(GROUP)).toBe(1)
  })

  it.each<[string, () => void, string]>([
    ['a bot of somebody else', () => void group.owners.set(SALES, ANN), 'not_available'],
    ['a bot that is not in its channel', () => void group.out.add(SALES), 'not_available'],
    ['a yes that was withdrawn while the Group was read', () => void (group.before = () => void (approved = false)), 'unavailable'],
    ['another sign-in while the Group was read', () => void (group.before = () => void (account = 'acc2')), 'unavailable'],
    ['no keyring', () => void (protectedNow.protected = false), 'unprotected']
  ])('is not made with %s', async (_, happens, code) => {
    approved = true
    happens()
    await expect(start().save(change(), () => approved)).rejects.toMatchObject({ code })
    account = 'acc1'
    protectedNow.protected = true
    expect(start().of(GROUP)).toBeUndefined()
  })
  it('is read only as this account’s own sealed file, and one that does not open is not “no lines”', async () => {
    await start().save(change(), yes)
    account = 'acc2'
    expect(start().of(GROUP)).toBeUndefined()
    account = 'acc1'
    const name = readdirSync(root, { recursive: true, encoding: 'utf8' }).find((one) => one.endsWith('.sealed'))!
    const kept = readFileSync(join(root, name))
    writeFileSync(join(root, name), JSON.stringify({ seats: seats() }))
    expect(() => start().of(GROUP)).toThrow(expect.objectContaining({ code: 'storage_unavailable' }))
    writeFileSync(join(root, name), kept)
    const lines = start()
    expect(lines.version(GROUP)).toBe(1)
    lines.left(GROUP)
    expect(start().version(GROUP)).toBe(0)
  })
})

describe('the owner’s window', () => {
  it('takes the lines away offline, for good, and only those it showed', async () => {
    const lines = start()
    await lines.save(change(), yes)
    const permit = await lines.permit({ begun: undefined, groupId: GROUP, by: CEO, power: 'delegate', to: DESIGN })
    group.before = () => { throw no('offline') }
    expect(lines.shown(GROUP)).toMatchObject({ account: 'acc1', lines: { version: 1, seats: seats() } })
    expect(() => lines.remove({ groupId: GROUP, account: 'acc2', version: 1 })).toThrow(expect.objectContaining({ code: 'stale_revision' }))
    expect(() => lines.remove({ groupId: GROUP, account: 'acc1', version: 7 })).toThrow(expect.objectContaining({ code: 'stale_revision' }))
    expect(permit.still()).toBe(true)
    lines.remove({ groupId: GROUP, account: 'acc1', version: 1 })
    expect(permit.still()).toBe(false)
    // The answer was lost, and the approved step comes again.
    lines.remove({ groupId: GROUP, account: 'acc1', version: 1 })
    await expect(lines.save(change(), yes)).rejects.toMatchObject({ code: 'stale_revision' })
    // The bots it named can do less now, not more.
    expect(start().shown(GROUP)).toEqual({ account: 'acc1', held: seats().map(({ botId }) => botId) })
    expect([...start().bounds(GROUP)!.mayAsk(DESIGN)!]).toEqual([])
    expect(start().bounds(GROUP)!.mayAsk(hex(99))).toBeUndefined()
    expect(changed).toEqual([GROUP, GROUP])
  })

  it('takes away lines that can’t be opened only when it was shown that', async () => {
    await start().save(change(), yes)
    protectedNow.protected = false
    const lines = start()
    expect(lines.shown(GROUP)).toEqual({ account: 'acc1', unreadable: true })
    expect(() => lines.remove({ groupId: GROUP, account: 'acc1', version: 1 })).toThrow(expect.objectContaining({ code: 'storage_unavailable' }))
    protectedNow.protected = true
    // Opened again meanwhile: these are lines the owner has not seen.
    expect(() => start().remove({ groupId: GROUP, account: 'acc1' })).toThrow(expect.objectContaining({ code: 'stale_revision' }))
    const name = readdirSync(root, { recursive: true, encoding: 'utf8' }).find((one) => one.endsWith('.sealed'))!
    writeFileSync(join(root, name), 'damaged')
    // Without the keyring nothing could be kept of who is held, so they stay.
    protectedNow.protected = false
    expect(() => lines.remove({ groupId: GROUP, account: 'acc1' })).toThrow(expect.objectContaining({ code: 'unprotected' }))
    protectedNow.protected = true
    lines.remove({ groupId: GROUP, account: 'acc1' })
    expect(start().shown(GROUP)).toEqual({ account: 'acc1', held: [CEO, SHOP] })
  })

  it('is the only one that can ask', async () => {
    const domains = new DomainHandlerRegistry()
    const lines = start()
    await lines.save(change(), yes)
    registerReporting(domains, async () => lines)
    const context = (connection: Record<string, unknown> = {}, more = {}) => ({
      connection: { clientType: 'gui', capabilities: new Set([CHAT_CAPABILITY]), binding: { profileId: 'p1', epoch: 1 }, ...connection }, ...more
    }) as unknown as HandlerContext
    const remove = { groupId: GROUP, account: 'acc1', version: 1 }
    for (const other of [context({ clientType: 'cli' }), context({ bridgeCaller: { node: 'other' } }), context({}, { routedAgent: true })])
      for (const [method, params] of [['read', { groupId: GROUP }], ['remove', remove]] as const)
        await expect(domains.dispatch(other, 'groups.reporting.' + method, params)).rejects.toMatchObject({ code: 'access_denied' })
    await expect(domains.dispatch(context(), 'groups.reporting.remove', { ...remove, seats: [] })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(lines.version(GROUP)).toBe(1)
    await expect(domains.dispatch(context(), 'groups.reporting.remove', remove)).resolves.toEqual({})
    await expect(domains.dispatch(context(), 'groups.reporting.read', { groupId: GROUP })).resolves.toEqual({ account: 'acc1', held: expect.arrayContaining([CEO]) })
  })
})

it('is narrowed by what the server holds a bot to, and never widened by it', async () => {
  let limits: Record<string, string[]> = { [CEO]: [DESIGN, SITE], [SALES]: [CEO, SHOP] }
  const lines = new ReportingLines({
    groups: group as never, root, profileId: 'p1', owner: () => account, codec: () => vault, here: () => [],
    server: { limits: () => limits, state: () => 'waiting', reset: () => undefined }
  })
  // Before any line was set here: another of the owner's computers did.
  expect([...lines.bounds(GROUP)!.mayAsk(CEO)!]).toEqual([DESIGN, SITE])
  await lines.save(change(), yes)
  expect([...lines.bounds(GROUP)!.mayAsk(CEO)!]).toEqual([DESIGN])
  expect([...lines.bounds(GROUP)!.mayAsk(SALES)!]).toEqual([CEO])
  expect([...lines.bounds(GROUP)!.mayAsk(DESIGN)!]).toEqual([CEO, SITE, SHOP])
  const { version } = lines.bounds(GROUP)!
  limits = { ...limits, [CEO]: [] }
  expect([...lines.bounds(GROUP)!.mayAsk(CEO)!]).toEqual([])
  expect(lines.bounds(GROUP)!.version).not.toBe(version)
  expect((await lines.permit({ begun: undefined, groupId: GROUP, by: SALES, power: 'delegate', to: SHOP })).decision).toMatchObject({ do: 'refuse' })
})

it('gives a bot its place back, and holds one that a change leaves out', async () => {
  const lines = start()
  await lines.save(change(), yes)
  await lines.save(change({ opId: 'op-2', expectedVersion: 1, seats: seats().slice(0, 2) }), yes)
  expect(lines.of(GROUP)!.held).toEqual([SALES, SITE, SHOP])
  await lines.save(change({ opId: 'op-3', expectedVersion: 2 }), yes)
  expect(lines.of(GROUP)).not.toHaveProperty('held')
  expect([...lines.bounds(GROUP)!.mayAsk(SALES)!]).toEqual([CEO])
})

describe('lines set on another of the owner’s computers', () => {
  const far = (more: ReportingSeat[] = seats(), held: string[] = []) => ({ seats: more, held })

  it('hold a bot here back, and give it no power', async () => {
    const lines = start()
    expect(lines.bounds(GROUP)).toBeUndefined()
    lines.learned('acc1', GROUP, 'studio', far())
    const bounds = start().bounds(GROUP)!
    // The far CEO may give out work, and the owner never approved that here.
    expect([...bounds.mayAsk(CEO)!]).toEqual([])
    expect([...bounds.mayAsk(DESIGN)!]).toEqual([CEO])
    expect(bounds.mayAsk(hex(99))).toBeUndefined()
    expect((await lines.permit({ begun: undefined, groupId: GROUP, by: CEO, power: 'delegate', to: DESIGN })).decision).toEqual({ do: 'refuse', code: 'no_seat' })
    expect(lines.shown(GROUP)).toEqual({ account: 'acc1', elsewhere: true })
  })

  it('free no bot when they go, whatever that computer says then', () => {
    const lines = start()
    lines.learned('acc1', GROUP, 'studio', far())
    lines.learned('acc1', GROUP, 'studio', far([]))
    expect([...lines.bounds(GROUP)!.mayAsk(DESIGN)!]).toEqual([])
    lines.learned('acc1', GROUP, 'attic', far())
    expect([...lines.bounds(GROUP)!.mayAsk(DESIGN)!]).toEqual([])
    for (const wrong of [undefined, {}, { seats: [seat(DESIGN, 'department', CEO)], held: [] }, { seats: [], held: ['x'] }])
      expect(() => lines.learned('acc1', GROUP, 'studio', wrong)).toThrow(expect.objectContaining({ code: 'cannot_check' }))
    expect(() => lines.learned('acc2', GROUP, 'studio', far())).toThrow(expect.objectContaining({ code: 'cannot_check' }))
    // Nothing new was said, so nobody is told again.
    const { length } = changed
    lines.learned('acc1', GROUP, 'studio', far([]))
    expect(changed).toHaveLength(length)
  })

  it('give way only to what the owner approved here, and are not passed on', async () => {
    const lines = start()
    lines.learned('acc1', GROUP, 'studio', far())
    expect(lines.told(GROUP)).toEqual({ seats: [], held: [] })
    await lines.save(change(), yes)
    expect([...lines.bounds(GROUP)!.mayAsk(CEO)!]).toEqual([DESIGN, SALES])
    lines.remove({ groupId: GROUP, account: 'acc1', version: 1 })
    expect([...lines.bounds(GROUP)!.mayAsk(DESIGN)!]).toEqual([])
    expect(lines.told(GROUP).held).toContain(DESIGN)
  })
})

describe('the bot that made the Group for its owner', () => {
  /** Who has the owner's say, as `GroupCreators` tells it. A version of another number is another say. */
  let say: { botId: string; version: number } | undefined
  let asked: () => unknown
  /** The turn of the owner's words still runs. */
  let begins: boolean
  const withCreator = () => new ReportingLines({
    groups: group as never, root, profileId: 'p1', owner: () => account, codec: () => vault, here: () => [],
    creator: async (_groupId, botId) => {
      await asked()
      const now = say
      return now?.botId === botId ? { version: now.version, still: () => say === now } : undefined
    }
  })
  const ask = (lines: ReportingLines, more: Partial<ReportingQuestion> = {}) =>
    lines.permit({ groupId: GROUP, by: SITE, power: 'delegate', to: SALES, begun: { by: 'owner', still: () => begins }, ...more })
  beforeEach(() => {
    say = { botId: SITE, version: 1 }
    asked = () => undefined
    begins = true
  })

  it.each<[string, Partial<ReportingQuestion>, boolean]>([
    ['gives work to any of its owner’s bots', {}, true],
    ['gives work to its own manager', { to: CEO }, true],
    ['sets targets', { power: 'targets' }, true],
    ['passes work on', { power: 'handoff' }, true],
    ['plans its check-ins', { power: 'schedule', to: undefined }, true],
    ['starts no tools by it, which reach outside the Group', { power: 'tools', to: undefined }, false],
    ['gives no work to a bot of somebody else', { to: hex(30) }, false],
    ['gives no work to one that left', { to: hex(31) }, false],
    ['has none of it when nobody proved who began the turn', { begun: undefined }, false],
    ['has none of it when it goes on with the result of another bot', { begun: { by: 'continued', still: () => true } }, false],
    ['has none of it for a word nobody knows', { begun: { by: 'yes' as never, still: () => true } }, false],
    ['has none of it once that turn is over', { begun: { by: 'owner', still: () => false } }, false]
  ])('%s', async (_, more, go) => {
    group.owners.set(hex(30), ANN)
    // Without lines, and with a seat at their bottom.
    const lines = withCreator()
    expect((await ask(lines, more)).decision.do === 'go').toBe(go)
    await lines.save(change({ seats: seats().map((one) => (one.botId === SITE ? { ...one, powers: [] } : one)) }), yes)
    expect((await ask(lines, more)).decision.do === 'go').toBe(go)
  })

  it('brings nobody else more, also not the bots it gives work to', async () => {
    const lines = withCreator()
    await lines.save(change(), yes)
    for (const by of [CEO, DESIGN, SALES, SHOP]) {
      for (const [power, to] of [['delegate', SITE], ['handoff', SALES], ['targets', CEO], ['tools', undefined]] as const) {
        const strict = await ask(lines, { by, power, to, begun: undefined })
        expect((await ask(lines, { by, power, to })).decision).toEqual(strict.decision)
      }
    }
    expect([...lines.bounds(GROUP)!.mayAsk(SITE)!]).toEqual([DESIGN])
  })

  it('has the place of its seat again once its owner ends the say, between the yes and the effect and during the check', async () => {
    const lines = withCreator()
    await lines.save(change(), yes)
    const permit = await ask(lines)
    expect(permit.still()).toBe(true)
    say = undefined
    expect(permit.still()).toBe(false)
    expect((await ask(lines)).decision).toEqual({ do: 'refuse', code: 'not_in_line' })
    say = { botId: SITE, version: 2 }
    const later = await ask(lines)
    begins = false
    expect(later.still()).toBe(false)
    begins = true
    group.before = () => void (say = undefined)
    expect((await ask(lines)).decision).toEqual({ do: 'refuse', code: 'not_in_line' })
  })

  it('has no say while that can not be told, nor without a seat after it ended', async () => {
    const lines = withCreator()
    asked = () => { throw no('storage_unavailable') }
    expect((await ask(lines)).decision).toEqual({ do: 'refuse', code: 'no_seat' })
    asked = () => undefined
    // Another account signed in while it was asked.
    asked = () => void (account = 'acc2')
    await expect(ask(lines)).rejects.toMatchObject({ code: 'stale_revision' })
  })
})

describe('the part of a setup', () => {
  const plan = {
    group: { groupId: GROUP },
    channels: [{ key: 'top', name: 'top' }, { key: 'design', name: 'design' }],
    bots: [{ key: 'ceo', mousseBotId: 'x', channel: 'top', about: '' }, { key: 'dept', mousseBotId: 'y', channel: 'design', about: '' }]
  }
  const part = { seats: [{ bot: 'ceo', kind: 'ceo', powers: ['delegate'] }, { bot: 'dept', kind: 'department', reportsTo: 'ceo', powers: ['delegate', 'tools'] }] }
  const ids: Record<string, string> = { ceo: CEO, dept: DESIGN, top: channelOf(CEO), design: channelOf(DESIGN) }
  const names = { channel: (key: string) => key, bot: (key: string) => key }
  const at = (more: Partial<SetupStepRun> = {}): SetupStepRun => ({
    account: 'acc1', groupId: GROUP, memberId: ME, channelId: (key) => ids[key]!, botId: (key) => ids[key]!,
    opId: hex(50), signal: new AbortController().signal, still: yes, ...more
  })

  it('shows as granted exactly what each bot then has', async () => {
    const lines = start()
    const section = createReportingSection({ reportingLines: lines })
    const read = section.read(part, plan)
    const granted = section.lines(read, names).filter(({ grants }) => grants).map(({ text }) => text)
    expect(granted).toHaveLength(2)
    // The department asked for tools, which its CEO does not have.
    expect(granted.join()).not.toContain('tools')
    await section.steps(read, names)[0]!.run(at())
    expect(await mayDirect(lines, GROUP, CEO, DESIGN)).toBe(true)
    expect((await lines.permit({ begun: undefined, groupId: GROUP, by: DESIGN, power: 'tools' })).decision).toEqual({ do: 'escalate', to: 'owner' })
  })

  it('runs again after a restart without a second change, and never replaces the lines of another plan', async () => {
    const run = (lines: ReportingLines, more?: Partial<SetupStepRun>) => {
      const section = createReportingSection({ reportingLines: lines })
      return section.steps(section.read(part, plan), names)[0]!.run(at(more))
    }
    await run(start())
    const lines = start()
    await run(lines)
    expect(lines.version(GROUP)).toBe(1)
    await expect(run(lines, { opId: hex(51) })).rejects.toMatchObject({ code: 'stale_revision' })
    await lines.save(change({ opId: 'gone', expectedVersion: 1, seats: [] }), yes)
    await run(lines, { opId: hex(52) })
    expect(lines.version(GROUP)).toBe(3)
  })

  it('changes lines only from exactly what the card showed, and shows all that a bot gains or loses', async () => {
    const lines = start()
    const section = createReportingSection({ reportingLines: lines })
    const run = (change: unknown, opId: string) => section.steps(section.read(change, plan), names)[0]!.run(at({ opId }))
    await run(part, hex(50))
    const more = { before: part.seats, seats: [{ ...part.seats[0], powers: ['tools', 'delegate'] }, part.seats[1]] }
    const shown = section.lines(section.read(more, plan), names)
    expect(shown.map(({ grants }) => !!grants)).toEqual([true, true])
    expect(shown.every(({ text }) => text.startsWith('Changes:'))).toBe(true)
    const less = { before: part.seats, seats: [part.seats[0]] }
    const ends = section.lines(section.read(less, plan), names)
    expect(ends.map(({ grants }) => !!grants)).toEqual([false, false])
    expect(ends[1]!.text).toMatch(/^Ends: .*dept/)
    await run(more, hex(51))
    expect((await lines.permit({ begun: undefined, groupId: GROUP, by: DESIGN, power: 'tools' })).decision).toEqual({ do: 'go' })
    // Its answer was lost. Meanwhile another card, drawn from the lines before it, was agreed to.
    await run(more, hex(51))
    await expect(run(less, hex(52))).rejects.toMatchObject({ code: 'stale_revision' })
    expect(lines.version(GROUP)).toBe(2)
    await run({ before: more.seats, seats: less.seats }, hex(53))
    expect(lines.of(GROUP)).toMatchObject({ version: 3, held: [DESIGN] })
  })

  it.each([
    [{ seats: [{ bot: 'other', kind: 'ceo', powers: [] }] }],
    [{ seats: [{ bot: 'ceo', kind: 'ceo', powers: ['everything'] }] }],
    [{ seats: [{ bot: 'ceo', kind: 'ceo', powers: [], owner: true }] }],
    [{ seats: [] }]
  ])('refuses a part it does not know: %j', (wrong) => {
    expect(() => createReportingSection({ reportingLines: start() }).read(wrong, plan)).toThrow()
  })
})
