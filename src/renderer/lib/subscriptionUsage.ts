import type { ProviderUsage, ProviderUsageWindow, UsageAccount, UsageResets, UsagePlanCredits, UsageStaleReason } from '../../shared/providerAuth'
import { accountActive, nextResetGain, orderUsageWindows, remainingNow, remainingPercent, summarizeAccounts, weeklyExhausted } from '../../shared/usageLimits'
export { accountActive, nextResetGain, orderUsageWindows, remainingNow, remainingPercent, summarizeAccounts, weeklyExhausted, type UsageLimitSummary, type UsageResetGain } from '../../shared/usageLimits'

/**
 * How much is left, in steps the eye can sort at a glance: plenty above half, getting low from half
 * down to a quarter, low under a quarter, critical under a tenth. Every usage bar and figure takes its
 * colour from its step (`data-usage-level`, usage.css).
 */
export type UsageLevel = 'plenty' | 'getting-low' | 'low' | 'critical'

/** At or below this share left a limit is getting low; below the next, low; below the last, critical. */
export const USAGE_GETTING_LOW_AT = 50
export const USAGE_LOW_UNDER = 25
export const USAGE_CRITICAL_UNDER = 10

export function usageLevel(remaining: number): UsageLevel {
  if (remaining < USAGE_CRITICAL_UNDER) return 'critical'
  if (remaining < USAGE_LOW_UNDER) return 'low'
  if (remaining <= USAGE_GETTING_LOW_AT) return 'getting-low'
  return 'plenty'
}

/** Whether a share left is under a quarter (low or critical). */
export function usageRunningLow(remaining: number): boolean {
  return remaining < USAGE_LOW_UNDER
}

/**
 * Time left as a countdown: "45m" or "1h 12m" under a day; from a day on, days and hours always
 * ("1d 0h", "3d 4h", "6d 23h"), never days alone.
 */
