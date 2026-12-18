import { describe, expect, it } from 'vitest'
import { RunCounterBook, RunCounters } from '../../src/mms/harness/budget'

describe('the runs’ count records', () => {
  it('a later attempt with no record in this process (after a restart) fails closed; a first attempt starts fresh', () => {
    const book = new RunCounterBook()
    const recovered = book.acquire('from-before-restart', { maxTurns: 5 }, undefined, { laterAttempt: true }).budget
    expect(recovered.request()).toMatchObject({ ok: false, limit: { kind: 'turns', limit: 5 } })
    expect(recovered.exhausted).not.toHaveProperty('actual')
    expect(recovered.lost).toBe(true)
    // It stays refused for any further attempt.
    expect(book.acquire('from-before-restart', { maxTurns: 5 }).budget.request()).toMatchObject({ ok: false })
    expect(book.acquire('fresh', { maxTurns: 5 }).budget.request()).toEqual({ ok: true })
    // A later attempt whose record exists continues it.
    book.acquire('kept', { maxTurns: 5 }).release()
    expect(book.acquire('kept', { maxTurns: 5 }, undefined, { laterAttempt: true }).budget.request()).toEqual({ ok: true })
    // A caller's scope keeps its own counts across a restart: nothing is lost.
    const scope = new RunCounters()
    expect(book.acquire('scoped', { maxTurns: 5 }, scope, { laterAttempt: true }).budget.request()).toEqual({ ok: true })
  })
})
