/**
 * A summary that goes up tells the targets and tasks of the channels below, as far as the bot of the upper channel may.
 * Inputs: a view that is missing or ends before the read, before the send and between two tries, a task that changes in
 * between, a lost answer that did and did not arrive, a state that can't be read, and a reader who may not read a source.
 * The targets, the summaries and the scheduler are the real ones. The Group is made up, and no schedule or message is real.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../../../src/mms/config/MousseConfigStore'
import { ChannelRollups } from '../../../src/mms/groups/rollups/ChannelRollups'
import { rollupTasks, tasksText } from '../../../src/mms/groups/rollups/rollupTasks'
import { ScheduledRollups } from '../../../src/mms/groups/rollups/ScheduledRollups'
import { isScheduledSummary } from '../../../src/mms/groups/rollups/summaryFormat'
import { ChannelSchedules } from '../../../src/mms/groups/schedules/ChannelSchedules'
import { GroupTargets } from '../../../src/mms/groups/targets/GroupTargets'
import { ScheduledJobService } from '../../../src/mms/scheduled/ScheduledJobService'
import { ScheduledJobStore } from '../../../src/mms/scheduled/ScheduledJobStore'
import type { GroupItemState } from '../../../src/shared/groupTargets'
import { osVault } from './sealedFolder'
import { CEO, DAY, DESIGN, FakeGroup, GROUP, hex, ME, no, OP, SITE } from './upwardGroup'

const [LEAD, DORA, SAM] = [21, 22, 23].map(hex) as [string, string, string]
const homes: Record<string, string> = { [LEAD]: CEO, [DORA]: DESIGN, [SAM]: SITE }
const vault = osVault()
let home: string, group: FakeGroup, now: number, targets: GroupTargets, broken: string | undefined
let scheduler: ScheduledJobService, schedules: ChannelSchedules, written: number, edits: number

const setUp = (views: string[]) =>
  targets.setUp({
    account: 'local', groupId: GROUP, memberId: ME, opId: OP,
    items: [
      { key: 'site', kind: 'target', botId: DORA, channelId: DESIGN, title: 'New site', measure: { goal: 10, now: 2, unit: 'pages' } },
      { key: 'logo', kind: 'task', botId: DORA, channelId: DESIGN, title: 'Draw the logo', under: 'site' },
      { key: 'form', kind: 'task', botId: SAM, channelId: SITE, title: 'Secret form' }
    ],
    views: views.map((channelId) => ({ botId: LEAD, home: CEO, channelId }))
  }, () => true)
async function move(title: string, state: GroupItemState, note?: string) {
  const item = (await targets.list(DORA, { groupId: GROUP })).items.find((one) => one.title === title)!
  await targets.change(DORA, { opId: 'edit-' + ++edits, groupId: GROUP, itemId: item.itemId, expectedRevision: item.revision, state, ...(note ? { note } : {}) })
}
/** The owner takes the bot out of the upper channel. */
function endView() {
  group.channels[CEO]!.botIds = []
  group.revision++
}
async function due() {
  await schedules.saveRollup({
    groupId: GROUP, channelId: CEO, memberId: ME, account: 'local', opId: OP, instanceId: 'pi', model: 'chat', from: [DESIGN, SITE],
    when: { days: [0, 1, 2, 3, 4, 5, 6], time: '09:00', timeZone: 'UTC' }
  })
  now = Date.parse((await only()).nextAt!) + 1_000
}
const only = async () => (await schedules.listRollups({ groupId: GROUP, channelId: CEO, memberId: ME })).schedules[0]!
const nextDay = async () => {
  now += DAY
  await scheduler.tickNow()
}
const again = async () => {
  group.before = group.after = () => undefined
  scheduler.channels.ready()
  await scheduler.tickNow()
}
/** At the first call of that method, once. */
function once(method: string, act: () => unknown) {
  let done = false
  group.before = (called) => {
    if (done || called !== method) return
    done = true
    return act()
  }
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'rollup-tasks-'))
  group = new FakeGroup()
  group.bots = [LEAD, DORA, SAM].map((botId, i) => ({ botId, name: ['Lead', 'Dora', 'Sam'][i]!, ownerMemberId: ME, online: true }))
  for (const [botId, channelId] of Object.entries(homes)) group.channels[channelId]!.botIds = [botId]
  group.say(DESIGN, 'We met today')
  now = Date.now()
  written = edits = 0
  broken = undefined
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  targets = new GroupTargets({
    groups: group as never, root: join(home, 'targets'), profileId: 'default', owner: () => 'local', codec: () => vault,
    home: (_, botId) => homes[botId], manages: async () => { throw new Error('no bot gives another one work here') }
  })
  scheduler = new ScheduledJobService({ runIsolated: async () => { throw new Error('a channel schedule never starts an agent') } }, new ScheduledJobStore(MousseConfigStore.loadProfile(home)))
  scheduler.setClock(() => new Date(now))
  const rollups = new ChannelRollups({
    groups: group as never,
    owner: () => 'local',
    models: { list: () => [{ instanceId: 'pi', model: 'chat' }], summarize: async () => 'Summary ' + ++written }
  })
  schedules = new ChannelSchedules({
    groups: group as never,
    jobs: scheduler.channels,
    owner: () => 'local',
    rights: async () => { throw new Error('a rollup asks no bot') },
    rollups: new ScheduledRollups({
      rollups, label: () => 'Chat model', root: join(home, 'rollups'), codec: () => vault,
      tasks: rollupTasks({
        homes: (_, channelId) => Object.keys(homes).filter((botId) => homes[botId] === channelId),
        list: async (botId, query) => {
          if (broken) throw no(broken)
          return targets.list(botId, query)
        }
      })
    }),
    codec: () => vault
  })
  scheduler.setChannelRunner(schedules)
})
afterEach(() => {
  schedules.stop()
  scheduler.beginShutdown()
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true })
})

