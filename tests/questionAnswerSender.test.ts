/**
 * A person's answer to an approval or a question is sent again quietly while the computer that asked is busy or out of
 * reach, always with the same key, and the card hears calmly when it has not gone through after the quiet time.
 *
 * Inputs: busy, offline, connecting, a lost reply (outcome unknown), a refusal that is not about reaching the
 * computer, a bare refusal (no longer waiting), already answered elsewhere, the same answer clicked again, a different
 * answer while one is still on its way, never through for the whole keep-trying time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createQuestionAnswerSender, type QuestionAnswer } from '../src/main/questionAnswerSender'
import type { QuestionAnswerOutcome } from '../src/shared/types'

const fail = (code: string, message = `${code} message.`) => Object.assign(new Error(message), { code })

function sender(script: Array<QuestionAnswerOutcome | Error>, options: Partial<Parameters<typeof createQuestionAnswerSender>[0]> = {}) {
  const tries: Array<QuestionAnswer & { clientRequestId: string }> = []
  const answers = createQuestionAnswerSender({
    attempt: async (answer) => {
      tries.push(answer)
      const next = script.length > 1 ? script.shift()! : script[0]!
      if (next instanceof Error) throw next
      return next
    },
    describe: (error) => ({ code: (error as { code: string }).code, message: (error as Error).message }),
    quietMs: 45_000,
    keepTryingMs: 30 * 60_000,
    ...options
  })
  return { answers, tries }
}

const answer: QuestionAnswer = { requestId: 'req-1', answers: { q1: 'allow' }, threadId: 'node:thread' }

describe('sending a person\'s answer', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('sends it again while the computer is busy, offline or connecting, with one key, until it is taken', async () => {
    const { answers, tries } = sender([fail('rate_limited'), fail('computer_offline'), fail('computer_connecting'), { ok: true, decision: 'allow' }])
    const outcome = answers.send(answer)
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(outcome).resolves.toEqual({ ok: true, decision: 'allow' })
    expect(tries).toHaveLength(4)
    expect(new Set(tries.map((t) => t.clientRequestId)).size).toBe(1)
    expect(tries.every((t) => t.requestId === 'req-1' && t.threadId === 'node:thread')).toBe(true)
    expect(answers.pending()).toBe(0)
  })

  it('sends again after a lost reply with the same key, so the computer answers it from its ledger', async () => {
    const { answers, tries } = sender([fail('outcome_uncertain'), { ok: true }])
    const outcome = answers.send(answer)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(outcome).resolves.toEqual({ ok: true })
    expect(tries[0]!.clientRequestId).toBe(tries[1]!.clientRequestId)
  })

  it('tells the card calmly after the quiet time, keeps sending in the background, and stops once it is taken', async () => {
    const script: Array<QuestionAnswerOutcome | Error> = [fail('computer_offline', 'Desk is offline.')]
    const { answers, tries } = sender(script)
    let told: QuestionAnswerOutcome | undefined
    void answers.send(answer).then((outcome) => void (told = outcome))
    await vi.advanceTimersByTimeAsync(44_000)
    expect(told).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(told).toEqual({ ok: false, reason: 'not_sent', retrying: true, message: 'Desk is offline.' })
    const before = tries.length
    // The computer comes back: the next background try gets through, once, with the same key.
    script.splice(0, script.length, { ok: true })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(tries.length).toBe(before + 1)
    expect(new Set(tries.map((t) => t.clientRequestId)).size).toBe(1)
    expect(answers.pending()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(tries.length).toBe(before + 1)
  })

  it('tries at once when the same answer is clicked again, and that click hears the outcome', async () => {
    const script: Array<QuestionAnswerOutcome | Error> = [fail('rate_limited')]
    const { answers, tries } = sender(script)
    await expect(Promise.all([answers.send(answer), vi.advanceTimersByTimeAsync(46_000)]).then(([o]) => o)).resolves.toMatchObject({ reason: 'not_sent', retrying: true })
    script.splice(0, script.length, { ok: true })
    const before = tries.length
    const again = answers.send({ ...answer, answers: { q1: 'allow' } })
    await vi.advanceTimersByTimeAsync(0)
    await expect(again).resolves.toEqual({ ok: true })
    expect(tries.length).toBe(before + 1)
    expect(new Set(tries.map((t) => t.clientRequestId)).size).toBe(1)
  })

  it('gives a different answer its own key and stops sending the one before', async () => {
    const script: Array<QuestionAnswerOutcome | Error> = [fail('computer_offline')]
    const { answers, tries } = sender(script)
    const first = answers.send(answer)
    await vi.advanceTimersByTimeAsync(100)
    script.splice(0, script.length, { ok: true, decision: 'reject' })
    const second = answers.send({ ...answer, answers: { q1: 'reject' } })
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(second).resolves.toEqual({ ok: true, decision: 'reject' })
    await expect(first).resolves.toMatchObject({ ok: false, reason: 'not_sent' })
    const keys = new Set(tries.map((t) => t.clientRequestId))
    expect(keys.size).toBe(2)
    expect(tries.filter((t) => t.answers.q1 === 'reject')).toHaveLength(1)
  })

  it('stops sending an answer the person dismissed, or whose thread they sent a message to', async () => {
    const { answers, tries } = sender([fail('computer_offline')])
    const dismissed = answers.send(answer)
    const other = answers.send({ ...answer, requestId: 'req-2', threadId: 'node:other' })
    await vi.advanceTimersByTimeAsync(100)
    answers.cancel('req-1')
    answers.cancelThread('node:other')
    await expect(dismissed).resolves.toMatchObject({ ok: false, reason: 'not_sent' })
    await expect(other).resolves.toMatchObject({ ok: false, reason: 'not_sent' })
    const before = tries.length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(tries.length).toBe(before)
    expect(answers.pending()).toBe(0)
  })

  it('ends at once on a refusal that is not about reaching the computer', async () => {
    const { answers, tries } = sender([fail('forbidden', 'You cannot answer this.')])
    await expect(answers.send(answer)).resolves.toEqual({ ok: false, reason: 'failed', message: 'You cannot answer this.' })
    expect(tries).toHaveLength(1)
  })

  it('says a request that no longer waits has expired, and passes on who answered first', async () => {
    await expect(sender([{ ok: false }]).answers.send(answer)).resolves.toEqual({ ok: false, reason: 'expired' })
    const first = { ok: false, reason: 'already_answered' as const, decision: 'reject' as const, answeredBy: { kind: 'user' as const, via: 'bridge' } }
    await expect(sender([first]).answers.send(answer)).resolves.toEqual(first)
  })

  it('gives up after the keep-trying time and says why', async () => {
    const { answers } = sender([fail('rate_limited', 'Desk is busy. Try again in a moment.')], { keepTryingMs: 120_000 })
    const outcomes: QuestionAnswerOutcome[] = []
    void answers.send(answer).then((outcome) => void outcomes.push(outcome))
    await vi.advanceTimersByTimeAsync(200_000)
    expect(outcomes).toEqual([{ ok: false, reason: 'not_sent', retrying: true, message: 'Desk is busy. Try again in a moment.' }])
    expect(answers.pending()).toBe(0)
  })
})
