/**
 * A usage limit pauses the run and continues it when the limit resets (docs/run-engine/SPEC.md §5, §16.4):
 * a real `OrchestratorService`, Run Engine and effect worker over a temporary profile, with scripted
 * adapters in place of providers. The reset is far ahead, so a slow machine never reaches it before a test has looked at
 * the pause; `reachReset` makes the timer due, and one test waits for a real one. A restart is a second daemon over the
 * same profile home, which recovers as the profile does (`restart`).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatPullRequestNotice } from '../../src/mms/git/pullRequestWatch'
import { usageLimitError } from '../../src/mms/orchestrator/providerErrors'
import { PI_TEST_CAPABILITIES } from '../support/piStub'
import { CONTINUE_TEXT } from '../../src/mms/run/pauseText'
import { Reconciler } from '../../src/mms/run/Reconciler'
import { currentRun } from '../../src/mms/run/delegation/hold'
import { runStandingOf } from '../../src/mms/run/delegation/subagentView'
import { ToolInvocations } from '../../src/mms/run/ToolInvocations'
import type { EffectRecord, RunRecord } from '../../src/mms/run/types'
import { AppError } from '../../src/shared/errors'
import type { RunSettings } from '../../src/shared/settings'
import { CLAUDE, PI, ScriptedAdapter, claudeAdapter, kill, phase6Daemon, piAdapter, waitFor, type Phase6Daemon } from './phase6Fixture'

vi.setConfig({ testTimeout: 30_000 })

/** How far ahead the scripted limit resets: longer than any test runs. */
const RESET_MS = 60_000

const resetIn = (ms = RESET_MS): string => new Date(Date.now() + ms).toISOString()
const limit = (over: { provider?: string; ms?: number; limitKind?: string; resetsAt?: string } = {}): AppError =>
  usageLimitError({ provider: over.provider ?? 'claude', resetsAt: over.resetsAt ?? resetIn(over.ms), estimated: false, limitKind: over.limitKind ?? 'five_hour' })

/** What a managed Codex throws: the gateway's `rate_limited`, with the typed limit as its cause. */
const managedCodexLimit = (): AppError =>
  new AppError({ code: 'rate_limited', message: 'Rate limited', errorInfo: { category: 'unavailable', retryable: false } }, limit({ provider: 'codex' }))

/** One turn of a scripted adapter: it fails with the error (built when the turn runs, so its reset is still ahead), waits on a gate, or replies. */
type Step = { fail?: () => Error; gate?: Promise<void> }

const rowId = (threadId: string): string => `inbox:notice:${threadId}:1:0`

/** A notice row's text, and a phrase that appears in it once. */
const NOTICE = formatPullRequestNotice([{ kind: 'checks_failed', checks: [{ name: 'build', state: 'failing', url: null }] }], { number: 7, title: 'Add thing', url: 'https://github.com/acme/app/pull/7', headSha: 'abcdef0123' })
const NOTICE_MARK = 'Add thing'

