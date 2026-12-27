/**
 * What a bot's private work may still say and do once something was forgotten (docs/plans/bot-persistent-workers.md, step
 * F1), over the real engine, `bots.db`, journal, packs and memory admin. The provider is a model: a thread's conversation
 * holds all it was given and wrote since its context was last cleared, as a resumed native session does.
 *
 * Inputs:
 * - what goes: one entry, every entry, the history, everything (reset); and what deletes no source: `/clear`, nothing
 * - where the work is: running, waiting on its owner, written but not started, just finished, done with its words late
 * - when Mousse stops: never, or right after the deletion committed and before any cleanup
 * - what comes late: the turn's last words, a tool call, a capture, a transcript read again from its start
 * - who else holds a conversation: a consult's context thread, a subagent, the chat turn that does the forgetting, another bot
 * - where the phrase is: memory, the history, the work's own request
 * - records from a build with no stamps
 * - a thread changes hands before preparation, during provider setup or before the next tool call
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ChatMessage } from '../../src/shared/types'
import { createBotMemoryAdmin } from '../../src/mms/bots/memory/admin'
import { saveBotItem } from '../../src/mms/bots/memory/items'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { botThreadsForCatchUp } from '../../src/mms/bots/memory/capture'
import { createProfileBotMemory } from '../../src/mms/bots/memory/profileMemory'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import type { BotTurnPayload } from '../../src/mms/run/types'
import { botFixture, chatOf, createBot, finish, flush, payloadOf, start, startSubagent, subagentRuns, type BotFixture } from './botFixture'

const PHRASE = 'The cobalt heron nests behind the old pump house.'
const KEPT = 'Reports are written in plain English.'
const BRIEF = 'Compare the three ferry timetables'

let f: BotFixture
let botId: string
/** The threads' transcripts, which outlive a restart as their files do. */
let transcripts: Map<string, ChatMessage[]>
let wired: { store: BotFixture['store'] } & ReturnType<typeof createProfileBotMemory> | undefined
let message = 0

/** The app's memory over the `bots.db` open now: a restart opens another. */
function real(): ReturnType<typeof createProfileBotMemory> {
  if (wired?.store !== f.store) wired = { store: f.store, ...createProfileBotMemory({
    memory: { db: f.store.db, clock: () => f.clock.now, log: () => {} },
    activations: f.store,
    journal: {
      readThread: (threadId) => ({ messages: transcripts.get(threadId) ?? [] }),
      listThreads: () => botThreadsForCatchUp(f.store.captureThreads()),
      isSubagentThread: (threadId) => f.store.threadRole(threadId) === 'subagent'
    }
  }) }
  return wired!
}

const write = (threadId: string, row: Partial<ChatMessage>) => {
  const rows = transcripts.get(threadId) ?? []
  transcripts.set(threadId, rows)
  rows.push({ id: `msg-${++message}`, role: 'assistant', content: '', timestamp: new Date(f.clock.now).toISOString(), ...row } as ChatMessage)
}

/** All the provider's conversation of `threadId` holds now. */
const held = (threadId: string) => {
  const rows = transcripts.get(threadId) ?? []
  return rows.slice(rows.findLastIndex((row) => row.kind === 'context_cleared') + 1).map((row) => row.content).join('\n')
}

/** The turn's input reaches the provider: what it is given joins the thread's conversation. */
async function begin(activationId: string, n = 1) {
  const turn = await start(f, activationId, n)
  write(turn.payload.threadId, { role: 'user', turnId: turn.payload.runId, content: [turn.prepared.instructions, turn.prepared.preamble, turn.prepared.prompt].join('\n') })
  return turn
}
const says = (payload: BotTurnPayload, content: string) => write(payload.threadId, { turnId: payload.runId, content })
/** As the executor does for a turn `prepare` refuses: the queued run is cancelled and settled with nothing. */
async function refused(activationId: string, n: number): Promise<string> {
  const payload = payloadOf(f, activationId, n)
  const prepared = f.bots.prepare(payload)
  if (!('refused' in prepared)) throw new Error('the turn was not refused')
  f.runs.markTerminal(payload.runId, 'cancelled', { error: prepared.code })
  f.bots.settle(payload, {})
  await flush()
  return prepared.code
}
const work = async (input = BRIEF, id = 'job') => (await f.bots.activate({ botId, input, clientRequestId: id })).id
const check = (prepared: PreparedBotTurn) => prepared.authority.check({ kind: 'app', tool: 'memory_search', args: {} } as never)
const journal = () => real().memory.journal(botId).map((row) => row.text).join('\n')
const everythingShown = () => JSON.stringify(chatOf(f, botId))

