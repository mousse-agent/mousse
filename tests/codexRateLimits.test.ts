import { describe, expect, it } from 'vitest'
import { isUsageLimitFailure, isUsageLimitInfo, isUsageLimitText } from '../src/mms/harness/vendors/codex/rateLimits'

const NOW = Date.parse('2026-10-01T00:00:00Z')

describe('Codex usage-limit errors', () => {
  it('trusts the structured kind', () => {
    expect(isUsageLimitInfo('usageLimitExceeded')).toBe(true)
    expect(isUsageLimitInfo('rateLimitExceeded')).toBe(true)
    expect(isUsageLimitInfo({ responseTooManyFailedAttempts: { httpStatusCode: 429 } })).toBe(true)
    expect(isUsageLimitInfo({ responseTooManyFailedAttempts: { httpStatusCode: 500 } })).toBe(false)
    expect(isUsageLimitInfo({ responseTooManyFailedAttempts: { httpStatusCode: null } })).toBe(false)
    expect(isUsageLimitInfo('contextWindowExceeded')).toBe(false)
    expect(isUsageLimitInfo('other')).toBe(false)
    expect(isUsageLimitInfo({ unknownKind: {} })).toBe(false)
    expect(isUsageLimitInfo(null)).toBe(false)
  })

  it('reads the message only as a fallback', () => {
    expect(isUsageLimitText("You've hit your usage limit. Try again at 2:01 PM.")).toBe(true)
    expect(isUsageLimitText('Rate limit reached')).toBe(true)
    expect(isUsageLimitText('The context window is full')).toBe(false)
    expect(isUsageLimitText(undefined)).toBe(false)
  })

  // Every kind Codex sends, with a plan limit's wording, an app limit's, and a failure that names no limit.
  const PLAN = "stream disconnected before completion: You've hit your usage limit. Try again at 2:01 PM."
  const SHARING = 'stream disconnected before completion: The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.'
  const DROPPED = 'stream disconnected before completion: error sending request'
  it.each([
    // kind, plan wording is a plan limit, other wording is one (an app limit never is)
    [undefined, true, false],
    ['other', true, false],
    ['responseStreamDisconnected', true, false],
    [{ responseStreamDisconnected: { httpStatusCode: null } }, true, false],
    ['responseStreamConnectionFailed', true, false],
    ['httpConnectionFailed', true, false],
    [{ responseTooManyFailedAttempts: { httpStatusCode: null } }, true, false],
    ['aKindMousseDoesNotKnow', true, false],
    ['usageLimitExceeded', true, true],
    [{ responseTooManyFailedAttempts: { httpStatusCode: 429 } }, true, true],
    ['contextWindowExceeded', false, false],
    ['badRequest', false, false],
    ['unauthorized', false, false],
    ['serverOverloaded', false, false],
    ['internalServerError', false, false],
    ['sandboxError', false, false],
    ['threadRollbackFailed', false, false]
  ] as const)('a %j failure: a plan limit with its wording (%s), else %s; an app limit never', (kind, withPlanText, withOtherText) => {
    expect(isUsageLimitFailure(kind, PLAN)).toBe(withPlanText)
    expect(isUsageLimitFailure(kind, DROPPED)).toBe(withOtherText)
    expect(isUsageLimitFailure(kind, SHARING)).toBe(false)
    expect(isUsageLimitFailure(kind, DROPPED, JSON.stringify({ error: { code: 'subscription_sharing_usage_limit_exceeded' } }))).toBe(false)
    expect(isUsageLimitFailure(kind, 'stream disconnected before completion: Codex is at capacity, please try again later')).toBe(false)
    expect(isUsageLimitFailure(kind, DROPPED, JSON.stringify({ error: { type: 'turn_rate_limit_exceeded', message: 'Codex is at capacity, please try again later' } }))).toBe(false)
  })
})
