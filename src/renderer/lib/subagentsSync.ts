import type { SubagentSummary, SubagentsUpdatedEvent } from '../../shared/subagents'

export interface SubagentsSyncDeps {
  list: (threadId: string) => Promise<SubagentSummary[]>
  onUpdated: (cb: (event: SubagentsUpdatedEvent) => void) => () => void
  apply: (threadId: string, subagents: SubagentSummary[]) => void
  /** Wait after an update before refetching, so a burst of run events costs one request. */
  debounceMs?: number
  /** Waits before asking again after a failed read, one per failure in a row; the last repeats. */
  retryDelaysMs?: readonly number[]
}

/** A read that failed is asked again after these waits, longer each time, then every 30 s while the thread is watched. */
const RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 5_000, 10_000, 30_000]

interface Watched {
  watchers: number
  /** A read is on its way: at most one per thread, so a slow computer is never asked again before it has answered. */
  inFlight: boolean
  /** Something changed while the read was out: one more read follows when it ends. */
  stale: boolean
  failures: number
  timer?: ReturnType<typeof setTimeout>
  /** When the pending timer fires: a later note never moves it back, so notes that keep coming cannot hold a read off. */
  dueAt?: number
}

/**
 * Keeps the store's subagent list current for the threads something is watching: one read when a thread gains its first
 * watcher, then one debounced read per burst of `subagents.updated` events for it. One read per thread is out at a time
 * and every answer is applied, in order: a change while a read is out asks once more when it ends, so a thread on another
 * computer, whose read can take longer than its subagents take to change, still shows each answer instead of none. A
 * read that fails is asked again with growing waits until one succeeds or nothing watches the thread.
 */
export function createSubagentsSync(deps: SubagentsSyncDeps): { watch: (threadId: string) => () => void } {
  const debounceMs = deps.debounceMs ?? 150
  const retryDelays = deps.retryDelaysMs?.length ? deps.retryDelaysMs : RETRY_DELAYS_MS
  const watched = new Map<string, Watched>()
  let unsubscribe: (() => void) | null = null

  /** Reads the thread after `ms`, or sooner when a read is already due sooner: a wait is only ever brought forward. */
  const wait = (threadId: string, state: Watched, ms: number): void => {
    const dueAt = Date.now() + ms
    if (state.timer !== undefined && state.dueAt !== undefined && state.dueAt <= dueAt) return
    clearTimeout(state.timer)
    state.dueAt = dueAt
    state.timer = setTimeout(() => {
      state.timer = undefined
      state.dueAt = undefined
      if (watched.get(threadId) === state) read(threadId, state)
    }, ms)
  }

  const read = (threadId: string, state: Watched): void => {
    if (state.inFlight) {
      state.stale = true
      return
    }
    state.inFlight = true
    state.stale = false
    // A thread let go (or let go and watched again) while the read was out is another state: the answer goes nowhere.
    const current = (): boolean => watched.get(threadId) === state
    void deps.list(threadId).then(
      (subagents) => {
        state.inFlight = false
        if (!current()) return
        state.failures = 0
        deps.apply(threadId, subagents)
        if (state.stale) read(threadId, state)
      },
      () => {
        state.inFlight = false
        if (!current()) return
        // The last list stays in place; the thread is asked again, sooner when something changed meanwhile.
        const delay = retryDelays[Math.min(state.failures, retryDelays.length - 1)]
        state.failures += 1
        wait(threadId, state, state.stale ? Math.min(delay, debounceMs) : delay)
      }
    )
  }

  return {
    watch(threadId) {
      let state = watched.get(threadId)
      if (state) state.watchers += 1
      else {
        state = { watchers: 1, inFlight: false, stale: false, failures: 0 }
        watched.set(threadId, state)
        read(threadId, state)
      }
      unsubscribe ??= deps.onUpdated(({ parentThreadId }) => {
        const target = watched.get(parentThreadId)
        if (!target) return
        if (target.inFlight) target.stale = true
        else wait(parentThreadId, target, debounceMs)
      })
      const mine = state
      let released = false
      return () => {
        if (released) return
        released = true
        mine.watchers -= 1
        if (mine.watchers > 0) return
        clearTimeout(mine.timer)
        if (watched.get(threadId) === mine) watched.delete(threadId)
        if (watched.size === 0) {
          unsubscribe?.()
          unsubscribe = null
        }
      }
    }
  }
}
