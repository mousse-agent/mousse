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
    expect(result).toEqual({
      status: 'available',
      windows: [],
      credit: { balanceUsd: 37.75, usedUsd: 12.25, limitUsd: 50 }
    })
  })

  it('prefers the tighter per-key cap from /key when limit is configured', async () => {
    const result = await readOpenRouterCredits('sk-or-test', {
      fetch: fakeFetch({
        [OPENROUTER_CREDITS_URL]: { status: 200, body: { data: { total_credits: 100, total_usage: 20 } } },
        [OPENROUTER_KEY_URL]: { status: 200, body: { data: { limit: 15, limit_remaining: 4.5, usage: 10.5 } } }
      })
    })
    expect(result).toEqual({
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
