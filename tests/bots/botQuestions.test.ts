/**
 * A bot's questions in its chat (`question_ask`, issue #1123), over a real engine and a real `bots.db`: the question is
 * asked through the bot's own tool, shown at the end of the turn's reply in the same message (issue #3620, rule 2),
 * answered by a tap through the registered `bots.questions.answer` handler or by a reply in the owner's words, and left
 * open by any other message (botQuestionLifecycle.test.ts).
 *
 * What each case covers, by what can happen to a question:
 * - states: open, moved on (an older build's), answered, withdrawn (stopped turn, wall), redacted (Forget)
 * - actors: a tap, a typed reply, another message, a second tap (or another device), Stop, escalate before and after
 * - owner's words: a tapped label never counts as theirs (threads, models, and its turn says so); a typed answer does
 * - counts: none (issue #1363); up to four in one call, the same one again returns its id, and a repeat the owner has
 *   not written about since it was shown is refused (questions from work, repeats and withdrawing: botWorkQuestions*.test.ts)
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { botTools, USE_MODEL_REFUSED } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'
import type { BotModelOption } from '../../src/shared/bots/personal/methods'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { QUESTION_AFTER_ASK_TEXT, QUESTION_ASKED_TEXT } from '../../src/shared/bots/personal/questions'
import { BOT_ASK_DEFERRED_TEXT, botAskedText } from '../../src/mms/bots/activation/BotEngine'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from './botFixture'

const context = { connection: { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>() } } as unknown as HandlerContext
const OPUS: BotModelOption = { instanceId: 'claude', entry: 'Claude Code', model: 'claude-opus-4-6', label: 'Claude Opus 4.6', efforts: [], credential: 'subscription', names: ['claude-opus-4-6', 'claude opus 4.6', 'opus 4.6', 'opus'] }

let f: BotFixture
let domains: DomainHandlerRegistry
let botId: string

beforeEach(async () => {
  f = botFixture()
  domains = new DomainHandlerRegistry()
  registerPersonalBotMethods(domains, () => f.bots.service)
  botId = (await createBot(f, { reply: 'Hi, I find flats.' })).botId
})
afterEach(() => f.close())

const call = <T = unknown>(method: string, params: Record<string, unknown>): Promise<T> => domains.dispatch(context, method, params) as Promise<T>

/** The bot's own tools, wired to the engine as the profile wires them; `pickable` is what `use_model` may pick. */
const tools = new Map(botTools(() => ({ host: f.bots.tools, models: { pickable: async () => [OPUS] } })).map((tool) => [tool.name, tool]))
/** One of the bot's tools, called from a running turn as its runtime would. */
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

const FLATS = { question: 'Which flat should I book a viewing for?', choices: [{ label: 'Flat A', detail: '2 bed, Hackney, £1,900' }, 'Flat B'] }

/** The owner writes; the chat turn their message started, running. */
async function chatTurn(text: string, id: string, replyTo?: string) {
  const { message } = await f.bots.service.chatSend({ botId, text, clientRequestId: id, ...(replyTo ? { replyTo } : {}) })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  const { payload, prepared } = await start(f, activation.id)
  return { message, activation, payload, prepared }
}

/** A chat turn that asks `args` with `question_ask` and ends with `reply`; its question's bubble. */
async function asked(args: Record<string, unknown> = FLATS, reply = 'I found two.', id = 'q1') {
  const turn = await chatTurn('Find me a flat to view this week.', id)
  const answer = await tool('question_ask', turn.prepared, turn.payload.threadId, args)
  expect(answer.isError).toBeFalsy()
  expect(JSON.parse(answer.text)).toEqual({ asked: true, questionId: expect.stringMatching(/^q_/), note: QUESTION_ASKED_TEXT })
  await finish(f, turn.payload, 'completed', { text: reply })
  const bubble = chatOf(f, botId).find((message) => message.question && message.activationId === turn.activation.id)!
  return { turn, bubble }
}

/** A tap through the registered handler, as the app sends it. */
const tap = (questionId: string, choice: string, clientRequestId = `tap-${Math.random().toString(16).slice(2)}`) =>
  call<{ message: BotChatMessage; question?: BotChatMessage }>('bots.questions.answer', { botId, questionId, choice, clientRequestId })

