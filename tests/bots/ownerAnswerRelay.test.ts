/**
 * Owner answers a bot relays (docs/plans/owner-answer-relay.md), bots.db's side, over a real engine and a real `bots.db`.
 * The thread's side is faked at the host (`ownerRelayQuestion`, `forgetOwnerRelays`); tests/run/ownerAnswerRelay.test.ts
 * covers it over a real orchestrator.
 *
 * Inputs, by the rules of the design:
 * - showing: a thread's question (its words and options, never the bot's); one the host refuses; extra arguments
 * - binding: a typed reply to the bubble (exact saved words), a tap (the option of that label), no answer yet, a question
 *   the bot wrote itself, the answer read from another turn, a forgotten answer
 * - consumption: reserved once under any key; delivered or closed; the state of each
 * - Forget: reaches each delivered row once; a row the thread side could not reach is tried again later
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'
import { relayAnsweringLine } from '../../src/mms/bots/chat/BotChatService'
import { threadQuestionSpec } from '../../src/shared/bots/personal/questions'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

const context = { connection: { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>() } } as unknown as HandlerContext
const OWNER_TEXT = '  Use the\n\n  staging\tdb,   not prod.  \n'
const THREAD_QUESTION = {
  threadId: 'job-1',
  title: 'Fix login',
  requestId: 'req-1',
  questionId: 'db',
  prompt: 'Which database?',
  options: [{ id: 'pg', label: 'Postgres' }, { id: 'sqlite', label: 'SQLite' }]
}

let f: BotFixture
let domains: DomainHandlerRegistry
let memory: BotMemoryStore
let botId: string
let forgetRows: ReturnType<typeof vi.fn>

beforeEach(async () => {
  f = botFixture()
  domains = new DomainHandlerRegistry()
  registerPersonalBotMethods(domains, () => f.bots.service)
  memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })
  botId = (await createBot(f, { reply: 'Hi.' })).botId
  // The thread's side: one question a thread this bot started waits on; and Forget reaching its rows.
  f.host.ownerRelayQuestion = (_botId, requestId) => (requestId === THREAD_QUESTION.requestId ? THREAD_QUESTION : { refused: 'Only a question of a thread you started.' })
  forgetRows = vi.fn((rows: Array<{ threadId: string; rowId: string }>) => rows)
  f.host.forgetOwnerRelays = forgetRows as never
})
afterEach(() => f.close())

const tools = new Map(botTools(() => ({ host: f.bots.tools })).map((tool) => [tool.name, tool]))
async function tool(name: string, prepared: PreparedBotTurn, threadId: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  const ctx = {
    caller: { threadId, runId: 'r', provider: 'pi', accessLevel: 'lineage' },
    turn: { threadId, bot: prepared.authority },
    toolCallId: `call-${Math.random()}`,
    signal: new AbortController().signal,
    transport: 'mcp'
  } as unknown as ToolCallContext
  return (tools.get(name) as MousseTool).handler(args, ctx)
}

async function chatTurn(text: string, id: string, replyTo?: string) {
  const { message } = await f.bots.service.chatSend({ botId, text, clientRequestId: id, ...(replyTo ? { replyTo } : {}) })
  const activation = f.store.laneActivations(botId, 'chat', ['running', 'queued']).at(-1)!
  const { payload, prepared } = await start(f, activation.id)
  return { message, activation, payload, prepared }
}

/** A chat turn that shows the owner the thread's question; its bubble and the question's id. */
async function shown(key = 'show') {
  const turn = await chatTurn('What does the login thread need?', key)
  const result = await tool('question_ask', turn.prepared, turn.payload.threadId, { threadRequest: THREAD_QUESTION.requestId })
  expect(result.isError).toBeFalsy()
  const questionId = (JSON.parse(result.text) as { questionId: string }).questionId
  await finish(f, turn.payload, 'completed', { text: 'The login thread asks you this.' })
  const bubble = chatOf(f, botId).find((message) => message.question?.questionId === questionId)!
  return { questionId, bubble }
}

