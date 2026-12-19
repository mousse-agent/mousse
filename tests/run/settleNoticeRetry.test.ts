/**
 * A settle notice the sender's queue refuses (`host.deliver` throws) is offered again in this process, backing off, a
 * few times, instead of waiting for the next daemon start. Real watches (`thread_watches` in a profile database), a
 * scripted host and fake timers.
 *
 * Inputs: the queue refuses once then takes it, or always refuses; the notice reaches the queue another way meanwhile;
 * the service stops while a retry waits; a notice about a thread on another computer, whose reply is kept for the retry.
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
      deliveryRetry: { firstMs: 100, maxMs: 300, attempts: 4 },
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

  it('stops after its tries and leaves the notice due for the next start', async () => {
    const deliver = vi.fn(() => {
      throw new Error('queue broken')
    })
    const { service: s } = make(deliver)
    const watchId = endedWatch(s)
    s.start()
    await vi.advanceTimersByTimeAsync(60_000)
    // 100, 200, then the 300 ms cap: four tries in all.
    expect(deliver).toHaveBeenCalledTimes(4)
    expect(s.pendingRetries()).toEqual([])
    expect(s.watches.get(watchId)).toMatchObject({ endNotice: 'due' })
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
    s.start()
    expect(s.pendingRetries()).toHaveLength(1)
    s.stop()
    expect(s.pendingRetries()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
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
    const { service: s } = make(deliver, { remote: { reads: () => reads, launched: () => ({ computer: 'Laptop', title: 'Build' }), sentHops: () => 1 } })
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
})
