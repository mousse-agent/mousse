// @vitest-environment jsdom
/**
 * The Usage page: History and Limits tabs; the history's tiles, filters, projects and priciest sessions; and history
 * added up across the person's computers, each sending only its totals over the device link.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProviderUsage } from '../../src/shared/providerAuth'
import { USAGE_AGENT_LABELS, type UsageAgentId, type UsageHistoryRequest, type UsageHistoryResponse } from '../../src/shared/usageHistory'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { SubscriptionUsagePage, SubscriptionUsageView } = await import('../../src/renderer/components/SubscriptionUsagePage')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useComputersStore, NO_COMPUTERS } = await import('../../src/renderer/lib/computers')

const providers: ProviderUsage[] = [
  { id: 'claude-subscription', label: 'Claude subscription', status: 'available', proxy: { address: '127.0.0.1:8317', key: 'saved' }, windows: [{ id: 'seven_day', label: 'Weekly limit', remainingPercent: 58 }] },
  { id: 'xai', label: 'Grok (xAI)', authType: 'oauth', status: 'error', windows: [], problem: 'session_expired', message: 'Grok session expired.' }
]

/** A history as a computer would send it: each agent's tokens on the last day of the range, 10% of them output. */
function history(request: UsageHistoryRequest, tokens: Partial<Record<UsageAgentId, number>>): UsageHistoryResponse {
  const days = request.range === '7d' ? 7 : request.range === '90d' ? 90 : 30
  const dayKeys = Array.from({ length: days }, (_, i) => new Date(Date.UTC(2026, 9, 21) + i * 86_400_000).toISOString().slice(0, 10))
  const rows = Object.entries(tokens).filter(([id]) => !request.agent || id === request.agent) as Array<[UsageAgentId, number]>
  const last = (value: number) => dayKeys.map((_, i) => (i === days - 1 ? value : 0))
  const agents = rows.map(([id, total]) => ({
    id, label: USAGE_AGENT_LABELS[id], sessions: 2, unpricedTokens: 0, costUsd: total / 1e6,
    tokens: { input: 0, cacheRead: total * 0.9, cacheWrite: 0, output: total * 0.1 }, series: last(total), costSeries: last(total / 1e6)
  }))
  const sum = rows.reduce((total, [, value]) => total + value, 0)
  return {
    range: request.range, bucket: 'day', buckets: dayKeys.map((key) => Date.parse(`${key}T00:00:00Z`)), dayKeys, agents,
    models: rows.map(([id, total]) => ({ model: `${id}-model`, agent: id, tokens: total, costUsd: total / 1e6, priced: true })),
    days: [{ day: dayKeys[days - 1]!, tokens: sum, costUsd: sum / 1e6, sessions: 2 * rows.length }],
    totals: { input: 0, cacheRead: sum * 0.9, cacheWrite: 0, output: sum * 0.1 },
    costUsd: sum / 1e6, costByKind: { input: 0, cacheRead: sum * 0.4 / 1e6, cacheWrite: 0, output: sum * 0.6 / 1e6 }, costUnsplitUsd: 0,
    costBySpeed: { fast: 0, standard: sum / 1e6, unknown: 0 },
    // Every computer sends its projects and sessions here; only this computer's may be shown.
    projects: rows.length ? [{ name: `${rows[0]![0]}-project`, tokens: sum, costUsd: sum / 1e6, sessions: 2 }] : [],
    topSessions: rows.map(([id, total], n) => ({
      agent: id, session: `ses-${id}`, model: `${id}-model`, project: `${id}-project`, tokens: total, costUsd: total / 1e6,
      firstAt: 1, lastAt: Date.UTC(2026, 10, 18), ...(n === 0 ? { threadId: 'thr_1', title: 'Fix the login page' } : {})
    })),
    agentIds: Object.keys(tokens) as UsageAgentId[], cacheSavingsUsd: 1, sessions: 2 * rows.length,
    sources: [{ agent: 'claude-code', path: '/home/me/.claude/projects', status: 'read', files: 3, readFiles: 0 }], readAt: '2026-11-19T12:00:00Z', scanMs: 40
  }
}

