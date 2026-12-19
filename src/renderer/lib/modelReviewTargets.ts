import { useMemo, useSyncExternalStore } from 'react'
import type { InstanceSnapshot } from '../../shared/harness/status'
import { describeStatus } from '../../shared/harness/status'
import type { HarnessDriverKind } from '../../shared/harness/types'
import type { ProviderUsage } from '../../shared/providerAuth'
import { remainingNow } from '../../shared/usageLimits'
import { extractFamilyLabel } from '../../shared/modelVariants'
import { useAppStore } from '../stores/appStore'
import { DEVICE_SCOPE, sortInstances, useProviderSnapshots } from './providerSnapshots'

/**
 * Who can review a thread (issue #3456): every model the person's provider entries offer, one row per model, with one
 * account per entry that offers it. Ranked Favorites → Recent → Catalog, so a person with no starred model still finds
 * every model. A model is matched by its name, a short name (`neon`, `opus`, `sol`, `codex`) or an account
 * (`neon:agy2`, `antigravity-2`). The account a pick runs on is decided here and shown before anything starts: a
 * favorite account first, then the most recently used ready one, then the first ready one; never a limited or signed-out
 * account while a ready one offers the model.
 */

export type ReviewAccountStatus = 'ready' | 'limited' | 'signed_out' | 'unavailable'

/** One provider entry as the resolver reads it (`reviewInstancesFromSnapshots` makes these from snapshots). */
export interface ReviewInstanceInput {
  instanceId: string
  driver: HarnessDriverKind
  /** The entry's name ("Antigravity 2", "agy2"). */
  label: string
  status: ReviewAccountStatus
  /** Why it is not ready, in a few words ("Signed out"). */
  statusText?: string
  models: ReadonlyArray<{ id: string; label: string; favorite?: boolean; older?: boolean }>
}

export interface ReviewAccount {
  instanceId: string
  label: string
  status: ReviewAccountStatus
  /** Why it is not ready, in a few words; empty for a ready account. */
  statusText: string
  favorite: boolean
  /** When this account last ran this model in a thread or a review (ms), if it has. */
  lastUsedAt?: number
}

export type ReviewModelRank = 'favorite' | 'recent' | 'catalog'

export interface ReviewModel {
  /** Stable key: the driver and the model id. */
  key: string
  model: string
  label: string
  driver: HarnessDriverKind
  rank: ReviewModelRank
  lastUsedAt?: number
  /** Short names it answers to, lowercase. */
  aliases: string[]
  /** Every entry that offers it, in the providers' display order. */
  accounts: ReviewAccount[]
  /** The account a pick of the model alone runs on (`defaultReviewAccount`). */
  defaultAccount: ReviewAccount
}

/** A model and the exact account it runs on: what a review target chip shows and `subagents.fork` gets. */
export interface ReviewPick {
  instanceId: string
  model: string
  modelLabel: string
  /** The account's name, shown beside the model only when several accounts offer it. */
  accountLabel?: string
  effort?: string
}

/** A model last used on an account at a time: a thread's model, or a review started with it. */
export interface ReviewUse {
  instanceId: string
  model: string
  at: number
}

/** A model or account the person cannot use until a time (a usage limit). */
export type ReviewLimit = (instanceId: string, model: string) => { until?: number; text: string } | undefined

const DRIVER_ALIASES: Partial<Record<HarnessDriverKind, string[]>> = {
  claude: ['claude'],
  codex: ['codex'],
  antigravity: ['antigravity', 'agy'],
  cursor: ['cursor']
}

/** Words that never name a model alone: "ask the…", "have a…", version words. */
const NOT_ALIASES = new Set([
  'a', 'an', 'the', 'to', 'and', 'or', 'of', 'for', 'it', 'me', 'my', 'you', 'this', 'that', 'them', 'him', 'her',
  'pro', 'max', 'mini', 'fast', 'slow', 'preview', 'latest', 'new', 'beta', 'exp', 'thinking', 'chat', 'model', 'plus',
  'high', 'low', 'medium', 'turbo', 'instant', 'flash'
])

function words(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}.]+/u).map((word) => word.replace(/^\.+|\.+$/g, '')).filter(Boolean)
}

