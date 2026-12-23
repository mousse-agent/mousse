import { useAppStore } from '../stores/appStore'
import type { PendingUserQuestions } from '../../shared/types'

type Cleared = { threadId?: string; requestId: string }
interface ThreadQuestionListener {
  pending(question: PendingUserQuestions): void
  cleared(request: Cleared): void
  snapshot(questions: PendingUserQuestions[]): void
}

const reads = new Map<string, Promise<PendingUserQuestions[]>>()

function readPending(threadId: string): Promise<PendingUserQuestions[]> {
  const key = `${useAppStore.getState().profileId}\u0000${threadId}`
  const active = reads.get(key)
  if (active) return active
  const read = window.mousse.orchestrator.pendingQuestions(threadId).finally(() => {
    if (reads.get(key) === read) reads.delete(key)
  })
  reads.set(key, read)
  return read
}

/**
 * The questions and approvals of the thread shown. A side thread opens without a main-view snapshot (`readWaiting`). When
 * the window catches up with the service, the thread's are read again: one closed meanwhile was never told.
 */
export function watchThreadQuestions(threadId: string | null | undefined, listener: ThreadQuestionListener, readWaiting: boolean): () => void {
  const { orchestrator } = window.mousse
  const belongsHere = (id: string | undefined) => id === threadId || (!id && !readWaiting)
  // A change received while a snapshot is in flight wins over the older copy in the answer.
  let changes: Map<string, PendingUserQuestions | null> | undefined
  const offPending = orchestrator.onQuestionsPending((question) => {
    if (!belongsHere(question.threadId)) return
    changes?.set(question.requestId, question)
    listener.pending(question)
  })
  const offCleared = orchestrator.onQuestionsCleared((request) => {
    if (!belongsHere(request.threadId)) return
    changes?.set(request.requestId, null)
    listener.cleared(request)
  })
  const refresh = () => {
    if (!threadId) return
    const duringRead = new Map<string, PendingUserQuestions | null>()
    changes = duringRead
    void readPending(threadId).then((pending) => {
      if (changes !== duringRead) return
      const waiting = new Map(pending.filter((entry) => belongsHere(entry.threadId)).map((entry) => [entry.requestId, entry]))
      for (const [id, entry] of duringRead) {
        if (entry) waiting.set(id, entry)
        else waiting.delete(id)
      }
      listener.snapshot([...waiting.values()])
    }).catch(() => undefined).finally(() => {
      if (changes === duringRead) changes = undefined
    })
  }
  // With no thread named, any thread's questions may have changed while the window missed events.
  const offCaughtUp = orchestrator.onOpenQuestionsChanged?.((change) => {
    if (!change.threadId) refresh()
  })
  if (readWaiting) refresh()
  return () => {
    changes = undefined
    offPending()
    offCleared()
    offCaughtUp?.()
  }
}
