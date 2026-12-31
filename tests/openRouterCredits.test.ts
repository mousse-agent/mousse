import { describe, expect, it } from 'vitest'
import { OPENROUTER_CREDITS_URL, OPENROUTER_KEY_URL, readOpenRouterCredits } from '../src/mms/providers/openRouterCredits'
import type { CreditsFetch } from '../src/mms/providers/vercelGatewayCredits'

function fakeFetch(replies: Record<string, { status: number; body: unknown }>): CreditsFetch {
  return async (url) => {
    const reply = replies[url] ?? { status: 404, body: {} }
    return { status: reply.status, text: async () => JSON.stringify(reply.body) }
  }
}

describe('readOpenRouterCredits', () => {
  it('reads account balance from /credits when the key has no per-key cap', async () => {
    const result = await readOpenRouterCredits('sk-or-test', {
      fetch: fakeFetch({
        [OPENROUTER_CREDITS_URL]: { status: 200, body: { data: { total_credits: 50, total_usage: 12.25 } } },
        [OPENROUTER_KEY_URL]: { status: 200, body: { data: { limit: null, limit_remaining: null, usage: 3.5 } } }
      })
    })
    expect(result).toMatchObject({
      status: 'available',
      windows: [],
      credit: { balanceUsd: 37.75, usedUsd: 12.25 },
      apiUsage: { counter: { scope: 'Key', used: 3.5 } }
    })
    expect(result.credit).not.toHaveProperty('limitUsd')
  })

  it('prefers the tighter per-key cap from /key when limit is configured', async () => {
    const result = await readOpenRouterCredits('sk-or-test', {
      fetch: fakeFetch({
        [OPENROUTER_CREDITS_URL]: { status: 200, body: { data: { total_credits: 100, total_usage: 20 } } },
        [OPENROUTER_KEY_URL]: { status: 200, body: { data: { limit: 15, limit_remaining: 4.5, usage: 10.5 } } }
      })
    })
    expect(result).toMatchObject({
      status: 'available',
      windows: [],
      credit: { balanceUsd: 4.5, usedUsd: 10.5, limitUsd: 15 }
    })
  })

  it('reports key_rejected on 401 from either endpoint', async () => {
    const result = await readOpenRouterCredits('bad-key', {
      fetch: fakeFetch({
        [OPENROUTER_CREDITS_URL]: { status: 401, body: { error: { message: 'Invalid' } } },
        [OPENROUTER_KEY_URL]: { status: 401, body: { error: { message: 'Invalid' } } }
      })
    })
    expect(result).toEqual({
      status: 'error',
      windows: [],
      message: 'Key rejected',
      problem: 'key_rejected'
    })
  })
})

it('retains enforced windows separately from lifetime spend when account access is denied', async () => {
  const result = await readOpenRouterCredits('fixture', { fetch: fakeFetch({
    [OPENROUTER_CREDITS_URL]: { status: 403, body: { error: 'private' } },
    [OPENROUTER_KEY_URL]: { status: 200, body: { data: {
      usage: 102, limit: 10, limit_remaining: 7, limit_reset: 'weekly',
      budgets: [{ scope: 'workspace', limit_usd: 20, spend_usd: 16, remaining_usd: 4, resets_at: '2027-01-01T00:00:00Z' }]
    } } }
  }) })
  expect(result).toMatchObject({
    credit: { balanceUsd: 7, usedUsd: 3, limitUsd: 10 },
    apiUsage: { counter: { used: 102 }, readings: expect.arrayContaining([
      expect.objectContaining({ limit: 20, left: 4, resetsAt: '2027-01-01T00:00:00.000Z' }),
      expect.objectContaining({ note: expect.stringMatching(/admin/) })
    ]) }
  })
  expect(JSON.stringify(result)).not.toContain('private')
})