export function formatCountdown(totalMinutes: number): string {
  const minutes = Math.max(0, Math.floor(totalMinutes))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes % 60}m`
  return `${minutes}m`
}

/** Minutes until `resetsAt`, or undefined when it is not a time. */
function minutesUntil(resetsAt: string | undefined, now: number): number | undefined {
  if (!resetsAt) return undefined
  const at = Date.parse(resetsAt)
  return Number.isNaN(at) ? undefined : Math.floor((at - now) / 60_000)
}

/**
 * When a reset happens on this computer's clock: "16:40" today, "Thu 16:40" later in the week, and
 * with its date ("Thu 12 Nov 16:40") once the weekday alone could mean this week or the next.
 */
export function resetClock(resetsAt: string, now: number): string {
  const date = new Date(resetsAt)
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  if (date.toDateString() === new Date(now).toDateString()) return time
  const far = date.getTime() - now >= 6 * 86_400_000
  return `${date.toLocaleDateString([], far ? { weekday: 'short', day: 'numeric', month: 'short' } : { weekday: 'short' })} ${time}`
}

/** True when `resetsAt` is a valid timestamp at or before `now`. */
export function resetPassed(resetsAt: string | undefined, now: number): boolean {
  if (!resetsAt) return false
  const at = Date.parse(resetsAt)
  return !Number.isNaN(at) && at <= now
}

/** Text for a window with no usable percentage: notes when its reset time already passed. */
export function formatWindowUnknown(resetsAt: string | undefined, now: number): string {
  return resetPassed(resetsAt, now) ? 'Unknown · reset passed' : 'Unknown'
}

/** Compact reset countdown for single-line limit rows ("1h 12m", "3d 4h", or "at 16:40" within a minute). */
export function formatResetShort(resetsAt: string | undefined, now: number): string | undefined {
  const minutes = minutesUntil(resetsAt, now)
  if (minutes === undefined) return undefined
  if (minutes < 1) return `at ${resetClock(resetsAt!, now)}`
  return formatCountdown(minutes)
}

/** One plain short line for why a shown reading could not be refreshed. */
export function staleReasonLabel(reason: UsageStaleReason | undefined): string | undefined {
  switch (reason) {
    case 'other_account': return 'Codex CLI is signed in to another account'
    case 'cli_missing': return 'Codex CLI not found'
    case 'read_failed': return "Couldn't refresh"
    default: return undefined
  }
}

/**
 * The line under a bar: the countdown and the exact time, "Resets in 1h 12m · 16:40" or "Resets in
 * 6d 2h · Sat 09:17"; "Resets at 16:40" within the last minute; undefined when the provider did not say.
 */
export function formatResetLine(resetsAt: string | undefined, now: number): string | undefined {
  const minutes = minutesUntil(resetsAt, now)
  if (minutes === undefined) return undefined
  const clock = resetClock(resetsAt!, now)
  return minutes < 1 ? `Resets at ${clock}` : `Resets in ${formatCountdown(minutes)} · ${clock}`
}

/** The exact reset on hover: "Resets Thu 16:40 · in 3d 4h". */
export function resetTooltip(resetsAt: string | undefined, now: number): string | undefined {
  const minutes = minutesUntil(resetsAt, now)
  if (minutes === undefined) return undefined
  const date = new Date(resetsAt!)
  const day = date.toLocaleDateString([], { weekday: 'short' })
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return `Resets ${day} ${time}${minutes < 1 ? '' : ` · in ${formatCountdown(minutes)}`}`
}


/** An account's avatar hue, the same for the same account every time. */
export function accountHue(id: string): number {
  let hash = 0
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return hash % 360
}

/** A plan's credits beside its limits, as a count: "44,836 credits", "Unlimited credits", "Credits available". */
export function planCreditsLabel(credits: UsagePlanCredits | undefined): string | undefined {
  if (!credits) return undefined
  if (credits.unlimited) return 'Unlimited credits'
  if (typeof credits.balance !== 'number' || !Number.isFinite(credits.balance)) return 'Credits available'
  return `${credits.balance.toLocaleString()} credit${credits.balance === 1 ? '' : 's'}`
}

/** "2 resets", "1 reset"; undefined at none, so nothing is shown. */
export function resetsLabel(resets: Pick<UsageResets, 'available'> | undefined): string | undefined {
  if (!resets || !Number.isInteger(resets.available) || resets.available <= 0) return undefined
  return `${resets.available} reset${resets.available === 1 ? '' : 's'}`
}

/** Reset types as people read them: the known windows by name, anything else in sentence case. */
const RESET_TYPE_LABELS: Readonly<Record<string, string>> = {
  five_hour: '5-hour',
  weekly: 'Weekly',
  seven_day: 'Weekly',
  // Codex's one kind today: a reset of all its rate limits.
  codexratelimits: 'Codex limits',
  unknown: ''
}

/**
 * "five_hour" → "5-hour", "weekly" / "seven_day" → "Weekly", "codexRateLimits" → "Codex limits",
 * anything else in sentence case ("extra_usage_2" → "Extra usage 2"); "" for an unknown type.
 */
export function resetTypeLabel(type: string): string {
  const known = RESET_TYPE_LABELS[type.trim().toLowerCase()]
  if (known !== undefined) return known
  const words = type.trim().replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').toLowerCase()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : type
}

/** What using a reset of this type does, in a few words: "Your Codex limits go back to 100%." and its toast. */
export function resetEffect(type: string | undefined): { sentence: string; done: string } {
  const label = type ? resetTypeLabel(type) : ''
  if (!label) return { sentence: 'Your limits go back to 100%.', done: 'Limits reset' }
  if (/limits$/i.test(label)) return { sentence: `Your ${label} go back to 100%.`, done: `${label} reset` }
  return { sentence: `Your ${label} limit goes back to 100%.`, done: `${label} limit reset` }
}

/** What a reset that did not reset says. */
export function resetOutcomeText(outcome: string): string | undefined {
  switch (outcome) {
    case 'reset': return undefined
    case 'nothingToReset': return 'Nothing to reset'
    case 'noCredit': return 'No resets left'
    case 'alreadyRedeemed': return 'Already used'
    default: return "Couldn't use the reset"
  }
}

/**
 * The chip's tooltip: one line per credit, "<title> · <type> · expires in 5d 0h", from what the
 * provider says; the type is left out when the title already names it ("Weekly limit reset").
 */
export function resetsTooltip(resets: UsageResets, now: number): string | undefined {
  const lines = (resets.credits ?? []).map((credit) => {
    const at = credit.expiresAt ? Date.parse(credit.expiresAt) : Number.NaN
    const expiry = Number.isNaN(at) ? undefined : at <= now ? 'expired' : `expires in ${formatCountdown(Math.floor((at - now) / 60_000))}`
    const type = credit.type ? resetTypeLabel(credit.type) : undefined
    const named = type && credit.title?.toLowerCase().includes(type.toLowerCase())
    return [credit.title, named ? undefined : type, expiry].filter(Boolean).join(' · ')
  }).filter(Boolean)
  return lines.length ? lines.join('\n') : undefined
}

/** The resets of several accounts together, for "3 resets across accounts". */
export function totalResets(accounts: ReadonlyArray<{ resets?: UsageResets }>): number {
  return accounts.reduce((sum, account) => sum + (account.resets && Number.isInteger(account.resets.available) && account.resets.available > 0 ? account.resets.available : 0), 0)
}

/** A USD amount as the page shows it: "$12.40", "$1,250.00". */
export function formatUsd(amount: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount)
}

/** The clock time of a reading, for "Showing usage from 14:05". */
export function usageReadingTime(fetchedAt: string | undefined): string | undefined {
  if (!fetchedAt) return undefined
  const at = new Date(fetchedAt)
  if (Number.isNaN(at.getTime())) return undefined
  return at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

/** When reported windows were taken: "As of 14:05" today, "As of 3 Nov, 14:05" on another day. */
export function usageReadAtLabel(readAt: string | undefined, now: number): string | undefined {
  if (!readAt) return undefined
  const at = new Date(readAt)
  if (Number.isNaN(at.getTime())) return undefined
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  const sameDay = at.toDateString() === new Date(now).toDateString()
  return sameDay ? `As of ${time}` : `As of ${at.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`
}

/** Known provider notes, said in a few words; the detail goes in the tooltip. */
const SHORT_NOTES: Array<[RegExp, (match: RegExpExecArray) => { text: string; detail: string }]> = [
  [/^Limits show after the next turn/, () => ({ text: 'No limits yet', detail: 'Shows after the next turn' })],
  [/^Limits unavailable \(proxy\)\. Set (\w+)/, (match) => ({ text: 'Proxy key missing', detail: `Set ${match[1]}` })],
  [/^Sign in with ChatGPT to see limits/, () => ({ text: 'Signed out', detail: 'Sign in with ChatGPT to see limits' })],
  [/^No limits reported for this plan/, () => ({ text: 'No limits reported', detail: 'This plan reports none' })],
  [/^Codex couldn't be reached/, () => ({ text: 'Not reachable', detail: "Codex couldn't be reached" })],
  [/^Claude account usage limits are unavailable/, () => ({ text: 'Limits unavailable', detail: 'Claude reported no account limits' })]
]

/** A provider's note for the usage page: short text, and the detail (if any) for a tooltip. */
export function shortUsageNote(message: string | undefined): { text: string; detail?: string } | undefined {
  if (!message) return undefined
  for (const [pattern, short] of SHORT_NOTES) {
    const match = pattern.exec(message)
    if (match) return short(match)
  }
  return { text: message }
}

/** The computer picker's value for every computer together (the default), and for this one. */
export const ALL_COMPUTERS = 'all'
export const THIS_COMPUTER = 'self'

/** A provider as one computer reported it; `account` is an opaque key of the signed-in account, when reported. */
export type AccountUsage = ProviderUsage & {
  account?: string
  /** Another computer's single sign-in as its proxy names it (an email): shown on the card, never matched across computers. */
  accountLabel?: string
}

/** One computer's reading: this computer (`self`) or another, by its node. */
export interface ComputerUsage {
  id: string
  name: string
  providers: readonly AccountUsage[]
}

export interface UsageRow {
  key: string
  provider: ProviderUsage
  /** Shown, muted, only in All computers when the row is one computer's own account. */
  computerName?: string
}

/** A reading that says more wins: numbers over none, then the newer (a live one has no `readAt`). */
function better(a: ProviderUsage, b: ProviderUsage): ProviderUsage {
  if ((a.status === 'available') !== (b.status === 'available')) return a.status === 'available' ? a : b
  const at = (usage: ProviderUsage) => (usage.readAt ? Date.parse(usage.readAt) || 0 : Number.POSITIVE_INFINITY)
  return at(b) > at(a) ? b : a
}

/**
 * The providers to show for the picked computer. One computer: its own, unlabelled. All computers: a
 * provider account several computers report is shown once (limits belong to the account, not the
 * computer); every other row names its computer when there is more than one.
 */
export function usageRows(readings: readonly ComputerUsage[], selected: string): UsageRow[] {
  if (selected !== ALL_COMPUTERS) {
    const reading = readings.find((entry) => entry.id === selected)
    return (reading?.providers ?? []).map((provider) => ({ key: `${reading!.id}\u0000${provider.id}`, provider }))
  }
  const several = readings.length > 1
  const rows: Array<UsageRow & { computers: Set<string> }> = []
  const byAccount = new Map<string, (typeof rows)[number]>()
  for (const reading of readings) {
    for (const provider of reading.providers) {
      // An account is the same across computers only for the same kind of provider (`codex:work` is `codex`). It is
      // known by the account the provider itself reported (its email and organization), else by an opaque key.
      const kind = provider.id.split(':')[0]
      const named = provider.signedInAs?.email?.trim().toLowerCase()
      const accountKey = named ? `${kind}\u0000@${named}\u0000${provider.signedInAs?.organization?.trim().toLowerCase() ?? ''}`
        : provider.account ? `${kind}\u0000${provider.account}` : undefined
      const seen = accountKey ? byAccount.get(accountKey) : undefined
      if (seen) {
        seen.provider = better(seen.provider, provider)
        seen.computers.add(reading.name)
        continue
      }
      const row = { key: accountKey ?? `${reading.id}\u0000${provider.id}`, provider, computers: new Set([reading.name]) }
      rows.push(row)
      if (accountKey) byAccount.set(accountKey, row)
    }
  }
  return rows.map(({ computers, ...row }) => (several && computers.size === 1 ? { ...row, computerName: [...computers][0] } : row))
}

const SELECTED_KEY = 'mousse.usage.computer'

/** The computer picked earlier in this session, if any. */
export function rememberedUsageComputer(): string {
  try {
    return sessionStorage.getItem(SELECTED_KEY) ?? ALL_COMPUTERS
  } catch {
    return ALL_COMPUTERS
  }
}

export function rememberUsageComputer(value: string): void {
  try {
    sessionStorage.setItem(SELECTED_KEY, value)
  } catch {
    // No session storage: the pick lasts while the page is open.
  }
}

/** The picked computer while it is still listed; All computers once it is gone (disconnected, removed). */
export function usageSelection(picked: string, available: readonly string[]): string {
  return picked === ALL_COMPUTERS || available.includes(picked) ? picked : ALL_COMPUTERS
}
