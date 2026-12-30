import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { botItems } from '../../src/mms/bots/memory/items'
import { createProfileBotMemory } from '../../src/mms/bots/memory/profileMemory'
import { appToolRegistry, appTurn, fakeAppToolHost } from '../run/appToolsFixture'
import { botFixture, createBot, finish, flush, start, stepAfter, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string
let memory: BotMemoryStore

/** The real memory and packs, made again on the database a restart opened, which its recovery reads already. */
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
  f = botFixture()
  packs()
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', reply: 'Hi.' })).botId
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
async function chat(text: string) {
  const { message } = await f.bots.service.chatSend({ botId, text, clientRequestId: randomUUID() })
  const turn = await start(f, message.activationId!)
  return { message, turn, call: tools(turn) }
}
const saveAsks = async (call: ReturnType<typeof tools>, ...asks: string[]) => {
  const result = await call('asks_save', { asks })
  expect(result.isError, result.text).toBeFalsy()
  return result.data.asks as Array<{ ask: string; item: string; text: string }>
}
/** Every item by its words: nothing asked for is missing, and nothing is listed twice. */
const listed = () => botItems(memory, botId).map((item) => [item.text, item.state]).sort()
const [LABELS, DOCS, DENTIST, FARES] = ['Fix the stop labels', 'Tidy the docs', 'Book the dentist', 'Compare the fares'] as const
const work = async (call: ReturnType<typeof tools>, ask: string | undefined, title: string) => {
  const result = await call('thread_create', { kind: 'subagent', ...(ask ? { ask } : {}), title, brief: `${title}.` })
  expect(result.isError, result.text).toBeFalsy()
  return result.data as { runId: string; ask: string; replayed?: boolean }
}
async function restart() {
  await f.restart({ crashed: true })
  await flush()
}

/**
 * One owner message that asks for several things. Each stays on the bot's list until its own outcome, whatever happens to
 * the others. The inputs: how the message's asks are saved (at once, some and then all, one at a time, in other words, the
 * same again, after another message joined, after work saved one by itself); where each ask is (delivered, at work,
 * waiting, not taken up); the order and number of the reports; a crash.
 */
describe('several requests in one message', () => {
  it('each part keeps its own state: one delivered, one at work, one waiting, one not taken up', async () => {
    const { call, turn } = await chat(`${LABELS}, ${DOCS}, ${DENTIST} and ${FARES}.`)
    const [first] = await saveAsks(call, LABELS)
    const asks = await saveAsks(call, LABELS, DOCS, DENTIST, FARES)
    expect(asks[0]).toEqual(first)
    expect(asks.map((ask) => ask.text)).toEqual([LABELS, DOCS, DENTIST, FARES])
    const labels = await start(f, (await work(call, asks[0]!.ask, LABELS)).runId)
    const docs = await start(f, (await work(call, asks[1]!.ask, DOCS)).runId)
    expect((await call('item_save', { ask: asks[2]!.ask, state: 'waiting', note: 'Needs a day from you.' })).isError).toBeFalsy()
    await finish(f, turn.payload, 'completed', { text: 'Two of them are under way. Which day for the dentist?' })

    // The later one ends first, and its report speaks for everything: it answers only its own request.
    await finish(f, docs.payload, 'completed', { text: 'Everything you asked for is done.\n[ASK_COMPLETE]' })
    const after = [[DENTIST, 'waiting'], [FARES, 'todo'], [LABELS, 'building'], [DOCS, 'done']].sort()
    expect(listed()).toEqual(after)
    f.bots.settle(docs.payload, { text: 'Everything you asked for is done.\n[ASK_COMPLETE]' })
    await flush()
    expect(listed()).toEqual(after)

    f.runs.markTerminal(labels.payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    await restart()
    expect(listed()).toEqual(after)
    const again = await start(f, labels.payload.activationId, 2)
    await finish(f, again.payload, 'completed', { text: 'The labels are fixed.\n[ASK_COMPLETE]' })
    expect(listed()).toEqual([[DENTIST, 'waiting'], [FARES, 'todo'], [LABELS, 'done'], [DOCS, 'done']].sort())
    // What is left is still in front of the bot when its owner writes next.
    const next = await chat('How is it going?')
    expect(next.turn.prepared.preamble).toMatch(new RegExp(`waiting.*${DENTIST}`))
    expect(next.turn.prepared.preamble).toMatch(new RegExp(`todo.*${FARES}`))
  })

  it('saving them one at a time never gives one ask for another, so no report closes the wrong one', async () => {
    const { call } = await chat(`${LABELS} and ${DOCS}.`)
    const [labels] = await saveAsks(call, LABELS)
    const alone = await call('asks_save', { asks: [DOCS] })
    expect(alone.isError).toBe(true)
    expect(alone.text).toContain(labels!.ask)
    expect(listed()).toEqual([[LABELS, 'todo']])
    const [docs] = await saveAsks(call, DOCS, LABELS)
    expect(docs!.text).toBe(DOCS)
    const run = await start(f, (await work(call, docs!.ask, DOCS)).runId)
    await finish(f, run.payload, 'completed', { text: 'The docs are tidy.\n[ASK_COMPLETE]' })
    expect(listed()).toEqual([[LABELS, 'todo'], [DOCS, 'done']].sort())
  })

  it('a repeated save, some of the lines or all, gives the same asks, also once one is done and after a restart', async () => {
    const { call, turn } = await chat(`${LABELS} and ${DOCS}.`)
    const asks = await saveAsks(call, LABELS, DOCS)
    const run = await start(f, (await work(call, asks[0]!.ask, LABELS)).runId)
    await finish(f, run.payload, 'completed', { text: 'Fixed.\n[ASK_COMPLETE]' })
    expect(await saveAsks(call, LABELS, DOCS)).toEqual(asks)
    expect(await saveAsks(call, LABELS)).toEqual([asks[0]])
    expect(await saveAsks(call, DOCS)).toEqual([asks[1]])
    f.runs.markTerminal(turn.payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    await restart()
    const again = tools(await start(f, turn.payload.activationId, 2))
    expect(await saveAsks(again, LABELS, DOCS)).toEqual(asks)
    expect((await work(again, asks[0]!.ask, LABELS)).replayed).toBe(true)
    expect(listed()).toEqual([[LABELS, 'done'], [DOCS, 'todo']].sort())
  })

  it('lines in other words add nothing by themselves, and name the asks there are', async () => {
    const { call } = await chat(`${LABELS} and ${DOCS}.`)
    const asks = await saveAsks(call, LABELS, DOCS)
    const reworded = await call('asks_save', { asks: ['Repair the labels of the stops', DOCS, DENTIST] })
    expect(reworded.isError).toBe(true)
    for (const { ask, text } of asks) expect(reworded.text).toMatch(new RegExp(`${ask} .*${text}`))
    expect(listed()).toEqual([[LABELS, 'todo'], [DOCS, 'todo']].sort())
  })

  it('two parts in the same words are two asks', async () => {
    const { call } = await chat('Add a test, and another one.')
    const asks = await saveAsks(call, 'Add a test', 'Add a test')
    expect(new Set(asks.map((ask) => ask.ask)).size).toBe(2)
    expect(await saveAsks(call, 'Add a test', 'Add a test')).toEqual(asks)
    const partial = await call('asks_save', { asks: ['Add a test'] })
    expect(partial.isError).toBe(true)
    for (const { ask } of asks) expect(partial.text).toContain(ask)
    expect(listed()).toHaveLength(2)
  })

  it('a message that joins the turn adds its request, and the ones saved before stay as they are', async () => {
    const { call, turn, message } = await chat(`${LABELS} and ${DOCS}.`)
    const asks = await saveAsks(call, LABELS, DOCS)
    const started = await work(call, asks[0]!.ask, LABELS)
    const steer = turn.prepared.steer!
    steer.attached()
    const joined = await f.bots.service.chatSend({ botId, text: `And ${DENTIST}.`, clientRequestId: randomUUID() })
    steer.accepted(steer.take()!.token)
    const all = await saveAsks(call, LABELS, DOCS, DENTIST)
    expect(all.slice(0, 2)).toEqual(asks)
    expect(await work(call, all[0]!.ask, LABELS)).toMatchObject({ runId: started.runId, replayed: true })
    expect(listed()).toEqual([[LABELS, 'building'], [DOCS, 'todo'], [DENTIST, 'todo']].sort())
    const from = (ask: string) => f.store.get('SELECT message_id FROM bot_owner_asks WHERE ask_id = ?', ask)?.message_id
    expect(all.map(({ ask }) => from(ask))).toEqual([message.id, message.id, joined.message.id])
    // Once one of the earlier message's is done, its line may be a repeat or a new wish: neither is assumed.
    await finish(f, (await start(f, started.runId)).payload, 'completed', { text: 'Fixed.\n[ASK_COMPLETE]' })
    const again = await call('asks_save', { asks: [LABELS, DOCS, DENTIST] })
    expect(again.isError).toBe(true)
    expect(again.text).toContain(asks[0]!.ask)
    expect(await saveAsks(call, DOCS, DENTIST)).toEqual(all.slice(1))
    expect(listed()).toEqual([[LABELS, 'done'], [DOCS, 'todo'], [DENTIST, 'todo']].sort())
  })

  it('an ask Mousse saved from its work is that line, not a second one', async () => {
    const { call } = await chat(`${LABELS} and ${DOCS}.`)
    const started = await work(call, undefined, LABELS)
    const asks = await saveAsks(call, LABELS, DOCS)
    expect(asks[0]!.ask).toBe(started.ask)
    await finish(f, (await start(f, started.runId)).payload, 'completed', { text: 'Fixed.\n[ASK_COMPLETE]' })
    expect(await saveAsks(call, LABELS, DOCS)).toEqual(asks)
    expect(listed()).toEqual([[LABELS, 'done'], [DOCS, 'todo']].sort())
  })
})

it.each([false, true])('keeps explicit work and later promises, without listing the introduction as work (crash before reading it: %s)', async (crash) => {
  const created = await createBot(f, { name: 'Robin' })
  botId = created.botId
  const intro = await start(f, created.firstActivation)
  expect((await tools(intro)('item_save', { text: 'Check the morning inbox' })).isError).toBeFalsy()
  if (crash) f.host.context!.afterReply = undefined
  await finish(f, intro.payload, 'completed', { text: "I'm Robin, your helper. Give me a task and I'll do it and report back." })
  await flush()
  if (crash) await restart()
  const { turn } = await chat('Please draft the agenda.')
  expect(listed()).toEqual([['Check the morning inbox', 'todo']])
  await finish(f, turn.payload, 'completed', { text: "I'll draft the agenda next." })
  await flush()
  expect(listed()).toEqual([['Check the morning inbox', 'todo'], ["I'll draft the agenda next.", 'todo']])
})

// A step ran after the first, so what it was doing then is done. Nothing ran after the second.
it.each([
  ['before its last step', true, ["I'll draft the agenda tomorrow."]],
  ['after its last step', false, ["I'll draft the agenda tomorrow.", "I'm adding the snack to your log."]]
])('a reply said %s leaves open what is still to do', async (_when, before, left) => {
  const text = "I'm adding the snack to your log. I'll draft the agenda tomorrow."
  const { turn } = await chat('I had a banana.')
  stepAfter(f, turn.payload.threadId, ['a1', before ? text : 'One moment.'])
  // A turn beside this one reads the bot's replies meanwhile.
  f.host.context!.afterReply!({ botId, activationId: 'act_beside' })
  await finish(f, turn.payload, 'completed', before ? { text: '[SILENT]', messageId: 'a2' } : { text, messageId: 'a2' })
  await flush()
  expect(listed().map(([line]) => line).sort()).toEqual(left)
})

describe('a new promise beside work the same turn handed off', () => {
  const promised = async (reply: string, crash = false) => {
    const { call, turn } = await chat('Fix the stop labels on the city map.')
    await work(call, undefined, 'Stop labels on the city map')
    // The reply is posted, and Mousse stops before it reads it.
    if (crash) f.host.context!.afterReply = undefined
    await finish(f, turn.payload, 'completed', { text: reply })
    await flush()
    if (crash) {
      expect(listed()).toHaveLength(1)
      await restart()
      await chat('Thanks.')
    }
    return listed()
  }

  it.each([false, true])('is listed beside it, once (a crash before the reply was read: %s)', async (crash) => {
    expect(await promised("The stop labels are under way. I'll write the release notes next.", crash))
      .toEqual([["I'll write the release notes next.", 'todo'], ['Stop labels on the city map', 'building']])
  })

  it('flags an uncertain match once for the owner chat, without creating another job or item', async () => {
    const reply = "The labels are under way. I'll add a stop search to the city map next."
    expect(await promised(reply)).toHaveLength(1)
    const [item] = botItems(memory, botId)
    const next = await chat('Thanks.')
    expect(next.turn.prepared.preamble).toContain(`Possible separate promise beside ${item!.id}`)
    expect(next.turn.prepared.preamble).toContain("I'll add a stop search to the city map next.")
    expect(listed()).toHaveLength(1)
    await finish(f, next.turn.payload, 'completed', { text: 'Sure.' })
    await flush()
    expect((await chat('Any news?')).turn.prepared.preamble).not.toContain('Possible separate promise')
  })

  it('what it says as it starts its own work, or passes on a note, is that work', async () => {
    const first = await chat('Find three headphones that suit me.')
    const started = await first.call('thread_create', { kind: 'subagent', title: 'Headphones', brief: 'Compare prices and reviews, pick the best three and save them as a list.' })
    await finish(f, first.turn.payload, 'completed', { text: "I'll compare prices and reviews, pick the best three and save them as a list." })
    await flush()
    expect(listed()).toHaveLength(1)
    await start(f, started.data.runId)
    const second = await chat('They must work wired too.')
    const noted = await second.call('thread_send', { intent: 'note', runId: started.data.runId, content: 'Every pick must also work wired, on a plane.' })
    expect(noted.isError, noted.text).toBeFalsy()
    await finish(f, second.turn.payload, 'completed', { text: "Got it, I'll only pick ones that work wired from here on. I'll also call the dentist tomorrow." })
    await flush()
    expect(listed().map(([text]) => text)).toEqual(['Headphones', "I'll also call the dentist tomorrow."])
  })

  it('a promise already covered by the handoff needs no review', async () => {
    expect(await promised("I'll fix the stop labels on the city map.")).toHaveLength(1)
    expect((await chat('Thanks.')).turn.prepared.preamble).not.toContain('Possible separate promise')
  })
})
