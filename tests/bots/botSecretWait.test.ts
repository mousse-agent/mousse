/**
 * A bot's `secret_request` waits for its owner in a chat turn, and the owner may write to the bot instead of answering the
 * card. The call then ends at once, so the bot reads the message, and the card stays open: a later answer or decline
 * starts a chat turn that is told, by name and never by value. So does one after the wait ran out.
 *
 * Inputs: when the owner writes (while the card is open, before the turn read an earlier message, from another device) ×
 * how the card ends afterwards (answered, declined, the bot deleted) × who asked (the chat, its work).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ToolCallContext, ToolOutcome } from '../../src/mms/run/mcp/appTools/types'
import { secretTools } from '../../src/mms/run/mcp/appTools/secrets'
import { SecretRequests } from '../../src/mms/secrets/SecretRequests'
import { SecretVault } from '../../src/mms/secrets/SecretVault'
import { createSecretToolHost } from '../../src/mms/secrets/secretToolHost'
import { botFixture, createBot, finish, flush, start, type BotFixture } from './botFixture'

const VALUE = 'made-up-weather-value-0042'
const HOME = 'bot-home'

let f: BotFixture
let botId: string
let dir: string
let requests: SecretRequests
let waitMs: number
type Turn = Awaited<ReturnType<typeof start>>

beforeEach(async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', reply: 'Hello.', commands: false })).botId
  dir = mkdtempSync(join(tmpdir(), 'mousse-bot-secret-'))
  waitMs = 600_000
  requests = new SecretRequests(new SecretVault({ profileRoot: dir, threadAlive: () => true }), Date.now, { waitMs: () => waitMs })
})
afterEach(() => {
  requests.dispose()
  f.close()
  rmSync(dir, { recursive: true, force: true })
})

const write = (text: string, id: string, node?: string) => f.bots.service.chatSend({ botId, text, clientRequestId: id, ...(node ? { from: { limit: 'full', node } } : {}) })
const running = () => f.store.laneActivations(botId, 'chat', ['running'])

/** The turn that answers the owner's message. */
async function asked(): Promise<Turn> {
  await write('What is the weather?', 'first')
  return start(f, running()[0]!.id)
}

/** The turn calls `secret_request`; `result` holds what it was told once it stops waiting. */
async function request(turn: Turn, signal = new AbortController().signal, label = 'Weather API key'): Promise<{ result?: ToolOutcome }> {
  const host = createSecretToolHost({ vault: new SecretVault({ profileRoot: dir, threadAlive: () => true }), requests, scratchRoot: dir })
  const tool = secretTools({ secrets: () => host, botHomeOf: () => HOME } as never).find((entry) => entry.name === 'secret_request')!
  const call: { result?: ToolOutcome } = {}
  void tool.handler({ label, reason: 'To read the forecast.' }, {
    caller: { threadId: turn.payload.threadId, runId: turn.payload.runId, provider: 'pi', accessLevel: 'lineage' },
    turn: { threadId: turn.payload.threadId, runId: turn.payload.runId, bot: turn.prepared.authority },
    toolCallId: 'secret', signal, transport: 'mcp'
  } as unknown as ToolCallContext).then((result) => { call.result = result })
  await flush()
  return call
}

const lateTurn = () => f.store.listActivations(botId).find((row) => row.idempotencyKey.startsWith('answer:secret:'))

