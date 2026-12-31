import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GroupCreators } from '../../../src/mms/groups/creator/GroupCreators'
import { GroupTargets, type ManagesPort, type TargetsSetup } from '../../../src/mms/groups/targets/GroupTargets'
import { createTargetsSection } from '../../../src/mms/groups/targets/section'
import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'
import { groupTargetTools } from '../../../src/mms/run/mcp/appTools/groupTargets'
import type { GroupItemChange, GroupItemTurn } from '../../../src/shared/groupTargets'
import { osVault } from './sealedFolder'

/**
 * The bots of one person share targets and tasks across channels, and each reads and changes only what its place, its
 * owner's card and its reporting line allow. Inputs: a lost answer, a restart, a disk that fails, a read that is out of
 * date, and an account, place, view or reporting line that changes while a call runs. For the bot that made the Group also:
 * how its turn began, and an end of its owner's say before or during a call. The Group is a class in this file.
 */
const hex = (n: number) => n.toString(16).padStart(32, '0')
const [GROUP, CEO_ROOM, DESIGN_ROOM, SITE_ROOM, ME, ANN, CEO, DESIGN, SITE, STEP] = [1, 2, 3, 4, 10, 11, 20, 21, 22, 30].map(hex) as string[] as [string, string, string, string, string, string, string, string, string, string]
const no = (code: string) => new DomainRpcError(code, code)
const refused = (code: string) => expect.objectContaining({ code })

class FakeGroup {
  revision = '5'
  me = ME
  role = 'owner'
  rooms = new Map([[CEO_ROOM, [CEO]], [DESIGN_ROOM, [DESIGN]], [SITE_ROOM, [SITE]]].map(([id, botIds]) => [id as string, { memberIds: [ME, ANN], botIds: botIds as string[] }]))
  bots = [CEO, DESIGN, SITE].map((botId) => ({ botId, name: botId.slice(-2), ownerMemberId: ME, online: true })) as { botId: string; name: string; ownerMemberId: string; online: boolean; inactive?: true }[]
  before: (method: string) => unknown = () => undefined

  async call(method: string, input: Record<string, any>): Promise<any> {
    await this.before(method)
    if (method === 'groups.info') return { groupId: GROUP, revision: this.revision, myMemberId: this.me, role: this.role, members: [], bots: this.bots }
    const room = this.rooms.get(input.channelId)
    if (!room) throw no('access_denied')
    return { groupId: GROUP, channelId: input.channelId, revision: this.revision, isGeneral: false, ...room }
  }
}

let root: string, group: FakeGroup, creators: GroupCreators, account: string | undefined, targets: GroupTargets, manages: ReturnType<typeof vi.fn<ManagesPort>>, lineHolds: boolean
let changes: GroupItemChange[]
/** What the turn says when it is asked to hold its answer to the readers who were checked. */
let carries: ReturnType<typeof vi.fn<() => boolean>>
const vault = osVault()
const homes: Record<string, string> = { [CEO]: CEO_ROOM, [DESIGN]: DESIGN_ROOM, [SITE]: SITE_ROOM }
const REPORTS: Record<string, string> = { [DESIGN]: CEO, [SITE]: DESIGN }

/** Each call comes from a turn that answers `carries`, unless a test gives it one that says otherwise. */
class InTurn extends GroupTargets {
  override read(...[by, at, turn]: Parameters<GroupTargets['read']>) { return super.read(by, at, { carries, ...turn }) }
  override list(...[by, query, turn]: Parameters<GroupTargets['list']>) { return super.list(by, query, { carries, ...turn }) }
  override create(...[by, item, turn]: Parameters<GroupTargets['create']>) { return super.create(by, item, { carries, ...turn }) }
  override change(...[by, edit, turn]: Parameters<GroupTargets['change']>) { return super.change(by, edit, { carries, ...turn }) }
}

/** Mousse as it starts over what is on this disk. */
function start() {
  creators = new GroupCreators({
    profileId: 'default', root: join(root, 'creators'), codec: () => vault, owner: () => account, groups: { call: () => group.call('groups.info', {}) },
    personal: (_, botId) => (homes[botId] ? `mousse-${botId}` : undefined), changed: () => undefined
  })
  targets = new InTurn({ groups: group as never, root: join(root, 'targets'), profileId: 'default', owner: () => account, codec: () => vault, home: (_, botId) => homes[botId], manages: (ask) => manages(ask), creator: (groupId, botId) => creators.check(groupId, botId) })
  changes = []
  targets.onChange((change) => changes.push(change))
}

