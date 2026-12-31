import { useEffect, useMemo, useRef, useState } from 'react'
import type { BotLaunchedThread } from '../../../shared/bots/personal/chat'
import { subagentDescendantsIn } from '../../../shared/threadLineage'
import type { PendingUserQuestions, QuestionAnswerOutcome } from '../../../shared/types'
import {
  PermissionRequestContext,
  PermissionRequestRow,
  permissionRequestOptions,
  type PermissionOptions,
  type PermissionRequestControls
} from '../../chat/components/agent-elements/tools/permission-request'
import { answerNoticeTone, answerStillWaits, describeAnswerOutcome } from '../ComposerQuestionModal'
import { personalBotsEvents } from '../../services/personalBotsClient'
import { useAppStore } from '../../stores/appStore'
import { launchedThreadBlock, useComputersStore } from '../../lib/computers'
import { NeedsYouItem } from './BotNeedsYouSlot'

interface Worker {
  threadId: string
  title: string
}

/**
 * The approvals the threads a bot started wait on, each one an item of its chat's needs-you slot, drawn by the thread's
 * own approval row. Read through the same owner route as an open thread, including for a worker on another computer. A worker on a
 * computer this one can't reach (one a bot of another computer started there) has nothing to answer from here, and one
 * on a further computer is not read until this computer has read its computers (`launchedThreadBlock`).
 */
export function BotThreadApprovals({ botId, threads }: { botId: string; threads: readonly BotLaunchedThread[] }) {
  const inventory = useAppStore((state) => state.threads)
  const activity = useAppStore((state) => state.threadActivity)
  const computers = useComputersStore()
  const waiting = useMemo(() => {
    const workers = new Map<string, Worker>()
    const below = subagentDescendantsIn(inventory)
    const byId = new Map(inventory.map((thread) => [thread.id, thread]))
    for (const thread of threads) {
      if (launchedThreadBlock(thread, botId, computers) !== undefined) continue
      if (thread.status === 'needs_input' || activity[thread.threadId] === 'awaiting_input') workers.set(thread.threadId, thread)
      for (const id of below(thread.threadId)) {
        const child = byId.get(id)
        if (child && !child.archivedAt && activity[id] === 'awaiting_input') {
          workers.set(id, { threadId: id, title: child.name || 'Untitled thread' })
        }
      }
    }
    return [...workers.values()]
  }, [botId, threads, inventory, activity, computers])

  return <>
    {waiting.map((worker) => <WorkerApprovals key={worker.threadId} botId={botId} {...worker} />)}
  </>
}

type WorkerRequest = { pending: PendingUserQuestions; options: PermissionOptions }

function WorkerApprovals({ botId, threadId, title }: Worker & { botId: string }) {
  const [requests, setRequests] = useState<WorkerRequest[]>([])
  const revision = useRef(0)
  // A read that was already in flight when the owner answered may still contain that request.
  const settled = useRef(new Set<string>())
  useEffect(() => {
    const orchestrator = window.mousse.orchestrator
    const refresh = () => {
      const read = ++revision.current
      void orchestrator.pendingQuestions(threadId).then((pending) => {
        if (read !== revision.current) return
        setRequests(pending.flatMap((entry) => {
          const options = permissionRequestOptions(entry)
          return options && !settled.current.has(entry.requestId) ? [{ pending: entry, options }] : []
        }))
      }).catch(() => {
        // A computer that goes away may come back. Keep any details already read.
      })
    }
    const changed = (event: { threadId?: string }) => {
      if (event.threadId === threadId) refresh()
    }
    const offPending = orchestrator.onQuestionsPending(changed)
    const offCleared = orchestrator.onQuestionsCleared(changed)
    // Questions for hidden workers don't reach the app's thread view. Their bot still reports changes.
    const offBotChanged = personalBotsEvents().onChanged?.((event) => {
      if (event?.botId === botId || (event?.reread && !event.botId)) refresh()
    })
    refresh()
    return () => {
      ++revision.current
      offPending()
      offCleared()
      offBotChanged?.()
    }
  }, [botId, threadId])

  return <>
    {requests.map(({ pending, options }) => (
      <NeedsYouItem key={pending.requestId} itemKey={`approval:${pending.requestId}`} line={`An approval for ${title}`}>
        <div className="bot-thread-approvals">
          <section className="bot-thread-approval-group" aria-label={`Approvals for ${title}`}>
            <div className="bot-thread-approval-title">{title}</div>
            <WorkerApproval threadId={threadId} pending={pending} options={options}
              onSettled={() => {
                settled.current.add(pending.requestId)
                setRequests((current) => current.filter((entry) => entry.pending.requestId !== pending.requestId))
              }} />
          </section>
        </div>
      </NeedsYouItem>
    ))}
  </>
}

function WorkerApproval({ threadId, pending, options, onSettled }: WorkerRequest & { threadId: string; onSettled(): void }) {
  const [chosen, setChosen] = useState<string | null>(null)
  const [notice, setNotice] = useState<PermissionRequestControls['notice']>(null)
  // Answered elsewhere or gone: said for a moment before the card goes.
  const [closed, setClosed] = useState<{ text: string; outcome: QuestionAnswerOutcome } | null>(null)
  const submitting = useRef(false)
  const settledRef = useRef(onSettled)
  settledRef.current = onSettled
  const question = pending.questions[0]!

  useEffect(() => {
    if (!closed) return
    const timer = setTimeout(() => settledRef.current(), CLOSED_NOTE_MS)
    return () => clearTimeout(timer)
  }, [closed])

  const answer = async (optionId: string) => {
    if (submitting.current || closed) return
    submitting.current = true
    setChosen(optionId)
    setNotice(null)
    try {
      // A person clicked this button. The normal GUI answer call records that person, even over the Bridge. It is sent
      // again quietly while the computer that asked is busy or out of reach, and taken once.
      const outcome = await window.mousse.orchestrator.answerQuestionsDetailed(pending.requestId, { [question.id]: optionId }, threadId)
      if (outcome.ok) {
        onSettled()
        return
      }
      const text = describeAnswerOutcome(outcome)
      if (!answerStillWaits(outcome)) {
        // Already answered, closed or expired: the card says so, then goes.
        if (text) setClosed({ text, outcome })
        else onSettled()
        return
      }
      setNotice(text ? { text, tone: answerNoticeTone(outcome) } : null)
    } catch {
      // The answer did not reach this app's service: the request stays available to answer again.
      setNotice({ text: 'Couldn’t send your answer. Try again.', tone: 'alert' })
    }
    submitting.current = false
    setChosen(null)
  }

  return <PermissionRequestContext.Provider value={{
    [pending.requestId]: { options, approval: pending.approval, chosen, notice, onAnswer: (optionId) => void answer(optionId) }
  }}>
    <PermissionRequestRow data={{
      requestId: pending.requestId,
      action: 'tool',
      prompt: question.prompt,
      ...(!closed
        ? { status: 'pending' as const }
        : closed.outcome.reason === 'already_answered'
          ? { status: 'answered' as const, decision: closed.outcome.decision ?? 'reject', ...(closed.outcome.answeredBy ? { answeredBy: closed.outcome.answeredBy } : {}) }
          : { status: 'cancelled' as const })
    }} />
    {closed && <p className="permission-request-note" role="status">{closed.text}</p>}
  </PermissionRequestContext.Provider>
}

/** How long a card answered elsewhere says so before it goes. */
const CLOSED_NOTE_MS = 4_000
