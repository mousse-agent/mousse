/**
 * A restart carries on the work it cut off (SPEC §12.9, #970).
 *
 * Inputs (test-the-claim §4), one row per value that changes the outcome:
 * - why the daemon went down: an update, a requested restart, a crash (no shutdown at all), a person quitting Mousse;
 * - the setting `runs.resumeAfterRestart`: on, off;
 * - the cut-off run: an ordinary turn; uncertain (a crash with a non-idempotent tool in flight); a Stop asked for before
 *   the daemon went down; waiting on a person's approval; an automatic continuation itself (cut off by a crash, by an
 *   update, at the cap of continuations in a row);
 * - other actors: a subagent whose parent waits on it; another agent waiting on the cut-off run; the provider's
 *   background work after the thread's turn ended; another process holding the thread when the continuation starts; a
 *   later restart before the continuation ran, and a quit then.
 * Rules: a continuation exists only when the row says so, at most one per cut-off run across any number of boots, and a
 * waiting parent hears one result, from the continuation.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { TurnInput } from '../../src/mms/harness/adapter'
import { releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../../src/mms/queue/ThreadExecutionLease'
import { waitOnRun } from '../../src/mms/run/runWait'
import type { DaemonEndCause, RunRecord } from '../../src/mms/run/types'
import { delegationFixture, type DelegationFixture } from './delegationFixture'
import { PI, phase6Daemon, piAdapter, waitFor, type Phase6Daemon } from './phase6Fixture'

/** The most automatic continuations in a row (SPEC §12.9). */
const RESTART_CONTINUATION_CAP = 3

