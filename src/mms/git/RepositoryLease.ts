/**
 * Fair, abortable mutation lease of a repository, shared by every Mousse process that resolves the same metadata folder
 * for it (`RepositoryIdentity.metadataDir`: the repository's own `mousse` folder when it can be written, else a folder
 * under that process's home). All worktrees of the repository share it.
 *
 * Between processes the lease is a lock the operating system holds (`OsLock`) on `repository-mutation.lock` in the
 * metadata folder: two homes can use one repository. A live holder is never taken over, however long it holds, and a
 * killed one never holds the repository after it.
 *
 * Within the process a FIFO queue keeps callers in order, and a release hands the lease to the next one. Only while
 * another process holds the lock does the caller at the head look again every {@link RETRY_MS}: SQLite has no way to be
 * told of a release, and its own wait would block the event loop. A lock file that cannot be opened or locked is retried,
 * for at most {@link REPOSITORY_LEASE_TIMING}`.unavailableLimitMs` in a row, then reported as busy with what failed.
 */
import { join } from 'node:path'
import type { RepositoryIdentity } from './RepositoryIdentity'
import { requireRepositoryMutationCapability } from './RepositoryIdentity'
import { LockUnavailableError, OsLock } from '../platform/osLock'
import { timeRepositoryLeaseWait } from '../diagnostics/turnBoundary'

export const REPOSITORY_LOCK_FILENAME = 'repository-mutation.lock'
/** How often the caller at the head of the queue tries again while another process holds the lock. */
const RETRY_MS = 25
/** How long a lock file that cannot be opened or locked is retried in a row before the wait ends busy. Tests shorten it. */
export const REPOSITORY_LEASE_TIMING = { unavailableLimitMs: 30_000 }

export interface RepositoryLeaseHandle {
  identity: RepositoryIdentity
  release(): void
  /** The lease stays held for these processes of a stopped Git command (see `gitCancellationScope`): waiters are told. */
  retainFor(pids: number[]): void
}
export interface AcquireRepositoryLeaseOptions {
  signal?: AbortSignal
  /** How long to wait for the lease at most; past it the wait ends with {@link RepositoryLeaseBusyError}. */
  maxWaitMs?: number
}

