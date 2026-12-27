/**
 * Whether new work may go on in a bot's private work thread for what it runs on (`BotEngineHost.workerCompatible`,
 * docs/plans/bot-persistent-workers.md §2), and that a turn there is held to it until its runtime is reached
 * (`PreparedBotTurn.workerPredecessorRunId`). Asked of the real orchestrator, run engine and provider gateway, with a
 * runtime that is scripted and an account each test signs in. What counts throughout: no turn that is refused ever
 * reaches the runtime, so nothing of the thread's history leaves.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BotTurnPayload, PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { botFixture, createBot, start, flush } from '../bots/botFixture'
import { createProfileBotMemory } from '../../src/mms/bots/memory/profileMemory'
import { starterManifest } from '../../src/mms/bots/chat/projection'
import { botManifestDigest, compileBotThread } from '../../src/mms/bots/grants/compile'
import { PI_NATIVE_TOOLS } from '../../src/mms/harness/pi/nativeTools'
import type { ProviderSelection } from '../../src/shared/harness/types'
import type { Harness } from '../../src/mms/harness/gateway'
import { adapterDriver } from '../../src/mms/run/testkit/harness'
import { CLAUDE, claudeAdapter, PI, phase6Daemon, piAdapter, waitFor, type Phase6Daemon, type ScriptedAdapter } from './phase6Fixture'

vi.setConfig({ testTimeout: 30_000 })

const SELECTION: ProviderSelection = { instanceId: PI.instanceId, model: PI.model }

let home: string
let previousHome: string | undefined
let d: Phase6Daemon
let pi: ScriptedAdapter
let claude: ScriptedAdapter
let homeThread: string
let worker: string
let owned: Set<string>
/** Who is signed in now, as the runtime reads it; undefined: it can't tell. `guess`: an id its driver is not sure of. */
let account: string | undefined
/** This profile has no sign-in for the runtime. */
let notSignedIn: boolean
/** What the bots prepare for the next dispatch, over the defaults. */
let turn: Partial<PreparedBotTurn>
let sends = 0

const harness = () => (d.orch as unknown as { harness: Harness }).harness

/** A bot's turn as it is prepared under the grant a new bot starts with, in a scratch folder of its own. */
const prepared = (payload: BotTurnPayload): PreparedBotTurn => {
  const scratch = join(home, 'scratch', payload.activationId)
  mkdirSync(scratch, { recursive: true })
  const grant = starterManifest()
  const digest = botManifestDigest(grant)
  const compiled = compileBotThread({
    grant, digest, thread: {}, scratch, profileHome: home, remaining: { maxTurns: 40, deadlineMs: 600_000 },
    nativeNames: (tools) => ({ ok: true, names: tools.flatMap((tool) => [...(PI_NATIVE_TOOLS[tool] ?? [])]) })
  })
  if (!compiled.ok) throw new Error(compiled.error.message)
  return {
    activationId: payload.activationId, dispatchN: payload.dispatchN, prompt: `Do ${payload.activationId}`, selection: SELECTION, policy: compiled.policy,
    authority: { time: { signal: new AbortController().signal }, appTools: new Set<string>(), check: () => ({ ok: true }), counters: { charge: () => ({ ok: true as const, count: 1 }) } } as never,
    scratch, skills: [], history: 'thread', ...turn
  }
}

const boot = () => {
  pi = piAdapter(() => 'The cordless one.\n[ASK_COMPLETE]')
  claude = claudeAdapter(() => 'Another answer.')
  const runtime = { identity: async () => account, subjectUnsure: (subject: string) => subject === 'guess', signOut: async () => {}, notSignedIn: () => notSignedIn }
  const caps = { botControl: 'exact', toolControl: 'exact', budgets: 'hard', spendLimits: 'reserved', runtime } as const
  d = phase6Daemon(home, [], { drivers: [adapterDriver(pi, caps), adapterDriver(claude, caps)] })
  d.orch.setPersistCallback((threadId) => {
    if (threadId && d.orch.hasSession(threadId))
      d.store.mutateThreadData(threadId, () => ({ messages: d.orch.liveMessagesForSave(threadId) as never, contextState: d.orch.getContextStateForSave(threadId) ?? null }))
  })
  d.orch.setBotThreads({
    roleOf: (id) => (owned.has(id) ? 'activation' : undefined),
    botOf: (id) => (owned.has(id) ? { botId: 'b1', name: 'alpha' } : undefined),
    homeOf: (id) => (owned.has(id) ? homeThread : undefined)
  })
  d.engine.setBotPort({ authorizeSubagent: () => ({ ok: true }), reserveSubagent: () => {}, onSubagentSettled: () => true })
  d.orch.setBotDispatcher({ prepare: prepared, settle: () => {}, ownerOf: (id) => (owned.has(id) ? 'alpha' : undefined) })
}

