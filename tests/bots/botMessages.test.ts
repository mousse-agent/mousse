/**
 * Messages between one owner's bots (`bot_list`, `bot_send`), over a real engine and a real `bots.db`: a bot names its
 * owner's other bots and sends one a message, which shows in that bot's chat, labelled as the sender's, and starts a
 * chat turn there that no person started. The sender is one of the owner's own bots, so that turn handles it as the
 * owner's own request (botOwnerBotMessages.test.ts has what that turn may do, and the news that goes back).
 *
 * What each case covers:
 * - who a bot sees: the owner's other bots, never itself or a deleted one; a paused one is marked
 * - a message: the row in the receiving chat, the turn it starts and what that turn is told; the sender's chip
 * - who may send: a chat turn, work, a scheduled run (#1360); never a run started by hand
 * - refusals: an unknown name, itself, a paused bot, an empty or too long message; nothing is posted
 * - loops: no count in a row or a day; the same message to the same bot again before the owner writes is refused; past
 *   the limit a message waits for the owner (botChainHolds.test.ts); the chain of turns without the owner is still
 *   counted (through chat, work and wakes)
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

let f: BotFixture
let plusy: string
let alpha: string

beforeEach(async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  plusy = (await createBot(f, { name: 'Plusy', description: 'Test the app and report what breaks.', reply: 'Hello.' })).botId
  alpha = (await createBot(f, { name: 'Alpha', description: 'Keep track of bugs.', reply: 'Hello.' })).botId
})
afterEach(() => f.close())

const tools = new Map(botTools(() => ({ host: f.bots.tools })).map((tool) => [tool.name, tool]))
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

/** The owner writes to `botId`; the chat turn their message started, running. */
async function chat(botId: string, text: string, id: string) {
  await f.bots.service.chatSend({ botId, text, clientRequestId: id })
  const activation = f.store.laneActivations(botId, 'chat', ['running']).find((row) => row.idempotencyKey === `chat:${id}`)!
  return { activation, ...(await start(f, activation.id)) }
}

/** The rows other bots' messages left in `botId`'s chat. */
const messageRows = (botId: string) => chatOf(f, botId).filter((message) => message.id.startsWith('bm_botmsg_'))
/** The running turn of `botId` whose key starts with `prefix`. */
const runningTurn = (botId: string, prefix: string) => f.store.laneActivations(botId, 'chat', ['running']).find((row) => row.idempotencyKey.startsWith(prefix))

/** News from a bot that `botId` messaged runs where other bots' messages do: it ends, saying nothing. */
async function settleNews(botId: string) {
  await flush()
  for (let news = runningTurn(botId, 'botnews:'); news; news = runningTurn(botId, 'botnews:')) {
    const turn = await start(f, news.id)
    await finish(f, turn.payload, 'completed', { text: '[SILENT]' })
    await flush()
  }
}

/** The turn a bot's message started in `botId` that runs now, as its runtime gets it. */
async function messageTurn(botId: string) {
  await settleNews(botId)
  const activation = f.store.laneActivations(botId, 'chat', ['running']).find((row) => row.idempotencyKey.startsWith('botmsg:'))!
  return { activation, ...(await start(f, activation.id)) }
}

describe('who may send', () => {
  it('a chat turn and work the owner asked for hold the tools; work\'s message goes out', async () => {
    const turn = await chat(plusy, 'Test the login page; if it is a bug, tell Alpha.', 'm1')
    expect(turn.prepared.authority.appTools.has('bot_send')).toBe(true)
    expect(turn.prepared.authority.appTools.has('bot_list')).toBe(true)
    const { workId } = await f.bots.tools.work.start(plusy, turn.activation.id, { title: 'Login test', brief: 'Test the login page. If it is a bug, tell Alpha.', key: 'w1' })
    await finish(f, turn.payload, 'completed', { text: 'On it.' })
    const work = await start(f, workId)
    expect(work.prepared.authority.appTools.has('bot_send')).toBe(true)
    expect((await tool('bot_send', work.prepared, work.payload.threadId, { bot: 'Alpha', message: 'Login is broken.' })).isError).toBeFalsy()
    expect(messageRows(alpha)).toHaveLength(1)
    const heard = await messageTurn(alpha)
    expect(heard.activation.trigger).toMatchObject({ fromBot: { name: 'Plusy', chain: 1 } })
    // A secret that turn asks for is filed under Alpha's own chat, where Alpha's owner answers it.
    expect(f.bots.homeOf(heard.payload.threadId)).toBe(f.bots.service.secretHome(alpha).threadId)
  })
})
