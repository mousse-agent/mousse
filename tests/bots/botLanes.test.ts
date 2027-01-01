/**
 * Bot Phase 1 §3.1 and §5.3.2: each bot has two lanes, side by side. The chat lane runs the
 * owner's messages in order on the home thread; the run lane runs manual and scheduled runs on
 * threads of their own, each with the run pack of its schedule, and posts a run report.
 */
import { BotEngine } from '../../src/mms/bots/activation/BotEngine'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { botFixture, chatOf, createBot, finish, flush, runDispatch, start, type BotFixture } from './botFixture'

const PHONE = `nod_${'7'.repeat(26)}`
const LAPTOP = `nod_${'8'.repeat(26)}`

let f: BotFixture
let botId: string

beforeEach(async () => {
  f = botFixture()
  ;({ botId } = await createBot(f, { name: 'Ticker', reply: 'Hi.' }))
})

afterEach(() => f.close())

async function send(text: string, clientRequestId: string) {
  await f.bots.service.chatSend({ botId, text, clientRequestId })
  await flush()
}

const lane = (which: 'chat' | 'run', statuses: Array<'running' | 'queued'>) => f.store.laneActivations(botId, which, statuses)

describe('two lanes', () => {
  it('a chat message during a run starts at once', async () => {
    const run = await f.bots.activate({ botId, input: 'Tidy the notes', clientRequestId: 'r1' })
    expect(run).toMatchObject({ status: 'running', threadId: `thread:bot:${botId}:act:${run.id}` })
    await send('How is it going?', 'm1')
    const [chat] = lane('chat', ['running'])
    expect(chat).toMatchObject({ threadId: `thread:bot:${botId}` })
    expect(lane('run', ['running']).map((row) => row.id)).toEqual([run.id])
    // Both run at the same time.
    const a = await start(f, run.id)
    const b = await start(f, chat!.id)
    await finish(f, b.payload, 'completed', { text: 'Halfway.' })
    await finish(f, a.payload, 'completed', { text: 'Notes tidied.' })
    expect(chatOf(f, botId).slice(-2)).toMatchObject([{ kind: 'text', text: 'Halfway.' }, { kind: 'run_report', text: 'Notes tidied.', activationId: run.id }])
  })

  // The turn's logged wait counts from the owner's message (`PreparedBotTurn.askedAt`), not from when it was dispatched.
  it("an owner's chat turn carries when their message was taken; a run's turn does not", async () => {
    const sent = await f.bots.service.chatSend({ botId, text: 'How is it going?', clientRequestId: 'm1' })
    f.clock.now += 90_000
    const chat = await start(f, sent.message.activationId!)
    expect(chat.prepared.askedAt).toBe(sent.message.at)
    const run = await f.bots.activate({ botId, input: 'Tidy the notes', clientRequestId: 'r1' })
    expect((await start(f, run.id)).prepared.askedAt).toBeUndefined()
  })

  // The chat's turns start their runtime with the same scratch, and the `TMPDIR` in it on macOS and Linux, so the
  // process kept warm for the chat is reused; nothing a turn left there reaches the next one.
  it("a bot's chat turns share one scratch folder, emptied between them; a run has its own", async () => {
    await send('one', 'm1')
    const [first] = lane('chat', ['running'])
    const one = await runDispatch(f, first!.id, 1, { text: 'One.', during: (prepared) => writeFileSync(join(prepared.scratch, 'left.txt'), 'x') })
    expect(existsSync(one.scratch)).toBe(false)
    await send('two', 'm2')
    const [second] = lane('chat', ['running'])
    const { payload, prepared: two } = await start(f, second!.id)
    expect(two.scratch).toBe(one.scratch)
    expect(two.authority.workspace?.scratch).toBe(one.authority.workspace?.scratch)
    expect(existsSync(join(two.scratch, 'tmp'))).toBe(true)
    expect(existsSync(join(two.scratch, 'left.txt'))).toBe(false)
    const run = await f.bots.activate({ botId, input: 'go', clientRequestId: 'r1' })
    const { prepared: ran } = await start(f, run.id)
    expect(ran.scratch).not.toBe(two.scratch)
    await finish(f, payload, 'completed', { text: 'Two.' })
  })

  // A start looks at every ended turn, and thousands of them name the one chat folder.
  it('a start keeps the chat folder a paused turn holds, however many ended turns name it, and removes it once none does', async () => {
    await send('one', 'm1')
    const ended = lane('chat', ['running'])[0]!.id
    const { scratch } = await runDispatch(f, ended, 1, { text: 'One.' })
    await send('two', 'm2')
    const paused = lane('chat', ['running'])[0]!.id
    await start(f, paused)
    f.store.moveActivation(paused, ['running'], 'paused', { endReason: 'uncertain' })
    expect(f.store.activation(ended)?.scratch).toBe(f.store.activation(paused)?.scratch)
    writeFileSync(join(scratch, 'kept.txt'), 'x')

    const read = f.store.activationsWith.bind(f.store)
    const readsOfAStart = async () => {
      let reads = 0
      f.store.activationsWith = (statuses) => { reads++; return read(statuses) }
      f.bots.close()
      f.bots = new BotEngine(f.host)
      await f.bots.reconcileOnStartup()
      f.store.activationsWith = read
      return reads
    }
    const few = await readsOfAStart()
    const columns = f.store.all("SELECT name FROM pragma_table_info('bot_activations') WHERE name NOT IN ('id', 'idempotency_key')").map((row) => String(row.name)).join(', ')
    for (let n = 0; n < 20; n++)
      f.store.run(`INSERT INTO bot_activations(id, idempotency_key, ${columns}) SELECT id || ?, idempotency_key || ?, ${columns} FROM bot_activations WHERE id = ?`, `-${n}`, `-${n}`, ended)
    expect(await readsOfAStart()).toBe(few)
    expect(existsSync(join(scratch, 'kept.txt'))).toBe(true)

    f.store.moveActivation(paused, ['paused'], 'cancelled', { endReason: 'stopped' })
    await readsOfAStart()
    expect(existsSync(scratch)).toBe(false)
  })
})