const setup = (more: Partial<TargetsSetup> = {}): TargetsSetup => ({
  account: 'local', groupId: GROUP, memberId: ME, opId: STEP,
  items: [
    { key: 'company', kind: 'target', botId: CEO, channelId: CEO_ROOM, title: '100 customers', measure: { goal: 100, now: 0, unit: 'customers' } },
    { key: 'design', kind: 'target', botId: DESIGN, channelId: DESIGN_ROOM, title: 'New site', under: 'company' },
    { key: 'page', kind: 'task', botId: SITE, channelId: SITE_ROOM, title: 'Price page', under: 'design' }
  ],
  views: [{ botId: CEO, home: CEO_ROOM, channelId: DESIGN_ROOM }],
  ...more
})
const seen = async (by: string) => (await targets.list(by, { groupId: GROUP })).items
const named = async (by: string, title: string) => (await seen(by)).find((item) => item.title === title)!

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'group-targets-'))
  group = new FakeGroup()
  account = 'local'
  lineHolds = true
  carries = vi.fn(() => true)
  manages = vi.fn<ManagesPort>(async ({ by, to }) => ({ decision: REPORTS[to] === by ? { do: 'go' } : { do: 'refuse', code: 'not_in_line' }, still: () => lineHolds }))
  start()
  await targets.setUp(setup(), () => true)
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

describe('what a bot reads', () => {
  it('is its own channel and what the card lets it read, with no hint of the rest', async () => {
    expect((await seen(CEO)).map(({ title }) => title)).toEqual(['100 customers', 'New site'])
    expect((await seen(SITE)).map(({ title }) => title)).toEqual(['Price page'])
    // Its parent is in a channel it may not read.
    expect((await seen(SITE))[0]).not.toHaveProperty('parentId')
    expect((await named(CEO, 'New site')).parentId).toBe((await named(CEO, '100 customers')).itemId)
    const { itemId } = await named(SITE, 'Price page')
    await expect(targets.read(CEO, { groupId: GROUP, itemId })).rejects.toEqual(refused('not_found'))
    await expect(targets.read(CEO, { groupId: GROUP, itemId: hex(999) })).rejects.toEqual(refused('not_found'))
  })

  it('ends with its place, its owner\'s place in the other channel, and its owner', async () => {
    group.rooms.get(DESIGN_ROOM)!.memberIds = [ANN]
    expect((await seen(CEO)).map(({ title }) => title)).toEqual(['100 customers'])
    group.rooms.delete(DESIGN_ROOM)
    expect((await seen(CEO)).map(({ title }) => title)).toEqual(['100 customers'])
    group.bots[0]!.inactive = true
    await expect(seen(CEO)).rejects.toEqual(refused('access_denied'))
    delete group.bots[0]!.inactive
    group.bots[0]!.ownerMemberId = ANN
    await expect(seen(CEO)).rejects.toEqual(refused('access_denied'))
  })

  it('is nothing when the account changes while the Group is read', async () => {
    group.before = () => { account = 'someone-else' }
    await expect(seen(CEO)).rejects.toEqual(refused('unavailable'))
  })

  it('is nothing while the Group keeps changing or can\'t be reached, never an empty list', async () => {
    let n = 5
    group.before = (method) => { if (method === 'groups.info') group.revision = String(++n); else group.revision = String(n + 100) }
    await expect(seen(CEO)).rejects.toEqual(refused('cannot_check'))
    group.before = () => { throw no('offline') }
    await expect(seen(CEO)).rejects.toEqual(refused('offline'))
  })
})

