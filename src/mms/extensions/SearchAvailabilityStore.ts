/**
 * Persistent per-profile key availability and search route status ledger (`<extensionsRoot>/search-availability.json`).
 *
 * Independent of extension processes so availability survives thread changes and app restarts (Rule 3). Enforces:
 * - Indexing by `(providerKey, keyId, revision)` so a late failure from a replaced key cannot disable its replacement.
 * - Verified shared scope exhaustion only when the provider supplies an explicit `scopeId` (Rule 5: never infer team
 *   membership from key order or a generic payment error).
 * - Provider-level rate-limit cooldown so sibling keys are not cycled to bypass a shared rate limit (Rule 6).
 * - Single-flight probing after an explicit reset time, conservative delay, or user-triggered **Check again** (Rule 9).
 * - Zero raw secrets persisted or returned in status/reasons (Rule 3).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { scrubSearchSecrets, type ExtensionSearchOutcome } from '../../shared/extensions/search'
import type {
  SearchKeyAvailabilityState,
  SearchKeyAvailabilityView,
  SearchProviderRouteStatus
} from '../../shared/extensions/types'
import { writeJsonAtomic } from './ExtensionStateStore'

export const DEFAULT_EXHAUSTION_RETRY_MS = 15 * 60 * 1000
export const DEFAULT_RATE_LIMIT_MS = 30 * 1000
const MAX_REASON_CHARS = 300

interface PersistedKeyRecord {
  revision: number
  state: SearchKeyAvailabilityState
  reason?: string
  scopeId?: string
  retryAt?: string
  probeRequested?: boolean
  updatedAt: string
}

interface PersistedScopeRecord {
  state: 'exhausted'
  reason?: string
  retryAt?: string
  updatedAt: string
}

interface PersistedProviderRecord {
  keys: Record<string, PersistedKeyRecord>
  scopes: Record<string, PersistedScopeRecord>
  rateLimitUntil?: string
  rateLimitReason?: string
  routeStatus?: SearchProviderRouteStatus
}

interface SearchAvailabilityFile {
  schemaVersion: 1
  providers: Record<string, PersistedProviderRecord>
}

export type KeyAttemptDecision =
  | {
      action: 'use'
      isProbe: boolean
      release: () => void
    }
  | {
      action: 'skip'
      why: 'exhausted' | 'scope_exhausted' | 'rate_limited' | 'invalid' | 'probe_in_flight'
      reason: string
      retryAt?: string
    }

export interface SearchAvailabilityStoreOptions {
  /** Directory holding `search-availability.json` (typically `<profile>/extensions`). */
  root: string
  now?: () => number
  /** Conservative delay before one shared probe when provider gives no `resetAt` (default 15 min). */
  exhaustionRetryMs?: number
  /** Bounded backoff when provider reports `rate_limited` with no `retryAfterMs` (default 30 s). */
  defaultRateLimitMs?: number
}

export function searchProviderKey(extensionId: string, providerId: string): string {
  return `${extensionId}:${providerId}`
}

function emptyProvider(): PersistedProviderRecord {
  return { keys: {}, scopes: {} }
}

function cleanReason(message: string | undefined, secrets?: readonly string[]): string | undefined {
  if (!message) return undefined
  const scrubbed = scrubSearchSecrets(message.replace(/[\r\n]+/g, ' ').trim(), secrets).slice(0, MAX_REASON_CHARS)
  return scrubbed || undefined
}

function parseTimestamp(iso: string | undefined): number | undefined {
  if (!iso) return undefined
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : undefined
}

function loadSync(filePath: string): SearchAvailabilityFile {
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { schemaVersion: 1, providers: {} }
    }
    const obj = parsed as Partial<SearchAvailabilityFile>
    if (obj.schemaVersion !== 1 || !obj.providers || typeof obj.providers !== 'object' || Array.isArray(obj.providers)) {
      return { schemaVersion: 1, providers: {} }
    }
    const providers: Record<string, PersistedProviderRecord> = {}
    for (const [providerKey, entry] of Object.entries(obj.providers)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const row = entry as Partial<PersistedProviderRecord>
      providers[providerKey] = {
        keys: row.keys && typeof row.keys === 'object' && !Array.isArray(row.keys) ? { ...row.keys } : {},
        scopes: row.scopes && typeof row.scopes === 'object' && !Array.isArray(row.scopes) ? { ...row.scopes } : {},
        ...(typeof row.rateLimitUntil === 'string' ? { rateLimitUntil: row.rateLimitUntil } : {}),
        ...(typeof row.rateLimitReason === 'string' ? { rateLimitReason: row.rateLimitReason } : {}),
        ...(row.routeStatus && typeof row.routeStatus === 'object' ? { routeStatus: { ...row.routeStatus } } : {})
      }
    }
    return { schemaVersion: 1, providers }
  } catch {
    return { schemaVersion: 1, providers: {} }
  }
}

