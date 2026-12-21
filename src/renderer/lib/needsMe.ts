import { useEffect, useMemo, useState } from 'react'

import type { PendingUserQuestions, Thread, ThreadActivitySnapshot } from '../../shared/types'
import { threadAttention } from '../../shared/threadAttention'
import { hiddenFromOwner, rollUpActivities, visibleThreads } from '../../shared/threadLineage'
import { isThreadStarted } from '../../shared/threadTitle'
import { useAppStore } from '../stores/appStore'
import { useChatsStore } from '../stores/chatsStore'
import { useBotsStore } from '../stores/botsStore'
import { summaryPresence } from '../../shared/bots/personal/presence'

function newestFirst(a: Thread, b: Thread): number {
  return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')
}

/**
 * The threads whose wait the bot that started them answers (`PendingUserQuestions.supervised`): every request each
 * waits on is marked. A question asked without waiting is no wait.
 */
export function supervisedWaits(pending: readonly PendingUserQuestions[]): Set<string> {
  const waits = new Map<string, boolean>()
  for (const entry of pending) {
    if (!entry.threadId || entry.wait === false) continue
    waits.set(entry.threadId, (waits.get(entry.threadId) ?? true) && entry.supervised === true)
  }
  return new Set([...waits].filter(([, supervised]) => supervised).map(([threadId]) => threadId))
}

/**
 * The threads with a question the agent asked without waiting (`question_ask` with `wait: false`) still open for the
 * person. Its turn carries on, so its activity stays working, but the person still owes an answer. A question that
 * waits shows in activity already. The service marks only waits as answered by the starting bot (`supervised`); one
 * marked so would wait on no one, so it is left out here too.
 */
export function openQuestionThreads(pending: readonly PendingUserQuestions[]): Set<string> {
  const out = new Set<string>()
  for (const entry of pending) if (entry.threadId && entry.wait === false && entry.supervised !== true) out.add(entry.threadId)
  return out
}

/**
 * The activity the sidebar lists threads by: a wait the bot that started the thread answers (`supervised`) counts as
 * work, and a thread with a question open for the person (`open`, `openQuestionThreads`) waits on them, though its turn
 * may still run. Roll it up (`rollUpActivities`) for a parent to carry its subagents' too.
 */
export function standingActivity(
  activity: ThreadActivitySnapshot,
  supervised: ReadonlySet<string> = new Set(),
  open: ReadonlySet<string> = new Set()
): ThreadActivitySnapshot {
  if (!supervised.size && !open.size) return activity
  const standing: ThreadActivitySnapshot = { ...activity }
  for (const threadId of supervised) if (standing[threadId] === 'awaiting_input') standing[threadId] = 'processing'
  for (const threadId of open) standing[threadId] = 'awaiting_input'
  return standing
}

/**
 * The threads that wait for the person (an answer or an approval, their own or a subagent's below them, a question
 * asked without waiting included (`open`); or an archive its agent asked for that was kept, `Thread.archiveKept`, which
 * waits on their Stop and archive or Dismiss), newest first. `hidden` holds threads another list shows (agent chats).
 * A thread a bot keeps out of the sidebar is left out, like its banners, unless the person chose to hear about bot
 * threads (`notifyBotThreads`); its bot's chat lists it. A thread whose own wait its bot answers (`supervised`) waits
 * on no one, wherever it is listed; a subagent's question below it still counts.
 */
export function needsMeThreads(
  threads: readonly Thread[],
  activity: ThreadActivitySnapshot,
  hidden: ReadonlySet<string | undefined> = new Set(),
  notifyBotThreads = false,
  supervised: ReadonlySet<string> = new Set(),
  open: ReadonlySet<string> = new Set()
): Thread[] {
  activity = standingActivity(activity, supervised, open)
  const rolledUp = rollUpActivities(threads, activity)
  const byId = new Map(threads.map((thread) => [thread.id, thread]))
  return visibleThreads(threads)
    .filter((thread) =>
      !thread.archivedAt &&
      !thread.muted &&
      isThreadStarted(thread) &&
      !hidden.has(thread.id) &&
      (notifyBotThreads || !hiddenFromOwner(thread.id, (id) => byId.get(id))) &&
      (Boolean(thread.archiveKept) || threadAttention(rolledUp[thread.id] ?? activity[thread.id]) === 'needs-me'))
    .sort(newestFirst)
}

/**
 * `supervisedWaits` for the open profile: read again when the set of waiting threads changes, a request is asked or
 * settled, or a bot's state changes (a paused bot's threads wait on the owner again). A thread that starts waiting
 * counts as supervised until that read comes back, so a wait its bot answers never flashes into Needs me.
 */