const defaultUsageHistory = async (request: UsageHistoryRequest) => history(request, { 'claude-code': 1_500_000, codex: 500_000 })
const usageHistory = vi.fn(defaultUsageHistory)
const kept = (used: number) => [{ id: 'claude-subscription', label: 'Claude subscription', windows: [
  { id: 'five_hour', label: '5-hour', points: [[Date.now() - 3_600_000, used]], resets: [] },
  { id: 'seven_day', label: 'Weekly', points: [[Date.now() - 3_600_000, used / 2]], resets: [] }
] }]
const limitTrends = vi.fn(async (_range: string, _node?: string) => ({ trends: kept(30) }))
/** `usage.limits` as another computer answers it (`deviceUsageLimits.ts`): its Claude, signed in as one account. */
const laptopLimits = {
  version: 1, now: '2026-12-13T10:00:00.000Z',
  providers: [{
    id: 'claude-subscription', provider: 'claude-subscription', label: 'Claude subscription', state: 'shown', readAt: '2026-12-13T09:54:00.000Z',
    accounts: [{ key: 'a1.laptop', email: 'sam@example.com', plan: 'Max', limits: [{ id: 'seven_day', label: 'Weekly', left: 42 }] }]
  }, { id: 'xai', provider: 'xai', label: 'Grok (xAI)', state: 'signed_out', accounts: [] }]
}
const platformRequest = vi.fn(async (method: string, params: { target?: string } & UsageHistoryRequest): Promise<unknown> => {
  if (method === 'bridge.hub.usageLimits') {
    if (params.target === 'nod_laptop') return laptopLimits
    // An older Mousse there refuses the routed read it doesn't know, as the real stack does.
    if (params.target === 'nod_old') throw Object.assign(new Error('refused'), { code: 'computer_forbidden' })
    if (params.target === 'nod_shy') throw Object.assign(new Error('offline'), { code: 'computer_offline' })
    return { nope: true }
  }
  if (method !== 'bridge.hub.usageHistory') throw Object.assign(new Error('no'), { code: 'method_not_found' })
  if (params.target === 'nod_laptop') return history(params, { 'claude-code': 1_000_000, grok: 200_000 })
  if (params.target === 'nod_old') throw Object.assign(new Error('unknown'), { code: 'method_not_found' })
  return { range: params.range }
})
let root: Root | undefined
let host: HTMLElement | undefined

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  usageHistory.mockReset()
  usageHistory.mockImplementation(defaultUsageHistory)
  limitTrends.mockReset().mockImplementation(async () => ({ trends: kept(30) }))
  platformRequest.mockClear()
  useAppStore.setState({ profileId: 'prf_work' })
  useComputersStore.setState(NO_COMPUTERS)
  ;(window as unknown as { mousse: unknown }).mousse = {
    providers: {
      usageSlots: async () => ({ slots: providers.map((provider) => ({ id: provider.id, label: provider.label, instanceId: provider.id, ...(provider.authType ? { authType: provider.authType } : {}) })) }),
      getUsageFor: async ({ providerId, preview }: { providerId: string; preview?: boolean }) => (preview ? {} : { provider: providers.find((provider) => provider.id === providerId) }),
      usageHistory,
      limitTrends,
      onSnapshots: () => () => {},
      openLoginUrl: vi.fn()
    },
    platformRequest: { request: platformRequest }
  }
})
afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = undefined
})

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)) })
async function render() {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => { root!.render(createElement(SubscriptionUsagePage, { onClose: () => {} })) })
  await settle()
}
const q = (selector: string) => document.querySelector<HTMLElement>(selector)
const total = () => q('[data-testid="usage-history-total"]')?.textContent