describe("a bot's card while its owner writes to it", () => {
  it.each([
    ['while the card is open', async (turn: Turn) => {
      const call = await request(turn)
      expect(call.result).toBeUndefined()
      await write('What is it for?', 'second')
      await flush()
      return call
    }],
    ['from another device, a message that waits for a turn of its own', async (turn: Turn) => {
      const call = await request(turn)
      await write('What is it for?', 'second', 'n_phone')
      expect(f.store.laneActivations(botId, 'chat', ['queued'])).toHaveLength(1)
      await flush()
      return call
    }],
    ['before the bot asked, and not read yet', async (turn: Turn) => {
      await write('What is it for?', 'second')
      return request(turn)
    }]
  ])('%s: the call ends at once and the card stays open', async (_when, ask) => {
    const call = await ask(await asked())
    expect(call.result?.isError).toBeFalsy()
    expect(call.result?.text).toContain('your owner wrote to you in the chat')
    expect(requests.list(HOME)).toMatchObject([{ label: 'Weather API key', detached: true }])
  })

  it.each([
    ['answered', (id: string) => { requests.answer(HOME, id, VALUE, 'day') }, 'WEATHER_API_KEY'],
    ['declined', (id: string) => { requests.decline(HOME, id) }, 'declined your secret request for Weather API key']
  ])('%s later: one chat turn is told, after the reply', async (_how, end, told) => {
    const turn = await asked()
    await request(turn)
    await write('What is it for?', 'second')
    await flush()
    end(requests.list(HOME)[0]!.requestId)
    await flush()
    expect(lateTurn()?.status).toBe('queued')
    await finish(f, turn.payload, 'completed', { text: 'For the forecast.' })
    // The message the turn never read is answered too; the late answer has a turn of its own.
    for (let i = 0; i < 3 && lateTurn()?.status === 'queued'; i += 1) await finish(f, (await start(f, running()[0]!.id, f.store.lastMainDispatch(running()[0]!.id)!.n)).payload, 'completed', { text: 'For the forecast.' })
    const late = await start(f, lateTurn()!.id)
    expect(late.prepared.prompt).toContain(told)
    expect(late.prepared.prompt).not.toContain(VALUE)
    expect(requests.list(HOME)).toEqual([])
  })

  it.each([
    ['the answer first', ['answer', 'write'], undefined],
    ['the message first', ['write', 'answer'], 'your owner wrote to you in the chat']
  ])('a message and Save at the same moment, %s: the secret is kept and the bot is told once', async (_order, steps, told) => {
    const turn = await asked()
    const call = await request(turn)
    const id = requests.list(HOME)[0]!.requestId
    for (const step of steps) step === 'write' ? await write('What is it for?', 'second') : requests.answer(HOME, id, VALUE, 'day')
    await flush()
    expect(call.result?.text).toContain(told ?? 'WEATHER_API_KEY')
    expect(lateTurn() !== undefined).toBe(told !== undefined)
    expect(f.store.pendingWorkNotes(running()[0]!.id)).toHaveLength(1)
    expect(requests.list(HOME)).toEqual([])
  })

  it('two cards open: one message ends both waits, and each answer has its own turn', async () => {
    const turn = await asked()
    const calls = [await request(turn), await request(turn, undefined, 'Map API key')]
    await write('What are they for?', 'second')
    await flush()
    for (const call of calls) expect(call.result?.text).toContain('your owner wrote to you in the chat')
    const [weather, map] = requests.list(HOME)
    requests.answer(HOME, weather!.requestId, VALUE, 'day')
    requests.decline(HOME, map!.requestId)
    await flush()
    expect(f.store.laneActivations(botId, 'chat', ['queued']).map((row) => row.idempotencyKey)).toEqual([`answer:secret:${weather!.requestId}`, `answer:secret:${map!.requestId}`])
  })

  it('Stop after the message ended the wait: the card stays open and a later answer still reaches the bot', async () => {
    const turn = await asked()
    await request(turn)
    await write('Never mind', 'second')
    await flush()
    await f.bots.service.chatStop(botId, running()[0]!.id, 'local')
    await finish(f, turn.payload, 'interrupted')
    requests.answer(HOME, requests.list(HOME)[0]!.requestId, VALUE, 'day')
    await flush()
    expect(lateTurn()).toBeDefined()
  })

  it('a late answer whose turn waits when Mousse restarts still runs', async () => {
    const turn = await asked()
    await request(turn)
    await write('What is it for?', 'second')
    await flush()
    requests.answer(HOME, requests.list(HOME)[0]!.requestId, VALUE, 'day')
    await flush()
    await f.restart()
    for (let i = 0; i < 6 && lateTurn()?.status !== 'running'; i += 1) {
      const row = running()[0]
      if (!row) break
      await finish(f, (await start(f, row.id, f.store.lastMainDispatch(row.id)!.n)).payload, 'completed', { text: 'Done.' })
    }
    expect((await start(f, lateTurn()!.id)).prepared.prompt).toContain('WEATHER_API_KEY')
  })

  it('asked again while the card is open: one card, the new one', async () => {
    const turn = await asked()
    await request(turn)
    await write('Ask me again.', 'second')
    await flush()
    const first = requests.list(HOME)[0]!.requestId
    await request(turn)
    expect(requests.list(HOME)).toHaveLength(1)
    expect(requests.list(HOME)[0]!.requestId).not.toBe(first)
  })

  it('answered after the wait ran out: the bot is told as well', async () => {
    waitMs = 0
    const turn = await asked()
    const call = await request(turn)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(call.result?.text).toContain('Not answered yet')
    await finish(f, turn.payload, 'completed', { text: 'The card is open.' })
    requests.answer(HOME, requests.list(HOME)[0]!.requestId, VALUE, 'day')
    await flush()
    expect((await start(f, lateTurn()!.id)).prepared.prompt).toContain('WEATHER_API_KEY')
  })

  it('Stop while it waits still ends the card', async () => {
    const stop = new AbortController()
    const call = await request(await asked(), stop.signal)
    stop.abort()
    await flush()
    expect(call.result).toMatchObject({ isError: true })
    expect(requests.list(HOME)).toEqual([])
  })

  it("its work's request goes on waiting: a message in the chat does not reach the work", async () => {
    const work = await f.bots.activate({ botId, input: 'Read the forecast', clientRequestId: 'work' })
    const call = await request(await start(f, work.id))
    await write('Hello?', 'second')
    await flush()
    expect(call.result).toBeUndefined()
    expect(requests.list(HOME)[0]?.detached).toBeUndefined()
  })
})