const admin = () => createBotMemoryAdmin({ store: real().memory })
const entry = () => real().memory.active(botId).find((row) => row.text === PHRASE)!.id
const saved = () => { real().memory.save(botId, { lane: 'chat', kind: 'note', text: PHRASE }) }
const said = () => { real().memory.append({ botId, sourceKey: 'said-before', kind: 'owner_msg', who: 'owner', lane: 'chat', text: PHRASE } as never) }
/** What the owner can do that takes the phrase away, and where the bot has it from. `commit`: only its transaction, as when Mousse stops right after. */
const DELETIONS = [
  { name: 'one entry forgotten', knows: saved, act: async () => { f.bots.service.memoryForget(botId, entry()) }, commit: (memory: BotMemoryStore) => { memory.forget(botId, { id: entry(), by: 'owner_ui' }) } },
  { name: 'every entry forgotten', knows: saved, act: async () => { await f.bots.wipeMemory(botId, undefined, 'local') }, commit: (memory: BotMemoryStore) => { createBotMemoryAdmin({ store: memory }).forgetAll(botId) } },
  { name: 'the history wiped', knows: said, act: async () => { await f.bots.wipeMemory(botId, 'saved', 'local') }, commit: (memory: BotMemoryStore) => { memory.wipe(botId, true) } }
]

beforeEach(async () => {
  wired = undefined
  transcripts = new Map()
  f = botFixture()
  Object.assign(f.host, {
    context: new Proxy({}, { get: (_target, key) => (real().pack as unknown as Record<string | symbol, unknown>)[key] }),
    journal: new Proxy({}, { get: (_target, key) => (real().journal as unknown as Record<string | symbol, unknown>)[key] }),
    memory: new Proxy({}, { get: (_target, key) => (admin() as unknown as Record<string | symbol, unknown>)[key] })
  })
  Object.defineProperty(f.host, 'ownerAskMemory', { get: () => real().memory })
  ;(f.bots.service as unknown as { options: { memory: unknown } }).options.memory = f.host.memory
  const clear = f.host.clearContext!
  f.host.clearContext = (threadId) => { clear(threadId); write(threadId, { kind: 'context_cleared', content: 'Context cleared' }) }
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { reply: 'Hello! I am ready.' })).botId
  real().memory.save(botId, { lane: 'chat', kind: 'note', text: KEPT })
})
afterEach(() => f.close())

