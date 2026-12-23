import { isTurnActivePhase, type ChatMessage, type TurnState } from '../../shared/types'
import { sendAccepted } from './uncertainSend'

/**
 * The copy of a sent message this window shows until the saved one arrives (an `optimistic:` id). `taken`: the service
 * has accepted the message, so it no longer looks pending, though it is saved only once its turn is set up.
 */
export type SentCopy = ChatMessage & { taken?: true }

export const isTakenCopy = (message: ChatMessage): boolean => (message as SentCopy).taken === true

/** `messages` with copy `id` marked taken; the same array when it is not there (its saved message took its place) or is marked. */
export function withTakenCopy<T extends readonly ChatMessage[]>(messages: T, id: string): T | ChatMessage[] {
  const index = messages.findIndex((message) => message.id === id)
  if (index < 0 || isTakenCopy(messages[index]!)) return messages
  const next = messages.slice()
  next[index] = { ...messages[index]!, taken: true } as SentCopy
  return next
}

interface TurnStates { turnStates: Record<string, TurnState | undefined> }

/**
 * Calls `onTaken` once the service says it accepted send `requestId` of a thread here. The send itself answers only
 * when its turn ends, so that a message whose turn could not start still comes back to the composer. The service shows
 * the thread's turn as it accepts a message, so each such change is when it is asked, by the send's own id: another
 * message's turn is never taken for this one's. A read that fails says nothing, and the next change asks again.
 * Returns the stop, after which nothing is called.
 */
export function watchSendTaken(
  store: { subscribe: (listener: (state: TurnStates, previous: TurnStates) => void) => () => void },
  threadId: string,
  requestId: string,
  onTaken: () => void
): () => void {
  let over = false
  let asking = false
  let changed = false
  let unsubscribe = () => {}
  const stop = () => {
    over = true
    unsubscribe()
  }
  const ask = async (): Promise<void> => {
    changed = true
    if (asking) return
    asking = true
    while (changed && !over) {
      changed = false
      const taken = await sendAccepted(threadId, requestId).catch(() => false)
      if (over || !taken) continue
      stop()
      onTaken()
    }
    asking = false
  }
  unsubscribe = store.subscribe((state, previous) => {
    const turn = state.turnStates[threadId]
    if (turn && turn !== previous.turnStates[threadId] && isTurnActivePhase(turn.phase)) void ask()
  })
  return stop
}
