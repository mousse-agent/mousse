import { afterEach, describe, expect, it } from 'vitest'
import { BRIDGE_REMOTE_METHODS, validateRemoteParams } from '../../../../src/mms/bridge/remote'
import { deviceAccountKey, deviceUsageLimits, deviceUsageOf } from '../../../../src/mms/bridge/remote/deviceUsageLimits'
import { METHOD_ACCESS } from '../../../../src/shared/net/accessClasses'
import type { ProviderUsage } from '../../../../src/shared/providerAuth'
import { cleanup } from '../hub/fixture'

afterEach(cleanup)

// Synthetic accounts only: example.com addresses that belong to no one.
const NOW = Date.parse('2026-12-13T10:00:00.000Z')
const iso = (ms: number) => new Date(NOW + ms).toISOString()
const H = 3_600_000

function reading(overrides: Partial<ProviderUsage> = {}): ProviderUsage {
  return {
    id: 'claude-subscription',
    label: 'Claude subscription',
    status: 'available',
    windows: [
      { id: 'seven_day', label: 'Weekly', remainingPercent: 41.4, resetsAt: iso(52 * H) },
      { id: 'five_hour', label: '5-hour', remainingPercent: 72.6, resetsAt: iso(3 * H) }
    ],
    readAt: iso(-60_000),
    plan: 'Max',
    message: 'internal message that never leaves',
    proxy: { address: '127.0.0.1:8317', key: 'saved' },
    credit: { balanceUsd: 12.5, limitUsd: 50 } as ProviderUsage['credit'],
    signedInAs: { email: 'Sam.Rivera@example.com', organization: 'Example Labs' },
    ...overrides
  }
}

/** Every string anywhere in a value, keys included. */
function strings(value: unknown, found: string[] = []): string[] {
  if (typeof value === 'string') found.push(value)
  else if (Array.isArray(value)) for (const item of value) strings(item, found)
  else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) { found.push(key); strings(item, found) }
  return found
}

describe('usage.limits', () => {
  it('is a read-only device method in the view class that takes no parameters', () => {
    expect(BRIDGE_REMOTE_METHODS['usage.limits']).toEqual({ capability: 'read', mutating: false, ephemeral: true })
    expect(METHOD_ACCESS['usage.limits']).toBe('view')
    expect(() => validateRemoteParams('usage.limits', {})).not.toThrow()
    for (const bad of [{ refresh: true }, { providerId: 'claude' }, null, [], 'x'])
      expect(() => validateRemoteParams('usage.limits', bad)).toThrow()
  })

  it('tells each limit, the plan and the account, and nothing else of the reading', () => {
    const told = deviceUsageOf({ id: 'claude-subscription', label: 'Claude subscription' }, 'claude', reading(), NOW)
    expect(told).toEqual({
      id: 'claude-subscription', provider: 'claude', label: 'Claude subscription', state: 'shown', readAt: iso(-60_000),
      accounts: [{
        key: deviceAccountKey('claude', { email: 'sam.rivera@example.com', organization: 'Example Labs' }),
        email: 'Sam.Rivera@example.com', organization: 'Example Labs', plan: 'Max',
        limits: [
          { id: 'five_hour', label: '5-hour', left: 73, resetsAt: iso(3 * H) },
          { id: 'seven_day', label: 'Weekly', left: 41, resetsAt: iso(52 * H) }
        ]
      }]
    })
    const everything = strings(told).join('\n')
    for (const secret of ['internal message', '127.0.0.1', '8317', 'saved', '12.5', 'balanceUsd']) expect(everything).not.toContain(secret)
  })

  it('gives one account the same key on every computer, and another organization or provider another', () => {
    const a = deviceUsageOf({ id: 'claude-subscription', label: 'Claude' }, 'claude', reading(), NOW).accounts[0]!.key
    const b = deviceUsageOf({ id: 'claude-2', label: 'Claude (work laptop)' }, 'claude', reading({ signedInAs: { email: 'sam.rivera@EXAMPLE.com ', organization: 'example labs' } }), NOW).accounts[0]!.key
    expect(a).toMatch(/^a1\.[A-Za-z0-9_-]{32}$/)
    expect(b).toBe(a)
    expect(deviceAccountKey('claude', { email: 'sam.rivera@example.com', organization: 'Other Org' })).not.toBe(a)
    expect(deviceAccountKey('openai-codex', { email: 'sam.rivera@example.com', organization: 'Example Labs' })).not.toBe(a)
    // The key is a digest: the email is not in it.
    expect(a).not.toContain('example')
  })

  it('tells each sign-in of a proxy on its own, never added up, showing an email label but never keying it', () => {
    const told = deviceUsageOf({ id: 'claude-subscription', label: 'Claude' }, 'claude', reading({
      signedInAs: undefined,
      windows: [],
      accounts: [
        { id: 'cred-1', label: 'first@example.com', plan: 'Pro', windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: 50 }] },
        { id: 'cred-2', label: 'Backup sign-in', windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: 50 }] },
        { id: 'cred-3', label: 'expired@example.com', windows: [], problem: 'Sign-in expired' },
        { id: 'cred-4', label: 'pending@example.com', windows: [], pending: true }
      ]
    }), NOW)
    expect(told.state).toBe('shown')
    expect(told.accounts).toEqual([
      // A proxy's label is shown when it is an email, never keyed: two computers' proxies are never merged by it.
      { email: 'first@example.com', plan: 'Pro', limits: [{ id: 'five_hour', label: '5-hour', left: 50 }] },
      { limits: [{ id: 'five_hour', label: '5-hour', left: 50 }] },
      { email: 'expired@example.com', limits: [], problem: 'read_failed' }
    ])
    expect(strings(told).join('\n')).not.toMatch(/cred-|Sign-in expired|Backup sign-in/)
  })

  it('triggers ensureFresh for onRequestOnly providers, waits briefly only when cold, omits expired windows, and forwards staleReason', async () => {
    const fresh: ProviderUsage = reading({ readAt: iso(0) })
    const calls: string[] = []
    const cache = new Map<string, ProviderUsage>()
    const reply = await deviceUsageLimits({
      slots: () => [{ id: 'antigravity', label: 'Antigravity', onRequestOnly: true }],
      listing: () => [],
      cached: (id) => cache.get(id),
      watch: () => true,
      ensureFresh: async (id, opts) => {
        calls.push(`${id}:${String(opts?.allowOnRequestOnly)}`)
        cache.set(id, { ...fresh, staleReason: 'read_failed' })
      },
      coldWaitMs: 500,
      clock: () => NOW
    })
    expect(calls).toEqual(['antigravity:true'])
    expect(reply.providers[0]).toMatchObject({ state: 'shown', staleReason: 'read_failed' })

    const expired = deviceUsageOf({ id: 'codex', label: 'Codex' }, 'codex', reading({
      credit: undefined,
      windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: 10, resetsAt: iso(-60_000) }]
    }), NOW)
    expect(expired.state).toBe('no_info')

    // Local servers are omitted from remote replies instead of appearing as "Reports no limits".
    const withoutLocal = await deviceUsageLimits({
      slots: () => [
        { id: 'local-ollama', label: 'Ollama' },
        { id: 'custom-local', label: 'Custom Local' }
      ],
      listing: () => [],
      cached: (id) => (id === 'custom-local' ? { ...reading({ problem: 'local', windows: [], credit: undefined }) } : undefined),
      watch: () => true,
      clock: () => NOW
    })
    expect(withoutLocal.providers).toEqual([])
  })
})
