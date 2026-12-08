/**
 * A turn whose start no build names (`BOT_TURN_KINDS`' `unknown`): a newer build's row, or a provenance stored on the
 * wrong lane. What it may do is not known, so it does not run: `prepare` refuses it with `bot_turn_unreadable`, naming
 * what it read, and it is never run with fewer rights instead.
 *
 * Inputs: a chat turn keyed as no build writes it; a run whose row stores `unknown`; a run whose row stores a chat
 * turn's provenance. The control: the same run as its trigger says.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { botFixture, createBot, finish, flush, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string

beforeEach(async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Alpha', reply: 'Hello.' })).botId
  await createBot(f, { name: 'Beta', reply: 'Hi.' })
})
afterEach(() => f.close())

const due = () => new Date(f.clock.now + 30 * 60_000).toISOString()

describe('a chat turn whose start no build names', () => {
  it('does not run: it is refused saying what could not be read, and the chat says so', async () => {
    const activation = await f.bots.enqueueChat(botId, 'future:start', 'Carry on.')
    await flush()
    expect(f.store.activation(activation.id)?.provenance).toBe('unknown')
    await expect(start(f, activation.id)).rejects.toThrow(/^bot_turn_unreadable: Mousse couldn't read what started this chat turn \(key "future:start"/)
    expect(f.store.activation(activation.id)?.status).toBe('blocked')
    expect(f.store.waitingReminders(botId)).toHaveLength(0)
  })
})

describe('a run whose row names no start it may have', () => {
  it.each([['unknown'], ['owner_message']] as const)('stored as %s: it does not run, and ends saying what could not be read', async (provenance) => {
    const activation = await f.bots.activate({ botId, input: 'Do the job.', clientRequestId: 'by-hand' })
    f.store.run('UPDATE bot_activations SET provenance = ? WHERE id = ?', provenance, activation.id)
    await expect(start(f, activation.id)).rejects.toThrow(/^bot_turn_unreadable: Mousse couldn't read what started this run/)
    expect(f.store.activation(activation.id)).toMatchObject({ status: 'failed', endReason: 'bot_turn_unreadable' })
  })

  it('the control: the same run as its trigger says (by hand) holds them', async () => {
    const activation = await f.bots.activate({ botId, input: 'Do the job.', clientRequestId: 'by-hand' })
    const turn = await start(f, activation.id)
    const held = turn.prepared.authority.appTools
    for (const tool of ['remind', 'watch_start', 'subagent_start']) expect(held.has(tool), tool).toBe(true)
    expect(turn.prepared.authority.subagents).toBeDefined()
    expect(turn.prepared.authority.threadsReadOnly).toBeUndefined()
    expect(f.bots.tools.reminders.add(botId, activation.id, { dueAt: due(), text: 'Check the oven.' }).reminderId).toBeTruthy()
    // A run's reminder says its text: it hands out no work.
    expect(() => f.bots.tools.reminders.add(botId, activation.id, { dueAt: due(), text: 'Check the oven.', work: { title: 'Oven', brief: 'Check the oven.' } })).toThrow(/hands out no work/)
    await finish(f, turn.payload, 'completed', { text: 'Done.' })
  })
})
