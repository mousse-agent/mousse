import type { ProviderUsage, UsageAccount, UsageSlot } from '../../shared/providerAuth'
import type { MmsProfileServices } from '../MmsProfileServices'
import { tracksSpend } from '../providers/apiSpend'
import { limitReadings } from '../usageHistory/limitReadings'

/**
 * The profile's single daemon-owned store for provider usage readings, in-flight deduplication,
 * watch leases, trend polling, and debounced reset-crossing refreshes.
 *
 * Every read runs under a daemon-owned `AbortController` with its own deadline (`USAGE_FOR_MS`), so
 * one caller giving up never cancels a shared read. Every cache write is fenced by the provider's
 * account/credential generation captured when the read started, so an in-flight read from before a
 * sign-out or account switch never repopulates cleared cache.
 */

/** The longest one provider's read may take before it is reported as not reachable. */
export const USAGE_FOR_MS = 20_000
/** How often a watched provider is read again. */
export const USAGE_WATCH_EVERY_MS = 5 * 60_000
/** How long one window's ask keeps a provider watched; a window that shows its ring asks again well within it. */
export const USAGE_WATCH_LEASE_MS = 7 * 60_000
/** A reading this close to the refresh is fresh enough: a timer a little early never reads twice in a row. */
const DUE_SLACK_MS = 30_000
/** How often the limits are read in the background, so their trends have a point at least this often. */
export const LIMIT_POLL_EVERY_MS = 15 * 60_000
/** How often a key with a spending history is read in the background, so its graph has a point for each day Mousse runs. */
export const SPEND_POLL_EVERY_MS = 60 * 60_000
/** Short wait after a window's `resetsAt` passes before auto-refreshing once. */
export const RESET_REFRESH_DEBOUNCE_MS = 2_000
/** Node caps `setTimeout` delays at 2^31-1 ms (~24.8 days); cap well below that. */
const MAX_TIMER_MS = 24 * 60 * 60_000

export const CLAUDE_USAGE_ID = 'claude-subscription'

export interface UsageEpoch {
  global: number
  provider: number
}

export interface UsageStoreDeps {
  slots(): Array<Omit<UsageSlot, 'cached' | 'cachedAt'>>
  readProvider(providerId: string, signal: AbortSignal): Promise<ProviderUsage | undefined>
  readClaudePreview?(signal: AbortSignal): Promise<ProviderUsage | undefined>
  readClaudeAccount?(accountId: string, signal: AbortSignal): Promise<UsageAccount | undefined>
  recordLimit?(usage: ProviderUsage): void
  lastTrendReadAt?(providerId: string): Promise<number | undefined>
  clock?: () => number
  deadlineMs?: number
  resetDebounceMs?: number
  /** Whether this provider is an API key with a spending history (`apiSpend`). */
  tracksSpend?(providerId: string): boolean
}

interface Kept {
  usage: ProviderUsage
  /** When this computer last finished reading or attempting to read the provider, in ms. */
  at: number
  /** The preview may display older numbers for these sign-ins while their reads are still pending. */
  pending?: ReadonlySet<string>
}

interface InFlight {
  promise: Promise<ProviderUsage | undefined>
  controller: AbortController
  epoch: UsageEpoch
  asPage: boolean
}

type KeptListener = (providerId: string) => void

/** A provider that did not answer in time, or failed outright. */
export function unreachableUsage(id: string, label: string): ProviderUsage {
  return { id, label, status: 'error', windows: [], problem: 'unavailable', message: 'Not reachable' }
}

/** The soonest future reset time (in ms) strictly after `afterMs` across a reading's windows, skipping `extra_usage`. */
function nextResetAfter(usage: ProviderUsage, afterMs: number): number | undefined {
  let soonest: number | undefined
  const visit = (windows: readonly { id: string; resetsAt?: string }[]) => {
    for (const window of windows) {
      if (window.id === 'extra_usage' || !window.resetsAt) continue
      const at = Date.parse(window.resetsAt)
      if (!Number.isFinite(at) || at <= afterMs) continue
      if (soonest === undefined || at < soonest) soonest = at
    }
  }
  visit(usage.windows)
  for (const account of usage.accounts ?? []) {
    if (!account.pending) visit(account.windows)
  }
  return soonest
}

