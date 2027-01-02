import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../../../src/mms/config/MousseConfigStore'
import { ChannelSchedules, HOLD_MS } from '../../../src/mms/groups/schedules/ChannelSchedules'
import { registerSchedules } from '../../../src/mms/groups/schedules/registerSchedules'
import { DomainHandlerRegistry, DomainRpcError } from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'
import { ScheduledJobService } from '../../../src/mms/scheduled/ScheduledJobService'
import { ScheduledJobStore } from '../../../src/mms/scheduled/ScheduledJobStore'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import type { ChannelScheduleChange } from '../../../src/shared/groupSchedules'
import { osVault } from './sealedFolder'

/**
 * A channel's schedule posts its owner's message once at its time, and only while the owner may still ask the bot there.
 * Inputs: a stop between posting and noting it, a lost answer, no way to the Group, a place or right that was lost, an
 * edit, pause, delete or other sign-in while it runs, and a computer that was off. Everything here is made up: the
 * Group is a class in this file, and no real schedule or message exists.
 */
const hex = (n: number) => n.toString(16).padStart(32, '0')
const [GROUP, GENERAL, HELP, ME, ANN, BOT, OP] = [1, 2, 3, 10, 11, 20, 30].map(hex) as [string, string, string, string, string, string, string]
const ACCOUNT = 'local'
const WORDS = 'Which releases are still open?'
const DAY = 24 * 60 * 60_000
const no = (code: string) => new DomainRpcError(code, code)

class FakeGroup {
  revision = '5'
  me = ME
  help = { memberIds: [ME, ANN], botIds: [BOT], adminsOnly: false }
  bots = [{ botId: BOT, name: 'Release helper', ownerMemberId: ME, online: true }] as { botId: string; name: string; ownerMemberId: string; online: boolean; inactive?: true }[]
  rightsSet = true
  /** Reading the bot's rights, before it is answered. */
  readRights: () => unknown = () => undefined
  /** Every message the Group has, by the ID its sender gave it. */
  messages = new Map<string, { channelId: string; text: string; mentions: string[] }>()
  committed = new Map<string, number>()
  /** What the bot was doing when each new message came. Only one that listens takes it up. */
  heard: string[] = []
  asked: string[] = []
  before: (method: string) => unknown = () => undefined
  /** After the Group did it: a throw here loses the answer. */
  after: (method: string) => unknown = () => undefined

  async capabilities() {
    return ['groups.send.recoverable' as const]
  }
  async call(method: string, input: Record<string, any>, _signal?: AbortSignal, _chat?: boolean, guard?: { still(): boolean }): Promise<any> {
    await this.before(method)
    if (guard && !guard.still()) throw no('withdrawn')
    this.asked.push(method)
    const answer = this.answer(method, input)
    await this.after(method)
    return answer
  }
  private answer(method: string, input: Record<string, any>) {
    if (method === 'groups.list') return { groups: [] }
    if (method === 'groups.info') return { groupId: GROUP, revision: this.revision, myMemberId: this.me, members: [], bots: this.bots }
    if (method === 'groups.channels.info') {
      const general = input.channelId === GENERAL
      return { groupId: GROUP, channelId: input.channelId, revision: this.revision, isGeneral: general, ...this.help, ...(general ? { botIds: [] } : {}) }
    }
    if (method !== 'groups.send') throw no('unsupported')
    const { clientMessageId, channelId, text, mentions } = input
    const kept = this.messages.get(clientMessageId)
    if (kept && kept.text !== text) throw no('id_conflict')
    if (!kept) {
      this.messages.set(clientMessageId, { channelId, text, mentions })
      this.committed.set(clientMessageId, now)
      this.heard.push(bot)
    }
    return { clientMessageId, committed: this.committed.get(clientMessageId) }
  }
}

let home: string, group: FakeGroup, account: string | undefined, now: number
let bot: 'yes' | 'no' | 'later'
let store: ScheduledJobStore, scheduler: ScheduledJobService, schedules: ChannelSchedules
const vault = osVault()