describe('what is of another channel', () => {
  const owners: GroupItemTurn = { begun: { by: 'owner', still: () => true } }
  const titles = async (by: string, turn?: GroupItemTurn) => (await targets.list(by, { groupId: GROUP }, turn)).items.map(({ title }) => title)
  const made = () => creators.give({ account: 'local', groupId: GROUP, memberId: ME, botId: CEO, mousseBotId: `mousse-${CEO}`, opId: 'made' }, () => true)

  it.each<[string, GroupItemTurn]>([
    ['the turn says no', { carries: () => false }],
    ['the turn says nothing of it', { carries: undefined }]
  ])('is not there for a bot with a view when %s, also not as an error or a parent', async (_, closed) => {
    const company = await named(CEO, '100 customers')
    const site = await named(CEO, 'New site')
    // Under one of another channel, as the bot itself may put it.
    const { itemId } = await targets.create(CEO, { opId: 'own', groupId: GROUP, kind: 'task', botId: CEO, title: 'Review', parentId: site.itemId }) as { itemId: string }
    expect(await targets.read(CEO, { groupId: GROUP, itemId })).toMatchObject({ parentId: site.itemId })
    const page = await targets.list(CEO, { groupId: GROUP }, closed)
    expect(page).toMatchObject({ unread: true, items: [{ itemId: company.itemId }, { itemId }] })
    expect(JSON.stringify(page)).not.toContain(site.itemId)
    expect((await targets.read(CEO, { groupId: GROUP, itemId }, closed))).not.toHaveProperty('parentId')
    const edited = await targets.change(CEO, { opId: 'edit', groupId: GROUP, itemId, expectedRevision: 1, state: 'done' }, closed)
    expect(edited).toMatchObject({ item: { state: 'done' } })
    expect(JSON.stringify(edited)).not.toContain(site.itemId)
    const [there, nowhere] = await Promise.all([site.itemId, hex(999)].map((one) => targets.read(CEO, { groupId: GROUP, itemId: one }, closed).catch((error: unknown) => error)))
    expect(there).toEqual(nowhere)
    await expect(targets.change(CEO, { opId: 'x', groupId: GROUP, itemId: site.itemId, expectedRevision: 7, state: 'done' }, closed)).rejects.toEqual(refused('not_found'))
    await expect(targets.create(CEO, { opId: 'y', groupId: GROUP, kind: 'task', botId: CEO, title: 'Under', parentId: site.itemId }, closed)).rejects.toEqual(refused('not_found'))
  })

  it.each([false, undefined])('is not there for the bot that made the Group either when the turn answers %s', async (answer) => {
    made()
    expect(await titles(CEO, owners)).toHaveLength(3)
    expect(await titles(CEO, { ...owners, carries: answer === undefined ? undefined : () => answer })).toEqual(['100 customers'])
  })

  it('holds the answer to its readers before it is given, also that nothing is there', async () => {
    expect(await titles(CEO)).toEqual(['100 customers', 'New site'])
    expect(carries).toHaveBeenCalled()
    rmSync(root, { recursive: true, force: true })
    start()
    await targets.setUp(setup({ items: [] }), () => true)
    carries.mockClear()
    expect(await titles(CEO)).toEqual([])
    expect(carries).toHaveBeenCalled()
    carries.mockClear()
    made()
    await targets.list(CEO, { groupId: GROUP }, owners)
    expect(carries).toHaveBeenCalled()
  })

  it('holds no answer that only has what is of the bot\'s own channel', async () => {
    expect(await titles(SITE)).toEqual(['Price page'])
    const own = await named(CEO, '100 customers')
    carries.mockClear()
    await targets.read(CEO, { groupId: GROUP, itemId: own.itemId })
    await targets.change(CEO, { opId: 'a', groupId: GROUP, itemId: own.itemId, expectedRevision: 1, now: 3 })
    expect((await targets.list(SITE, { groupId: GROUP }))).not.toHaveProperty('unread')
    expect(carries).not.toHaveBeenCalled()
  })

  it('has a pin for each bot that changes with its views alone, and is no guess while it can\'t be read', async () => {
    const pin = targets.pin(GROUP, CEO)
    expect(pin).toEqual(expect.any(String))
    expect(targets.pin(GROUP, SITE)).toBeUndefined()
    expect(targets.pin(hex(77), CEO)).toBeUndefined()
    await targets.create(CEO, { opId: 'own', groupId: GROUP, kind: 'task', botId: CEO, title: 'Review' })
    await targets.setUp(setup({ opId: hex(31), items: [], views: [{ botId: DESIGN, home: DESIGN_ROOM, channelId: SITE_ROOM }] }), () => true)
    start()
    expect(targets.pin(GROUP, CEO)).toBe(pin)
    await targets.setUp(setup({ opId: hex(32), items: [], views: [{ botId: CEO, home: CEO_ROOM, channelId: SITE_ROOM }] }), () => true)
    expect(targets.pin(GROUP, CEO)).not.toBe(pin)
    account = undefined
    expect(() => targets.pin(GROUP, CEO)).toThrow(refused('unavailable'))
    account = 'local'
    const locked = vi.spyOn(vault, 'decrypt').mockReturnValue(null as never)
    expect(() => targets.pin(GROUP, CEO)).toThrow()
    locked.mockRestore()
    targets.left(GROUP)
    expect(targets.pin(GROUP, CEO)).toBeUndefined()
  })
})

