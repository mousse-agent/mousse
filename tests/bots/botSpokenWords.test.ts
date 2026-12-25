/**
 * Words said in voice chat while the bot's chat waits on a card, over a real engine and a real `bots.db`: they never
 * answer, skip or close it, and the bot reads them once, after it is gone.
 *
 * Inputs:
 * - the card: a question, two asked together, one passed on from a thread, a permission ask
 * - how a question closes: tapped, skipped, withdrawn by the bot, left to its default, across a restart
 * - what the owner types past a question that stays open
 * - what was said: one message, several, the same one sent again, one forgotten or cleared meanwhile, one from a device
 *   that lost the bot
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { createProfileBotMemory } from '../../src/mms/bots/memory/profileMemory'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string
/** The recent chat each turn was given, by activation. */
const packs = new Map<string, string>()

/** The real journal and packs over the `bots.db` open now. */
function readForReal(): void {
  const { journal, pack } = createProfileBotMemory({
    memory: { db: f.store.db, log: () => {} }, journal: { readThread: () => ({ messages: [] }), listThreads: () => [] }, activations: f.store
  })
  f.host.journal!.appendInTx = (tx, row) => journal.appendInTx(tx, row)
  f.host.context!.chatPreamble = async (input) => {
    const text = await pack.chatPreamble(input)
    packs.set(input.activationId, text)
    return text
  }
}

beforeEach(async () => {
  f = botFixture()
  packs.clear()
  readForReal()
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', reply: 'Hi, I find flats.' })).botId
})
afterEach(() => f.close())

const tools = new Map(botTools(() => ({ host: f.bots.tools })).map((tool) => [tool.name, tool]))
async function tool(name: string, prepared: PreparedBotTurn, threadId: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const outcome = await (tools.get(name) as MousseTool).handler(args, {
    caller: { threadId, runId: 'r', provider: 'pi', accessLevel: 'lineage' }, turn: { threadId, bot: prepared.authority },
    toolCallId: `call-${Math.random()}`, signal: new AbortController().signal, transport: 'mcp'
  } as unknown as ToolCallContext) as { text: string; isError?: boolean }
  if (outcome.isError) throw new Error(outcome.text)
  return JSON.parse(outcome.text) as Record<string, unknown>
}

const FLATS = { question: 'Which flat should I book a viewing for?', choices: ['Flat A', 'Flat B'] }

async function chat(text: string, id: string) {
  await f.bots.service.chatSend({ botId, text, clientRequestId: id })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { activation, ...(await start(f, activation.id)) }
}

/** The bot answers the owner with a question, and its turn ends. */
async function asked(args: Record<string, unknown> = FLATS): Promise<string[]> {
  const turn = await chat('Book a viewing', 'm-ask')
  const answer = await tool('question_ask', turn.prepared, turn.payload.threadId, args)
  await finish(f, turn.payload, 'completed', { text: 'Which one?' })
  return (answer.questionIds as string[] | undefined) ?? [answer.questionId as string]
}

const say = async (text: string, id: string, more: Record<string, unknown> = {}) => {
  const sent = await f.bots.service.chatSend({ botId, text, clientRequestId: id, spoken: true, ...more })
  await flush()
  return sent
}
const tap = (questionId: string, choice: string) =>
  f.bots.service.answerQuestion({ botId, questionId, choice, clientRequestId: `tap-${choice}` })
const status = (questionId: string) => f.store.question(questionId)?.status
const rowOf = (text: string) => chatOf(f, botId).find((message) => message.text === text)
/** Every turn the bot was given these words in, oldest first. */
const readIn = (words: string) => f.store.laneActivations(botId, 'chat', ['queued', 'running', 'done', 'failed', 'cancelled', 'blocked'])
  .filter((row) => row.trigger.kind === 'manual' && row.trigger.input.includes(words))
/** The turn running now, ended with a reply. */
async function answer(text = 'Done.') {
  const [running] = f.store.laneActivations(botId, 'chat', ['running'])
  const { payload } = await start(f, running!.id)
  await finish(f, payload, 'completed', { text })
  await flush()
  return running!
}

