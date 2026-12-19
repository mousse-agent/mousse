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
import { createNativeContext, userMessage } from '../../src/mms/orchestrator/nativeContext'
import { ThreadSession } from '../../src/mms/orchestrator/ThreadSession'
import { Reconciler } from '../../src/mms/run/Reconciler'
import { RunEngine } from '../../src/mms/run/RunEngine'
import type { AgentActivityItem } from '../../src/shared/agentActivity'
import type { ChatMessage } from '../../src/shared/types'
import { RESTART_INTERRUPTED_TEXT, RESTART_UNSENT_TEXT } from '../../src/mms/run/restartNote'
import { PI, phase6Daemon, piAdapter, waitFor, type Phase6Daemon } from './phase6Fixture'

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
  })

  describe('a turn a crash cut off (no clean shutdown) is recorded at boot', () => {
    const rows = (d: Phase6Daemon, threadId: string) =>
      d.store.loadThreadData(threadId).messages.map((message) => [message.role, message.content, ...(message.hidden ? ['hidden'] : []), ...(message.streaming ? ['streaming'] : []), ...(message.incomplete ? ['incomplete'] : [])])

    const claimStart = async (d: Phase6Daemon, threadId: string, content: string, reuseLastUser = false) => {
      await d.worker.stop()
      const sent = await d.engine.dispatch({ kind: 'send', threadId, clientRequestId: 'before-crash', source: 'gui' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      d.engine.outbox.enqueue({
        threadId,
        runId: sent.runId,
        kind: 'turn.start',
        payload: { runId: sent.runId, threadId, input: { content, mode: 'agent' }, reuseLastUser, displayUserMessage: true, source: 'gui' }
      })
      expect(d.engine.outbox.claimNext(d.engine.leaseOwner, new Date().toISOString())?.runId).toBe(sent.runId)
      return sent.runId
    }

    it('a send whose turn was being set up: interrupted, its message kept in the transcript, and never sent', async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      const thread = first.store.createThread('Setup')
      first.orch.setThreadModelOverride(thread.id, PI)
      const runId = await claimStart(first, thread.id, 'Set it up')
      await first.crash()

      const pi = piAdapter((input) => `reply to ${input.prompt}`)
      const second = phase6Daemon(dir, [pi], { pid: 2, orchestratorBoot: true })
      daemons.push(second)
      expect(second.boot.interrupted).toEqual([runId])
      expect(second.engine.getRun(runId)).toMatchObject({ status: 'interrupted', outcome: { interruptedBy: 'daemon_restart' } })
      expect(rows(second, thread.id)).toEqual([['user', 'Set it up'], ['system', RESTART_INTERRUPTED_TEXT]])
      expect(second.store.loadThreadData(thread.id).llmContext).toMatchObject({
        fidelity: 'native', messages: [{ role: 'user', content: 'Set it up' }]
      })
      expect(second.orch.getMessages(thread.id).map((message) => message.content)).toEqual(['Set it up', RESTART_INTERRUPTED_TEXT])
      // Rule 5 has nothing to start again, and the provider never gets it.
      expect(new Reconciler({ store: second.engine.store, outbox: second.engine.outbox, tools: second.engine.tools }).runOnce().queuedStarts).toEqual([])
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(pi.turns).toEqual([])
    })

    it.each([
      { description: 'a new send records its own prompt exactly once', reuseLastUser: false, previousTurnId: undefined },
      { description: 'a connection retry reuses the existing prompt', reuseLastUser: true, previousTurnId: 'earlier-run' }
    ])('after an interrupted start, $description', async ({ reuseLastUser, previousTurnId }) => {
      const dir = setupHome()
      const pi = piAdapter(() => 'unused')
      const first = phase6Daemon(dir, [pi], { pid: 1 })
      daemons.push(first)
      const thread = first.store.createThread('Repeated prompt')
      const content = 'Set it up'
      first.store.mutateThreadData(thread.id, () => ({
        messages: [{ id: 'earlier', role: 'user', content, timestamp: new Date().toISOString(), turnId: previousTurnId }],
        llmContext: createNativeContext([userMessage(content)])
      }))
      const runId = await claimStart(first, thread.id, content, reuseLastUser)
      await first.crash()

      // The process stops after writing the transcript but before acknowledging it in the run ledger.
      const acknowledge = vi.spyOn(RunEngine.prototype, 'markRestartTranscriptWritten').mockImplementationOnce(() => {
        throw new Error('restart transcript acknowledgment failed')
      })
      let second: Phase6Daemon
      try {
        second = phase6Daemon(dir, [pi], { pid: 2, orchestratorBoot: true })
      } finally {
        acknowledge.mockRestore()
      }
      daemons.push(second)
      expect(second.engine.pendingRestartTranscripts().map((run) => run.runId)).toEqual([runId])
      const saved = second.store.loadThreadData(thread.id)
      const expectedTurnIds = reuseLastUser ? [previousTurnId] : [previousTurnId, runId]
      expect(saved.messages.filter((message) => message.role === 'user').map((message) => [message.turnId, message.content]))
        .toEqual(expectedTurnIds.map((turnId) => [turnId, content]))
      expect(saved.llmContext?.messages).toMatchObject(expectedTurnIds.map(() => ({ role: 'user', content })))
      expect(saved.messages.filter((message) => message.role === 'system').map((message) => message.turnId)).toEqual([runId])
      await second.crash()

      const third = phase6Daemon(dir, [pi], { pid: 3, orchestratorBoot: true })
      daemons.push(third)
      expect(third.store.loadThreadData(thread.id)).toEqual(saved)
      expect(third.engine.pendingRestartTranscripts()).toEqual([])
      expect(pi.turns).toEqual([])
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
        ] as ChatMessage[],
        llmContext: createNativeContext([userMessage('Build it'), userMessage('Look at B')])
      }))
      first.engine.queue.mutate(thread.id, () => [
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

    it('a thread that moved on keeps the unsent prompt separate from its later model history', async () => {
      const dir = setupHome()
      const first = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 1 })
      daemons.push(first)
      const thread = first.store.createThread('Starting')
      first.orch.setThreadModelOverride(thread.id, PI)
      const content = 'Set it up'
      const runId = await claimStart(first, thread.id, content)
      const threadDir = first.store.getThreadDir(thread.id)
      await first.crash()
      // Another process holds the thread at the second boot, and a later turn runs there meanwhile.
      const lease = getExecutionLeasePath(threadDir)
      const stamp = new Date().toISOString()
      writeFileSync(lease, JSON.stringify({ pid: process.ppid, token: 'peer-token', processInstanceId: 'peer-instance', acquiredAt: stamp, heartbeatAt: stamp, source: 'cli' }))
      const booted = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 2, orchestratorBoot: true })
      daemons.push(booted)
      expect(booted.engine.pendingRestartTranscripts().map((run) => run.runId)).toEqual([runId])
      rmSync(lease, { force: true })
      const later = await booted.orch.send(content, false, { threadId: thread.id, clientRequestId: 'later-1' })
      expect(later.runId).toBeTruthy()
      const beforeRecovery = booted.orch.getNativeContext(thread.id)
      expect(beforeRecovery.messages).toContainEqual(expect.objectContaining({ role: 'user', content }))
      booted.store.mutateThreadData(thread.id, () => ({
        messages: booted.orch.getMessagesForPersistence(thread.id),
        llmContext: beforeRecovery
      }))
      await booted.crash()

      const third = phase6Daemon(dir, [piAdapter(() => 'unused')], { pid: 3, orchestratorBoot: true })
      daemons.push(third)
      // Out of order beats lost: the message is kept, says it never ran, and no interrupted line lands after the later turn.
      const recovered = third.store.loadThreadData(thread.id)
      expect(recovered.messages.filter((message) => message.role === 'user')).toMatchObject([
        { turnId: later.runId, content },
        { turnId: runId, content, notSent: true }
      ])
      expect(recovered.messages.at(-1)).toMatchObject({ turnId: runId, role: 'system', content: RESTART_UNSENT_TEXT })
      expect(recovered.llmContext).toEqual(beforeRecovery)
      expect(third.orch.getTurnState(thread.id).phase).not.toBe('stopped')
      expect(third.engine.pendingRestartTranscripts()).toEqual([])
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
  })
})
