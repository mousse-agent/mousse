/**
 * "Use your threads" as the bot engine holds it: one ask and one card (what Allow gives, plainly: threads it starts run
 * with full access), About with Remove and its switch, which turns get which thread tools, and what the bot is told. The
 * tools themselves are in
 * tests/run/botThreadTools.test.ts and the service's side in tests/run/botThreadsDaemon.test.ts.
 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { launchedThreadsOf, remoteLaunchedThreadsOf, watchLaunchedThreads, type LaunchedThreadMeta } from '../../src/mms/bots/launchedThreads'
import { BOT_LAUNCHED_RECENT_MS } from '../../src/shared/bots/personal/chat'
import type { RunRecord } from '../../src/mms/run/types'
import type { Thread } from '../../src/shared/types'
import { threadsActOf, threadsReadOnlyOf } from '../../src/mms/bots/activation/BotEngine'
import type { BotActivationTrigger } from '../../src/shared/bots/personal/definition'
import { BOT_SCHEDULES_NOT_OWNER_TEXT, BOT_THREADS_NOT_OWNER_TEXT, botAppToolRefusal } from '../../src/shared/bots/personal/walls'
import { botInstructions } from '../../src/mms/bots/instructions'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

describe('"use your threads" in the bot engine', () => {
  let f: BotFixture
  let botId: string
  const cards = () => chatOf(f, botId).filter((message) => message.ask)
  const line = (text: string | undefined) => text!.slice(text!.indexOf('What your owner allows now')).split('\n').find((row) => row.startsWith("- Use your owner's threads"))
  /** The bot's own "use your threads" switch in About. */
  const setThreads = (enabled: boolean) => f.bots.service.setPermission(botId, f.bots.service.get(botId).permissions.find((entry) => entry.title === 'use your threads')!.id, enabled)

  beforeEach(async () => {
    f = botFixture()
    f.host.instructions = (bot) => botInstructions(bot)
    await f.bots.reconcileOnStartup()
    botId = (await createBot(f, { name: 'Alpha', description: 'Help me with my work.', reply: 'Hello.' })).botId
  })
  afterEach(() => f.close())

  async function chat(text: string, id: string) {
    await f.bots.service.chatSend({ botId, text, clientRequestId: id })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    return { activation, ...(await start(f, activation.id)) }
  }

  async function run(id: string) {
    const activation = await f.bots.activate({ botId, input: 'Check my threads.', clientRequestId: id })
    return { id: activation.id, ...(await start(f, activation.id)) }
  }

  // A chat turn the owner's message or tapped answer started, a turn a thread's outcome, an unanswered question or
  // another of the owner's bots started (docs/plans/bot-turn-capabilities.md, rule 3), and every run, may start, message,
  // stop or archive threads.
  // A run is read by its trigger (`deriveBotProvenance`): one with none names no start, and only reads (#1360).
  const turns: Array<[string, { lane: 'chat' | 'run'; idempotencyKey: string; trigger?: BotActivationTrigger }, boolean, string]> = [
    ['the owner\'s message', { lane: 'chat', idempotencyKey: 'chat:req-1' }, true, ''],
    ['the owner\'s tapped answer', { lane: 'chat', idempotencyKey: 'answer:req-1' }, true, ''],
    ['work the chat handed off', { lane: 'run', idempotencyKey: 'work:act-1:call-1', trigger: { kind: 'work', input: 'Do it', title: 'Job', from: 'act-1' } }, true, ''],
    ['a reminder\'s work', { lane: 'run', idempotencyKey: 'reminder:r1', trigger: { kind: 'work', input: 'Do it', title: 'Job', from: 'r1' } }, true, ''],
    ['a run started by hand', { lane: 'run', idempotencyKey: 'manual:m1', trigger: { kind: 'manual', input: 'Do it' } }, true, ''],
    ['a run whose trigger names no start', { lane: 'run', idempotencyKey: 'wake:w1' }, false, BOT_THREADS_NOT_OWNER_TEXT],
    // A turn a thread's outcome starts in the chat may carry on the work it was told about (#1359).
    ['a wake in the chat', { lane: 'chat', idempotencyKey: 'wake:w1' }, true, ''],
    ['a question no one answered', { lane: 'chat', idempotencyKey: 'question:q1:default' }, true, ''],
    ['a thread outcome notice', { lane: 'chat', idempotencyKey: 'job:j1:a1' }, true, ''],
    ['a scheduled run', { lane: 'run', idempotencyKey: 'sched:b1:s1:2026-11-13T09:00:00.000Z', trigger: { kind: 'schedule', input: 'Check', scheduleId: 's1', occurrenceAt: '2026-11-13T09:00:00.000Z' } }, true, ''],
    ['the bot\'s first message', { lane: 'chat', idempotencyKey: 'create:req-1' }, true, ''],
    ['another bot\'s message', { lane: 'chat', idempotencyKey: 'botmsg:m1' }, true, ''],
    // Resume's retry of a turn a usage limit stopped acts as its original could.
    ['the owner\'s message Resume retried', { lane: 'chat', idempotencyKey: 'chat:resume:a1' }, true, ''],
    ['a wake Resume retried', { lane: 'chat', idempotencyKey: 'resume:wake:a1' }, true, ''],
    ['a question no one answered, Resume retried', { lane: 'chat', idempotencyKey: 'resume:question:a1' }, true, ''],
    ['a thread outcome notice Resume retried', { lane: 'chat', idempotencyKey: 'resume:job:a1' }, true, ''],
    ['a thread\'s message Resume retried', { lane: 'chat', idempotencyKey: 'resume:threadmsg:a1' }, true, ''],
    ['the bot\'s first message Resume retried', { lane: 'chat', idempotencyKey: 'resume:create:a1' }, true, ''],
    ['another bot\'s message Resume retried', { lane: 'chat', idempotencyKey: 'resume:a1' }, true, '']
  ]
  it.each(turns)('%s', (_name, row, all, refusal) => {
    expect(threadsActOf(row)).toBe(all)
    // What a start is answered with in a turn holding only the reading tools.
    const readOnly = threadsReadOnlyOf(row)
    const bot = { check: () => ({ ok: true as const }), skills: new Set<string>(), appTools: new Set(['thread_list', 'thread_read']), ...(readOnly ? { threadsReadOnly: readOnly } : {}) }
    expect(all ? undefined : botAppToolRefusal(bot, 'thread_create', {})).toBe(all ? undefined : refusal)
    // A chat turn is offered every thread tool whatever started it (#1360), and the call is refused where it may not act.
    const offered = { ...bot, appTools: new Set(['thread_list', 'thread_read', 'thread_create', 'schedule_list', 'schedule_create']) }
    expect(botAppToolRefusal(offered, 'thread_create', {})).toBe(all ? undefined : refusal)
    expect(botAppToolRefusal(offered, 'schedule_create', {})).toBe(all ? undefined : BOT_SCHEDULES_NOT_OWNER_TEXT)
    expect(botAppToolRefusal(offered, 'thread_read', {})).toBeUndefined()
  })

  it('a chat turn another device\'s message started is held to that device\'s limit; this computer\'s own window is not', async () => {
    await f.bots.service.chatSend({ botId, text: 'From my phone: start a thread.', clientRequestId: 'p1', from: { limit: 'ask' } })
    const phone = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    expect(f.bots.ownerTurn(phone.id)).toEqual({ limit: 'ask' })
    const turn = await start(f, phone.id)
    // It asks, and waits at the wall; the owner's answer from this computer continues it, still held to the phone.
    turn.prepared.authority.escalate!({ permission: { tool: 'threads' }, reason: 'You asked.' })
    await finish(f, turn.payload, 'completed', { text: 'Asked.' })
    await f.bots.service.answer(botId, cards().find((card) => card.ask?.status === 'open')!.ask!.askId, 'not_now')
    await flush()
    expect(f.bots.ownerTurn(phone.id)).toEqual({ limit: 'ask' })
    await finish(f, (await start(f, phone.id, 2)).payload, 'completed', { text: 'OK.' })

    const desk = await chat('From the computer.', 'd1')
    expect(f.bots.ownerTurn(desk.activation.id)).toEqual({})
    await finish(f, desk.payload, 'completed', { text: 'OK.' })

    // Work may act on threads, held to no other device's limit.
    const work = await run('w1')
    expect(f.bots.ownerTurn(work.id)).toEqual({})
    await finish(f, work.payload, 'completed', { text: 'Done.' })
  })

  it('the run of a bot turn names the bot (a launch record keeps that run); any other run names none', async () => {
    const turn = await chat('Hello.', 'r1')
    expect(f.bots.botOfRun(turn.payload.runId)).toEqual({ botId, name: 'Alpha' })
    expect(f.bots.botOfRun('run:not-a-bot')).toBeUndefined()
    await finish(f, turn.payload, 'completed', { text: 'Hi.' })
  })

  it('deleting a bot withdraws its messages still waiting in its owner\'s threads, under its name', async () => {
    const withdrawn = vi.fn()
    f.host.threadsWithdrawn = withdrawn
    // A chat turn gives the bot its chat thread, the sender of its messages.
    const turn = await chat('Hello.', 'm1')
    await finish(f, turn.payload, 'completed', { text: 'Hi.' })
    const homeThreadId = f.store.registry(botId)!.homeThreadId
    expect(homeThreadId).toEqual(expect.any(String))
    await f.bots.remove(botId, 'local')
    expect(withdrawn).toHaveBeenCalledTimes(1)
    expect(withdrawn).toHaveBeenCalledWith({ botId, threadIds: [homeThreadId], name: 'Alpha' })
  })

  // Its approval shows in the bot chat's needs-you slot, so the bot needs the owner, and Needs me counts it.
  it('a thread it started that waits on the owner: the bot needs them, until the thread goes on', async () => {
    const thread = { threadId: 't1', title: 'Fix login', startedAt: new Date(f.clock.now).toISOString(), updatedAt: new Date(f.clock.now).toISOString() }
    const presence = () => f.bots.service.list().bots.find((bot) => bot.id === botId)!.presence!
    f.launched = () => [{ ...thread, status: 'needs_input' }]
    expect(presence()).toMatchObject({ state: 'needs_you', line: 'Waiting for you in Fix login', needsYou: true })
    // One on another computer this one can't reach has nothing to answer from here.
    f.launched = () => [{ ...thread, status: 'needs_input', unreached: true }]
    expect(presence().needsYou).toBeUndefined()
    f.launched = () => [{ ...thread, status: 'running' }]
    expect(presence().needsYou).toBeUndefined()
  })
})

