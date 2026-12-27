import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BotEngine } from '../../src/mms/bots/activation/BotEngine'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { botItem, saveBotItem } from '../../src/mms/bots/memory/items'
import { decideReview, pendingReviews } from '../../src/mms/bots/memory/itemReviews'
import { appToolRegistry, appTurn, fakeAppToolHost } from '../run/appToolsFixture'
import { botFixture, createBot, finish, flush, runDispatch, start, type BotFixture } from './botFixture'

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
  return { message, ...(await start(f, activationId)), ask: first!.ask, otherAsk: second!.ask, item: first!.item, otherItem: second!.item }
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
  return async (args: Record<string, unknown> = request, toolCallId = `mcp:${randomUUID()}`) => {
    const input = { kind: 'subagent', ask, ...args }
    const result = await app.registry.call('thread_create', input, app.request({ threadId: payload.threadId, runId: payload.runId, toolCallId }))
    expect(result.isError, result.text).toBeFalsy()
    return JSON.parse(result.text)
  }
}

describe('bot work through thread_create in the production registry', () => {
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
    else await f.bots.service.workStop(botId, first.runId, 'local')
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

describe('receiving a finding from another request', () => {
  function send(turn: Awaited<ReturnType<typeof chat>>) {
    const source = memory.append({ botId, kind: 'tool_result', who: 'tool', sourceKey: randomUUID(), external: true, text: 'Updated price: £270' })!
    const result = saveBotItem(memory, botId, {
      id: turn.otherItem, lane: 'run', activationId: 'research',
      evidence: { ask: turn.otherAsk, outside: true, found: { claim: 'The new price is £270.', source: `j${source}` } }
    })
    if ('error' in result) throw new Error(result.reason)
    const finding = result.evidence!.found!
    const item = () => botItem(memory, botId, turn.item)!
    const items = [`${turn.item}@${item().rev}`]
    expect(decideReview(memory, botId, turn.otherItem, turn.otherAsk, { finding, items })).toEqual({ finding, items })
    return { finding, pending: () => pendingReviews(memory, botId, item()).recheck.length }
  }

  async function read(turn: Awaited<ReturnType<typeof start>>, ref: string) {
    const { payload, prepared } = turn
    const app = appToolRegistry(f.runs, fakeAppToolHost().host, {
      botMemory: { memory, activationOf: f.bots.tools.activationOf, ownerAsks: f.bots.tools.ownerAsks }
    })
    app.turns.register(appTurn({ threadId: payload.threadId, runId: payload.runId, bot: prepared.authority }))
    const reply = await app.registry.call('memory_read', { ref, before: 0, after: 0 }, app.request({ threadId: payload.threadId, runId: payload.runId }))
    expect(reply.text).toContain('£270')
  }

  it.each(['unread', 'failed', 'revised', 'completed'])('a worker gets a reference and acknowledges it only after reading and committing (%s)', async (outcome) => {
    const turn = await chat()
    const work = await caller(turn)()
    const { finding, pending } = send(turn)
    const worker = await start(f, work.runId)
    expect(worker.prepared.preamble).toContain(`Recheck ${turn.item}@`)
    expect(worker.prepared.preamble).toContain(finding)
    expect(worker.prepared.preamble).not.toContain('£270')
    if (outcome !== 'unread') await read(worker, finding)
    if (outcome === 'revised') saveBotItem(memory, botId, { id: turn.item, lane: 'chat', note: 'Compare rentals now.' })
    expect(pending()).toBe(1)
    await finish(f, worker.payload, outcome === 'failed' ? 'failed' : 'completed', { text: 'Comparison updated.' })
    expect(pending()).toBe(outcome === 'completed' ? 0 : 1)
  })

  it('the owner chat gets a delivered item once and leaves it closed', async () => {
    const turn = await chat()
    saveBotItem(memory, botId, { id: turn.item, lane: 'chat', state: 'done' })
    const { finding, pending } = send(turn)
    await finish(f, turn.payload, 'completed', { text: 'Sent.' })
    const next = await chat()
    expect(next.prepared.preamble).toContain('Already delivered')
    await read(next, finding)
    await finish(f, next.payload, 'completed', { text: 'The price changed.' })
    expect(pending()).toBe(0)
    expect(botItem(memory, botId, turn.item)?.state).toBe('done')
    expect((await chat()).prepared.preamble ?? '').not.toContain('Recheck')
  })

  it('a stopped worker leaves no review for the next owner turn', async () => {
    const turn = await chat()
    const work = await caller(turn)()
    const { finding } = send(turn)
    await f.bots.service.workStop(botId, work.runId, 'local')
    await finish(f, turn.payload, 'completed', { text: 'Stopped.' })
    expect((await chat()).prepared.preamble ?? '').not.toContain(finding)
  })

  it('a finding that arrives mid-turn reaches only the assigned worker, and a rejected delivery can be offered again', async () => {
    const turn = await chat()
    const worker = await start(f, (await caller(turn)()).runId)
    const steer = worker.prepared.steer!
    steer.attached()
    const { finding, pending } = send(turn)
    expect(turn.prepared.steer?.peek() ?? '').not.toContain(finding)
    const first = steer.take()!
    expect(first.text).toContain(finding)
    expect(steer.peek()).toBeUndefined()
    steer.handedBack(first.token)
    const retry = steer.take()!
    expect(retry.text).toContain(finding)
    steer.accepted(retry.token)
    expect(steer.peek()).toBeUndefined()
    await read(worker, finding)
    expect(pending()).toBe(1)
    await finish(f, worker.payload, 'completed', { text: 'Updated.' })
    expect(pending()).toBe(0)
  })
})
