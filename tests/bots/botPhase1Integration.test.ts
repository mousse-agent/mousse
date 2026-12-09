/**
 * Bot Phase 1 end to end in one process: the real engine (WP2) over a real `bots.db` and run
 * database, WP6's memory (store, journal capture, context packs, memory tools), WP3's activity
 * chips and the bot's own app tools, and WP1's process registry over fake process groups. Only the
 * runtimes and the model resolver are fakes: a dispatch "runs" by the test calling the bot's tools
 * through its authority, writing the assistant's message into the thread, and ending the run.
 */
import { STARTING_SANDBOX } from './sandboxSupport'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BotEngine, type BotEngineHost } from '../../src/mms/bots/activation/BotEngine'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { createBotActivitySink } from '../../src/mms/bots/activity/BotActivitySink'
import { BotDefinitionStore } from '../../src/mms/bots/definitions/BotDefinitionStore'
import { botFilesFolder } from '../../src/mms/bots/grants/compile'
import { botInstructions } from '../../src/mms/bots/instructions'
import { createBotMemoryAdmin } from '../../src/mms/bots/memory/admin'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { botThreadsForCatchUp, createBotJournal } from '../../src/mms/bots/memory/capture'
import { BOT_RUN_REPORT_LINE, createBotContextProvider } from '../../src/mms/bots/memory/contextPack'
import { createBotProcessRegistry } from '../../src/mms/bots/supervisor/BotProcessRegistry'
import { BotStore } from '../../src/mms/bots/store/BotStore'
import { PI_NATIVE_TOOLS } from '../../src/mms/harness/pi/nativeTools'
import { botItemTools } from '../../src/mms/run/mcp/appTools/botItems'
import { botMemoryTools, type BotMemoryToolHost } from '../../src/mms/run/mcp/appTools/botMemory'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { EffectOutbox } from '../../src/mms/run/EffectOutbox'
import { RunEngine } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import { ToolInvocations } from '../../src/mms/run/ToolInvocations'
import { isBotTurnPayload, type BotTurnPayload } from '../../src/mms/run/types'
import type { BotChatMessage, BotSummary } from '../../src/shared/bots/personal/chat'
import { botScheduleLabel } from '../../src/shared/scheduleLabel'
import type { ChatMessage } from '../../src/shared/types'
import { appTurn } from '../run/appToolsFixture'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { ScheduledJobStore } from '../../src/mms/scheduled/ScheduledJobStore'
import { ScheduledJobService } from '../../src/mms/scheduled/ScheduledJobService'
import { BotScheduleBook } from '../../src/mms/scheduled/botJobs'

const T0 = Date.parse('2026-11-07T09:00:00.000Z')
const HOUR = 60 * 60_000

interface World {
  base: string
  profile: string
  clock: { now: number }
  store: BotStore
  runs: RunEngine
  outbox: EffectOutbox
  engine: BotEngine
  memory: BotMemoryStore
  threads: Map<string, ChatMessage[]>
  tools: Map<string, MousseTool>
  /** Process groups the fake runtime started, alive until their turn ends. */
  alive: Set<number>
  registry: ReturnType<typeof createBotProcessRegistry>
  /** One tick of the shared scheduler, which hands bots' occurrences to the engine. */
  tick(now: Date): Promise<void>
  close(): void
}

let w: World