const tap = (questionId: string, choice: string) =>
  domains.dispatch(context, 'bots.questions.answer', { botId, questionId, choice, clientRequestId: `tap-${choice}` }) as Promise<{ message: BotChatMessage }>

describe('a thread question shown in the bot chat', () => {
  it('shows the thread\'s own words and options, names the thread, and nothing follows it up', async () => {
    const { questionId, bubble } = await shown()
    expect(bubble.text.slice(0, bubble.plainFrom)).toBe('Which database?')
    expect(bubble.question).toMatchObject({ choices: [{ label: 'Postgres' }, { label: 'SQLite' }], other: true, status: 'open', thread: { threadId: 'job-1', title: 'Fix login' } })
    expect(f.store.question(questionId)).toMatchObject({ follow: null, spec: { relay: { requestId: 'req-1', questionId: 'db' } } })
  })

  it('two threads asking the same words are two questions, each bound to its own request', async () => {
    const other = { ...THREAD_QUESTION, threadId: 'job-2', title: 'Fix signup', requestId: 'req-2' }
    f.host.ownerRelayQuestion = (_botId, requestId) => (requestId === 'req-1' ? THREAD_QUESTION : requestId === 'req-2' ? other : { refused: 'no' })
    const turn = await chatTurn('What do the threads need?', 'two')
    const first = JSON.parse((await tool('question_ask', turn.prepared, turn.payload.threadId, { threadRequest: 'req-1' })).text) as { questionId: string }
    const second = JSON.parse((await tool('question_ask', turn.prepared, turn.payload.threadId, { threadRequest: 'req-2' })).text) as { questionId: string }
    expect(second.questionId).not.toBe(first.questionId)
    expect([f.bots.ownerReplies.targetOf(botId, first.questionId), f.bots.ownerReplies.targetOf(botId, second.questionId)])
      .toEqual([{ threadId: 'job-1', requestId: 'req-1' }, { threadId: 'job-2', requestId: 'req-2' }])
  })

  it('lists the thread\'s options in the question when they can\'t be buttons', () => {
    const options = ['One', 'Two', 'Three', 'Four', 'Five', 'Six'].map((label) => ({ id: label.toLowerCase(), label }))
    const many = threadQuestionSpec({ ...THREAD_QUESTION, options })
    expect(many).toMatchObject({ question: 'Which database?\n\nOptions:\n- One\n- Two\n- Three\n- Four\n- Five\n- Six', choices: [], other: true })
    const long = threadQuestionSpec({ ...THREAD_QUESTION, options: [{ id: 'a', label: 'A'.repeat(41) }, { id: 'b', label: 'B' }] })
    expect(long.question).toContain(`- ${'A'.repeat(41)}\n- B`)
    expect(threadQuestionSpec(THREAD_QUESTION)).toMatchObject({ question: 'Which database?', choices: [{ label: 'Postgres' }, { label: 'SQLite' }] })
    // Labels that differ only in their spacing or line breaks are listed exactly, so they never read the same.
    const spaced = threadQuestionSpec({ ...THREAD_QUESTION, options: [{ id: 'a', label: 'run  tests' }, { id: 'b', label: 'run tests' }, { id: 'c', label: 'run\ntests' }, { id: 'd', label: 'x'.repeat(41) }] })
    expect(spaced.question).toBe(`Which database?\n\nOptions:\n\`\`\`\n1. "run  tests"\n2. "run tests"\n3. "run\\ntests"\n4. "${'x'.repeat(41)}"\n\`\`\``)
  })

  it('is refused when the host refuses it, or when the bot adds words of its own', async () => {
    const turn = await chatTurn('Show me', 'r1')
    expect(await tool('question_ask', turn.prepared, turn.payload.threadId, { threadRequest: 'req-other' })).toMatchObject({ isError: true, text: expect.stringContaining('Only a question of a thread you started') })
    expect(await tool('question_ask', turn.prepared, turn.payload.threadId, { threadRequest: 'req-1', question: 'Postgres, right?' })).toMatchObject({ isError: true })
    expect(f.store.activationQuestions(turn.activation.id)).toEqual([])
  })
})

