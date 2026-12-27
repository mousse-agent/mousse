const FIRST_MS = 1_000
const LONGEST_MS = 60_000

export type GroupRetry = {
  /** Waits before the next try. Each wait that ran out makes the next one twice as long. */
  wait(): Promise<void>
  /** Something changed that can settle it: ends the wait, or skips the next one when a try is still running. */
  wake(): void
}

/**
 * The pauses between tries of one thing in Groups that failed or got no answer: 1, 2, 4 seconds and so on, up to a
 * minute. Each is up to a quarter shorter, so that not everybody asks at once. Only `wait` starts a timer, so what
 * works asks nothing. Whoever tries decides when it is settled or refused for good, and takes a new one for the next
 * failure.
 */
export function groupRetry(random: () => number = Math.random): GroupRetry {
  let pause = FIRST_MS
  let woken = false
  let end: (() => void) | undefined
  return {
    async wait() {
      if (!woken)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            pause = Math.min(pause * 2, LONGEST_MS)
            resolve()
          }, pause * (1 - random() / 4))
          end = () => {
            clearTimeout(timer)
            resolve()
          }
        })
      end = undefined
      woken = false
    },
    wake() {
      woken = true
      end?.()
    }
  }
}