describe('a change', () => {
  it('moves its own item once, is told, and is there after a restart', async () => {
    const item = await named(DESIGN, 'New site')
    const edit = { opId: 'a', groupId: GROUP, itemId: item.itemId, expectedRevision: 1, state: 'working' as const, note: 'Half done' }
    await targets.change(DESIGN, edit)
    // The answer was lost: the same operation again changes nothing more.
    expect(await targets.change(DESIGN, edit)).toMatchObject({ item: { revision: 2, state: 'working', note: 'Half done' } })
    expect(changes.filter(({ before }) => before)).toEqual([expect.objectContaining({ version: 2, before: 'open' })])
    start()
    expect(await named(CEO, 'New site')).toMatchObject({ revision: 2, state: 'working', changedBy: { botId: DESIGN } })
    expect((await targets.list(CEO, { groupId: GROUP, after: 1 })).items.map(({ title }) => title)).toEqual(['New site'])
  })

  it('made for an older revision changes nothing', async () => {
    const { itemId } = await named(DESIGN, 'New site')
    await targets.change(DESIGN, { opId: 'a', groupId: GROUP, itemId, expectedRevision: 1, state: 'blocked' })
    await expect(targets.change(DESIGN, { opId: 'b', groupId: GROUP, itemId, expectedRevision: 1, state: 'done' })).rejects.toEqual(refused('stale_revision'))
    await expect(targets.change(DESIGN, { opId: 'a', groupId: GROUP, itemId, expectedRevision: 1, state: 'done' })).rejects.toEqual(refused('id_conflict'))
    expect((await named(DESIGN, 'New site')).state).toBe('blocked')
  })

  it('of two at once keeps one', async () => {
    const { itemId } = await named(DESIGN, 'New site')
    const both = await Promise.allSettled(['done', 'dropped'].map((state) => targets.change(DESIGN, { opId: state, groupId: GROUP, itemId, expectedRevision: 1, state: state as 'done' })))
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
  })

  it('that the disk refuses is told to nobody and can be made again', async () => {
    const { itemId } = await named(DESIGN, 'New site')
    const edit = { opId: 'a', groupId: GROUP, itemId, expectedRevision: 1, state: 'done' as const }
    changes = []
    const full = vi.spyOn(vault, 'encrypt').mockReturnValueOnce(null as never)
    await expect(targets.change(DESIGN, edit)).rejects.toEqual(refused('unprotected'))
    expect(changes).toEqual([])
    expect((await named(DESIGN, 'New site')).state).toBe('open')
    full.mockRestore()
    await expect(targets.change(DESIGN, edit)).resolves.toMatchObject({ item: { state: 'done' } })
  })

  it('leaves what a bot was asked for to whoever asked', async () => {
    const { itemId } = await named(DESIGN, 'New site')
    await expect(targets.change(DESIGN, { opId: 'a', groupId: GROUP, itemId, expectedRevision: 1, title: 'Old site' })).rejects.toEqual(refused('access_denied'))
    await expect(targets.change(CEO, { opId: 'b', groupId: GROUP, itemId, expectedRevision: 1, due: '2027-03-31' })).resolves.toMatchObject({ item: { due: '2027-03-31' } })
    expect(manages).toHaveBeenLastCalledWith({ groupId: GROUP, by: CEO, power: 'targets', to: DESIGN })
  })
})

describe('work for another bot', () => {
  const task = { opId: 'a', groupId: GROUP, kind: 'task' as const, botId: SITE, title: 'Contact page' }

  it('goes to one that reports to it, once, in the channel that one answers in', async () => {
    const made = await targets.create(DESIGN, task)
    expect(await targets.create(DESIGN, task)).toEqual(made)
    expect(await named(SITE, 'Contact page')).toMatchObject({ channelId: SITE_ROOM, madeBy: { botId: DESIGN }, state: 'open' })
    expect(manages).toHaveBeenLastCalledWith({ groupId: GROUP, by: DESIGN, power: 'delegate', to: SITE })
    // Giving work opens nothing of that channel.
    expect((await seen(DESIGN)).map(({ title }) => title)).toEqual(['New site'])
    await expect(targets.create(DESIGN, { ...task, title: 'Another' })).rejects.toEqual(refused('id_conflict'))
  })

  it('is left to whoever may decide, or refused, and nothing is kept', async () => {
    manages.mockResolvedValueOnce({ decision: { do: 'escalate', to: CEO }, still: () => true })
    expect(await targets.create(DESIGN, task)).toEqual({ ask: CEO })
    await expect(targets.create(SITE, { ...task, botId: DESIGN })).rejects.toEqual(refused('access_denied'))
    await expect(targets.create(SITE, { ...task, kind: 'target' })).rejects.toEqual(refused('access_denied'))
    expect((await seen(SITE))).toHaveLength(1)
  })

  it('goes to one beside it only with the power to hand over, and stays that one\'s to change', async () => {
    manages.mockImplementation(async ({ power }) => ({ decision: power === 'handoff' ? { do: 'go' } : { do: 'refuse', code: 'not_in_line' }, still: () => lineHolds }))
    const { itemId } = await targets.create(CEO, { ...task, botId: DESIGN }) as { itemId: string }
    // It can read it here, and still only the bot that has it may change it.
    await expect(targets.change(CEO, { opId: 'b', groupId: GROUP, itemId, expectedRevision: 1, state: 'done' })).rejects.toEqual(refused('access_denied'))
    await expect(targets.create(CEO, { ...task, opId: 'c', kind: 'target', botId: DESIGN })).rejects.toEqual(refused('access_denied'))
    manages.mockImplementation(async () => ({ decision: { do: 'refuse', code: 'not_in_line' }, still: () => lineHolds }))
    await expect(targets.create(CEO, { ...task, opId: 'd', botId: DESIGN })).rejects.toEqual(refused('access_denied'))
  })

  it('is not made when the reporting line ended meanwhile', async () => {
    manages.mockImplementationOnce(async () => {
      lineHolds = false
      return { decision: { do: 'go' }, still: () => lineHolds }
    })
    await expect(targets.create(DESIGN, task)).rejects.toEqual(refused('stale_revision'))
    expect(await seen(SITE)).toHaveLength(1)
  })

  it('can\'t name a parent that the bot may not read', async () => {
    const { itemId } = await named(CEO, '100 customers')
    await expect(targets.create(DESIGN, { ...task, parentId: itemId })).rejects.toEqual(refused('not_found'))
  })
})

