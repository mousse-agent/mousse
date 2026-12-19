import { useEffect, useMemo, useSyncExternalStore } from 'react'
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
  /** Set when the entry cannot hold a review read-only (`childPolicy: 'isolated_only'`): its reviews run isolated. */
  readOnly?: false
  models: ReadonlyArray<{ id: string; label: string; favorite?: boolean; older?: boolean; efforts?: readonly string[]; defaultEffort?: string }>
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
  /** The reasoning levels this account runs the model at, lowest first, as its agent reports them; empty: no choice. */
  efforts: string[]
  /** The level its agent runs the model at when none is asked for, when it says. */
  defaultEffort?: string
  /** Whether its agent can be held read-only; when not, a review on it runs in a workspace of its own instead. */
  supportsReadOnly: boolean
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
  /** The reasoning level, one the account offers for the model; absent: the model's own default. */
  effort?: string
  /** The account cannot hold a review read-only, so the review runs in a workspace of its own (`Isolated review`). */
  isolated?: true
}

/** A model last used on an account at a time: a thread's model, or a review started with it. */
export interface ReviewUse {
  instanceId: string
  model: string
  at: number
}

/** A model or account the person cannot use until a time (a usage limit). */
export type ReviewLimit = (
  instanceId: string,
  model: string,
  label?: string,
  siblings?: ReadonlyArray<{ id: string; label: string }>
) => { until?: number; text: string } | undefined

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
      const limited = instance.status === 'ready' ? input.limit?.(instance.instanceId, entry.id, entry.label, instance.models) : undefined
      const lastUsedAt = lastUse.get(`${instance.instanceId}\0${entry.id}`)
      row.accounts.push({
        instanceId: instance.instanceId,
        label: instance.label,
        status: limited ? 'limited' : instance.status,
        statusText: limited ? limited.text : instance.status === 'ready' ? '' : instance.statusText ?? statusWord(instance.status),
        favorite: Boolean(entry.favorite),
        ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
        efforts: [...(entry.efforts ?? [])],
        ...(entry.defaultEffort && entry.efforts?.includes(entry.defaultEffort) ? { defaultEffort: entry.defaultEffort } : {}),
        supportsReadOnly: instance.readOnly !== false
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

/** A row of a model search: the model, and the account and reasoning level the query named, if it named them. */
export interface ReviewMatch {
  model: ReviewModel
  account?: ReviewAccount
  effort?: string
}

/** The level of `levels` a typed word names: the whole level (`xhigh`), else the first that starts with it (`xh`). */
function effortMatching(levels: readonly string[], typed: string, whole = false): string | undefined {
  const wanted = typed.trim().toLowerCase()
  if (!wanted) return undefined
  return levels.find((level) => level === wanted) ?? (whole ? undefined : levels.find((level) => level.startsWith(wanted)))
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
 * `neon:agy2` for that model on that account, `opus:xh` or `neon:agy2:high` at a reasoning level, and an account name
 * alone (`agy2`, `antigravity-2`) for the models it offers on it. An empty query lists them all.
 */
export function matchReviewModels(models: readonly ReviewModel[], query: string, limit = Infinity): ReviewMatch[] {
  const wanted = query.trim()
  const colon = wanted.indexOf(':')
  const scored: Array<{ match: ReviewMatch; score: number; index: number }> = []
  models.forEach((model, index) => {
    if (colon >= 0) {
      const [modelPart = '', second = '', third] = wanted.split(':').map((part) => part.trim())
      const score = modelMatchScore(model, modelPart)
      if (!score) return
      const named = namedAccountAndEffort(model, second, third)
      if (named) scored.push({ match: { model, ...named }, score, index })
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
 * What follows a model's name after `:` (`neon:agy2`, `opus:xhigh`, `neon:agy2:high`): an account, else a reasoning
 * level of its default account; with a third part, the account and then the level. Null when they name neither.
 * `whole` takes only a whole level, never the start of one.
 */
function namedAccountAndEffort(model: ReviewModel, second: string, third: string | undefined, whole = false): Omit<ReviewMatch, 'model'> | null {
  const account = second ? model.accounts.find((entry) => accountMatches(entry, second)) : undefined
  if (third !== undefined) {
    if (second && !account) return null
    const effort = effortMatching((account ?? model.defaultAccount).efforts, third, whole)
    if (third && !effort) return null
    return { ...(account ? { account } : {}), ...(effort ? { effort } : {}) }
  }
  if (!second || account) return account ? { account } : {}
  const effort = effortMatching(model.defaultAccount.efforts, second, whole)
  return effort ? { effort } : null
}

/**
 * The model one typed word names exactly (`neon`, `opus`, `neon:agy2`, `opus:xhigh`), or null: what "ask <model> …"
 * resolves. Only a whole short name, name or level counts, never a prefix, so ordinary prose ("ask him") never turns
 * into a review.
 */
export function findReviewModel(models: readonly ReviewModel[], word: string): ReviewMatch | null {
  const [modelPart = '', second, third] = word.toLowerCase().split(':', 3)
  if (!modelPart) return null
  const model = models.find((entry) => entry.aliases.includes(modelPart) || squeeze(entry.label) === squeeze(modelPart) || entry.model.toLowerCase() === modelPart)
  if (!model) return null
  if (second === undefined) return { model }
  if (!second && third === undefined) return null
  const named = namedAccountAndEffort(model, second, third, true)
  return named ? { model, ...named } : null
}

/**
 * What a pick of `match` runs on: the account named, else the model's default account, at its level
 * (`reviewEffortFor`), isolated when that account cannot be held read-only.
 */
export function reviewPickOf(match: ReviewMatch): ReviewPick {
  const account = match.account ?? match.model.defaultAccount
  const effort = reviewEffortFor(account, match.model.model, match.effort)
  return {
    instanceId: account.instanceId,
    model: match.model.model,
    modelLabel: match.model.label,
    ...(match.model.accounts.length > 1 ? { accountLabel: account.label } : {}),
    ...(effort ? { effort } : {}),
    ...(account.supportsReadOnly ? {} : { isolated: true as const })
  }
}

/** The model and account `pick` names among `models`, if they still offer it. */
export function reviewAccountOf(models: readonly ReviewModel[], pick: Pick<ReviewPick, 'instanceId' | 'model'>): { model: ReviewModel; account: ReviewAccount } | undefined {
  for (const model of models) {
    if (model.model !== pick.model) continue
    const account = model.accounts.find((entry) => entry.instanceId === pick.instanceId)
    if (account) return { model, account }
  }
  return undefined
}

/**
 * The pick for a model and account named without a level (a chip brought back by Undo, a draft kept across a restart):
 * the names and level as they are now. A model no longer offered keeps what it was named, and a review of it is refused.
 */
export function reviewPickFor(models: readonly ReviewModel[], pick: ReviewPick): ReviewPick {
  const found = reviewAccountOf(models, pick)
  return found ? reviewPickOf({ model: found.model, account: found.account, ...(pick.effort ? { effort: pick.effort } : {}) }) : pick
}

/**
 * The level a review of `model` on `account` runs at: `wanted` when the account offers it, else the level last picked
 * for this model and account, else the level its agent runs it at by default; none when it offers no levels, or names no
 * default (the agent then runs its own).
 */
export function reviewEffortFor(account: Pick<ReviewAccount, 'instanceId' | 'efforts' | 'defaultEffort'>, model: string, wanted?: string): string | undefined {
  const offered = (level: string | undefined) => (level && account.efforts.includes(level) ? level : undefined)
  return offered(wanted) ?? offered(rememberedReviewEffort(account.instanceId, model)) ?? offered(account.defaultEffort)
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
    const { status, statusText } = reviewInstanceStatus(snapshot)
    instances.push({
      instanceId: snapshot.instanceId,
      driver: snapshot.driver,
      label: snapshot.displayName,
      status,
      ...(statusText ? { statusText } : {}),
      ...(snapshot.caps?.childPolicy === 'isolated_only' ? { readOnly: false as const } : {}),
      models: models.map((model) => ({
        id: model.id,
        label: model.label,
        favorite: model.favorite,
        ...(model.older ? { older: true } : {}),
        ...(model.capabilities.efforts.length ? { efforts: model.capabilities.efforts } : {}),
        ...(model.capabilities.defaultEffort ? { defaultEffort: model.capabilities.defaultEffort } : {})
      }))
    })
  }
  return instances
}

/**
 * Whether an entry can run a review now, as a turn would find it: signed out or with an expired sign-in it cannot; not
 * installed, broken, or controlling no tools (a review runs with its tools held to read-only) it is unavailable.
 */
function reviewInstanceStatus(snapshot: InstanceSnapshot): { status: ReviewAccountStatus; statusText?: string } {
  const described = describeStatus(snapshot)
  if (snapshot.auth.state === 'signed_out') return { status: 'signed_out', statusText: 'Signed out' }
  if (snapshot.auth.state === 'expired') return { status: 'signed_out', statusText: described.headline }
  if (described.tone === 'error' || described.tone === 'disabled' || snapshot.install.state === 'not_installed') {
    return { status: 'unavailable', statusText: described.headline }
  }
  if (snapshot.caps?.toolControl === 'uncontrolled') return { status: 'unavailable', statusText: 'Cannot hold its tools to read-only' }
  return { status: 'ready' }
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

interface Limit { until: number; text: string }

/** Limits a refused review set: kept until their time passes, whatever a usage reading says. */
const refusedLimits = new Map<string, Limit>()
/**
 * Limits read from usage, per account: the account's latest reading with 5-hour or weekly windows replaces its earlier
 * one. `pools` holds Antigravity's quota pools (`<pool>:5h`, `<pool>:weekly`), each limiting only the models in it.
 */
const usageLimits = new Map<string, { account?: Limit; pools: Array<{ name: string; limit?: Limit }> }>()
const RECENT_KEY = 'mousse.reviewTargets.recent'
const RECENT_KEPT = 30
let recentReviews: ReviewUse[] | null = null
const EFFORTS_KEY = 'mousse.reviewTargets.efforts'
const EFFORTS_KEPT = 50
/** The level last picked for each model and account, newest first. */
let pickedEfforts: Array<{ instanceId: string; model: string; effort: string }> | null = null
let version = 0
const listeners = new Set<() => void>()
let watchingUsage = false

function changed(): void {
  version += 1
  for (const listener of listeners) listener()
}

function resetsText(until: number, now: number): string {
  const time = new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return until - now < 24 * 60 * 60_000 ? `Limit reached · resets ${time}` : `Limit reached · resets ${new Date(until).toLocaleDateString([], { weekday: 'short' })} ${time}`
}

/** The limit that lasts longest: an account held by a weekly and a 5-hour window waits for the weekly one. */
function latest(limits: ReadonlyArray<Limit | undefined>): Limit | undefined {
  let found: Limit | undefined
  for (const limit of limits) if (limit && (!found || limit.until > found.until)) found = limit
  return found
}

/** An account that cannot run `model` (every model, when absent) until `until` (ms). */
export function markReviewLimited(instanceId: string, model: string | undefined, until: number, text: string): void {
  const key = `${instanceId}\0${model ?? ''}`
  refusedLimits.set(key, latest([refusedLimits.get(key), { until, text }])!)
  changed()
}

const POOL_FILLER = new Set(['models', 'model', 'and', 'or', 'the', 'other'])

/**
 * Whether a usage pool's limit holds `model`: a pool named exactly as a model ("Gemini 4 Argon") covers only that
 * model (and never another model on the same account); otherwise a pool whose name shares a word with the model's
 * ("Gemini Models", "Claude and GPT models"). A model no pool names is not held by any.
 */
export function usagePoolCovers(
  pool: string,
  pools: readonly string[],
  model: string,
  label = model,
  siblings?: ReadonlyArray<{ id: string; label: string }>
): boolean {
  const matchesModel = (name: string, id: string, display: string) => {
    const target = squeeze(name)
    return Boolean(target) && (target === squeeze(display) || target === squeeze(extractFamilyLabel(display)) || target === squeeze(id))
  }
  if (matchesModel(pool, model, label)) return true
  if (pools.some((other) => matchesModel(other, model, label))) return false
  if (siblings?.some((other) => other.id !== model && matchesModel(pool, other.id, other.label))) return false
  const modelWords = new Set([...words(label), ...words(model.replace(/[/:_-]/g, ' '))])
  return words(pool).some((word) => !POOL_FILLER.has(word) && !/^[\d.]+$/.test(word) && modelWords.has(word))
}

/** The limit known for this account and model now, if any; with several, the one that lasts longest. */
export function reviewLimitAt(now: number): ReviewLimit {
  return (instanceId, model, label, siblings) => {
    const usage = usageLimits.get(instanceId)
    const names = usage?.pools.map((pool) => pool.name) ?? []
    const found = latest([
      refusedLimits.get(`${instanceId}\0${model}`),
      refusedLimits.get(`${instanceId}\0`),
      usage?.account,
      ...(usage?.pools ?? []).filter((pool) => usagePoolCovers(pool.name, names, model, label, siblings)).map((pool) => pool.limit)
    ].filter((limit) => limit && limit.until > now))
    return found ? { until: found.until, text: found.text } : undefined
  }
}

/** When the next known limit ends after `now` (ms), if one does: the model list is worked out again then. */
export function nextReviewLimitEnd(now: number): number | undefined {
  let next: number | undefined
  const consider = (limit: Limit | undefined) => {
    if (limit && limit.until > now && (next === undefined || limit.until < next)) next = limit.until
  }
  for (const limit of refusedLimits.values()) consider(limit)
  for (const usage of usageLimits.values()) {
    consider(usage.account)
    for (const pool of usage.pools) consider(pool.limit)
  }
  return next
}

/** A window's place: account-wide (`five_hour`, `seven_day`), one pool's (`<pool>:5h`, `<pool>:weekly`), or neither. */
function usageWindowScope(window: Pick<ProviderUsage['windows'][number], 'id' | 'label'>): { pool?: string } | null {
  const id = window.id.replace(/^\d+:/, '')
  if (id === 'five_hour' || id === 'seven_day') return {}
  const pooled = /^([^:]+):(5h|weekly|five_hour|seven_day)$/.exec(id)
  if (!pooled) return null
  const named = window.label?.split(' · ')[0]?.trim()
  return { pool: named || pooled[1]!.replace(/-/g, ' ') }
}

/**
 * A usage reading: an account (or one of its quota pools) whose 5-hour or weekly limit is used up runs nothing until
 * the longest of them resets. A reading with such windows replaces the account's earlier one, so a limit that reset
 * clears; one without (an empty reading, a failed read) changes nothing. Limits from refused reviews stay either way.
 */
export function noteUsageReading(usage: Pick<ProviderUsage, 'id' | 'instanceId' | 'windows'>, now: number): void {
  const account: Limit[] = []
  const pools = new Map<string, Limit[]>()
  let relevant = false
  for (const window of usage.windows) {
    const scope = usageWindowScope(window)
    if (!scope) continue
    relevant = true
    const held = scope.pool === undefined ? account : pools.get(scope.pool) ?? pools.set(scope.pool, []).get(scope.pool)!
    const until = window.resetsAt ? Date.parse(window.resetsAt) : NaN
    if (remainingNow(window, now) === 0 && Number.isFinite(until) && until > now) held.push({ until, text: '' })
  }
  if (!relevant) return
  const withText = (limit: Limit | undefined) => (limit ? { until: limit.until, text: resetsText(limit.until, now) } : undefined)
  const accountLimit = withText(latest(account))
  usageLimits.set(usage.instanceId ?? usage.id, {
    ...(accountLimit ? { account: accountLimit } : {}),
    pools: [...pools].map(([name, limits]) => {
      const limit = withText(latest(limits))
      return { name, ...(limit ? { limit } : {}) }
    })
  })
  changed()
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

function savedEfforts(): Array<{ instanceId: string; model: string; effort: string }> {
  if (pickedEfforts) return pickedEfforts
  pickedEfforts = []
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(EFFORTS_KEY) ?? '[]') as unknown
    if (Array.isArray(saved)) {
      for (const entry of saved as Array<Partial<{ instanceId: string; model: string; effort: string }>>) {
        if (typeof entry?.instanceId === 'string' && typeof entry.model === 'string' && typeof entry.effort === 'string') pickedEfforts.push({ instanceId: entry.instanceId, model: entry.model, effort: entry.effort })
      }
    }
  } catch {
    // A broken saved list starts empty: reviews then run at each model's default level.
  }
  return pickedEfforts
}

/** The level last picked for a review of `model` on `instanceId`, if one was. */
export function rememberedReviewEffort(instanceId: string, model: string): string | undefined {
  return savedEfforts().find((entry) => entry.instanceId === instanceId && entry.model === model)?.effort
}

/** A level picked for reviews of `model` on `instanceId`: the next pick of them runs at it while it is offered. */
export function noteReviewEffort(instanceId: string, model: string, effort: string): void {
  const kept = [{ instanceId, model, effort }, ...savedEfforts().filter((entry) => entry.instanceId !== instanceId || entry.model !== model)].slice(0, EFFORTS_KEPT)
  pickedEfforts = kept
  try {
    globalThis.localStorage?.setItem(EFFORTS_KEY, JSON.stringify(kept))
  } catch {
    // Storage full or unavailable: the level holds until the app closes.
  }
}

/** For tests: forgets limits, recent reviews and picked levels. */
export function resetReviewTargetsForTest(): void {
  refusedLimits.clear()
  usageLimits.clear()
  recentReviews = null
  pickedEfforts = null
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

type ThreadUseRow = { modelOverride?: { instanceId: string; model: string }; updatedAt: string }
const threadUses = new WeakMap<readonly ThreadUseRow[], { key: string; uses: ReviewUse[] }>()

/**
 * The threads' uses, worked out once per thread list, with a key that changes only when what ranks the models does: a
 * thread's model, or when one was last used. The hook redraws on the key, not on every change of every thread.
 */
export function threadReviewUses(threads: readonly ThreadUseRow[]): { key: string; uses: ReviewUse[] } {
  const cached = threadUses.get(threads)
  if (cached) return cached
  const uses = reviewUsesFromThreads(threads)
  const newest = new Map<string, number>()
  for (const use of uses) {
    const key = `${use.instanceId}\0${use.model}`
    if ((newest.get(key) ?? -Infinity) < use.at) newest.set(key, use.at)
  }
  const found = { key: [...newest].map(([key, at]) => `${key}\0${at}`).sort().join('\n'), uses }
  threadUses.set(threads, found)
  return found
}

/**
 * Every model this computer's provider entries offer for a review, ranked. Kept current with the provider entries, the
 * limits and reviews noted here, and the models threads use; a limit that ends works it out again at its end.
 */
export function useReviewModels(): ReviewModel[] {
  const { snapshots } = useProviderSnapshots(DEVICE_SCOPE)
  const usesKey = useAppStore((state) => threadReviewUses(state.threads).key)
  const seen = useSyncExternalStore(subscribe, readVersion, readVersion)
  useEffect(() => {
    const now = Date.now()
    const next = nextReviewLimitEnd(now)
    if (next === undefined) return
    const timer = setTimeout(changed, Math.min(next - now + 50, 2 ** 31 - 1))
    return () => clearTimeout(timer)
  }, [seen])
  return useMemo(() => {
    // `seen` and `usesKey` say when to read again; the threads' uses are read now (cached for the current list).
    void seen
    void usesKey
    const now = Date.now()
    return collectReviewModels({
      instances: reviewInstancesFromSnapshots(snapshots),
      uses: [...threadReviewUses(useAppStore.getState().threads).uses, ...startedReviews()],
      limit: reviewLimitAt(now)
    })
  }, [snapshots, usesKey, seen])
}
