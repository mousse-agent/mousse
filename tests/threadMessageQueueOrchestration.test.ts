// Queue behaviour through a bare OrchestratorService with a scripted model.
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { enqueueMessage, listPendingQueue } from '../src/mms/queue/ThreadMessageQueue'
import {
  claimNextNormalDurable,
  mutateDurableQueue,
  reclaimAbandonedClaimsDurable
} from '../src/mms/queue/durableQueue'
import { OrchestratorService } from '../src/mms/orchestrator/OrchestratorService'
import { ResourceLifecycleError } from '../src/mms/lifecycle/ResourceLifecycleStore'
import { piAdapter } from './run/phase6Fixture'
import { createOrchestrator } from './run/testOrchestrator'
import { testHarness } from '../src/mms/run/testkit/harness'
import { getExecutionLeasePath } from '../src/mms/queue/ThreadExecutionLease'

describe('OrchestratorService concurrent threads and queue', () => {
  let home: string
  let store: ThreadDataStore
  let orch: OrchestratorService

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-orch-'))
    process.env.MOUSSE_HOME = home
    store = new ThreadDataStore(new ProjectManager())
    orch = createOrchestrator(home, store)
  })

  /** Turns run on a scripted pi adapter; `reply` answers each. */
  function scriptTurns(reply: Parameters<typeof piAdapter>[0]): void {
    orch.setHarness(testHarness({ adapters: [piAdapter(reply)], profileHome: home }))
  }

  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  it('stacks same-thread sends FIFO when busy instead of throwing', async () => {
    const thread = store.createThread('Busy')
    orch.bindThread(thread.id, [], undefined, [])

    // Simulate an active turn without invoking the LLM.
    const session = orch.getOrCreateSession(thread.id)
    session.activeTurn = { abort: new AbortController(), pendingSteer: [] }

    const result = await orch.send('hello while busy', false, { threadId: thread.id })
    expect(result.queued).toBe(true)
    expect(result.queueItem?.content).toBe('hello while busy')
    expect(orch.listQueue(thread.id)).toHaveLength(1)

    const second = await orch.send('second', false, { threadId: thread.id, clientRequestId: 'req-second' })
    expect(second.queued).toBe(true)
    // The window that sent it tells it from the copy it shows by the id it gave the send.
    expect(second.queueItem?.clientRequestId).toBe('req-second')
    expect(orch.listQueue(thread.id).find((item) => item.content === 'second')?.clientRequestId).toBe('req-second')
    expect(orch.listQueue(thread.id).map((i) => i.content)).toEqual([
      'hello while busy',
      'second'
    ])
  })

  it('isolates two threads with no cross-talk on messages or queue', async () => {
    const t1 = store.createThread('T1')
    const t2 = store.createThread('T2')
    orch.bindThread(t1.id, [], undefined, [])
    const s1 = orch.getOrCreateSession(t1.id)
    s1.messages.push({
      id: 'm1',
      role: 'user',
      content: 'thread-one',
      timestamp: new Date().toISOString()
    })
    s1.activeTurn = { abort: new AbortController(), pendingSteer: [] }

    orch.enqueueForThread(t1.id, 'q1')
    orch.enqueueForThread(t2.id, 'q2')

    expect(orch.getMessages(t1.id).map((m) => m.content)).toEqual(['thread-one'])
    expect(orch.getMessages(t2.id)).toEqual([])
    expect(orch.listQueue(t1.id).map((i) => i.content)).toEqual(['q1'])
    expect(orch.listQueue(t2.id).map((i) => i.content)).toEqual(['q2'])

    // Switch bound thread; t1 turn remains isolated.
    orch.bindThread(t2.id, [], undefined, orch.listQueue(t2.id))
    expect(orch.isTurnActive(t1.id)).toBe(true)
    expect(orch.isTurnActive(t2.id)).toBe(false)
    expect(orch.getMessages(t1.id).map((m) => m.content)).toEqual(['thread-one'])
  })

  it('steers an active turn without replaying as a later queue item', () => {
    const thread = store.createThread('Steer')
    orch.bindThread(thread.id, [], undefined, [])
    const session = orch.getOrCreateSession(thread.id)
    session.activeTurn = { abort: new AbortController(), pendingSteer: [] }

    const item = orch.enqueueForThread(thread.id, 'please prefer tests')
    expect(orch.promoteQueueItemToSteer(thread.id, item.id)).toBe(true)
    expect(session.activeTurn.pendingSteer).toEqual([expect.objectContaining({ text: 'please prefer tests', itemId: item.id })])
    // The promoted item stays visible as `steering` until the turn's steer
    // drain consumes its content, so abort-before-drain can't lose it and
    // the queue pill can show sticky "Steering" state.
    const retained = orch.listQueue(thread.id).find((i) => i.id === item.id)
    expect(retained?.state).toBe('steering')
    const drained = (orch as unknown as { drainSteerForSession: (s: unknown, t: unknown) => { entries: Array<{ text: string; itemId?: string }> } | undefined }).drainSteerForSession(session, session.activeTurn)
    expect(drained?.entries).toEqual([expect.objectContaining({ text: 'please prefer tests', itemId: item.id })])
    // Drain alone is not an acknowledgement: a crash here must leave the steer
    // recoverable. It is removed only after durable steer acceptance is persisted.
    expect(orch.listQueue(thread.id).find((i) => i.id === item.id)?.state).toBe('steering')
    session.messages.push({ id: 'steer-accepted', role: 'user', content: 'please prefer tests', timestamp: new Date().toISOString(), steered: true, steerItemId: item.id, steerAccepted: true })
    store.mutateThreadData(thread.id, () => ({ messages: session.messages }))
    const internals = orch as unknown as { acknowledgeDrainedSteers: (s: unknown) => void }
    internals.acknowledgeDrainedSteers(session)
    expect(orch.listQueue(thread.id).find((i) => i.id === item.id)).toBeUndefined()
  })

  it('does not execute work for a deleted thread and clears its queue', async () => {
    const thread = store.createThread('Delete')
    orch.bindThread(thread.id, [], undefined, [])
    const session = orch.getOrCreateSession(thread.id)
    session.activeTurn = { abort: new AbortController(), pendingSteer: [] }
    orch.enqueueForThread(thread.id, 'should-not-run')

    orch.markThreadDeleted(thread.id)
    expect(orch.listQueue(thread.id)).toHaveLength(0)
    expect(session.activeTurn.abort.signal.aborted).toBe(true)

    await expect(orch.send('after delete', false, { threadId: thread.id })).rejects.toThrow(
      /deleted|not found/i
    )
  })

  it('stop/abort keeps normal queued messages by default', () => {
    const thread = store.createThread('Stop')
    orch.bindThread(thread.id, [], undefined, [])
    const session = orch.getOrCreateSession(thread.id)
    session.activeTurn = { abort: new AbortController(), pendingSteer: [] }
    orch.enqueueForThread(thread.id, 'keep-me')

    expect(orch.abortActiveTurn(thread.id)).toBe(true)
    expect(orch.listQueue(thread.id).map((i) => i.content)).toEqual(['keep-me'])
  })

  it('Send now behind a stopped turn that is still ending puts the message first instead of failing to steer', () => {
    const thread = store.createThread('Stopping')
    orch.bindThread(thread.id, [], undefined, [])
    const session = orch.getOrCreateSession(thread.id)
    session.activeTurn = { abort: new AbortController(), pendingSteer: [] }
    session.turnAdmitted = true
    orch.enqueueForThread(thread.id, 'resume')
    const later = orch.enqueueForThread(thread.id, 'carry on')
    expect(orch.abortActiveTurn(thread.id)).toBe(true)

    expect(orch.promoteQueueItem(thread.id, later.id)).toEqual({ ok: true })
    expect(orch.listQueue(thread.id).map((item) => [item.content, item.state])).toEqual([['carry on', 'pending'], ['resume', 'pending']])
    expect(session.drainAfterSettle).toBe(true)
    // With nothing running at all, Send now is still immediate: the message stays first and its turn is started.
    session.activeTurn = null
    session.turnAdmitted = false
    const drain = vi.spyOn(orch as unknown as { scheduleQueueDrain: (s: unknown) => void }, 'scheduleQueueDrain').mockImplementation(() => {})
    expect(orch.promoteQueueItem(thread.id, later.id)).toEqual({ ok: true })
    expect(orch.listQueue(thread.id).map((item) => item.content)).toEqual(['carry on', 'resume'])
    expect(drain).toHaveBeenCalledTimes(1)
    drain.mockRestore()
  })

  it('Send now while the turn is still being set up puts the message first and joins the turn once it runs', () => {
    const thread = store.createThread('Setting up')
    orch.bindThread(thread.id, [], undefined, [])
    const session = orch.getOrCreateSession(thread.id)
    // Admitted, still setting up: no active turn yet.
    session.turnAdmitted = true
    orch.enqueueForThread(thread.id, 'A')
    orch.enqueueForThread(thread.id, 'B')
    const c = orch.enqueueForThread(thread.id, 'C')

    expect(orch.promoteQueueItem(thread.id, c.id)).toEqual({ ok: true })
    expect(orch.listQueue(thread.id).map((item) => [item.content, item.state])).toEqual([['C', 'pending'], ['A', 'pending'], ['B', 'pending']])
    // A second click changes nothing; nothing waits for the turn's end.
    expect(orch.promoteQueueItem(thread.id, c.id)).toEqual({ ok: true })
    expect(session.steerOnStart).toEqual([c.id])
    expect(session.drainAfterSettle).toBe(false)

    // The turn runs: C joins it at once, shown as sent inside it.
    session.activeTurn = { abort: new AbortController(), pendingSteer: [] }
    ;(orch as unknown as { deliverSteersOnStart: (s: unknown) => void }).deliverSteersOnStart(session)
    expect(session.activeTurn.pendingSteer).toEqual([expect.objectContaining({ text: 'C', itemId: c.id })])
    expect(orch.listQueue(thread.id).map((item) => [item.content, item.state])).toEqual([['C', 'steering'], ['A', 'pending'], ['B', 'pending']])
    expect(orch.getMessages(thread.id).filter((m) => m.role === 'user').map((m) => [m.content, m.steered])).toEqual([['C', true]])
    expect(session.steerOnStart).toEqual([])
  })

  it('a Stop during setup keeps the order of messages sent now: they wait first as sent, nothing joins the stopped turn or runs after it', () => {
    const thread = store.createThread('Stop during setup')
    orch.bindThread(thread.id, [], undefined, [])
    const session = orch.getOrCreateSession(thread.id)
    session.turnAdmitted = true
    orch.enqueueForThread(thread.id, 'A')
    const b = orch.enqueueForThread(thread.id, 'B')
    const c = orch.enqueueForThread(thread.id, 'C')
    expect(orch.promoteQueueItem(thread.id, b.id)).toEqual({ ok: true })
    expect(orch.promoteQueueItem(thread.id, c.id)).toEqual({ ok: true })
    expect(orch.listQueue(thread.id).map((item) => item.content)).toEqual(['B', 'C', 'A'])
    // Stop lands while the turn is still set up; the turn then starts aborted.
    session.abortRequested = true
    session.activeTurn = { abort: new AbortController(), pendingSteer: [] }
    session.activeTurn.abort.abort()
    ;(orch as unknown as { deliverSteersOnStart: (s: unknown) => void }).deliverSteersOnStart(session)
    expect(orch.listQueue(thread.id).map((item) => [item.content, item.state])).toEqual([['B', 'pending'], ['C', 'pending'], ['A', 'pending']])
    // As after a Stop of a running turn: nothing runs them until the person sends again.
    expect(session.drainAfterSettle).toBe(false)
    expect(orch.getMessages(thread.id).filter((m) => m.role === 'user')).toEqual([])
  })

  it('a Stop hides the copy of a sent-now message the turn never read, which then runs once as its own turn', () => {
    const thread = store.createThread('Stop unread')
    orch.bindThread(thread.id, [], undefined, [])
    const session = orch.getOrCreateSession(thread.id)
    session.activeTurn = { abort: new AbortController(), pendingSteer: [] }
    const c = orch.enqueueForThread(thread.id, 'C')
    expect(orch.promoteQueueItem(thread.id, c.id)).toEqual({ ok: true })
    const shown = () => orch.getMessages(thread.id).filter((m) => m.role === 'user' && !m.hidden).map((m) => m.content)
    expect(shown()).toEqual(['C'])

    expect(orch.abortActiveTurn(thread.id)).toBe(true)
    expect(shown()).toEqual([])
    // Still queued, to go first.
    expect(orch.listQueue(thread.id).map((item) => item.content)).toEqual(['C'])
  })

  it('queues a forced send durably with its source label', async () => {
    const thread = store.createThread('ForceQueue')
    orch.bindThread(thread.id, [], undefined, [])
    const result = await orch.send('from-peer', false, {
      threadId: thread.id,
      source: 'cli-peer',
      forceQueue: true
    })
    expect(result.queued).toBe(true)
    expect(result.queueItem?.source).toBe('cli-peer')
    expect(store.loadMessageQueue(thread.id).map((i) => i.content)).toContain('from-peer')
  })

  it('persists external steer intent for the active owner and drops it once', () => {
    const thread = store.createThread('ExternalSteer')
    orch.bindThread(thread.id, [], undefined, [])
    // No local turn — enqueue external steer for peer owner.
    const item = orch.enqueueExternalSteer(thread.id, 'prefer unit tests', { source: 'cli' })
    expect(item).not.toBeNull()
    expect(item!.intent).toBe('steer')
    expect(orch.listQueue(thread.id).find((i) => i.id === item!.id)?.intent).toBe('steer')

    // Active local turn drains external steers via promote/drop path.
    const session = orch.getOrCreateSession(thread.id)
    session.activeTurn = { abort: new AbortController(), pendingSteer: [] }
    expect(orch.steerThread(thread.id, 'local-fast')).toBe(true)
    expect(session.activeTurn.pendingSteer).toEqual([expect.objectContaining({ text: 'local-fast' })])
    expect(session.activeTurn.pendingSteer[0]!.itemId).toBeUndefined()
  })

  it('promotes a queued GUI item for a live external owner', () => {
    const thread = store.createThread('External queue steer')
    orch.bindThread(thread.id, [], undefined, [])
    const item = orch.enqueueForThread(thread.id, 'change direction')
    vi.spyOn(orch, 'isThreadLeaseHeldExternally').mockReturnValue(true)

    expect(orch.promoteQueueItemToSteer(thread.id, item.id)).toBe(true)
    expect(store.loadMessageQueue(thread.id)).toEqual([
      expect.objectContaining({
        id: item.id,
        content: 'change direction',
        intent: 'steer',
        state: 'steering'
      })
    ])
  })

  it('holds the execution lease through final transcript persistence', async () => {
    const thread = store.createThread('Lease lifetime')
    orch.bindThread(thread.id, [], undefined, [])
    let chatCalls = 0
    scriptTurns(() => { chatCalls += 1; return 'complete' })

    const leasePath = getExecutionLeasePath(store.getThreadDir(thread.id))
    const persistedWithLease: boolean[] = []
    orch.setPersistCallback(() => persistedWithLease.push(existsSync(leasePath)))
    // The turn's awaited saves are written off the event loop; the lease is held until each is done, not just sent.
    const awaitedWithLease: boolean[] = []
    orch.setPersistInBackgroundCallback(async () => {
      await new Promise((resolve) => setImmediate(resolve))
      awaitedWithLease.push(existsSync(leasePath))
    })

    await orch.send('run', false, { threadId: thread.id })

    expect(persistedWithLease.length).toBeGreaterThan(0)
    expect(persistedWithLease.every(Boolean)).toBe(true)
    expect(awaitedWithLease.length).toBeGreaterThan(0)
    expect(awaitedWithLease.every(Boolean)).toBe(true)
    expect(existsSync(leasePath)).toBe(false)
    expect(chatCalls).toBe(1)
  })

  it('a turn whose final save fails ends failed, never announced or marked complete', async () => {
    const thread = store.createThread('Final save fails')
    orch.bindThread(thread.id, [], undefined, [])
    scriptTurns(() => 'the answer')
    orch.setPersistCallback(() => undefined)
    // Fails once the reply is in the transcript: the turn's end, not its start.
    orch.setPersistInBackgroundCallback(async (threadId) => {
      await new Promise((resolve) => setImmediate(resolve))
      if (orch.getMessages(threadId).some((message) => message.role === 'assistant' && message.content === 'the answer')) throw new Error('disk full on the final save')
    })
    const responses: unknown[] = []
    orch.on('response', (response) => responses.push(response))

    const result = await orch.send('run', false, { threadId: thread.id })
    expect(result.error?.code).toBe('orchestrator_turn_failed')
    // Not announced, and the run's stored outcome is not a completed turn.
    const runs = (orch as unknown as { runEngine: { listRuns(id: string): Array<{ status: string }> } }).runEngine.listRuns(thread.id)
    expect(runs.map((run) => run.status)).toEqual(['failed'])
    expect(responses).toEqual([])
    expect(existsSync(getExecutionLeasePath(store.getThreadDir(thread.id)))).toBe(false)
  })

  // Once the provider has replied, the turn saves the thread only with awaited saves written off the event loop. A
  // synchronous save there (finishing the reply row, the row a Stop cut, the context the provider reported) would make
  // the loop wait behind other threads' writes. Rows: a reply streamed or handed over whole, and how the turn ends.
  const finished = { content: 'the answer', done: true, incomplete: false }
  const turnEnds = [
    { case: 'a streamed reply', streams: true, end: 'completed', reply: finished },
    { case: 'a reply that never streamed', streams: false, end: 'completed', reply: finished },
    { case: 'a streamed reply a Stop cut', streams: true, end: 'interrupted', reply: { ...finished, incomplete: true } },
    { case: 'a reply a Stop cut before it streamed', streams: false, end: 'interrupted', reply: { ...finished, incomplete: true } },
    { case: 'a streamed reply the provider failed', streams: true, end: 'failed', reply: { content: 'the ans', done: true, incomplete: true } }
  ]

  it.each(turnEnds)('ends a turn on $case with no synchronous save', async ({ streams, end, reply }) => {
    const thread = store.createThread('Turn end')
    orch.bindThread(thread.id, [], undefined, [])
    const syncWrites = vi.spyOn(store, 'mutateThreadData')
    let replied = false
    const adapter = piAdapter(() => {
      if (end === 'interrupted') orch.abortActiveTurn(thread.id)
      replied = true
      syncWrites.mockClear()
      if (end === 'failed') throw new Error('the provider went away')
      return 'the answer'
    })
    if (streams) {
      const startTurn = adapter.startTurn.bind(adapter)
      adapter.startTurn = (input, sink, control, host) => {
        sink.text({ phase: 'start', content: '', contentIndex: 0 })
        sink.text({ phase: 'delta', content: 'the ans', contentIndex: 0 })
        return startTurn(input, sink, control, host)
      }
    }
    orch.setHarness(testHarness({ adapters: [adapter], profileHome: home }))
    const syncSaves: string[] = []
    orch.setPersistCallback(() => { if (replied) syncSaves.push(new Error().stack ?? '') })
    const runStatus = (): string | undefined =>
      (orch as unknown as { runEngine: { listRuns(id: string): Array<{ status: string }> } }).runEngine.listRuns(thread.id).at(-1)?.status
    // Each awaited save after the reply: the reply row it writes, and whether the run was already marked ended.
    const awaited: Array<{ reply?: typeof finished; runEnded: boolean }> = []
    orch.setPersistInBackgroundCallback(async (threadId) => {
      if (!replied) return
      const row = orch.getMessages(threadId).findLast((message) => message.role === 'assistant')
      awaited.push({ reply: row && { content: row.content, done: !row.streaming, incomplete: Boolean(row.incomplete) }, runEnded: runStatus() === end })
    })

    await orch.send('run', false, { threadId: thread.id })

    expect(runStatus()).toBe(end)
    expect(syncSaves).toEqual([])
    expect(syncWrites).not.toHaveBeenCalled()
    // The reply as the turn left it is on disk before the run is marked ended.
    expect(awaited.filter((save) => !save.runEnded).at(-1)?.reply).toEqual(reply)
    syncWrites.mockRestore()
  })

  it('queue drain claims FIFO and emits diagnostics instead of system messages on failure', async () => {
    const thread = store.createThread('Drain claim')
    orch.bindThread(thread.id, [], undefined, [])
    orch.enqueueForThread(thread.id, 'queued-1')
    orch.enqueueForThread(thread.id, 'queued-2')

    const failures: Array<{ threadId: string; error: string }> = []
    orch.on('queue-drain-failed', (payload) => failures.push(payload))

    // Fail during durable acceptance so executeTurn rejects and scheduleQueueDrain catches it.
    orch.setPersistCallback(() => {
      throw new Error('simulated pre-accept failure')
    })

    orch.recoverAndDrainPendingQueues()

    await vi.waitFor(() => {
      expect(failures.length).toBeGreaterThan(0)
    })

    expect(failures[0].error).toMatch(/pre-accept failure/i)
    expect(
      orch.getMessages(thread.id).some((m) => m.role === 'system' && /queue drain failed/i.test(m.content))
    ).toBe(false)

    // Pre-accept failure rolls back in-memory user message (no sticky duplicate).
    expect(orch.getMessages(thread.id).filter((m) => m.role === 'user')).toHaveLength(0)

    // Claim was released back to pending at original head (no replacement UUID at tail).
    const pending = listPendingQueue(store.loadMessageQueue(thread.id))
    expect(pending.map((i) => i.content)).toEqual(['queued-1', 'queued-2'])
  })

  it('pre-accept crash side: abandoned claim returns to pending at original order', () => {
    const thread = store.createThread('Pre-accept crash')
    mutateDurableQueue(store, thread.id, (items) => {
      let next = enqueueMessage(items, { threadId: thread.id, content: 'must-retry' }).items
      next = enqueueMessage(next, { threadId: thread.id, content: 'after' }).items
      return next
    })
    const claimedItem = claimNextNormalDurable(store, thread.id, {
      ownerPid: 2_147_000_031,
      ownerToken: 'dead-pre-accept',
      source: 'crashed'
    })
    expect(claimedItem?.content).toBe('must-retry')
    const originalOrder = claimedItem!.order

    // No transcript provenance → reclaim releases to pending at original order.
    orch.reclaimAbandonedClaimsForThread(thread.id)
    const queue = store.loadMessageQueue(thread.id)
    const restored = queue.find((i) => i.id === claimedItem!.id)
    expect(restored?.state).toBe('pending')
    expect(restored?.order).toBe(originalOrder)
    expect(listPendingQueue(queue).map((i) => i.content)).toEqual(['must-retry', 'after'])
  })

  // Before #3078 the refusal stopped the service; kept running, it must not stall the threads queued behind it.
  it('skips a queued thread its lifecycle refuses at startup, and starts the next one', () => {
    const o = orch as unknown as {
      startupDrainSpacingMs: number
      startupDrainPending: string[]
      startupDrainScheduled: Set<string>
      getOrCreateSession(id: string): unknown
      pumpStartupDrainQueue(): void
    }
    o.startupDrainSpacingMs = 0
    const fenced = store.createThread('Trashed while queued')
    const next = store.createThread('Next')
    const open = o.getOrCreateSession.bind(o)
    const opened: string[] = []
    vi.spyOn(o, 'getOrCreateSession').mockImplementation((id: string) => {
      opened.push(id)
      if (id === fenced.id) throw new ResourceLifecycleError('unavailable', 'Task is draining; admission is fenced')
      return open(id)
    })
    for (const id of [fenced.id, next.id]) { o.startupDrainScheduled.add(id); o.startupDrainPending.push(id) }
    expect(() => o.pumpStartupDrainQueue()).not.toThrow()
    expect(opened).toEqual([fenced.id, next.id])
    expect(o.startupDrainScheduled.has(fenced.id)).toBe(false)
    expect(o.startupDrainPending).toEqual([])
  })

  it('durable claim complete failure does not invent a session-only success', () => {
    const thread = store.createThread('Claim lie guard')
    orch.bindThread(thread.id, [], undefined, [])
    mutateDurableQueue(store, thread.id, (items) =>
      enqueueMessage(items, { threadId: thread.id, content: 'held' }).items
    )
    const claimed = claimNextNormalDurable(store, thread.id, {
      ownerPid: process.pid,
      ownerToken: 'tok'
    })!

    store.saveThreadData(thread.id, {
      messages: [
        {
          id: 'u',
          role: 'user',
          content: 'held',
          timestamp: new Date().toISOString(),
          queueItemId: claimed.id
        }
      ],
      agents: [],
      tasks: []
    })

    const realSave = store.saveMessageQueue.bind(store)
    const saveSpy = vi.spyOn(store, 'saveMessageQueue').mockImplementation(() => {
      throw new Error('disk full on complete')
    })

    // reclaimAbandonedClaimsDurable uses mutateDurableQueue → saveMessageQueue; failure must throw,
    // not report a successful in-memory-only complete.
    expect(() => orch.reclaimAbandonedClaimsForThread(thread.id)).toThrow(/disk full/i)

    saveSpy.mockImplementation(realSave)
    // Disk still has the claim for recovery.
    expect(store.loadMessageQueue(thread.id).find((i) => i.id === claimed.id)?.state).toBe(
      'claimed'
    )
    saveSpy.mockRestore()
  })

  it('persisted transcript queueItemId is sufficient provenance to complete a dead-owner claim without re-executing', () => {
    const thread = store.createThread('Single-source queue provenance')
    mutateDurableQueue(store, thread.id, (items) =>
      enqueueMessage(items, { threadId: thread.id, content: 'already-accepted' }).items
    )
    const claimed = claimNextNormalDurable(store, thread.id, {
      ownerPid: 2_147_000_071,
      ownerToken: 'dead-owner'
    })!
    store.saveThreadData(thread.id, {
      messages: [{
        id: 'accepted-row',
        role: 'user',
        content: 'already-accepted',
        timestamp: new Date().toISOString(),
        queueItemId: claimed.id
      }],
      agents: [],
      tasks: []
    })

    const remaining = orch.reclaimAbandonedClaimsForThread(thread.id)
    expect(remaining.find((item) => item.id === claimed.id)).toBeUndefined()
    expect(store.loadMessageQueue(thread.id).find((item) => item.id === claimed.id)).toBeUndefined()
  })

  it('pre-accept failure with unreadable provenance does not release the claim', async () => {
    const thread = store.createThread('Unavailable release guard')
    orch.bindThread(thread.id, [], undefined, [])
    orch.enqueueForThread(thread.id, 'must-stay-claimed-on-unreadable')

    const failures: Array<{ error: string; queueItemId?: string }> = []
    orch.on('queue-drain-failed', (payload) => failures.push(payload))

    orch.setPersistCallback(() => {
      throw new Error('persist boom')
    })

    // After claim, make provenance reads fail closed during settleClaimAfterFailure.
    const realLoad = store.loadThreadData.bind(store)
    const loadSpy = vi.spyOn(store, 'loadThreadData').mockImplementation((id) => {
      // Allow initial reclaim/drain setup loads that happen before claim turn...
      // Once a claim exists, fail closed.
      const queue = store.loadMessageQueue(id)
      if (queue.some((i) => i.state === 'claimed')) {
        throw new Error('EIO: cannot verify provenance')
      }
      return realLoad(id)
    })

    orch.recoverAndDrainPendingQueues()
    await vi.waitFor(() => {
      expect(failures.some((f) => /unreadable|provenance|persist boom/i.test(f.error))).toBe(true)
    })

    loadSpy.mockRestore()
    const still = store.loadMessageQueue(thread.id)
    // Fail-closed: claim not released back to pending (would re-execute).
    // It may still be claimed (preferred) or pending only if never claimed — assert not re-enqueued at tail with new id.
    const byContent = still.filter((i) => i.content === 'must-stay-claimed-on-unreadable')
    expect(byContent).toHaveLength(1)
    // Unavailable provenance must leave the claim claimed, never release or complete it.
    expect(byContent[0].state).toBe('claimed')
  })
})
