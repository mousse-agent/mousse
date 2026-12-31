/**
 * Work that asks its owner a question without waiting (`question_ask` with `wait: false`, issue #1372), over a real engine
 * and a real `bots.db`: the bubble is posted at once, the turn goes on (nothing is refused), and the answer reaches the
 * work wherever it is when it comes.
 *
 * Where the answer can land, by what the work is doing then:
 * - its turn still runs, on a runtime that takes notes as it works: a note naming the question, read once; the work
 *   does not stop on the question at its turn's end
 * - its turn still runs, on a runtime that takes no notes while it runs: the note goes with the continuation, once
 * - its turn ends without reading the note and with too little time left to go on with notes: the answer still carries
 *   the work on, once (it becomes the work's unread answer again)
 * - its turn already ended with the question open: it waits, and the answer carries it on (as a question that waits)
 * - passed on from the chat in the owner's words (`question_answer`) while the work runs
 * - a restart while the work runs: it restarts as cut-off work does, and the question stays answerable
 * - a chat turn's `wait: false` changes nothing (a chat question never waits)
 * - somebody else than who started the work answers, in time or late, or adds a note: nothing of theirs goes into the turn
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import type { NormalisedCall } from '../../src/shared/bots/personal/authority'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'
import { questionWorkKeepsWorkingText } from '../../src/shared/bots/personal/questions'
import type { NodeId } from '../../src/shared/net'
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

const FLATS = { question: 'Which flat should I book a viewing for?', choices: ['Flat A', 'Flat B'], wait: false }
const web: NormalisedCall = { kind: 'app', tool: 'web_fetch', args: {} }

async function chat(text: string, id: string) {
  const { message } = await f.bots.service.chatSend({ botId, text, clientRequestId: id })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { message, activation, ...(await start(f, activation.id)) }
}

async function handOff(title: string, key: string) {
  const turn = await chat(`Please do: ${title}`, `m-${key}`)
  const { workId } = await f.bots.tools.work.start(botId, turn.activation.id, { title, brief: `${title}: find two and book a viewing.`, key })
  await finish(f, turn.payload, 'completed', { text: 'On it.' })
  return { workId, asked: turn.message }
}

/** Work that runs and asks without waiting; `steers`: its runtime takes notes while it runs. */
async function workThatAsks(steers: boolean) {
  const { workId, asked } = await handOff('Flat hunt', 'w1')
  const work = await start(f, workId)
  if (steers) work.prepared.steer!.attached()
  const answer = await tool('question_ask', work.prepared, work.payload.threadId, FLATS)
  const bubble = chatOf(f, botId).find((message) => message.question && message.activationId === workId)!
  const questionId = bubble.question!.questionId
  expect(JSON.parse(answer.text)).toEqual({ asked: true, questionId, note: questionWorkKeepsWorkingText(questionId) })
  return { workId, work, asked, bubble, questionId }
}

const tap = (questionId: string, choice: string) =>
  call<{ message: BotChatMessage; question?: BotChatMessage }>('bots.questions.answer', { botId, questionId, choice, clientRequestId: `tap-${Math.random().toString(16).slice(2)}` })

const mainDispatches = (workId: string) => f.store.dispatches(workId).filter((dispatch) => dispatch.kind === 'start' || dispatch.kind === 'continue')
const summary = () => f.bots.service.list().bots.find((bot) => bot.id === botId)!
const answerLine = (questionId: string, answer: string, how = '') => `[${questionId}] Your owner answered your question "${FLATS.question}"${how}: ${answer}`

describe('work that asks without waiting', () => {
  it('keeps working; a tap while it runs goes in as a note naming the question, once, and the work ends without stopping on it', async () => {
    const { workId, work, asked, bubble, questionId } = await workThatAsks(true)
    // Its turn is not refused, and the owner is needed: the chat knows the question, with its id to pass an answer on.
    expect(work.prepared.authority.check(web)).toEqual({ ok: true })
    expect(summary().state).toBe('needs_you')
    expect(f.bots.questionLines(botId).join('\n')).toContain(`[${questionId}]`)
    expect(f.store.activation(workId)!.status).toBe('running')

    const { question } = await tap(questionId, 'Flat B')
    expect(question?.question).toMatchObject({ status: 'answered', answer: 'Flat B' })
    const steer = work.prepared.steer!
    expect(steer.peek()).toContain(answerLine(questionId, 'Flat B'))
    const taken = steer.take()!
    steer.accepted(taken.token)
    expect(f.store.pendingWorkNotes(workId)).toEqual([])
    // Counted as read: it no longer holds the work up, and the owner is not needed any more.
    expect(f.store.question(questionId)?.readAt).not.toBeNull()
    expect(summary().state).not.toBe('needs_you')

    await finish(f, work.payload, 'completed', { text: 'I booked a viewing of Flat B.' })
    expect(mainDispatches(workId)).toHaveLength(1)
    expect(f.store.activation(workId)!.status).toBe('done')
    expect(chatOf(f, botId).at(-1)).toMatchObject({ kind: 'run_report', text: 'I booked a viewing of Flat B.', replyTo: { id: asked.id } })
    expect(chatOf(f, botId).find((message) => message.id === bubble.id)?.question).toMatchObject({ status: 'answered', answer: 'Flat B' })
  })
})