export class SearchAvailabilityStore {
  readonly filePath: string
  private readonly now: () => number
  private readonly exhaustionRetryMs: number
  private readonly defaultRateLimitMs: number
  private data: SearchAvailabilityFile
  /** In-memory single-flight probe locks (never persisted): lockKey -> owner symbol. */
  private readonly activeProbes = new Map<string, symbol>()
  private persistChain: Promise<void> = Promise.resolve()

  constructor(options: SearchAvailabilityStoreOptions) {
    this.filePath = join(options.root, 'search-availability.json')
    this.now = options.now ?? Date.now
    this.exhaustionRetryMs = Math.max(1, Math.floor(options.exhaustionRetryMs ?? DEFAULT_EXHAUSTION_RETRY_MS))
    this.defaultRateLimitMs = Math.max(1, Math.floor(options.defaultRateLimitMs ?? DEFAULT_RATE_LIMIT_MS))
    this.data = loadSync(this.filePath)
  }

  /** Waits for any queued atomic disk writes to finish. */
  flush(): Promise<void> {
    return this.persistChain
  }

  private schedulePersist(): Promise<void> {
    const snapshot: SearchAvailabilityFile = structuredClone(this.data)
    const write = this.persistChain.then(
      () => writeJsonAtomic(this.filePath, snapshot),
      () => writeJsonAtomic(this.filePath, snapshot)
    )
    this.persistChain = write.catch(() => undefined)
    return write
  }

  private providerOf(providerKey: string): PersistedProviderRecord {
    let provider = this.data.providers[providerKey]
    if (!provider) {
      provider = emptyProvider()
      this.data.providers[providerKey] = provider
    }
    return provider
  }

  /**
   * Checks whether the provider is in an active provider-wide rate-limit cooldown.
   * Returns `undefined` when searches may proceed (including when a key has an explicit **Check again** probe).
   */
  getProviderRateLimit(
    providerKey: string,
    hasProbeRequested = false
  ): { until: string; reason: string } | undefined {
    const provider = this.data.providers[providerKey]
    if (!provider?.rateLimitUntil) return undefined
    if (hasProbeRequested) return undefined
    const untilMs = parseTimestamp(provider.rateLimitUntil)
    if (untilMs === undefined || this.now() >= untilMs) return undefined
    return {
      until: provider.rateLimitUntil,
      reason: provider.rateLimitReason ?? 'Rate limited by provider.'
    }
  }

  /** Whether any key in `providerKey` currently has a user-requested **Check again** probe pending. */
  hasProbeRequested(providerKey: string, eligibleKeyIds?: readonly string[]): boolean {
    const provider = this.data.providers[providerKey]
    if (!provider) return false
    const ids = eligibleKeyIds ?? Object.keys(provider.keys)
    return ids.some((keyId) => provider.keys[keyId]?.probeRequested === true)
  }

