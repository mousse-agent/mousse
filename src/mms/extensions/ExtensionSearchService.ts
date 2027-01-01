/**
 * Caller-scoped private search dispatcher (`mousse/search/v1`).
 *
 * Enforces Mousse's search authorization rules before connecting and again immediately before dispatching:
 * - Missing caller context fails closed (never authorizes an extension).
 * - Web search setting (`webSearchEnabled`) and bot web permission (`stillHolds('web_search')`) are checked first and
 *   rechecked before dispatch.
 * - Shared Groups (`bot.sharedGroup === true`) never route to an extension (permitted keyless web search only).
 * - Bots require web permission (`stillHolds`), turn grant (`bot.extensions`), live connection (`bot.extensionLive`),
 *   and active bridge eligibility. Bot-launched threads use their lineage bot AND still honor explicit thread mutes and
 *   explicit project disables.
 * - Threads resolve their actual project (`resolveThreadProject`, failing closed on unknown threads or unresolved
 *   project paths) and honor threadPolicy, project overrides, and thread mutes.
 * - Connects with caller-scoped accounts (`ExtensionMcpCaller`), binds the extension generation's lifetime signal,
 *   computes `params.timeoutMs` from remaining time right at dispatch, runs a synchronous `assertDispatchActive` fence
 *   immediately before `client.request`, distinguishes mid-connect revocation (`revoked`, ends the operation) from
 *   initial ineligibility (`denied`), scrubs secrets from results/URLs/errors, and validates/bounds responses.
 */
import type { BotAuthority } from '../../shared/bots/personal/authority'
import {
  EXTENSION_SEARCH_METHOD,
  EXTENSION_SEARCH_PROTOCOL_VERSION,
  validateExtensionSearchOutcome,
  type ExtensionSearchOutcome,
  type ExtensionSearchRequest
} from '../../shared/extensions/search'
import type { ExtensionRequestOptions, McpManager } from '../integrations/mcp/McpManager'
import { combineSignals, TimeoutError } from '../integrations/mcp/abortTimeout'
import { ExtensionTransportError, type ExtensionMcpCaller } from '../integrations/mcp/extensionTransport'
import type { ExtensionIntegrationBridge, ExtensionSearchProviderDescriptor } from './ExtensionIntegrationBridge'

export interface WebSearchCallerContext {
  threadId?: string
  projectId?: string | null
  projectPath?: string
  bot?: Pick<BotAuthority, 'botId' | 'extensions' | 'extensionLive' | 'stillHolds' | 'sharedGroup'>
  /** Live Settings -> Skills & MCP check for `web_search`; false denies both admission and mid-connect dispatch. */
  webSearchEnabled?: () => boolean
  /** Absolute epoch-ms deadline from ChatQuickCalls or caller budget. */
  deadlineAt?: number
}

export type ExtensionSearchDenialReason =
  | 'missing_context'
  | 'shared_group'
  | 'web_permission_denied'
  | 'unknown_thread'
  | 'unresolved_project'
  | 'extension_disabled'
  | 'bot_not_connected'
  | 'provider_unavailable'
  | 'generation_changed'
  | 'key_revoked'
  | 'key_unavailable'

export type ExtensionSearchAuthorization =
  | { allowed: true; mcpCaller: ExtensionMcpCaller }
  | { allowed: false; reason: ExtensionSearchDenialReason; refusal?: string }

export interface ExtensionSearchTarget {
  extensionId: string
  providerId: string
}

export interface ExtensionSearchCallInput {
  target: ExtensionSearchTarget
  query: string
  numResults: number
  maxChars: number
  type?: 'auto' | 'fast' | 'deep'
  livecrawl?: 'fallback' | 'preferred'
  credential?: { keyId: string; secret: string }
  /** Synchronous recheck of key access and availability immediately before dispatch (Rules 2 & 4). */
  assertKeyReady?: () => 'ok' | 'revoked' | 'unavailable'
  /** Optional override for this attempt's timeout cap in ms (default 25 s, still bounded by caller.deadlineAt). */
  timeoutMs?: number
}

