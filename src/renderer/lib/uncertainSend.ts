import { useComputersStore } from './computers'

/**
 * A send to a thread on another computer that was not confirmed ("<computer> did not confirm this. It may have
 * happened"). The message may or may not be there, so it is neither shown as failed nor sent again at once: the
 * thread is read again, and only then does the window say whether the message reached the other computer.
 */
export function isOutcomeUncertain(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === 'outcome_uncertain')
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
   * (`attempt` counts the tries so far), false to stop with nothing known. Without it, one try.
   */
  again?: (attempt: number) => Promise<boolean>
}

/** The waits between tries to learn whether a message reached another computer: about nine minutes in all. */
export const UNCERTAIN_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000]

/**
 * Resolves true once the computer `node` is worth asking again: when it comes back online, or after the wait for
 * `attempt` (`UNCERTAIN_RETRY_DELAYS_MS`), whichever comes first. False once the tries have run out.
 */
export function nextChanceOn(node: string, attempt: number): Promise<boolean> {
  const wait = UNCERTAIN_RETRY_DELAYS_MS[attempt]
  if (wait === undefined) return Promise.resolve(false)
  return new Promise((resolve) => {
    let off = () => {}
    const timer = setTimeout(() => {
      off()
      resolve(true)
    }, wait)
    off = useComputersStore.subscribe((state, before) => {
      if (state.statuses[node]?.kind !== 'online' || before.statuses[node]?.kind === 'online') return
      clearTimeout(timer)
      off()
      resolve(true)
    })
  })
}

/**
 * Reads the thread again and says whether the message arrived. A message that did not arrive is dropped from
 * the transcript here, and the caller puts its text back; one that did is left to the transcript as read. While the
 * computer cannot be read, it is asked again as `again` says, so a message it never got does not stay on screen.
 */
export async function settleUncertainSend(deps: UncertainSendDeps): Promise<'arrived' | 'missing' | 'unknown'> {
  for (let attempt = 0; ; attempt += 1) {
    const outcome = await settleOnce(deps)
    if (outcome !== 'unknown' || !deps.again || !(await deps.again(attempt))) return outcome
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