/**
 * The reading to keep when a new one arrives: a failed single-reading fetch preserves the numbers
 * from before (marked stale with `staleReason`) while advancing `at` so retries remain throttled.
 */
function mergeKeptReading(previous: Kept | undefined, next: ProviderUsage, now: number): ProviderUsage {
  if (next.status === 'error' && !next.accounts?.length && previous && previous.usage.status !== 'error') {
    const readAt = previous.usage.readAt ?? new Date(previous.at).toISOString()
    return { ...previous.usage, readAt, staleReason: next.staleReason ?? 'read_failed' }
  }
  const before = previous?.usage
  const accounts = next.accounts?.map((account) => {
    if (!account.pending) return account
    const last = before?.accounts?.find((entry) => entry.id === account.id)
    return last && !last.pending ? last : account
  })
  return { ...next, ...(accounts ? { accounts } : {}), ...(next.readAt ? {} : { readAt: new Date(now).toISOString() }) }
}

export class UsageStore {
  private readonly kept = new Map<string, Kept>()
  private readonly inFlight = new Map<string, InFlight>()
  private readonly leases = new Map<string, number>()
  private readonly providerEpochs = new Map<string, number>()
  private readonly listeners = new Set<KeptListener>()
  /** The `resetsAt` ms timestamp we already scheduled/triggered a debounced refresh for, per provider. */
  private readonly refreshedResets = new Map<string, number>()
  /** Pending reset timestamp to refresh for a provider once its debounce elapses. */
  private readonly pendingResets = new Map<string, number>()
  private globalEpoch = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private nextPollAt: number | null = null
  private nextWatchAt: number | null = null
  private polling = false
  private pollRunning = false
  private stopped = false

  constructor(private readonly deps: UsageStoreDeps) {}

  private now(): number {
    return (this.deps.clock ?? Date.now)()
  }

  private deadlineMs(): number {
    return this.deps.deadlineMs ?? USAGE_FOR_MS
  }

  private resetDebounceMs(): number {
    return this.deps.resetDebounceMs ?? RESET_REFRESH_DEBOUNCE_MS
  }

  /** Captures the provider's current epoch for write fencing. */
  epoch(providerId: string): UsageEpoch {
    return { global: this.globalEpoch, provider: this.providerEpochs.get(providerId) ?? 0 }
  }

  /** True when the provider's account/credential epoch has not moved since `captured`. */
  epochMatches(providerId: string, captured: UsageEpoch): boolean {
    return this.globalEpoch === captured.global && (this.providerEpochs.get(providerId) ?? 0) === captured.provider
  }

  /** Clears a provider's cached reading, aborts its shared read, and fences in-flight writes. */
  invalidate(providerId: string): void {
    this.providerEpochs.set(providerId, (this.providerEpochs.get(providerId) ?? 0) + 1)
    this.kept.delete(providerId)
    this.refreshedResets.delete(providerId)
    this.pendingResets.delete(providerId)
    const active = this.inFlight.get(providerId)
    if (active) {
      this.inFlight.delete(providerId)
      active.controller.abort()
    }
    this.emitKept(providerId)
    this.scheduleNext()
  }

  /** Clears every provider's cached reading and fences all in-flight writes. */
  invalidateAll(): void {
    this.globalEpoch += 1
    const ids = new Set<string>([...this.kept.keys(), ...this.inFlight.keys()])
    this.kept.clear()
    this.refreshedResets.clear()
    this.pendingResets.clear()
    for (const active of this.inFlight.values()) active.controller.abort()
    this.inFlight.clear()
    for (const id of ids) this.emitKept(id)
    this.scheduleNext()
  }

  /** When a provider was last read or attempted, in ms. */
  keptAt(providerId: string): number | undefined {
    return this.kept.get(providerId)?.at
  }

