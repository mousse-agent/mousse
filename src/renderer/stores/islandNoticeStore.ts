import { useEffect } from 'react'
import { create } from 'zustand'
import type { ComposerNoticeAction } from '../components/ComposerNotice'

/**
 * A notice about the thread's own subagents (a usage limit paused them), carried by the background work island
 * instead of a row of its own above the composer: the island already shows those subagents, so it is the one place
 * the notice is said.
 */
export interface IslandNotice {
  /** The thread's own subagents it is about: each paused, or with a paused one below it. */
  threadIds: string[]
  /** Warning while it waits; error when the last press failed. */
  tone: 'warning' | 'error'
  /** One line without the subagent's name: "Hit a usage limit · resumes 3:40 PM", or why Try now failed. */
  text: string
  /** The full wording, on hover. */
  tooltip: string
  /** Try now. */
  action: ComposerNoticeAction
  /** Hides an error. */
  onDismiss?: () => void
}

interface IslandNoticeState {
  /** By parent thread: the notice its island carries. */
  notices: Record<string, IslandNotice>
  /** By parent thread: how many islands show (and so carry its notice). */
  claims: Record<string, number>
}

const useIslandNoticeStore = create<IslandNoticeState>(() => ({ notices: {}, claims: {} }))

/** Puts (or with `null` takes away) the notice the island of `threadId` carries. */
export function setIslandNotice(threadId: string, notice: IslandNotice | null): void {
  useIslandNoticeStore.setState((state) => {
    const notices = { ...state.notices }
    if (notice) notices[threadId] = notice
    else if (threadId in notices) delete notices[threadId]
    else return state
    return { notices }
  })
}

/** The notice the island of `threadId` carries, if any. */
export function useIslandNotice(threadId: string | null | undefined): IslandNotice | undefined {
  return useIslandNoticeStore((state) => (threadId ? state.notices[threadId] : undefined))
}

/** Whether an island above the composer of `threadId` shows, and so carries its subagents' notice. */
export function useIslandShown(threadId: string | null | undefined): boolean {
  return useIslandNoticeStore((state) => Boolean(threadId && state.claims[threadId]))
}

/** Says, while mounted, that the island of `threadId` shows. */
export function useClaimIsland(threadId: string): void {
  useEffect(() => {
    const change = (by: number) => useIslandNoticeStore.setState((state) => {
      const claims = { ...state.claims }
      const count = (claims[threadId] ?? 0) + by
      if (count > 0) claims[threadId] = count
      else delete claims[threadId]
      return { claims }
    })
    change(1)
    return () => change(-1)
  }, [threadId])
}
