/**
 * Work that asks its owner a question and waits for the answer (`question_ask` in work, issue #1123), over a real engine and
 * a real `bots.db`: the question's bubble is posted at once under the owner's message, the rest of the turn is refused so
 * it ends, the work waits without a run slot (`blocked`, `question`), and the answer carries it on in its own thread
 * (`question_answered`, `resumeWork`).
 *
 * What each case covers, by what can happen to work that waits on a question:
 * - answers: a tap, a reply in the owner's words on the bubble, the chat passing on what they wrote there
 *   (`question_answer`, from a chat turn their own message or tapped answer started), a second answer from another device,
 *   Skip in the needs-you slot (the work carries on without one)
 * - ends: Stop, the grant revoked, a full queue, the question's bubble forgotten; each withdraws the question and says so
 * - Forget of the answer: before the work read it (it waits again), after (it stays with the work, and its copies in the
 *   work's prompt, the captured continuation and the chat's relay call go); of the bubble while the asking turn still
 *   runs, or before a restart (the work ends); a relay of words the owner forgot is refused
 * - restarts: while it waits, between the answer and the resume, right after `question_ask` with its dispatch cut
 * - several pieces each waiting: an answer wakes only its own
 * - a scheduled run asks and waits the same way (#1360); a run started by hand and a consult are never offered it
 *   (subagents: botWorkSubagents.test.ts)
 * - what a tap never does: widen the grant, or let the work act on threads or models
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_JOURNAL_ERROR, BotEngine } from '../../src/mms/bots/activation/BotEngine'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import type { NormalisedCall } from '../../src/shared/bots/personal/authority'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'
import { QUESTION_ANSWER_FORGOTTEN_TEXT, QUESTION_WORK_ASKED_TEXT } from '../../src/shared/bots/personal/questions'
import { capturedRows } from '../../src/mms/bots/memory/capture'
import { keepToolFiles, keepToolImages } from '../../src/mms/bots/chat/toolImages'
import { remoteBotMessage, remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import type { NodeId } from '../../src/shared/net/ids'
import type { ChatMessage } from '../../src/shared/types'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

const context = { connection: { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>() } } as unknown as HandlerContext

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
afterEach(() => {
  f.close()
})

const call = <T = unknown>(method: string, params: Record<string, unknown>): Promise<T> => domains.dispatch(context, method, params) as Promise<T>

const tools = new Map(botTools(() => ({ host: f.bots.tools })).map((tool) => [tool.name, tool]))
/** One of the bot's tools, called from a running turn as its runtime would. */
async function tool(name: string, prepared: PreparedBotTurn, threadId: string, args: Record<string, unknown>, toolCallId = `call-${Math.random()}`): Promise<{ text: string; isError?: boolean }> {
  const ctx = {
    caller: { threadId, runId: 'r', provider: 'pi', accessLevel: 'lineage' },
    turn: { threadId, bot: prepared.authority },
    toolCallId,
    signal: new AbortController().signal,
    transport: 'mcp'
  } as unknown as ToolCallContext
  return (tools.get(name) as MousseTool).handler(args, ctx)
}

/** A one-pixel PNG, as a screenshot hands it over. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const FLATS = { question: 'Which flat should I book a viewing for?', choices: [{ label: 'Flat A', detail: '2 bed, Hackney' }, 'Flat B'] }
const app = (name: string): NormalisedCall => ({ kind: 'app', tool: name, args: {} })
/** A call every bot's work may make (the starter grant's web). */
const web = app('web_fetch')

/** The owner writes; the chat turn their message started, running. */
async function chat(text: string, id: string, replyTo?: string) {
  const { message } = await f.bots.service.chatSend({ botId, text, clientRequestId: id, ...(replyTo ? { replyTo } : {}) })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { message, activation, ...(await start(f, activation.id)) }
}

/** The chat hands off work titled `title`; the owner's message that asked for it, and the work. */
async function handOff(title: string, key: string) {
  const turn = await chat(`Please do: ${title}`, `m-${key}`)
  const { workId } = await f.bots.tools.work.start(botId, turn.activation.id, { title, brief: `${title}: find two and book a viewing.`, key })
  await finish(f, turn.payload, 'completed', { text: 'On it.' })
  return { workId, asked: turn.message }
}