function world(): World {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bot-p1-int-')))
  const profile = join(base, 'profile')
  mkdirSync(profile, { recursive: true })
  const clock = { now: T0 }
  const store = new BotStore({ profileHome: profile, clock: () => clock.now })
  // WP6's store opens on the migrated `bots.db` (v4 creates its tables).
  const memory = new BotMemoryStore({ db: store.db, clock: () => clock.now, timeZone: () => 'UTC' })
  const runDb = new ProfileDatabase({ profileHome: profile, clock: () => clock.now })
  const runStore = new RunStore(runDb)
  const now = () => new Date(clock.now).toISOString()
  const outbox = new EffectOutbox(runStore, { now })
  const runs = new RunEngine({ store: runStore, outbox, tools: new ToolInvocations(runStore), now, pid: 1 })
  const threads = new Map<string, ChatMessage[]>()
  const alive = new Set<number>()
  const journal = createBotJournal({ store: memory, readThread: (threadId) => ({ messages: threads.get(threadId) ?? [] }), listThreads: () => botThreadsForCatchUp(store.allThreads()) })
  let engine!: BotEngine
  const scheduler = new ScheduledJobService({ runIsolated: async () => { throw new Error('no agent jobs here') } }, new ScheduledJobStore(MousseConfigStore.load(join(base, 'mousse-home'))))
  scheduler.setClock(() => new Date(clock.now))
  const book = new BotScheduleBook({ jobs: scheduler, label: (when) => botScheduleLabel(when), now: () => new Date(clock.now) })
  const context = createBotContextProvider({
    store: memory,
    journal,
    timeZone: () => 'UTC',
    situation: (botId) => ({ ownerName: 'Ada', schedules: engine.listSchedules(botId) }),
    scheduleCreatedAt: (botId, scheduleId) => book.get(botId, scheduleId)?.createdAt
  })
  const activity = createBotActivitySink({
    emit: (event) => engine.publishActivity(event),
    chipContext: (ctx) => ({ filesFolder: botFilesFolder(profile, ctx.botId), home: base }),
    now: () => clock.now,
    setTimer: () => 0,
    clearTimer: () => {}
  })
  const registry = createBotProcessRegistry({
    store,
    startSupervisor: () => ({ stop: () => {} }),
    token: (pid) => `start:${pid}`,
    scope: {
      platform: 'linux',
      kill: (target: number, signal: NodeJS.Signals | 0) => {
        if (!alive.has(Math.abs(target))) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
        if (signal !== 0) alive.delete(Math.abs(target))
      },
      members: async (pgid: number) => (alive.has(pgid) ? [pgid] : []),
      sleep: async () => {}
    },
    settleGraceMs: 0,
    now: () => clock.now,
    platform: 'linux'
  })
  const host: BotEngineHost = {
    profileHome: profile,
    store,
    definitions: new BotDefinitionStore(store.directory, (botId) => store.registry(botId)?.revision ?? null),
    threads: { ensureExecutionThread: (key) => ({ id: `thread:${key}` }) },
    runs: () => runs,
    harness: {
      checkPolicy: () => ({ ok: true }),
      nativeToolNames: (_instanceId, tools) => ({ ok: true, names: tools.flatMap((tool) => [...(PI_NATIVE_TOOLS[tool] ?? [tool])]) }),
      botSandbox: () => STARTING_SANDBOX
    },
    notifyEffects: () => {},
    clock: () => clock.now,
    monotonic: () => clock.now,
    setTimer: () => ({ clear: () => {} }),
    models: {
      resolve: async () => ({ selection: { instanceId: 'pi:openrouter', model: 'some/model' } }),
      markLimited: () => {}
    },
    supervision: registry,
    activity,
    context,
    journal,
    memory: createBotMemoryAdmin({ store: memory }),
    clearContext: () => {},
    oneShot: async () => 'Dinner Helper',
    instructions: (bot) => botInstructions(bot),
    scheduleLabel: (when) => botScheduleLabel(when),
    schedules: book
  }
  engine = new BotEngine(host)
  scheduler.setBotRunner({ findOccurrence: (input) => engine.findScheduledOccurrence(input), runOccurrence: (input) => engine.runScheduledOccurrence(input) })
  scheduler.setTickHook((now) => engine.maintain(now))
  const own = botTools(() => ({ host: engine.tools, activity }))
  const memoryHost = (): BotMemoryToolHost => ({
    activationOf: (threadId) => engine.tools.activationOf(threadId),
    memory,
    ownerAsks: engine.tools.ownerAsks,
    onAppResult: (at, tool, result) => activity.onAppResult({ botId: at.botId, activationId: at.activationId, dispatchId: engine.activationOf(at.threadId)?.dispatchId ?? '' }, tool, result)
  })
  const tools = new Map([...own, ...botMemoryTools(memoryHost), ...botItemTools(memoryHost)].map((tool) => [tool.name, tool]))
  return {
    base, profile, clock, store, runs, outbox, engine, memory, threads, tools, alive, registry,
    tick: async (now) => {
      clock.now = now.getTime()
      await scheduler.tickNow()
      await flush()
    },
    close: () => {
      scheduler.beginShutdown()
      engine.close()
      store.close()
      runDb.close()
      rmSync(base, { recursive: true, force: true })
    }
  }
}

beforeEach(async () => {
  w = world()
  // The startup pass (catch-up, supervisor records) lets the schedule tick run.
  await w.engine.reconcileOnStartup()
})
afterEach(() => w.close())

