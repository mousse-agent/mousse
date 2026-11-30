import type { ProviderUsage } from '../../providerAuth'
import { accountActive, orderUsageWindows, remainingNow, summarizeAccounts } from '../../usageLimits'
import type { BotModelPick, BotModelSlots } from './definition'
import { isPinned, pickSourceOf } from './modelSlots'

/**
 * What a bot header's model button rings: how much is left of the usage of the provider the bot talks on. On the bot's
 * own computer the window reads the provider's kept readings itself. A window of another computer is told by the bot's
 * computer, on the bot's chat stream (`bots.usage`), as `BotTalkUsage`: a few numbers to draw, never the reading itself
 * (no accounts, proxy, plan, credit amounts or messages), and only to a device the bot's chat already reaches.
 */

/** The usage page's id for Claude: its limits count only as the CLI API proxy reads them. */
export const CLAUDE_USAGE_ID = 'claude-subscription'

/** One limit of the provider: its name ("5-hour", "Weekly"), the share left and when it resets. */
export interface BotUsageLimit {
  label: string
  left: number
  resetsAt?: string
}

/**
 * Whether a limit counts for `model`: every limit does, except a model's own weekly ("Weekly · Fable", id
 * `seven_day_<name>` or `model_<name>`), which counts only while that model is the one picked. A surface's weekly
 * ("Weekly · Cowork") names no model, so it never counts.
 */
export function limitApplies(id: string, label: string, model: string): boolean {
  const bare = id.replace(/^\d+:/, '')
  if (!bare.startsWith('seven_day_') && !bare.startsWith('model_')) return true
  const scope = (label.split('·').at(-1) ?? '').trim().toLowerCase().split(/\s+/)[0] ?? ''
  return scope !== '' && model.toLowerCase().includes(scope)
}

/**
 * The provider's limits that count for `model`, shortest first, each with a number. A provider read through several
 * accounts (the Claude CLI API proxy) gives each limit pooled across them, as the Usage page shows it; any other gives
 * its own windows. Empty when nothing reports a number.
 */
export function usageLimits(usage: ProviderUsage, now: number, model: string): BotUsageLimit[] {
  if (usage.accounts?.length) {
    return summarizeAccounts(usage.accounts, now).flatMap((summary) => summary.remaining === undefined || !limitApplies(summary.id, summary.heading, model) ? []
      : [{ label: summary.heading, left: summary.remaining, ...(summary.resetsAt ? { resetsAt: summary.resetsAt } : {}) }])
  }
  if (usage.status !== 'available') return []
  return orderUsageWindows(usage.windows).flatMap((window) => {
    const left = remainingNow(window, now)
    return left === undefined || !limitApplies(window.id, window.label, model) ? [] : [{ label: window.label, left, ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}) }]
  })
}

/**
 * The reading to show when a new one comes: a read that failed (not reachable, timed out) keeps the numbers shown
 * before, which then say when they are from once they are old; any other replaces them.
 */
export function nextReading(previous: ProviderUsage | undefined, next: ProviderUsage): ProviderUsage {
  return next.status === 'error' && !next.accounts?.length && previous && previous.status !== 'error' ? previous : next
}

/** The pick the bot talks on: Talk's, else the row Talk runs on. */
export function talkPickOf(slots: BotModelSlots): BotModelPick | null {
  if (isPinned(slots.talk)) return slots.talk
  const source = pickSourceOf(slots, 'talk')
  return source && source !== 'talk' ? slots[source] : null
}

/**
 * What the bot's computer tells another device of the provider the bot talks on:
 * - `shown`: numbers to ring, `limits` (as `usageLimits` gives them, at most `MAX_TALK_LIMITS`) or `budgetLeft` (the
 *   share left of a key's spend budget, never its amounts); `accounts`, how many sign-ins a pooled reading counts;
 * - `reading`: none kept yet, one is being read;
 * - `no_info`: the provider reports nothing to ring (Claude without the CLI API proxy's numbers, a key without a budget,
 *   an entry the usage page does not list);
 * - `read_failed`: the last read failed and there were no numbers before it;
 * - `no_model`: the bot talks on no model that is offered there now.
 * `provider`: the entry's provider, for its logo; `readAt`: when the numbers were read, on that computer's clock.
 */
