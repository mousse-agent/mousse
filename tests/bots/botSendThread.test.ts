/**
 * A bot's `thread_send` to `bot:<name>` through the production registry and a real `bots.db`.
 * A retry key belongs to the sending thread and stays bound to its first recipient.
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

function registryFor(turn: Started) {
  const host = fakeAppToolHost({ botRole: (id) => (id === turn.payload.threadId ? 'activation' : undefined) })
  const { registry, turns, request } = appToolRegistry(f.runs, host.host, { bots: () => ({ host: f.bots.tools }) })
  turns.register(appTurn({ threadId: turn.payload.threadId, runId: turn.payload.runId, accessLevel: 'manage', actor: defaultIntegrationActor(false), bot: turn.prepared.authority }))
  const call = async (args: { thread: string; content: string; clientRequestId: string }) => {
    const { clientRequestId, ...input } = args
    const outcome = await registry.call('thread_send', input, request({ threadId: turn.payload.threadId, runId: turn.payload.runId, toolCallId: `mcp:${clientRequestId}` }))
    const refusal = refusalOf(outcome)
    return refusal ? { refused: refusal } : outcome.isError ? { error: outcome.text } : JSON.parse(outcome.text) as Record<string, unknown>
  }
  /** The pre-call check a runtime's gate runs (`ToolHost.resolveAppCall`): refused there as the call is. */
  const resolve = (args: { thread: string; content: string; clientRequestId: string }) => {
    const resolved = registry.resolveCall('thread_send', args, { threadId: turn.payload.threadId, runId: turn.payload.runId })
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
  it('replays a public send with the same clientRequestId when the address uses different case', async () => {
    const call = registryFor(await chat(plusy, 'If it is a bug, tell Alpha.', 'm1'))
    const first = { thread: 'bot:Alpha', content: 'The login page returns a 500.', clientRequestId: 'tell-1' }
    expect(call.resolve(first)).toMatchObject({ name: 'thread_send', variant: 'bot_send', args: { bot: alpha } })
    expect(await call(first)).toMatchObject({ sent: true, to: 'Alpha' })
    const retry = { ...first, thread: 'bot:alpha' }
    expect(call.resolve(retry)).toMatchObject({ name: 'thread_send', variant: 'bot_send', args: { bot: alpha } })
    expect(await call(retry)).toMatchObject({ sent: true, to: 'Alpha', replayed: true })
    expect(received(alpha)).toEqual([expect.stringContaining('The login page returns a 500.')])
    expect(messageTurns(alpha)).toHaveLength(1)
    // A new request is a new message.
    expect(await call({ thread: 'bot:Alpha', content: 'Signup fails too.', clientRequestId: 'tell-2' })).toMatchObject({ sent: true, to: 'Alpha' })
    expect(received(alpha)).toHaveLength(2)
  })

  it('the same clientRequestId from two turns of one bot, on their own threads, is two messages, each to the bot it named', async () => {
    const beta = (await createBot(f, { name: 'Beta', description: 'Watch the website.', reply: 'Hello.' })).botId
    const chatTurn = await chat(plusy, 'Tell Alpha, then look into it.', 'm1')
    const call = registryFor(chatTurn)
    const first = { thread: 'bot:Alpha', content: 'The login page returns a 500.', clientRequestId: 'send-1' }
    const other = { ...first, thread: 'bot:Beta', content: 'Signup is down as well.' }
    expect(await call(first)).toMatchObject({ sent: true, to: 'Alpha' })
    const conflict = { refused: { details: { conflict: 'client_request_id_conflict' } } }
    expect(call.resolve(other)).toMatchObject(conflict)
    expect(await call(other)).toMatchObject(conflict)
    expect(received(beta)).toEqual([])
    const { workId } = await f.bots.tools.work.start(plusy, chatTurn.payload.activationId, { title: 'Login', brief: 'Look into the login page; tell Beta what you find.', key: 'w1' })
    await finish(f, chatTurn.payload, 'completed', { text: 'On it.' })
    const work = await start(f, workId)
    expect(work.payload.threadId).not.toBe(chatTurn.payload.threadId)
    // Its own thread's receipt resolves bot:Beta under this key; the message is its own too, not the chat's to Alpha.
    expect(await registryFor(work)(other)).toMatchObject({ sent: true, to: 'Beta' })
    expect(received(beta)).toEqual([expect.stringContaining('Signup is down as well.')])
    expect(received(alpha)).toHaveLength(1)
  })
})
