import { harnessAppError, type AddOptionMethod } from '../../../../shared/harness/types'
import { piInstanceId, piProviderIdOf } from '../../../../shared/providerInstances'
import { foldedInto } from '../../../../shared/harness/move'
import type { ProviderAdapter } from '../../adapter'
import { decodeInstanceConfig, type DriverAddOption, type DriverContext, type DriverRuntime, type HarnessDriver } from '../../driver'
import { piInstanceRuntime, type PiCredentials, type PiWorkerContext } from './instance'
import { PI_WORKER_APIS, piModelApi } from './oneShot'
import { defaultPiWorkerScript, piWorkerRoute } from './workerOneShot'
import { createRpcRuntime, markLoopConnections, PI_RPC_CAPS, piRpcCaps, piRpcEvidenceOf, type PiRpcDriverOptions } from './engines/rpc'
import { PI_NATIVE_TOOLS } from '../../pi/nativeTools'
import { piChatFolder } from '../../pi/engine'
import { piRetiredOf, piRetiredPrompt } from './retired'
import { PI_DIRECT_FACTS, PI_LOCAL_FACTS } from '../../oneShot/routes'
import { mousseRunnerSupport } from '../../../bots/sandbox/runnerSupport'

export type { PiCredentials } from './instance'
export { PI_RPC_CAPS, PI_RPC_EXACT_CAPS, PI_RPC_NO_SHELL_CAPS, piRpcCaps, piRpcEvidenceLevel, piRpcHasEvidence, type PiRpcDriverOptions, type PiRpcEvidenceLevel } from './engines/rpc'
export { PI_NATIVE_TOOLS } from '../../pi/nativeTools'
export { PI_RETIRED, piRetiredOf } from './retired'

/**
 * A build without Pi's packaged runtime (no `rpc` options): the instance keeps its sign-in and
 * models, and every turn is refused with the reason.
 */
function noRuntimeAdapter(): ProviderAdapter {
  return {
    driver: 'pi',
    capabilities: {
      steer: PI_RPC_CAPS.steer,
      steerBoundary: PI_RPC_CAPS.steerBoundary,
      steerSettleMs: PI_RPC_CAPS.steerSettleMs,
      interrupt: PI_RPC_CAPS.interrupt,
      rollback: PI_RPC_CAPS.rollback,
      fork: PI_RPC_CAPS.fork,
      events: PI_RPC_CAPS.events,
      containment: PI_RPC_CAPS.containment,
      historyInjection: PI_RPC_CAPS.historyInjection,
      mcp: PI_RPC_CAPS.mcp,
      childPolicy: PI_RPC_CAPS.childPolicy
    },
    startTurn: async (input) => {
      throw harnessAppError({ code: 'unsupported', message: 'This build of Mousse has no Pi runtime, so it cannot run this model. Install a build that includes it.', instanceId: input.instanceId })
    },
    interrupt: async () => 'not_active'
  }
}

/**
 * What Add provider offers for the model APIs: one option per pi-ai provider in the catalogue (its
 * sign-in methods merged), retired providers left out.
 */
function piAddOptions(credentials: PiCredentials | undefined): DriverAddOption[] {
  const byId = new Map<string, DriverAddOption>()
  let listed: ReturnType<NonNullable<PiCredentials['getLoginOptions']>> = []
  try {
    listed = credentials?.getLoginOptions?.() ?? []
  } catch {
    return []
  }
  for (const option of listed) {
    if (piRetiredOf(option.id)) continue
    const method: AddOptionMethod = option.authType === 'oauth' ? 'oauth' : option.ambient ? 'ambient' : 'api_key'
    let entry = byId.get(option.id)
    if (!entry) {
      let hasSavedKey = false
      try {
        hasSavedKey = Boolean(credentials?.has?.(option.id))
      } catch {
        /* an unreadable credential is not a saved key */
      }
      const ambient = credentials?.getAmbientProviderInfo?.(option.id)
      entry = {
        id: option.id,
        label: option.label,
        ...(option.description ? { description: option.description } : {}),
        methods: [],
        ...(ambient ? { ambientInfo: { label: ambient.label, instructions: [...ambient.instructions] } } : {}),
        config: { provider: option.id },
        hasSavedKey,
        ...(foldedInto(option.id) ? { runsAs: foldedInto(option.id) } : {})
      }
      byId.set(option.id, entry)
    }
    if (!entry.methods.includes(method)) entry.methods.push(method)
    if (method === 'api_key' && option.guidedLogin) entry.guidedKey = true
  }
  return [...byId.values()]
}

/**
 * A provider an entry can be added for: one Add provider offers, one with a saved credential, or
 * one the model catalogue registers (a custom provider with no sign-in of its own), so whatever
 * could be removed can be added back.
 */
function piProviderKnown(credentials: PiCredentials | undefined, providerId: string): boolean {
  if (piAddOptions(credentials).some((option) => option.id === providerId)) return true
  try {
    if (credentials?.has?.(providerId)) return true
    return credentials?.models?.getProviders().some((provider) => provider.id === providerId) ?? false
  } catch {
    return false
  }
}

/**
 * The `pi` driver: every `pi:<provider>` instance, on Pi's agent as its own process per thread
 * (`harness/pi/engine.ts`) once the profile gave the driver its `rpc` options (the packaged runtime
 * exists); without them every turn is refused. `openai-codex` and `cursor` are retired
 * (`retired.ts`). Each instance has a Mousse-owned home under its state dir (Pi's agent dir).
 *
 * A stored `engine` (the removed Advanced → Engine setting) is ignored and dropped on the next write.
 */
