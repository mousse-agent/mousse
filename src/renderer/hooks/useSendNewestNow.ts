import { useCallback, useEffect, useRef } from 'react'
import type { ChatMessage, TurnState } from '../../shared/types'
import { newestToSendNow } from '../lib/queuedContent'
import { STEER_KEY_HOLD_MS } from '../lib/steerKey'
import { SEND_UNANSWERED_MS } from '../lib/uncertainSend'
import { useAppStore } from '../stores/appStore'
import type { ThreadQueue } from './useThreadQueue'

const NO_IDS: ReadonlySet<string> = new Set()

/**
 * The steer chord in an empty composer: Send now on the newest message that waits (`newestToSendNow`). A press for a
 * message still on its way to the queue is kept, and sends it once it is there; it is dropped when the thread or its
 * run changes or ends, and when the message goes (removed, not sent, started by itself).
 *
 * `working`: a reply runs or can be stopped. `sentSteer`: call it as the composer sends a steer.
 */
export function useSendNewestNow({ queue, messages, turn, working }: {
  queue: ThreadQueue
  messages: readonly ChatMessage[]
  turn: Pick<TurnState, 'turnId'> | undefined
  working: boolean
}): { sendNewestNow: () => boolean; sentSteer: () => void } {
  const { threadId, items, steers } = queue
  const runId = turn?.turnId
  // The last message sent by key, as what waited before it: the turn may read it at once, and a second quick press must
  // not go on to one of those.
  const last = useRef<{ at: number; older: ReadonlySet<string> }>({ at: Number.NEGATIVE_INFINITY, older: NO_IDS })
  const sent = useCallback((ids: readonly string[] = []) => {
    last.current = { at: Date.now(), older: new Set([...items, ...steers].map((item) => item.id).filter((id) => !ids.includes(id))) }
  }, [items, steers])
  // Presses kept for messages on their way, by the id of the copy shown here.
  const kept = useRef(new Map<string, { threadId: string | null; runId?: string | null; requestId?: string }>())

  useEffect(() => {
    for (const [id, press] of kept.current) {
      const copy = items.find((item) => item.id === id)
      if (!working || press.threadId !== threadId || (press.runId && runId && press.runId !== runId)) { kept.current.delete(id); continue }
      if (copy) { press.requestId = copy.clientRequestId; continue }
      kept.current.delete(id)
      const item = press.requestId ? items.find((entry) => entry.clientRequestId === press.requestId) : undefined
      if (item?.state !== 'pending' || item.intent === 'steer') continue
      sent([item.id])
      void queue.steer(item.id)
    }
  }, [queue, items, threadId, runId, working, sent])

  const sendNewestNow = (): boolean => {
    const state = threadId ? useAppStore.getState().turnStates[threadId] : undefined
    const now = Date.now()
    const target = newestToSendNow(queue, {
      wait: state?.steerWait,
      taken: state?.steersTaken,
      sendingSteers: messages.filter((message) => message.steered && message.id.startsWith('optimistic:') && now - Date.parse(message.timestamp) < SEND_UNANSWERED_MS).map((message) => message.timestamp)
    })
    if (!target) return false
    if (target === 'sending') return true
    if ('arriving' in target) {
      const { id, clientRequestId } = target.arriving
      kept.current.set(id, { threadId, runId, requestId: clientRequestId })
      return true
    }
    const ids = 'wait' in target ? target.wait.messageIds : [target.itemId]
    if (now - last.current.at < STEER_KEY_HOLD_MS && ids.every((id) => last.current.older.has(id))) return true
    sent(ids)
    void ('wait' in target ? queue.interrupt(target.wait) : queue.steer(target.itemId))
    return true
  }
  return { sendNewestNow, sentSteer: sent }
}