describe('history across computers', () => {
  const computers = (...entries: Array<[string, string]>) => useComputersStore.setState({
    loaded: true, routed: true, devices: [],
    byNode: Object.fromEntries(entries.map(([node, name]) => [node, { node, name, online: true } as never]))
  })

  it('All devices adds each computer\'s own totals, and names a computer that could not send them', async () => {
    computers(['nod_laptop', 'Laptop'], ['nod_old', 'Old desktop'], ['nod_bad', 'Odd box'])
    await render()
    expect(platformRequest).toHaveBeenCalledWith('bridge.hub.usageHistory', expect.objectContaining({ target: 'nod_laptop', range: '30d' }))
    expect(total()).toBe('3.2M')
    expect(q('[data-testid="usage-agent-tile"][data-agent="grok"]')).not.toBeNull()
    const sources = q('[data-testid="usage-history-sources"]')!.textContent!
    expect(sources).toContain('2 computers')
    expect(sources).toContain('Old desktop: older version or no permission')
    expect(sources).toContain('Odd box: sent an unreadable reply')
    // Project names stay on each computer: across them the lists are this computer's, and say so.
    const projects = q('[data-testid="usage-history-projects"]')!.textContent!
    expect(projects).toContain('This device only')
    expect(projects).not.toContain('grok')
    expect(q('[data-testid="usage-history-sessions"]')!.textContent).not.toContain('Grok session')
  })
})

describe('Limits tab behavior', () => {
  const computers = (...entries: Array<[string, string]>) => useComputersStore.setState({
    loaded: true, routed: true, devices: [],
    byNode: Object.fromEntries(entries.map(([node, name]) => [node, { node, name, online: true } as never]))
  })

  it('re-polls a remote target reading its limits with 3s → 6s → 12s backoff (cap 3) and clears timers on unmount', async () => {
    vi.useFakeTimers()
    try {
      localStorage.setItem('mousse.usage.tab', 'limits')
      computers(['nod_laptop', 'Laptop'])
      let calls = 0
      platformRequest.mockImplementation(async (method: string) => {
        if (method === 'bridge.hub.usageLimits') {
          calls += 1
          return { version: 1, now: '2026-12-13T10:00:00.000Z', providers: [{ id: 'codex', label: 'Codex', state: 'reading', accounts: [] }] }
        }
        throw Object.assign(new Error('no'), { code: 'method_not_found' })
      })
      const flushAsync = async () => {
        for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve() })
      }
      host = document.createElement('div')
      document.body.append(host)
      root = createRoot(host)
      await act(async () => { root!.render(createElement(SubscriptionUsagePage, { onClose: () => {} })) })
      await flushAsync()
      expect(calls).toBe(1)

      await act(async () => { await vi.advanceTimersByTimeAsync(2_999) })
      expect(calls).toBe(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      await flushAsync()
      expect(calls).toBe(2)

      await act(async () => { await vi.advanceTimersByTimeAsync(5_999) })
      expect(calls).toBe(2)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      await flushAsync()
      expect(calls).toBe(3)

      await act(async () => { await vi.advanceTimersByTimeAsync(11_999) })
      expect(calls).toBe(3)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      await flushAsync()
      expect(calls).toBe(4)

      // Capped at 3 retries per cycle (1 initial + 3 retries = 4 total).
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      await flushAsync()
      expect(calls).toBe(4)

      // Resets retry budget when a subsequent cycle clears the reading state.
      platformRequest.mockImplementation(async (method: string) => {
        if (method === 'bridge.hub.usageLimits') {
          calls += 1
          return laptopLimits
        }
        throw Object.assign(new Error('no'), { code: 'method_not_found' })
      })
      await act(async () => { await vi.advanceTimersByTimeAsync(240_000) })
      await flushAsync()
      expect(calls).toBe(5)
    } finally {
      vi.useRealTimers()
    }
  })

  it('omits local model servers, shows expired resets as unknown, renders staleReason, and collapses Limit trends at 3+ cards', () => {
    const now = Date.parse('2026-12-13T12:00:00Z')
    const list: ProviderUsage[] = [
      { id: 'ollama', label: 'Ollama', status: 'unavailable', problem: 'local', windows: [] },
      {
        id: 'codex', label: 'Codex', status: 'available', staleReason: 'other_account',
        readAt: '2026-12-13T11:30:00Z',
        windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: 40, resetsAt: '2026-12-13T11:50:00Z' }]
      },
      { id: 'claude-subscription', label: 'Claude', status: 'available', proxy: { address: '127.0.0.1:8317', key: 'saved' }, windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: 80 }] },
      { id: 'gemini', label: 'Gemini', status: 'available', windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: 60 }] }
    ]
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    act(() => {
      root!.render(createElement(SubscriptionUsageView, {
        usage: { providers: list, fetchedAt: '2026-12-13T12:00:00Z' },
        loading: false,
        failed: false,
        now,
        onRefresh: () => {},
        onManage: () => {},
        history: createElement('div', null, 'History'),
        limitTrends: createElement('div', { 'data-testid': 'trends-body' }, 'Trends'),
        tab: 'limits'
      }))
    })
    expect(host.textContent).not.toContain('Ollama')
    expect(q('[data-testid="usage-section-usage-attention"]')).toBeNull()

    const expired = q('[data-testid="usage-window"]')!
    expect(expired.getAttribute('data-remaining')).toBe('unknown')
    expect(expired.textContent).toContain('Unknown · reset passed')
    expect(expired.textContent).not.toContain('100%')

    expect(q('[data-testid="usage-stale-reason"]')?.textContent).toBe('Codex CLI is signed in to another account')

    const trendsSection = q('[data-testid="usage-section-usage-trends"]')!
    expect(trendsSection.getAttribute('data-open')).toBe('false')
    expect(q('[data-testid="trends-body"]')).toBeNull()

    // Explicit toggle opens and persists the choice.
    act(() => trendsSection.querySelector<HTMLButtonElement>('button')!.click())
    expect(trendsSection.getAttribute('data-open')).toBe('true')
    expect(q('[data-testid="trends-body"]')).not.toBeNull()
    expect(localStorage.getItem('mousse.usage.section.trends')).toBe('open')
  })
})