/** Mousse as it starts over what is on this disk. */
function start() {
  store = new ScheduledJobStore(MousseConfigStore.loadProfile(home))
  scheduler = new ScheduledJobService({ runIsolated: async () => { throw new Error('a channel schedule never starts an agent') } }, store)
  scheduler.setClock(() => new Date(now))
  schedules = new ChannelSchedules({
    groups: group as never,
    jobs: scheduler.channels,
    owner: () => account,
    rights: async (groupId) => ({
      still: () => true,
      call: async (_, input) => {
        await group.readRights()
        return { groupId, botId: input.botId, personal: false, set: group.rightsSet }
      }
    }),
    listens: () => bot,
    codec: () => vault,
    now: () => now
  })
  scheduler.setChannelRunner(schedules)
}
/** The process that held a claim is gone. */
function ownerDied() {
  const path = join(home, 'scheduled', 'jobs-runtime.json')
  const runtime = JSON.parse(readFileSync(path, 'utf8'))
  let claims = 0
  for (const job of Object.values<any>(runtime)) if (job.runClaim) claims++, (job.runClaim.processInstanceId = 'an-earlier-one')
  expect(claims).toBe(1)
  writeFileSync(path, JSON.stringify(runtime))
}

const place = { groupId: GROUP, channelId: HELP, memberId: ME }
const change = (more: Partial<ChannelScheduleChange> = {}): ChannelScheduleChange => ({
  ...place, account: ACCOUNT, opId: OP, botId: BOT, text: WORDS, when: { days: [0, 1, 2, 3, 4, 5, 6], time: '09:00', timeZone: 'UTC' }, ...more
})
const listed = async () => (await schedules.list(place)).schedules
const only = async () => {
  const all = await listed()
  expect(all).toHaveLength(1)
  return all[0]!
}
/** A schedule, with the clock at its first time. */
async function due() {
  const { id } = await schedules.save(change())
  now = Date.parse((await only()).nextAt!) + 1_000
  group.asked = []
  return id
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'channel-schedules-'))
  group = new FakeGroup()
  account = ACCOUNT
  bot = 'yes'
  now = Date.now()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  start()
})
afterEach(() => {
  scheduler.beginShutdown()
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true })
})

