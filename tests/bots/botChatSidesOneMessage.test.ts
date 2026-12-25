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
import { botFixture, createBot, finish, start, type BotFixture } from './botFixture'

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
  f.store.db.transaction(() => f.bots.queueChatInTx(botId, `wake:rem_${n}`, notice({ kind: 'bot_wake', reply: 'if-needed' }, [`Your background command ${n} ended.`]), id, undefined, { starter: 'local' }))
  await f.bots.startQueuedChat(botId, id)
  return id
}

/** A thread of the bot's writes to it while it works: a notice that never waits for the owner's turn. */
async function threadWrites(n: number): Promise<string> {
  const id = `act_threadmsg_${n}`
  f.store.db.transaction(() => f.bots.queueChatInTx(botId, `threadmsg:t1:${n}`, notice({ kind: 'bot_wake', reply: 'if-needed' }, [`Thread t1 says ${n}.`]), id, undefined, { starter: 'local' }))
  await f.bots.startQueuedChat(botId, id)
  return id
}

it("a notice turn that starts while the owner's turn runs does not get the owner's message to act on; it reads it once that turn ended", async () => {
  await f.bots.service.chatSend({ botId, text: OWNER_ASKS, clientRequestId: 'owner-1' })
  const owner = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  const { payload: ownerTurn } = await start(f, owner.id)

  // Ten seconds on, a thread writes while the owner's turn still works on the message.
  f.clock.now += 10_000
  const wake = await threadWrites(1)
  expect(f.store.activation(owner.id)!.status).toBe('running')
  expect(f.store.activation(wake)!.status).toBe('running')
  const { payload: wakeTurn } = await start(f, wake)
  expect(packs.get(wake)).toBeDefined()
  expect(packs.get(wake)).not.toContain(OWNER_ASKS)

  // The owner's turn ends with its reply; the notice turn ends with nothing to say.
  await finish(f, ownerTurn, 'completed', { text: OWNER_TURN_SAYS })
  await finish(f, wakeTurn, 'completed', { text: '[SILENT]' })

  // The next notice turn reads the owner's message with the reply it got: answered, nothing left to do.
  f.clock.now += 10_000
  const next = await wakeUp(2)
  await start(f, next)
  expect(packs.get(next)).toContain(OWNER_ASKS)
  expect(packs.get(next)).toContain(OWNER_TURN_SAYS)
})

it("a wake-up's turn shows as the chat's turn and its Stop ends it alone: the owner's turn, the notices that wait, work and other bots go on", async () => {
  const stops: Array<{ threadId: string; options?: { onlyLaunched?: readonly string[]; launchedSince?: string } }> = []
  f.host.stopThread = (threadId, _starter, options) => { stops.push({ threadId, ...(options ? { options } : {}) }) }
  const other = (await createBot(f, { name: 'Kuenji', description: 'Copies files.', reply: 'Hi.' })).botId
  // The wake-up runs already when the owner writes.
  const wake = await wakeUp(1)
  await start(f, wake)
  f.clock.now += 1_000
  await f.bots.service.chatSend({ botId, text: OWNER_ASKS, clientRequestId: 'owner-1' })
  const owner = f.store.laneActivations(botId, 'chat', ['running']).find((row) => row.id !== wake)!
  const { payload: ownerTurn } = await start(f, owner.id)
  const { workId } = await f.bots.tools.work.start(botId, owner.id, { title: 'Copy', brief: 'Copy the files.', key: 'w1' })
  f.store.db.transaction(() => f.bots.queueChatInTx(botId, 'wake:rem_2', notice({ kind: 'bot_wake', reply: 'if-needed' }, ['Your background command 2 ended.']), 'act_wake_2', undefined, { starter: 'local' }))

  // The owner's turn is shown first, and the wake-up beside it names no thread to stream; once the owner's turn ends,
  // the wake-up's shows, which names none either: its words never stream.
  const beside = f.bots.service.get(botId).summary
  expect(beside.chat?.activationId).toBe(owner.id)
  expect(f.store.activation(wake)!.threadId).toBeTruthy()
  expect(beside.botMessageChat).toBeUndefined()
  await finish(f, ownerTurn, 'completed', { text: OWNER_TURN_SAYS })
  const shown = f.bots.service.get(botId).summary
  expect(shown).toMatchObject({ state: 'working', chat: { activationId: wake, fromBot: true } })
  expect(shown.chat?.threadId).toBeUndefined()

  // Another bot's Stop, or one naming the work, changes nothing.
  await f.bots.service.chatStop(other, wake, 'local')
  await f.bots.service.chatStop(botId, workId, 'local')
  expect(f.store.activation(wake)!.status).toBe('running')
  expect(f.store.activation(workId)!.status).not.toBe('cancelled')

  await f.bots.service.chatStop(botId, wake, 'local')
  expect(f.store.activation(wake)).toMatchObject({ status: 'cancelled', endReason: 'stopped' })
  expect(f.store.activation('act_wake_2')!.status).not.toBe('cancelled')
  expect(f.store.activation(workId)!.status).not.toBe('cancelled')
  // Only the wake-up's thread stops, and of its jobs only those it started.
  const home = f.store.registry(botId)!.homeThreadId
  expect(stops.map((stop) => stop.threadId)).toEqual([f.store.activation(wake)!.threadId])
  expect(stops[0]!.threadId).not.toBe(home)
  expect(stops[0]!.options).toEqual({ onlyLaunched: [], launchedSince: f.store.activation(wake)!.createdAt })
  // A turn that already ended is not stopped again.
  await f.bots.service.chatStop(botId, wake, 'local')
  expect(stops).toHaveLength(1)
})

it("the owner's Stop naming the owner's turn stops the owner's side, the turn waiting behind it included, and no notice", async () => {
  await f.bots.service.chatSend({ botId, text: OWNER_ASKS, clientRequestId: 'owner-1' })
  const owner = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  await start(f, owner.id)
  await f.bots.service.chatSend({ botId, text: 'And then tell me.', clientRequestId: 'owner-2' })
  const wake = await wakeUp(1)
  const ownerSide = f.store.laneActivations(botId, 'chat', ['running', 'queued']).filter((row) => row.id !== wake)
  expect(ownerSide.length).toBeGreaterThan(0)
  await f.bots.service.chatStop(botId, owner.id, 'local')
  for (const row of ownerSide) expect(f.store.activation(row.id)!.status).toBe('cancelled')
  expect(f.store.activation(wake)!.status).toBe('running')
})