describe('work that is running when something is forgotten', () => {
  for (const status of ['interrupted', 'completed'] as const)
    it.each(DELETIONS)(`$name: its turn (${status}) is cut, nothing it says late is used, and it goes on from the records left`, async ({ knows, act }) => {
      knows()
      const id = await work()
      const first = await begin(id)
      expect(held(first.payload.threadId)).toContain(PHRASE)
      says(first.payload, `Reading. ${PHRASE}`)
      expect(check(first.prepared).ok).toBe(true)
      await act()
      expect(first.prepared.authority.time.signal.aborted).toBe(true)
      expect(check(first.prepared).ok).toBe(false)
      says(first.payload, `Late. ${PHRASE}`)
      await finish(f, first.payload, status, { text: `Done. ${PHRASE}`, ...(status === 'interrupted' ? { outcome: { interruptedBy: 'bot_wall' as const } } : {}) })
      expect(f.store.activation(id)!.status).toBe('running')
      const next = await begin(id, 2)
      expect(next.payload.threadId).toBe(first.payload.threadId)
      expect(next.prepared.history).toBe('cleared')
      expect(held(next.payload.threadId)).toContain(BRIEF)
      expect(held(next.payload.threadId)).not.toContain(PHRASE)
      // A new conversation opened by the runtime later is given nothing from before this one either.
      expect(Date.parse(next.prepared.replaced!().historyFrom!)).toBeGreaterThanOrEqual(f.store.dispatch(id, 2)!.startedAt!)
      expect(check(next.prepared).ok).toBe(true)
      // The first turn's executor speaks once more, after everything.
      f.bots.settle(first.payload, { text: `Again. ${PHRASE}`, messageId: 'late' })
      says(next.payload, 'The noon ferry is the cheapest.')
      await finish(f, next.payload, 'completed', { text: 'The noon ferry is the cheapest.' })
      expect(chatOf(f, botId).filter((row) => row.kind === 'run_report').map((row) => row.text)).toEqual(['The noon ferry is the cheapest.'])
      expect(everythingShown() + journal() + JSON.stringify(f.store.activation(id))).not.toContain(PHRASE)
      expect(journal()).toContain('The noon ferry is the cheapest.')
    })

  it.each(DELETIONS)('$name, and Mousse stops before any cleanup: neither the catch-up nor the restarted work brings it back', async ({ knows, commit }) => {
    knows()
    const id = await work()
    const first = await begin(id)
    says(first.payload, `Not copied yet. ${PHRASE}`)
    // A store of its own: the engine hears nothing of it.
    commit(new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now }))
    expect(first.prepared.authority.time.signal.aborted).toBe(false)
    await f.restart({ crashed: true })
    expect(journal()).not.toContain(PHRASE)
    const next = await begin(id, 2)
    expect(next.prepared.history).toBe('cleared')
    expect(held(next.payload.threadId)).toContain(BRIEF)
    expect(held(next.payload.threadId)).not.toContain(PHRASE)
    await finish(f, next.payload, 'completed', { text: 'Found it.' })
    expect(everythingShown()).toContain('Found it.')
    expect(journal()).not.toContain(PHRASE)
  })

  it.each([PHRASE, 'Cobalt heron'])('removes a derived claim from the next work brief after a crash (%s)', async (claim) => {
    const memory = real().memory
    const source = memory.append({ botId, sourceKey: 'observation', kind: 'tool_result', who: 'tool', text: 'A bird was seen by the water.' })!
    const item = saveBotItem(memory, botId, { lane: 'chat', ownerAsk: 'observation-ask', text: 'Identify the bird' })
    if ('error' in item) throw new Error(item.reason)
    const saved = saveBotItem(memory, botId, { lane: 'chat', activationId: 'observer', id: item.item.id,
      evidence: { ask: 'observation-ask', outside: true, found: { claim, source: `j${source}` } } })
    if ('error' in saved) throw new Error(saved.reason)
    const ref = saved.evidence!.found!
    const id = await work(`${BRIEF}. Check ${ref} (${claim}) on the route.`)
    const first = await begin(id)
    expect(held(first.payload.threadId)).toContain(claim)
    const other = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now })
    expect(other.forget(botId, { refs: [`j${source}`], by: 'owner_ui' })).not.toHaveProperty('error')
    expect(other.getState(botId, `review:${ref.slice(1)}:${item.item.id}`)).toBeUndefined()
    await f.restart({ crashed: true })
    const next = await begin(id, 2)
    expect(held(next.payload.threadId)).toContain(BRIEF)
    expect(held(next.payload.threadId)).not.toContain(claim)
    expect(journal()).not.toContain(claim)
  })

  it('a call it makes before the cut reaches it is refused by its stamp alone', async () => {
    saved()
    const first = await begin(await work())
    DELETIONS[0]!.commit(new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now }))
    expect(check(first.prepared).ok).toBe(false)
    expect(first.prepared.beforeBind!()).toMatchObject({ code: 'bot_session_ended' })
  })

  it('refuses a queued dispatch if another job holds its thread', async () => {
    const id = await work()
    const payload = payloadOf(f, id, 1)
    f.store.run("UPDATE bot_threads SET activation_id = 'another-job' WHERE thread_id = ?", payload.threadId)
    expect(f.bots.prepare(payload)).toHaveProperty('refused')
  })

  it.each(['bind', 'call'])('work cannot %s after losing its thread or its run', async (step) => {
    const { payload, prepared } = await begin(await work())
    const allowed = () => step === 'bind' ? 'policy' in prepared.beforeBind!() : check(prepared).ok
    expect(allowed()).toBe(true)
    if (step === 'bind') f.store.run("UPDATE bot_threads SET activation_id = 'another-job' WHERE thread_id = ?", payload.threadId)
    else f.store.run("UPDATE bot_dispatches SET run_id = 'another-run' WHERE run_id = ?", payload.runId)
    expect(allowed()).toBe(false)
  })

  it('is told by name which calls it already made, never what was in them', async () => {
    saved()
    const id = await work()
    const first = await begin(id)
    for (const [invocationId, idempotent] of [['send-1', false], ['send-2', false], ['read-1', true]] as const) {
      f.runs.tools.start({ invocationId, runId: first.payload.runId, attemptId: f.runs.getRun(first.payload.runId)!.activeAttemptId!, tool: idempotent ? 'read' : 'Mail__send', idempotent, argsDigest: 'sha256:x', args: { body: PHRASE }, now: new Date(f.clock.now).toISOString() } as never)
      f.runs.tools.commit(invocationId, new Date(f.clock.now).toISOString())
    }
    await DELETIONS[0]!.act()
    await finish(f, first.payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    const { prompt } = (await begin(id, 2)).prepared
    expect(prompt).toContain('Mail__send ×2')
    expect(prompt).not.toMatch(/before repeating any\): .*read/)
  })

  it('a reset ends it, and neither its late words nor a chat reply still on its way land in the empty chat', async () => {
    const id = await work()
    const first = await begin(id)
    await f.bots.service.chatSend({ botId, text: 'Where do herons nest?', clientRequestId: 'q' })
    const chat = await begin(f.store.laneActivations(botId, 'chat', ['running'])[0]!.id)
    // The run ended; its words are still coming.
    f.runs.markTerminal(chat.payload.runId, 'completed')
    f.bots.settleRun(chat.payload.runId)
    await flush()
    // Its runs do not end in the time a reset gives them.
    Object.assign(f.host, { quiesceTimeoutMs: 20 })
    await f.bots.resetBot(botId, 'local')
    says(first.payload, PHRASE)
    await finish(f, first.payload, 'completed', { text: PHRASE })
    f.bots.settle(chat.payload, { text: PHRASE, messageId: 'late' })
    for (const timer of f.timers.splice(0)) timer.fn()
    await flush()
    expect(f.store.activation(id)!.status).toBe('cancelled')
    expect(f.store.dispatches(id)).toHaveLength(1)
    expect(chatOf(f, botId)).toEqual([])
    await f.restart({ crashed: true })
    expect(chatOf(f, botId)).toEqual([])
    expect(journal()).toBe('')
  })
})

