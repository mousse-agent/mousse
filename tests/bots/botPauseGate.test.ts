/**
 * The owner's Pause holds everything a bot would start, in one place (the engine's pump): their messages, wakes,
 * reminders' work, schedules, webhook deliveries and question defaults wait as queued activations and start once each on
 * Resume. A reminder the owner asked for is still said, word for word with no turn; one the bot set for itself waits.
 * A reminder set twice for the same ask is said once; two asks are two reminders. Pause during a reply or work cuts it
 * off as a wall does and keeps it: it goes on where it was on Resume, and an action cut off is checked by the owner, never
 * done twice. The owner's Stop still ends a turn for good.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BotEngine } from '../../src/mms/bots/activation/BotEngine'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string

beforeEach(async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Kenji', reply: 'Hello.' })).botId
})

afterEach(() => f.close())

const running = () => f.store.listActivations(botId).filter((row) => row.status === 'running')

/** A chat turn the owner started, still running, to set things from; ended before the test pauses. */
async function ownerTurn(text: string, id: string) {
  await f.bots.service.chatSend({ botId, text, clientRequestId: id })
  const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { turn, done: async () => finish(f, (await start(f, turn.id)).payload, 'completed', { text: 'OK.' }) }
}

describe('Pause during a reply or work', () => {
  it('cuts the reply off and keeps it: nothing is said or done while paused, and it goes on where it was on Resume', async () => {
    await f.bots.service.chatSend({ botId, text: 'what is on today?', clientRequestId: 'm1' })
    const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload } = await start(f, turn.id)
    f.bots.service.pause(botId)
    expect(f.store.activation(turn.id)).toMatchObject({ status: 'paused', endReason: 'owner_paused' })
    // The cut-off run binds to nothing more, and what it says as it ends is not posted.
    expect(f.bots.prepare(payload)).toMatchObject({ code: 'bot_activation_not_running' })
    await finish(f, payload, 'interrupted', { text: 'You have three meetings.', outcome: { interruptedBy: 'bot_wall' } })
    await flush()
    expect(chatOf(f, botId).some((message) => message.text.includes('three meetings'))).toBe(false)
    expect(running()).toEqual([])
    expect(f.bots.service.get(botId).summary.chat).toBeUndefined()
    // Continue is refused while the bot is paused; Resume carries the same turn on, in its own thread.
    await expect(f.bots.continueActivation(turn.id)).rejects.toMatchObject({ code: 'bot_paused' })
    await f.bots.service.resume(botId)
    await flush()
    expect(f.store.activation(turn.id)?.status).toBe('running')
    expect(f.store.dispatch(turn.id, 2)).toMatchObject({ kind: 'continue', threadId: turn.threadId })
    expect(f.store.dispatch(turn.id, 2)?.prompt.text).toMatch(/paused you while you were working.*do not do any of it again.*Continue where you left off/s)
    expect(f.store.laneActivations(botId, 'chat', ['running', 'queued']).map((row) => row.id)).toEqual([turn.id])
  })

  it('resumed while its run is still ending, it goes on first, before a message sent during the Pause', async () => {
    await f.bots.service.chatSend({ botId, text: 'what is on today?', clientRequestId: 'm1' })
    const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload } = await start(f, turn.id)
    f.bots.service.pause(botId)
    await f.bots.service.chatSend({ botId, text: 'and tomorrow?', clientRequestId: 'm2' })
    await f.bots.service.resume(botId)
    await flush()
    // Its run has not ended: nothing starts in its place.
    expect(running()).toEqual([])
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    await flush()
    expect(f.store.activation(turn.id)?.status).toBe('running')
    expect(f.store.dispatch(turn.id, 2)).toMatchObject({ kind: 'continue' })
    expect(f.store.activationByKey('chat:m2')?.status).toBe('queued')
  })

  it('a stopped cut-off reply never goes on', async () => {
    await f.bots.service.chatSend({ botId, text: 'hi', clientRequestId: 'm1' })
    const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload } = await start(f, turn.id)
    f.bots.service.pause(botId)
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    await f.bots.stopChat(botId, undefined, 'local')
    await f.bots.service.resume(botId)
    await flush()
    expect(f.store.activation(turn.id)).toMatchObject({ status: 'cancelled', endReason: 'stopped' })
    expect(f.store.dispatch(turn.id, 2)).toBeUndefined()
  })
})

describe('a paused bot after Mousse restarts', () => {
  it('does not start again a turn cut off while it was paused; it goes on at Resume', async () => {
    await f.bots.service.chatSend({ botId, text: 'what is on today?', clientRequestId: 'm1' })
    const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload } = await start(f, turn.id)
    // Mousse quit with the pause written and the turn still marked running: its run was cut off.
    f.store.setPaused(botId, 'owner')
    f.runs.markTerminal(payload.runId, 'interrupted')
    f.bots.close()
    f.bots = new BotEngine(f.host)
    await f.bots.reconcileOnStartup()
    await flush()
    expect(f.store.activation(turn.id)).toMatchObject({ status: 'paused', endReason: 'owner_paused' })
    expect(running()).toEqual([])
    await f.bots.service.resume(botId)
    await flush()
    expect(f.store.activation(turn.id)?.status).toBe('running')
    expect(f.store.dispatch(turn.id, 2)).toMatchObject({ kind: 'continue' })
  })
})

describe('reminders while paused', () => {
  it('one the owner asked for is still said, with no turn', async () => {
    const { turn, done } = await ownerTurn('remind me tomorrow around 3pm to call the bank', 'm1')
    const { reminderId } = f.bots.addReminder(botId, turn.id, { dueAt: new Date(f.clock.now + 60 * 60_000).toISOString(), text: 'Call the bank' })
    await done()
    f.bots.service.pause(botId)
    const before = f.store.listActivations(botId).length
    f.clock.now += 61 * 60_000
    await f.bots.deliverDueReminders()
    expect(f.store.reminder(reminderId)?.status).toBe('delivered')
    expect(chatOf(f, botId).filter((message) => message.id === `bm_${reminderId}`)).toHaveLength(1)
    expect(f.store.listActivations(botId)).toHaveLength(before)
  })
})

describe('schedules while paused', () => {
  it('each webhook delivery is kept while paused and runs on Resume', async () => {
    const { scheduleId } = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Handle the request.' }, 'owner')
    f.bots.service.pause(botId)
    const deliver = (n: number) => f.bots.runScheduledOccurrence({ botId, scheduleId, prompt: `Handle request ${n}.`, occurrenceAt: new Date(f.clock.now).toISOString(), occurrenceKey: `webhook:delivery-${n}` })
    const first = deliver(1)
    const second = deliver(2)
    expect([first.kind, second.kind]).toEqual(['started', 'started'])
    await flush()
    expect(running()).toEqual([])
    await f.bots.service.resume(botId)
    await flush()
    expect(f.store.laneActivations(botId, 'run', ['running'])).toHaveLength(2)
  })
})