/**
 * Messages the owner sends one after another, while the bot answers the first or before its turn starts, are one
 * conversation: they are answered together, never by a turn that sees the later one alone. The paths a follow-up takes:
 * - the turn runs on a runtime that takes steers: it reads the follow-up as it works, and answers it after what it wrote;
 * - the runtime can't take steers, or the turn ends first: the turn posts its reply, then answers the follow-up in the
 *   same thread (its history holds the first message);
 * - the turn ends without reading it (a failure, a Stop): the follow-up gets a turn of its own that holds it;
 * - the first message's turn has not started yet: the follow-up joins it, and that turn's request carries both;
 * - another device's message, or a tap on an answer, starts its own turn (it is held to its own limit).
 */
describe('messages sent one after another', () => {
  const ownerRows = () => chatOf(f, botId).filter((message) => message.author === 'owner')
  const botTexts = () => chatOf(f, botId).filter((message) => message.author === 'bot').map((message) => message.text)

  it('a follow-up sent while the bot answers reaches its turn, and its reply answers it', async () => {
    await send("wdym you can't reach the thread? It's right there and moves", 'm1')
    const [turn] = lane('chat', ['running'])
    const { payload, prepared } = await start(f, turn!.id)
    prepared.steer!.attached()
    await send('mousse', 'm2')
    // No turn of its own: the follow-up belongs to the turn that is answering.
    expect(lane('chat', ['queued'])).toEqual([])
    expect(ownerRows().at(-1)).toMatchObject({ text: 'mousse', activationId: turn!.id })
    const taken = prepared.steer!.take()!
    // The owner's own words, in one block that asks for an answer, then what to do with them.
    expect(taken.text.startsWith('<mousse_message from="owner" reply="required">\nmousse\n</mousse_message>\n\n')).toBe(true)
    expect(taken.text).toContain('is in the chat and stays there')
    prepared.steer!.accepted(taken.token)
    await finish(f, payload, 'completed', { text: 'You were right: I told the acrylic thread in mousse to retake the screenshots.' })
    expect(f.store.activation(turn!.id)).toMatchObject({ status: 'done' })
    expect(f.store.dispatch(turn!.id, 2)).toBeUndefined()
    expect(botTexts().slice(-1)).toEqual(['You were right: I told the acrylic thread in mousse to retake the screenshots.'])
    expect(lane('chat', ['queued', 'running'])).toEqual([])
  })

  /**
   * The follow-up cuts the reply, and Claude Code resumes the session with its own "No response requested." line, which
   * the turn then ends on (the runtime's result, or a model that copied it from its history). Inputs: the placeholder
   * alone / after a partial reply / again on the retry / in an owner's turn vs a wake-up.
   */
  describe('a reply that ends on the runtime\'s "No response requested."', () => {
    /** The owner's turn reads their second message as a steer while it answers; `tool`: a call it made before. */
    async function cutTurn(tool?: string): Promise<{ turn: string; payload: Awaited<ReturnType<typeof start>>['payload']; follow: string }> {
      await send('what changed in the release?', 'm1')
      const [turn] = lane('chat', ['running'])
      const { payload, prepared } = await start(f, turn!.id)
      if (tool) expect(prepared.authority.check({ kind: 'app', tool, args: {} })).toMatchObject({ ok: true })
      prepared.steer!.attached()
      const follow = (await f.bots.service.chatSend({ botId, text: 'and is it merged?', clientRequestId: 'm2' })).message.id
      const taken = prepared.steer!.take()!
      prepared.steer!.accepted(taken.token)
      return { turn: turn!.id, payload, follow }
    }
    const placeholderRows = () => chatOf(f, botId).filter((message) => message.author === 'bot' && /No response requested/i.test(message.text))
    const botRows = (turn: string) => chatOf(f, botId).filter((message) => message.activationId === turn && message.author === 'bot')

    // Seen the runtime's way (`TurnResult.steerUnanswered`, carried to `settle` as `unanswered`) or by its placeholder
    // anywhere in the reply, after a call that changed something too: what it wrote before is in the chat and stays.
    it.each([
      ['the runtime says the steer went unanswered', { text: 'Two fixes landed.', unanswered: true }, 'Two fixes landed.', undefined],
      ['the runtime says so after a memory_save', { text: 'Saved it.', unanswered: true }, 'Saved it.', 'memory_save'],
      ['the placeholder alone', { text: 'No response requested.' }, undefined, undefined],
      ['the placeholder after a partial reply', { text: 'Two fixes landed.\n\nNo response requested.' }, 'Two fixes landed.', undefined],
      ['the placeholder before more words', { text: 'No response requested.\n\nTwo fixes landed.' }, 'Two fixes landed.', undefined],
      ['the placeholder without its full stop', { text: 'Two fixes landed.\n\nno response requested' }, 'Two fixes landed.', undefined]
    ] as const)('%s: the turn goes on once to answer the owner', async (_name, end, kept, tool) => {
      const { turn, payload, follow } = await cutTurn(tool)
      await finish(f, payload, 'completed', end)
      expect(botRows(turn).map((message) => message.text)).toEqual(kept ? [kept] : [])
      expect(f.store.activation(turn)?.status).toBe('running')
      const { payload: next, prepared } = await start(f, turn, 2)
      expect(prepared.prompt).toContain('nothing you wrote after their new message answered them')
      expect(prepared.prompt).toContain('what changed in the release?')
      expect(prepared.prompt).toContain('and is it merged?')
      expect(prepared.prompt.includes('is in the chat and stays there')).toBe(kept !== undefined)
      await finish(f, next, 'completed', { text: 'And yes, it merged.' })
      expect(botRows(turn).map((message) => message.text)).toEqual([...(kept ? [kept] : []), 'And yes, it merged.'])
      expect(botRows(turn).at(-1)).toMatchObject({ kind: 'text', replyTo: { id: follow } })
      expect(f.store.activation(turn)?.status).toBe('done')
    })

    it('the run ends before its words arrive: the turn waits for them, and then the cut is seen', async () => {
      const { turn, payload } = await cutTurn()
      f.runs.markTerminal(payload.runId, 'completed')
      f.bots.settleRun(payload.runId)
      await flush()
      expect(botRows(turn)).toEqual([])
      f.bots.settle(payload, { text: 'Two fixes landed.', unanswered: true })
      await flush()
      expect(botRows(turn).map((message) => message.text)).toEqual(['Two fixes landed.'])
      expect(f.store.activation(turn)?.status).toBe('running')
      const { prepared } = await start(f, turn, 2)
      expect(prepared.prompt).toContain('nothing you wrote after their new message answered them')
    })
  })

  // Whatever the turn did, its reply posts and the turn goes on to the message it never read.
  it.each(['none', 'read', 'memory_list', 'work_start', 'memory_save', 'set_profile'])('a follow-up unread after %s is answered next, after the reply to the first', async (tool) => {
    const first = await f.bots.service.chatSend({ botId, text: 'hi', clientRequestId: 'm1' })
    const turn = first.message.activationId!
    const { payload, prepared: firstPrepared } = await start(f, turn)
    if (tool !== 'none') expect(firstPrepared.authority.check(tool === 'read'
      ? { kind: 'builtin', tool: 'read', nativeName: 'read', args: { path: `${firstPrepared.authority.workspace!.scratch}/note.txt` } }
      : { kind: 'app', tool, args: {} })).toMatchObject({ ok: true })
    if (tool === 'read') f.chips.set(`${turn}:d1`, [{ icon: 'read', text: 'read your threads' }])
    const second = await f.bots.service.chatSend({ botId, text: 'check the flat', clientRequestId: 'm2' })
    f.bots.service.markRead(botId, second.message.seq)
    await finish(f, payload, 'completed', { text: 'Hi! What can I do?' })
    const replies = () => chatOf(f, botId).filter((m) => m.activationId === turn && m.author === 'bot' && m.kind === 'text')
    expect(replies()).toMatchObject([{ text: 'Hi! What can I do?', replyTo: { id: first.message.id } }])
    if (tool === 'read') expect(replies()[0]?.chips).toContainEqual({ icon: 'read', text: 'read your threads' })
    expect(f.store.activation(turn)?.status).toBe('running')
    const { payload: next, prepared } = await start(f, turn, 2)
    expect(prepared.history).toBe('thread')
    expect(prepared.prompt).toContain('is in the chat and stays there')
    expect(prepared.prompt).toContain('check the flat')
    await finish(f, next, 'completed', { text: 'Checking the flat now.' })
    expect(replies()).toHaveLength(2)
    expect(replies().at(-1)).toMatchObject({ text: 'Checking the flat now.', replyTo: { id: second.message.id } })
    expect(replies().at(-1)!.seq).toBeGreaterThan(second.message.seq)
  })

  it.each(['cancelled', 'failed', 'running', 'done'] as const)('a restart with the turn %s posts its first reply no second time, and the last one once', async (end) => {
    const first = await f.bots.service.chatSend({ botId, text: 'hi', clientRequestId: 'm1' })
    const turn = first.message.activationId!
    const { payload } = await start(f, turn)
    await send('check the flat', 'm2')
    await finish(f, payload, 'completed', { text: 'Hi! What can I do?' })
    if (end === 'done') {
      const { payload: second } = await start(f, turn, 2)
      const since = new Date(f.clock.now).toISOString()
      f.host.threadWords = (_, runId) => runId === second.runId ? [{ messageId: 'answer', text: 'Checking the flat.', since }] : []
      f.runs.markTerminal(second.runId, 'completed')
    } else if (end !== 'running') f.store.moveActivation(turn, ['running'], end, { endReason: 'stopped' })
    await f.restart({ crashed: true })
    if (f.store.activation(turn)?.status === 'running') {
      const dispatch = f.store.lastMainDispatch(turn)!
      await finish(f, (await start(f, turn, dispatch.n)).payload, 'completed', { text: 'Checking the flat.' })
    }
    await f.bots.reconcileOnStartup()
    expect(chatOf(f, botId).filter((m) => m.activationId === turn && m.kind === 'text' && m.author === 'bot').map((m) => m.text))
      .toEqual(['Hi! What can I do?', ...(end === 'done' || end === 'running' ? ['Checking the flat.'] : [])])
  })

  it('a follow-up the turn never read before it failed is answered by a turn of its own, with what the failed one held', async () => {
    await send('first', 'm1')
    const [turn] = lane('chat', ['running'])
    const { payload } = await start(f, turn!.id)
    const second = await f.bots.service.chatSend({ botId, text: 'second', clientRequestId: 'm2' })
    await finish(f, payload, 'failed', { outcome: { error: 'boom' } })
    expect(f.store.activation(turn!.id)?.status).toBe('failed')
    const [again] = lane('chat', ['running'])
    expect(again).toMatchObject({ trigger: { input: 'first\n\nsecond' } })
    expect(ownerRows().slice(-2).map((row) => row.activationId)).toEqual([again!.id, again!.id])
    // It is the owner's own message: the turn may act on their threads, as any turn their message started.
    expect(f.bots.ownerTurn(again!.id)).toEqual({})
    await runDispatch(f, again!.id, 1, { text: 'two' })
    expect(chatOf(f, botId).at(-1)).toMatchObject({ text: 'two', replyTo: { id: second.message.id } })
  })

  it.each([
    ['running', PHONE, true],
    ['running', LAPTOP, false],
    ['queued', PHONE, true],
    ['queued', LAPTOP, false]
  ] as const)('%s turn from a phone: a follow-up from %s joins it: %s', async (status, node, joins) => {
    if (status === 'queued') await send('Hold the chat lane', 'hold')
    const first = await f.bots.service.chatSend({ botId, text: 'first', clientRequestId: 'first', from: { node: PHONE } })
    const second = await f.bots.service.chatSend({ botId, text: 'second', clientRequestId: 'second', from: { node } })
    expect(second.message.activationId === first.message.activationId).toBe(joins)
    expect(f.store.activation(second.message.activationId!)?.status).toBe(joins ? status : 'queued')
  })

  it("withdrawing a device reaches all its queued messages, including joined follow-ups", async () => {
    await send('Hold the chat lane', 'hold')
    const messages = []
    for (const [id, node] of [['l1', LAPTOP], ['p1', PHONE], ['p2', PHONE]] as const) {
      messages.push((await f.bots.service.chatSend({ botId, text: id, clientRequestId: id, from: { node } })).message)
    }
    expect(f.bots.service.waitingFrom([PHONE])).toBe(2)
    expect(await f.bots.service.withdrawQueued((_id, node) => node === PHONE)).toBe(2)
    expect(f.bots.service.waitingFrom([PHONE])).toBe(0)
    expect(f.store.activation(messages[0]!.activationId!)?.status).toBe('queued')
    for (const message of messages.slice(1)) expect(f.store.activation(message.activationId!)?.status).toBe('cancelled')
  })

  it('a message that joined a running turn unread is withdrawn too, and starts no turn once that one ends', async () => {
    const first = (await f.bots.service.chatSend({ botId, text: 'p1', clientRequestId: 'p1', from: { node: PHONE } })).message
    const { payload } = await start(f, first.activationId!)
    await f.bots.service.chatSend({ botId, text: 'p2', clientRequestId: 'p2', from: { node: PHONE } })
    expect(f.bots.service.waitingFrom([PHONE])).toBe(1)
    expect(await f.bots.service.withdrawQueued((_id, node) => node === PHONE)).toBe(1)
    await finish(f, payload, 'interrupted')
    expect(f.store.activation(first.activationId!)?.status).not.toBe('running')
    expect(lane('chat', ['queued', 'running'])).toEqual([])
  })
})

