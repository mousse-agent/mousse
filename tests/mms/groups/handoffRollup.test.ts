/**
 * Work that the Group has and no task tells of is announced in the summary that goes up, and told once it has its task.
 * Inputs: a task that can't be made after the message is there, word that it may work again, and a restart in between.
 * The ledger, the targets, the summaries and the scheduler are the real ones. The Group is made up.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../../../src/mms/config/MousseConfigStore'
import { ChannelHandoffs, type HandoffQuestion } from '../../../src/mms/groups/handoffs/ChannelHandoffs'
import { ChannelRollups } from '../../../src/mms/groups/rollups/ChannelRollups'
import { rollupTasks } from '../../../src/mms/groups/rollups/rollupTasks'
import { ScheduledRollups } from '../../../src/mms/groups/rollups/ScheduledRollups'
import { ChannelSchedules } from '../../../src/mms/groups/schedules/ChannelSchedules'
import { GroupTargets } from '../../../src/mms/groups/targets/GroupTargets'
import { ScheduledJobService } from '../../../src/mms/scheduled/ScheduledJobService'
import { ScheduledJobStore } from '../../../src/mms/scheduled/ScheduledJobStore'
import { osVault } from './sealedFolder'
import { CEO, DAY, DESIGN, FakeGroup, GROUP, hex, ME, no, OP } from './upwardGroup'

const LEAD = { botId: hex(21), channelId: CEO }
const DORA = { botId: hex(22), channelId: DESIGN }
const homes = new Map([LEAD, DORA].map(({ botId, channelId }) => [botId, channelId]))
const vault = osVault()
const LINE = 'Some work handed to #design may be missing here.'
let home: string, group: FakeGroup, now: number, targets: GroupTargets, handoffs: ChannelHandoffs
let scheduler: ScheduledJobService, schedules: ChannelSchedules

const ledger = () => new ChannelHandoffs({
  on: true, groups: group as never, root: join(home, 'handoffs'), profileId: 'default', owner: () => 'local', codec: () => vault,
  permit: async () => ({ decision: { do: 'go' }, version: 1, still: () => true }), mayRead: async () => true, mayCarry: async () => true,
  runsHere: () => 'yes', write: async () => 'Draw a poster', tasks: () => targets
})
const summaries = () => group.posts.filter((text) => text.startsWith('Scheduled summary'))
const given = () => group.channels[DESIGN]!.log.filter((one) => one.text.includes('Draw a poster')).length

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'handoff-rollup-'))
  group = new FakeGroup()
  group.bots = [LEAD, DORA].map(({ botId }, i) => ({ botId, name: ['Lead', 'Dora'][i]!, ownerMemberId: ME, online: true }))
  for (const { botId, channelId } of [LEAD, DORA]) group.channels[channelId]!.botIds = [botId]
  now = Date.now()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  targets = new GroupTargets({
    groups: group as never, root: join(home, 'targets'), profileId: 'default', owner: () => 'local', codec: () => vault,
    home: (_, botId) => homes.get(botId), manages: async () => ({ decision: { do: 'go' }, still: () => true })
  })
  await targets.setUp({ account: 'local', groupId: GROUP, memberId: ME, opId: OP, items: [], views: [{ botId: LEAD.botId, home: CEO, channelId: DESIGN }] }, () => true)
  handoffs = ledger()
  handoffs.start()
  await handoffs.allow({ account: 'local', groupId: GROUP, memberId: ME, opId: hex(40) }, { from: LEAD, to: DORA }, () => true)
  scheduler = new ScheduledJobService({ runIsolated: async () => { throw new Error('a channel schedule never starts an agent') } }, new ScheduledJobStore(MousseConfigStore.loadProfile(home)))
  scheduler.setClock(() => new Date(now))
  schedules = new ChannelSchedules({
    groups: group as never, jobs: scheduler.channels, owner: () => 'local', codec: () => vault,
    rights: async () => { throw new Error('a rollup asks no bot') },
    rollups: new ScheduledRollups({
      rollups: new ChannelRollups({ groups: group as never, owner: () => 'local', models: { list: () => [{ instanceId: 'pi', model: 'chat' }], summarize: async () => 'What was said' } }),
      label: () => 'Chat model', root: join(home, 'rollups'), codec: () => vault,
      missing: (groupId, channelIds) => handoffs.missingIn(groupId, channelIds),
      tasks: rollupTasks({ homes: (_, channelId) => [...homes].filter(([, at]) => at === channelId).map(([botId]) => botId), list: (botId, query, turn) => targets.list(botId, query, turn) })
    })
  })
  scheduler.setChannelRunner(schedules)
  await schedules.saveRollup({
    groupId: GROUP, channelId: CEO, memberId: ME, account: 'local', opId: hex(41), instanceId: 'pi', model: 'chat', from: [DESIGN],
    when: { days: [0, 1, 2, 3, 4, 5, 6], time: '09:00', timeZone: 'UTC' }
  })
  const [schedule] = (await schedules.listRollups({ groupId: GROUP, channelId: CEO, memberId: ME })).schedules
  now = Date.parse(schedule!.nextAt!) + 1_000
})
afterEach(() => {
  handoffs.stop()
  schedules.stop()
  scheduler.beginShutdown()
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true })
})

it.each([false, true])('says that work may be missing until its task is there, then tells it once (restart: %s)', async (restart) => {
  const create = vi.spyOn(targets, 'create').mockRejectedValue(no('access_denied'))
  const question: HandoffQuestion = { groupId: GROUP, ...LEAD, ownerId: ME, memberId: ME, messageId: hex(50), text: 'We need a poster' }
  const info = await group.call('groups.info', { groupId: GROUP })
  await handoffs.note(question, info)
  const said = handoffs.take(question, `[HAND OFF <@${DORA.botId}>]`, info)
  handoffs.done(question, [said])
  await handoffs.kick(GROUP)
  expect([given(), handoffs.missingIn(GROUP, [DESIGN])]).toEqual([1, [DESIGN]])
  await scheduler.tickNow()
  expect(summaries()).toHaveLength(1)
  expect(summaries()[0]).toContain(LINE)
  expect(summaries()[0]).not.toContain('- Task:')

  if (restart) {
    handoffs.stop()
    handoffs = ledger()
    handoffs.start()
    await handoffs.reconcile(GROUP)
    expect(handoffs.missingIn(GROUP, [DESIGN])).toEqual([DESIGN])
  }
  create.mockRestore()
  await handoffs.reconcile(GROUP)
  now += DAY
  await scheduler.tickNow()
  expect(summaries()).toHaveLength(2)
  expect(summaries()[1]!.match(/- Task: Draw a poster/g)).toHaveLength(1)
  expect(summaries()[1]).not.toContain(LINE)
  expect(given()).toBe(1)
})
