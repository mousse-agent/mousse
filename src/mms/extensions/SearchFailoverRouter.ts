/**
 * Profile-owned search provider configuration (`<extensionsRoot>/search-config.json`) and ordered failover router.
 *
 * Implements Mousse's search failover rules (Rules 2–9):
 * - Persists the profile's selected search mode (`legacy`, `free`, or `extension`) atomically.
 * - Default for unconfigured profiles is `legacy` so existing users keep their current search setup until opting in.
 * - Uninstalling the selected search extension transitions to `free` (never reactivating an old legacy paid key).
 * - Takes one ordered snapshot of enabled keys per query and tries each at most once within the paid deadline (Rule 4).
 * - Rechecks live key access, availability and permissions right before each attempt (Rules 2, 4).
 * - Stops paid attempts on `timeout`, `rate_limited`, `transient`, `invalid_request`, `cancelled`, or `revoked` (Rule 6).
 * - Reserves part of the remaining call deadline for the free route when fallback is enabled (Rule 8).
 * - Respects `fallbackToFree: false` (default for `local: true` providers) even when the extension is offline (Rule 7).
 * - Delegates free fallback strictly to a keyless callback that never touches saved credentials.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { formatExtensionSearchResults, scrubSearchSecrets } from '../../shared/extensions/search'
import type { InstalledExtensionRecord, SearchProviderSelection } from '../../shared/extensions/types'
import type { WebSearchExtensionRoute, WebSearchFreeResult, WebToolResult } from '../orchestrator/WebTools'
import type { ExtensionKeyPool } from './ExtensionKeyPool'
import type { ExtensionSearchService, ExtensionSearchTarget, WebSearchCallerContext } from './ExtensionSearchService'
import { writeJsonAtomic, type ExtensionStateStore } from './ExtensionStateStore'
import { searchProviderKey, type SearchAvailabilityStore } from './SearchAvailabilityStore'

const DEFAULT_TOTAL_BUDGET_MS = 25_000
const MAX_FREE_RESERVE_MS = 4_000
const FREE_RESERVE_FRACTION = 0.35

interface SearchConfigFile {
  schemaVersion: 1
  selection: SearchProviderSelection
}

export interface SearchFailoverRouterOptions {
  /** Directory holding `search-config.json` (typically `<profile>/extensions`). */
  root: string
  store: Pick<ExtensionStateStore, 'getInstalled'>
  keyPool: ExtensionKeyPool
  availability: SearchAvailabilityStore
  searchService: Pick<ExtensionSearchService, 'authorize' | 'resolveProvider' | 'search'>
  now?: () => number
}

export interface SearchFailoverQueryInput {
  query: string
  numResults: number
  maxChars: number
  type?: 'auto' | 'fast' | 'deep'
  livecrawl?: 'fallback' | 'preferred'
}

export type FreeSearchRunner = (deadlineAt?: number) => Promise<WebSearchFreeResult>

const WEB_SEARCH_DISABLED_TEXT = 'Tool "web_search" is disabled in Settings → Skills & MCP.'

function loadConfigSync(filePath: string): SearchProviderSelection {
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (error) {
    // Missing config means an unmigrated profile (`legacy`); an unreadable existing file fails safe to keyless `free`.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { mode: 'legacy' } : { mode: 'free' }
  }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { mode: 'free' }
    const sel = (parsed as Partial<SearchConfigFile>).selection
    if (!sel || typeof sel !== 'object' || Array.isArray(sel)) return { mode: 'free' }
    if (sel.mode === 'legacy') return { mode: 'legacy' }
    if (sel.mode === 'free') return { mode: 'free' }
    if (sel.mode === 'extension' && typeof sel.extensionId === 'string' && sel.extensionId && typeof sel.providerId === 'string' && sel.providerId) {
      return {
        mode: 'extension',
        extensionId: sel.extensionId,
        providerId: sel.providerId,
        ...(typeof sel.fallbackToFree === 'boolean' ? { fallbackToFree: sel.fallbackToFree } : {})
      }
    }
    return { mode: 'free' }
  } catch {
    return { mode: 'free' }
  }
}