it('tells the state of the channels that bot was given, and later only what changed', async () => {
  await setUp([DESIGN])
  await due()
  await scheduler.tickNow()
  for (const part of ['Summary 1', '#design', '- Target: New site · open · 2 of 10 pages', '- Task: Draw the logo · open']) expect(group.posts[0]).toContain(part)
  expect(group.posts[0]).not.toContain('Secret form')
  await nextDay()
  expect(group.posts).toHaveLength(1)
  await move('Draw the logo', 'done', 'Sent to\n@Ann')
  await nextDay()
  expect(group.posts).toHaveLength(2)
  // No message was new, so no model wrote anything.
  expect(written).toBe(1)
  expect(group.posts[1]).toMatch(/^Scheduled summary of #design for .*: 0 messages\. Written by Mousse, not by Mina\./)
  expect(group.posts[1]).toContain('- Task: Draw the logo · done · Sent to Ann')
  expect(group.posts[1]).not.toContain('New site')
  expect(isScheduledSummary(group.posts[1]!)).toBe(true)
})

it.each<[string, () => Promise<void> | void]>([
  ['nothing was approved', () => undefined],
  ['the bot has no view', () => setUp([])],
  ['the bot left its channel', async () => { await setUp([DESIGN]); endView() }]
])('leaves the tasks out and keeps the messages when %s', async (_, arrange) => {
  await arrange()
  await due()
  await scheduler.tickNow()
  expect(group.posts).toHaveLength(1)
  expect(group.posts[0]).toContain('Summary 1')
  expect(group.posts[0]).not.toContain('Targets and tasks')
})

it('reads the state after the model wrote: a view that ended meanwhile is not used, and a change is told as it is now', async () => {
  await setUp([DESIGN])
  await due()
  once('groups.list', endView)
  await scheduler.tickNow()
  expect(group.posts).toHaveLength(1)
  expect(group.posts[0]).not.toContain('New site')
  group.channels[CEO]!.botIds = [LEAD]
  group.revision++
  group.say(DESIGN, 'Another day')
  once('groups.list', () => move('Draw the logo', 'working'))
  await nextDay()
  expect(group.posts[1]).toContain('- Task: Draw the logo · working')
})

const lost: [string, () => void][] = [
  ['arrived', () => { group.after = (method) => { if (method === 'groups.send') throw no('timeout') } }],
  ['did not arrive', () => { group.before = (method) => { if (method === 'groups.send') throw no('unavailable') } }]
]
it.each(lost)('a send that %s is repeated with the same words though a task changed, which the next one tells', async (_, lose) => {
  await setUp([DESIGN])
  await due()
  lose()
  await scheduler.tickNow()
  await move('Draw the logo', 'blocked')
  await again()
  expect(group.posts).toHaveLength(1)
  expect(group.posts[0]).toContain('- Task: Draw the logo · open')
  await nextDay()
  expect(group.posts).toHaveLength(2)
  expect(group.posts[1]).toContain('- Task: Draw the logo · blocked')
})

it('never sends the older words again once their view ended, and posts what is left', async () => {
  await setUp([DESIGN])
  await due()
  const sent: string[] = []
  group.before = (method, input) => {
    if (method !== 'groups.send') return
    sent.push(input.text)
    throw no('unavailable')
  }
  await scheduler.tickNow()
  expect(sent[0]).toContain('New site')
  endView()
  await again()
  expect(group.posts).toHaveLength(1)
  expect(group.posts[0]).toContain('Summary 1')
  expect(group.posts[0]).not.toContain('New site')
  expect(written).toBe(1)
})

it('takes the earlier words as posted when they had arrived before their view ended', async () => {
  await setUp([DESIGN])
  await due()
  lost[0]![1]()
  await scheduler.tickNow()
  endView()
  await again()
  expect(group.posts).toHaveLength(1)
  const { paused, skipped } = await only()
  expect({ paused, skipped }).toEqual({ paused: false, skipped: undefined })
  // Its messages are not summed up a second time.
  await nextDay()
  expect(group.posts).toHaveLength(1)
  expect(written).toBe(1)
})

it('says that the state could not be read, and waits when there is nothing else to say', async () => {
  await setUp([DESIGN])
  await due()
  broken = 'unavailable'
  await scheduler.tickNow()
  expect(group.posts[0]).toMatch(/Summary 1\n\nTargets and tasks could not be read/)
  await nextDay()
  expect(group.posts).toHaveLength(1)
  broken = undefined
  await again()
  // It was never told, so all of it comes now.
  expect(group.posts).toHaveLength(2)
  expect(group.posts[1]).toContain('New site')
})

it('a retry waits while it can’t be told whether its words may still go out', async () => {
  await setUp([DESIGN])
  await due()
  lost[1]![1]()
  await scheduler.tickNow()
  broken = 'cannot_check'
  await again()
  expect(group.posts).toEqual([])
  broken = undefined
  await again()
  expect(group.posts).toHaveLength(1)
  expect(group.posts[0]).toContain('New site')
})

it('tells no task to a channel with somebody who may not read where it is from', async () => {
  await setUp([DESIGN])
  await due()
  once('groups.list', () => {
    group.channels[DESIGN]!.memberIds = [ME]
    group.revision++
  })
  await scheduler.tickNow()
  expect(group.posts).toEqual([])
  expect((await only()).paused).toBe(true)
})

it('counts what does not fit', () => {
  const items = Array.from({ length: 50 }, (_, i) => ({
    itemId: hex(i), groupId: GROUP, kind: 'task' as const, botId: DORA, channelId: DESIGN, title: `Task ${i} ` + 'x'.repeat(100), state: 'open' as const,
    revision: 1, changedAt: 1, madeBy: 'owner' as const, changedBy: 'owner' as const, createdAt: 0, updatedAt: 0
  }))
  const text = tasksText({ version: 1, items }, undefined, { [DESIGN]: 'design' }, 2_000)
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2_000)
  const shown = text.split('\n').filter((line) => line.startsWith('- ')).length
  expect(shown).toBeGreaterThan(5)
  expect(text).toContain(`${50 - shown} more do not fit here.`)
})
