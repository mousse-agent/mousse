/**
 * A question the bot's chat asked stays open until the owner answers or skips it, or the bot settles it: over a real
 * engine, a real `bots.db` and the real context packs, once per provider a bot runs on.
 *
 * Inputs:
 * - what comes while it is open: an unrelated message, a tap or a reply on another question, both at once, a restart
 * - who might ask it again: the owner's next turn, a background turn, a turn running beside the one that asked, a batch
 *   with a new question in it
 * - who settles it: a tap, the bot recording the owner's plain words, the bot taking it back from a later turn, its
 *   default; and who may not: outside input, a turn the owner did not start, a thread's question
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { createProfileBotMemory } from '../../src/mms/bots/memory/profileMemory'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { ProviderSelection } from '../../src/shared/harness/types'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

const PROVIDERS: ProviderSelection[] = [
  { instanceId: 'codex', model: 'gpt-6.3-astra' },
  { instanceId: 'antigravity', model: 'gemini-helium' },
  { instanceId: 'claude', model: 'opus' }
]
const FLAT = { question: 'Which flat should I book?', choices: ['Flat A', 'Flat B'] }
const DAY = { question: 'Which day suits you?', choices: ['Saturday', 'Sunday'] }

let f: BotFixture
let botId: string
/** What each chat turn's pack told it, by activation. */
let packs: Map<string, string>

/** The real packs, with the situation the profile gives them, over the `bots.db` open now. */
function readForReal(): void {
  const { journal, pack } = createProfileBotMemory({
    memory: { db: f.store.db, log: () => {} }, journal: { readThread: () => ({ messages: [] }), listThreads: () => [] }, activations: f.store,
    context: { situation: (id) => ({ openQuestions: f.bots.openQuestionLines(id) }) }
  })
  f.host.journal!.appendInTx = (tx, row) => journal.appendInTx(tx, row)
  f.host.context!.chatPreamble = async (input) => {
    const text = await pack.chatPreamble(input)
    packs.set(input.activationId, text)
    return text
  }
}

async function open(selection: ProviderSelection): Promise<void> {
  f = botFixture()
  f.candidates = [selection]
  packs = new Map()
  readForReal()
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', reply: 'Hi, I find flats.' })).botId
}
afterEach(() => f.close())

const tools = new Map(botTools(() => ({ host: f.bots.tools })).map((tool) => [tool.name, tool]))
type Turn = { payload: { threadId: string }; prepared: PreparedBotTurn }
async function tool(name: string, turn: Turn, args: Record<string, unknown>, callId = `call-${Math.random()}`): Promise<{ error?: string } & Record<string, unknown>> {
  const outcome = await (tools.get(name) as MousseTool).handler(args, {
    caller: { threadId: turn.payload.threadId, runId: 'r', provider: 'pi', accessLevel: 'lineage' }, turn: { threadId: turn.payload.threadId, bot: turn.prepared.authority },
    toolCallId: callId, signal: new AbortController().signal, transport: 'mcp'
  } as unknown as ToolCallContext) as { text: string; isError?: boolean }
  return outcome.isError ? { error: outcome.text } : JSON.parse(outcome.text) as Record<string, unknown>
}

/** The turn of `activationId`, or of the chat's newest one, running. */
async function running(activationId?: string) {
  const activation = f.store.activation(activationId ?? f.store.laneActivations(botId, 'chat', ['running'])[0]!.id)!
  return { activation, ...(await start(f, activation.id)) }
}
async function chat(text: string, id: string) {
  await f.bots.service.chatSend({ botId, text, clientRequestId: id })
  return running()
}
/** A chat turn that asks `args` and ends; the question's id. */
async function asked(args: Record<string, unknown>, id: string): Promise<string> {
  const turn = await chat(`Please help with ${id}`, id)
  const { questionId } = await tool('question_ask', turn, args)
  await finish(f, turn.payload, 'completed', { text: 'One thing first.' })
  return questionId as string
}
/** A background turn the owner did not start: a thread's message, on the notices' side. */
async function background(key = 'k1') {
  await f.bots.threadMessage(botId, 'thread-1', { message: 'The build is green.', title: 'Build', requestKey: key })
  await flush()
  return running(f.store.activationByKey(`threadmsg:thread-1:${key}`)!.id)
}
const tap = (questionId: string, choice: string) => f.bots.service.answerQuestion({ botId, questionId, choice, clientRequestId: `tap-${questionId}-${choice}` })
const question = (id: string) => f.store.question(id)!
const cardsOf = (words: string) => chatOf(f, botId).filter((message) => message.question?.question === words || message.text.includes(words) && message.author === 'bot')

