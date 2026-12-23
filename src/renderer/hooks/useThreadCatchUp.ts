import { useEffect, useState } from 'react'
import { parseQualifiedId } from '../../shared/threadRef'
import { useComputer } from '../lib/computers'
import { useAppStore } from '../stores/appStore'
import { useThreadFreshness } from './useThreadFreshness'

/** Catch-up is silent this long; only a slower one says "Syncing…". */
export const SYNC_SHOW_AFTER_MS = 400
/** After this long, the line also names the computer. */
export const SYNC_NAME_AFTER_MS = 3000
/** After this long the line goes, and the thread's computer bar says what is wrong. */
export const SYNC_GIVE_UP_MS = 10_000
/** Once shown, the line stays at least this long. */
export const SYNC_MIN_SHOWN_MS = 300
/** How long the line takes to fade in or out. */
export const SYNC_FADE_MS = 160

/**
 * Where a thread's catch-up is, as its status line shows it:
 * - `idle`: nothing to catch up, or nothing to show yet (`waiting`, the first SYNC_SHOW_AFTER_MS);
 * - `shown`: "Syncing…"; `leaving`: fading out after it caught up;
 * - `gave-up`: it took longer than SYNC_GIVE_UP_MS, so the line is gone and the computer bar speaks instead.
 */
export type CatchUpPhase = 'idle' | 'waiting' | 'shown' | 'leaving' | 'gave-up'

export interface CatchUp {
  phase: CatchUpPhase
  /** When catching up started (ms). */
  since?: number
  /** When the line was first shown (ms). */
  shownAt?: number
}

/**
 * The next phase from the current one, whether the thread is catching up, and the time. `at` is when this must be
 * asked again (a timer), if ever.
 */
export function nextCatchUp(current: CatchUp, catching: boolean, now: number, startedAt?: number): CatchUp & { at?: number } {
  if (catching) {
    if (current.phase === 'idle' || current.phase === 'leaving') {
      const since = startedAt ?? now
      return nextCatchUp({ phase: 'waiting', since }, true, now)
    }
    const since = current.since ?? now
    if (current.phase === 'gave-up') return current
    if (now - since >= SYNC_GIVE_UP_MS) return { phase: 'gave-up', since }
    if (current.phase === 'waiting') {
      if (now - since >= SYNC_SHOW_AFTER_MS) return { phase: 'shown', since, shownAt: now, at: since + SYNC_GIVE_UP_MS }
      return { ...current, at: since + SYNC_SHOW_AFTER_MS }
    }
    return { ...current, at: since + SYNC_GIVE_UP_MS }
  }
  if (current.phase === 'waiting' || current.phase === 'gave-up' || current.phase === 'idle') return { phase: 'idle' }
  if (current.phase === 'shown') {
    const leaveAt = (current.shownAt ?? now) + SYNC_MIN_SHOWN_MS
    if (now < leaveAt) return { ...current, at: leaveAt }
    return { phase: 'leaving', since: current.since, shownAt: now, at: now + SYNC_FADE_MS }
  }
  // Leaving: gone once faded.
  const goneAt = (current.shownAt ?? now) + SYNC_FADE_MS
  return now < goneAt ? { ...current, at: goneAt } : { phase: 'idle' }
}

/** The computer a thread runs on, by its row or its qualified id; undefined for this computer. */
export function useThreadNode(threadId: string | null | undefined): string | undefined {
  const node = useAppStore((s) => (threadId ? s.threads.find((thread) => thread.id === threadId)?.node : undefined))
  return node ?? parseQualifiedId(threadId ?? '')?.node
}

/**
 * Whether a thread of another computer is catching up: it shows a copy saved on this computer and its live thread
 * has not arrived yet, or its computer is catching up after waking. A computer that cannot be reached is never
 * catching up: its offline bar says so instead.
 */
export function useThreadCatchUp(threadId: string | null | undefined): CatchUp & { name?: string; named: boolean } {
  const node = useThreadNode(threadId)
  const refreshingLocal = useAppStore((s) => !node && s.activeThreadId === threadId && s.transcriptPending && s.messages.length > 0)
  const computer = useComputer(node)
  const freshness = useThreadFreshness(node ? threadId : undefined)
  const status = computer?.status?.kind
  const reachable = !!computer && computer.online !== false && status !== 'offline' && status !== 'update' && status !== 'denied'
  const catching = refreshingLocal || (!!node && reachable && (freshness?.refreshing === true || computer?.catchingUpSince !== undefined))
  const startedAt = computer?.catchingUpSince
  const [state, setState] = useState<CatchUp & { at?: number }>({ phase: 'idle' })
  const [, setTick] = useState(0)
  useEffect(() => {
    setState((current) => {
      const next = nextCatchUp(current, catching, Date.now(), startedAt)
      return next.phase === current.phase && next.at === current.at ? current : next
    })
  }, [catching, startedAt, state.at])
  useEffect(() => {
    if (state.at === undefined) return
    const timer = window.setTimeout(() => setTick((tick) => tick + 1), Math.max(0, state.at - Date.now()))
    // The tick re-runs the step above through `state.at` changing, or forces a re-check of the same `at`.
    return () => window.clearTimeout(timer)
  }, [state.at])
  const named = state.phase === 'shown' && state.since !== undefined && Date.now() - state.since >= SYNC_NAME_AFTER_MS
  const nameAt = state.phase === 'shown' && state.since !== undefined ? state.since + SYNC_NAME_AFTER_MS : undefined
  useEffect(() => {
    if (nameAt === undefined || named) return
    const timer = window.setTimeout(() => setTick((tick) => tick + 1), Math.max(0, nameAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [nameAt, named])
  // A tick that fell due re-evaluates the phase.
  const due = state.at !== undefined && Date.now() >= state.at
  useEffect(() => {
    if (!due) return
    setState((current) => {
      const next = nextCatchUp(current, catching, Date.now(), startedAt)
      return next
    })
  })
  return { phase: state.phase, since: state.since, shownAt: state.shownAt, name: computer?.name, named }
}
