import { useEffect, useState } from 'react'
import type { PendingUserQuestions, ThreadActivitySnapshot } from '../../shared/types'
import { isQualifiedId } from '../../shared/threadRef'
import { useAppStore } from '../stores/appStore'
import { permissionRequestOptions } from '../chat/components/agent-elements/tools/permission-request'

/** The threads of `pending` that wait for a permission request (not only an agent question). */
export function threadsAwaitingApproval(pending: readonly PendingUserQuestions[]): Set<string> {
  const out = new Set<string>()
  for (const entry of pending) {
    if (entry.threadId && permissionRequestOptions(entry)) out.add(entry.threadId)
  }
  return out
}

function awaitingKey(activity: ThreadActivitySnapshot): string {
  return Object.keys(activity)
    .filter((threadId) => activity[threadId] === 'awaiting_input')
    .sort()
    .join('\n')
}

type PendingRead = (threadId?: string) => Promise<PendingUserQuestions[]>

/** One answer of `readThreadsAwaitingApproval`: this computer's own threads, or one thread of another computer. */
export type ApprovalPart = { local: ReadonlySet<string> } | { threadId: string; approval: boolean }

/**
 * Which of the waiting threads (`key`) wait for an approval, each part given to `apply` as it answers: this computer's
 * own at once, and a thread of another computer when that computer does (it is read there, on its own: this computer
 * does not hold its requests). A slow computer, or a link that dropped, holds back only its own threads. A read that
 * fails counts as no approval (an older daemon, a computer gone offline), so its threads keep saying "Input".
 */
export function readThreadsAwaitingApproval(key: string, read: PendingRead, apply: (part: ApprovalPart) => void): Promise<void> {
  const local = read().then((pending) => threadsAwaitingApproval(pending ?? []), () => new Set<string>())
    .then((threads) => apply({ local: threads }))
  const remote = key.split('\n').filter(isQualifiedId).map((threadId) =>
    read(threadId).then((pending) => (pending ?? []).some((entry) => permissionRequestOptions(entry)), () => false)
      .then((approval) => apply({ threadId, approval })))
  return Promise.all([local, ...remote]).then(() => undefined)
}

/**
 * `current` with `part` applied: this computer's threads replaced by a local part, one thread of another computer set by
 * its own. Another computer's thread that no longer waits is dropped, and one that still does keeps what was last read
 * until its next read answers, so a request asked on another thread does not turn it back to "Input" meanwhile.
 */
export function withApprovalPart(current: ReadonlySet<string>, waiting: ReadonlySet<string>, part?: ApprovalPart): ReadonlySet<string> {
  const next = new Set<string>()
  for (const threadId of current) {
    if (!isQualifiedId(threadId)) {
      if (!part || !('local' in part)) next.add(threadId)
    } else if (waiting.has(threadId) && !(part && 'threadId' in part && part.threadId === threadId)) next.add(threadId)
  }
  if (part && 'local' in part) for (const threadId of part.local) next.add(threadId)
  else if (part?.approval) next.add(part.threadId)
  return next.size === current.size && [...next].every((threadId) => current.has(threadId)) ? current : next
}

/**
 * Which threads that wait for the user wait for an approval, so the sidebar can say so instead of
 * "Input". Read again whenever the set of waiting threads changes, or a request is asked or settled.
 */
export function useThreadsAwaitingApproval(): ReadonlySet<string> {
  const key = useAppStore((state) => awaitingKey(state.threadActivity))
  const [threads, setThreads] = useState<ReadonlySet<string>>(() => new Set())
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    const orchestrator = window.mousse?.orchestrator
    if (!orchestrator?.onQuestionsPending) return
    const bump = () => setRevision((value) => value + 1)
    const offPending = orchestrator.onQuestionsPending(bump)
    const offCleared = orchestrator.onQuestionsCleared(bump)
    return () => {
      offPending()
      offCleared()
    }
  }, [])

  useEffect(() => {
    const read = window.mousse?.orchestrator?.pendingQuestions
    if (!key) {
      setThreads((current) => (current.size ? new Set() : current))
      return
    }
    if (!read) return
    const waiting = new Set(key.split('\n'))
    let live = true
    setThreads((current) => withApprovalPart(current, waiting))
    void readThreadsAwaitingApproval(key, read, (part) => {
      if (live) setThreads((current) => withApprovalPart(current, waiting, part))
    })
    return () => {
      live = false
    }
  }, [key, revision])

  return threads
}