describe('a question that is due before its bot listens', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
  afterEach(() => void vi.useRealTimers())
  /** Time goes by, whatever the clock (`now`) says, and what that starts is done. */
  const passes = async (ms: number) => {
    vi.advanceTimersByTime(ms)
    await scheduler.tickNow()
  }
  /** `GroupResponders` tells that the bot listens. */
  const comes = async () => {
    bot = 'yes'
    scheduler.channels.ready()
    await scheduler.tickNow()
  }

  it('waits for it without asking the Group, and is posted once as soon as the bot listens', async () => {
    await due()
    bot = 'later'
    await scheduler.tickNow()
    now += 30_000
    await scheduler.tickNow()
    expect(group.asked).toEqual([])
    await comes()
    await scheduler.tickNow()
    expect(group.heard).toEqual(['yes'])
    expect(await only()).not.toHaveProperty('lastUnsure')
  })

  it.each([['the bot was first', 'yes'], ['another computer runs the bot', 'no']] as const)('is posted at once when %s', async (_, there) => {
    await due()
    bot = there
    await scheduler.tickNow()
    expect(group.heard).toEqual([there])
    expect(await only()).not.toHaveProperty('lastUnsure')
  })

  it('is posted without a bot that never comes, once, and the list says so until the next one was heard', async () => {
    await due()
    bot = 'later'
    await scheduler.tickNow()
    now += HOLD_MS - 1
    await passes(HOLD_MS - 1)
    // Word of something else does not end it.
    scheduler.channels.ready()
    await scheduler.tickNow()
    expect(group.messages.size).toBe(0)
    now += 1
    await passes(1)
    expect(group.heard).toEqual(['later'])
    const one = await only()
    expect(one).toMatchObject({ lastUnsure: true, paused: false })
    expect(one.skipped).toBeUndefined()
    await comes()
    expect(group.messages.size).toBe(1)
    now += DAY
    await scheduler.tickNow()
    expect(group.heard).toEqual(['later', 'yes'])
    expect(await only()).not.toHaveProperty('lastUnsure')
  })

  it('ends its wait also while another process holds the schedules’ files', async () => {
    await due()
    bot = 'later'
    await scheduler.tickNow()
    const busy = [vi.spyOn(store, 'getJob'), vi.spyOn(store, 'listJobs')]
    for (const one of busy) one.mockImplementation(() => { throw new Error('the files are locked') })
    expect(() => vi.advanceTimersByTime(HOLD_MS)).not.toThrow()
    for (const one of busy) one.mockRestore()
    await scheduler.tickNow()
    expect(group.heard).toEqual(['later'])
  })

  it('ends its wait by itself in the running app', async () => {
    scheduler.start()
    await due()
    bot = 'later'
    await scheduler.tickNow()
    vi.advanceTimersByTime(HOLD_MS)
    // The timer alone starts the run. It is only waited for here, without another look of the scheduler.
    vi.useRealTimers()
    await vi.waitFor(() => expect(group.heard).toEqual(['later']))
    await vi.waitFor(async () => expect(await only()).toMatchObject({ lastUnsure: true }))
  })

  it.each<[string, number, number]>([
    ['back, to after it was due', 30_000, -20_000],
    ['forward', 0, 60 * 60_000]
  ])('is held as long as ever when the clock is set %s, and posted once', async (_, before, step) => {
    await due()
    now += before
    bot = 'later'
    await scheduler.tickNow()
    now += step
    await passes(HOLD_MS - 1)
    scheduler.channels.ready()
    await scheduler.tickNow()
    expect(group.messages.size).toBe(0)
    await passes(1)
    expect(group.heard).toEqual(['later'])
    expect(await only()).toMatchObject({ lastUnsure: true })
    await comes()
    await passes(HOLD_MS)
    expect(group.messages.size).toBe(1)
  })

  it('is posted once when the clock is set back to before it was due, as soon as it is due again', async () => {
    await due()
    bot = 'later'
    await scheduler.tickNow()
    now -= 60 * 60_000
    await passes(HOLD_MS)
    expect(group.messages.size).toBe(0)
    now += 60 * 60_000
    await scheduler.tickNow()
    expect(group.heard).toEqual(['later'])
    await scheduler.tickNow()
    expect(group.messages.size).toBe(1)
  })

  it('is held anew after a restart in the middle of the wait, and posted once', async () => {
    await due()
    bot = 'later'
    await scheduler.tickNow()
    schedules.stop()
    scheduler.beginShutdown()
    now += HOLD_MS
    start()
    await scheduler.tickNow()
    expect(group.messages.size).toBe(0)
    await comes()
    expect(group.heard).toEqual(['yes'])
  })

  it('says that the bot may not have answered when Mousse stopped right after posting', async () => {
    await due()
    vi.spyOn(store, 'finishBotClaim').mockReturnValueOnce(null)
    await scheduler.tickNow()
    ownerDied()
    now += 60_000
    start()
    await scheduler.tickNow()
    expect(group.messages.size).toBe(1)
    expect(await only()).toMatchObject({ lastUnsure: true })
  })

  it.each<[string, (id: string) => Promise<unknown>]>([
    ['paused', (id) => schedules.pause({ ...place, account: ACCOUNT, id, paused: true })],
    ['deleted', (id) => schedules.remove({ ...place, account: ACCOUNT, id })]
  ])('is not posted when it is %s while it waits, and its wait ends with it', async (_, act) => {
    const id = await due()
    bot = 'later'
    await scheduler.tickNow()
    await act(id)
    const ready = vi.spyOn(scheduler.channels, 'ready')
    await passes(HOLD_MS)
    expect(ready).not.toHaveBeenCalled()
    await comes()
    expect(group.messages.size).toBe(0)
  })
})

