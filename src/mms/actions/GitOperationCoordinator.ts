import { acquireRepositoryLease } from '../git/RepositoryLease'
import { changeFolder, refuseWhileAgentWorks } from '../git/agentFolders'
import { gitCancellationScope } from '../git/runGitProcess'
import { resolveRepositoryIdentityAsync, type RepositoryIdentity } from '../git/RepositoryIdentity'
import { hiddenStoreIdentity, inHiddenStore, type HiddenStore } from '../git/hiddenStore'
import { threadSnapshotStoreAsync } from '../workspace/SnapshotWorkspace'
import {
  getExecutionLeasePath,
  readLeaseOwner,
  releaseExecutionLeaseHandle,
  waitAcquireExecutionLease,
  type ThreadLeaseHandle
} from '../queue/ThreadExecutionLease'
import { resolve } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { forgetRepositoryFacts } from '../git/repositoryFacts'

const mutationContext = new AsyncLocalStorage<Set<string>>()

/** Whether the current async operation already holds this repository's mutation lease; without a key, any repository's. */
export function holdsRepositoryMutation(key?: string): boolean {
  const held = mutationContext.getStore()
  return key === undefined ? held !== undefined : held?.has(key) ?? false
}

export function assertHeldThreadLease(threadDirectory: string, lease: ThreadLeaseHandle): void {
  if (resolve(lease.threadDir) !== resolve(threadDirectory) ||
      resolve(lease.lockPath) !== resolve(getExecutionLeasePath(threadDirectory)) ||
      lease.owner.pid !== process.pid || readLeaseOwner(lease.lockPath)?.token !== lease.owner.token) {
    throw new Error('The supplied execution lease does not own this task.')
  }
}

/** The last caller in line for each thread folder; see {@link inCallOrder}. */
const callOrder = new Map<string, Promise<void>>()

/** Runs `step` after the step of every earlier caller for `key` has finished, so callers take turns in call order. */
function inCallOrder<T>(key: string, step: () => Promise<T>): Promise<T> {
  const mine = (callOrder.get(key) ?? Promise.resolve()).then(step)
  const settled = mine.then(() => undefined, () => undefined)
  callOrder.set(key, settled)
  void settled.then(() => { if (callOrder.get(key) === settled) callOrder.delete(key) })
  return mine
}

/**
 * Enforces the global lock order: thread execution lease, then repository lease. A `source` of `{ change }` is a change
 * a person asked for: it also takes its folder between the two, and is refused while an agent works there, at once and
 * again under the thread's lease (`agentFolders.ts`). A folder whose snapshots live in a
 * hidden store is locked by the store, so the threads that share the folder take turns; the operation then runs with
 * Git going through the store.
 */
export async function withGitMutationLocks<T>(
  threadDirectory: string,
  repositoryPath: string,
  source: string | { change: string },
  operation: (repository: RepositoryIdentity) => Promise<T> | T,
  signal?: AbortSignal,
  heldThreadLease?: ThreadLeaseHandle,
  /**
   * Ends the operation's Git commands too (see `gitCancellationScope`). The repository's lock goes only once nothing they
   * started is left: when a stopped command left processes, the operation still ends, and the lock is kept until they
   * are gone, however long that takes. A factory starts the deadline after acquiring the repository lease.
   */
  workSignal?: AbortSignal | (() => AbortSignal),
  /** Background cleanup can give up a busy repository and try again on its next pass. */
  repositoryWaitMs?: number
): Promise<T> {
  if (heldThreadLease) assertHeldThreadLease(threadDirectory, heldThreadLease)
  const change = typeof source === 'string' ? undefined : source.change
  if (change) await refuseWhileAgentWorks(repositoryPath)
  const heldRepositories = mutationContext.getStore()
  const start = async (): Promise<{ store: HiddenStore | undefined; repository: RepositoryIdentity; threadLease: Promise<ThreadLeaseHandle> }> => {
    // The thread's own store, read from its record: the same folder may also be a person's repository now.
    const store = await threadSnapshotStoreAsync(threadDirectory, repositoryPath)
    const repository = store ? hiddenStoreIdentity(store) : await resolveRepositoryIdentityAsync(repositoryPath, { requireMutationCapability: true })
    if (heldRepositories?.has(repository.key)) throw new Error('Nested repository mutation is not allowed; finish the owning operation first.')
    // Its first attempt runs now, so a free lease goes to the first caller.
    return { store, repository, threadLease: heldThreadLease ? Promise.resolve(heldThreadLease) : waitAcquireExecutionLease(threadDirectory, { source: change ?? source as string, signal }) }
  }
  // Callers for one thread start waiting for its lease in the order they called, as when the repository was found synchronously.
  const started = heldThreadLease ? await start() : await inCallOrder(resolve(threadDirectory), start)
  const { store, repository } = started
  const threadLease = await started.threadLease
  const run = async (): Promise<T> => {
    const repositoryLease = await acquireRepositoryLease(repository, { signal, maxWaitMs: repositoryWaitMs })
    // What the turn read of its folder before this lease is read again under it: HEAD may have moved while it waited.
    forgetRepositoryFacts()
    const cancelWork = typeof workSignal === 'function' ? workSignal() : workSignal
    const scope = cancelWork ? gitCancellationScope(cancelWork) : undefined
    try {
      const held = new Set([...(heldRepositories ?? []), repository.key])
      const work = async (): Promise<T> => store ? inHiddenStore(store, () => operation(repository)) : operation(repository)
      return await mutationContext.run(held, () => scope ? scope.run(work) : work())
    } finally {
      const survivors = scope?.survivorsGone()
      // Processes a stopped command left keep the repository locked until they are gone, however long; never released early.
      if (survivors) {
        // Said in the lease file, so whoever waits is told what keeps it held.
        repositoryLease.retainFor(scope!.survivorPids())
        void survivors.then(() => repositoryLease.release())
      }
      else repositoryLease.release()
    }
  }
  try {
    return await (change ? changeFolder(repositoryPath, run) : run())
  } finally {
    if (!heldThreadLease) releaseExecutionLeaseHandle(threadLease)
  }
}