describe('the bot that made the Group', () => {
  const owners: GroupItemTurn = { begun: { by: 'owner', still: () => true } }
  const all = async (turn?: GroupItemTurn, by = CEO) => (await targets.list(by, { groupId: GROUP }, turn)).items.map(({ title }) => title)
  const page = async () => named(SITE, 'Price page')
  const end = () => creators.end({ groupId: GROUP, account: 'local', botId: CEO })
  const drop = async (turn: GroupItemTurn | undefined, by = CEO) => {
    const { itemId, revision } = await page()
    return targets.change(by, { opId: `drop-${by}`, groupId: GROUP, itemId, expectedRevision: revision, state: 'dropped' }, turn)
  }
  const give = (turn: GroupItemTurn | undefined, by = CEO) => targets.create(by, { opId: 'give', groupId: GROUP, kind: 'target', botId: SITE, title: 'Ten pages' }, turn)
  const EVERYTHING = ['100 customers', 'New site', 'Price page']
  const AS_ANY = ['100 customers', 'New site']
  beforeEach(() => {
    creators.give({ account: 'local', groupId: GROUP, memberId: ME, botId: CEO, mousseBotId: `mousse-${CEO}`, opId: 'made' }, () => true)
    // No line helps it: what it may do here comes from its owner's say alone.
    manages.mockImplementation(async () => ({ decision: { do: 'refuse', code: 'not_in_line' }, still: () => true }))
  })

  it('reads, adds and changes in each channel when its owner asks it, and does it as itself', async () => {
    expect(await all(owners)).toEqual(EVERYTHING)
    expect(await drop(owners)).toMatchObject({ item: { state: 'dropped', changedBy: { botId: CEO } } })
    const made = await give(owners) as { itemId: string }
    expect(await targets.read(SITE, { groupId: GROUP, itemId: made.itemId })).toMatchObject({ kind: 'target', channelId: SITE_ROOM, madeBy: { botId: CEO } })
    // Also what it was given itself.
    const own = await named(CEO, '100 customers')
    expect(await targets.change(CEO, { opId: 'own', groupId: GROUP, itemId: own.itemId, expectedRevision: 1, title: '200 customers' }, owners)).toMatchObject({ item: { title: '200 customers' } })
    expect(manages).not.toHaveBeenCalled()
  })

  it('still makes a change once, and only to what it read', async () => {
    const { itemId } = await page()
    const edit = { opId: 'a', groupId: GROUP, itemId, expectedRevision: 1, state: 'done' as const }
    await targets.change(CEO, edit, owners)
    expect(await targets.change(CEO, edit, owners)).toMatchObject({ item: { revision: 2 } })
    await expect(targets.change(CEO, { ...edit, opId: 'b', state: 'open' }, owners)).rejects.toEqual(refused('stale_revision'))
    expect(await give(owners)).toEqual(await give(owners))
  })

  it.each<[string, GroupItemTurn | undefined, string]>([
    ['somebody else asked, or nobody said who', undefined, CEO],
    ['a turn says nothing of how it began', {}, CEO],
    ['the chain of its work is over', { begun: { by: 'continued', still: () => false } }, CEO],
    ['a result came back to a bot that it gives work to', { begun: { by: 'continued', still: () => true } }, DESIGN],
    ['a turn began in a way that is not known here', { begun: { by: 'schedule', still: () => true } } as never, CEO],
    ['the turn is no longer known to be the owner\'s', { begun: { by: 'owner', still: () => false } }, CEO],
    ['the owner asked a bot that it gives work to', owners, DESIGN]
  ])('has nothing more than any other bot when %s', async (_, turn, by) => {
    expect(await all(turn, by)).toEqual(by === CEO ? AS_ANY : ['New site'])
    await expect(drop(turn, by)).rejects.toEqual(refused('not_found'))
    await expect(give(turn, by)).rejects.toEqual(refused('access_denied'))
    expect((await page()).state).toBe('open')
  })

  it.each<[string, () => void]>([
    ['its owner ended it', () => end()],
    ['the Group has another owner', () => { group.role = 'member' }],
    ['it can\'t be told', () => { vi.spyOn(creators, 'check').mockRejectedValue(no('storage_unavailable')) }]
  ])('loses it when %s', async (_, over) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    over()
    expect(await all(owners)).toEqual(AS_ANY)
    await expect(drop(owners)).rejects.toEqual(refused('not_found'))
    await expect(give(owners)).rejects.toEqual(refused('access_denied'))
  })

  it('goes on with the result of work it gave, until its owner ends it between what it read and what it changes', async () => {
    let on = true
    const goesOn: GroupItemTurn = { begun: { by: 'continued', still: () => on } }
    expect(await all(goesOn)).toEqual(EVERYTHING)
    expect(await drop(goesOn)).toMatchObject({ item: { revision: 2, state: 'dropped', changedBy: { botId: CEO } } })
    const { itemId, revision } = await targets.read(CEO, { groupId: GROUP, itemId: (await page()).itemId }, goesOn)
    const change = (opId: string) => targets.change(CEO, { opId, groupId: GROUP, itemId, expectedRevision: revision, state: 'done' }, goesOn)
    // Its rounds or its day are over.
    on = false
    await expect(change('late')).rejects.toEqual(refused('not_found'))
    on = true
    end()
    await expect(change('ended')).rejects.toEqual(refused('not_found'))
    await expect(give(goesOn)).rejects.toEqual(refused('access_denied'))
    expect(await page()).toMatchObject({ revision: 2, state: 'dropped' })
  })

  it('has the same say with a result as with its owner\'s own message: title, day, drop and a new target', async () => {
    const goesOn: GroupItemTurn = { begun: { by: 'continued', still: () => true } }
    const { itemId } = await page()
    await expect(targets.change(CEO, { opId: 'a', groupId: GROUP, itemId, expectedRevision: 1, title: 'Prices', due: '2027-03-31' }, goesOn)).resolves.toMatchObject({ item: { title: 'Prices', due: '2027-03-31' } })
    await expect(targets.change(CEO, { opId: 'b', groupId: GROUP, itemId, expectedRevision: 2, state: 'dropped' }, goesOn)).resolves.toMatchObject({ item: { state: 'dropped' } })
    expect(await give(goesOn)).toEqual({ itemId: expect.any(String) })
  })

  // The Group is read for the bot's say, for its place and, last, for the bot that the item is for.
  it.each([1, 2, 3].flatMap((read) => ['change', 'create'].flatMap((what) => ['its owner ends it', 'the turn stops being the owner\'s'].map((why) => ({ read, what, why })))))(
    'keeps no $what when $why during read $read of the call', async ({ read, what, why }) => {
      const { itemId } = await page()
      let on = true
      let reads = 0
      group.before = (method) => {
        if (method !== 'groups.info' || ++reads !== read) return
        if (why === 'its owner ends it') end()
        else on = false
      }
      const turn: GroupItemTurn = { begun: { by: 'owner', still: () => on } }
      await expect(what === 'create' ? give(turn)
        : targets.change(CEO, { opId: 'x', groupId: GROUP, itemId, expectedRevision: 1, state: 'dropped' }, turn)).rejects.toBeInstanceOf(DomainRpcError)
      expect(reads).toBeGreaterThanOrEqual(read)
      group.before = () => undefined
      expect((await seen(SITE)).map((item) => [item.itemId, item.state])).toEqual([[itemId, 'open']])
    })

  it('has it after a restart, and not again once it was ended', async () => {
    start()
    expect(await all(owners)).toEqual(EVERYTHING)
    end()
    start()
    expect(await all(owners)).toEqual(AS_ANY)
  })

  it('reaches only its owner\'s bots that work there, in channels the owner is in', async () => {
    group.bots[2]!.inactive = true
    await expect(give(owners)).rejects.toEqual(refused('not_available'))
    delete group.bots[2]!.inactive
    group.bots[2]!.ownerMemberId = ANN
    await expect(give(owners)).rejects.toEqual(refused('not_available'))
    group.rooms.get(SITE_ROOM)!.memberIds = [ANN]
    expect(await all(owners)).toEqual(AS_ANY)
  })
})