  /** The last reading of a provider, dated when it was read (unless it already carries an older date). */
  cached(providerId: string): ProviderUsage | undefined {
    const entry = this.kept.get(providerId)
    if (!entry) return undefined
    return { ...entry.usage, readAt: entry.usage.readAt ?? new Date(entry.at).toISOString() }
  }

  /** True when a read for `providerId` is currently running. */
  isReading(providerId: string): boolean {
    return this.inFlight.has(providerId)
  }

  /** The providers watched now (active lease). */
  watched(): string[] {
    const now = this.now()
    return [...this.leases].filter(([, until]) => until > now).map(([id]) => id)
  }

  /** Calls `listener` with the provider's id each time a reading is kept or invalidated. */
  onKept(listener: KeptListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emitKept(providerId: string): void {
    for (const listener of this.listeners) {
      try {
        listener(providerId)
      } catch {
        // A listener never fails the read that kept the reading.
      }
    }
  }

  /**
   * Keeps a provider's fresh reading (when `captured` still matches the current epoch).
   * A preview of sign-ins keeps the windows each one had last time.
   */
  keep(usage: ProviderUsage, now = this.now(), captured?: UsageEpoch): boolean {
    if (captured && !this.epochMatches(usage.id, captured)) return false
    const previous = this.kept.get(usage.id)
    const merged = mergeKeptReading(previous, usage, now)
    const pending = usage.accounts?.filter((account) => account.pending).map((account) => account.id)
    this.kept.set(usage.id, { usage: merged, at: now, ...(pending?.length ? { pending: new Set(pending) } : {}) })
    this.trackResetFor(usage.id, merged, now)
    this.emitKept(usage.id)
    this.scheduleNext()
    return true
  }

  /** Keeps one sign-in's fresh reading inside its provider's last reading (epoch-fenced). */
  keepAccount(providerId: string, account: UsageAccount, now = this.now(), captured?: UsageEpoch): boolean {
    if (captured && !this.epochMatches(providerId, captured)) return false
    const entry = this.kept.get(providerId)
    if (!entry?.usage.accounts) return false
    const accounts = entry.usage.accounts.map((existing) => (existing.id === account.id ? account : existing))
    const pending = entry.pending && new Set(entry.pending)
    if (!account.pending) pending?.delete(account.id)
    const updated: ProviderUsage = { ...entry.usage, accounts }
    this.kept.set(providerId, { usage: updated, at: now, ...(pending?.size ? { pending } : {}) })
    this.trackResetFor(providerId, updated, now)
    this.emitKept(providerId)
    this.scheduleNext()
    return true
  }

  /**
   * A sign-in the provider answered "rate limited" for keeps the numbers it had last time (a burst of
   * refreshes must not wipe good readings off the page); one never read before says so.
   */
  steadyAccount(providerId: string, account: UsageAccount): UsageAccount {
    if (account.problem !== 'Rate limited') return account
    const last = this.kept.get(providerId)?.usage.accounts?.find((entry) => entry.id === account.id)
    return last && !last.pending && last.windows.length ? last : account
  }

  /** The same for every sign-in of a provider's fresh reading. */
  steadyUsage(usage: ProviderUsage): ProviderUsage {
    if (!usage.accounts?.some((account) => account.problem === 'Rate limited')) return usage
    const accounts = usage.accounts.map((account) => this.steadyAccount(usage.id, account))
    return { ...usage, accounts, ...(accounts.some((account) => account.windows.length) ? { status: 'available' as const, message: undefined } : {}) }
  }

  /** The page's list of providers, each with its last reading when there is one. */
  slotsWithCache(slots: ReadonlyArray<Omit<UsageSlot, 'cached' | 'cachedAt'>>): UsageSlot[] {
    return slots.map((slot) => {
      const cached = this.cached(slot.id)
      const entry = this.kept.get(slot.id)
      return { ...slot, ...(cached ? { cached } : {}), ...(entry && !entry.pending?.size ? { cachedAt: new Date(entry.at).toISOString() } : {}) }
    })
  }

  private trackResetFor(providerId: string, usage: ProviderUsage, readAtMs: number): void {
    if (usage.status !== 'available') {
      this.pendingResets.delete(providerId)
      return
    }
    const readRef = usage.readAt ? Date.parse(usage.readAt) : Number.NaN
    // Only schedule a crossing for a reset strictly after the reading's own timestamp so an
    // already-expired snapshot from a provider never triggers a refresh loop.
    const anchor = Number.isFinite(readRef) ? readRef : readAtMs
    const nextReset = nextResetAfter(usage, anchor)
    if (nextReset === undefined) {
      this.pendingResets.delete(providerId)
      return
    }
    if (this.refreshedResets.get(providerId) === nextReset) {
      this.pendingResets.delete(providerId)
      return
    }
    this.pendingResets.set(providerId, nextReset)
  }

  private canAutoRefreshReset(providerId: string): boolean {
    const now = this.now()
    const leased = (this.leases.get(providerId) ?? 0) > now
    if (leased) return true
    const slot = this.deps.slots().find((entry) => entry.id === providerId)
    if (!slot || slot.signedOut || slot.onRequestOnly) return false
    return this.kept.has(providerId)
  }

  /**
   * Watches `providerId` for a lease's length, refreshing it now when its last reading is due.
   * Returns false when `providerId` is not a listed slot.
   */
  watch(providerId: string): boolean {
    const slot = this.deps.slots().find((entry) => entry.id === providerId)
    if (!slot) return false
    const now = this.now()
    this.leases.set(providerId, now + USAGE_WATCH_LEASE_MS)
    if (this.nextWatchAt === null) this.nextWatchAt = now + USAGE_WATCH_EVERY_MS
    this.scheduleNext()
    if (!slot.signedOut) void this.ensureFresh(providerId, { asPage: true, allowOnRequestOnly: false })
    return true
  }

  /** Starts the idle 15-minute trend poller (first poll runs a full interval after start). */
  startPolling(): void {
    if (this.stopped || this.polling) return
    this.polling = true
    this.nextPollAt = this.now() + LIMIT_POLL_EVERY_MS
    this.scheduleNext()
  }

  /** Stops the single background timer and aborts any in-flight reads. */
  stop(): void {
    this.stopped = true
    this.polling = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.nextPollAt = null
    this.nextWatchAt = null
    for (const active of this.inFlight.values()) active.controller.abort()
    this.inFlight.clear()
  }

  /**
   * Ensures `providerId` has a fresh reading. Reuses an in-flight read (single-flight dedupe),
   * skips if the cached reading is still fresh (unless `force`), and respects `onRequestOnly`
   * unless `allowOnRequestOnly` is explicitly true (e.g. a remote `usage.limits` request).
   */
  ensureFresh(
    providerId: string,
    options: { force?: boolean; allowOnRequestOnly?: boolean; asPage?: boolean } = {}
  ): Promise<ProviderUsage | undefined> {
    if (this.stopped) return Promise.resolve(this.cached(providerId))
    const slot = this.deps.slots().find((entry) => entry.id === providerId)
    if (!slot || slot.signedOut) return Promise.resolve(undefined)
    if (slot.onRequestOnly && !options.allowOnRequestOnly) return Promise.resolve(this.cached(providerId))

    const existing = this.inFlight.get(providerId)
    if (existing) return existing.promise

    const at = this.keptAt(providerId)
    if (!options.force && at !== undefined && this.now() - at < USAGE_WATCH_EVERY_MS - DUE_SLACK_MS) {
      return Promise.resolve(this.cached(providerId))
    }

    const controller = new AbortController()
    const epoch = this.epoch(providerId)
    const asPage = options.asPage === true
    const run = async (): Promise<ProviderUsage | undefined> => {
      try {
        if (asPage && providerId === CLAUDE_USAGE_ID && this.deps.readClaudePreview && this.deps.readClaudeAccount) {
          const preview = await this.readWithDeadline(
            (signal) => this.deps.readClaudePreview!(signal),
            () => undefined,
            controller
          )
          if (preview?.accounts?.length) {
            if (!this.epochMatches(providerId, epoch)) return undefined
            this.keep(preview, this.now(), epoch)
            const pending = preview.accounts.filter((account) => account.pending)
            await Promise.all(pending.map((account) => this.readClaudeAccountWithEpoch(account.id, epoch, controller.signal)))
            return this.cached(providerId)
          }
        }
        const read = await this.readWithDeadline(
          (signal) => this.deps.readProvider(providerId, signal),
          () => unreachableUsage(providerId, slot.label),
          controller
        )
        if (!read || !this.epochMatches(providerId, epoch)) return undefined
        const settled = this.steadyUsage(read)
        this.keep(settled, this.now(), epoch)
        this.deps.recordLimit?.(settled)
        return this.cached(providerId)
      } finally {
        if (this.inFlight.get(providerId)?.controller === controller) {
          this.inFlight.delete(providerId)
        }
      }
    }

    const promise = run()
    this.inFlight.set(providerId, { promise, controller, epoch, asPage })
    return promise
  }

  /** Reads one provider immediately (for explicit Usage page fetches); shares an in-flight read when one exists. */
  readProvider(providerId: string): Promise<ProviderUsage | undefined> {
    const slot = this.deps.slots().find((entry) => entry.id === providerId)
    if (slot?.signedOut) {
      return Promise.resolve({ id: slot.id, label: slot.label, status: 'unavailable', windows: [], signedOut: true, message: 'Signed out' })
    }
    return this.ensureFresh(providerId, { force: true, allowOnRequestOnly: true })
  }

  /** The CLI API proxy's Claude sign-ins before their usage (epoch-fenced). Returns raw preview so pending accounts are refreshed. */
  async readClaudePreview(): Promise<ProviderUsage | undefined> {
    if (this.stopped || !this.deps.readClaudePreview) return undefined
    const epoch = this.epoch(CLAUDE_USAGE_ID)
    const controller = new AbortController()
    const preview = await this.readWithDeadline(
      (signal) => this.deps.readClaudePreview!(signal),
      () => undefined,
      controller
    )
    if (!preview || !this.epochMatches(CLAUDE_USAGE_ID, epoch)) return undefined
    this.keep(preview, this.now(), epoch)
    return preview
  }

  /** One proxy sign-in's usage, read within its deadline and kept (epoch-fenced). */
  readClaudeAccount(accountId: string): Promise<UsageAccount | undefined> {
    if (this.stopped || !this.deps.readClaudeAccount) return Promise.resolve(undefined)
    const epoch = this.epoch(CLAUDE_USAGE_ID)
    return this.readClaudeAccountWithEpoch(accountId, epoch)
  }

  private async readClaudeAccountWithEpoch(accountId: string, epoch: UsageEpoch, parentSignal?: AbortSignal): Promise<UsageAccount | undefined> {
    if (!this.deps.readClaudeAccount) return undefined
    const controller = new AbortController()
    const abortParent = () => controller.abort()
    parentSignal?.addEventListener('abort', abortParent, { once: true })
    try {
      const read = await this.readWithDeadline<UsageAccount | undefined>(
        (signal) => this.deps.readClaudeAccount!(accountId, signal),
        () => ({ id: accountId, label: accountId, windows: [], problem: 'Not reachable' }),
        controller
      )
      if (!this.epochMatches(CLAUDE_USAGE_ID, epoch)) return undefined
      // Clear vanished pending rows so remote devices never stay stuck on "Reading its limits".
      const resolved = read ?? { id: accountId, label: accountId, windows: [], problem: 'Not reachable' }
      const account = this.steadyAccount(CLAUDE_USAGE_ID, resolved)
      this.keepAccount(CLAUDE_USAGE_ID, account, this.now(), epoch)
      if (read) {
        this.deps.recordLimit?.({ id: CLAUDE_USAGE_ID, label: 'Claude subscription', status: 'available', windows: [], accounts: [account] })
      }
      return read ? account : undefined
    } finally {
      parentSignal?.removeEventListener('abort', abortParent)
    }
  }

  private async readWithDeadline<T>(
    read: (signal: AbortSignal) => Promise<T>,
    fallback: () => T,
    controller: AbortController
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<T>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve(fallback())
      }, this.deadlineMs())
      timer.unref?.()
    })
    const onAbort = () => { /* handled via Promise.race when deadline fires or invalidation drops write */ }
    controller.signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await Promise.race([read(controller.signal).catch(() => fallback()), late])
    } finally {
      controller.signal.removeEventListener('abort', onAbort)
      if (timer) clearTimeout(timer)
    }
  }

  /** One background pass: expired leases, due watched providers, due trend polls, and crossed resets. */
  async tick(): Promise<void> {
    if (this.stopped) return
    const now = this.now()

    // 1. Prune expired watch leases and refresh due watched providers.
    for (const [id, until] of this.leases) if (until <= now) this.leases.delete(id)
    if (this.nextWatchAt !== null && now >= this.nextWatchAt) {
      if (this.leases.size) {
        this.nextWatchAt = now + USAGE_WATCH_EVERY_MS
        await Promise.all([...this.leases.keys()].map((id) => this.ensureFresh(id, { asPage: true, allowOnRequestOnly: false })))
      } else {
        this.nextWatchAt = null
      }
    }

    // 2. Refresh once (debounced) any watched/cached window that crossed its `resetsAt`.
    const debounce = this.resetDebounceMs()
    for (const [id, resetAt] of [...this.pendingResets]) {
      if (!this.canAutoRefreshReset(id)) continue
      if (now >= resetAt + debounce) {
        this.pendingResets.delete(id)
        this.refreshedResets.set(id, resetAt)
        await this.ensureFresh(id, { force: true, asPage: true, allowOnRequestOnly: true })
      }
    }

    // 3. Idle 15-minute trend poll (skips signedOut, onRequestOnly, and an api_key without a spending history).
    if (this.polling && this.nextPollAt !== null && now >= this.nextPollAt) {
      this.nextPollAt = now + LIMIT_POLL_EVERY_MS
      await this.pollTrends()
    }

    this.scheduleNext()
  }

  /**
   * Runs one idle trend-poll round, skipping signed-out and `onRequestOnly` providers. An API key is read only for its
   * spending history, and less often than a plan's limits.
   */
  async pollTrends(): Promise<void> {
    if (this.stopped || this.pollRunning) return
    this.pollRunning = true
    try {
      for (const slot of this.deps.slots()) {
        if (this.stopped) return
        if (slot.signedOut || slot.onRequestOnly) continue
        const spend = this.deps.tracksSpend?.(slot.id) === true
        if (slot.authType === 'api_key' && !spend) continue
        const recorded = spend ? 0 : await this.deps.lastTrendReadAt?.(slot.id)
        if (recorded === undefined) continue
        if (this.now() - Math.max(recorded, this.keptAt(slot.id) ?? 0) < (spend ? SPEND_POLL_EVERY_MS : LIMIT_POLL_EVERY_MS)) continue
        await this.ensureFresh(slot.id, { force: true, allowOnRequestOnly: false }).catch(() => undefined)
      }
    } catch {
      // A round that failed is tried again at the next one.
    } finally {
      this.pollRunning = false
    }
  }

  /** Reschedules the single background timer for the earliest due task. */
  private scheduleNext(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.stopped) return
    let earliest: number | undefined
    const consider = (at: number | null) => {
      if (at === null) return
      if (earliest === undefined || at < earliest) earliest = at
    }
    if (this.leases.size) consider(this.nextWatchAt)
    if (this.polling) consider(this.nextPollAt)
    const debounce = this.resetDebounceMs()
    for (const [id, resetAt] of this.pendingResets) {
      if (this.canAutoRefreshReset(id)) consider(resetAt + debounce)
    }
    if (earliest === undefined) return
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, earliest - this.now()))
    this.timer = setTimeout(() => {
      this.timer = null
      void this.tick()
    }, delay)
    this.timer.unref?.()
  }
}

