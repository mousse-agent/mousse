/**
 * A thread admits exactly one main turn at a time. Admission is taken synchronously and held
 * until the whole turn (including the post-turn phase) settles, and queued messages still
 * drain afterwards.
 */
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as executionLease from '../src/mms/queue/ThreadExecutionLease'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { OrchestratorService } from '../src/mms/orchestrator/OrchestratorService'
import { piAdapter } from './run/phase6Fixture'
import { createOrchestrator } from './run/testOrchestrator'

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('per-thread turn admission', () => {
  let home: string
  let store: ThreadDataStore
  let orch: OrchestratorService
  let inFlight: number
  let maxInFlight: number
  let chatCalls: string[]
  let chatGate: Promise<void>
  let signalsAtCall: boolean[]

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-admit-'))
    process.env.MOUSSE_HOME = home
    store = new ThreadDataStore(new ProjectManager())
    inFlight = 0; maxInFlight = 0; chatCalls = []; signalsAtCall = []
    chatGate = Promise.resolve()
    orch = createOrchestrator(home, store, [piAdapter(async (input) => {
      inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight)
      signalsAtCall.push(input.signal.aborted)
      chatCalls.push(input.prompt)
      await chatGate
      await new Promise((r) => setTimeout(r, 30))
      inFlight -= 1
      return 'reply'
    })])
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  /** Sends a message from a phone and returns its answer once it stands in line for the running thread. */
  async function sendFromPhone(threadId: string, text: string): Promise<{ answer: ReturnType<OrchestratorService['runRemoteTurn']> }> {
    const waits = vi.spyOn(executionLease, 'waitAcquireExecutionLease')
    const answer = orch.runRemoteTurn(threadId, text, store)
    await waitFor(() => waits.mock.calls.some(([, opts]) => opts?.source === 'remote'))
    return { answer }
  }

  const settled = (threadId: string): boolean => !orch.isConversationHistoryBusy(threadId)

  it('honors a stop that arrives after admission but before the turn starts running', async () => {
    const thread = store.createThread('E')
    const realExecute = (orch as any).executeTurn.bind(orch)
    const gate = deferred()
    ;(orch as any).executeTurn = async (...args: unknown[]) => { await gate.promise; return realExecute(...args) }

    const first = orch.send('msg-a', false, { threadId: thread.id })
    await waitFor(() => orch.isActiveTurnRunning(thread.id))
    expect(orch.abortActiveTurn(thread.id)).toBe(true)

    gate.resolve()
    await first
    await waitFor(() => settled(thread.id))
    // The provider turn receives an already-aborted signal, so a real provider call ends immediately.
    expect(signalsAtCall.every(Boolean)).toBe(true)
    const session = (orch as any).sessions.get(thread.id) ?? (orch as any).boundSession
    expect(session.abortRequested).toBe(false)
    expect(executionLease.isExecutionLeaseHeld(store.getThreadDir(thread.id))).toBe(false)
  }, 30_000)

  it('queues a send that arrives while a remote turn is admitted, and runs it once that turn ends', async () => {
    const thread = store.createThread('D')
    const realExecute = (orch as any).executeTurn.bind(orch)
    const gate = deferred()
    ;(orch as any).executeTurn = async (...args: unknown[]) => { await gate.promise; return realExecute(...args) }

    const remote = orch.runRemoteTurn(thread.id, 'from-remote', store)
    await waitFor(() => orch.isActiveTurnRunning(thread.id))
    const during = await orch.send('msg-b', false, { threadId: thread.id })
    expect(during.queued).toBe(true)
    expect(inFlight).toBe(0)

    gate.resolve()
    const result = await remote
    expect(result.error).toBeUndefined()
    await waitFor(() => chatCalls.length === 2 && settled(thread.id))
    expect(chatCalls[1]).toContain('msg-b')
    expect(maxInFlight).toBe(1)
  }, 30_000)

  it('runs a phone message that waited for a turn which is still settling', async () => {
    const thread = store.createThread('F')
    const realExecute = (orch as any).executeTurn.bind(orch)
    const running = deferred()
    chatGate = running.promise
    // Everything of the first turn is done but the end of its admission.
    const settling = deferred()
    const settle = deferred()
    ;(orch as any).executeTurn = async (...args: unknown[]) => {
      const response = await realExecute(...args)
      settling.resolve()
      await settle.promise
      return response
    }

    const first = orch.send('from-window', false, { threadId: thread.id })
    await waitFor(() => chatCalls.length === 1)
    const phone = await sendFromPhone(thread.id, 'from-phone')
    running.resolve()
    await settling.promise
    // Time for a phone message that was let in too early to be answered.
    await new Promise((r) => setTimeout(r, 50))
    settle.resolve()

    await first
    expect(await phone.answer).toEqual({ text: 'reply', silent: false })
    expect(chatCalls).toHaveLength(2)
    expect(maxInFlight).toBe(1)
  }, 30_000)

  it('queues a phone message when the thread still works after the wait, and runs it once the thread is free', async () => {
    const thread = store.createThread('H')
    ;(orch as any).remoteWaitMs = 50
    const gate = deferred()
    chatGate = gate.promise
    const first = orch.send('msg-a', false, { threadId: thread.id })
    await waitFor(() => chatCalls.length === 1)
    expect(await orch.runRemoteTurn(thread.id, 'from-the-phone', store)).toMatchObject({ status: 'queued' })
    expect(orch.listQueue(thread.id).map((item) => item.content)).toEqual(['from-the-phone'])
    gate.resolve()
    await first
    await waitFor(() => chatCalls.length === 2 && settled(thread.id))
    expect(chatCalls[1]).toContain('from-the-phone')

    // Something other than a turn holds the thread.
    const lease = executionLease.tryAcquireExecutionLease(store.getThreadDir(thread.id), { source: 'git-operation' })!
    expect(await orch.runRemoteTurn(thread.id, 'during-git', store)).toMatchObject({ status: 'queued' })
    executionLease.releaseExecutionLeaseHandle(lease)
    await waitFor(() => chatCalls.length === 3 && settled(thread.id))
    expect(chatCalls[2]).toContain('during-git')
  })

  it('queues a phone message that gets the thread as a queued message starts', async () => {
    const thread = store.createThread('G')
    const running = deferred()
    chatGate = running.promise
    const first = orch.send('msg-1', false, { threadId: thread.id })
    await waitFor(() => chatCalls.length === 1)
    expect((await orch.send('msg-2', false, { threadId: thread.id })).queued).toBe(true)
    const phone = await sendFromPhone(thread.id, 'msg-3')

    // The first turn's end hands the thread to the phone message and starts the queued one in the same step.
    running.resolve()
    await first
    expect(await phone.answer).toMatchObject({ status: 'queued' })
    await waitFor(() => chatCalls.length === 3 && settled(thread.id))
    expect(chatCalls[1]).toContain('msg-2')
    expect(chatCalls[2]).toContain('msg-3')
    expect(maxInFlight).toBe(1)
  }, 30_000)
})