describe('a restart carries on the work it cut off (SPEC §12.9)', () => {
  describe('what boot decides (run database)', () => {
    let f: DelegationFixture | undefined
    let pid = 1
    afterEach(() => {
      f?.dispose()
      f = undefined
    })

    const boot = (continueWork = true) => {
      f = delegationFixture({ ...(f ? { profileHome: f.profileHome } : {}), pid: pid++ })
      return f.engine.reconcileOnBoot({ continueWork })
    }
    /** Ends the current daemon as `cause` says (a crash leaves its epoch open) and boots the next one. */
    const restart = (cause: DaemonEndCause | 'none', continueWork = true) => {
      if (cause !== 'crash' && cause !== 'none') {
        f!.engine.noteEnding(cause)
        f!.engine.shutdown()
      }
      f!.dispose(true)
      return boot(continueWork)
    }
    const runsOf = (threadId: string) => f!.engine.listRuns(threadId).sort((a, b) => a.ordinal - b.ordinal)
    const continuationOf = (run: RunRecord) => runsOf(run.threadId).filter((other) => other.source === 'restart' && other.outcome?.continuationOf === run.runId)
    const startOf = (run: RunRecord) => f!.outbox.listForRun(run.runId).filter((effect) => effect.kind === 'turn.start').at(-1)

    it.each([
      { cause: 'update', setting: true, continues: true, says: 'Mousse restarted for an update' },
      { cause: 'requested', setting: true, continues: true, says: 'Mousse restarted while you were working' },
      { cause: 'crash', setting: true, continues: true, says: 'Mousse restarted after a crash' },
      { cause: 'quit', setting: true, continues: false },
      { cause: 'update', setting: false, continues: false }
    ] as const)('a turn cut off by $cause, setting $setting: continued $continues', async ({ cause, setting, continues, ...row }) => {
      boot()
      const cut = await f!.runningRun('t')
      const report = restart(cause, setting)
      expect(f!.engine.getRun(cut.runId)).toMatchObject({ status: 'interrupted', outcome: { interruptedBy: 'daemon_restart', restartCause: cause } })
      const continuation = continuationOf(cut)
      expect(continuation).toHaveLength(continues ? 1 : 0)
      expect(report.notContinued).toEqual(continues ? [] : ['t'])
      if (!continues) return
      expect(continuation[0]).toMatchObject({ status: 'queued', ordinal: 2 })
      expect(startOf(continuation[0])).toMatchObject({ status: 'pending', payload: { source: 'restart', displayUserMessage: false } })
      expect(JSON.stringify(startOf(continuation[0])!.payload)).toContain('says' in row ? row.says : '')
      // The restart note the continuation carries says why.
      expect(f!.engine.takeRestartNote('t', continuation[0].runId)).toMatchObject({ runIds: [cut.runId], cause })
    })

    it('a crash with a non-idempotent tool in flight leaves the run uncertain, never continued', async () => {
      boot()
      const cut = await f!.runningRun('t')
      f!.tools.start({ invocationId: 'call-1', runId: cut.runId, attemptId: cut.activeAttemptId!, tool: 'bash', argsDigest: 'd', now: f!.now() })
      restart('crash')
      expect(f!.engine.getRun(cut.runId)!.status).toBe('uncertain')
      expect(runsOf('t')).toHaveLength(1)
    })

    it('a Stop asked for before the daemon went down wins: the run is not continued', async () => {
      boot()
      const cut = await f!.runningRun('t')
      await f!.engine.dispatch({ kind: 'stop', threadId: 't', runId: cut.runId, clientRequestId: 'stop-1' })
      restart('update')
      expect(f!.engine.getRun(cut.runId)!.status).toBe('interrupted')
      expect(continuationOf(cut)).toEqual([])
    })

    it('a run waiting on a person\'s approval is not continued: the answer continues it', async () => {
      boot()
      const cut = await f!.runningRun('t')
      f!.engine.approvals.create({
        requestId: 'r-1', threadId: 't', runId: cut.runId, instanceId: 'claude', provider: 'claude', action: 'command',
        permissionKey: 'claude:command', fingerprint: 'fp-1',
        questions: [{ id: 'permission', prompt: 'Run it?', options: [{ id: 'allow', label: 'Allow once', decision: 'allow', scope: 'once' }, { id: 'reject', label: 'Reject', decision: 'reject' }] }]
      })
      restart('update')
      expect(continuationOf(cut)).toEqual([])
      expect(f!.engine.approvals.get('r-1')!.status).toBe('pending')
    })

    // A continuation cut off again: by a crash it may be what crashed, so the thread shows Continue; by an update it goes
    // on, up to the cap of automatic continuations in a row.
    it('an automatic continuation cut off by a crash is not continued again', async () => {
      boot()
      const cut = await f!.runningRun('t')
      restart('update')
      const [first] = continuationOf(cut)
      f!.engine.markStarting(first.runId)
      f!.engine.markRunning(first.runId)
      restart('crash')
      expect(f!.engine.getRun(first.runId)!.status).toBe('interrupted')
      expect(continuationOf(f!.engine.getRun(first.runId)!)).toEqual([])
    })

    it(`updates in a row continue a continuation, ${RESTART_CONTINUATION_CAP} times at most`, async () => {
      boot()
      let cut = await f!.runningRun('t')
      for (let made = 0; made < RESTART_CONTINUATION_CAP; made += 1) {
        restart('update')
        const [next] = continuationOf(f!.engine.getRun(cut.runId)!)
        expect(next, `continuation ${made + 1}`).toBeDefined()
        f!.engine.markStarting(next.runId)
        cut = f!.engine.markRunning(next.runId)
      }
      const report = restart('update')
      expect(continuationOf(f!.engine.getRun(cut.runId)!)).toEqual([])
      expect(report.notContinued).toEqual(['t'])
      expect(runsOf('t')).toHaveLength(RESTART_CONTINUATION_CAP + 1)
    })

    it('a later restart before the continuation ran starts that same continuation, never a second', async () => {
      boot()
      const cut = await f!.runningRun('t')
      restart('update')
      const [continuation] = continuationOf(cut)
      // The daemon dies again before its worker claimed the continuation, and once more after a clean stop.
      restart('crash')
      restart('requested')
      expect(runsOf('t').map((run) => [run.runId, run.status])).toEqual([[cut.runId, 'interrupted'], [continuation.runId, 'queued']])
      // Reconciler rule 5 starts the stranded continuation again, from the send its effect stored.
      f!.reconciler.runOnce()
      expect(startOf(continuation)).toMatchObject({ status: 'pending', payload: { source: 'restart' } })
      expect(runsOf('t')).toHaveLength(2)
    })

    it('a quit before a continuation started ends it; a person\'s message that had not started is still sent', async () => {
      boot()
      const cut = await f!.runningRun('t')
      restart('update')
      const [continuation] = continuationOf(cut)
      // A person's send whose turn the worker had not claimed yet when the person quit.
      const sent = await f!.engine.dispatch({ kind: 'send', starter: 'local', threadId: 'u', clientRequestId: 'send-u', source: 'gui' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      f!.outbox.enqueue({ threadId: 'u', runId: sent.runId, kind: 'turn.start', payload: { runId: sent.runId, threadId: 'u', input: 'hello' } })
      const report = restart('quit')
      // Cut off like the turn it carried on: the thread offers Continue.
      expect(f!.engine.getRun(continuation.runId)).toMatchObject({ status: 'interrupted', outcome: { interruptedBy: 'daemon_restart', restartCause: 'quit' } })
      expect(report.notContinued).toEqual(['t'])
      expect(f!.engine.pendingRestartTranscripts().map((run) => run.runId)).toContain(continuation.runId)
      // The person's message is theirs, not automatic work: rule 5 sends it, and only it.
      expect(report.strandedQueued).toEqual([sent.runId])
      expect(f!.reconciler.runOnce().queuedStarts).toEqual([sent.runId])
    })

    it('a wait on the cut-off run follows it into its continuation, and answers when the continuation ends', async () => {
      boot()
      const cut = await f!.runningRun('t')
      restart('update')
      const [continuation] = continuationOf(cut)
      const deps = { engine: f!.engine, waitingOnPerson: () => 0, queued: () => 0, pollMs: 10 }
      const meanwhile = await waitOnRun(deps, { threadId: 't', runId: cut.runId, timeoutMs: 30, resultMaxChars: 1000 })
      expect(meanwhile).toMatchObject({ status: 'timeout', run: { runId: continuation.runId }, continuedFrom: cut.runId })
      f!.finish(continuation.runId, 'the work, done')
      const done = await waitOnRun(deps, { threadId: 't', runId: cut.runId, timeoutMs: 30, resultMaxChars: 1000 })
      expect(done).toMatchObject({ status: 'finished', run: { runId: continuation.runId, status: 'completed' }, continuedFrom: cut.runId })
    })

    it('a subagent cut off is continued, and its parent hears one result, from the continuation', async () => {
      boot()
      const parent = await f!.runningRun('parent')
      const child = await f!.delegate(parent.runId, 'call-1')
      f!.engine.markStarting(child.childRunId)
      f!.engine.markRunning(child.childRunId)
      f!.engine.markTerminal(parent.runId, 'completed')
      restart('update')
      // The task waits for the continuation: no failure reaches the parent.
      expect(f!.engine.delegations.get(child.delegationId)!.status).toBe('running')
      expect(f!.engine.inbox.listForThread('parent')).toEqual([])
      const [continuation] = continuationOf(f!.engine.getRun(child.childRunId)!)
      f!.finish(continuation.runId, 'the real result')
      expect(f!.engine.delegations.get(child.delegationId)).toMatchObject({ status: 'result_available', result: { runStatus: 'completed', text: 'the real result' } })
      expect(f!.engine.inbox.listForThread('parent').filter((row) => row.kind === 'child_result')).toHaveLength(1)
    })

    it('a subagent cut off by a quit publishes that it was interrupted, as before', async () => {
      boot()
      const parent = await f!.runningRun('parent')
      const child = await f!.delegate(parent.runId, 'call-1')
      f!.engine.markStarting(child.childRunId)
      f!.engine.markRunning(child.childRunId)
      f!.engine.markTerminal(parent.runId, 'completed')
      restart('quit')
      expect(f!.engine.delegations.get(child.delegationId)).toMatchObject({ status: 'failed', result: { runStatus: 'interrupted' } })
    })

    it('the provider\'s background work a restart cut off wakes its thread once, and its note names the tasks', async () => {
      boot()
      const done = await f!.runningRun('bg')
      f!.engine.markTerminal(done.runId, 'completed')
      f!.engine.backgroundWork.record('bg', [{ id: 'task-1', kind: 'shell', description: 'Run the tests', command: 'npm test' }])
      restart('update')
      const woken = runsOf('bg').filter((run) => run.source === 'restart')
      expect(woken).toHaveLength(1)
      expect(woken[0].outcome?.continuationOf).toBeUndefined()
      expect(f!.engine.takeRestartNote('bg', woken[0].runId)).toMatchObject({ runIds: [], backgroundTasks: [{ id: 'task-1', command: 'npm test' }] })
      // The record went with the boot that read it: the next restart wakes nothing more.
      f!.engine.markTerminal(woken[0].runId, 'cancelled')
      restart('update')
      expect(runsOf('bg').filter((run) => run.source === 'restart')).toHaveLength(1)
    })

    it.each([
      ['a message that joined its last reply does not', true, 1],
      ['a person\'s Stop does', false, 0]
    ])('keeps that background work from waking its thread: %s', async (_what, joined, woken) => {
      boot()
      const done = await f!.runningRun('bg')
      f!.engine.markTerminal(done.runId, 'completed')
      const later = f!.store.createRun({ starter: 'local', threadId: 'bg', source: 'mcp', clientRequestId: 'later' })
      f!.engine.markTerminal(later.runId, 'cancelled', { interruptedBy: 'user', ...(joined ? { joinedRunId: done.runId } : {}) })
      f!.engine.backgroundWork.record('bg', [{ id: 'task-1', kind: 'shell', description: 'Run the tests', command: 'npm test' }])
      restart('update')
      expect(runsOf('bg').filter((run) => run.source === 'restart')).toHaveLength(woken)
    })
  })

  describe('end to end (orchestrator, effect worker, scripted provider)', () => {
    let home: string | undefined
    let previousHome: string | undefined
    const daemons: Phase6Daemon[] = []
    afterEach(async () => {
      for (const daemon of daemons.splice(0).reverse()) await daemon.stop().catch(() => undefined)
      if (previousHome === undefined) delete process.env.MOUSSE_HOME
      else process.env.MOUSSE_HOME = previousHome
      if (home) rmSync(home, { recursive: true, force: true })
      home = undefined
    })
    const setupHome = () => {
      home = mkdtempSync(join(tmpdir(), 'mousse-resume-'))
      previousHome = process.env.MOUSSE_HOME
      process.env.MOUSSE_HOME = home
      return home
    }
    /** A provider whose `work` turn runs until the daemon stops it; every other turn answers at once. */
    const provider = (seen: string[]) => piAdapter(async (input: TurnInput) => {
      seen.push(input.prompt)
      if (input.prompt !== 'work') return `done: ${input.prompt.slice(-40)}`
      await new Promise<void>((resolve) => input.signal.addEventListener('abort', () => resolve(), { once: true }))
      return 'cut'
    })
    const settled = (d: Phase6Daemon, threadId: string) => d.engine.listRuns(threadId).every((run) => !['queued', 'starting', 'running', 'finalizing'].includes(run.status))
    const sources = (d: Phase6Daemon, threadId: string) => d.engine.listRuns(threadId).sort((a, b) => a.ordinal - b.ordinal).map((run) => [run.source, run.status])
    const systemLines = (d: Phase6Daemon, threadId: string) => d.orch.getMessages(threadId).filter((message) => message.role === 'system').map((message) => message.content)

    /** Daemon 1 works on a turn until it goes down for `cause`, then daemon 2 boots as a profile does. */
    const cutMidTurn = async (cause: DaemonEndCause, runs: { resumeAfterRestart?: boolean } = {}) => {
      const dir = setupHome()
      const firstSeen: string[] = []
      const first = phase6Daemon(dir, [provider(firstSeen)], { pid: 1, orchestratorBoot: true })
      const thread = first.store.createThread('Long work')
      first.orch.setThreadModelOverride(thread.id, PI)
      const sent = first.orch.send('work', false, { threadId: thread.id, source: 'gui' }).catch(() => undefined)
      await waitFor(() => firstSeen.includes('work'), 'the turn to reach its provider')
      if (cause === 'crash') await first.crash()
      else {
        first.engine.noteEnding(cause)
        await first.shutdown()
      }
      await sent
      const seen: string[] = []
      const second = phase6Daemon(dir, [provider(seen)], { pid: 2, orchestratorBoot: true, runs })
      daemons.push(second)
      return { dir, threadId: thread.id, second, seen }
    }

    it('an update mid-turn: the turn carries on by itself, told why, and the thread says so', async () => {
      const { dir, threadId, second, seen } = await cutMidTurn('update')
      await waitFor(() => settled(second, threadId), 'the thread to settle')
      const runs = second.engine.listRuns(threadId).sort((a, b) => a.ordinal - b.ordinal)
      expect(runs.map((run) => [run.ordinal, run.source, run.status, run.outcome?.continuationOf ?? null])).toEqual([
        [1, 'gui', 'interrupted', null],
        [2, 'restart', 'completed', runs[0].runId]
      ])
      // The agent is told: the restart note (what was cut off) and that it restarted for an update.
      expect(seen).toHaveLength(1)
      expect(seen[0]).toContain('The Mousse daemon restarted during the previous turn. Interrupted: 1 run(s). It restarted for an update.')
      expect(seen[0]).toContain('Mousse restarted for an update while you were working')
      // The person sees the cut and the continuation, once each.
      const lines = systemLines(second, threadId)
      expect(lines.filter((line) => line === 'Turn interrupted by a Mousse restart.')).toHaveLength(1)
      expect(lines).toContain('Continuing run 1 after an update.')
      expect(second.orch.getTurnState(threadId).phase).not.toBe('stopped')

      // Another restart finds nothing left to carry on.
      await second.stop()
      daemons.splice(daemons.indexOf(second), 1)
      const thirdSeen: string[] = []
      const third = phase6Daemon(dir, [provider(thirdSeen)], { pid: 3, orchestratorBoot: true })
      daemons.push(third)
      expect(third.boot.continued).toEqual([])
      expect(third.engine.listRuns(threadId)).toHaveLength(2)
    })

    it('a quit mid-turn: nothing carries on, and the thread offers Continue', async () => {
      const { threadId, second, seen } = await cutMidTurn('quit')
      await waitFor(() => settled(second, threadId), 'the thread to settle')
      expect(sources(second, threadId)).toEqual([['gui', 'interrupted']])
      expect(seen).toEqual([])
      expect(second.orch.getTurnState(threadId).phase).toBe('stopped')
    })

    it('with the setting off, a crash mid-turn waits for Continue', async () => {
      const { threadId, second, seen } = await cutMidTurn('crash', { resumeAfterRestart: false })
      await waitFor(() => settled(second, threadId), 'the thread to settle')
      expect(sources(second, threadId)).toEqual([['gui', 'interrupted']])
      expect(seen).toEqual([])
      expect(second.orch.getTurnState(threadId).phase).toBe('stopped')
    })

    it('a crash mid-turn: the turn carries on, and the thread says it was a crash', async () => {
      const { threadId, second, seen } = await cutMidTurn('crash')
      await waitFor(() => settled(second, threadId), 'the thread to settle')
      expect(sources(second, threadId)).toEqual([['gui', 'interrupted'], ['restart', 'completed']])
      expect(seen).toHaveLength(1)
      expect(seen[0]).toContain('Mousse restarted after a crash while you were working')
      expect(systemLines(second, threadId)).toContain('Continuing run 1 after a crash.')
    })

    it('a continuation that waits for other work to let go of the thread runs once it does, and the thread goes on after it', async () => {
      const dir = setupHome()
      const firstSeen: string[] = []
      const first = phase6Daemon(dir, [provider(firstSeen)], { pid: 1, orchestratorBoot: true })
      const thread = first.store.createThread('Held by other work')
      first.orch.setThreadModelOverride(thread.id, PI)
      const sent = first.orch.send('work', false, { threadId: thread.id, source: 'gui' }).catch(() => undefined)
      await waitFor(() => firstSeen.includes('work'), 'the turn to reach its provider')
      first.engine.noteEnding('update')
      await first.shutdown()
      await sent
      // Something (an undo, a cleanup) holds the thread as the service comes back.
      const lease = tryAcquireExecutionLease(first.store.getThreadDir(thread.id), { source: 'undo' })!
      const seen: string[] = []
      const second = phase6Daemon(dir, [provider(seen)], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      // The continuation cannot take the thread: it waits in the thread's queue.
      await waitFor(() => second.engine.queue.list(thread.id).length > 0, 'the continuation to wait for the thread')
      expect(seen).toEqual([])
      releaseExecutionLeaseHandle(lease)
      await waitFor(() => settled(second, thread.id) && second.engine.queue.list(thread.id).length === 0, 'the continuation to run').catch(() => undefined)
      expect(sources(second, thread.id)).toEqual([['gui', 'interrupted'], ['restart', 'completed']])
      // Nothing holds the thread's queue any more.
      await second.orch.send('after', false, { threadId: thread.id, source: 'gui' })
      expect(sources(second, thread.id)).toEqual([['gui', 'interrupted'], ['restart', 'completed'], ['gui', 'completed']])
      expect(seen.map((prompt) => prompt.split('\n\n').at(-1))).toEqual([expect.stringMatching(/^Mousse restarted for an update while you were working/), 'after'])
      // The continuation's message is the agent's, from the queue too: never shown as the person's.
      expect(second.orch.getMessages(thread.id).filter((message) => message.role === 'user' && !message.hidden).map((message) => message.content)).toEqual(['after'])
    })

    it('the provider\'s background work cut off by an update: the thread is woken and told which tasks stopped', async () => {
      const dir = setupHome()
      const firstSeen: string[] = []
      const first = phase6Daemon(dir, [provider(firstSeen)], { pid: 1, orchestratorBoot: true })
      const thread = first.store.createThread('Background')
      first.orch.setThreadModelOverride(thread.id, PI)
      await first.orch.send('start the tests in the background', false, { threadId: thread.id, source: 'gui' })
      // The turn ended; the provider's own background work goes on (Claude reports it this way).
      first.orch.setProviderBackgroundWork(thread.id, true)
      first.orch.setProviderBackgroundTasks(thread.id, [{ id: 'bash-7', kind: 'shell', description: 'Run the test suite', command: 'npm test -- --run' }])
      first.engine.noteEnding('update')
      await first.shutdown()

      const seen: string[] = []
      const second = phase6Daemon(dir, [provider(seen)], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      await waitFor(() => settled(second, thread.id), 'the thread to settle')
      expect(sources(second, thread.id)).toEqual([['gui', 'completed'], ['restart', 'completed']])
      expect(seen).toHaveLength(1)
      expect(seen[0]).toContain('background command: npm test -- --run (id bash-7)')
      expect(seen[0]).toContain('Background work you started stopped with it and will not report back')
    })
  })
})