/** Every provider the usage page shows, before any is read. */
export function usageSlotList(mms: MmsProfileServices): Array<Omit<UsageSlot, 'cached' | 'cachedAt'>> {
  // Claude turned off in Settings is not shown either.
  const claudeOn = !mms.providerInstances?.isDisabled?.('claude')
  const claude = claudeOn && mms.claudeSubscription.configured()
    ? [{ id: CLAUDE_USAGE_ID, label: 'Claude subscription', instanceId: 'claude', previewAccounts: true as const }]
    : []
  return [
    ...mms.providerAccess.usageSlots(),
    ...claude,
    ...(mms.harness?.instances.usageSlots({ kind: 'device' }) ?? [])
  ]
}

/** Keeps a reading's 5-hour and weekly limits for their trends; one that cannot be kept never fails the read. */
export function recordLimitReading(mms: MmsProfileServices, usage: ProviderUsage): void {
  // Claude's limits count only as the CLI API proxy reads them (its sign-ins are the proxy's too).
  if (usage.id === CLAUDE_USAGE_ID && !usage.proxy && !usage.accounts?.length) return
  try {
    void limitReadings(mms.getProfileHomeDir()).record(usage).catch(() => undefined)
  } catch {
    // No profile folder (a test's services): nothing to keep it in.
  }
}