/** Work that runs, asks `args` with `question_ask`, and ends its turn; its question's bubble. */
async function workThatAsks(title = 'Flat hunt', key = 'w1', args: Record<string, unknown> = FLATS) {
  const { workId, asked } = await handOff(title, key)
  const work = await start(f, workId)
  const answer = await tool('question_ask', work.prepared, work.payload.threadId, args)
  expect(JSON.parse(answer.text)).toEqual({ asked: true, questionId: expect.stringMatching(/^q_/), note: QUESTION_WORK_ASKED_TEXT })
  const bubble = chatOf(f, botId).find((message) => message.question && message.activationId === workId)!
  expect(f.store.message(bubble.id)?.tell).toBe('soon')
  return { workId, work, asked, bubble, questionId: bubble.question!.questionId }
}

/** The work's turn ends after asking, as its model would once every call is refused. */
const endTurn = (work: Pick<Awaited<ReturnType<typeof start>>, 'payload'>, text = 'I asked which flat.') => finish(f, work.payload, 'completed', { text })

/** A tap through the registered handler, as the app sends it. */
const tap = (questionId: string, choice: string, clientRequestId = `tap-${Math.random().toString(16).slice(2)}`) =>
  call<{ message: BotChatMessage; question?: BotChatMessage }>('bots.questions.answer', { botId, questionId, choice, clientRequestId })

const summary = () => f.bots.service.list().bots.find((bot) => bot.id === botId)!

const mainDispatches = (workId: string) => f.store.dispatches(workId).filter((dispatch) => dispatch.kind === 'start' || dispatch.kind === 'continue')

/** A real memory store over the fixture's `bots.db` (the fixture's journal is a stand-in). */
const memoryStore = () => new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })

/** A real journal row for a chat message, as `chat.post` writes it, and its ref for Forget. */
function journaled(memory: BotMemoryStore, message: BotChatMessage, kind: 'owner_msg' | 'notice', lane: 'chat' | 'run' = 'run'): string {
  f.store.db.transaction(() => memory.appendInTx(f.store.db, { botId, kind, lane, sourceKey: `bm:${message.id}`, who: kind === 'owner_msg' ? 'owner' : 'bot', text: message.text, ...(message.activationId ? { activationId: message.activationId } : {}) }))
  return `j${f.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${message.id}`)!.seq as number}`
}

/** Thread messages copied into the journal as capture copies them (`capturedRows`); their journal rows' seqs. */
function captured(memory: BotMemoryStore, ref: { threadId: string; lane: 'chat' | 'run'; activationId: string }, messages: ChatMessage[]): number[] {
  const rows = messages.flatMap((message) => capturedRows(message, { botId, ...ref }))
  f.store.db.transaction(() => { for (const { at, ...row } of rows) memory.appendInTx(f.store.db, row, at) })
  return rows.map((row) => f.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', row.sourceKey)!.seq as number)
}
const journalText = (seq: number) => f.store.get('SELECT text, redacted_at FROM bot_journal WHERE seq = ?', seq) as { text: string; redacted_at: string | null }

/** Restarts Mousse over the same `bots.db` and run database. */
async function restart() {
  f.bots.close()
  f.bots = new BotEngine(f.host)
  await f.bots.reconcileOnStartup()
  await flush()
}

describe('work that asks', () => {
  it('a tap carries it on in the same thread with the answer, and its report answers the owner’s message; no chat turn starts', async () => {
    const { workId, work, asked, questionId } = await workThatAsks()
    await endTurn(work)
    const chatTurns = f.store.listActivations(botId).filter((row) => row.lane === 'chat').length
    const { message, question } = await tap(questionId, 'Flat B')
    await flush()
    expect(message).toMatchObject({ author: 'owner', text: 'Flat B', activationId: workId, answers: { questionId, tapped: true } })
    expect(question?.question).toMatchObject({ status: 'answered', answer: 'Flat B', answeredWith: 'choice' })
    expect(f.store.listActivations(botId).filter((row) => row.lane === 'chat')).toHaveLength(chatTurns)
    // It goes on in its own thread, told the answer once.
    const [first, next] = mainDispatches(workId)
    expect(next).toMatchObject({ kind: 'continue', threadId: first!.threadId })
    expect(next!.prompt.text).toBe(`[Mousse] Your owner answered your question "${FLATS.question}": Flat B. Carry on where you left off.`)
    expect(f.store.question(questionId)?.readAt).not.toBeNull()
    expect(summary().state).not.toBe('needs_you')
    const resumed = await start(f, workId, next!.n)
    // A tap widens nothing: the same tools, the same hold on the owner's threads, and no model of the owner's to switch to.
    expect(resumed.prepared.policy.tools?.allow).toEqual(work.prepared.policy.tools?.allow)
    expect(resumed.prepared.authority.threadsReadOnly).toBe(work.prepared.authority.threadsReadOnly)
    expect(await tool('use_model', resumed.prepared, resumed.payload.threadId, { model: 'Flat B', scope: 'now' })).toMatchObject({ isError: true })
    // The resumed turn is not refused: the refusal was the asking turn's alone.
    expect(resumed.prepared.authority.check(web)).toEqual({ ok: true })
    await finish(f, resumed.payload, 'completed', { text: 'I booked a viewing of Flat B for Saturday.' })
    expect(f.store.activation(workId)?.status).toBe('done')
    expect(chatOf(f, botId).at(-1)).toMatchObject({ kind: 'run_report', text: 'I booked a viewing of Flat B for Saturday.', replyTo: { id: asked.id }, fromThread: { threadId: resumed.payload.threadId, title: 'Flat hunt' } })
  })

  it('a reply in the owner’s words on its bubble answers it; any other message leaves the work waiting', async () => {
    const { workId, work, bubble, questionId } = await workThatAsks()
    await endTurn(work)
    const other = await chat('What is the weather tomorrow?', 'other')
    await finish(f, other.payload, 'completed', { text: 'Sunny.' })
    expect(f.store.question(questionId)?.status).toBe('open')
    expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'question' })
    const chatTurns = f.store.listActivations(botId).filter((row) => row.lane === 'chat').length
    const { message } = await f.bots.service.chatSend({ botId, text: 'Neither, find one nearer the park', clientRequestId: 'typed', replyTo: bubble.id })
    await flush()
    expect(message).toMatchObject({ activationId: workId, answers: { questionId, tapped: false } })
    expect(f.store.listActivations(botId).filter((row) => row.lane === 'chat')).toHaveLength(chatTurns)
    expect(mainDispatches(workId).at(-1)!.prompt.text).toBe(`[Mousse] Your owner answered your question "${FLATS.question}": Neither, find one nearer the park. Carry on where you left off.`)
    // Once it is answered, a reply on the bubble is an ordinary message to the chat.
    await f.bots.service.chatSend({ botId, text: 'Thanks', clientRequestId: 'after', replyTo: bubble.id })
    expect(f.store.listActivations(botId).filter((row) => row.lane === 'chat')).toHaveLength(chatTurns + 1)
  })

  it('one reply to the message that asked several answers them all: the work goes on once, told each question and the reply once', async () => {
    const DAY = 'Which day suits you?'
    const { workId } = await handOff('Flat hunt', 'several')
    const work = await start(f, workId)
    await tool('question_ask', work.prepared, work.payload.threadId, { questions: [FLATS, { question: DAY, choices: ['Saturday', 'Sunday'] }] })
    const bubble = chatOf(f, botId).find((message) => message.questions && message.activationId === workId)!
    await endTurn(work)
    const chatTurns = f.store.listActivations(botId).filter((row) => row.lane === 'chat').length
    const words = 'Flat B, and\nSunday if they can'
    await f.bots.service.chatSend({ botId, text: words, clientRequestId: 'both', replyTo: bubble.id })
    await flush()
    expect(chatOf(f, botId).find((message) => message.id === bubble.id)?.questions?.map((question) => question.status)).toEqual(['answered', 'answered'])
    expect(f.store.listActivations(botId).filter((row) => row.lane === 'chat')).toHaveLength(chatTurns)
    const prompt = mainDispatches(workId).at(-1)!.prompt.text
    expect(prompt).toContain(`1. "${FLATS.question}"\n2. "${DAY}"\nTheir reply: ${words}. Carry on where you left off.`)
    for (const once of [FLATS.question, DAY, 'Sunday if they can']) expect(prompt.split(once)).toHaveLength(2)
  })

  it('Skip carries the work on without an answer: it hears it was skipped, and nothing is written as the owner’s', async () => {
    const { workId, work, questionId } = await workThatAsks()
    await endTurn(work)
    const rows = chatOf(f, botId).length
    const { question } = await call<{ question?: BotChatMessage }>('bots.questions.skip', { botId, questionId })
    await flush()
    expect(question?.question).toMatchObject({ status: 'answered', skipped: true })
    expect(f.store.question(questionId)).toMatchObject({ status: 'answered', answer: { by: 'owner', skipped: true }, answerMessage: null })
    expect(chatOf(f, botId)).toHaveLength(rows)
    expect(f.store.activation(workId)?.status).toBe('running')
    expect(mainDispatches(workId).at(-1)!.prompt.text).toContain(`Your owner skipped your question "${FLATS.question}" without answering.`)
    // Closed: neither a tap nor another Skip answers it again.
    await expect(tap(questionId, 'Flat B')).rejects.toMatchObject({ code: 'question_answered' })
    await expect(call('bots.questions.skip', { botId, questionId })).rejects.toMatchObject({ code: 'question_answered' })
  })

  describe('goes on from the device it was answered on', () => {
    const LAPTOP = `nod_${'8'.repeat(26)}` as NodeId
    const PHONE = `nod_${'7'.repeat(26)}` as NodeId
    const from = (node: NodeId) => ({ node })
    const cameFrom = (workId: string) => f.runs.getRun(mainDispatches(workId).at(-1)!.runId!)!.starter
    /** As the other computer's call reaches this one. */
    const remotely = (node: NodeId, method: string, params: Record<string, unknown>) =>
      Promise.resolve(remoteBotMethods({ bots: () => f.bots.service }).find((entry) => entry.method === method)!.handle({ botId, ...params }, { caller: { node, user: 'owner' } } as never))
    const answers: Array<[string, (asked: Awaited<ReturnType<typeof workThatAsks>>, node: NodeId) => Promise<unknown>]> = [
      ['a tap', ({ questionId }, node) => remotely(node, 'bots.questions.answer', { questionId, choice: 'Flat B', clientRequestId: `tap-${node}` })],
      ['a reply in words', ({ bubble }, node) => f.bots.service.chatSend({ botId, text: 'Neither', clientRequestId: `typed-${node}`, replyTo: bubble.id, from: from(node) })],
      ['Skip', ({ questionId }, node) => remotely(node, 'bots.questions.skip', { questionId })]
    ]

    it.each(answers)('%s from another computer, also while its turn is still ending and over a restart', async (_how, answer) => {
      for (const early of [false, true]) {
        const asked = await workThatAsks('Flat hunt', `w-${early}`)
        expect(cameFrom(asked.workId)).toBe('local')
        if (!early) await endTurn(asked.work)
        await answer(asked, early ? PHONE : LAPTOP)
        // The turn that still ends stays as it was.
        if (early) expect(f.store.activation(asked.workId)!.trigger.starter).toBe('local')
        await restart()
        if (early) await endTurn(asked.work)
        await flush()
        expect(mainDispatches(asked.workId)).toHaveLength(2)
        expect(cameFrom(asked.workId)).toBe(early ? PHONE : LAPTOP)
        await finish(f, (await start(f, asked.workId, mainDispatches(asked.workId).at(-1)!.n)).payload, 'completed', { text: 'Booked.' })
      }
    })

    it('the chat passing on what they wrote there', async () => {
      const { workId, work, questionId } = await workThatAsks()
      await endTurn(work)
      await f.bots.service.chatSend({ botId, text: 'Go with the second flat', clientRequestId: 'relay', from: from(LAPTOP) })
      const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
      await start(f, turn.id)
      expect(f.bots.relayAnswer(botId, turn.id, questionId, 'Flat B')).toMatchObject({ ok: true })
      await flush()
      expect(cameFrom(workId)).toBe(LAPTOP)
    })

    it.each([[LAPTOP, LAPTOP, LAPTOP], [LAPTOP, PHONE, `mixed:${LAPTOP}+${PHONE}`]] as const)('two questions, answered by %s and %s: %s', async (first, second, expected) => {
      const { workId } = await handOff('Flat hunt', 'w1')
      const work = await start(f, workId)
      const { questionId } = JSON.parse((await tool('question_ask', work.prepared, work.payload.threadId, { ...FLATS, wait: false })).text) as { questionId: string }
      const other = JSON.parse((await tool('question_ask', work.prepared, work.payload.threadId, { question: 'Which day?', choices: ['Friday', 'Saturday'] })).text) as { questionId: string }
      await endTurn(work)
      await f.bots.service.answerQuestion({ botId, questionId, choice: 'Flat B', clientRequestId: 'one', from: from(first) })
      await f.bots.service.answerQuestion({ botId, questionId: other.questionId, choice: 'Friday', clientRequestId: 'two', from: from(second) })
      await flush()
      expect(mainDispatches(workId)).toHaveLength(2)
      expect(cameFrom(workId)).toBe(expected)
    })
  })

  it.each([['Skip', 'from both'], ['its time running out', 'from here']] as const)('a default taken by %s from the laptop, then an answer here to the other question: %s', async (how, expected) => {
    const LAPTOP = `nod_${'8'.repeat(26)}` as NodeId
    const { workId } = await handOff('Flat hunt', 'w1')
    f.store.setStarter(workId, LAPTOP)
    const work = await start(f, workId)
    const ask = async (args: Record<string, unknown>) => (JSON.parse((await tool('question_ask', work.prepared, work.payload.threadId, args)).text) as { questionId: string }).questionId
    const minor = await ask({ ...FLATS, choices: ['Flat A', 'Flat B'], wait: false, ifNoAnswer: 'default', default: 'Flat A', after: 30 })
    const other = await ask({ question: 'Which day?', choices: ['Friday', 'Saturday'] })
    await endTurn(work)
    if (how === 'Skip') await remoteBotMethods({ bots: () => f.bots.service }).find((entry) => entry.method === 'bots.questions.skip')!.handle({ botId, questionId: minor }, { caller: { node: LAPTOP, user: 'owner' } } as never)
    else {
      f.clock.now += 31 * 60_000
      await f.bots.deliverDueReminders()
    }
    expect(f.store.question(minor)?.status).toBe('defaulted')
    await tap(other, 'Friday')
    await flush()
    expect(mainDispatches(workId)).toHaveLength(2)
    expect(f.runs.getRun(mainDispatches(workId).at(-1)!.runId!)!.starter).toBe(expected === 'from both' ? `mixed:${LAPTOP}+local` : 'local')
  })

  it('answering one piece of work’s question carries on only that one', async () => {
    const flats = await workThatAsks('Flat hunt', 'w1')
    await endTurn(flats.work)
    const movers = await workThatAsks('Movers', 'w2', { question: 'Shall I book the cheaper movers?', yesNo: true })
    await endTurn(movers.work, 'I asked about the movers.')
    await tap(movers.questionId, 'Yes')
    await flush()
    expect(f.store.activation(movers.workId)?.status).toBe('running')
    expect(f.store.activation(flats.workId)).toMatchObject({ status: 'blocked', endReason: 'question' })
    expect(mainDispatches(flats.workId)).toHaveLength(1)
    expect(summary()).toMatchObject({ state: 'needs_you', stateText: `Asked: ${FLATS.question}` })
    // One presence: it waits on the owner, and the chat's one live bubble is the job that runs, never the one that waits.
    expect(summary().presence).toEqual({ state: 'needs_you', line: `Asked: ${FLATS.question}`, lead: { activationId: movers.workId, kind: 'work', line: 'Working on Movers' }, more: 0, needsYou: true })
    // Another activation's failure leaves the bot stuck; the question still waits on the owner, so Needs me still counts it.
    f.store.setError(botId, { code: 'auth', error: { text: 'Gmail sign-in expired', action: { kind: 'sign_in', label: 'Sign in' } } })
    expect(summary().presence).toMatchObject({ state: 'stuck', line: 'Needs you: Gmail sign-in expired', needsYou: true })
  })
})

describe('the chat passes on an answer (question_answer)', () => {
  it('never passes on what the owner forgot, even from the turn their message started and while it still runs', async () => {
    const memory = memoryStore()
    const { workId, work, questionId } = await workThatAsks()
    await endTurn(work)
    const own = await chat('Go with the second one', 'c1')
    // The owner forgets their message while the turn that holds it still runs (its model already read it).
    memory.forget(botId, { refs: [journaled(memory, own.message, 'owner_msg', 'chat')], by: 'owner_ui' })
    expect(await tool('question_answer', own.prepared, own.payload.threadId, { questionId, answer: 'The second one' })).toEqual({ text: QUESTION_ANSWER_FORGOTTEN_TEXT, isError: true })
    expect(f.store.question(questionId)).toMatchObject({ status: 'open', answer: null })
    expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'question' })
    // The control: the same relay from a turn whose message is kept goes through.
    await finish(f, own.payload, 'completed', { text: 'OK.' })
    const kept = await chat('Go with the second one', 'c2')
    expect(JSON.parse((await tool('question_answer', kept.prepared, kept.payload.threadId, { questionId, answer: 'The second one' })).text)).toMatchObject({ ok: true })
  })
})

describe('Forget', () => {
  /** Holds the bot's queue (its journal cannot be written), so answered work waits to go on; returns the release. */
  const holdQueue = () => {
    f.store.setError(botId, { code: 'bot_journal_failed', error: BOT_JOURNAL_ERROR })
    return () => f.store.setError(botId, null)
  }

  it('of the answer before the work read it: the question is open again and the work waits for an answer again', async () => {
    const memory = memoryStore()
    const { workId, work, questionId } = await workThatAsks()
    await endTurn(work)
    const release = holdQueue()
    const { message } = await tap(questionId, 'Flat B')
    expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'question_answered' })
    memory.forget(botId, { refs: [journaled(memory, message, 'owner_msg')], by: 'owner_ui' })
    expect(f.store.question(questionId)).toMatchObject({ status: 'open', answer: null })
    expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'question' })
    // The queue going again does not carry it on: it has no answer.
    release()
    await f.bots.maintain()
    expect(mainDispatches(workId)).toHaveLength(1)
    expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'question' })
  })

  it('of the owner’s words the chat passed on: the chat’s relay call and the work’s copy go; of the question’s bubble: its question_ask call and the line that quoted it', async () => {
    const memory = memoryStore()
    const { workId, work, questionId, bubble } = await workThatAsks()
    await endTurn(work)
    const own = await chat('Go with the second one', 'c1')
    await tool('question_answer', own.prepared, own.payload.threadId, { questionId, answer: 'The second one, Flat B' })
    await finish(f, own.payload, 'completed', { text: 'Got it.' })
    await flush()
    const resumed = mainDispatches(workId).at(-1)!
    // Recorded under the tool's name now, and under its old name (`ask_owner`) by a turn before the rename.
    const [askCall, oldAskCall] = captured(memory, { threadId: mainDispatches(workId)[0]!.threadId, lane: 'run', activationId: workId }, ['question_ask', 'ask_owner'].map((name) =>
      ({ id: `ask-${name}`, role: 'assistant', kind: 'tool_call', content: '', timestamp: f.store.now(), toolCall: { title: name, summary: '', details: [], status: 'complete', toolName: `mcp__mousse__${name}`, input: { question: FLATS.question, choices: FLATS.choices } } } as ChatMessage)
    ))
    // The relay, under its name now and under its old name (`question_answer`, which named the question `questionId`).
    const [relayCall, oldRelayCall] = captured(memory, { threadId: own.payload.threadId, lane: 'chat', activationId: own.activation.id }, [
      ['request_answer', { requestId: questionId }], ['question_answer', { questionId }]
    ].map(([name, id]) => ({ id: `relay-${name}`, role: 'assistant', kind: 'tool_call', content: '', timestamp: f.store.now(), toolCall: { title: name, summary: '', details: [], status: 'complete', toolName: `mcp__mousse__${name}`, input: { ...(id as object), answer: 'The second one, Flat B' } } } as ChatMessage)))
    const [copy] = captured(memory, { threadId: resumed.threadId, lane: 'run', activationId: workId }, [{ id: 'cont', role: 'user', content: resumed.prompt.text, timestamp: f.store.now() } as ChatMessage])
    memory.forget(botId, { refs: [journaled(memory, own.message, 'owner_msg', 'chat')], by: 'owner_ui' })
    for (const call of [relayCall, oldRelayCall]) {
      expect(journalText(call!)).toMatchObject({ redacted_at: expect.any(String) })
      expect(journalText(call!).text).not.toContain('Flat B')
    }
    expect(f.store.dispatch(workId, resumed.n)!.prompt.text).not.toContain('Flat B')
    expect(journalText(copy!).text).not.toContain('Flat B')
    // The question itself is not forgotten yet: its question_ask call stays.
    expect(journalText(askCall!).redacted_at).toBeNull()
    memory.forget(botId, { refs: [journaled(memory, bubble, 'notice')], by: 'owner_ui' })
    for (const call of [askCall, oldAskCall]) {
      expect(journalText(call!)).toMatchObject({ redacted_at: expect.any(String) })
      expect(journalText(call!).text).not.toMatch(/flat/i)
    }
  })
})

describe('restarts', () => {
  it('between the answer and the resume: it carries on once, with the answer', async () => {
    const { workId, work, questionId } = await workThatAsks()
    await endTurn(work)
    // Answered, then Mousse stopped before the continuation was written (no run engine to send it).
    const runs = f.host.runs
    f.host.runs = () => null
    await tap(questionId, 'Flat A')
    await flush()
    expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'question_answered' })
    f.host.runs = runs
    await restart()
    expect(mainDispatches(workId)).toHaveLength(2)
    expect(mainDispatches(workId)[1]!.prompt.text).toContain('Your owner answered your question')
    await restart()
    expect(mainDispatches(workId)).toHaveLength(2)
  })

  it('right after question_ask, its turn cut by the restart: it waits for the answer instead of carrying on', async () => {
    const { workId, work } = await workThatAsks()
    f.runs.markTerminal(work.payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    await restart()
    expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'question' })
    expect(mainDispatches(workId)).toHaveLength(1)

    // The control: work cut the same way without a question carries on as before.
    const { workId: plain } = await handOff('Weather', 'w2')
    const running = await start(f, plain)
    f.runs.markTerminal(running.payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    await restart()
    expect(mainDispatches(plain).at(-1)!.prompt.text).toContain('Mousse restarted while you were working.')
  })
})

describe("the bot's browser", () => {
  it("shows the screenshot its work attached (files_attach) with the question's bubble, before the owner answers, and not again in its report", async () => {
    const { workId } = await handOff('Flat hunt', 'w1')
    const work = await start(f, workId)
    // The work takes a screenshot of the page, saved and not shown (botBrowserScreenshot.test.ts), attaches it, then asks.
    const said = keepToolImages({ activationId: workId, filesFolder: work.prepared.authority.workspace!.files!, source: 'browser-screenshot', images: [{ data: PNG }], share: false })
    const saved = /Saved in your files folder: (.+?)\. Your owner sees it only when you show it/.exec(said ?? '')?.[1]
    expect(saved, said).toBeDefined()
    expect(keepToolFiles(work.prepared.authority.waitingFiles!, [{ name: saved!.split(/[\\/]/).at(-1)!, path: saved! }])).toHaveLength(1)
    await tool('question_ask', work.prepared, work.payload.threadId, FLATS)
    const bubble = chatOf(f, botId).find((message) => message.question && message.activationId === workId)!
    expect(bubble.attachments).toEqual([expect.objectContaining({ name: expect.stringMatching(/^browser-screenshot-.+\.png$/) })])
    expect(f.bots.service.attachmentFile(botId, bubble.id, 0).name).toBe(bubble.attachments![0]!.name)
    // In the bot's files folder, so another device reads it there.
    expect(remoteBotMessage(bubble, botId).attachments?.[0]?.path).toMatch(/\/browser-screenshot-.+\.png$/)
    await endTurn(work)
    await tap(bubble.question!.questionId, 'Flat B')
    await flush()
    const resumed = await start(f, workId, mainDispatches(workId).at(-1)!.n)
    await finish(f, resumed.payload, 'completed', { text: 'I booked a viewing of Flat B for Saturday.' })
    const report = chatOf(f, botId).at(-1)!
    expect(report).toMatchObject({ kind: 'run_report', text: 'I booked a viewing of Flat B for Saturday.' })
    expect(report.attachments ?? []).toEqual([])
  })
})
