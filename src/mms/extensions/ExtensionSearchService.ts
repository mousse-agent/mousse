/**
 * Caller-scoped private search dispatcher (`mousse/search/v1`).
 *
 * Enforces Mousse's search authorization rules before connecting and again immediately before dispatching:
 * - Missing caller context fails closed (never authorizes an extension).
 * - Shared Groups (`bot.sharedGroup === true`) never route to an extension (permitted keyless web search only).
 * - Bots require web permission (`stillHolds('web_search')`), turn grant (`bot.extensions`), live connection
 *   (`bot.extensionLive`), and active bridge eligibility. Bot-launched threads use their lineage bot.
 * - Threads resolve their actual project (`resolveThreadProject` / `bridge.resolveProjectId`, failing closed if a
 *   project thread cannot be resolved) and honor threadPolicy, project overrides, and thread mutes.
 * - Passes remaining caller deadline and abort signal to `McpManager.requestExtension`, pins generation, scrubs
 *   secrets from errors/results, and validates/bounds the untrusted response.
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
import { TimeoutError } from '../integrations/mcp/abortTimeout'
import { ExtensionTransportError } from '../integrations/mcp/extensionTransport'
import type { ExtensionIntegrationBridge, ExtensionSearchProviderDescriptor } from './ExtensionIntegrationBridge'

export interface WebSearchCallerContext {
  threadId?: string
  projectId?: string | null
  projectPath?: string
  bot?: Pick<BotAuthority, 'botId' | 'extensions' | 'extensionLive' | 'stillHolds' | 'sharedGroup'>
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

export type ExtensionSearchAuthorization =
  | { allowed: true }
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
      status: 'denied'
      reason: ExtensionSearchDenialReason
      refusal?: string
    }
  | {
      status: 'cancelled'
      message: string
    }

export interface ExtensionSearchServiceOptions {
  bridge: Pick<ExtensionIntegrationBridge, 'isEnabledFor' | 'listSearchProviders' | 'resolveSearchProvider' | 'resolveProjectId'>
  mcp: Pick<McpManager, 'requestExtension'>
  /** Resolves a thread's authoritative project info; when omitted, caller.projectId/projectPath are used. */
  resolveThreadProject?: (threadId: string) => { found: boolean; projectId?: string | null; projectPath?: string }
  /** Returns the owning bot id for a bot-launched thread (or subagent below one). */
  lineageBotOf?: (threadId: string) => string | undefined
  now?: () => number
}

const DEFAULT_ATTEMPT_TIMEOUT_MS = 25_000

class SearchAccessDeniedError extends Error {
  constructor(
    readonly reason: ExtensionSearchDenialReason,
    readonly refusal?: string
  ) {
    super(refusal ?? `Extension search denied: ${reason}`)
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

  /**
   * Decides whether `caller` is permitted to invoke `extensionId` for web search right now.
   * Fail-closed on missing caller context, unknown threads, unresolved project paths, shared Groups, and disconnected bots.
   */
  async authorize(extensionId: string, caller: WebSearchCallerContext | undefined): Promise<ExtensionSearchAuthorization> {
    if (!caller || !caller.threadId) {
      return { allowed: false, reason: 'missing_context' }
    }
    if (caller.bot?.sharedGroup === true) {
      return { allowed: false, reason: 'shared_group' }
    }
    if (caller.bot) {
      const refusal = caller.bot.stillHolds?.('web_search')
      if (refusal) return { allowed: false, reason: 'web_permission_denied', refusal }
      if (!caller.bot.extensions?.has(extensionId)) {
        return { allowed: false, reason: 'bot_not_connected' }
      }
      if (caller.bot.extensionLive?.(extensionId) !== true) {
        return { allowed: false, reason: 'bot_not_connected' }
      }
      if (!caller.bot.botId) {
        return { allowed: false, reason: 'missing_context' }
      }
      const active = await this.options.bridge.isEnabledFor(extensionId, { botId: caller.bot.botId })
      return active ? { allowed: true } : { allowed: false, reason: 'bot_not_connected' }
    }

    const lineageBotId = this.options.lineageBotOf?.(caller.threadId)
    if (lineageBotId) {
      const active = await this.options.bridge.isEnabledFor(extensionId, { botId: lineageBotId })
      return active ? { allowed: true } : { allowed: false, reason: 'bot_not_connected' }
    }

    let projectId: string | undefined
    let needsPathLookup = false
    let projectPath = caller.projectPath
    if (this.options.resolveThreadProject) {
      const resolved = this.options.resolveThreadProject(caller.threadId)
      if (!resolved.found) return { allowed: false, reason: 'unknown_thread' }
      if (typeof resolved.projectId === 'string' && resolved.projectId) {
        projectId = resolved.projectId
      } else if (resolved.projectId === undefined && resolved.projectPath) {
        projectPath = resolved.projectPath
        needsPathLookup = true
      }
      // `resolved.projectId === null` means an authoritative standalone thread with no project.
    } else if (typeof caller.projectId === 'string' && caller.projectId) {
      projectId = caller.projectId
    } else if (caller.projectId !== null && projectPath) {
      needsPathLookup = true
    }

    if (!projectId && needsPathLookup && projectPath) {
      const fromPath = this.options.bridge.resolveProjectId(projectPath)
      if (!fromPath) return { allowed: false, reason: 'unresolved_project' }
      projectId = fromPath
    }

    const enabled = await this.options.bridge.isEnabledFor(extensionId, {
      threadId: caller.threadId,
      ...(projectId ? { projectId } : {})
    })
    return enabled ? { allowed: true } : { allowed: false, reason: 'extension_disabled' }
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

    const params: ExtensionSearchRequest = {
      protocolVersion: EXTENSION_SEARCH_PROTOCOL_VERSION,
      providerId: provider.providerId,
      query: input.query,
      numResults,
      maxChars,
      timeoutMs,
      ...(input.type ? { type: input.type } : {}),
      ...(input.livecrawl ? { livecrawl: input.livecrawl } : {}),
      ...(input.credential ? { credential: input.credential } : {})
    }

    const assertAllowed = async (): Promise<void> => {
      const current = this.options.bridge.resolveSearchProvider(provider.extensionId, provider.providerId)
      if (!current) throw new SearchAccessDeniedError('provider_unavailable')
      if (current.generation !== provider.generation) throw new SearchAccessDeniedError('generation_changed')
      const auth = await this.authorize(provider.extensionId, caller)
      if (!auth.allowed) throw new SearchAccessDeniedError(auth.reason, auth.refusal)
    }

    const reqOptions: ExtensionRequestOptions = {
      signal,
      timeoutMs,
      expectedGeneration: provider.generation,
      assertAllowed,
      ...(scrubSecrets ? { scrubSecrets } : {})
    }

    try {
      const raw = await this.options.mcp.requestExtension(
        provider.installationId,
        EXTENSION_SEARCH_METHOD,
        params as unknown as Record<string, unknown>,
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
          status: 'denied',
          reason: error.reason,
          ...(error.refusal ? { refusal: error.refusal } : {})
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
        return { status: 'denied', reason: 'generation_changed' }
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
