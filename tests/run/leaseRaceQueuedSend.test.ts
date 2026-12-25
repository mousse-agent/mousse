// A message sent while other work holds the thread's execution lease (a git operation, a workspace
// restore) waits in the queue and runs once, as soon as the lease is free: no restart, no Send now.
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectManager } from '../../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../../src/mms/data/ThreadDataStore'
import { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
import { DEFAULT_MAX_TURNS } from '../../src/mms/run/EffectWorker'
import { holdQueueAfterStop, listPendingQueue, mergeSettleNotice } from '../../src/mms/queue/ThreadMessageQueue'
import type { RunEngine } from '../../src/mms/run/RunEngine'
import {
  releaseExecutionLeaseHandle,
  tryAcquireExecutionLease
} from '../../src/mms/queue/ThreadExecutionLease'
import * as executionLease from '../../src/mms/queue/ThreadExecutionLease'
import { piAdapter, waitFor, type ScriptedAdapter } from './phase6Fixture'
import { createOrchestrator } from './testOrchestrator'

describe('a send that lost the race for the thread lease', () => {
  let home: string
  let store: ThreadDataStore
  let orch: OrchestratorService
  let adapter: ScriptedAdapter
  /** The orchestrator's queue, in its run database (`createOrchestrator` keeps one database per store, across restarts). */
  const queue = () => (orch as unknown as { runEngine: RunEngine }).runEngine.queue

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-lease-race-'))
    // Each test's threads live in its own home: a restart recovers only this test's queues.
    store = new ThreadDataStore(new ProjectManager(), home)
    adapter = piAdapter(() => 'ok')
    orch = createOrchestrator(home, store, [adapter])
    orch.setPersistCallback((threadId) => {
      if (!threadId) return
      const existing = store.loadThreadData(threadId)
      store.saveThreadData(threadId, {
        messages: orch.getMessages(threadId),
        agents: existing.agents,
        tasks: existing.tasks,
        contextState: orch.getContextStateForSave(threadId)
      })
    })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await orch.shutdown(5_000)
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  const prompts = (): string[] => adapter.turns.map((turn) => turn.prompt)
  const ran = (text: string): number => prompts().filter((prompt) => prompt.includes(text)).length
  const settle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

  it('runs once as soon as background work releases the lease', async () => {
    const thread = store.createThread('Lease race')
    const lease = tryAcquireExecutionLease(store.getThreadDir(thread.id), { source: 'agent-workspace' })!
    expect(lease).not.toBeNull()

    const result = await orch.send('LEASE-A while the job runs', false, { threadId: thread.id })
    expect(result.queued).toBe(true)
    expect(result.queueItem?.source).toBe('lease-race')
    expect(result.queueItem?.heldAfterStop).toBeUndefined()
    await settle(50)
    expect(adapter.turns).toHaveLength(0)

    releaseExecutionLeaseHandle(lease)
    await waitFor(() => ran('LEASE-A') === 1, 'the queued message to run after the lease is released', 2_000)
    await waitFor(() => listPendingQueue(queue().list(thread.id)).length === 0, 'an empty queue', 2_000)
    await settle(100)
    expect(ran('LEASE-A')).toBe(1)
    expect(adapter.turns).toHaveLength(1)
  })

  it('starts a bound first send once the writer that raced it releases the lease', async () => {
    const thread = store.createThread('New Chat', undefined, undefined, { started: true, firstSendPending: true })
    const directory = store.getThreadDir(thread.id)
    const lease = tryAcquireExecutionLease(directory, { source: 'git-operation' })!
    let missedLease!: () => void
    const firstAttempt = new Promise<void>((resolve) => { missedLease = resolve })
    const tryAcquire = executionLease.tryAcquireExecutionLease
    vi.spyOn(executionLease, 'tryAcquireExecutionLease').mockImplementation((...args) => {
      const handle = tryAcquire(...args)
      if (args[0] === directory && !handle) missedLease()
      return handle
    })
    const sending = orch.send('LEASE-BOUND first message', false, { threadId: thread.id, refuseQueue: true })
    void sending.catch(() => undefined)
    try {
      await firstAttempt
      expect(adapter.turns).toHaveLength(0)
      expect(queue().list(thread.id)).toEqual([])
    } finally {
      releaseExecutionLeaseHandle(lease)
    }
    await expect(sending).resolves.toMatchObject({ message: 'ok' })
    expect(ran('LEASE-BOUND')).toBe(1)
    expect(queue().list(thread.id)).toEqual([])
  })

  it('runs a lease-race message first in a queue a Stop holds, and never marks it held', async () => {
    const thread = store.createThread('Lease race after Stop')
    orch.enqueueForThread(thread.id, 'HELD-OLD queued before the Stop', { starter: 'local' })
    queue().mutate(thread.id, holdQueueAfterStop)
    const lease = tryAcquireExecutionLease(store.getThreadDir(thread.id), { source: 'workspace-restore' })!

    const result = await orch.send('LEASE-S sent after the Stop', false, { threadId: thread.id })
    expect(result.queueItem?.source).toBe('lease-race')
    expect(queue().list(thread.id).find((item) => item.id === result.queueItem?.id)?.heldAfterStop).toBeUndefined()

    releaseExecutionLeaseHandle(lease)
    await waitFor(() => ran('LEASE-S') === 1, 'the lease-race message to run without Send now', 2_000)
    await settle(100)
    expect(prompts()[0]).toContain('LEASE-S')
    expect(ran('LEASE-S')).toBe(1)
  })

  const leaseWaits = (): Map<string, unknown> => (orch as unknown as { leaseWaits: Map<string, unknown> }).leaseWaits
  const hold = (threadId: string) => tryAcquireExecutionLease(store.getThreadDir(threadId), { source: 'git-operation' })!

  it('runs nothing when the message was removed while the lease was held', async () => {
    const thread = store.createThread('Lease wait removed')
    const lease = hold(thread.id)
    const result = await orch.send('LEASE-R removed', false, { threadId: thread.id })
    expect(orch.removeQueuedItem(thread.id, result.queueItem!.id)).not.toBeNull()

    releaseExecutionLeaseHandle(lease)
    await waitFor(() => !leaseWaits().has(thread.id), 'the wait to end', 2_000)
    await settle(100)
    expect(adapter.turns).toHaveLength(0)
  })

  it('runs the next message when the first one that waited for the lease was removed', async () => {
    const thread = store.createThread('Lease wait first removed')
    const lease = hold(thread.id)
    const first = orch.enqueueForThread(thread.id, 'LEASE-R1 removed', { starter: 'local' })
    await orch.send('LEASE-R2 behind it', false, { threadId: thread.id, forceQueue: true })
    orch.drainAfterAnswer(thread.id)
    await waitFor(() => leaseWaits().has(thread.id) && queue().list(thread.id).every((item) => item.state === 'pending'), 'the wait for the lease', 2_000)
    expect(orch.removeQueuedItem(thread.id, first.id)).not.toBeNull()

    releaseExecutionLeaseHandle(lease)
    await waitFor(() => ran('LEASE-R2') === 1, 'the message behind the removed one to run', 2_000)
    expect(adapter.turns).toHaveLength(1)
  })

  it('runs nothing a Stop held after a restart that finds the lease free and nothing that waited for it', async () => {
    const thread = store.createThread('Only held at restart')
    orch.enqueueForThread(thread.id, 'HELD-ONLY queued before the Stop', { starter: 'local' })
    queue().mutate(thread.id, holdQueueAfterStop)

    await orch.shutdown(5_000)
    orch = createOrchestrator(home, store, [adapter])
    orch.recoverAndDrainPendingQueues()
    orch.scheduleStartupQueueRecovery()
    await settle(400)

    expect(adapter.turns).toHaveLength(0)
    expect(leaseWaits().has(thread.id)).toBe(false)
    const pending = listPendingQueue(queue().list(thread.id))
    expect(pending.map((item) => [item.content, item.heldAfterStop])).toEqual([['HELD-ONLY queued before the Stop', true]])
  })

  it('runs a message only added after a Stop once it restarts, then what the Stop held', async () => {
    const thread = store.createThread('Added after the Stop')
    orch.enqueueForThread(thread.id, 'HELD-OLD before the Stop', { starter: 'local' })
    queue().mutate(thread.id, holdQueueAfterStop)
    // Queued by another program after the Stop, which never held it: nothing asks for it to run while the app runs.
    orch.enqueueForThread(thread.id, 'ADDED after the Stop', { starter: 'local' })
    await settle(400)
    expect(adapter.turns).toHaveLength(0)

    await orch.shutdown(5_000)
    orch = createOrchestrator(home, store, [adapter])
    orch.recoverAndDrainPendingQueues()
    orch.scheduleStartupQueueRecovery()
    await waitFor(() => adapter.turns.length >= 2 && listPendingQueue(queue().list(thread.id)).length === 0, 'the queue to drain', 5_000)
    expect(prompts().map((prompt) => prompt.slice(0, 5))).toEqual(['ADDED', 'HELD-'])
  })

  it('runs a message added after a Stop and one that lost the lease in the order they came after a restart, then what the Stop held', async () => {
    const thread = store.createThread('Added before the lease race')
    orch.enqueueForThread(thread.id, 'HELD-A before the Stop', { starter: 'local' })
    queue().mutate(thread.id, holdQueueAfterStop)
    orch.enqueueForThread(thread.id, 'ADDED-B after the Stop', { starter: 'local' })
    const lease = hold(thread.id)
    await orch.send('LEASE-C while the job runs', false, { threadId: thread.id })
    expect(listPendingQueue(queue().list(thread.id)).map((item) => item.content.slice(0, 7))).toEqual(['HELD-A ', 'ADDED-B', 'LEASE-C'])

    await orch.shutdown(5_000)
    orch = createOrchestrator(home, store, [adapter])
    orch.recoverAndDrainPendingQueues()
    orch.scheduleStartupQueueRecovery()
    releaseExecutionLeaseHandle(lease)
    await waitFor(() => adapter.turns.length >= 3 && listPendingQueue(queue().list(thread.id)).length === 0, 'the queue to drain', 5_000)
    expect(prompts().map((prompt) => prompt.slice(0, 7))).toEqual(['ADDED-B', 'LEASE-C', 'HELD-A '])
  })

  it('starts the threads whose lease wait began at startup up to the turn limit, one turn per thread, and runs them all', async () => {
    // Every thread has a Stop-held queue and a message that waited for the lease of the old process.
    const threads = Array.from({ length: 5 }, (_, index) => store.createThread(`Startup lease wait ${index}`))
    const leases = threads.map((thread) => hold(thread.id))
    for (const [index, thread] of threads.entries()) {
      orch.enqueueForThread(thread.id, `HELD-OLD-${index}`, { starter: 'local' })
      queue().mutate(thread.id, holdQueueAfterStop)
      await orch.send(`LEASE-C${index}`, false, { threadId: thread.id })
    }
    await orch.shutdown(5_000)
    leases.forEach(releaseExecutionLeaseHandle)

    let running = 0
    const active = new Map<string, number>()
    const mostAtOnce = new Map<string, number>()
    const gates: Array<() => void> = []
    const gated = piAdapter((input) => {
      running++
      active.set(input.threadId, (active.get(input.threadId) ?? 0) + 1)
      mostAtOnce.set(input.threadId, Math.max(mostAtOnce.get(input.threadId) ?? 0, active.get(input.threadId)!))
      return new Promise<string>((resolve) => gates.push(() => {
        running--
        active.set(input.threadId, active.get(input.threadId)! - 1)
        resolve('ok')
      }))
    })
    orch = createOrchestrator(home, store, [gated])
    orch.recoverAndDrainPendingQueues()
    orch.scheduleStartupQueueRecovery()
    // Resumed turns start up to the service's turn limit at once (`DEFAULT_MAX_TURNS`); the rest wait their turn.
    const atOnce = Math.min(threads.length, DEFAULT_MAX_TURNS)
    await waitFor(() => gates.length >= atOnce, 'the first startup turns', 5_000)
    await settle(400)
    expect(running).toBe(atOnce)

    // Let every turn end as it comes, until each thread ran its own message and then its held one.
    const deadline = Date.now() + 10_000
    while (gated.turns.length < 10 || running > 0) {
      if (Date.now() > deadline) throw new Error(`timed out with ${gated.turns.length} turns`)
      gates.splice(0).forEach((open) => open())
      await settle(20)
    }
    await settle(200)
    // Every message ran once: each thread's own message, then its held one, never two turns of a thread at once.
    expect(gated.turns).toHaveLength(2 * threads.length)
    for (const [index, thread] of threads.entries()) {
      expect(mostAtOnce.get(thread.id), `thread ${index}`).toBe(1)
      const order = gated.turns.filter((turn) => turn.threadId === thread.id).map((turn) => turn.prompt)
      expect(order).toHaveLength(2)
      expect(order[0]).toContain(`LEASE-C${index}`)
      expect(order[1]).toContain(`HELD-OLD-${index}`)
    }
  }, 20_000)

  it('waits for the lease when something takes it between the startup drain look and its claim', async () => {
    const thread = store.createThread('Lease taken before the startup claim')
    orch.enqueueForThread(thread.id, 'LEASE-CL queued before the restart', { starter: 'local' })

    await orch.shutdown(5_000)
    orch = createOrchestrator(home, store, [adapter])
    const claims = vi.spyOn(executionLease, 'tryAcquireExecutionLease')
    // The startup drain finds the lease free and goes to claim; a git operation takes the lease before the claim.
    type Drain = (session: unknown, opts?: { onSettled?: () => void }) => void
    const internals = orch as unknown as { scheduleQueueDrain: Drain }
    const drain = internals.scheduleQueueDrain.bind(orch)
    let lease: ReturnType<typeof hold> | undefined
    vi.spyOn(internals, 'scheduleQueueDrain').mockImplementation((session, opts) => {
      if (opts?.onSettled && !lease) {
        lease = hold(thread.id)
        claims.mockClear()
      }
      drain(session, opts)
    })
    // The app's start runs only this pass: no later look finds the lease held and waits for it.
    orch.scheduleStartupQueueRecovery()
    await waitFor(() => lease !== undefined, 'the startup drain', 2_000)
    await settle(200)
    expect(adapter.turns).toHaveLength(0)
    expect(leaseWaits().has(thread.id)).toBe(true)
    // It is tried once, then waits: nothing claims it again while the lease is held.
    expect(claims).toHaveBeenCalledTimes(1)

    releaseExecutionLeaseHandle(lease!)
    await waitFor(() => ran('LEASE-CL') === 1, 'the message to run once the lease is released', 3_000)
    await settle(300)
    expect(ran('LEASE-CL')).toBe(1)
    expect(listPendingQueue(queue().list(thread.id))).toHaveLength(0)
    expect(leaseWaits().has(thread.id)).toBe(false)
  })

  it('does not claim a message again while the lease is held when a held notice waits before it', async () => {
    const thread = store.createThread('Held notice first')
    queue().mutate(thread.id, (items) => mergeSettleNotice(items, {
      threadId: thread.id,
      item: { watchId: 'w1', threadId: 'other', runId: 'r1', event: 'ended', status: 'completed', title: 'Other', cut: false },
      text: 'NOTICE', hops: 1, held: true
    }).items)
    const lease = hold(thread.id)
    const sent = await orch.send('LEASE-N behind a held notice', false, { threadId: thread.id })
    expect(listPendingQueue(queue().list(thread.id)).map((item) => item.id).indexOf(sent.queueItem!.id)).toBe(1)
    const claims = vi.spyOn(executionLease, 'tryAcquireExecutionLease')
    const internals = orch as unknown as { scheduleQueueDrain: (session: unknown) => void }
    for (let round = 0; round < 3; round += 1) {
      internals.scheduleQueueDrain(orch.getOrCreateSession(thread.id))
      await settle(50)
    }
    expect(claims).not.toHaveBeenCalled()

    releaseExecutionLeaseHandle(lease)
    await waitFor(() => ran('LEASE-N') === 1, 'the message to run once the lease is released', 3_000)
  })

  it('shows a send and a handed-back claim that lost the lease as waiting for it, and runs each once after the release', async () => {
    const thread = store.createThread('Lease lost to a local git operation')
    const lease = tryAcquireExecutionLease(store.getThreadDir(thread.id), { source: 'git-operation' })!
    expect(lease).not.toBeNull()
    try {
      // A drain claims a queued message; its turn loses the lease and hands the claim back.
      const claimed = orch.enqueueForThread(thread.id, 'MARK-CLAIM drained during the git operation', { starter: 'local' })!
      const internals = orch as unknown as { scheduleQueueDrain: (session: unknown) => void }
      internals.scheduleQueueDrain(orch.getOrCreateSession(thread.id))
      const shown = (id: string) => orch.listQueue(thread.id).find((item) => item.id === id)
      await waitFor(() => shown(claimed.id)?.waitsFor === 'lease', 'the handed-back claim to wait for the lease', 2_000)
      // A send while the git operation holds the lease.
      const sent = await orch.send('MARK-SEND sent during the git operation', false, { threadId: thread.id })
      expect(sent.queued).toBe(true)
      expect(shown(sent.queueItem!.id)?.waitsFor).toBe('lease')
      // Said from the live wait: nothing of it is saved.
      expect(JSON.stringify(queue().list(thread.id))).not.toContain('lease"')
      await settle(100)
      expect(adapter.turns).toHaveLength(0)
    } finally {
      releaseExecutionLeaseHandle(lease)
    }

    await waitFor(() => ran('MARK-CLAIM') === 1 && ran('MARK-SEND') === 1, 'both messages to run after the release', 3_000)
    await settle(300)
    expect(ran('MARK-CLAIM')).toBe(1)
    expect(ran('MARK-SEND')).toBe(1)
    expect(adapter.turns).toHaveLength(2)
    expect(listPendingQueue(queue().list(thread.id))).toHaveLength(0)
    expect(leaseWaits().has(thread.id)).toBe(false)
  })

  it('leaves the message for the person when a Stop held it while the lease was held', async () => {
    const thread = store.createThread('Lease wait held by a Stop')
    const lease = hold(thread.id)
    await orch.send('LEASE-W behind the lease', false, { threadId: thread.id })
    expect(leaseWaits().has(thread.id)).toBe(true)
    queue().mutate(thread.id, holdQueueAfterStop)

    releaseExecutionLeaseHandle(lease)
    await waitFor(() => !leaseWaits().has(thread.id), 'the wait to end', 2_000)
    await settle(100)
    expect(adapter.turns).toHaveLength(0)
    const pending = listPendingQueue(queue().list(thread.id))
    expect(pending.map((item) => [item.content, item.heldAfterStop])).toEqual([['LEASE-W behind the lease', true]])
  })

  it('runs the message when a turn admitted meanwhile ends before it takes the lease', async () => {
    const thread = store.createThread('Lease wait admitted turn fails')
    const lease = tryAcquireExecutionLease(store.getThreadDir(thread.id), { source: 'git-operation' })!
    await orch.send('LEASE-AD while a turn is set up', false, { threadId: thread.id })

    // A turn of the thread is being set up when the lease is released.
    const session = orch.getOrCreateSession(thread.id)
    session.turnAdmitted = true
    releaseExecutionLeaseHandle(lease)
    await settle(100)
    expect(adapter.turns).toHaveLength(0)
    expect(leaseWaits().has(thread.id)).toBe(true)

    // It fails while it is set up, before it takes the lease: no release follows.
    ;(orch as unknown as { endAdmission: (session: unknown) => void }).endAdmission(session)
    await waitFor(() => ran('LEASE-AD') === 1, 'the message to run after the admitted turn failed', 2_000)
    await settle(100)
    expect(ran('LEASE-AD')).toBe(1)
    expect(leaseWaits().has(thread.id)).toBe(false)
  })
})