async function flush(times = 12): Promise<void> {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

function payloadOf(activationId: string, n = 1): BotTurnPayload {
  const dispatch = w.store.dispatch(activationId, n)
  if (!dispatch?.runId) throw new Error(`dispatch ${activationId}:${n} has no run`)
  const effect = w.outbox.listForRun(dispatch.runId).find((entry) => entry.kind === 'turn.start')!
  if (!isBotTurnPayload(effect.payload)) throw new Error('not a bot payload')
  return effect.payload
}

let pids = 4000

/** One dispatch as a runtime runs it: prepared, its process reported, the bot's calls, its message, the end. */
async function dispatch(activationId: string, work: (turn: { prepared: PreparedBotTurn; call: (tool: string, args: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }> }) => Promise<void> | void, text: string, n = 1): Promise<PreparedBotTurn> {
  const payload = payloadOf(activationId, n)
  await w.engine.refresh(payload)
  const prepared = w.engine.prepare(payload)
  if ('refused' in prepared) throw new Error(`${prepared.code}: ${prepared.refused}`)
  w.runs.markStarting(payload.runId)
  w.runs.markRunning(payload.runId)
  // The runtime reports its process by thread: the armed dispatch takes it.
  const pid = (pids += 1)
  w.alive.add(pid)
  w.registry.attachThread(payload.threadId, pid)
  const ctx: ToolCallContext = {
    caller: { threadId: payload.threadId, runId: payload.runId, provider: 'pi', accessLevel: 'lineage' },
    turn: { turnToken: 't', ...appTurn({ threadId: payload.threadId, runId: payload.runId, bot: prepared.authority }) },
    toolCallId: 'call',
    signal: new AbortController().signal,
    transport: 'mcp'
  }
  const call = async (tool: string, args: Record<string, unknown>) => {
    // Each check point checks the call (Pi: its gate and the registry): the chip counts it once.
    for (let check = 0; check < 2; check += 1) {
      const decided = prepared.authority.check({ kind: 'app', tool, args })
      if (!decided.ok) return { text: JSON.stringify(decided), isError: true }
    }
    return w.tools.get(tool)!.handler(args, ctx)
  }
  await work({ prepared, call })
  const messages = w.threads.get(payload.threadId) ?? []
  messages.push({ id: `${payload.runId}:reply`, role: 'assistant', content: text, timestamp: new Date(w.clock.now).toISOString() })
  w.threads.set(payload.threadId, messages)
  w.alive.delete(pid)
  w.runs.markTerminal(payload.runId, 'completed')
  w.engine.settle(payload, { text })
  await flush()
  return prepared
}

const chat = (botId: string) => w.engine.service.chatList(botId, { limit: 100 }).messages
const lastBot = (botId: string): BotChatMessage => chat(botId).filter((message) => message.author === 'bot').at(-1)!
const chatActivation = (botId: string) => w.store.listActivations(botId).filter((row) => row.lane === 'chat' && row.status === 'running').at(-1)!

/** Completed local work is answered by a separate chat turn on the notices thread. */
function deliverWorkReply(botId: string, workId: string, text: string): Promise<PreparedBotTurn> {
  const reply = w.store.laneActivations(botId, 'chat', ['running']).find(
    (row) => row.trigger.kind === 'manual' && row.trigger.workReply?.workId === workId
  )
  if (!reply) throw new Error('No chat reply for work ' + workId)
  return dispatch(reply.id, () => {}, `${text}\n[ASK_COMPLETE]`)
}

describe('Bot Phase 1, composed', () => {
  it('create → first message → chat with memory → scheduled runs that see the owner and report', async () => {
    const { bot } = await w.engine.service.create({ look: { colour: 'teal', accessory: 'cap' }, description: 'Plan my dinners and keep my food rules.', clientRequestId: 'create-1' })
    expect(bot.name).toBe('Dinner Helper')
    const botId = bot.id
    const home = w.store.registry(botId)!.homeThreadId!

    // The first message: the system text is built for this dispatch (name, files folder), the chat pack is real.
    const first = await dispatch(chatActivation(botId).id, () => {}, 'I will plan your dinners. Tell me what you eat.')
    expect(first.instructions).toContain('Your name is Dinner Helper.')
    expect(first.instructions).toContain(`Your files folder is ${botFilesFolder(w.profile, botId)}.`)
    expect(first.preamble).toContain('<bot_memory')
    expect(first.policy.tools?.allow).toEqual(expect.arrayContaining(['memory_save', 'memory_search', 'bot_schedule_add']))
    expect(lastBot(botId)).toMatchObject({ kind: 'text', text: 'I will plan your dinners. Tell me what you eat.' })
    // Supervision: the process was recorded on the dispatch (`<activation>:d1`), and is confirmed gone.
    const d1 = w.store.dispatch(w.store.listActivations(botId)[0]!.id, 1)!
    expect(w.store.get('SELECT child_pid, exit_at FROM bot_dispatches WHERE client_request_id = ?', d1.clientRequestId)).toMatchObject({ child_pid: expect.any(Number), exit_at: expect.any(Number) })
    // About never lists the bot's own tools; Run commands, which every new bot has, is listed with its switch.
    expect(w.engine.service.get(botId).permissions.filter((item) => !item.builtIn).map((item) => item.title)).toEqual(['run commands'])

    // The owner's chat: the message row belongs to the activation it starts, so its pack leaves it out.
    w.clock.now += 60_000
    const { message: said } = await w.engine.service.chatSend({ botId, text: 'I am vegetarian. Remember that, and plan dinner every hour.', clientRequestId: 'm1' })
    const second = chatActivation(botId)
    expect(said.activationId).toBe(second.id)
    // The memory and schedule tools are listed on the home thread: it runs the chat lane as bot turns.
    expect(w.tools.get('memory_save')!.listed!({ readOnly: false, botRole: w.engine.roleOf(home) })).toBe(true)
    const turn2 = await dispatch(second.id, async ({ call }) => {
      expect(await call('memory_save', { text: 'The owner is vegetarian.', kind: 'owner' })).not.toHaveProperty('isError', true)
      expect(JSON.parse((await call('bot_schedule_add', { when: { kind: 'interval', minutes: 60 }, prompt: 'Plan tonight\'s dinner.' })).text)).toMatchObject({ label: 'every hour' })
    }, 'Noted, and I will plan dinner every hour.')
    expect(turn2.preamble).toContain('I will plan your dinners.')
    expect(turn2.preamble).not.toContain('I am vegetarian.')
    expect(turn2.prompt).toContain('I am vegetarian.')
    // One chip per call though each was checked twice; the forgotten text never reaches a chip. The schedule it made is
    // an automation card on the reply instead of a chip.
    expect(lastBot(botId).chips).toEqual([
      { icon: 'memory', text: 'remembered', highlight: 'The owner is vegetarian.' }
    ])
    expect(lastBot(botId).cards).toEqual([expect.objectContaining({ type: 'automation', label: 'every hour' })])

    // The next chat's pack carries the saved fact and the earlier chat.
    w.clock.now += 60_000
    await w.engine.service.chatSend({ botId, text: 'What should I cook?', clientRequestId: 'm2' })
    const turn3 = await dispatch(chatActivation(botId).id, () => {}, 'Lentil curry.')
    expect(turn3.preamble).toContain('The owner is vegetarian.')
    expect(turn3.preamble).toContain('I am vegetarian. Remember that')
    expect(turn3.preamble).not.toContain('What should I cook?')

    // The schedule's first run: its request ends with the report line; its report is a run_report row.
    await w.tick(new Date(w.clock.now))
    w.clock.now += HOUR + 1_000
    await w.tick(new Date(w.clock.now))
    const run1 = w.store.listActivations(botId).find((row) => row.lane === 'run')!
    const r1 = await dispatch(run1.id, () => {}, 'Tonight: lentil curry.')
    expect(r1.prompt.endsWith(BOT_RUN_REPORT_LINE)).toBe(true)
    expect(r1.preamble).not.toContain(BOT_RUN_REPORT_LINE)
    expect(r1.preamble).toContain('The owner is vegetarian.')
    expect(lastBot(botId)).toMatchObject({ kind: 'run_report', text: 'Tonight: lentil curry.' })
    expect(w.memory.lastOfKind(botId, 'run_end')?.json).toMatchObject({ reason: 'done' })

    // The owner writes between runs; the next run of this schedule sees it, and its last report.
    w.clock.now += 60_000
    await w.engine.service.chatSend({ botId, text: 'Skip Fridays from now on.', clientRequestId: 'm3' })
    await dispatch(chatActivation(botId).id, () => {}, 'Got it.')
    w.clock.now += HOUR
    await w.tick(new Date(w.clock.now))
    const run2 = w.store.listActivations(botId).filter((row) => row.lane === 'run').find((row) => row.id !== run1.id)!
    // A run asks without waiting: its destructive command is refused, one card is posted, and the run goes on to its report.
    const r2 = await dispatch(run2.id, ({ prepared }) => {
      for (let attempt = 0; attempt < 2; attempt += 1)
        expect(prepared.authority.check({ kind: 'builtin', tool: 'shell', nativeName: 'bash', args: { command: 'rm -rf /owner/notes' } })).toMatchObject({ ok: false, refused: { askId: expect.stringMatching(/^esc_/) } })
    }, 'Tonight: risotto. I could not run the command.')
    expect(r2.preamble).toContain("The owner's messages since this schedule last ran")
    expect(r2.preamble).toContain('Skip Fridays from now on.')
    expect(r2.preamble).toContain('Tonight: lentil curry.')
    expect(w.store.activation(run2.id)).toMatchObject({ status: 'done' })
    const cards = chat(botId).filter((message) => message.ask)
    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({ kind: 'notice', ask: { status: 'open', title: 'run `rm -rf /owner/notes`', once: true } })
    expect(lastBot(botId)).toMatchObject({ kind: 'run_report', text: 'Tonight: risotto. I could not run the command.' })
    // Allow: the next run may run any command (Full commands), and About lists it.
    await w.engine.service.answer(botId, cards[0]!.ask!.askId, 'allow')
    expect(w.engine.service.get(botId).permissions.filter((item) => !item.builtIn).map((item) => item.title)).toEqual(['run commands', 'run full commands'])
  })

  it('forgetting in the chat leaves no forgotten text in the chip that is stored', async () => {
    const { bot } = await w.engine.service.create({ look: { colour: 'teal', accessory: 'cap' }, description: 'Keep my notes.', clientRequestId: 'create-2' })
    await dispatch(chatActivation(bot.id).id, () => {}, 'Hello.')
    await w.engine.service.chatSend({ botId: bot.id, text: 'Remember my door code is the blue door.', clientRequestId: 'f1' })
    await dispatch(chatActivation(bot.id).id, async ({ call }) => { await call('memory_save', { text: 'The owner uses the blue door.', kind: 'owner' }) }, 'Saved.')
    await w.engine.service.chatSend({ botId: bot.id, text: 'Forget the door.', clientRequestId: 'f2' })
    await dispatch(chatActivation(bot.id).id, async ({ call }) => {
      expect(JSON.parse((await call('memory_forget', { id: 'm1', reason: 'owner asked' })).text)).toMatchObject({ forgotten: 'm1' })
    }, 'Forgotten.')
    expect(lastBot(bot.id).chips).toEqual([{ icon: 'memory', text: 'forgot something you asked me to' }])
    const stored = w.store.get('SELECT chips_json FROM bot_messages WHERE id = ?', lastBot(bot.id).id)
    expect(String(stored?.chips_json)).not.toContain('blue door')
  })
})

describe('a chat turn that only hands the owner\'s request to work', () => {
  /** The owner asks; the chat turn saves the ask, starts its work and ends with `reply`. */
  async function handOff(reply: string, key: string): Promise<{ botId: string; work: string; turn: string; whileTurnRuns: BotSummary }> {
    const { bot } = await w.engine.service.create({ look: { colour: 'teal', accessory: 'cap' }, description: 'Plan my dinners.', clientRequestId: `create-${key}` })
    await dispatch(chatActivation(bot.id).id, () => {}, 'Hello.')
    w.clock.now += 60_000
    await w.engine.service.chatSend({ botId: bot.id, text: 'Find a risotto recipe.', clientRequestId: `ask-${key}` })
    let work = ''
    let whileTurnRuns: BotSummary | undefined
    const turn = chatActivation(bot.id).id
    await dispatch(turn, async ({ call }) => {
      const [{ ask }] = JSON.parse((await call('asks_save', { asks: ['Find a risotto recipe.'] })).text).asks
      work = JSON.parse((await call('work_start', { ask, title: 'Risotto', brief: 'Find a risotto recipe.' })).text).runId
      whileTurnRuns = w.engine.service.get(bot.id).summary
    }, reply)
    return { botId: bot.id, work, turn, whileTurnRuns: whileTurnRuns! }
  }

  it('names the chat turn that started the work, while that turn still writes its reply', async () => {
    const { work, turn, whileTurnRuns } = await handOff('On it.', 'from')
    expect(whileTurnRuns.chat?.activationId).toBe(turn)
    expect(whileTurnRuns.work).toEqual([expect.objectContaining({ id: work, forOwner: true, from: turn })])
  })

  it('posts its one short line, and its work answers the owner', async () => {
    const { botId, work } = await handOff('On it, checking two recipe sites.', 'line')
    expect(lastBot(botId)).toMatchObject({ kind: 'text', text: 'On it, checking two recipe sites.' })
    expect(w.engine.service.get(botId).summary.work).toEqual([expect.objectContaining({ id: work, title: 'Risotto', forOwner: true })])
  })

  it('posts no words when it wrote more than one line: the work\'s report says the rest', async () => {
    const { botId } = await handOff('On it.\n\nI will check two recipe sites and compare them.', 'long')
    expect(lastBot(botId)).toMatchObject({ kind: 'text', text: '' })
  })
})

describe('the owner\'s fresh starts: /clear, /forget history, /reset', () => {
  /**
   * A bot with something of everything: an owner entry and a run note, a chat with history, a schedule, a reminder, a
   * chat turn that runs and a piece of work that runs.
   */
  async function lived(): Promise<{ botId: string; work: string; chatTurn: string }> {
    const { bot } = await w.engine.service.create({ look: { colour: 'teal', accessory: 'cap' }, description: 'Plan my dinners.', clientRequestId: 'create-fresh' })
    const botId = bot.id
    await dispatch(chatActivation(botId).id, () => {}, 'Hello, I plan dinners.')
    w.clock.now += 60_000
    await w.engine.service.chatSend({ botId, text: 'I am vegetarian. Plan dinner every hour.', clientRequestId: 'fresh-1' })
    await dispatch(chatActivation(botId).id, async ({ call }) => {
      await call('memory_save', { text: 'The owner is vegetarian.', kind: 'owner' })
      await call('bot_schedule_add', { when: { kind: 'interval', minutes: 60 }, prompt: 'Plan tonight\'s dinner.' })
    }, 'Noted: lentils it is.')
    w.clock.now += 60_000
    await w.engine.service.chatSend({ botId, text: 'Find a risotto recipe.', clientRequestId: 'fresh-2' })
    let first = ''
    await dispatch(chatActivation(botId).id, async ({ call }) => {
      const [{ ask }] = JSON.parse((await call('asks_save', { asks: ['Find a risotto recipe.'] })).text).asks
      first = JSON.parse((await call('work_start', { ask, title: 'Risotto', brief: 'Find a risotto recipe.' })).text).runId
    }, 'On it.')
    await dispatch(first, async ({ call }) => { await call('memory_save', { text: 'The recipe site needs a login.' }) }, 'Mushroom risotto, 40 minutes.')
    await deliverWorkReply(botId, first, 'Mushroom risotto, 40 minutes.')
    w.clock.now += 60_000
    await w.engine.service.chatSend({ botId, text: 'And a soup?', clientRequestId: 'fresh-3' })
    let work = ''
    await dispatch(chatActivation(botId).id, async ({ call }) => {
      const [{ ask }] = JSON.parse((await call('asks_save', { asks: ['Find a soup recipe.'] })).text).asks
      work = JSON.parse((await call('work_start', { ask, title: 'Soup', brief: 'Find a soup recipe.' })).text).runId
    }, 'Looking.')
    w.engine.tools.reminders.add(botId, chatActivation(botId)?.id ?? work, { dueAt: new Date(w.clock.now + HOUR).toISOString(), text: 'Soak the beans.' })
    await w.engine.service.chatSend({ botId, text: 'Thanks!', clientRequestId: 'fresh-4' })
    await flush()
    expect(w.store.activation(work)).toMatchObject({ status: 'running' })
    return { botId, work, chatTurn: chatActivation(botId).id }
  }

  const entries = (botId: string) => w.memory.list(botId).entries.map((entry) => [entry.kind, entry.text])

  it('/clear deletes the chat and stops its turn; memory, history, work and schedules stay', async () => {
    const { botId, work, chatTurn } = await lived()
    await w.engine.service.chatClear(botId)
    expect(chat(botId)).toEqual([])
    expect(w.store.activation(chatTurn)).toMatchObject({ status: 'cancelled' })
    expect(w.store.activation(work)).toMatchObject({ status: 'running' })
    expect(entries(botId)).toEqual([['owner', 'The owner is vegetarian.'], ['run_note', 'The recipe site needs a login.']])
    expect(w.memory.search(botId, { query: 'risotto' }).length).toBeGreaterThan(0)
    expect(w.engine.listSchedules(botId)).toHaveLength(1)
    // The bot still remembers the conversation: its next turn's pack carries it.
    w.clock.now += 60_000
    await w.engine.service.chatSend({ botId, text: 'What did we say?', clientRequestId: 'fresh-5' })
    const next = await dispatch(chatActivation(botId).id, () => {}, 'Risotto and soup.')
    expect(next.preamble).toContain('Find a risotto recipe.')
    expect(chat(botId).map((message) => message.text)).toEqual(['What did we say?', 'Risotto and soup.'])
  })

  it('/forget history clears the chat and its history and run notes; the owner\'s entries stay and the next pack has no old chat', async () => {
    const { botId, work } = await lived()
    expect(await w.engine.service.memoryWipe(botId, 'saved')).toEqual({ forgotten: 1 })
    expect(chat(botId)).toEqual([])
    expect(entries(botId)).toEqual([['owner', 'The owner is vegetarian.']])
    expect(w.memory.search(botId, { query: 'risotto' })).toEqual([])
    expect(w.store.activation(work)).toMatchObject({ status: 'running' })
    w.clock.now += 60_000
    await w.engine.service.chatSend({ botId, text: 'Hello again.', clientRequestId: 'fresh-5' })
    const next = await dispatch(chatActivation(botId).id, () => {}, 'Hi.')
    expect(next.preamble).toContain('The owner is vegetarian.')
    for (const old of ['Find a risotto recipe.', 'Noted: lentils it is.', 'And a soup?', 'site needs a login']) expect(next.preamble).not.toContain(old)
  })

  it('/forget forgets every entry; the chat stays', async () => {
    const { botId } = await lived()
    const before = chat(botId).length
    expect(await w.engine.service.memoryWipe(botId)).toEqual({ forgotten: 2 })
    expect(entries(botId)).toEqual([])
    expect(chat(botId)).toHaveLength(before)
  })

  it('/reset stops everything and deletes the chat, memory, schedules and reminders; the name, permissions and models stay', async () => {
    const { botId, work, chatTurn } = await lived()
    w.engine.pauseBot(botId)
    const definition = w.engine.definitionOf(botId)
    const { bot } = await w.engine.service.reset(botId)
    expect(bot).toMatchObject({ id: botId, name: definition.name })
    expect(bot.state).not.toBe('paused')
    for (const id of [work, chatTurn]) expect(w.store.activation(id)).toMatchObject({ status: 'cancelled' })
    expect(w.store.activationsIn(botId, ['queued', 'running', 'waiting_grant', 'paused', 'blocked'])).toEqual([])
    expect(chat(botId)).toEqual([])
    expect(w.memory.list(botId, true).entries).toEqual([])
    expect(w.memory.journal(botId)).toEqual([])
    expect(w.engine.listSchedules(botId)).toEqual([])
    expect(w.store.waitingReminders(botId)).toEqual([])
    const after = w.engine.definitionOf(botId)
    expect({ name: after.name, look: after.look, permissions: after.permissions, main: after.main }).toEqual({ name: definition.name, look: definition.look, permissions: definition.permissions, main: definition.main })
    // It chats again from a fresh start.
    await w.engine.service.chatSend({ botId, text: 'Hello?', clientRequestId: 'fresh-5' })
    const next = await dispatch(chatActivation(botId).id, () => {}, 'Hello! How can I help?')
    expect(next.preamble).toContain('Recent chat: (nothing yet)')
    expect(next.preamble).not.toContain('vegetarian')
  })
})

describe('a saved preference reaches every turn', () => {
  const WISH = 'The owner wants no em dashes in my messages.'
  const followsCore = (prepared: PreparedBotTurn) => {
    expect(prepared.preamble).toContain(`About the owner:\n[m1 · 7 Nov 2026, 09:01] ${WISH}`)
    expect(prepared.preamble).toContain('Core memory is what the owner told you and your own standing notes. Follow it in every message and report')
    expect(prepared.instructions).toContain('Follow its core memory every time, in chat replies, reports and wake-ups')
  }

  it('the next chat message, a reply, work, a work reminder and a schedule all carry it; a forget takes it out', async () => {
    const { bot } = await w.engine.service.create({ look: { colour: 'teal', accessory: 'cap' }, description: 'Small errands.', clientRequestId: 'create-pref' })
    const botId = bot.id
    await dispatch(chatActivation(botId).id, () => {}, 'Hi, I can help with errands.')
    // The owner corrects the bot; it saves the wish as an owner entry in that turn.
    w.clock.now += 60_000
    await w.engine.service.chatSend({ botId, text: 'Please stop using em dashes.', clientRequestId: 'p1' })
    await dispatch(chatActivation(botId).id, async ({ prepared, call }) => {
      expect(prepared.instructions).toContain('or corrects you ("don\'t…", "stop…", "always…"), save it with memory_save as an owner entry in that same turn')
      expect(await call('memory_save', { text: WISH, kind: 'owner' })).not.toHaveProperty('isError', true)
    }, 'Got it.')
    expect(w.memory.active(botId).map((entry) => entry.text)).toEqual([WISH])

    // The next chat message.
    w.clock.now += 60_000
    await w.engine.service.chatSend({ botId, text: 'Name a cat.', clientRequestId: 'p2' })
    const next = await dispatch(chatActivation(botId).id, () => {}, 'Biscuit.')
    followsCore(next)
    expect(next.lane).toBe('chat')

    // A reply to a quoted message.
    w.clock.now += 60_000
    const quoted = lastBot(botId)
    await w.engine.service.chatSend({ botId, text: 'And a dog?', clientRequestId: 'p3', replyTo: quoted.id })
    const reply = await dispatch(chatActivation(botId).id, () => {}, 'Rex.')
    expect(reply.prompt).toContain('Biscuit.')
    followsCore(reply)

    // Work the chat hands off.
    w.clock.now += 60_000
    await w.engine.service.chatSend({ botId, text: 'Check the weather.', clientRequestId: 'p4' })
    await dispatch(chatActivation(botId).id, async ({ call }) => {
      const [{ ask }] = JSON.parse((await call('asks_save', { asks: ['Write a two-line weather note for London.'] })).text).asks
      expect(JSON.parse((await call('work_start', { ask, title: 'Weather', brief: 'Write a two-line weather note for London.' })).text)).toMatchObject({ status: 'started' })
    }, 'On it.')
    await flush()
    const work = w.store.listActivations(botId).find((row) => row.lane === 'run' && row.trigger.kind === 'work')!
    const workTurn = await dispatch(work.id, () => {}, 'Sunny, 12 degrees.')
    expect(workTurn.lane).toBe('run')
    followsCore(workTurn)
    expect(workTurn.instructions).toContain('In a run you do the work')
    followsCore(await deliverWorkReply(botId, work.id, 'Sunny, 12 degrees.'))

    // A reminder that starts work when it fires.
    w.clock.now += 60_000
    await w.engine.service.chatSend({ botId, text: 'In 5 minutes, find me a stretch.', clientRequestId: 'p5' })
    let dueAt = ''
    await dispatch(chatActivation(botId).id, async ({ call }) => {
      // `inMinutes` counts from the wall clock, not the test's.
      dueAt = (JSON.parse((await call('remind', { text: 'Stretch time.', inMinutes: 5, work: { title: 'Stretch', brief: 'Pick one short stretch for the owner.' } })).text) as { dueAt: string }).dueAt
    }, 'I will, at the time.')
    await w.engine.deliverDueReminders(new Date(Date.parse(dueAt) + 1_000))
    await flush()
    const reminded = w.store.listActivations(botId).find((row) => row.lane === 'run' && row.trigger.kind === 'work' && row.id !== work.id)!
    followsCore(await dispatch(reminded.id, () => {}, 'Neck rolls.'))

    // A scheduled run.
    w.clock.now += 60_000
    await w.engine.service.chatSend({ botId, text: 'Every hour, give me a tip.', clientRequestId: 'p6' })
    await dispatch(chatActivation(botId).id, async ({ call }) => {
      await call('bot_schedule_add', { when: { kind: 'interval', minutes: 60 }, prompt: 'Give the owner one tip.' })
    }, 'Every hour, then.')
    await w.tick(new Date(w.clock.now))
    w.clock.now += HOUR + 1_000
    await w.tick(new Date(w.clock.now))
    const scheduled = w.store.listActivations(botId).find((row) => row.lane === 'run' && row.trigger.kind === 'schedule')!
    followsCore(await dispatch(scheduled.id, () => {}, 'Drink water.'))

    // The owner removes it in About: the next request no longer carries it.
    createBotMemoryAdmin({ store: w.memory }).forget(botId, 'm1')
    w.clock.now += 60_000
    await w.engine.service.chatSend({ botId, text: 'Name a fish.', clientRequestId: 'p7' })
    const after = await dispatch(chatActivation(botId).id, () => {}, 'Nemo.')
    expect(after.preamble).not.toContain(WISH)
    expect(after.preamble).toContain('About the owner:\n(nothing saved yet)')
  })
})