it('one reply to several it asked goes into the running turn as one note naming them all', async () => {
  const { workId } = await handOff('Flat hunt', 'w1')
  const work = await start(f, workId)
  work.prepared.steer!.attached()
  const { wait, ...flats } = FLATS
  const { questionIds } = JSON.parse((await tool('question_ask', work.prepared, work.payload.threadId, { questions: [flats, { question: 'Which day?', choices: ['Saturday', 'Sunday'] }], wait })).text) as { questionIds: string[] }
  const bubble = chatOf(f, botId).find((message) => message.questions && message.activationId === workId)!
  await f.bots.service.chatSend({ botId, text: 'Flat B on Sunday', clientRequestId: 'both', replyTo: bubble.id })
  const note = work.prepared.steer!.peek()!
  expect(note).toContain(`[${questionIds.join(', ')}] Your owner answered your questions`)
  expect(note.split('Flat B on Sunday')).toHaveLength(2)
  for (const id of questionIds) expect(f.store.question(id)?.readAt).not.toBeNull()
})

describe('another device and work that runs', () => {
  const LAPTOP = `nod_${'8'.repeat(26)}` as NodeId
  const from = { node: LAPTOP }
  const cameFrom = (workId: string) => mainDispatches(workId).map((dispatch) => f.runs.getRun(dispatch.runId!)!.starter)

  // From then on no call the turn makes may reach further than that device.
  it.each(['in time', 'late'])('an answer from another computer, %s, goes into the running turn, which came from there too', async (when) => {
    if (when === 'late') Object.assign(FLATS, { ifNoAnswer: 'default', default: 'Flat A', after: 30 })
    const { workId, work, bubble, questionId } = await workThatAsks(true).finally(() => { for (const key of ['ifNoAnswer', 'default', 'after']) delete (FLATS as Record<string, unknown>)[key] })
    const steer = work.prepared.steer!
    if (when === 'late') {
      f.clock.now += 31 * 60_000
      await f.bots.deliverDueReminders()
      steer.accepted(steer.take()!.token)
      await f.bots.service.chatSend({ botId, text: 'Flat B after all', clientRequestId: 'late', replyTo: bubble.id, from })
    } else await f.bots.service.answerQuestion({ botId, questionId, choice: 'Flat B', clientRequestId: 'tap', from })
    expect(cameFrom(workId)).toEqual([`mixed:local+${LAPTOP}`])
    expect(f.store.activation(workId)!.trigger.starter).toBe(`mixed:local+${LAPTOP}`)
    expect(steer.peek()).toContain('Flat B')
  })

  it('a note from there goes in the same way, and none goes into work nobody can tell the origin of', async () => {
    const { workId, work } = await workThatAsks(true)
    await f.bots.service.chatSend({ botId, text: 'Cheaper ones too', clientRequestId: 'note', from })
    const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    expect(f.bots.tools.work.fromOwner!(botId, turn.id)).toBe(true)
    await start(f, turn.id)
    f.store.setStarter(workId, 'unknown')
    expect(f.bots.noteWork(botId, workId, 'Cheaper ones too', turn.id)).toBe('other_starter')
    expect(work.prepared.steer!.peek()).toBeUndefined()
    f.store.setStarter(workId, 'local')
    expect(f.bots.noteWork(botId, workId, 'Cheaper ones too', turn.id)).toBe('noted')
    expect(work.prepared.steer!.peek()).toContain('Cheaper ones too')
    expect(cameFrom(workId)).toEqual([`mixed:local+${LAPTOP}`])
  })
})
