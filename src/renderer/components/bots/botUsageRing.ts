import type { ProviderUsage } from '../../../shared/providerAuth'
import { CLAUDE_USAGE_ID, usageLimits, type BotTalkUsage, type BotUsageLimit } from '../../../shared/bots/personal/talkUsage'
import { remainingNow } from '../../../shared/usageLimits'
import { formatUsd } from '../../lib/subscriptionUsage'
import { activeAccountsLabel } from '../UsageAccountsView'

/**
 * What a bot header's model button shows of the usage of the provider the bot talks on: a ring for the share left of
 * the limit with the least left (or of a spend budget), and a tooltip naming each. Only the readings the service keeps
 * are used; no ring never stands for 100%. A bot of another computer is told by its computer (`remoteUsageReading`).
 */

export { CLAUDE_USAGE_ID, limitApplies, nextReading, usageLimits, type BotUsageLimit } from '../../../shared/bots/personal/talkUsage'

/** When a limit resets, in words: the time today ("3:40 PM"), else the day ("Mon"). */
export function resetWords(resetsAt: string, now: number): string | undefined {
  const at = new Date(resetsAt)
  if (Number.isNaN(at.getTime())) return undefined
  if (at.getTime() <= now) return 'now'
  return at.toDateString() === new Date(now).toDateString()
    ? at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : at.toLocaleDateString([], { weekday: 'short' })
}

/** One line per limit: "5-hour: 72% left, resets 3:40 PM", then "Weekly: 41% left, resets Mon". */
export function usageTooltip(limits: readonly BotUsageLimit[], now: number): string {
  return limits.map((limit) => {
    const reset = limit.resetsAt ? resetWords(limit.resetsAt, now) : undefined
    return `${limit.label}: ${Math.round(limit.left)}% left${reset ? `, resets ${reset}` : ''}`
  }).join('\n')
}

/** The ring's share left (none: nothing to measure) and the tooltip. */
export interface BotUsageReading {
  left?: number
  tooltip: string
}

export const NO_USAGE_INFO = 'No usage info'

/** A reading older than this says when it is from: twice the refresh, so one missed refresh is not mentioned. */
export const STALE_AFTER_MS = 10 * 60_000

/** "as of 22:09" for a reading from today, "as of Mon 22:09" for an older one; nothing while it is fresh. */
export function staleNote(readAt: string | undefined, now: number): string | undefined {
  const at = readAt ? Date.parse(readAt) : Number.NaN
  if (Number.isNaN(at) || now - at < STALE_AFTER_MS) return undefined
  const date = new Date(at)
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return `as of ${date.toDateString() === new Date(now).toDateString() ? time : `${date.toLocaleDateString([], { weekday: 'short' })} ${time}`}`
}

/**
 * The ring and tooltip for a provider's kept reading. Limit windows: the ring on the one with the least left, each
 * named in the tooltip (pooled ones say how many accounts count). A key with a spend budget: the ring on what is left
 * of it ("$12.40 of $50 left"). A key without one: no ring, and what was spent when known. Claude without the CLI API
 * proxy's numbers, a proxy or provider that reports nothing, or no reading: no ring and "No usage info". A reading
 * older than `STALE_AFTER_MS` keeps its numbers and says when it is from.
 */
export function usageReading(usage: ProviderUsage | undefined, now: number, model: string): BotUsageReading {
  if (!usage) return { tooltip: NO_USAGE_INFO }
  // Claude's limits count only as the CLI API proxy reads them (as its limit trends do).
  if (usage.id === CLAUDE_USAGE_ID && !usage.proxy && !usage.accounts?.length) return { tooltip: NO_USAGE_INFO }
  const reading = shownReading(usage, now, model)
  const note = reading.tooltip === NO_USAGE_INFO ? undefined : staleNote(usage.readAt, now)
  return note ? { ...reading, tooltip: `${reading.tooltip}\n${note}` } : reading
}

function shownReading(usage: ProviderUsage, now: number, model: string): BotUsageReading {
  const limits = usageLimits(usage, now, model)
  if (limits.length) {
    const pooled = usage.accounts?.length ? `\n${activeAccountsLabel(usage.accounts)}` : ''
    return { left: Math.min(...limits.map((limit) => limit.left)), tooltip: usageTooltip(limits, now) + pooled }
  }
  if (usage.status !== 'available') return { tooltip: NO_USAGE_INFO }
  const credit = usage.credit
  if (credit?.limitUsd && credit.limitUsd > 0) {
    return { left: Math.max(0, Math.min(100, (credit.balanceUsd / credit.limitUsd) * 100)), tooltip: `${formatUsd(credit.balanceUsd)} of ${formatUsd(credit.limitUsd)} left` }
  }
  if (credit?.usedUsd !== undefined) return { tooltip: `${formatUsd(credit.usedUsd)} spent so far` }
  return { tooltip: NO_USAGE_INFO }
}

export const READING_USAGE = 'Reading usage…'

/**
 * The ring and tooltip for a bot of another computer, from what its computer told (`BotTalkUsage`, `bots.usage`):
 * undefined, nothing heard yet; null, that computer is too old to tell. A pooled limit takes the newest step of its
 * sign-ins' resets that has passed; any other limit whose reset has passed since counts as started over. Old numbers say
 * when they are from, as a reading here does. `home` names that computer.
 */
export function remoteUsageReading(usage: BotTalkUsage | null | undefined, now: number, home: string): BotUsageReading {
  if (usage === undefined) return { tooltip: READING_USAGE }
  if (usage === null) return { tooltip: `Update Mousse on ${home} to see usage` }
  if (usage.state === 'reading') return { tooltip: READING_USAGE }
  if (usage.state === 'read_failed') return { tooltip: `Couldn't read usage on ${home}` }
  if (usage.state !== 'shown') return { tooltip: NO_USAGE_INFO }
  const note = staleNote(usage.readAt, now)
  const dated = (reading: BotUsageReading): BotUsageReading => (note ? { ...reading, tooltip: `${reading.tooltip}\n${note}` } : reading)
  const limits = (usage.limits ?? []).flatMap((limit): BotUsageLimit[] => {
    // A pooled limit follows its sign-ins' resets one by one, as that computer worked them out.
    if (limit.steps) {
      const step = limit.steps.filter((each) => Date.parse(each.at) <= now).at(-1)
      const current = step ?? limit
      return [{ label: limit.label, left: current.left, ...(current.resetsAt ? { resetsAt: current.resetsAt } : {}) }]
    }
    // Drop a limit whose reset passed without a fresh reading instead of showing its pre-reset number.
    const left = remainingNow({ remainingPercent: limit.left, ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}) }, now)
    if (left === undefined) return []
    return [{ label: limit.label, left, ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}) }]
  })
  if (limits.length) {
    const pooled = usage.accounts ? `\n${usage.accounts.active} of ${usage.accounts.total} accounts active` : ''
    return dated({ left: Math.min(...limits.map((limit) => limit.left)), tooltip: usageTooltip(limits, now) + pooled })
  }
  if (usage.budgetLeft !== undefined) return dated({ left: usage.budgetLeft, tooltip: `Budget: ${Math.round(usage.budgetLeft)}% left` })
  return { tooltip: NO_USAGE_INFO }
}
