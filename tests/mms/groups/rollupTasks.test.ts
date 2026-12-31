/**
 * A summary that goes up tells the targets and tasks of the channels below, as far as the bot of the upper channel may.
 * Inputs: a view that is missing or ends before the read, before the send and between two tries, a task that changes in
 * between, a lost answer that did and did not arrive, a state that can't be read, and a reader who may not read a source.
 * Also handed-over work without a task: named, not to be told, settled, and asked for other channels than it covers.
 * The targets, the summaries and the scheduler are the real ones. The Group is made up, and no schedule or message is real.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
import { ANN, BO, CEO, DAY, DESIGN, FakeGroup, GROUP, hex, ME, no, OP, SITE } from './upwardGroup'

const [LEAD, DORA, SAM] = [21, 22, 23].map(hex) as [string, string, string]
const homes: Record<string, string> = { [LEAD]: CEO, [DORA]: DESIGN, [SAM]: SITE }
const vault = osVault()
let home: string, group: FakeGroup, now: number, targets: GroupTargets, broken: string | undefined
/** What the handoffs answer for work without a task, and what they were asked. */
let missing: () => string[], asked: string[][]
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
  missing = () => []
  asked = []
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  targets = new GroupTargets({
    groups: group as never, root: join(home, 'targets'), profileId: 'default', owner: () => 'local', codec: () => vault,
    home: (_, botId) => homes[botId], manages: async () => { throw new Error('no bot gives another one work here') }
  })
  begin()
})
/** Mousse as it starts over what is on this disk. */
function begin() {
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
      missing: (_, channelIds) => {
        asked.push(channelIds)
        return missing()
      },
      tasks: rollupTasks({
        homes: (_, channelId) => Object.keys(homes).filter((botId) => homes[botId] === channelId),
        list: async (botId, query, turn) => {
          if (broken) throw no(broken)
          return targets.list(botId, query, turn)
        }
      })
    }),
    codec: () => vault
  })
  scheduler.setChannelRunner(schedules)
}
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
  await move('Draw the logo', 'done', 'Sent to @Ann')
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

describe('handed-over work without a task', () => {
  const LINE = 'Some work handed to #site may be missing here.'
  const OPEN_LINE = 'Some handed-over work may be missing here.'
  const lines = () => group.posts.map((text) => text.split('\n').filter((line) => line.includes('may be missing')))
  const talk = async () => {
    group.say(DESIGN, 'News')
    await nextDay()
  }

  it('is said by its channel once, again when the channels change, and again after it was settled', async () => {
    await due()
    missing = () => [SITE]
    await scheduler.tickNow()
    await talk()
    missing = () => [SITE, DESIGN]
    await talk()
    missing = () => []
    await talk()
    missing = () => [SITE]
    await talk()
    expect(lines()).toEqual([[LINE], [], ['Some work handed to #design, #site may be missing here.'], [], [LINE]])
  })

  it('is said without a channel while it can’t be told, once, and that forgets nothing', async () => {
    await due()
    missing = () => [SITE]
    await scheduler.tickNow()
    missing = () => { throw no('storage_unavailable') }
    await talk()
    await talk()
    missing = () => [SITE]
    await talk()
    expect(lines()).toEqual([[LINE], [OPEN_LINE], [], []])
  })

  it('makes no summary by itself', async () => {
    await due()
    await scheduler.tickNow()
    for (const answer of [() => [SITE], () => { throw no('unavailable') }]) {
      missing = answer
      await nextDay()
    }
    expect(group.posts).toHaveLength(1)
    // It is still said with the next news.
    missing = () => [SITE]
    await talk()
    expect(lines()).toEqual([[], [LINE]])
  })

  it('names no channel that the summary does not cover, and is asked for none', async () => {
    await due()
    missing = () => [CEO, hex(99), SITE]
    await scheduler.tickNow()
    expect(lines()).toEqual([[LINE]])
    expect(asked).toEqual([[DESIGN, SITE]])
  })

  it('that got its task shows the task once, and no line', async () => {
    await setUp([DESIGN])
    await due()
    missing = () => [DESIGN]
    await scheduler.tickNow()
    expect(lines()[0]).toHaveLength(1)
    missing = () => []
    await targets.create(DORA, { opId: 'handed', groupId: GROUP, kind: 'task', botId: DORA, title: 'Handed over' })
    await nextDay()
    await talk()
    expect(group.posts.map((text) => text.includes('- Task: Handed over'))).toEqual([false, true, false])
    expect(lines().slice(1)).toEqual([[], []])
  })

  it('is read anew after a restart between the draft and the send', async () => {
    await due()
    missing = () => [SITE]
    // Mousse stops after the model wrote and before the words are made.
    once('groups.list', () => { throw no('unavailable') })
    await scheduler.tickNow()
    expect(asked).toEqual([])
    schedules.stop()
    scheduler.beginShutdown()
    missing = () => [DESIGN]
    begin()
    await again()
    expect(written).toBe(1)
    expect(lines()).toEqual([['Some work handed to #design may be missing here.']])
  })

  it('stays in the words of a try that may have arrived', async () => {
    await due()
    missing = () => [SITE]
    lost[1]![1]()
    await scheduler.tickNow()
    missing = () => []
    await again()
    expect(lines()).toEqual([[LINE]])
  })

  it('is not asked about or said while a reader may not read a source, and is once they can', async () => {
    await due()
    missing = () => [SITE]
    lost[1]![1]()
    await scheduler.tickNow()
    expect(asked).toHaveLength(1)
    group.channels[SITE]!.memberIds = [ME]
    group.revision++
    await again()
    expect(asked).toHaveLength(1)
    expect(group.posts).toEqual([])
    const { id, paused } = await only()
    expect(paused).toBe(true)
    group.channels[SITE]!.memberIds.push(ANN)
    group.revision++
    await schedules.pause({ groupId: GROUP, channelId: CEO, memberId: ME, account: 'local', id, paused: false })
    await nextDay()
    expect(lines()).toEqual([[LINE]])
  })

  it('goes to nobody who joins the upper channel after the check', async () => {
    await due()
    missing = () => {
      // Right after the readers were checked.
      if (!group.channels[CEO]!.memberIds.includes(BO)) {
        group.channels[CEO]!.memberIds.push(BO)
        group.revision++
      }
      return [SITE]
    }
    await scheduler.tickNow()
    expect(asked).toHaveLength(1)
    expect(group.posts).toEqual([])
    expect((await only()).paused).toBe(true)
  })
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
