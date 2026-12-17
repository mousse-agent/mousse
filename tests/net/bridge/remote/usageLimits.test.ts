import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BRIDGE_REMOTE_METHODS, validateRemoteParams } from '../../../../src/mms/bridge/remote'
import { deviceAccountKey, deviceUsageLimits, deviceUsageOf, profileUsageLimits, type DeviceUsageLimits } from '../../../../src/mms/bridge/remote/deviceUsageLimits'
import type { MmsProfileServices } from '../../../../src/mms/MmsProfileServices'
import { LimitPoller } from '../../../../src/mms/usageHistory/limitPoller'
import { claudeUsageAccount } from '../../../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { usageEmail } from '../../../../src/mms/harness/vendors/codex/managedRuntime'
import { keepUsage } from '../../../../src/mms/protocol/usageReads'
import { USAGE_WATCH_EVERY_MS, usageWatch } from '../../../../src/mms/protocol/usageWatch'
import { METHOD_ACCESS } from '../../../../src/shared/net/accessClasses'
import type { ProviderUsage } from '../../../../src/shared/providerAuth'
import type { LlmProviderOption } from '../../../../src/shared/settings'
import { cleanup, fixture } from '../hub/fixture'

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

  it('names no account, and gives no key, when the provider does not say or says something that is not an email', () => {
    for (const signedInAs of [undefined, {}, { email: 'not an email' }, { email: 'a@b\nc' }, { email: `${'x'.repeat(250)}@example.com` }]) {
      const told = deviceUsageOf({ id: 'codex', label: 'Codex' }, 'openai-codex', reading({ signedInAs }), NOW).accounts[0]!
      expect(told.key).toBeUndefined()
      expect(told.email).toBeUndefined()
      expect(told.organization).toBeUndefined()
      expect(told.limits).toHaveLength(2)
    }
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

  it('says reading, signed out, read failed, no limits, or a budget share', () => {
    const slot = { id: 'p', label: 'P' }
    expect(deviceUsageOf(slot, 'p', undefined, NOW).state).toBe('reading')
    expect(deviceUsageOf({ ...slot, signedOut: true }, 'p', undefined, NOW).state).toBe('signed_out')
    expect(deviceUsageOf(slot, 'p', reading({ status: 'error', windows: [] }), NOW).state).toBe('read_failed')
    expect(deviceUsageOf(slot, 'p', reading({ status: 'unavailable', windows: [] }), NOW).state).toBe('no_info')
    expect(deviceUsageOf(slot, 'p', reading({ windows: [], credit: { balanceUsd: 10, limitUsd: 40 } as ProviderUsage['credit'] }), NOW))
      .toMatchObject({ state: 'shown', budgetLeft: 25, accounts: [] })
    // A proxy: reading while a sign-in's read is pending, failed once every one answered without limits.
    const failed = { id: 'c', label: 'c@example.com', windows: [], problem: 'Sign-in expired' }
    expect(deviceUsageOf(slot, 'p', reading({ windows: [], accounts: [failed, { id: 'd', label: 'd', windows: [], pending: true }] }), NOW).state).toBe('reading')
    expect(deviceUsageOf(slot, 'p', reading({ windows: [], accounts: [failed] }), NOW).state).toBe('read_failed')
    // While a read of it runs, a failed reading is told as reading; numbers kept from before still show.
    expect(deviceUsageOf(slot, 'p', reading({ status: 'error', windows: [] }), NOW, true)).toMatchObject({ state: 'reading', accounts: [] })
    expect(deviceUsageOf(slot, 'p', reading({ windows: [], accounts: [failed] }), NOW, true)).toMatchObject({ state: 'reading', accounts: [] })
    expect(deviceUsageOf(slot, 'p', reading(), NOW, true).state).toBe('shown')
    expect(deviceUsageOf(slot, 'p', reading({ status: 'unavailable', windows: [] }), NOW, true).state).toBe('no_info')
    // A window whose reset passed is full again, as the Usage page counts it.
    expect(deviceUsageOf(slot, 'p', reading({ windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: 3, resetsAt: iso(-1) }] }), NOW).accounts[0]!.limits[0]!.left).toBe(100)
  })

  it('keeps each listed provider read through the shared watch, and asks for a read of one read only on request', async () => {
    const watch = vi.fn(() => true)
    const readOnRequest = vi.fn(() => true)
    const listing = [{ id: 'openai-codex', instanceId: 'codex', label: 'Codex', models: [] }] as unknown as LlmProviderOption[]
    const told = await deviceUsageLimits({
      slots: () => [
        { id: 'claude-subscription', label: 'Claude subscription', instanceId: 'claude' },
        { id: 'codex', label: 'Codex' },
        // A locked entry runs bots only and is not in the listing: its own kind still names it.
        { id: 'codex:bots', label: 'Codex for bots', kind: 'openai-codex' },
        { id: 'agy', label: 'Antigravity', onRequestOnly: true },
        { id: 'agy-2', label: 'Antigravity 2', onRequestOnly: true, signedOut: true },
        { id: 'gone', label: 'Gone', signedOut: true }
      ],
      listing: () => listing,
      cached: (id) => (id === 'codex' ? reading({ id: 'codex', signedInAs: { email: 'dev@example.com' } }) : id === 'agy' ? reading({ id: 'agy', status: 'error', windows: [] }) : undefined),
      watch,
      readOnRequest,
      clock: () => NOW
    })
    expect(watch.mock.calls.map(([id]) => id)).toEqual(['claude-subscription', 'codex', 'codex:bots'])
    expect(readOnRequest.mock.calls.map(([id]) => id)).toEqual(['agy'])
    expect(told.version).toBe(1)
    expect(told.now).toBe(iso(0))
    expect(told.providers.map((provider) => [provider.id, provider.provider, provider.state])).toEqual([
      ['claude-subscription', 'claude-subscription', 'reading'],
      ['codex', 'openai-codex', 'shown'],
      ['codex:bots', 'openai-codex', 'reading'],
      // Its last read failed and a new one runs.
      ['agy', 'agy', 'reading'],
      ['agy-2', 'agy-2', 'signed_out'],
      ['gone', 'gone', 'signed_out']
    ])
  })

  it('reads a provider read only on request when another device asks: one read at a time, at most one per interval, never in the background', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const dir = mkdtempSync(join(tmpdir(), 'usage-on-request-'))
    try {
      // A synthetic profile with only Antigravity on its Usage page; its read (the gateway's) is scripted.
      let answer!: (usage: ProviderUsage) => void
      const usageFor = vi.fn(() => new Promise<ProviderUsage>((resolve) => { answer = resolve }))
      const slot = { id: 'antigravity', label: 'Antigravity', onRequestOnly: true as const, kind: 'antigravity' }
      const mms = {
        getProfileHomeDir: () => dir,
        providerInstances: { isDisabled: () => false },
        claudeSubscription: { configured: () => false },
        providerAccess: { usageSlots: () => [] },
        harness: { instances: { usageSlots: () => [slot], usageFor }, listedLlmProviders: () => [] }
      } as unknown as MmsProfileServices
      const ask = async () => (await profileUsageLimits(mms)).providers[0]!
      const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
      const agy = (windows: ProviderUsage['windows'], status: ProviderUsage['status'] = 'available'): ProviderUsage => ({ id: 'antigravity', label: 'Antigravity', status, windows })
      const weekly = [{ id: 'gemini-models:7d', label: 'Gemini weekly', remainingPercent: 96 }]

      // No reading yet: the ask starts one read, and asks meanwhile share it.
      expect((await ask()).state).toBe('reading')
      expect((await ask()).state).toBe('reading')
      expect(usageFor).toHaveBeenCalledTimes(1)
      answer(agy(weekly))
      await settle()
      expect(await ask()).toMatchObject({ state: 'shown', accounts: [{ limits: [{ id: 'gemini-models:7d', left: 96 }] }] })
      expect(usageFor).toHaveBeenCalledTimes(1)

      // The background limit reads and the watch's own rounds never read it.
      await new LimitPoller(mms).tick()
      await usageWatch(mms).tick()
      expect(usageFor).toHaveBeenCalledTimes(1)

      // Once the interval has passed, an ask reads it again; the numbers from before show meanwhile.
      vi.setSystemTime(NOW + USAGE_WATCH_EVERY_MS)
      expect((await ask()).state).toBe('shown')
      expect(usageFor).toHaveBeenCalledTimes(2)
      answer(agy([], 'error'))
      await settle()
      expect((await ask()).state).toBe('read_failed')
      expect(usageFor).toHaveBeenCalledTimes(2)

      // A failed reading is read again on the next ask after the interval, told as reading until the new one lands.
      vi.setSystemTime(NOW + 2 * USAGE_WATCH_EVERY_MS)
      expect((await ask()).state).toBe('reading')
      expect(usageFor).toHaveBeenCalledTimes(3)
      answer(agy(weekly))
      await settle()
      expect((await ask()).state).toBe('shown')
    } finally {
      vi.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('answers a device with the read grant from the readings kept here, and refuses one without it', async () => {
    const f = await fixture(['read'])
    await f.connect()
    // A synthetic profile: one provider, its reading kept as the Usage page keeps it; nothing is read for real.
    vi.spyOn(f.mms.providerAccess, 'usageSlots').mockReturnValue([{ id: 'openai', label: 'OpenAI' }])
    vi.spyOn(f.mms.claudeSubscription, 'configured').mockReturnValue(false)
    if (f.mms.harness) {
      vi.spyOn(f.mms.harness.instances, 'usageSlots').mockReturnValue([])
      vi.spyOn(f.mms.harness, 'llmProviders').mockResolvedValue([])
    }
    const watch = vi.spyOn(usageWatch(f.mms), 'watch').mockReturnValue(true)
    keepUsage(f.mms, reading({ id: 'openai', label: 'OpenAI', signedInAs: { email: 'dev@example.com' } }))
    const told = await f.hub().call(f.targetNode, 'usage.limits' as never, {} as never) as DeviceUsageLimits
    expect(watch).toHaveBeenCalledWith('openai')
    expect(told.providers).toHaveLength(1)
    expect(told.providers[0]).toMatchObject({ id: 'openai', state: 'shown', accounts: [{ email: 'dev@example.com', limits: [{ id: 'five_hour' }, { id: 'seven_day' }] }] })
    await cleanup()

    const chatOnly = await fixture(['chat'])
    await chatOnly.connect()
    await expect(chatOnly.hub().call(chatOnly.targetNode, 'usage.limits' as never, {} as never)).rejects.toMatchObject({ code: 'forbidden' })
  })
})

