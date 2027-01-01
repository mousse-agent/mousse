/**
 * A scheduled rollup is posted once at its time, says what it is, and only while its owner may read and post there.
 * Inputs: a stop or lost answer around the send, with and without new messages before the next start, saved words that are gone, a model that would answer differently the second time, nothing new, its
 * own earlier post, those of other schedules and members, messages that arrive while it is written, access lost before, during and after writing, a model that fails, and an edit, pause or delete while
 * it is written. Everything is made up: the Group is a class in this file, and no schedule or message is real.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../../../src/mms/config/MousseConfigStore'
import { ChannelRollups } from '../../../src/mms/groups/rollups/ChannelRollups'
import type { RollupLine } from '../../../src/mms/groups/rollups/rollupModel'
import { ScheduledRollups } from '../../../src/mms/groups/rollups/ScheduledRollups'
import { ChannelSchedules } from '../../../src/mms/groups/schedules/ChannelSchedules'
import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'
import { ScheduledJobService } from '../../../src/mms/scheduled/ScheduledJobService'
import { ScheduledJobStore } from '../../../src/mms/scheduled/ScheduledJobStore'
import type { RollupScheduleChange } from '../../../src/shared/groupRollups'
import { osVault } from './sealedFolder'
import { wireMessage, wirePage } from '../../fixtures/groups/messages'

const hex = (n: number) => n.toString(16).padStart(32, '0')
const [GROUP, HELP, ME, ANN, OP] = [1, 3, 10, 11, 30].map(hex) as [string, string, string, string, string]
const DAY = 24 * 60 * 60_000
const no = (code: string) => new DomainRpcError(code, code)
type Said = { messageId: string; memberId: string; text: string; mentions?: string[] }

class FakeGroup {
  revision = '5'
  role = 'member'
  help = { memberIds: [ME, ANN], botIds: [], adminsOnly: false }
  log: Said[] = []
  sends = 0
  before: (method: string) => unknown = () => undefined
  /** After the Group did it: a throw here loses the answer. */
  after: (method: string) => unknown = () => undefined

  say(...texts: string[]) {
    for (const text of texts) this.log.push({ messageId: hex(1000 + this.log.length), memberId: ANN, text })
  }
  get posts() {
    return this.log.filter((one) => one.memberId === ME)
  }
  async capabilities() {
    return ['groups.send.recoverable' as const]
  }
  async call(method: string, input: Record<string, any>, _signal?: AbortSignal, _chat?: boolean, guard?: { still(): boolean }): Promise<any> {
    await this.before(method)
    if (guard && !guard.still()) throw no('withdrawn')
    const answer = this.answer(method, input)
    await this.after(method)
    return answer
  }
  private answer(method: string, input: Record<string, any>) {
    if (method === 'groups.list') return { groups: [] }
    if (method === 'groups.info')
      return { groupId: GROUP, revision: this.revision, myMemberId: ME, role: this.role, bots: [], members: [{ memberId: ME, name: 'Mina' }, { memberId: ANN, name: 'Ann' }] }
    expect(input.channelId).toBe(HELP)
    if (method === 'groups.channels.info') return { groupId: GROUP, channelId: HELP, name: 'help', revision: this.revision, isGeneral: false, ...this.help }
    if (method === 'groups.history') {
      const end = input.before === undefined ? this.log.length : Number(input.before) - 1
      const start = Math.max(0, end - 12)
      const messages = this.log.slice(start, end).map((one, i) => wireMessage({ ...one, sequence: String(start + i + 1) }))
      return wirePage({ groupId: GROUP, channelId: HELP }, messages, { head: String(this.log.length), ...(start ? { older: true } : {}) }, input)
    }
    if (method !== 'groups.send') throw no('unsupported')
    this.sends++
    // Only a summary of other channels names one.
    expect(input).not.toHaveProperty('expectedRevision')
    const { clientMessageId: messageId, text, mentions } = input
    const kept = this.log.find((one) => one.messageId === messageId)
    if (kept && kept.text !== text) throw no('id_conflict')
    if (!kept) this.log.push({ messageId, memberId: ME, text, mentions })
    return { clientMessageId: messageId }
  }
}

