import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { UIMessage } from 'ai'
import type { PendingUserQuestions, QuestionAnswerOutcome, ThreadApprovalRequest } from '../../shared/types'
import {
  permissionRequestOptions,
  withPermissionRequests,
  type LocalPermissionAnswer,
  type PermissionRequestControls,
  type PermissionRequestData
} from '../chat/components/agent-elements/tools/permission-request'
import { questionAnswerThreadId } from '../chat/components/agent-elements/tools/quick-action-approval'

/** The decision and scope the option `optionId` of a waiting request means. */
function answerOf(pending: PendingUserQuestions, optionId: string): LocalPermissionAnswer {
  const option = pending.questions[0]?.options.find((candidate) => candidate.id === optionId)
  return { decision: option?.decision === 'allow' ? 'allow' : 'reject', ...(option?.scope ? { scope: option.scope } : {}) }
}

/** The first waiting request this window can answer: what the composer's cue and the approval commands act on. */
export interface CurrentPermissionRequest {
  requestId: string
  prompt: string
  action: PermissionRequestData['action']
  controls: PermissionRequestControls
  /** Its inline row is on screen. */
  inView: boolean
}

/**
 * The open thread's permission requests (#416): the saved ones with the answers they got, and the
 * waiting ones this window can answer inline. A waiting request comes from the same events the
 * question dialog listens to; the saved list is read again whenever one is asked or settled.
 */
