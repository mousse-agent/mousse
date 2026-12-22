import { existsSync, mkdtempSync, readdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  acquireExecutionLease, executionLeaseOwner, holdsExecutionLease, isExecutionLeaseHeld, LeaseBusyError, onExecutionLeaseReleased,
  releaseExecutionLeaseHandle, settleThreadMutationOwnership, STORAGE_CLEANUP_BUSY_MESSAGE, STORAGE_CLEANUP_LEASE_SOURCE,
  tryAcquireExecutionLease, waitAcquireExecutionLease, withThreadDataMutationLock
} from '../src/mms/queue/ThreadExecutionLease'

describe('the lock of a thread', () => {
  let dir: string

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mousse-lease-')) })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  it('has one holder at a time, says who it is, and leaves no file', () => {
    const first = tryAcquireExecutionLease(dir, { source: 'orchestrator' })!
    expect(tryAcquireExecutionLease(dir, { source: 'undo' })).toBeNull()
    expect(() => acquireExecutionLease(dir, { source: 'undo' })).toThrow('The thread is busy (orchestrator)')
    expect(executionLeaseOwner(dir)).toMatchObject({ source: 'orchestrator' })
    expect(holdsExecutionLease(dir, first)).toBe(true)
    expect(readdirSync(dir)).toEqual([])

    releaseExecutionLeaseHandle(first)
    expect(isExecutionLeaseHeld(dir)).toBe(false)
    expect(holdsExecutionLease(dir, first)).toBe(false)
  })

  it('is not let go by a handle that no longer holds it', () => {
    const first = tryAcquireExecutionLease(dir)!
    releaseExecutionLeaseHandle(first)
    const second = tryAcquireExecutionLease(dir)!
    releaseExecutionLeaseHandle(first)
    expect(holdsExecutionLease(dir, second)).toBe(true)
    releaseExecutionLeaseHandle(second)
  })

  it('goes to the waiters in the order they came, with no gap a newcomer could take it in', async () => {
    const holder = tryAcquireExecutionLease(dir)!
    const order: string[] = []
    const wait = async (name: string): Promise<void> => {
      const handle = await waitAcquireExecutionLease(dir, { source: name })
      order.push(name)
      await Promise.resolve()
      releaseExecutionLeaseHandle(handle)
    }
    const all = ['a', 'b', 'c'].map(wait)
    releaseExecutionLeaseHandle(holder)
    // Handed over within the release: whoever only tries finds it taken.
    expect(executionLeaseOwner(dir)?.source).toBe('a')
    expect(tryAcquireExecutionLease(dir)).toBeNull()
    await Promise.all(all)
    expect(order).toEqual(['a', 'b', 'c'])
    expect(isExecutionLeaseHeld(dir)).toBe(false)
  })

  it('passes over a waiter that was aborted', async () => {
    const holder = tryAcquireExecutionLease(dir)!
    const stop = new AbortController()
    const aborted = waitAcquireExecutionLease(dir, { source: 'aborted', signal: stop.signal })
    const next = waitAcquireExecutionLease(dir, { source: 'next' })
    stop.abort()
    await expect(aborted).rejects.toThrow('Lease acquire aborted')
    releaseExecutionLeaseHandle(holder)
    const handle = await next
    expect(handle.owner.source).toBe('next')
    releaseExecutionLeaseHandle(handle)
    await expect(waitAcquireExecutionLease(dir, { signal: stop.signal })).rejects.toBeInstanceOf(LeaseBusyError)
  })

  it('passes over a waiter whose signal is aborted but that has not heard of it yet', async () => {
    const holder = tryAcquireExecutionLease(dir)!
    const stop = new AbortController()
    // The same Stop ends the holder first: its release runs before the waiter's own listener.
    stop.signal.addEventListener('abort', () => releaseExecutionLeaseHandle(holder))
    const aborted = expect(waitAcquireExecutionLease(dir, { source: 'aborted', signal: stop.signal })).rejects.toThrow('Lease acquire aborted')
    const next = waitAcquireExecutionLease(dir, { source: 'next' })
    stop.abort()
    expect(executionLeaseOwner(dir)?.source).toBe('next')
    await aborted
    releaseExecutionLeaseHandle(await next)
    expect(isExecutionLeaseHeld(dir)).toBe(false)
  })

  it('ends a wait at its time limit, and polls for nothing until then', async () => {
    vi.useFakeTimers()
    const holder = tryAcquireExecutionLease(dir, { source: STORAGE_CLEANUP_LEASE_SOURCE })!
    const waiting = waitAcquireExecutionLease(dir, { waitMs: 5_000 })
    const refused = expect(waiting).rejects.toThrow(STORAGE_CLEANUP_BUSY_MESSAGE)
    // The time limit is the only timer.
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await refused
    expect(vi.getTimerCount()).toBe(0)
    releaseExecutionLeaseHandle(holder)
    expect(isExecutionLeaseHeld(dir)).toBe(false)
  })

  it('tells of each release once, and a listener that throws stops nothing', () => {
    const heard: string[] = []
    const stopThrowing = onExecutionLeaseReleased(() => { throw new Error('listener') })
    const stop = onExecutionLeaseReleased((threadDir) => heard.push(threadDir))
    const lease = tryAcquireExecutionLease(dir)!
    releaseExecutionLeaseHandle(lease)
    releaseExecutionLeaseHandle(lease)
    expect(heard).toEqual([dir])
    stop()
    stopThrowing()
    releaseExecutionLeaseHandle(tryAcquireExecutionLease(dir)!)
    expect(heard).toEqual([dir])
  })

  it('stops a move of the thread while it is held', () => {
    const lease = tryAcquireExecutionLease(dir)!
    expect(() => settleThreadMutationOwnership(dir)).toThrow(LeaseBusyError)
    releaseExecutionLeaseHandle(lease)
    expect(() => settleThreadMutationOwnership(dir)).not.toThrow()
    expect(() => settleThreadMutationOwnership(join(dir, 'gone'))).toThrow('missing')
  })
})

it('a change of a thread\'s data may make another inside it, and makes the folder', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'mousse-data-lock-')), 'thread')
  expect(withThreadDataMutationLock(dir, () => withThreadDataMutationLock(dir, () => existsSync(dir)))).toBe(true)
  rmSync(join(dir, '..'), { recursive: true, force: true })
})
