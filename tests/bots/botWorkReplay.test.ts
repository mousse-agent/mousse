import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BotEngine, REPLACED_REPORT_LINE, STALE_REPORT_LINE } from '../../src/mms/bots/activation/BotEngine'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { botItem, saveBotItem } from '../../src/mms/bots/memory/items'
import { decideReview, pendingReviews } from '../../src/mms/bots/memory/itemReviews'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { BotMcp, callForBot } from '../../src/mms/bots/mcp/BotMcp'
import { getDefaultSettings } from '../../src/shared/settings'
import { appToolRegistry, appTurn, fakeAppToolHost } from '../run/appToolsFixture'
import { compactDeclaration } from '../../src/mms/run/mcp/appTools/botCompactSchemas'
import { botFixture, createBot, finish, flush, payloadOf, runDispatch, showUpdatesAtOnce, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string
let memory: BotMemoryStore
const request = { title: 'Compare vacuums', brief: 'Compare three vacuums under £250.' }
const pick = { instanceId: 'pi:openrouter', model: 'some/model' }

beforeEach(async () => {
  showUpdatesAtOnce()
  f = botFixture()
  memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now })
  f.host.ownerAskMemory = memory
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', reply: 'Hi.' })).botId
  f.bots.setCustomSlot(botId, 'research', pick)
})
afterEach(() => f.close())

