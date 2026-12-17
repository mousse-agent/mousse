import { createHash } from 'node:crypto'
import type { ProviderUsage, ProviderUsageWindow, UsageAccountIdentity } from '../../../shared/providerAuth'
import type { LlmProviderOption } from '../../../shared/settings'
import { orderUsageWindows, remainingNow } from '../../../shared/usageLimits'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { cachedUsage, usageSlotList } from '../../protocol/usageReads'
import { usageWatch } from '../../protocol/usageWatch'

/**
 * `usage.limits`: the limits of every provider this computer's Usage page lists, for the person's own devices (the
 * `read` grant), whether or not this computer has bots. It answers from the readings this computer keeps for its own
 * page, and keeps each provider read for a lease through the same watch a window's ring uses (`usageWatch.ts`), so the
 * provider's cadence, cache and backoff hold: asking can start a read that is due, never one sooner.
 *
 * Only what a device draws leaves: each limit's window, the share left and when it resets, the plan, and who the limits
 * belong to as the provider itself reported it (its email and organization). Never a key, a proxy address, credit
 * amounts, a provider's message or a path. An account the provider itself names carries `key`, a digest of the provider
 * and the account that is the same on every computer, so a device can tell one account read on two computers from two
 * accounts with the same numbers. A sign-in that names no account, or is named only by a proxy's label, has no key: a
 * device never merges it with another.
 */

export const DEVICE_USAGE_VERSION = 1
/** The most providers told; a computer lists a handful. */
export const MAX_DEVICE_PROVIDERS = 24
/** The most sign-ins told of one provider (a proxy with several). */
export const MAX_DEVICE_ACCOUNTS = 12
/** The most limits told of one account. */
export const MAX_DEVICE_LIMITS = 8
const MAX_LABEL = 48
const MAX_ID = 128

export interface DeviceUsageLimit {
  /** The window's stable id (`five_hour`, `seven_day`), so the same window is matched across computers. */
  id: string
  label: string
  /** The share left now, 0 to 100. */
  left: number
  resetsAt?: string
}

export interface DeviceUsageAccount {
  /** The same for the same provider account on every computer; absent when the provider names no account. */
  key?: string
  email?: string
  organization?: string
  plan?: string
  limits: DeviceUsageLimit[]
  /** No numbers for this sign-in: why, in a few fixed words. */
  problem?: 'read_failed' | 'signed_out'
}

export interface DeviceUsageProvider {
  /** The provider on this computer's Usage page. */
  id: string
  /** The provider's kind, for its logo and to scope its accounts (`claude-subscription`, `openai-codex`). */
  provider: string
  /** What this computer calls it. */
  label: string
  /**
   * - `shown`: `accounts` carry numbers (or `budgetLeft` does);
   * - `reading`: none kept yet, one is being read;
   * - `no_info`: the provider reports no limits;
   * - `read_failed`: the last read failed and there were no numbers before it;
   * - `signed_out`: listed, not signed in.
   */
  state: 'shown' | 'reading' | 'no_info' | 'read_failed' | 'signed_out'
  /** When the numbers were read, on this computer's clock. */
  readAt?: string
  /** Each sign-in the provider read: one for most providers, several through a proxy. Their limits are never added up. */
  accounts: DeviceUsageAccount[]
  /** The share left of a key's spend budget, never its amounts. */
  budgetLeft?: number
}

export interface DeviceUsageLimits {
  version: typeof DEVICE_USAGE_VERSION
  providers: DeviceUsageProvider[]
  /** This computer's clock when it answered, so a device can tell its readings' ages. */
  now: string
}

const share = (value: number): number => Math.max(0, Math.min(100, Math.round(value)))
const bounded = (value: string | undefined, max: number): string | undefined => {
  const text = value?.trim()
  return text && text.length <= max && !/[\x00-\x1f\x7f]/.test(text) ? text : undefined
}
const EMAIL = /^[^\s@\x00-\x1f\x7f]+@[^\s@\x00-\x1f\x7f]+$/
const emailOf = (value: string | undefined): string | undefined => {
  const text = value?.trim()
  return text && text.length <= 254 && EMAIL.test(text) ? text : undefined
}

