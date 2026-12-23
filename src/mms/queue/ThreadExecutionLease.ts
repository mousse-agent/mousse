import { existsSync, mkdirSync } from 'node:fs'
import { folderKey } from '../data/backgroundSaves'
import { captureThreadLifecyclePath, withThreadLifecyclePath } from './ThreadLifecycleAdmission'

/**
 * The lock of a thread: held by an agent's turn, and by Mousse's own file and history actions, one holder at a time.
 * It lives in this process's memory. One service runs per home folder (`MmsOwnerLease`), so nobody else can want it,
 * and nothing is left of it after a crash: what was under way is found from its own record.
 *
 * Waiters are served in the order they came: a release hands the lock to the first one still waiting.
 */

export interface ThreadLeaseOwner {
  acquiredAt: string
  /** What took it (`orchestrator`, `undo`, `storage-cleanup`, ...). */
  source?: string
}

export interface ThreadLeaseHandle {
  threadDir: string
  owner: ThreadLeaseOwner
}

export interface AcquireLeaseOptions {
  source?: string
  /** Ends a wait. */
  signal?: AbortSignal
  /** How long to wait at most ({@link LEASE_WAIT_MS} when unset); `Infinity` waits until `signal` ends it. */
  waitMs?: number
}

export const LEASE_WAIT_MS = 10_000

/** `source` of the lease storage cleanup holds while it re-checks and retires one thread's worktree. */
export const STORAGE_CLEANUP_LEASE_SOURCE = 'storage-cleanup'
export const STORAGE_CLEANUP_BUSY_MESSAGE = 'Cleanup is checking this thread; try again in a moment'

export class LeaseBusyError extends Error {
  readonly owner: ThreadLeaseOwner | null
  constructor(message: string, owner: ThreadLeaseOwner | null = null) {
    super(message)
    this.name = 'LeaseBusyError'
    this.owner = owner
  }
}

interface Waiter { source?: string; signal?: AbortSignal; assertCurrent: () => void; granted: (handle: ThreadLeaseHandle) => void; refused: (error: unknown) => void }

const holders = new Map<string, ThreadLeaseHandle>()
const waiters = new Map<string, Waiter[]>()
const releaseListeners = new Set<(threadDir: string) => void>()

/** The busy error names cleanup when cleanup is the holder. */
function busy(threadDir: string): LeaseBusyError {
  const owner = executionLeaseOwner(threadDir)
  const message = owner?.source === STORAGE_CLEANUP_LEASE_SOURCE
    ? STORAGE_CLEANUP_BUSY_MESSAGE
    : `The thread is busy${owner?.source ? ` (${owner.source})` : ''}`
  return new LeaseBusyError(message, owner)
}

function take(threadDir: string, source: string | undefined): ThreadLeaseHandle {
  return withThreadLifecyclePath(threadDir, 'execution', () => {
    const handle: ThreadLeaseHandle = { threadDir, owner: { acquiredAt: new Date().toISOString(), ...(source ? { source } : {}) } }
    holders.set(folderKey(threadDir), handle)
    return handle
  })
}

/** Who holds the thread's lock now. */
export function executionLeaseOwner(threadDir: string): ThreadLeaseOwner | null {
  return holders.get(folderKey(threadDir))?.owner ?? null
}

export function isExecutionLeaseHeld(threadDir: string): boolean {
  return holders.has(folderKey(threadDir))
}

/** Whether `handle` holds the lock of the thread at `threadDir` now. */
export function holdsExecutionLease(threadDir: string, handle: ThreadLeaseHandle): boolean {
  return holders.get(folderKey(threadDir)) === handle
}

/** The lock when it is free, else null. Throws when the thread is being moved or deleted. */
export function tryAcquireExecutionLease(threadDir: string, opts?: Pick<AcquireLeaseOptions, 'source'>): ThreadLeaseHandle | null {
  return isExecutionLeaseHeld(threadDir) ? null : take(threadDir, opts?.source)
}

/** The lock when it is free, else a {@link LeaseBusyError}. */
export function acquireExecutionLease(threadDir: string, opts?: Pick<AcquireLeaseOptions, 'source'>): ThreadLeaseHandle {
  const handle = tryAcquireExecutionLease(threadDir, opts)
  if (!handle) throw busy(threadDir)
  return handle
}