let home: string, group: FakeGroup, account: string | undefined, now: number, offered: boolean
let read: string[][], write: (lines: readonly RollupLine[]) => Promise<string>
let store: ScheduledJobStore, scheduler: ScheduledJobService, schedules: ChannelSchedules
const vault = osVault()

/** Mousse as it starts over what is on this disk. */
function start() {
  store = new ScheduledJobStore(MousseConfigStore.loadProfile(home))
  scheduler = new ScheduledJobService({ runIsolated: async () => { throw new Error('a channel schedule never starts an agent') } }, store)
  scheduler.setClock(() => new Date(now))
  const rollups = new ChannelRollups({
    groups: group as never,
    owner: () => account,
    models: {
      list: () => (offered ? [{ instanceId: 'pi', model: 'chat' }] : []),
      summarize: async (_route, lines) => {
        read.push(lines.map((line) => line.text))
        return write(lines)
      }
    }
  })
  schedules = new ChannelSchedules({
    groups: group as never,
    jobs: scheduler.channels,
    owner: () => account,
    rights: async () => { throw new Error('a rollup asks no bot') },
    rollups: new ScheduledRollups({ rollups, label: () => (offered ? 'Chat model' : undefined), root: join(home, 'rollups'), codec: () => vault }),
    codec: () => vault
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
const change = (more: Partial<RollupScheduleChange> = {}): RollupScheduleChange => ({
  ...place, account: 'local', opId: OP, instanceId: 'pi', model: 'chat', when: { days: [0, 1, 2, 3, 4, 5, 6], time: '09:00', timeZone: 'UTC' }, ...more
})
const only = async () => {
  const { schedules: all } = await schedules.listRollups(place)
  expect(all).toHaveLength(1)
  return all[0]!
}
/** A schedule, with the clock at its first time. */
async function due() {
  const { id } = await schedules.saveRollup(change())
  now = Date.parse((await only()).nextAt!) + 1_000
  return id
}
const again = async () => {
  scheduler.channels.ready()
  await scheduler.tickNow()
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'scheduled-rollups-'))
  group = new FakeGroup()
  group.say('We ship on Friday', 'Who prints it?')
  account = 'local'
  offered = true
  now = Date.now()
  read = []
  // No two answers are the same, as with a real model.
  write = async () => 'Summary ' + read.length
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  start()
})
afterEach(() => {
  schedules.stop()
  scheduler.beginShutdown()
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true })
})

describe('what it posts', () => {
  it('says that it is a scheduled summary, of what, and who wrote it, and mentions nobody', async () => {
    await due()
    write = async () => `@Ann asked <@${hex(20)}>`
    await scheduler.tickNow()
    expect(group.posts).toHaveLength(1)
    const [{ text, mentions }] = group.posts as [Said]
    const [head, body] = text.split('\n\n')
    // The clock of the computer that runs the tests decides the zone.
    expect(head).toMatch(/ for \d+ [A-Z][a-z]{2} \d{4}, \d\d:\d\d GMT/)
    for (const part of ['Scheduled summary', '#help', '2 messages', 'Written by Chat model', 'not by Mina']) expect(head).toContain(part)
    expect(body).not.toContain('@')
    expect(mentions).toEqual([])
  })

  it('goes on after what the last one covered, without that one, and is silent when nothing is new', async () => {
    await due()
    await scheduler.tickNow()
    now += DAY
    await scheduler.tickNow()
    expect(group.posts).toHaveLength(1)
    expect((await only()).skipped).toBeUndefined()
    expect(Date.parse((await only()).lastAt!)).toBeLessThan(now - DAY + 60_000)
    group.say('Ann prints it')
    now += DAY
    await scheduler.tickNow()
    expect(group.posts).toHaveLength(2)
    expect(read).toEqual([['We ship on Friday', 'Who prints it?'], ['Ann prints it']])
    expect((await only()).skipped).toBeUndefined()
  })

  it('never summarizes a summary, of its own, of another schedule or of another member', async () => {
    await due()
    await schedules.saveRollup(change({ opId: hex(31) }))
    await scheduler.tickNow()
    expect(group.posts).toHaveLength(2)
    // Written by hand, as Ann's own schedule posts it from her computer.
    const heading = 'Scheduled summary of #help for 30 Dec 2026, 09:00 GMT-3: 2 messages. Written by Their model, not by Ann.'
    group.say(`${heading}\n\nAll quiet\n\nEnd of the scheduled summary for 30 Dec 2026, 09:00 GMT-3.`)
    for (let day = 0; day < 3; day++) {
      now += DAY
      await scheduler.tickNow()
    }
    expect(group.posts).toHaveLength(2)
    expect(read).toHaveLength(2)
    const answer = `${heading}\n\nThat one is wrong: Ann prints it`
    group.say(answer)
    now += DAY
    await scheduler.tickNow()
    expect(group.posts).toHaveLength(4)
    expect(read.slice(2)).toEqual([[answer], [answer]])
  })

  it('covers what was said while it was written once, in the next one', async () => {
    await due()
    write = async () => {
      group.say('Said meanwhile')
      return 'Summary'
    }
    await scheduler.tickNow()
    write = async () => 'Summary'
    for (let day = 0; day < 2; day++) {
      now += DAY
      await scheduler.tickNow()
    }
    expect(read).toEqual([['We ship on Friday', 'Who prints it?'], ['Said meanwhile']])
    expect(group.posts).toHaveLength(2)
  })
})

