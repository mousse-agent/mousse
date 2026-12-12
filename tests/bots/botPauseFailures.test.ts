/**
 * Bot Phase 1 §5.3.3: pause, resume and the failure streak. A run that ends done resets the streak; chat failures never
 * count. Pause holds everything the bot would start (the owner's messages, schedules) until Resume, which starts what
 * waited, once each, and clears the pause, the streak and the stuck error.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { botFixture, chatOf, createBot, flush, runDispatch, type BotFixture } from './botFixture'
import { PAUSED_HINT_TEXT } from '../../src/shared/bots/personal/state'

let f: BotFixture
let botId: string

const PAUSE_NOTICE = 'I\'ve paused my schedules after three failed runs. Resume when it\'s fixed.'

beforeEach(async () => {
  f = botFixture()
  botId = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
})

afterEach(() => f.close())

/** One manual run that ends `status`. */
async function runOnce(id: string, status: 'completed' | 'failed') {
  const activation = await f.bots.activate({ botId, input: 'Check the news', clientRequestId: id })
  await runDispatch(f, activation.id, 1, { status, ...(status === 'completed' ? { text: 'Three headlines.' } : { outcome: { error: 'provider_error' } }) })
  return f.store.activation(activation.id)!
}

/** One chat message whose turn ends `status`. */
async function chatOnce(id: string, status: 'completed' | 'failed') {
  await f.bots.service.chatSend({ botId, text: 'hi', clientRequestId: id })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  await runDispatch(f, activation.id, 1, { status, ...(status === 'completed' ? { text: 'Hi.' } : { outcome: { error: 'provider_error' } }) })
  return f.store.activation(activation.id)!
}

const notices = () => chatOf(f, botId).filter((message) => message.text === PAUSE_NOTICE)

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

  it('a run that ends done resets the streak', async () => {
    await runOnce('r1', 'failed')
    await runOnce('r2', 'failed')
    await runOnce('r3', 'completed')
    expect(f.store.registry(botId)!.failureStreak).toBe(0)
    await runOnce('r4', 'failed')
    await runOnce('r5', 'failed')
    expect(f.store.registry(botId)).toMatchObject({ failureStreak: 2, pausedReason: null })
    expect(notices()).toEqual([])
  })

  it('chat failures never count', async () => {
    for (const id of ['m1', 'm2', 'm3', 'm4']) expect(await chatOnce(id, 'failed')).toMatchObject({ status: 'failed', lane: 'chat' })
    expect(f.store.registry(botId)).toMatchObject({ failureStreak: 0, pausedReason: null })
    expect(notices()).toEqual([])
  })

  it('a usage-limit pause is not a failed run', async () => {
    f.candidates = [{ instanceId: 'claude:main', model: 'claude-x' }]
    const until = new Date(f.clock.now + 2 * 60 * 60_000).toISOString()
    const activation = await f.bots.activate({ botId, input: 'go', clientRequestId: 'r1' })
    await runDispatch(f, activation.id, 1, { status: 'failed', outcome: { error: 'provider_usage_limit', usageLimitUntil: until } })
    await flush()
    expect(f.store.activation(activation.id)).toMatchObject({ status: 'failed', endReason: 'usage_limit' })
    expect(f.store.registry(botId)).toMatchObject({ failureStreak: 0, pausedReason: 'usage_limit' })
  })
})

