import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { HarnessCaps } from '../../../../../shared/harness/types'
import type { LocalModelFacts } from '../../../../../shared/localServers'
import { hasContainmentEvidence, PI_RPC_EVIDENCE_ITEMS, PI_RPC_NO_SHELL_ITEMS, type ContainmentEvidence } from '../../../containmentEvidence'
import type { DriverContext, DriverRuntime, LiveProcessHost } from '../../../driver'
import { PiRpcEngine, type PiEngineCatalog, type PiMousseTool, type PiRpcEngineOptions } from '../../../pi/engine'
import type { PiRuntimePaths } from '../../../pi/launch'
import type { PiOAuthSource } from '../../../pi/oauthBroker'
import { piShellPath } from '../../../pi/settings'
import { instanceStateDir } from '../../../instances'
import { piInstanceRuntime, type PiCredentials, type PiWorkerContext } from '../instance'

/**
 * Pi's agent as its own process (PR 2 §4): every `pi:*` instance, except the retired providers
 * (`../retired.ts`).
 *
 * - Containment and tool control are `weak`/`approval_only` (these caps) wherever the evidence suite
 *   has not passed for this platform and Pi version: Mousse sees and can refuse every call, but does
 *   not run the tools. Where it passed they are `strong`/`exact` (`piRpcCaps`), and the engine runs
 *   agent definitions. Where it passed without the contained shell (a no-shell record) they are
 *   `weak`/`exact`: the engine runs agent definitions, and a definition's shell asks a person first.
 * - `budgets: 'hard'`: every model request is charged through the guarded request wrapper
 *   (`/pi/request`) and every tool call at the gate, and the next one is refused before it starts
 *   once a turn or tool-call limit is reached.
 * - `spendLimits: 'reserved'`: under a token or USD limit every request is reserved first at its
 *   final wire cap, sized to fit what is left, and its final payload is checked before it is sent
 *   (PR 4 §5b). A model whose API does not always send the cap, or an unpriced model under a USD
 *   limit, or an effort whose smallest request cannot fit the limit, is refused at admission
 *   (`spendModel`).
 * - `fork: 'native'`: the engine branches the Pi session and binds the branch to the fork's thread,
 *   whose first turn resumes it; when it cannot (a turn before 2c, a stopped one), the fork hands
 *   the history over.
 */
export const PI_RPC_CAPS: HarnessCaps = Object.freeze({
  steer: 'native',
  // An assistant message ends with its tool calls before Pi runs them: a person's steer waits from there to their
  // results, and cuts in while Pi writes (docs/design/steer-and-interruptions.md §3). No release window: it is for
  // `start` providers.
  steerBoundary: 'announce',
  steerSettleMs: null,
  interrupt: true,
  rollback: 'none',
  fork: 'native',
  events: 'rich',
  containment: 'weak',
  historyInjection: 'prompt',
  mcp: true,
  childPolicy: 'enforced',
  contextUsage: 'reported',
  toolControl: 'approval_only',
  autoPermissionMode: false,
  budgets: 'hard',
  spendLimits: 'reserved'
})

/** What decides whether the evidence suite passed here: the platform, the pinned Pi and the records. */
export interface PiRpcEvidenceInput {
  platform: NodeJS.Platform
  /** The pinned Pi's version; unknown never matches a record. */
  piVersion: string | undefined
  evidence?: readonly ContainmentEvidence[]
}

/**
 * What the evidence suite proved on this platform for this exact Pi version (`containmentEvidence.ts`):
 * every item, the contained shell included (`shell`); every item but the contained shell
 * (`no_shell`, a no-shell record); or nothing (`none`).
 */
export type PiRpcEvidenceLevel = 'shell' | 'no_shell' | 'none'

export function piRpcEvidenceLevel(input: PiRpcEvidenceInput): PiRpcEvidenceLevel {
  if (!input.piVersion) return 'none'
  const query = { driver: 'pi', kind: 'tools', platform: input.platform, cliVersion: input.piVersion } as const
  if (hasContainmentEvidence({ ...query, items: PI_RPC_EVIDENCE_ITEMS }, input.evidence)) return 'shell'
  if (hasContainmentEvidence({ ...query, items: PI_RPC_NO_SHELL_ITEMS }, input.evidence)) return 'no_shell'
  return 'none'
}

/**
 * Whether the engine runs agent definitions here: a record with or without the contained shell.
 * Without one the engine stays `weak`/`approval_only` and runs no definition.
 */
export function piRpcHasEvidence(input: PiRpcEvidenceInput): boolean {
  return piRpcEvidenceLevel(input) !== 'none'
}

/**
 * The engine's caps here (PR 2 §4, S7): `strong`/`exact` where every item passed, `weak`/`exact`
 * where every item but the contained shell did, else `weak`/`approval_only`.
 */