/**
 * Reserves part of the remaining call deadline for the keyless free route when fallback is enabled (Rule 8).
 * Returns how many ms to reserve so a hung paid key still leaves room for free search within a 15 s (or partly spent)
 * bot turn.
 */
export function computeFreeFallbackReserveMs(totalRemainingMs: number, allowFreeFallback: boolean): number {
  if (!allowFreeFallback || totalRemainingMs <= 0) return 0
  return Math.min(MAX_FREE_RESERVE_MS, Math.max(1, Math.floor(totalRemainingMs * FREE_RESERVE_FRACTION)))
}

function installedProviderSpec(record: InstalledExtensionRecord | undefined, providerId: string) {
  return record?.manifest.contributes?.searchProviders?.find((item) => item.id === providerId)
}

export class SearchFailoverRouter implements WebSearchExtensionRoute {
  readonly configPath: string
  private readonly now: () => number
  private selection: SearchProviderSelection
  private persistChain: Promise<void> = Promise.resolve()

  constructor(private readonly options: SearchFailoverRouterOptions) {
    this.configPath = join(options.root, 'search-config.json')
    this.now = options.now ?? Date.now
    this.selection = loadConfigSync(this.configPath)
  }

  flush(): Promise<void> {
    return this.persistChain
  }

  getSelection(): SearchProviderSelection {
    return { ...this.selection }
  }

  async setSelection(selection: SearchProviderSelection): Promise<void> {
    const normalized: SearchProviderSelection =
      selection.mode === 'extension' && selection.extensionId && selection.providerId
        ? {
            mode: 'extension',
            extensionId: selection.extensionId,
            providerId: selection.providerId,
            ...(typeof selection.fallbackToFree === 'boolean' ? { fallbackToFree: selection.fallbackToFree } : {})
          }
        : selection.mode === 'free'
          ? { mode: 'free' }
          : { mode: 'legacy' }
    this.selection = normalized
    const snapshot: SearchConfigFile = { schemaVersion: 1, selection: normalized }
    const write = this.persistChain.then(
      () => writeJsonAtomic(this.configPath, snapshot),
      () => writeJsonAtomic(this.configPath, snapshot)
    )
    this.persistChain = write.catch(() => undefined)
    await write

    if (normalized.mode === 'extension' && normalized.extensionId && normalized.providerId) {
      const installed = this.options.store.getInstalled(normalized.extensionId)
      const isLocal = installedProviderSpec(installed, normalized.providerId)?.local === true
      const allowFreeFallback = normalized.fallbackToFree ?? !isLocal
      const pKey = searchProviderKey(normalized.extensionId, normalized.providerId)
      if (!allowFreeFallback && this.options.availability.getRouteStatus(pKey)?.usingFreeFallback) {
        await this.options.availability
          .recordRouteStatus(pKey, {
            activeRoute: pKey,
            usingFreeFallback: false
          })
          .catch(() => undefined)
      }
    }
  }

  /**
   * When the currently selected search extension is uninstalled, switch to the keyless `free` default so Mousse never
   * silently reactivates a legacy paid key.
   */
  async onExtensionUninstalled(extensionId: string): Promise<void> {
    if (this.selection.mode === 'extension' && this.selection.extensionId === extensionId) {
      await this.setSelection({ mode: 'free' })
    }
  }

  selectedProvider(): ExtensionSearchTarget | undefined {
    if (this.selection.mode !== 'extension' || !this.selection.extensionId || !this.selection.providerId) {
      return undefined
    }
    return { extensionId: this.selection.extensionId, providerId: this.selection.providerId }
  }

  search(
    input: {
      target: ExtensionSearchTarget
      query: string
      numResults: number
      maxChars: number
      type?: 'auto' | 'fast' | 'deep'
      livecrawl?: 'fallback' | 'preferred'
    },
    caller: WebSearchCallerContext | undefined,
    signal?: AbortSignal
  ) {
    return this.options.searchService.search(input, caller, signal)
  }