describe('the owner\'s answer as a binding', () => {
  it('a reply to the bubble binds the exact saved words of this turn, and the turn is told how to pass it on', async () => {
    const { questionId, bubble } = await shown()
    const answer = await chatTurn(OWNER_TEXT, 'a1', bubble.id)
    expect(answer.prepared.prompt).toContain(relayAnsweringLine('Which database?', 'Fix login', questionId))
    const saved = f.store.message(answer.message.id)!.text
    expect(f.bots.ownerReplies.resolve(botId, answer.activation.id, questionId)).toEqual({
      target: { threadId: 'job-1', requestId: 'req-1', questionId: 'db' },
      answer: { kind: 'typed', text: saved },
      messageId: answer.message.id,
      botName: expect.any(String)
    })
    // The saved row is what the owner sees: the composer and the service trim its ends; inside, every space stays.
    expect(saved).toBe(OWNER_TEXT.trim())
    // Only the turn that received it passes it on.
    expect(f.bots.ownerReplies.resolve(botId, 'another-activation', questionId)).toMatchObject({ refused: expect.stringContaining('the turn their answer started') })
  })

  it('a reply that joined a running turn binds nothing until that turn has read it', async () => {
    const { questionId, bubble } = await shown()
    const running = await chatTurn('Hi again', 'h1')
    const { message } = await f.bots.service.chatSend({ botId, text: 'Postgres', clientRequestId: 'joined', replyTo: bubble.id })
    expect(f.store.message(message.id)!.activationId).toBe(running.activation.id)
    expect(f.store.question(questionId)).toMatchObject({ status: 'answered', answerMessage: message.id })
    expect(f.bots.ownerReplies.resolve(botId, running.activation.id, questionId)).toMatchObject({ refused: expect.stringContaining('have not read it yet') })
  })

  it('a tap binds the option of that label, never the label as words', async () => {
    const { questionId } = await shown()
    const { message } = await tap(questionId, 'SQLite')
    await flush()
    expect(f.bots.ownerReplies.resolve(botId, f.store.message(message.id)!.activationId!, questionId)).toMatchObject({ answer: { kind: 'option', optionId: 'sqlite', label: 'SQLite' }, messageId: message.id })
  })

  it('binds nothing before the owner answers, nor for a question the bot wrote itself', async () => {
    const { questionId } = await shown()
    expect(f.bots.ownerReplies.resolve(botId, 'any', questionId)).toMatchObject({ refused: expect.stringContaining('has not answered') })
    const turn = await chatTurn('Pick a flat', 'own')
    const own = JSON.parse((await tool('question_ask', turn.prepared, turn.payload.threadId, { question: 'Which flat?', choices: ['A', 'B'] })).text) as { questionId: string }
    expect(f.bots.ownerReplies.resolve(botId, turn.activation.id, own.questionId)).toMatchObject({ refused: expect.stringContaining('no question of yours') })
    expect(f.bots.ownerReplies.targetOf(botId, own.questionId)).toBeUndefined()
    expect(f.bots.ownerReplies.targetOf(botId, questionId)).toEqual({ threadId: 'job-1', requestId: 'req-1' })
  })

  it('is reserved once under any key, then delivered or closed', async () => {
    const { questionId } = await shown()
    const replies = f.bots.ownerReplies
    expect(replies.stateOf(botId, questionId)).toBeUndefined()
    expect(replies.reserve(botId, questionId, 'k1', { threadId: 'job-1', requestId: 'req-1', rowId: 'row-1' })).toEqual({ fresh: true })
    expect(replies.reserve(botId, questionId, 'k2', { threadId: 'job-1', requestId: 'req-1', rowId: 'row-1' })).toEqual({ fresh: false, was: { state: 'reserved', key: 'k1' } })
    replies.record(botId, questionId, { delivered: { threadId: 'job-1', rowId: 'row-1' } })
    expect(replies.stateOf(botId, questionId)).toEqual({ state: 'delivered', key: 'k1', threadId: 'job-1', rowId: 'row-1' })
    // A second outcome never rewrites the first.
    replies.record(botId, questionId, { closed: 'unknown' })
    expect(replies.stateOf(botId, questionId)).toMatchObject({ state: 'delivered' })
  })
})

