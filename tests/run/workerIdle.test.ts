/**
 * Whether a bot's private work thread may take other work (`BotEngineHost.workerIdle`,
 * docs/plans/bot-persistent-workers.md §2), asked of the real service: its orchestrator, thread store, run engine, effect
 * worker and provider gateway, with a bot turn run on a scripted runtime. Only a thread whose last run, transcript, Stops
 * and agent are all proven over is idle; what each real runtime proves is in its own tests (`threadQuiet`).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BotTurnPayload } from '../../src/mms/bots/activation/dispatcher'
import { adapterDriver } from '../../src/mms/run/testkit/harness'
import { PI, phase6Daemon, piAdapter, waitFor, type Phase6Daemon, type ScriptedAdapter } from './phase6Fixture'

vi.setConfig({ testTimeout: 30_000 })

const deferred = <T = void>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

type Runtime = ScriptedAdapter & { threadQuiet?: (threadId: string) => boolean; stopThread?: (threadId: string) => Promise<'stopped' | 'not_active'> }

let home: string
let previousHome: string | undefined
let d: Phase6Daemon
let pi: Runtime
let homeThread: string
let worker: string
let reply: () => Promise<string> | string
/** The threads the bots say are bot b1's private work. */
let owned: Set<string>
let role: 'activation' | 'context'
let sends = 0

const save = (threadId: string) => d.store.mutateThreadData(threadId, () => ({ messages: d.orch.liveMessagesForSave(threadId) as never, contextState: d.orch.getContextStateForSave(threadId) ?? null }))

/** The service over `home`, with the bots' answers about their threads and a turn for each dispatch. */
const boot = () => {
  pi = piAdapter(() => reply()) as Runtime
  pi.threadQuiet = () => true
  d = phase6Daemon(home, [], { drivers: [adapterDriver(pi, { botControl: 'exact' })] })
  // As the profile saves threads (`MmsProfileServices`).
  d.orch.setPersistCallback((threadId) => {
    if (threadId && d.orch.hasSession(threadId)) save(threadId)
  })
  d.orch.setBotThreads({
    roleOf: (id) => (owned.has(id) ? role : id === homeThread ? 'activation' : undefined),
    botOf: (id) => (owned.has(id) || id === homeThread ? { botId: 'b1', name: 'alpha' } : undefined),
    homeOf: (id) => (owned.has(id) || id === homeThread ? homeThread : undefined)
  })
  d.engine.setBotPort({ authorizeSubagent: () => ({ ok: true }), reserveSubagent: () => {}, onSubagentSettled: () => true })
  d.orch.setBotDispatcher({
    prepare: (payload) => ({
      activationId: payload.activationId, dispatchN: payload.dispatchN, prompt: 'Compare the drills', selection: { instanceId: PI.instanceId, model: PI.model },
      policy: { approvals: 'grants', approve: 'host', tools: { allow: [] }, authority: { kind: 'bot', digest: 'd' } },
      authority: { time: { signal: new AbortController().signal }, appTools: new Set<string>(), check: () => ({ ok: true }), counters: { charge: () => ({ ok: true as const, count: 1 }) } } as never,
      scratch: home, skills: [], history: 'thread'
    }),
    settle: () => {},
    ownerOf: (id) => (owned.has(id) ? 'alpha' : undefined)
  })
}

const makeThread = (key: string, ownership?: { parentTaskId: string }, opts: { botOwned?: boolean } = { botOwned: true }) =>
  d.store.ensureExecutionThread(key, 'Work', undefined, ownership, opts).id

const dispatch = async (threadId = worker) => {
  const sent = await d.engine.sendWithStart({ kind: 'send', starter: 'local', threadId, clientRequestId: `act:d${sends += 1}`, source: 'bot' },
    (runId): BotTurnPayload => ({ kind: 'bot', runId, threadId, activationId: 'act', dispatchN: 1 }))
  if (sent.status !== 'accepted') throw new Error('the run was refused')
  d.orch.notifyEffects()
  return sent.runId
}
const ended = (runId: string) => waitFor(() => ['completed', 'failed', 'cancelled', 'interrupted'].includes(d.engine.getRun(runId)!.status), `run ${runId}`)
const idle = (runId: string, over: Partial<{ botId: string; threadId: string; homeThreadId: string }> = {}) =>
  d.orch.workerIdle({ botId: 'b1', threadId: worker, homeThreadId: homeThread, runId, ...over })