/** Waits in line for the lock. Ends with a {@link LeaseBusyError} on `signal` or once `waitMs` has passed. */
export async function waitAcquireExecutionLease(threadDir: string, opts: AcquireLeaseOptions = {}): Promise<ThreadLeaseHandle> {
  const { signal, source } = opts
  // Captured before the wait, so a thread trashed and restored meanwhile does not revive it.
  const assertCurrent = captureThreadLifecyclePath(threadDir)
  if (signal?.aborted) throw new LeaseBusyError('Lease acquire aborted', executionLeaseOwner(threadDir))
  const free = tryAcquireExecutionLease(threadDir, opts)
  if (free) return free
  const key = folderKey(threadDir)
  return new Promise<ThreadLeaseHandle>((done, fail) => {
    const settle = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const waiter: Waiter = {
      source,
      signal,
      assertCurrent,
      granted: (handle) => { settle(); done(handle) },
      refused: (error) => { settle(); fail(error) }
    }
    const leave = (error: LeaseBusyError): void => {
      const line = waiters.get(key)
      const index = line?.indexOf(waiter) ?? -1
      if (index < 0) return
      line!.splice(index, 1)
      if (line!.length === 0) waiters.delete(key)
      waiter.refused(error)
    }
    const onAbort = (): void => leave(new LeaseBusyError('Lease acquire aborted', executionLeaseOwner(threadDir)))
    const waitMs = opts.waitMs ?? LEASE_WAIT_MS
    const timer = waitMs === Infinity ? undefined : setTimeout(() => leave(busy(threadDir)), waitMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    const line = waiters.get(key)
    if (line) line.push(waiter)
    else waiters.set(key, [waiter])
  })
}

/** Lets go of the lock and hands it to the first waiter. Nothing happens for a handle that no longer holds it. */
export function releaseExecutionLeaseHandle(handle: ThreadLeaseHandle): void {
  const key = folderKey(handle.threadDir)
  if (holders.get(key) !== handle) return
  holders.delete(key)
  const line = waiters.get(key)
  while (line?.length && !holders.has(key)) {
    const next = line.shift()!
    try {
      // Aborted, but not told yet: the holder let go from an earlier listener of the same signal.
      if (next.signal?.aborted) throw new LeaseBusyError('Lease acquire aborted')
      next.assertCurrent()
      next.granted(take(handle.threadDir, next.source))
    } catch (error) {
      // Aborted, or the thread was moved or deleted while this one waited.
      next.refused(error)
    }
  }
  if (line?.length === 0) waiters.delete(key)
  for (const listener of releaseListeners) {
    try {
      listener(handle.threadDir)
    } catch {
      // A listener never fails the release.
    }
  }
}

/**
 * Hear each release, by thread directory, right after it. A waiter may hold the lock again by then; a listener looks for
 * itself. It runs inside the releaser's call: it must be quick and leave real work for later.
 */
export function onExecutionLeaseReleased(listener: (threadDir: string) => void): () => void {
  releaseListeners.add(listener)
  return () => {
    releaseListeners.delete(listener)
  }
}

/**
 * A synchronous read-modify-write of a thread's saved data. Nothing else of this process runs meanwhile, and a background
 * save of the thread that is under way is finished first (`withThreadLifecyclePath`), so writes never cross. Re-entrant.
 */
export function withThreadDataMutationLock<T>(threadDir: string, fn: () => T): T {
  return withThreadLifecyclePath(threadDir, 'write', () => {
    mkdirSync(threadDir, { recursive: true })
    return fn()
  })
}

/** Before a thread's folder is moved: throws when something still holds its lock. The durable gate is already fenced. */
export function settleThreadMutationOwnership(threadDir: string): void {
  withThreadLifecyclePath(threadDir, 'write', () => {
    if (!existsSync(threadDir)) throw new Error('Lifecycle task directory is missing')
    if (isExecutionLeaseHeld(threadDir)) throw new LeaseBusyError('Thread still owns an execution lease', executionLeaseOwner(threadDir))
  })
}