describe('a shown thread question that no longer waits', () => {
  it('closes when its thread no longer waits on it, unless the owner already answered it', async () => {
    const open = await shown()
    f.bots.threadQuestionClosed('req-other')
    expect(f.store.question(open.questionId)!.status).toBe('open')
    f.bots.threadQuestionClosed(THREAD_QUESTION.requestId)
    expect(f.store.question(open.questionId)!.status).toBe('withdrawn')
    expect(chatOf(f, botId).find((message) => message.id === open.bubble.id)!.question).toMatchObject({ status: 'withdrawn' })

    const answered = await shown('show-2')
    const reply = await chatTurn('Postgres', 'a2', answered.bubble.id)
    await finish(f, reply.payload, 'completed', { text: 'Passing it on.' })
    f.bots.threadQuestionClosed(THREAD_QUESTION.requestId)
    expect(f.store.question(answered.questionId)!.status).toBe('answered')
  })

  it('closes at startup when its thread no longer waits on it (a waiting question never outlives a restart)', async () => {
    const { questionId } = await shown()
    f.host.ownerRelayQuestion = () => ({ refused: 'gone' })
    await f.restart()
    expect(f.store.question(questionId)!.status).toBe('withdrawn')
  })
})

describe('Forget', () => {
  it('reaches each thread row a forgotten answer was delivered to, once, and the binding fails closed after', async () => {
    const { questionId, bubble } = await shown()
    const answer = await chatTurn(OWNER_TEXT, 'a1', bubble.id)
    const replies = f.bots.ownerReplies
    replies.reserve(botId, questionId, 'k1', { threadId: 'job-1', requestId: 'req-1', rowId: 'row-1' })
    replies.record(botId, questionId, { delivered: { threadId: 'job-1', rowId: 'row-1' } })
    f.bots.forgetRelayedAnswers()
    expect(forgetRows).not.toHaveBeenCalled()

    // The owner forgets their answer, as the chat's Forget does: its journal row is redacted.
    f.store.db.transaction(() => memory.appendInTx(f.store.db, { botId, kind: 'owner_msg', lane: 'chat', sourceKey: `bm:${answer.message.id}`, who: 'owner', text: answer.message.text, activationId: answer.activation.id }))
    const ref = `j${f.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${answer.message.id}`)!.seq as number}`
    memory.forget(botId, { refs: [ref], by: 'owner_ui' })
    f.bots.afterForget()
    expect(forgetRows).toHaveBeenCalledTimes(1)
    expect(forgetRows).toHaveBeenLastCalledWith([{ threadId: 'job-1', rowId: 'row-1' }])
    f.bots.afterForget()
    expect(forgetRows).toHaveBeenCalledTimes(1)
    expect(replies.resolve(botId, answer.activation.id, questionId)).toMatchObject({ refused: expect.stringContaining('forget') })
  })

  it('forgetting all a bot relayed takes every delivered answer out of the threads and closes every binding not used yet; a memory wipe keeps where each stands', async () => {
    const delivered = await shown()
    await finish(f, (await chatTurn('Postgres', 'a1', delivered.bubble.id)).payload, 'completed', { text: 'Done.' })
    const unused = await shown('show-2')
    await finish(f, (await chatTurn('SQLite', 'a2', unused.bubble.id)).payload, 'completed', { text: 'Done.' })
    const replies = f.bots.ownerReplies
    replies.reserve(botId, delivered.questionId, 'k1', { threadId: 'job-1', requestId: 'req-1', rowId: 'row-1' })
    replies.record(botId, delivered.questionId, { delivered: { threadId: 'job-1', rowId: 'row-1' } })
    // The thread side can't be reached: a purge is refused (its sweep tries again), and nothing is lost.
    forgetRows.mockImplementationOnce(() => [])
    expect(f.bots.forgetAllRelayedAnswers(botId)).toBe(false)
    expect(f.bots.forgetAllRelayedAnswers(botId)).toBe(true)
    expect(forgetRows).toHaveBeenLastCalledWith([{ threadId: 'job-1', rowId: 'row-1' }])
    expect(replies.stateOf(botId, unused.questionId)).toMatchObject({ state: 'closed' })
    // A wipe of the bot's memory keeps where each binding stands (no words), so none is used again.
    memory.wipe(botId, true)
    memory.wipe(botId, false)
    expect(replies.stateOf(botId, delivered.questionId)).toMatchObject({ state: 'delivered' })
    expect(replies.stateOf(botId, unused.questionId)).toMatchObject({ state: 'closed' })
  })

  it('reaches the row a binding named when Mousse stopped between writing it and recording the delivery', async () => {
    const { questionId, bubble } = await shown()
    const answer = await chatTurn('Postgres', 'a1', bubble.id)
    // Reserved, its row written, never recorded: as a crash leaves it.
    f.bots.ownerReplies.reserve(botId, questionId, 'k1', { threadId: 'job-1', requestId: 'req-1', rowId: 'row-crash' })
    expect(f.bots.ownerReplies.stateOf(botId, questionId)).toEqual({ state: 'reserved', key: 'k1' })
    f.store.db.transaction(() => memory.appendInTx(f.store.db, { botId, kind: 'owner_msg', lane: 'chat', sourceKey: `bm:${answer.message.id}`, who: 'owner', text: answer.message.text, activationId: answer.activation.id }))
    memory.forget(botId, { refs: [`j${f.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${answer.message.id}`)!.seq as number}`], by: 'owner_ui' })
    f.bots.afterForget()
    expect(forgetRows).toHaveBeenLastCalledWith([{ threadId: 'job-1', rowId: 'row-crash' }])
    // And a reset or wipe reaches it too.
    await finish(f, answer.payload, 'completed', { text: 'Done.' })
    const other = await shown('show-2')
    await finish(f, (await chatTurn('SQLite', 'a2', other.bubble.id)).payload, 'completed', { text: 'Done.' })
    f.bots.ownerReplies.reserve(botId, other.questionId, 'k2', { threadId: 'job-1', requestId: 'req-1', rowId: 'row-crash-2' })
    expect(f.bots.forgetAllRelayedAnswers(botId)).toBe(true)
    expect(forgetRows).toHaveBeenLastCalledWith([{ threadId: 'job-1', rowId: 'row-crash-2' }])
  })

  it('tries again later a row the thread side could not reach', async () => {
    const { questionId, bubble } = await shown()
    const answer = await chatTurn('Postgres', 'a1', bubble.id)
    f.bots.ownerReplies.reserve(botId, questionId, 'k1', { threadId: 'job-1', requestId: 'req-1', rowId: 'row-1' })
    f.bots.ownerReplies.record(botId, questionId, { delivered: { threadId: 'job-1', rowId: 'row-1' } })
    f.store.db.transaction(() => memory.appendInTx(f.store.db, { botId, kind: 'owner_msg', lane: 'chat', sourceKey: `bm:${answer.message.id}`, who: 'owner', text: answer.message.text, activationId: answer.activation.id }))
    memory.forget(botId, { refs: [`j${f.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${answer.message.id}`)!.seq as number}`], by: 'owner_ui' })
    forgetRows.mockImplementationOnce(() => [])
    f.bots.afterForget()
    f.bots.afterForget()
    expect(forgetRows).toHaveBeenCalledTimes(2)
    f.bots.afterForget()
    expect(forgetRows).toHaveBeenCalledTimes(2)
  })
})
