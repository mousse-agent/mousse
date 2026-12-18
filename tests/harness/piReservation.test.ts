import { describe, expect, it } from 'vitest'
import { RunCounterBook, RunCounters, RunSpend, type SpendRequest } from '../../src/mms/harness/budget'
import { MIN_GRANT_TOKENS } from '../../src/mms/harness/pi/reservation'

// PR 4 §16 `reservation.test.ts`: the input bound, the grant from the run's ledger, and the refusal
// thresholds (256 without thinking; the thinking budget plus 1024 with it, after the context clamp).

const FREE = { input: 0, output: 0 }
const ask = (patch: Partial<SpendRequest> = {}): SpendRequest => ({ inputBound: 1_000, wireCap: 8_000, floor: MIN_GRANT_TOKENS, price: FREE, ...patch })

describe('settling', () => {
  it('an unsettled reservation stays charged (the process died mid-request)', () => {
    const spend = new RunSpend()
    spend.reserve(ask(), { maxOutputTokens: 8_200 })
    expect(spend.reserve(ask(), { maxOutputTokens: 8_200 })).toMatchObject({ ok: false, limit: { actual: 8_000 } })
  })
})

describe('run records with spend', () => {
  it('attempts of a run share one ledger; a later attempt with no record fails closed unless a caller holds the spend', () => {
    const book = new RunCounterBook()
    const first = book.acquire('run', { maxOutputTokens: 9_000 })
    expect(first.budget.reserve(ask())).toMatchObject({ ok: true, cap: 8_000 })
    first.release()
    const second = book.acquire('run', { maxOutputTokens: 8_200 }, undefined, { laterAttempt: true })
    expect(second.budget.reserve(ask())).toMatchObject({ ok: false, limit: { kind: 'output_tokens', limit: 8_200, actual: 8_000 } })

    expect(book.acquire('restarted', { maxUsd: 1 }, undefined, { laterAttempt: true }).budget.lost).toBe(true)
    const shared = new RunSpend()
    const kept = book.acquire('shared', { maxUsd: 1 }, undefined, { laterAttempt: true, spend: shared }).budget
    expect(kept.lost).toBe(false)
    expect(kept.reserve(ask())).toMatchObject({ ok: true })
    expect(shared.used().output).toBe(8_000)
    // Counts kept by a caller do not keep the run's own spend.
    expect(book.acquire('mixed', { maxTurns: 3, maxUsd: 1 }, new RunCounters(), { laterAttempt: true }).budget.lost).toBe(true)
  })
})
