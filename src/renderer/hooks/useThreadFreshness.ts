import { useEffect } from 'react'
import { create } from 'zustand'
import type { ThreadFreshness } from '../../shared/types'

/** What the daemon last said of each thread of another computer: whether it shows a copy that may be out of date. */
const useFreshnessStore = create<Readonly<Record<string, ThreadFreshness>>>(() => ({}))

let unsubscribe: (() => void) | null = null

/** Takes every freshness the daemon pushes (`thread.freshness`), for any thread, once per window. */
function listen(): void {
  if (unsubscribe || !window.mousse?.threads?.onFreshness) return
  unsubscribe = window.mousse.threads.onFreshness((freshness) => {
    if (typeof freshness?.threadId !== 'string') return
    useFreshnessStore.setState((all) => {
      const { [freshness.threadId]: _gone, ...rest } = all
      return freshness.cached ? { ...rest, [freshness.threadId]: freshness } : rest
    }, true)
  })
}

/** The copy `threadId` shows when it may be out of date; undefined while it is current (or on this computer). */
export function useThreadFreshness(threadId: string | null | undefined): Extract<ThreadFreshness, { cached: true }> | undefined {
  useEffect(listen, [])
  const freshness = useFreshnessStore((all) => (threadId ? all[threadId] : undefined))
  return freshness?.cached ? freshness : undefined
}

/**
 * Whether `threadId` shows a copy that may be out of date. Only the change of this re-renders, not its `since` or
 * `refreshing`; a change back to false means the copy is current again (its stream reconnected and caught up).
 */
export function useThreadCached(threadId: string | null | undefined): boolean {
  useEffect(listen, [])
  return useFreshnessStore((all) => Boolean(threadId && all[threadId]?.cached))
}

/** "Showing cached copy from 11:44, refreshing…": the time is when the copy was last known current, never now. */
export function cachedCopyLabel(freshness: { since?: number; refreshing: boolean }, now: number): string {
  const { since, refreshing } = freshness
  let from = ''
  if (since !== undefined && Number.isFinite(since)) {
    const at = new Date(since)
    const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    from = new Date(now).toDateString() === at.toDateString()
      ? ` from ${time}`
      : ` from ${at.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`
  }
  return `Showing cached copy${from}${refreshing ? ', refreshing…' : ''}`
}