describe('a question in the chat', () => {
  // The needs-you slot shows every open question, not only those of the page a window loaded (`bots.chat.list`'s `open`).
  it('the newest page brings every open question with it, however old; an older page brings none', async () => {
    const { bubble } = await asked()
    for (let n = 0; n < 60; n += 1)
      f.store.insertMessage({ id: `note-${n}`, botId, at: f.store.now(), author: 'bot', kind: 'notice', text: `Note ${n}`, chips: [], askId: null, error: null, activationId: null, attachments: null, clientRequestId: null } as never)
    const page = f.bots.service.chatList(botId)
    expect(page.messages.map((message) => message.id)).not.toContain(bubble.id)
    expect(page.open?.map((message) => [message.id, message.question?.status])).toEqual([[bubble.id, 'open']])
    expect(f.bots.service.chatList(botId, { beforeSeq: page.messages[0]!.seq }).open).toBeUndefined()
    await tap(bubble.question!.questionId, 'Flat A')
    expect(f.bots.service.chatList(botId).open).toEqual([])
  })

  it('a turn that asks posts one message: its reply, its questions at the end, and each one\'s answers; a reply in words answers what a tap left open', async () => {
    const turn = await chatTurn('Find me a flat to view this week.', 'one')
    const asks = JSON.parse((await tool('question_ask', turn.prepared, turn.payload.threadId, { questions: [FLATS, { question: 'Which day suits you?', choices: ['Saturday', 'Sunday'] }] })).text) as { questionIds: string[] }
    expect(asks.questionIds).toHaveLength(2)
    await finish(f, turn.payload, 'completed', { text: 'I found two.' })
    const posted = chatOf(f, botId).filter((message) => message.author === 'bot' && message.activationId === turn.activation.id)
    expect(posted).toHaveLength(1)
    const bubble = posted[0]!
    expect(bubble.text.slice(0, bubble.plainFrom)).toBe('I found two.\n\n1. Which flat should I book a viewing for?\n2. Which day suits you?')
    expect(bubble.questions?.map((question) => [question.questionId, question.choices.map((choice) => choice.label)])).toEqual([[asks.questionIds[0], ['Flat A', 'Flat B']], [asks.questionIds[1], ['Saturday', 'Sunday']]])
    // A tap answers its own question; the owner's words on the bubble then answer the one still open, as theirs.
    await tap(asks.questionIds[0]!, 'Flat A')
    await finish(f, (await start(f, f.store.laneActivations(botId, 'chat', ['running'])[0]!.id)).payload, 'completed', { text: 'Booking Flat A.' })
    const typed = await chatTurn('Sunday afternoon', 'typed', bubble.id)
    expect(f.store.question(asks.questionIds[1]!)).toMatchObject({ status: 'answered', answerMessage: typed.message.id })
    expect(typed.prepared.prompt).toContain('Which day suits you?')
  })

  it('a call with more questions than fit asks none, and says how many fit', async () => {
    const turn = await chatTurn('Plan my week.', 'many')
    const four = [FLATS, ...['Which day?', 'Which area?', 'Which budget?'].map((question) => ({ question, choices: ['A', 'B'] }))]
    expect((await tool('question_ask', turn.prepared, turn.payload.threadId, { questions: four })).text).toContain('Ask at most 3 questions at once.')
    const asked = JSON.parse((await tool('question_ask', turn.prepared, turn.payload.threadId, { questions: four.slice(0, 3) })).text) as { questionIds: string[] }
    expect(asked.questionIds).toHaveLength(3)
  })

  it('a tapped answer is not the owner’s own words: its turn may use threads but cannot switch models; a typed one can', async () => {
    const { bubble } = await asked({ question: 'Which model should I use?', choices: ['Opus 4.6', 'Something cheaper'] })
    await tap(bubble.question!.questionId, 'Opus 4.6')
    const tapped = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const tappedTurn = await start(f, tapped.id)
    expect(f.bots.ownerWords(botId, tapped.id)).toBe('')
    expect(tappedTurn.prepared.authority.threadsReadOnly).toBeUndefined()
    const refused = JSON.parse((await tool('use_model', tappedTurn.prepared, tappedTurn.payload.threadId, { model: 'Opus 4.6', scope: 'now' })).text)
    expect(refused).toEqual({ ok: false, reason: USE_MODEL_REFUSED })
    await finish(f, tappedTurn.payload, 'completed', { text: 'OK.' })
    // The same words typed by the owner are theirs: the danger is real, and only the tap is held back.
    const typed = await chatTurn('Use Opus 4.6 for this', 'typed')
    expect(typed.prepared.authority.threadsReadOnly).toBeUndefined()
    expect(JSON.parse((await tool('use_model', typed.prepared, typed.payload.threadId, { model: 'Opus 4.6', scope: 'now' })).text)).toMatchObject({ ok: true })
  })

  it('the owner writing something else leaves it open, also while the chat waits at an ask; a later tap answers it and leaves the ask open', async () => {
    const { bubble } = await asked()
    const questionId = bubble.question!.questionId
    const other = await chatTurn('Look up the Hackney office for me', 'b1')
    other.prepared.authority.escalate!({ permission: { tool: 'browser' }, reason: 'To look it up.' })
    await finish(f, other.payload, 'completed', { text: 'I need the browser for that.' })
    expect(f.store.activation(other.activation.id)?.status).toBe('waiting_grant')
    expect(chatOf(f, botId).find((row) => row.id === bubble.id)?.question?.status).toBe('open')
    const { message, question } = await tap(questionId, 'Flat A')
    expect(question?.question?.status).toBe('answered')
    expect(f.store.question(questionId)).toMatchObject({ answer: { choice: 'Flat A', tapped: true }, answerMessage: message.id })
    expect(chatOf(f, botId).find((row) => row.ask)?.ask?.status).toBe('open')
    expect(f.store.activation(other.activation.id)?.status).toBe('waiting_grant')
  })

  it('one an older build closed when the owner wrote stays closed: a tap or Skip on its stale card is refused and nothing queues', async () => {
    const { bubble } = await asked()
    const questionId = bubble.question!.questionId
    f.store.run("UPDATE bot_questions SET status = 'moved_on' WHERE id = ?", questionId)
    const turns = f.store.listActivations(botId).length
    await expect(tap(questionId, 'Flat A')).rejects.toMatchObject({ code: 'question_closed' })
    await expect(call('bots.questions.skip', { botId, questionId })).rejects.toMatchObject({ code: 'question_closed' })
    expect(f.store.listActivations(botId)).toHaveLength(turns)
  })

  it('Skip closes it with no answer: no message, no turn, and its bubble says it was skipped', async () => {
    const { bubble } = await asked()
    const questionId = bubble.question!.questionId
    const rows = chatOf(f, botId).length
    const { question } = await call<{ question?: BotChatMessage }>('bots.questions.skip', { botId, questionId })
    expect(question?.question).toMatchObject({ status: 'answered', skipped: true })
    expect(chatOf(f, botId)).toHaveLength(rows)
    expect(f.store.laneActivations(botId, 'chat', ['queued', 'running'])).toEqual([])
    await expect(tap(questionId, 'Flat A')).rejects.toMatchObject({ code: 'question_answered' })
  })
})