export function piRpcCaps(input: PiRpcEvidenceInput): HarnessCaps {
  const level = piRpcEvidenceLevel(input)
  return level === 'shell' ? PI_RPC_EXACT_CAPS : level === 'no_shell' ? PI_RPC_NO_SHELL_CAPS : PI_RPC_CAPS
}

/** The engine's caps where its evidence suite passed. */
export const PI_RPC_EXACT_CAPS: HarnessCaps = Object.freeze({ ...PI_RPC_CAPS, containment: 'strong', toolControl: 'exact' })

/**
 * The engine's caps where its evidence suite passed without the contained shell: Mousse decides
 * every call (`exact`), but Pi's shell runs uncontained (`weak`). So a definition's shell command
 * asks a person first, bound to the exact command, and an unattended definition runs none
 * (`PiRpcEngine.gate`). Checkpoint restore still reviews the diff, as `weak` containment does.
 */
export const PI_RPC_NO_SHELL_CAPS: HarnessCaps = Object.freeze({ ...PI_RPC_CAPS, toolControl: 'exact' })

/** The pinned Pi's version, read from the packaged runtime once; undefined when it cannot be read. */
export function piRuntimeVersion(root: string): string | undefined {
  const known = runtimeVersions.get(root)
  if (known !== undefined || runtimeVersions.has(root)) return known
  let version: string | undefined
  try {
    const parsed = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown }
    version = typeof parsed.version === 'string' ? parsed.version : undefined
  } catch {
    version = undefined
  }
  runtimeVersions.set(root, version)
  return version
}
const runtimeVersions = new Map<string, string | undefined>()

/** What the RPC engine needs from the profile. */
export interface PiRpcDriverOptions {
  /** The packaged runtime (`piRuntimePaths(applicationRoot)`). */
  runtime(): PiRuntimePaths
  /** The instance provider's full Mousse catalogue and its revision. */
  catalog(providerId: string): PiEngineCatalog
  /** The stored key of a provider, if it has one. */
  apiKey?(providerId: string): string | undefined
  /** Local servers: a model's facts for the turn policy, and a bounded read of the list at dispatch (`PiRpcEngineOptions.localModel`). */
  local?: {
    facts(providerId: string, modelId: string): LocalModelFacts | undefined
    has(providerId: string): boolean
    refresh(providerId: string, options?: { signal?: AbortSignal }): Promise<unknown>
  }
  /** Mousse's tools for a thread, with their class; as `runId`'s turn is offered them when given (`ToolRegistry.listForTurn`). */
  mousseTools?(threadId: string, runId?: string): PiMousseTool[]
  /** The user's own MCP tools a turn is offered, proxied through Mousse's MCP server (`userMcp: 'proxy'`). */
  userMcpTools?(threadId: string, runId?: string): Promise<PiMousseTool[]>
  /**
   * Ids the provider's stored credential carries beside its key (Cloudflare's account and gateway
   * ids): they reach the child's environment, never a credential.
   */
  credentialEnv?(providerId: string): Readonly<Record<string, string>> | undefined
  /**
   * The stable subject of the credential the instance runs with (`apikey:`, `oauth:`, `ambient:`;
   * already one-way), for the gateway's account fence; undefined when it cannot be established.
   */
  identity?(providerId: string): string | undefined | Promise<string | undefined>
  /** Mousse's OAuth credentials for pi-ai's OAuth providers (`piOAuthBroker(providerAuth)`); Mousse is the only refresher. */
  oauth?: PiOAuthSource
  /**
   * Each process a bot turn starts, by pid and bot thread: its supervision
   * (`BotProcessRegistry.attachThread`, Bot Phase 1 §5.9). Without it no bot turn runs on Pi.
   */
  onBotProcess?(pid: number, threadId: string): void
  /** Test seams for the evidence check: the platform (default `process.platform`) and the records (default `CONTAINMENT_EVIDENCE`). */
  platform?: NodeJS.Platform
  evidence?: readonly ContainmentEvidence[]
  /** Test seams passed through to the engine. */
  engine?: Partial<Pick<PiRpcEngineOptions, 'warmMs' | 'delegateWarmMs' | 'maxIdleSessions' | 'readyDeadlineMs' | 'commandDeadlineMs' | 'settings' | 'host' | 'adjustLaunch' | 'onCommand' | 'testEnv'>>
}

/** The evidence inputs of a profile's RPC options. */
export function piRpcEvidenceOf(options: PiRpcDriverOptions): PiRpcEvidenceInput {
  let piVersion: string | undefined
  try {
    piVersion = piRuntimeVersion(options.runtime().root)
  } catch {
    piVersion = undefined
  }
  return { platform: options.platform ?? process.platform, piVersion, ...(options.evidence ? { evidence: options.evidence } : {}) }
}

