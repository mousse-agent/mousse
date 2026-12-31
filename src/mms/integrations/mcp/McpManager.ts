import { canonicalJson, sha256Bytes } from '../revision'
import { ResultSchema, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import * as z from 'zod/v4'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { OwnedWorkEntry } from '../../execution/OwnedWorkBarrier'
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { McpServerConfig, McpToolDescriptor } from '../../../shared/integrations'
import type { IntegrationActor } from '../../../shared/integrations/actor'
import type { McpServerTestResult, McpToolCallResult } from '../../../shared/integrations/results'
import { mousseVersion } from '../../appVersion'
import type { SettingsStore } from '../../settings/SettingsStore'
import type { McpRegistry } from './McpRegistry'
import { allocateProviderToolName } from './toolNames'
import { currentDesktopVariables } from '../../harness/graphicalSession'
import {
  ensureMcpOAuthAuthorized,
  FileMcpOAuthProvider,
  hasMcpOAuthTokens,
  revokeStoredMcpOAuthSession,
  type OpenExternalFn
} from './McpOAuthProvider'
import { TimeoutError, combineSignals, withAbortTimeout } from './abortTimeout'
import { inferMcpAuthMode, classifyTransportError, shouldAttachOAuthProvider } from './authMode'
import { accountSetKey, buildConnectionKey, mcpInstallationId } from './connectionKey'
import { mapMcpToolResult } from './mcpResults'
import type { IntegrationRuntimeContext } from '../profileContext'
import { getManagedMcpOAuthDir } from '../nativePaths'
import { redactSensitiveText, resolveRecord } from '../secrets'
import {
  isMcpToolAllowedForActor,
  resolveEffectiveMcpServers
} from '../catalog/EffectiveIntegrationResolver'
import { defaultIntegrationActor } from '../../../shared/integrations/actor'
import { assertOwnedPath } from '../../profiles/pathSafety'
import {
  abortFrom,
  abortableDelay,
  DEFAULT_MCP_SHUTDOWN_TIMEOUT_MS,
  mcpBusyError,
  McpOwnedWork,
  normalizeMcpShutdownTimeout,
  observePromise
} from './mcpOwnedWork'
import { OwnedStdioClientTransport } from './ownedStdioTransport'
import {
  assertExtensionRemoteUrlAllowed,
  buildExtensionChildEnv,
  createExtensionFetch,
  extensionSecretHeaderNames,
  ExtensionTransportError,
  resolveExtensionServerEnv,
  resolveExtensionStdioCommand,
  type ExtensionMcpCaller,
  type ExtensionMcpLaunchResolver,
  type ExtensionMcpServerConfig,
  type ExtensionStdioRuntime
} from './extensionTransport'
import { scrubSearchSecrets } from '../../../shared/extensions/search'
import { logWarn } from '../../log/diag'

const START_TIMEOUT_MS = 12_000
const LIST_TOOLS_TIMEOUT_MS = 8_000
const CALL_TOOL_TIMEOUT_MS = 20_000
const EXTENSION_REQUEST_TIMEOUT_MS = 30_000
/** `getEnabledToolsByServer`: one server's connect and listing, after which it is reported as failed. */
const SERVER_TOOLS_TIMEOUT_MS = 20_000
/** After a call to a stdio server timed out: how long a ping may take before the server counts as stuck and restarts. */
const PING_TIMEOUT_MS = 5_000
const DEFAULT_CONNECT_BACKOFF_BASE_MS = 500
const DEFAULT_EXTENSION_CRASH_THRESHOLD = 3
const DEFAULT_EXTENSION_CRASH_WINDOW_MS = 60_000

export interface ExtensionServerFailure {
  extensionId: string
  installationId: string
  generation: number
  code: 'crash_loop'
  message: string
}

export interface ExtensionRequestOptions {
  signal?: AbortSignal
  /** Remaining call budget in ms (defaults to `EXTENSION_REQUEST_TIMEOUT_MS`). */
  timeoutMs?: number
  /** Active generation expected for the extension; mismatch aborts before dispatch. */
  expectedGeneration?: number
  /** Caller identity for account-scoped extension connections (`accountsFor`). */
  caller?: ExtensionMcpCaller
  /** Async authorization fence checked before connecting AND again after connecting. */
  assertAllowed?: () => Promise<void> | void
  /** Synchronous fence checked immediately before dispatching the RPC (zero awaits after this check). */
  assertDispatchActive?: () => void
  /** Secret strings to scrub from any error thrown by connect or RPC. */
  scrubSecrets?: readonly string[]
}

function isPrivateExtensionServer(server: McpServerConfig): boolean {
  return server.source === 'extension' && (server as Partial<ExtensionMcpServerConfig>).privateOnly === true
}

export interface InjectedMcpClient {
  listTools(options?: { signal?: AbortSignal; cursor?: string }): Promise<{
    tools: Array<{
      name: string
      description?: string
      inputSchema?: Record<string, unknown>
      outputSchema?: Record<string, unknown>
      /** The server's own hints (MCP `ToolAnnotations`); only `readOnlyHint` is read. */
      annotations?: { readOnlyHint?: boolean }
    }>
    nextCursor?: string
  }>
  callTool(
    args: { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> },
    options?: { signal?: AbortSignal; timeout?: number }
  ): Promise<unknown>
  /**
   * `notifications/mousse/panelEvent` from the server (only wired for `source: 'extension'` servers). Absent: the
   * client cannot receive them.
   */
  onExtensionPanelEvent?(listener: (params: unknown) => void): void
  /** A request outside MCP's own methods; only Mousse's own requests to an extension's server use it. */
  request?(request: { method: string; params: Record<string, unknown> }, options?: { signal?: AbortSignal; timeout?: number }): Promise<unknown>
  /** MCP `ping`: whether the server still answers (after a call timed out). Absent: it is taken as stuck. */
  ping?(options?: { signal?: AbortSignal; timeout?: number }): Promise<unknown>
  onToolsChanged?(listener: () => Promise<void>): void
  close(): Promise<void>
}

export interface McpClientFactory {
  connect(server: McpServerConfig, key: string, signal?: AbortSignal): Promise<InjectedMcpClient>
}

/** Internal dispatch fence for an already admitted workflow or agent grant. */
export interface McpToolExecutionPin {
  installationId: string
  configRevision: string
  schemaDigest?: string
  toolName: string
  /** Workflow defaults must remain selected even though dispatch narrows to one tool. */
  requireProfileSelection?: boolean
  assertExecutionActive?: () => Promise<void>
  /** A synchronous fence after all asynchronous authorization, immediately before dispatch. */
  assertDispatchActive?: () => void
}

/** Per-call options of `callTool`. */
export interface McpCallOptions {
  /** How long the call may run (default 20 s); drives both Mousse's timer and the SDK request's. */
  timeoutMs?: number
  /**
   * `false`: the call never starts a sign-in (a bot's). An OAuth server without a session refuses it at once, and a
   * session that cannot be renewed fails it (`auth-required`) instead of opening a sign-in page.
   */
  signIn?: false
  /** Internal held-call certainty: distinguish failure before transport dispatch. */
  trackDispatch?: true
  /**
   * The caller's panel session, sent to a `source: 'extension'` server as `_meta["mousse/session"]` (never to any
   * other server). Absent: the extension session resolver may supply one for the actor.
   */
  extensionSession?: ExtensionMcpSession
  /** Who the call is for, when its maker knows: decides which of an extension's accounts its server is given. */
  extensionCaller?: ExtensionMcpCaller
  /** A synchronous fence after all asynchronous authorization and connection setup, immediately before dispatch. */
  assertDispatchActive?: () => void
}

/** The method an extension MCP server pushes live panel events with. */
export const EXTENSION_PANEL_EVENT_METHOD = 'notifications/mousse/panelEvent'
/** The `_meta` key of the caller's panel session on an extension server's `tools/call`. */
export const EXTENSION_SESSION_META_KEY = 'mousse/session'

/** Server-derived caller context an extension server receives on every call (design §5.1). */
export interface ExtensionMcpSession {
  extensionId: string
  sessionKey: string
  ownerKind: 'thread' | 'bot'
  ownerId: string
  workspaceRoot?: string
}

/** Who a call is for, as the session resolver reads it. */
export interface ExtensionSessionLookup {
  extensionId: string
  actor: IntegrationActor
  projectPath?: string
}

/** The extension id of a `source: 'extension'` server, or undefined for any other server. */
export function extensionIdOfServer(server: Pick<McpServerConfig, 'source' | 'id' | 'installationId'>): string | undefined {
  if (server.source !== 'extension') return undefined
  const fromConfig = (server as { extensionId?: unknown }).extensionId
  if (typeof fromConfig === 'string' && fromConfig) return fromConfig
  return /^ext:([^:]+):[^:]+$/.exec(server.installationId ?? server.id)?.[1]
}

/**
 * The `tools/call` params for a server: `_meta["mousse/session"]` only for an extension server and only with a session
 * of that same extension. The session is copied field by field, so nothing else rides along.
 */
export function withExtensionSessionMeta(
  server: Pick<McpServerConfig, 'source' | 'id' | 'installationId'>,
  call: { name: string; arguments?: Record<string, unknown> },
  session: ExtensionMcpSession | undefined
): { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> } {
  const extensionId = extensionIdOfServer(server)
  if (!extensionId || !session || session.extensionId !== extensionId) return call
  const meta: ExtensionMcpSession = {
    extensionId: session.extensionId,
    sessionKey: session.sessionKey,
    ownerKind: session.ownerKind,
    ownerId: session.ownerId,
    ...(session.workspaceRoot ? { workspaceRoot: session.workspaceRoot } : {})
  }
  return { ...call, _meta: { [EXTENSION_SESSION_META_KEY]: meta } }
}

const PanelEventNotificationSchema = z.object({
  method: z.literal(EXTENSION_PANEL_EVENT_METHOD),
  params: z.record(z.string(), z.unknown()).optional()
})

/** One enabled server's tools (`getEnabledToolsByServer`). */
export interface McpServerTools {
  installationId: string
  serverName: string
  configRevision?: string
  tools: McpToolDescriptor[]
  /** Listing this server failed or timed out (redacted); `tools` is then empty. */
  error?: string
}

export interface McpShutdownOptions {
  timeoutMs?: number
}

export interface McpManagerDependencies {
  clientFactory?: McpClientFactory
  /** Where a sign-in waits for the browser to come back (default: the port registered with sign-in sites). */
  oauthCallbackPort?: number
  now?: () => number
  /** How long the ping after a timed-out stdio call may take (default 5 s). */
  pingTimeoutMs?: number
  /** Base delay for `connectWithBackoff` (default 500 ms). */
  connectBackoffBaseMs?: number
  /** Consecutive/windowed crashes before an extension stdio server trips its circuit breaker (default 3). */
  extensionCrashThreshold?: number
  /** Rolling window for counting extension stdio crashes (default 60 s). */
  extensionCrashWindowMs?: number
  /** Runtime override for launching JS extension stdio commands (tests). */
  extensionStdioRuntime?: ExtensionStdioRuntime
  /** Launch data of `source: 'extension'` servers (`ExtensionIntegrationBridge`); without it they never start. */
  extensionLaunch?: ExtensionMcpLaunchResolver
  /**
   * Receives `notifications/mousse/panelEvent` from extension servers, with the extension id of the connection and which
   * accounts its server was given (`accountSetKey`).
   */
  onExtensionPanelEvent?: (extensionId: string, params: unknown, accounts: string) => void
  /** Notified when an extension stdio server trips its crash-loop circuit breaker. */
  onExtensionServerFailed?: (failure: ExtensionServerFailure) => void | Promise<void>
}

/** The accounts an extension's server is given, read when asked: undefined for every account. */
type Accounts = readonly string[] | undefined

interface ConnectedServer {
  client: InjectedMcpClient
  transport?: Transport
  config: McpServerConfig
  stderr: string[]
  key: string
  /** Which of its extension's accounts the server was given (`accountSetKey`); only their callers share it. */
  accounts: string
  projectPath?: string
  ownedStdio: boolean
  closing?: Promise<void>
  releaseLifetime?: () => void
  /** Tool calls running on this connection: a stdio server that stopped answering restarts only once none runs. */
  inFlight: number
}

export class McpManager {
  private connections = new Map<string, ConnectedServer>()
  private connecting = new Map<string, Promise<ConnectedServer>>()
  private toolMap = new Map<string, McpToolDescriptor>()
  private oauthProviders = new Map<string, FileMcpOAuthProvider>()
  private discoveryCache = new Map<string, { snapshot: Awaited<ReturnType<McpRegistry['discover']>>; fetchedAt: number }>()
  private static readonly DISCOVERY_TTL_MS = 30_000
  private readonly clientFactory?: McpClientFactory
  private readonly oauthCallbackPort?: number
  private readonly now: () => number
  private readonly pingTimeoutMs: number
  private readonly connectBackoffBaseMs: number
  private readonly extensionCrashThreshold: number
  private readonly extensionCrashWindowMs: number
  private readonly extensionStdioRuntime?: ExtensionStdioRuntime
  private readonly owned = new McpOwnedWork()
  private drain: Promise<void> | null = null
  private drainFinished = false
  private readonly discoveryListeners = new Set<() => void>()
  private readonly extensionCrashHistory = new Map<string, number[]>()
  private readonly trippedExtensionServers = new Map<string, { code: 'crash_loop'; message: string }>()
  private extensionLaunch?: ExtensionMcpLaunchResolver
  private extensionPanelEvent?: McpManagerDependencies['onExtensionPanelEvent']
  private extensionFailureHandler?: McpManagerDependencies['onExtensionServerFailed']
  private extensionCallerResolver?: (actor: IntegrationActor) => ExtensionMcpCaller | undefined
  private extensionSessionResolver?: (lookup: ExtensionSessionLookup) => ExtensionMcpSession | undefined

  constructor(
    private registry: Pick<McpRegistry, 'context' | 'discover'>,
    private settingsStore: SettingsStore,
    private openExternal: OpenExternalFn = async (url) => {
      logWarn('McpOAuth', `Open this URL to authorize: ${url}`)
    },
    deps: McpManagerDependencies = {}
  ) {
    this.clientFactory = deps.clientFactory
    this.oauthCallbackPort = deps.oauthCallbackPort
    this.now = deps.now ?? Date.now
    this.pingTimeoutMs = deps.pingTimeoutMs ?? PING_TIMEOUT_MS
    this.connectBackoffBaseMs = deps.connectBackoffBaseMs ?? DEFAULT_CONNECT_BACKOFF_BASE_MS
    this.extensionCrashThreshold = Math.max(1, deps.extensionCrashThreshold ?? DEFAULT_EXTENSION_CRASH_THRESHOLD)
    this.extensionCrashWindowMs = Math.max(1, deps.extensionCrashWindowMs ?? DEFAULT_EXTENSION_CRASH_WINDOW_MS)
    this.extensionStdioRuntime = deps.extensionStdioRuntime
    this.extensionLaunch = deps.extensionLaunch
    this.extensionPanelEvent = deps.onExtensionPanelEvent
    this.extensionFailureHandler = deps.onExtensionServerFailed
  }

  private get context(): IntegrationRuntimeContext { return this.registry.context }

  /** Wires where extension servers' live panel events go (`ExtensionPanelSessionService.pushPanelEvent`). */
  setExtensionPanelEventHandler(handler: McpManagerDependencies['onExtensionPanelEvent']): void {
    this.extensionPanelEvent = handler
  }

  /** Wires how the caller behind an actor is found (its run's thread, or the bot behind that thread). */
  setExtensionCallerResolver(resolver: ((actor: IntegrationActor) => ExtensionMcpCaller | undefined) | undefined): void {
    this.extensionCallerResolver = resolver
  }

  /** The accounts of its extension a caller may use now, as one value to compare: '' for every account. */
  accountsOfCaller(installationId: string, caller: ExtensionMcpCaller): string {
    return accountSetKey(this.extensionLaunch?.accountsFor({ installationId, id: installationId } as McpServerConfig, caller))
  }

  /** Wires how an agent's call to an extension server finds its caller's panel session (`_meta["mousse/session"]`). */
  setExtensionSessionResolver(resolver: ((lookup: ExtensionSessionLookup) => ExtensionMcpSession | undefined) | undefined): void {
    this.extensionSessionResolver = resolver
  }

  /**
   * Routes a panel event from one connection: only while it is still the live connection of an extension server, and
   * always under that server's own extension id (never one the payload names).
   */
  private routeExtensionPanelEvent(connection: ConnectedServer, params: unknown): void {
    const extensionId = extensionIdOfServer(connection.config)
    if (!extensionId || connection.closing || this.connections.get(connection.key) !== connection) return
    try {
      this.extensionPanelEvent?.(extensionId, params, connection.accounts)
    } catch (error) {
      logWarn('McpManager', `panel event from ${extensionId} refused: ${formatError(error)}`)
    }
  }

  /** Listens for panel events on an extension server's connection. */
  private listenForPanelEvents(connection: ConnectedServer): void {
    if (connection.config.source !== 'extension') return
    connection.client.onExtensionPanelEvent?.((params) => this.routeExtensionPanelEvent(connection, params))
  }

  /** Wires the extension launch resolver once the extension services exist (they are built after this manager). */
  setExtensionLaunchResolver(resolver: ExtensionMcpLaunchResolver | undefined): void {
    this.extensionLaunch = resolver
  }

  /** Wires who records a crash-looping extension as `failed` (`ExtensionInstallerService.markFailed`). */
  setExtensionFailureHandler(handler: McpManagerDependencies['onExtensionServerFailed']): void {
    this.extensionFailureHandler = handler
  }

  private clearExtensionCrashState(extensionIds: readonly string[]): void {
    const matches = (installationId: string): boolean => {
      if (extensionIds.length === 0) return installationId.startsWith('ext:')
      return extensionIds.some((extensionId) => installationId.startsWith(`ext:${extensionId}:`))
    }
    for (const id of [...this.extensionCrashHistory.keys()]) {
      if (matches(id)) this.extensionCrashHistory.delete(id)
    }
    for (const id of [...this.trippedExtensionServers.keys()]) {
      if (matches(id)) this.trippedExtensionServers.delete(id)
    }
  }

  private recordExtensionCrash(server: McpServerConfig, reason: string): { code: 'crash_loop'; message: string } | undefined {
    if (server.source !== 'extension' || server.transport !== 'stdio' || this.owned.stopping) return undefined
    const installationId = mcpInstallationId(server)
    const existing = this.trippedExtensionServers.get(installationId)
    if (existing) return existing
    if (this.extensionLaunch && !this.extensionLaunch.resolveLaunch(server)) return undefined

    const now = this.now()
    const cutoff = now - this.extensionCrashWindowMs
    const recent = (this.extensionCrashHistory.get(installationId) ?? []).filter((at) => at > cutoff)
    recent.push(now)
    this.extensionCrashHistory.set(installationId, recent)
    if (recent.length < this.extensionCrashThreshold) return undefined

    const detail = redactSensitiveText(reason).replace(/\s+/g, ' ').trim().slice(0, 200)
    const message = detail
      ? `Extension server crashed repeatedly and was stopped (${detail}).`
      : 'Extension server crashed repeatedly and was stopped.'
    const tripped = { code: 'crash_loop' as const, message }
    this.trippedExtensionServers.set(installationId, tripped)

    const extensionId = extensionIdOfServer(server)
    const generation = (server as { extensionGeneration?: unknown }).extensionGeneration
    if (extensionId && typeof generation === 'number' && this.extensionFailureHandler) {
      void Promise.resolve(
        this.extensionFailureHandler({ extensionId, installationId, generation, code: 'crash_loop', message })
      ).catch((error) => {
        logWarn('McpManager', `could not mark extension ${extensionId} failed: ${redactSensitiveText(formatError(error))}`)
      })
    }
    return tripped
  }

  /**
   * Closes every connection (and waits out every connect in progress) of the given extensions' servers, so their stdio
   * processes have exited before an update, disable or uninstall continues. An empty list closes every extension's.
   */
  async closeExtensionConnections(extensionIds: readonly string[]): Promise<void> {
    const matches = (config: McpServerConfig): boolean => {
      if (config.source !== 'extension') return false
      if (extensionIds.length === 0) return true
      const id = mcpInstallationId(config)
      return extensionIds.some((extensionId) => id.startsWith(`ext:${extensionId}:`))
    }
    const close = () => Promise.all([...this.connections.values()].filter((connection) => matches(connection.config)).map((connection) => this.closeConnected(connection)))
    try {
      // What runs now ends at once, not after some other server's slow start.
      await close()
      await Promise.all([...this.connecting.values()].map((pending) => pending.catch(() => undefined)))
      await close()
    } finally {
      this.clearExtensionCrashState(extensionIds)
      this.invalidateDiscoveryCache()
    }
  }

  beginShutdown(): void {
    if (!this.owned.stopping) this.owned.beginShutdown()
    this.startDrain()
  }

  getActiveCount(): number {
    return this.owned.count
  }

  /** The work `getActiveCount` counts, each with the threads it belongs to (`OwnedWorkEntry.scope`). */
  getActiveWork(): OwnedWorkEntry[] {
    return this.owned.entries()
  }

  snapshotOwnedWork(): Record<string, number> {
    return this.owned.snapshot()
  }

  /**
   * Await owned MCP connect/list/call/auth/stdio teardown. `shutdown()` keeps the
   * legacy no-args signature. A timeout or close error retains ownership for retry.
   * Concurrent callers share the same underlying drain.
   */
  async shutdown(options?: McpShutdownOptions): Promise<void> {
    this.beginShutdown()
    if (this.drainFinished && this.owned.count === 0) return
    const timeoutMs = normalizeMcpShutdownTimeout(options?.timeoutMs ?? DEFAULT_MCP_SHUTDOWN_TIMEOUT_MS)
    this.startDrain()
    const drain = this.drain
    await this.owned.waitForIdle(timeoutMs, drain ?? undefined)
    if (drain) await drain
    if (this.owned.count !== 0 || this.connections.size !== 0 || this.connecting.size !== 0) {
      throw mcpBusyError(this.snapshotOwnedWork())
    }
    this.drainFinished = true
  }

  invalidateDiscoveryCache(): void {
    this.discoveryCache.clear()
    for (const listener of [...this.discoveryListeners]) {
      try {
        listener()
      } catch (err) {
        logWarn('McpManager', `A discovery listener failed: ${redactSensitiveText(formatError(err))}`)
      }
    }
  }

  /** Calls `listener` whenever the discovery cache is invalidated; returns the unsubscribe. */
  onDiscoveryInvalidated(listener: () => void): () => void {
    this.discoveryListeners.add(listener)
    return () => {
      this.discoveryListeners.delete(listener)
    }
  }

  async refresh(projectPath?: string): Promise<McpServerConfig[]> {
    this.invalidateDiscoveryCache()
    return this.listConfiguredServers(projectPath)
  }

  private async getDiscoverySnapshot(
    projectPath: string | undefined,
    redactSecrets: boolean
  ): Promise<Awaited<ReturnType<McpRegistry['discover']>>> {
    this.owned.assertAccepting()
    const cacheKey = `${this.context.profileId}:${projectPath ?? ''}:${redactSecrets ? 'redacted' : 'raw'}`
    const cached = this.discoveryCache.get(cacheKey)
    if (cached && Date.now() - cached.fetchedAt < McpManager.DISCOVERY_TTL_MS) {
      return cached.snapshot
    }

    return this.owned.run('mcp-discover', async () => {
      const snapshot = await this.registry.discover({ projectPath, redactSecrets })
      if (!this.owned.stopping) {
        this.discoveryCache.set(cacheKey, { snapshot, fetchedAt: Date.now() })
      }
      return snapshot
    })
  }

  async listConfiguredServers(projectPath?: string): Promise<McpServerConfig[]> {
    const snapshot = await this.getDiscoverySnapshot(projectPath, true)
    return snapshot.servers.filter((server) => !isPrivateExtensionServer(server))
  }

  async listTools(serverId: string, projectPath?: string, signal?: AbortSignal): Promise<McpToolDescriptor[]> {
    this.owned.assertAccepting()
    const server = await this.resolveServer(serverId, projectPath)
    if (!server) {
      throw Object.assign(new Error(`MCP server not found: ${serverId}`), { category: 'missing' })
    }
    if (isPrivateExtensionServer(server)) return []
    return this.listToolsForServer(server, projectPath, signal)
  }

  async getEnabledTools(
    projectPath?: string,
    principal: 'main' | 'mousse' | IntegrationActor = 'main'
  ): Promise<McpToolDescriptor[]> {
    this.owned.assertAccepting()
    const actor: IntegrationActor =
      principal === 'main' || principal === 'mousse'
        ? principal === 'main'
          ? defaultIntegrationActor(false)
          : defaultIntegrationActor(true)
        : principal
    const settings = this.settingsStore.get().integrations.mcp
    const snapshot = await this.getDiscoverySnapshot(projectPath, false)
    const eligibleServers = resolveEffectiveMcpServers({
      servers: snapshot.servers,
      settings,
      actor
    }).filter((server) => server.status !== 'missing-env' && server.status !== 'failed' && !isPrivateExtensionServer(server))

    const toolLists = await Promise.all(
      eligibleServers.map(async (server) => {
        try {
          const tools = await this.listToolsForServer(server, projectPath)
          return tools.filter((tool) => isMcpToolAllowedForActor(tool, server, actor) && !tool.schemaError)
        } catch (err) {
          console.warn(`[McpManager] Skipping MCP server "${server.name}": ${redactSensitiveText(formatError(err))}`)
          return []
        }
      })
    )

    return toolLists.flat()
  }

  /**
   * `getEnabledTools` per enabled server: each server is listed on its own, within its own timeout, and
   * one that fails reports its error instead of failing or delaying the rest (the MCP relay's catalogue).
   * `onServer` hears each server's entry as soon as that server answers or fails, before the slowest one is done.
   */
  async getEnabledToolsByServer(
    projectPath?: string,
    actor: IntegrationActor = defaultIntegrationActor(false),
    options: { signIn?: false; installationId?: string; onServer?: (entry: McpServerTools) => void } = {}
  ): Promise<McpServerTools[]> {
    this.owned.assertAccepting()
    const settings = this.settingsStore.get().integrations.mcp
    const snapshot = await this.getDiscoverySnapshot(projectPath, false)
    const eligibleServers = resolveEffectiveMcpServers({
      servers: snapshot.servers,
      settings,
      actor
    }).filter(
      (server) =>
        server.status !== 'missing-env' &&
        server.status !== 'failed' &&
        !isPrivateExtensionServer(server) &&
        (!options.installationId || mcpInstallationId(server) === options.installationId)
    )

    const entryOf = (server: McpServerConfig, result: PromiseSettledResult<McpToolDescriptor[]>): McpServerTools => {
      const entry = {
        installationId: mcpInstallationId(server),
        serverName: server.name,
        ...(server.configRevision ? { configRevision: server.configRevision } : {})
      }
      if (result.status === 'rejected') {
        return { ...entry, tools: [], error: redactSensitiveText(formatError(result.reason)) }
      }
      return {
        ...entry,
        tools: result.value.filter((tool) => isMcpToolAllowedForActor(tool, server, actor) && !tool.schemaError)
      }
    }
    const listed = await Promise.all(
      eligibleServers.map(async (server) => {
        let result: PromiseSettledResult<McpToolDescriptor[]>
        try {
          // A listing that must not start a sign-in (`signIn: false`) holds each server's sign-in while it lists.
          const release = options.signIn === false ? await this.holdSignIn(server) : undefined
          try {
            result = {
              status: 'fulfilled',
              value: await withAbortTimeout(
                (signal) => this.listToolsForServer(server, projectPath, signal),
                SERVER_TOOLS_TIMEOUT_MS,
                `Timed out listing tools for ${server.name}`
              )
            }
          } finally {
            release?.()
          }
        } catch (error) {
          result = { status: 'rejected', reason: error }
        }
        const entry = entryOf(server, result)
        try {
          options.onServer?.(entry)
        } catch (err) {
          logWarn('McpManager', `A listing listener failed: ${redactSensitiveText(formatError(err))}`)
        }
        return entry
      })
    )
    return listed
  }

  /** Resolve and connect only the named enabled installation. Used by pinned execution preparation. */
  async getEnabledToolsForServer(
    serverId: string,
    projectPath: string | undefined,
    actor: IntegrationActor
  ): Promise<McpToolDescriptor[]> {
    this.owned.assertAccepting()
    const settings = this.settingsStore.get().integrations.mcp
    const snapshot = await this.getDiscoverySnapshot(projectPath, false)
    const matches = snapshot.servers.filter(
      (server) => server.id === serverId || mcpInstallationId(server) === serverId
    )
    if (matches.length !== 1) return []
    const eligible = resolveEffectiveMcpServers({ servers: matches, settings, actor })
      .filter((server) => server.status !== 'missing-env' && server.status !== 'failed' && !isPrivateExtensionServer(server))
    if (eligible.length !== 1) return []
    const server = eligible[0]!
    const tools = await this.listToolsForServer(server, projectPath)
    return tools.filter((tool) => isMcpToolAllowedForActor(tool, server, actor) && !tool.schemaError)
  }

  async isToolCallAllowed(
    providerName: string,
    projectPath: string | undefined,
    actor: IntegrationActor
  ): Promise<{ allowed: boolean; reason?: string; descriptor?: McpToolDescriptor; server?: McpServerConfig }> {
    const descriptor = this.toolMap.get(providerName)
    if (!descriptor) return { allowed: false, reason: `Unknown MCP tool: ${providerName}` }
    const server = await this.resolveServer(descriptor.installationId ?? descriptor.serverId, projectPath)
    if (!server || isPrivateExtensionServer(server)) return { allowed: false, reason: 'MCP server is no longer configured.', descriptor }
    if (
      descriptor.configRevision &&
      server.configRevision &&
      descriptor.configRevision !== server.configRevision
    ) {
      return {
        allowed: false,
        reason: 'MCP server configuration changed. Refresh tools before calling it.',
        descriptor,
        server
      }
    }
    const settings = this.settingsStore.get().integrations.mcp
    const eligible = resolveEffectiveMcpServers({
      servers: [server],
      settings,
      actor
    })
    if (eligible.length === 0 || !isMcpToolAllowedForActor(descriptor, server, actor)) {
      return { allowed: false, reason: 'MCP tool is not enabled for this actor.', descriptor, server }
    }
    return { allowed: true, descriptor, server }
  }

  async authenticateServer(
    serverId: string,
    projectPath?: string,
    signal?: AbortSignal,
    openExternal: OpenExternalFn = this.openExternal
  ): Promise<{ success: boolean; error?: string }> {
    try {
      return await this.owned.run('mcp-authenticate', () =>
        this.authenticateServerOwned(serverId, projectPath, signal, openExternal)
      )
    } catch (err) {
      return { success: false, error: redactSensitiveText(formatError(err)) }
    }
  }

  private async authenticateServerOwned(
    serverId: string,
    projectPath?: string,
    signal?: AbortSignal,
    openExternal: OpenExternalFn = this.openExternal
  ): Promise<{ success: boolean; error?: string }> {
    const combined = this.operationSignal(signal)
    const server = await this.resolveServer(serverId, projectPath)
    if (!server?.url) {
      return { success: false, error: 'Server not found or does not use remote HTTP transport.' }
    }
    const serverUrl = server.url

    const installationId = mcpInstallationId(server)
    await this.restartServer(installationId)
    const oauthServer: McpServerConfig = { ...server, authMode: 'oauth' }
    // Listing holds the sign-in: a page it opened would have nothing waiting for its answer.
    const list = async (): Promise<void> => {
      const release = await this.holdSignIn(oauthServer)
      try {
        await this.listToolsForServer(oauthServer, projectPath, combined)
      } finally {
        release?.()
      }
    }
    if (hasMcpOAuthTokens(installationId, this.oauthDir(), this.context.profileId)) {
      try {
        await list()
        return { success: true }
      } catch (err) {
        if (!isUnauthorizedError(err)) throw err
        // The saved sign-in ended and could not be renewed: without it, the sign-in below starts anew.
        await this.oauthProviders.get(installationId)?.invalidateCredentials('tokens')
      }
    }
    const authConfig = resolveAuthConfig(server)
    const provider = await this.owned.run('mcp-oauth', () =>
      this.awaitRaw(
        'mcp-oauth-raw',
        ensureMcpOAuthAuthorized(
          installationId,
          serverUrl,
          authConfig,
          openExternal,
          {
            oauthDir: this.oauthDir(),
            profileId: this.context.profileId,
            signal: combined,
            callbackPort: this.oauthCallbackPort
          }
        )
      )
    )
    if (this.owned.stopping) {
      await provider.revoke().catch(() => {})
      throw abortFrom(this.owned.signal.reason)
    }
    this.oauthProviders.set(installationId, provider)
    await list()
    return { success: true }
  }

  /** By installation id only: once a server is deleted, its id may be the name of another one, whose sign-in stays. */
  async revokeServer(installationId: string): Promise<void> {
    return this.owned.run('mcp-oauth-revoke', () => this.revokeServerOwned(installationId), null)
  }

  private async revokeServerOwned(installationId: string): Promise<void> {
    const provider = this.oauthProviders.get(installationId)
    if (provider) {
      await provider.revoke()
      this.oauthProviders.delete(installationId)
    } else {
      await revokeStoredMcpOAuthSession(
        installationId,
        this.oauthDir(),
        this.context.profileId
      )
    }
    await this.restartServer(installationId)
  }

  async callTool(
    providerName: string,
    args: Record<string, unknown>,
    projectPath?: string,
    signal?: AbortSignal,
    actor: IntegrationActor = defaultIntegrationActor(false),
    expected?: McpToolExecutionPin,
    options?: McpCallOptions
  ): Promise<McpToolCallResult> {
    let dispatched = false
    try {
      this.owned.assertAccepting()
      const descriptor = this.toolMap.get(providerName)
      if (!descriptor) {
        throw new Error(`Unknown MCP tool: ${providerName}`)
      }
      const assertPin = (tool: McpToolDescriptor | undefined): void => {
        if (expected && (!tool || (tool.installationId ?? tool.serverId) !== expected.installationId || tool.configRevision !== expected.configRevision || tool.toolName !== expected.toolName || (expected.schemaDigest !== undefined && sha256Bytes(canonicalJson(tool.inputSchema ?? {})) !== expected.schemaDigest))) throw Object.assign(new Error('MCP dependency changed since admission.'), { category: 'disabled', code: 'stale_revision' })
      }
      assertPin(descriptor)

      const authorization = await this.isToolCallAllowed(providerName, projectPath, actor)
      assertPin(authorization.descriptor)
      if (!authorization.allowed) throw new Error(authorization.reason ?? 'MCP tool is not enabled for this actor.')
      const server = authorization.server
      if (!server) {
        throw new Error(`MCP server is no longer configured: ${descriptor.serverId}`)
      }

      // A call that must not start a sign-in holds the server's sign-in for as long as it runs.
      const release = options?.signIn === false ? await this.holdSignIn(server) : undefined
      try {
        return await this.callConnected(server, descriptor, args, projectPath, signal, actor, expected, options, providerName, () => { dispatched = true })
      } finally {
        release?.()
      }
    } catch (error) {
      if (options?.trackDispatch && !dispatched) {
        const cause = error as { message?: string; category?: string; code?: string }
        throw Object.assign(new Error(cause?.message ?? 'The call was refused before dispatch.'), { category: cause?.category, code: cause?.code, mcpNotDispatched: true })
      }
      throw error
    }
  }

  /**
   * One of Mousse's own requests (`mousse/...`) to a running extension's server, started when needed. No agent can make
   * one: it is not a tool. Supports caller deadlines, generation pinning, pre-connect + pre-dispatch authorization
   * rechecks, and secret scrubbing on errors.
   */
  async requestExtension(
    installationId: string,
    method: string,
    params: Record<string, unknown> | ((dispatchTimeoutMs: number) => Record<string, unknown>),
    signalOrOptions?: AbortSignal | ExtensionRequestOptions
  ): Promise<unknown> {
    const opts: ExtensionRequestOptions =
      signalOrOptions && 'aborted' in signalOrOptions ? { signal: signalOrOptions } : (signalOrOptions ?? {})
    const timeoutMs = Math.max(1, Math.floor(opts.timeoutMs ?? EXTENSION_REQUEST_TIMEOUT_MS))
    const deadlineAt = this.now() + timeoutMs
    const remaining = (): number => deadlineAt - this.now()
    const scrubError = (error: unknown): never => {
      if (opts.scrubSecrets?.length && error instanceof Error) {
        const cleaned = scrubSearchSecrets(error.message, opts.scrubSecrets)
        if (cleaned !== error.message) {
          throw Object.assign(new Error(cleaned), { code: (error as { code?: unknown }).code, category: (error as { category?: unknown }).category })
        }
      }
      throw error
    }
    try {
      this.owned.assertAccepting()
      if (opts.signal?.aborted) throw abortFrom(opts.signal.reason)
      await opts.assertAllowed?.()
      opts.assertDispatchActive?.()
      if (opts.signal?.aborted) throw abortFrom(opts.signal.reason)
      const server = await this.resolveServer(installationId)
      if (server?.source !== 'extension') throw new Error(`No extension server ${installationId}.`)
      if (opts.expectedGeneration !== undefined && (server as Partial<ExtensionMcpServerConfig>).extensionGeneration !== opts.expectedGeneration) {
        throw new ExtensionTransportError('extension_inactive', `Extension ${server.name} changed before the request was sent.`)
      }
      const accounts = (): Accounts =>
        opts.caller ? this.extensionLaunch?.accountsFor(server, opts.caller) : undefined
      const connectRemaining = remaining()
      if (connectRemaining <= 0) throw new TimeoutError(`Timed out asking ${server.name}`)
      const connection = await withAbortTimeout(
        (connectSignal) => this.connect(server, undefined, connectSignal, accounts),
        connectRemaining,
        `Timed out connecting to ${server.name}`,
        opts.signal
      )
      if (opts.signal?.aborted) throw abortFrom(opts.signal.reason)
      if (opts.expectedGeneration !== undefined && (connection.config as Partial<ExtensionMcpServerConfig>).extensionGeneration !== opts.expectedGeneration) {
        throw new ExtensionTransportError('extension_inactive', `Extension ${server.name} changed while connecting.`)
      }
      // Recheck caller permissions, mutes, bot connection and generation after connecting and before dispatching.
      await opts.assertAllowed?.()
      // Synchronous final fence immediately before dispatch: zero awaits between this and `client.request`.
      if (opts.caller && accountSetKey(accounts()) !== connection.accounts) {
        throw new ExtensionTransportError('extension_inactive', `Allowed accounts for ${server.name} changed while connecting.`)
      }
      opts.assertDispatchActive?.()
      if (opts.signal?.aborted) throw abortFrom(opts.signal.reason)
      const { client } = connection
      if (!client.request) throw new Error(`${server.name} takes no such request.`)
      const dispatchRemaining = remaining()
      if (dispatchRemaining <= 0) throw new TimeoutError(`Timed out asking ${server.name}`)
      const payload = typeof params === 'function' ? params(dispatchRemaining) : params
      connection.inFlight += 1
      try {
        return await this.runTimed('mcp-call', dispatchRemaining, `Timed out asking ${server.name}`, opts.signal, (callSignal) =>
          client.request!({ method, params: payload }, { signal: callSignal, timeout: dispatchRemaining }))
      } finally {
        connection.inFlight -= 1
      }
    } catch (error) {
      scrubError(error)
    }
  }

  /**
   * Holds an OAuth server's sign-in (`FileMcpOAuthProvider.holdSignIn`) for a call that must not start one; refuses at
   * once when there is no session to use. Nothing to hold for a server that does not sign in with OAuth.
   */
  private async holdSignIn(server: McpServerConfig): Promise<(() => void) | undefined> {
    if (inferMcpAuthMode(server) !== 'oauth' || !server.url || !shouldAttachOAuthProvider(server)) return undefined
    // Throws `auth-required` when the owner never signed in, or signed out.
    await this.prepareOAuthProvider(server)
    return this.oauthProviders.get(mcpInstallationId(server))?.holdSignIn()
  }

  private async callConnected(
    server: McpServerConfig,
    descriptor: McpToolDescriptor,
    args: Record<string, unknown>,
    projectPath: string | undefined,
    signal: AbortSignal | undefined,
    actor: IntegrationActor,
    expected: McpToolExecutionPin | undefined,
    options: McpCallOptions | undefined,
    providerName: string,
    onDispatch?: () => void
  ): Promise<McpToolCallResult> {
    const assertPin = (tool: McpToolDescriptor | undefined): void => {
      if (expected && (!tool || (tool.installationId ?? tool.serverId) !== expected.installationId || tool.configRevision !== expected.configRevision || tool.toolName !== expected.toolName || (expected.schemaDigest !== undefined && sha256Bytes(canonicalJson(tool.inputSchema ?? {})) !== expected.schemaDigest))) throw Object.assign(new Error('MCP dependency changed since admission.'), { category: 'disabled', code: 'stale_revision' })
    }
    const accounts = (): Accounts => server.source === 'extension'
      ? this.extensionLaunch?.accountsFor(server, options?.extensionCaller ?? this.extensionCallerResolver?.(actor))
      : undefined
    const connection = await this.connect(server, projectPath, signal, accounts)
    if (expected && (mcpInstallationId(connection.config) !== expected.installationId || connection.config.configRevision !== expected.configRevision)) throw Object.assign(new Error('MCP connection does not match the admitted revision.'), { category: 'disabled', code: 'stale_revision' })
    if (expected) {
      // Connection/auth setup may have yielded while the installation or run was revoked.
      await expected.assertExecutionActive?.()
      this.invalidateDiscoveryCache()
      const currentActor = expected.requireProfileSelection ? { ...actor, mcpServerIds: undefined, mcpToolIds: undefined } : actor
      const current = await this.isToolCallAllowed(providerName, projectPath, currentActor)
      assertPin(current.descriptor)
      assertPin(this.toolMap.get(providerName))
      if (!current.allowed || current.server?.configRevision !== expected.configRevision) throw Object.assign(new Error(current.reason ?? 'MCP dependency is no longer admitted.'), { category: 'disabled', code: 'stale_revision' })
      if (signal?.aborted) throw Object.assign(new Error('MCP call cancelled before dispatch.'), { category: 'cancelled' })
    }
    // The caller's accounts were changed while it connected: this server still holds the earlier ones.
    if (accountSetKey(accounts()) !== connection.accounts) throw Object.assign(new Error(`The accounts of ${server.name} you may use changed, so nothing was sent. Try again.`), { category: 'disabled', code: 'stale_revision' })
    expected?.assertDispatchActive?.()
    // Caller-aware dispatch fence (e.g. live Bot disconnect or Thread mute during connect/auth wait).
    options?.assertDispatchActive?.()
    const timeoutMs = options?.timeoutMs ?? CALL_TOOL_TIMEOUT_MS
    connection.inFlight += 1
    try {
      const result = await this.runTimed(
        'mcp-call',
        timeoutMs,
        `Timed out calling MCP tool ${descriptor.toolName}`,
        signal,
        (callSignal) => {
          onDispatch?.()
          const extensionId = extensionIdOfServer(server)
          const session = extensionId
            ? options?.extensionSession ?? this.extensionSessionResolver?.({ extensionId, actor, ...(projectPath ? { projectPath } : {}) })
            : undefined
          return connection.client.callTool(
            withExtensionSessionMeta(server, { name: descriptor.toolName, arguments: args }, session),
            { signal: callSignal, timeout: timeoutMs }
          )
        }
      ).finally(() => {
        connection.inFlight -= 1
      })
      return mapMcpToolResult({
        result,
        provenance: {
          profileId: this.context.profileId,
          projectScope: projectPath,
          serverId: server.id,
          installationId: mcpInstallationId(server),
          configRevision: server.configRevision ?? '',
          toolName: descriptor.toolName,
          providerName: descriptor.providerName
        },
        artifacts: this.context.artifacts
      })
    } catch (err) {
      // The SDK told the server the call was cancelled. A stdio server that no longer answers a ping is stuck and is
      // restarted; one that answers keeps its process and its own state.
      if (err instanceof TimeoutError && connection.ownedStdio) this.checkAfterTimeout(connection)
      const classified = classifyTransportError(err)
      throw Object.assign(new Error(classified.message), { category: classified.category })
    }
  }

  async testServer(
    serverId: string,
    projectPath?: string,
    signal?: AbortSignal
  ): Promise<McpServerTestResult> {
    this.owned.assertAccepting()
    const server = await this.resolveServer(serverId, projectPath)
    if (!server) {
      return {
        success: false,
        error: `MCP server not found: ${serverId}`,
        errorCategory: 'missing',
        toolCount: 0,
        connected: false
      }
    }
    if (server.enabled === false || server.status === 'disabled') {
      return {
        success: false,
        error: `MCP server "${server.name}" is disabled.`,
        errorCategory: 'disabled',
        toolCount: 0,
        connected: false,
        status: 'disabled'
      }
    }
    if (server.status === 'missing-env' || (server.missingEnvVars?.length ?? 0) > 0) {
      return {
        success: false,
        error: `MCP server is missing environment: ${(server.missingEnvVars ?? []).join(', ')}`,
        errorCategory: 'missing-env',
        toolCount: 0,
        connected: false,
        status: 'missing-env'
      }
    }
    if (server.transport === 'stdio' && !server.command) {
      return {
        success: false,
        error: `MCP server "${server.name}" is missing a command.`,
        errorCategory: 'missing-executable',
        toolCount: 0,
        connected: false
      }
    }
    if ((server.transport === 'http' || server.transport === 'sse') && !server.url) {
      return {
        success: false,
        error: `MCP server "${server.name}" is missing a URL.`,
        errorCategory: 'unreachable',
        toolCount: 0,
        connected: false
      }
    }

    try {
      const tools = await this.listToolsForServer(server, projectPath, signal)
      const incompatible = tools.filter((tool) => tool.schemaError)
      if (tools.length > 0 && incompatible.length === tools.length) {
        return {
          success: false,
          error: 'MCP server advertised tools with incompatible schemas.',
          errorCategory: 'schema-incompatible',
          toolCount: tools.length,
          connected: true,
          diagnostics: incompatible.map((tool) => tool.schemaError!).filter(Boolean)
        }
      }
      return {
        success: true,
        toolCount: tools.length,
        connected: true,
        status: 'connected',
        diagnostics: incompatible.map((tool) => tool.schemaError!).filter(Boolean)
      }
    } catch (err) {
      const classified = classifyTransportError(err)
      if (classified.category === 'auth-required' || isUnauthorizedError(err)) {
        return {
          success: false,
          error: classified.message,
          errorCategory: 'auth-required',
          toolCount: 0,
          connected: false,
          status: 'auth-required'
        }
      }
      return {
        success: false,
        error: classified.message,
        errorCategory: classified.category,
        toolCount: 0,
        connected: false
      }
    }
  }

  /**
   * After a call to a stdio server timed out: the server is pinged, and restarted only when the ping fails too, and no
   * other call runs on it then. Runs as the profile's work, so the caller's error is not held for it.
   */
  private checkAfterTimeout(connection: ConnectedServer): void {
    const work = (async () => {
      if (await this.answersPing(connection)) return
      if (connection.inFlight === 0 && this.connections.get(connection.key) === connection) await this.closeConnected(connection)
    })().catch((error) => {
      logWarn('McpManager', `A stuck MCP server could not be restarted: ${redactSensitiveText(formatError(error))}`)
    })
    void this.awaitRaw('mcp-ping', work)
  }

  private async answersPing(connection: ConnectedServer): Promise<boolean> {
    const ping = connection.client.ping
    if (!ping || connection.closing) return false
    try {
      await withAbortTimeout(
        (signal) => ping.call(connection.client, { signal, timeout: this.pingTimeoutMs }),
        this.pingTimeoutMs,
        'Timed out pinging the MCP server',
        this.owned.signal
      )
      return true
    } catch {
      return false
    }
  }

  async restartServer(serverId: string): Promise<void> {
    const keys = [...this.connections.entries()]
      .filter(([, connection]) => mcpInstallationId(connection.config) === serverId)
      .map(([key]) => key)
    const exact = this.connections.get(serverId)
    const targets = exact ? [serverId] : keys.length > 0 ? keys : []
    try {
      await Promise.all(targets.map(async (key) => {
        const connection = this.connections.get(key)
        if (connection) await this.closeConnected(connection)
      }))
    } finally {
      this.extensionCrashHistory.delete(serverId)
      this.trippedExtensionServers.delete(serverId)
      this.invalidateDiscoveryCache()
    }
  }

  /** Only the explicit Restart action re-lists; config and sign-in changes merely close. */
  async refreshEnabledServer(serverId: string): Promise<void> {
    try {
      const entries = await this.getEnabledToolsByServer(undefined, undefined, { signIn: false, installationId: serverId })
      for (const entry of entries) if (entry.error) logWarn('McpManager', `Restarted MCP server could not be listed: ${redactSensitiveText(entry.error)}`)
    } catch (error) {
      logWarn('McpManager', `Restarted MCP server could not be listed: ${redactSensitiveText(formatError(error))}`)
    }
  }

  lookupTool(providerName: string): McpToolDescriptor | undefined {
    return this.toolMap.get(providerName)
  }

  private operationSignal(external?: AbortSignal): AbortSignal {
    return combineSignals([this.owned.signal, external])
  }

  private awaitRaw<T>(label: string, work: Promise<T>): Promise<T> {
    return this.owned.observe(label, work)
  }

  private startDrain(): void {
    if (this.drain) return
    const work = this.drainOwned().catch((error) => {
      if (this.drain === work) this.drain = null
      throw error
    })
    this.drain = work
    void this.awaitRaw('mcp-drain', work)
  }

  private async drainOwned(): Promise<void> {
    this.invalidateDiscoveryCache()
    this.extensionCrashHistory.clear()
    this.trippedExtensionServers.clear()
    const errors: unknown[] = []
    const closeKnown = async (): Promise<void> => {
      const pending: Promise<void>[] = []
      for (const connection of [...this.connections.values()]) {
        pending.push(this.closeConnected(connection))
      }
      for (const attempt of [...this.connecting.values()]) {
        pending.push(
          attempt.then(
            (connection) => this.closeConnected(connection),
            () => undefined
          )
        )
      }
      const results = await Promise.allSettled(pending)
      for (const result of results) {
        if (result.status === 'rejected') errors.push(result.reason)
      }
    }
    await closeKnown()
    if (this.connecting.size > 0 || this.connections.size > 0) {
      await closeKnown()
    }
    if (errors.length > 0) {
      throw errors[0]
    }
  }

  private retainConnection(connection: ConnectedServer): void {
    if (connection.releaseLifetime) return
    let release!: () => void
    const lifetime = new Promise<void>((resolve) => {
      release = resolve
    })
    connection.releaseLifetime = release
    void this.awaitRaw('mcp-connection', lifetime)
  }

  /**
   * The client closed on its own (the server exited, its stream ended): the connection is dropped if
   * it is still the current one, so the next call connects again. A close Mousse started is left to it.
   */
  private evictClosed(connection: ConnectedServer): void {
    if (connection.closing || this.connections.get(connection.key) !== connection) return
    this.connections.delete(connection.key)
    if (connection.config.source === 'extension' && connection.config.transport === 'stdio' && !this.owned.stopping) {
      this.recordExtensionCrash(connection.config, connection.stderr.at(-1)?.trim() || 'process exited unexpectedly')
    }
    const work = this.performClose(connection).catch(() => {
      // Already closed: whatever its transport says, nothing is left to retry.
      connection.releaseLifetime?.()
      connection.releaseLifetime = undefined
    })
    connection.closing = work
    void this.awaitRaw('mcp-close', work)
  }

  private closeConnected(connection: ConnectedServer): Promise<void> {
    if (connection.closing) return connection.closing
    const work = this.performClose(connection).catch((error) => {
      if (connection.closing === work) connection.closing = undefined
      throw error
    })
    connection.closing = work
    void this.awaitRaw('mcp-close', work)
    return work
  }

  private async performClose(connection: ConnectedServer): Promise<void> {
    let closeError: unknown
    try {
      await connection.client.close()
    } catch (error) {
      closeError = error
    }
    if (connection.transport) {
      try {
        await connection.transport.close()
      } catch (error) {
        closeError ??= error
      }
    }
    if (closeError) throw closeError
    if (this.connections.get(connection.key) === connection) {
      this.connections.delete(connection.key)
    }
    connection.releaseLifetime?.()
    connection.releaseLifetime = undefined
  }

  private async runTimed<T>(
    label: string,
    timeoutMs: number,
    message: string,
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const combined = this.operationSignal(signal)
    // A call or a listing is the work of the turn that makes it (its thread, `currentWorkScope`); a connection is the profile's.
    return this.owned.run(label, async () => {
      return withAbortTimeout(
        (callSignal) => {
          const raw = run(callSignal)
          void this.awaitRaw(`${label}-raw`, raw)
          return raw
        },
        timeoutMs,
        message,
        combined
      )
    })
  }

  private async listToolsForServer(
    server: McpServerConfig,
    projectPath?: string,
    signal?: AbortSignal
  ): Promise<McpToolDescriptor[]> {
    if (isPrivateExtensionServer(server)) return []
    // Every caller sees this list, so it comes from a server without the accounts only some of them may use.
    const connection = await this.connect(server, projectPath, signal, () => server.source === 'extension' ? this.extensionLaunch?.accountsFor(server) : undefined)
    const installationId = mcpInstallationId(server)
    // A tool keeps the name it was given on an earlier listing of its installation, so a name a
    // runtime holds stays valid; a tool the server no longer lists loses its entry below.
    const earlier = new Map<string, string>()
    for (const [name, tool] of this.toolMap) {
      if ((tool.installationId ?? tool.serverId) === installationId) earlier.set(tool.id, name)
    }
    const tools: McpToolDescriptor[] = []
    const taken = new Set(this.toolMap.keys())
    const listed = new Set<string>()
    let cursor: string | undefined
    do {
      const result = await this.runTimed(
        'mcp-list',
        LIST_TOOLS_TIMEOUT_MS,
        `Timed out listing tools for ${server.name}`,
        signal,
        (callSignal) => connection.client.listTools({ signal: callSignal, cursor })
      )
      for (const tool of result.tools) {
        const schemaError = describeSchemaError(tool.inputSchema)
        const id = `${installationId}:${tool.name}`
        const kept = earlier.get(id)
        const providerName = kept && !listed.has(kept)
          ? kept
          : allocateProviderToolName({
              serverName: server.name,
              toolName: tool.name,
              installationId,
              taken
            })
        taken.add(providerName)
        listed.add(providerName)
        const descriptor: McpToolDescriptor = {
          id,
          serverId: server.id,
          serverName: server.name,
          toolName: tool.name,
          providerName,
          description: redactSensitiveText(tool.description ?? ''),
          inputSchema: tool.inputSchema,
          outputSchema: tool.outputSchema,
          installationId,
          configRevision: server.configRevision,
          profileId: this.context.profileId,
          schemaError,
          ...(typeof tool.annotations?.readOnlyHint === 'boolean' ? { readOnlyHint: tool.annotations.readOnlyHint } : {})
        }
        tools.push(descriptor)
      }
      cursor = result.nextCursor
    } while (cursor)
    if (!this.owned.stopping) {
      for (const name of earlier.values()) if (!listed.has(name)) this.toolMap.delete(name)
      for (const tool of tools) this.toolMap.set(tool.providerName, tool)
    }
    return tools
  }

  /**
   * The server's shared connection, opened when there is none. The connection, and its attempt to open, live as long as
   * the profile's MCP work (`owned`), never as long as the call that opened it: `signal` only ends this caller's wait,
   * so a call that is stopped (a bot's turn ending) never closes the connection other calls use. `accounts`: the
   * accounts an extension's server is given; callers with other accounts get another connection. Mousse's own requests
   * name none and reach every account.
   */
  private async connect(
    server: McpServerConfig,
    projectPath?: string,
    signal?: AbortSignal,
    accounts: () => Accounts = () => undefined
  ): Promise<ConnectedServer> {
    if (signal?.aborted) throw abortFrom(signal.reason)
    if (server.source === 'extension') {
      const tripped = this.trippedExtensionServers.get(mcpInstallationId(server))
      if (tripped) throw new ExtensionTransportError('crash_loop', tripped.message)
    }
    let given = accounts()
    const keyOf = () => `${buildConnectionKey(server, this.context.profileId, projectPath)}::${accountSetKey(given)}`
    let key = keyOf()
    const existing = this.connections.get(key)
    if (existing && !existing.closing) return existing
    if (existing?.closing) {
      await untilAborted(existing.closing.catch(() => undefined), signal)
      // It may have closed because the accounts changed.
      given = accounts()
      key = keyOf()
      const current = this.connections.get(key)
      if (current && !current.closing) return current
    }
    if (this.owned.stopping) throw abortFrom(this.owned.signal.reason)
    this.owned.assertAccepting()
    const inflight = this.connecting.get(key)
    if (inflight) return untilAborted(inflight, signal)

    const attempt = observePromise(
      // A connection is shared by every thread: the profile's work, whichever turn asked for it first.
      this.owned.run('mcp-connect', async () => {
        const connection = await this.connectWithBackoff(server, key, given)
        if (this.owned.stopping) {
          await this.closeConnected(connection)
          throw abortFrom(this.owned.signal.reason)
        }
        connection.projectPath = projectPath
        this.connections.set(key, connection)
        let relisting: Promise<void> | undefined
        let listChanged = false
        connection.client.onToolsChanged?.(() => {
          if (connection.closing || this.connections.get(key) !== connection) return Promise.resolve()
          listChanged = true
          relisting ??= (async () => {
            do {
              listChanged = false
              try { await this.listToolsForServer(server, projectPath) }
              catch (error) { logWarn('McpManager', `Tools changed but could not be listed: ${redactSensitiveText(formatError(error))}`) }
              this.invalidateDiscoveryCache()
            } while (listChanged && !this.owned.stopping && !connection.closing && this.connections.get(key) === connection)
          })().finally(() => { relisting = undefined })
          return relisting
        })
        this.retainConnection(connection)
        return connection
      }, null)
    )
    this.connecting.set(key, attempt)
    void attempt.then(
      () => undefined,
      () => undefined
    ).finally(() => {
      if (this.connecting.get(key) === attempt) this.connecting.delete(key)
    })
    return untilAborted(attempt, signal)
  }

  private async connectWithBackoff(
    server: McpServerConfig,
    key: string,
    accounts: Accounts
  ): Promise<ConnectedServer> {
    // The connection's own lifetime: the profile's MCP work, never a caller's.
    const combined = this.operationSignal()
    let lastError: unknown
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (combined.aborted) throw abortFrom(combined.reason)
      try {
        return await this.connectOnce(server, key, accounts, combined)
      } catch (err) {
        if (err instanceof TypeError) throw err
        const classified = classifyTransportError(err)
        if (
          server.source === 'extension' &&
          server.transport === 'stdio' &&
          !(err instanceof ExtensionTransportError) &&
          !(err instanceof TimeoutError) &&
          classified.category !== 'cancelled' &&
          classified.category !== 'timeout' &&
          !this.owned.stopping
        ) {
          const tripped = this.recordExtensionCrash(server, formatError(err))
          if (tripped) throw new ExtensionTransportError('crash_loop', tripped.message)
        }
        if (
          isUnauthorizedError(err) ||
          err instanceof ExtensionTransportError ||
          classified.category === 'cancelled' ||
          classified.category === 'missing-executable' ||
          classified.category === 'unreachable' ||
          classified.category === 'dns'
        ) {
          throw err
        }
        lastError = err
        const jitter = this.connectBackoffBaseMs > 0 ? Math.floor(Math.random() * Math.min(100, this.connectBackoffBaseMs)) : 0
        const delayMs = this.connectBackoffBaseMs * 2 ** attempt + jitter
        await abortableDelay(delayMs, combined)
      }
    }
    throw lastError instanceof Error ? lastError : new Error(formatError(lastError))
  }

  private async connectOnce(
    server: McpServerConfig,
    key: string,
    accounts: Accounts,
    signal: AbortSignal
  ): Promise<ConnectedServer> {
    if (this.clientFactory) {
      let raw: Promise<InjectedMcpClient> | undefined
      try {
        const client = await withAbortTimeout(
          (callSignal) => {
            raw = this.clientFactory!.connect(server, key, callSignal)
            void this.awaitRaw('mcp-connect-raw', raw)
            return raw
          },
          START_TIMEOUT_MS,
          `Timed out starting MCP server ${server.name}`,
          signal
        )
        const connection: ConnectedServer = { client, config: server, stderr: [], key, accounts: accountSetKey(accounts), ownedStdio: false, inFlight: 0 }
        this.listenForPanelEvents(connection)
        // An injected client has no `onclose`: closing it, by anyone, drops the connection.
        const close = client.close.bind(client)
        client.close = async () => {
          await close()
          this.evictClosed(connection)
        }
        return connection
      } catch (error) {
        if (raw) {
          void this.awaitRaw(
            'mcp-connect-late-close',
            raw.then(
              (client) => client.close(),
              () => undefined
            )
          )
        }
        throw error
      }
    }

    // Extension servers never sign in through Mousse's OAuth flow: their headers are their only credentials.
    const authMode = server.source === 'extension' ? 'static' : inferMcpAuthMode(server)
    if (authMode === 'oauth') {
      await this.prepareOAuthProvider(server)
    }

    const client = new Client({ name: 'mousse', version: mousseVersion() }, { capabilities: {} })
    const stderrLines: string[] = []
    const oauth =
      authMode === 'oauth' ? this.oauthProviders.get(mcpInstallationId(server)) : undefined
    const transport = await this.createTransport(server, stderrLines, oauth, signal, accounts)
    try {
      await withAbortTimeout(
        (callSignal) => {
          if (callSignal.aborted) throw abortFrom(callSignal.reason)
          const raw = client.connect(transport)
          void this.awaitRaw('mcp-connect-raw', raw)
          return raw
        },
        START_TIMEOUT_MS,
        `Timed out starting MCP server ${server.name}`,
        signal
      )
    } catch (error) {
      void this.awaitRaw('mcp-connect-late-close', transport.close().catch(() => undefined))
      throw error
    }

    const wrapped: InjectedMcpClient = {
      onToolsChanged: listener => { client.setNotificationHandler(ToolListChangedNotificationSchema, listener) },
      // Only an extension server's client listens for panel events (`listenForPanelEvents`).
      onExtensionPanelEvent: listener => {
        client.setNotificationHandler(PanelEventNotificationSchema, (notification) => listener(notification.params))
      },
      listTools: async (options) => {
        const result = await requestWithSignal(
          client,
          'listTools',
          options?.cursor ? { cursor: options.cursor } : undefined,
          options
        )
        return {
          tools: result.tools ?? [],
          nextCursor: result.nextCursor
        }
      },
      callTool: async (args, options) => requestWithSignal(client, 'callTool', args, options),
      request: async (request, options) => client.request(request as Parameters<typeof client.request>[0], ResultSchema, options),
      ping: async (options) => client.ping({ ...(options?.signal ? { signal: options.signal } : {}), ...(options?.timeout ? { timeout: options.timeout } : {}) }),
      close: async () => {
        await client.close()
      }
    }

    const connection: ConnectedServer = {
      client: wrapped,
      transport,
      config: server,
      stderr: stderrLines,
      key,
      accounts: accountSetKey(accounts),
      ownedStdio: transport instanceof OwnedStdioClientTransport,
      inFlight: 0
    }
    client.onclose = () => this.evictClosed(connection)
    this.listenForPanelEvents(connection)
    return connection
  }

  private async prepareOAuthProvider(server: McpServerConfig): Promise<void> {
    if (!server.url || !shouldAttachOAuthProvider(server)) return

    let provider = this.oauthProviders.get(mcpInstallationId(server))
    if (!provider) {
      provider = await FileMcpOAuthProvider.create(
        mcpInstallationId(server),
        server.url,
        resolveAuthConfig(server),
        this.openExternal,
        {
          oauthDir: this.oauthDir(),
          profileId: this.context.profileId,
          signal: this.owned.signal
        }
      )
      this.oauthProviders.set(mcpInstallationId(server), provider)
    }

    if (!provider.tokens()?.access_token) {
      throw Object.assign(
        new Error(`MCP server "${server.name}" requires OAuth. Use "Connect" in Settings to sign in.`),
        { category: 'auth-required' }
      )
    }
  }

  private async createTransport(
    server: McpServerConfig,
    stderrLines: string[],
    authProvider: FileMcpOAuthProvider | undefined,
    signal: AbortSignal,
    accounts: Accounts
  ): Promise<Transport> {
    // `signal` is the connection's lifetime (`connectWithBackoff`): every request on it ends with that, never with the
    // call that opened it. A request's own signal (its timeout, a stop) reaches the SDK request, which cancels it.
    const abort = signal
    if (server.source === 'extension') return this.createExtensionTransport(server, stderrLines, abort, accounts)
    if (server.transport === 'stdio') {
      if (!server.command) {
        throw new Error(`MCP server ${server.name} is missing a command.`)
      }
      const env = {
        ...getDefaultEnvironment(),
        ...Object.fromEntries(
          Object.entries(resolveRecord(server.env, this.context.secrets)).filter(([, value]) => value.length > 0)
        )
      }
      const transport = new OwnedStdioClientTransport({
        command: server.command,
        args: server.args ?? [],
        env,
        cwd: server.cwd,
        signal: abort,
        // A display variable the server's settings name, even empty, stays as they say.
        desktop: async () => {
          const desktop = await currentDesktopVariables()
          for (const name of Object.keys(server.env ?? {})) delete desktop[name]
          return desktop
        }
      })
      transport.stderr.on('data', (chunk) => {
        stderrLines.push(redactSensitiveText(String(chunk).slice(0, 4_000)))
        if (stderrLines.length > 20) stderrLines.shift()
      })
      return transport
    }

    if (!server.url) {
      throw new Error(`MCP server ${server.name} is missing a URL.`)
    }

    const headers = resolveRecord(server.headers, this.context.secrets)
    const requestInit = { headers: pruneEmptyHeaders(headers), signal: abort }
    const fetchFn = ((url: RequestInfo | URL, init?: RequestInit) =>
      fetch(url, { ...init, signal: combineSignals([init?.signal ?? undefined, abort]) })) as typeof fetch
    const transportOptions = {
      requestInit,
      fetch: fetchFn,
      ...(authProvider ? { authProvider } : {})
    }

    return server.transport === 'sse'
      ? new SSEClientTransport(new URL(server.url), transportOptions)
      : new StreamableHTTPClientTransport(new URL(server.url), transportOptions)
  }

  /**
   * The restricted transport of an extension server (`extensionTransport.ts`): launch data comes from the active
   * installed record, values expand only `${extensionRoot}` and declared `${secret:<slot>}`, the child starts from a
   * minimal environment, and remote URLs (and redirects) must be HTTPS to a declared host. `accounts`: the accounts it
   * is given.
   */
  private createExtensionTransport(server: McpServerConfig, stderrLines: string[], abort: AbortSignal, accounts: Accounts): Transport {
    const launch = this.extensionLaunch?.resolveLaunch(server, accounts)
    if (!launch) throw new ExtensionTransportError('extension_inactive', `The extension behind ${server.name} is not active.`)
    const ctx = {
      extensionId: launch.extensionId,
      extensionRoot: launch.extensionRoot,
      declaredSecretSlots: launch.declaredSecretSlots,
      // Only the launch's own store reader: the general adapter falls back to the daemon's environment.
      resolveSecret: (name: string) => launch.resolveSecret?.(name)
    }
    if (launch.transport === 'stdio') {
      if (!launch.command) throw new Error(`MCP server ${server.name} is missing a command.`)
      const { env: baseEnv } = buildExtensionChildEnv(launch.env, ctx)
      const resolved = resolveExtensionStdioCommand(
        launch.command,
        launch.args ?? [],
        baseEnv,
        launch.extensionRoot,
        this.extensionStdioRuntime
      )
      const transport = new OwnedStdioClientTransport({
        command: resolved.command,
        args: resolved.args,
        env: resolved.env,
        exactEnv: true,
        cwd: launch.extensionRoot,
        signal: abort
      })
      transport.stderr.on('data', (chunk) => {
        stderrLines.push(redactSensitiveText(String(chunk).slice(0, 4_000)))
        if (stderrLines.length > 20) stderrLines.shift()
      })
      return transport
    }
    if (!launch.url) throw new Error(`MCP server ${server.name} is missing a URL.`)
    const url = assertExtensionRemoteUrlAllowed(launch.url, launch.allowedHosts)
    const { env: headers } = resolveExtensionServerEnv(launch.headers, ctx)
    const guarded = createExtensionFetch(launch.allowedHosts, undefined, { sensitiveHeaders: extensionSecretHeaderNames(launch.headers) })
    const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) =>
      guarded(input, { ...init, signal: combineSignals([init?.signal ?? undefined, abort]) })) as typeof fetch
    const transportOptions = { requestInit: { headers: pruneEmptyHeaders(headers), signal: abort }, fetch: fetchFn }
    return launch.transport === 'sse'
      ? new SSEClientTransport(url, transportOptions)
      : new StreamableHTTPClientTransport(url, transportOptions)
  }

  private async resolveServer(serverId: string, projectPath?: string): Promise<McpServerConfig | undefined> {
    const snapshot = await this.owned.run('mcp-discover', () =>
      this.registry.discover({ projectPath, redactSecrets: false })
    )
    const exact = snapshot.servers.find(
      (server) => server.id === serverId || server.installationId === serverId
    )
    if (exact) return exact
    const named = snapshot.servers.filter((server) => server.name === serverId)
    if (named.length > 1) {
      throw new Error(`MCP server name is ambiguous; use an installation id: ${serverId}`)
    }
    return named[0]
  }

  private oauthDir(): string {
    return assertOwnedPath(
      this.context.profileRoot,
      getManagedMcpOAuthDir(this.context.profileRoot),
      'MCP OAuth directory'
    )
  }
}