  /**
   * Routes one `web_search` call according to the profile's saved selection.
   * Returns `undefined` in `legacy` mode so `WebTools` keeps unmigrated profiles on their existing behavior.
   */
  async execute(
    input: SearchFailoverQueryInput,
    caller: WebSearchCallerContext | undefined,
    runFreeSearch: FreeSearchRunner,
    signal?: AbortSignal
  ): Promise<WebToolResult | undefined> {
    const selection = this.selection
    if (selection.mode === 'legacy') return undefined

    if (signal?.aborted) {
      return { text: 'Search was cancelled.', isError: true }
    }
    if (caller?.webSearchEnabled?.() === false) {
      return { text: WEB_SEARCH_DISABLED_TEXT, isError: true }
    }
    if (caller?.bot?.sharedGroup === true) {
      const refusal = caller.bot.stillHolds?.('web_search')
      if (refusal) return { text: refusal, isError: true }
      const free = await runFreeSearch(caller.deadlineAt)
      return free.result
    }

    if (selection.mode === 'free') {
      const refusal = caller?.bot?.stillHolds?.('web_search')
      if (refusal) return { text: refusal, isError: true }
      const free = await runFreeSearch(caller?.deadlineAt)
      await this.options.availability
        .recordRouteStatus('free', {
          activeRoute: 'free',
          usingFreeFallback: false,
          ...(free.engine ? { lastEngine: free.engine } : {})
        })
        .catch(() => undefined)
      return free.result
    }

    const extensionId = selection.extensionId!
    const providerId = selection.providerId!
    const target: ExtensionSearchTarget = { extensionId, providerId }
    const pKey = searchProviderKey(extensionId, providerId)

    const activeProvider = this.options.searchService.resolveProvider(extensionId, providerId)
    const installedRecord = this.options.store.getInstalled(extensionId)
    const installedSpec = installedProviderSpec(installedRecord, providerId)
    const isLocal = activeProvider?.local ?? installedSpec?.local === true
    const allowFreeFallback = selection.fallbackToFree ?? !isLocal
    const providerName = activeProvider?.name ?? installedSpec?.name ?? installedRecord?.manifest.name ?? extensionId

    const finishWithFreeFallback = async (reason: string, deadlineAt: number | undefined, secrets?: readonly string[]): Promise<WebToolResult> => {
      if (signal?.aborted) return { text: 'Search was cancelled.', isError: true }
      if (caller?.webSearchEnabled?.() === false) return { text: WEB_SEARCH_DISABLED_TEXT, isError: true }
      const botRefusal = caller?.bot?.stillHolds?.('web_search')
      if (botRefusal) return { text: botRefusal, isError: true }

      const safeReason = scrubSearchSecrets(reason, secrets)
      const free = await runFreeSearch(deadlineAt)
      await this.options.availability
        .recordRouteStatus(
          pKey,
          {
            activeRoute: pKey,
            usingFreeFallback: true,
            reason: safeReason,
            ...(free.engine ? { lastEngine: free.engine } : {})
          },
          secrets
        )
        .catch(() => undefined)
      return free.result
    }

    // Selected extension is disabled, failed, revoked, or not installed.
    if (!activeProvider || !installedRecord) {
      const botRefusal = caller?.bot?.stillHolds?.('web_search')
      if (botRefusal) return { text: botRefusal, isError: true }
      const reason = `${providerName} is currently unavailable.`
      if (allowFreeFallback) {
        return finishWithFreeFallback(reason, caller?.deadlineAt)
      }
      await this.options.availability
        .recordRouteStatus(pKey, {
          activeRoute: pKey,
          usingFreeFallback: false,
          reason
        })
        .catch(() => undefined)
      return { text: `${reason} Fallback to free search is off.`, isError: true }
    }

    // Check caller authorization before inspecting or consuming any paid key (Rules 1 & 2).
    const initialAuth = await this.options.searchService.authorize(extensionId, caller)
    if (!initialAuth.allowed) {
      if (initialAuth.reason === 'web_permission_denied') {
        return { text: initialAuth.refusal ?? 'Web search is not permitted for this turn.', isError: true }
      }
      const reason = `${providerName} is not enabled for this search.`
      if (allowFreeFallback) {
        return finishWithFreeFallback(reason, caller?.deadlineAt)
      }
      return { text: `${reason} Fallback to free search is off.`, isError: true }
    }

    const startNow = this.now()
    const effectiveDeadlineAt = caller?.deadlineAt ?? startNow + DEFAULT_TOTAL_BUDGET_MS
    const totalRemainingMs = effectiveDeadlineAt - startNow
    if (totalRemainingMs <= 0) {
      return { text: 'Search timed out before sending.', isError: true }
    }

    const freeReserveMs = computeFreeFallbackReserveMs(totalRemainingMs, allowFreeFallback)
    const paidDeadlineAt = effectiveDeadlineAt - freeReserveMs
    const paidCaller: WebSearchCallerContext | undefined = caller
      ? { ...caller, deadlineAt: paidDeadlineAt }
      : undefined

    // Case 1: Keyless / non-key-pool search provider (e.g., local SearXNG or single-backend extension).
    if (!activeProvider.keyPool) {
      const paidRemainingMs = Math.floor(paidDeadlineAt - this.now())
      if (paidRemainingMs <= 0) {
        if (allowFreeFallback) {
          return finishWithFreeFallback('Search deadline reached before contacting provider.', caller?.deadlineAt)
        }
        return { text: 'Search timed out before sending.', isError: true }
      }
      const dispatched = await this.options.searchService.search(
        {
          target,
          query: input.query,
          numResults: input.numResults,
          maxChars: input.maxChars,
          ...(input.type ? { type: input.type } : {}),
          ...(input.livecrawl ? { livecrawl: input.livecrawl } : {}),
          timeoutMs: paidRemainingMs
        },
        paidCaller,
        signal
      )
      if (dispatched.status === 'cancelled' || dispatched.status === 'revoked') {
        return { text: dispatched.message, isError: true }
      }
      if (dispatched.status === 'denied') {
        return { text: dispatched.refusal ?? 'Search stopped because extension access changed.', isError: true }
      }
      if (dispatched.outcome.status === 'ok') {
        await this.options.availability
          .recordRouteStatus(pKey, {
            activeRoute: pKey,
            usingFreeFallback: false,
            lastEngine: dispatched.outcome.engine ?? providerId
          })
          .catch(() => undefined)
        return { text: formatExtensionSearchResults(dispatched.outcome.results, input.maxChars) }
      }
      if (dispatched.outcome.kind === 'invalid_request') {
        return { text: dispatched.outcome.message, isError: true }
      }
      if (allowFreeFallback) {
        return finishWithFreeFallback(dispatched.outcome.message, caller?.deadlineAt)
      }
      await this.options.availability
        .recordRouteStatus(pKey, {
          activeRoute: pKey,
          usingFreeFallback: false,
          reason: dispatched.outcome.message
        })
        .catch(() => undefined)
      return { text: dispatched.outcome.message, isError: true }
    }

    // Case 2: Ordered multi-key pool provider (e.g., Exa, Parallel).
    const keyPoolSlot = activeProvider.keyPool
    const snapshot = this.options.keyPool.snapshotEligibleKeys(installedRecord, keyPoolSlot)
    if (snapshot.length === 0) {
      const reason = `No API keys are enabled for ${providerName}.`
      if (allowFreeFallback) {
        return finishWithFreeFallback(reason, caller?.deadlineAt)
      }
      await this.options.availability
        .recordRouteStatus(pKey, {
          activeRoute: pKey,
          usingFreeFallback: false,
          reason
        })
        .catch(() => undefined)
      return { text: `${reason} Fallback to free search is off.`, isError: true }
    }

    const usedSecrets: string[] = []
    let lastErrorMessage: string | undefined
    let firstSkipReason: string | undefined

    // Rule 4: try each snapshotted key at most once in order within the paid deadline.
    for (const candidate of snapshot) {
      if (signal?.aborted) {
        return { text: 'Search was cancelled.', isError: true }
      }
      const paidRemainingMs = Math.floor(paidDeadlineAt - this.now())
      if (paidRemainingMs <= 0) {
        lastErrorMessage ??= 'Search timed out before receiving a paid result.'
        break
      }

      // Recheck live record & key access right before attempting (Rule 2).
      const liveRecord = this.options.store.getInstalled(extensionId)
      if (!liveRecord) {
        return { text: 'Search stopped because the extension was removed.', isError: true }
      }
      const liveKey = this.options.keyPool.getLiveKey(liveRecord, keyPoolSlot, candidate.id)
      if (!liveKey) {
        continue
      }

      const decision = this.options.availability.acquireAttempt(pKey, liveKey.id, liveKey.revision)
      if (decision.action === 'skip') {
        firstSkipReason ??= decision.reason
        continue
      }

      usedSecrets.push(liveKey.secret)
      try {
        const dispatched = await this.options.searchService.search(
          {
            target,
            query: input.query,
            numResults: input.numResults,
            maxChars: input.maxChars,
            ...(input.type ? { type: input.type } : {}),
            ...(input.livecrawl ? { livecrawl: input.livecrawl } : {}),
            credential: { keyId: liveKey.id, secret: liveKey.secret },
            assertKeyReady: () => {
              const latest = this.options.store.getInstalled(extensionId)
              if (!latest) return 'revoked'
              const current = this.options.keyPool.getLiveKey(latest, keyPoolSlot, liveKey.id)
              if (!current || current.revision !== liveKey.revision) return 'revoked'
              if (!this.options.availability.isStillAvailable(pKey, liveKey.id, liveKey.revision, decision.isProbe)) {
                return 'unavailable'
              }
              return 'ok'
            },
            timeoutMs: paidRemainingMs
          },
          paidCaller,
          signal
        )

        if (dispatched.status === 'revoked' && dispatched.reason === 'key_unavailable') {
          firstSkipReason ??= dispatched.message
          continue
        }
        if (dispatched.status === 'cancelled' || dispatched.status === 'revoked') {
          return { text: dispatched.message, isError: true }
        }
        if (dispatched.status === 'denied') {
          // Initial authorization already succeeded before entering the key loop; a denial now means access was
          // revoked mid-search (Rule 2: end the operation immediately without free fallback).
          return { text: dispatched.refusal ?? 'Search stopped because extension access changed.', isError: true }
        }

        const latestRecord = this.options.store.getInstalled(extensionId)
        const currentRevision = latestRecord
          ? this.options.keyPool.getKeyRevision(latestRecord, keyPoolSlot, liveKey.id)
          : undefined

        await this.options.availability
          .recordOutcome({
            providerKey: pKey,
            keyId: liveKey.id,
            attemptRevision: liveKey.revision,
            currentRevision,
            outcome: dispatched.outcome,
            scrubSecrets: usedSecrets
          })
          .catch(() => undefined)

        if (dispatched.outcome.status === 'ok') {
          await this.options.availability
            .recordRouteStatus(
              pKey,
              {
                activeRoute: pKey,
                usingFreeFallback: false,
                lastEngine: dispatched.outcome.engine ?? providerId
              },
              usedSecrets
            )
            .catch(() => undefined)
          return { text: formatExtensionSearchResults(dispatched.outcome.results, input.maxChars) }
        }

        lastErrorMessage = dispatched.outcome.message

        // Rule 6: invalid_request stops immediately without retrying keys or falling back.
        if (dispatched.outcome.kind === 'invalid_request') {
          return { text: dispatched.outcome.message, isError: true }
        }
        // Rule 6: timeout may have incurred a charge, rate_limited may be shared — skip further paid attempts.
        if (
          dispatched.outcome.kind === 'timeout' ||
          dispatched.outcome.kind === 'rate_limited' ||
          dispatched.outcome.kind === 'transient'
        ) {
          break
        }
        // `key_exhausted`, `scope_exhausted`, `auth_invalid`: continue to next eligible key in order.
      } finally {
        decision.release()
      }
    }

    const fallbackReason = lastErrorMessage ?? firstSkipReason ?? `All configured keys for ${providerName} are unavailable.`
    if (allowFreeFallback) {
      return finishWithFreeFallback(fallbackReason, caller?.deadlineAt, usedSecrets)
    }

    await this.options.availability
      .recordRouteStatus(
        pKey,
        {
          activeRoute: pKey,
          usingFreeFallback: false,
          reason: fallbackReason
        },
        usedSecrets
      )
      .catch(() => undefined)
    return { text: scrubSearchSecrets(fallbackReason, usedSecrets), isError: true }
  }
}
