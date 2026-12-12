/**
 * The owner's Pause holds everything a bot would start, in one place (the engine's pump): their messages, wakes,
 * reminders' work, schedules, webhook deliveries and question defaults wait as queued activations and start once each on
 * Resume. A reminder the owner asked for is still said, word for word with no turn; one the bot set for itself waits.
 * A reminder set twice for the same ask is said once; two asks are two reminders. Pause during a reply or work cuts it
 * off as a wall does and keeps it: it goes on where it was on Resume, and an action cut off is checked by the owner, never
 * done twice. The owner's Stop still ends a turn for good.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PAUSED_HINT_TEXT } from '../../src/shared/bots/personal/state'
import { sameReminder } from '../../src/mms/bots/reminderMatch'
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

describe('owner messages while paused', () => {
  it('wait with no turn or typing, show one hint, and are answered on Resume', async () => {
    f.bots.service.pause(botId)
    await f.bots.service.chatSend({ botId, text: 'yo', clientRequestId: 'yo' })
    await flush()
    expect(running()).toEqual([])
    expect(f.bots.service.get(botId).summary.chat).toBeUndefined()
    expect(chatOf(f, botId).filter((message) => message.text === PAUSED_HINT_TEXT)).toHaveLength(1)
    await f.bots.service.resume(botId)
    await flush()
    expect(f.store.laneActivations(botId, 'chat', ['running'])).toHaveLength(1)
  })
})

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

  it('keeps work in the background and carries it on at Resume, with what it did so far', async () => {
    const { turn, done } = await ownerTurn('check prices now', 'm1')
    f.bots.addReminder(botId, turn.id, { dueAt: new Date(f.clock.now + 60_000).toISOString(), text: 'Prices', work: { title: 'Prices', brief: 'Check the prices.' } })
    await done()
    f.clock.now += 2 * 60_000
    await f.bots.deliverDueReminders()
    await flush()
    const work = f.store.laneActivations(botId, 'run', ['running'])[0]!
    const { payload } = await start(f, work.id)
    f.bots.service.pause(botId)
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    expect(f.store.activation(work.id)).toMatchObject({ status: 'paused', endReason: 'owner_paused' })
    expect(f.store.laneActivations(botId, 'run', ['running'])).toEqual([])
    await f.bots.service.resume(botId)
    await flush()
    expect(f.store.activation(work.id)?.status).toBe('running')
    expect(f.store.dispatch(work.id, 2)).toMatchObject({ kind: 'continue', threadId: work.threadId })
  })

  it('an action cut off by the Pause is never done again by itself: on Resume the owner is asked to check it', async () => {
    await f.bots.service.chatSend({ botId, text: 'send the report', clientRequestId: 'm1' })
    const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload } = await start(f, turn.id)
    const attemptId = f.runs.getRun(payload.runId)!.activeAttemptId!
    f.runs.tools.start({ invocationId: 'inv-send', runId: payload.runId, attemptId, tool: 'edit', argsDigest: 'd', now: new Date(f.clock.now).toISOString() })
    f.bots.service.pause(botId)
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    await f.bots.service.resume(botId)
    await flush()
    expect(f.store.dispatch(turn.id, 2)).toBeUndefined()
    expect(f.bots.getActivation(turn.id)).toMatchObject({ status: 'paused', endReason: 'unknown_calls', unknownCalls: [{ invocationId: 'inv-send', acknowledged: false }] })
    expect(chatOf(f, botId).some((message) => message.id === `bm_${turn.id}_stop_unknown_calls`)).toBe(true)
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
    await f.bots.stopChat(botId)
    await f.bots.service.resume(botId)
    await flush()
    expect(f.store.activation(turn.id)).toMatchObject({ status: 'cancelled', endReason: 'stopped' })
    expect(f.store.dispatch(turn.id, 2)).toBeUndefined()
  })

  it("the owner's Stop still ends a reply for good", async () => {
    await f.bots.service.chatSend({ botId, text: 'hi', clientRequestId: 'm1' })
    const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    await f.bots.stopChat(botId)
    expect(f.store.activation(turn.id)).toMatchObject({ status: 'cancelled', endReason: 'stopped' })
    f.bots.service.pause(botId)
    await f.bots.service.resume(botId)
    await flush()
    expect(f.store.activation(turn.id)?.status).toBe('cancelled')
    expect(running()).toEqual([])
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
  it('resumed, then restarted before its run ended, it goes on at startup', async () => {
    await f.bots.service.chatSend({ botId, text: 'what is on today?', clientRequestId: 'm1' })
    const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload } = await start(f, turn.id)
    f.bots.service.pause(botId)
    await f.bots.service.resume(botId)
    f.runs.markTerminal(payload.runId, 'interrupted')
    f.bots.close()
    f.bots = new BotEngine(f.host)
    await f.bots.reconcileOnStartup()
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

  it('one the bot set for itself waits, and is said once on Resume', async () => {
    const { turn, done } = await ownerTurn('hi', 'm1')
    const { reminderId } = f.bots.addReminder(botId, turn.id, { dueAt: new Date(f.clock.now + 60_000).toISOString(), text: 'Tidy my notes' })
    await done()
    f.store.run('UPDATE bot_reminders SET owner_set = 0 WHERE id = ?', reminderId)
    f.bots.service.pause(botId)
    f.clock.now += 5 * 60_000
    await f.bots.deliverDueReminders()
    expect(f.store.reminder(reminderId)?.status).toBe('waiting')
    expect(chatOf(f, botId).filter((message) => message.id === `bm_${reminderId}`)).toEqual([])
    await f.bots.service.resume(botId)
    await f.bots.deliverDueReminders()
    expect(f.store.reminder(reminderId)?.status).toBe('delivered')
    expect(chatOf(f, botId).filter((message) => message.id === `bm_${reminderId}`)).toHaveLength(1)
  })

  it('a reminder\'s work is queued and held, and runs on Resume', async () => {
    const { turn, done } = await ownerTurn('check prices at 3', 'm1')
    const { reminderId } = f.bots.addReminder(botId, turn.id, { dueAt: new Date(f.clock.now + 60_000).toISOString(), text: 'Prices', work: { title: 'Prices', brief: 'Check the prices.' } })
    await done()
    f.bots.service.pause(botId)
    f.clock.now += 5 * 60_000
    await f.bots.deliverDueReminders()
    await flush()
    const work = f.store.activationByKey(`reminder:${reminderId}`)!
    expect(work.status).toBe('queued')
    await f.bots.service.resume(botId)
    await flush()
    expect(f.store.activation(work.id)!.status).toBe('running')
  })
})

describe('wakes while paused', () => {
  it('are queued and held, with no "I\'m paused" line, and wake the bot once on Resume', async () => {
    const { turn, done } = await ownerTurn('check back later', 'm1')
    const { wakeId } = await f.bots.addWake(botId, turn.id, { dueAt: new Date(f.clock.now + 60_000).toISOString(), brief: 'See if the build passed.' })
    await done()
    f.bots.service.pause(botId)
    f.clock.now += 5 * 60_000
    await f.bots.deliverDueReminders()
    await f.bots.deliverDueReminders()
    await flush()
    const wake = () => f.store.listActivations(botId).filter((row) => row.idempotencyKey === `wake:${wakeId}`)
    expect(wake().map((row) => row.status)).toEqual(['queued'])
    expect(chatOf(f, botId).some((message) => message.text.includes("I'm paused"))).toBe(false)
    await f.bots.service.resume(botId)
    await flush()
    expect(wake().map((row) => row.status)).toEqual(['running'])
  })
})

describe('schedules while paused', () => {
  it('a line the owner asked for is still said; one the bot set up for itself is not', async () => {
    const owner = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 5 }, say: 'Take a break' }, 'owner')
    const own = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 5 }, say: 'Stretch' }, 'bot')
    f.bots.service.pause(botId)
    await f.tickSchedules(new Date(f.clock.now + 5 * 60_000 + 1_000))
    const said = chatOf(f, botId).map((message) => message.text)
    expect(said.some((text) => text.endsWith('Take a break'))).toBe(true)
    expect(said.some((text) => text.endsWith('Stretch'))).toBe(false)
    expect(f.book.list(botId).find((entry) => entry.scheduleId === own.scheduleId)?.skip?.reason).toBe('paused')
    expect(owner.scheduleId).toBeDefined()
    expect(running()).toEqual([])
  })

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

describe('a reminder set twice', () => {
  it('is kept and said once, however it is worded the second time', async () => {
    const { turn } = await ownerTurn('remind me tomorrow around 3pm to call the bank', 'm1')
    const due = f.clock.now + 60 * 60_000
    const first = f.bots.addReminder(botId, turn.id, { dueAt: new Date(due).toISOString(), text: 'Call the bank' })
    const again = f.bots.addReminder(botId, turn.id, { dueAt: new Date(due + 2 * 60_000).toISOString(), text: 'Reminder: call the bank!' })
    expect(again).toMatchObject({ reminderId: first.reminderId, already: true })
    // A different thing at the same time is its own reminder.
    const other = f.bots.addReminder(botId, turn.id, { dueAt: new Date(due).toISOString(), text: 'Call mom' })
    expect(other.reminderId).not.toBe(first.reminderId)
    f.clock.now = due + 5 * 60_000
    await f.bots.deliverDueReminders()
    const cards = chatOf(f, botId).filter((message) => message.id.startsWith('bm_rem_'))
    expect(cards.map((message) => message.id).sort()).toEqual([`bm_${first.reminderId}`, `bm_${other.reminderId}`].sort())
  })

  it('set twice for the same ask, once worded fuller, is one reminder', async () => {
    const { turn } = await ownerTurn('remind me at 3 to call the bank', 'm1')
    const due = f.clock.now + 60 * 60_000
    const first = f.bots.addReminder(botId, turn.id, { dueAt: new Date(due).toISOString(), text: 'Call the bank' })
    const again = f.bots.addReminder(botId, turn.id, { dueAt: new Date(due).toISOString(), text: 'Reminder from you: call the bank before they close' })
    expect(again).toMatchObject({ reminderId: first.reminderId, already: true })
    // The fuller words are kept, so nothing asked for is left out.
    expect(f.store.reminder(first.reminderId)?.text).toBe('Reminder from you: call the bank before they close')
  })

  it('two asks with the same words ten minutes apart are two reminders, each said', async () => {
    const due = f.clock.now + 60 * 60_000
    const one = await ownerTurn('remind me at 4 to stretch', 'm1')
    const first = f.bots.addReminder(botId, one.turn.id, { dueAt: new Date(due).toISOString(), text: 'Stretch' })
    await one.done()
    f.clock.now += 10 * 60_000
    const two = await ownerTurn('remind me at 4:10 to stretch', 'm2')
    const second = f.bots.addReminder(botId, two.turn.id, { dueAt: new Date(due + 10 * 60_000).toISOString(), text: 'Stretch' })
    await two.done()
    expect(second.already).toBeUndefined()
    expect(second.reminderId).not.toBe(first.reminderId)
    f.clock.now = due + 15 * 60_000
    await f.bots.deliverDueReminders()
    expect(chatOf(f, botId).filter((message) => message.id.startsWith('bm_rem_'))).toHaveLength(2)
  })

  it('set by the chat turn and again by the work that carries the ask on, as "Reminder from you", is one card', async () => {
    const { turn, done } = await ownerTurn('remind me at 3 to call the bank, and check their hours', 'm1')
    const ask = f.bots.ownerMessageOf(turn.id)!
    const due = f.clock.now + 60 * 60_000
    const first = f.bots.addReminder(botId, turn.id, { dueAt: new Date(due).toISOString(), text: 'Call the bank' })
    f.bots.addReminder(botId, turn.id, { dueAt: new Date(f.clock.now + 60_000).toISOString(), text: 'Hours', work: { title: 'Bank hours', brief: 'Check the bank hours.' } })
    await done()
    f.clock.now += 2 * 60_000
    await f.bots.deliverDueReminders()
    await flush()
    const work = f.store.laneActivations(botId, 'run', ['running', 'queued'])[0]!
    expect(work.trigger).toMatchObject({ kind: 'work', replyTo: ask })
    const again = f.bots.addReminder(botId, work.id, { dueAt: new Date(due + 3 * 60_000).toISOString(), text: 'Reminder from you: call the bank' })
    expect(again).toMatchObject({ reminderId: first.reminderId, already: true })
    f.clock.now = due + 1_000
    await f.bots.deliverDueReminders()
    const cards = chatOf(f, botId).filter((message) => message.id.startsWith('bm_rem_') && /bank/i.test(message.text))
    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({ text: 'Call the bank', replyTo: { id: ask } })
  })

  it('one the owner asks for that the bot had already set for itself becomes theirs, and is said while paused', async () => {
    const { turn, done } = await ownerTurn('remind me at 3 to call the bank', 'm1')
    const due = f.clock.now + 60 * 60_000
    const own = f.bots.addReminder(botId, turn.id, { dueAt: new Date(due).toISOString(), text: 'Call the bank' })
    f.store.run('UPDATE bot_reminders SET owner_set = 0 WHERE id = ?', own.reminderId)
    const asked = f.bots.addReminder(botId, turn.id, { dueAt: new Date(due).toISOString(), text: 'Call the bank' })
    await done()
    expect(asked).toMatchObject({ reminderId: own.reminderId, already: true })
    f.bots.service.pause(botId)
    f.clock.now = due + 1_000
    await f.bots.deliverDueReminders()
    expect(chatOf(f, botId).filter((message) => message.id === `bm_${asked.reminderId}`)).toHaveLength(1)
  })

  it('matches the same reminder, not a different one or a different time', () => {
    const at = '2026-12-12T15:00:00.000Z'
    expect(sameReminder({ dueAt: at, text: 'Call the bank' }, { dueAt: '2026-12-12T15:10:00.000Z', text: 'Reminder from you: call the bank' })).toBe(true)
    // One that adds to the other is another reminder.
    expect(sameReminder({ dueAt: at, text: 'Take medicine' }, { dueAt: at, text: 'Take medicine and call the doctor' })).toBe(false)
    expect(sameReminder({ dueAt: at, text: 'Call mom' }, { dueAt: at, text: 'Call mom back about dinner' })).toBe(false)
    expect(sameReminder({ dueAt: at, text: 'Call mom' }, { dueAt: at, text: 'Call dad' })).toBe(false)
    expect(sameReminder({ dueAt: at, text: 'Call the bank' }, { dueAt: '2026-12-12T16:00:00.000Z', text: 'Call the bank' })).toBe(false)
  })
})