export class RepositoryLeaseBusyError extends Error {
  /** What to tell a person when the lease is held only because a stopped Git command is still running. */
  readonly stoppedGit?: string
  constructor(message = 'Repository mutation lease is busy', options: { stoppedGit?: string; cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'RepositoryLeaseBusyError'
    if (options.stoppedGit) this.stoppedGit = options.stoppedGit
  }
}
export class RepositoryLeaseAbortedError extends Error { constructor() { super('Repository mutation lease acquisition was aborted'); this.name = 'RepositoryLeaseAbortedError' } }

export function getRepositoryLockPath(identity: Pick<RepositoryIdentity, 'metadataDir'>): string { return join(identity.metadataDir, REPOSITORY_LOCK_FILENAME) }

type Waiter = { identity: RepositoryIdentity; signal?: AbortSignal; resolve: (h: RepositoryLeaseHandle) => void; reject: (e: Error) => void; abort?: () => void }
const queues = new Map<string, Waiter[]>()
/** Keys whose head waiter is trying for the OS lock. */
const pumping = new Set<string>()
/**
 * The leases this process holds, by key, each with the stopped Git command's processes it is kept for. The lock is kept
 * here too: a caller that lost its handle would otherwise let go of the lock whenever its file is garbage collected.
 */
const held = new Map<string, { lock: OsLock; stoppedGitPids: number[] }>()
/** Why the last try for each repository waited for could not use its lock file, to name it when a wait ends busy. */
const failures = new Map<string, unknown>()

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** The lease, once `lock` is held: its release lets go of the lock and passes the turn on. */
function grant(identity: RepositoryIdentity, lock: OsLock): RepositoryLeaseHandle {
  const holder = { lock, stoppedGitPids: [] as number[] }
  held.set(identity.key, holder)
  let released = false
  return {
    identity,
    retainFor: (pids) => { holder.stoppedGitPids = [...pids] },
    release: () => {
      if (released) return
      released = true
      lock.release()
      held.delete(identity.key)
      void pump(identity.key)
    }
  }
}

async function pump(key: string): Promise<void> {
  if (pumping.has(key) || held.has(key)) return
  const queue = queues.get(key); const waiter = queue?.[0]
  if (!queue || !waiter) return
  pumping.add(key)
  const leave = (): void => {
    const index = queue.indexOf(waiter)
    if (index >= 0) queue.splice(index, 1)
    if (queue.length === 0) queues.delete(key)
    if (waiter.abort) waiter.signal?.removeEventListener('abort', waiter.abort)
  }
  const lock = new OsLock(getRepositoryLockPath(waiter.identity))
  let unavailableSince: number | undefined
  try {
    while (true) {
      if (waiter.signal?.aborted) throw aborted(key)
      try {
        if (lock.tryLock()) {
          leave()
          waiter.resolve(grant(waiter.identity, lock))
          return
        }
        unavailableSince = undefined
        failures.delete(key)
      } catch (error) {
        if (!(error instanceof LockUnavailableError)) throw error
        failures.set(key, error.cause)
        // A lock file that stays unusable ends the wait, with or without a limit of the caller's.
        unavailableSince ??= Date.now()
        if (Date.now() - unavailableSince >= REPOSITORY_LEASE_TIMING.unavailableLimitMs) throw busyError(key)
      }
      await delay(RETRY_MS)
    }
  } catch (error) {
    lock.release()
    leave()
    waiter.reject(error as Error)
  } finally {
    pumping.delete(key)
    // What this wait saw ends with it, so a later wait never reports it.
    failures.delete(key)
    void pump(key)
  }
}

/** The busy error for a wait on `key` that ran out: what holds the lease here, or what last failed. */
function busyError(key: string): RepositoryLeaseBusyError {
  const pids = held.get(key)?.stoppedGitPids
  const stoppedGit = pids?.length ? `A stopped git command is still running (pid ${pids.join(', ')}). Close it or restart Mousse.` : undefined
  const failure = failures.get(key)
  const why = stoppedGit ? `. ${stoppedGit}` : failure instanceof Error ? ` (the lock file could not be used: ${failure.message})` : held.has(key) ? '' : ': another Mousse on this computer is using this repository'
  return new RepositoryLeaseBusyError(`Repository mutation lease is busy${why}`, { stoppedGit, cause: failure })
}
/** An aborted wait, with the busy error it ends as when the abort is its own time limit. */
function aborted(key: string): Error { return Object.assign(new RepositoryLeaseAbortedError(), { busy: busyError(key) }) }

export function acquireRepositoryLease(identity: RepositoryIdentity, opts: AcquireRepositoryLeaseOptions = {}): Promise<RepositoryLeaseHandle> {
  requireRepositoryMutationCapability(identity)
  if (opts.maxWaitMs !== undefined) {
    const timeout = AbortSignal.timeout(opts.maxWaitMs)
    return acquireRepositoryLease(identity, { signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout }).catch((error: unknown) => {
      if (!(error instanceof RepositoryLeaseAbortedError) || !timeout.aborted || opts.signal?.aborted) throw error
      throw (error as RepositoryLeaseAbortedError & { busy?: RepositoryLeaseBusyError }).busy ?? busyError(identity.key)
    })
  }
  const { key } = identity
  const { signal } = opts
  if (signal?.aborted) return Promise.reject(new RepositoryLeaseAbortedError())
  // Measured in the turn boundary it is waited for in, if any (`turnBoundary.ts`).
  return timeRepositoryLeaseWait(new Promise<RepositoryLeaseHandle>((resolve, reject) => {
    const waiter: Waiter = { identity, signal, resolve, reject }
    if (signal) {
      waiter.abort = () => {
        const queue = queues.get(key); const index = queue?.indexOf(waiter) ?? -1
        // A head that is trying for the lock is rejected by `pump`, after its current short pause.
        if (index < 0 || (index === 0 && pumping.has(key))) return
        queue!.splice(index, 1)
        if (queue!.length === 0) queues.delete(key)
        reject(aborted(key))
      }
      signal.addEventListener('abort', waiter.abort, { once: true })
    }
    const queue = queues.get(key) ?? []; queue.push(waiter); queues.set(key, queue); void pump(key)
  }))
}
