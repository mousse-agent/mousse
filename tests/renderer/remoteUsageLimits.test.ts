import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseRemoteUsageLimits, remoteUsageFailure, remoteUsageReading, RemoteUsageReplyError } from '../../src/renderer/lib/remoteUsageLimits'
import { ALL_COMPUTERS, THIS_COMPUTER, usageRows } from '../../src/renderer/lib/subscriptionUsage'

const vector = JSON.parse(readFileSync(new URL('../../test-vectors/usage-limits-1.json', import.meta.url), 'utf8')) as { cases: Array<{ name: string; told: unknown }> }
const told = (name: string) => vector.cases.find((entry) => entry.name === name)!.told
const parse = (...providers: unknown[]) => parseRemoteUsageLimits({ version: 1, now: '2026-12-13T10:00:00.000Z', providers }, { id: 'nod_k', name: 'Desk' }).providers

describe("another computer's usage.limits on the Usage page", () => {
  it('reads every case of the shared vector', () => {
    const providers = parse(...vector.cases.map((entry) => entry.told))
    expect(providers).toHaveLength(vector.cases.length)
  })

  it('one named account: its limits as the card draws them, with its email and plan, keyed to merge across computers', () => {
    const [claude] = parse(told('one account the provider names, with a model pool and a window that reset since'))
    expect(claude).toMatchObject({
      id: 'claude-subscription', status: 'available', plan: 'Max', account: 'a1.oYKhTkobudSME7n06u-V-G-ZKNf3Cll0',
      signedInAs: { email: 'Sam.Rivera@example.com', organization: 'Example Labs' }
    })
    expect(claude!.windows.map((window) => [window.id, window.remainingPercent])).toEqual([['five_hour', 100], ['seven_day', 42], ['seven_day_fable', 88]])
  })

  it('several sign-ins stay apart, a budget is a share, and a provider without numbers says why', () => {
    const [proxy] = parse(told('a proxy with several sign-ins: each its own, a label never keyed'))
    expect(proxy!.accounts!.length).toBeGreaterThan(1)
    expect(proxy!.account).toBeUndefined()
    expect(parse(told('a key with a spend budget: its share, never its amounts'))[0]!.windows[0]).toMatchObject({ id: 'budget' })
    expect(parse(told('signed out'))[0]).toMatchObject({ signedOut: true })
    expect(parse(told('a failed read'))[0]).toMatchObject({ status: 'error' })
    expect(parse(told('no limits reported'))[0]).toMatchObject({ status: 'unavailable', windows: [] })
  })

  it("All computers shows an account signed in here and there once, matched by the account the provider named", () => {
    const [claude] = parse(told('one account the provider names, with a model pool and a window that reset since'))
    const here = { id: 'claude-subscription', label: 'Claude', status: 'available' as const, windows: [], signedInAs: { email: 'sam.rivera@example.com', organization: 'Example Labs' } }
    const rows = usageRows([{ id: THIS_COMPUTER, name: 'Laptop', providers: [here] }, { id: 'nod_k', name: 'Desk', providers: [claude!] }], ALL_COMPUTERS)
    expect(rows).toHaveLength(1)
    // Another organization of the same email is another account.
    const other = { ...here, signedInAs: { email: 'sam.rivera@example.com', organization: 'Other' } }
    expect(usageRows([{ id: THIS_COMPUTER, name: 'Laptop', providers: [other] }, { id: 'nod_k', name: 'Desk', providers: [claude!] }], ALL_COMPUTERS)).toHaveLength(2)
    // A proxy's sign-in label is never matched.
    const [proxy] = parse(told('a proxy with several sign-ins: each its own, a label never keyed'))
    expect(proxy!.signedInAs).toBeUndefined()
  })

  it('refuses a reply that is not usage.limits, and drops rows it cannot read', () => {
    expect(() => parseRemoteUsageLimits({ providers: [] }, { id: 'n', name: 'D' })).toThrow(RemoteUsageReplyError)
    expect(parse({ id: 'x' }, { id: 'y', label: 'Y', state: 'unheard' }, 'nope')).toEqual([])
  })

  it('says why in one plain line, with what to do', () => {
    expect(remoteUsageFailure({ code: 'computer_outdated' }, 'Desk')).toBe('Update Mousse on Desk to see its limits here.')
    expect(remoteUsageFailure({ code: 'computer_offline' }, 'Desk')).toContain('didn’t answer')
    // An older Mousse refuses an unknown read just as a missing permission: both are named.
    expect(remoteUsageFailure({ code: 'computer_forbidden' }, 'Desk')).toBe('Update Mousse on Desk to see its limits here. If it’s up to date, allow this computer in Settings → Devices on Desk.')
    expect(remoteUsageFailure(new RemoteUsageReplyError('x'), 'Desk')).toContain('Update Mousse on both')
    expect(remoteUsageFailure(new Error('?'), 'Desk')).toBe('Couldn’t read limits from Desk.')
  })
})

describe("whether another computer's new numbers follow soon", () => {
  const REFRESH = 5 * 60_000
  const reply = (...providers: unknown[]) => ({ version: 1, now: '2026-12-13T10:00:00.000Z', providers })
  const shown = (readAt?: string) => ({
    id: 'antigravity', provider: 'antigravity', label: 'Antigravity', state: 'shown', ...(readAt ? { readAt } : {}),
    accounts: [{ limits: [{ id: 'gemini-models:7d', label: 'Gemini weekly', left: 96 }] }]
  })

  it('a provider being read, or one showing a reading older than a refresh by that computer’s clock', () => {
    expect(remoteUsageReading(reply({ id: 'antigravity', label: 'Antigravity', state: 'reading', accounts: [] }), REFRESH)).toBe(true)
    // Hours old: the ask had it read again there, so its new numbers follow.
    expect(remoteUsageReading(reply(shown('2026-12-13T07:00:00.000Z')), REFRESH)).toBe(true)
    expect(remoteUsageReading(reply(shown('2026-12-13T09:58:00.000Z')), REFRESH)).toBe(false)
    // No clock in the reply, or no time on the reading: never counted as old.
    expect(remoteUsageReading({ version: 1, providers: [shown('2026-12-13T07:00:00.000Z')] }, REFRESH)).toBe(false)
    expect(remoteUsageReading(reply(shown()), REFRESH)).toBe(false)
  })
})