export function createRpcRuntime(context: DriverContext, providerId: string, label: string, credentials: () => PiCredentials | undefined, options: PiRpcDriverOptions, worker?: PiWorkerContext): DriverRuntime {
  const capabilities = piRpcCaps(piRpcEvidenceOf(options))
  const notice = engineNotice(context, label)
  const engine = new PiRpcEngine({
    instanceId: context.instanceId,
    provider: providerId,
    label,
    capabilities: {
      steer: capabilities.steer,
      steerBoundary: capabilities.steerBoundary,
      steerSettleMs: capabilities.steerSettleMs,
      interrupt: capabilities.interrupt,
      rollback: capabilities.rollback,
      fork: capabilities.fork,
      events: capabilities.events,
      containment: capabilities.containment,
      historyInjection: capabilities.historyInjection,
      mcp: capabilities.mcp,
      childPolicy: capabilities.childPolicy
    },
    env: () => context.env,
    stateDir: context.stateDir,
    runtime: () => options.runtime(),
    catalog: () => options.catalog(providerId),
    ...(options.local?.has(providerId)
      ? { localModel: (modelId: string) => options.local!.facts(providerId, modelId), refreshLocal: (signal: AbortSignal) => options.local!.refresh(providerId, { signal }) }
      : {}),
    ...(options.apiKey ? { apiKey: () => options.apiKey!(providerId) } : {}),
    ...(options.oauth ? { oauth: options.oauth } : {}),
    extraEnv: () => ({ ...(options.credentialEnv?.(providerId) ?? {}), ...(context.config.env ?? {}) }),
    shellPath: () => piShellPath({ env: context.env.env }),
    ...(options.mousseTools ? { mousseTools: (threadId: string, runId?: string) => options.mousseTools!(threadId, runId) } : {}),
    ...(options.userMcpTools ? { userMcpTools: (threadId: string, runId?: string) => options.userMcpTools!(threadId, runId) } : {}),
    // A new session seeded with the chat's history tells the thread (`history_injected`).
    notice: (threadId, { message }) => notice.send(threadId, message),
    ...(options.onBotProcess ? { onBotProcess: (pid: number, threadId: string) => options.onBotProcess!(pid, threadId) } : {}),
    // A bot turn's locked environment passes cloud credentials only to an instance that runs on them.
    credentialKind: async () => {
      try {
        return (await base.auth({ force: false })).credential ?? 'unknown'
      } catch {
        return 'unknown'
      }
    },
    ...options.engine
  })
  // The first turn of the instance on this engine says so, once ("Engine notice").
  const startTurn: PiRpcEngine['startTurn'] = (input, ...rest) => {
    notice.show(input.threadId)
    return engine.startTurn(input, ...rest)
  }
  // Every other member is the engine's own, bound to it.
  const adapter = new Proxy(engine, {
    get: (target, property) => {
      if (property === 'startTurn') return startTurn
      const value = Reflect.get(target, property, target) as unknown
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    }
  })
  const base = piInstanceRuntime(context.instanceId, providerId, credentials, adapter, worker)
  const credential = credentialChanges(engine, () => options.identity?.(providerId), Boolean(options.identity))
  return {
    ...base,
    spendModel: (model) => engine.spendModel(model),
    setLiveHost: (host) => notice.setHost(host),
    ...(options.identity ? { identity: () => credential.read() } : {}),
    // A sign-in that succeeded, a sign-out or another surface's change, compared by the credential's
    // subject: an OAuth sign-in, sign-out or account change retires every process with what it held
    // (handle, auth.json); a key or ambient change lets running turns finish.
    ...(base.signIn
      ? {
          signIn: async (...args: Parameters<NonNullable<DriverRuntime['signIn']>>) => {
            await credential.prime()
            const result = await base.signIn!(...args)
            if (result.success) await credential.changed()
            return result
          }
        }
      : {}),
    signOut: async () => {
      await credential.prime()
      try {
        await base.signOut?.()
      } finally {
        await credential.changed()
      }
    },
    credentialsChanged: () => credential.changed(),
    forgetConversation: (threadId) => engine.forgetConversation(threadId),
    forgetThread: (threadId, sessionIds) => engine.forgetThread(threadId, sessionIds),
    terminate: (ref) => engine.terminate(ref),
    stop: () => engine.stop()
  }
}

/**
 * What a credential change does to the engine, from the credential's subject before and after
 * (`identity`). Without an identity source every change retires (nothing can be compared).
 */
