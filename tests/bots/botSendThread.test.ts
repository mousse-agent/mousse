/**
 * `bot_send` as `thread_send` to `bot:<name>` (S7d4b2, docs/plans/tool-api.md §2.1), through the registered tool dispatch
 * a runtime's call takes (`createAppToolRegistry`), over a real engine and a real `bots.db`.
 *
 * What each case covers:
 * - a retry: `bot_send` and `thread_send` to `bot:<name>` with the same clientRequestId are one message, in either order
 * - a retry of a held message: the same hold, never a second; Continue sends it once; a retry after that is that message
 * - a retry of a message the owner stopped: refused again, nothing held or sent
 * - one key, one message: two turns on their own threads never share one; a key never sends a second bot a message
 * - who reaches a bot: only by address (never a bot field); a turn without bot messaging is told so; a thread's agent
 *   reaches one nobody tagged as a thread message, never as bot_send
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { defaultIntegrationActor } from '../../src/shared/integrations/actor'
import { appToolRegistry, appTurn, fakeAppToolHost, refusalOf } from '../run/appToolsFixture'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from './botFixture'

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

type Started = Awaited<ReturnType<typeof start>>

/**
 * Calls from `turn` through the registry, under the retry key `key` (`mcp:<clientRequestId>`). `role`: the bot thread's
 * role, `subagent` for a turn of a work's subagent.
 */
function registryFor(turn: Started, role: 'activation' | 'subagent' = 'activation') {
  const host = fakeAppToolHost({ botRole: (id) => (id === turn.payload.threadId ? role : undefined) })
  const { registry, turns, request } = appToolRegistry(f.runs, host.host, { bots: () => ({ host: f.bots.tools }) })
  turns.register(appTurn({ threadId: turn.payload.threadId, runId: turn.payload.runId, accessLevel: 'manage', actor: defaultIntegrationActor(false), bot: turn.prepared.authority }))
  const call = async (name: string, args: Record<string, unknown>, key: string) => {
    const outcome = await registry.call(name, args, request({ threadId: turn.payload.threadId, runId: turn.payload.runId, toolCallId: key }))
    const refusal = refusalOf(outcome)
    return refusal ? { refused: refusal } : outcome.isError ? { error: outcome.text } : JSON.parse(outcome.text) as Record<string, unknown>
  }
  /** The pre-call check a runtime's gate runs (`ToolHost.resolveAppCall`): refused there as the call is. */
  const resolve = (name: string, args: Record<string, unknown>) => {
    const resolved = registry.resolveCall(name, args, { threadId: turn.payload.threadId, runId: turn.payload.runId })
    return 'refused' in resolved ? { refused: refusalOf(resolved.refused) } : resolved
  }
  return Object.assign(call, { resolve })
}

/** The rows other bots' messages left in `botId`'s chat, as their text. */
const received = (botId: string) => chatOf(f, botId).filter((message) => message.id.startsWith('bm_botmsg_')).map((message) => message.text)
/** The chat turns other bots' messages started in `botId`. */
const messageTurns = (botId: string) => f.store.listActivations(botId).filter((row) => row.idempotencyKey.startsWith('botmsg:'))

/** The owner writes to `botId`; the chat turn their message started, running. */
async function chat(botId: string, text: string, id: string) {
  await f.bots.service.chatSend({ botId, text, clientRequestId: id })
  return start(f, f.store.laneActivations(botId, 'chat', ['running'])[0]!.id)
}

describe('a retry is one message', () => {
  it.each([
    ['bot_send, retried as thread_send', ['bot_send', { bot: 'Alpha', message: 'The login page returns a 500.' }], ['thread_send', { thread: 'bot:alpha', content: 'The login page returns a 500.' }]],
    ['thread_send, retried as bot_send', ['thread_send', { thread: 'bot:Alpha', content: 'The login page returns a 500.' }], ['bot_send', { bot: 'alpha', message: 'The login page returns a 500.' }]]
  ] as const)('%s with the same clientRequestId', async (_name, [firstName, firstArgs], [retryName, retryArgs]) => {
    const call = registryFor(await chat(plusy, 'If it is a bug, tell Alpha.', 'm1'))
    expect(await call(firstName, { ...firstArgs }, 'mcp:tell-1')).toMatchObject({ sent: true, to: 'Alpha' })
    // The model never saw the answer and retries under the other name.
    expect(await call(retryName, { ...retryArgs }, 'mcp:tell-1')).toMatchObject({ sent: true, to: 'Alpha', replayed: true })
    expect(received(alpha)).toEqual([expect.stringContaining('The login page returns a 500.')])
    expect(messageTurns(alpha)).toHaveLength(1)
    // A new request is a new message.
    expect(await call('thread_send', { thread: 'bot:Alpha', content: 'Signup fails too.' }, 'mcp:tell-2')).toMatchObject({ sent: true, to: 'Alpha' })
    expect(received(alpha)).toHaveLength(2)
  })

  it('the same clientRequestId from two turns of one bot, on their own threads, is two messages, each to the bot it named', async () => {
    const beta = (await createBot(f, { name: 'Beta', description: 'Watch the website.', reply: 'Hello.' })).botId
    const chatTurn = await chat(plusy, 'Tell Alpha, then look into it.', 'm1')
    expect(await registryFor(chatTurn)('thread_send', { thread: 'bot:Alpha', content: 'The login page returns a 500.' }, 'mcp:send-1')).toMatchObject({ sent: true, to: 'Alpha' })
    const { workId } = await f.bots.tools.work.start(plusy, chatTurn.payload.activationId, { title: 'Login', brief: 'Look into the login page; tell Beta what you find.', key: 'w1' })
    await finish(f, chatTurn.payload, 'completed', { text: 'On it.' })
    const work = await start(f, workId)
    expect(work.payload.threadId).not.toBe(chatTurn.payload.threadId)
    // Its own thread's receipt resolves bot:Beta under this key; the message is its own too, not the chat's to Alpha.
    expect(await registryFor(work)('thread_send', { thread: 'bot:Beta', content: 'Signup is down as well.' }, 'mcp:send-1')).toEqual(expect.objectContaining({ sent: true, to: 'Beta' }))
    expect(received(beta)).toEqual([expect.stringContaining('Signup is down as well.')])
    expect(received(alpha)).toHaveLength(1)
  })
})