describe('posted once', () => {
  it.each<[string, () => void]>([
    ['arrived', () => { group.after = (method) => { if (method === 'groups.send') throw no('timeout') } }],
    ['did not arrive', () => { group.before = (method) => { if (method === 'groups.send') throw no('unavailable') } }]
  ])('a send without an answer that %s is tried again with the same words, without the model', async (_, lose) => {
    await due()
    lose()
    await scheduler.tickNow()
    group.before = group.after = () => undefined
    group.say('Said meanwhile')
    await again()
    expect(group.posts.map(({ text }) => text)).toEqual([expect.stringContaining('Summary 1')])
    expect(read).toHaveLength(1)
    for (let day = 0; day < 2; day++) {
      now += DAY
      await scheduler.tickNow()
    }
    expect(read.slice(1)).toEqual([['Said meanwhile']])
  })

  /** The Group has the summary, and Mousse stops before the scheduler noted that it ran. */
  async function stoppedAfterPosting() {
    await due()
    vi.spyOn(store, 'finishBotClaim').mockReturnValueOnce(null)
    await scheduler.tickNow()
    expect(group.posts).toHaveLength(1)
    ownerDied()
  }

  it('when Mousse stopped after posting and somebody wrote before it started again', async () => {
    await stoppedAfterPosting()
    group.say('Said after the stop')
    start()
    now += 60_000
    await scheduler.tickNow()
    expect(group.sends).toBe(2)
    expect(group.posts).toHaveLength(1)
    expect(read).toHaveLength(1)
    expect((await only()).lastAt).toBeDefined()
    now += DAY
    await scheduler.tickNow()
    expect(read.slice(1)).toEqual([['Said after the stop']])
    expect(group.posts).toHaveLength(2)
  })

  it('and not again by somebody who lost the channel meanwhile', async () => {
    await stoppedAfterPosting()
    group.help.memberIds = [ANN]
    start()
    now += 60_000
    await scheduler.tickNow()
    expect(group.sends).toBe(1)
    expect(await only()).toMatchObject({ paused: true })
  })

  it('and when its saved words are gone, what the new ones cover is not taken as covered', async () => {
    await stoppedAfterPosting()
    rmSync(join(home, 'rollups'), { recursive: true })
    group.say('Said after the stop')
    start()
    now += 60_000
    await scheduler.tickNow()
    expect(group.sends).toBe(2)
    expect(group.posts).toHaveLength(1)
    expect((await only()).skipped?.reason).toMatch(/already made/)
    now += DAY
    await scheduler.tickNow()
    expect(group.posts).toHaveLength(2)
    expect(read.at(-1)).toContain('Said after the stop')
  })

  it('when Mousse stopped after posting and before noting it', async () => {
    await due()
    vi.spyOn(store, 'finishBotClaim').mockReturnValueOnce(null)
    await scheduler.tickNow()
    ownerDied()
    start()
    now += 60_000
    await scheduler.tickNow()
    expect(group.posts).toHaveLength(1)
    expect((await only()).lastAt).toBeDefined()
  })
})