describe("a run whose bot's rights can't be read", () => {
  /** What the log says of schedules that wait. */
  const waited = () => vi.mocked(console.warn).mock.calls.filter(([what]) => String(what).includes('a schedule waits')).map(([, more]) => more)
  const failing = (code: string, times = Infinity) => {
    let left = times
    group.readRights = () => { if (left-- > 0) throw no(code) }
  }

  it.each(['cannot_check', 'unavailable', 'withdrawn'])('reads them again at once when the Group changed under it (%s), and posts once', async (code) => {
    await due()
    failing(code, 2)
    await scheduler.tickNow()
    expect(group.messages.size).toBe(1)
    expect(waited()).toEqual([])
  })

  it('goes by what they are then: nothing is posted once nobody may ask the bot', async () => {
    await due()
    let reads = 0
    group.readRights = () => {
      if (reads++) return
      group.rightsSet = false
      throw no('cannot_check')
    }
    await scheduler.tickNow()
    expect(group.messages.size).toBe(0)
    expect((await only()).skipped?.reason).toMatch(/Nobody may ask/)
  })

  it.each(['cannot_check', 'withdrawn'])('waits for word of that Group while it stays so (%s), says the code alone, and posts once after it', async (code) => {
    // As the app has it. Before that a word starts nothing.
    scheduler.start()
    await due()
    failing(code)
    await scheduler.tickNow()
    expect(waited()).toEqual([{ code }])
    group.readRights = () => undefined
    await scheduler.tickNow()
    scheduler.channels.ready(hex(99))
    await scheduler.tickNow()
    expect(group.messages.size).toBe(0)
    scheduler.channels.ready(GROUP)
    await vi.waitFor(() => expect(group.messages.size).toBe(1))
    await scheduler.tickNow()
    expect(group.messages.size).toBe(1)
  })

  it('word of another Group that comes while it runs is none for it, and uses up no try', async () => {
    scheduler.start()
    await due()
    let reads = 0
    let fail = true
    group.readRights = () => {
      if (!fail) return
      reads++
      scheduler.channels.ready(hex(99))
      throw no('cannot_check')
    }
    await scheduler.tickNow()
    await scheduler.tickNow()
    const before = reads
    await scheduler.tickNow()
    expect(reads).toBe(before)
    expect(waited()).toEqual([{ code: 'cannot_check' }])
    fail = false
    scheduler.channels.ready(GROUP)
    await vi.waitFor(() => expect(group.messages.size).toBe(1))
  })

  it('is given up after a few such words, and says so', async () => {
    await due()
    failing('withdrawn')
    for (let n = 0; n < 5; n++) {
      scheduler.channels.ready(GROUP)
      await scheduler.tickNow()
    }
    await vi.waitFor(async () => expect((await only()).skipped?.reason).toMatch(/could not be reached/))
    expect(group.messages.size).toBe(0)
  })

  it('goes on at once after a word that came while it ran, without another look of the scheduler', async () => {
    scheduler.start()
    await due()
    let reads = 0
    group.readRights = () => {
      if (++reads > 3) return
      if (reads === 3) scheduler.channels.ready(GROUP)
      throw no('cannot_check')
    }
    await scheduler.tickNow()
    await vi.waitFor(() => expect(group.messages.size).toBe(1))
    expect(reads).toBe(4)
  })

  it('says why it waits without an account, and not a word of the Group', async () => {
    await due()
    account = undefined
    await scheduler.tickNow()
    expect(waited()).toEqual([{ code: 'no_account' }])
    const said = JSON.stringify(vi.mocked(console.warn).mock.calls)
    for (const secret of [WORDS, GROUP, HELP, BOT, 'Release helper']) expect(said).not.toContain(secret)
  })
})

