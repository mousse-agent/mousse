import { create } from 'zustand'
import type { Thread } from '../../shared/types'

/**
 * Deletes this window asked for, by thread: `deleting` from the confirmation until the service answers, then `deleted`
 * until the service's list no longer has the thread. The sidebar leaves them out from the confirmation on
 * (`withoutPendingDeletes`), so the row goes at once; the threads the service lists are never changed here.
 */
export type PendingDelete = 'deleting' | 'deleted'
export const usePendingDeletes = create<{ pending: ReadonlyMap<string, PendingDelete> }>(() => ({ pending: new Map() }))

/** A deleted thread the service still lists after this long shows again: its list is the truth. */
export const DELETED_HIDDEN_MS = 10_000

function update(change: (pending: Map<string, PendingDelete>) => void): void {
  usePendingDeletes.setState((state) => {
    const pending = new Map(state.pending)
    change(pending)
    return { pending }
  })
}

/**
 * Hides `threadIds` until their delete answers. `settle` then keeps the ones deleted hidden until the service's list
 * drops them (`forgetListedDeletes`), and shows the others again at once.
 */
export function markPendingDeletes(threadIds: readonly string[]): { settle(deleted: readonly string[]): void } {
  update((pending) => { for (const id of threadIds) pending.set(id, 'deleting') })
  return {
    settle(deleted) {
      const gone = new Set(deleted)
      update((pending) => {
        for (const id of threadIds) {
          if (pending.get(id) !== 'deleting') continue
          if (gone.has(id)) pending.set(id, 'deleted')
          else pending.delete(id)
        }
      })
      if (gone.size) setTimeout(() => update((pending) => { for (const id of gone) if (pending.get(id) === 'deleted') pending.delete(id) }), DELETED_HIDDEN_MS)
    }
  }
}

/** The service gave `threadId` back to Archived (its delete could not finish): its row shows again at once. */
export function forgetPendingDelete(threadId: string): void {
  if (usePendingDeletes.getState().pending.has(threadId)) update((pending) => { pending.delete(threadId) })
}

/** Drops the marks of deleted threads the service no longer lists: nothing is left to hide. */
export function forgetListedDeletes(listed: readonly Thread[]): void {
  const { pending } = usePendingDeletes.getState()
  if (![...pending.values()].includes('deleted')) return
  const ids = new Set(listed.map((thread) => thread.id))
  if ([...pending].every(([id, mark]) => mark !== 'deleted' || ids.has(id))) return
  update((next) => { for (const [id, mark] of pending) if (mark === 'deleted' && !ids.has(id)) next.delete(id) })
}

/** `threads` without the ones being deleted from this window. Unchanged when none are. */
export function withoutPendingDeletes(threads: readonly Thread[], pending: ReadonlyMap<string, PendingDelete>): Thread[] {
  if (pending.size === 0) return threads as Thread[]
  const kept = threads.filter((thread) => !pending.has(thread.id))
  return kept.length === threads.length ? (threads as Thread[]) : kept
}
