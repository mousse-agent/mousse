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

/** The code of a send the person cancelled while it waited: nothing is said, and its draft comes back. */
export const SEND_CANCELLED_CODE = 'send_cancelled'

/** Whether a send's answer says it never reached the service, so it may be sent again with the same id. */
export function neverReachedService(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === SERVICE_RECONNECTING_CODE)
}

export function isSendCancelled(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === SEND_CANCELLED_CODE)
}

interface SendAnswer {
  error?: unknown
  requestAcknowledged?: boolean
}

export interface ReconnectingSendHooks {
  /** The send waits for the window to reconnect; `cancel` gives up on it (its draft comes back). */
  waiting: (cancel: () => void) => void
  /** It no longer waits: sent again, cancelled or given up. */
  done: () => void
  /** Checked before each send again: false (the window changed profile, say) ends it as cancelled. */
  mayResend: () => boolean
}

/**
 * Sends with `attempt` and, while the answer says it never reached the service, waits for this window's connection to
 * be opened again (`app.onWindowReconnected`), then sends the same request again. Each wait ends when the window
 * reconnects, after `RECONNECT_SEND_NUDGE_MS` (sent again anyway), on Cancel, or once `RECONNECT_SEND_WAIT_MS` have
 * passed since the first refusal. Resolves with the first other answer; throws `send_cancelled` on Cancel and a
 * `service_reconnecting` error with `RECONNECT_GAVE_UP` once the time is up.
 */
export async function sendWhileReconnecting<T extends SendAnswer>(
  attempt: () => Promise<T>,
  hooks: ReconnectingSendHooks,
  limits: { waitMs: number; nudgeMs: number } = { waitMs: RECONNECT_SEND_WAIT_MS, nudgeMs: RECONNECT_SEND_NUDGE_MS }
): Promise<T> {
  let deadline: number | undefined
  let waited = false
  let cancelWait: (() => void) | undefined
  let cancelled = false
  const cancel = () => {
    cancelled = true
    cancelWait?.()
  }
  try {
    for (;;) {
      // Listened to before the send goes: a reconnect heard while it was on its way is not missed.
      let reconnected = false
      let wake: (() => void) | undefined
      const stop = window.mousse?.app?.onWindowReconnected?.(() => {
        reconnected = true
        wake?.()
      })
      let answer: T
      try {
        answer = await attempt()
      } catch (error) {
        stop?.()
        throw error
      }
      if (!(answer.error && answer.requestAcknowledged === false && neverReachedService(answer.error))) {
        stop?.()
        return answer
      }
      deadline ??= Date.now() + limits.waitMs
      if (!waited) {
        waited = true
        hooks.waiting(cancel)
      }
      if (!reconnected && !cancelled) {
        const left = deadline - Date.now()
        await new Promise<void>((resolve) => {
          const timer = left > 0 ? setTimeout(resolve, Math.min(limits.nudgeMs, left)) : undefined
          const end = () => {
            if (timer) clearTimeout(timer)
            resolve()
          }
          wake = end
          cancelWait = end
          if (!timer) end()
        })
      }
      stop?.()
      wake = undefined
      cancelWait = undefined
      if (cancelled || !hooks.mayResend()) throw Object.assign(new Error('The send was cancelled.'), { code: SEND_CANCELLED_CODE })
      if (!reconnected && Date.now() >= deadline) {
        throw Object.assign(new Error(RECONNECT_GAVE_UP), { code: SERVICE_RECONNECTING_CODE })
      }
    }
  } finally {
    if (waited) hooks.done()
  }
}
