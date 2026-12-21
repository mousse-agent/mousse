import { SERVICE_RECONNECTING_CODE } from '../../shared/errors'

/**
 * A send that never reached the background service because this window's connection to it was down or being opened
 * again (`service_reconnecting`, main's `requestErrors.ts`). Nothing was written, so it is kept and sent again, with
 * the same request id, once the window reconnects. A send that may have been written (`workspace_connection_lost`,
 * `outcome_uncertain`, anything after the handshake) is never one of these and is never sent again by itself.
 */

/** What the composer says while a message waits for the window to reconnect. */
export const RECONNECTING_LINE = 'Reconnecting to Mousse…'
export const RECONNECTING_TOOLTIP = 'Your message is kept and sends as soon as this window reconnects to Mousse’s background service.'
/** Why a message that waited the whole time is back in the composer. */
export const RECONNECT_GAVE_UP = 'Couldn’t reconnect to Mousse’s background service, so your message wasn’t sent. It’s back in the composer.'

/** How long a message waits for the window to reconnect before it comes back to the composer. */
export const RECONNECT_SEND_WAIT_MS = 3 * 60_000
/**
 * While it waits, it is sent again this often even when no reconnect was heard: a window whose own reopening stopped
 * trying is opened by a request, and this is one.
 */
export const RECONNECT_SEND_NUDGE_MS = 20_000
/**
 * A wait that ended this much later than asked was not spent waiting: the computer slept (or the window was stalled).
 * That time does not count toward giving up.
 */
const OVERSLEPT_MS = 5_000

/** The code of a send the person cancelled while it waited: nothing is said, and its draft comes back. */
export const SEND_CANCELLED_CODE = 'send_cancelled'

/** Whether a send's answer says it never reached the service, so it may be sent again with the same id. */
export function neverReachedService(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === SERVICE_RECONNECTING_CODE)
}

export function isSendCancelled(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === SEND_CANCELLED_CODE)
}

/** Whether a send failed because the window never reconnected in time (`RECONNECT_GAVE_UP`). */
export function reconnectGaveUp(error: unknown): boolean {
  return neverReachedService(error) && (error as { message?: unknown }).message === RECONNECT_GAVE_UP
}

interface SendAnswer {
  error?: unknown
  requestAcknowledged?: boolean
}

export interface ReconnectingSendHooks {
  /** The send waits for the window to reconnect; `cancel` gives up on it (its draft comes back). */
  waiting: (cancel: () => void) => void
  /** It no longer waits: the service took it, or it was answered, cancelled or given up. */
  done: () => void
  /** Checked before each send again: false (the window changed profile, say) ends it as cancelled. */
  mayResend: () => boolean
  /**
   * Watches, while a send again is on its way, for the service to show it took the message (its saved prompt or its
   * queue row): the wait is over then, though the send answers only when its turn ends. Returns the unsubscribe.
   */
  admitted?: (onAdmitted: () => void) => () => void
}

/** Time for the wait: `now` is monotonic, and `delay` resolves after `ms` unless cancelled first. */
export interface ReconnectClock {
  waitMs: number
  nudgeMs: number
  now: () => number
  delay: (ms: number) => { done: Promise<void>; cancel: () => void }
}

const REAL_CLOCK: ReconnectClock = {
  waitMs: RECONNECT_SEND_WAIT_MS,
  nudgeMs: RECONNECT_SEND_NUDGE_MS,
  now: () => performance.now(),
  delay: (ms) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const done = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms) })
    return { done, cancel: () => clearTimeout(timer) }
  }
}

const cancelledError = () => Object.assign(new Error('The send was cancelled.'), { code: SEND_CANCELLED_CODE })

/**
 * Sends with `attempt` and, while the answer says it never reached the service, waits for this window's connection to
 * be opened again (`app.onWindowReconnected`), then sends the same request again. Each wait ends when the window
 * reconnects, after `nudgeMs` (sent again anyway) or on Cancel. Once `waitMs` of waiting have passed since the first
 * refusal (time the computer slept does not count), it is sent one last time, and gives up only if that one never
 * reached the service either. Resolves with the first other answer; throws `send_cancelled` on Cancel and a
 * `service_reconnecting` error with `RECONNECT_GAVE_UP` once it gave up.
 */
export async function sendWhileReconnecting<T extends SendAnswer>(
  attempt: () => Promise<T>,
  hooks: ReconnectingSendHooks,
  clock: ReconnectClock = REAL_CLOCK
): Promise<T> {
  let deadline: number | undefined
  let waiting = false
  let lastTry = false
  let cancelled = false
  let endWait: (() => void) | undefined
  const stopWaiting = () => {
    if (!waiting) return
    waiting = false
    hooks.done()
  }
  const cancel = () => {
    cancelled = true
    endWait?.()
  }
  try {
    for (;;) {
      // Listened to before the send goes: a reconnect heard while it was on its way is not missed.
      let reconnected = false
      const stopListening = window.mousse?.app?.onWindowReconnected?.(() => {
        reconnected = true
        endWait?.()
      })
      // A send again that the service took ends the wait at once, not when its turn ends.
      const stopWatching = waiting ? hooks.admitted?.(stopWaiting) : undefined
      let answer: T
      try {
        answer = await attempt()
      } catch (error) {
        stopListening?.()
        throw error
      } finally {
        stopWatching?.()
      }
      if (!(answer.error && answer.requestAcknowledged === false && neverReachedService(answer.error))) {
        stopListening?.()
        return answer
      }
      if (cancelled || !hooks.mayResend()) {
        stopListening?.()
        throw cancelledError()
      }
      if (lastTry) {
        stopListening?.()
        throw Object.assign(new Error(RECONNECT_GAVE_UP), { code: SERVICE_RECONNECTING_CODE })
      }
      deadline ??= clock.now() + clock.waitMs
      if (!waiting) {
        waiting = true
        hooks.waiting(cancel)
      }
      if (!reconnected) {
        const left = deadline - clock.now()
        if (left > 0) {
          const ms = Math.min(clock.nudgeMs, left)
          const startedAt = clock.now()
          const timer = clock.delay(ms)
          await Promise.race([timer.done, new Promise<void>((resolve) => { endWait = resolve })])
          timer.cancel()
          endWait = undefined
          // Slept through it: that time is not spent waiting, and the next send goes before anything is decided.
          const overslept = clock.now() - startedAt - ms
          if (overslept > OVERSLEPT_MS) deadline += overslept
        }
        if (!reconnected && clock.now() >= deadline) lastTry = true
      }
      stopListening?.()
      if (cancelled || !hooks.mayResend()) throw cancelledError()
    }
  } finally {
    stopWaiting()
  }
}
