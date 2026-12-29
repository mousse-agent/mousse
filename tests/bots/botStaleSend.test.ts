import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { botItem, saveBotItem } from '../../src/mms/bots/memory/items'
import { createProfileBotMemory } from '../../src/mms/bots/memory/profileMemory'
import { BotMcp, callForBot } from '../../src/mms/bots/mcp/BotMcp'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import type { McpManager } from '../../src/mms/integrations/mcp/McpManager'
import { getDefaultSettings } from '../../src/shared/settings'
import { appToolRegistry, appTurn, fakeAppToolHost } from '../run/appToolsFixture'
import { botFixture, createBot, finish, flush, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string
let memory: BotMemoryStore
/** What the server was sent, and what runs while the call still connects or once the server has it. */
let sent: Array<Record<string, unknown>>
let connecting: (() => unknown) | undefined
let answering: (() => unknown) | undefined

function packs() {
  let made: ReturnType<typeof createProfileBotMemory> | undefined
  let db: unknown
  const current = () => {
    if (made && db === f.store.db) return made
    db = f.store.db
    made = createProfileBotMemory({
      memory: { db: f.store.db, clock: () => f.clock.now, log: () => {} }, journal: { readThread: () => ({ messages: [] }), listThreads: () => [] }, activations: f.store,
      context: { situation: (id) => ({ work: f.bots.listWork(id).now }), jobs: (id, limit, since) => f.store.recentJobs(id, limit, since) }
    })
    memory = made.memory
    return made
  }
  f.host.journal!.appendInTx = (tx, row) => current().journal.appendInTx(tx, row)
  Object.defineProperty(f.host, 'context', { configurable: true, get: () => current().pack })
  Object.defineProperty(f.host, 'ownerAskMemory', { configurable: true, get: () => current().memory })
}

beforeEach(async () => {
  sent = []
  connecting = answering = undefined
  f = botFixture()
  packs()
  const settings = getDefaultSettings()
  f.host.settings = { get: () => settings, set: () => undefined } as never
  const tool = { configRevision: 'r1', toolName: 'send', providerName: 'mail_send', inputSchema: { type: 'object', properties: { to: { type: 'string' }, body: { type: 'string' } } }, installationId: 'mail', serverId: 'mail', serverName: 'Mail' }
  const server = { installationId: 'mail', serverName: 'Mail', configDigest: 'c1', failing: false, tools: [tool] }
  // As `McpManager`: connecting may take a while, then the last check runs right before the server is sent the call.
  const manager = { callTool: async (...call: Parameters<McpManager['callTool']>) => {
    await connecting?.()
    call[5]?.assertDispatchActive?.()
    sent.push(structuredClone(call[1]))
    await answering?.()
    return { content: [{ type: 'text', text: 'delivered' }] }
  } } as never
  f.host.mcp = new BotMcp({ enabled: () => true, manager, catalog: {
    ensure: async () => undefined, listed: () => true, listing: () => server.tools.map((entry) => ({ ...entry, name: `Mail__${entry.toolName}` })), servers: () => [server]
  } } as never)
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', reply: 'Hi.' })).botId
  const manifest = { ...f.store.activeGrant(botId)!.manifest, mcp: [{ serverId: 'mail', tool: 'send', level: 'asks_first' as const }] }
  f.store.approve(botId, botManifestDigest(manifest), manifest)
})
afterEach(() => f.close())

type Turn = Awaited<ReturnType<typeof start>>
const tools = ({ payload, prepared }: Turn) => {
  const app = appToolRegistry(f.runs, fakeAppToolHost({ botRole: () => 'home' }).host, {
    bots: () => ({ host: f.bots.tools, models: { pickable: async () => [] } }),
    botMemory: { memory, activationOf: f.bots.tools.activationOf, ownerAsks: f.bots.tools.ownerAsks }
  })
  app.turns.register(appTurn({ threadId: payload.threadId, runId: payload.runId, bot: prepared.authority }))
  return async (name: string, args: Record<string, unknown>) => {
    const result = await app.registry.call(name, args, app.request({ threadId: payload.threadId, runId: payload.runId, toolCallId: `mcp:${randomUUID()}` }))
    return { ...result, data: result.isError ? undefined : JSON.parse(result.text) }
  }
}
const OLD = { to: 'sam@example.test', body: 'Lunch at noon' }
const NEW = { to: 'sam@example.test', body: 'Lunch at one' }
const hold = ({ prepared }: Turn, args: Record<string, unknown> = OLD) =>
  callForBot({ bot: prepared.authority, mcp: f.host.mcp as BotMcp, name: 'Mail__send', args, toolCallId: randomUUID(), signal: new AbortController().signal })
const chat = async (text: string) => {
  const { message } = await f.bots.service.chatSend({ botId, text, clientRequestId: randomUUID() })
  const turn = await start(f, message.activationId!)
  return { turn, call: tools(turn) }
}
const action = (work: string) => f.bots.actions.forWork(work)!
const tap = (work: string, answer: 'send' | 'not_now' = 'send') => f.bots.actions.answer({ actionId: action(work).id, digest: action(work).args_digest, answer })

/** Two saved requests, each at work; the first holds its Send for the owner and (`park`) its turn ends, so it waits. */
async function waiting(park = true) {
  const { turn, call } = await chat('Invite Sam to lunch at noon, and find a restaurant.')
  const asks = (await call('asks_save', { asks: ['Invite Sam to lunch at noon', 'Find a restaurant'] })).data.asks as Array<{ ask: string; item: string }>
  const begin = async (n: number, title: string) => {
    const made = await call('thread_create', { kind: 'subagent', ask: asks[n]!.ask, title, brief: title })
    expect(made.isError, made.text).toBeFalsy()
    return made.data as { runId: string; attempt: string }
  }
  const invite = await begin(0, 'Invite Sam')
  const other = await start(f, (await begin(1, 'Find a restaurant')).runId)
  const worker = await start(f, invite.runId)
  await finish(f, turn.payload, 'completed', { text: 'On it.' })
  f.clock.now += 1_000
  expect((await hold(worker)).text).toContain('held for your owner')
  f.clock.now += 1_000
  if (park) await finish(f, worker.payload)
  return { asks, work: invite.runId, attempt: invite.attempt, other, worker, owner: await chat('One more thing.') }
}
type Waiting = Awaited<ReturnType<typeof waiting>>
const ok = async (result: ReturnType<ReturnType<typeof tools>>) => {
  const done = await result
  expect(done.isError, done.text).toBeFalsy()
  return done.data
}
const note = (t: Waiting, work = t.work) => ok(t.owner.call('thread_send', { runId: work, content: 'Make it one.', intent: 'note' }))
const reword = (t: Waiting) => {
  f.clock.now += 1_000
  return ok(t.owner.call('item_save', { ask: t.asks[0]!.ask, text: 'Invite Sam to lunch at one' }))
}
/** The other request finds something, and gives it to the first one (`to`) or settles that it changes nothing. */
async function finding(t: Waiting, to = true) {
  const source = memory.append({ botId, kind: 'tool_result', who: 'tool', sourceKey: randomUUID(), external: true, text: 'The restaurant opens at one.' })!
  const call = tools(t.other)
  const saved = await ok(call('item_save', { ask: t.asks[1]!.ask, found: { claim: 'It opens at one.', source: `j${source}` } }))
  const ref = saved.evidence.found as string
  const items = to ? [`${t.asks[0]!.item}@${botItem(memory, botId, t.asks[0]!.item)!.rev}`] : []
  await ok(call('item_save', { ask: t.asks[1]!.ask, affects: { finding: ref, items } }))
  return ref
}
const CHANGES: Array<[string, (t: Waiting) => Promise<unknown>]> = [['a note from the owner', note], ['new wording', reword], ['a finding it was given', finding]]
/** The turn after a withdrawn call: told that nothing was sent and why. */
async function next(t: Waiting) {
  await flush()
  const n = f.store.lastMainDispatch(t.work)!.n
  expect(n).toBe(2)
  const turn = await start(f, t.work, n)
  expect(f.store.dispatch(t.work, n)!.prompt.text).toContain('nothing was sent')
  return turn
}

/**
 * A held Send of work on a saved request, and what changes the request before the server has the call. Inputs: what
 * changed (a note, new wording, a finding, a newer attempt, nothing, something of another request); when (the turn that
 * made the call still runs, its card waits, the tap still reads the tools, the call connects, the server has it, Mousse is
 * down); what the work does next; and the endings there were before (Stop, Pause, Not now, Forget).
 */
describe('a held Send whose saved request changed', () => {
  it('a note already delivered from the same chat turn cannot authorize a later change to a waiting Send', async () => {
    const t = await waiting()
    await note(t)
    const worker = await next(t)
    await hold(worker, NEW)
    await finish(f, worker.payload)
    expect(action(t.work).status).toBe('open')
    await ok(t.owner.call('item_save', { ask: t.asks[0]!.ask, text: 'Invite Sam to lunch at two instead' }))
    await expect(tap(t.work)).rejects.toMatchObject({ code: 'bot_action_binding_changed' })
    expect(sent).toEqual([])
  })

  it('forgetting the source of a held request leaves nothing sendable after restart', async () => {
    const t = await waiting()
    const old = action(t.work)
    const source = botItem(memory, botId, t.asks[0]!.item)!.source
    expect(memory.forget(botId, { refs: [`j${source}`], by: 'owner_ui' })).not.toHaveProperty('error')
    await f.restart({ crashed: true })
    await expect(f.bots.actions.answer({ actionId: old.id, digest: old.args_digest, answer: 'send' })).rejects.toThrow()
    expect(f.bots.actions.get(old.id)?.exec_args).toBeNull()
    expect(sent).toEqual([])
  })

  it.each(['waiting', 'connecting'])('dropping the request while %s prevents the old Send', async (when) => {
    const t = await waiting()
    const drop = () => ok(t.owner.call('item_save', { ask: t.asks[0]!.ask, state: 'dropped' }))
    if (when === 'connecting') {
      connecting = drop
      await tap(t.work)
    } else {
      await drop()
      await expect(tap(t.work)).rejects.toMatchObject({ code: 'bot_action_binding_changed' })
    }
    expect(sent).toEqual([])
    expect(action(t.work).exec_args).toBeNull()
    expect(botItem(memory, botId, t.asks[0]!.item)!.state).toBe('dropped')
  })

  it('a correction in the same clock tick as the turn still invalidates its Send, but the next turn gets the new words', async () => {
    const t = await waiting()
    await tap(t.work, 'not_now')
    await flush()
    const worker = await start(f, t.work, 2)
    const revised = 'Invite Sam to lunch at one'
    await ok(t.owner.call('item_save', { ask: t.asks[0]!.ask, text: revised }))
    expect(Date.parse(botItem(memory, botId, t.asks[0]!.item)!.reworded!.at)).toBe(f.store.dispatch(t.work, 2)!.startedAt)
    await hold(worker, { ...OLD, body: 'Still noon?' })
    expect(action(t.work).status).toBe('withdrawn')
    await finish(f, worker.payload)
    await flush()
    const again = await start(f, t.work, 3)
    expect(again.prepared.prompt + again.prepared.preamble).toContain(revised)
    await hold(again, NEW)
    await finish(f, again.payload)
    await tap(t.work)
    expect(sent).toEqual([NEW])
  })

  it.each(CHANGES)('%s withdraws its card at once; the work goes on, and its new card is sent once', async (_name, change) => {
    const t = await waiting()
    const old = action(t.work)
    await change(t)
    expect(f.bots.actions.get(old.id)).toMatchObject({ status: 'withdrawn', exec_args: null })
    await expect(f.bots.actions.answer({ actionId: old.id, digest: old.args_digest, answer: 'send' })).rejects.toMatchObject({ code: 'bot_action_binding_changed' })
    const again = await next(t)
    if (change === finding) {
      // Not before it looked: the refusal names what to read, and holds nothing.
      const refused = await hold(again, NEW)
      expect(refused).toMatchObject({ isError: true })
      const ref = /j\d+/.exec(refused.text)![0]
      await ok(tools(again)('memory_read', { ref, before: 0, after: 0 }))
    }
    expect((await hold(again, NEW)).text).toContain('held for your owner')
    await finish(f, again.payload)
    expect(action(t.work).status).toBe('open')
    await tap(t.work)
    expect(sent).toEqual([NEW])
  })

  it.each(CHANGES)('%s while the call connects: the server never gets it, whatever the work reads later', async (_name, change) => {
    const t = await waiting()
    connecting = async () => { connecting = undefined; await change(t) }
    await tap(t.work)
    expect(sent).toEqual([])
    expect(action(t.work).status).toBe('failed')
    await next(t)
    await f.restart({ crashed: true })
    expect(sent).toEqual([])
  })

  it.each(CHANGES)('%s once the server has the call: it is told as sent, and never sent again', async (_name, change) => {
    const t = await waiting()
    answering = async () => { answering = undefined; await change(t) }
    await tap(t.work)
    expect(action(t.work).status).toBe('done')
    await flush()
    expect(f.store.dispatch(t.work, 2)!.prompt.text).toContain('Your owner sent it.')
    await f.restart({ crashed: true })
    expect(sent).toEqual([OLD])
  })

  it.each(CHANGES)('%s between the call and the end of the turn that made it', async (_name, change) => {
    const t = await waiting(false)
    await change(t)
    expect(action(t.work).status).toBe('withdrawn')
    await finish(f, t.worker.payload)
    await next(t)
    expect(sent).toEqual([])
  })

  it.each([['new wording', reword], ['a finding it was given', finding]] as const)('%s saved right before a crash: the card is gone after the restart', async (_name, change) => {
    const t = await waiting()
    const id = action(t.work).id
    // Mousse stops between the change and what follows it.
    f.bots.actions.withdrawOutdated = () => {}
    await change(t)
    expect(f.bots.actions.get(id)!.status).toBe('open')
    await f.restart({ crashed: true })
    expect(f.bots.actions.get(id)!.status).toBe('withdrawn')
    await flush()
    expect(f.store.lastMainDispatch(t.work)!.n).toBe(2)
    expect(sent).toEqual([])
  })

  it('a card a crash left as it was is refused by its own Send too', async () => {
    const t = await waiting()
    f.store.addWorkNote(t.work, botId, 'Make it one.', 'message')
    await expect(tap(t.work)).rejects.toMatchObject({ code: 'bot_action_binding_changed' })
    expect(sent).toEqual([])
    await next(t)
  })

  it('a change that lands while the tap reads the tools again', async () => {
    const t = await waiting()
    let reads = 0
    const warm = f.host.mcp!.warm.bind(f.host.mcp)
    f.host.mcp!.warm = async () => { if (!reads++) await reword(t); await warm() }
    f.host.mcp!.refresh = undefined as never
    await tap(t.work).catch(() => undefined)
    expect(reads).toBeGreaterThan(0)
    expect(sent).toEqual([])
    expect(action(t.work).status).toBe('withdrawn')
  })

  it('a call made after the owner spoke and before the work heard it asks for no Send, and comes back in the next turn', async () => {
    const t = await waiting()
    await tap(t.work, 'not_now')
    await flush()
    const turn = await start(f, t.work, 2)
    await reword(t)
    const cards = () => f.bots.service.chatList(botId, { limit: 100 }).messages.map((m) => m.text)
    const before = cards()
    expect((await hold(turn, { ...OLD, body: 'Noon?' })).text).toContain('End your turn now')
    expect(cards()).toEqual(before)
    await finish(f, turn.payload)
    await flush()
    const again = await start(f, t.work, 3)
    expect((await hold(again, NEW)).text).toContain('held for your owner')
    expect(sent).toEqual([])
  })

  it('a note the bot wrote itself is read first too, and is not called the owner\'s', async () => {
    const t = await waiting()
    await tap(t.work, 'not_now')
    await flush()
    const turn = await start(f, t.work, 2)
    expect(f.bots.noteWork(botId, t.work, 'The other work is done.', t.owner.turn.prepared.authority.activationId, undefined, true)).toBe('noted')
    expect(f.store.pendingWorkNotes(t.work)[0]!.fromMessage).toContain(t.owner.turn.prepared.authority.activationId)
    const held = await hold(turn, NEW)
    expect(held.text).toContain('Nothing was held or sent')
    expect(action(t.work)).toMatchObject({ status: 'withdrawn', result_json: expect.stringContaining('a note was added to it') })
    expect(`${held.text} ${action(t.work).result_json}`).not.toContain('owner')
    await finish(f, turn.payload)
    await flush()
    expect((await hold(await start(f, t.work, 3), NEW)).text).toContain('held for your owner')
    expect(sent).toEqual([])
  })

  it('a finding nobody read holds nothing and starts no extra turn', async () => {
    const t = await waiting()
    await finding(t)
    const again = await next(t)
    for (let i = 0; i < 3; i++) expect(await hold(again, NEW)).toMatchObject({ isError: true })
    expect(f.store.all('SELECT id FROM bot_actions')).toHaveLength(1)
    expect(f.store.lastMainDispatch(t.work)!.n).toBe(2)
  })

  it('a finding read on an earlier item revision cannot clear a new Send until it is read again', async () => {
    const t = await waiting()
    const ref = await finding(t)
    const worker = await next(t)
    const read = () => ok(tools(worker)('memory_read', { ref, before: 0, after: 0 }))
    await read()
    await ok(t.owner.call('item_save', { ask: t.asks[0]!.ask, note: 'Check the new opening time against the invitation.' }))
    expect(await hold(worker, OLD)).toMatchObject({ isError: true, text: expect.stringContaining(ref) })
    await read()
    await hold(worker, NEW)
    await finish(f, worker.payload)
    await tap(t.work)
    expect(sent).toEqual([NEW])
  })

  it.each<[string, (t: Waiting) => Promise<unknown>]>([
    ['a note for the other request', (t) => note(t, t.other.payload.activationId)],
    ['new wording of the other request', (t) => ok(t.owner.call('item_save', { ask: t.asks[1]!.ask, text: 'Find a quiet restaurant' }))],
    ['a finding that changes nothing here', (t) => finding(t, false)],
    ['a new stage and note on its own item', (t) => ok(t.owner.call('item_save', { ask: t.asks[0]!.ask, state: 'waiting', note: 'Waits for your Send.' }))]
  ])('%s leaves its card, and Send sends it', async (_name, change) => {
    const t = await waiting()
    await change(t)
    expect(action(t.work).status).toBe('open')
    await tap(t.work)
    expect(sent).toEqual([OLD])
  })

  it('a newer attempt, while the stopped one still connects, is the only one that can send', async () => {
    const t = await waiting()
    let newer = ''
    connecting = async () => {
      connecting = undefined
      await f.bots.service.workStop(botId, t.work, 'local')
      newer = (await ok(t.owner.call('thread_create', { kind: 'subagent', ask: t.asks[0]!.ask, title: 'Invite Sam', brief: 'At one.', retryFrom: t.attempt }))).runId
    }
    await tap(t.work)
    expect(sent).toEqual([])
    const worker = await start(f, newer)
    await hold(worker, NEW)
    await finish(f, worker.payload)
    await tap(newer)
    expect(sent).toEqual([NEW])
  })

  it('Not now stays an answer after the request changed, and Pause keeps the withdrawn work still until Resume', async () => {
    const t = await waiting()
    f.store.addWorkNote(t.work, botId, 'Make it one.', 'message')
    await tap(t.work, 'not_now')
    expect(action(t.work).status).toBe('declined')
    await flush()
    const again = await start(f, t.work, 2)
    await hold(again, NEW)
    await finish(f, again.payload)
    f.bots.service.pause(botId)
    // The chat's last write lands as the pause stops it.
    f.clock.now += 1_000
    saveBotItem(memory, botId, { id: t.asks[0]!.item, lane: 'chat', text: 'Invite Sam to lunch at one' })
    await flush()
    expect(action(t.work).status).toBe('withdrawn')
    expect(f.store.lastMainDispatch(t.work)!.n).toBe(2)
    await f.bots.service.resume(botId)
    await flush()
    expect(f.store.lastMainDispatch(t.work)!.n).toBe(3)
    expect(sent).toEqual([])
  })
})
