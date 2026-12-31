import type { ApiUsage, UsageCredit } from '../../shared/providerAuth'
import { profilePreferenceKey } from './profilePreferences'

/** API keys on the Limits page: their amounts in words, their days for the graph, and the person's own virtual limit. */

const DAY = 86_400_000
const dayOf = (at: number): number => Math.floor(at / DAY)

const count = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
/** "$4.20", "$0.0042" (small calls keep their digits), "1,250 credits". */
export function apiAmount(value: number, unit: ApiUsage['unit']): string {
  if (unit === 'credits') return `${count.format(value)} credits`
  const size = Math.abs(value)
  const digits = size > 0 && size < 0.01 ? { maximumSignificantDigits: 2 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 }
  return `${value < 0 ? '-' : ''}$${size.toLocaleString('en-US', digits)}`
}

/** The share of a limit that is left, 0 to 100; undefined without a limit to measure against. */
export function shareLeft(left: number | undefined, limit: number | undefined): number | undefined {
  return left === undefined || limit === undefined || limit <= 0 ? undefined : Math.max(0, Math.min(100, Math.round((left / limit) * 100)))
}

/** A balance another reader reported on its own, as a card's amounts. */
export function creditUsage({ balanceUsd, limitUsd }: UsageCredit): ApiUsage {
  return { unit: 'USD', readings: [{ label: 'Balance', left: balanceUsd, ...(limitUsd ? { limit: limitUsd } : {}) }] }
}

export interface ApiUsageDays {
  /** The first day's start (UTC), in ms. */
  start: number
  /** Each day's amount; null where nothing is known. */
  provider: Array<number | null>
  mousse: Array<number | null>
  /** On the first reading after a gap: what was used since the reading before it, which no single day can be given. */
  spans: Map<number, { used: number; from: number }>
}

/** Both sides for the last `days` UTC days. A day without a reading stays empty: its amount is never spread or guessed. */
export function apiUsageDays(usage: ApiUsage, now: number, days: number): ApiUsageDays {
  const first = dayOf(now) - days + 1
  const provider = new Map<number, number>()
  const spans = new Map<number, { used: number; from: number }>()
  if (usage.history) for (const { at, used } of usage.history) provider.set(dayOf(at), used)
  else if (usage.tracking) {
    const { samples, start } = usage.tracking
    samples.forEach((sample, i) => {
      const before = samples[i - 1]
      const day = dayOf(sample.at)
      if (!before) { if (day === dayOf(start)) provider.set(day, sample.used) }
      else if (dayOf(before.at) === day - 1) provider.set(day, sample.used - before.used)
      else if (day >= first) spans.set(day - first, { used: sample.used - before.used, from: before.at })
    })
  }
  const own = new Map(usage.mousse?.days.map(({ at, used }) => [dayOf(at), used]))
  const ownStart = usage.mousse ? dayOf(usage.mousse.start) : Infinity
  const range = Array.from({ length: days }, (_, i) => first + i)
  return {
    start: first * DAY,
    provider: range.map((day) => provider.get(day) ?? null),
    mousse: range.map((day) => (day < ownStart ? null : own.get(day) ?? 0)),
    spans
  }
}

/**
 * What a virtual limit counts: the provider's total where it ever reported one, else Mousse's own records. Undefined
 * while that total cannot be read: a limit never changes what it counts from one reading to the next.
 */
export function countedUse(usage: ApiUsage): { used: number; what: string } | undefined {
  const { counter, tracking, mousse } = usage
  // A total that starts over by itself is counted as the provider counts it, for its current period.
  if (counter?.reset) return { used: counter.used, what: 'by all apps this period' }
  if (counter && tracking) return { used: tracking.used, what: `by all apps since ${shortDay(tracking.start)}` }
  return mousse && !tracking ? { used: mousse.since, what: `by Mousse since ${shortDay(mousse.start)}` } : undefined
}

export function shortDay(at: number): string {
  const day = new Date(at)
  const year = day.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' as const }
  return day.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...year })
}

/** The person's own limit for a provider's key: a preference of the profile on this computer. It stops and changes nothing. */
const limitKey = (profileId: string, providerId: string): string => profilePreferenceKey(profileId, `usage.virtual-limit.${providerId}`)

export function readVirtualLimit(profileId: string, providerId: string): number | undefined {
  if (!profileId) return undefined
  try {
    const value = Number(localStorage.getItem(limitKey(profileId, providerId)))
    return Number.isFinite(value) && value > 0 ? value : undefined
  } catch {
    return undefined
  }
}

/** False when it could not be saved. */
export function writeVirtualLimit(profileId: string, providerId: string, limit: number | undefined): boolean {
  if (!profileId) return false
  try {
    if (limit === undefined) localStorage.removeItem(limitKey(profileId, providerId))
    else localStorage.setItem(limitKey(profileId, providerId), String(limit))
    return true
  } catch {
    return false
  }
}
