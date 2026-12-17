// @vitest-environment jsdom
/**
 * The Usage page: History and Limits tabs; the history's tiles, filters, projects and priciest sessions; and history
 * added up across the person's computers, each sending only its totals over the device link.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProviderUsage } from '../../src/shared/providerAuth'
import { USAGE_AGENT_LABELS, type UsageAgentId, type UsageHistoryRequest, type UsageHistoryResponse } from '../../src/shared/usageHistory'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { REMOTE_READING_RECHECK_MS, SubscriptionUsagePage, USAGE_REFRESH_MS } = await import('../../src/renderer/components/SubscriptionUsagePage')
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
const tab = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((button) => button.textContent === name)!
const visible = (element: HTMLElement | null) => !!element && !element.closest('[hidden]')
const total = () => q('[data-testid="usage-history-total"]')?.textContent
const click = async (element: HTMLElement) => { await act(async () => element.click()); await settle() }
const pick = async (testId: string, option: string) => {
  await click(q(`[data-testid="${testId}"]`)!)
  await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find((element) => element.textContent?.includes(option))!)
}

describe('the Usage page tabs', () => {
  it('opens on History with tokens and cost together; Limits shows the plans instead; the choice is kept', async () => {
    await render()
    expect(q('h1')).toBeNull()
    expect(q('[aria-label="Back"]')).toBeNull()
    expect([...document.querySelectorAll('[role="tab"]')].map((element) => element.textContent)).toEqual(['History', 'Limits'])
    expect(tab('History').getAttribute('aria-selected')).toBe('true')
    expect(total()).toBe('2M')
    expect(q('[data-testid="usage-history-cost"]')!.textContent).toBe('$2.00')
    expect(visible(q('[data-testid="usage-window"]'))).toBe(false)

    await click(tab('Limits'))
    expect(usageHistory).toHaveBeenCalledTimes(1)
    expect(visible(q('[data-testid="usage-history"]'))).toBe(false)
    expect(visible(q('[data-testid="usage-window"]'))).toBe(true)

    act(() => root!.unmount())
    await render()
    expect(tab('Limits').getAttribute('aria-selected')).toBe('true')
  })

  it('Limits shows the trends kept on this computer, read again for another range; an empty state without readings', async () => {
    await render()
    expect(limitTrends).not.toHaveBeenCalled()
    await click(tab('Limits'))
    expect(limitTrends).toHaveBeenLastCalledWith('30d')
    const trends = q('[data-testid="usage-limit-trends"]')!
    expect(visible(trends)).toBe(true)
    expect(trends.textContent).toContain('5-hour')
    expect(trends.textContent).toContain('Weekly')
    await pick('usage-range', 'Last 24 hours')
    expect(limitTrends).toHaveBeenLastCalledWith('24h')

    act(() => root!.unmount())
    limitTrends.mockResolvedValue({ trends: [] })
    await render()
    expect(limitTrends).toHaveBeenCalled()
    expect(q('[data-testid="usage-limit-trends-empty"]')?.textContent).toBe('No limit readings yet')
    expect(visible(q('[data-testid="usage-window"]'))).toBe(true)
  })

  it('keeps the provider and range across tabs and shows sign-ins together under Claude', async () => {
    const claude = providers[0]!
    const accounts = ['work', 'personal'].map((id) => ({ id, label: id, windows: claude.windows }))
    vi.spyOn(window.mousse.providers, 'getUsageFor').mockImplementation(async ({ providerId, preview }) =>
      preview ? {} : { provider: providerId === claude.id ? { ...claude, accounts } : providers[1]! })
    limitTrends.mockResolvedValue({ trends: [
      ...accounts.map((account) => ({ ...kept(45)[0]!, id: `${claude.id}#${account.id}`, label: `Claude · ${account.label}` })),
      { ...kept(20)[0]!, id: 'codex', label: 'Codex' }
    ] })
    await render()
    await pick('usage-provider-filter', 'Claude')
    await pick('usage-range', 'Last 7 days')
    expect(usageHistory).toHaveBeenLastCalledWith(expect.objectContaining({ agent: 'claude-code', range: '7d' }))

    const toolbar = q('[aria-label="Usage filters"]')
    await click(tab('Limits'))
    expect(q('[aria-label="Usage filters"]')).toBe(toolbar)
    expect(limitTrends).toHaveBeenLastCalledWith('7d')
    expect(q('[data-testid="usage-provider-filter"]')?.textContent).toContain('Claude')
    expect(q('[data-testid="usage-limit-trends"]')?.textContent).toContain('Average left across reported accounts')
    expect(q('#usage-attention')).toBeNull()
    const details = q('details')!
    expect(details.hasAttribute('open')).toBe(false)
    await click(details.querySelector('summary')!)
    expect(details.hasAttribute('open')).toBe(true)

    await click(q('[data-testid="usage-provider-filter"]')!)
    expect([...document.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual(['All providers', 'ChatGPT', 'Claude', 'Grok'])
    await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent === 'ChatGPT')!)
    expect(q('[data-testid="usage-limit-trends"]')?.textContent).not.toContain('Average left across reported accounts')
    await click(tab('History'))
    expect(usageHistory).toHaveBeenLastCalledWith(expect.objectContaining({ agent: 'codex', range: '7d' }))
  })

  it('uses 30 days for Limits when History is on 90 days and restores 90 days on return', async () => {
    await render()
    await pick('usage-range', 'Last 90 days')
    await click(tab('Limits'))
    expect(limitTrends).toHaveBeenLastCalledWith('30d')
    expect(q('[data-testid="usage-range"]')?.textContent).toContain('30d')
    await click(tab('History'))
    expect(q('[data-testid="usage-range"]')?.textContent).toContain('90d')
  })

  it('the needs-attention chip opens Limits at its section', async () => {
    const scrolled: Element[] = []
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this) }
    await render()
    await click(q('[data-testid="usage-attention-chip"]')!)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    expect(tab('Limits').getAttribute('aria-selected')).toBe('true')
    expect(visible(q('#usage-attention'))).toBe(true)
    expect(scrolled.map((element) => element.id)).toEqual(['usage-attention'])
  })
})

describe('the history', () => {
  it('a tile takes its agent out of the chart and back', async () => {
    await render()
    const codex = () => q('[data-testid="usage-agent-tile"][data-agent="codex"]')!
    await click(codex())
    expect(codex().getAttribute('aria-pressed')).toBe('false')
    expect(q('.usage-history-readout')!.textContent).toContain('1 of 2 agents')
    await click(codex())
    expect(q('.usage-history-readout')!.textContent).toContain('All agents')
  })

  it('the provider filter reads that provider only, and still offers the others', async () => {
    await render()
    await pick('usage-provider-filter', 'ChatGPT')
    expect(usageHistory).toHaveBeenLastCalledWith(expect.objectContaining({ agent: 'codex' }))
    expect(total()).toBe('500K')
    await click(q('[data-testid="usage-provider-filter"]')!)
    expect([...document.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual(['All providers', 'ChatGPT', 'Claude', 'Grok'])
  })

  it('lists this computer\'s projects and priciest sessions, a session opening the thread that ran it', async () => {
    await render()
    expect(q('[data-testid="usage-history-projects"]')!.textContent).toContain('claude-code-project')
    const sessions = q('[data-testid="usage-history-sessions"]')!
    expect(q('[data-testid="usage-session-link"]')!.textContent).toBe('Fix the login page')
    // A session no Mousse thread ran is named by its agent, with nothing to open.
    expect(sessions.textContent).toContain('Codex session')
    expect(sessions.querySelectorAll('[data-testid="usage-session-link"]')).toHaveLength(1)
  })

  it('shows Antigravity in the tiles, provider filter, breakdown and priciest sessions', async () => {
    usageHistory.mockImplementation(async (request: UsageHistoryRequest) => {
      const base = history(request, { 'claude-code': 1_500_000, antigravity: 600_000 })
      return {
        ...base,
        models: base.models.map((row) => (row.agent === 'antigravity' ? { ...row, model: 'gemini-4-neon-high', priced: false, costUsd: 0 } : row))
      }
    })
    await render()
    const tile = q('[data-testid="usage-agent-tile"][data-agent="antigravity"]')!
    expect(tile).not.toBeNull()
    expect(tile.textContent).toContain('Antigravity')
    expect(q('[data-testid="usage-history-table"]')!.textContent).toContain('no price')
    expect(q('[data-testid="usage-history-sessions"]')!.textContent).toContain('Antigravity session')

    await pick('usage-provider-filter', 'Antigravity')
    expect(usageHistory).toHaveBeenLastCalledWith(expect.objectContaining({ agent: 'antigravity' }))
    expect(total()).toBe('600K')
  })

  it('shows no computer filter on a computer with no others', async () => {
    await render()
    expect(q('[data-testid="usage-computer"]')).toBeNull()
    expect(platformRequest).not.toHaveBeenCalledWith('bridge.hub.usageHistory', expect.anything())
  })
})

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

  it('one computer picked: only its history, read over the device link', async () => {
    computers(['nod_laptop', 'Laptop'])
    await render()
    usageHistory.mockClear()
    await pick('usage-computer', 'Laptop')
    expect(usageHistory).not.toHaveBeenCalled()
    expect(total()).toBe('1.2M')
    expect(q('[data-testid="usage-history-projects"]')!.textContent).toContain('Project names stay on each device')
    expect(q('[data-testid="usage-history-sessions"]')).toBeNull()
    limitTrends.mockClear()
    limitTrends.mockImplementation(async (range: string, node?: string) => (node === 'nod_laptop' ? { trends: kept(80) } : { trends: kept(30) }))
    await click(tab('Limits'))
    expect(q('[data-testid="usage-computer"]')?.textContent).toContain('Laptop')
    // That computer's own trends, read from it; not this computer's.
    expect(limitTrends).toHaveBeenCalledWith('30d', 'nod_laptop')
    expect(limitTrends).not.toHaveBeenCalledWith('30d')
    expect(q('[data-testid="usage-limit-trends-empty"]')).toBeNull()
    expect(q('[data-testid="usage-limit-trends"]')?.textContent).not.toContain('only')
  })

  it("one computer picked on Limits: leaves out a provider-wide trend whose accounts that computer charts, by its own sign-ins", async () => {
    computers(['nod_laptop', 'Laptop'])
    limitTrends.mockImplementation(async (_range: string, node?: string) => (node === 'nod_laptop'
      ? { trends: [kept(50)[0]!, { ...kept(30)[0]!, id: 'claude-subscription#work', label: 'Claude subscription · work' }], accounts: ['claude-subscription'] }
      : { trends: kept(30) }) as never)
    await render()
    await click(tab('Limits'))
    await pick('usage-computer', 'Laptop')
    // One series left, the account's: drawn on its own, not averaged with the provider-wide one.
    const chart = q('[data-testid="usage-limit-trends"]')!.textContent!
    expect(chart).not.toContain('Average left across')
    expect(chart).toContain('Even pace')
  })

  it("one computer picked on Limits: reads that computer's trends again every five minutes while Limits shows", async () => {
    computers(['nod_laptop', 'Laptop'])
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      await render()
      await click(tab('Limits'))
      await pick('usage-computer', 'Laptop')
      const reads = () => limitTrends.mock.calls.filter(([, node]) => node === 'nod_laptop').length
      const before = reads()
      expect(before).toBeGreaterThan(0)
      await act(async () => { vi.advanceTimersByTime(USAGE_REFRESH_MS) })
      await settle()
      expect(reads()).toBe(before + 1)
      await click(tab('History'))
      await act(async () => { vi.advanceTimersByTime(USAGE_REFRESH_MS) })
      await settle()
      expect(reads()).toBe(before + 1)
    } finally {
      vi.useRealTimers()
    }
  })
  it("one computer picked on Limits: shows that computer's current limits, read from it, with no controls for this computer", async () => {
    computers(['nod_laptop', 'Laptop'])
    await render()
    expect(platformRequest).not.toHaveBeenCalledWith('bridge.hub.usageLimits', expect.anything())
    await click(tab('Limits'))
    await pick('usage-computer', 'Laptop')
    expect(platformRequest).toHaveBeenCalledWith('bridge.hub.usageLimits', { target: 'nod_laptop' })
    const panel = q('#usage-limits-panel')!.textContent!
    expect(panel).toContain('42%')
    expect(panel).toContain('sam@example.com')
    expect(q('[data-testid="usage-empty"]')).toBeNull()
    // Its signed-out Grok is listed, but Reconnect would open this computer's settings: none is offered.
    expect(q('[data-testid="usage-attention-chip"]')).not.toBeNull()
    expect(q('[data-testid="usage-reconnect"]')).toBeNull()
  })

  it("one computer picked on Limits: asks that computer again shortly while it is reading a provider, a few times at most", async () => {
    computers(['nod_laptop', 'Laptop'])
    // Antigravity there is read only when asked: the first answers say it is being read.
    let state = 'reading'
    const antigravity = () => ({
      id: 'antigravity', provider: 'antigravity', label: 'Antigravity', state,
      accounts: state === 'shown' ? [{ limits: [{ id: 'gemini-models:7d', label: 'Gemini weekly', left: 96 }] }] : []
    })
    const original = platformRequest.getMockImplementation()!
    platformRequest.mockImplementation(async (method, params) =>
      method === 'bridge.hub.usageLimits' && params.target === 'nod_laptop' ? { ...laptopLimits, providers: [antigravity()] } : original(method, params))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true })
    try {
      await render()
      await click(tab('Limits'))
      await pick('usage-computer', 'Laptop')
      const asks = () => platformRequest.mock.calls.filter(([method, params]) => method === 'bridge.hub.usageLimits' && params.target === 'nod_laptop').length
      const later = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }); await settle() }
      const panel = () => q('#usage-limits-panel')!.textContent!
      const before = asks()
      expect(panel()).toContain('Reading its limits')
      await later(REMOTE_READING_RECHECK_MS)
      expect(asks()).toBe(before + 1)
      // The read there landed: the next quick ask shows it, and the quick asks stop.
      state = 'shown'
      await later(REMOTE_READING_RECHECK_MS)
      expect(asks()).toBe(before + 2)
      expect(panel()).toContain('96%')
      expect(panel()).not.toContain('Reading its limits')
      await later(3 * REMOTE_READING_RECHECK_MS)
      expect(asks()).toBe(before + 2)
      // A computer that keeps saying reading (an older Mousse there) is asked again six times, then at the usual refresh.
      state = 'reading'
      await pick('usage-computer', 'this computer')
      await pick('usage-computer', 'Laptop')
      expect(asks()).toBe(before + 3)
      for (let i = 0; i < 9; i++) await later(REMOTE_READING_RECHECK_MS)
      expect(asks()).toBe(before + 9)
    } finally {
      vi.useRealTimers()
      platformRequest.mockImplementation(original)
    }
  })

  it("one computer picked on Limits: says why that computer's limits can't be shown, and what to do", async () => {
    computers(['nod_old', 'Old desktop'], ['nod_shy', 'Shy box'], ['nod_odd', 'Odd box'])
    await render()
    await click(tab('Limits'))
    const empty = () => q('[data-testid="usage-empty"]')?.textContent
    await pick('usage-computer', 'Old desktop')
    expect(empty()).toBe('Update Mousse on Old desktop to see its limits here. If it’s up to date, allow this computer in Settings → Devices on Old desktop.')
    await pick('usage-computer', 'Shy box')
    expect(empty()).toBe('Shy box didn’t answer. Check that it’s on and Mousse is open.')
    await pick('usage-computer', 'Odd box')
    expect(empty()).toBe('Odd box sent a reply this Mousse can’t read. Update Mousse on both computers.')
  })

  it('All computers on Limits: adds the other computers\' limits to this one\'s and names one that could not send them', async () => {
    computers(['nod_laptop', 'Laptop'], ['nod_old', 'Old desktop'])
    await render()
    await click(tab('Limits'))
    expect(q('#usage-limits-panel')!.textContent).toContain('42%')
    expect([...document.querySelectorAll('[data-testid="usage-remote-note"]')].map((note) => note.textContent)).toEqual(['Update Mousse on Old desktop to see its limits here. If it’s up to date, allow this computer in Settings → Devices on Old desktop.'])
  })

  it("one computer picked on Limits: says to update Mousse there when its Mousse has no limit trends to send, or why it can't read them", async () => {
    computers(['nod_old', 'Old desktop'], ['nod_shy', 'Shy box'], ['nod_odd', 'Odd box'])
    limitTrends.mockImplementation(async (_range: string, node?: string) => {
      if (node === 'nod_old') throw { code: 'computer_outdated', message: 'Update Mousse on Old desktop to do this.' }
      if (node === 'nod_shy') throw { code: 'computer_forbidden', message: 'Shy box refused this device.' }
      if (node === 'nod_odd') return { trends: [{ id: 'x', label: 'X', windows: [{ id: 'monthly', label: 'M', points: [], resets: [] }] }] } as never
      return { trends: kept(30) }
    })
    await render()
    await click(tab('Limits'))
    const empty = () => q('[data-testid="usage-limit-trends-empty"]')?.textContent
    await pick('usage-computer', 'Old desktop')
    expect(empty()).toBe('Update Mousse on Old desktop to see its limit trends here.')
    await pick('usage-computer', 'Shy box')
    expect(empty()).toBe('Couldn’t read limit trends. Shy box: older version or no permission.')
    await pick('usage-computer', 'Odd box')
    expect(empty()).toBe('Couldn’t read limit trends. Odd box: sent an unreadable reply.')
  })
})
