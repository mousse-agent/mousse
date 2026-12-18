/**
 * A turn whose start no build names (`BOT_TURN_KINDS`' `unknown`): a newer build's row, or a provenance stored on the
 * wrong lane. What it may do is not known, so it does not run: `prepare` refuses it with `bot_turn_unreadable`, naming
 * what it read, and it is never run with fewer rights instead.
 *
 * Inputs: a chat turn keyed as no build writes it; a run whose row stores `unknown`; a run whose row stores a chat
 * turn's provenance. The control: the same run as its trigger says.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { botFixture, createBot, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string

beforeEach(async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Alpha', reply: 'Hello.' })).botId
  await createBot(f, { name: 'Beta', reply: 'Hi.' })
})
afterEach(() => f.close())

describe('a run whose row names no start it may have', () => {
  it.each([['unknown'], ['owner_message']] as const)('stored as %s: it does not run, and ends saying what could not be read', async (provenance) => {
    const activation = await f.bots.activate({ botId, input: 'Do the job.', clientRequestId: 'by-hand' })
    f.store.run('UPDATE bot_activations SET provenance = ? WHERE id = ?', provenance, activation.id)
    await expect(start(f, activation.id)).rejects.toThrow(/^bot_turn_unreadable: Mousse couldn't read what started this run/)
    expect(f.store.activation(activation.id)).toMatchObject({ status: 'failed', endReason: 'bot_turn_unreadable' })
  })
})
