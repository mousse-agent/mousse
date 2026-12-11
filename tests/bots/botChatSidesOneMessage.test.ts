/**
 * One message, one turn that acts on it. A bot's chat turns run on two sides at once (`ChatSide`): the owner's turns on
 * its home thread, and notice turns (wake-ups, a thread's notice, another bot's message) on its notices thread. A notice
 * turn that starts while the owner's turn still runs read the owner's message in its recent chat as unanswered and
 * acted on it too: one message got two replies, two messages to another bot, two threads for one job.
 *
 * The packs here are the real ones, on the fixture's `bots.db`, built as the profile service builds them
 * (`createProfileBotMemory`); the engine and its two chat sides are the real ones too.
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createProfileBotMemory } from '../../src/mms/bots/memory/profileMemory'
import { notice } from '../../src/shared/mousseContext'
import { botFixture, createBot, finish, flush, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string
/** The chat pack each turn read, by activation. */
const packs = new Map<string, string>()

beforeEach(async () => {
  f = botFixture()
  packs.clear()
  const { journal, pack } = createProfileBotMemory({
    memory: { db: f.store.db, log: () => {} },
    journal: { readThread: () => ({ messages: [] }), listThreads: () => [] },
    activations: f.store
  })
  // The engine and its chat service hold the host's journal and context objects: their methods become the real ones.
  f.host.journal!.appendInTx = (tx, row) => {
    journal.appendInTx(tx, row)
    f.journal.push(row)
  }
  f.host.context!.chatPreamble = async (input) => {
    const text = await pack.chatPreamble(input)
    packs.set(input.activationId, text)
    return text
  }
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Loki', description: 'Help me with my work.', reply: 'Hello.' })).botId
})
afterEach(() => f.close())

const OWNER_ASKS = 'Ask Kuenji to copy the files to a shared folder, and ask it to stop.'
const OWNER_TURN_SAYS = 'I told Kuenji to copy the files and stop.'

/** A wake-up comes, as a background command's end queues one; it starts at once on the notices' side when that is free. */
async function wakeUp(n: number): Promise<string> {
  const id = `act_wake_${n}`
  f.store.db.transaction(() => f.bots.queueChatInTx(botId, `wake:rem_${n}`, notice({ kind: 'bot_wake', reply: 'if-needed' }, [`Your background command ${n} ended.`]), id))
  await f.bots.startQueuedChat(botId, id)
  return id
}

it("a wake-up turn that starts while the owner's turn runs does not get the owner's message to act on; it reads it once that turn ended", async () => {
  await f.bots.service.chatSend({ botId, text: OWNER_ASKS, clientRequestId: 'owner-1' })
  const owner = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  const { payload: ownerTurn } = await start(f, owner.id)

  // Ten seconds on, a wake-up comes while the owner's turn still works on the message.
  f.clock.now += 10_000
  const wake = await wakeUp(1)
  expect(f.store.activation(owner.id)!.status).toBe('running')
  expect(f.store.activation(wake)!.status).toBe('running')
  const { payload: wakeTurn } = await start(f, wake)
  expect(packs.get(wake)).toBeDefined()
  expect(packs.get(wake)).not.toContain(OWNER_ASKS)

  // The owner's turn ends with its reply; the wake-up turn ends with nothing to say.
  await finish(f, ownerTurn, 'completed', { text: OWNER_TURN_SAYS })
  await finish(f, wakeTurn, 'completed', { text: '[SILENT]' })

  // The next notice turn reads the owner's message with the reply it got: answered, nothing left to do.
  f.clock.now += 10_000
  const next = await wakeUp(2)
  await start(f, next)
  expect(packs.get(next)).toContain(OWNER_ASKS)
  expect(packs.get(next)).toContain(OWNER_TURN_SAYS)
})