export function piDriver(options: { credentials?: () => PiCredentials | undefined; rpc?: PiRpcDriverOptions; worker?: { script?: string; env?: Readonly<Record<string, string>> } } = {}): HarnessDriver {
  const credentials = () => options.credentials?.()
  const workerScript = () => options.worker?.script ?? defaultPiWorkerScript()
  /** The API a model runs on, from the cached catalogue; undefined when it cannot be read. */
  const modelApi = (providerId: string, model: string): string | undefined => {
    const models = credentials()?.models
    try {
      return models ? piModelApi(models, providerId, model) : undefined
    } catch {
      return undefined
    }
  }
  const caps = () => (options.rpc ? piRpcCaps(piRpcEvidenceOf(options.rpc)) : PI_RPC_CAPS)
  return {
    kind: 'pi',
    label: 'Mousse agent',
    binaryNames: [],
    multiInstance: false,
    // One entry per provider, under a fixed id: adding it again returns the entry.
    instanceIdFor: (patch) => {
      const providerId = patch.provider?.trim()
      if (!providerId) throw harnessAppError({ code: 'unsupported', message: 'Choose the model provider to add.' })
      if (piRetiredOf(providerId) || !piProviderKnown(credentials(), providerId))
        throw harnessAppError({ code: 'unsupported', message: `Mousse cannot add the model provider "${providerId}".` })
      return piInstanceId(providerId)
    },
    // Removing a model API deletes its saved key, as Remove always did.
    removeSignsOut: true,
    verifyAmbient: async (patch) => {
      const providerId = patch.provider?.trim()
      const auth = credentials()
      if (!providerId || !auth?.verifyAmbientProvider) return { success: false, error: 'Mousse has no provider credentials loaded yet.' }
      return auth.verifyAmbientProvider(providerId)
    },
    addOptions: () => piAddOptions(credentials()),
    privateHome: false,
    // Pi's agent dir is the instance's state-dir home.
    alwaysPrivateHome: true,
    canInstall: false,
    // A custom model runs with its provider's transport (`customModelDefinition`).
    customModels: true,
    // Chat titles and other single requests: one pi-ai request in Mousse's process (`runPiOneShot`), on the runner; a
    // Bedrock model's in Pi's worker (`pi:worker`). A local server's model names only its own threads.
    oneShotRoute: ({ listed, instanceId, model }) => {
      const api = modelApi(piProviderIdOf(instanceId) ?? '', model)
      if (api && PI_WORKER_APIS.has(api)) return piWorkerRoute()
      return { route: { id: 'pi:direct', facts: listed?.local ? PI_LOCAL_FACTS : PI_DIRECT_FACTS } }
    },
    methodLabel: 'API key or sign-in',
    // The engine's extension stamps the attempt token on every Mousse call.
    mcpTurnBinding: 'per_call',
    // Pi's agent reaches the user's MCP servers through Mousse's MCP server.
    userMcp: 'proxy',
    // Pi compacts its own session near the window; Mousse passes it only the on/off (`compaction`).
    compactsNearWindow: true,
    // Pi's documented switch: off drops its install and update reports and the attribution headers
    // it adds for some providers (OpenRouter, NVIDIA, Cloudflare). Its install ping runs only in
    // interactive mode, which Mousse never starts.
    telemetryOff: () => ({ env: { PI_TELEMETRY: '0' } }),
    decodeConfig: (raw) => decodeInstanceConfig(raw, { privateHome: false }),
    // Its sessions are in the entry's own state folder, and they go with a deleted thread.
    incognito: true,
    // Also for an entry this build cannot run (no Pi runtime, a provider it does not know): its folders stay otherwise.
    standaloneWorkspaces: ({ stateDir }, threadId) => [piChatFolder(stateDir, threadId)],
    // The connections that ran on the deleted loop get a one-time notice on their first turn.
    upgrade: ({ profileHome, instances }) => markLoopConnections(profileHome, instances),
    retired: (instanceId) => {
      const retired = piRetiredOf(piProviderIdOf(instanceId))
      return retired ? piRetiredPrompt(retired) : undefined
    },
    // Where the evidence suite passed for this platform and Pi version, `exact` tool control (with or
    // without the contained shell); elsewhere `approval_only`, so agent definitions are refused there
    // with a typed reason. With a no-shell record, a definition's shell asks a person first and an
    // unattended one runs none (`PiRpcEngine.gate`).
    caps,
    // The engine's gate holds Pi's built-ins to a bot turn's authority (`/pi/gate`).
    botAuthority: () => Boolean(options.rpc),
    // A bot's `bash` runs on Mousse's own runner (the extension's `botBashOperations`): bubblewrap on Linux,
    // `sandbox-exec` on macOS, none on Windows. Probed with the entry's PATH, which the bot's commands search. It has no
    // web of its own.
    botSandbox: (_config, env) => mousseRunnerSupport({ platform: process.platform, env: env.env, runtime: 'pi' }),
    nativeToolNames: (neutral) => (options.rpc ? PI_NATIVE_TOOLS[neutral] ?? [] : []),
    create(context: DriverContext): DriverRuntime {
      const providerId = piProviderIdOf(context.instanceId) ?? ''
      const worker: PiWorkerContext = { profileHome: context.profileHome, env: context.env.env, script: workerScript(), ...(options.worker?.env ? { workerEnv: options.worker.env } : {}) }
      if (providerId && options.rpc)
        return createRpcRuntime(context, providerId, context.config.displayName ?? credentials()?.getProviderDisplayName?.(providerId) ?? providerId, credentials, options.rpc, worker)
      return piInstanceRuntime(context.instanceId, providerId, credentials, noRuntimeAdapter(), worker)
    }
  }
}