describe('work that is not running then', () => {
  /** Work moved to another model, whose next turn is written and not started. */
  async function written() {
    const id = await work()
    const first = await begin(id)
    says(first.payload, `So far. ${PHRASE}`)
    f.bots.setModel(botId, id, 'now', { pick: { instanceId: 'pi:openrouter', model: 'next-model' } })
    await finish(f, first.payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    return { id, first }
  }

  it.each(DELETIONS)('$name after its next turn was written: that one never starts, and the work runs once from what is left', async ({ knows, act }) => {
    knows()
    const { id } = await written()
    await act()
    expect(await refused(id, 2)).toBe('bot_session_ended')
    const next = await begin(id, 3)
    expect(next.prepared.history).toBe('cleared')
    expect(held(next.payload.threadId)).toContain(BRIEF)
    expect(held(next.payload.threadId)).not.toContain(PHRASE)
    await finish(f, next.payload, 'completed', { text: 'Found it.' })
    expect(f.store.dispatches(id)).toHaveLength(3)
    expect(f.store.activation(id)!.status).toBe('done')
  })

  it.each([
    { name: 'nothing', act: async () => {} },
    { name: '/clear', act: async () => { await f.bots.clearChat(botId, 'local') } },
    { name: 'a restart', act: async () => { await f.restart({ crashed: true }) } }
  ])('$name deletes no source: the work goes on in its own conversation', async ({ act }) => {
    const { id, first } = await written()
    await act()
    const next = await begin(id, 2)
    expect(next.prepared.history).toBe('thread')
    expect(f.cleared).not.toContain(first.payload.threadId)
    expect(held(next.payload.threadId)).toContain('So far.')
    expect(f.store.workerSession(botId, first.payload.threadId)).toMatchObject({ activationId: id, n: 2, at: f.store.dispatch(id, 1)!.startedAt })
  })

  it.each(['clear', 'forget', 'wipe', 'reset'] as const)('the recent work tool respects %s even after a restart', async (action) => {
    saved()
    const id = await work(PHRASE)
    const first = await begin(id)
    const report = `The noon crossing is best. ${PHRASE}`
    await finish(f, first.payload, 'completed', { text: report })
    const recent = () => f.bots.tools.work.list(botId).recent.find((row) => row.workId === id)
    expect(recent()).toMatchObject({ title: PHRASE, report })
    if (action === 'clear') await f.bots.clearChat(botId, 'local')
    if (action === 'forget') await DELETIONS[0]!.act()
    if (action === 'wipe') await f.bots.wipeMemory(botId, 'saved', 'local')
    if (action === 'reset') await f.bots.resetBot(botId, 'local')
    await f.restart({ crashed: true })
    if (action === 'clear') expect(recent()).toMatchObject({ title: PHRASE, report })
    else if (action === 'forget') {
      expect(recent()?.report).toContain('The noon crossing is best.')
      expect(JSON.stringify(recent())).not.toContain(PHRASE)
    } else expect(recent()).toBeUndefined()

    const fresh = await begin(await work(BRIEF, 'new'))
    await finish(f, fresh.payload, 'completed', { text: 'New timetable.' })
    expect(f.bots.tools.work.list(botId).recent).toContainEqual(expect.objectContaining({ title: BRIEF, report: 'New timetable.' }))
  })

  it('done, with its last words still on their way: its report says it ended and holds none of them, also after a restart', async () => {
    saved()
    const id = await work()
    const first = await begin(id)
    f.runs.markTerminal(first.payload.runId, 'completed')
    f.bots.settleRun(first.payload.runId)
    await flush()
    expect(f.store.activation(id)!.status).toBe('done')
    await DELETIONS[0]!.act()
    f.bots.settle(first.payload, { text: PHRASE, messageId: 'late' })
    await flush()
    await f.restart({ crashed: true })
    expect(f.store.activation(id)!.result ?? '').not.toContain(PHRASE)
    expect(chatOf(f, botId).filter((row) => row.activationId === id)).toHaveLength(1)
    expect(everythingShown()).not.toContain(PHRASE)
  })

  it.each([
    { name: 'the history wiped', act: () => f.bots.wipeMemory(botId, 'saved', 'local') },
    { name: 'a reset', act: () => f.bots.resetBot(botId, 'local') }
  ])('$name while a done job\'s last words are on their way: its report never reaches the empty chat', async ({ act }) => {
    const id = await work()
    const first = await begin(id)
    f.runs.markTerminal(first.payload.runId, 'completed')
    f.bots.settleRun(first.payload.runId)
    await flush()
    await act()
    f.bots.settle(first.payload, { text: PHRASE, messageId: 'late' })
    for (const timer of f.timers.splice(0)) timer.fn()
    await flush()
    expect(chatOf(f, botId).filter((row) => row.activationId === id)).toEqual([])
  })

  it('a reset cut short before it reached the memory: what its work had said and nobody copied is not copied after', async () => {
    const first = await begin(await work())
    Object.assign(f.host, { quiesceTimeoutMs: 20 })
    says(first.payload, PHRASE)
    f.host.schedules = { ...f.host.schedules!, removeAll: () => { throw new Error('stopped here') } }
    await expect(f.bots.resetBot(botId, 'local')).rejects.toThrow('stopped here')
    await f.restart({ crashed: true })
    expect(journal()).not.toContain(PHRASE)
  })

  it('refused, and Mousse stops before that is settled: the work still goes on from what is left', async () => {
    saved()
    const { id } = await written()
    await DELETIONS[0]!.act()
    const payload = payloadOf(f, id, 2)
    expect(f.bots.prepare(payload)).toMatchObject({ code: 'bot_session_ended' })
    f.runs.markTerminal(payload.runId, 'cancelled', { error: 'bot_session_ended' })
    await f.restart({ crashed: true })
    const next = await begin(id, 3)
    expect(next.prepared.history).toBe('cleared')
    expect(held(next.payload.threadId)).not.toContain(PHRASE)
  })

  it('all it was asked is forgotten: it ends, with nothing more started', async () => {
    const id = await work(PHRASE)
    const first = await begin(id)
    const seq = real().memory.append({ botId, sourceKey: 'asked', kind: 'owner_msg', who: 'owner', lane: 'chat', text: PHRASE } as never)!
    real().memory.forget(botId, { refs: [`j${seq}`], by: 'owner_ui' })
    await finish(f, first.payload, 'interrupted', { text: PHRASE, outcome: { interruptedBy: 'bot_wall' } })
    expect(f.store.activation(id)).toMatchObject({ status: 'cancelled', endReason: 'forgotten' })
    expect(f.store.dispatches(id)).toHaveLength(1)
    expect(everythingShown() + JSON.stringify(f.store.activation(id))).not.toContain(PHRASE)
  })

  it('what it was asked loses the forgotten words and keeps the rest', async () => {
    saved()
    const id = await work(`${BRIEF}. ${PHRASE} Cheapest first.`)
    const first = await begin(id)
    await DELETIONS[0]!.act()
    await finish(f, first.payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    const next = await begin(id, 2)
    expect(held(next.payload.threadId)).toContain('Cheapest first.')
    expect(held(next.payload.threadId)).not.toContain(PHRASE)
  })
})

describe('copying threads into the history', () => {
  it('a transcript read again from its start gives a wiped history nothing back, and what the bot does next is kept', async () => {
    const old = await work()
    const first = await begin(old)
    says(first.payload, `Report. ${PHRASE}`)
    await finish(f, first.payload, 'completed', { text: `Report. ${PHRASE}` })
    expect(journal()).toContain(PHRASE)
    const ref = { botId, threadId: first.payload.threadId, lane: 'run' as const, activationId: old }
    await f.bots.wipeMemory(botId, 'saved', 'local')
    // Its cursor's row is no longer there: the transcript was rewritten.
    transcripts.set(ref.threadId, transcripts.get(ref.threadId)!.map((row) => ({ ...row, id: `${row.id}-rewritten` })))
    real().journal.syncNow(ref)
    await f.restart({ crashed: true })
    expect(journal()).not.toContain(PHRASE)
    const later = await begin(await work('Something else', 'later'))
    says(later.payload, 'A fresh finding.')
    await finish(f, later.payload, 'completed', { text: 'A fresh finding.' })
    expect(journal()).toContain('A fresh finding.')
  })

  it("an older build's threads are still copied until something is deleted, and never after", async () => {
    const strip = () => f.store.run("UPDATE bot_dispatches SET prompt_json = json_remove(prompt_json, '$.session')")
    const id = await work()
    const first = await begin(id)
    f.store.run("DELETE FROM bot_memory_state WHERE key = 'session_generation' OR key LIKE 'worker_session:%'")
    strip()
    says(first.payload, 'Before the update.')
    real().journal.syncNow({ botId, threadId: first.payload.threadId, lane: 'run', activationId: id })
    expect(journal()).toContain('Before the update.')
    // Its conversation was never bound, so it is not proven: the work goes on, in a new one.
    await f.restart({ crashed: true })
    expect((await begin(id, 2)).prepared.history).toBe('cleared')
    strip()
    real().memory.wipe(botId, true)
    says(first.payload, 'After the wipe.')
    real().journal.syncNow({ botId, threadId: first.payload.threadId, lane: 'run', activationId: id })
    expect(journal()).not.toContain('After the wipe.')
  })
})

describe('the other conversations of the bot', () => {
  it('the chat turn that forgets goes on and answers, and the next one starts from a cleared context', async () => {
    saved()
    await f.bots.service.chatSend({ botId, text: 'Forget the heron.', clientRequestId: 'forget' })
    const chat = await begin(f.store.laneActivations(botId, 'chat', ['running'])[0]!.id)
    real().memory.forget(botId, { id: entry(), by: 'chat', activationId: chat.payload.activationId })
    expect(chat.prepared.authority.time.signal.aborted).toBe(false)
    expect(check(chat.prepared).ok).toBe(true)
    await finish(f, chat.payload, 'completed', { text: 'Forgotten.' })
    expect(everythingShown()).toContain('Forgotten.')
    await f.bots.service.chatSend({ botId, text: 'What nests where?', clientRequestId: 'next' })
    const next = await begin(f.store.laneActivations(botId, 'chat', ['running'])[0]!.id)
    expect(next.payload.threadId).toBe(chat.payload.threadId)
    expect(held(next.payload.threadId)).not.toContain(PHRASE)
  })

  it('a context thread many jobs ask starts anew once after a Forget, and is kept otherwise', async () => {
    saved()
    const definitions = f.host.definitions
    const current = definitions.revision(botId, f.store.registry(botId)!.revision!)!
    f.store.setPublished(botId, definitions.publishRevision({ ...current, context: [{ key: 'docs', title: 'Docs expert', agent: { instructions: 'You know the docs.' }, model: { mode: 'auto' } }] }).revision!)
    const turn = await begin(await work('Read the docs', 'docs'))
    const ask = async (question: string) => {
      const asked = turn.prepared.authority.consult!({ context: 'docs', question })
      void asked.catch(() => undefined)
      await flush()
      const n = f.store.dispatches(turn.payload.activationId).filter((row) => row.kind === 'consult').at(-1)!.n
      const consult = await begin(turn.payload.activationId, n)
      says(consult.payload, `Answer. ${PHRASE}`)
      await finish(f, consult.payload, 'completed', { text: 'Answer.' })
      return consult.payload.threadId
    }
    const thread = await ask('one')
    expect(await ask('two')).toBe(thread)
    expect(f.cleared).not.toContain(thread)
    await DELETIONS[0]!.act()
    await finish(f, turn.payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    const next = await begin(turn.payload.activationId, f.store.lastMainDispatch(turn.payload.activationId)!.n)
    turn.prepared = next.prepared
    void next.prepared.authority.consult!({ context: 'docs', question: 'three' }).catch(() => undefined)
    await flush()
    const n = f.store.dispatches(turn.payload.activationId).filter((row) => row.kind === 'consult').at(-1)!.n
    const third = await begin(turn.payload.activationId, n)
    expect(third.payload.threadId).toBe(thread)
    expect(f.cleared.filter((id) => id === thread)).toHaveLength(1)
    expect(held(thread)).not.toContain(PHRASE)
  })

  it("another bot's running work, and this one's permissions, are left alone", async () => {
    saved()
    const other = (await createBot(f, { name: 'Other', reply: 'Hello!', clientRequestId: 'other' })).botId
    const theirs = await begin((await f.bots.activate({ botId: other, input: 'Sort the shed list', clientRequestId: 'theirs' })).id)
    const mine = await begin(await work())
    const grant = f.store.activeGrant(botId)
    await DELETIONS[0]!.act()
    expect(mine.prepared.authority.time.signal.aborted).toBe(true)
    expect(theirs.prepared.authority.time.signal.aborted).toBe(false)
    expect(check(theirs.prepared).ok).toBe(true)
    expect(f.store.workerSession(other, theirs.payload.threadId)).toBeDefined()
    expect(f.store.activeGrant(botId)).toEqual(grant)
  })

  it('what a subagent returned before is not read back, and its title is free again', async () => {
    saved()
    const id = await work()
    const first = await begin(id)
    await first.prepared.authority.subagents!.start({ title: 'Scout', brief: 'Look around.' })
    const child = await startSubagent(f, subagentRuns(f, id)[0]!)
    write(child.payload.threadId, { turnId: child.payload.runId, content: `Seen. ${PHRASE}` })
    await finish(f, child.payload, 'completed', { text: `Seen. ${PHRASE}` })
    await DELETIONS[0]!.act()
    await finish(f, first.payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    const next = await begin(id, 2)
    expect(held(next.payload.threadId)).not.toMatch(/Scout|heron/)
    const subagents = next.prepared.authority.subagents!
    expect(await subagents.result({})).toMatchObject({ subagents: [] })
    expect(await subagents.send({ subagent: 'Scout', message: 'And?' })).toHaveProperty('refused')
    expect(await subagents.start({ title: 'Scout', brief: 'Look again.' })).toHaveProperty('started')
    expect(journal()).not.toContain(PHRASE)
  })
})