describe('a run', () => {
  it('posts once as its owner, in its channel only, and moves on to the next day', async () => {
    await due()
    const first = Date.parse((await only()).nextAt!)
    await scheduler.tickNow()
    await scheduler.tickNow()
    expect([...group.messages.values()]).toEqual([{ channelId: HELP, text: expect.stringContaining(WORDS), mentions: [BOT] }])
    expect([...group.messages.values()][0]!.text).toMatch(/^@Release helper /)
    expect(await only()).toMatchObject({ paused: false, lastAt: new Date(first).toISOString(), nextAt: new Date(first + DAY).toISOString() })
    now = first + DAY + 1_000
    await scheduler.tickNow()
    expect(group.messages.size).toBe(2)
  })

  it('posts nothing twice when Mousse stopped after posting and before noting it', async () => {
    await due()
    vi.spyOn(store, 'finishBotClaim').mockReturnValueOnce(null)
    await scheduler.tickNow()
    expect(group.messages.size).toBe(1)
    ownerDied()
    start()
    now += 60_000
    await scheduler.tickNow()
    expect(group.asked.filter((method) => method === 'groups.send')).toHaveLength(2)
    expect(group.messages.size).toBe(1)
    expect((await only()).lastAt).toBeDefined()
  })

  it('after a lost answer tries once something changed, not at each tick, and posts nothing twice', async () => {
    await due()
    group.after = (method) => {
      if (method === 'groups.send') throw no('timeout')
    }
    await scheduler.tickNow()
    group.after = () => undefined
    const asked = group.asked.length
    now += 60_000
    await scheduler.tickNow()
    await scheduler.tickNow()
    expect(group.asked).toHaveLength(asked)
    scheduler.channels.ready()
    await scheduler.tickNow()
    expect(group.asked.length).toBeGreaterThan(asked)
    expect(group.messages.size).toBe(1)
    expect((await only()).skipped).toBeUndefined()
  })

  it('a Group nobody heard of again does not hold back the next day', async () => {
    await due()
    group.before = () => {
      throw no('unavailable')
    }
    await scheduler.tickNow()
    group.before = () => undefined
    now += DAY
    await scheduler.tickNow()
    expect(group.messages.size).toBe(1)
  })

  it('gives an occurrence up after a few tries', async () => {
    await due()
    group.before = () => {
      throw no('unavailable')
    }
    for (let i = 0; i < 8; i++) {
      scheduler.channels.ready()
      await scheduler.tickNow()
    }
    expect(group.messages.size).toBe(0)
    expect(await only()).toMatchObject({ paused: false, skipped: { reason: expect.any(String) } })
  })

  it.each([
    ['11 hours late', 11, 1],
    ['closer to the next time', 13, 0]
  ])('runs one that was missed only when it is not too late: %s', async (_, hours, posts) => {
    await due()
    now += 3 * DAY + hours * 60 * 60_000
    await scheduler.tickNow()
    await scheduler.tickNow()
    expect(group.messages.size).toBe(posts)
    expect(Date.parse((await only()).nextAt!)).toBeGreaterThan(now)
  })
})

