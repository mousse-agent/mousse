import type { ProviderUsageWindow, UsageAccount } from './providerAuth'

/**
 * How much of a provider's limits is left, from its windows and its sign-ins. Pure, so the usage page, a bot header's
 * ring and a bot's computer telling another device about the provider its bot talks on all count the same way.
 */

/**
 * The share of a window that is left, as the provider reported it: a whole percent from 0 to 100,
 * or undefined when the provider sent no usable number. Unknown never becomes 0 or 100.
 */
export function remainingPercent(window: Pick<ProviderUsageWindow, 'remainingPercent'>): number | undefined {
  const value = window.remainingPercent as unknown
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.min(100, Math.round(value)))
}

/** What is left of a window now: undefined once its reset time passed without a fresh reading (never guessed as 100%). */
export function remainingNow(window: Pick<ProviderUsageWindow, 'remainingPercent' | 'resetsAt'>, now: number): number | undefined {
  const reset = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN
  if (!Number.isNaN(reset) && reset <= now) return undefined
  return remainingPercent(window)
}

/**
 * A window's place by its length, from its id: 5-hour, the overall weekly, then weekly windows scoped
 * to a model or surface; unknown lengths after them, extra usage last.
 */
function windowMinutes(id: string): number {
  const bare = id.replace(/^\d+:/, '')
  if (bare === 'five_hour') return 300
  if (bare === 'seven_day') return 10_080
  if (bare.startsWith('seven_day_') || bare.startsWith('model_')) return 10_081
  if (bare === 'extra_usage') return Number.MAX_SAFE_INTEGER
  return Number.MAX_SAFE_INTEGER - 1
}

/** The windows shortest first (5-hour before weekly); windows of the same length keep their order. */
export function orderUsageWindows<T extends Pick<ProviderUsageWindow, 'id'>>(windows: readonly T[]): T[] {
  return windows.map((window, index) => ({ window, index }))
    .sort((a, b) => windowMinutes(a.window.id) - windowMinutes(b.window.id) || a.index - b.index)
    .map(({ window }) => window)
}

/** A sign-in that is readable now: it has windows and no problem. Expired or failing ones are left out of totals. */
export function accountActive(account: Pick<UsageAccount, 'windows' | 'problem'>): boolean {
  return !account.problem && account.windows.length > 0
}

/** One limit across several accounts: what is left on average, and the soonest reset among them. */
export interface UsageLimitSummary {
  /** The window id (`five_hour`, `seven_day`, `model_fable`). */
  id: string
  /** The table's column heading ("5-hour", "Weekly", "Weekly · Fable"). */
  heading: string
  /** The summary's label ("5-hour · all accounts", "Weekly · Fable · 2 accounts"). */
  label: string
  /** How many active accounts report this limit (for the 5-hour and per-model weekly limits, those with weekly limit left). */
  accounts: number
  /** The average share left across them, a whole percent; undefined when none has a number. */
  remaining?: number
  /** The soonest reset still ahead among them. */
  resetsAt?: string
  /** What the next reset that changes anything gives back to the pooled share left. */
  gain?: UsageResetGain
}

/** A reset's effect on the pooled share left: the accounts that reset then, and how much they add. */
export interface UsageResetGain {
  /** Percentage points the average gains, a whole number above 0. */
  percent: number
  /** When they reset (the earliest of the group). */
  at: string
  /** The accounts that reset then, each to 100% left. */
  accounts: Array<{ label: string; at: string }>
}

/** Resets this close together count as one moment. */
const RESET_GROUP_MS = 60_000

/**
 * What the soonest reset gives back across the accounts reporting a limit: at that moment every
 * account resetting then goes to 100% left, so the average left rises by the sum of their used shares
 * over all the accounts. A reset that would add nothing (it rounds to 0%) is skipped for the next one.
 */
