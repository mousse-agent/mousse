import { useEffect, useMemo, useRef, useState } from 'react'
import type { BotLaunchedThread } from '../../../shared/bots/personal/chat'
import { subagentDescendantsIn } from '../../../shared/threadLineage'
import type { PendingUserQuestions } from '../../../shared/types'
import {
  PermissionRequestContext,
  PermissionRequestRow,
  permissionRequestOptions,
  type PermissionOptions
} from '../../chat/components/agent-elements/tools/permission-request'
import { personalBotsEvents } from '../../services/personalBotsClient'
import { useAppStore } from '../../stores/appStore'
import { launchedThreadBlock, useComputersStore } from '../../lib/computers'

interface Worker {
  threadId: string
  title: string
}

/**
 * Read through the same owner route as an open thread, including for a worker on another computer. A worker on a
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

  return <div className="bot-thread-approvals">
    {waiting.map((worker) => <WorkerApprovals key={worker.threadId} botId={botId} {...worker} />)}
  </div>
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

  if (!requests.length) return null
  return <section className="bot-thread-approval-group" aria-label={`Approvals for ${title}`}>
    <div className="bot-thread-approval-title">{title}</div>
    {requests.map(({ pending, options }) => (
      <WorkerApproval key={pending.requestId} threadId={threadId} pending={pending} options={options}
        onSettled={() => {
          settled.current.add(pending.requestId)
          setRequests((current) => current.filter((entry) => entry.pending.requestId !== pending.requestId))
        }} />
    ))}
  </section>
}

function WorkerApproval({ threadId, pending, options, onSettled }: WorkerRequest & { threadId: string; onSettled(): void }) {
  const [chosen, setChosen] = useState<string | null>(null)
  const [error, setError] = useState(false)
  const submitting = useRef(false)
  const question = pending.questions[0]!

  const answer = async (optionId: string) => {
    if (submitting.current) return
    submitting.current = true
    setChosen(optionId)
    setError(false)
    try {
      // A person clicked this button. The normal GUI answer call records that person, even over the Bridge.
      const outcome = await window.mousse.orchestrator.answerQuestionsDetailed(pending.requestId, { [question.id]: optionId }, threadId)
      if (outcome.ok || outcome.reason === 'already_answered' || outcome.reason === 'cancelled') {
        onSettled()
        return
      }
    } catch {
      // The request stays available to retry if the decision did not get through.
    }
    submitting.current = false
    setChosen(null)
    setError(true)
  }

  return <PermissionRequestContext.Provider value={{
    [pending.requestId]: { options, approval: pending.approval, chosen, onAnswer: (optionId) => void answer(optionId) }
  }}>
    <PermissionRequestRow data={{ requestId: pending.requestId, action: 'tool', prompt: question.prompt, status: 'pending' }} />
    {error && <p className="permission-request-note" role="alert">Couldn’t send your decision. Try again.</p>}
  </PermissionRequestContext.Provider>
}