export interface BotTalkUsage {
  state: 'shown' | 'reading' | 'no_info' | 'read_failed' | 'no_model'
  provider?: string
  limits?: BotUsageLimit[]
  accounts?: { active: number; total: number }
  budgetLeft?: number
  readAt?: string
}

/** A window hears it as `bots.usage`; `usage` is null when the bot's computer is too old to tell. */
export interface BotTalkUsageEvent {
  botId: string
  usage: BotTalkUsage | null
}

/** The most limits told: a provider has a handful (5-hour, weekly, a model's weekly). */
export const MAX_TALK_LIMITS = 8
const MAX_LABEL = 48
const MAX_PROVIDER = 128
const STATES: ReadonlySet<string> = new Set<BotTalkUsage['state']>(['shown', 'reading', 'no_info', 'read_failed', 'no_model'])

const share = (value: number): number => Math.max(0, Math.min(100, Math.round(value)))

/** What the bot's computer tells of `usage` (its kept reading, or none yet) for a bot talking on `model`. */
export function botTalkUsageOf(usage: ProviderUsage | undefined, model: string, now: number, provider?: string): BotTalkUsage {
  const named = provider ? { provider } : {}
  if (!usage) return { state: 'reading', ...named }
  // Claude's limits count only as the CLI API proxy reads them (as its limit trends do).
  if (usage.id === CLAUDE_USAGE_ID && !usage.proxy && !usage.accounts?.length) return { state: 'no_info', ...named }
  const readAt = usage.readAt ? { readAt: usage.readAt } : {}
  const limits = usageLimits(usage, now, model).slice(0, MAX_TALK_LIMITS)
  if (limits.length) {
    const accounts = usage.accounts?.length ? { accounts: { active: usage.accounts.filter(accountActive).length, total: usage.accounts.length } } : {}
    return {
      state: 'shown',
      ...named,
      limits: limits.map((limit) => ({ label: limit.label.slice(0, MAX_LABEL), left: share(limit.left), ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}) })),
      ...accounts,
      ...readAt
    }
  }
  if (usage.status === 'error') return { state: 'read_failed', ...named }
  if (usage.status !== 'available') return { state: 'no_info', ...named }
  const credit = usage.credit
  if (credit?.limitUsd && credit.limitUsd > 0) return { state: 'shown', ...named, budgetLeft: share((credit.balanceUsd / credit.limitUsd) * 100), ...readAt }
  return { state: 'no_info', ...named }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const isShare = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
const isTime = (value: unknown): value is string => typeof value === 'string' && value.length <= 64 && !Number.isNaN(Date.parse(value))
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1000

/**
 * What another computer told, as a window may show it: only the fields above, each checked and bounded; anything else
 * is dropped. Undefined when it is not one.
 */
export function readBotTalkUsage(value: unknown): BotTalkUsage | undefined {
  if (!isRecord(value) || typeof value.state !== 'string' || !STATES.has(value.state)) return undefined
  const state = value.state as BotTalkUsage['state']
  const provider = typeof value.provider === 'string' && value.provider && value.provider.length <= MAX_PROVIDER ? { provider: value.provider } : {}
  const readAt = isTime(value.readAt) ? { readAt: value.readAt } : {}
  if (state !== 'shown') return { state, ...provider }
  const limits = Array.isArray(value.limits)
    ? value.limits.slice(0, MAX_TALK_LIMITS).flatMap((limit): BotUsageLimit[] => isRecord(limit) && typeof limit.label === 'string' && isShare(limit.left)
      ? [{ label: limit.label.slice(0, MAX_LABEL), left: limit.left, ...(isTime(limit.resetsAt) ? { resetsAt: limit.resetsAt } : {}) }]
      : [])
    : []
  const accounts = isRecord(value.accounts) && isCount(value.accounts.active) && isCount(value.accounts.total) && value.accounts.active <= value.accounts.total
    ? { accounts: { active: value.accounts.active, total: value.accounts.total } }
    : {}
  if (limits.length) return { state, ...provider, limits, ...accounts, ...readAt }
  if (isShare(value.budgetLeft)) return { state, ...provider, budgetLeft: value.budgetLeft, ...readAt }
  return { state: 'no_info', ...provider }
}
