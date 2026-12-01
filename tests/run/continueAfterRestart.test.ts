/**
 * SPEC §16.4 continue after restart: `orchestrator.send` with `continuationOfRunId` records the
 * continued run, opens the turn with a system line, replays on a repeated `continue:<runId>`
 * request, and needs `acknowledgeUncertain` for an `uncertain` run.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getExecutionLeasePath, isLeaseHeldByLivePeer } from '../../src/mms/queue/ThreadExecutionLease'
import { ThreadSession } from '../../src/mms/orchestrator/ThreadSession'
import { Reconciler } from '../../src/mms/run/Reconciler'
import type { AgentActivityItem } from '../../src/shared/agentActivity'
import type { ChatMessage } from '../../src/shared/types'
import { formatRestartNote, RESTART_INTERRUPTED_TEXT, RESTART_UNSENT_TEXT } from '../../src/mms/run/restartNote'
import { RESTART_TRANSCRIPTS_THREAD_ID, RunEngine } from '../../src/mms/run/RunEngine'
import { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
import { enqueueMessage, promoteQueuedMessageToSteer } from '../../src/mms/queue/ThreadMessageQueue'
import { CLAUDE, PI, claudeAdapter, phase6Daemon, piAdapter, waitFor, type Phase6Daemon } from './phase6Fixture'

describe('continue after restart (SPEC §16.4)', () => {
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
    home = mkdtempSync(join(tmpdir(), 'mousse-continue-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    return home
  }

  it('continues an interrupted run once; a double click replays the same run', async () => {
    const dir = setupHome()
    const pi = piAdapter((input) => `continuing: ${input.prompt}`)
    const first = phase6Daemon(dir, [pi], { pid: 1 })
    const thread = first.store.createThread('Restart')
    first.orch.setThreadModelOverride(thread.id, PI)
    // A turn is running when the daemon dies.
    const sent = await first.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'before-crash', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    first.engine.markStarting(sent.runId)
    first.engine.markRunning(sent.runId)
    await first.crash()

    const second = phase6Daemon(dir, [pi], { pid: 2 })
    daemons.push(second)
    expect(second.boot.interrupted).toEqual([sent.runId])
    const send = () => second.orch.send('Continue where you left off.', false, {
      threadId: thread.id,
      clientRequestId: `continue:${sent.runId}`,
      continuationOfRunId: sent.runId
    })
    const response = await send()
    expect(response.message).toBe('continuing: Continue where you left off.')
    const continued = second.engine.getRun(response.runId!)!
    expect(continued).toMatchObject({ ordinal: 2, status: 'completed', clientRequestId: `continue:${sent.runId}`, outcome: { continuationOf: sent.runId } })
    expect(second.orch.getMessages(thread.id).some((message) => message.role === 'system' && message.content === 'Continuing run 1 after a restart.')).toBe(true)

    const replay = await send()
    expect(replay).toMatchObject({ runId: continued.runId, replayed: true })
    expect(second.engine.listRuns(thread.id)).toHaveLength(2)
    expect(pi.turns).toHaveLength(1)
  })

  it('an uncertain run needs acknowledgeUncertain in the same send; the refusal is not stored', async () => {
    const pi = piAdapter((input) => `ok: ${input.prompt}`)
    const d = phase6Daemon(setupHome(), [pi])
    daemons.push(d)
    const thread = d.store.createThread('Uncertain')
    d.orch.setThreadModelOverride(thread.id, PI)
    const sent = await d.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'cut-off', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    d.engine.markStarting(sent.runId)
    d.engine.markRunning(sent.runId)
    d.engine.markTerminal(sent.runId, 'uncertain', { uncertainReason: 'non_idempotent_tool_in_flight' })

    const options = { threadId: thread.id, clientRequestId: `continue:${sent.runId}`, continuationOfRunId: sent.runId }
    await expect(d.orch.send('Continue where you left off.', false, options)).rejects.toMatchObject({ code: 'uncertain_not_acknowledged' })
    expect(d.engine.listRuns(thread.id)).toHaveLength(1)
    expect(d.engine.store.getReceipt(`continue:${sent.runId}`)).toBeNull()

    const acknowledged = await d.orch.send('Continue where you left off.', false, { ...options, acknowledgeUncertain: true })
    expect(d.engine.getRun(acknowledged.runId!)).toMatchObject({ status: 'completed', outcome: { continuationOf: sent.runId } })

    // Which runs a continuation may name is decided in RunEngine (runEngine.test.ts) and mapped to a code by the protocol (runProtocolValidation.test.ts).
  })

  // The line a continuation opens with names a restart only when the daemon's stop cut the continued run off. A bot's
  // work going on after a permission wall or its owner's answer, or any other continued run, had no restart.
  it.each([
    ['a permission wall', 'interrupted', { interruptedBy: 'bot_wall' }, 'Continuing run 1.'],
    ['a person\'s Stop', 'interrupted', { interruptedBy: 'user' }, 'Continuing run 1.'],
    ['a finished run', 'completed', undefined, 'Continuing run 1.'],
    ['the daemon\'s stop', 'interrupted', { interruptedBy: 'daemon_restart' }, 'Continuing run 1 after a restart.'],
    ['a restart with a tool in flight', 'uncertain', { uncertainReason: 'non_idempotent_tool_in_flight' }, 'Continuing run 1 after a restart.']
  ] as const)('a run ended by %s (%s, %o) continues with "%s"', async (_cause, status, outcome, note) => {
    const pi = piAdapter((input) => `ok: ${input.prompt}`)
    const d = phase6Daemon(setupHome(), [pi])
    daemons.push(d)
    const thread = d.store.createThread('Continued')
    d.orch.setThreadModelOverride(thread.id, PI)
    const sent = await d.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'first', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    d.engine.markStarting(sent.runId)
    d.engine.markRunning(sent.runId)
    d.engine.markTerminal(sent.runId, status, outcome && { ...outcome })

    await d.orch.send('Go on.', false, { threadId: thread.id, clientRequestId: `continue:${sent.runId}`, continuationOfRunId: sent.runId, acknowledgeUncertain: true })
    expect(d.orch.getMessages(thread.id).filter((message) => message.role === 'system' && String(message.content).startsWith('Continuing run')).map((message) => message.content))
      .toEqual([note])
  })

  it('a profile stop during a turn records a restart, not a Stop, and the next boot notes it', async () => {
    const dir = setupHome()
    let started = false
    // Runs until its signal aborts, like a provider stream cut off by the shutdown.
    const gated = piAdapter((input) => new Promise<string>((_resolve, reject) => {
      started = true
      input.signal.addEventListener('abort', () => reject(input.signal.reason as Error), { once: true })
    }))
    const first = phase6Daemon(dir, [gated], { pid: 1 })
    const thread = first.store.createThread('Shutdown')
    first.orch.setThreadModelOverride(thread.id, PI)
    const sent = await first.orch.send('Work slowly', false, { threadId: thread.id, clientRequestId: 'gated-1', awaitMode: 'ack' })
    await waitFor(() => started, 'the gated turn')
    await first.shutdown()

    const pi = piAdapter((input) => `after: ${input.prompt}`)
    const second = phase6Daemon(dir, [pi], { pid: 2 })
    daemons.push(second)
    expect(second.boot.interrupted).toEqual([])
    expect(second.engine.getRun(sent.runId!)).toMatchObject({ status: 'interrupted', outcome: { interruptedBy: 'daemon_restart' } })
    const systemOf = (d: Phase6Daemon) => d.orch.getMessages(thread.id).filter((message) => message.role === 'system').map((message) => message.content)
    expect(systemOf(first)).toContain('Turn interrupted by a Mousse restart.')
    expect(systemOf(first)).not.toContain('Turn stopped.')
    // The line says why for the transcript's mark (Interrupted), on the run's turn.
    expect(first.orch.getMessages(thread.id).find((message) => message.content === RESTART_INTERRUPTED_TEXT)).toMatchObject({ turnId: sent.runId, turnEnd: { cause: 'daemon_restart' } })
    const notes = second.engine.listEvents(thread.id).filter((event) => event.type === 'restart.note')
    expect(notes.map((event) => event.payload)).toEqual([{ epoch: 2, runIds: [sent.runId], uncertainRunIds: [], cutOffTools: [] }])
    // The next turn opens with the note, once.
    await second.orch.send('Next', false, { threadId: thread.id, clientRequestId: 'next-1' })
    expect(systemOf(second)).toContain(
      formatRestartNote({ epoch: 2, runIds: [sent.runId!], uncertainRunIds: [], cutOffTools: [] })
    )
  })

  it('a queued send whose turn.start died with the daemon runs after the restart (rule 5)', async () => {
    const dir = setupHome()
    const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
    const thread = first.store.createThread('Stranded')
    first.orch.setThreadModelOverride(thread.id, PI)
    // The worker is gone before it claims the send's turn.start; then the daemon crashes.
    await first.worker.stop()
    const sent = await first.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'stranded-1', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    const input = { content: 'Pick this up', mode: 'agent' }
    first.engine.outbox.enqueue({
      threadId: thread.id,
      runId: sent.runId,
      kind: 'turn.start',
      payload: { runId: sent.runId, threadId: thread.id, input, reuseLastUser: false, displayUserMessage: true, source: 'gui' }
    })
    await first.crash()

    const pi = piAdapter((turn) => `picked up: ${turn.prompt}`)
    const second = phase6Daemon(dir, [pi], { pid: 2 })
    daemons.push(second)
    expect(second.boot.strandedQueued).toEqual([sent.runId])
    const reconciler = new Reconciler({ store: second.engine.store, outbox: second.engine.outbox, tools: second.engine.tools })
    expect(reconciler.runOnce().queuedStarts).toEqual([sent.runId])
    await waitFor(() => second.engine.getRun(sent.runId)!.status === 'completed', 'the restarted run')
    expect(pi.turns.map((turn) => turn.prompt)).toEqual(['Pick this up'])
    const system = second.orch.getMessages(thread.id).filter((message) => message.role === 'system').map((message) => message.content)
    expect(system).toContain(
      formatRestartNote({ epoch: 2, runIds: [], uncertainRunIds: [], cutOffTools: [], queuedRunIds: [sent.runId] })
    )
  })

  describe('the restart note names the commands and subagents a restart cut off (#172)', () => {
    const at = '2026-10-27T10:00:00.000Z'
    const NOTE_PREFIX = 'The Mousse daemon restarted during the previous turn.'
    const item = (id: string, runId: string, extra: Record<string, unknown>): ChatMessage => {
      const activity = { id, callId: `call-${id}`, startedAt: at, runId, status: 'running', ...extra } as AgentActivityItem
      return {
        id,
        role: 'system',
        kind: 'mcp_tool_call',
        content: '',
        timestamp: at,
        toolCall: { title: activity.toolName, summary: activity.toolName, details: [], status: activity.status === 'running' ? 'processing' : 'complete' },
        activity
      } as ChatMessage
    }
    /** What the previous daemon saved when it died: work still `running`, finished work, and a prompt. */
    const savedWork = (runId: string): ChatMessage[] => [
      { id: 'user-1', role: 'user', content: 'SECRET PROMPT TEXT: deploy with key sk-live-abcdef123456', timestamp: at },
      item('cmd', runId, { toolName: 'Bash', kind: 'command', command: "bash -lc 'DEPLOY_TOKEN=topsecret123 npm run build'", output: 'SECRET OUTPUT', cwd: '/srv/secret-dir' }),
      item('agent', runId, { toolName: 'Agent', kind: 'subagent', description: 'Audit the schema', nativeId: 'task-7' }),
      item('child', runId, { toolName: 'Bash', kind: 'command', command: 'git status', parentId: 'agent' }),
      item('helper-2', runId, { toolName: 'spawnAgent', callId: 'helper:thr-1#2', kind: 'subagent', agentType: 'explorer', nativeId: 'thr-1' }),
      item('finished', runId, { toolName: 'Bash', kind: 'command', command: 'echo already done', status: 'done', endedAt: at })
    ]
    const snapshot = (d: Phase6Daemon, threadId: string) =>
      d.store.loadThreadData(threadId).messages.filter((message) => message.activity).map((message) => `${message.id}:${message.activity!.status}:${message.activity!.interruptedBy ?? ''}`)
    const systemOf = (d: Phase6Daemon, threadId: string) => d.orch.getMessages(threadId).filter((message) => message.role === 'system').map((message) => message.content)
    const noteIn = (d: Phase6Daemon, threadId: string) => systemOf(d, threadId).filter((text) => text.startsWith(NOTE_PREFIX))

    /** A daemon dies with a run active and its work saved as `running`. */
    const crashWithWork = async (dir: string, seed: (runId: string) => ChatMessage[] = savedWork) => {
      const pi = piAdapter((input) => `after: ${input.prompt}`)
      const first = phase6Daemon(dir, [pi], { pid: 1 })
      const thread = first.store.createThread('Cut off')
      first.orch.setThreadModelOverride(thread.id, PI)
      const sent = await first.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'before-crash', source: 'gui' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      first.engine.markStarting(sent.runId)
      first.engine.markRunning(sent.runId)
      first.store.mutateThreadData(thread.id, () => ({ messages: seed(sent.runId) }))
      await first.crash()
      return { threadId: thread.id, runId: sent.runId, pi }
    }
    const expectNote = (text: string) => {
      expect(text).toContain('This work was cut off and will not report back on its own')
      expect(text).toContain('\n- command: DEPLOY_TOKEN=[redacted] npm run build')
      expect(text).toContain('\n- command: git status')
      expect(text).toContain('\n- subagent: Audit the schema (id task-7)')
      expect(text).toContain('\n- subagent: explorer (id thr-1)')
      expect(text).not.toContain('already done')
      // Prompts, output, directories and credentials never reach the note.
      expect(text).not.toMatch(/SECRET|sk-live|topsecret|secret-dir/)
    }

    it('a bound thread: the sweep ends the rows once, on disk too, and the first turn names them', async () => {
      const dir = setupHome()
      const { threadId, runId, pi } = await crashWithWork(dir)
      const second = phase6Daemon(dir, [pi], { pid: 2 })
      daemons.push(second)
      expect(second.boot.interrupted).toEqual([runId])
      const saves = vi.spyOn(second.store, 'mutateThreadData')

      // (a) Opening the thread closes what was running and leaves the finished command alone.
      const saved = second.store.loadThreadData(threadId).messages
      second.orch.bindThread(threadId, saved)
      const expected = ['cmd:interrupted:daemon_restart', 'agent:interrupted:daemon_restart', 'child:interrupted:daemon_restart', 'helper-2:interrupted:daemon_restart', 'finished:done:']
      expect(snapshot(second, threadId)).toEqual(expected)
      const bound = second.orch.getMessages(threadId).filter((message) => message.activity)
      expect(bound.map((message) => `${message.id}:${message.activity!.status}`)).toEqual(expected.map((entry) => entry.split(':').slice(0, 2).join(':')))
      expect(bound.find((message) => message.id === 'cmd')?.toolCall?.status).toBe('complete')
      expect(saves).toHaveBeenCalledTimes(1)
      const endedAt = bound.find((message) => message.id === 'cmd')!.activity!.endedAt

      // (b) Opening it again, with the new rows or with the old copy, closes nothing more and writes nothing.
      second.orch.bindThread(threadId, second.store.loadThreadData(threadId).messages)
      second.orch.bindThread(threadId, saved)
      expect(saves).toHaveBeenCalledTimes(1)
      expect(snapshot(second, threadId)).toEqual(expected)
      expect(second.store.loadThreadData(threadId).messages.find((message) => message.id === 'cmd')?.activity?.endedAt).toBe(endedAt)
      // The session holds the saved rows too, with the same end time, not a second closure.
      expect(second.orch.getMessages(threadId).find((message) => message.id === 'cmd')?.activity?.endedAt).toBe(endedAt)

      // (c) The first turn names them, once.
      await second.orch.send('Next', false, { threadId, clientRequestId: 'next-1' })
      const notes = noteIn(second, threadId)
      expect(notes).toHaveLength(1)
      expectNote(notes[0]!)
      await second.orch.send('Again', false, { threadId, clientRequestId: 'next-2' })
      expect(noteIn(second, threadId)).toHaveLength(1)
      expect(snapshot(second, threadId)).toEqual(expected)
      expect(second.store.loadThreadData(threadId).messages.find((message) => message.id === 'cmd')?.activity?.endedAt).toBe(endedAt)
    })

    it('a thread never opened before the first turn gets the same note (CLI or channel send)', async () => {
      const dir = setupHome()
      const { threadId, pi } = await crashWithWork(dir)
      const second = phase6Daemon(dir, [pi], { pid: 2 })
      daemons.push(second)
      await second.orch.send('Next', false, { threadId, clientRequestId: 'next-1' })
      const notes = noteIn(second, threadId)
      expect(notes).toHaveLength(1)
      expectNote(notes[0]!)
      expect(snapshot(second, threadId).filter((entry) => entry.includes('interrupted:daemon_restart'))).toHaveLength(4)
    })

    it('a second restart before the first turn still gets the note: the tag is saved with the thread', async () => {
      const dir = setupHome()
      const { threadId, pi } = await crashWithWork(dir)
      const second = phase6Daemon(dir, [pi], { pid: 2 })
      second.orch.bindThread(threadId, second.store.loadThreadData(threadId).messages)
      await second.crash()

      const third = phase6Daemon(dir, [pi], { pid: 3 })
      daemons.push(third)
      expect(snapshot(third, threadId)).toContain('cmd:interrupted:daemon_restart')
      await third.orch.send('Next', false, { threadId, clientRequestId: 'next-1' })
      const notes = noteIn(third, threadId)
      expect(notes).toHaveLength(1)
      expectNote(notes[0]!)
    })

    it('no list when nothing was cut off: a hydrate writes nothing and the note stays short', async () => {
      const dir = setupHome()
      const { threadId, pi } = await crashWithWork(dir, (runId) => [
        { id: 'user-1', role: 'user', content: 'hello', timestamp: at },
        item('finished', runId, { toolName: 'Bash', kind: 'command', command: 'ls', status: 'done', endedAt: at })
      ])
      const second = phase6Daemon(dir, [pi], { pid: 2 })
      daemons.push(second)
      const saves = vi.spyOn(second.store, 'mutateThreadData')
      second.orch.bindThread(threadId, second.store.loadThreadData(threadId).messages)
      expect(saves).not.toHaveBeenCalled()
      await second.orch.send('Next', false, { threadId, clientRequestId: 'next-1' })
      expect(noteIn(second, threadId)).toEqual(['The Mousse daemon restarted during the previous turn. Interrupted: 1 run(s).'])
    })

    it('a stopped run is not named: only the runs the restart cut off are', async () => {
      const dir = setupHome()
      const { threadId, pi } = await crashWithWork(dir, (runId) => [
        item('cmd', runId, { toolName: 'Bash', kind: 'command', command: 'npm run build' }),
        item('earlier', 'run-from-before', { toolName: 'Bash', kind: 'command', command: 'npm run lint', status: 'interrupted', interruptedBy: 'stop' })
      ])
      const second = phase6Daemon(dir, [pi], { pid: 2 })
      daemons.push(second)
      await second.orch.send('Next', false, { threadId, clientRequestId: 'next-1' })
      const [text] = noteIn(second, threadId)
      expect(text).toContain('command: npm run build')
      expect(text).not.toContain('npm run lint')
    })

    const sweep = (d: Phase6Daemon, session: ThreadSession) => (d.orch as any).closeStaleActivity(session)
    const loaded = (d: Phase6Daemon, threadId: string, messages = d.store.loadThreadData(threadId).messages): ThreadSession => {
      const session = new ThreadSession(threadId)
      session.load(messages)
      return session
    }
    const statusIn = (messages: ChatMessage[], id: string) => messages.find((message) => message.id === id)?.activity?.status
    /** A live foreign process (this test's parent) owns the thread's execution lease. */
    const peerLease = (d: Phase6Daemon, threadId: string) => {
      const path = getExecutionLeasePath(d.store.getThreadDir(threadId))
      const stamp = new Date().toISOString()
      writeFileSync(path, JSON.stringify({ pid: process.ppid, token: 'peer-token', processInstanceId: 'peer-instance', acquiredAt: stamp, heartbeatAt: stamp, source: 'cli' }))
      expect(isLeaseHeldByLivePeer(d.store.getThreadDir(threadId)).held).toBe(true)
      return () => rmSync(path, { force: true })
    }

    it('a session whose turn is running is never swept', async () => {
      const dir = setupHome()
      const { threadId, pi } = await crashWithWork(dir)
      const second = phase6Daemon(dir, [pi], { pid: 2 })
      daemons.push(second)
      const saves = vi.spyOn(second.store, 'mutateThreadData')
      // The thread is in the store with rows running, so only the running-turn guard can stop the sweep.
      const live = loaded(second, threadId)
      live.turnAdmitted = true
      sweep(second, live)
      expect(statusIn(live.messages, 'cmd')).toBe('running')
      expect(statusIn(second.store.loadThreadData(threadId).messages, 'cmd')).toBe('running')
      expect(saves).not.toHaveBeenCalled()
      // The same session, once its turn is over, is swept.
      live.turnAdmitted = false
      sweep(second, live)
      expect(statusIn(live.messages, 'cmd')).toBe('interrupted')
      expect(statusIn(second.store.loadThreadData(threadId).messages, 'cmd')).toBe('interrupted')
      expect(saves).toHaveBeenCalledTimes(1)
    })

    it('a thread another live process holds the lease of is left alone, then swept once it is free', async () => {
      const dir = setupHome()
      const { threadId, pi } = await crashWithWork(dir)
      const second = phase6Daemon(dir, [pi], { pid: 2 })
      daemons.push(second)
      const saves = vi.spyOn(second.store, 'mutateThreadData')
      const release = peerLease(second, threadId)
      try {
        const session = loaded(second, threadId)
        sweep(second, session)
        expect(statusIn(session.messages, 'cmd')).toBe('running')
        expect(statusIn(second.store.loadThreadData(threadId).messages, 'cmd')).toBe('running')
        expect(saves).not.toHaveBeenCalled()
        // Opening the thread the way production does leaves it running too.
        second.orch.getOrCreateSession(threadId)
        expect(saves).not.toHaveBeenCalled()
      } finally {
        release()
      }
      sweep(second, loaded(second, threadId))
      expect(statusIn(second.store.loadThreadData(threadId).messages, 'cmd')).toBe('interrupted')
      expect(saves).toHaveBeenCalledTimes(1)
    })

    it('a lease taken between the read and the write stops the write, and the session keeps what the disk has', async () => {
      const dir = setupHome()
      const { threadId, pi } = await crashWithWork(dir)
      const second = phase6Daemon(dir, [pi], { pid: 2 })
      daemons.push(second)
      const original = second.store.mutateThreadData.bind(second.store)
      let release = () => {}
      vi.spyOn(second.store, 'mutateThreadData').mockImplementation((id, mutator) => {
        // The peer starts a turn after the check that let the sweep proceed.
        release = peerLease(second, id)
        return original(id, mutator)
      })
      try {
        const session = loaded(second, threadId)
        sweep(second, session)
        expect(statusIn(session.messages, 'cmd')).toBe('running')
        expect(statusIn(second.store.loadThreadData(threadId).messages, 'cmd')).toBe('running')
      } finally {
        release()
      }
    })

    it('a stale snapshot never overrides a row another process finished: the session takes the saved row', async () => {
      const dir = setupHome()
      const { threadId, pi } = await crashWithWork(dir)
      const second = phase6Daemon(dir, [pi], { pid: 2 })
      daemons.push(second)
      const stale = second.store.loadThreadData(threadId).messages
      // A peer finished the command (and ran on to a new one) after the snapshot was read.
      const finishedAt = '2026-10-27T10:30:00.000Z'
      second.store.mutateThreadData(threadId, (current) => ({
        messages: [
          ...current.messages.map((message) =>
            message.id === 'cmd' ? { ...message, activity: { ...message.activity!, status: 'done', output: 'FINAL OUTPUT', endedAt: finishedAt } as AgentActivityItem } : message
          ),
          item('peer-new', 'run-peer', { toolName: 'Bash', kind: 'command', command: 'npm run peer' })
        ]
      }))
      const saves = vi.spyOn(second.store, 'mutateThreadData')

      second.orch.bindThread(threadId, stale)
      const bound = second.orch.getMessagesForPersistence(threadId)
      expect(bound.find((message) => message.id === 'cmd')?.activity).toMatchObject({ status: 'done', output: 'FINAL OUTPUT', endedAt: finishedAt })
      // The rows that were still running on disk are closed; the peer's new row is not in the snapshot and is not touched.
      expect(statusIn(bound, 'agent')).toBe('interrupted')
      expect(statusIn(second.store.loadThreadData(threadId).messages, 'peer-new')).toBe('running')
      expect(saves).toHaveBeenCalledTimes(1)
      // What the session would save next equals the disk, row for row.
      const onDisk = second.store.loadThreadData(threadId).messages
      expect(bound.map((message) => `${message.id}:${message.activity?.status}:${message.activity?.endedAt}`)).toEqual(
        onDisk.filter((message) => bound.some((entry) => entry.id === message.id)).map((message) => `${message.id}:${message.activity?.status}:${message.activity?.endedAt}`)
      )
    })

    it('nothing is written when the disk has no row still running, and the session takes the saved rows', async () => {
      const dir = setupHome()
      const { threadId, pi } = await crashWithWork(dir)
      const second = phase6Daemon(dir, [pi], { pid: 2 })
      daemons.push(second)
      const stale = second.store.loadThreadData(threadId).messages
      const finishedAt = '2026-10-27T10:30:00.000Z'
      second.store.mutateThreadData(threadId, (current) => ({
        messages: current.messages.map((message) =>
          message.activity?.status === 'running' ? { ...message, activity: { ...message.activity, status: 'done', output: 'FINAL OUTPUT', endedAt: finishedAt } as AgentActivityItem } : message
        )
      }))
      const saves = vi.spyOn(second.store, 'mutateThreadData')
      const session = loaded(second, threadId, stale)
      sweep(second, session)
      expect(saves).not.toHaveBeenCalled()
      expect(session.messages.filter((message) => message.activity).map((message) => `${message.id}:${message.activity!.status}:${message.activity!.endedAt}`)).toEqual(
        ['cmd', 'agent', 'child', 'helper-2', 'finished'].map((id) => `${id}:done:${id === 'finished' ? at : finishedAt}`)
      )
    })

    it('opening a thread the way production does (no bind) writes once, however often it is opened', async () => {
      const dir = setupHome()
      const { threadId, pi } = await crashWithWork(dir)
      const second = phase6Daemon(dir, [pi], { pid: 2 })
      daemons.push(second)
      const saves = vi.spyOn(second.store, 'mutateThreadData')
      second.orch.getOrCreateSession(threadId)
      expect(saves).toHaveBeenCalledTimes(1)
      expect(snapshot(second, threadId).filter((entry) => entry.endsWith(':interrupted:daemon_restart'))).toHaveLength(4)
      second.orch.getOrCreateSession(threadId)
      // A fresh session for the same thread (a reload) finds nothing running.
      ;(second.orch as any).sessions.delete(threadId)
      second.orch.getOrCreateSession(threadId)
      sweep(second, loaded(second, threadId))
      expect(saves).toHaveBeenCalledTimes(1)
    })

    it('a graceful restart: rows the shutdown closed, a background agent and a plan included, are named', async () => {
      const dir = setupHome()
      let started = false
      const gated = piAdapter((input) => new Promise<string>((_resolve, reject) => {
        started = true
        input.signal.addEventListener('abort', () => reject(input.signal.reason as Error), { once: true })
      }))
      const start = gated.startTurn.bind(gated)
      gated.startTurn = async (input, sink, ctl, host) => {
        const event = (callId: string, title: string, activity: Record<string, unknown>) =>
          sink.tool({ kind: 'mcp_tool_call', phase: 'start', callId, title, summary: title, details: [], activity } as never)
        event('toolu_cmd', 'Bash', { kind: 'command', toolName: 'Bash', command: 'npm run build' })
        event('toolu_agent', 'Agent', { kind: 'subagent', toolName: 'Agent', description: 'Audit the schema', nativeId: 'task-9', background: true })
        event('toolu_plan', 'update_plan', { kind: 'plan', toolName: 'update_plan', text: 'SECRET PLAN TEXT' })
        return start(input, sink, ctl, host)
      }
      const first = phase6Daemon(dir, [gated], { pid: 1 })
      const thread = first.store.createThread('Shutdown')
      // The profile services save the session through this callback; the bare harness has none.
      first.orch.setPersistCallback((threadId) => {
        if (threadId) first.store.mutateThreadData(threadId, () => ({ messages: first.orch.getMessagesForPersistence(threadId) }))
      })
      first.orch.setThreadModelOverride(thread.id, PI)
      await first.orch.send('Work slowly', false, { threadId: thread.id, clientRequestId: 'gated-1', awaitMode: 'ack' })
      await waitFor(() => started, 'the gated turn')
      await first.shutdown()

      const second = phase6Daemon(dir, [piAdapter((input) => `after: ${input.prompt}`)], { pid: 2 })
      daemons.push(second)
      const rows = second.store.loadThreadData(thread.id).messages.filter((message) => message.activity)
      expect(rows.map((message) => `${message.activity!.toolName}:${message.activity!.status}`)).toEqual(['Bash:interrupted', 'Agent:interrupted', 'update_plan:interrupted'])
      await second.orch.send('Next', false, { threadId: thread.id, clientRequestId: 'next-1' })
      const [text] = noteIn(second, thread.id)
      expect(text).toContain('\n- command: npm run build')
      expect(text).toContain('\n- subagent: Audit the schema (id task-9)')
      expect(text).toContain('\n- update_plan')
      expect(text).not.toContain('SECRET')
    })
  })

  describe('a turn a crash cut off (no clean shutdown) is recorded at boot', () => {
    const rows = (d: Phase6Daemon, threadId: string) =>
      d.store.loadThreadData(threadId).messages.map((message) => [message.role, message.content, ...(message.hidden ? ['hidden'] : []), ...(message.streaming ? ['streaming'] : []), ...(message.incomplete ? ['incomplete'] : [])])

    it('a running turn: the transcript says the restart ended it, its reply is closed, and a later boot adds nothing', async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      const thread = first.store.createThread('Cut')
      first.orch.setThreadModelOverride(thread.id, PI)
      const sent = await first.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'cut-1', source: 'gui' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      first.engine.markStarting(sent.runId)
      first.engine.markRunning(sent.runId)
      const at = new Date().toISOString()
      first.store.mutateThreadData(thread.id, () => ({
        messages: [
          { id: 'u1', role: 'user', content: 'Build it', timestamp: at },
          { id: 'a1', role: 'assistant', content: 'Half a rep', timestamp: at, streaming: true }
        ] as ChatMessage[]
      }))
      await first.crash()

      const second = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      expect(second.boot.interrupted).toEqual([sent.runId])
      const expected = [['user', 'Build it'], ['assistant', 'Half a rep', 'incomplete'], ['system', RESTART_INTERRUPTED_TEXT]]
      expect(rows(second, thread.id)).toEqual(expected)
      // As after a Stop: the last turn shows stopped (Run interrupted, with Continue), not Working.
      expect(second.orch.getTurnState(thread.id)).toMatchObject({ phase: 'stopped', turnId: sent.runId })
      await second.crash()

      const third = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 3, orchestratorBoot: true })
      daemons.push(third)
      expect(rows(third, thread.id)).toEqual(expected)
    })

    it('a send whose turn was being set up: interrupted, its message kept in the transcript, and never sent', async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      const thread = first.store.createThread('Setup')
      first.orch.setThreadModelOverride(thread.id, PI)
      await first.worker.stop()
      const sent = await first.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'setup-1', source: 'gui' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      first.engine.outbox.enqueue({
        threadId: thread.id,
        runId: sent.runId,
        kind: 'turn.start',
        payload: { runId: sent.runId, threadId: thread.id, input: { content: 'Set it up', mode: 'agent' }, reuseLastUser: false, displayUserMessage: true, source: 'gui' }
      })
      // The worker claims it, and the daemon dies while the turn is set up.
      expect(first.engine.outbox.claimNext(first.engine.leaseOwner, new Date().toISOString())?.runId).toBe(sent.runId)
      await first.crash()

      const pi = piAdapter((input) => `reply to ${input.prompt}`)
      const second = phase6Daemon(dir, [pi], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      expect(second.boot.interrupted).toEqual([sent.runId])
      expect(second.engine.getRun(sent.runId)).toMatchObject({ status: 'interrupted', outcome: { interruptedBy: 'daemon_restart' } })
      expect(rows(second, thread.id)).toEqual([['user', 'Set it up'], ['system', RESTART_INTERRUPTED_TEXT]])
      expect(second.orch.getMessages(thread.id).map((message) => message.content)).toEqual(['Set it up', RESTART_INTERRUPTED_TEXT])
      // Rule 5 has nothing to start again, and the provider never gets it.
      expect(new Reconciler({ store: second.engine.store, outbox: second.engine.outbox, tools: second.engine.tools }).runOnce().queuedStarts).toEqual([])
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(pi.turns).toEqual([])
    })

    it('a message steered into the cut-off turn and never read runs once after the restart, shown once', async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      const thread = first.store.createThread('Steer')
      first.orch.setThreadModelOverride(thread.id, PI)
      // The run the steer joined: a crash cuts it off.
      const cut = await first.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'steer-cut', source: 'gui' })
      if (cut.status !== 'accepted') throw new Error('send rejected')
      first.engine.markStarting(cut.runId)
      first.engine.markRunning(cut.runId)
      const earlier = '2020-01-01T00:00:00.000Z'
      const at = new Date().toISOString()
      first.store.mutateThreadData(thread.id, () => ({
        messages: [
          // An earlier turn had a steer with the same words: it stays where it is.
          { id: 'u0', role: 'user', content: 'Start', timestamp: earlier },
          { id: 'old-echo', role: 'user', content: 'Look at B', timestamp: earlier, steered: true },
          { id: 'a0', role: 'assistant', content: 'Started', timestamp: earlier },
          { id: 'u1', role: 'user', content: 'Build it', timestamp: at },
          { id: 'echo', role: 'user', content: 'Look at B', timestamp: at, steered: true }
        ] as ChatMessage[]
      }))
      first.store.saveMessageQueue(thread.id, [
        { id: 'steer-1', threadId: thread.id, content: 'Look at B', enqueuedAt: at, order: 1, intent: 'steer', state: 'steering', steerRunId: cut.runId },
        { id: 'next-1', threadId: thread.id, content: 'Then C', enqueuedAt: at, order: 2, intent: 'normal', state: 'pending' }
      ] as never)
      await first.crash()

      const pi = piAdapter((input) => `reply to ${input.prompt}`)
      const second = phase6Daemon(dir, [pi], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      second.orch.recoverAndDrainPendingQueues()
      await waitFor(() => pi.turns.length === 2 && second.engine.getActiveRun(thread.id) === null && !second.orch.isActiveTurnRunning(thread.id), 'both messages run')
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(pi.turns.map((turn) => turn.prompt)).toEqual(['Look at B', 'Then C'])
      expect(second.store.loadMessageQueue(thread.id)).toEqual([])
      const messages = second.orch.getMessages(thread.id)
      // Shown messages only: the copy inside the cut-off turn is hidden, the earlier one is not.
      expect(messages.some((message) => message.id === 'old-echo')).toBe(true)
      expect(messages.some((message) => message.id === 'echo')).toBe(false)
      const shown = messages.filter((message) => !message.hidden).map((message) => `${message.role}:${message.content}`)
      // The earlier turn's steer, and the steer's own turn.
      expect(shown.filter((row) => row === 'user:Look at B')).toHaveLength(2)
      expect(shown.at(-1)).toBe('assistant:reply to Then C')
    })

    it('a cut-off turn with more same-words copies than unread steers hides none of them', async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      const thread = first.store.createThread('Steer twice')
      first.orch.setThreadModelOverride(thread.id, PI)
      const cut = await first.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'steer-twice', source: 'gui' })
      if (cut.status !== 'accepted') throw new Error('send rejected')
      first.engine.markStarting(cut.runId)
      first.engine.markRunning(cut.runId)
      const at = new Date().toISOString()
      first.store.mutateThreadData(thread.id, () => ({
        messages: [
          { id: 'u1', role: 'user', content: 'Build it', timestamp: at },
          // Two copies an older build wrote, with no queue item named: one the turn read, one it never did.
          { id: 'read-echo', role: 'user', content: 'Look at B', timestamp: at, steered: true },
          { id: 'unread-echo', role: 'user', content: 'Look at B', timestamp: at, steered: true }
        ] as ChatMessage[]
      }))
      first.store.saveMessageQueue(thread.id, [
        { id: 'steer-1', threadId: thread.id, content: 'Look at B', enqueuedAt: at, order: 1, intent: 'steer', state: 'steering', steerRunId: cut.runId }
      ] as never)
      await first.crash()

      const pi = piAdapter((input) => `reply to ${input.prompt}`)
      const second = phase6Daemon(dir, [pi], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      second.orch.recoverAndDrainPendingQueues()
      await waitFor(() => pi.turns.length === 1 && second.engine.getActiveRun(thread.id) === null && !second.orch.isActiveTurnRunning(thread.id), 'the steer run')
      expect(pi.turns.map((turn) => turn.prompt)).toEqual(['Look at B'])
      // Which copy is the unread one cannot be told, so both stay: shown twice beats hiding the one the turn read.
      const messages = second.orch.getMessages(thread.id)
      expect(messages.some((message) => message.id === 'read-echo')).toBe(true)
      expect(messages.some((message) => message.id === 'unread-echo')).toBe(true)
    })

    it('a steer another process promoted, with no copy, never hides a read steer with the same words', async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      const thread = first.store.createThread('Send now elsewhere')
      first.orch.setThreadModelOverride(thread.id, PI)
      const cut = await first.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'send-now-elsewhere', source: 'gui' })
      if (cut.status !== 'accepted') throw new Error('send rejected')
      first.engine.markStarting(cut.runId)
      first.engine.markRunning(cut.runId)
      // "continue" was queued first.
      const queued = enqueueMessage([], { threadId: thread.id, content: 'continue' })
      await new Promise((resolve) => setTimeout(resolve, 5))
      const at = new Date().toISOString()
      first.store.mutateThreadData(thread.id, () => ({
        messages: [
          { id: 'u1', role: 'user', content: 'Build it', timestamp: at },
          // Then a device steered "continue" into the turn: the model read it, and its copy names no queue item.
          { id: 'device-steer', role: 'user', content: 'continue', timestamp: at, steered: true },
          { id: 'a1', role: 'assistant', content: 'Continuing', timestamp: at }
        ] as ChatMessage[]
      }))
      // Another window pressed Send now on the queued "continue": its process promoted the item into the run and
      // wrote no copy, and the turn was cut off before it drained the item.
      first.store.saveMessageQueue(thread.id, promoteQueuedMessageToSteer(queued.items, queued.item.id, { steerRunId: cut.runId }).items)
      await first.crash()

      const pi = piAdapter((input) => `reply to ${input.prompt}`)
      const second = phase6Daemon(dir, [pi], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      second.orch.recoverAndDrainPendingQueues()
      await waitFor(() => pi.turns.length === 1 && second.engine.getActiveRun(thread.id) === null && !second.orch.isActiveTurnRunning(thread.id), 'the steer run')
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(pi.turns.map((turn) => turn.prompt)).toEqual(['continue'])
      expect(second.store.loadMessageQueue(thread.id)).toEqual([])
      const messages = second.orch.getMessages(thread.id)
      expect(messages.some((message) => message.id === 'device-steer')).toBe(true)
      // The read steer, and the promoted steer's own turn.
      expect(messages.filter((message) => !message.hidden && message.role === 'user' && message.content === 'continue')).toHaveLength(2)
    })

    it('an older build\'s steer whose copy predates it: only the copy written since it was queued is hidden', async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      const thread = first.store.createThread('Steer window')
      first.orch.setThreadModelOverride(thread.id, PI)
      const cut = await first.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'steer-window', source: 'gui' })
      if (cut.status !== 'accepted') throw new Error('send rejected')
      first.engine.markStarting(cut.runId)
      first.engine.markRunning(cut.runId)
      await new Promise((resolve) => setTimeout(resolve, 5))
      const readAt = new Date().toISOString()
      await new Promise((resolve) => setTimeout(resolve, 5))
      const queuedAt = new Date().toISOString()
      first.store.mutateThreadData(thread.id, () => ({
        messages: [
          { id: 'u1', role: 'user', content: 'Build it', timestamp: readAt },
          // Both copies an older build wrote, with no queue item named: the turn read the first before the second was queued.
          { id: 'read-echo', role: 'user', content: 'Look at B', timestamp: readAt, steered: true },
          { id: 'unread-echo', role: 'user', content: 'Look at B', timestamp: queuedAt, steered: true }
        ] as ChatMessage[]
      }))
      first.store.saveMessageQueue(thread.id, [
        { id: 'steer-1', threadId: thread.id, content: 'Look at B', enqueuedAt: queuedAt, order: 1, intent: 'steer', state: 'steering', steerRunId: cut.runId }
      ] as never)
      await first.crash()

      const pi = piAdapter((input) => `reply to ${input.prompt}`)
      const second = phase6Daemon(dir, [pi], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      second.orch.recoverAndDrainPendingQueues()
      await waitFor(() => pi.turns.length === 1 && second.engine.getActiveRun(thread.id) === null && !second.orch.isActiveTurnRunning(thread.id), 'the steer run')
      expect(pi.turns.map((turn) => turn.prompt)).toEqual(['Look at B'])
      const messages = second.orch.getMessages(thread.id)
      expect(messages.some((message) => message.id === 'read-echo')).toBe(true)
      expect(messages.some((message) => message.id === 'unread-echo')).toBe(false)
    })

    it('an older build\'s steer bound to a known run that saved no copy hides no earlier steer with the same words', async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      const thread = first.store.createThread('Known run, no copy')
      first.orch.setThreadModelOverride(thread.id, PI)
      const earlier = '2020-01-01T00:00:00.000Z'
      const cut = await first.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'known-no-copy', source: 'gui' })
      if (cut.status !== 'accepted') throw new Error('send rejected')
      first.engine.markStarting(cut.runId)
      first.engine.markRunning(cut.runId)
      const at = new Date().toISOString()
      first.store.mutateThreadData(thread.id, () => ({
        messages: [
          { id: 'u0', role: 'user', content: 'Start', timestamp: earlier },
          { id: 'old-echo', role: 'user', content: 'continue', timestamp: earlier, steered: true },
          { id: 'a0', role: 'assistant', content: 'Started', timestamp: earlier },
          // The cut-off turn: its copy of the steer was never saved.
          { id: 'u1', role: 'user', content: 'Build it', timestamp: at }
        ] as ChatMessage[]
      }))
      first.store.saveMessageQueue(thread.id, [
        { id: 'steer-1', threadId: thread.id, content: 'continue', enqueuedAt: at, order: 1, intent: 'steer', state: 'steering', steerRunId: cut.runId }
      ] as never)
      await first.crash()

      const pi = piAdapter((input) => `reply to ${input.prompt}`)
      const second = phase6Daemon(dir, [pi], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      second.orch.recoverAndDrainPendingQueues()
      await waitFor(() => pi.turns.length === 1 && second.engine.getActiveRun(thread.id) === null && !second.orch.isActiveTurnRunning(thread.id), 'the steer run')
      expect(pi.turns.map((turn) => turn.prompt)).toEqual(['continue'])
      expect(second.orch.getMessages(thread.id).some((message) => message.id === 'old-echo')).toBe(true)
    })

    it('an older steer with the same words stays shown when the cut-off turn saved no copy', async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      const thread = first.store.createThread('Continue')
      first.orch.setThreadModelOverride(thread.id, PI)
      const at = new Date().toISOString()
      first.store.mutateThreadData(thread.id, () => ({
        messages: [
          { id: 'u0', role: 'user', content: 'Start', timestamp: at },
          { id: 'old-echo', role: 'user', content: 'continue', timestamp: at, steered: true },
          { id: 'a0', role: 'assistant', content: 'Started', timestamp: at },
          // The cut-off turn: its copy of the steer was never saved.
          { id: 'u1', role: 'user', content: 'Build it', timestamp: at }
        ] as ChatMessage[]
      }))
      first.store.saveMessageQueue(thread.id, [
        { id: 'steer-1', threadId: thread.id, content: 'continue', enqueuedAt: at, order: 1, intent: 'steer', state: 'steering', steerRunId: 'run:gone' }
      ] as never)
      await first.crash()

      const pi = piAdapter((input) => `reply to ${input.prompt}`)
      const second = phase6Daemon(dir, [pi], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      second.orch.scheduleStartupQueueRecovery()
      await waitFor(() => pi.turns.length === 1 && second.engine.getActiveRun(thread.id) === null && !second.orch.isActiveTurnRunning(thread.id), 'the steer run')
      expect(second.orch.getMessages(thread.id).some((message) => message.id === 'old-echo')).toBe(true)
    })

    it('a steer into a turn with no prompt of its own (a wake) never hides an earlier turn\'s steer', async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      const thread = first.store.createThread('Wake')
      first.orch.setThreadModelOverride(thread.id, PI)
      const earlier = '2020-01-01T00:00:00.000Z'
      // The wake turn the steer joined: its notice is hidden, so it shows no prompt; its copy of the steer was never saved.
      const wake = await first.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'wake-cut', source: 'gui' })
      if (wake.status !== 'accepted') throw new Error('send rejected')
      first.engine.markStarting(wake.runId)
      first.engine.markRunning(wake.runId)
      const at = new Date().toISOString()
      first.store.mutateThreadData(thread.id, () => ({
        messages: [
          { id: 'u0', role: 'user', content: 'Start', timestamp: earlier },
          { id: 'old-echo', role: 'user', content: 'Look at B', timestamp: earlier, steered: true },
          { id: 'a0', role: 'assistant', content: 'Started', timestamp: earlier },
          { id: 'notice', role: 'user', content: 'A subagent finished.', timestamp: at, hidden: true },
          { id: 'a1', role: 'assistant', content: 'Reading the result', timestamp: at }
        ] as ChatMessage[]
      }))
      first.store.saveMessageQueue(thread.id, [
        { id: 'steer-1', threadId: thread.id, content: 'Look at B', enqueuedAt: at, order: 1, intent: 'steer', state: 'steering', steerRunId: wake.runId }
      ] as never)
      await first.crash()

      const pi = piAdapter((input) => `reply to ${input.prompt}`)
      const second = phase6Daemon(dir, [pi], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      second.orch.scheduleStartupQueueRecovery()
      await waitFor(() => pi.turns.length === 1 && second.engine.getActiveRun(thread.id) === null && !second.orch.isActiveTurnRunning(thread.id), 'the steer run')
      expect(second.orch.getMessages(thread.id).some((message) => message.id === 'old-echo')).toBe(true)
    })

    it("the start's queue recovery rewrites only a queue it has to: the one holding a dead daemon's claim", async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      // Threads with nothing to reclaim: an empty queue, and one whose message was never claimed (it is drained, not reclaimed).
      const idle = first.store.createThread('Nothing queued')
      const held = first.store.createThread('Claimed when the daemon died')
      first.orch.setThreadModelOverride(held.id, PI)
      const at = new Date().toISOString()
      first.store.saveMessageQueue(idle.id, [])
      first.store.saveMessageQueue(held.id, [
        { id: 'c1', threadId: held.id, content: 'Build it', enqueuedAt: at, order: 1, intent: 'normal', state: 'claimed', claim: { ownerPid: 2_147_000_090, ownerToken: 'gone', claimedAt: at } }
      ] as never)
      await first.crash()

      const pi = piAdapter((input) => `reply to ${input.prompt}`)
      const second = phase6Daemon(dir, [pi], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      const saves = vi.spyOn(second.store, 'saveMessageQueue')
      await second.orch.recoverStartupQueues()
      // Before, every listed thread's queue was written again at each start, whatever it held.
      expect(new Set(saves.mock.calls.map(([threadId]) => threadId))).toEqual(new Set([held.id]))
      await waitFor(() => pi.turns.length === 1 && second.engine.getActiveRun(held.id) === null && !second.orch.isActiveTurnRunning(held.id), 'the reclaimed message')
      expect(pi.turns.map((turn) => turn.prompt)).toEqual(['Build it'])
      expect(second.store.loadMessageQueue(held.id)).toEqual([])
    })

    it("through the profile's startup recovery, a queue holding only an unread steer runs it once", async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      const thread = first.store.createThread('Steer only')
      first.orch.setThreadModelOverride(thread.id, PI)
      const at = new Date().toISOString()
      first.store.mutateThreadData(thread.id, () => ({
        messages: [
          { id: 'u1', role: 'user', content: 'Build it', timestamp: at },
          { id: 'echo', role: 'user', content: 'Look at B', timestamp: at, steered: true }
        ] as ChatMessage[]
      }))
      first.store.saveMessageQueue(thread.id, [
        { id: 'steer-1', threadId: thread.id, content: 'Look at B', enqueuedAt: at, order: 1, intent: 'steer', state: 'steering', steerRunId: 'run:gone' }
      ] as never)
      await first.crash()

      const pi = piAdapter((input) => `reply to ${input.prompt}`)
      const second = phase6Daemon(dir, [pi], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      // What the profile runs at startup: each thread is read only when it has work to drain.
      second.orch.scheduleStartupQueueRecovery()
      await waitFor(() => pi.turns.length === 1 && second.engine.getActiveRun(thread.id) === null && !second.orch.isActiveTurnRunning(thread.id), 'the steer run')
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(pi.turns.map((turn) => turn.prompt)).toEqual(['Look at B'])
      expect(second.store.loadMessageQueue(thread.id)).toEqual([])
    })

    it('a steer the provider had accepted is dropped, not run again', async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      const thread = first.store.createThread('Steer taken')
      first.orch.setThreadModelOverride(thread.id, PI)
      const at = new Date().toISOString()
      first.store.mutateThreadData(thread.id, () => ({
        messages: [
          { id: 'u1', role: 'user', content: 'Build it', timestamp: at },
          { id: 'echo', role: 'user', content: 'Look at B', timestamp: at, steered: true }
        ] as ChatMessage[],
        llmContext: { ...first.orch.getNativeContext(thread.id), acceptedSteerItemIds: ['steer-1'] }
      }))
      first.store.saveMessageQueue(thread.id, [
        { id: 'steer-1', threadId: thread.id, content: 'Look at B', enqueuedAt: at, order: 1, intent: 'steer', state: 'steering', steerRunId: 'run:gone' },
        { id: 'next-1', threadId: thread.id, content: 'Then C', enqueuedAt: at, order: 2, intent: 'normal', state: 'pending' }
      ] as never)
      await first.crash()

      const pi = piAdapter((input) => `reply to ${input.prompt}`)
      const second = phase6Daemon(dir, [pi], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      second.orch.scheduleStartupQueueRecovery()
      await waitFor(() => pi.turns.length === 1 && second.engine.getActiveRun(thread.id) === null && !second.orch.isActiveTurnRunning(thread.id), 'the queued message')
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(pi.turns.map((turn) => turn.prompt)).toEqual(['Then C'])
      expect(second.store.loadMessageQueue(thread.id)).toEqual([])
      expect(second.orch.getNativeContext(thread.id).acceptedSteerItemIds).toBeUndefined()
      // The steer stays shown where the model took it.
      expect(second.orch.getMessages(thread.id).some((message) => message.id === 'echo')).toBe(true)
    })

    /** A send whose turn.start the worker claimed, then the daemon died while the turn was set up. */
    const crashWhileStarting = async (dir: string, content: string) => {
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      const thread = first.store.createThread('Starting')
      first.orch.setThreadModelOverride(thread.id, PI)
      await first.worker.stop()
      const sent = await first.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: `start-${content}`, source: 'gui' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      first.engine.outbox.enqueue({
        threadId: thread.id,
        runId: sent.runId,
        kind: 'turn.start',
        payload: { runId: sent.runId, threadId: thread.id, input: { content, mode: 'agent' }, reuseLastUser: false, displayUserMessage: true, source: 'gui' }
      })
      expect(first.engine.outbox.claimNext(first.engine.leaseOwner, new Date().toISOString())?.runId).toBe(sent.runId)
      const threadDir = first.store.getThreadDir(thread.id)
      await first.crash()
      return { thread, runId: sent.runId, threadDir }
    }

    it('a boot that wrote the transcript and died before marking it written adds nothing the next time', async () => {
      const dir = setupHome()
      const { thread, runId } = await crashWhileStarting(dir, 'Set it up')
      // The second boot writes the message and the line, then fails to record that it did.
      const mark = vi.spyOn(RunEngine.prototype, 'markRestartTranscriptWritten').mockImplementationOnce(() => {
        throw new Error('died before the marker')
      })
      const second = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      expect(mark).toHaveBeenCalledOnce()
      mark.mockRestore()
      expect(second.engine.pendingRestartTranscripts().map((run) => run.runId)).toEqual([runId])
      await second.crash()

      const third = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 3, orchestratorBoot: true })
      daemons.push(third)
      expect(rows(third, thread.id)).toEqual([['user', 'Set it up'], ['system', RESTART_INTERRUPTED_TEXT]])
      expect(third.engine.pendingRestartTranscripts()).toEqual([])
    })

    it('a thread that moved on before its line could be written keeps the message that was never sent', async () => {
      const dir = setupHome()
      const { thread, runId, threadDir } = await crashWhileStarting(dir, 'Set it up')
      // Another process holds the thread at the second boot, and a later turn runs there meanwhile.
      const lease = getExecutionLeasePath(threadDir)
      const stamp = new Date().toISOString()
      writeFileSync(lease, JSON.stringify({ pid: process.ppid, token: 'peer-token', processInstanceId: 'peer-instance', acquiredAt: stamp, heartbeatAt: stamp, source: 'cli' }))
      const booted = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 2, orchestratorBoot: true })
      daemons.push(booted)
      expect(booted.engine.pendingRestartTranscripts().map((run) => run.runId)).toEqual([runId])
      const later = await booted.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'later-1', source: 'gui' })
      if (later.status !== 'accepted') throw new Error('send rejected')
      booted.engine.markStarting(later.runId)
      booted.engine.markRunning(later.runId)
      booted.engine.markTerminal(later.runId, 'completed')
      await booted.crash()
      rmSync(lease, { force: true })

      const third = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 3, orchestratorBoot: true })
      daemons.push(third)
      // Out of order beats lost: the message is kept, says it never ran, and no interrupted line lands after the later turn.
      expect(rows(third, thread.id)).toEqual([['user', 'Set it up'], ['system', RESTART_UNSENT_TEXT]])
      expect(third.orch.getTurnState(thread.id).phase).not.toBe('stopped')
      expect(third.engine.pendingRestartTranscripts()).toEqual([])
    })

    it('a message that was never sent is not handed to another model, and a fork keeps it marked not sent', async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter((input) => `pi answered: ${input.prompt}`)], { pid: 1 })
      // This daemon saves its transcripts, as the profile does, so the first exchange is on disk after the crash.
      first.orch.setPersistCallback((id) => {
        if (id && first.orch.hasSession(id)) first.store.mutateThreadData(id, () => ({ messages: first.orch.liveMessagesForSave(id) as ChatMessage[], llmContext: first.orch.getNativeContext(id) }))
      })
      const thread = first.store.createThread('Switch')
      first.orch.setThreadModelOverride(thread.id, PI)
      await first.orch.send('First question', false, { threadId: thread.id, clientRequestId: 'q-1' })
      // The next send's turn.start is claimed, and the daemon dies while the turn is set up.
      await first.worker.stop()
      const sent = await first.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'q-2', source: 'gui' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      first.engine.outbox.enqueue({
        threadId: thread.id,
        runId: sent.runId,
        kind: 'turn.start',
        payload: { runId: sent.runId, threadId: thread.id, input: { content: 'Set it up', mode: 'agent' }, reuseLastUser: false, displayUserMessage: true, source: 'gui' }
      })
      expect(first.engine.outbox.claimNext(first.engine.leaseOwner, new Date().toISOString())?.runId).toBe(sent.runId)
      const threadDir = first.store.getThreadDir(thread.id)
      await first.crash()
      // Another process holds the thread at the next boot, and a later turn runs there meanwhile.
      const lease = getExecutionLeasePath(threadDir)
      const stamp = new Date().toISOString()
      writeFileSync(lease, JSON.stringify({ pid: process.ppid, token: 'peer-token', processInstanceId: 'peer-instance', acquiredAt: stamp, heartbeatAt: stamp, source: 'cli' }))
      const second = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      const later = await second.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'q-3', source: 'gui' })
      if (later.status !== 'accepted') throw new Error('send rejected')
      second.engine.markStarting(later.runId)
      second.engine.markRunning(later.runId)
      second.engine.markTerminal(later.runId, 'completed')
      await second.crash()
      rmSync(lease, { force: true })

      const pi = piAdapter((input) => `pi answered: ${input.prompt}`)
      const claude = claudeAdapter(() => 'Claude here.')
      const third = phase6Daemon(dir, [pi, claude], { pid: 3, orchestratorBoot: true })
      daemons.push(third)
      expect(rows(third, thread.id).slice(-2)).toEqual([['user', 'Set it up'], ['system', RESTART_UNSENT_TEXT]])
      // The switch hands the new model the conversation, without the message no model ever had.
      third.orch.setThreadModelOverride(thread.id, CLAUDE)
      await third.orch.send('Next', false, { threadId: thread.id, clientRequestId: 'q-4' })
      const handed = claude.turns[0]!.prompt
      expect(handed).toContain('<handoff')
      expect(handed).toContain('First question')
      expect(handed).not.toContain('Set it up')
      // A fork shows it as it is here: marked not sent, with the line that says so.
      const fork = (third.orch as unknown as { forkInheritedMessages(threadId: string, runId: string): ChatMessage[] }).forkInheritedMessages(thread.id, later.runId)
      expect(fork.find((message) => message.content === 'Set it up')).toMatchObject({ role: 'user', notSent: true })
      expect(fork.some((message) => message.content === RESTART_UNSENT_TEXT)).toBe(true)
    })

    it('a run rule 5 starts again does not take in a message the transcript has for it', async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      const thread = first.store.createThread('Taken in')
      first.orch.setThreadModelOverride(thread.id, PI)
      await first.worker.stop()
      const sent = await first.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'taken-1', source: 'gui' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      first.engine.outbox.enqueue({
        threadId: thread.id,
        runId: sent.runId,
        kind: 'turn.start',
        payload: { runId: sent.runId, threadId: thread.id, input: { content: 'Do it once', mode: 'agent' }, reuseLastUser: false, displayUserMessage: true, source: 'gui' }
      })
      expect(first.engine.outbox.claimNext(first.engine.leaseOwner, new Date().toISOString())?.runId).toBe(sent.runId)
      // The turn took the message in (tagged with its run) and died before the run started.
      first.store.mutateThreadData(thread.id, () => ({
        messages: [{ id: 'u1', role: 'user', content: 'Do it once', timestamp: new Date().toISOString(), turnId: sent.runId }] as ChatMessage[]
      }))
      await first.crash()

      // The queue cannot be read at boot, so the run is left to it, and rule 5 starts it again.
      const unreadable = vi.spyOn(OrchestratorService.prototype as unknown as { queueHoldsRun: () => boolean }, 'queueHoldsRun').mockReturnValue(true)
      const pi = piAdapter((input) => `reply to ${input.prompt}`)
      const second = phase6Daemon(dir, [pi], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      unreadable.mockRestore()
      expect(second.boot.strandedQueued).toEqual([sent.runId])
      expect(new Reconciler({ store: second.engine.store, outbox: second.engine.outbox, tools: second.engine.tools }).runOnce().queuedStarts).toEqual([sent.runId])
      await waitFor(() => second.engine.getRun(sent.runId)!.status === 'completed', 'the restarted run')
      expect(pi.turns).toHaveLength(1)
      expect(second.orch.getMessages(thread.id).filter((message) => message.role === 'user' && message.content === 'Do it once')).toHaveLength(1)
    })

    it('an uncertain run: the thread names the tools that may have run, and only an acknowledged continuation runs', async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      const thread = first.store.createThread('Uncertain')
      first.orch.setThreadModelOverride(thread.id, PI)
      const sent = await first.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'bash-1', source: 'gui' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      first.engine.markStarting(sent.runId)
      const running = first.engine.markRunning(sent.runId)
      first.engine.tools.start({ invocationId: 'call-bash', runId: sent.runId, attemptId: running.activeAttemptId!, tool: 'bash', argsDigest: 'd', now: new Date().toISOString() })
      await first.crash()

      const pi = piAdapter((input) => `continuing: ${input.prompt}`)
      const second = phase6Daemon(dir, [pi], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      expect(second.boot.uncertain).toEqual([sent.runId])
      expect(second.orch.getTurnState(thread.id)).toMatchObject({ phase: 'stopped', uncertain: { runId: sent.runId, tools: ['bash'] } })
      expect(rows(second, thread.id).at(-1)).toEqual(['system', RESTART_INTERRUPTED_TEXT])
      expect(second.store.loadThreadData(thread.id).messages.at(-1)).toMatchObject({ turnId: sent.runId, turnEnd: { cause: 'crash', tools: ['bash'] } })
      const send = (acknowledgeUncertain: boolean) => second.orch.send('Continue where you left off.', false, {
        threadId: thread.id, clientRequestId: `continue:${sent.runId}`, continuationOfRunId: sent.runId, acknowledgeUncertain
      })
      await expect(send(false)).rejects.toThrow()
      expect(pi.turns).toEqual([])
      await send(true)
      expect(pi.turns.map((turn) => turn.prompt)).toEqual(['Continue where you left off.'])
    })

    it('a thread another process holds at boot gets its line at the next boot, once', async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      const thread = first.store.createThread('Held')
      first.orch.setThreadModelOverride(thread.id, PI)
      const sent = await first.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'held-1', source: 'gui' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      first.engine.markStarting(sent.runId)
      first.engine.markRunning(sent.runId)
      const at = new Date().toISOString()
      first.store.mutateThreadData(thread.id, () => ({ messages: [{ id: 'u1', role: 'user', content: 'Build it', timestamp: at }] as ChatMessage[] }))
      await first.crash()
      // A live foreign process (this test's parent) owns the thread's execution lease.
      const path = getExecutionLeasePath(first.store.getThreadDir(thread.id))
      const stamp = new Date().toISOString()
      writeFileSync(path, JSON.stringify({ pid: process.ppid, token: 'peer-token', processInstanceId: 'peer-instance', acquiredAt: stamp, heartbeatAt: stamp, source: 'cli' }))

      const second = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      expect(second.boot.interrupted).toEqual([sent.runId])
      expect(rows(second, thread.id)).toEqual([['user', 'Build it']])
      expect(second.engine.pendingRestartTranscripts().map((run) => run.runId)).toEqual([sent.runId])
      await second.crash()
      rmSync(path, { force: true })

      const third = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 3, orchestratorBoot: true })
      daemons.push(third)
      expect(rows(third, thread.id)).toEqual([['user', 'Build it'], ['system', RESTART_INTERRUPTED_TEXT]])
      expect(third.engine.pendingRestartTranscripts()).toEqual([])
      await third.crash()
      const fourth = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 4, orchestratorBoot: true })
      daemons.push(fourth)
      expect(rows(fourth, thread.id)).toEqual([['user', 'Build it'], ['system', RESTART_INTERRUPTED_TEXT]])
    })

    describe('the line says why the turn was cut off (the transcript marks it Interrupted)', () => {
      const lines = (d: Phase6Daemon, threadId: string) => d.store.loadThreadData(threadId).messages.filter((message) => message.role === 'system')
      /** A running turn of a new thread, then the daemon ends: `crash` leaves its epoch open, `stop` closes it. */
      const cutOff = async (dir: string, end: 'crash' | 'stop') => {
        const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
        const thread = first.store.createThread('Why')
        first.orch.setThreadModelOverride(thread.id, PI)
        const sent = await first.engine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: `why-${end}`, source: 'gui' })
        if (sent.status !== 'accepted') throw new Error('send rejected')
        first.engine.markStarting(sent.runId)
        first.engine.markRunning(sent.runId)
        const at = new Date().toISOString()
        first.store.mutateThreadData(thread.id, () => ({ messages: [{ id: 'u1', role: 'user', content: 'Build it', timestamp: at, turnId: sent.runId }] as ChatMessage[] }))
        const lease = getExecutionLeasePath(first.store.getThreadDir(thread.id))
        await first[end]()
        return { thread, runId: sent.runId, lease }
      }
      /** A live foreign process (this test's parent) holds the thread, so a boot cannot write its line yet. */
      const holdLease = (path: string) => {
        const stamp = new Date().toISOString()
        writeFileSync(path, JSON.stringify({ pid: process.ppid, token: 'peer-token', processInstanceId: 'peer-instance', acquiredAt: stamp, heartbeatAt: stamp, source: 'cli' }))
      }

      it('after a crash: cause crash, with the run\'s id; a later boot adds no second line', async () => {
        const dir = setupHome()
        const { thread, runId } = await cutOff(dir, 'crash')
        const second = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 2, orchestratorBoot: true })
        daemons.push(second)
        expect(lines(second, thread.id)).toEqual([expect.objectContaining({ content: RESTART_INTERRUPTED_TEXT, turnId: runId, turnEnd: { cause: 'crash' } })])
        await second.crash()
        const third = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 3, orchestratorBoot: true })
        daemons.push(third)
        expect(lines(third, thread.id)).toHaveLength(1)
      })

      it('after a clean shutdown that left the run active: cause daemon_restart', async () => {
        const dir = setupHome()
        const { thread, runId } = await cutOff(dir, 'stop')
        const second = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 2, orchestratorBoot: true })
        daemons.push(second)
        expect(second.boot.interrupted).toEqual([runId])
        expect(lines(second, thread.id)).toEqual([expect.objectContaining({ content: RESTART_INTERRUPTED_TEXT, turnId: runId, turnEnd: { cause: 'daemon_restart' } })])
      })

      it('a line written at a later boot keeps the answer of the boot that cut the turn off', async () => {
        const dir = setupHome()
        const { thread, runId, lease } = await cutOff(dir, 'crash')
        // Another process holds the thread at the boot after the crash; that boot then shuts down cleanly.
        holdLease(lease)
        const second = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 2, orchestratorBoot: true })
        daemons.push(second)
        expect(lines(second, thread.id)).toEqual([])
        await second.stop()
        rmSync(lease, { force: true })
        const third = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 3, orchestratorBoot: true })
        daemons.push(third)
        expect(lines(third, thread.id)).toEqual([expect.objectContaining({ turnId: runId, turnEnd: { cause: 'crash' } })])
      })

      it('a marker an older build wrote (no crashed field) reads as a restart', async () => {
        const dir = setupHome()
        const { thread, runId, lease } = await cutOff(dir, 'crash')
        holdLease(lease)
        const second = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 2, orchestratorBoot: true })
        daemons.push(second)
        expect(second.engine.restartTranscriptCrashed(runId)).toBe(true)
        // As an older build wrote it: the same marker without the field, and a run with no recorded restart cause.
        second.engine.store.appendEvent({ threadId: RESTART_TRANSCRIPTS_THREAD_ID, runId, type: 'restart.transcript_pending', payload: { threadId: thread.id, epoch: 2 } })
        second.engine.store.db.statement("UPDATE runs SET outcome = json_remove(outcome, '$.restartCause') WHERE run_id = ?").run(runId)
        expect(second.engine.restartTranscriptCrashed(runId)).toBe(false)
        await second.crash()
        rmSync(lease, { force: true })
        const third = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 3, orchestratorBoot: true })
        daemons.push(third)
        expect(lines(third, thread.id)).toEqual([expect.objectContaining({ turnId: runId, turnEnd: { cause: 'daemon_restart' } })])
      })

      // The run's recorded cause decides the mark, whatever the marker says: a full disk, and a requested restart even
      // when it was forced past its deadline (the epoch never drained, so the marker records a crash).
      it.each([
        ['storage_full', { cause: 'crash', reason: 'disk_full' }],
        ['requested', { cause: 'daemon_restart' }],
        ['crash', { cause: 'crash' }]
      ] as const)('a run cut off with restartCause %s is marked %o', async (cause, mark) => {
        const dir = setupHome()
        const { thread, runId, lease } = await cutOff(dir, 'crash')
        holdLease(lease)
        const second = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 2, orchestratorBoot: true })
        daemons.push(second)
        second.engine.store.db.statement("UPDATE runs SET outcome = json_set(outcome, '$.restartCause', ?) WHERE run_id = ?").run(cause, runId)
        await second.crash()
        rmSync(lease, { force: true })
        const third = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 3, orchestratorBoot: true })
        daemons.push(third)
        expect(lines(third, thread.id)).toEqual([expect.objectContaining({ turnId: runId, turnEnd: mark })])
      })
    })
  })
})
