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
 * What work did when its report says the request is done. What can make that report out of date: a finding given to it
 * (read or not, before or after its turn ended), a claim it cites (current, replaced), the owner's words (a note, a new
 * wording, taken in or not), and a newer attempt. Only a recorded one holds the request open.
 */
describe('finishing a saved request', () => {
  const REPORT = 'The Miele wins.'
  type Chat = Awaited<ReturnType<typeof chat>>
  type Worker = Awaited<ReturnType<typeof start>>
  const done = `${REPORT}\n[ASK_COMPLETE]`
  const state = (turn: Chat) => botItem(memory, botId, turn.item)!.state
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
    expect(reports()).toEqual([REPORT])
    expect(state(turn)).toBe('done')
  })

  it.each<[string, (turn: Chat, worker: Worker) => Promise<(() => void) | void> | void]>([
    ['it never read the finding it was given', (turn) => { send(turn) }],
    ['a finding was given to it while its report was on the way', (turn) => () => { send(turn) }],
    ['a finding it read was corrected before the correction was matched', async (turn, worker) => {
      const { finding } = send(turn)
      await read(worker, finding)
      return () => { find(turn, 'The total includes delivery.', 'Delivery included', finding) }
    }],
    ['a finding it cites was replaced', async (turn, worker) => {
      const first = find(turn, 'It costs £240.', '£240')
      await cite(turn, worker, first)
      return () => { find(turn, 'It costs £250.', '£250', first) }
    }],
    ['the owner changed what they asked for', (turn) => { reword(turn) }],
    ['the owner added something after its turn ended', (turn, { payload }) => () => { f.store.addWorkNote(payload.activationId, botId, 'Cordless ones only.', turn.message.id) }]
  ])('posts the report but keeps it open when %s, and tells only the bot', async (_name, change) => {
    const { turn, worker } = await working()
    const late = await change(turn, worker)
    // The run has ended and its last words are still on their way: where a change can come between them.
    await finish(f, worker.payload)
    expect(reports()).toEqual([])
    late?.()
    await lastWords(worker)
    expect(reports()).toEqual([REPORT])
    expect(state(turn)).toBe('building')
    expect((await use(turn)('item_list', {})).text).toContain('recheck it before you close it')
  })

  it('a late report of an earlier attempt leaves the request to the attempt that replaced it', async () => {
    const { turn, worker, attempt } = await working()
    await finish(f, worker.payload)
    // The new wording comes before the second attempt starts, so it is that attempt's own request.
    reword(turn)
    const second = await caller(turn)({ ...request, retryFrom: attempt })
    await lastWords(worker)
    expect(reports()).toEqual([REPORT])
    expect(state(turn)).toBe('building')
    await finish(f, (await start(f, second.runId)).payload, 'completed', { text: done })
    expect(state(turn)).toBe('done')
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