const stores = new WeakMap<object, UsageStore>()

function makeProfileStore(mms: MmsProfileServices): UsageStore {
  return new UsageStore({
    slots: () => usageSlotList(mms),
    readProvider: async (providerId, _signal) => {
      if (providerId === CLAUDE_USAGE_ID) {
        if (mms.providerInstances?.isDisabled?.('claude')) return undefined
        const claude = mms.claudeSubscription
        await claude.status()
        return claude.configured() ? claude.getUsage(mms.worktrees.getRepoRoot()) : undefined
      }
      const slot = mms.harness?.instances.usageSlots({ kind: 'device' }).find((entry) => entry.id === providerId)
      const listed = slot ?? mms.providerAccess.usageSlots().find((entry) => entry.id === providerId)
      if (!listed) return undefined
      return slot ? mms.harness!.instances.usageFor({ kind: 'device' }, providerId) : mms.providerAccess.usageFor(providerId)
    },
    readClaudePreview: async (signal) => {
      if (mms.providerInstances?.isDisabled?.('claude')) return undefined
      return mms.claudeSubscription.usageAccountsPreview(signal)
    },
    readClaudeAccount: async (accountId, signal) => {
      if (mms.providerInstances?.isDisabled?.('claude')) return undefined
      return mms.claudeSubscription.usageAccount(accountId, signal)
    },
    recordLimit: (usage) => recordLimitReading(mms, usage),
    lastTrendReadAt: (providerId) => limitReadings(mms.getProfileHomeDir()).lastReadAt(providerId),
    tracksSpend
  })
}

/** The profile's single usage store, created on first use. */
export function usageStore(owner: object): UsageStore {
  let store = stores.get(owner)
  if (!store) stores.set(owner, (store = makeProfileStore(owner as MmsProfileServices)))
  return store
}

/** The last reading of a provider, dated when it was read (unless it already carries an older date). */
export function cachedUsage(owner: object, id: string): ProviderUsage | undefined {
  return usageStore(owner).cached(id)
}

/** Keeps a provider's fresh reading on the profile's store. */
export function keepUsage(owner: object, usage: ProviderUsage, now?: number): void {
  usageStore(owner).keep(usage, now)
}

/** Calls `listener` with the provider's id each time a reading is kept or invalidated. */
export function onUsageKept(owner: object, listener: KeptListener): () => void {
  return usageStore(owner).onKept(listener)
}