  /**
   * Decides whether a key `(providerKey, keyId, revision)` may be tried right now.
   * Acquires a single-flight in-memory probe lock when retrying an exhausted/rate-limited key or scope so concurrent
   * threads never fire duplicate probes (Rule 9). Callers MUST invoke `decision.release()` in a `finally` block.
   */
  acquireAttempt(providerKey: string, keyId: string, revision: number): KeyAttemptDecision {
    const nowMs = this.now()
    const provider = this.data.providers[providerKey]
    const record = provider?.keys[keyId]

    // A replaced key (higher revision) starts clean and is never blocked by an older revision's state (Rule 3).
    const activeRecord = record && record.revision === revision ? record : undefined
    const verifiedScope = activeRecord?.scopeId ? provider?.scopes[activeRecord.scopeId] : undefined
    const probeRequested = activeRecord?.probeRequested === true

    // Provider-level shared rate limit blocks all keys until retry window passes (Rule 6), unless explicitly probed
    // or the window has elapsed (where one shared probe checks recovery).
    const providerRateUntil = parseTimestamp(provider?.rateLimitUntil)
    const providerRateActive = providerRateUntil !== undefined && nowMs < providerRateUntil
    if (providerRateActive && !probeRequested) {
      return {
        action: 'skip',
        why: 'rate_limited',
        reason: provider?.rateLimitReason ?? 'Rate limited by provider.',
        retryAt: provider?.rateLimitUntil
      }
    }

    // Invalid key stays disabled until corrected (Rule 6), unless user explicitly clicked Check again.
    if (activeRecord?.state === 'invalid') {
      if (!probeRequested) {
        return {
          action: 'skip',
          why: 'invalid',
          reason: activeRecord.reason ?? 'API key was rejected by the provider.'
        }
      }
      return this.tryAcquireProbeLock(providerKey, [`key:${keyId}`], activeRecord.reason ?? 'API key check in progress.')
    }

    // Verified shared scope exhaustion (Rule 5): only applies when this key has a verified matching `scopeId`.
    if (verifiedScope?.state === 'exhausted') {
      const scopeRetryMs = parseTimestamp(verifiedScope.retryAt)
      const due = probeRequested || (scopeRetryMs !== undefined && nowMs >= scopeRetryMs)
      if (!due) {
        return {
          action: 'skip',
          why: 'scope_exhausted',
          reason: verifiedScope.reason ?? 'Shared account budget exhausted.',
          ...(verifiedScope.retryAt ? { retryAt: verifiedScope.retryAt } : {})
        }
      }
      return this.tryAcquireProbeLock(
        providerKey,
        [`scope:${activeRecord!.scopeId}`, `key:${keyId}`],
        verifiedScope.reason ?? 'Shared account budget check in progress.'
      )
    }

    // Per-key exhaustion or rate limit.
    if (activeRecord && (activeRecord.state === 'exhausted' || activeRecord.state === 'rate_limited')) {
      const retryMs = parseTimestamp(activeRecord.retryAt)
      const due = probeRequested || (retryMs !== undefined && nowMs >= retryMs)
      if (!due) {
        return {
          action: 'skip',
          why: activeRecord.state === 'rate_limited' ? 'rate_limited' : 'exhausted',
          reason: activeRecord.reason ?? (activeRecord.state === 'rate_limited' ? 'Rate limited by provider.' : 'Key budget exhausted.'),
          ...(activeRecord.retryAt ? { retryAt: activeRecord.retryAt } : {})
        }
      }
      return this.tryAcquireProbeLock(
        providerKey,
        [`key:${keyId}`],
        activeRecord.reason ?? 'Key availability check in progress.'
      )
    }

    // Provider rate-limit expired (or was overridden by probe): coordinate one shared probe before reopening traffic.
    if (provider?.rateLimitUntil) {
      return this.tryAcquireProbeLock(
        providerKey,
        ['provider:rate_limit', `key:${keyId}`],
        provider.rateLimitReason ?? 'Rate limit check in progress.'
      )
    }

    return { action: 'use', isProbe: false, release: () => undefined }
  }

