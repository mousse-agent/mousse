/**
 * A summary of other channels goes up to the one they report to, once, and never tells its readers what they may not read.
 * Inputs: several channels with their own pace, a summary that came up from below, somebody who reads the upper channel
 * and not a lower one (before the run, while it is written, as a member, as a bot's owner, with a right that says yes or
 * can't be told), a Group that changes between two reads, a lost answer, no way to the Group, and schedules in a circle.
 * Everything is made up: the Group is a class in this file, and no schedule or message is real.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../../../src/mms/config/MousseConfigStore'
import { ChannelRollups } from '../../../src/mms/groups/rollups/ChannelRollups'
import type { RollupLine } from '../../../src/mms/groups/rollups/rollupModel'
import { ScheduledRollups } from '../../../src/mms/groups/rollups/ScheduledRollups'
import { scheduledSummary } from '../../../src/mms/groups/rollups/summaryFormat'
import { ChannelSchedules, type ChannelSchedulesDeps } from '../../../src/mms/groups/schedules/ChannelSchedules'
import { validRollupScheduleInput } from '../../../src/mms/groups/validation'
import { ScheduledJobService } from '../../../src/mms/scheduled/ScheduledJobService'
import { ScheduledJobStore } from '../../../src/mms/scheduled/ScheduledJobStore'
import type { RollupScheduleChange } from '../../../src/shared/groupRollups'
import { osVault } from './sealedFolder'
import { ANN, BO, BOT, LEAD, DAY, DESIGN, FakeGroup, GROUP, hex, ME, no, OP, SITE } from './upwardGroup'

let home: string, group: FakeGroup, now: number, mayRead: ChannelSchedulesDeps['mayRead']
let read: [string | undefined, string][][], write: () => string
let scheduler: ScheduledJobService, schedules: ChannelSchedules
const vault = osVault()
/** Undefined: as the app has it. */
let sumsOthers: boolean | undefined

const change = (more: Partial<RollupScheduleChange> = {}): RollupScheduleChange => ({
  groupId: GROUP, channelId: LEAD, memberId: ME, account: 'local', opId: OP, instanceId: 'pi', model: 'chat', from: [DESIGN, SITE],
  when: { days: [0, 1, 2, 3, 4, 5, 6], time: '09:00', timeZone: 'UTC' }, ...more
})
const only = async () => {
  const { schedules: all } = await schedules.listRollups({ groupId: GROUP, channelId: LEAD, memberId: ME })
  expect(all).toHaveLength(1)
  return all[0]!
}
/** A schedule, with the clock at its first time. */
async function due() {
  await schedules.saveRollup(change())
  now = Date.parse((await only()).nextAt!) + 1_000
}
const nextDay = async () => {
  now += DAY
  await scheduler.tickNow()
}

/** Mousse as it starts over what is on this disk. */
function start() {
  scheduler = new ScheduledJobService({ runIsolated: async () => { throw new Error('a channel schedule never starts an agent') } }, new ScheduledJobStore(MousseConfigStore.loadProfile(home)))
  scheduler.setClock(() => new Date(now))
  const rollups = new ChannelRollups({
    groups: group as never,
    owner: () => 'local',
    models: {
      list: () => [{ instanceId: 'pi', model: 'chat' }],
      summarize: async (_route, lines: readonly RollupLine[]) => {
        read.push(lines.map(({ channel, text }) => [channel, text]))
        return write()
      }
    }
  })
  schedules = new ChannelSchedules({
    groups: group as never,
    jobs: scheduler.channels,
    owner: () => 'local',
    rights: async () => { throw new Error('a rollup asks no bot') },
    mayRead: async (at) => (await mayRead?.(at)) ?? false,
    rollups: new ScheduledRollups({ rollups, label: () => 'Chat model', root: join(home, 'rollups'), codec: () => vault }),
    codec: () => vault,
    ...(sumsOthers === undefined ? {} : { sumsOthers })
  })
  scheduler.setChannelRunner(schedules)
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'upward-rollups-'))
  group = new FakeGroup()
  group.say(DESIGN, 'The logo is done')
  group.say(SITE, 'The page is live', BO)
  now = Date.now()
  mayRead = undefined
  sumsOthers = true
  read = []
  // No two answers are the same, as with a real model.
  write = () => 'Summary ' + read.length
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  start()
})
afterEach(() => {
  schedules.stop()
  scheduler.beginShutdown()
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true })
})