describe('a reply that asks several questions', () => {
  const DAY = { question: 'Which day suits you?', choices: ['Saturday', 'Sunday'] }
  const BUDGET = { question: 'How much may it cost?', choices: ['£1,900', '£2,100'] }
  /** A reply that asks all three; its bubble, their ids, and the bubble as each change shows it in every window. */
  async function three() {
    const turn = await chatTurn('Find me a flat to view this week.', 'three')
    const { questionIds: ids } = JSON.parse((await tool('question_ask', turn.prepared, turn.payload.threadId, { questions: [FLATS, DAY, BUDGET] })).text) as { questionIds: string[] }
    await finish(f, turn.payload, 'completed', { text: 'I found two.' })
    const bubble = chatOf(f, botId).find((message) => message.author === 'bot' && message.activationId === turn.activation.id)!
    const shown: BotChatMessage[] = []
    f.bots.events.on('message', ({ message }: { message: BotChatMessage }) => { if (message.id === bubble.id) shown.push(message) })
    return { bubble, ids, statuses: () => shown.at(-1)?.questions?.map((question) => question.status) }
  }

  it('words typed on one question answer that one, as the owner’s own, and leave the others open', async () => {
    const { ids, statuses } = await three()
    const type = (text: string) => call<{ message: BotChatMessage }>('bots.questions.answer', { botId, questionId: ids[1]!, text, clientRequestId: `typed-${Math.random().toString(16).slice(2)}` })
    await expect(type('  ')).rejects.toMatchObject({ code: 'invalid_params' })
    const { message } = await type('Sunday afternoon')
    expect(f.store.question(ids[1]!)).toMatchObject({ status: 'answered', answer: { text: 'Sunday afternoon' }, answerMessage: message.id })
    expect(statuses()).toEqual(['open', 'answered', 'open'])
    const { activationId } = f.store.message(message.id)!
    const turn = await start(f, activationId!)
    expect(turn.prepared.prompt).toContain(`(Answering your question: "${DAY.question}")\n\nSunday afternoon`)
    expect(turn.prepared.prompt).not.toContain(BUDGET.question)
    expect(f.bots.ownerWords(botId, activationId!)).toBe('Sunday afternoon')
    // Answered meanwhile (another device): refused, and nothing is written.
    const rows = chatOf(f, botId).length
    await expect(type('Saturday')).rejects.toMatchObject({ code: 'question_answered' })
    expect(chatOf(f, botId)).toHaveLength(rows)
  })

  it('one reply to the message answers every question still open there: none is skipped, and the bot is told which they are and reads the reply as written', async () => {
    const { bubble, ids, statuses } = await three()
    await tap(ids[0]!, 'Flat A')
    await finish(f, (await start(f, f.store.laneActivations(botId, 'chat', ['running'])[0]!.id)).payload, 'completed', { text: 'Booking Flat A.' })
    const words = '2. any day but Sunday\n3. you pick'
    const reply = await chatTurn(words, 'all', bubble.id)
    expect(statuses()).toEqual(['answered', 'answered', 'answered'])
    for (const id of ids.slice(1)) expect(f.store.question(id)).toMatchObject({ status: 'answered', answer: { text: words, by: 'owner' }, answerMessage: reply.message.id })
    expect(f.bots.service.chatList(botId).open).toEqual([])
    expect(JSON.stringify(f.bots.service.chatList(botId).messages)).not.toContain('"skipped"')
    expect(reply.prepared.prompt).toContain(`2. "${DAY.question}"\n3. "${BUDGET.question}")\n\n${words}`)
    expect(reply.prepared.prompt).not.toContain(FLATS.question)
    // What the reply left without a real answer is the bot's to ask again.
    const again = JSON.parse((await tool('question_ask', reply.prepared, reply.payload.threadId, BUDGET)).text) as { asked: boolean; questionId: string }
    expect(again.asked).toBe(true)
    expect(ids).not.toContain(again.questionId)
  })
})