describe('a usage limit pauses the run', () => {
  let previousHome: string | undefined
  const homes: string[] = []
  const daemons: Phase6Daemon[] = []

  afterEach(async () => {
    vi.useRealTimers()
    for (const daemon of daemons.splice(0).reverse()) await daemon.stop().catch(() => undefined)
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  })

  const newHome = (): string => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-pause-'))
    previousHome ??= process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    homes.push(home)
    return home
  }

  /** A pi-shaped adapter that follows `steps`, one per turn: fail with an error, wait on a gate, or reply. */
  const scripted = (steps: Step[]): ScriptedAdapter =>
    piAdapter(async (input) => {
      const step = steps.shift()
      if (step?.gate) await step.gate
      if (step?.fail) throw step.fail()
      return `reply: ${input.prompt}`
    })

  const boot = (home: string, adapters: ScriptedAdapter[], options: { pid?: number; runs?: Partial<RunSettings>; fault?: (point: string) => void; orchestratorBoot?: boolean } = {}): Phase6Daemon => {
    const daemon = phase6Daemon(home, adapters, { pid: options.pid ?? 1, runs: { resumeAfterUsageLimit: true, ...options.runs }, ...(options.fault ? { fault: options.fault } : {}), ...(options.orchestratorBoot ? { orchestratorBoot: true } : {}) })
    daemons.push(daemon)
    return daemon
  }

  /** The next daemon over `home`, recovering as the profile's start does: the run engine and the queue, then the queues' drain. */
  const restart = (home: string, adapters: ScriptedAdapter[]): Phase6Daemon => {
    const daemon = boot(home, adapters, { pid: 2, orchestratorBoot: true })
    daemon.orch.scheduleStartupQueueRecovery()
    return daemon
  }

  /** The limit resets now: the paused run's timer is due. */
  const reachReset = (d: Phase6Daemon, runId: string): void => {
    const due = d.engine.store.db
      .statement(`UPDATE effects SET available_at = ? WHERE run_id = ? AND kind = 'run.resume' AND status = 'pending'`)
      .run(new Date().toISOString(), runId)
    expect(Number(due.changes)).toBe(1)
    d.worker.notify()
  }

  const deferred = () => {
    let release!: () => void
    const promise = new Promise<void>((resolve) => { release = resolve })
    return { promise, release }
  }

  const runsOf = (d: Phase6Daemon, threadId: string): RunRecord[] => [...d.engine.listRuns(threadId)].sort((a, b) => a.ordinal - b.ordinal)
  const effectsOf = (d: Phase6Daemon, runId: string, kind: string): EffectRecord[] => d.engine.outbox.listForRun(runId).filter((effect) => effect.kind === kind)
  const systemLines = (d: Phase6Daemon, threadId: string): string[] => d.orch.getMessages(threadId).filter((message) => message.role === 'system').map((message) => message.content)
  const queueOf = (d: Phase6Daemon, threadId: string) => d.engine.queue.list(threadId)
  const settled = (d: Phase6Daemon, threadId: string) => runsOf(d, threadId).every((run) => ['completed', 'failed', 'cancelled', 'interrupted', 'uncertain'].includes(run.status))

  /** What `thread_send` does: another thread's agent writes to `threadId`. */
  const agentSend = (d: Phase6Daemon, threadId: string, clientRequestId: string) =>
    (d.orch as any).sendToThreadAsAgent(threadId, { content: 'second', mode: 'agent' }, { clientRequestId, actor: { kind: 'agent', threadId: 'other-thread', runId: 'run:other:1', toolCallId: 'call-1' } })

  /** A thread whose first message hit a usage limit; the run is paused. */
  const paused = async (d: Phase6Daemon, pi: ScriptedAdapter, title = 'Limited') => {
    const thread = d.store.createThread(title)
    d.orch.setThreadModelOverride(thread.id, PI)
    const response = await d.orch.send('Do the work', false, { starter: 'local', threadId: thread.id, clientRequestId: `first:${thread.id}` })
    const run = d.engine.getRun(response.runId!)!
    expect(run.status).toBe('paused')
    return { thread, run, pi, response }
  }

  describe('each provider\'s limit', () => {
    const cases: Array<{ name: string; adapter: () => ScriptedAdapter; model: typeof PI; error: () => AppError; provider: string; window: string }> = [
      { name: 'Claude', adapter: () => claudeAdapter(() => 'unused'), model: CLAUDE as typeof PI, error: () => limit({ provider: 'claude', limitKind: 'five_hour' }), provider: 'Claude', window: '5-hour' },
      { name: 'Pi', adapter: () => piAdapter(() => 'unused'), model: PI, error: () => limit({ provider: 'openai', limitKind: 'seven_day' }), provider: 'OpenAI', window: '7-day' },
      { name: 'Codex (not managed)', adapter: () => piAdapter(() => 'unused'), model: PI, error: () => limit({ provider: 'codex', limitKind: 'five_hour' }), provider: 'Codex', window: '5-hour' },
      { name: 'Codex (managed)', adapter: () => piAdapter(() => 'unused'), model: PI, error: managedCodexLimit, provider: 'Codex', window: '5-hour' }
    ]
    it.each(cases)('$name pauses the run instead of failing it', async ({ adapter, model, error, provider, window }) => {
      const adapterUnderTest = adapter()
      const d = boot(newHome(), [adapterUnderTest])
      const events: string[] = []
      for (const name of ['turn-paused', 'turn-completed', 'turn-failed']) d.orch.on(name, () => events.push(name))
      const thread = d.store.createThread('Limited')
      d.orch.setThreadModelOverride(thread.id, model)
      adapterUnderTest.failNext = error()

      const response = await d.orch.send('Do the work', false, { starter: 'local', threadId: thread.id, clientRequestId: 'first' })

      const run = d.engine.getRun(response.runId!)!
      expect(run.status).toBe('paused')
      expect(run.outcome?.pause).toMatchObject({ reason: 'usage_limit', estimated: false, count: 1, autoResume: true, limitKind: expect.any(String) })
      // The delegation-facing facts: non-terminal, no active run, the pause is what the thread's runs show.
      expect(d.engine.getActiveRun(thread.id)).toBeNull()
      expect(d.engine.store.getPausedRun(thread.id)?.runId).toBe(run.runId)
      expect(events).toEqual(['turn-paused'])
      const state = d.orch.getTurnState(thread.id)
      expect(state).toMatchObject({ phase: 'paused', turnId: run.runId, pause: { runId: run.runId, estimated: false, autoResume: true } })
      const line = systemLines(d, thread.id).find((text) => text.startsWith('Paused until'))
      expect(line).toContain(`${provider}'s ${window} limit was reached`)
      expect(line).toContain(`time reported by ${provider}`)
      expect(line).toContain('continues by itself')
      // The timer waits for the reset, in its own lane.
      expect(effectsOf(d, run.runId, 'run.resume')).toEqual([expect.objectContaining({ status: 'pending', availableAt: run.outcome!.pause!.until })])
      expect(adapterUnderTest.turns).toHaveLength(1)
    })
  })

  describe('at the reset time', () => {
    it('continues once, as a new run that opens with the note, and a second timer fire changes nothing', async () => {
      // A real reset a moment ahead: the timer fires by itself. Whether the pause was still there to see is not asked.
      const pi = scripted([{ fail: () => limit({ ms: 700 }) }])
      const d = boot(newHome(), [pi])
      const thread = d.store.createThread('Limited')
      d.orch.setThreadModelOverride(thread.id, PI)
      const run = { runId: (await d.orch.send('Do the work', false, { starter: 'local', threadId: thread.id, clientRequestId: 'first' })).runId! }

      await waitFor(() => runsOf(d, thread.id).length === 2 && settled(d, thread.id), 'the continuation to finish')

      const [first, continued] = runsOf(d, thread.id)
      expect(first).toMatchObject({ runId: run.runId, status: 'interrupted', outcome: { interruptedBy: 'provider', pause: { endedBy: 'resume' } } })
      expect(continued).toMatchObject({
        status: 'completed',
        source: 'resume',
        clientRequestId: `queue:resume:${run.runId}`,
        outcome: { continuationOf: run.runId, resumedFromPause: 'auto' }
      })
      // The provider saw the fixed text, no replay of the paused turn.
      expect(pi.turns.map((turn) => turn.prompt)).toEqual(['Do the work', CONTINUE_TEXT])
      expect(systemLines(d, thread.id)).toContain('Continuing run 1 after the usage limit reset.')
      expect(queueOf(d, thread.id)).toEqual([])
      expect(effectsOf(d, run.runId, 'run.resume').map((effect) => effect.status)).toEqual(['succeeded'])
      expect(d.orch.getTurnState(thread.id).phase).toBe('completed')

      // The timer fires again (a duplicate delivery): it finds the pause handed over and does nothing.
      const [timer] = effectsOf(d, run.runId, 'run.resume')
      await (d.orch as any).executeResumeEffect(timer)
      expect(runsOf(d, thread.id)).toHaveLength(2)
      expect(pi.turns).toHaveLength(2)
    })
  })

  describe('Resume now', () => {
    it('replaces the waiting timer: one item and one run, however often it is pressed', async () => {
      const pi = scripted([{ fail: () => limit() }])
      const d = boot(newHome(), [pi])
      const { thread, run } = await paused(d, pi)

      await Promise.all([d.orch.resumePausedRun(run.runId), d.orch.resumePausedRun(run.runId)])
      await waitFor(() => runsOf(d, thread.id).length === 2 && settled(d, thread.id), 'the continuation to finish')
      // A press after the hand-over is refused, so the banner learns it is stale.
      await expect(d.orch.resumePausedRun(run.runId)).rejects.toMatchObject({ reason: 'conflict' })

      expect(runsOf(d, thread.id)).toHaveLength(2)
      expect(pi.turns).toHaveLength(2)
      const timers = effectsOf(d, run.runId, 'run.resume')
      expect(timers.filter((effect) => effect.status === 'cancelled')).toHaveLength(1)
      expect(timers.filter((effect) => (effect.payload as { manual?: true }).manual)).toHaveLength(1)
    })
  })

  describe('Stop and Cancel while paused', () => {
    it('a Stop ends the pause and its timer; nothing continues', async () => {
      const pi = scripted([{ fail: () => limit() }])
      const d = boot(newHome(), [pi])
      const { thread, run } = await paused(d, pi)

      await d.orch.stopThread(thread.id, 'user')

      expect(d.engine.getRun(run.runId)).toMatchObject({ status: 'cancelled', outcome: { interruptedBy: 'user', pause: { endedBy: 'stop' } } })
      expect(effectsOf(d, run.runId, 'run.resume').map((effect) => effect.status)).toEqual(['cancelled'])
      expect(d.orch.getTurnState(thread.id).phase).toBe('idle')
      expect(systemLines(d, thread.id)).toContain('Paused run stopped.')
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(runsOf(d, thread.id)).toHaveLength(1)
      expect(pi.turns).toHaveLength(1)
    })
  })

  describe('subagents below a thread that resumes', () => {
    /** A subagent thread below `parentThreadId` (and its root), whose first message hit the limit too. */
    const pausedChild = async (d: Phase6Daemon, parentThreadId: string, rootThreadId: string, title: string) => {
      const thread = d.store.createThread(title, undefined, undefined, { lineage: { parentThreadId, rootThreadId, relationship: 'subagent' } })
      d.orch.setThreadModelOverride(thread.id, PI)
      const response = await d.orch.send('Do the subtask', false, { starter: 'local', threadId: thread.id, clientRequestId: `first:${thread.id}` })
      const run = d.engine.getRun(response.runId!)!
      expect(run.status).toBe('paused')
      return { thread, run }
    }

    it('Try now on the parent continues every paused subagent below it, once each', async () => {
      // Parent, child and grandchild each hit the limit; every continue turn after that replies.
      const pi = scripted([{ fail: () => limit() }, { fail: () => limit() }, { fail: () => limit() }])
      const d = boot(newHome(), [pi], { runs: { resumeAfterUsageLimit: false } })
      const parent = await paused(d, pi, 'Parent')
      const child = await pausedChild(d, parent.thread.id, parent.thread.id, 'Child')
      const grandchild = await pausedChild(d, child.thread.id, parent.thread.id, 'Grandchild')
      const unrelated = d.store.createThread('Elsewhere')

      await d.orch.resumePausedRun(parent.run.runId)
      const threads = [parent.thread.id, child.thread.id, grandchild.thread.id]
      await waitFor(() => threads.every((id) => runsOf(d, id).length === 2 && settled(d, id)), 'every continuation to finish')

      for (const id of threads) {
        expect(runsOf(d, id)).toHaveLength(2)
        expect(runsOf(d, id)[1]).toMatchObject({ source: 'resume_now', status: 'completed', outcome: { resumedFromPause: 'user' } })
        expect(d.engine.store.getPausedRun(id)).toBeNull()
      }
      expect(pi.turns).toHaveLength(6)
      expect(runsOf(d, unrelated.id)).toEqual([])
    })
  })

  describe('a message sent during the pause', () => {
    /** A person's message from the composer, sent while the thread is paused. */
    const personSends = (d: Phase6Daemon, threadId: string, text: string, id: string) =>
      d.orch.send(text, false, { starter: 'local', threadId, clientRequestId: id, source: 'gui' })

    it('a person\'s message joins the queue: the pause and its timer stay, and nothing new runs', async () => {
      const pi = scripted([{ fail: () => limit() }])
      const d = boot(newHome(), [pi])
      const { thread, run } = await paused(d, pi)

      const response = await personSends(d, thread.id, 'try another way', 'person-1')

      expect(response).toMatchObject({ queued: true, heldByPause: true, queueItem: { content: 'try another way', state: 'pending' } })
      expect(d.engine.getRun(run.runId)!.status).toBe('paused')
      expect(d.engine.getRun(run.runId)!.outcome!.pause!.endedBy).toBeUndefined()
      expect(effectsOf(d, run.runId, 'run.resume').map((effect) => effect.status)).toEqual(['pending'])
      expect(d.engine.getRun(response.runId!)).toMatchObject({ status: 'queued', source: 'gui' })
      expect(d.orch.getTurnState(thread.id)).toMatchObject({ phase: 'paused', turnId: run.runId })
      expect(queueOf(d, thread.id).map((item) => [item.content, item.runId])).toEqual([['try another way', response.runId]])
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(pi.turns.map((turn) => turn.prompt)).toEqual(['Do the work'])
      expect(d.engine.getRun(run.runId)!.status).toBe('paused')
    })

    it('the same message sent again stays held: one queue item, not in the transcript, the thread still paused', async () => {
      const pi = scripted([{ fail: () => limit() }])
      const d = boot(newHome(), [pi])
      const { thread, run } = await paused(d, pi)
      const first = await personSends(d, thread.id, 'try another way', 'person-1')

      const again = await personSends(d, thread.id, 'try another way', 'person-1')

      expect(again).toMatchObject({ queued: true, heldByPause: true, replayed: true, runId: first.runId, queueItem: { id: first.queueItem!.id, content: 'try another way' } })
      expect(queueOf(d, thread.id).map((item) => item.runId)).toEqual([first.runId])
      expect(runsOf(d, thread.id)).toHaveLength(2)
      expect(d.engine.getRun(first.runId!)!.status).toBe('queued')
      expect(d.engine.getRun(run.runId)!.status).toBe('paused')
      expect(d.orch.getTurnState(thread.id)).toMatchObject({ phase: 'paused', turnId: run.runId })
      expect(pi.turns).toHaveLength(1)
    })

    it('a pause that ends between the message being admitted and queued does not leave it waiting', async () => {
      const pi = scripted([{ fail: () => limit() }])
      const d = boot(newHome(), [pi])
      const { thread, run } = await paused(d, pi)

      // The pause ends after the engine held the message and before the service queued it: no drain was scheduled for it.
      await d.orch.send('try another way', false, { starter: 'local', threadId: thread.id, clientRequestId: 'person-1', source: 'gui', onAdmitted: () => { d.engine.endPause(run.runId, 'cancel') } })
      await waitFor(() => pi.turns.length === 2 && settled(d, thread.id), 'the message')

      expect(pi.turns.map((turn) => turn.prompt)).toEqual(['Do the work', 'try another way'])
      expect(queueOf(d, thread.id)).toEqual([])
    })

    it('a restart keeps the held messages: the continue turn runs first, then they are sent', async () => {
      const home = newHome()
      const pi = scripted([{ fail: () => limit() }])
      const first = boot(home, [pi], { pid: 1 })
      const { thread, run } = await paused(first, pi)
      const held = await personSends(first, thread.id, 'try another way', 'person-1')
      await first.crash()

      const second = boot(home, [pi], { pid: 2 })
      second.orch.restorePausedTurnStates()
      expect(second.engine.getRun(run.runId)!.status).toBe('paused')
      expect(second.engine.getRun(held.runId!)!.status).toBe('queued')
      expect(queueOf(second, thread.id).map((item) => [item.content, item.runId])).toEqual([['try another way', held.runId]])
      expect(second.orch.getTurnState(thread.id)).toMatchObject({ phase: 'paused', turnId: run.runId })
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(pi.turns).toHaveLength(1)

      await second.orch.resumePausedRun(run.runId)
      await waitFor(() => pi.turns.length === 3 && settled(second, thread.id), 'the continue turn and the held message')

      expect(pi.turns.map((turn) => turn.prompt)).toEqual(['Do the work', CONTINUE_TEXT, 'try another way'])
      expect(queueOf(second, thread.id)).toEqual([])
    })

    it('Resume now continues the run first, then sends the queued messages in order', async () => {
      const pi = scripted([{ fail: () => limit() }])
      const d = boot(newHome(), [pi])
      const { thread, run } = await paused(d, pi)
      await personSends(d, thread.id, 'try another way', 'person-1')
      await personSends(d, thread.id, 'and add a test', 'person-2')

      await d.orch.resumePausedRun(run.runId)
      await waitFor(() => pi.turns.length === 4 && settled(d, thread.id), 'the continue turn and both messages')

      expect(pi.turns.map((turn) => turn.prompt)).toEqual(['Do the work', CONTINUE_TEXT, 'try another way', 'and add a test'])
      expect(d.engine.getRun(run.runId)!.outcome!.pause).toMatchObject({ endedBy: 'resume_now' })
      expect(runsOf(d, thread.id).map((record) => [record.source, record.status])).toEqual([
        ['protocol', 'interrupted'], ['gui', 'completed'], ['gui', 'completed'], ['resume_now', 'completed']
      ])
      expect(queueOf(d, thread.id)).toEqual([])
    })

    it('a subagent resumed with a message held: its current run is the continuation, and its task ends by its result, not as an interruption', async () => {
      const gate = deferred()
      const pi = scripted([{ fail: () => limit() }, { gate: gate.promise }])
      const d = boot(newHome(), [pi])
      const parent = d.store.createThread('Parent')
      const child = d.store.createThread('Child', undefined, undefined, { lineage: { parentThreadId: parent.id, rootThreadId: parent.id, relationship: 'subagent' } })
      d.orch.setThreadModelOverride(child.id, PI)
      const first = await d.orch.send('Do the subtask', false, { starter: 'local', threadId: child.id, clientRequestId: 'first' })
      const run = d.engine.getRun(first.runId!)!
      expect(run.status).toBe('paused')
      if (!d.engine.delegations.getLineage(child.id))
        d.engine.delegations.createLineage({ threadId: child.id, parentThreadId: parent.id, parentRunId: 'run-p', relationship: 'subagent' })
      const task = d.engine.delegations.create({ parentRunId: 'run-p', parentThreadId: parent.id, childThreadId: child.id, childRunId: run.runId, prompt: 'Do the subtask', wake: 'settled_only' })
      const held = await personSends(d, child.id, 'try another way', 'person-1')

      await d.orch.resumePausedRun(run.runId)
      await waitFor(() => pi.turns.length === 2, 'the continue turn')
      const continuation = d.engine.getActiveRun(child.id)!
      expect(continuation).toMatchObject({ source: 'resume_now', status: 'running' })
      // The held message is the oldest live run, but the continuation is the one working.
      expect(d.engine.getRun(held.runId!)).toMatchObject({ status: 'queued', ordinal: expect.any(Number) })
      expect(d.engine.getRun(held.runId!)!.ordinal).toBeLessThan(continuation.ordinal)
      expect(currentRun(d.engine.store, child.id)?.runId).toBe(continuation.runId)
      expect(d.orch.listDelegations(parent.id)[0]).toMatchObject({ status: 'running', currentRun: { runId: continuation.runId, status: 'running', resumedBy: 'user' } })

      gate.release()
      await waitFor(() => d.engine.delegations.get(task.delegationId)!.status !== 'running' && settled(d, child.id), 'the published task')
      const row = d.orch.listDelegations(parent.id)[0]!
      // Its first run was handed over, not interrupted by its provider: the result says how the task ended.
      expect(row).toMatchObject({ childRunStatus: 'interrupted', resultRunStatus: 'completed' })
      expect(row).not.toHaveProperty('childRunEndReason')
      expect(row).not.toHaveProperty('currentRun')
      expect(runStandingOf(d.engine.getRun(run.runId)!)).not.toHaveProperty('endReason')
    })

    it('a scheduled run admitted before the pause waits: starting it neither ends the pause nor runs beside it', async () => {
      const gate = deferred()
      const pi = scripted([{ gate: gate.promise, fail: () => limit() }])
      const d = boot(newHome(), [pi])
      const thread = d.store.createThread('Busy')
      d.orch.setThreadModelOverride(thread.id, PI)
      const first = await d.orch.send('Do the work', false, { starter: 'local', threadId: thread.id, clientRequestId: 'first', awaitMode: 'ack' })
      await waitFor(() => pi.turns.length === 1, 'the first turn')
      const queued = await d.engine.dispatch({ kind: 'send', starter: 'local', threadId: thread.id, clientRequestId: 'schedule:job:2', source: 'schedule' })
      if (queued.status !== 'accepted') throw new Error('send rejected')
      gate.release()
      await waitFor(() => d.engine.getRun(first.runId!)!.status === 'paused', 'the pause')

      expect(() => d.engine.markStarting(queued.runId)).toThrow(/paused/)
      expect(d.engine.getRun(first.runId!)!.status).toBe('paused')
      expect(d.engine.getRun(queued.runId)!.status).toBe('queued')
    })
  })

  describe('nothing runs beside the pause', () => {
    it('work started on the thread\'s behalf is refused while paused, and the pause stays', async () => {
      const pi = scripted([{ fail: () => limit() }])
      const d = boot(newHome(), [pi])
      const { thread, run } = await paused(d, pi)

      for (const source of ['wake', 'provider-continuation', 'delegation', 'steer-late']) {
        const result = await d.engine.dispatch({ kind: 'send', starter: 'local', threadId: thread.id, clientRequestId: `behalf:${source}`, source })
        expect(result).toMatchObject({ status: 'rejected', reason: 'thread_paused' })
      }
      expect(d.engine.getRun(run.runId)!.status).toBe('paused')
      expect(effectsOf(d, run.runId, 'run.resume').map((effect) => effect.status)).toEqual(['pending'])
      expect(runsOf(d, thread.id)).toHaveLength(1)
    })

    it('a row that arrives while paused wakes nothing, and the continue turn carries it once', async () => {
      const pi = scripted([{ fail: () => limit() }])
      const d = boot(newHome(), [pi])
      const { thread, run } = await paused(d, pi)
      const reconciler = new Reconciler({ store: d.engine.store, outbox: d.engine.outbox, tools: new ToolInvocations(d.engine.store), now: () => new Date().toISOString(), capabilitiesFor: () => PI_TEST_CAPABILITIES })
      d.engine.inbox.append({ starter: 'local', inboxId: `inbox:notice:${thread.id}:1:0`, threadId: thread.id, kind: 'reconcile_notice', payload: { text: NOTICE } })

      expect(reconciler.runOnce().wakes.wakes).toEqual([])
      expect(d.engine.inbox.listForThread(thread.id)[0]).toMatchObject({ status: 'pending' })

      await d.orch.resumePausedRun(run.runId)
      await waitFor(() => runsOf(d, thread.id).length === 2 && settled(d, thread.id), 'the continuation to finish')

      expect(pi.turns).toHaveLength(2)
      expect(pi.turns[1].prompt).toContain(CONTINUE_TEXT)
      expect(pi.turns[1].prompt.split(NOTICE_MARK).length - 1).toBe(1)
      expect(d.engine.inbox.listForThread(thread.id)[0]).toMatchObject({ status: 'acknowledged' })
      expect(reconciler.runOnce().wakes.wakes).toEqual([])
      expect(d.engine.inbox.listDeliveredByQueue()).toEqual([])
    })

    it('a steer the live turn never read waits behind the continue turn instead of starting beside the pause', async () => {
      const gate = deferred()
      const pi = scripted([{ gate: gate.promise, fail: () => limit() }])
      const d = boot(newHome(), [pi], { runs: { resumeAfterUsageLimit: false } })
      const thread = d.store.createThread('Steered')
      d.orch.setThreadModelOverride(thread.id, PI)
      const first = await d.orch.send('Do the work', false, { starter: 'local', threadId: thread.id, clientRequestId: 'first', awaitMode: 'ack' })
      await waitFor(() => pi.turns.length === 1, 'the first turn')
      // The live turn takes the steer into its pending text; the limit ends the turn before it is read.
      expect(d.orch.steerThread(thread.id, 'also check the logs', undefined, undefined, undefined, { starter: 'local' })).toBe(true)
      gate.release()
      await waitFor(() => d.engine.getRun(first.runId!)!.status === 'paused', 'the pause')
      await new Promise((resolve) => setTimeout(resolve, 300))

      // Held like any queued message: not started, and the pause is intact.
      expect(pi.turns).toHaveLength(1)
      expect(d.engine.getRun(first.runId!)!.status).toBe('paused')
      expect(queueOf(d, thread.id).map((item) => item.content)).toEqual(['also check the logs'])

      await d.orch.resumePausedRun(first.runId!)
      await waitFor(() => pi.turns.length === 3 && settled(d, thread.id), 'the continue turn and the steer')
      expect(pi.turns.map((turn) => turn.prompt)).toEqual(['Do the work', CONTINUE_TEXT, 'also check the logs'])
    })
  })

  describe('a crash at each step of the resume', () => {
    /** Throws once at `point`: the effect that was running ends as a crash leaves it, and runs again. */
    const crashOnce = (point: string) => {
      const state = { fired: false }
      const fault = (name: string): void => {
        if (name !== point || state.fired) return
        state.fired = true
        throw new Error(`crash at ${name}`)
      }
      return { state, fault }
    }
    /** A paused run with a notice row waiting for it, whose limit resets in a moment. */
    const pausedWithRow = async (home: string, pi: ScriptedAdapter, fault: (point: string) => void) => {
      const d = boot(home, [pi], { pid: 1, fault })
      const out = await paused(d, pi)
      d.engine.inbox.append({ starter: 'local', inboxId: rowId(out.thread.id), threadId: out.thread.id, kind: 'reconcile_notice', payload: { text: NOTICE } })
      return { d, ...out }
    }

    /** One continuation, the notice delivered once and acknowledged, nothing queued, no row owned by a missing item. */
    const expectOneContinuation = (d: Phase6Daemon, pi: ScriptedAdapter, threadId: string) => {
      expect(runsOf(d, threadId)).toHaveLength(2)
      expect(runsOf(d, threadId)[1]).toMatchObject({ status: 'completed', source: 'resume' })
      expect(pi.turns).toHaveLength(2)
      expect(pi.turns[1].prompt.split(NOTICE_MARK).length - 1).toBe(1)
      expect(d.engine.inbox.listForThread(threadId)[0]).toMatchObject({ status: 'acknowledged' })
      expect(queueOf(d, threadId)).toEqual([])
      expect(d.engine.inbox.listDeliveredByQueue()).toEqual([])
      expect(systemLines(d, threadId).filter((text) => text.startsWith('Continuing run'))).toHaveLength(1)
    }

    it.each(['resume.afterPrepare', 'resume.afterItem', 'resume.afterRows'])('%s: a restart, with no client retry', async (point) => {
      const home = newHome()
      const pi = scripted([{ fail: () => limit() }])
      const { state, fault } = crashOnce(point)
      const { d: first, thread, run } = await pausedWithRow(home, pi, fault)
      reachReset(first, run.runId)
      await waitFor(() => state.fired, 'the crash')
      // The effect may already run again here, up to the continue turn's setup: the queue then has the item.
      await first.crash()

      const second = restart(home, [pi])
      await waitFor(() => runsOf(second, thread.id).length === 2 && settled(second, thread.id), 'the continuation to finish')
      expectOneContinuation(second, pi, thread.id)
    })

    // After the drain claimed the item, before its turn consumed it: the run is still paused, or the continuation is queued.
    it.each([
      { step: 'before the continuation is admitted', at: 'admitResumeItem', status: 'paused', notice: 'acknowledged' },
      // The notice went with the dead start: it is pending again, for a turn of its own (rule 4).
      { step: 'as its turn takes the message', at: 'acceptTurnUserInput', status: 'interrupted', notice: 'pending' }
    ])('killed with the item claimed, $step: the restart continues once', async ({ at, status, notice }) => {
      const home = newHome()
      const pi = scripted([{ fail: () => limit() }])
      const { d: first, thread, run } = await pausedWithRow(home, pi, () => undefined)
      await kill(home, first, at, () => reachReset(first, run.runId))

      const second = restart(home, [pi])
      expect(second.engine.getRun(run.runId)!.status).toBe(status)
      // Nobody is shown this message, so it never waits for a person's Resend.
      expect(queueOf(second, thread.id).map((item) => item.state)).toEqual(['pending'])
      await waitFor(() => runsOf(second, thread.id).length === 2 && settled(second, thread.id), 'the continuation to finish')
      expect(runsOf(second, thread.id)[1]).toMatchObject({ status: 'completed', source: 'resume' })
      expect(pi.turns).toHaveLength(2)
      expect(pi.turns[1].prompt).toContain(CONTINUE_TEXT)
      expect(queueOf(second, thread.id)).toEqual([])
      expect(second.engine.inbox.listForThread(thread.id)[0]).toMatchObject({ status: notice })
    })

    it('a continue turn whose setup stopped Mousse three times is not started again: the thread is free and offers Continue', async () => {
      const home = newHome()
      const pi = scripted([{ fail: () => limit() }])
      const first = boot(home, [pi], { pid: 1 })
      const { thread, run } = await paused(first, pi)
      await kill(home, first, 'waitForThreadFolders', () => reachReset(first, run.runId))
      for (const pid of [2, 3]) {
        const again = boot(home, [pi], { pid, orchestratorBoot: true })
        await kill(home, again, 'waitForThreadFolders', () => again.orch.scheduleStartupQueueRecovery())
      }

      const last = restart(home, [pi])
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(pi.turns).toHaveLength(1)
      expect(queueOf(last, thread.id)).toEqual([])
      const cutOff = runsOf(last, thread.id)[1]!
      expect(cutOff).toMatchObject({ source: 'resume', status: 'interrupted' })
      expect(last.orch.getTurnState(thread.id)).toMatchObject({ phase: 'stopped', turnId: cutOff.runId })
      await last.orch.send({ content: 'Continue where you left off.', continuationOfRunId: cutOff.runId }, false, { starter: 'local', threadId: thread.id, clientRequestId: 'continue', source: 'gui' })
      await waitFor(() => settled(last, thread.id), 'the thread to go on')
      expect(pi.turns).toHaveLength(2)
    })

    // Earlier versions left a claimed continue message waiting for a Resend nobody was shown.
    it.each([
      { left: 'on the day of the reset', source: 'resume', days: 0, runs: 2, status: 'interrupted' },
      { left: 'days ago', source: 'resume', days: 3, runs: 1, status: 'paused' },
      { left: 'days ago, by a Resume now', source: 'resume_now', days: 3, runs: 1, status: 'paused' },
      { left: 'by a pause cancelled since', source: 'resume', days: 0, runs: 1, status: 'cancelled' }
    ])('a continue message an earlier version left stuck $left', async ({ source, days, runs, status }) => {
      const home = newHome()
      const pi = scripted([{ fail: () => limit() }])
      const first = boot(home, [pi], { pid: 1 })
      const { thread, run } = await paused(first, pi)
      await kill(home, first, 'admitResumeItem', () => { if (source === 'resume') reachReset(first, run.runId); else void first.orch.resumePausedRun(run.runId) })
      const old = boot(home, [pi], { pid: 2 })
      await waitFor(() => effectsOf(old, run.runId, 'run.resume').every((effect) => effect.status !== 'running' && effect.status !== 'pending'), 'the timer to be done with it')
      if (status === 'cancelled') await old.orch.cancelPausedRun(run.runId)
      old.engine.store.db.statement("UPDATE queue_messages SET state = 'uncertain'").run()
      await old.crash()

      if (days) vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + days * 24 * 3_600_000 })
      const updated = restart(home, [pi])
      await waitFor(() => queueOf(updated, thread.id).length === 0 && !updated.engine.getActiveRun(thread.id), 'the message to go')
      expect(runsOf(updated, thread.id)).toHaveLength(runs)
      expect(pi.turns).toHaveLength(runs)
      expect(updated.engine.getRun(run.runId)!.status).toBe(status)
      if (status !== 'paused') return
      await updated.orch.resumePausedRun(run.runId)
      await waitFor(() => runsOf(updated, thread.id).length === 2 && settled(updated, thread.id), 'Resume now to continue it')
    })

    it('a crash between the continuation\'s admission and its turn.start: the queue re-drains the item, one run', async () => {
      const pi = scripted([{ fail: () => limit() }])
      const d = boot(newHome(), [pi], { runs: { resumeAfterUsageLimit: false } })
      const { thread, run } = await paused(d, pi)
      const enqueue = d.engine.outbox.enqueue.bind(d.engine.outbox)
      const failed = vi.fn()
      vi.spyOn(d.engine.outbox, 'enqueue').mockImplementation((effect) => {
        if (effect.kind === 'turn.start' && !failed.mock.calls.length) {
          failed()
          throw new Error('crash before the turn.start was recorded')
        }
        return enqueue(effect)
      })

      await d.orch.resumePausedRun(run.runId)
      await waitFor(() => failed.mock.calls.length === 1 && queueOf(d, thread.id)[0]?.state === 'pending', 'the continuation to return to the queue')
      expect(d.engine.getRun(run.runId)!.status).toBe('interrupted')
      const continuation = runsOf(d, thread.id)[1]
      expect(continuation).toMatchObject({ status: 'queued', source: 'resume_now' })
      expect(effectsOf(d, continuation.runId, 'turn.start')).toEqual([])
      expect(pi.turns).toHaveLength(1)

      // The queue's own recovery: the item is still on the disk queue and its dispatch replays the same run.
      d.orch.recoverAndDrainPendingQueues()
      await waitFor(() => runsOf(d, thread.id)[1].status === 'completed', 'the continuation')
      expect(runsOf(d, thread.id)).toHaveLength(2)
      expect(runsOf(d, thread.id)[1].runId).toBe(continuation.runId)
      expect(pi.turns.map((turn) => turn.prompt)).toEqual(['Do the work', CONTINUE_TEXT])
      expect(queueOf(d, thread.id)).toEqual([])
    })
  })

  describe('superseded between the first step and the item', () => {
    it.each(['cancel', 'user_message'] as const)('%s lands between the first step and the item: the item is retired without reaching the provider and no row stays owned', async (endedBy) => {
      const pi = scripted([{ fail: () => limit() }])
      let target: { d: Phase6Daemon; runId: string } | undefined
      let landed = false
      const d = boot(newHome(), [pi], {
        fault: (point) => {
          // The pause ends in the same instant the effect's first step finishes: the item is written for a pause that is over.
          if (point !== 'resume.afterPrepare' || landed || !target) return
          landed = true
          target.d.engine.endPause(target.runId, endedBy)
        }
      })
      const { thread, run } = await paused(d, pi)
      target = { d, runId: run.runId }
      d.engine.inbox.append({ starter: 'local', inboxId: `inbox:notice:${thread.id}:1:0`, threadId: thread.id, kind: 'reconcile_notice', payload: { text: NOTICE } })
      reachReset(d, run.runId)

      await waitFor(() => landed && queueOf(d, thread.id).length === 0 && effectsOf(d, run.runId, 'run.resume').every((effect) => effect.status === 'succeeded'), 'the item to be retired')

      expect(d.engine.getRun(run.runId)).toMatchObject({ status: 'cancelled', outcome: { pause: { endedBy } } })
      expect(runsOf(d, thread.id)).toHaveLength(1)
      expect(pi.turns).toHaveLength(1)
      expect(d.engine.inbox.listDeliveredByQueue()).toEqual([])
      expect(d.engine.inbox.listForThread(thread.id)[0]).toMatchObject({ status: 'pending' })
    })
  })

  describe('the continuation', () => {
    it('keeps the chat mode of the run it continues, and runs in its thread\'s permission mode', async () => {
      const pi = scripted([{ fail: () => limit() }])
      const d = boot(newHome(), [pi], { runs: { resumeAfterUsageLimit: false } })
      const thread = d.store.createThread('Planning')
      d.orch.setThreadModelOverride(thread.id, PI)
      d.store.updateThreadMeta(thread.id, { permissionMode: 'ask' })
      const first = await d.orch.send({ content: 'Build it', mode: 'build' }, false, { starter: 'local', threadId: thread.id, clientRequestId: 'build-1' })
      const pausedRun = d.engine.getRun(first.runId!)!
      expect(pausedRun.status).toBe('paused')
      await d.orch.resumePausedRun(pausedRun.runId)
      await waitFor(() => runsOf(d, thread.id).length === 2 && settled(d, thread.id), 'the continuation to finish')

      const continued = runsOf(d, thread.id)[1]
      const [start] = effectsOf(d, continued.runId, 'turn.start')
      expect(start.payload).toMatchObject({ input: { mode: 'build' } })
      expect(start.payload).not.toHaveProperty('permissionMode')
      expect(d.orch.runPermissionMode(continued.runId)).toBe('ask')
    })
  })

  describe('stale items, unreadable pauses and the race with settling', () => {
    it('a continue item already on disk is not run more than a day after the reset: startup recovery retires it, Resume now still continues', async () => {
      const home = newHome()
      const pi = scripted([{ fail: () => limit() }])
      // The timer's executor writes the item (with its rows, in one transaction), and the daemon dies before it drains.
      const first = boot(home, [pi], { pid: 1 })
      vi.spyOn(first.orch as any, 'scheduleQueueDrain').mockImplementation(() => undefined)
      const { thread, run } = await paused(first, pi)
      first.engine.inbox.append({ starter: 'local', inboxId: rowId(thread.id), threadId: thread.id, kind: 'reconcile_notice', payload: { text: NOTICE } })
      reachReset(first, run.runId)
      await waitFor(() => queueOf(first, thread.id).length === 1, 'the item to be on disk')
      await first.crash()

      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 24 * 3_600_000 })
      const second = boot(home, [pi], { pid: 2 })
      second.orch.recoverAndDrainPendingQueues()
      await waitFor(() => second.engine.getRun(run.runId)!.outcome!.pause!.stale === true && queueOf(second, thread.id).length === 0, 'the item to be retired')

      expect(second.engine.getRun(run.runId)).toMatchObject({ status: 'paused', outcome: { pause: { autoResume: false, stale: true } } })
      expect(runsOf(second, thread.id)).toHaveLength(1)
      expect(pi.turns).toHaveLength(1)
      expect(second.orch.getTurnState(thread.id)).toMatchObject({ phase: 'paused', pause: { autoResume: false } })
      expect(systemLines(second, thread.id).filter((text) => text.startsWith('The usage limit reset while Mousse was off'))).toHaveLength(1)
      // The row the item owned is given back, and nothing is left owned by a missing item.
      expect(second.engine.inbox.listDeliveredByQueue()).toEqual([])
      expect(second.engine.inbox.listForThread(thread.id)[0]).toMatchObject({ status: 'pending' })

      await second.orch.resumePausedRun(run.runId)
      await waitFor(() => runsOf(second, thread.id).length === 2 && settled(second, thread.id), 'the continuation to finish')
      expect(runsOf(second, thread.id)[1]).toMatchObject({ source: 'resume_now', status: 'completed' })
    })

    it('a pause that cannot be read holds the queue instead of letting it drain', async () => {
      const pi = scripted([{ fail: () => limit() }])
      const d = boot(newHome(), [pi], { runs: { resumeAfterUsageLimit: false } })
      const { thread, run } = await paused(d, pi)
      d.orch.enqueueForThread(thread.id, 'queued before', { starter: 'local', source: 'gui' })
      const read = vi.spyOn(d.engine.store, 'getPausedRun').mockImplementation(() => { throw new Error('the run database could not be read') })

      expect((d.orch as any).pausedHoldsQueue(thread.id, [])).toBe(true)
      ;(d.orch as any).scheduleQueueDrain(d.orch.getOrCreateSession(thread.id))
      await new Promise((resolve) => setTimeout(resolve, 200))
      read.mockRestore()

      expect(pi.turns).toHaveLength(1)
      expect(queueOf(d, thread.id).filter((item) => item.state === 'pending')).toHaveLength(1)
      expect(d.engine.getRun(run.runId)!.status).toBe('paused')
    })

    it('a limit that ends the turn while the paused turn is still settling is continued without any other trigger', async () => {
      const pi = scripted([{ fail: () => limit() }])
      const d = boot(newHome(), [pi], { runs: { resumeAfterUsageLimit: false } })
      const thread = d.store.createThread('Settling')
      d.orch.setThreadModelOverride(thread.id, PI)
      // Resume now lands in the window between the pause and the end of the turn's settlement: the turn still holds the thread.
      let pressed = false
      d.orch.on('turn-state', (state) => {
        if (state.phase !== 'paused' || pressed) return
        pressed = true
        const effect = d.engine.requestResume(state.pause!.runId, true)
        void (d.orch as any).executeResumeEffect(effect)
      })

      const first = await d.orch.send('Do the work', false, { starter: 'local', threadId: thread.id, clientRequestId: 'first' })
      expect(pressed).toBe(true)
      await waitFor(() => runsOf(d, thread.id).length === 2 && settled(d, thread.id), 'the continuation to finish')

      expect(d.engine.getRun(first.runId!)!.status).toBe('interrupted')
      expect(pi.turns.map((turn) => turn.prompt)).toEqual(['Do the work', CONTINUE_TEXT])
    })
  })
})