describe('pause and resume', () => {
  it('pause holds the schedule and the owner\'s message, with one hint; resume runs each once', async () => {
    await f.bots.reconcileOnStartup()
    const { scheduleId } = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 10 }, prompt: 'Check the news' }, 'owner')
    await f.tickSchedules(new Date(f.clock.now))
    const next = Date.parse(f.book.list(botId)[0]!.nextAt!)
    f.bots.service.pause(botId)
    expect(f.store.registry(botId)!.pausedReason).toBe('owner')
    // The occurrence that falls due is kept, queued and held; the next ones while paused don't pile up behind it.
    f.clock.now = next + 1_000
    const { inserted } = await f.tickSchedules(new Date(f.clock.now))
    expect(inserted).toHaveLength(1)
    const held = inserted[0]!
    expect(f.store.activation(held)).toMatchObject({ status: 'queued', trigger: { scheduleId } })
    f.clock.now = Date.parse(f.book.list(botId)[0]!.nextAt!) + 1_000
    expect((await f.tickSchedules(new Date(f.clock.now))).inserted).toEqual([])
    expect(f.book.list(botId)).toMatchObject([{ scheduleId, skip: { reason: 'previous_run_still_queued' } }])
    expect(f.bots.service.get(botId).summary).toMatchObject({ state: 'paused', stateText: 'Paused' })
    // The owner's messages wait too: no turn, no typing, and one quiet line however many they send.
    await f.bots.service.chatSend({ botId, text: 'Anything new?', clientRequestId: 'm1' })
    await f.bots.service.chatSend({ botId, text: 'yo', clientRequestId: 'm2' })
    await flush()
    expect(f.store.laneActivations(botId, 'chat', ['running'])).toEqual([])
    expect(f.store.laneActivations(botId, 'chat', ['queued']).length).toBeGreaterThan(0)
    expect(f.bots.service.get(botId).summary.chat).toBeUndefined()
    const hints = () => chatOf(f, botId).filter((message) => message.text === PAUSED_HINT_TEXT)
    expect(hints()).toHaveLength(1)
    expect(f.store.activation(held)!.status).toBe('queued')
    // Resume: the held run and the owner's turn start, once each.
    const { bot } = await f.bots.service.resume(botId)
    expect(bot.state).not.toBe('paused')
    await flush()
    expect(f.store.activation(held)!.status).toBe('running')
    const chatting = f.store.laneActivations(botId, 'chat', ['running'])
    expect(chatting).toHaveLength(1)
    await runDispatch(f, chatting[0]!.id, 1, { text: 'Nothing yet.' })
    expect(chatOf(f, botId).at(-1)).toMatchObject({ author: 'bot', text: 'Nothing yet.' })
    // A later pause says its hint again, once.
    f.bots.service.pause(botId)
    await f.bots.service.chatSend({ botId, text: 'still there?', clientRequestId: 'm3' })
    expect(hints()).toHaveLength(2)
  })

  it('resume clears a failures pause, the streak and the stuck error', async () => {
    for (const id of ['r1', 'r2', 'r3']) await runOnce(id, 'failed')
    f.store.setPaused(botId, 'failures')
    f.store.setError(botId, { code: 'bot_no_provider', error: { text: 'Set up a provider so I can work.' } })
    await f.bots.service.resume(botId)
    expect(f.store.registry(botId)).toMatchObject({ pausedReason: null, pausedUntil: null, failureStreak: 0, error: null })
    expect(f.bots.service.get(botId).summary.state).toBe('idle')
  })
})

describe('pauses that stay (review round 2)', () => {
  it('a run its runtime cannot hold ends failed with a policy error for that run', async () => {
    f.host.harness.checkPolicy = () => ({ ok: false, error: { code: 'policy_unenforceable', message: 'no', missing: ['toolControl'], reason: 'This provider cannot limit tools.' } })
    for (const id of ['b1', 'b2', 'b3']) {
      const activation = await f.bots.activate({ botId, input: 'Check the news', clientRequestId: id })
      await expect(runDispatch(f, activation.id)).rejects.toThrow(/policy_unenforceable/)
      expect(f.store.activation(activation.id)).toMatchObject({ status: 'failed', endReason: 'policy_unenforceable' })
    }
    await flush()
    expect(f.store.activationsWith(['blocked'])).toEqual([])
    expect(f.store.registry(botId)).toMatchObject({ pausedReason: null, failureStreak: 3, error: { code: 'policy_unenforceable' } })
  })

  it('a usage limit never replaces the owner\'s pause, and its reset lifts nothing else', async () => {
    await f.bots.reconcileOnStartup()
    f.bots.pauseBot(botId)
    f.problem = { problem: 'all_limited', until: new Date(f.clock.now + 60 * 60_000).toISOString(), instanceId: 'claude:main' }
    const activation = await f.bots.activate({ botId, input: 'Check the news', clientRequestId: 'u1' })
    await flush()
    // The owner's pause holds the run, so it never meets the limit while paused.
    expect(f.store.activation(activation.id)).toMatchObject({ status: 'queued' })
    expect(f.store.registry(botId)).toMatchObject({ pausedReason: 'owner', pausedUntil: null, error: null })
    f.clock.now += 2 * 60 * 60_000
    await f.tickSchedules(new Date(f.clock.now))
    expect(f.store.registry(botId)!.pausedReason).toBe('owner')
  })

  it('the end of a usage pause keeps the failure streak', async () => {
    await f.bots.reconcileOnStartup()
    await runOnce('f1', 'failed')
    await runOnce('f2', 'failed')
    f.problem = { problem: 'all_limited', until: new Date(f.clock.now + 60 * 60_000).toISOString(), instanceId: 'claude:main' }
    await f.bots.activate({ botId, input: 'Check the news', clientRequestId: 'u1' })
    await flush()
    expect(f.store.registry(botId)).toMatchObject({ pausedReason: 'usage_limit', failureStreak: 2 })
    f.problem = undefined
    f.clock.now += 2 * 60 * 60_000
    await f.tickSchedules(new Date(f.clock.now))
    expect(f.store.registry(botId)).toMatchObject({ pausedReason: null, failureStreak: 2 })
    await runOnce('f3', 'failed')
    expect(f.store.registry(botId)).toMatchObject({ pausedReason: null, failureStreak: 3 })
  })
})
