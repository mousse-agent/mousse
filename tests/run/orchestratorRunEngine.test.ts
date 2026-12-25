/**
 * A real OrchestratorService over the Run Engine (docs/run-engine/SPEC.md §5, §9, §12). Sends become
 * durable runs, run-targeted stop only touches the active run, queued sends carry their runId
 * through the durable queue, and a duplicate clientRequestId replays without starting a turn.
 * The engine runs with an effect worker and reconciler wired like the profile, so turns,
 * interrupts and steers execute as `turn.*` effects.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentRegistry } from '../../src/mms/agents/AgentRegistry'
import { ProjectManager } from '../../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../../src/mms/data/ThreadDataStore'
import { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { EffectWorker } from '../../src/mms/run/EffectWorker'
import { Reconciler } from '../../src/mms/run/Reconciler'
import { RunEngine } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import type { EffectKind, EffectRecord, ThreadEvent } from '../../src/mms/run/types'
import { TaskQueue } from '../../src/mms/tasks/TaskQueue'
import { PtyManager } from '../../src/mms/terminals/PtyManager'
import { WorktreeManager } from '../../src/mms/worktree/WorktreeManager'
import { getDefaultSettings } from '../../src/shared/settings'
import { testHarness } from '../../src/mms/run/testkit/harness'
import { holdTurnStarts, piAdapter } from './phase6Fixture'

function createOrchestrator(home: string, store: ThreadDataStore, engine: RunEngine): OrchestratorService {
  process.env.MOUSSE_HOME = home
  const orch = new OrchestratorService(
    engine,
    new AgentRegistry(),
    new TaskQueue(),
    new WorktreeManager(home),
    new PtyManager(),
    // The profile's default model is a pi instance; a turn with no selection runs it.
    { get: () => ({ ...getDefaultSettings(), provider: { ...getDefaultSettings().provider, instanceId: 'pi:openai', llmProvider: 'openai', model: 'gpt-x' } }) } as never,
    {} as never
  )
  orch.setThreadStore(store)
  return orch
}

/** Boots an engine with a worker and reconciler the way `MmsProfileServices.start` does. */
function startEngine(
  orch: OrchestratorService,
  engine: RunEngine
): { engine: RunEngine; worker: EffectWorker; reconciler: Reconciler } {
  orch.recoverRunEngineOnBoot()
  const worker = new EffectWorker({
    outbox: engine.outbox,
    executors: orch.effectExecutors(),
    owner: engine.leaseOwner
  })
  const reconciler = new Reconciler({ store: engine.store, outbox: engine.outbox, tools: engine.tools })
  worker.start()
  reconciler.start()
  orch.attachEffectWorker(worker)
  return { engine, worker, reconciler }
}

function effectStatuses(engine: RunEngine, threadId: string, kind: EffectKind, runId: string): string[] {
  return engine
    .listEvents(threadId)
    .filter((event) => event.type === 'effect.status')
    .map((event) => event.payload as EffectRecord)
    .filter((effect) => effect.kind === kind && effect.runId === runId)
    .map((effect) => effect.status)
}