export type ExtensionSearchDispatchResult =
  | {
      status: 'answered'
      provider: ExtensionSearchProviderDescriptor
      outcome: ExtensionSearchOutcome
    }
  | {
      /** Caller was ineligible before connecting (may fall back to keyless search unless `web_permission_denied`). */
      status: 'denied'
      reason: ExtensionSearchDenialReason
      refusal?: string
    }
  | {
      /** Permission, mute, connection or generation was revoked during/after connect: ends the operation (Rule 2). */
      status: 'revoked'
      reason: ExtensionSearchDenialReason
      message: string
    }
  | {
      status: 'cancelled'
      message: string
    }

export interface ExtensionSearchServiceOptions {
  bridge: Pick<
    ExtensionIntegrationBridge,
    'isEnabledFor' | 'isEnabledForNow' | 'isExplicitlyBlockedForThread' | 'listSearchProviders' | 'resolveSearchProvider' | 'resolveProjectId' | 'generationLifetime'
  >
  mcp: Pick<McpManager, 'requestExtension'>
  /** Authoritative thread-to-project lookup (required so missing thread/project data always fails closed). */
  resolveThreadProject: (threadId: string) => { found: boolean; projectId?: string | null; projectPath?: string }
  /** Returns the owning bot id for a bot-launched thread (or subagent below one). */
  lineageBotOf?: (threadId: string) => string | undefined
  now?: () => number
}

const DEFAULT_ATTEMPT_TIMEOUT_MS = 25_000
const WEB_SEARCH_DISABLED_TEXT = 'Tool "web_search" is disabled in Settings → Skills & MCP.'

class SearchAccessDeniedError extends Error {
  constructor(
    readonly reason: ExtensionSearchDenialReason,
    readonly refusal?: string
  ) {
    super(refusal ?? `Extension search revoked: ${reason}`)
    this.name = 'SearchAccessDeniedError'
  }
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (!(error instanceof Error)) return false
  return error.name === 'AbortError' || (error as { category?: unknown }).category === 'cancelled'
}

export class ExtensionSearchService {
  private readonly now: () => number

  constructor(private readonly options: ExtensionSearchServiceOptions) {
    this.now = options.now ?? Date.now
  }

  listProviders(): ExtensionSearchProviderDescriptor[] {
    return this.options.bridge.listSearchProviders()
  }

  resolveProvider(extensionId: string, providerId: string): ExtensionSearchProviderDescriptor | undefined {
    return this.options.bridge.resolveSearchProvider(extensionId, providerId)
  }

  private resolveProjectForThread(
    threadId: string,
    caller: WebSearchCallerContext
  ): { ok: true; projectId?: string } | { ok: false; reason: 'unknown_thread' | 'unresolved_project' } {
    const resolved = this.options.resolveThreadProject(threadId)
    if (!resolved.found) return { ok: false, reason: 'unknown_thread' }
    if (typeof resolved.projectId === 'string' && resolved.projectId) {
      return { ok: true, projectId: resolved.projectId }
    }
    if (resolved.projectId === null) {
      return { ok: true }
    }
    const projectPath = resolved.projectPath ?? caller.projectPath
    if (projectPath) {
      const fromPath = this.options.bridge.resolveProjectId(projectPath)
      if (!fromPath) return { ok: false, reason: 'unresolved_project' }
      return { ok: true, projectId: fromPath }
    }
    return { ok: false, reason: 'unresolved_project' }
  }