export function useSupervisedWaits(): ReadonlySet<string> {
  const key = useAppStore((state) => Object.keys(state.threadActivity).filter((threadId) => state.threadActivity[threadId] === 'awaiting_input').sort().join('\n'))
  const botsKey = useBotsStore((state) => state.bots.map((bot) => `${bot.id}:${summaryPresence(bot).state}`).join('\n'))
  // What the last read found, and for which waiting threads.
  const [read, setRead] = useState<{ key: string; threads: ReadonlySet<string> }>(() => ({ key: '', threads: new Set() }))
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
    const pendingQuestions = window.mousse?.orchestrator?.pendingQuestions
    // Nothing waits, or nothing to read: no thread is supervised.
    if (!key || !pendingQuestions) {
      setRead((current) => (current.key === key && !current.threads.size ? current : { key, threads: new Set() }))
      return
    }
    let live = true
    void pendingQuestions()
      .then((pending) => {
        if (live) setRead({ key, threads: supervisedWaits(pending ?? []) })
      })
      .catch(() => {
        // Unread: every waiting thread counts, as before.
        if (live) setRead({ key, threads: new Set() })
      })
    return () => {
      live = false
    }
  }, [key, botsKey, revision])

  return useMemo(() => {
    const readable = typeof window !== 'undefined' && Boolean(window.mousse?.orchestrator?.pendingQuestions)
    if (read.key === key || !readable) return read.threads
    const known = new Set(read.key ? read.key.split('\n') : [])
    const quiet = new Set(read.threads)
    for (const threadId of key ? key.split('\n') : []) if (!known.has(threadId)) quiet.add(threadId)
    return quiet
  }, [read, key])
}

/** How long a failed read of the open questions waits before it is tried again, doubling each time (3 tries more). */
export const OPEN_QUESTIONS_RETRY_MS = [1_000, 2_000, 4_000] as const

/**
 * `openQuestionThreads` for the open profile: read when the sidebar mounts, the profile changes, a question is asked
 * or settled on any of its threads (`onOpenQuestionsChanged`, whichever thread a window shows), or the window catches up
 * after missed updates. A read that fails keeps what the last one found and is tried again a few times
 * (`OPEN_QUESTIONS_RETRY_MS`). Threads of other computers are not read: their questions are held there.
 */
export function useOpenQuestionThreads(): ReadonlySet<string> {
  const profileId = useAppStore((state) => state.profileId)
  const [threads, setThreads] = useState<ReadonlySet<string>>(() => new Set())
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    return window.mousse?.orchestrator?.onOpenQuestionsChanged?.(() => setRevision((value) => value + 1))
  }, [])

  useEffect(() => {
    const pendingQuestions = window.mousse?.orchestrator?.pendingQuestions
    if (!pendingQuestions) return
    let live = true
    let retry: ReturnType<typeof setTimeout> | undefined
    const read = (attempt: number): void => {
      void pendingQuestions()
        .then((pending) => {
          if (!live) return
          const next = openQuestionThreads(pending ?? [])
          setThreads((current) => (current.size === next.size && [...next].every((threadId) => current.has(threadId)) ? current : next))
        })
        .catch(() => {
          const delay = OPEN_QUESTIONS_RETRY_MS[attempt]
          if (live && delay !== undefined) retry = setTimeout(() => read(attempt + 1), delay)
        })
    }
    read(0)
    return () => {
      live = false
      clearTimeout(retry)
    }
  }, [profileId, revision])

  return threads
}

/**
 * `open` with the threads that have a secret card open (`Thread.openSecretRequests`): they wait on the person too, after
 * their agent stopped waiting. The same set object while no thread has one.
 */
export function useWithOpenSecrets(threads: readonly Thread[], open: ReadonlySet<string>): ReadonlySet<string> {
  const key = threads.filter((thread) => thread.openSecretRequests).map((thread) => thread.id).join('\n')
  return useMemo(() => (key ? new Set([...open, ...key.split('\n')]) : open), [open, key])
}

/** `needsMeThreads` for the open profile, kept current. */
export function useNeedsMeThreads(): Thread[] {
  const threads = useAppStore((s) => s.threads)
  const activity = useAppStore((s) => s.threadActivity)
  const agentChats = useChatsStore((s) => s.snapshot.chats)
  const notifyBotThreads = useAppStore((s) => s.notifyBotThreads)
  const supervised = useSupervisedWaits()
  const open = useWithOpenSecrets(threads, useOpenQuestionThreads())
  return useMemo(
    () => needsMeThreads(threads, activity, new Set(agentChats.map((chat) => chat.threadId)), notifyBotThreads, supervised, open),
    [threads, activity, agentChats, notifyBotThreads, supervised, open]
  )
}

/** Threads and bots waiting on an answer, one per bot regardless of its number of open cards or what else it does. */
export function useNeedsMeCounts(): { threads: number; bots: number } {
  const threads = useNeedsMeThreads()
  const bots = useBotsStore((s) => s.bots)
  return { threads: threads.length, bots: bots.filter((bot) => summaryPresence(bot).needsYou).length }
}
