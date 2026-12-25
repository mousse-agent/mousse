import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BOT_JOURNAL_ERROR } from '../../src/mms/bots/activation/BotEngine'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import { appTurn } from '../run/appToolsFixture'
import { botFixture, chatOf, createBot, T0, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string
beforeEach(async () => {
  f = botFixture()
  ;({ botId } = await createBot(f, { reply: 'Hi.' }))
  await f.bots.reconcileOnStartup()
})
afterEach(() => { vi.restoreAllMocks(); f.close() })
/** Nothing of the bot starts while its journal cannot be written, so a scheduled run that comes due waits in the queue. */
const holdQueue = () => f.store.setError(botId, { code: 'bot_journal_failed', error: BOT_JOURNAL_ERROR })

// Removal paths and states: About, bot tool host, Automations; queued, waiting at a wall,
// parked, paused, already running; deletion of the bot; a restart between the two stores.
it.each(['about', 'bot', 'automations'])('%s removal cancels queued work quietly and leaves other schedules alone', async actor => {
  holdQueue()
  const a = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 5 }, prompt: 'A' }, 'owner')
  const b = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 5 }, prompt: 'B' }, 'owner')
  await f.tickSchedules(new Date(T0 + 5 * 60_000))
  const own = f.store.listActivations(botId).find(row => row.trigger.kind === 'schedule' && row.trigger.scheduleId === a.scheduleId)!
  const before = chatOf(f, botId).length
  // The profile forwards shared-store edits to this hook, also for Automations removals.
  f.scheduler.on('updated', () => f.bots.schedulesEdited(botId))
  if (actor === 'about') f.bots.service.removeSchedule(botId, a.scheduleId)
  else if (actor === 'bot') f.bots.tools.schedules.remove(botId, a.scheduleId)
  else f.scheduler.deleteJob(a.jobId)
  expect(f.store.activation(own.id)).toMatchObject({ status: 'cancelled', endReason: 'schedule_removed' })
  expect(f.book.get(botId, b.scheduleId)).toBeDefined()
  expect(chatOf(f, botId)).toHaveLength(before)
  expect(f.store.registry(botId)!.pausedReason).toBeNull()
})

it.each(['waiting_grant', 'blocked', 'paused'] as const)('removal ends a %s run without another dispatch', async status => {
  const a = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 5 }, prompt: 'A' }, 'owner')
  await f.tickSchedules(new Date(T0 + 5 * 60_000))
  const row = f.store.listActivations(botId).find(row => row.trigger.kind === 'schedule')!
  f.bots.raiseWall(row.id, { dispatchN: 1, kind: 'gate', permission: { tool: 'write' }, reason: 'Need write' })
  if (status !== 'waiting_grant') f.store.moveActivation(row.id, ['waiting_grant'], status)
  f.bots.removeSchedule(botId, a.scheduleId)
  await f.bots.maintain()
  expect(f.store.activation(row.id)).toMatchObject({ status: 'cancelled', endReason: 'schedule_removed' })
  expect(f.store.escalations({ activationId: row.id, status: 'open' })).toHaveLength(0)
  expect(f.store.dispatches(row.id)).toHaveLength(1)
  expect(chatOf(f, botId).filter(row => row.kind === 'error')).toHaveLength(0)
})

it('startup drops work left queued when only the shared-store removal committed', async () => {
  holdQueue()
  const a = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 5 }, prompt: 'A' }, 'owner')
  await f.tickSchedules(new Date(T0 + 5 * 60_000))
  const row = f.store.listActivations(botId).find(row => row.trigger.kind === 'schedule')!
  f.scheduler.deleteJob(a.jobId)
  await f.bots.reconcileOnStartup()
  expect(f.store.activation(row.id)).toMatchObject({ status: 'cancelled', endReason: 'schedule_removed' })
  expect(f.store.dispatches(row.id)).toHaveLength(0)
})

it('deleting the bot also cancels its queued schedule work', async () => {
  holdQueue()
  f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 5 }, prompt: 'A' }, 'owner')
  await f.tickSchedules(new Date(T0 + 5 * 60_000))
  const row = f.store.listActivations(botId).find(row => row.trigger.kind === 'schedule')!
  await f.bots.remove(botId, 'local')
  expect(f.store.activation(row.id)).toMatchObject({ status: 'cancelled', endReason: 'bot_deleted' })
  expect(f.store.dispatches(row.id)).toHaveLength(0)
})