/** One main dispatch of the bot's work `activationId`, to its end. */
const work = async (activationId: string, over: Partial<PreparedBotTurn> = {}, threadId = worker) => {
  turn = over
  const sent = await d.engine.sendWithStart({ kind: 'send', starter: 'local', threadId, clientRequestId: `${activationId}:d${sends += 1}`, source: 'bot' },
    (runId): BotTurnPayload => ({ kind: 'bot', runId, threadId, activationId, dispatchN: 1 }))
  if (sent.status !== 'accepted') throw new Error('the run was refused')
  d.orch.notifyEffects()
  await waitFor(() => ['completed', 'failed', 'cancelled', 'interrupted'].includes(d.engine.getRun(sent.runId)!.status), `run ${sent.runId}`)
  return sent.runId
}
const statusOf = (runId: string) => d.engine.getRun(runId)!.status
const compatible = (runId: string, selection = SELECTION, threadId = worker) => d.orch.workerCompatible({ threadId, runId, selection })
/** A turn that was refused, before the runtime had a word of it, for `code`. */
const refused = (runId: string, code: string) => {
  expect(statusOf(runId)).toBe('failed')
  expect(JSON.stringify(d.engine.getRun(runId)!.outcome)).toContain(code)
  expect(pi.turns).toHaveLength(1)
  expect(claude.turns).toHaveLength(0)
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-worker-compatible-')))
  previousHome = process.env.MOUSSE_HOME
  process.env.MOUSSE_HOME = home
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  owned = new Set()
  account = 'owner'
  notSignedIn = false
  boot()
  homeThread = d.store.ensureExecutionThread('bot:b1:home', 'Home', undefined, undefined, { botOwned: true }).id
  worker = d.store.ensureExecutionThread('bot:b1:act:a', 'Work', undefined, { parentTaskId: homeThread }, { botOwned: true }).id
  owned.add(worker)
})
afterEach(async () => {
  await d.stop().catch(() => undefined)
  if (previousHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
  vi.restoreAllMocks()
})

it('admits and runs a second saved ask through the bot, journal, orchestrator and gateway together', async () => {
  const f = botFixture()
  try {
    f.host.threads.ensureExecutionThread = (key, name, project, ownership) => d.store.ensureExecutionThread(key, name, project, ownership, { botOwned: true })
    const { memory, journal, pack } = createProfileBotMemory({
      memory: { db: f.store.db, clock: () => f.clock.now, log: () => {} },
      activations: f.store,
      journal: {
        asksFirstEnabled: () => true, readThread: id => d.store.loadThreadData(id),
        transcriptStamp: id => d.store.transcriptStamp(id), listThreads: () => []
      }
    })
    f.host.ownerAskMemory = memory
    await f.bots.reconcileOnStartup()
    const { botId } = await createBot(f, { reply: 'Hi.' })
    f.host.workerPilot = botId
    const { message } = await f.bots.service.chatSend({ botId, text: 'Compare drills and check the top choice.', clientRequestId: 'drills' })
    const from = message.activationId!
    const { payload } = await start(f, from)
    memory.append({ botId, activationId: from, kind: 'owner_msg', lane: 'chat', who: 'owner', sourceKey: 'bm:' + message.id, text: message.text })
    const asks = f.bots.tools.ownerAsks!
    const [first, second] = asks.save(botId, from, ['Compare drills.', 'Check the top choice.'], memory)
    f.candidates[0] = SELECTION
    f.host.runs = () => d.engine
    f.host.journal = journal
    f.host.context = pack
    f.host.workerIdle = input => d.orch.workerIdle(input)
    f.host.workerCompatible = input => d.orch.workerCompatible(input)
    Object.assign(pi, { threadQuiet: () => true })
    d.orch.setBotThreads(f.bots)
    d.engine.setBotPort(f.bots)
    d.orch.setBotDispatcher(f.bots)
    const launch = async (ask: string, brief: string, worker?: string) => {
      const request = { title: brief, brief, ...(worker ? { worker } : {}) }
      const receipt = asks.reserve(botId, from, payload.threadId, { kind: 'work', destination: 'bot', ask, payload: request })!
      const result = await f.bots.tools.work.start(botId, from, { ...request, key: receipt.key })
      asks.settle(botId, from, receipt, { workId: result.workId })
      const dispatch = f.store.lastMainDispatch(result.workId)!
      d.orch.notifyEffects()
      await waitFor(() => f.store.activation(result.workId)?.status !== 'running', brief)
      await flush()
      expect(d.engine.getRun(dispatch.runId!)?.outcome?.error).toBeUndefined()
      expect(f.store.activation(result.workId)?.status).toBe('done')
      return { ...result, dispatch }
    }
    const a = await launch(first!.ask, 'Compare drills.')
    const { threadId, runId } = a.dispatch
    await waitFor(() => d.orch.workerIdle({ botId, threadId, homeThreadId: payload.threadId, runId: runId! }), 'idle after A')
    expect(journal.workerCaptured?.({ botId, threadId, activationId: a.workId })).toMatchObject({ runId })
    const b = await launch(second!.ask, 'Check the top choice.', a.workId)
    expect(b.worker).toBe(a.workId)
    expect(b.dispatch.threadId).toBe(threadId)
    expect(pi.turns[1]?.priorHistory).toContain('The cordless one.')
    expect(pi.turns[1]?.cwd).not.toBe(pi.turns[0]?.cwd)
  } finally {
    f.close()
  }
})

it('new work goes on in the thread on the same proven account, with its history and a scratch folder of its own', async () => {
  const a = await work('a')
  expect(statusOf(a)).toBe('completed')
  expect(compatible(a)).toBe(true)
  const b = await work('b', { workerPredecessorRunId: a })
  expect(statusOf(b)).toBe('completed')
  expect(pi.turns[1]!.priorHistory).toContain('The cordless one.')
  expect(pi.turns.map((seen) => seen.cwd)).toEqual([join(home, 'scratch', 'a'), join(home, 'scratch', 'b')])
  // And on from there.
  expect(compatible(b)).toBe(true)
  expect(statusOf(await work('b', { workerPredecessorRunId: b }))).toBe('completed')
})

it.each<[string, ProviderSelection]>([
  ['another model', { ...SELECTION, model: 'gpt-other' }],
  ['another effort', { ...SELECTION, effort: 'high' }],
  ['the same model and account through another entry', { ...SELECTION, instanceId: 'pi:openrouter' }],
  ['another provider', { instanceId: CLAUDE.instanceId, model: CLAUDE.model }]
])('%s does not suit it, when admitted and when started', async (_name, selection) => {
  const a = await work('a')
  // The other provider's account is known too.
  await harness().readAccount(selection.instanceId)
  expect(compatible(a, selection)).toBe(false)
  const b = await work('b', { workerPredecessorRunId: a, selection })
  refused(b, 'bot_worker_changed')
  expect(compatible(a, { instanceId: 'gone', model: PI.model })).toBe(false)
})

it('another account read since, one that can\'t be read, or one signed out, does not suit it', async () => {
  const a = await work('a')
  account = 'someone else'
  await harness().readAccount(PI.instanceId)
  expect(compatible(a)).toBe(false)
  // Signed back in as before: the runtime may have dropped its sessions meanwhile, so what is new starts anew.
  account = 'owner'
  await harness().readAccount(PI.instanceId)
  expect(compatible(a)).toBe(false)

  const other = d.store.ensureExecutionThread('bot:b1:act:o', 'Work', undefined, { parentTaskId: homeThread }, { botOwned: true }).id
  owned.add(other)
  const o = await work('o', {}, other)
  expect(compatible(o, SELECTION, other)).toBe(true)
  account = undefined
  await harness().readAccount(PI.instanceId)
  expect(compatible(o, SELECTION, other)).toBe(false)
  account = 'owner'
  await harness().readAccount(PI.instanceId)
  expect(compatible(o, SELECTION, other)).toBe(true)
  notSignedIn = true
  expect(compatible(o, SELECTION, other)).toBe(false)
  notSignedIn = false
  await harness().instances.signOut(PI.instanceId)
  expect(compatible(o, SELECTION, other)).toBe(false)
})

it.each([['can\'t name', undefined], ['is not sure of', 'guess']])('an account its provider %s proves nothing', async (_name, who) => {
  account = who
  const a = await work('a')
  expect(statusOf(a)).toBe('completed')
  expect(compatible(a)).toBe(false)
  refused(await work('b', { workerPredecessorRunId: a }), 'bot_worker_changed')
})

it('settings changed since do not suit it', async () => {
  const a = await work('a')
  await harness().instances.configure(PI.instanceId, { env: { REGION: 'eu' } } as never)
  await harness().readAccount(PI.instanceId)
  expect(compatible(a)).toBe(false)
  refused(await work('b', { workerPredecessorRunId: a }), 'bot_worker_changed')
})

it('the work before it must be a run of this thread that names what it ran on, as every other run there', async () => {
  const first = await work('a')
  const a = await work('a')
  const elsewhere = d.store.ensureExecutionThread('bot:b1:act:o', 'Work', undefined, { parentTaskId: homeThread }, { botOwned: true }).id
  owned.add(elsewhere)
  const o = await work('o', {}, elsewhere)
  expect(compatible(o)).toBe(false)
  expect(compatible('gone')).toBe(false)
  expect(compatible(a)).toBe(true)
  const db = d.engine.store.db
  const bindingOf = (runId: string) => (db.statement('SELECT execution_binding AS b FROM run_attempts WHERE run_id = ?').get(runId) as { b: string }).b
  const set = (runId: string, binding: string | null) => db.statement('UPDATE run_attempts SET execution_binding = ? WHERE run_id = ?').run(binding, runId)
  // An earlier run on another model, one that says nothing, and the last one saying nothing.
  const saved = bindingOf(first)
  set(first, JSON.stringify({ ...JSON.parse(saved), model: 'gpt-other' }))
  expect(compatible(a)).toBe(false)
  set(first, null)
  expect(compatible(a)).toBe(false)
  const turns = pi.turns.length
  expect(statusOf(await work('b', { workerPredecessorRunId: a }))).toBe('failed')
  expect(pi.turns).toHaveLength(turns)
})

it('an account that changed after admission is found before the thread\'s history is prepared', async () => {
  const a = await work('a')
  expect(compatible(a)).toBe(true)
  // Nobody told Mousse: its own read at the start finds it.
  account = 'someone else'
  expect(compatible(a)).toBe(true)
  const prepare = vi.spyOn(d.orch as never as { prepareTurnTransfers(): Promise<unknown> }, 'prepareTurnTransfers')
  refused(await work('b', { workerPredecessorRunId: a }), 'bot_worker_changed')
  expect(prepare).not.toHaveBeenCalled()
})

it('an account that changes while the turn is set up is found once it is bound', async () => {
  const a = await work('a')
  const starts = vi.spyOn(harness(), 'startTurn')
  const policy = prepared({ activationId: 'b', dispatchN: 1 } as BotTurnPayload).policy
  refused(await work('b', { workerPredecessorRunId: a, beforeBind: () => { account = 'someone else'; return { policy } } }), 'bot_worker_changed')
  expect(starts).not.toHaveBeenCalled()
})

it.each([['changes', 'someone else'], ['can\'t be read', undefined]])('an account that %s after the turn was bound is found before its runtime is reached', async (_name, who) => {
  const a = await work('a')
  const start = harness().startTurn.bind(harness())
  vi.spyOn(harness(), 'startTurn').mockImplementation((spec) => { account = who; return start(spec) })
  refused(await work('b', { workerPredecessorRunId: a }), 'binding_stale')
})

it('after a restart no account is proven until one is read, which a turn already admitted does itself', async () => {
  const a = await work('a')
  await d.shutdown()
  boot()
  expect(compatible(a)).toBe(false)
  const b = await work('b', { workerPredecessorRunId: a })
  expect(statusOf(b)).toBe('completed')
  expect(pi.turns[0]!.priorHistory).toContain('The cordless one.')
  expect(compatible(b)).toBe(true)
})

it('a turn that goes on with no other work\'s history is not held to it', async () => {
  await work('a')
  account = 'someone else'
  expect(statusOf(await work('a'))).toBe('completed')
  expect(pi.turns).toHaveLength(2)
})
