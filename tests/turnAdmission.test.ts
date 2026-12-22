/**
 * A thread admits exactly one main turn at a time. Admission is taken synchronously and held
 * until the whole turn (including the post-turn phase) settles, and queued messages still
 * drain afterwards.
 */
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isExecutionLeaseHeld } from '../src/mms/queue/ThreadExecutionLease'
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
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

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
    expect(isExecutionLeaseHeld(store.getThreadDir(thread.id))).toBe(false)
  }, 30_000)

  it('queues a send that arrives while a remote turn is admitted, and clears admission afterwards', async () => {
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
    // Remote turns never chain queue drains; the queued message stays durable for the next drain.
    expect(maxInFlight).toBe(1)
    expect(chatCalls).toHaveLength(1)
    expect(orch.isActiveTurnRunning(thread.id)).toBe(false)
  }, 30_000)
})
