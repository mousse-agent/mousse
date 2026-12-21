/**
 * Follow-ups when the owner doesn't answer a bot's question (issue #1123, PR 3), over a real engine and a real `bots.db`
 * on a fake clock: the bot may name a default when it asks (`ifNoAnswer`), and the reminders' timer (`armDue`,
 * `deliverDueReminders`, the startup pass) carries it out from `next_at`, so it survives a restart. Nothing ever reminds
 * the owner: the question waits in the chat's needs-you slot until they answer or skip it.
 *
 * What each case covers:
 * - no default: nothing is posted, however long it waits
 * - Skip: with a default, the bot goes with it at once and hears the owner skipped it
 * - a default: work carries on with "…so go with "A"…" (no owner row, same grant); a chat question queues a turn that is
 *   not the owner's (threads read-only, no owner's words)
 * - races: the owner writes in the chat first (no chat follow-up after it); a default that falls due while a chat turn
 *   the owner's message started runs waits for it, and that turn's `question_answer` wins
 * - questions that never follow up: answered, stopped (withdrawn), bubble forgotten, answer forgotten before it was read
 * - restarts: an overdue default is applied once and says how late it is
 * - a late answer: a note to work that still runs, the answer itself while the default is unread, a chat turn after the
 *   work ended
 * - Forget: the default's line goes from the work's prompt and from the chat turn it queued
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_JOURNAL_ERROR } from '../../src/mms/bots/activation/BotEngine'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { clockTime } from '../../src/mms/bots/chat/projection'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'
import { defaultWorkLine, lateAnsweringLine } from '../../src/shared/bots/personal/questions'
import { botFixture, chatOf, createBot, finish, flush, payloadOf, start, type BotFixture } from './botFixture'

const context = { connection: { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>() } } as unknown as HandlerContext
const MIN = 60_000
const HOUR = 60 * MIN

let f: BotFixture
let domains: DomainHandlerRegistry
let botId: string

beforeEach(async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  domains = new DomainHandlerRegistry()
  registerPersonalBotMethods(domains, () => f.bots.service)
  botId = (await createBot(f, { name: 'Pip', reply: 'Hi, I find flats.' })).botId
})
afterEach(() => f.close())

const call = <T = unknown>(method: string, params: Record<string, unknown>): Promise<T> => domains.dispatch(context, method, params) as Promise<T>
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

const FLATS = { question: 'Which flat should I book a viewing for?', choices: ['Flat A', 'Flat B'] }
/** A minor choice the bot may settle itself after half an hour. */
const DEFAULT_A = { ...FLATS, ifNoAnswer: 'default', default: 'Flat A', after: 30 }

/** The owner writes; the chat turn their message started, running. */
async function chat(text: string, id: string, replyTo?: string) {
  const { message } = await f.bots.service.chatSend({ botId, text, clientRequestId: id, ...(replyTo ? { replyTo } : {}) })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { message, activation, ...(await start(f, activation.id)) }
}

/** Work the chat hands off, which asks `args` and ends its turn, as its model would once every call is refused. */
async function workAsks(args: Record<string, unknown>, title = 'Flat hunt', key = 'w1') {
  const turn = await chat(`Please do: ${title}`, `m-${key}`)
  const { workId } = await f.bots.tools.work.start(botId, turn.activation.id, { title, brief: `${title}: find two and book a viewing.`, key })
  await finish(f, turn.payload, 'completed', { text: 'On it.' })
  const work = await start(f, workId)
  expect(JSON.parse((await tool('question_ask', work.prepared, work.payload.threadId, args)).text)).toMatchObject({ asked: true })
  await finish(f, work.payload, 'completed', { text: 'I asked which flat.' })
  const bubble = chatOf(f, botId).find((message) => message.question && message.activationId === workId)!
  return { workId, work, asked: turn.message, bubble, questionId: bubble.question!.questionId }
}

/** The clock reaches `ms`, and the reminders' timer fires, as its timer would. */
async function reach(ms: number) {
  f.clock.now = ms
  await f.bots.deliverDueReminders()
  await flush()
}