/** A name squeezed to letters and digits, for matching account names typed without spaces ("agy2", "antigravity2"). */
export function squeeze(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

/** The short names a model answers to: the words of its name and id that are not numbers or filler, and its agent's. */
export function modelAliases(model: { id: string; label: string }, driver: HarnessDriverKind): string[] {
  const found = new Set<string>()
  const add = (word: string) => {
    if (word.length < 2 || NOT_ALIASES.has(word) || /^[\d.]+$/.test(word) || /^v?\d/.test(word)) return
    found.add(word)
  }
  for (const word of words(extractFamilyLabel(model.label))) add(word)
  for (const word of words(model.id.replace(/[/:_-]/g, ' '))) add(word)
  for (const word of DRIVER_ALIASES[driver] ?? []) add(word)
  return [...found]
}

/**
 * The account a pick of `accounts`' model runs on: among the ready ones (all of them when none is ready), a favorite
 * first, then the most recently used, then the first in display order.
 */
export function defaultReviewAccount(accounts: readonly ReviewAccount[]): ReviewAccount {
  const ready = accounts.filter((account) => account.status === 'ready')
  const pool = ready.length ? ready : accounts
  const favorite = pool.find((account) => account.favorite)
  if (favorite) return favorite
  const recent = pool.filter((account) => account.lastUsedAt !== undefined).sort((a, b) => b.lastUsedAt! - a.lastUsedAt!)[0]
  return recent ?? pool[0]!
}

/**
 * Every model the entries offer, one per driver and model id, ranked Favorites → Recent → Catalog. Within favorites and
 * recent ones the newest use comes first; the catalog keeps the entries' display order. An older model the agent does
 * not list itself is offered only when it is a favorite or was used.
 */
export function collectReviewModels(input: {
  instances: readonly ReviewInstanceInput[]
  uses?: readonly ReviewUse[]
  limit?: ReviewLimit
}): ReviewModel[] {
  const lastUse = new Map<string, number>()
  for (const use of input.uses ?? []) {
    const key = `${use.instanceId}\0${use.model}`
    if ((lastUse.get(key) ?? -Infinity) < use.at) lastUse.set(key, use.at)
  }
  const byKey = new Map<string, { model: string; label: string; driver: HarnessDriverKind; older: boolean; order: number; accounts: ReviewAccount[] }>()
  let order = 0
  for (const instance of input.instances) {
    for (const entry of instance.models) {
      const key = `${instance.driver}\0${entry.id}`
      let row = byKey.get(key)
      if (!row) {
        row = { model: entry.id, label: entry.label || entry.id, driver: instance.driver, older: true, order: order++, accounts: [] }
        byKey.set(key, row)
      }
      if (!entry.older) row.older = false
      if (row.accounts.some((account) => account.instanceId === instance.instanceId)) continue
      const limited = instance.status === 'ready' ? input.limit?.(instance.instanceId, entry.id) : undefined
      const lastUsedAt = lastUse.get(`${instance.instanceId}\0${entry.id}`)
      row.accounts.push({
        instanceId: instance.instanceId,
        label: instance.label,
        status: limited ? 'limited' : instance.status,
        statusText: limited ? limited.text : instance.status === 'ready' ? '' : instance.statusText ?? statusWord(instance.status),
        favorite: Boolean(entry.favorite),
        ...(lastUsedAt !== undefined ? { lastUsedAt } : {})
      })
    }
  }
  const models: Array<ReviewModel & { order: number }> = []
  for (const [key, row] of byKey) {
    const favorite = row.accounts.some((account) => account.favorite)
    const used = row.accounts.map((account) => account.lastUsedAt).filter((at): at is number => at !== undefined)
    const lastUsedAt = used.length ? Math.max(...used) : undefined
    if (row.older && !favorite && lastUsedAt === undefined) continue
    models.push({
      key,
      model: row.model,
      label: row.label,
      driver: row.driver,
      rank: favorite ? 'favorite' : lastUsedAt !== undefined ? 'recent' : 'catalog',
      ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
      aliases: modelAliases({ id: row.model, label: row.label }, row.driver),
      accounts: row.accounts,
      defaultAccount: defaultReviewAccount(row.accounts),
      order: row.order
    })
  }
  const rankOrder: Record<ReviewModelRank, number> = { favorite: 0, recent: 1, catalog: 2 }
  models.sort((a, b) =>
    rankOrder[a.rank] - rankOrder[b.rank] ||
    (b.lastUsedAt ?? -Infinity) - (a.lastUsedAt ?? -Infinity) ||
    a.order - b.order)
  return models.map(({ order: _order, ...model }) => model)
}

function statusWord(status: ReviewAccountStatus): string {
  return status === 'signed_out' ? 'Signed out' : status === 'limited' ? 'At its usage limit' : status === 'unavailable' ? 'Unavailable' : ''
}

/** A row of a model search: the model, and the account the query named, if it named one. */
export interface ReviewMatch {
  model: ReviewModel
  account?: ReviewAccount
}

function accountMatches(account: ReviewAccount, wanted: string): boolean {
  const squeezed = squeeze(wanted)
  return Boolean(squeezed) && (squeeze(account.label).startsWith(squeezed) || squeeze(account.instanceId).startsWith(squeezed))
}

function modelMatchScore(model: ReviewModel, wanted: string): number {
  if (!wanted) return 1
  const lower = wanted.toLowerCase()
  if (model.aliases.includes(lower)) return 4
  if (model.aliases.some((alias) => alias.startsWith(lower))) return 3
  if (model.label.toLowerCase().includes(lower) || model.model.toLowerCase().includes(lower)) return 2
  return 0
}

/**
 * The models a typed query names, best first (ties keep the ranking): `neon` or `gemini neon` by name or short name,
 * `neon:agy2` for that model on that account, and an account name alone (`agy2`, `antigravity-2`) for the models it
 * offers on it. An empty query lists them all.
 */
export function matchReviewModels(models: readonly ReviewModel[], query: string, limit = Infinity): ReviewMatch[] {
  const wanted = query.trim()
  const colon = wanted.indexOf(':')
  const scored: Array<{ match: ReviewMatch; score: number; index: number }> = []
  models.forEach((model, index) => {
    if (colon >= 0) {
      const modelPart = wanted.slice(0, colon).trim()
      const accountPart = wanted.slice(colon + 1).trim()
      const score = modelMatchScore(model, modelPart)
      if (!score) return
      if (!accountPart) {
        scored.push({ match: { model }, score, index })
        return
      }
      const account = model.accounts.find((entry) => accountMatches(entry, accountPart))
      if (account) scored.push({ match: { model, account }, score, index })
      return
    }
    const score = modelMatchScore(model, wanted)
    if (score) {
      scored.push({ match: { model }, score, index })
      return
    }
    const account = wanted.length >= 2 ? model.accounts.find((entry) => accountMatches(entry, wanted)) : undefined
    if (account) scored.push({ match: { model, account }, score: 1, index })
  })
  return scored
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map((entry) => entry.match)
}

/**
 * The model one typed word names exactly (`neon`, `opus`, `neon:agy2`), or null: what "ask <model> …" resolves. Only a
 * whole short name or name counts, never a prefix, so ordinary prose ("ask him") never turns into a review.
 */
export function findReviewModel(models: readonly ReviewModel[], word: string): ReviewMatch | null {
  const [modelPart = '', accountPart] = word.toLowerCase().split(':', 2)
  if (!modelPart) return null
  const model = models.find((entry) => entry.aliases.includes(modelPart) || squeeze(entry.label) === squeeze(modelPart) || entry.model.toLowerCase() === modelPart)
  if (!model) return null
  if (accountPart === undefined) return { model }
  const account = model.accounts.find((entry) => accountMatches(entry, accountPart))
  return account ? { model, account } : null
}

/** What a pick of `match` runs on: the account named, else the model's default account. */
export function reviewPickOf(match: ReviewMatch): ReviewPick {
  const account = match.account ?? match.model.defaultAccount
  return {
    instanceId: account.instanceId,
    model: match.model.model,
    modelLabel: match.model.label,
    ...(match.model.accounts.length > 1 ? { accountLabel: account.label } : {})
  }
}

// ---------------------------------------------------------------------------------------------
// From the app's data

/** The resolver's view of provider snapshots: every entry turned on (not a bot-only locked one) with visible models. */
export function reviewInstancesFromSnapshots(snapshots: readonly InstanceSnapshot[] | undefined): ReviewInstanceInput[] {
  if (!snapshots) return []
  const instances: ReviewInstanceInput[] = []
  for (const snapshot of sortInstances(snapshots)) {
    if (!snapshot.enabled.effective || snapshot.config?.profile === 'locked') continue
    const models = snapshot.models.entries.filter((model) => !model.hidden)
    if (!models.length) continue
    const described = describeStatus(snapshot)
    const status: ReviewAccountStatus = snapshot.auth.state === 'signed_out'
      ? 'signed_out'
      : described.tone === 'error' || described.tone === 'disabled' ? 'unavailable' : 'ready'
    instances.push({
      instanceId: snapshot.instanceId,
      driver: snapshot.driver,
      label: snapshot.displayName,
      status,
      ...(status !== 'ready' ? { statusText: status === 'signed_out' ? 'Signed out' : described.headline } : {}),
      models: models.map((model) => ({ id: model.id, label: model.label, favorite: model.favorite, ...(model.older ? { older: true } : {}) }))
    })
  }
  return instances
}

/** The models threads ran on: each thread's own model, at its last update. */
export function reviewUsesFromThreads(threads: ReadonlyArray<{ modelOverride?: { instanceId: string; model: string }; updatedAt: string }>): ReviewUse[] {
  const uses: ReviewUse[] = []
  for (const thread of threads) {
    const override = thread.modelOverride
    const at = Date.parse(thread.updatedAt)
    if (override?.instanceId && override.model && Number.isFinite(at)) uses.push({ instanceId: override.instanceId, model: override.model, at })
  }
  return uses
}

// Limits and reviews this window has seen: a refused review at a usage limit, a usage reading at 0%, a review started.

const limits = new Map<string, { until: number; text: string }>()
const RECENT_KEY = 'mousse.reviewTargets.recent'
const RECENT_KEPT = 30
let recentReviews: ReviewUse[] | null = null
let version = 0
const listeners = new Set<() => void>()
let watchingUsage = false

function changed(): void {
  version += 1
  for (const listener of listeners) listener()
}

/** An account that cannot run `model` (every model, when absent) until `until` (ms). */
export function markReviewLimited(instanceId: string, model: string | undefined, until: number, text: string): void {
  limits.set(`${instanceId}\0${model ?? ''}`, { until, text })
  changed()
}

/** The limit known for this account and model now, if any. */
export function reviewLimitAt(now: number): ReviewLimit {
  return (instanceId, model) => {
    for (const key of [`${instanceId}\0${model}`, `${instanceId}\0`]) {
      const limit = limits.get(key)
      if (limit && limit.until > now) return { until: limit.until, text: limit.text }
    }
    return undefined
  }
}

/** Usage readings: an account whose 5-hour or weekly limit is used up runs nothing until it resets. */
export function noteUsageReading(usage: Pick<ProviderUsage, 'id' | 'instanceId' | 'windows'>, now: number): void {
  for (const window of usage.windows) {
    if (window.id !== 'five_hour' && window.id !== 'seven_day') continue
    const until = window.resetsAt ? Date.parse(window.resetsAt) : NaN
    if (remainingNow(window, now) === 0 && Number.isFinite(until) && until > now) {
      markReviewLimited(usage.instanceId ?? usage.id, undefined, until, `Limit reached · resets ${new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}`)
    }
  }
}

/** The reviews started from this computer, newest first: they rank their models with the recent ones. */
export function startedReviews(): ReviewUse[] {
  if (recentReviews) return recentReviews
  recentReviews = []
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(RECENT_KEY) ?? '[]') as unknown
    if (Array.isArray(saved)) {
      for (const entry of saved as Array<Partial<ReviewUse>>) {
        if (typeof entry?.instanceId === 'string' && typeof entry.model === 'string' && typeof entry.at === 'number') recentReviews.push({ instanceId: entry.instanceId, model: entry.model, at: entry.at })
      }
    }
  } catch {
    // A broken saved list starts empty: recent models then come from threads alone.
  }
  return recentReviews
}

