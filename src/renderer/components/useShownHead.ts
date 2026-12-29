import { useMemo, useReducer, useRef } from 'react'
import type { PullRequestDetail } from '../../shared/pullRequests'
import { headMoved, newCommitsLine, withShownHead, type HostDetail } from './pullRequestActivityLogic'

/**
 * Keeps the code of the page as it was when it was opened, however often it is read again: commits that came in since
 * are only counted (`line`) until the person asks for them. Leaving the page and coming back opens it anew.
 */
export function useShownHead(latest: HostDetail | null): { page: HostDetail | null; line: string | null; showLatest: () => void; expectCommits: (expected: boolean) => void } {
  const pull = latest && 'headSha' in latest ? latest : null
  const shown = useRef<PullRequestDetail | null>(null)
  // `now`: the person asked for the newest. `next`: their own change brings the next commits.
  const accept = useRef<'now' | 'next' | null>(null)
  const [, render] = useReducer((count: number) => count + 1, 0)
  const samePage = shown.current?.url === pull?.url
  const moved = samePage && headMoved(shown.current, pull)
  if (!moved || accept.current) {
    if (moved || accept.current === 'now' || !samePage) accept.current = null
    shown.current = pull
  }
  const held = shown.current
  const page = useMemo(() => (pull && held && held !== pull && headMoved(held, pull) ? withShownHead(held, pull) : latest), [latest, held])
  return {
    page,
    line: page !== latest && pull && held ? newCommitsLine(held, pull) : null,
    showLatest: () => {
      accept.current = 'now'
      render()
    },
    expectCommits: (expected) => { accept.current = expected ? 'next' : null }
  }
}
