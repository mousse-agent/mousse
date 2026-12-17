/**
 * Bot Phase 1 §5.3.3: pause, resume and the failure streak. A run that ends done resets the streak; chat failures never
 * count. Pause holds everything the bot would start (the owner's messages, schedules) until Resume, which starts what
 * waited, once each, and clears the pause, the streak and the stuck error.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { botFixture, chatOf, createBot, runDispatch, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string

beforeEach(async () => {
  f = botFixture()
  botId = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
})

afterEach(() => f.close())

describe('the failure streak', () => {
  it('reports failed runs and still starts an unrelated schedule after three failures', async () => {
    await f.bots.reconcileOnStartup()
    const healthy = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 20 }, prompt: 'Check another feed' }, 'owner')
    const failed = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 5 }, prompt: 'Check the news' }, 'owner')
    const firstDue = Date.parse(failed.nextAt!)
    for (let index = 0; index < 3; index += 1) {
      const { inserted } = await f.tickSchedules(new Date(firstDue + index * 5 * 60_000))
      expect(inserted).toHaveLength(1)
      await runDispatch(f, inserted[0]!, 1, { status: 'failed', outcome: { error: 'provider_error' } })
      expect(f.store.activation(inserted[0]!)).toMatchObject({ status: 'failed', trigger: { scheduleId: failed.scheduleId } })
    }
    expect(chatOf(f, botId).filter((message) => message.kind === 'error')).toHaveLength(3)
    const tick = await f.tickSchedules(new Date(healthy.nextAt!))
    expect(tick.inserted.map((id) => f.store.activation(id)?.trigger)).toContainEqual(expect.objectContaining({ scheduleId: healthy.scheduleId }))
    expect(f.store.registry(botId)).toMatchObject({ failureStreak: 3, pausedReason: null })
  })
})