describe('permissions at the time it runs', () => {
  it.each<[string, () => void]>([
    ['its bot left the Group', () => { group.bots = [] }],
    ['its bot belongs to someone else', () => { group.bots[0]!.ownerMemberId = ANN }],
    ['its bot left the channel', () => { group.help.botIds = [] }],
    ['its owner left the channel', () => { group.help.memberIds = [ANN] }],
    ['its owner joined again as another member', () => { group.me = ANN }],
    ['the Group refuses its owner', () => { group.before = () => { throw no('access_denied') } }]
  ])('posts nothing and pauses when %s, and is not resumed while that holds', async (_, lose) => {
    const id = await due()
    lose()
    await scheduler.tickNow()
    expect(await only()).toMatchObject({ paused: true, pausedReason: expect.any(String) })
    await expect(schedules.pause({ ...place, account: ACCOUNT, id, paused: false })).rejects.toBeInstanceOf(DomainRpcError)
    now += DAY
    await scheduler.tickNow()
    expect(await only()).toMatchObject({ paused: true })
    expect(group.messages.size).toBe(0)
  })

  it.each<[string, () => void, () => void]>([
    ['only admins may post', () => { group.help.adminsOnly = true }, () => { group.help.adminsOnly = false }],
    ['nobody may ask the bot', () => { group.rightsSet = false }, () => { group.rightsSet = true }],
    ['someone else is signed in', () => { account = 'someone' }, () => { account = ACCOUNT }]
  ])('posts nothing while %s, and goes on the next day', async (_, lose, back) => {
    await due()
    lose()
    await scheduler.tickNow()
    expect(group.messages.size).toBe(0)
    back()
    expect(await only()).toMatchObject({ paused: false, skipped: { reason: expect.any(String) } })
    now += DAY
    await scheduler.tickNow()
    expect(group.messages.size).toBe(1)
    expect((await only()).skipped).toBeUndefined()
  })

  it.each<[string, (id: string) => Promise<unknown>]>([
    ['paused', (id) => schedules.pause({ ...place, account: ACCOUNT, id, paused: true })],
    ['deleted', (id) => schedules.remove({ ...place, account: ACCOUNT, id })],
    ['signed out', async () => { account = undefined }]
  ])('sends nothing when it is %s after its checks', async (_, act) => {
    const id = await due()
    let done = false
    group.before = async (method) => {
      if (method !== 'groups.send' || done) return
      done = true
      await act(id)
    }
    await scheduler.tickNow()
    expect(done).toBe(true)
    expect(group.messages.size).toBe(0)
  })

  it('sends the new words when it is changed while it runs', async () => {
    const id = await due()
    const { revision } = await only()
    let done = false
    group.before = async (method) => {
      if (method !== 'groups.send' || done) return
      done = true
      await schedules.save(change({ change: { id, revision }, text: 'What is left to do?' }))
    }
    await scheduler.tickNow()
    await scheduler.tickNow()
    expect([...group.messages.values()].map(({ text }) => text)).toEqual([expect.stringContaining('What is left to do?')])
  })
})

describe('managing it', () => {
  it('is out of reach of automations and agent tools, and its words are not readable on disk', async () => {
    const id = await due()
    expect(scheduler.listJobs()).toEqual([])
    expect(scheduler.getJob(id)).toBeUndefined()
    expect(scheduler.updateJob(id, { prompt: 'Something else' })).toBeNull()
    expect(scheduler.triggerJob(id, 'local')).toBeNull()
    expect(scheduler.pauseJob(id)).toBeNull()
    expect(scheduler.deleteJob(id)).toBe(false)
    expect((await only()).text).toBe(WORDS)
    const files = readdirSync(home, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) expect(readFileSync(join(file.parentPath, file.name), 'utf8')).not.toContain(WORDS)
  })

  it('makes one schedule of a request that is repeated, and none without the right to ask the bot', async () => {
    const { id } = await schedules.save(change())
    expect(await schedules.save(change())).toEqual({ id })
    await only()
    group.rightsSet = false
    await expect(schedules.save(change({ opId: hex(31) }))).rejects.toMatchObject({ code: 'schedule_refused' })
    await only()
  })

  it('is seen and changed only in its own channel, by its own account, as it was read', async () => {
    const { id } = await schedules.save(change())
    const { revision } = await only()
    const elsewhere = { ...place, channelId: GENERAL }
    expect((await schedules.list(elsewhere)).schedules).toEqual([])
    await expect(schedules.remove({ ...elsewhere, account: ACCOUNT, id })).rejects.toMatchObject({ code: 'not_found' })
    await expect(schedules.save(change({ change: { id, revision: hex(99) } }))).rejects.toMatchObject({ code: 'stale_revision' })
    account = 'someone'
    expect(await listed()).toEqual([])
    await expect(schedules.pause({ ...place, account: ACCOUNT, id, paused: true })).rejects.toMatchObject({ code: 'stale_revision' })
    await expect(schedules.remove({ ...place, account: 'someone', id })).rejects.toMatchObject({ code: 'not_found' })
    account = ACCOUNT
    await schedules.save(change({ change: { id, revision }, when: { days: [1], time: '18:30', timeZone: 'Asia/Kolkata' } }))
    expect(await only()).toMatchObject({ id, when: { days: [1], time: '18:30', timeZone: 'Asia/Kolkata' }, nextAt: expect.stringMatching(/T13:00:00/) })
  })

  it('pauses offline, and goes with its Group', async () => {
    const id = await due()
    group.before = () => {
      throw no('unavailable')
    }
    await schedules.pause({ ...place, account: ACCOUNT, id, paused: true })
    await scheduler.tickNow()
    expect(group.asked).toEqual([])
    expect(await only()).toMatchObject({ paused: true })
    schedules.left(GROUP)
    expect(await listed()).toEqual([])
  })
})

