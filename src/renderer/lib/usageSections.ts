import type { ProviderUsage } from '../../shared/providerAuth'

/** The reader's own note for a provider it has no usage reader for. */
const UNSUPPORTED = 'Usage information is not available for this provider.'

/** Nothing to show and nothing to fix: the page has no usage reader for the provider, or its account has no plan. */
export function usageMissing(provider: Pick<ProviderUsage, 'status' | 'windows' | 'message' | 'credit' | 'problem'>): boolean {
  return provider.problem === 'no_subscription' ||
    (provider.status === 'unavailable' && provider.windows.length === 0 && !provider.credit && provider.message === UNSUPPORTED)
}

/** Local model servers have no subscription quota and are omitted from the Limits page. */
export function usageOmitted(provider: Pick<ProviderUsage, 'problem'>): boolean {
  return provider.problem === 'local'
}

/**
 * A provider that is signed out or fails to answer: a dimmed row in Needs attention instead of its card. While its
 * usage is on the way (`loading`) only what the list already says of it counts.
 */
export function needsAttention(provider: ProviderUsage, loading: boolean): boolean {
  // No subscription is a fact about the account, not something to fix.
  return !!provider.signedOut || (!loading && provider.status === 'error' && provider.problem !== 'no_subscription')
}

/** A plan's card, first on the page and always shown. The others (API keys, balances, no numbers) follow it and can be hidden. */
export function isPlan(provider: ProviderUsage): boolean {
  return provider.authType !== 'api_key' && !provider.apiUsage && !provider.credit && !usageMissing(provider)
}

export interface AttentionReason {
  /** A few words: "Signed out", "Session expired", "Not reachable". */
  text: string
  /** Whether Reconnect (the provider's settings) can fix it. */
  reconnect: boolean
  /** Order in the list: things to fix first. */
  rank: number
}

export function attentionReason(provider: ProviderUsage): AttentionReason {
  if (provider.signedOut) return { text: 'Signed out', reconnect: true, rank: 0 }
  switch (provider.problem) {
    case 'session_expired': return { text: 'Session expired', reconnect: true, rank: 0 }
    case 'key_expired': return { text: 'Key expired', reconnect: true, rank: 0 }
    case 'key_rejected': return { text: 'Key rejected', reconnect: true, rank: 0 }
    default: break
  }
  const message = provider.message ?? ''
  if (/^(Not reachable|Could not reach)/.test(message)) return { text: 'Not reachable', reconnect: false, rank: 1 }
  if (/refresh/i.test(message) && /login|sign/i.test(message)) return { text: 'Login refresh failed', reconnect: true, rank: 0 }
  return { text: 'Usage unavailable', reconnect: false, rank: 1 }
}

/** The settings entry that signs a provider in again: its instance id in Settings → Providers. */
export function usageInstanceId(provider: Pick<ProviderUsage, 'id' | 'instanceId'>): string {
  return provider.instanceId ?? provider.id
}

/** Needs attention, things to fix first; the same rank keeps the page's order. */
export function orderAttention<T extends { provider: ProviderUsage }>(rows: readonly T[]): T[] {
  return rows.map((row, index) => ({ row, index, rank: attentionReason(row.provider).rank }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ row }) => row)
}

const SECTION_KEY = 'mousse.usage.section.'

export type RememberedUsageSection = 'trends' | 'attention'

/** Whether a section was left open; undefined when the person never chose (its default applies). */
export function rememberedSectionOpen(section: RememberedUsageSection): boolean | undefined {
  try {
    const value = localStorage.getItem(SECTION_KEY + section)
    return value === 'open' ? true : value === 'closed' ? false : undefined
  } catch {
    return undefined
  }
}

export function rememberSectionOpen(section: RememberedUsageSection, open: boolean): void {
  try {
    localStorage.setItem(SECTION_KEY + section, open ? 'open' : 'closed')
  } catch {
    // No storage: the choice lasts while the page is open.
  }
}