describe('what the owner approved', () => {
  it('is kept once, and a repeat after bots went on undoes nothing', async () => {
    const { itemId } = await named(DESIGN, 'New site')
    await targets.change(DESIGN, { opId: 'a', groupId: GROUP, itemId, expectedRevision: 1, state: 'done' })
    start()
    await targets.setUp(setup(), () => { throw new Error('asked again') })
    expect(await seen(CEO)).toHaveLength(2)
    expect((await named(DESIGN, 'New site')).state).toBe('done')
    await expect(targets.setUp(setup({ views: [] }), () => true)).rejects.toEqual(refused('id_conflict'))
  })

  it.each<[string, string, () => void, () => boolean]>([
    ['the yes was taken back', 'not_confirmed', () => undefined, () => false],
    ['another account signed in', 'unavailable', () => { group.before = () => { account = 'someone-else' } }, () => true],
    ['a bot is not in its channel', 'not_available', () => { group.rooms.get(SITE_ROOM)!.botIds = [] }, () => true],
    ['the Group can\'t be reached', 'offline', () => { group.before = () => { throw no('offline') } }, () => true]
  ])('is kept not at all when %s, and can be tried again', async (_, code, broken, approved) => {
    rmSync(root, { recursive: true, force: true })
    broken()
    await expect(targets.setUp(setup(), approved)).rejects.toEqual(refused(code))
    account = 'local'
    group = new FakeGroup()
    start()
    expect(targets.has(GROUP)).toBe(false)
    await expect(seen(CEO)).rejects.toEqual(refused('not_available'))
    await targets.setUp(setup(), () => true)
    expect(await seen(CEO)).toHaveLength(2)
  })

  it('is nobody else\'s: not another account\'s, not after leaving, and not readable on the disk', async () => {
    const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((file) => file.isFile()).map((file) => join(file.parentPath, file.name))
    expect(files).toHaveLength(1)
    expect(readFileSync(files[0]!).includes('customers')).toBe(false)
    account = 'someone-else'
    await expect(seen(CEO)).rejects.toEqual(refused('not_available'))
    account = 'local'
    writeFileSync(files[0]!, 'damaged')
    // Not read as "nothing there", which a setup would write over.
    await expect(targets.setUp(setup({ opId: hex(31) }), () => true)).rejects.toEqual(refused('storage_unavailable'))
    targets.left(GROUP)
    expect(targets.has(GROUP)).toBe(false)
  })
})