async function chat(...more: string[]) {
  const { message } = await f.bots.service.chatSend({ botId, text: 'Compare vacuums; use my named model when asked.', clientRequestId: randomUUID() })
  const activationId = message.activationId!
  memory.append({ botId, activationId, kind: 'owner_msg', lane: 'chat', who: 'owner', sourceKey: 'bm:' + message.id, text: message.text })
  const [first, second, third] = f.bots.tools.ownerAsks!.save(botId, activationId, [request.brief, 'Do a second comparison.', ...more], memory)
  return { message, ...(await start(f, activationId)), ask: first!.ask, thirdAsk: third?.ask, otherAsk: second!.ask, item: first!.item, otherItem: second!.item }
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
  it.each([false, true])('a report answers the saved request when a second message joins (read %s)', async (read) => {
    const turn = await chat()
    const steer = turn.prepared.steer!
    steer.attached()
    const { message } = await f.bots.service.chatSend({ botId, text: 'Write a birthday card.', clientRequestId: randomUUID() })
    expect(message.activationId).toBe(turn.payload.activationId)
    if (read) steer.accepted(steer.take()!.token)
    const first = await caller(turn)()
    await runDispatch(f, first.workId, 1, { text: 'The Miele wins.\n[ASK_COMPLETE]' })
    const report = f.bots.service.chatList(botId, { limit: 20 }).messages.find(row => row.activationId === first.workId)
    expect(report?.replyTo?.id).toBe(turn.message.id)
    if (!read) steer.accepted(steer.take()!.token)
    memory.append({ botId, activationId: turn.payload.activationId, kind: 'owner_msg', lane: 'chat', who: 'owner', sourceKey: 'bm:' + message.id, text: message.text })
    const second = await caller(turn)({ ask: undefined, title: 'Birthday', brief: message.text })
    await runDispatch(f, second.workId, 1, { text: 'Many happy returns!\n[ASK_COMPLETE]' })
    const card = f.bots.service.chatList(botId, { limit: 20 }).messages.find(row => row.activationId === second.workId)
    expect(card?.replyTo?.id).toBe(message.id)
  })

  it('work reads the owner’s own message, and is told which request it takes once the turn read several', async () => {
    const turn = await chat()
    const asked = async (args: Record<string, unknown>) => {
      const { workId } = await caller(turn)(args)
      return f.store.activation(workId)!.trigger as { input: string; asked?: string[] }
    }
    const alone = (await asked({ title: 'Compare vacuums', brief: undefined })).input
    expect(alone.startsWith(`${turn.message.text}\n`)).toBe(true)
    expect(alone).toContain('Compare vacuums')
    expect((await asked({ ask: turn.otherAsk, title: 'Second comparison', brief: 'Only cordless ones.' })).input).toContain('Only cordless ones.')
    const steer = turn.prepared.steer!
    steer.attached()
    const { message } = await f.bots.service.chatSend({ botId, text: 'Write a birthday card.', clientRequestId: randomUUID() })
    memory.append({ botId, activationId: message.activationId!, kind: 'owner_msg', lane: 'chat', who: 'owner', sourceKey: 'bm:' + message.id, text: message.text })
    steer.accepted(steer.take()!.token)
    // One that has not reached the turn yet is not part of what it hands out, now or once the turn reads it.
    await f.bots.service.chatSend({ botId, text: 'Separate: look up my train.', clientRequestId: randomUUID() })
    const pack = vi.spyOn(f.host.context!, 'runPreamble')
    const { input: one, asked: messages } = await asked({ ask: undefined, title: 'Birthday card', brief: undefined })
    expect(one).toContain('Birthday card')
    expect(one).not.toContain(turn.message.text)
    expect(one).not.toContain('Write a birthday card.')
    expect(messages).toEqual([message.id, turn.message.id])
    expect(pack.mock.calls.at(-1)![0].chat).toEqual({ turn: message.activationId, asked: messages })
  })

  it('only the owner chat can request a private worker in either profile', async () => {
    const turn = await chat()
    const schema = ({ payload, prepared }: Awaited<ReturnType<typeof start>>, role: 'chat' | 'work') => {
      const app = appToolRegistry(f.runs, fakeAppToolHost({ botRole: () => 'activation' }).host, { bots: () => ({ host: f.bots.tools }) })
      app.turns.register(appTurn({ threadId: payload.threadId, runId: payload.runId, bot: prepared.authority }))
      const tool = app.registry.listForThread(payload.threadId, payload.runId).find((tool) => tool.name === 'thread_create')!
      expect(tool).toBeDefined()
      for (const { inputSchema } of [tool, compactDeclaration(tool)!]) {
        expect(Object.hasOwn(inputSchema.properties!, 'worker')).toBe(role === 'chat')
      }
    }
    schema(turn, 'chat')
    const first = await caller(turn)()
    schema(await start(f, first.workId), 'work')
  })

  it('freezes the requested worker but reports the actual fresh fallback on every retry', async () => {
    const turn = await chat()
    const call = caller(turn)
    const prior = (await call()).workId
    const first = await call({ ...request, ask: turn.otherAsk, worker: prior })
    expect(first.worker).toBe('fresh')
    const saved = f.store.get('SELECT payload_json FROM bot_owner_ask_launches WHERE request_key = ?', first.attempt)
    expect(JSON.parse(String(saved?.payload_json))).toMatchObject({ worker: prior })
    expect(f.store.activation(first.workId)?.trigger).toMatchObject({ worker: prior })
    expect(f.store.activation(first.workId)?.threadId).not.toBe(f.store.activation(prior)?.threadId)
    const replay = await call({ ...request, ask: turn.otherAsk, worker: 'fresh', model: pick })
    expect(replay).toMatchObject({ workId: first.workId, worker: 'fresh', replayed: true })
    expect(replay.note).not.toContain('OpenRouter')
  })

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

describe('private worker admission', () => {
  async function available(...more: string[]) {
    f.host.workerIdle = () => true
    f.host.workerCompatible = () => true
    f.host.journal!.workerCaptured = ({ threadId, activationId }) => {
      const last = f.store.lastMainDispatch(activationId)
      return last?.runId ? { threadId, activationId, runId: last.runId, n: last.n } : undefined
    }
    const turn = await chat(...more)
    const call = caller(turn)
    const prior = (await call()).workId
    const a = await start(f, prior)
    f.store.markReadOutside(prior)
    await finish(f, a.payload, 'completed', { text: 'The Miele wins.\n[ASK_COMPLETE]' })
    expect(botItem(memory, botId, turn.item)?.state).toBe('done')
    const next = { ...request, ask: turn.otherAsk, worker: prior }
    return { turn, call, prior, a, next }
  }

  it('hands off history once, preserving separate runs, scratch, outside provenance and replay', async () => {
    const { call, prior, a, next } = await available()
    const second = await call(next)
    expect(second.worker).toBe(prior)
    expect(second.workId).not.toBe(prior)
    const b = await start(f, second.workId)
    expect(b.payload.threadId).toBe(a.payload.threadId)
    expect(b.payload.runId).not.toBe(a.payload.runId)
    expect(b.prepared.history).toBe('thread')
    expect(b.prepared.beforeBind!()).toHaveProperty('policy')
    expect(a.prepared.beforeBind!()).toHaveProperty('refused')
    expect(await f.bots.stopBotWork(a.payload, 'local')).toBe('changed')
    expect(f.bots.noteBotWork(a.payload, 'Earlier job only.', {})).toBe('changed')
    expect(f.store.activation(second.workId)?.status).toBe('running')
    expect(f.store.pendingWorkNotes(second.workId)).toEqual([])
    expect(b.prepared.workerPredecessorRunId).toBe(a.payload.runId)
    expect(b.prepared.scratch).not.toBe(a.prepared.scratch)
    expect(f.store.activation(second.workId)?.readOutside).toBe(true)
    expect(f.store.dispatchByRun(a.payload.runId)?.activationId).toBe(prior)
    expect(f.store.workThread(a.payload.threadId)?.activationId).toBe(second.workId)
    expect(await call({ ...next, worker: 'fresh' })).toMatchObject({ workId: second.workId, worker: prior, replayed: true })
  })

  it('refuses inherited history if permissions narrow before the next turn waits', async () => {
    const { call, prior, next } = await available()
    const second = await call(next)
    expect(second.worker).toBe(prior)
    const worker = await start(f, second.workId)
    await f.bots.tools.wakes!.wait!(botId, second.workId, { brief: 'Finish checking.', dueAt: new Date(f.clock.now + 60 * 60_000).toISOString() })
    f.bots.narrowGrant(botId, manifest => ({ ...manifest, tools: manifest.tools.filter(tool => tool !== 'write') }))
    await finish(f, worker.payload, 'completed', { text: 'Waiting.' })
    f.clock.now += 2 * 60 * 60_000
    await f.bots.deliverDueReminders()
    await flush()
    const payload = payloadOf(f, second.workId, 2)
    await f.bots.refresh(payload)
    expect(f.bots.prepare(payload)).toMatchObject({ code: 'bot_worker_changed' })
    expect(f.store.activation(second.workId)?.status).toBe('failed')
    expect(f.store.activation(prior)?.status).toBe('done')
  })

  it('a late note leaves the finished request alone and shows how to request its worker', async () => {
    const { turn, call, prior, next } = await available()
    const { threadId, runId } = turn.payload
    const app = appToolRegistry(f.runs, fakeAppToolHost({ botRole: () => 'home' }).host, { bots: () => ({ host: f.bots.tools }) })
    app.turns.register(appTurn({ threadId, runId, bot: turn.prepared.authority }))
    const result = await app.registry.call('thread_send', { runId: prior, intent: 'note', content: next.brief }, app.request({ threadId, runId, toolCallId: 'late-note' }))
    expect(result.isError, result.text).toBeFalsy()
    const { result: status, note } = JSON.parse(result.text)
    expect(status).toBe('ended')
    expect(note).toContain('thread_create')
    expect(note).toContain(`worker="${prior}"`)
    expect(f.store.pendingWorkNotes(prior)).toEqual([])
    expect(f.store.listActivations(botId).filter(row => row.trigger.kind === 'work')).toHaveLength(1)
    expect((await call(next)).worker).toBe(prior)
  })

  it('continues the same worker across three separate requests', async () => {
    const { turn, call, prior, a, next } = await available('Compare the warranty terms.')
    const second = await call(next)
    expect(second.worker).toBe(prior)
    const b = await start(f, second.workId)
    expect(b.payload.threadId).toBe(a.payload.threadId)
    expect(b.prepared.workerPredecessorRunId).toBe(a.payload.runId)
    expect(b.prepared.beforeBind!()).toHaveProperty('policy')
    await finish(f, b.payload, 'completed', { text: 'Comparison done.\n[ASK_COMPLETE]' })
    expect(botItem(memory, botId, turn.otherItem)?.state).toBe('done')
    const third = await call({ ...next, ask: turn.thirdAsk!, worker: second.workId })
    expect(third.worker).toBe(second.workId)
    const c = await start(f, third.workId)
    expect(c.prepared.workerPredecessorRunId).toBe(b.payload.runId)
    expect(c.prepared.history).toBe('thread')
    expect(c.payload.threadId).toBe(a.payload.threadId)
    expect(new Set([prior, second.workId, third.workId]).size).toBe(3)
  })

  it('checks access again when binding a claimed worker', async () => {
    const { call, prior, next } = await available()
    const second = await call(next)
    expect(second.worker).toBe(prior)
    const b = await start(f, second.workId)
    f.store.run('UPDATE bot_sandbox SET revision = revision + 1 WHERE bot_id = ?', botId)
    expect(b.prepared.beforeBind!()).toMatchObject({ code: 'bot_worker_changed' })
  })

  it('admits one of two competing asks and never changes either binding on replay', async () => {
    const { turn, call, prior, a, next } = await available('Compare the warranty terms.')
    const inputs = [next, { ...next, ask: turn.thirdAsk!, brief: 'Check the warranties.' }]
    const results = await Promise.all(inputs.map((args) => call(args)))
    expect(results.map((result) => result.worker).sort()).toEqual([prior, 'fresh'].sort())
    const threads = results.map((result) => f.store.activation(result.workId)!.threadId)
    expect(new Set(threads).size).toBe(2)
    expect(threads).toContain(a.payload.threadId)
    for (const [i, result] of results.entries()) {
      const worker = await start(f, result.workId)
      expect(worker.prepared.history).toBe(result.worker === prior ? 'thread' : 'none')
      await finish(f, worker.payload, 'completed', { text: 'Comparison done.\n[ASK_COMPLETE]' })
      expect(f.store.workThread(threads[i]!)?.activationId).toBe(result.workId)
    }
    f.runs.markTerminal(turn.payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    f.bots.close()
    f.bots = new BotEngine(f.host)
    await f.bots.reconcileOnStartup()
    await flush()
    const dispatch = f.store.lastMainDispatch(turn.payload.activationId)!
    const replay = caller(await start(f, turn.payload.activationId, dispatch.n))
    for (const [i, result] of results.entries()) {
      expect(await replay(inputs[i])).toMatchObject({ workId: result.workId, worker: result.worker, replayed: true })
      expect(f.store.activation(result.workId)?.threadId).toBe(threads[i])
    }
  })

  it.each(['fresh', 'capturing', 'busy', 'account', 'forget', 'sandbox', 'unsettled', 'missing report', 'missing scope', 'changed model'])('isolates the request when reuse is unsafe or unwanted (%s)', async (why) => {
    const { call, prior, a, next } = await available()
    if (why === 'fresh') next.worker = 'fresh'
    if (why === 'capturing') f.host.journal!.workerCaptured = () => undefined
    if (why === 'busy') f.host.workerIdle = () => false
    if (why === 'account') f.host.workerCompatible = () => false
    if (why === 'forget') f.store.db.transaction(() => f.store.endSessions(botId))
    if (why === 'sandbox') f.store.run('UPDATE bot_sandbox SET revision = revision + 1 WHERE bot_id = ?', botId)
    if (why === 'unsettled') f.store.run('UPDATE bot_dispatches SET child_group = 42, exit_at = NULL WHERE activation_id = ?', prior)
    if (why === 'missing report') f.store.run('DELETE FROM bot_messages WHERE id = ?', `bm_${prior}_d1`)
    if (why === 'missing scope') f.store.run("UPDATE bot_dispatches SET prompt_json = json_remove(prompt_json, '$.workerScope') WHERE activation_id = ?", prior)
    if (why === 'changed model') f.candidates[0] = { ...pick, model: 'another/model' }
    const second = await call(next)
    expect(second.worker).toBe('fresh')
    const b = await start(f, second.workId)
    expect(b.payload.threadId).not.toBe(a.payload.threadId)
    expect(b.prepared.history).toBe('none')
    expect(f.store.workThread(a.payload.threadId)?.activationId).toBe(prior)
  })

  it('clears the predecessor if a Forget arrives after the claim but before the first start', async () => {
    const { call, prior, next } = await available()
    const second = await call(next)
    expect(second.worker).toBe(prior)
    const payload = payloadOf(f, second.workId)
    f.store.db.transaction(() => f.store.endSessions(botId))
    expect(f.bots.prepare(payload)).toMatchObject({ code: 'bot_session_ended' })
    f.runs.markTerminal(payload.runId, 'cancelled', { error: 'bot_session_ended' })
    f.bots.settle(payload, {})
    await flush()
    const b = await start(f, second.workId, 2)
    expect(b.prepared.history).toBe('cleared')
    expect(b.prepared.workerPredecessorRunId).toBeUndefined()
    expect(f.cleared).toContain(b.payload.threadId)
  })

  it('offers the prior worker to a later owner message and checks availability again before admission', async () => {
    const { turn, prior } = await available()
    await finish(f, turn.payload, 'completed', { text: 'Done.' })
    const preamble = vi.spyOn(f.host.context!, 'chatPreamble')
    const later = await chat()
    expect(preamble.mock.calls.at(-1)?.[0].work?.workers).toEqual([{ workId: prior, title: request.title }])
    f.host.workerIdle = () => false
    expect((await caller(later)({ ...request, worker: prior })).worker).toBe('fresh')
  })

  it('still offers it after several runs nobody asked for, such as a schedule\'s', async () => {
    const { turn, prior } = await available()
    await finish(f, turn.payload, 'completed', { text: 'Done.' })
    for (const n of [1, 2, 3]) {
      f.clock.now += 60_000
      const run = await f.bots.activate({ botId, input: 'Check the build', clientRequestId: `run-${n}` })
      await finish(f, (await start(f, run.id)).payload, 'completed', { text: 'Fine.' })
    }
    const preamble = vi.spyOn(f.host.context!, 'chatPreamble')
    await chat()
    expect(preamble.mock.calls.at(-1)?.[0].work?.workers).toEqual([{ workId: prior, title: request.title }])
  })

  it('retains the original predecessor across another turn of the new request', async () => {
    const { call, next, a } = await available()
    const second = await call(next)
    const b = await start(f, second.workId)
    await finish(f, b.payload, 'failed', { outcome: { error: '[provider_turn_cap] Claude Code reached the most steps one turn may take.' } })
    const again = await start(f, second.workId, 2)
    expect(again.prepared.history).toBe('thread')
    expect(again.prepared.workerPredecessorRunId).toBe(a.payload.runId)
  })

  it('rolls back a claim when the new dispatch cannot be journaled', async () => {
    const { call, next, a, prior } = await available()
    const held = vi.spyOn(f.store, 'claimWorker')
    f.journalFails.append = true
    await call(next)
    expect(held).toHaveReturnedWith(true)
    expect(f.store.workThread(a.payload.threadId)?.activationId).toBe(prior)
    expect(f.store.workerRuns(botId, a.payload.threadId)?.map(run => run.activationId)).toEqual([prior])
  })

  it('rechecks local access during provider setup', async () => {
    const { call, next } = await available()
    const second = await call(next)
    const b = await start(f, second.workId)
    expect(b.prepared.beforeBind!()).toHaveProperty('policy')
    f.store.run('UPDATE bot_sandbox SET revision = revision + 1 WHERE bot_id = ?', botId)
    expect(b.prepared.beforeBind!()).toHaveProperty('refused')
  })
})

/** The other ask of `turn` finds something new, and gives it to the first one to recheck. */
function send(turn: Awaited<ReturnType<typeof chat>>) {
  const finding = find(turn, 'The new price is £270.', 'Updated price: £270')
  const item = () => botItem(memory, botId, turn.item)!
  const items = [`${turn.item}@${item().rev}`]
  expect(decideReview(memory, botId, turn.otherItem, turn.otherAsk, { finding, items })).toEqual({ finding, items })
  return { finding, pending: () => pendingReviews(memory, botId, item()).recheck.length }
}

function find(turn: Awaited<ReturnType<typeof chat>>, claim: string, text: string, supersedes?: string) {
  const source = memory.append({ botId, kind: 'tool_result', who: 'tool', sourceKey: randomUUID(), external: true, text })!
  const result = saveBotItem(memory, botId, {
    id: turn.otherItem, lane: 'run', activationId: 'research',
    evidence: { ask: turn.otherAsk, outside: true, found: { claim, source: `j${source}`, ...(supersedes ? { supersedes } : {}) } }
  })
  if ('error' in result) throw new Error(result.reason)
  return result.evidence!.found!
}

/** The memory and item tools as `turn` calls them. */
function use({ payload, prepared }: Awaited<ReturnType<typeof start>>) {
  const app = appToolRegistry(f.runs, fakeAppToolHost({ botRole: () => 'home' }).host, {
    botMemory: { memory, activationOf: f.bots.tools.activationOf, ownerAsks: f.bots.tools.ownerAsks }
  })
  app.turns.register(appTurn({ threadId: payload.threadId, runId: payload.runId, bot: prepared.authority }))
  return (tool: string, args: Record<string, unknown>) => app.registry.call(tool, args, app.request({ threadId: payload.threadId, runId: payload.runId, toolCallId: `mcp:${randomUUID()}` }))
}

async function read(turn: Awaited<ReturnType<typeof start>>, ref: string) {
  expect((await use(turn)('memory_read', { ref, before: 0, after: 0 })).text).toContain('£270')
}

/** A crash and a start, whose recovery reads the memory in the database it opened, as in the app. */
const restart = async () => {
  Object.defineProperty(f.host, 'ownerAskMemory', { configurable: true, get: () => {
    if (memory.db !== f.host.store.db) memory = new BotMemoryStore({ db: f.host.store.db, clock: () => f.clock.now })
    return memory
  } })
  await f.restart({ crashed: true })
}

describe('receiving a finding from another request', () => {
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

/**
 * A finding given to a request whose work waits. It starts nothing: the work gets it in the turn its own wait leads to,
 * once, and settles it by reading it in a turn that commits. Until then the owner's chat does not take it over.
 */
describe('a finding that lands while the request waits', () => {
  type Chat = Awaited<ReturnType<typeof chat>>
  interface Waiting { turn: Chat; work: string; go: () => Promise<unknown> }
  const HOUR = 60 * 60_000
  const time = async (work: string) => {
    await f.bots.tools.wakes!.wait!(botId, work, { brief: 'Check the shop again.', dueAt: new Date(f.clock.now + HOUR).toISOString() })
    return async () => {
      f.clock.now += 2 * HOUR
      await f.bots.deliverDueReminders()
    }
  }
  const question = (work: string) => {
    f.bots.askOwner(botId, work, [{ spec: { question: 'Which shop?', choices: [{ label: 'A' }, { label: 'B' }] } }])
    const questionId = f.store.workQuestion(work)!.id
    return () => f.bots.service.answerQuestion({ botId, questionId, choice: 'A', clientRequestId: randomUUID() })
  }
  const WAITS: Record<string, (work: string, worker: Awaited<ReturnType<typeof start>>) => (() => Promise<unknown>) | Promise<() => Promise<unknown>>> = {
    'a time': time,
    'a thread': async (work) => {
      let state: 'running' | 'idle' = 'running'
      f.host.wakeThread = () => ({ state, lastRun: { status: 'completed' } })
      await f.bots.tools.wakes!.wait!(botId, work, { brief: 'Read what it found.', event: { kind: 'thread', threadId: 'other' } })
      return async () => {
        state = 'idle'
        f.clock.now += 3 * 60_000
        await f.bots.maintain()
      }
    },
    'an answer': question,
    'a permission': (work) => {
      const wall = f.store.db.transaction(() => (f.bots as any).wallInTransaction(work, ['running'], { dispatchN: 1, kind: 'escalate', permission: { tool: 'shell' }, reason: 'Run the check' }))
      return () => f.bots.answerAsk(botId, wall.escalation.id, 'allow')
    },
    'Send': async (_work, worker) => {
      await callForBot({ bot: worker.prepared.authority, mcp: f.host.mcp!, name: 'Mail__send', args: {}, toolCallId: 'send-1', signal: new AbortController().signal })
      // The finding itself ends this wait: the card was made before it, so it is withdrawn unsent.
      return async () => expect(f.store.all('SELECT status FROM bot_actions')).toEqual([{ status: 'withdrawn' }])
    },
    'more room': (_work, worker) => {
      for (let i = 0; i < 4; i += 1) worker.prepared.authority.counters.charge('request')
      return () => f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'allow')
    }
  }
  /** A mail server whose Send asks the owner first. */
  const mail = () => {
    const tool = { installationId: 'mail', configRevision: '1', toolName: 'send', name: 'Mail__send', providerName: 'mail_send', inputSchema: { type: 'object', properties: {} } }
    const server = { installationId: 'mail', serverName: 'Mail', configDigest: '1', failing: false, tools: [tool] }
    f.host.settings = { get: () => getDefaultSettings(), set: () => undefined } as never
    f.host.mcp = new BotMcp({
      enabled: () => true, manager: { callTool: async () => ({ content: [] }) } as never,
      catalog: { ensure: async () => undefined, listed: () => true, listing: () => [tool], servers: () => [server] } as never
    })
    const manifest = { ...f.store.activeGrant(botId)!.manifest, mcp: [{ serverId: 'mail', tool: 'send', level: 'asks_first' as const }] }
    f.store.approve(botId, botManifestDigest(manifest), manifest)
  }
  const dispatches = (work: string) => f.store.dispatches(work).length
  const settled = async () => {
    await f.bots.maintain()
    await f.bots.deliverDueReminders()
    await flush()
  }
  const go = async (waiting: Waiting) => {
    await waiting.go()
    await flush()
  }
  async function waiting(kind = 'a time'): Promise<Waiting> {
    if (kind === 'more room') f.bots.narrowGrant(botId, (manifest) => ({ ...manifest, budget: { ...manifest.budget, maxTurns: 3 } }))
    if (kind === 'Send') mail()
    const turn = await chat()
    const work = (await caller(turn)()).workId as string
    const worker = await start(f, work)
    const ready = await WAITS[kind]!(work, worker)
    await finish(f, worker.payload, kind === 'more room' ? 'interrupted' : 'completed', { text: 'So far: two shops.', ...(kind === 'more room' ? { outcome: { interruptedBy: 'bot_wall' } } : {}) })
    expect(['blocked', 'waiting_grant']).toContain(f.store.activation(work)?.status)
    return { turn, work, go: ready }
  }

  it.each(Object.keys(WAITS))('work that waits for %s gets it once, when that wait is over', async (kind) => {
    const wait = await waiting(kind)
    const { turn, work } = wait
    const { finding, pending } = send(turn)
    await finish(f, turn.payload, 'completed', { text: 'On it.' })
    const next = await chat()
    expect(next.prepared.preamble ?? '').not.toContain(finding)
    await finish(f, next.payload, 'completed', { text: 'Still on it.' })
    const all = f.store.listActivations(botId).length
    await settled()
    expect(dispatches(work)).toBe(kind === 'Send' ? 2 : 1)
    await go(wait)
    const worker = await start(f, work, 2)
    worker.prepared.steer!.attached()
    expect(worker.prepared.preamble!.split(finding)).toHaveLength(2)
    expect(worker.prepared.steer!.peek() ?? '').not.toContain(finding)
    expect(worker.prepared.preamble).not.toContain('£270')
    await read(worker, finding)
    await read(worker, finding)
    expect(pending()).toBe(1)
    await finish(f, worker.payload, 'completed', { text: 'The Bosch wins.\n[ASK_COMPLETE]' })
    expect(pending()).toBe(0)
    await settled()
    expect(dispatches(work)).toBe(2)
    expect(f.store.listActivations(botId)).toHaveLength(all)
    expect(botItem(memory, botId, turn.item)?.state).toBe('done')
    expect((await chat()).prepared.preamble ?? '').not.toContain(finding)
  })

  const offered = async (work: string, n: number) => (await start(f, work, n)).prepared.preamble ?? ''
  const replace = (turn: Chat, old: string) => {
    const finding = find(turn, 'The new price is £270 again.', 'Second update: £270', old)
    return { finding, give: (items: string[]) => expect(decideReview(memory, botId, turn.otherItem, turn.otherAsk, { finding, items })).toEqual({ finding, items }) }
  }
  const at = (turn: Chat) => `${turn.item}@${botItem(memory, botId, turn.item)!.rev}`

  it.each(['a time', 'an answer'])('a crash during a wait for %s, and one after the read, lose nothing and repeat nothing settled', async (kind) => {
    const wait = await waiting(kind)
    const { turn, work } = wait
    const { finding, pending } = send(turn)
    await finish(f, turn.payload, 'completed', { text: 'On it.' })
    await restart()
    await settled()
    expect(dispatches(work)).toBe(1)
    await go(wait)
    const cut = await start(f, work, 2)
    expect(cut.prepared.preamble).toContain(finding)
    await read(cut, finding)
    await restart()
    await settled()
    expect(pending()).toBe(1)
    const n = f.store.lastMainDispatch(work)!.n
    expect(n).toBe(3)
    const again = await start(f, work, n)
    expect(again.prepared.preamble).toContain(finding)
    // The cut-off turn's callbacks come after its end: they settle nothing.
    f.bots.settle(cut.payload, { text: 'Late.' })
    await expect(use(cut)('memory_read', { ref: finding, before: 0, after: 0 })).rejects.toThrow('earlier turn')
    await finish(f, again.payload, 'completed', { text: 'Not read yet.' })
    expect(pending()).toBe(1)
  })

  it('a wait that ended while Mousse was down goes on once, with the finding', async () => {
    const { turn, work } = await waiting()
    const { finding } = send(turn)
    await finish(f, turn.payload, 'completed', { text: 'On it.' })
    f.clock.now += 2 * HOUR
    await restart()
    await settled()
    expect(dispatches(work)).toBe(2)
    expect(await offered(work, 2)).toContain(finding)
  })

  it.each([['given on', true], ['found to change nothing here', false]])('a finding replaced during the wait: only the new one counts, once it is %s', async (_name, given) => {
    const wait = await waiting()
    const { turn, work } = wait
    const { finding: old, pending } = send(turn)
    const next = replace(turn, old)
    expect(pending()).toBe(0)
    next.give(given ? [at(turn)] : [])
    await go(wait)
    const text = await offered(work, 2)
    expect(text).not.toContain(old)
    expect(text.includes(next.finding)).toBe(given)
  })

  it('a replacement decided only after the work went on reaches it at its next step', async () => {
    const wait = await waiting()
    const { turn, work } = wait
    const { finding: old } = send(turn)
    const next = replace(turn, old)
    await go(wait)
    const worker = await start(f, work, 2)
    expect(worker.prepared.preamble ?? '').not.toContain('Recheck')
    worker.prepared.steer!.attached()
    next.give([at(turn)])
    expect(worker.prepared.steer!.take()?.text).toContain(next.finding)
  })

  it('work that read one of two findings and waits again gets only the other after that', async () => {
    const wait = await waiting()
    const { turn, work } = wait
    const { finding: first, pending } = send(turn)
    const { finding: second } = send(turn)
    await go(wait)
    const worker = await start(f, work, 2)
    await read(worker, first)
    const again = await time(work)
    await finish(f, worker.payload, 'completed', { text: 'Waiting for the shop.' })
    expect(f.store.activation(work)).toMatchObject({ status: 'blocked', endReason: 'waiting' })
    expect(pending()).toBe(1)
    await again()
    await flush()
    const text = await offered(work, 3)
    expect(text).toContain(second)
    expect(text).not.toContain(`${first}.`)
  })

  it('Pause holds it past the end of the wait, until Resume', async () => {
    const wait = await waiting()
    const { finding } = send(wait.turn)
    await finish(f, wait.turn.payload, 'completed', { text: 'On it.' })
    f.bots.service.pause(botId)
    await go(wait)
    await settled()
    expect(dispatches(wait.work)).toBe(1)
    await f.bots.service.resume(botId)
    await flush()
    expect(await offered(wait.work, 2)).toContain(finding)
  })

  it('names the item as the owner changed it during the wait', async () => {
    const wait = await waiting()
    const { finding } = send(wait.turn)
    saveBotItem(memory, botId, { id: wait.turn.item, lane: 'chat', note: 'Compare rentals now.' })
    await go(wait)
    expect(await offered(wait.work, 2)).toContain(`Recheck ${at(wait.turn)} against ${finding}`)
  })

  it.each<[string, boolean, (wait: Waiting) => unknown]>([
    ['Stop', true, ({ work }) => f.bots.service.workStop(botId, work, 'local')],
    ['Forget of the request', true, ({ turn }) => {
      memory.forget(botId, { refs: [`j${f.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${turn.message.id}`)!.seq as number}`], by: 'owner_ui' })
      f.bots.afterForget()
    }],
    ['Withdrawing the bot\'s permissions', false, () => f.bots.revoke(botId)]
  ])('%s during the wait ends it: nothing starts when the time comes, and nobody else takes the finding', async (_name, chats, change) => {
    const wait = await waiting()
    const { finding } = send(wait.turn)
    await finish(f, wait.turn.payload, 'completed', { text: 'On it.' })
    const all = f.store.listActivations(botId).length
    await change(wait)
    await go(wait)
    await settled()
    expect(dispatches(wait.work)).toBe(1)
    expect(f.store.listActivations(botId)).toHaveLength(all)
    if (chats) expect((await chat()).prepared.preamble ?? '').not.toContain(finding)
  })

  it.each(['a time', 'an answer'])('a narrower grant arrives just before work parks for %s', async (kind) => {
    const turn = await chat()
    const work = (await caller(turn)()).workId
    const worker = await start(f, work)
    const ready = await WAITS[kind]!(work, worker)
    const original = f.store.activeGrant(botId)!
    f.bots.narrowGrant(botId, manifest => ({ ...manifest, tools: manifest.tools.filter(tool => tool !== 'write') }))
    const current = f.store.activeGrant(botId)!
    expect(current.digest).not.toBe(original.digest)
    expect(f.store.activation(work)?.grantDigest).toBe(original.digest)
    await finish(f, worker.payload, 'completed', { text: 'Waiting.' })
    const { finding, pending } = send(turn)
    await settled()
    expect(dispatches(work)).toBe(1)
    await ready()
    await flush()
    expect(f.store.activation(work)).toMatchObject({ status: 'running', grantDigest: current.digest })
    expect(f.store.dispatch(work, 1)?.policyDigest).toBe(original.digest)
    expect(f.store.dispatch(work, 2)?.policyDigest).toBe(current.digest)
    const resumed = await start(f, work, 2)
    expect(resumed.prepared.policy.tools!.allow).not.toContain('write')
    expect(resumed.prepared.preamble).toContain(finding)
    await read(resumed, finding)
    await finish(f, resumed.payload, 'completed', { text: 'Rechecked.' })
    expect(pending()).toBe(0)
  })

  it('goes on under permissions narrowed during the wait; a turn whose permissions change while it reads settles nothing', async () => {
    const without = (gone: string) => f.bots.narrowGrant(botId, (manifest) => ({ ...manifest, tools: manifest.tools.filter((tool) => tool !== gone) }))
    const wait = await waiting()
    const { finding, pending } = send(wait.turn)
    without('shell')
    await go(wait)
    const worker = await start(f, wait.work, 2)
    expect(worker.prepared.preamble).toContain(finding)
    await read(worker, finding)
    without('write')
    await finish(f, worker.payload, 'completed', { text: 'Updated.' })
    expect(pending()).toBe(1)
  })

  it.each([['the finding', true], ['something else', false]])('Forget of %s during the wait', async (_name, gone) => {
    const wait = await waiting()
    const { finding, pending } = send(wait.turn)
    const other = memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', sourceKey: 'bm:other', text: 'My cat is called Tom.' })!
    memory.forget(botId, { refs: [gone ? finding : `j${other}`], by: 'owner_ui' })
    f.bots.afterForget()
    await go(wait)
    const worker = await start(f, wait.work, 2)
    expect((worker.prepared.preamble ?? '').includes(finding)).toBe(!gone)
    if (gone) return
    await read(worker, finding)
    await finish(f, worker.payload, 'completed', { text: 'Updated.' })
    expect(pending()).toBe(0)
  })
})

/**
 * What work did when its report says the request is done. What can make that report out of date: a finding given to it
 * (read or not, before or after its turn ended), a claim it cites (current, replaced), the owner's words (a note, a new
 * wording, taken in or not), and a newer attempt. Only a recorded one holds the request open. A report out of date by one
 * is held back and the work writes it again once; what is still out of date then is posted as not final, never as the answer.
 */
describe('finishing a saved request', () => {
  const REPORT = 'The Miele wins.'
  type Chat = Awaited<ReturnType<typeof chat>>
  type Worker = Awaited<ReturnType<typeof start>>
  const done = `${REPORT}\n[ASK_COMPLETE]`
  const state = (turn: Chat) => botItem(memory, botId, turn.item)!.state
  /** Everything the chat shows with the report's words, or of the work once it ended. */
  const shown = () => f.bots.service.chatList(botId, { limit: 100 }).messages.filter((message) => message.kind === 'run_report' || message.text.includes(REPORT)).map((message) => message.text)
  const notFinal = `${STALE_REPORT_LINE}\n\n${REPORT}`
  const turns = (work: string) => f.store.dispatches(work).filter((dispatch) => dispatch.kind !== 'consult').length
  const recent = (work: string) => f.bots.tools.work.list(botId).recent.find((item) => item.workId === work)?.report
  const listed = async (turn: Chat) => (await use(turn)('item_list', {})).text
  const reports = () => f.bots.service.chatList(botId, { limit: 100 }).messages.filter((message) => message.kind === 'run_report').map((message) => message.text)
  const cite = async (turn: Chat, worker: Worker, source: string, supersedes?: string) => {
    const saved = await use(worker)('item_save', { id: turn.item, reliesOn: { claim: 'It costs what the shop says.', source, ...(supersedes ? { supersedes } : {}) } })
    expect(saved.isError, saved.text).toBeFalsy()
    return JSON.parse(saved.text).evidence.reliesOn as string
  }
  const reword = (turn: Chat, activationId = turn.message.activationId!) => {
    f.clock.now += 1_000
    saveBotItem(memory, botId, { id: turn.item, lane: 'chat', activationId, inConversation: true, text: 'Compare three cordless vacuums.' })
  }
  /** The words of a run that already ended, as the executor hands them over after its end. */
  const lastWords = async (worker: Worker) => {
    f.bots.settle(worker.payload, { text: done })
    await flush()
  }
  async function working() {
    const turn = await chat()
    const { runId, attempt } = await caller(turn)()
    return { turn, worker: await start(f, runId), work: runId as string, attempt: attempt as string }
  }

  it.each<[string, (turn: Chat, worker: Worker, work: string) => Promise<unknown> | void]>([
    ['nothing changed', () => {}],
    ['another request found something nobody connected to it', (turn) => { find(turn, 'The shop closes at six.', 'Open until six') }],
    ['it read the finding it was given and then saved what it now relies on', async (turn, worker) => {
      worker.prepared.steer!.attached()
      const { finding } = send(turn)
      worker.prepared.steer!.accepted(worker.prepared.steer!.take()!.token)
      await read(worker, finding)
      await cite(turn, worker, finding)
    }],
    ['it moved its claim to the newer finding', async (turn, worker) => {
      const first = find(turn, 'It costs £240.', '£240')
      const claim = await cite(turn, worker, first)
      await cite(turn, worker, find(turn, 'It costs £250.', '£250', first), claim)
    }],
    ['it took in the note that came with the new wording', (turn, worker, work) => {
      worker.prepared.steer!.attached()
      f.bots.noteWork(botId, work, 'Cordless ones only.', turn.message.activationId!)
      worker.prepared.steer!.accepted(worker.prepared.steer!.take()!.token)
      // The wording is saved after the work read the note: both are the same turn's correction.
      reword(turn)
    }]
  ])('closes it when %s', async (_name, change) => {
    const { turn, worker, work } = await working()
    await change(turn, worker, work)
    await finish(f, worker.payload, 'completed', { text: done })
    expect(shown()).toEqual([REPORT])
    expect(state(turn)).toBe('done')
    expect(turns(work)).toBe(1)
    await restart()
    expect(shown()).toEqual([REPORT])
  })

  // `then`: what a second report that did nothing about the change is, once.
  it.each<[string, 'open' | 'done', (turn: Chat, worker: Worker) => Promise<(() => void) | void> | void]>([
    ['it never read the finding it was given', 'open', (turn) => { send(turn) }],
    ['a finding was given to it while its report was on the way', 'open', (turn) => () => { send(turn) }],
    ['a finding it cites was replaced', 'open', async (turn, worker) => {
      const first = find(turn, 'It costs £240.', '£240')
      await cite(turn, worker, first)
      return () => { find(turn, 'It costs £250.', '£250', first) }
    }],
    // The turn that writes it again starts after the owner's words and is told of them: its report answers them.
    ['the owner changed what they asked for', 'done', (turn) => { reword(turn) }],
    ['the owner added something after its turn ended', 'done', (turn, { payload }) => () => { f.store.addWorkNote(payload.activationId, botId, 'Cordless ones only.', turn.message.id) }]
  ])('holds the report back and has it written again once when %s', async (_name, then, change) => {
    const { turn, worker, work } = await working()
    const late = await change(turn, worker)
    // The run has ended and its last words are still on their way: where a change can come between them.
    if (late) f.runs.markTerminal(worker.payload.runId, 'completed')
    else await finish(f, worker.payload)
    late?.()
    await lastWords(worker)
    expect(shown()).toEqual([])
    expect(state(turn)).toBe('building')
    const prompt = f.store.dispatch(work, 2)!.prompt.text
    expect(prompt).toContain('was not sent to the owner')
    expect(prompt).not.toContain('already sent')
    expect(prompt).not.toContain('Your own chat passed on')
    const again = await start(f, work, 2)
    await finish(f, again.payload, 'completed', { text: done })
    // A change nobody dealt with never starts a third turn.
    expect(turns(work)).toBe(2)
    expect(shown()).toEqual([then === 'open' ? notFinal : REPORT])
    expect(recent(work)).toBe(shown()[0]!.replace(/\s+/g, ' '))
    expect(state(turn)).toBe(then === 'open' ? 'building' : 'done')
    if (then === 'open') expect(await listed(turn)).toContain('recheck it before you close it')
    await restart()
    expect(shown()).toHaveLength(1)
  })

  it.each([['with', done], ['without', REPORT]])('posts only the report it wrote after it read the finding, %s its marker before', async (_name, first) => {
    const { turn, worker, work } = await working()
    const { finding } = send(turn)
    f.chips.set(`${work}:d1`, [{ icon: 'web', text: 'searched the shops' }])
    await finish(f, worker.payload, 'completed', { text: first })
    expect(shown()).toEqual([])
    const again = await start(f, work, 2)
    expect(again.prepared.preamble).toContain(finding)
    await read(again, finding)
    await finish(f, again.payload, 'completed', { text: 'The Bosch wins at £270.\n[ASK_COMPLETE]' })
    expect(shown()).toEqual(['The Bosch wins at £270.'])
    // What the first turn did shows on the one report.
    expect(f.store.message(`bm_${work}_d2`)!.chips.map((chip) => chip.text)).toEqual(['searched the shops'])
    expect(state(turn)).toBe('done')
  })

  it('a report without its marker that is still out of date is not posted as the answer either', async () => {
    const { turn, worker, work } = await working()
    send(turn)
    await finish(f, worker.payload, 'completed', { text: REPORT })
    await finish(f, (await start(f, work, 2)).payload, 'completed', { text: REPORT })
    expect(shown()).toEqual([notFinal])
    expect(state(turn)).toBe('building')
    expect(await listed(turn)).toContain('recheck it before you close it')
  })

  it('does not send it back for a correction only another request can settle, and says it is not final', async () => {
    const { turn, worker, work } = await working()
    const { finding } = send(turn)
    await read(worker, finding)
    find(turn, 'The total includes delivery.', 'Delivery included', finding)
    await finish(f, worker.payload, 'completed', { text: done })
    expect(turns(work)).toBe(1)
    expect(shown()).toEqual([notFinal])
    expect(state(turn)).toBe('building')
    expect(await listed(turn)).toContain('recheck it before you close it')
  })

  it('what comes in after the work ended marks its late report as not final', async () => {
    const { turn, worker, work } = await working()
    await finish(f, worker.payload)
    send(turn)
    await lastWords(worker)
    expect(shown()).toEqual([notFinal])
    expect(turns(work)).toBe(1)
    expect(state(turn)).toBe('building')
    await lastWords(worker)
    await restart()
    expect(shown()).toEqual([notFinal])
  })

  it.each<[string, (work: string, turn: Chat) => Promise<unknown>]>([
    ['the owner stopped it before it wrote another', (work) => f.bots.service.workStop(botId, work, 'local')],
    ['the owner stopped it as it wrote another', async (work) => {
      const { payload } = await start(f, work, 2)
      await f.bots.service.workStop(botId, work, 'local')
      await finish(f, payload, 'interrupted')
    }],
    ['its second turn failed', async (work) => finish(f, (await start(f, work, 2)).payload, 'failed')],
    ['its second turn wrote nothing', async (work) => finish(f, (await start(f, work, 2)).payload, 'completed', { text: '' })],
    ['its second turn said only its marker', async (work, turn) => {
      const again = await start(f, work, 2)
      await read(again, `j${memory.db.statement("SELECT MAX(seq) AS seq FROM bot_journal WHERE source_key GLOB 'evidence:*'").get()!.seq}`)
      await finish(f, again.payload, 'completed', { text: '[ASK_COMPLETE]' })
      expect(await listed(turn)).toContain('recheck it before you close it')
    }]
  ])('posts the report it held back once, as not final, when %s', async (_name, end) => {
    const { turn, worker, work } = await working()
    send(turn)
    await finish(f, worker.payload, 'completed', { text: done })
    expect(shown()).toEqual([])
    await end(work, turn)
    expect(shown()).toEqual([notFinal])
    expect(state(turn)).toBe('building')
    await restart()
    expect(shown()).toEqual([notFinal])
  })

  it('a Forget of what the work was given takes the report held back with it', async () => {
    const { turn, worker, work } = await working()
    send(turn)
    await finish(f, worker.payload, 'completed', { text: done })
    expect(f.store.activation(work)!.result).toBe(done)
    const seq = memory.db.statement("SELECT seq FROM bot_journal WHERE source_key = ?").get(`bm:${turn.message.id}`)!.seq
    expect(memory.forget(botId, { refs: [`j${seq}`], by: 'owner_ui' })).not.toHaveProperty('error')
    await f.bots.service.workStop(botId, work, 'local')
    await restart()
    expect(shown()).toEqual([])
  })

  it.each(['before its next turn was written', 'before its next turn started', 'while its next turn ran'])('a crash %s keeps the report held back and has it written again', async (when) => {
    const { turn, worker, work } = await working()
    const { finding } = send(turn)
    if (when === 'before its next turn was written')
      vi.spyOn(f.bots as unknown as { continueWith(): Promise<string> }, 'continueWith').mockResolvedValue('none')
    await finish(f, worker.payload, 'completed', { text: done })
    if (when === 'while its next turn ran') await start(f, work, 2)
    await restart()
    expect(shown()).toEqual([])
    expect(f.store.activation(work)).toMatchObject({ status: 'running', result: done })
    expect(f.store.all('SELECT id FROM bot_work_notes WHERE activation_id = ?', work)).toHaveLength(1)
    const again = await start(f, work, f.store.lastMainDispatch(work)!.n)
    await read(again, finding)
    await finish(f, again.payload, 'completed', { text: done })
    expect(shown()).toEqual([REPORT])
    expect(state(turn)).toBe('done')
  })

  it('a crash as a failed turn ended still posts the report it held back, once', async () => {
    const { turn, worker, work } = await working()
    send(turn)
    await finish(f, worker.payload, 'completed', { text: done })
    // The end was written and Mousse stopped before the chat was.
    f.store.moveActivation(work, ['running'], 'failed', { endReason: 'failed' })
    await restart()
    expect(shown()).toEqual([notFinal])
    f.store.deleteMessages(botId)
    await restart()
    expect(shown()).toEqual([])
  })

  it('a note the owner adds to every report is answered each time, with nothing posted between', async () => {
    const { turn, worker, work } = await working()
    let current: Worker = worker
    for (const [index, note] of ['Cordless ones only.', 'Under £200.'].entries()) {
      f.bots.noteWork(botId, work, note, turn.message.activationId!)
      await finish(f, current.payload, 'completed', { text: done })
      expect(shown()).toEqual([])
      expect(f.store.dispatch(work, index + 2)!.prompt.text).toContain(note)
      current = await start(f, work, index + 2)
    }
    await finish(f, current.payload, 'completed', { text: done })
    expect(shown()).toEqual([REPORT])
    expect(state(turn)).toBe('done')
  })

  /** The first attempt's run ended with its words still on their way, and the owner had it done again. */
  async function replaced(during: (worker: Worker) => void = () => {}) {
    const { turn, worker, work, attempt } = await working()
    during(worker)
    await finish(f, worker.payload)
    // The new wording comes before the second attempt starts, so it is that attempt's own request.
    reword(turn)
    const second = await caller(turn)({ ...request, retryFrom: attempt })
    return { turn, worker, work, second: second.runId as string }
  }
  const ranTool = (tool: string) => ({ payload }: Worker) => {
    f.runs.tools.start({ invocationId: `inv-${tool}`, runId: payload.runId, attemptId: f.runs.getRun(payload.runId)!.activeAttemptId!, tool, argsDigest: 'd', now: 'n' })
    f.runs.tools.commit(`inv-${tool}`, 'n')
  }

  it.each(['WebSearch', 'mcp__mousse__item_save'])('leaves out the late report of an attempt a newer one replaced (it ran %s)', async (tool) => {
    const { turn, worker, work, second } = await replaced(ranTool(tool))
    const next = await start(f, second)
    await lastWords(worker)
    expect(shown()).toEqual([])
    expect(recent(work)).toBeUndefined()
    await finish(f, next.payload, 'completed', { text: 'The Bosch wins.\n[ASK_COMPLETE]' })
    expect(shown()).toEqual(['The Bosch wins.'])
    expect(state(turn)).toBe('done')
    // Said again once the request is closed, it still is not its answer.
    await lastWords(worker)
    await restart()
    expect(shown()).toEqual(['The Bosch wins.'])
  })

  it.each<[string, (worker: Worker) => void, (second: string) => unknown]>([
    ['it may have changed something', ranTool('Bash'), (second) => start(f, second)],
    ['a connected service saved an item', ranTool('mcp__mousse-relay__shop__item_save'), (second) => start(f, second)],
    ['the newer work was admitted but its turn has not started', () => {}, () => {}],
    ['the newer one is not known to have started', () => {}, (second) => f.store.run("UPDATE bot_owner_ask_launches SET state = 'uncertain' WHERE work_id = ?", second)],
    ['the newer one failed', () => {}, async (second) => finish(f, (await start(f, second)).payload, 'failed')]
  ])('posts a replaced attempt\'s report as from an earlier try when %s', async (_name, during, after) => {
    const { turn, worker, second } = await replaced(during)
    await after(second)
    await lastWords(worker)
    expect(shown()).toEqual([`${REPLACED_REPORT_LINE}\n\n${REPORT}`])
    expect(state(turn)).toBe('building')
    await restart()
    expect(shown()).toHaveLength(1)
  })

  it('does not automatically rerun work that may already have acted just to revise a stale report', async () => {
    const { turn, worker, work } = await working()
    ranTool('Bash')(worker)
    send(turn)
    await finish(f, worker.payload, 'completed', { text: done })
    expect(turns(work)).toBe(1)
    expect(shown()).toEqual([notFinal])
    expect(state(turn)).toBe('building')
  })

  it('the chat closes it itself only once it read what is open, and is not asked again', async () => {
    const { turn, worker } = await working()
    await finish(f, worker.payload, 'completed', { text: REPORT })
    await finish(f, turn.payload, 'completed', { text: 'Sent.' })
    const next = await chat()
    // Given to it in the middle of the owner's turn.
    const { finding, pending } = send(turn)
    const call = use(next)
    const refused = await call('item_save', { id: turn.item, state: 'done', note: 'Told the owner' })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain(finding)
    expect(botItem(memory, botId, turn.item)).not.toHaveProperty('note')
    expect((await call('item_save', { id: turn.item, note: 'Checking the price' })).isError).toBeFalsy()
    await read(next, finding)
    expect((await call('item_save', { id: turn.item, state: 'done' })).isError).toBeFalsy()
    await finish(f, next.payload, 'completed', { text: 'Still the Miele.' })
    expect(state(turn)).toBe('done')
    expect(pending()).toBe(0)
  })

  it('a read made before another turn revised the item does not close the revised request', async () => {
    const turn = await chat()
    const { finding, pending } = send(turn)
    await read(turn, finding)
    reword(turn, 'other-turn')
    const close = () => use(turn)('item_save', { id: turn.item, state: 'done' })
    expect((await close()).isError).toBe(true)
    expect(state(turn)).not.toBe('done')
    await read(turn, finding)
    expect((await close()).isError).toBeFalsy()
    await finish(f, turn.payload, 'completed', { text: 'Updated.' })
    expect(pending()).toBe(0)
  })

  it('the chat cannot close it on a replaced claim, unless the same save moves the claim', async () => {
    const { turn, worker } = await working()
    const first = find(turn, 'It costs £240.', '£240')
    const claim = await cite(turn, worker, first)
    const newer = find(turn, 'It costs £250.', '£250', first)
    await finish(f, worker.payload, 'completed', { text: REPORT })
    await finish(f, (await start(f, worker.payload.activationId, 2)).payload, 'completed', { text: REPORT })
    const call = use(turn)
    const refused = await call('item_save', { id: turn.item, state: 'done' })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain(newer)
    const moved = (source: string) => call('item_save', { id: turn.item, state: 'done', reliesOn: { claim: 'It costs £250.', source, supersedes: claim } })
    expect((await moved(first)).isError).toBe(true)
    expect(state(turn)).toBe('building')
    expect((await moved(newer)).isError).toBeFalsy()
    expect(state(turn)).toBe('done')
  })
})