describe('what a question never does', () => {
  it('question_ask after escalate in the same turn is refused: a tap at the wall would only wait behind it', async () => {
    const turn = await chatTurn('Book the viewing for me', 'w1')
    expect(turn.prepared.authority.escalate!({ permission: { tool: 'browser' }, reason: 'To book it on the site.' })).toBe(botAskedText('use the browser', BOT_ASK_DEFERRED_TEXT))
    expect(await tool('question_ask', turn.prepared, turn.payload.threadId, FLATS)).toEqual({ text: QUESTION_AFTER_ASK_TEXT, isError: true })
    await finish(f, turn.payload, 'completed', { text: 'I need the browser.' })
    expect(chatOf(f, botId).some((message) => message.question)).toBe(false)
  })
})

describe('forgetting, deleting and exporting', () => {
  /** A real journal over the same `bots.db` (the fixture's is a stand-in), with one chat row in it. */
  const journaled = (memory: BotMemoryStore, message: BotChatMessage, kind: 'owner_msg' | 'bot_msg') => {
    f.store.db.transaction(() => memory.appendInTx(f.store.db, { botId, kind, lane: 'chat', sourceKey: `bm:${message.id}`, who: kind === 'owner_msg' ? 'owner' : 'bot', text: message.text }))
    return `j${f.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${message.id}`)!.seq as number}`
  }

  it('forgetting the bubble removes the question and its answers and withdraws it; forgetting a typed answer removes the answer', async () => {
    const memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })
    const { bubble } = await asked()
    expect(memory.forget(botId, { refs: [journaled(memory, bubble, 'bot_msg')], by: 'owner_ui' })).not.toHaveProperty('error')
    const forgotten = f.store.question(bubble.question!.questionId)!
    expect(forgotten.status).toBe('withdrawn')
    expect(JSON.stringify(forgotten.spec)).not.toMatch(/Flat|flat/)
    expect(chatOf(f, botId).find((message) => message.id === bubble.id)?.text).not.toMatch(/Flat/)

    f.clock.now += 60_000
    const second = await asked({ question: 'Shall I add the Hackney one to your list?', yesNo: true }, 'Found it.', 'q2')
    const answer = await chatTurn('Yes, and note the 4th floor walk-up', 'a2', second.bubble.id)
    await finish(f, answer.payload, 'completed', { text: 'Added.' })
    memory.forget(botId, { refs: [journaled(memory, answer.message, 'owner_msg')], by: 'owner_ui' })
    const kept = f.store.question(second.bubble.question!.questionId)!
    expect(JSON.stringify(kept.answer)).not.toContain('walk-up')
    expect(chatOf(f, botId).find((message) => message.id === second.bubble.id)?.question).toMatchObject({ status: 'answered' })
    expect(chatOf(f, botId).find((message) => message.id === second.bubble.id)?.question?.answer).toBeUndefined()
  })
})
