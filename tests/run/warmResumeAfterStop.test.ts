/**
 * Issue #142: a subagent that was stopped and is then continued resumes its native Claude session
 * instead of starting cold. A real orchestrator, run engine and adapter over the real provider
 * service, with only the SDK's `query` replaced.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options, Query } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { ClaudeSubscriptionAdapter } from '../../src/mms/harness/drivers/claudeCode/adapter'
import { FakeClaudeCli, resultFrame, roster, textDelta } from './fakeClaudeCli'
import { CLAUDE, phase6Daemon, waitFor } from './phase6Fixture'

describe('stopping a Claude turn and continuing the thread (issue #142)', () => {
  let home: string | undefined
  let previousHome: string | undefined
  const stops: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined)
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  const result = { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'vendor-session' }
  const started = { type: 'stream_event', session_id: 'vendor-session', parent_tool_use_id: null, event: { type: 'message_start' } }

  /** Turn 1 completes, turn 2 is stopped once the SDK has a session (or before, with `sessionFirst` false), turn 3 follows. */
  const stoppedThenContinued = async (sessionFirst: boolean) => {
    home = mkdtempSync(join(tmpdir(), 'mousse-warm-resume-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const binary = join(home, 'claude')
    writeFileSync(binary, 'fixture')
    chmodSync(binary, 0o755)
    mkdirSync(join(home, 'providers', 'claude-subscription'), { recursive: true })
    writeFileSync(join(home, 'providers', 'claude-subscription', 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))
    const inputs: Array<{ options: Options; prompt: unknown }> = []
    let reachedSecondTurn = false
    const query = (input: { options: Options; prompt: unknown }): Query => {
      inputs.push(input)
      if (inputs.length !== 2) return Object.assign((async function* () { yield result })(), { close: vi.fn(), interrupt: vi.fn(async () => {}) }) as unknown as Query
      // The second turn waits until it is stopped; stopping closes the query, which lets it end.
      let open!: () => void
      const gate = new Promise<void>((resolve) => { open = resolve })
      const events = (async function* () {
        if (sessionFirst) yield started
        reachedSecondTurn = true
        await gate
        yield started
      })()
      return Object.assign(events, { close: vi.fn(() => open()), interrupt: vi.fn(async () => {}) }) as unknown as Query
    }
    const service = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
      launchConfig: () => ({ binaryPath: binary }),
      live: false,
      query,
      runAuth: vi.fn(async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }))
    })
    stops.push(async () => service.stop())
    const d = phase6Daemon(home, [new ClaudeSubscriptionAdapter(() => service)])
    stops.push(d.stop)
    const thread = d.store.createThread('Subagent')
    d.orch.setThreadModelOverride(thread.id, CLAUDE)

    await d.orch.send('one', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-1' })
    const second = d.orch.send('two', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-2' })
    second.catch(() => undefined)
    await waitFor(() => reachedSecondTurn, 'the second turn to start')
    const run = d.engine.listRuns(thread.id)[0]
    await d.orch.abortRun(run.runId, 'stop-2', thread.id)
    await second
    await waitFor(() => d.engine.getRun(run.runId)?.status === 'interrupted', 'the second run to end')
    await d.orch.send('three', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-3' })
    return { inputs, d, thread }
  }

  /** The same thread on a live query: turn 1 completes, turn 2 hangs after its first frame and is ended with `end`, turn 3 follows. */
  const liveStoppedThenContinued = async (end: 'stop' | 'preempt') => {
    home = mkdtempSync(join(tmpdir(), 'mousse-warm-resume-live-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const binary = join(home, 'claude')
    writeFileSync(binary, 'fixture')
    chmodSync(binary, 0o755)
    mkdirSync(join(home, 'providers', 'claude-subscription'), { recursive: true })
    writeFileSync(join(home, 'providers', 'claude-subscription', 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))
    const cli = new FakeClaudeCli()
    cli.reply = (message, claude) => {
      const text = claude.text(claude.inputs.length - 1)
      if (text.includes('two')) claude.emit(textDelta('partial', String(message.uuid)))
      else claude.answer(String(message.uuid), `answer ${claude.inputs.length}`)
    }
    const service = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
      launchConfig: () => ({ binaryPath: binary }),
      query: cli.query,
      probe: () => ({ kind: 'signed_in', account: { subject: 'test-account', credential: 'subscription' } })
    })
    stops.push(async () => service.stop())
    const d = phase6Daemon(home, [new ClaudeSubscriptionAdapter(() => service)])
    stops.push(d.stop)
    const thread = d.store.createThread('Subagent')
    d.orch.setThreadModelOverride(thread.id, CLAUDE)

    await d.orch.send('one', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-1' })
    const second = d.orch.send('two', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-2' })
    second.catch(() => undefined)
    await waitFor(() => cli.last.inputs.length === 2, 'the second turn to be read')
    await new Promise((resolve) => setTimeout(resolve, 50))
    const run = d.engine.listRuns(thread.id)[0]
    if (end === 'stop') await d.orch.abortRun(run.runId, 'stop-2', thread.id)
    else d.orch.abortActiveTurn(thread.id)
    await second
    await waitFor(() => d.engine.getRun(run.runId)?.status === 'interrupted', 'the second run to end')
    cli.reply = (message, claude) => {
      // What the interrupted turn leaves behind: its abort result, then the answer to the new prompt.
      if (end === 'preempt') claude.emit(resultFrame({ uuids: [claude.uuid(1)], terminalReason: 'aborted_streaming' }))
      claude.answer(String(message.uuid), 'answer to three')
    }
    await d.orch.send('three', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-3' })
    return { cli, d, thread }
  }

  /** One finished turn that left a background shell running. */
  const threadWithHelper = async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-live-stop-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const binary = join(home, 'claude')
    writeFileSync(binary, 'fixture')
    chmodSync(binary, 0o755)
    mkdirSync(join(home, 'providers', 'claude-subscription'), { recursive: true })
    writeFileSync(join(home, 'providers', 'claude-subscription', 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))
    const cli = new FakeClaudeCli()
    cli.reply = (message, claude) => {
      claude.emit(roster({ id: 'bash-1' }))
      claude.answer(String(message.uuid), 'started')
    }
    const service = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
      launchConfig: () => ({ binaryPath: binary }),
      query: cli.query,
      probe: () => ({ kind: 'signed_in', account: { subject: 'test-account', credential: 'subscription' } })
    })
    stops.push(async () => service.stop())
    const d = phase6Daemon(home, [new ClaudeSubscriptionAdapter(() => service)])
    stops.push(d.stop)
    const thread = d.store.createThread('Subagent')
    d.orch.setThreadModelOverride(thread.id, CLAUDE)
    await d.orch.send('one', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-1' })
    expect(service.hasBackgroundWork(thread.id)).toBe(true)
    return { cli, d, thread, service }
  }

  it('two notes in flight when the result lands are each handed back with their own rows', async () => {
    const { cli, d, thread } = await threadWithHelper()
    cli.reply = undefined
    const second = d.orch.send('two', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-2' })
    second.catch(() => undefined)
    await waitFor(() => cli.last.inputs.length === 2, 'the second run to start')
    const claude = cli.last
    claude.emit(textDelta('working', claude.uuid(1)))
    const run = d.engine.listRuns(thread.id).find((candidate) => candidate.status === 'running')!
    const carry = (label: string) => {
      const row = d.engine.inbox.append({ starter: 'local', threadId: thread.id, kind: 'reconcile_notice', payload: { text: `Helper ${label} finished.` } })
      const effect = d.engine.outbox.enqueue({ threadId: thread.id, runId: run.runId, kind: 'turn.steer', availableAt: new Date(Date.now() + 3_600_000).toISOString(), payload: { runId: run.runId, threadId: thread.id, text: label, inboxIds: [row.inboxId] } })
      d.engine.inbox.markDelivered([row.inboxId], effect.effectId)
      return { row, effect }
    }
    const taken = (item: { row: { inboxId: string }; effect: { effectId: string } }) =>
      (d.engine.inbox.get(item.row.inboxId)!.payload as { steerTakenBy?: string }).steerTakenBy === item.effect.effectId
    let open!: () => void
    claude.backgroundGate = new Promise<void>((resolve) => { open = resolve })
    const a = carry('A')
    expect(d.orch.steerThread(thread.id, 'steer A', undefined, { inboxIds: [a.row.inboxId], effectId: a.effect.effectId }, undefined, undefined, { starter: 'local' })).toBe(true)
    await waitFor(() => claude.inputs.length === 3, 'the first note to be pushed')
    const b = carry('B')
    expect(d.orch.steerThread(thread.id, 'steer B', undefined, { inboxIds: [b.row.inboxId], effectId: b.effect.effectId }, undefined, undefined, { starter: 'local' })).toBe(true)
    await waitFor(() => claude.inputs.length === 4, 'the second note to be pushed')
    // Pushed is not read: neither row is marked read yet.
    expect([taken(a), taken(b)]).toEqual([false, false])
    claude.emit(resultFrame({ uuids: [claude.uuid(1)], text: 'working' }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    open()
    await second
    // Each batch gave back its own rows: neither is marked read.
    expect([taken(a), taken(b)]).toEqual([false, false])
    await waitFor(() => claude.inputs.some((_input, index) => index >= 4 && claude.text(index).includes('Helper A finished.')), 'the first returned note to run as the next turn')
  }, 30_000)

  it('replaying an old Stop does not close the process, and the helper, that a newer run started', async () => {
    const { cli, d, thread, service } = await threadWithHelper()
    // Stop A: the thread's first process (with its helper) ends.
    const first = await d.orch.stopThread(thread.id, 'user', { clientRequestId: 'stop-a' })
    expect(first.ok).toBe(true)
    expect(cli.processes[0].closed).toBe(true)
    // Run B starts a new process with a helper of its own.
    await d.orch.send('b', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-b' })
    expect(cli.processes).toHaveLength(2)
    expect(service.hasBackgroundWork(thread.id)).toBe(true)
    // A's Stop is retried (same clientRequestId): the result is the first one, and B's process is left alone.
    const replay = await d.orch.stopThread(thread.id, 'user', { clientRequestId: 'stop-a' })
    expect(replay.replayed).toBe(true)
    expect(replay.threads).toEqual(first.threads)
    expect(cli.processes[1].closed).toBe(false)
    expect(service.hasBackgroundWork(thread.id)).toBe(true)
    // The same for a Stop by run id that was ignored (the run had ended) and is replayed.
    const [older] = d.engine.listRuns(thread.id).slice(-1)
    const stale = await d.orch.abortRun(older.runId, 'stop-old-run', thread.id)
    expect(stale.status).toBe('ignored')
    expect(cli.processes[1].closed).toBe(true)
    await d.orch.send('c', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-c' })
    expect(cli.processes).toHaveLength(3)
    const staleReplay = await d.orch.abortRun(older.runId, 'stop-old-run', thread.id)
    expect(staleReplay.status).toBe('ignored')
    expect(cli.processes[2].closed).toBe(false)
    await d.orch.stopThread(thread.id, 'user', { clientRequestId: 'stop-c' })
    expect(cli.processes[2].closed).toBe(true)
    await d.orch.send('b2', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-b2' })
    expect(cli.processes).toHaveLength(4)
    // A Stop that is new does end it.
    await d.orch.stopThread(thread.id, 'user', { clientRequestId: 'stop-b' })
    expect(cli.processes[3].closed).toBe(true)
  }, 30_000)

  it('on a live query, a preempted turn leaves the process open and the next turn is pushed into it', async () => {
    const { cli } = await liveStoppedThenContinued('preempt')
    expect(cli.processes).toHaveLength(1)
    expect(cli.processes[0].closed).toBe(false)
    expect(cli.processes[0].interrupts).toBe(1)
    expect(cli.processes[0].inputs).toHaveLength(3)
  }, 30_000)
})