it('says which running schedule asked something, and stands by it until it is edited, paused or gone', async () => {
  const { id } = await schedules.save(change())
  const at = { groupId: GROUP, channelId: HELP, botId: BOT, text: `@Release helper ${WORDS}\n\n(Scheduled message)` }
  const by = schedules.asking(at)
  expect(by).toMatchObject({ id })
  if (!by || by === 'unknown') throw new Error('no schedule')
  expect(schedules.stands(GROUP, by)).toBe(true)
  expect(schedules.asking({ ...at, text: WORDS })).toBeUndefined()
  for (const other of [{ ...at, channelId: GENERAL }, { ...at, botId: ANN }, { ...at, text: `@Release helper And more\n\n(Scheduled message)` }]) expect(schedules.asking(other)).toBe('unknown')
  await schedules.pause({ ...place, account: ACCOUNT, id, paused: true })
  expect([schedules.stands(GROUP, by), schedules.asking(at)]).toEqual([false, 'unknown'])
  await schedules.pause({ ...place, account: ACCOUNT, id, paused: false })
  expect(schedules.stands(GROUP, by)).toBe(true)
  const { revision } = await only()
  await schedules.save(change({ change: { id, revision }, text: 'Something else?' }))
  expect(schedules.stands(GROUP, by)).toBe(false)
  account = undefined
  expect(() => schedules.stands(GROUP, by)).toThrow()
})

it('only a live local window manages schedules, with exact times', async () => {
  const domains = new DomainHandlerRegistry()
  const service = { list: vi.fn(), save: vi.fn(async () => ({ id: 'x' })), pause: vi.fn(), remove: vi.fn() }
  registerSchedules(domains, async () => service as never)
  const context = (connection: Record<string, unknown> = {}, more = {}) => ({
    connection: { clientType: 'gui', capabilities: new Set([CHAT_CAPABILITY]), binding: { profileId: 'one', epoch: 1 }, ...connection }, ...more
  }) as unknown as HandlerContext
  const id = 'channel-' + hex(5)
  const calls = { list: place, save: change(), pause: { ...place, account: ACCOUNT, id, paused: true }, remove: { ...place, account: ACCOUNT, id } }
  for (const [method, params] of Object.entries(calls)) {
    for (const other of [context({ clientType: 'cli' }), context({ bridgeCaller: { node: 'other' } }), context({}, { routedAgent: true })])
      await expect(domains.dispatch(other, 'groups.schedules.' + method, params)).rejects.toMatchObject({ code: 'access_denied' })
  }
  const { when } = change()
  for (const bad of [{ days: [] }, { days: [1, 1] }, { days: [2, 1] }, { days: [7] }, { time: '9:00' }, { time: '24:00' }, { timeZone: 'Nowhere/Land' }])
    await expect(domains.dispatch(context(), 'groups.schedules.save', { ...change(), when: { ...when, ...bad } })).rejects.toMatchObject({ code: 'invalid_params' })
  for (const mock of Object.values(service)) expect(mock).not.toHaveBeenCalled()
  await expect(domains.dispatch(context(), 'groups.schedules.save', change())).resolves.toEqual({ id: 'x' })
})
