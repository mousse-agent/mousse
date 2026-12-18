import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { botFixture, chatOf, createBot, T0, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string
const MIN = 60_000
beforeEach(async () => { f = botFixture({ realWipe: true }); ({ botId } = await createBot(f)) })
afterEach(() => { vi.restoreAllMocks(); f.close() })

it.each([false, true])('an unfinished scheduler claim retried after the stale cutoff keeps its time (forget history: %s)', async wipe => {
  const { ScheduledJobStore, recordTickerHeartbeat } = await import('../../src/mms/scheduled/ScheduledJobStore')
  const { MousseConfigStore } = await import('../../src/mms/config/MousseConfigStore')
  const { ScheduledJobService } = await import('../../src/mms/scheduled/ScheduledJobService')
  const { join } = await import('node:path')
  const entry = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 60 }, say: 'Take your pills' }, 'owner')
  await f.bots.reconcileOnStartup()
  recordTickerHeartbeat(false, join(f.base, 'mousse-home'), new Date(T0))
  const store = new ScheduledJobStore(MousseConfigStore.loadProfile(join(f.base, 'mousse-home')))
  const scheduler = new ScheduledJobService({ runIsolated: async () => { throw new Error('no run') } }, store)
  scheduler.setClock(() => new Date(f.clock.now))
  scheduler.setBotRunner({ findOccurrence: (input) => f.bots.findScheduledOccurrence(input), runOccurrence: (input) => f.bots.runScheduledOccurrence(input) })
  vi.spyOn(store, 'finishBotClaim').mockReturnValueOnce(null)
  try {
    f.clock.now = T0 + 70 * MIN
    await scheduler.tickNow()
    if (wipe) {
      await f.bots.wipeMemory(botId, 'saved')
      expect(chatOf(f, botId)).toEqual([])
    }
    const claim = store.getJob(entry.jobId)!.runClaim!
    store.releaseClaim(entry.jobId, claim.token)
    f.clock.now = T0 + (wipe ? 80 : 160) * MIN
    await scheduler.tickNow()
    expect(chatOf(f, botId).filter((row) => row.text.includes('Take your pills'))).toHaveLength(wipe ? 0 : 1)
    expect(store.getJob(entry.jobId)).toMatchObject({ lastRunAt: new Date(T0 + 60 * MIN).toISOString(), lastStatus: 'ok' })
    expect(store.getJob(entry.jobId)!.botSkip).toBeUndefined()
    expect(f.store.listActivations(botId).filter((row) => row.lane === 'run')).toEqual([])
  } finally { scheduler.beginShutdown() }
})

it('a failed message transaction leaves no occurrence record and can be retried', async () => {
  const entry = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 60 }, say: 'Take your pills' }, 'owner')
  await f.bots.reconcileOnStartup()
  const occurrenceAt = new Date(T0 + 60 * MIN).toISOString()
  const input = { botId, scheduleId: entry.scheduleId, prompt: 'Say exactly: Take your pills', say: 'Take your pills', occurrenceAt }
  f.journalFails.append = true
  expect(() => f.bots.runScheduledOccurrence(input)).toThrow()
  expect(f.bots.findScheduledOccurrence({ botId, scheduleId: entry.scheduleId, occurrenceKey: occurrenceAt })).toBeUndefined()
  expect(chatOf(f, botId).filter((row) => row.text === 'Take your pills')).toEqual([])
  f.journalFails.append = false
  expect(f.bots.runScheduledOccurrence(input).kind).toBe('said')
  expect(chatOf(f, botId).filter((row) => row.text === 'Take your pills')).toHaveLength(1)
})

it.each([false, true])('a fixed line missing ownerAsked is repaired and said (restore: %s)', async restore => {
  const { MousseConfigStore, jobToDefinition } = await import('../../src/mms/config/MousseConfigStore')
  const { ScheduledJobStore } = await import('../../src/mms/scheduled/ScheduledJobStore')
  const entry = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 5 }, say: 'Hello' }, 'owner')
  const config = (f.scheduler as unknown as { store: { config: InstanceType<typeof MousseConfigStore> } }).store.config
  config.updateScheduledSection({ jobs: f.scheduler.listJobs().map(row => {
    const definition = jobToDefinition(row)
    if (row.id === entry.jobId) delete definition.bot!.ownerAsked
    return definition
  }) })
  if (restore) new ScheduledJobStore(config).restoreDroppedFields()
  expect(f.scheduler.getJob(entry.jobId)!.bot).toMatchObject({ say: 'Hello', ownerAsked: true })
  await f.bots.reconcileOnStartup()
  await f.tickSchedules(new Date(T0 + 5 * MIN))
  expect(chatOf(f, botId).filter(row => row.text === 'Hello')).toHaveLength(1)
  expect(f.scheduler.getJob(entry.jobId)!.bot?.ownerAsked).toBe(true)
  expect(f.store.listActivations(botId).filter(row => row.lane === 'run')).toEqual([])
})
