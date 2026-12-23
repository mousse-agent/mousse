/**
 * What became of a queued message this window knows only from the answer to its send. The queue's updates travel apart
 * from the answers, above all from another computer: the one that lists the message, and the one that says it left, may
 * be merged, late or lost. So the computer that runs the thread is asked, until it says one of these:
 *  - `listed`: it still queues the message, and the queue's own list shows it from here.
 *  - `arrived`: the thread's transcript has it.
 *  - `unclear`: it is in neither, after a few looks. Nothing shows that it was delivered, so its text must be kept.
 *  - `dropped`: the window no longer holds it (an update listed it, or the person removed it).
 */
export type AnsweredItemOutcome = 'listed' | 'arrived' | 'unclear' | 'dropped'

/** The waits between looks that found the message nowhere: its transcript row may still be on its way. */
const NOWHERE_DELAYS_MS: readonly number[] = [1_000, 3_000]
/** The wait before asking again a computer that could not be read. Nothing is concluded from that. */
const UNREAD_RETRY_MS = 5_000

export interface AnsweredItemDeps {
  /** Resolves once the thread is the one shown: only then can its transcript be read. */
  shown: () => Promise<void>
  /** Whether the window still holds the message. */
  held: () => boolean
  /** Whether the computer that runs the thread lists the message. Rejects when it cannot be read. */
  listed: () => Promise<boolean>
  /** Whether that thread's transcript has the message, reading it again when needed. Rejects when it cannot be read. */
  arrived: () => Promise<boolean>
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export async function settleAnsweredItem(deps: AnsweredItemDeps): Promise<AnsweredItemOutcome> {
  for (let nowhere = 0; ;) {
    await deps.shown()
    if (!deps.held()) return 'dropped'
    let wait = UNREAD_RETRY_MS
    try {
      if (await deps.listed()) return 'listed'
      if (await deps.arrived()) return 'arrived'
      if (nowhere === NOWHERE_DELAYS_MS.length) return deps.held() ? 'unclear' : 'dropped'
      wait = NOWHERE_DELAYS_MS[nowhere++]!
    } catch {
      // Unreachable, or the thread was left meanwhile: asked again.
    }
    await pause(wait)
  }
}