function credentialChanges(engine: PiRpcEngine, subject: () => string | undefined | Promise<string | undefined>, comparable: boolean) {
  /**
   * The subject the engine's processes were started under. Only a transition moves it on, and every
   * transition is applied as it is seen, by whichever read sees it first (a turn's identity read
   * during another surface's change included), so a later notification never compares new with new.
   */
  let baseline: { subject: string | undefined } | undefined
  const current = async (): Promise<string | undefined> => {
    try {
      return await subject()
    } catch {
      return undefined
    }
  }
  const apply = (before: string | undefined, after: string | undefined): Promise<void> => {
    if (before?.startsWith('oauth:') || after?.startsWith('oauth:')) return engine.retireCredentials()
    engine.releaseIdle()
    return Promise.resolve()
  }
  /** Records `value`; a different one than the baseline is a change, applied now. */
  const observe = (value: string | undefined): Promise<void> => {
    if (!baseline) {
      baseline = { subject: value }
      return Promise.resolve()
    }
    if (baseline.subject === value) return Promise.resolve()
    const before = baseline.subject
    baseline = { subject: value }
    return apply(before, value)
  }
  return {
    /** A turn's identity read: a change it sees is applied (a turn of the new credential waits for the retirement). */
    read: async (): Promise<string | undefined> => {
      const value = await current()
      void observe(value).catch(() => {})
      return value
    },
    /** Sets the baseline before a sign-in or sign-out, when nothing was read yet. */
    prime: async (): Promise<void> => {
      if (!baseline) baseline = { subject: await current() }
    },
    /** After a sign-in, sign-out or another surface's change: applies it if the subject moved. */
    changed: async (): Promise<void> => {
      if (!comparable) return engine.retireCredentials()
      await observe(await current())
    }
  }
}

/** File in the instance's state dir that records the engine notice was shown. */
export const ENGINE_NOTICE_FILE = 'engine-notice.json'

/** File in the instance's state dir of a connection that ran on the deleted loop: its notice is due. */
export const ENGINE_NOTICE_DUE_FILE = 'engine-notice-due.json'

/** File in the profile's harness dir: the connections on the loop were marked (`markLoopConnections`). */
export const LOOP_REMOVAL_MARKER = 'pi-loop-removed.json'

/**
 * Once per profile, at the first start after the loop was deleted (PR 4 unit 4h): every `pi:*`
 * connection whose stored engine was not `rpc` ran on the loop, so its notice becomes due. A profile
 * that had none (a fresh install) and every connection added later get no notice.
 */
export function markLoopConnections(profileHome: string, instances: ReadonlyArray<{ instanceId: string; config: Record<string, unknown> | undefined }>): void {
  const marker = join(profileHome, 'harness', LOOP_REMOVAL_MARKER)
  if (existsSync(marker)) return
  for (const { instanceId, config } of instances) {
    if (config?.engine === 'rpc') continue
    const dir = instanceStateDir(profileHome, instanceId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, ENGINE_NOTICE_DUE_FILE), `${JSON.stringify({ engine: config?.engine ?? 'legacy' })}
`, { mode: 0o600 })
  }
  mkdirSync(dirname(marker), { recursive: true, mode: 0o700 })
  writeFileSync(marker, `${JSON.stringify({ at: new Date().toISOString() })}
`, { mode: 0o600 })
}

/**
 * The one-time notice that a connection that ran on the deleted loop now runs on Pi's agent: shown
 * on its first turn when it is due (`markLoopConnections`) and recorded in the instance's state dir,
 * so it never shows again. A connection that was already on Pi's agent, a new one and one on a fresh
 * install see none.
 */
function engineNotice(context: DriverContext, label: string): { show(threadId: string): void; send(threadId: string, text: string): void; setHost(host: LiveProcessHost | null): void } {
  let host: LiveProcessHost | null = null
  const path = join(context.stateDir, ENGINE_NOTICE_FILE)
  const due = join(context.stateDir, ENGINE_NOTICE_DUE_FILE)
  let shown = existsSync(path) || !existsSync(due)
  return {
    send: (threadId, text) => {
      try {
        host?.notice?.(threadId, text)
      } catch (error) {
        console.warn('[harness] notice failed', error instanceof Error ? error.message : String(error))
      }
    },
    setHost: (next) => {
      host = next
    },
    show: (threadId) => {
      if (shown || !host?.notice) return
      shown = true
      try {
        mkdirSync(context.stateDir, { recursive: true, mode: 0o700 })
        writeFileSync(path, `${JSON.stringify({ engine: 'rpc', shownAt: new Date().toISOString() })}
`, { mode: 0o600 })
        rmSync(due, { force: true })
      } catch (error) {
        console.warn('[harness] could not record the engine notice', error instanceof Error ? error.message : String(error))
      }
      try {
        host.notice(threadId, `The Mousse agent engine was removed; ${label} now runs on Pi's agent, so its tools and replies may differ slightly.`)
      } catch (error) {
        console.warn('[harness] notice failed', error instanceof Error ? error.message : String(error))
      }
    }
  }
}
