import { randomUUID } from 'node:crypto'
import type { QuestionAnswerOutcome, UserQuestionAnswers } from '../shared/types'

/**
 * Sends a person's answer to an approval or a question, and keeps sending it quietly while the computer that asked is
 * busy, connecting, offline or slow. Every try of one answer carries the same `clientRequestId`, which is the routed
 * call's idempotency key (`ThreadRouter.idemOf`): the owner answers a repeat from its request ledger, so an answer
 * that got through once is never settled twice, and a key only ever names one request and one answer.
 *
 * For `quietMs` a click only shows that it is sending. Still not through then, the card is told `not_sent` in calm
 * words and the answer goes on being sent in the background, every `backgroundEveryMs`, for up to `keepTryingMs`,
 * until the computer takes it or says the request no longer waits. Clicking the same answer again tries at once. A
 * refusal that is not about reaching the computer (no right to answer, a bad answer) ends it at once as `failed`.
 */

/** Errors that say the answer did not reach the computer, or that its outcome is unknown: worth sending again. */
const TRANSIENT = new Set([
  'rate_limited',
  'computer_offline',
  'computer_connecting',
  'computer_slow',
  'deadline_exceeded',
  'outcome_uncertain',
  'workspace_connection_lost',
  'service_connection_lost',
  'service_reconnecting',
  'service_timeout'
])

export interface QuestionAnswer {
  requestId: string
  answers: UserQuestionAnswers
  threadId?: unknown
  attachments?: unknown
}

export interface QuestionAnswerSenderOptions {
  /** One try: the request to the service, with the answer's key. Throws what the service threw. */
  attempt: (answer: QuestionAnswer & { clientRequestId: string }) => Promise<QuestionAnswerOutcome>
  /** The code and words of a thrown error, as a window would be told (`guiChatRequestError`). */
  describe: (error: unknown) => { code: string; message: string }
  /** Answers that are slow to go through or never do, with why, for the service log. */
  log?: (line: string) => void
  quietMs?: number
  keepTryingMs?: number
  backgroundEveryMs?: number
  firstWaitMs?: number
  maxWaitMs?: number
}

export const QUESTION_ANSWER_QUIET_MS = 45_000
const STILL_TRYING = 'The computer that asked has not taken it yet.'

interface Sending {
  /** The answer, to tell a second click with the same answer from a new one. */
  same: string
  /** The thread it answers, as the window named it. */
  threadId?: unknown
  /** A different answer to the same request took over: this one stops trying. */
  replaced: boolean
  /** Ends the wait before the next try. */
  wake?: () => void
  /** Each click waiting for its outcome, told `not_sent` after `quietMs` from its own click or the outcome at the end. */
  waiting: Set<(outcome: QuestionAnswerOutcome) => void>
  last?: { code: string; message: string }
}

export function createQuestionAnswerSender(options: QuestionAnswerSenderOptions) {
  const quietMs = options.quietMs ?? QUESTION_ANSWER_QUIET_MS
  const keepTryingMs = options.keepTryingMs ?? 30 * 60_000
  const backgroundEveryMs = options.backgroundEveryMs ?? 15_000
  const firstWaitMs = options.firstWaitMs ?? 500
  const maxWaitMs = options.maxWaitMs ?? 8_000
  const sending = new Map<string, Sending>()

  /** One click's outcome: the end of the sending, or `not_sent` after `quietMs` while it goes on. */
  function wait(answer: QuestionAnswer, entry: Sending): Promise<QuestionAnswerOutcome> {
    return new Promise((resolve) => {
      const told = (outcome: QuestionAnswerOutcome): void => {
        clearTimeout(quiet)
        entry.waiting.delete(told)
        resolve(outcome)
      }
      const quiet = setTimeout(() => {
        options.log?.(`answer ${answer.requestId} not taken after ${quietMs} ms${entry.last ? ` (${entry.last.code})` : ''}; still sending`)
        told({ ok: false, reason: 'not_sent', retrying: true, message: entry.last?.message ?? STILL_TRYING })
      }, quietMs)
      quiet.unref?.()
      entry.waiting.add(told)
    })
  }

  function send(answer: QuestionAnswer): Promise<QuestionAnswerOutcome> {
    const same = JSON.stringify(Object.entries(answer.answers).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    const current = sending.get(answer.requestId)
    if (current && !current.replaced && current.same === same) {
      // The same answer again (a second click, or a click after "not sent yet"): it tries now and waits again.
      const shown = wait(answer, current)
      current.wake?.()
      return shown
    }
    // A different answer to the same request: the one before stops trying. If it got through meanwhile, this one is
    // told the request was already answered, and with what.
    if (current) {
      current.replaced = true
      current.wake?.()
    }
    const entry: Sending = { same, threadId: answer.threadId, replaced: false, waiting: new Set() }
    sending.set(answer.requestId, entry)
    const shown = wait(answer, entry)
    void run(answer, randomUUID(), entry)
    return shown
  }

  async function run(answer: QuestionAnswer, clientRequestId: string, entry: Sending): Promise<void> {
    const startedAt = Date.now()
    const done = (outcome: QuestionAnswerOutcome): void => {
      if (sending.get(answer.requestId) === entry) sending.delete(answer.requestId)
      for (const told of [...entry.waiting]) told(outcome)
    }
    for (let tries = 0; ; tries += 1) {
      if (entry.replaced) return done({ ok: false, reason: 'not_sent', message: 'This answer was replaced or withdrawn.' })
      try {
        const outcome = await options.attempt({ ...answer, clientRequestId })
        // Taken, or refused by the computer that asked: a bare refusal means the request no longer waits there.
        return done(outcome.ok || outcome.reason ? outcome : { ...outcome, reason: 'expired' })
      } catch (error) {
        const last = (entry.last = options.describe(error))
        if (!TRANSIENT.has(last.code)) {
          options.log?.(`answer ${answer.requestId} refused: ${last.code}: ${last.message}`)
          return done({ ok: false, reason: 'failed', message: last.message })
        }
      }
      const elapsed = Date.now() - startedAt
      if (elapsed >= keepTryingMs) {
        options.log?.(`answer ${answer.requestId} not sent after ${tries + 1} tries in ${elapsed} ms: ${entry.last.code}: ${entry.last.message}`)
        return done({ ok: false, reason: 'not_sent', message: entry.last.message })
      }
      // Quick tries while someone waits on the card, then one every `backgroundEveryMs`.
      const pause = elapsed < quietMs ? Math.min(maxWaitMs, firstWaitMs * 2 ** Math.min(tries, 8)) : backgroundEveryMs
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pause)
        timer.unref?.()
        entry.wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      entry.wake = undefined
    }
  }

  /** Stops sending the answer to a request: the person dismissed it, or moved on in its thread. */
  function cancel(requestId: string): void {
    const current = sending.get(requestId)
    if (!current) return
    current.replaced = true
    sending.delete(requestId)
    current.wake?.()
  }

  return {
    send,
    cancel,
    /** Stops every answer still being sent to the thread `threadId` (a message sent there, which moves on). */
    cancelThread: (threadId: unknown): void => {
      for (const [requestId, entry] of [...sending]) if (entry.threadId === threadId) cancel(requestId)
    },
    /** How many answers are still being sent. */
    pending: (): number => sending.size
  }
}