  private tryAcquireProbeLock(providerKey: string, subKeys: string[], busyReason: string): KeyAttemptDecision {
    const fullKeys = subKeys.map((sub) => `${providerKey}\0${sub}`)
    for (const fullKey of fullKeys) {
      if (this.activeProbes.has(fullKey)) {
        return { action: 'skip', why: 'probe_in_flight', reason: busyReason }
      }
    }
    const token = Symbol('probe')
    for (const fullKey of fullKeys) this.activeProbes.set(fullKey, token)
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      for (const fullKey of fullKeys) {
        if (this.activeProbes.get(fullKey) === token) this.activeProbes.delete(fullKey)
      }
    }
    return { action: 'use', isProbe: true, release }
  }

  /**
   * Records a completed attempt's outcome against `(providerKey, keyId, attemptRevision)`.
   * Enforces Rule 3's revision fence: if the key has since been replaced (`currentRevision > attemptRevision`), a late
   * failure from the old revision is discarded and cannot disable its replacement.
   */
  async recordOutcome(params: {
    providerKey: string
    keyId: string
    attemptRevision: number
    currentRevision?: number
    outcome: ExtensionSearchOutcome
    scrubSecrets?: readonly string[]
  }): Promise<void> {
    const { providerKey, keyId, attemptRevision, currentRevision, outcome, scrubSecrets } = params
    if (currentRevision !== undefined && attemptRevision < currentRevision) {
      return
    }
    const provider = this.providerOf(providerKey)
    const existing = provider.keys[keyId]
    if (existing && existing.revision > attemptRevision) {
      return
    }

    const nowMs = this.now()
    const nowIso = new Date(nowMs).toISOString()

    if (outcome.status === 'ok') {
      const scopeId = outcome.scopeId ?? (existing?.revision === attemptRevision ? existing.scopeId : undefined)
      provider.keys[keyId] = {
        revision: attemptRevision,
        state: 'available',
        ...(scopeId ? { scopeId } : {}),
        updatedAt: nowIso
      }
      if (scopeId) delete provider.scopes[scopeId]
      delete provider.rateLimitUntil
      delete provider.rateLimitReason
      await this.schedulePersist()
      return
    }

    const reason = cleanReason(outcome.message, scrubSecrets)
    const existingScopeId = existing?.revision === attemptRevision ? existing.scopeId : undefined
    const scopeId = outcome.scopeId ?? existingScopeId

    // Clear an already-expired provider rate-limit window once a non-rate-limited response proves traffic resumed.
    const rateUntilMs = parseTimestamp(provider.rateLimitUntil)
    if (outcome.kind !== 'rate_limited' && rateUntilMs !== undefined && nowMs >= rateUntilMs) {
      delete provider.rateLimitUntil
      delete provider.rateLimitReason
    }

    switch (outcome.kind) {
      case 'key_exhausted': {
        const retryAt = this.resolveRetryAt(nowMs, outcome.resetAt, this.exhaustionRetryMs)
        provider.keys[keyId] = {
          revision: attemptRevision,
          state: 'exhausted',
          ...(reason ? { reason } : {}),
          ...(scopeId ? { scopeId } : {}),
          retryAt,
          updatedAt: nowIso
        }
        await this.schedulePersist()
        return
      }
      case 'scope_exhausted': {
        const retryAt = this.resolveRetryAt(nowMs, outcome.resetAt, this.exhaustionRetryMs)
        provider.keys[keyId] = {
          revision: attemptRevision,
          state: 'exhausted',
          ...(reason ? { reason } : {}),
          ...(scopeId ? { scopeId } : {}),
          retryAt,
          updatedAt: nowIso
        }
        // Only mark a shared scope exhausted when the provider supplied a verified `scopeId` (Rule 5).
        if (outcome.scopeId) {
          provider.scopes[outcome.scopeId] = {
            state: 'exhausted',
            ...(reason ? { reason } : {}),
            retryAt,
            updatedAt: nowIso
          }
        }
        await this.schedulePersist()
        return
      }
      case 'auth_invalid': {
        provider.keys[keyId] = {
          revision: attemptRevision,
          state: 'invalid',
          ...(reason ? { reason } : {}),
          ...(scopeId ? { scopeId } : {}),
          updatedAt: nowIso
        }
        await this.schedulePersist()
        return
      }
      case 'rate_limited': {
        const delayMs =
          outcome.retryAfterMs !== undefined && outcome.retryAfterMs > 0
            ? outcome.retryAfterMs
            : this.defaultRateLimitMs
        const retryAt = this.resolveRetryAt(nowMs, outcome.resetAt, delayMs)
        provider.keys[keyId] = {
          revision: attemptRevision,
          state: 'rate_limited',
          ...(reason ? { reason } : {}),
          ...(scopeId ? { scopeId } : {}),
          retryAt,
          updatedAt: nowIso
        }
        provider.rateLimitUntil = retryAt
        if (reason) provider.rateLimitReason = reason
        await this.schedulePersist()
        return
      }
      case 'timeout':
      case 'transient':
      case 'invalid_request': {
        // Transient/timeout/bad-request errors do not permanently disable a key, but they clear any pending Check again
        // flag so a probe doesn't loop forever.
        if (existing && existing.revision === attemptRevision && existing.probeRequested) {
          delete existing.probeRequested
          existing.updatedAt = nowIso
          await this.schedulePersist()
        }
        return
      }
    }
  }

  private resolveRetryAt(nowMs: number, explicitResetAt: string | undefined, fallbackDelayMs: number): string {
    const parsed = parseTimestamp(explicitResetAt)
    if (parsed !== undefined && parsed > nowMs) {
      return new Date(parsed).toISOString()
    }
    return new Date(nowMs + fallbackDelayMs).toISOString()
  }

  /**
   * User-triggered **Check again** (Rule 9): allows the next search to run one shared probe against `keyId` even if
   * its retry window has not elapsed yet.
   */
  async requestProbe(providerKey: string, keyId: string, revision: number): Promise<void> {
    const provider = this.providerOf(providerKey)
    const existing = provider.keys[keyId]
    const nowIso = new Date(this.now()).toISOString()
    if (!existing || existing.revision < revision) {
      provider.keys[keyId] = {
        revision,
        state: 'available',
        probeRequested: true,
        updatedAt: nowIso
      }
    } else {
      existing.probeRequested = true
      existing.updatedAt = nowIso
    }
    await this.schedulePersist()
  }

  /** Resets availability for a replaced key (bumped revision), clearing stale errors and verified scope links. */
  async resetKeyForRevision(providerKey: string, keyId: string, newRevision: number): Promise<void> {
    const provider = this.providerOf(providerKey)
    provider.keys[keyId] = {
      revision: newRevision,
      state: 'available',
      updatedAt: new Date(this.now()).toISOString()
    }
    // Clear provider rate-limit block if it was held only by a prior bad/throttled key so the new key can try.
    delete provider.rateLimitUntil
    delete provider.rateLimitReason
    await this.schedulePersist()
  }

  /** Removes persisted availability for a deleted key. */
  async removeKey(providerKey: string, keyId: string): Promise<void> {
    const provider = this.data.providers[providerKey]
    if (!provider || !(keyId in provider.keys)) return
    delete provider.keys[keyId]
    await this.schedulePersist()
  }

  /** Records the last route status (whether free fallback answered, why, and which engine) for Settings UI. */
  async recordRouteStatus(
    providerKey: string,
    status: Omit<SearchProviderRouteStatus, 'updatedAt'>,
    scrubSecrets?: readonly string[]
  ): Promise<void> {
    const provider = this.providerOf(providerKey)
    const reason = cleanReason(status.reason, scrubSecrets)
    const lastEngine = cleanReason(status.lastEngine, scrubSecrets)
    provider.routeStatus = {
      activeRoute: status.activeRoute,
      usingFreeFallback: status.usingFreeFallback,
      ...(reason ? { reason } : {}),
      ...(lastEngine ? { lastEngine } : {}),
      updatedAt: new Date(this.now()).toISOString()
    }
    await this.schedulePersist()
  }

  /** Public view of one key's availability (respecting revision and verified scope exhaustion; zero secrets). */
  getKeyView(providerKey: string, keyId: string, revision: number): SearchKeyAvailabilityView {
    const nowIso = new Date(this.now()).toISOString()
    const provider = this.data.providers[providerKey]
    const record = provider?.keys[keyId]
    if (!record || record.revision !== revision) {
      return { keyId, revision, state: 'available', updatedAt: nowIso }
    }
    const scope = record.scopeId ? provider?.scopes[record.scopeId] : undefined
    if (scope?.state === 'exhausted' && record.state === 'available') {
      return {
        keyId,
        revision,
        state: 'exhausted',
        ...(scope.reason ? { reason: scope.reason } : {}),
        scopeId: record.scopeId,
        ...(scope.retryAt ? { retryAt: scope.retryAt } : {}),
        ...(record.probeRequested ? { probeRequested: true } : {}),
        updatedAt: scope.updatedAt
      }
    }
    return {
      keyId,
      revision: record.revision,
      state: record.state,
      ...(record.reason ? { reason: record.reason } : {}),
      ...(record.scopeId ? { scopeId: record.scopeId } : {}),
      ...(record.retryAt ? { retryAt: record.retryAt } : {}),
      ...(record.probeRequested ? { probeRequested: true } : {}),
      updatedAt: record.updatedAt
    }
  }

  /** Last recorded route status for a provider, if any. */
  getRouteStatus(providerKey: string): SearchProviderRouteStatus | undefined {
    const status = this.data.providers[providerKey]?.routeStatus
    return status ? { ...status } : undefined
  }

  /** Removes all persisted availability state for an extension (uninstall with removeData). */
  async forgetExtension(extensionId: string): Promise<void> {
    const prefix = `${extensionId}:`
    let changed = false
    for (const key of Object.keys(this.data.providers)) {
      if (key.startsWith(prefix)) {
        delete this.data.providers[key]
        changed = true
      }
    }
    for (const lockKey of [...this.activeProbes.keys()]) {
      if (lockKey.startsWith(prefix)) this.activeProbes.delete(lockKey)
    }
    if (changed) await this.schedulePersist()
  }
}
