import { useEffect, useState } from 'react'
import type { Thread } from '../../shared/types'
import { useAppStore } from '../stores/appStore'
import { useComputersStore } from './computers'

/**
 * A thread a link names that this window does not list, read from the service that runs it (`threads.get`, routed to
 * another computer for a qualified id, as that computer allows). The list can lag behind a thread just started, or
 * leave one out, so only the service says a thread is gone: an explicit null when it no longer has it. Anything else
 * (an error: its computer out of reach, not sharing, or a delete still under way; or an answer that is not a thread)
 * says nothing either way.
 */

/** Reads under way, by profile and thread: links to the same thread share one read while it runs, and none after. */
const reading = new Map<string, Promise<Thread | null>>()

/** The thread as its service has it now, or null once it is gone; it throws when the service could not say. */
export function readUnlistedThread(threadId: string): Promise<Thread | null> {
  const key = `${useAppStore.getState().profileId}\u0000${threadId}`
  const running = reading.get(key)
  if (running) return running
  const answer = Promise.resolve()
    .then(() => window.mousse.threads.get(threadId))
    .then((thread) => {
      if (thread === null) return null
      if (thread && typeof thread === 'object' && thread.id === threadId) return thread
      throw new Error('The service did not say whether this thread is there.')
    })
    .finally(() => { if (reading.get(key) === answer) reading.delete(key) })
  reading.set(key, answer)
  return answer
}

export type UnlistedThread =
  | { kind: 'checking' }
  | { kind: 'found'; thread: Thread }
  | { kind: 'gone' }
  /** The service could not say: the link is neither live nor deleted as far as this window knows. */
  | { kind: 'unknown' }

/**
 * What the service says of `threadId` while `ask` is true (the window does not list it); null while it is not asked.
 * An answer belongs to the profile it was read in: another profile asks again.
 */
export function useUnlistedThread(threadId: string, ask: boolean): UnlistedThread | null {
  const profileId = useAppStore((state) => state.profileId)
  const [read, setRead] = useState<{ profileId: string; threadId: string; state: UnlistedThread } | null>(null)
  useEffect(() => {
    if (!ask) return
    let live = true
    readUnlistedThread(threadId).then(
      (thread) => { if (live) setRead({ profileId, threadId, state: thread ? { kind: 'found', thread } : { kind: 'gone' } }) },
      () => { if (live) setRead({ profileId, threadId, state: { kind: 'unknown' } }) }
    )
    return () => { live = false }
  }, [threadId, ask, profileId])
  if (!ask) return null
  return read?.threadId === threadId && read.profileId === profileId ? read.state : { kind: 'checking' }
}

/** Resolutions under way, by profile and reference: chips naming the same reference share one while it runs. */
const resolving = new Map<string, Promise<string | null>>()

/** The id this window reads a reference's thread by (`refs.openThread`), or null when it can't be opened from here. */
function resolveThreadRef(ref: string): Promise<string | null> {
  const key = `${useAppStore.getState().profileId}\u0000${ref}`
  const running = resolving.get(key)
  if (running) return running
  const answer = window.mousse.platformRequest
    .request<{ threadId?: unknown }>('refs.openThread', { ref })
    .then((opening) => (typeof opening?.threadId === 'string' ? opening.threadId : null), () => null)
    .finally(() => { if (resolving.get(key) === answer) resolving.delete(key) })
  resolving.set(key, answer)
  return answer
}

/**
 * The id a link's thread is read by in this window: a reference (`cmp_<computer>:<id>`, `isRef`) becomes its thread's
 * id here, or `<pairing>:<id>` for one on another computer, as `refs.openThread` resolves it. Anything else, and a
 * reference until it resolves or when it can't, comes back as it is; a click says why it can't be opened.
 */
export function useThreadRefTarget(linked: string, isRef: boolean): string {
  const profileId = useAppStore((state) => state.profileId)
  // The user's computers as last read: a reference that could not be opened is asked again once they change (a computer
  // paired since, or one that came online), so its chip finds the thread.
  const computers = useComputersStore((state) => state.listed)
  const statuses = useComputersStore((state) => state.statuses)
  const [read, setRead] = useState<{ profileId: string; linked: string; threadId: string | null } | null>(null)
  const failed = read?.linked === linked && read.profileId === profileId && read.threadId === null
  useEffect(() => {
    if (!isRef) return
    let live = true
    void resolveThreadRef(linked).then((threadId) => { if (live) setRead({ profileId, linked, threadId }) })
    return () => { live = false }
    // `computers` asks again only for a reference that failed; an opened one keeps its answer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linked, isRef, profileId, failed ? computers : undefined, failed ? statuses : undefined])
  if (!isRef || read?.linked !== linked || read.profileId !== profileId) return linked
  return read.threadId ?? linked
}