describe.each(PROVIDERS)('on $instanceId', (selection) => {
  beforeEach(() => open(selection))

  it('a tap answers its own question only; the other stays open, is listed to the bot, and takes its own answer later', async () => {
    const flat = await asked(FLAT, 'q1')
    const day = await asked(DAY, 'q2')
    expect(question(flat).status).toBe('open')

    const { message } = await tap(day, 'Sunday')
    expect(question(day)).toMatchObject({ status: 'answered', answer: { choice: 'Sunday' }, answerMessage: message.id })
    expect(question(flat)).toMatchObject({ status: 'open', answerMessage: null })
    const turn = await running()
    expect(turn.prepared.selection.instanceId).toBe(selection.instanceId)
    expect(turn.prepared.prompt).toContain(DAY.question)
    expect(turn.prepared.prompt).not.toContain('ask again')
    expect(packs.get(turn.activation.id)).toContain(`[${flat}] "${FLAT.question}" (Flat A · Flat B · Something else)`)
    expect(packs.get(turn.activation.id)).not.toContain(`[${day}]`)
    await finish(f, turn.payload, 'completed', { text: 'Sunday it is.' })

    const later = await tap(flat, 'Flat B')
    expect(question(flat)).toMatchObject({ status: 'answered', answer: { choice: 'Flat B' }, answerMessage: later.message.id })
  })

  it('an unrelated message leaves it open, and neither the owner’s turn nor a background one shows it again', async () => {
    const flat = await asked(FLAT, 'q1')
    const own = await chat('What is the weather?', 'w1')
    expect(question(flat).status).toBe('open')
    expect(own.prepared.prompt).not.toContain('ask again')
    expect((await tool('question_ask', own, { ...FLAT, choices: ['Flat B', 'Flat A'] })).error).toContain(`already_open: Your owner still has this question open from an earlier message (${flat})`)
    await finish(f, own.payload, 'completed', { text: 'Sunny.' })

    const notice = await background()
    expect(packs.get(notice.activation.id)).toContain(`[${flat}]`)
    expect((await tool('question_ask', notice, FLAT)).error).toContain(flat)
    await finish(f, notice.payload, 'completed', { text: 'The build is green.' })
    expect(cardsOf(FLAT.question)).toHaveLength(1)
    expect(question(flat).status).toBe('open')
  })
})