it('keeps which of the owner\'s messages were said in voice chat, after bots.db is read again', async () => {
  await say('Said this', 'v1')
  await f.bots.service.chatSend({ botId, text: 'Typed this', clientRequestId: 'v2' })
  await flush()
  const kept = (text: string) => f.store.message(rowOf(text)!.id)
  expect(kept('Said this')).toMatchObject({ spoken: true })
  expect(kept('Typed this')).not.toHaveProperty('spoken')
  // A device nobody has said is the owner's.
  await say('A guest said this', 'v3', { from: { node: 'nod_guest' } })
  expect(kept('A guest said this')).not.toHaveProperty('spoken')
})

describe('words said over a question', () => {
  it("keep that the owner said them, also once they are read, and never a guest's", async () => {
    const [question] = await asked()
    await say('Said over it', 'o1')
    await say('A guest said this over it', 'o2', { from: { node: 'nod_guest' } })
    const kept = (text: string) => f.store.message(rowOf(text)!.id)!.spoken === true
    expect([kept('Said over it'), kept('A guest said this over it')]).toEqual([true, false])
    await tap(question!, 'Flat B')
    await flush()
    await answer()
    expect([kept('Said over it'), kept('A guest said this over it')]).toEqual([true, false])
  })

  it('leave it open and are shown as waiting; after a tap the bot takes the answer first, then the words once', async () => {
    const [question] = await asked()
    await say('Also check the parking', 's1')

    expect(status(question!)).toBe('open')
    expect(rowOf('Also check the parking')).toMatchObject({ author: 'owner', waitsForAnswer: true })
    expect(readIn('parking')).toEqual([])

    await tap(question!, 'Flat B')
    await flush()
    const first = await answer()
    expect(first.idempotencyKey).toBe('answer:tap-Flat B')
    expect(rowOf('Also check the parking')).not.toHaveProperty('waitsForAnswer')
    expect(readIn('parking').map((row) => row.status)).toEqual(['running'])
    await answer()
    expect(readIn('parking').map((row) => row.status)).toEqual(['done'])
    expect(status(question!)).toBe('answered')
  })

  it('do not answer it even as a reply to its bubble', async () => {
    const [question] = await asked()
    const bubble = chatOf(f, botId).find((message) => message.question)!
    await say('Flat A', 's1', { replyTo: bubble.id, questionId: question })
    expect(status(question!)).toBe('open')
    expect(rowOf('Flat A')).not.toHaveProperty('answers')
  })

  it('go to one turn in the order they were said, and a repeated send is one message', async () => {
    const [question] = await asked()
    await say('First thing', 's1')
    await say('Second thing', 's2')
    await say('First thing', 's1')
    expect(chatOf(f, botId).filter((message) => message.text === 'First thing')).toHaveLength(1)

    await f.bots.service.skipQuestion({ botId, questionId: question! })
    await flush()
    const [turn, ...others] = readIn('First thing')
    expect(others).toEqual([])
    expect(turn).toMatchObject({ status: 'running', trigger: { spoken: true, input: 'First thing\n\nSecond thing' } })
  })

  it('wait for the last of several questions', async () => {
    const [first, second] = await asked({ questions: [FLATS, { question: 'Which day?', choices: ['Saturday', 'Sunday'] }] })
    await say('Before noon', 's1')
    await tap(first!, 'Flat A')
    await flush()
    await answer()
    expect(status(second!)).toBe('open')
    expect(readIn('Before noon')).toEqual([])

    await tap(second!, 'Sunday')
    await flush()
    await answer()
    expect(readIn('Before noon').map((row) => row.status)).toEqual(['running'])
  })

  const closings: Record<string, (question: string) => Promise<unknown>> = {
    'the bot takes it back': async (question) => {
      f.store.withdrawOwnQuestion(question, botId, f.store.question(question)!.activationId)
      // Any change of the bot tells the chat, as the tool's own does.
      f.bots.events.emit('changed', { botId })
    },
    'it goes with its default': async () => {
      f.clock.now += 31 * 60_000
      await f.bots.deliverDueReminders()
    }
  }
  for (const [how, close] of Object.entries(closings)) {
    it(`reach the bot once when ${how}`, async () => {
      const [question] = await asked({ ...FLATS, ifNoAnswer: 'default', default: 'Flat A', after: 30 })
      await say('Call me after', 's1')
      await close(question!)
      await flush()
      expect(status(question!)).not.toBe('open')
      if (readIn('Call me after')[0]?.status !== 'running') await answer()
      expect(readIn('Call me after').map((row) => row.status)).toEqual(['running'])
      await answer()
      expect(readIn('Call me after').map((row) => row.status)).toEqual(['done'])
      expect(rowOf('Call me after')).not.toHaveProperty('waitsForAnswer')
    })
  }

  it('follow what the owner types past the question, which stays open; words said after that wait for nothing', async () => {
    const [question] = await asked()
    await say('Call me after', 's1')
    await f.bots.service.chatSend({ botId, text: 'What is the weather?', clientRequestId: 'typed' })
    await flush()
    expect((await answer()).trigger).toMatchObject({ input: 'What is the weather?' })
    expect(readIn('Call me after').map((row) => row.status)).toEqual(['running'])
    await answer()
    await say('And ring the bell', 's2')
    expect(readIn('And ring the bell').map((row) => row.status)).toEqual(['running'])
    expect(status(question!)).toBe('open')
  })

  it('still wait after a restart, and reach the bot when the question closed just before it', async () => {
    const [question] = await asked()
    await say('Ring the bell', 's1')
    await f.restart()
    expect(status(question!)).toBe('open')
    expect(rowOf('Ring the bell')).toMatchObject({ waitsForAnswer: true })
    expect(readIn('Ring the bell')).toEqual([])

    // Closed in the database, and Mousse stopped before anything heard of it.
    f.store.answerQuestion(question!, { by: 'owner', skipped: true }, null)
    readForReal()
    await f.restart({ crashed: true })
    readForReal()
    f.bots.service.list()
    await flush()
    expect(readIn('Ring the bell').map((row) => row.status)).toEqual(['running'])
  })

  it('are not in what the turn answering the tapped question reads: they are for the turn after it', async () => {
    const [question] = await asked()
    await say('Bring the dog', 's1')
    await tap(question!, 'Flat A')
    await flush()
    const first = await answer()
    expect(first.idempotencyKey).toBe('answer:tap-Flat A')
    expect(packs.get(first.id)).toBeDefined()
    expect(packs.get(first.id)).not.toContain('Bring the dog')
    expect(readIn('Bring the dog')).toHaveLength(1)
  })

  it('go nowhere once the chat is cleared or the message is gone', async () => {
    await asked()
    await say('Forget this', 's1')
    await f.bots.service.chatClear(botId, 'local')
    await flush()
    expect(readIn('Forget this')).toEqual([])
    expect(f.store.spokenWaits(botId)).toEqual([])
  })

  it('from a device that can no longer reach the bot are not delivered, and the chat says so', async () => {
    const [question] = await asked()
    await say('From the phone', 's1', { from: { node: 'nod_phone' } })
    expect(await f.bots.service.withdrawQueued((_bot, node) => node === 'nod_phone')).toBe(1)
    expect(chatOf(f, botId).at(-1)).toMatchObject({ kind: 'notice', text: expect.stringContaining('Not delivered') })
    await f.bots.service.skipQuestion({ botId, questionId: question! })
    await flush()
    expect(readIn('From the phone')).toEqual([])
  })
})

it('words said over a permission ask leave it open and run after it is answered', async () => {
  const turn = await chat('Look it up in my browser', 'm1')
  turn.prepared.authority.escalate!({ permission: { tool: 'browser' }, reason: 'To look it up.' })
  await finish(f, turn.payload, 'completed', { text: 'I need the browser.' })
  const askId = f.store.openAsks(botId)[0]!.id
  await say('Yes, allow it', 's1')
  expect(f.store.escalation(askId)?.status).toBe('open')
  const before = readIn('Yes, allow it')
  expect(before).toHaveLength(1)
  await f.bots.service.answer(botId, askId, 'not_now')
  await vi.waitFor(() => expect(f.store.escalation(askId)?.status).toBe('denied'))
  await flush()
  expect(readIn('Yes, allow it').map((row) => row.id)).toEqual(before.map((row) => row.id))
})
