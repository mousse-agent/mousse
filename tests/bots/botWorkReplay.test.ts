import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BotEngine } from '../../src/mms/bots/activation/BotEngine'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { appToolRegistry, appTurn, fakeAppToolHost } from '../run/appToolsFixture'
import { botFixture, createBot, flush, runDispatch, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string
let memory: BotMemoryStore
const request = { title: 'Compare vacuums', brief: 'Compare three vacuums under £250.' }
const pick = { instanceId: 'pi:openrouter', model: 'some/model' }

beforeEach(async () => {
  f = botFixture()
  memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now })
  f.host.ownerAskMemory = memory
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', reply: 'Hi.' })).botId
  f.bots.setCustomSlot(botId, 'research', pick)
})
afterEach(() => f.close())

async function chat() {
  const { message } = await f.bots.service.chatSend({ botId, text: 'Compare vacuums; use my named model when asked.', clientRequestId: randomUUID() })
  const activationId = message.activationId!
  memory.append({ botId, activationId, kind: 'owner_msg', lane: 'chat', who: 'owner', sourceKey: 'bm:' + message.id, text: message.text })
  const [first, second] = f.bots.tools.ownerAsks!.save(botId, activationId, [request.brief, 'Do a second comparison.'], memory)
  return { message, ...(await start(f, activationId)), ask: first!.ask, otherAsk: second!.ask }
}

function caller(turn: Awaited<ReturnType<typeof start>> & { ask?: string }, ask = turn.ask) {
  const { payload, prepared } = turn
  const app = appToolRegistry(f.runs, fakeAppToolHost({ botRole: () => 'home' }).host, {
    bots: () => ({
      host: f.bots.tools,
      models: { pickable: async () => [{ ...pick, entry: 'OpenRouter', label: 'Model', efforts: ['low', 'high'] }] }
    })
  })
  app.turns.register(appTurn({ threadId: payload.threadId, runId: payload.runId, bot: prepared.authority }))
  return async (args: Record<string, unknown> = request, toolCallId = `mcp:${randomUUID()}`, tool = 'work_start') => {
    const input = tool === 'work_start' || tool === 'thread_create' ? { ask, ...args } : args
    const result = await app.registry.call(tool, input, app.request({ threadId: payload.threadId, runId: payload.runId, toolCallId }))
    expect(result.isError, result.text).toBeFalsy()
    return JSON.parse(result.text)
  }
}

describe('work_start through the production registry', () => {
  it('concurrent identical MCP requests start one piece of work', async () => {
    const call = caller(await chat())
    const [first, repeated] = await Promise.all([call(), call()])
    expect(repeated).toMatchObject({ runId: first.runId, replayed: true })
    expect(f.store.listActivations(botId).filter((row) => row.trigger.kind === 'work')).toHaveLength(1)
  })

  // Separate saved asks stay separate even when the runtime reuses its call ID.
  it.each([
    ['title', { title: 'Other comparison' }],
    ['brief', { brief: 'Compare battery packs instead.' }],
    ['level', { level: 'hard' }],
    ['model', { model: pick }],
    ['slot', { slot: 'research' }]
  ] as const)('a different %s starts different work', async (_name, change) => {
    const turn = await chat()
    const call = caller(turn)
    const id = `mcp:${randomUUID()}`
    const first = await call(request, id)
    expect((await call({ ...request, ...change, ask: turn.otherAsk }, id)).runId).not.toBe(first.runId)
  })

  // An unfinished attempt is retryable; replaying its replacement is still one attempt, even after boot recovery.
  it.each(['failed', 'stopped'] as const)('retries %s work and reuses the retry across a restart', async (ending) => {
    const turn = await chat()
    const call = caller(turn)
    const first = await call()
    if (ending === 'failed') await runDispatch(f, first.runId, 1, { status: 'failed' })
    else await f.bots.service.workStop(botId, first.runId)
    const retry = await call({ ...request, retryFrom: first.attempt })
    expect(retry.runId).not.toBe(first.runId)
    expect(retry.replayed).toBeUndefined()
    expect((await call()).runId).toBe(retry.runId)

    f.runs.markTerminal(turn.payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    f.bots.close()
    f.bots = new BotEngine(f.host)
    await f.bots.reconcileOnStartup()
    await flush()
    const dispatch = f.store.lastMainDispatch(turn.message.activationId!)!
    expect(dispatch.n).toBeGreaterThan(turn.payload.dispatchN)
    const next = await start(f, turn.message.activationId!, dispatch.n)
    expect((await caller(next, turn.ask)()).runId).toBe(retry.runId)
    expect(f.store.listActivations(botId).filter((row) => row.trigger.kind === 'work')).toHaveLength(2)
  })
})