  /**
   * Decides whether `caller` is permitted to invoke `extensionId` for web search right now.
   * Fail-closed on missing caller context, disabled web search, unknown threads, unresolved project paths,
   * shared Groups, and disconnected bots.
   */
  async authorize(extensionId: string, caller: WebSearchCallerContext | undefined): Promise<ExtensionSearchAuthorization> {
    if (!caller || !caller.threadId) {
      return { allowed: false, reason: 'missing_context' }
    }
    if (caller.webSearchEnabled?.() === false) {
      return { allowed: false, reason: 'web_permission_denied', refusal: WEB_SEARCH_DISABLED_TEXT }
    }
    if (caller.bot?.sharedGroup === true) {
      return { allowed: false, reason: 'shared_group' }
    }
    if (caller.bot) {
      if (!caller.bot.stillHolds || !caller.bot.botId) {
        return { allowed: false, reason: 'missing_context' }
      }
      const refusal = caller.bot.stillHolds('web_search')
      if (refusal) return { allowed: false, reason: 'web_permission_denied', refusal }
      if (!caller.bot.extensions?.has(extensionId)) {
        return { allowed: false, reason: 'bot_not_connected' }
      }
      if (caller.bot.extensionLive?.(extensionId) !== true) {
        return { allowed: false, reason: 'bot_not_connected' }
      }
      const active = await this.options.bridge.isEnabledFor(extensionId, { botId: caller.bot.botId })
      return active
        ? { allowed: true, mcpCaller: { ownerKind: 'bot', ownerId: caller.bot.botId } }
        : { allowed: false, reason: 'bot_not_connected' }
    }

    const lineageBotId = this.options.lineageBotOf?.(caller.threadId)
    if (lineageBotId) {
      const active = await this.options.bridge.isEnabledFor(extensionId, { botId: lineageBotId })
      if (!active) return { allowed: false, reason: 'bot_not_connected' }
      // A bot-launched thread still honors explicit thread mutes and explicit project disables, while `threadPolicy: 'off'`
      // never blocks a connected bot (Mousse Extensions Rule 7).
      const resolved = this.resolveProjectForThread(caller.threadId, caller)
      if (!resolved.ok) return { allowed: false, reason: resolved.reason }
      const blocked = await this.options.bridge.isExplicitlyBlockedForThread(extensionId, {
        threadId: caller.threadId,
        ...(resolved.projectId ? { projectId: resolved.projectId } : {})
      })
      if (blocked) return { allowed: false, reason: 'extension_disabled' }
      return { allowed: true, mcpCaller: { ownerKind: 'bot', ownerId: lineageBotId } }
    }

    const resolved = this.resolveProjectForThread(caller.threadId, caller)
    if (!resolved.ok) return { allowed: false, reason: resolved.reason }

    const enabled = await this.options.bridge.isEnabledFor(extensionId, {
      threadId: caller.threadId,
      ...(resolved.projectId ? { projectId: resolved.projectId } : {})
    })
    return enabled
      ? { allowed: true, mcpCaller: { ownerKind: 'thread', ownerId: caller.threadId } }
      : { allowed: false, reason: 'extension_disabled' }
  }