/**
 * The account key: a digest of the provider kind, the email (case does not count) and the organization. The same
 * account on another computer gives the same key; another organization of the same email does not.
 */
export function deviceAccountKey(provider: string, identity: UsageAccountIdentity): string | undefined {
  const email = emailOf(identity.email)?.toLowerCase()
  if (!email) return undefined
  const organization = bounded(identity.organization, 128)?.toLowerCase() ?? ''
  return `a1.${createHash('sha256').update(`mousse.usage.account\0${provider}\0${email}\0${organization}`).digest('base64url').slice(0, 32)}`
}

function limitsOf(windows: readonly ProviderUsageWindow[], now: number): DeviceUsageLimit[] {
  return orderUsageWindows(windows).flatMap((window): DeviceUsageLimit[] => {
    const left = remainingNow(window, now)
    const id = bounded(window.id, MAX_ID)
    const label = bounded(window.label, 200)
    if (left === undefined || !id || !label) return []
    const resetsAt = window.resetsAt && !Number.isNaN(Date.parse(window.resetsAt)) ? { resetsAt: window.resetsAt } : {}
    return [{ id, label: label.slice(0, MAX_LABEL), left: share(left), ...resetsAt }]
  }).slice(0, MAX_DEVICE_LIMITS)
}

/**
 * `keyed`: the identity is the provider's own report of the account (its sign-in), so it may carry a key. A proxy's
 * name for one of its sign-ins is only a display label: shown when it is an email, never keyed, so a device never merges
 * two computers' proxy sign-ins by what they are called.
 */
function accountOf(provider: string, identity: UsageAccountIdentity | undefined, plan: string | undefined, limits: DeviceUsageLimit[], problem?: DeviceUsageAccount['problem'], keyed = true): DeviceUsageAccount {
  const email = emailOf(identity?.email)
  const organization = email ? bounded(identity?.organization, 128) : undefined
  const key = email && keyed ? deviceAccountKey(provider, { email, ...(organization ? { organization } : {}) }) : undefined
  const named = bounded(plan, 48)
  return {
    ...(key ? { key } : {}),
    ...(email ? { email } : {}),
    ...(organization ? { organization } : {}),
    ...(named ? { plan: named } : {}),
    limits,
    ...(problem ? { problem } : {})
  }
}

/**
 * One provider as a device sees it, from this computer's kept reading of it (none yet: `reading`). `reading`: a read
 * of it runs now, so a failed reading is told as `reading` until the new one lands.
 */
export function deviceUsageOf(slot: { id: string; label: string; signedOut?: true }, provider: string, usage: ProviderUsage | undefined, now: number, reading = false): DeviceUsageProvider {
  const told = deviceUsageFrom(slot, provider, usage, now)
  return reading && told.state === 'read_failed' ? { ...told, state: 'reading', accounts: [] } : told
}