/** A review started on this model and account: it ranks with the recent ones from now on. */
export function noteReviewStarted(instanceId: string, model: string, at: number): void {
  const kept = [{ instanceId, model, at }, ...startedReviews().filter((use) => use.instanceId !== instanceId || use.model !== model)].slice(0, RECENT_KEPT)
  recentReviews = kept
  try {
    globalThis.localStorage?.setItem(RECENT_KEY, JSON.stringify(kept))
  } catch {
    // Storage full or unavailable: the use counts until the app closes.
  }
  changed()
}

/** For tests: forgets limits and recent reviews. */
export function resetReviewTargetsForTest(): void {
  limits.clear()
  recentReviews = null
  changed()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (!watchingUsage) {
    watchingUsage = true
    try {
      window.mousse?.providers?.onUsage?.((event) => noteUsageReading(event.usage, Date.now()))
    } catch {
      // No usage readings here (tests, an older preload): limits come from refused reviews alone.
    }
  }
  return () => listeners.delete(listener)
}

const readVersion = () => version

/**
 * Every model this computer's provider entries offer for a review, ranked. Kept current with the provider entries, the
 * limits and reviews noted here, and the number of threads; the threads' models are read when it is worked out, so an
 * update of some thread (every turn) redraws nothing that uses it.
 */
export function useReviewModels(): ReviewModel[] {
  const { snapshots } = useProviderSnapshots(DEVICE_SCOPE)
  const threadCount = useAppStore((state) => state.threads.length)
  const seen = useSyncExternalStore(subscribe, readVersion, readVersion)
  return useMemo(() => {
    // `seen` and `threadCount` say when to read again; the threads themselves are read now.
    void seen
    void threadCount
    const now = Date.now()
    return collectReviewModels({
      instances: reviewInstancesFromSnapshots(snapshots),
      uses: [...reviewUsesFromThreads(useAppStore.getState().threads), ...startedReviews()],
      limit: reviewLimitAt(now)
    })
  }, [snapshots, threadCount, seen])
}
