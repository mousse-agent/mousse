import { useState } from 'react'
import { LIMIT_TREND_RANGES } from '../../shared/limitTrends'
import { USAGE_AGENT_LABELS, USAGE_HISTORY_RANGES, type UsageAgentId, type UsageHistoryRange } from '../../shared/usageHistory'
import { normalizeProviderId, ProviderIcon } from '../lib/providerIcons'
import { ALL_COMPUTERS, THIS_COMPUTER } from '../lib/subscriptionUsage'
import type { UsageDevices } from './UsageHistorySection'
import { Select } from './ui/Select'
import type { UsageTab } from './UsageTabs'

const STORE_KEY = 'mousse.usageHistory.view'
export const ALL_PROVIDERS = 'all'

const PROVIDER_NAMES: Partial<Record<string, string>> = {
  claude: 'Claude',
  openai: 'ChatGPT',
  xai: 'Grok',
  google: 'Gemini',
  antigravity: 'Antigravity',
  pi: 'Pi',
  opencode: 'OpenCode'
}

export function usageProviderFamily(id: string): string {
  const family = normalizeProviderId(id.split('#')[0]!)
  if (family === 'claude-code' || family === 'anthropic') return 'claude'
  return family
}

export function usageProviderLabel(id: string, fallback: string): string {
  return Object.hasOwn(PROVIDER_NAMES, id) ? PROVIDER_NAMES[id]! : fallback
}

const HISTORY_PROVIDERS = new Map((Object.keys(USAGE_AGENT_LABELS) as UsageAgentId[]).map((agent) => [usageProviderFamily(agent), agent]))
export function usageHistoryAgent(provider: string): UsageAgentId | null {
  return HISTORY_PROVIDERS.get(provider) ?? null
}

interface Filters {
  range: UsageHistoryRange
  provider: string
  hidden: UsageAgentId[]
}

const DEFAULT_FILTERS: Filters = { range: '30d', provider: ALL_PROVIDERS, hidden: [] }

function readFilters(): Filters {
  try {
    const stored = JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}') as Partial<Filters> & { agent?: string }
    return {
      range: USAGE_HISTORY_RANGES.includes(stored.range as UsageHistoryRange) ? stored.range! : DEFAULT_FILTERS.range,
      provider: typeof stored.provider === 'string' ? stored.provider
        : typeof stored.agent === 'string' && Object.hasOwn(USAGE_AGENT_LABELS, stored.agent) ? usageProviderFamily(stored.agent)
        : ALL_PROVIDERS,
      hidden: Array.isArray(stored.hidden) ? stored.hidden : []
    }
  } catch {
    return DEFAULT_FILTERS
  }
}

export function useUsageFilters() {
  const [filters, setFilters] = useState(readFilters)
  const update = (change: Partial<Filters>) => setFilters((current) => {
    const next = { ...current, ...change }
    try { localStorage.setItem(STORE_KEY, JSON.stringify(next)) } catch { /* private storage off */ }
    return next
  })
  return { filters, update }
}

export function UsageFilters({ providers, filters, computers, computer, tab, onChange, onComputer }: {
  providers: ReadonlyMap<string, string>
  filters: Filters
  computers?: UsageDevices
  computer: string
  tab: UsageTab
  onChange: (change: Partial<Filters>) => void
  onComputer: (computer: string) => void
}) {
  const ranges: readonly UsageHistoryRange[] = tab === 'limits' ? LIMIT_TREND_RANGES : USAGE_HISTORY_RANGES
  const range = tab === 'limits' && filters.range === '90d' ? '30d' : filters.range
  return <div className="usage-filters" role="group" aria-label="Usage filters">
    <Select
      className="usage-filter-provider"
      variant="menu"
      size="small"
      ariaLabel="Provider"
      data-testid="usage-provider-filter"
      disabled={providers.size === 0}
      value={filters.provider}
      onChange={(provider) => onChange({ provider })}
      options={[
        { value: ALL_PROVIDERS, label: 'All providers' },
        ...[...providers].sort((a, b) => a[1].localeCompare(b[1])).map(([value, label]) => ({
          value, textValue: label,
          label: <span className="usage-history-option"><ProviderIcon providerId={value} size={13} />{label}</span>
        }))
      ]}
    />
    {computers && <Select
      className="usage-computer-select"
      variant="menu"
      size="small"
      ariaLabel="Computer"
      data-testid="usage-computer"
      value={computer}
      onChange={onComputer}
      options={[
        { value: ALL_COMPUTERS, label: 'All computers' },
        { value: THIS_COMPUTER, label: `${computers.selfName} · this computer` },
        ...computers.others.map((other) => ({ value: other.id, label: other.name }))
      ]}
    />}
    <Select
      className="usage-filter-range"
      variant="menu"
      size="small"
      align="end"
      ariaLabel="Date range"
      data-testid="usage-range"
      value={range}
      {...(tab === 'limits' && filters.range === '90d' ? { title: 'Limit trends are available for up to 30 days' } : {})}
      onChange={(value) => onChange({ range: value })}
      renderValue={(option) => option?.value}
      options={ranges.map((value) => ({ value, label: value === '24h' ? 'Last 24 hours' : `Last ${value.slice(0, -1)} days` }))}
    />
  </div>
}
