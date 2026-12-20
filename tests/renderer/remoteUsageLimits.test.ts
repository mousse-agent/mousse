import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseRemoteUsageLimits, remoteUsageReading, RemoteUsageReplyError } from '../../src/renderer/lib/remoteUsageLimits'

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
    // Expired unread five_hour window is omitted rather than fabricated as 100%.
    expect(claude!.windows.map((window) => [window.id, window.remainingPercent])).toEqual([['seven_day', 42], ['seven_day_fable', 88]])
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

  it('refuses a reply that is not usage.limits, and drops rows it cannot read', () => {
    expect(() => parseRemoteUsageLimits({ providers: [] }, { id: 'n', name: 'D' })).toThrow(RemoteUsageReplyError)
    expect(parse({ id: 'x' }, { id: 'y', label: 'Y', state: 'unheard' }, 'nope')).toEqual([])
  })

  it('keeps valid staleReason values and drops unknown ones', () => {
    const base = { state: 'shown', accounts: [{ limits: [{ id: 'five_hour', label: '5-hour', left: 50 }] }] }
    const providers = parse(
      { id: 'a', label: 'A', ...base, staleReason: 'other_account' },
      { id: 'b', label: 'B', ...base, staleReason: 'cli_missing' },
      { id: 'c', label: 'C', ...base, staleReason: 'read_failed' },
      { id: 'd', label: 'D', ...base, staleReason: 'bogus_reason' },
      { id: 'e', label: 'E', ...base, staleReason: 42 }
    )
    expect(providers.map((p) => p.staleReason)).toEqual(['other_account', 'cli_missing', 'read_failed', undefined, undefined])
  })

  it('detects when a remote reply still has a provider in reading state', () => {
    const reading = parseRemoteUsageLimits({
      version: 1,
      now: '2026-12-13T10:00:00.000Z',
      providers: [{ id: 'codex', label: 'Codex', state: 'reading', accounts: [] }]
    }, { id: 'nod_k', name: 'Desk' })
    const settled = parseRemoteUsageLimits({
      version: 1,
      now: '2026-12-13T10:00:00.000Z',
      providers: [
        told('signed out'),
        told('a failed read'),
        told('no limits reported')
      ]
    }, { id: 'nod_k', name: 'Desk' })
    expect(remoteUsageReading(reading)).toBe(true)
    expect(remoteUsageReading(settled)).toBe(false)
  })
})