describe('the owner\'s card', () => {
  const plan = {
    group: { name: 'Work' }, channels: [{ key: 'ceo', name: 'ceo' }, { key: 'design', name: 'design' }],
    bots: [{ key: 'boss', mousseBotId: 'b1', channel: 'ceo', about: '' }, { key: 'maker', mousseBotId: 'b2', channel: 'design', about: '' }]
  }
  const part = { items: [{ key: 'site', kind: 'target', bot: 'maker', title: 'New site', due: '2027-03-31' }], reads: [{ bot: 'boss', channel: 'design' }] }
  const names = { bot: (key: string) => key, channel: (key: string) => `#${key}` }

  it('says who gets to read what, and saves exactly that', async () => {
    const setUp = vi.fn(async () => undefined)
    const section = createTargetsSection({ targets: { setUp } })
    const read = section.read(part, plan)
    const lines = section.lines(read, names)
    expect(lines.filter(({ grants }) => grants).map(({ text }) => text)).toEqual([
      expect.stringContaining('update their own'),
      'boss can read all targets and tasks of #design, also later ones, and tell them to everyone in #ceo.'
    ])
    expect(lines[0]!.text).toContain('this computer only')
    const [step] = section.steps(read, names)
    await step!.run({
      account: 'local', groupId: GROUP, memberId: ME, opId: STEP, signal: new AbortController().signal, still: () => true,
      botId: (key) => (key === 'boss' ? CEO : DESIGN), channelId: (key) => (key === 'ceo' ? CEO_ROOM : DESIGN_ROOM)
    })
    expect(setUp).toHaveBeenCalledWith(expect.objectContaining({
      items: [{ key: 'site', kind: 'target', botId: DESIGN, channelId: DESIGN_ROOM, title: 'New site', due: '2027-03-31' }],
      views: [{ botId: CEO, home: CEO_ROOM, channelId: DESIGN_ROOM }]
    }), expect.any(Function))
  })

  it.each([
    ['a bot not in the plan', { items: [{ ...part.items[0], bot: 'other' }] }, 'names no bot'],
    ['an unknown field', { items: [{ ...part.items[0], secret: 1 }] }, 'no field secret'],
    ['a day that does not exist', { items: [{ ...part.items[0], due: '2027-02-30' }] }, 'must be a day'],
    ['items under each other', { items: [{ ...part.items[0], under: 'b' }, { ...part.items[0], key: 'b', under: 'site' }] }, 'under itself'],
    ['a channel not in the plan', { ...part, reads: [{ bot: 'boss', channel: 'other' }] }, 'names no channel']
  ])('refuses %s', (_, wrong, words) => {
    expect(() => createTargetsSection({ targets: { setUp: async () => undefined } }).read(wrong, plan)).toThrow(words)
  })
})