it("a wake-up turn that starts after the owner's turn ended but before its reply posted does not get the owner's message either", async () => {
  await f.bots.service.chatSend({ botId, text: OWNER_ASKS, clientRequestId: 'owner-1' })
  const owner = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  const { payload: ownerTurn } = await start(f, owner.id)
  // The run ends before the executor's final message comes: the turn is done, its reply waits for that message.
  await finish(f, ownerTurn, 'completed')
  expect(f.store.activation(owner.id)!.status).toBe('done')
  expect(f.store.message(`bm_${owner.id}_d1`)).toBeUndefined()
  f.clock.now += 1_000
  const wake = await wakeUp(1)
  await start(f, wake)
  expect(packs.get(wake)).not.toContain(OWNER_ASKS)
})

it("the owner's turn that starts while another bot's message is being answered does not get that message to act on", async () => {
  const mouskey = (await createBot(f, { name: 'Mouskey', reply: 'Hi.' })).botId
  await f.bots.service.chatSend({ botId: mouskey, text: 'Say hi to Loki.', clientRequestId: 'mouskey-owner' })
  const sender = f.store.laneActivations(mouskey, 'chat', ['running'])[0]!
  await start(f, sender.id)
  await f.bots.sendBotMessage(mouskey, sender.id, { to: 'Loki', message: 'Hi Loki, please start a thread for the tag fix.' })
  const told = f.store.listActivations(botId).find((row) => row.idempotencyKey.startsWith('botmsg:'))!
  expect(f.store.activation(told.id)!.status).toBe('running')
  await start(f, told.id)
  // The owner writes while Loki's turn for Mouskey's message still runs: their turn starts at once, beside it.
  f.clock.now += 5_000
  await f.bots.service.chatSend({ botId, text: 'The chip did not render.', clientRequestId: 'owner-2' })
  const owner = f.store.laneActivations(botId, 'chat', ['running']).find((row) => row.id !== told.id)!
  await start(f, owner.id)
  expect(packs.get(owner.id)).toBeDefined()
  expect(packs.get(owner.id)).not.toContain('please start a thread for the tag fix')
})

// Mouskey on the Mac mini, 11 Dec: a thread of animatrix-k asked for its notes; while that turn ran, the owner's
// "yo wasup" and "are u replying" turns read the thread's message as plain data with no line that another turn had it,
// and the second answered it again in the owner's chat. The thread's chat row carries no turn: it is matched by its id.
it("the owner's turn that starts while a thread's message is being answered leaves it out, says another turn has it, and reads it with that turn's reply once it ended", async () => {
  const ASKED = 'Send me your notes on the 7 Mousse Plus topics.'
  await f.bots.threadMessage(botId, 'nod_3fwee5dnyz7w136kvbf3ra43aj:plus-1', { message: ASKED, title: 'Plus architecture and scalability', requestKey: '207a281b-0000-4000-8000-000000000001', tagged: true, device: { limit: 'full', node: 'nod_3fwee5dnyz7w136kvbf3ra43aj' } })
  await flush()
  const told = f.store.listActivations(botId).find((row) => row.idempotencyKey.startsWith('threadmsg:'))!
  expect(f.store.activation(told.id)!.status).toBe('running')
  const { payload: toldTurn } = await start(f, told.id)
  f.clock.now += 120_000
  await f.bots.service.chatSend({ botId, text: 'yo wasup', clientRequestId: 'owner-yo' })
  const owner = f.store.laneActivations(botId, 'chat', ['running']).find((row) => row.id !== told.id)!
  const { payload: ownerTurn } = await start(f, owner.id)
  expect(packs.get(owner.id)).not.toContain(ASKED)
  expect(packs.get(owner.id)).toContain('Another of your chat turns is answering newer messages right now')
  await finish(f, ownerTurn, 'completed', { text: 'All good, still on the Plus notes.' })

  await finish(f, toldTurn, 'completed', { text: 'Sent the Plus notes back to that thread.' })
  f.clock.now += 10_000
  await f.bots.service.chatSend({ botId, text: 'are u replying', clientRequestId: 'owner-are-u' })
  const next = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  await start(f, next.id)
  expect(packs.get(next.id)).toContain(ASKED)
  expect(packs.get(next.id)).toContain('Sent the Plus notes back to that thread.')
  expect(packs.get(next.id)).not.toContain('Another of your chat turns is answering')
})