describe('permissions', () => {
  const lost: [string, () => void, 'paused' | 'skipped'][] = [
    ['its owner left the channel', () => { group.help.memberIds = [ANN] }, 'paused'],
    ['only admins may post', () => { group.help.adminsOnly = true }, 'skipped'],
    ['someone else signed in', () => { account = 'someone' }, 'skipped']
  ]
  it.each(lost)('reads and posts nothing when %s before it runs', async (_, lose, then) => {
    await due()
    lose()
    await scheduler.tickNow()
    account = 'local'
    expect(read).toEqual([])
    expect(group.posts).toEqual([])
    expect((await only()).paused).toBe(then === 'paused')
  })

  it.each(lost)('posts nothing when %s while it is written', async (_, lose) => {
    await due()
    write = async () => {
      lose()
      return 'Summary'
    }
    await scheduler.tickNow()
    account = 'local'
    expect(read).toHaveLength(1)
    expect(group.posts).toEqual([])
  })

  it('checks again before saved words are sent, and an admin may post where members can not', async () => {
    await due()
    group.before = (method) => { if (method === 'groups.send') throw no('unavailable') }
    await scheduler.tickNow()
    group.before = () => undefined
    group.help.memberIds = [ANN]
    await again()
    expect(group.posts).toEqual([])
    group.help = { memberIds: [ME, ANN], botIds: [], adminsOnly: true }
    group.role = 'admin'
    const { id } = await only()
    await schedules.pause({ ...place, account: 'local', id, paused: false })
    now = Date.parse((await only()).nextAt!) + 1_000
    await scheduler.tickNow()
    expect(group.posts).toHaveLength(1)
  })

  it.each<[string, (id: string) => Promise<unknown>]>([
    ['paused', (id) => schedules.pause({ ...place, account: 'local', id, paused: true })],
    ['deleted', (id) => schedules.remove({ ...place, account: 'local', id })]
  ])('posts and keeps nothing when it is %s while it is written', async (_, act) => {
    const id = await due()
    write = async () => {
      await act(id)
      return 'Summary'
    }
    await scheduler.tickNow()
    await again()
    expect(group.posts).toEqual([])
    expect(readdirSync(home)).not.toContain('rollups')
  })
})

it('passes one time over when its model fails or is gone, and goes on the next day', async () => {
  await due()
  write = async () => { throw new Error('no answer') }
  await scheduler.tickNow()
  expect((await only()).skipped?.reason).toMatch(/did not answer/)
  offered = false
  now += DAY
  await scheduler.tickNow()
  expect((await only()).skipped?.reason).toMatch(/can’t be used/)
  await expect(schedules.saveRollup(change({ opId: hex(31) }))).rejects.toMatchObject({ code: 'schedule_refused' })
  offered = true
  write = async () => 'Summary'
  now += DAY
  await scheduler.tickNow()
  expect(group.posts).toHaveLength(1)
})

it('keeps the words of one occurrence at most, sealed', async () => {
  await due()
  for (let day = 0; day < 3; day++) {
    group.say('Day ' + day)
    await scheduler.tickNow()
    now += DAY
  }
  expect(group.posts).toHaveLength(3)
  const files = readdirSync(join(home, 'rollups'))
  expect(files).toHaveLength(1)
  const sealed = readFileSync(join(home, 'rollups', files[0]!))
  expect(sealed.toString('utf8')).not.toContain('Summary')
  const kept = vault.decrypt(sealed)!
  expect(kept).toContain('Summary 3')
  expect(kept).not.toMatch(/Summary [12]/)
})

it('is listed only as a rollup, and its words are readable on disk only until it is deleted, and never in the clear', async () => {
  const id = await due()
  write = async () => 'Secret plan'
  group.before = (method) => { if (method === 'groups.send') throw no('unavailable') }
  await scheduler.tickNow()
  expect((await schedules.list(place)).schedules).toEqual([])
  const files = readdirSync(home, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  expect(files.some((file) => file.parentPath.endsWith('rollups'))).toBe(true)
  for (const file of files) expect(readFileSync(join(file.parentPath, file.name), 'utf8')).not.toContain('Secret plan')
  const { revision } = await only()
  await expect(schedules.save({ ...place, account: 'local', opId: OP, botId: hex(20), text: 'Hello', when: change().when, change: { id, revision } })).rejects.toBeInstanceOf(DomainRpcError)
  await schedules.remove({ ...place, account: 'local', id })
  expect(readdirSync(join(home, 'rollups'))).toEqual([])
})
