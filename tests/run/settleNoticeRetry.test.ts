/**
 * A settle notice the sender's queue refuses (`host.deliver` throws) is offered again in this process, backing off, a
 * few times, instead of waiting for the next daemon start. Real watches (`thread_watches` in a profile database), a
 * scripted host and fake timers.
 *
 * Inputs: the queue refuses once then takes it, or refuses for a long time then recovers; the notice reaches the queue
 * another way meanwhile; the work ends while a needs-input notice waits to be tried again; the service stops while a
 * retry waits; a notice about a thread on another computer, whose reply is kept for the retry; the read that would expire
 * a watch fails (#3768).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettleNotices, type PlannedSettleNotice, type SettleNoticeHost } from '../../src/mms/orchestrator/settleNotices'
import type { RemoteWatchReads } from '../../src/mms/orchestrator/remoteSettleFollow'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { RunEngine } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import type { RunRecord } from '../../src/mms/run/types'

const SENDER = 'sender-thread'
const TARGET = 'target-thread'

describe('a settle notice whose delivery failed is tried again', () => {
  let home: string
  let db: ProfileDatabase
  let engine: RunEngine
  let service: SettleNotices | undefined
  let seq = 0

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    home = mkdtempSync(join(tmpdir(), 'mousse-settle-retry-'))
    db = new ProfileDatabase({ profileHome: home })
    engine = new RunEngine({ store: new RunStore(db) })
  })
  afterEach(() => {
    service?.stop()
    service = undefined
    vi.useRealTimers()
    vi.restoreAllMocks()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })

  /** A service whose `deliver` is `deliver`; the sender's queue already has a notice when `delivered` says so. */
  const make = (deliver: SettleNoticeHost['deliver'], extra: Partial<SettleNoticeHost> = {}) => {
    const delivered = vi.fn<SettleNoticeHost['delivered']>(() => false)
    const host: SettleNoticeHost = {
      engine,
      target: { getRun: () => null, continuationOf: () => undefined, queueRun: () => undefined, queueItemForRun: () => undefined, queueItem: () => undefined, activeRun: () => null },
      titleOf: () => 'Target',
      threadLive: () => true,
      waitingForPerson: () => false,
      resultText: () => undefined,
      stopGeneration: () => 0,
      isSubagent: () => false,
      deliver,
      delivered,
      deliveryRetry: { firstMs: 100, maxMs: 300 },
      ...extra
    }
    service = new SettleNotices(host)
    return { service, delivered }
  }

  /** A watch on a thread here whose end notice is due (decided, not yet delivered). */
  const endedWatch = (s: SettleNotices): string => {
    const { watch } = s.watches.create({ messageKey: `m-${++seq}`, watcherThreadId: SENDER, watcherRunId: 'sender-run', watcherStopGeneration: 0, targetThreadId: TARGET, runId: 'target-run', ttlMs: 60_000 })
    s.watches.markEnded(watch.watchId, 'completed', 'target-run')
    return watch.watchId
  }

  it('backs off between tries, and marks the notice sent once the queue takes it', async () => {
    let refusals = 2
    const deliver = vi.fn(() => {
      if (refusals-- > 0) throw new Error('queue busy')
    })
    const { service: s } = make(deliver)
    const watchId = endedWatch(s)
    s.start()
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(s.pendingRetries()).toEqual([`${watchId}:end`])
    await vi.advanceTimersByTimeAsync(99)
    expect(deliver).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(deliver).toHaveBeenCalledTimes(2)
    // The second wait is twice the first.
    await vi.advanceTimersByTimeAsync(199)
    expect(deliver).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(deliver).toHaveBeenCalledTimes(3)
    expect(s.watches.get(watchId)).toMatchObject({ endNotice: 'sent' })
    expect(s.pendingRetries()).toEqual([])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(deliver).toHaveBeenCalledTimes(3)
    // Every try carries the same notice.
    expect(new Set(deliver.mock.calls.map(([, notice]) => (notice as PlannedSettleNotice).text)).size).toBe(1)
  })

  it('a watch whose expiry could not be read is expired once the database answers again', async () => {
    const running = { runId: 'target-run', status: 'running' } as RunRecord
    const { service: s } = make(vi.fn(), { target: { getRun: () => running, continuationOf: () => undefined, queueRun: () => undefined, queueItemForRun: () => undefined, queueItem: () => undefined, activeRun: () => running } })
    const { watch } = s.watches.create({ messageKey: 'expiring', watcherThreadId: SENDER, watcherRunId: 'sender-run', watcherStopGeneration: 0, targetThreadId: TARGET, runId: 'target-run', ttlMs: 60_000 })
    s.start()
    const read = vi.spyOn(s.watches, 'listActive').mockImplementation(() => { throw new Error('disk I/O error') })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(read).toHaveBeenCalled()
    read.mockRestore()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(s.watches.get(watch.watchId)).toMatchObject({ state: 'expired' })
  })

  it('keeps trying at the capped wait until a queue that was down a long time takes the notice', async () => {
    let broken = true
    const deliver = vi.fn(() => {
      if (broken) throw new Error('queue broken')
    })
    const { service: s } = make(deliver)
    const watchId = endedWatch(s)
    s.start()
    // Tries at 0, 100 and 300 ms, then every 300 ms (the cap): 600, 900, ... 30,000.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(deliver).toHaveBeenCalledTimes(3 + 99)
    expect(s.watches.get(watchId)).toMatchObject({ endNotice: 'due' })
    expect(s.pendingRetries()).toEqual([`${watchId}:end`])
    broken = false
    await vi.advanceTimersByTimeAsync(299)
    expect(deliver).toHaveBeenCalledTimes(102)
    await vi.advanceTimersByTimeAsync(1)
    expect(deliver).toHaveBeenCalledTimes(103)
    expect(s.watches.get(watchId)).toMatchObject({ endNotice: 'sent' })
    expect(s.pendingRetries()).toEqual([])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(deliver).toHaveBeenCalledTimes(103)
  })

  it('a needs-input notice still waiting to be tried again is never sent once the work\'s end was told', async () => {
    const run = { runId: 'target-run', threadId: TARGET, status: 'running', ordinal: 1 }
    let refuseNeedsInput = true
    const deliver = vi.fn((_thread: string, notice: PlannedSettleNotice) => {
      if (notice.item.event === 'needs_input' && refuseNeedsInput) throw new Error('queue busy')
    })
    const { service: s } = make(deliver, { target: { getRun: () => run as never, continuationOf: () => undefined, queueRun: () => undefined, queueItemForRun: () => undefined, queueItem: () => undefined, activeRun: () => run as never } })
    const { watch } = s.watches.create({ messageKey: `m-${++seq}`, watcherThreadId: SENDER, watcherRunId: 'sender-run', watcherStopGeneration: 0, targetThreadId: TARGET, runId: run.runId, ttlMs: 60_000 })
    s.watches.markNeedsInput(watch.watchId)
    s.start()
    expect(deliver).toHaveBeenCalledTimes(1)
    // The work ends there: its needs-input notice is refused again, its end notice is taken.
    run.status = 'completed'
    s.touch(TARGET)
    await vi.advanceTimersByTimeAsync(1)
    expect(deliver.mock.calls.map(([, notice]) => notice.item.event)).toEqual(['needs_input', 'needs_input', 'ended'])
    expect(s.pendingRetries()).toEqual([`${watch.watchId}:needs_input`])
    // The queue takes needs-input notices again before its retry fires: it is retired, not sent.
    refuseNeedsInput = false
    await vi.advanceTimersByTimeAsync(10_000)
    expect(deliver).toHaveBeenCalledTimes(3)
    expect(s.watches.get(watch.watchId)).toMatchObject({ needsInput: 'sent', endNotice: 'sent' })
    expect(s.pendingRetries()).toEqual([])
  })

  it('a notice already in the sender\'s queue when the retry fires is marked sent and not delivered twice', async () => {
    const deliver = vi.fn(() => {
      throw new Error('queue busy')
    })
    const { service: s, delivered } = make(deliver)
    const watchId = endedWatch(s)
    s.start()
    delivered.mockReturnValue(true)
    await vi.advanceTimersByTimeAsync(100)
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(s.watches.get(watchId)).toMatchObject({ endNotice: 'sent' })
    expect(s.pendingRetries()).toEqual([])
  })

  it('a person who stops the sender between tries still holds the retried notice', async () => {
    let refusals = 1
    const deliver = vi.fn(() => {
      if (refusals-- > 0) throw new Error('queue busy')
    })
    let stops = 0
    const { service: s } = make(deliver, { stopGeneration: () => stops })
    endedWatch(s)
    s.start()
    expect(deliver.mock.calls[0]![2]).toBe(false)
    stops = 1
    await vi.advanceTimersByTimeAsync(100)
    expect(deliver).toHaveBeenCalledTimes(2)
    expect(deliver.mock.calls[1]![2]).toBe(true)
  })

  it('stop() clears a waiting retry: nothing fires after it', async () => {
    const deliver = vi.fn(() => {
      throw new Error('queue busy')
    })
    const { service: s } = make(deliver)
    endedWatch(s)
    // The open database keeps a timer of its own.
    const before = vi.getTimerCount()
    s.start()
    expect(s.pendingRetries()).toHaveLength(1)
    expect(vi.getTimerCount()).toBeGreaterThan(before)
    s.stop()
    expect(s.pendingRetries()).toEqual([])
    expect(vi.getTimerCount()).toBe(before)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(deliver).toHaveBeenCalledTimes(1)
  })

  it('a notice about a thread on another computer keeps the reply it read for the retry', async () => {
    const runId = 'remote-run'
    const reads: RemoteWatchReads = {
      readThread: async (_target, method) => method === 'runs.list'
        ? { runs: [{ runId, threadId: TARGET, status: 'completed', ordinal: 1, outcome: { agentHops: 0 } }] }
        : { items: [] },
      follow: async () => ({ status: 'finished', run: { runId, status: 'completed' }, resultText: 'Built on the laptop.' }) as never
    }
    let refusals = 1
    const deliver = vi.fn(() => {
      if (refusals-- > 0) throw new Error('queue busy')
    })
    const { service: s } = make(deliver, { remote: { reads: () => reads, launched: () => ({ computer: 'Laptop', title: 'Build' }), starterOf: () => 'local', sentHops: () => 1 } })
    const { watch } = s.watches.create({ messageKey: `m-${++seq}`, watcherThreadId: SENDER, watcherRunId: 'sender-run', watcherStopGeneration: 0, targetNode: 'laptop-node', targetThreadId: TARGET, runId, ttlMs: 60_000 })
    s.start()
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1))
    expect((deliver.mock.calls[0]![1] as PlannedSettleNotice).text).toContain('Built on the laptop.')
    await vi.advanceTimersByTimeAsync(100)
    expect(deliver).toHaveBeenCalledTimes(2)
    const retried = deliver.mock.calls[1]![1] as PlannedSettleNotice
    expect(retried.text).toContain('Built on the laptop.')
    expect(retried.item).toMatchObject({ event: 'ended', status: 'completed', runId })
    expect(s.watches.get(watch.watchId)).toMatchObject({ endNotice: 'sent' })
  })

  describe('a message sent into a reply on another computer', () => {
    /** A watch on the message's own run there, `own`, with that computer's answers. */
    const watching = (reads: RemoteWatchReads) => {
      const deliver = vi.fn<SettleNoticeHost['deliver']>()
      const { service: s } = make(deliver, { remote: { reads: () => reads, launched: () => ({ computer: 'Laptop', title: 'Build' }), starterOf: () => 'local', sentHops: () => 1, needsInputRecheckMs: 1_000 } })
      const { watch } = s.watches.create({ messageKey: `m-${++seq}`, watcherThreadId: SENDER, watcherRunId: 'sender-run', watcherStopGeneration: 0, targetNode: 'laptop-node', targetThreadId: TARGET, runId: 'own', ttlMs: 60_000 })
      s.start()
      return { deliver, service: s, watch, notices: () => deliver.mock.calls.map((call) => (call[1] as PlannedSettleNotice).item) }
    }

    it('tells of the reply that read it, also when many later messages joined that reply', async () => {
      const reply = { runId: 'reply', threadId: TARGET, status: 'completed', ordinal: 1, outcome: { agentHops: 0 } }
      // Each message that joined is a run of its own, so the newest 30 leave the reply out.
      const joined = Array.from({ length: 30 }, (_, i) => ({ runId: i ? `later-${i}` : 'own', threadId: TARGET, status: 'cancelled', ordinal: 40 - i, outcome: { interruptedBy: 'user', joinedRunId: 'reply' } }))
      const w = watching({
        readThread: async (_target, method, params) => method === 'runs.list' ? { runs: joined } : method === 'runs.get' ? { run: (params as { runId: string }).runId === 'reply' ? reply : null } : { items: [] },
        follow: async () => ({ status: 'finished', run: { runId: 'reply', status: 'completed' }, resultText: 'Built with it.' }) as never
      })
      await vi.waitFor(() => expect(w.deliver).toHaveBeenCalledTimes(1))
      expect(w.notices()).toEqual([expect.objectContaining({ event: 'ended', status: 'completed', runId: 'reply' })])
      expect((w.deliver.mock.calls[0]![1] as PlannedSettleNotice).text).toContain('Built with it.')
    })

    it('tells once that the reply asks something before it read the message', async () => {
      const run = (runId: string, status: string, ordinal: number) => ({ runId, threadId: TARGET, status, ordinal, outcome: null })
      const w = watching({
        readThread: async (_target, method) => method === 'runs.list'
          ? { runs: [run('own', 'queued', 2), run('reply', 'running', 1)] }
          : method === 'queue.list' ? { items: [{ id: 'q1', runId: 'own', intent: 'steer', state: 'steering', steerRunId: 'reply' }] } : { run: null },
        follow: async () => ({ status: 'needs_input', run: { runId: 'own', status: 'queued' }, needsInput: { requests: 1 } }) as never
      })
      // The message is found first, and asked about a round later.
      await vi.advanceTimersByTimeAsync(1_000)
      await vi.waitFor(() => expect(w.deliver).toHaveBeenCalledTimes(1))
      expect(w.notices()).toEqual([expect.objectContaining({ event: 'needs_input', runId: 'reply' })])
      await vi.advanceTimersByTimeAsync(5_000)
      expect(w.deliver).toHaveBeenCalledTimes(1)
      expect(w.service.watches.get(w.watch.watchId)).toMatchObject({ state: 'active', runId: 'own' })
    })
  })
})