async function waitFor(cond: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const start = Date.now()
  for (;;) {
    if (cond()) return
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('OrchestratorService over the Run Engine', () => {
  let home: string
  let projectRepo: string
  let store: ThreadDataStore
  let orch: OrchestratorService
  let engine: RunEngine
  let worker: EffectWorker
  let reconciler: Reconciler
  let chatCalls: number
  let releaseFirst: () => void
  const forwarded: ThreadEvent[] = []

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-bridge-'))
    projectRepo = mkdtempSync(join(tmpdir(), 'mousse-bridge-repo-'))
    process.env.MOUSSE_HOME = home
    store = new ThreadDataStore(new ProjectManager())
    engine = new RunEngine({ store: new RunStore(new ProfileDatabase({ profileHome: home })) })
    orch = createOrchestrator(home, store, engine)
    ;({ engine, worker, reconciler } = startEngine(orch, engine))
    forwarded.length = 0
    orch.on('run-event', (event: ThreadEvent) => forwarded.push(event))
    chatCalls = 0
    const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve))
    orch.setHarness(testHarness({ adapters: [piAdapter(async ({ signal }) => {
      chatCalls += 1
      if (chatCalls === 1) {
        // Hold the first turn inside the provider call until released or aborted.
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve()
          signal.addEventListener('abort', () => resolve(), { once: true })
          void firstGate.then(resolve)
        })
      }
      return signal.aborted ? '' : 'hello from probe'
    })], profileHome: home }))
  })

  afterEach(async () => {
    releaseFirst()
    reconciler.stop()
    await worker.stop()
    orch.attachEffectWorker(null)
    orch.detachRunEngine()
    engine.store.db.close()
    rmSync(home, { recursive: true, force: true })
    rmSync(projectRepo, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  it('refuses an acknowledged send if its effect cannot be recorded', async () => {
    const thread = store.createThread('Effect write failed')
    vi.spyOn(engine.outbox, 'enqueue').mockImplementationOnce(() => { throw new Error('Effect write failed') })

    await expect(orch.send('first', false, { threadId: thread.id, awaitMode: 'ack' })).rejects.toThrow('Effect write failed')
    expect(engine.listRuns(thread.id)).toMatchObject([{ status: 'cancelled' }])
    expect(orch.getMessages(thread.id)).toEqual([])
    expect(chatCalls).toBe(0)

    releaseFirst()
    await expect(orch.send('second', false, { threadId: thread.id })).resolves.toMatchObject({ message: expect.any(String) })
    expect(chatCalls).toBe(1)
  })

  it('tracks a stopped turn and a queued follow-up as runs', async () => {
    const thread = store.createThread('bridge')
    orch.getOrCreateSession(thread.id).projectCwd = projectRepo

    const p1 = orch.send('first', false, { threadId: thread.id, clientRequestId: 'send-1' })
    await waitFor(() => chatCalls === 1, 10_000, 'first provider call')
    const [first] = engine.listRuns(thread.id)
    expect(first).toMatchObject({ ordinal: 1, status: 'running', clientRequestId: 'send-1' })
    expect(orch.getTurnState(thread.id).turnId).toBe(first.runId)

    // A send during the turn is a queued run whose id rides on the durable queue item.
    const r2 = await orch.send('second', false, { threadId: thread.id, clientRequestId: 'send-2' })
    expect(r2.queued).toBe(true)
    expect(r2.runId).toBe('run:thread:' + encodeURIComponent(thread.id) + ':ordinal:2')
    expect(r2.queueItem?.runId).toBe(r2.runId)
    expect(engine.getRun(r2.runId!)!.status).toBe('queued')
    expect(orch.listQueue(thread.id).map((item) => item.runId)).toEqual([r2.runId])

    // Same clientRequestId: replayed, nothing new queued or started.
    const dup = await orch.send('second', false, { threadId: thread.id, clientRequestId: 'send-2' })
    expect(dup).toMatchObject({ replayed: true, runId: r2.runId })
    expect(orch.listQueue(thread.id)).toHaveLength(1)
    expect(engine.listRuns(thread.id)).toHaveLength(2)

    // Stop aimed at a run that is not active is ignored; the turn keeps running.
    const wrong = await orch.abortRun(r2.runId!, 'stop-wrong', thread.id)
    expect(wrong).toMatchObject({ status: 'ignored', reason: 'run_not_active', activeRunId: first.runId })
    const bogus = await orch.abortRun('run:thread:nope:ordinal:1', 'stop-bogus', thread.id)
    expect(bogus.status).toBe('ignored')
    expect(orch.isActiveTurnRunning(thread.id)).toBe(true)
    expect(engine.getRun(first.runId)!.status).toBe('running')

    const stop = await orch.abortRun(first.runId, 'stop-1')
    expect(stop).toMatchObject({ status: 'accepted', runId: first.runId })
    const r1 = await p1
    expect(r1.runId).toBe(first.runId)
    expect(engine.getRun(first.runId)).toMatchObject({
      status: 'interrupted',
      outcome: { interruptedBy: 'user', stopRequested: true }
    })
    // The stop ran as a turn.interrupt effect beside the running turn.start.
    await waitFor(
      () => effectStatuses(engine, thread.id, 'turn.start', first.runId).at(-1) === 'succeeded',
      10_000,
      'first turn.start settled'
    )
    expect(effectStatuses(engine, thread.id, 'turn.interrupt', first.runId)).toEqual([
      'pending',
      'running',
      'succeeded'
    ])

    // Stop keeps queued work and holds it, even across a startup drain; Send now runs the queued run under its own id.
    orch.recoverAndDrainPendingQueues()
    expect(engine.getRun(r2.runId!)!.status).toBe('queued')
    expect(orch.promoteQueueItem(thread.id, r2.queueItem!.id)).toEqual({ ok: true })
    await waitFor(() => engine.getRun(r2.runId!)?.status === 'completed', 10_000, 'second run')
    expect(chatCalls).toBe(2)
    expect(engine.listRuns(thread.id).map((run) => [run.ordinal, run.status])).toEqual([
      [2, 'completed'],
      [1, 'interrupted']
    ])
    const second = engine.getRun(r2.runId!)!
    expect(engine.store.getAttempt(second.activeAttemptId!)!.status).toBe('completed')

    // Stop for a finished run is ignored (SPEC §9).
    const late = await orch.abortRun(first.runId, 'stop-late')
    expect(late).toMatchObject({ status: 'ignored', reason: 'run_not_active' })

    const events = engine.listEvents(thread.id)
    const seqs = events.map((event) => event.seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
    expect(new Set(seqs).size).toBe(seqs.length)
    const statuses = (runId: string) =>
      events
        .filter((event) => event.type === 'run.status' && event.runId === runId)
        .map((event) => (event.payload as { status: string }).status)
    expect(statuses(first.runId)).toEqual(['starting', 'running', 'running', 'interrupted'])
    expect(statuses(r2.runId!)).toEqual(['starting', 'running', 'finalizing', 'completed'])
    expect(forwarded.map((event) => event.seq).slice(0, seqs.length)).toEqual(seqs)
  }, 30_000)

  it('replays a duplicate send without starting another turn', async () => {
    const thread = store.createThread('replay')
    orch.getOrCreateSession(thread.id).projectCwd = projectRepo
    releaseFirst()
    const r1 = await orch.send('only once', false, { threadId: thread.id, clientRequestId: 'same' })
    expect(r1.message).toBe('hello from probe')
    expect(r1.replayed).toBeUndefined()
    expect(engine.getRun(r1.runId!)!.status).toBe('completed')
    const again = await orch.send('only once', false, { threadId: thread.id, clientRequestId: 'same' })
    expect(again).toEqual({
      message: '',
      actions: [],
      runId: r1.runId,
      sequence: r1.sequence,
      replayed: true
    })
    expect(chatCalls).toBe(1)
    expect(engine.listRuns(thread.id)).toHaveLength(1)
    // Another thread may not reuse the id.
    const other = store.createThread('other')
    await expect(
      orch.send('x', false, { threadId: other.id, clientRequestId: 'same' })
    ).rejects.toThrow('client_request_id_conflict')
  }, 30_000)

  /** The run's end can't be saved the first time: another write holds the database, or the drive is full for a moment. */
  function failFirstEnd(): void {
    vi.spyOn(engine, 'markTerminal').mockImplementationOnce(() => { throw new Error('database is locked') })
  }

  it('records a stopped run as stopped though its end could not be saved the first time', async () => {
    const thread = store.createThread('stopped')
    orch.getOrCreateSession(thread.id).projectCwd = projectRepo
    const sent = orch.send('first', false, { threadId: thread.id, clientRequestId: 'send-1' })
    await waitFor(() => chatCalls === 1, 10_000, 'first provider call')
    failFirstEnd()
    await orch.abortRun(engine.listRuns(thread.id)[0].runId, 'stop-1')
    const { runId } = await sent
    expect(engine.getRun(runId!)).toMatchObject({ status: 'interrupted', outcome: { interruptedBy: 'user', stopRequested: true } })
  }, 30_000)

  it('records a failed run as failed, with why, though its end could not be saved the first time', async () => {
    orch.setHarness(testHarness({ adapters: [piAdapter(async () => { throw new Error('The model is gone.') })], profileHome: home }))
    const thread = store.createThread('failed')
    orch.getOrCreateSession(thread.id).projectCwd = projectRepo
    failFirstEnd()
    const { runId } = await orch.send('first', false, { threadId: thread.id, clientRequestId: 'send-1' })
    const run = engine.getRun(runId!)
    expect(run?.status).toBe('failed')
    expect(run?.outcome?.error).toContain('orchestrator_turn_failed')
  }, 30_000)

  it('answers a send whose turn failed after it started with its run, and a retry runs nothing', async () => {
    const thread = store.createThread('failed-after-start')
    orch.getOrCreateSession(thread.id).projectCwd = projectRepo
    releaseFirst()
    // The provider has answered, then the turn fails as a turn-end checkpoint does when the agent moved the
    // workspace's branch ("recovery is required"). The agent's work is done by then.
    const internals = orch as unknown as { setTurnPhase: (threadId: string, phase: string, ...rest: unknown[]) => void }
    const setTurnPhase = internals.setTurnPhase.bind(orch)
    internals.setTurnPhase = (threadId, phase, ...rest) => {
      if (phase === 'completed') throw new Error('Workspace branch changed during execution; recovery is required.')
      setTurnPhase(threadId, phase, ...rest)
    }
    const first = await orch.send('push and open a PR', false, { threadId: thread.id, clientRequestId: 'failed-send' })
    expect(chatCalls).toBe(1)
    expect(first.runId).toBeTruthy()
    expect(first.error).toMatchObject({ code: 'orchestrator_turn_failed' })
    expect(first.message).toMatch(/^\[orchestrator_turn_failed\] /)
    expect(engine.getRun(first.runId!)).toMatchObject({
      status: 'failed',
      outcome: { error: 'Workspace branch changed during execution; recovery is required.' }
    })
    expect(engine.getRun(first.runId!)!.startedAt).not.toBeNull()

    const again = await orch.send('push and open a PR', false, { threadId: thread.id, clientRequestId: 'failed-send' })
    expect(again).toMatchObject({ runId: first.runId, replayed: true })
    expect(chatCalls).toBe(1)
    expect(engine.listRuns(thread.id)).toHaveLength(1)
  }, 30_000)

  it('answers a slash workflow that was admitted and then failed with its run, its workflow run and the error', async () => {
    const thread = store.createThread('workflow-admitted')
    orch.getOrCreateSession(thread.id).projectCwd = projectRepo
    releaseFirst()
    const workflowRun = {
      invocationId: 'invocation-1', profileId: 'profile', threadId: thread.id, definitionId: 'definition',
      revisionId: 'revision', runId: 'workflow-run-1', title: 'Fixture', state: 'running' as const
    }
    let executed = 0
    orch.setWorkflowChatExecutor({
      prepare: async () => { throw new Error('not used') },
      execute: async () => { executed += 1; return workflowRun },
      observe: async () => { throw new Error('not used') },
      abandon: () => undefined
    })
    // The workflow is admitted; then its message cannot be saved in the thread.
    const internals = orch as unknown as { acceptTurnUserInput: (...args: unknown[]) => void }
    internals.acceptTurnUserInput = () => { throw new Error('transcript is not writable') }
    const input = { content: '/fixture', workflowInvocationId: workflowRun.invocationId }
    const first = await orch.send(input, false, { threadId: thread.id, clientRequestId: 'workflow-send' })
    expect(executed).toBe(1)
    expect(first).toMatchObject({ workflowRun, error: { code: 'orchestrator_turn_failed' } })
    expect(engine.getRun(first.runId!)).toMatchObject({ status: 'failed' })
    expect(engine.getRun(first.runId!)!.startedAt).not.toBeNull()
    // The transcript has no record of the workflow run: its message was never saved.
    expect(orch.getOrCreateSession(thread.id).messages.some((message) => message.workflowRun)).toBe(false)
    // A repeat answers with the same run and the workflow run it admitted, so the caller can still follow it;
    // the workflow is not admitted again and the repeat is not refused.
    const again = await orch.send(input, false, { threadId: thread.id, clientRequestId: 'workflow-send' })
    expect(again).toMatchObject({ runId: first.runId, replayed: true, workflowRun })
    const once = await orch.send(input, false, { threadId: thread.id, clientRequestId: 'workflow-send' })
    expect(once).toMatchObject({ runId: first.runId, replayed: true, workflowRun })
    expect(executed).toBe(1)
    expect(chatCalls).toBe(0)
  }, 30_000)

  it('gives a pre-upgrade queue item a run when it drains', async () => {
    const thread = store.createThread('legacy-queue')
    orch.getOrCreateSession(thread.id).projectCwd = projectRepo
    releaseFirst()
    const item = orch.enqueueForThread(thread.id, 'from an old queue', { starter: 'local' })
    expect(item.runId).toBeUndefined()
    orch.recoverAndDrainPendingQueues()
    await waitFor(() => engine.listRuns(thread.id)[0]?.status === 'completed', 10_000, 'legacy run')
    expect(engine.listRuns(thread.id)[0]).toMatchObject({
      clientRequestId: expect.stringContaining(`queue:${item.id}:`),
      source: 'queue'
    })
  }, 30_000)

  it("returns an 'ack' send before the turn finishes and settles the turn later", async () => {
    const thread = store.createThread('ack')
    orch.getOrCreateSession(thread.id).projectCwd = projectRepo
    const ack = await orch.send('ack me', false, {
      threadId: thread.id,
      clientRequestId: 'a-1',
      awaitMode: 'ack'
    })
    expect(ack).toEqual({
      message: '',
      actions: [],
      runId: expect.any(String),
      sequence: expect.any(Number),
      accepted: true
    })
    const runId = ack.runId!
    // The send holds admission: a concurrent send queues instead of racing the effect.
    expect(orch.isActiveTurnRunning(thread.id)).toBe(true)
    const deferred = (orch as any).turnResults.get(runId).promise as Promise<{ message: string }>
    let settled = false
    void deferred.then(() => (settled = true))
    await waitFor(() => chatCalls === 1, 10_000, 'provider call')
    expect(settled).toBe(false)
    expect(engine.getRun(runId)!.status).toBe('running')
    releaseFirst()
    await expect(deferred).resolves.toMatchObject({ message: 'hello from probe' })
    expect(engine.getRun(runId)!.status).toBe('completed')
  }, 30_000)

  it.each(['detached', 'stopped'] as const)('refuses a send while the worker is %s and accepts the retry once it runs', async (state) => {
    const thread = store.createThread('Worker unavailable')
    const options = { threadId: thread.id, clientRequestId: 'worker-retry', awaitMode: 'ack' as const }
    await worker.stop()
    if (state === 'detached') orch.attachEffectWorker(null)
    await expect(orch.send('retry me', false, options)).rejects.toMatchObject({ code: 'run_worker_unavailable' })
    expect(engine.listRuns(thread.id)).toEqual([])
    expect(chatCalls).toBe(0)

    worker.start()
    orch.attachEffectWorker(worker)
    releaseFirst()
    const ack = await orch.send('retry me', false, options)
    expect(ack.accepted).toBe(true)
    await waitFor(() => engine.getRun(ack.runId!)?.status === 'completed', 10_000, 'the retried send to complete')
    expect(chatCalls).toBe(1)
  })

  it('releases the sender when the worker stops before its effect starts', async () => {
    const thread = store.createThread('Unclaimed start')
    holdTurnStarts(engine, thread.id)
    const sending = orch.send('pending start', false, { threadId: thread.id, clientRequestId: 'worker-stop' })
    const rejected = expect(sending).rejects.toMatchObject({ code: 'profile_draining' })
    await waitFor(() => engine.listRuns(thread.id).some((run) => effectStatuses(engine, thread.id, 'turn.start', run.runId).includes('pending')), 10_000, 'the pending start to be recorded')
    await worker.stop()
    await rejected
    expect(chatCalls).toBe(0)
    const [run] = engine.listRuns(thread.id)
    // The run stays queued with its start cancelled: the next boot starts it again (reconciler rule 5, SPEC §12.9).
    expect(run).toMatchObject({ status: 'queued', outcome: null })
    expect(effectStatuses(engine, thread.id, 'turn.start', run.runId)).toEqual(['pending', 'cancelled'])
  })

  it("makes a replayed 'turn' send of a live run wait for the same result", async () => {
    const thread = store.createThread('replay-live')
    orch.getOrCreateSession(thread.id).projectCwd = projectRepo
    const p1 = orch.send('once', false, { threadId: thread.id, clientRequestId: 'live-1' })
    await waitFor(() => chatCalls === 1, 10_000, 'provider call')
    const p2 = orch.send('once', false, { threadId: thread.id, clientRequestId: 'live-1' })
    releaseFirst()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.message).toBe('hello from probe')
    expect(r2).toMatchObject({
      message: r1.message,
      runId: r1.runId,
      sequence: r1.sequence,
      replayed: true
    })
    expect(chatCalls).toBe(1)
    // Once the run is over a replay answers from the receipt alone.
    const later = await orch.send('once', false, { threadId: thread.id, clientRequestId: 'live-1' })
    expect(later).toEqual({
      message: '',
      actions: [],
      runId: r1.runId,
      sequence: r1.sequence,
      replayed: true
    })
  }, 30_000)

  it('turns a steer that reaches a finalizing run after its turn into a queued turn', async () => {
    const thread = store.createThread('late-steer')
    const session = orch.getOrCreateSession(thread.id)
    session.projectCwd = projectRepo
    releaseFirst()
    // A run still in `finalizing` whose provider turn has already let go of the session.
    const sent = await engine.dispatch({
      kind: 'send',
      starter: 'local',
      threadId: thread.id,
      clientRequestId: 'fin-1',
      source: 'gui'
    })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    engine.markStarting(sent.runId)
    engine.markRunning(sent.runId)
    engine.markFinalizing(sent.runId)
    // Keep the session busy so the late steer waits on the queue instead of draining at once.
    session.turnAdmitted = true

    const enqueue = engine.outbox.enqueue.bind(engine.outbox)
    vi.spyOn(engine.outbox, 'enqueue').mockImplementationOnce((input) => {
      enqueue(input)
      throw new Error('the steer effect could not be committed')
    })
    await expect(orch.steerRun(sent.runId, 'late words', 'steer-1', thread.id, undefined, undefined, undefined, { starter: 'local' })).rejects.toThrow('the steer effect could not be committed')
    expect(effectStatuses(engine, thread.id, 'turn.steer', sent.runId)).toEqual([])
    expect(orch.listQueue(thread.id)).toEqual([])

    const steer = await orch.steerRun(sent.runId, 'late words', 'steer-1', thread.id, undefined, undefined, undefined, { starter: 'local' })
    expect(steer).toMatchObject({ status: 'accepted', runId: sent.runId, replayed: false })
    await waitFor(
      () => effectStatuses(engine, thread.id, 'turn.steer', sent.runId).at(-1) === 'succeeded',
      10_000,
      'turn.steer settled'
    )
    expect(orch.listQueue(thread.id)).toEqual([
      expect.objectContaining({ content: 'late words', source: 'steer-late', intent: 'normal' })
    ])
    expect(orch.getMessages(thread.id).some((message) => message.content === 'late words')).toBe(false)

    engine.markTerminal(sent.runId, 'completed')
    session.turnAdmitted = false
    orch.recoverAndDrainPendingQueues()
    await waitFor(
      () => engine.listRuns(thread.id)[0]?.status === 'completed' && engine.listRuns(thread.id).length === 2,
      10_000,
      'late steer turn'
    )
    expect(engine.listRuns(thread.id)[0]).toMatchObject({ source: 'steer-late' })
    expect(orch.listQueue(thread.id)).toEqual([])
    expect(chatCalls).toBe(1)
  }, 30_000)

  it('interrupts runs left active by a previous daemon', async () => {
    const thread = store.createThread('boot')
    const sent = await engine.dispatch({
      kind: 'send',
      starter: 'local',
      threadId: thread.id,
      clientRequestId: 'boot-1',
      source: 'gui'
    })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    engine.markStarting(sent.runId)
    engine.markRunning(sent.runId)
    const signals: unknown[] = []
    orch.on('run-interrupted-on-boot', (payload) => signals.push(payload))
    expect(orch.recoverRunEngineOnBoot()).toEqual([sent.runId])
    expect(signals).toEqual([{ threadId: thread.id, runId: sent.runId }])
    expect(engine.getRun(sent.runId)).toMatchObject({
      status: 'interrupted',
      outcome: { interruptedBy: 'daemon_restart' }
    })
  })
})