/**
 * Which threads a bot's list holds (`launchedThreadsOf` with its `botId`): the same threads its "See all" counts. Before,
 * the list read only threads started by its threads now, so one it started from a chat since reset was missing while
 * "See all" counted it, and side chats were listed though "See all" leaves them out.
 */
describe("a bot's started threads, as its summary lists them", () => {
  const NOW = Date.parse('2026-12-19T12:00:00.000Z')
  const at = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString()
  const thread = (id: string, over: Partial<LaunchedThreadMeta> = {}): LaunchedThreadMeta => ({ id, name: id, createdAt: at(2), updatedAt: at(1), createdByThreadId: 'chat', startedByBot: { botId: 'b1' }, ...over })
  const run = (threadId: string, status: RunRecord['status']) => ({ runId: `run:${threadId}`, threadId, status, requestedAt: at(1), startedAt: at(1) }) as RunRecord
  const threads = [
    thread('t1'),
    thread('t2'),
    thread('t3'),
    // Started from the bot's chat before a reset: that chat is no longer one of its threads.
    thread('t4', { createdByThreadId: 'old-chat' }),
    // Not its own: a side chat, a thread of another bot, one a bot of another computer started here, one it archived, and
    // one finished more than six hours ago ("See all" still counts that one; the summary stays bounded).
    thread('side', { lineage: { parentThreadId: 't1', rootThreadId: 't1', relationship: 'side' } }),
    thread('other', { createdByThreadId: 'b2-chat', startedByBot: { botId: 'b2' } }),
    thread('far', { createdByThreadId: 'x', startedByBot: { botId: 'b1', node: 'nod_desk' } }),
    thread('gone', { archivedAt: at(1) }),
    thread('old', { updatedAt: at(8), createdAt: at(9) })
  ]
  const active = [run('t1', 'running'), run('t2', 'paused'), run('t4', 'running')]
  const list = (botId?: string) => launchedThreadsOf({
    creators: new Set(['chat']),
    threads,
    activeRuns: () => active,
    lastRun: (id) => (id === 't3' ? { ...run('t3', 'completed'), completedAt: at(0.5) } : undefined),
    asks: () => false,
    // t2's pause has no timer: only its owner moves it on.
    standing: (record) => (record.threadId === 't2' ? 'held' : 'goes'),
    doneSince: new Date(NOW - BOT_LAUNCHED_RECENT_MS).toISOString(),
    ...(botId ? { botId } : {})
  }).map((item) => [item.threadId, item.status])

  it('lists the four it started (working, on hold, finished, and one from a reset chat), never a side chat or another bot\'s', () => {
    expect(list('b1')).toEqual([['t1', 'running'], ['t4', 'running'], ['t2', 'on_hold'], ['t3', 'done']])
  })

  it('a job\'s lookup (no bot) still reads only what its creators started', () => {
    expect(list().map(([id]) => id)).not.toContain('t4')
  })

  it("a change in a thread naming the bot reaches the bot even when the thread's creator is no longer its", () => {
    const runs = new EventEmitter()
    const changed = vi.fn()
    const stop = watchLaunchedThreads({ runs, questions: new EventEmitter(), thread: (id) => threads.find((row) => row.id === id), changed })
    runs.emit('event', { type: 'run.status', payload: { threadId: 't4' } })
    runs.emit('event', { type: 'run.status', payload: { threadId: 'far' } })
    stop()
    expect(changed.mock.calls).toEqual([['old-chat', 't4', 'b1'], ['x', 'far']])
  })

  it("a row of another computer naming the bot counts when its launcher is no longer the bot's", () => {
    const row = { id: 'nod_desk:r1', name: 'r1', node: 'nod_desk', createdAt: at(1), updatedAt: at(1), startedByBot: { botId: 'b1', name: 'Alpha', node: 'nod_self' }, startedFrom: { node: 'nod_self', agent: { thread: 'old-chat', title: 'Alpha', mode: 'ask' } } } as unknown as Thread
    const remote = (botId?: string) => remoteLaunchedThreadsOf({ creators: new Set(['chat']), rows: [row], activity: { [row.id]: 'processing' } as never, ...(botId ? { botId } : {}) }).map((item) => item.threadId)
    expect(remote('b1')).toEqual([row.id])
    expect(remote()).toEqual([])
  })
})
