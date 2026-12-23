import { isTurnActivePhase, type TurnState } from '../../shared/types'
import { useComputersStore } from './computers'

/**
 * A send to a thread on another computer that was not confirmed ("<computer> did not confirm this. It may have
 * happened"). The message may or may not be there, so it is neither shown as failed nor sent again at once: the
 * thread is read again, and only then does the window say whether the message reached the other computer.
 */
export function isOutcomeUncertain(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === 'outcome_uncertain')
}

/** The other computer a failed send names. */
function computerOf(error: unknown): string | undefined {
  const name = (error as { details?: { name?: unknown } } | undefined)?.details?.name
  return typeof name === 'string' && name ? name : undefined
}

/** What the composer says while a send its computer did not confirm is looked into; undefined for any other failure. */
export function unconfirmedLine(error: unknown): string | undefined {
  const name = isOutcomeUncertain(error) ? computerOf(error) : undefined
  return name && `No answer from ${name} yet. Mousse is checking if your message arrived.`
}

/** What is said once it is known that a send did not arrive, in place of what was not known before. */
export function notArrivedLine(error: unknown, subject = 'Your message'): string {
  const name = computerOf(error)
  return `${subject} didn’t ${name ? `reach ${name}` : 'arrive'}.`
}

export interface UncertainSendDeps {
  /** Reads the thread again from the computer that runs it. */
  refresh: () => Promise<unknown>
  /** Whether the other computer now has the message (in the transcript, or in the queue for a queued one). */
  arrived: () => Promise<boolean> | boolean
  /** Drops the message this window painted before the answer came. */
  dropOptimistic: () => void
  /**
   * Called when nothing could be learned (the computer could not be read): resolves true once it is worth asking again
   * (`attempt` counts the tries so far), false when the message is no longer this send's to settle.
   */
  again: (attempt: number) => Promise<boolean>
}

/** How long a queued message waits for its computer's answer before the queue says so and lets the person take it away. */
export const SEND_UNANSWERED_MS = 10_000

/** The waits between tries to learn whether a message arrived. The last one repeats: only an answer settles it. */
const UNCERTAIN_RETRY_DELAYS_MS = [5_000, 15_000, 30_000]

/**
 * Resolves once the computer that runs the thread (`node`; undefined for this one) is worth asking again: when it comes
 * back online, or after the wait for `attempt`, whichever comes first.
 */
export function nextChanceOn(node: string | undefined, attempt: number): Promise<void> {
  return new Promise((resolve) => {
    let off = () => {}
    const timer = setTimeout(() => {
      off()
      resolve()
    }, UNCERTAIN_RETRY_DELAYS_MS[Math.min(attempt, UNCERTAIN_RETRY_DELAYS_MS.length - 1)])
    if (node === undefined) return
    off = useComputersStore.subscribe((state, before) => {
      if (state.statuses[node]?.kind !== 'online' || before.statuses[node]?.kind === 'online') return
      clearTimeout(timer)
      off()
      resolve()
    })
  })
}

/**
 * Whether the computer that runs the thread took the send `clientRequestId`. Throws while it cannot say: it could not be
 * read, or it is still taking the message in, which may yet run.
 */
export async function sendAccepted(threadId: string, clientRequestId: string): Promise<boolean> {
  const { accepted, pending } = await window.mousse.platformRequest.request<{ accepted: boolean; pending?: boolean }>(
    'orchestrator.sendAccepted', { threadId, clientRequestId }
  )
  if (!accepted && pending) throw new Error('The message is still being taken in.')
  return accepted
}

/**
 * Reads the thread again and says whether the message arrived. A message that did not arrive is dropped from
 * the transcript here, and the caller puts its text back; one that did is left to the transcript as read. While the
 * computer cannot be read, it is asked again as `again` says, so a message it never got does not stay on screen.
 */
export async function settleUncertainSend(deps: UncertainSendDeps): Promise<'arrived' | 'missing' | 'unknown'> {
  for (let attempt = 0; ; attempt += 1) {
    const outcome = await settleOnce(deps)
    if (outcome !== 'unknown' || !(await deps.again(attempt))) return outcome
  }
}

async function settleOnce(deps: UncertainSendDeps): Promise<'arrived' | 'missing' | 'unknown'> {
  try {
    await deps.refresh()
  } catch {
    // The computer cannot be read now: nothing is known, and nothing is taken away from the person.
    return 'unknown'
  }
  let arrived: boolean
  try {
    arrived = await deps.arrived()
  } catch {
    return 'unknown'
  }
  deps.dropOptimistic()
  return arrived ? 'arrived' : 'missing'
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