describe('the tools', () => {
  let turn: ({ groupId: string; by: string; activationId: string } & GroupItemTurn) | undefined
  const use = async (name: string, args: Record<string, unknown>) => {
    const tool = groupTargetTools(() => ({ turn: () => turn, targets: () => targets })).find((one) => one.name === name)!
    const { text, isError } = await tool.handler(args, { caller: { threadId: 't' } } as never)
    return isError ? { error: text } : JSON.parse(text)
  }
  beforeEach(() => { turn = { groupId: GROUP, by: DESIGN, activationId: 'act' } })

  it('act as the bot of the turn, and as nobody outside one', async () => {
    const { items } = await use('group_targets_read', { by: CEO, groupId: hex(7) })
    expect(items.map(({ title }: { title: string }) => title)).toEqual(['New site'])
    const saved = await use('group_targets_save', { itemId: items[0].itemId, revision: 1, state: 'done' })
    expect(saved.saved).toMatchObject({ state: 'done', changedBy: { botId: DESIGN } })
    // The same call again, after its answer was lost.
    expect(await use('group_targets_save', { itemId: items[0].itemId, revision: 1, state: 'done' })).toEqual(saved)
    expect((await use('group_targets_read', {})).items).toEqual([])
    turn = undefined
    expect((await use('group_targets_read', {})).error).toContain('no targets')
  })

  it('hand on how the turn began, and take it from no argument', async () => {
    creators.give({ account: 'local', groupId: GROUP, memberId: ME, botId: CEO, mousseBotId: `mousse-${CEO}`, opId: 'made' }, () => true)
    turn = { groupId: GROUP, by: CEO, activationId: 'act' }
    const count = async () => (await use('group_targets_read', { begun: { by: 'owner' } })).items.length
    expect(await count()).toBe(2)
    turn = { ...turn, begun: { by: 'owner', still: () => true } }
    expect(await count()).toBe(3)
    const { itemId } = await named(SITE, 'Price page')
    expect((await use('group_targets_save', { itemId, revision: 1, state: 'done' })).saved).toMatchObject({ state: 'done' })
    expect((await use('group_targets_save', { kind: 'target', title: 'Ten pages', botId: SITE })).saved).toEqual(expect.any(String))
    expect((await use('group_targets_read', { itemId })).item).toMatchObject({ itemId })
  })

  it('ask the turn itself before they tell of another channel, and say so when they can\'t', async () => {
    const own = vi.fn(() => true)
    turn = { groupId: GROUP, by: CEO, activationId: 'act', carries: own }
    expect(await use('group_targets_read', {})).not.toHaveProperty('unread')
    expect(own).toHaveBeenCalled()
    own.mockReturnValue(false)
    // Also what it asks for by name, or says in its arguments.
    expect(await use('group_targets_read', { carries: true })).toMatchObject({ items: [{ title: '100 customers' }], unread: expect.stringContaining('other channels') })
    const { itemId } = await named(DESIGN, 'New site')
    expect((await use('group_targets_read', { itemId })).error).toContain('no such target')
  })

  it('say that nothing was saved when it could not be', async () => {
    const [item] = (await use('group_targets_read', {})).items
    group.before = () => { throw no('offline') }
    expect((await use('group_targets_save', { itemId: item.itemId, revision: 1, state: 'done' })).error).toContain('do not claim')
    group.before = () => undefined
    manages.mockResolvedValueOnce({ decision: { do: 'escalate', to: 'owner' }, still: () => true })
    expect((await use('group_targets_save', { kind: 'task', title: 'X', botId: SITE })).error).toContain('only your owner')
  })
})