describe('whatever the provider', () => {
  beforeEach(() => open(PROVIDERS[0]!))

  it('two answers at once each close their own question; the same question answered twice is refused the second time', async () => {
    const flat = await asked(FLAT, 'q1')
    const day = await asked(DAY, 'q2')
    const results = await Promise.allSettled([tap(flat, 'Flat A'), tap(day, 'Saturday'), tap(flat, 'Flat B')])
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled', 'rejected'])
    expect((results[2] as PromiseRejectedResult).reason).toMatchObject({ code: 'question_answered' })
    expect([question(flat).answer?.choice, question(day).answer?.choice]).toEqual(['Flat A', 'Saturday'])
    expect(f.store.listActivations(botId).filter((row) => row.idempotencyKey.startsWith('answer:'))).toHaveLength(2)
  })

  it('a batch with one still open shows only the new one', async () => {
    const flat = await asked(FLAT, 'q1')
    const turn = await chat('And the day?', 'w1')
    const result = await tool('question_ask', turn, { questions: [FLAT, DAY] })
    const [kept, fresh] = result.questionIds as string[]
    expect(kept).toBe(flat)
    expect(result.note).toContain('Not shown again')
    await finish(f, turn.payload, 'completed', { text: 'Pick a day.' })
    expect(question(fresh!).messageId).not.toBe(question(flat).messageId)
    expect(cardsOf(FLAT.question)).toHaveLength(1)
    expect(question(flat).status).toBe('open')
  })

  it('two turns side by side that ask the same thing show it once', async () => {
    const own = await chat('Which flat?', 'w1')
    const notice = await background()
    const first = (await tool('question_ask', own, FLAT)).questionId as string
    const second = (await tool('question_ask', notice, FLAT)).questionId as string
    expect(second).not.toBe(first)
    await finish(f, own.payload, 'completed', { text: 'Tell me.' })
    await finish(f, notice.payload, 'completed', { text: 'The build is green.' })
    expect([question(first).status, question(second).status]).toEqual(['open', 'withdrawn'])
    expect(cardsOf(FLAT.question)).toHaveLength(1)
  })

  it.each([
    ['a tap', (id: string) => tap(id, 'Flat A'), 'answered'],
    ['Skip', (id: string) => f.bots.service.skipQuestion({ botId, questionId: id }), 'answered']
  ] as const)('one settled by %s while another turn still held the same question is not shown by that turn', async (_how, settle, status) => {
    const own = await chat('Which flat?', 'w1')
    const notice = await background()
    const first = (await tool('question_ask', own, FLAT)).questionId as string
    const second = (await tool('question_ask', notice, FLAT)).questionId as string
    await finish(f, own.payload, 'completed', { text: 'Tell me.' })
    f.clock.now += 1_000
    await settle(first)
    await finish(f, notice.payload, 'completed', { text: 'The build is green.' })
    expect([question(first).status, question(second).status]).toEqual([status, 'withdrawn'])
    expect(cardsOf(FLAT.question)).toHaveLength(1)
    // Asked anew once that is settled, it is a new question.
    f.clock.now += 1_000
    const again = await background('k2')
    const third = (await tool('question_ask', again, FLAT)).questionId as string
    await finish(f, again.payload, 'completed', { text: 'One more thing.' })
    expect(question(third)).toMatchObject({ status: 'open', messageId: expect.any(String) })
  })

  it.each([
    ['tap', (id: string) => tap(id, 'Sunday')],
    ['reply', (id: string) => f.bots.service.chatSend({ botId, text: 'Sunday', clientRequestId: 'r1', replyTo: question(id).messageId! })]
  ] as const)('a %s that answered one question is never recorded as the answer to another', async (_how, answer) => {
    const flat = await asked(FLAT, 'q1')
    const day = await asked(DAY, 'q2')
    await answer(day)
    expect((await tool('question_answer', await running(), { questionId: flat, answer: 'Sunday' })).error).toContain('answered another of your questions')
    expect(question(flat)).toMatchObject({ status: 'open', answerMessage: null })
    expect(question(day).status).toBe('answered')
  })

  it.each([
    ['a reply on another question, then a plain message', ['reply', 'What is the weather?'], 'Sunday', undefined],
    // Its words are in a plain message too, by chance: words never prove which message an answer came from.
    ['a reply on another question whose words a plain message has', ['reply', 'Is the shop open on Sunday?'], 'Sunday', undefined],
    // Left open, on the safe side: the owner can still tap it.
    ['a plain answer, then a reply on another question', ['Flat B', 'reply'], 'Flat B', undefined],
    ['a plain answer, then another plain message', ['Flat B', 'What is the weather?'], 'Flat B', 'Flat B'],
    ['a short plain answer, then a plain message with it inside a word', ['B', 'What about the weather?'], 'B', 'B']
  ] as const)('one turn that reads %s settles another question only when none was a reply on one', async (_name, sends, answer, credited) => {
    const flat = await asked(FLAT, 'q1')
    const day = await asked(DAY, 'q2')
    // Both join a turn that ends before it reads them: the next one reads them together.
    const busy = await chat('Compare the areas', 'w1')
    for (const [index, text] of sends.entries())
      await f.bots.service.chatSend({ botId, clientRequestId: `m${index}`, ...(text === 'reply' ? { text: 'Sunday', replyTo: question(day).messageId! } : { text }) })
    await finish(f, busy.payload, 'completed', { text: 'Hackney is nicer.' })
    const next = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const turn = await start(f, next.id, f.store.lastMainDispatch(next.id)!.n)
    for (const text of sends) expect(turn.prepared.prompt).toContain(text === 'reply' ? 'Sunday' : text)
    const result = await tool('question_answer', turn, { questionId: flat, answer })
    if (credited) expect(question(flat)).toMatchObject({ status: 'answered', answerMessage: chatOf(f, botId).find((message) => message.text === credited)!.id })
    else expect([question(flat).status, result.error]).toEqual(['open', expect.stringContaining('answered another of your questions')])
  })

  it('an answer the bot records is tied to the message it read, not to one that joined the turn unread', async () => {
    const flat = await asked(FLAT, 'q1')
    const own = await chat('Flat B', 'w1')
    await f.bots.service.chatSend({ botId, text: 'What is the weather?', clientRequestId: 'w2' })
    await tool('question_answer', own, { questionId: flat, answer: 'Flat B' })
    expect(question(flat).answerMessage).toBe(chatOf(f, botId).find((message) => message.text === 'Flat B')!.id)
  })

  it('the bot records the owner’s plain words on it: tied to their message, no work or turn starts, and the stale card is refused', async () => {
    const flat = await asked(FLAT, 'q1')
    const day = await asked(DAY, 'q2')
    const own = await chat('Go with the second flat', 'w1')
    const turns = f.store.listActivations(botId).length
    expect(await tool('question_answer', own, { questionId: flat, answer: 'the second flat' }, 'call-1')).toMatchObject({ ok: true, note: expect.stringContaining('closed with their answer') })
    // The same call again, its answer lost on the way: the first result, and nothing changes.
    expect(await tool('question_answer', own, { questionId: flat, answer: 'the second flat' }, 'call-1')).toMatchObject({ ok: true, replayed: true })
    const words = chatOf(f, botId).find((message) => message.text === 'Go with the second flat')!
    expect(question(flat)).toMatchObject({ status: 'answered', answer: { text: 'the second flat', by: 'chat' }, answerMessage: words.id })
    expect(question(day).status).toBe('open')
    expect(f.store.listActivations(botId)).toHaveLength(turns)
    await expect(tap(flat, 'Flat A')).rejects.toMatchObject({ code: 'question_answered' })
    expect((await tool('question_answer', own, { questionId: flat, answer: 'Flat A' })).error).toContain('already has their answer')
  })

  it('a later chat turn may take it back; a turn the owner did not start may not answer it, nor one outside input started take it back', async () => {
    const flat = await asked(FLAT, 'q1')
    const notice = await background()
    expect((await tool('question_answer', notice, { questionId: flat, answer: 'Flat A' })).error).toBeDefined()
    f.store.run("UPDATE bot_activations SET trigger_json = json_set(trigger_json, '$.webhookRooted', json('true')) WHERE id = ?", notice.activation.id)
    expect((await tool('question_withdraw', notice, { questionId: flat })).error).toContain('no question with that id')
    expect(question(flat).status).toBe('open')
    await finish(f, notice.payload, 'completed', { text: 'The build is green.' })

    const own = await chat('I already moved in somewhere', 'w1')
    expect(await tool('question_withdraw', own, { questionId: flat })).toMatchObject({ withdrawn: true })
    expect(question(flat).status).toBe('withdrawn')
    expect(f.bots.openQuestionLines(botId)).toBeUndefined()
    await expect(tap(flat, 'Flat A')).rejects.toMatchObject({ code: 'question_closed' })
  })

  it('its default outlives an unrelated message, waits while the owner’s turn may answer it, and is not used once it was answered', async () => {
    const withDefault = { ifNoAnswer: 'default', after: 30 }
    const flat = await asked({ ...FLAT, ...withDefault, default: 'Flat A' }, 'q1')
    const day = await asked({ ...DAY, ...withDefault, default: 'Sunday' }, 'q2')
    const own = await chat('Go with the second flat', 'w1')
    f.clock.now += 31 * 60_000
    await f.bots.deliverDueReminders()
    expect([question(flat).status, question(day).status]).toEqual(['open', 'open'])
    await tool('question_answer', own, { questionId: flat, answer: 'the second flat' })
    await finish(f, own.payload, 'completed', { text: 'Flat B it is.' })
    f.clock.now += 2 * 60_000
    await f.bots.deliverDueReminders()
    expect(question(flat)).toMatchObject({ status: 'answered', answer: { by: 'chat' } })
    expect(question(day)).toMatchObject({ status: 'defaulted', answer: { choice: 'Sunday', by: 'default' } })
  })

  it('it is still open, listed and answerable after a crash, though the owner wrote something else before it', async () => {
    const flat = await asked(FLAT, 'q1')
    const own = await chat('What is the weather?', 'w1')
    await finish(f, own.payload, 'completed', { text: 'Sunny.' })
    await f.restart({ crashed: true })
    readForReal()
    expect(question(flat).status).toBe('open')
    expect(f.bots.openQuestionLines(botId)).toContain(`[${flat}]`)
    await tap(flat, 'Flat B')
    expect(question(flat)).toMatchObject({ status: 'answered', answer: { choice: 'Flat B' } })
  })
})