const tap = (questionId: string, choice: string) => call<{ message: BotChatMessage; question?: BotChatMessage }>('bots.questions.answer', { botId, questionId, choice, clientRequestId: `tap-${Math.random().toString(16).slice(2)}` })
const nudgesOf = (questionId: string) => chatOf(f, botId).filter((message) => message.question?.questionId === questionId && message.question.nudge)
const bubbleNow = (id: string) => chatOf(f, botId).find((message) => message.id === id)!
const mainDispatches = (workId: string) => f.store.dispatches(workId).filter((dispatch) => dispatch.kind === 'start' || dispatch.kind === 'continue')

describe('a default', () => {
  it('carries work on at its time with the bot’s own choice: no owner row, the same grant, and the bubble says it went with it', async () => {
    const { workId, work, bubble, questionId } = await workAsks(DEFAULT_A)
    const at = Date.parse(bubble.at) + 30 * MIN
    expect(bubble.question).toMatchObject({ default: 'Flat A', defaultAt: new Date(at).toISOString() })
    expect(f.bots.questionLines(botId)[0]).toContain(`If they haven't answered by ${clockTime(new Date(at).toISOString())}, it goes with "Flat A".`)
    await reach(at - 1)
    expect(mainDispatches(workId)).toHaveLength(1)
    const rows = chatOf(f, botId).length
    await reach(at)
    expect(f.store.question(questionId)).toMatchObject({ status: 'defaulted', answer: { choice: 'Flat A', by: 'default' }, answerMessage: null })
    expect(bubbleNow(bubble.id).question).toMatchObject({ status: 'defaulted', by: 'default', answer: 'Flat A' })
    // Nothing the owner said is written: the bubble changed, no row was added.
    expect(chatOf(f, botId)).toHaveLength(rows)
    expect(mainDispatches(workId).at(-1)!.prompt.text).toBe(`[Mousse] ${defaultWorkLine(FLATS.question, 'Flat A', 30 * MIN)} Carry on where you left off.`)
    const resumed = await start(f, workId, mainDispatches(workId).at(-1)!.n)
    expect(resumed.prepared.policy.tools?.allow).toEqual(work.prepared.policy.tools?.allow)
    expect(resumed.prepared.authority.threadsReadOnly).toBe(work.prepared.authority.threadsReadOnly)
    await finish(f, resumed.payload, 'completed', { text: 'No answer, so I went with Flat A and booked Saturday.' })
    expect(chatOf(f, botId).at(-1)).toMatchObject({ kind: 'run_report', text: 'No answer, so I went with Flat A and booked Saturday.' })
  })
})

describe('no default', () => {
  it('waits for the owner: nothing is posted to remind them, however long it waits', async () => {
    const { bubble, questionId } = await workAsks(FLATS)
    const rows = chatOf(f, botId).length
    await reach(Date.parse(bubble.at) + 3 * 24 * HOUR)
    expect(f.store.question(questionId)).toMatchObject({ status: 'open', nextAt: null })
    expect(chatOf(f, botId)).toHaveLength(rows)
  })
})

describe('Skip', () => {
  it('goes with the bot’s default at once, and the work hears the owner skipped it', async () => {
    const { workId, bubble, questionId } = await workAsks(DEFAULT_A)
    const rows = chatOf(f, botId).length
    await call('bots.questions.skip', { botId, questionId })
    await flush()
    expect(f.store.question(questionId)).toMatchObject({ status: 'defaulted', answer: { choice: 'Flat A', by: 'default', skipped: true }, answerMessage: null })
    expect(bubbleNow(bubble.id).question).toMatchObject({ status: 'defaulted', skipped: true, answer: 'Flat A' })
    expect(chatOf(f, botId)).toHaveLength(rows)
    expect(mainDispatches(workId).at(-1)!.prompt.text).toContain(`Your owner skipped your question "${FLATS.question}", so go with "Flat A"`)
  })
})

