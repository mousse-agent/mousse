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
import { createBotContextProvider } from '../../src/mms/bots/memory/contextPack'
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
  const scheduler = new ScheduledJobService({ runIsolated: async () => { throw new Error('no agent jobs here') } }, new ScheduledJobStore(MousseConfigStore.loadProfile(join(base, 'mousse-home'))))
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
const chatActivation = (botId: string) => w.store.listActivations(botId).filter((row) => row.lane === 'chat' && row.status === 'running').at(-1)!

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
    await dispatch(first, async ({ call }) => { await call('memory_save', { text: 'The recipe site needs a login.' }) }, 'Mushroom risotto, 40 minutes.\n[ASK_COMPLETE]')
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
    await w.engine.service.chatClear(botId, 'local')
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
})

describe('a chat turn that only hands the owner\'s request to work', () => {
  it('shows the report once when work finishes before a quiet handoff', async () => {
    const { bot } = await w.engine.service.create({ look: { colour: 'teal', accessory: 'cap' }, description: 'Plan my dinners.', clientRequestId: 'fast-work' })
    const botId = bot.id
    await dispatch(chatActivation(botId).id, () => {}, 'Hello.')
    w.clock.now += 60_000
    await w.engine.service.chatSend({ botId, text: 'Find a soup recipe.', clientRequestId: 'soup' })
    const turn = chatActivation(botId)
    let note = ''
    await dispatch(turn.id, async ({ call }) => {
      const [{ ask }] = JSON.parse((await call('asks_save', { asks: ['Find a soup recipe.'] })).text).asks
      const work = JSON.parse((await call('work_start', { ask, title: 'Soup', brief: 'Find a soup recipe.' })).text)
      note = work.note
      await dispatch(work.runId, () => {}, 'Simmer carrots in stock and blend.\n[ASK_COMPLETE]')
    }, '[SILENT]')
    const replies = () => chat(botId).filter(row => row.author === 'bot' && row.text).map(row => row.text)
    expect(replies()).toEqual(['Hello.', 'Simmer carrots in stock and blend.'])
    await w.engine.reconcileOnStartup()
    expect(replies()).toEqual(['Hello.', 'Simmer carrots in stock and blend.'])
    expect(note).toContain('report goes directly to the chat')
  })

  // L13 (18 Dec): a handoff reply of more than one line, or over 200 characters, was cut to nothing, so the owner saw an
  // empty bubble, and the work's answer was handed that text back as an unsent draft.
  it('posts what it wrote in full, and the work\'s own report is the one answer after it', async () => {
    const { bot } = await w.engine.service.create({ look: { colour: 'teal', accessory: 'cap' }, description: 'Plan my dinners.', clientRequestId: 'create-handoff' })
    const botId = bot.id
    await dispatch(chatActivation(botId).id, () => {}, 'Hello, I plan dinners.')
    w.clock.now += 60_000
    await w.engine.service.chatSend({ botId, text: 'Find a risotto recipe.', clientRequestId: 'handoff-1' })
    const said = 'Two things first:\n1. Arborio rice keeps best.\n2. I\'m finding a 40-minute recipe now.'
    let work = ''
    await dispatch(chatActivation(botId).id, async ({ call }) => {
      const [{ ask }] = JSON.parse((await call('asks_save', { asks: ['Find a risotto recipe.'] })).text).asks
      work = JSON.parse((await call('work_start', { ask, title: 'Risotto', brief: 'Find a risotto recipe.' })).text).runId
    }, said)
    expect(chat(botId).filter((row) => row.author === 'bot').at(-1)?.text).toBe(said)
    await dispatch(work, () => {}, 'Mushroom risotto, 40 minutes.\n[ASK_COMPLETE]')
    // No turn of its own rewrites the report: it posts once, as written, without the marker.
    expect(chat(botId).filter((row) => row.author === 'bot').slice(-2).map((row) => row.text)).toEqual([said, 'Mushroom risotto, 40 minutes.'])
    expect(w.store.laneActivations(botId, 'chat', ['queued', 'running']).filter((row) => row.idempotencyKey.startsWith('job:'))).toEqual([])
  })
})
