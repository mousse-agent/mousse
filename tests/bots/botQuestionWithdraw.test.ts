/**
 * A bot takes back a question it no longer needs (`question_withdraw`, issue #1446), asks several at once, and is
 * refused a repeat (issue #1363), over a real engine and a real `bots.db`, through the bot's own tools.
 *
 * Inputs:
 * - who withdraws: the work that asked; another piece of the same bot's work; another bot; the chat turn that asked
 * - races: the owner's tap lands first (the answer is kept and returned)
 * - where the bubble shows it: every window (`bots.message` events)
 * - repeats: the same question again after it was shown, before and after the owner writes
 * - batches in work: it waits until every question it waits on is answered, then hears every answer once
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'
import { botFixture, createBot, finish, start, type BotFixture } from './botFixture'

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
const result = (outcome: { text: string; isError?: boolean }) => (outcome.isError ? { error: outcome.text } : JSON.parse(outcome.text))

const FLATS = { question: 'Which flat should I book a viewing for?', choices: ['Flat A', 'Flat B'], wait: false }

async function chat(text: string, id: string, bot = botId) {
  await f.bots.service.chatSend({ botId: bot, text, clientRequestId: id })
  const activation = f.store.laneActivations(bot, 'chat', ['running'])[0]!
  return { activation, ...(await start(f, activation.id)) }
}

/** Work of `bot` that runs: handed off from a chat turn the owner's message started. */
async function work(key: string, bot = botId) {
  const turn = await chat(`Please do ${key}`, `m-${key}`, bot)
  const { workId } = await f.bots.tools.work.start(bot, turn.activation.id, { title: key, brief: `${key}: find two.`, key })
  await finish(f, turn.payload, 'completed', { text: 'On it.' })
  return { workId, ...(await start(f, workId)) }
}

const tap = (questionId: string, choice: string, bot = botId) =>
  call<{ message: BotChatMessage; question?: BotChatMessage }>('bots.questions.answer', { botId: bot, questionId, choice, clientRequestId: `tap-${Math.random().toString(16).slice(2)}` })

describe('question_withdraw', () => {
  it('when the owner\'s tap landed first, nothing is withdrawn and the bot gets the answer', async () => {
    const running = await work('flats')
    const { questionId } = result(await tool('question_ask', running.prepared, running.payload.threadId, FLATS))
    await tap(questionId, 'Flat B')
    expect(result(await tool('question_withdraw', running.prepared, running.payload.threadId, { questionId }))).toMatchObject({ withdrawn: false, status: 'answered', answer: 'Flat B' })
    expect(f.store.question(questionId)).toMatchObject({ status: 'answered', answer: { choice: 'Flat B' } })
  })
})
