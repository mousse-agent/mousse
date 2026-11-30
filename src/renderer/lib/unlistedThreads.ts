import { useEffect, useState } from 'react'
import type { Thread } from '../../shared/types'

/**
 * A thread a link names that this window does not list, read from the service that runs it (`threads.get`, routed to
 * another computer for a qualified id, as that computer allows). The list can lag behind a thread just started, or
 * leave one out, so only the service says a thread is gone: null when it no longer has it. An error (its computer out
 * of reach, not sharing, or a delete still under way) says nothing either way.
 */

/** How long an answer is reused for other links to the same thread before the service is asked again. */
const ANSWER_KEPT_MS = 30_000

const asked = new Map<string, { at: number; answer: Promise<Thread | null> }>()

/** The thread as its service has it now, or null once it is gone. Links to the same thread share one read. */
export function readUnlistedThread(threadId: string): Promise<Thread | null> {
  const now = Date.now()
  const kept = asked.get(threadId)
  if (kept && now - kept.at < ANSWER_KEPT_MS) return kept.answer
  const answer = Promise.resolve()
    .then(() => window.mousse.threads.get(threadId))
    .then((thread) => thread ?? null)
  // A failed read is not kept: the next link or click asks again.
  answer.catch(() => { if (asked.get(threadId)?.answer === answer) asked.delete(threadId) })
  asked.set(threadId, { at: now, answer })
  return answer
}

/** Forgets every kept answer (tests). */
export function forgetUnlistedThreads(): void {
  asked.clear()
}

export type UnlistedThread =
  | { kind: 'checking' }
  | { kind: 'found'; thread: Thread }
  | { kind: 'gone' }
  /** The service could not say: the link is neither live nor deleted as far as this window knows. */
  | { kind: 'unknown' }

/** What the service says of `threadId` while `ask` is true (the window does not list it); null while it is not asked. */
export function useUnlistedThread(threadId: string, ask: boolean): UnlistedThread | null {
  const [read, setRead] = useState<{ threadId: string; state: UnlistedThread } | null>(null)
  useEffect(() => {
    if (!ask) return
    let live = true
    setRead({ threadId, state: { kind: 'checking' } })
    readUnlistedThread(threadId).then(
      (thread) => { if (live) setRead({ threadId, state: thread ? { kind: 'found', thread } : { kind: 'gone' } }) },
      () => { if (live) setRead({ threadId, state: { kind: 'unknown' } }) }
    )
    return () => { live = false }
  }, [threadId, ask])
  if (!ask) return null
  return read?.threadId === threadId ? read.state : { kind: 'checking' }
}