describe('API keys in Limits', () => {
  const today = Date.now()
  /** An uncapped key, first read three days ago: $6 since then by every app, $2 of it Mousse's. */
  const openRouter: ProviderUsage = {
    id: 'openrouter', label: 'OpenRouter', status: 'available', authType: 'api_key', windows: [], credit: { balanceUsd: 28.4 },
    apiUsage: {
      unit: 'USD', readings: [{ label: 'Account balance', left: 28.4 }], counter: { scope: 'Key', used: 46 },
      tracking: { start: today - 3 * 86_400_000, used: 6, samples: [3, 2, 1, 0].map((ago) => ({ at: today - ago * 86_400_000, used: (3 - ago) * 2 })) },
      mousse: { start: today - 3 * 86_400_000, days: [{ at: today, used: 2 }], since: 2 }
    }
  }
  const unread: ProviderUsage = { id: 'groq', label: 'Groq', status: 'unavailable', authType: 'api_key', windows: [], message: 'Usage information is not available for this provider.' }
  const plan = providers[0]!
  const serve = (...list: ProviderUsage[]) => Object.assign((window as unknown as { mousse: { providers: object } }).mousse.providers, {
    usageSlots: async () => ({ slots: list.map(({ id, label, authType }) => ({ id, label, instanceId: id, ...(authType ? { authType } : {}) })) }),
    getUsageFor: async ({ providerId, preview }: { providerId: string; preview?: boolean }) => (preview ? {} : { provider: list.find(({ id }) => id === providerId) })
  })
  const cards = () => [...document.querySelectorAll<HTMLElement>('.usage-provider')]
  const card = (name: string) => cards().find((entry) => entry.querySelector('h3')!.textContent === name)!
  const press = (inside: Element, name: string) => act(() => [...inside.querySelectorAll('button')].find((button) => (button.getAttribute('aria-label') ?? button.textContent) === name)!.click())
  const openLimits = async () => { sessionStorage.setItem('mousse.usage.tab', 'limits'); localStorage.setItem('mousse.usage.tab', 'limits'); await render(); press(document.body, 'Limits'); await settle() }

  it('each has a card under its own name beside the plans; only a failing one is a row, in Needs attention', async () => {
    serve(openRouter, unread, plan, providers[1]!)
    await openLimits()
    expect(cards().map((entry) => entry.querySelector('h3')!.textContent)).toEqual(['Claude subscription', 'OpenRouter', 'Groq'].map((name) => name === 'Claude subscription' ? expect.stringContaining(name) : name))
    expect([...document.querySelectorAll('[data-testid^="usage-section-"]')].map((section) => section.getAttribute('data-testid'))).toEqual(['usage-section-usage-trends', 'usage-section-usage-attention'])
    // No cap is made up for a key without one: its amounts have no bar.
    expect(card('OpenRouter').querySelector('.usage-bar')).toBeNull()
    // An API key's card can be hidden from the page; a plan's cannot, as before.
    expect(cards().map((entry) => !!entry.querySelector('[data-testid="usage-row-menu"]'))).toEqual([false, true, true])
    press(card('Groq'), 'Groq options')
    press(document.body, 'Hide from Usage')
    expect(card('Groq')).toBeUndefined()
    press(document.body, 'Show')
    expect(card('Groq').classList.contains('is-hidden')).toBe(true)
  })

  function enterLimit(value: string) {
    const input = q('[data-testid="usage-virtual-limit-form"] input') as HTMLInputElement
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  it('shows Gateway chat once on the Vercel card and shared chart, separate from the team total', async () => {
    const { ProviderAuthService } = await import('../../src/mms/providers/ProviderAuthService')
    const { createProviderAccess } = await import('../../src/mms/providers/providerAccess')
    const { LineEditStatsStore } = await import('../../src/mms/stats/LineEditStatsStore')
    const { usageStore, usageSlotList } = await import('../../src/mms/usage/UsageStore')
    const home = mkdtempSync(join(tmpdir(), 'gateway-limits-'))
    const auth = new ProviderAuthService(join(home, 'auth.json'), { environmentKeys: false })
    const stats = new LineEditStatsStore(home)
    const profile = { providerAccess: createProviderAccess(auth, { isRemoved: () => false }), claudeSubscription: { configured: () => false } }
    const store = usageStore(profile)
    const id = 'vercel-ai-gateway'
    const name = 'Vercel AI Gateway'
    const modelId = 'example/chat'
    let team = 100
    // Hand-authored Gateway config, SDK stream and account readings. No network fallback.
    vi.stubGlobal('fetch', async (url: string) => {
      switch (String(url)) {
        case 'https://ai-gateway.vercel.sh/v1/credits':
          return Response.json({ balance: '20', total_used: team })
        case 'https://ai-gateway.vercel.sh/v1/ai/config':
          return Response.json({ models: [{
            id: modelId, name: 'Example', modelType: 'language',
            specification: { specificationVersion: 'v2', provider: 'example', modelId: 'chat' },
            pricing: { input: '0.000002', input_cache_read: '0.000001', output: '0.00001' }
          }] })
        case 'https://ai-gateway.vercel.sh/v1/ai/language-model': {
          const parts = [
            { type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'Done' }, { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: 'stop', providerMetadata: { gateway: { gatewayCost: '0.08' } },
              usage: { inputTokens: 15000, cachedInputTokens: 5000, outputTokens: 1500, totalTokens: 16500 } }
          ]
          return new Response(parts.map(part => 'data: ' + JSON.stringify(part) + '\n\n').join(''), { headers: { 'content-type': 'text/event-stream' } })
        }
        default: throw new Error('Unexpected API request')
      }
    })
    try {
      await auth.setApiKey(id, 'fixture-gateway')
      await auth.setSpeechKey('speech-vercel', 'fixture-gateway')
      auth.chatTokens = provider => stats.providerDays(provider)
      Object.assign(window.mousse.providers, {
        usageSlots: async () => ({ slots: usageSlotList(profile as never) }),
        getUsageFor: async ({ providerId }: { providerId: string }) => ({ provider: await store.readProvider(providerId) })
      })
      await auth.models.refresh({ providers: [id] })
      await store.readProvider(id)
      const model = auth.models.getModel(id, modelId)!
      const reply = await auth.models.streamSimple(model, { messages: [{ role: 'user', content: 'Hi', timestamp: 1 }] }).result()
      expect(reply.stopReason).toBe('stop')
      // Historical daily totals can include the effort suffix in the stored model ID.
      stats.recordUsage({ timestamp: new Date().toISOString(), provider: reply.provider, model: reply.model + ':low', ...reply.usage })
      team += 3
      await store.readProvider(id)
      limitTrends.mockImplementation(async () => ({ trends: [] }))
      await openLimits()
      expect(cards().map(entry => entry.querySelector('h3')!.textContent)).toEqual([name])
      const rows = [...card(name).querySelectorAll('[data-testid="usage-amount"]')].map(row => row.textContent)
      // $0.02 uncached + $0.005 cached + $0.015 output. Never add the billed cost a second time.
      expect(rows).toEqual([expect.stringContaining('$20.00'), expect.stringMatching(/Used by all apps.*\$3\.00/), expect.stringMatching(/Used by Mousse.*\$0\.04/)])
      const plots = [...document.querySelectorAll<HTMLElement>('.usage-history-plot')].filter(plot => !plot.closest('[hidden]'))
      expect(plots).toHaveLength(1)
      const plot = plots[0]!
      plot.getBoundingClientRect = () => new DOMRect(0, 0, 300, 100)
      act(() => { plot.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 299 })) })
      expect([...plot.querySelectorAll('.usage-history-tip-row')].map(row => row.textContent))
        .toEqual([expect.stringMatching(/All apps.*\$3\.00/), expect.stringMatching(/Mousse.*\$0\.04/)])
      press(card(name), 'Usage settings')
      press(document.body, 'Set')
      enterLimit('5')
      press(document.body, 'Save')
      expect(card(name).querySelector('.usage-level-text')!.textContent).toContain('$2.00')
    } finally {
      store.stop()
      vi.unstubAllGlobals()
      auth.stop()
      stats.close()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('a virtual limit counts what was used since the first reading, and stays with its profile', async () => {
    serve(openRouter)
    await openLimits()
    const bar = () => card('OpenRouter').querySelector('[role="meter"], [role="progressbar"], .usage-bar')
    press(card('OpenRouter'), 'Usage settings')
    press(document.body, 'Set')
    enterLimit('0')
    expect(document.querySelector<HTMLButtonElement>('[data-testid="usage-virtual-limit-form"] button')!.disabled).toBe(true)
    enterLimit('8')
    press(document.body, 'Save')
    // $6 of $8 used.
    expect(card('OpenRouter').querySelector('.usage-level-text')!.textContent).toContain('$2.00')
    act(() => root!.unmount())
    host!.remove()
    await openLimits()
    expect(bar()).not.toBeNull()
    act(() => useAppStore.setState({ profileId: 'prf_other' }))
    expect(bar()).toBeNull()
  })

  it('the one chart shows a key’s use per day when it is picked, and the plans’ limits otherwise', async () => {
    serve(openRouter, plan)
    await openLimits()
    const charts = () => [...document.querySelectorAll('.usage-history-plot')].filter((plot) => !plot.closest('[hidden]')).length
    expect([charts(), !!q('[data-testid="usage-limit-trends"]'), !!q('[data-testid="usage-api-trends"]')]).toEqual([1, true, false])
    act(() => root!.unmount())
    host!.remove()
    localStorage.setItem('mousse.usageHistory.view', JSON.stringify({ range: '30d', provider: 'openrouter', hidden: [] }))
    await openLimits()
    expect([charts(), !!q('[data-testid="usage-limit-trends"]'), !!q('[data-testid="usage-api-trends"]')]).toEqual([1, false, true])
    // With API keys only there is no plan to chart: every key counted in dollars is, and credits stay off that scale.
    act(() => root!.unmount())
    host!.remove()
    localStorage.removeItem('mousse.usageHistory.view')
    limitTrends.mockImplementation(async () => ({ trends: [] }))
    serve(openRouter, { ...openRouter, id: 'vercel-ai-gateway', label: 'Vercel AI Gateway' }, { ...openRouter, id: 'speech-elevenlabs', label: 'ElevenLabs', apiUsage: { ...openRouter.apiUsage!, unit: 'credits' } })
    await openLimits()
    const legend = q('[data-testid="usage-api-trends"] .usage-limit-trends-legend')!.textContent!
    expect(['OpenRouter', 'Vercel AI Gateway', 'ElevenLabs'].map((name) => legend.includes(name))).toEqual([true, true, false])
  })
})