describe('the account a reading names', () => {
  it('takes Claude Code’s own claude.ai account, and nothing for another kind of sign-in or a slow answer', async () => {
    expect(await claudeUsageAccount({ accountInfo: async () => ({ email: ' sam@example.com ', organization: 'Example Labs', apiProvider: 'firstParty' }) })).toEqual({ email: 'sam@example.com', organization: 'Example Labs' })
    expect(await claudeUsageAccount({ accountInfo: async () => ({ email: 'sam@example.com' }) })).toEqual({ email: 'sam@example.com' })
    expect(await claudeUsageAccount({ accountInfo: async () => ({ email: 'sam@example.com', apiProvider: 'bedrock' }) })).toBeUndefined()
    expect(await claudeUsageAccount({ accountInfo: async () => ({ subscriptionType: 'max' }) })).toBeUndefined()
    expect(await claudeUsageAccount({ accountInfo: async () => { throw new Error('boom') } })).toBeUndefined()
    expect(await claudeUsageAccount(undefined)).toBeUndefined()
    vi.useFakeTimers()
    try {
      const slow = claudeUsageAccount({ accountInfo: () => new Promise(() => {}) })
      await vi.advanceTimersByTimeAsync(3_000)
      expect(await slow).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('takes a ChatGPT sign-in’s email only when it is one', () => {
    expect(usageEmail(' dev@example.com ')).toBe('dev@example.com')
    for (const value of [null, undefined, '', 'dev', 'dev @example.com', 'a@b\u0000']) expect(usageEmail(value)).toBeUndefined()
  })
})