export function usePermissionRequests(
  threadId: string | null | undefined,
  onRefused: (text: string) => void,
  describe: (outcome: QuestionAnswerOutcome | undefined) => string | null,
  readWaiting = false
): {
  controls: Readonly<Record<string, PermissionRequestControls>>
  waiting: boolean
  current: CurrentPermissionRequest | null
  place: (messages: UIMessage[]) => UIMessage[]
} {
  const [waiting, setWaiting] = useState<PendingUserQuestions[]>([])
  const [saved, setSaved] = useState<ThreadApprovalRequest[]>([])
  const [answered, setAnswered] = useState<Record<string, LocalPermissionAnswer>>({})
  // Answers sent and not settled yet, by request: the row and the composer's cue share it, so a
  // request is answered once whichever is pressed.
  const [chosen, setChosen] = useState<Record<string, string>>({})
  const [inView, setInView] = useState<Record<string, boolean>>({})
  // The requests belong to the thread they were read for. A switch clears them in the render that shows the next
  // thread, so no frame offers one thread's approval under another's heading.
  const [owner, setOwner] = useState(threadId)
  if (owner !== threadId) {
    setOwner(threadId)
    setWaiting([])
    setSaved([])
    setAnswered({})
    setChosen({})
    setInView({})
  }
  const threadRef = useRef(threadId)
  threadRef.current = threadId
  const onRefusedRef = useRef(onRefused)
  onRefusedRef.current = onRefused
  const chosenRef = useRef(chosen)
  chosenRef.current = chosen

  const refresh = useCallback(() => {
    const id = threadRef.current
    const read = window.mousse?.orchestrator?.approvalRequests
    if (!id || !read) return
    void read(id)
      .then((requests) => {
        if (threadRef.current === id) setSaved(requests ?? [])
      })
      .catch(() => {
        // An older daemon, or a thread it cannot read: the waiting requests still show.
      })
  }, [])

  useEffect(() => {
    refresh()
    const orchestrator = window.mousse?.orchestrator
    if (!orchestrator) return
    const belongsHere = (id: string | undefined) => id === threadId || (!id && !readWaiting)
    // While a side panel's read is in flight, keep the newer events for each request it returns.
    let changes: Map<string, PendingUserQuestions | null> | undefined
    const offPending = orchestrator.onQuestionsPending((payload) => {
      if (!belongsHere(payload.threadId) || !permissionRequestOptions(payload)) return
      changes?.set(payload.requestId, payload)
      setWaiting((current) => [...current.filter((entry) => entry.requestId !== payload.requestId), payload])
      refresh()
    })
    const offCleared = orchestrator.onQuestionsCleared((payload) => {
      if (!belongsHere(payload.threadId)) return
      changes?.set(payload.requestId, null)
      setWaiting((current) => current.filter((entry) => entry.requestId !== payload.requestId))
      refresh()
    })
    const read = () => {
      if (!threadId) return
      const duringRead = new Map<string, PendingUserQuestions | null>()
      changes = duringRead
      void orchestrator.pendingQuestions(threadId).then((pending) => {
        if (changes !== duringRead) return
        const waiting = new Map(pending.filter((entry) => belongsHere(entry.threadId) && permissionRequestOptions(entry))
          .map((entry) => [entry.requestId, entry]))
        for (const [id, entry] of duringRead) {
          if (entry) waiting.set(id, entry)
          else waiting.delete(id)
        }
        setWaiting([...waiting.values()])
        refresh()
      }).catch(() => undefined).finally(() => {
        if (changes === duringRead) changes = undefined
      })
    }
    // Selecting a main thread already replays its pending questions; the side panel reads its own.
    const offReconnect = readWaiting ? window.mousse.app.onWindowReconnected(read) : undefined
    if (readWaiting) read()
    return () => {
      changes = undefined
      offPending()
      offCleared()
      offReconnect?.()
    }
  }, [threadId, refresh, readWaiting])

  const answer = useCallback(
    (pending: PendingUserQuestions, optionId: string) => {
      const question = pending.questions[0]
      if (!question || chosenRef.current[pending.requestId]) return
      chosenRef.current = { ...chosenRef.current, [pending.requestId]: optionId }
      setChosen(chosenRef.current)
      const settle = () =>
        setChosen((current) => {
          const { [pending.requestId]: _settled, ...rest } = current
          return rest
        })
      const target = questionAnswerThreadId(pending, threadRef.current)
      void window.mousse.orchestrator
        .answerQuestionsDetailed(pending.requestId, { [question.id]: optionId }, target)
        .then((outcome) => {
          // Taken, or no longer waiting (answered elsewhere, closed): either way it is not answerable here any more.
          if (outcome?.ok) setAnswered((current) => ({ ...current, [pending.requestId]: answerOf(pending, optionId) }))
          setWaiting((current) => current.filter((entry) => entry.requestId !== pending.requestId))
          settle()
          const refusal = describe(outcome)
          if (refusal) onRefusedRef.current(refusal)
          refresh()
        })
        .catch(() => {
          // The answer did not reach the daemon: the request stays answerable.
          settle()
        })
    },
    [describe, refresh]
  )

  // One callback per request, kept while it waits, so a row's observer is not rebuilt on every change.
  const inViewReporters = useRef(new Map<string, (visible: boolean) => void>())
  const reportInView = useCallback((requestId: string) => {
    let report = inViewReporters.current.get(requestId)
    if (!report) {
      report = (visible: boolean) =>
        setInView((current) => (Boolean(current[requestId]) === visible ? current : { ...current, [requestId]: visible }))
      inViewReporters.current.set(requestId, report)
    }
    return report
  }, [])

  const controls = useMemo(() => {
    const out: Record<string, PermissionRequestControls> = {}
    for (const pending of waiting) {
      const options = permissionRequestOptions(pending)
      if (!options || answered[pending.requestId]) continue
      out[pending.requestId] = {
        options,
        ...(pending.approval ? { approval: pending.approval } : {}),
        chosen: chosen[pending.requestId] ?? null,
        onAnswer: (optionId) => answer(pending, optionId),
        onInView: reportInView(pending.requestId)
      }
    }
    return out
  }, [waiting, answered, chosen, answer, reportInView])

  const current = useMemo((): CurrentPermissionRequest | null => {
    const first = waiting.find((pending) => controls[pending.requestId])
    if (!first) return null
    return {
      requestId: first.requestId,
      prompt: saved.find((request) => request.requestId === first.requestId)?.prompt ?? first.questions[0]!.prompt,
      action: saved.find((request) => request.requestId === first.requestId)?.action ?? 'tool',
      controls: controls[first.requestId]!,
      inView: Boolean(inView[first.requestId])
    }
  }, [waiting, saved, controls, inView])

  const place = useCallback(
    (messages: UIMessage[]) => withPermissionRequests(messages, saved, waiting, answered),
    [saved, waiting, answered]
  )

  return { controls, waiting: Object.keys(controls).length > 0, current, place }
}