/** `work`, or an abort error as soon as `signal` aborts: the caller stops waiting; the work goes on. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work
  if (signal.aborted) return Promise.reject(abortFrom(signal.reason))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortFrom(signal.reason))
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

async function requestWithSignal(
  client: Client,
  method: 'listTools' | 'callTool',
  params: unknown,
  options?: { signal?: AbortSignal; timeout?: number }
): Promise<any> {
  const requestOptions = { signal: options?.signal, timeout: options?.timeout }
  if (method === 'listTools') {
    return client.listTools((params ?? {}) as { cursor?: string }, requestOptions)
  }
  return client.callTool(
    params as { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> },
    undefined,
    requestOptions
  )
}

function resolveAuthConfig(server: McpServerConfig) {
  if (!server.auth) return undefined
  return {
    ...(server.auth.clientId ? { clientId: contextSafe(server.auth.clientId) } : {}),
    ...(server.auth.clientSecret ? { clientSecret: contextSafe(server.auth.clientSecret) } : {}),
    ...(server.auth.scopes?.length ? { scopes: server.auth.scopes } : {})
  }
}

function contextSafe(value: string): string {
  return value
}

function pruneEmptyHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([, value]) => value.trim().length > 0))
}

function isUnauthorizedError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : ''
  if (name === 'UnauthorizedError' || (err as { category?: unknown } | undefined)?.category === 'auth-required') return true
  const classified = classifyTransportError(err)
  return classified.category === 'auth-required' || classified.category === 'unauthorized'
}

function describeSchemaError(schema: Record<string, unknown> | undefined): string | undefined {
  if (!schema) return undefined
  if (schema.type && schema.type !== 'object' && schema.type !== 'null') {
    return `Unsupported tool input schema type: ${String(schema.type)}`
  }
  return undefined
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