describe('the owner first', () => {
  it('…and when that turn passes on the owner’s answer, the answer wins and no default is applied', async () => {
    const { workId, bubble, questionId } = await workAsks(DEFAULT_A)
    const at = Date.parse(bubble.at) + 30 * MIN
    const own = await chat('Go with the second one', 'c1')
    await reach(at)
    expect(JSON.parse((await tool('question_answer', own.prepared, own.payload.threadId, { questionId, answer: 'The second one, Flat B' })).text)).toMatchObject({ ok: true })
    await finish(f, own.payload, 'completed', { text: 'Got it.' })
    await reach(at + 60_000)
    expect(f.store.question(questionId)).toMatchObject({ status: 'answered', answer: { by: 'chat' } })
    expect(mainDispatches(workId).at(-1)!.prompt.text).toContain('in the chat: The second one, Flat B.')
  })
})

describe('a question that never follows up', () => {
  const memoryStore = () => new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })
  function journaled(memory: BotMemoryStore, message: BotChatMessage, kind: 'owner_msg' | 'notice'): string {
    f.store.db.transaction(() => memory.appendInTx(f.store.db, { botId, kind, lane: 'run', sourceKey: `bm:${message.id}`, who: kind === 'owner_msg' ? 'owner' : 'bot', text: message.text, ...(message.activationId ? { activationId: message.activationId } : {}) }))
    return `j${f.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${message.id}`)!.seq as number}`
  }

  it.each([
    ['answered with a tap', 'answered', async (q: Awaited<ReturnType<typeof workAsks>>) => { await tap(q.questionId, 'Flat B') }],
    ['withdrawn by Stop', 'withdrawn', async (q: Awaited<ReturnType<typeof workAsks>>) => { await f.bots.stopWork(botId, q.workId) }],
    ['withdrawn when its bubble is forgotten', 'withdrawn', async (q: Awaited<ReturnType<typeof workAsks>>) => {
      const memory = memoryStore()
      memory.forget(botId, { refs: [journaled(memory, q.bubble, 'notice')], by: 'owner_ui' })
    }],
    ['open again, with no follow-up, when its answer is forgotten before the work read it', 'open', async (q: Awaited<ReturnType<typeof workAsks>>) => {
      // Nothing starts while the bot's journal cannot be written: the answer waits, unread.
      f.store.setError(botId, { code: 'bot_journal_failed', error: BOT_JOURNAL_ERROR })
      const { message } = await tap(q.questionId, 'Flat B')
      const memory = memoryStore()
      memory.forget(botId, { refs: [journaled(memory, message, 'owner_msg')], by: 'owner_ui' })
    }]
  ])('%s', async (_name, status, end) => {
    const q = await workAsks(DEFAULT_A)
    await end(q)
    await reach(Date.parse(q.bubble.at) + 3 * 24 * HOUR)
    expect(f.store.question(q.questionId)).toMatchObject({ status, nextAt: null })
    expect(nudgesOf(q.questionId)).toEqual([])
    expect(f.store.dispatches(q.workId).some((dispatch) => dispatch.prompt.text.includes('so go with'))).toBe(false)
  })
})

describe('a late answer, after the bot went with its default', () => {
  it('after the work ended, is a reply to the chat, which hears that it had gone ahead', async () => {
    const { workId, bubble, questionId } = await workAsks(DEFAULT_A)
    await reach(Date.parse(bubble.at) + 30 * MIN)
    const resumed = await start(f, workId, mainDispatches(workId).at(-1)!.n)
    await finish(f, resumed.payload, 'completed', { text: 'I booked Flat A.' })
    expect(f.store.activation(workId)?.status).toBe('done')
    const { message } = await tap(questionId, 'Flat B')
    const turn = f.store.laneActivations(botId, 'chat', ['running', 'queued']).at(-1)!
    expect(turn.idempotencyKey.startsWith('answer:')).toBe(true)
    expect(turn.trigger).toMatchObject({ input: `${lateAnsweringLine(FLATS.question, 'Flat A')}\n\nFlat B` })
    expect(f.store.question(questionId)).toMatchObject({ status: 'defaulted', answer: { late: { choice: 'Flat B', tapped: true } }, answerMessage: message.id })
    // A tap is still the bot's label, never the owner's words.
    expect(f.bots.ownerWords(botId, turn.id)).toBe('')
  })
})