/** Why it is not idle, as the refusal says it. */
const why = (runId: string, over: Partial<{ botId: string; threadId: string; homeThreadId: string }> = {}) =>
  (d.orch as unknown as { workerBusyReason(input: unknown): string | undefined }).workerBusyReason({ botId: 'b1', threadId: worker, homeThreadId: homeThread, runId, ...over })
/** One dispatch that ended, and the thread idle after it. */
const worked = async () => {
  const runId = await dispatch()
  await ended(runId)
  expect(d.engine.getRun(runId)!.status).toBe('completed')
  await waitFor(() => idle(runId), 'the worker to be idle')
  return runId
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mousse-worker-idle-'))
  previousHome = process.env.MOUSSE_HOME
  process.env.MOUSSE_HOME = home
  owned = new Set()
  role = 'activation'
  reply = () => 'The cordless one.'
  boot()
  homeThread = makeThread('bot:b1:home')
  worker = makeThread('bot:b1:act:a1', { parentTaskId: homeThread })
  owned.add(worker)
})
afterEach(async () => {
  await d.stop().catch(() => undefined)
  if (previousHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

it('a private thread whose last dispatch is over takes other work, loaded or not, and the check loads nothing', async () => {
  const runId = await worked()
  expect(d.engine.getRun(runId)).toMatchObject({ status: 'completed', source: 'bot' })
  expect(d.orch.hasSession(worker)).toBe(true)
  expect(d.orch.releaseIfIdle(worker)).toBe(true)
  expect(idle(runId)).toBe(true)
  expect(d.orch.hasSession(worker)).toBe(false)
})

it.each(['older run', 'earlier attempt'])('an unknown provider on an %s prevents reuse', async (missing) => {
  const runId = await worked()
  const db = d.engine.store.db
  if (missing === 'older run') {
    db.statement('UPDATE runs SET ordinal = 202 WHERE run_id = ?').run(runId)
    db.statement(`WITH RECURSIVE history(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM history WHERE n < 201)
      INSERT INTO runs(run_id, thread_id, ordinal, status, source, requested_at, starter)
      SELECT 'old-' || n, ?, n, 'cancelled', 'bot', '2026-01-01', 'local' FROM history`).run(worker)
    expect(idle(runId)).toBe(true)
    db.statement("UPDATE runs SET started_at = requested_at WHERE run_id = 'old-1'").run()
  } else {
    db.statement('UPDATE run_attempts SET ordinal = 2 WHERE run_id = ?').run(runId)
    db.statement(`INSERT INTO run_attempts(attempt_id, run_id, ordinal, reason, status, started_at)
      VALUES ('earlier', ?, 1, 'initial', 'interrupted', '2026-01-01')`).run(runId)
  }
  expect(idle(runId)).toBe(false)
})

it('a thread that is missing, not private, another bot\'s or another chat\'s is refused', async () => {
  const runId = await worked()
  expect(idle(runId, { threadId: 'gone' })).toBe(false)
  expect(idle(runId, { botId: 'b2' })).toBe(false)
  expect(idle(runId, { homeThreadId: worker })).toBe(false)
  // The bot's own chat is no worker, though it is the bot's.
  expect(idle(runId, { threadId: homeThread })).toBe(false)

  // The same in every other way, but an ordinary thread, or a thread under another chat.
  const plain = makeThread('plain', { parentTaskId: homeThread }, {})
  const otherHome = makeThread('bot:b2:home')
  const other = makeThread('bot:b2:act:a1', { parentTaskId: otherHome })
  for (const threadId of [plain, other]) {
    owned.add(threadId)
    const last = await dispatch(threadId)
    await ended(last)
    await waitFor(() => why(last, { threadId }) === 'not a private work thread of this bot', `${threadId} to be refused for what it is`)
  }
  // Its thread for reading its own context is no worker, and what the bots no longer call theirs is not theirs.
  role = 'context'
  expect(why(runId)).toBe('not a private work thread of this bot')
  role = 'activation'
  expect(idle(runId)).toBe(true)
  owned.delete(worker)
  expect(why(runId)).toBe('not a private work thread of this bot')
  owned.add(worker)
  d.store.setThreadArchived(worker, true, true)
  expect(idle(runId)).toBe(false)
})

it('only the thread\'s last run proves anything, and only once it ended', async () => {
  const first = await worked()
  const answer = deferred<string>()
  reply = () => answer.promise
  const second = await dispatch()
  // Queued at first, then running.
  expect(idle(first)).toBe(false)
  expect(why(second)).toBe('run not ended')
  await waitFor(() => d.engine.getRun(second)!.status === 'running', 'the second run')
  expect(why(first)).toBe('another run came last')
  expect(why(second)).toBe('run not ended')
  answer.resolve('Done.')
  await ended(second)
  await waitFor(() => idle(second), 'the worker to be idle')
  expect(idle(first)).toBe(false)
})

it('a message waiting on the thread keeps it from other work', async () => {
  const runId = await worked()
  d.engine.queue.mutate(worker, () => [{ id: 'q1', threadId: worker, content: 'Also the prices.', createdAt: new Date().toISOString(), state: 'pending', intent: 'normal' } as never])
  expect(why(runId)).toBe('queue not empty')
  d.engine.queue.mutate(worker, () => [])
  expect(idle(runId)).toBe(true)
})

it('a transcript change not on disk keeps it from other work until it is saved', async () => {
  const runId = await worked()
  const messages = d.orch.liveMessagesForSave(worker) as Array<{ content: string }>
  messages[messages.length - 1]!.content = 'The corded one.'
  expect(why(runId)).toBe('transcript not saved')
  save(worker)
  expect(idle(runId)).toBe(true)
})

it('a Stop holds the thread until the provider\'s own stop ended, though its run ended long before', async () => {
  const stopping = deferred<'stopped'>()
  const answer = deferred<string>()
  reply = () => answer.promise
  pi.stopThread = () => stopping.promise
  const runId = await dispatch()
  await waitFor(() => pi.turns.length === 1, 'the turn')
  const stop = d.orch.stopThread(worker, 'user', { starter: 'local', clientRequestId: 's1' })
  answer.resolve('Too late.')
  await ended(runId)
  await waitFor(() => why(runId) === 'Stop in progress', 'only the Stop to be left')
  expect(idle(runId)).toBe(false)
  stopping.resolve('stopped')
  await stop
  expect(idle(runId)).toBe(true)
})

it('a Stop holds the thread while it still stops the jobs the thread launched', async () => {
  const runId = await worked()
  const job = d.store.createThread('Job', undefined, undefined, { started: true, createdByThreadId: worker })
  const jobRun = d.engine.store.createRun({ starter: 'local', threadId: job.id, source: 'mcp', outcome: { sentByAgent: true, agentHops: 1 } })
  d.engine.markStarting(jobRun.runId)
  d.engine.markRunning(jobRun.runId)
  const stopping = deferred<'stopped'>()
  const stopped: string[] = []
  pi.stopThread = async (threadId) => { stopped.push(threadId); return threadId === worker ? 'stopped' : stopping.promise }
  const stop = d.orch.stopThread(worker, 'user', { starter: 'local', clientRequestId: 's1' })
  await waitFor(() => stopped.includes(job.id), 'the Stop to reach the job')
  expect(why(runId)).toBe('Stop in progress')
  stopping.resolve('stopped')
  await stop
  expect(idle(runId)).toBe(true)
})

it('a late Stop of a thread already at rest holds it too, and one that failed holds it for good', async () => {
  const runId = await worked()
  const stopping = deferred<'not_active'>()
  pi.stopThread = () => stopping.promise
  const stop = d.orch.stopThread(worker, 'user', { starter: 'local', clientRequestId: 's1' })
  expect(why(runId)).toBe('Stop in progress')
  stopping.resolve('not_active')
  await stop
  expect(idle(runId)).toBe(true)

  vi.spyOn(console, 'warn').mockImplementation(() => {})
  pi.stopThread = async () => { throw new Error('process 42 is still running') }
  await d.orch.stopThread(worker, 'user', { starter: 'local', clientRequestId: 's2' })
  await waitFor(() => why(runId) === 'its agent could not be stopped', 'the notice to be saved')
})

it.each([
  ['says something is left', () => false],
  ['cannot tell', undefined],
  ['fails to answer', () => { throw new Error('gone') }]
] as const)('a runtime that %s keeps the thread from other work', async (_name, answer) => {
  const runId = await worked()
  pi.threadQuiet = answer as never
  expect(idle(runId)).toBe(false)
})

it('a clean restart keeps the proof; a crash since the last run loses it', async () => {
  const runId = await worked()
  await d.shutdown()
  boot()
  expect(idle(runId)).toBe(true)
  await d.crash()
  boot()
  expect(why(runId)).toBe('Mousse ended abruptly since its last run')
  // Work since then is proven again.
  const next = await dispatch()
  await ended(next)
  await waitFor(() => idle(next), 'the worker to be idle')
})