describe('the run lane', () => {
  it('activationOf answers each thread\'s lane, and nothing once the work ended; scratch goes at each run\'s end', async () => {
    const run = await f.bots.activate({ botId, input: 'go', clientRequestId: 'r1' })
    await send('hi', 'm1')
    const [chat] = lane('chat', ['running'])
    expect(f.bots.tools.activationOf(`thread:bot:${botId}`)).toMatchObject({ botId, activationId: chat!.id, lane: 'chat', role: 'home' })
    expect(f.bots.tools.activationOf(run.threadId!)).toMatchObject({ botId, activationId: run.id, lane: 'run', role: 'activation' })
    expect(f.bots.tools.activationOf('thread:someone-else')).toBeUndefined()
    const prepared = await runDispatch(f, run.id, 1, { text: 'done' })
    expect(existsSync(prepared.scratch)).toBe(false)
    expect(f.bots.tools.activationOf(run.threadId!)).toBeUndefined()
    await runDispatch(f, chat!.id, 1, { text: 'hello' })
    expect(f.bots.tools.activationOf(`thread:bot:${botId}`)).toBeUndefined()
    // Startup capture gives each thread's new rows to the latest activation that ran there.
    expect(f.store.captureThreads().filter((thread) => thread.botId === botId).map((thread) => [thread.role, thread.lastActivation])).toEqual(expect.arrayContaining([
      ['home', { id: chat!.id, lane: 'chat' }],
      ['activation', { id: run.id, lane: 'run' }]
    ]))
  })

  it('startup capture looks through the dispatches once, not once for each thread', () => {
    const all = f.store.all.bind(f.store)
    let sql = ''
    f.store.all = (query, ...params) => { sql = query; return all(query, ...params) }
    f.store.captureThreads()
    const plan = all(`EXPLAIN QUERY PLAN ${sql}`).map((row) => String(row.detail))
    expect(plan.filter((step) => step.startsWith('CORRELATED'))).toEqual([])
  })
})