  /**
   * Executes one private `mousse/search/v1` request against an extension's declared search provider, rechecking caller
   * permissions, thread mutes, bot connection, active generation, deadline and cancellation before connecting AND again
   * immediately before dispatch.
   */
  async search(
    input: ExtensionSearchCallInput,
    caller: WebSearchCallerContext | undefined,
    signal?: AbortSignal
  ): Promise<ExtensionSearchDispatchResult> {
    if (signal?.aborted) {
      return { status: 'cancelled', message: 'Search was cancelled.' }
    }

    const provider = this.options.bridge.resolveSearchProvider(input.target.extensionId, input.target.providerId)
    if (!provider) {
      return { status: 'denied', reason: 'provider_unavailable' }
    }

    const initialAuth = await this.authorize(provider.extensionId, caller)
    if (!initialAuth.allowed) {
      return {
        status: 'denied',
        reason: initialAuth.reason,
        ...(initialAuth.refusal ? { refusal: initialAuth.refusal } : {})
      }
    }

    const baseTimeout = Math.max(1, Math.floor(input.timeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS))
    const remainingFromDeadline =
      caller?.deadlineAt !== undefined ? Math.floor(caller.deadlineAt - this.now()) : baseTimeout
    const timeoutMs = Math.min(baseTimeout, remainingFromDeadline)
    if (timeoutMs <= 0) {
      return {
        status: 'answered',
        provider,
        outcome: { status: 'error', kind: 'timeout', message: 'Search timed out before sending.' }
      }
    }

    const scrubSecrets = input.credential?.secret ? [input.credential.secret] : undefined
    const numResults = Math.max(1, Math.min(20, Math.floor(input.numResults) || 8))
    const maxChars = Math.max(1000, Math.min(50_000, Math.floor(input.maxChars) || 10_000))

    const buildParams = (dispatchTimeoutMs: number): Record<string, unknown> => {
      const request: ExtensionSearchRequest = {
        protocolVersion: EXTENSION_SEARCH_PROTOCOL_VERSION,
        providerId: provider.providerId,
        query: input.query,
        numResults,
        maxChars,
        timeoutMs: Math.max(1, Math.floor(dispatchTimeoutMs)),
        ...(input.type ? { type: input.type } : {}),
        ...(input.livecrawl ? { livecrawl: input.livecrawl } : {}),
        ...(input.credential ? { credential: input.credential } : {})
      }
      return request as unknown as Record<string, unknown>
    }

    const assertDispatchActive = (): void => {
      if (caller?.webSearchEnabled?.() === false) {
        throw new SearchAccessDeniedError('web_permission_denied', WEB_SEARCH_DISABLED_TEXT)
      }
      const current = this.options.bridge.resolveSearchProvider(provider.extensionId, provider.providerId)
      if (!current) throw new SearchAccessDeniedError('provider_unavailable')
      if (current.generation !== provider.generation) throw new SearchAccessDeniedError('generation_changed')
      if (caller?.bot) {
        const refusal = caller.bot.stillHolds?.('web_search')
        if (refusal) throw new SearchAccessDeniedError('web_permission_denied', refusal)
        if (caller.bot.extensionLive?.(provider.extensionId) !== true) {
          throw new SearchAccessDeniedError('bot_not_connected')
        }
      }
      if (initialAuth.mcpCaller.ownerKind === 'bot') {
        if (!this.options.bridge.isEnabledForNow(provider.extensionId, { botId: initialAuth.mcpCaller.ownerId })) {
          throw new SearchAccessDeniedError('bot_not_connected')
        }
      }
      if (input.assertKeyReady) {
        const keyState = input.assertKeyReady()
        if (keyState === 'revoked') {
          throw new SearchAccessDeniedError('key_revoked', 'Search stopped because key access changed.')
        }
        if (keyState === 'unavailable') {
          throw new SearchAccessDeniedError('key_unavailable', 'Search key became unavailable before sending.')
        }
      }
    }

    const assertAllowed = async (): Promise<void> => {
      assertDispatchActive()
      const auth = await this.authorize(provider.extensionId, caller)
      if (!auth.allowed) throw new SearchAccessDeniedError(auth.reason, auth.refusal)
    }

    const genSignal = this.options.bridge.generationLifetime?.(provider.extensionId, provider.generation)
    const combinedSignal = genSignal ? combineSignals([signal, genSignal]) : signal

    const reqOptions: ExtensionRequestOptions = {
      signal: combinedSignal,
      timeoutMs,
      expectedGeneration: provider.generation,
      caller: initialAuth.mcpCaller,
      assertAllowed,
      assertDispatchActive,
      ...(scrubSecrets ? { scrubSecrets } : {})
    }

    try {
      const raw = await this.options.mcp.requestExtension(
        provider.installationId,
        EXTENSION_SEARCH_METHOD,
        buildParams,
        reqOptions
      )
      return {
        status: 'answered',
        provider,
        outcome: validateExtensionSearchOutcome(raw, numResults, scrubSecrets)
      }
    } catch (error) {
      if (error instanceof SearchAccessDeniedError) {
        return {
          status: 'revoked',
          reason: error.reason,
          message: error.refusal ?? 'Search stopped because extension access changed.'
        }
      }
      if (genSignal?.aborted && !signal?.aborted) {
        return {
          status: 'revoked',
          reason: 'generation_changed',
          message: 'Search stopped because the extension was disabled, updated, or removed.'
        }
      }
      if (isAbortLike(error, signal)) {
        return { status: 'cancelled', message: 'Search was cancelled.' }
      }
      if (error instanceof TimeoutError) {
        return {
          status: 'answered',
          provider,
          outcome: { status: 'error', kind: 'timeout', message: error.message }
        }
      }
      if (error instanceof ExtensionTransportError && error.code === 'extension_inactive') {
        return {
          status: 'revoked',
          reason: 'generation_changed',
          message: 'Search stopped because extension access changed.'
        }
      }
      const message = error instanceof Error ? error.message : String(error)
      return {
        status: 'answered',
        provider,
        outcome: validateExtensionSearchOutcome(
          { status: 'error', kind: 'transient', message },
          numResults,
          scrubSecrets
        )
      }
    }
  }
}
