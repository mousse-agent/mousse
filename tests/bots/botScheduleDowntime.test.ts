import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { ScheduledJobService } from '../../src/mms/scheduled/ScheduledJobService'
import { ScheduledJobStore, recordTickerHeartbeat } from '../../src/mms/scheduled/ScheduledJobStore'
import { botFixture, chatOf, createBot, flush, runDispatch, T0, type BotFixture } from './botFixture'

const MIN = 60_000
const iso = (ms: number) => new Date(ms).toISOString()
let f: BotFixture
let botId: string

beforeEach(async () => {
  f = botFixture()
  ;({ botId } = await createBot(f, { reply: 'Hi.' }))
})
afterEach(() => { vi.restoreAllMocks(); f.close() })

async function schedule(minutes = 60) {
  f.bots.addSchedule(botId, { when: { kind: 'interval', minutes }, prompt: 'Check the site.' }, 'owner')
  await f.bots.reconcileOnStartup()
  return T0 + minutes * MIN
}
function heartbeat(at: number) {
  recordTickerHeartbeat(false, join(f.base, 'mousse-home'), new Date(at))
}
const entry = () => f.book.list(botId)[0]!

describe('bot schedules after downtime', () => {
  it.each([70, 100])('retrying an unfinished claim %i minutes late records the original run as started', async (late) => {
    const due = await schedule()
    heartbeat(T0)
    const store = new ScheduledJobStore(MousseConfigStore.loadProfile(join(f.base, 'mousse-home')))
    const fresh = new ScheduledJobService({ runIsolated: async () => { throw new Error('not an agent job') } }, store)
    fresh.setClock(() => new Date(f.clock.now))
    fresh.setBotRunner({ findOccurrence: (input) => f.bots.findScheduledOccurrence(input), runOccurrence: (input) => f.bots.runScheduledOccurrence(input) })
    // Crash window: the bot inserted the run but the scheduler never finished its claim.
    vi.spyOn(store, 'finishBotClaim').mockReturnValueOnce(null)
    try {
      f.clock.now = due + 10 * MIN
      await fresh.tickNow()
      await f.bots.maintain(new Date(f.clock.now))
      await flush()
      const first = f.store.listActivations(botId).find((row) => row.trigger.kind === 'schedule')!
      if (late === 70) await runDispatch(f, first.id, 1, { text: 'Finished.' })
      const claim = store.getJob(entry().jobId)!.runClaim!
      expect(claim.occurrenceKey).toBe(iso(due))
      expect(store.releaseClaim(entry().jobId, claim.token)).not.toBeNull()
      f.clock.now = due + late * MIN
      await fresh.tickNow()
      await f.bots.maintain(new Date(f.clock.now))
      await flush()
      expect(f.store.listActivations(botId).filter((row) => row.trigger.kind === 'schedule').map((row) => row.id)).toEqual([first.id])
      expect(first.idempotencyKey).toBe(`sched:${botId}:${entry().scheduleId}:${iso(due)}`)
      expect(store.getJob(entry().jobId)).toMatchObject({ state: 'scheduled', lastRunAt: iso(due), lastStatus: 'ok' })
      expect(entry().skip).toBeUndefined()
      if (late === 100) {
        expect(f.store.activation(first.id)!.status).toBe('running')
        await runDispatch(f, first.id, 1, { text: 'Finished after the retry.' })
        expect(chatOf(f, botId).find((row) => row.kind === 'run_report' && row.activationId === first.id)!.text).toContain('Finished after the retry.')
        expect(entry().skip).toBeUndefined()
      }
    } finally { fresh.beginShutdown() }
  })
})