function deviceUsageFrom(slot: { id: string; label: string; signedOut?: true }, provider: string, usage: ProviderUsage | undefined, now: number): DeviceUsageProvider {
  const base = { id: slot.id.slice(0, MAX_ID), provider: provider.slice(0, MAX_ID), label: (bounded(slot.label, 200) ?? slot.id).slice(0, 80) }
  if (slot.signedOut || usage?.signedOut) return { ...base, state: 'signed_out', accounts: [] }
  if (!usage) return { ...base, state: 'reading', accounts: [] }
  const readAt = usage.readAt && !Number.isNaN(Date.parse(usage.readAt)) ? { readAt: usage.readAt } : {}
  if (usage.accounts?.length) {
    // Several sign-ins (a proxy): each with its own windows, named as the proxy names it when that is an email, unkeyed.
    const accounts = usage.accounts.filter((account) => !account.pending).slice(0, MAX_DEVICE_ACCOUNTS).map((account) => {
      const limits = account.problem ? [] : limitsOf(account.windows, now)
      return accountOf(base.provider, { email: account.label }, account.plan, limits, limits.length ? undefined : 'read_failed', false)
    })
    const shown = accounts.some((account) => account.limits.length)
    // Still reading only while a sign-in's read is pending; once every one has answered without limits, it failed.
    const pending = usage.status !== 'error' && usage.accounts.some((account) => account.pending)
    return { ...base, state: shown ? 'shown' : pending ? 'reading' : 'read_failed', ...readAt, accounts }
  }
  const limits = usage.status === 'available' ? limitsOf(usage.windows, now) : []
  if (limits.length) return { ...base, state: 'shown', ...readAt, accounts: [accountOf(base.provider, usage.signedInAs, usage.plan, limits)] }
  if (usage.status === 'error') return { ...base, state: 'read_failed', accounts: [] }
  const credit = usage.credit
  if (usage.status === 'available' && credit?.limitUsd && credit.limitUsd > 0)
    return { ...base, state: 'shown', ...readAt, accounts: [], budgetLeft: share((credit.balanceUsd / credit.limitUsd) * 100) }
  return { ...base, state: 'no_info', accounts: [] }
}

export interface DeviceUsageDeps {
  /** The providers the Usage page lists (`usageSlotList`). */
  slots(): ReadonlyArray<{ id: string; label: string; signedOut?: true; onRequestOnly?: true; instanceId?: string; kind?: string }>
  /** The entries this computer offers, as already known (never waiting on a provider's check), for each provider's kind. */
  listing(): LlmProviderOption[]
  /** A provider's kept reading (`cachedUsage`). */
  cached(id: string): ProviderUsage | undefined
  /** Keeps a provider read for a lease (`UsageWatch.watch`). */
  watch(id: string): boolean
  /** Reads a provider read only on request when its reading is due (`UsageWatch.readOnRequest`); true while one runs. */
  readOnRequest(id: string): boolean
  clock?: () => number
}

/**
 * What `usage.limits` answers. A provider read only when asked (`onRequestOnly`) is never watched: this ask reads it in
 * the background when it has no reading or an old one, and the reply says `reading` until that read lands.
 */
export async function deviceUsageLimits(deps: DeviceUsageDeps): Promise<DeviceUsageLimits> {
  const now = (deps.clock ?? Date.now)()
  let listing: LlmProviderOption[] = []
  try {
    listing = deps.listing()
  } catch {
    // No listing: each provider is named by its own kind, or its id.
  }
  const providers = deps.slots().slice(0, MAX_DEVICE_PROVIDERS).map((slot) => {
    const reading = !slot.signedOut && slot.onRequestOnly ? deps.readOnRequest(slot.id) : false
    if (!slot.signedOut && !slot.onRequestOnly) deps.watch(slot.id)
    const entry = listing.find((option) => option.instanceId === (slot.instanceId ?? slot.id))
    // The kind comes from the entry itself first, so a locked entry (not in the listing) keys as on any other computer.
    return deviceUsageOf(slot, slot.kind ?? entry?.id ?? slot.id, deps.cached(slot.id), now, reading)
  })
  return { version: DEVICE_USAGE_VERSION, providers, now: new Date(now).toISOString() }
}

/** The profile's `usage.limits`. */
export function profileUsageLimits(mms: MmsProfileServices): Promise<DeviceUsageLimits> {
  return deviceUsageLimits({
    slots: () => usageSlotList(mms),
    listing: () => mms.harness?.listedLlmProviders({ kind: 'device' }) ?? [],
    cached: (id) => cachedUsage(mms, id),
    watch: (id) => usageWatch(mms).watch(id),
    readOnRequest: (id) => usageWatch(mms).readOnRequest(id)
  })
}
