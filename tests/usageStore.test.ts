import { describe, expect, it, vi } from 'vitest'
import { UsageStore, USAGE_WATCH_EVERY_MS, LIMIT_POLL_EVERY_MS, RESET_REFRESH_DEBOUNCE_MS } from '../src/mms/usage/UsageStore'
import type { ProviderUsage } from '../src/shared/providerAuth'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const okUsage = (id: string, resetsAt?: string): ProviderUsage => ({
  id,
  label: id,
  status: 'available',
  windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: 60, ...(resetsAt ? { resetsAt } : {}) }]
})

describe('UsageStore', () => {
  it('skips onRequestOnly providers in pollTrends and watch, but reads them on explicit allowOnRequestOnly', async () => {
    let now = Date.parse('2026-12-20T10:00:00.000Z')
    const readProvider = vi.fn(async (id: string) => okUsage(id))
    const store = new UsageStore({
      slots: () => [{ id: 'antigravity', label: 'Antigravity', onRequestOnly: true }],
      readProvider,
      lastTrendReadAt: async () => now - LIMIT_POLL_EVERY_MS - 1_000,
      clock: () => now
    })

    await store.pollTrends()
    expect(readProvider).not.toHaveBeenCalled()

    expect(store.watch('antigravity')).toBe(true)
    await Promise.resolve()
    expect(readProvider).not.toHaveBeenCalled()

    const reading = await store.ensureFresh('antigravity', { allowOnRequestOnly: true, asPage: true })
    expect(reading?.status).toBe('available')
    expect(readProvider).toHaveBeenCalledTimes(1)

    // Freshness TTL suppresses duplicate reads within the 5-minute window.
    await store.ensureFresh('antigravity', { allowOnRequestOnly: true, asPage: true })
    expect(readProvider).toHaveBeenCalledTimes(1)

    now += USAGE_WATCH_EVERY_MS
    await store.ensureFresh('antigravity', { allowOnRequestOnly: true, asPage: true })
    expect(readProvider).toHaveBeenCalledTimes(2)
    store.stop()
  })

  it('polls an API key only for its spending history, once an hour, and leaves a plan’s polling as it was', async () => {
    let now = Date.parse('2026-12-20T10:00:00.000Z')
    const read: string[] = []
    const store = new UsageStore({
      slots: () => [{ id: 'openrouter', label: 'OpenRouter', authType: 'api_key' }, { id: 'opencode-go', label: 'OpenCode Go', authType: 'api_key' }, { id: 'codex', label: 'Codex' }],
      readProvider: async (id) => { read.push(id); return okUsage(id) },
      lastTrendReadAt: async () => 0,
      tracksSpend: (id) => id === 'openrouter',
      clock: () => now
    })
    const polled = async (minutes: number) => { now += minutes * 60_000; read.length = 0; await store.pollTrends(); return [...read] }
    expect(await polled(0)).toEqual(['openrouter', 'codex'])
    expect(await polled(15)).toEqual(['codex'])
    expect(await polled(45)).toEqual(['openrouter', 'codex'])
    store.stop()
  })

  it('dedupes concurrent reads and fences stale in-flight writes after invalidate', async () => {
    const first = deferred<ProviderUsage>()
    let calls = 0
    const store = new UsageStore({
      slots: () => [{ id: 'codex', label: 'Codex' }],
      readProvider: async () => {
        calls += 1
        return calls === 1 ? first.promise : okUsage('codex')
      }
    })

    const p1 = store.ensureFresh('codex')
    const p2 = store.ensureFresh('codex')
    expect(calls).toBe(1)

    // Account changes while the first read is in flight.
    store.invalidate('codex')
    first.resolve(okUsage('codex'))
    expect(await p1).toBeUndefined()
    expect(await p2).toBeUndefined()
    expect(store.cached('codex')).toBeUndefined()

    // A fresh read after invalidation populates the cache normally.
    const next = await store.ensureFresh('codex')
    expect(next?.status).toBe('available')
    expect(calls).toBe(2)
    store.stop()
  })

  it('triggers one debounced refresh after a watched window crosses resetsAt', async () => {
    let now = Date.parse('2026-12-20T10:00:00.000Z')
    const resetAt = new Date(now + 60_000).toISOString()
    const readProvider = vi.fn(async (id: string) => okUsage(id, resetAt))
    const store = new UsageStore({
      slots: () => [{ id: 'codex', label: 'Codex' }],
      readProvider,
      clock: () => now
    })

    store.watch('codex')
    await store.ensureFresh('codex')
    expect(readProvider).toHaveBeenCalledTimes(1)

    // Before reset + debounce: no refresh.
    now = Date.parse(resetAt) + RESET_REFRESH_DEBOUNCE_MS - 1
    await store.tick()
    expect(readProvider).toHaveBeenCalledTimes(1)

    // Past reset + debounce: refreshes once.
    now = Date.parse(resetAt) + RESET_REFRESH_DEBOUNCE_MS + 1
    await store.tick()
    expect(readProvider).toHaveBeenCalledTimes(2)

    // Same reset timestamp is not refreshed again.
    now += 60_000
    await store.tick()
    expect(readProvider).toHaveBeenCalledTimes(2)
    store.stop()
  })

  it('preserves pending on Claude preview, clears vanished pending accounts, and returns signed-out rows', async () => {
    const store = new UsageStore({
      slots: () => [
        { id: 'claude-subscription', label: 'Claude subscription', previewAccounts: true },
        { id: 'gemini', label: 'Gemini', signedOut: true }
      ],
      readProvider: async () => undefined,
      readClaudePreview: async () => ({
        id: 'claude-subscription', label: 'Claude subscription', status: 'available', windows: [],
        accounts: [{ id: 'a1', label: 'a1@example.com', windows: [], pending: true }]
      }),
      readClaudeAccount: async () => undefined
    })

    // Seed cache so R1 would previously hide `pending: true`.
    store.keep({
      id: 'claude-subscription', label: 'Claude subscription', status: 'available', windows: [],
      accounts: [{ id: 'a1', label: 'a1@example.com', windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: 50 }] }]
    })
    const preview = await store.readClaudePreview()
    expect(preview?.accounts?.[0]?.pending).toBe(true)

    // R2: vanished account clears pending instead of leaving `reading` stuck.
    expect(await store.readClaudeAccount('a1')).toBeUndefined()
    expect(store.cached('claude-subscription')?.accounts?.[0]?.pending).toBeUndefined()
    expect(store.cached('claude-subscription')?.accounts?.[0]?.problem).toBe('Not reachable')

    // R4: signed-out slot stays listed for Reconnect.
    expect(await store.readProvider('gemini')).toMatchObject({ id: 'gemini', signedOut: true, status: 'unavailable' })
    store.stop()
  })
})
