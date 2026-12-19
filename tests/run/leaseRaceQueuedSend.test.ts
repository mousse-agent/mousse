// A message sent while other work holds the thread's execution lease (a git operation, a workspace restore, a peer
// process) waits in the queue and runs once, as soon as the lease is free: no restart, no Send now.
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectManager } from '../../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../../src/mms/data/ThreadDataStore'
import { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
import { DEFAULT_MAX_TURNS } from '../../src/mms/run/EffectWorker'
import { holdQueueAfterStop, listPendingQueue } from '../../src/mms/queue/ThreadMessageQueue'
import { mutateDurableQueue } from '../../src/mms/queue/durableQueue'
import {
  getExecutionLeasePath,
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

  it('runs once as soon as background work in this process releases the lease', async () => {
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
    await waitFor(() => listPendingQueue(store.loadMessageQueue(thread.id)).length === 0, 'an empty queue', 2_000)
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
      expect(store.loadMessageQueue(thread.id)).toEqual([])
    } finally {
      releaseExecutionLeaseHandle(lease)
    }
    await expect(sending).resolves.toMatchObject({ message: 'ok' })
    expect(ran('LEASE-BOUND')).toBe(1)
    expect(store.loadMessageQueue(thread.id)).toEqual([])
  })

  it('runs a lease-race message first in a queue a Stop holds, and never marks it held', async () => {
    const thread = store.createThread('Lease race after Stop')
    orch.enqueueForThread(thread.id, 'HELD-OLD queued before the Stop')
    mutateDurableQueue(store, thread.id, holdQueueAfterStop)
    const lease = tryAcquireExecutionLease(store.getThreadDir(thread.id), { source: 'workspace-restore' })!

    const result = await orch.send('LEASE-S sent after the Stop', false, { threadId: thread.id })
    expect(result.queueItem?.source).toBe('lease-race')
    expect(store.loadMessageQueue(thread.id).find((item) => item.id === result.queueItem?.id)?.heldAfterStop).toBeUndefined()

    releaseExecutionLeaseHandle(lease)
    await waitFor(() => ran('LEASE-S') === 1, 'the lease-race message to run without Send now', 2_000)
    await settle(100)
    expect(prompts()[0]).toContain('LEASE-S')
    expect(ran('LEASE-S')).toBe(1)
  })

  it('runs once when another process held the lease and releases it', async () => {
    const thread = store.createThread('Lease race across processes')
    const leasePath = getExecutionLeasePath(store.getThreadDir(thread.id))
    const now = new Date().toISOString()
    // A live peer (this test's parent process) owns the lease, as the app's other process would.
    writeFileSync(leasePath, JSON.stringify({ pid: process.ppid, token: 'peer-token', processInstanceId: 'peer-instance', acquiredAt: now, heartbeatAt: now, source: 'git-operation' }))
    // The peer took the lease after this send looked: the send loses the race at the lease itself.
    const peek = vi.spyOn(orch, 'isThreadLeaseHeldExternally').mockReturnValue(false)
    const raced = await orch.send('LEASE-X1 raced', false, { threadId: thread.id })
    expect(raced.queueItem?.source).toBe('lease-race')
    peek.mockRestore()
    // And one sent while the peer visibly holds it.
    const queued = await orch.send('LEASE-X2 behind the peer', false, { threadId: thread.id })
    expect(queued.queued).toBe(true)
    await settle(50)
    expect(adapter.turns).toHaveLength(0)

    unlinkSync(leasePath)
    await waitFor(() => ran('LEASE-X2') === 1, 'both messages to run after the peer released the lease', 5_000)
    await settle(100)
    expect(ran('LEASE-X1')).toBe(1)
    expect(prompts()[0]).toContain('LEASE-X1')
    expect(adapter.turns).toHaveLength(2)
  })

  type LeaseWait = { itemIds: Set<string>; poll: NodeJS.Timeout | null }
  const leaseWaits = (): Map<string, LeaseWait> => (orch as unknown as { leaseWaits: Map<string, LeaseWait> }).leaseWaits
  /** A live peer (this test's parent process) holds the thread's lease, as the app's other process would. */
  const holdAsPeer = (threadId: string): string => {
    const leasePath = getExecutionLeasePath(store.getThreadDir(threadId))
    const now = new Date().toISOString()
    writeFileSync(leasePath, JSON.stringify({ pid: process.ppid, token: 'peer-token', processInstanceId: 'peer-instance', acquiredAt: now, heartbeatAt: now, source: 'cli-turn' }))
    return leasePath
  }

  it('runs nothing a Stop held when the waiting message cannot be moved first', async () => {
    const thread = store.createThread('Lease wait reorder fails')
    orch.enqueueForThread(thread.id, 'HELD-OLD queued before the Stop')
    mutateDurableQueue(store, thread.id, holdQueueAfterStop)
    const lease = tryAcquireExecutionLease(store.getThreadDir(thread.id), { source: 'git-operation' })!
    await orch.send('LEASE-F sent after the Stop', false, { threadId: thread.id })

    const save = store.saveMessageQueue.bind(store)
    let refused = 0
    vi.spyOn(store, 'saveMessageQueue').mockImplementation((threadId, items) => {
      if (threadId === thread.id && listPendingQueue(items)[0]?.content.includes('LEASE-F')) {
        refused++
        throw new Error('the disk is full')
      }
      return save(threadId, items)
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    releaseExecutionLeaseHandle(lease)
    await settle(400)

    expect(refused).toBe(1)
    expect(adapter.turns).toHaveLength(0)
    const pending = listPendingQueue(store.loadMessageQueue(thread.id))
    expect(pending.map((item) => [item.content, item.state, item.heldAfterStop])).toEqual([
      ['HELD-OLD queued before the Stop', 'pending', true],
      ['LEASE-F sent after the Stop', 'pending', undefined]
    ])
  })

  it('stops waiting when the message is removed while the lease is still held', async () => {
    const thread = store.createThread('Lease wait removed')
    const leasePath = holdAsPeer(thread.id)
    const result = await orch.send('LEASE-R removed', false, { threadId: thread.id })
    expect(orch.removeQueuedItem(thread.id, result.queueItem!.id)).not.toBeNull()
    await waitFor(() => !leaseWaits().has(thread.id), 'the wait to end while the peer still holds the lease', 2_000)

    unlinkSync(leasePath)
    await settle(800)
    expect(adapter.turns).toHaveLength(0)
  })

  it('runs nothing a Stop held after a restart that finds the lease free and nothing that waited for it', async () => {
    const thread = store.createThread('Only held at restart')
    orch.enqueueForThread(thread.id, 'HELD-ONLY queued before the Stop')
    mutateDurableQueue(store, thread.id, holdQueueAfterStop)

    await orch.shutdown(5_000)
    orch = createOrchestrator(home, store, [adapter])
    orch.recoverAndDrainPendingQueues()
    orch.scheduleStartupQueueRecovery()
    await settle(400)

    expect(adapter.turns).toHaveLength(0)
    expect(leaseWaits().has(thread.id)).toBe(false)
    const pending = listPendingQueue(store.loadMessageQueue(thread.id))
    expect(pending.map((item) => [item.content, item.heldAfterStop])).toEqual([['HELD-ONLY queued before the Stop', true]])
  })

  it('runs nothing after a restart into a queue a Stop held when a message was only added after the Stop', async () => {
    const thread = store.createThread('Added after the Stop')
    orch.enqueueForThread(thread.id, 'HELD-OLD before the Stop')
    mutateDurableQueue(store, thread.id, holdQueueAfterStop)
    // Queued from another window or computer after the Stop: nothing drains it while the app runs.
    orch.enqueueForThread(thread.id, 'ADDED after the Stop')
    await settle(400)
    expect(adapter.turns).toHaveLength(0)

    await orch.shutdown(5_000)
    orch = createOrchestrator(home, store, [adapter])
    orch.recoverAndDrainPendingQueues()
    orch.scheduleStartupQueueRecovery()
    await settle(600)

    expect(adapter.turns).toHaveLength(0)
    expect(leaseWaits().has(thread.id)).toBe(false)
    const pending = listPendingQueue(store.loadMessageQueue(thread.id))
    expect(pending.map((item) => [item.content, item.heldAfterStop])).toEqual([['HELD-OLD before the Stop', true], ['ADDED after the Stop', undefined]])
  })

  it('runs nothing added after a Stop when another process holds the lease at restart and then lets go', async () => {
    const thread = store.createThread('Added after the Stop, peer at restart')
    orch.enqueueForThread(thread.id, 'HELD-OLD before the Stop')
    mutateDurableQueue(store, thread.id, holdQueueAfterStop)
    orch.enqueueForThread(thread.id, 'ADDED after the Stop')

    await orch.shutdown(5_000)
    const leasePath = holdAsPeer(thread.id)
    orch = createOrchestrator(home, store, [adapter])
    orch.recoverAndDrainPendingQueues()
    orch.scheduleStartupQueueRecovery()
    await settle(200)
    expect(leaseWaits().has(thread.id)).toBe(false)

    unlinkSync(leasePath)
    await settle(800)
    expect(adapter.turns).toHaveLength(0)
    expect(listPendingQueue(store.loadMessageQueue(thread.id)).map((item) => item.content)).toEqual(['HELD-OLD before the Stop', 'ADDED after the Stop'])
  })

  it('starts the threads whose lease wait began at startup up to the turn limit, one turn per thread, and runs them all', async () => {
    // Every thread has a Stop-held queue and a message that waited for the lease of the old process.
    const threads = Array.from({ length: 5 }, (_, index) => store.createThread(`Startup lease wait ${index}`))
    const now = new Date().toISOString()
    for (const [index, thread] of threads.entries()) {
      orch.enqueueForThread(thread.id, `HELD-OLD-${index}`)
      mutateDurableQueue(store, thread.id, holdQueueAfterStop)
      const leasePath = getExecutionLeasePath(store.getThreadDir(thread.id))
      writeFileSync(leasePath, JSON.stringify({ pid: process.ppid, token: `old-${index}`, processInstanceId: 'old-instance', acquiredAt: now, heartbeatAt: now, source: 'git-operation' }))
      await orch.send(`LEASE-C${index}`, false, { threadId: thread.id })
      writeFileSync(leasePath, JSON.stringify({ pid: 2_147_000_124, token: `old-${index}`, processInstanceId: 'old-instance', acquiredAt: now, heartbeatAt: now, source: 'git-operation' }))
    }
    await orch.shutdown(5_000)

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

  it('waits for the lease when another process takes it between the startup look and the startup drain', async () => {
    const thread = store.createThread('Lease taken before the startup drain')
    orch.enqueueForThread(thread.id, 'LEASE-PU queued before the restart')

    await orch.shutdown(5_000)
    orch = createOrchestrator(home, store, [adapter])
    // The startup look finds the lease free and schedules the drain; a peer takes the lease before the drain runs.
    type Internals = { considerStartupDrain: (threadId: string) => void }
    const internals = orch as unknown as Internals
    const consider = internals.considerStartupDrain.bind(orch)
    let leasePath = ''
    vi.spyOn(internals, 'considerStartupDrain').mockImplementation((threadId) => {
      consider(threadId)
      if (threadId === thread.id) leasePath = holdAsPeer(thread.id)
    })
    orch.recoverAndDrainPendingQueues()
    expect(leasePath).not.toBe('')
    await settle(800)
    expect(adapter.turns).toHaveLength(0)
    expect(leaseWaits().get(thread.id)?.poll).not.toBeNull()

    unlinkSync(leasePath)
    await waitFor(() => ran('LEASE-PU') === 1, 'the message to run once the peer released the lease', 3_000)
    await settle(300)
    expect(ran('LEASE-PU')).toBe(1)
    expect(listPendingQueue(store.loadMessageQueue(thread.id))).toHaveLength(0)
    expect(leaseWaits().has(thread.id)).toBe(false)
  })

  it('waits for the lease when another process takes it between the startup drain look and its claim', async () => {
    const thread = store.createThread('Lease taken before the startup claim')
    orch.enqueueForThread(thread.id, 'LEASE-CL queued before the restart')

    await orch.shutdown(5_000)
    orch = createOrchestrator(home, store, [adapter])
    // The startup drain finds the lease free and goes to claim; a peer takes the lease before the claim.
    type Drain = (session: unknown, opts?: { managedByStartup?: boolean }) => void
    const internals = orch as unknown as { scheduleQueueDrain: Drain }
    const drain = internals.scheduleQueueDrain.bind(orch)
    let leasePath = ''
    vi.spyOn(internals, 'scheduleQueueDrain').mockImplementation((session, opts) => {
      if (opts?.managedByStartup && !leasePath) leasePath = holdAsPeer(thread.id)
      drain(session, opts)
    })
    // The app's start runs only this pass: no later look finds the peer and waits for it.
    orch.scheduleStartupQueueRecovery()
    await waitFor(() => leasePath !== '', 'the startup drain', 2_000)
    await settle(800)
    expect(adapter.turns).toHaveLength(0)
    expect(leaseWaits().get(thread.id)?.poll).not.toBeNull()

    unlinkSync(leasePath)
    await waitFor(() => ran('LEASE-CL') === 1, 'the message to run once the peer released the lease', 3_000)
    await settle(300)
    expect(ran('LEASE-CL')).toBe(1)
    expect(listPendingQueue(store.loadMessageQueue(thread.id))).toHaveLength(0)
    expect(leaseWaits().has(thread.id)).toBe(false)
  })

  it('marks a send and a handed-back claim that lost the lease to work in this process, and runs each once after the release', async () => {
    const thread = store.createThread('Lease lost to a local git operation')
    const lease = tryAcquireExecutionLease(store.getThreadDir(thread.id), { source: 'git-operation' })!
    expect(lease).not.toBeNull()
    try {
      // A drain claims a queued message; its turn loses the lease and hands the claim back.
      const claimed = orch.enqueueForThread(thread.id, 'MARK-CLAIM drained during the git operation')!
      const internals = orch as unknown as { scheduleQueueDrain: (session: unknown) => void }
      internals.scheduleQueueDrain(orch.getOrCreateSession(thread.id))
      const onDisk = (id: string) => store.loadMessageQueue(thread.id).find((item) => item.id === id)
      await waitFor(() => onDisk(claimed.id)?.state === 'pending' && onDisk(claimed.id)?.waitsForLease === true, 'the handed-back claim to be marked', 2_000)
      // A send while the git operation holds the lease.
      const sent = await orch.send('MARK-SEND sent during the git operation', false, { threadId: thread.id })
      expect(sent.queued).toBe(true)
      expect(onDisk(sent.queueItem!.id)?.waitsForLease).toBe(true)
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
    expect(listPendingQueue(store.loadMessageQueue(thread.id))).toHaveLength(0)
    expect(leaseWaits().has(thread.id)).toBe(false)
  })

  it('stops waiting while another process still holds the lease once a Stop held the message', async () => {
    const thread = store.createThread('Lease wait held while polling')
    const leasePath = holdAsPeer(thread.id)
    await orch.send('LEASE-W behind the peer', false, { threadId: thread.id })
    expect(leaseWaits().get(thread.id)?.poll).not.toBeNull()

    mutateDurableQueue(store, thread.id, holdQueueAfterStop)
    await waitFor(() => !leaseWaits().has(thread.id), 'the poll to end while the peer still holds the lease', 2_000)

    unlinkSync(leasePath)
    await settle(800)
    expect(adapter.turns).toHaveLength(0)
    const pending = listPendingQueue(store.loadMessageQueue(thread.id))
    expect(pending.map((item) => [item.content, item.heldAfterStop])).toEqual([['LEASE-W behind the peer', true]])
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
    session.turnAdmitted = false
    await waitFor(() => ran('LEASE-AD') === 1, 'the message to run after the admitted turn failed', 2_000)
    await settle(100)
    expect(ran('LEASE-AD')).toBe(1)
    expect(leaseWaits().has(thread.id)).toBe(false)
  })
})