describe('what goes up', () => {
  it('sums up every channel in the upper one alone, and goes on in each where it stopped', async () => {
    await due()
    await scheduler.tickNow()
    expect(group.posts).toEqual([expect.stringMatching(/^Scheduled summary of #design, #site for .*: 2 messages\./)])
    expect(group.channels[DESIGN]!.log).toHaveLength(1)
    group.say(SITE, 'A form is broken', BO)
    await nextDay()
    await nextDay()
    expect(read).toEqual([[['design', 'The logo is done'], ['site', 'The page is live']], [['site', 'A form is broken']]])
    expect(group.posts).toHaveLength(2)
    expect(group.posts[1]).toMatch(/^Scheduled summary of #site for /)
  })

  it('passes on what came up from below, and leaves out what a channel said of itself', async () => {
    const summary = (channel: string) => scheduledSummary({ channel, messages: 1, model: 'M', owner: 'Ann', at: new Date(now) }, 'All fine')
    // `due` moves the clock, and the summary names its time.
    const fromBelow = summary('app')
    group.say(DESIGN, fromBelow)
    group.say(DESIGN, summary('design'))
    await due()
    await scheduler.tickNow()
    expect(read[0]!.map(([, text]) => text)).toEqual(['The logo is done', fromBelow, 'The page is live'])
  })

  it('refuses schedules in a circle, its own channel and none, and keeps none of them', async () => {
    // Everyone reads everything, so only the circle can refuse it.
    for (const one of Object.values(group.channels)) one.memberIds = [ME, ANN, BO]
    await schedules.saveRollup(change({ channelId: DESIGN, from: [SITE] }))
    await schedules.saveRollup(change({ from: [DESIGN] }))
    await expect(schedules.saveRollup(change({ channelId: SITE, from: [LEAD], opId: hex(31) }))).rejects.toThrow(/without end/)
    expect(scheduler.channels.list()).toHaveLength(2)
    for (const from of [[LEAD], [], [DESIGN, DESIGN]]) expect(validRollupScheduleInput('groups.rollups.schedule', change({ from }))).toBe(false)
    expect(validRollupScheduleInput('groups.rollups.schedule', change())).toBe(true)
  })
})

describe('who may read it', () => {
  const closed: [string, () => void][] = [
    ['a reader is not in a channel below', () => { group.channels[DESIGN]!.memberIds = [ME] }],
    ['a bot’s owner is not in a channel below', () => { group.channels[LEAD]!.botIds = [BOT] }],
    ['its owner lost a channel below', () => { group.channels[DESIGN]!.memberIds = [ANN] }],
    ['the Group’s owner is not in a channel below', () => { group.owner = BO }],
    ['a bot’s owner is not in a channel below, and the upper one is #general', () => { group.channels[LEAD]!.general = true }]
  ]
  it.each(closed)('gives nothing to a model or the channel when %s, and pauses', async (_, close) => {
    await due()
    close()
    await scheduler.tickNow()
    expect(read).toEqual([])
    expect(group.posts).toEqual([])
    const { paused, pausedReason } = await only()
    expect(paused).toBe(true)
    // The scheduler's file is not sealed.
    expect(pausedReason).not.toMatch(/design|site|lead/)
  })

  it.each(closed)('posts nothing when %s while it is written', async (_, close) => {
    await due()
    write = () => {
      close()
      group.revision++
      return 'Summary'
    }
    await scheduler.tickNow()
    expect(read).toHaveLength(1)
    expect(group.posts).toEqual([])
    expect((await only()).paused || (await only()).skipped).toBeTruthy()
  })

  it('refuses to make one, and to resume one, that not everyone may read', async () => {
    const { id } = await schedules.saveRollup(change())
    const at = { groupId: GROUP, channelId: LEAD, memberId: ME, account: 'local', id }
    await schedules.pause({ ...at, paused: true })
    group.channels[SITE]!.memberIds = [ME]
    await expect(schedules.pause({ ...at, paused: false })).rejects.toMatchObject({ code: 'schedule_refused' })
    await expect(schedules.saveRollup(change({ opId: hex(31) }))).rejects.toMatchObject({ code: 'schedule_refused' })
    expect((await only()).paused).toBe(true)
  })

  it.each<[string, NonNullable<ChannelSchedulesDeps['mayRead']>, number]>([
    ['a right that covers exactly them', async ({ channelId, memberId }) => channelId === DESIGN && memberId === ANN, 1],
    ['a right to another channel', async ({ channelId }) => channelId === SITE, 0],
    ['a right that can’t be checked', async () => { throw no('cannot_check') }, 0]
  ])('somebody outside a channel: %s', async (_, right, posts) => {
    await due()
    group.channels[DESIGN]!.memberIds = [ME]
    mayRead = right
    await scheduler.tickNow()
    expect(group.posts).toHaveLength(posts)
  })

  it('reads the Group again when it changed between two channels, instead of joining two states of it', async () => {
    await due()
    let changed = false
    group.before = (method, { channelId }) => {
      if (changed || method !== 'groups.channels.info' || channelId !== DESIGN) return
      changed = true
      group.channels[DESIGN]!.memberIds = [ME]
      group.revision++
    }
    await scheduler.tickNow()
    expect(changed).toBe(true)
    expect(read).toEqual([])
    expect((await only()).paused).toBe(true)
  })
})

describe('posted once', () => {
  it.each<[string, () => void]>([
    ['arrived', () => { group.after = (method) => { if (method === 'groups.send') throw no('timeout') } }],
    ['did not arrive', () => { group.before = (method) => { if (method === 'groups.send') throw no('unavailable') } }]
  ])('a send without an answer that %s goes out again with the same words, without the model', async (_, lose) => {
    await due()
    lose()
    await scheduler.tickNow()
    group.before = group.after = () => undefined
    group.say(SITE, 'Said meanwhile', BO)
    scheduler.channels.ready()
    await scheduler.tickNow()
    expect(group.posts).toEqual([expect.stringContaining('Summary 1')])
    await nextDay()
    expect(read.slice(1)).toEqual([[['site', 'Said meanwhile']]])
  })

  it.each([false, true])('sends no words of a channel that was taken out of it before the retry, with a restart in between: %s', async (restarts) => {
    await due()
    group.before = (method) => { if (method === 'groups.send') throw no('unavailable') }
    await scheduler.tickNow()
    group.before = () => undefined
    // Ann may not read that channel any more, so its owner takes it out.
    group.channels[DESIGN]!.memberIds = [ME]
    const { id, revision } = await only()
    await schedules.saveRollup(change({ change: { id, revision }, from: [SITE] }))
    if (restarts) {
      schedules.stop()
      scheduler.beginShutdown()
      start()
    }
    scheduler.channels.ready()
    await scheduler.tickNow()
    expect(read).toEqual([[['design', 'The logo is done'], ['site', 'The page is live']], [['site', 'The page is live']]])
    expect(group.posts).toEqual([expect.stringMatching(/^Scheduled summary of #site for [^]*Summary 2/)])
    expect(group.posts.join()).not.toMatch(/design|logo|Summary 1/)
  })

  it('writes anew what an earlier build kept with a draft, and sends none of its words', async () => {
    await due()
    group.before = (method) => { if (method === 'groups.send') throw no('unavailable') }
    await scheduler.tickNow()
    group.before = () => undefined
    const folder = join(home, 'rollups')
    const [name] = readdirSync(folder).filter((one) => one.endsWith('.sealed'))
    const kept = JSON.parse(vault.decrypt(readFileSync(join(folder, name!)))!)
    Object.assign(kept.progress.last, { text: kept.progress.last.text.replace('Summary 1', 'Task: OLD WORDS'), draft: { body: 'Summary 1' } })
    writeFileSync(join(folder, name!), vault.encrypt(JSON.stringify(kept))!)
    schedules.stop()
    scheduler.beginShutdown()
    start()
    scheduler.channels.ready()
    await scheduler.tickNow()
    expect(group.posts).toEqual([expect.stringContaining('Summary 2')])
    expect(group.posts.join()).not.toContain('OLD WORDS')
  })

  it('waits when one channel can’t be reached, and sums up all of them later', async () => {
    await due()
    group.before = (method, { channelId }) => { if (method === 'groups.history' && channelId === SITE) throw no('disconnected') }
    await scheduler.tickNow()
    expect(read).toEqual([])
    expect((await only()).paused).toBe(false)
    group.before = () => undefined
    scheduler.channels.ready()
    await scheduler.tickNow()
    expect(read[0]).toHaveLength(2)
    expect(group.posts).toHaveLength(1)
  })
})

describe('the Group changes between the last check and the send', () => {
  /** Right before the first `times` sends reach the Group. */
  const beforeSend = (act: () => void, times = 1) => {
    group.before = (method) => {
      if (method !== 'groups.send' || !times) return
      times--
      act()
      group.revision++
    }
  }

  it('gives nothing to somebody who joined the upper channel then, and pauses', async () => {
    await due()
    beforeSend(() => group.channels[LEAD]!.memberIds.push(BO))
    await scheduler.tickNow()
    expect(group.posts).toEqual([])
    expect((await only()).paused).toBe(true)
  })

  it('posts the same words once when the change harms nobody', async () => {
    await due()
    beforeSend(() => undefined)
    await scheduler.tickNow()
    expect(group.posts).toEqual([expect.stringContaining('Summary 1')])
    expect(read).toHaveLength(1)
  })

  it('stops after a few changes in a row, and posts once something is heard again', async () => {
    await due()
    beforeSend(() => undefined, 3)
    await scheduler.tickNow()
    expect(group.posts).toEqual([])
    expect(await only()).toMatchObject({ paused: false })
    scheduler.channels.ready()
    await scheduler.tickNow()
    expect(group.posts).toEqual([expect.stringContaining('Summary 1')])
    expect(read).toHaveLength(1)
  })

  it('posts nothing twice when the answer was lost before the change', async () => {
    await due()
    group.after = (method) => { if (method === 'groups.send') throw no('timeout') }
    await scheduler.tickNow()
    group.after = () => undefined
    group.revision++
    scheduler.channels.ready()
    await scheduler.tickNow()
    expect(group.posts).toHaveLength(1)
    expect(await only()).toMatchObject({ paused: false, lastAt: expect.any(String) })
  })

  it('reads no other channel where Mousse can’t promise that', async () => {
    await due()
    group.offers = ['groups.send.recoverable']
    const asked: string[] = []
    group.before = (method, { channelId }) => void asked.push(`${method} ${channelId}`)
    await scheduler.tickNow()
    expect(asked.filter((one) => one.includes(DESIGN) || one.includes(SITE) || one.startsWith('groups.send'))).toEqual([])
    expect(read).toEqual([])
    expect((await only()).skipped?.reason).toMatch(/this Group’s server/)
  })

  it('saves no selection of other channels while they can’t be posted, and lets one that is there be emptied, paused and deleted', async () => {
    await schedules.saveRollup(change())
    group.offers = ['groups.send.recoverable']
    const before = await only()
    const edit = { change: { id: before.id, revision: before.revision } }
    for (const from of [[DESIGN, SITE], [SITE]]) await expect(schedules.saveRollup(change({ ...edit, from }))).rejects.toMatchObject({ code: 'schedule_refused' })
    await expect(schedules.saveRollup(change({ opId: hex(31) }))).rejects.toMatchObject({ code: 'schedule_refused' })
    expect(await only()).toEqual(before)
    const at = { groupId: GROUP, channelId: LEAD, memberId: ME, account: 'local', id: before.id }
    await schedules.pause({ ...at, paused: true })
    expect((await only()).paused).toBe(true)
    const { from: _, ...own } = change({ change: { id: before.id, revision: (await only()).revision } })
    await schedules.saveRollup(own)
    expect((await only()).from).toBeUndefined()
    await schedules.remove(at)
    expect((await schedules.listRollups({ groupId: GROUP, channelId: LEAD, memberId: ME })).schedules).toEqual([])
  })

  it('stays off as the app has it, also where client and server could do it, and keeps what was saved', async () => {
    await due()
    const before = await only()
    sumsOthers = undefined
    start()
    const list = await schedules.listRollups({ groupId: GROUP, channelId: LEAD, memberId: ME })
    expect(list.others).toBeUndefined()
    expect(await schedules.others(GROUP, true)).toBe(false)
    await expect(schedules.saveRollup(change({ opId: hex(32) }))).rejects.toMatchObject({ code: 'schedule_refused' })
    await scheduler.tickNow()
    expect(read).toEqual([])
    expect(await only()).toMatchObject({ id: before.id, from: before.from, paused: false, skipped: { reason: expect.stringContaining('don’t work') } })
  })

  it('does not ask a Group again that can’t promise it', async () => {
    await due()
    let sends = 0
    group.before = (method) => {
      if (method !== 'groups.send') return
      sends++
      throw no('unsupported')
    }
    await scheduler.tickNow()
    scheduler.channels.ready()
    await scheduler.tickNow()
    expect(sends).toBe(1)
    expect(await only()).toMatchObject({ paused: false, skipped: { reason: expect.stringMatching(/server/) } })
  })
})

it('keeps the channels it reads closed on disk', async () => {
  await due()
  await scheduler.tickNow()
  const { from } = await only()
  expect(from).toEqual([DESIGN, SITE])
  const jobs = JSON.stringify(scheduler.channels.list()) + readFileSync(join(home, 'scheduled', 'jobs-runtime.json'), 'utf8')
  expect(jobs).not.toContain(DESIGN)
  expect(jobs).not.toContain('The logo')
})