export function nextResetGain(entries: ReadonlyArray<{ label: string; window: Pick<ProviderUsageWindow, 'remainingPercent' | 'resetsAt'> }>, now: number): UsageResetGain | undefined {
  const known = entries.map((entry) => ({ ...entry, left: remainingNow(entry.window, now), at: entry.window.resetsAt ? Date.parse(entry.window.resetsAt) : Number.NaN }))
  const total = known.length
  if (!total) return undefined
  const ahead = known.filter((entry) => entry.left !== undefined && Number.isFinite(entry.at) && entry.at > now).sort((a, b) => a.at - b.at)
  for (let index = 0; index < ahead.length;) {
    const start = ahead[index]!.at
    const group = ahead.filter((entry) => entry.at >= start && entry.at - start <= RESET_GROUP_MS)
    index += group.length
    const percent = Math.round(group.reduce((sum, entry) => sum + (100 - entry.left!), 0) / total)
    if (percent > 0) return { percent, at: new Date(start).toISOString(), accounts: group.map((entry) => ({ label: entry.label, at: new Date(entry.at).toISOString() })) }
  }
  return undefined
}

function limitHeading(window: Pick<ProviderUsageWindow, 'id' | 'label'>): string {
  if (window.id === 'five_hour') return '5-hour'
  if (window.id === 'seven_day') return 'Weekly'
  return window.label.replace(/ limit$/, '')
}

/**
 * Whether an account's weekly limit is used up (0% left): its 5-hour limit and its per-model weekly
 * limits (Weekly · Fable) cannot be used until the weekly one resets, however much of them is left. An
 * account that reports no weekly number is not.
 */
export function weeklyExhausted(account: Pick<UsageAccount, 'windows'>, now: number): boolean {
  const weekly = account.windows.find((window) => window.id === 'seven_day')
  return weekly !== undefined && remainingNow(weekly, now) === 0
}

/** The limits the overall weekly limit holds back when it is used up: the 5-hour one and the per-model weekly ones. */
function heldByWeekly(id: string): boolean {
  return id === 'five_hour' || id.startsWith('seven_day_') || id.startsWith('model_')
}

/**
 * The limits of several accounts, one per window id, in window order: the average left across the
 * active accounts that report it and the soonest reset among them. Accounts with a problem count for
 * nothing, and the 5-hour and per-model weekly limits leave out accounts whose weekly limit is used up.
 */
export function summarizeAccounts(accounts: readonly UsageAccount[], now: number): UsageLimitSummary[] {
  const active = accounts.filter(accountActive)
  const firsts = new Map<string, ProviderUsageWindow>()
  for (const account of active) for (const window of account.windows) if (!firsts.has(window.id)) firsts.set(window.id, window)
  return orderUsageWindows([...firsts.values()]).map((first) => {
    const counted = heldByWeekly(first.id) ? active.filter((account) => !weeklyExhausted(account, now)) : active
    const reporting = counted.flatMap((account) => account.windows.filter((window) => window.id === first.id))
    const lefts = reporting.map((window) => remainingNow(window, now)).filter((left): left is number => left !== undefined)
    const resets = reporting.map((window) => window.resetsAt).filter((reset): reset is string => !!reset && Date.parse(reset) > now)
      .sort((a, b) => Date.parse(a) - Date.parse(b))
    const heading = limitHeading(first)
    const count = reporting.length
    const gain = nextResetGain(counted.flatMap((account) => account.windows.filter((window) => window.id === first.id).map((window) => ({ label: account.label, window }))), now)
    // Every account reporting it is out of weekly limit: none of it can be used.
    const allWeeklyOut = !count
    return {
      id: first.id,
      heading,
      label: `${heading} · ${allWeeklyOut ? 'weekly limits used up' : count === active.length ? 'all accounts' : `${count} account${count === 1 ? '' : 's'}`}`,
      accounts: count,
      ...(allWeeklyOut ? { remaining: 0 } : lefts.length ? { remaining: Math.round(lefts.reduce((sum, left) => sum + left, 0) / lefts.length) } : {}),
      ...(resets[0] ? { resetsAt: resets[0] } : {}),
      ...(gain ? { gain } : {})
    }
  })
}
