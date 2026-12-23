/**
 * How a bot chat message from this window gets to its bot: sent with one request id, sent again with that same id while
 * no answer comes, and ended within `BOT_SEND_LIMIT_MS` either way. The service saves a request id once
 * (`BotChatService.send`), so sending again never makes a second message.
 *
 * A send can wait a long time for its answer without anything failing: the window's connection to the service is opened
 * again (after an update or a restart) through several steps, each with its own wait, and a busy service answers late.
 * Meanwhile the message may already be saved; the chat then shows it (`settle`), which ends the send at once.
 */

/** An attempt with no answer this long is sent again, with the same request id; the first may still answer. */
export const BOT_SEND_ATTEMPT_MS = 15_000
/** A send neither answered nor seen saved this long fails: its words go back into the composer. */
export const BOT_SEND_LIMIT_MS = 60_000
/** Waits before sending again after an attempt failed on its way (the connection dropped, no answer in time). */
export const BOT_SEND_RETRY_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 4_000]

/** What the window says when no attempt was answered in time. Sending it again reuses the request id. */
export const BOT_SEND_NO_ANSWER = 'No answer came in time, so the message may have arrived. Sending it again will not send it twice.'

/**
 * Failures on the way to the service, not refusals by it: the connection dropped or was being opened again, the
 * service did not answer in time, it had too many requests, or the outcome is not known yet (another computer still
 * runs an earlier attempt with this request id). The message may or may not be saved; the same request id sent again
 * finds out without saving it twice.
 */
const ON_ITS_WAY = new Set(['service_connection_lost', 'service_reconnecting', 'service_timeout', 'backpressure', 'outcome_uncertain'])

export function failedOnItsWay(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined
  return typeof code === 'string' && ON_ITS_WAY.has(code)
}

/**
 * How a send that ended unanswered failed: on its way (or with no answer in time), so it may have arrived and is shown
 * as not sent with Retry, never as a refusal.
 */
export function notSentOnItsWay(error: unknown): boolean {
  return failedOnItsWay(error)
}

/** Sends waiting for their answer, by request id: the chat seeing one saved ends it (`settleBotSend`). */
const waiting = new Map<string, (saved: unknown) => void>()

/** The message sent with `clientRequestId` is in the chat: its send, if still waiting, ends with it. */
export function settleBotSend(clientRequestId: string, saved: unknown): void {
  waiting.get(clientRequestId)?.(saved)
}

/**
 * Runs `attempt` (one send with `clientRequestId`) until one answers, the chat shows the message saved, or the limit
 * passes. A refusal by the service ends it at once with that refusal. Earlier attempts are never abandoned: whichever
 * answers first ends the send. A failure on the way while another attempt is still out waits for that one (a computer
 * that holds the first attempt answers the same request id with `outcome_uncertain` until it is done).
 *
 * `overlap: false` (a message with files): a new attempt starts only after the last one failed, never beside one still
 * out, so a slow upload is not started again; the limit then ends the send only once no attempt is out.
 */
export function sendUntilSettled<T>(clientRequestId: string, attempt: () => Promise<T>, options: { overlap?: boolean } = {}): Promise<T> {
  const overlap = options.overlap !== false
  return new Promise<T>((resolve, reject) => {
    let done = false
    let failures = 0
    let out = 0
    let expired = false
    let lastFailure: unknown
    let next: ReturnType<typeof setTimeout> | undefined
    const finish = (end: () => void) => {
      if (done) return
      done = true
      clearTimeout(next)
      clearTimeout(limit)
      if (waiting.get(clientRequestId) === seen) waiting.delete(clientRequestId)
      end()
    }
    const seen = (saved: unknown) => finish(() => resolve(saved as T))
    const giveUp = () => finish(() => reject(lastFailure ?? Object.assign(new Error(BOT_SEND_NO_ANSWER), { code: 'outcome_uncertain' })))
    const limit = setTimeout(() => {
      expired = true
      if (overlap || out === 0) giveUp()
    }, BOT_SEND_LIMIT_MS)
    const send = () => {
      if (done) return
      clearTimeout(next)
      if (overlap) next = setTimeout(send, BOT_SEND_ATTEMPT_MS)
      out += 1
      let sent: Promise<T>
      try { sent = attempt() } catch (error) { sent = Promise.reject(error) }
      sent.then((value) => finish(() => resolve(value)), (error: unknown) => {
        out -= 1
        if (done) return
        if (!failedOnItsWay(error)) {
          finish(() => reject(error))
          return
        }
        lastFailure = error
        if (expired) { if (out === 0) giveUp(); return }
        // Another attempt is still out: it may yet answer, so the next one goes at the usual pace, not at once.
        if (out > 0) return
        clearTimeout(next)
        next = setTimeout(send, BOT_SEND_RETRY_DELAYS_MS[Math.min(failures, BOT_SEND_RETRY_DELAYS_MS.length - 1)])
        failures += 1
      })
    }
    waiting.set(clientRequestId, seen)
    send()
  })
}
