import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Api, Model } from '@earendil-works/pi-ai'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import type { CustomModel } from '../../../../shared/harness/types'
import { piInstanceId } from '../../../../shared/providerInstances'
import type { ProviderAuthService } from '../../../providers/ProviderAuthService'
import type { ToolRegistry } from '../../../run/mcp/appTools/registry'
import { customModelDefinition } from '../../catalog'
import type { PiEngineCatalog, PiMousseTool } from '../../pi/engine'
import { piRuntimePaths, type PiRuntimePaths } from '../../pi/launch'
import { PI_AMBIENT_MARKER, PI_PROVIDER_ENV_KEYS, piAmbientProvider } from '../../pi/envKeys'
import { oauthSubject, type PiOAuthSource } from '../../pi/oauthBroker'
import type { PiRpcDriverOptions } from './engines/rpc'

/**
 * The profile's inputs to the Pi RPC engine (PR 2 §5, "Connection inventory"): where the packaged
 * runtime is, each provider's full Mousse catalogue, its stored key and the ids stored beside it,
 * Mousse's tools with their class, and the stable subject of the credential an instance runs with.
 */

/** What the inputs read of `ProviderAuthService`. */
export type PiProfileAuth = Pick<ProviderAuthService, 'has' | 'storedApiKey'> & {
  models: Pick<ProviderAuthService['models'], 'getModels'>
  credentials: Pick<ProviderAuthService['credentials'], 'get'> & Partial<Pick<ProviderAuthService['credentials'], 'modify'>>
  /** Local servers (`pi:local-<slug>`): their pinned transport and their key, or the in-memory placeholder. */
  local?: Pick<ProviderAuthService['local'], 'has' | 'apiKey' | 'pin' | 'get' | 'facts' | 'refresh'>
}

export interface PiProfileInputs {
  auth: () => PiProfileAuth | undefined
  /** The runtime Mousse ships; undefined when this build has none (every turn is refused). */
  runtime: PiRuntimePaths | undefined
  /** The user's custom models of an instance (Settings → Providers → Models). */
  customModels?: (instanceId: string) => readonly CustomModel[]
  /** Mousse's app tools (the Mousse MCP server's registry). */
  registry?: () => Pick<ToolRegistry, 'listForTurn'> & Partial<Pick<ToolRegistry, 'userMcpListingForTurn'>>
  /** Mousse's OAuth credentials for Pi's OAuth providers (`piOAuthBroker`). */
  oauth?: PiOAuthSource
  /** The process environment ambient credentials come from (test seam). */
  env?: NodeJS.ProcessEnv
  /**
   * Each process a bot turn starts (`PiRpcDriverOptions.onBotProcess`): the profile's bot process
   * registry (`BotProcessRegistry.attachThread`). Without it no bot turn runs on Pi.
   */
  onBotProcess?: (pid: number, threadId: string) => void
}

/**
 * The packaged runtime beside the code that runs this (`out/<bundle>/…` under the app root, or
 * `app.asar` whose runtime is unpacked), or undefined when the build has none.
 */
export function findPiRuntime(from: string = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url)): PiRuntimePaths | undefined {
  let dir = dirname(from)
  for (let depth = 0; depth < 6; depth += 1) {
    const paths = piRuntimePaths(dir.replace(/app\.asar\.unpacked$/, 'app.asar'))
    if (existsSync(paths.entry) && existsSync(paths.extension)) return paths
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * The variables of `PI_AMBIENT_ENV` that name an ambient account (profile, region, the access key id
 * or bearer token; project and location): what the identity hashes. Rotating values (a session
 * token, its expiry) stay out, so a refreshed sign-in keeps its identity.
 */
export const PI_AMBIENT_SUBJECT_ENV: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'amazon-bedrock': ['AWS_PROFILE', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_BEARER_TOKEN_BEDROCK'],
  'google-vertex': ['GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_APPLICATION_CREDENTIALS']
})

/**
 * The stable subject of the credential `providerId` runs with, already one-way: `apikey:<hash>` for
 * a stored or own-environment key, `oauth:<hash>` of a claim a refresh keeps, `ambient:<hash>` of
 * the cloud profile and region (with none set, the default credential chain, one subject); undefined
 * when none can be established (the history is then handed over on every turn).
 */
export function piCredentialSubject(providerId: string, credential: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv): string | undefined {
  // The ambient marker (`PI_AMBIENT_MARKER`) is no key: the account comes from the environment. Any
  // other key stored for Bedrock or Vertex is a real key, as the credential kind counts it.
  if (credential?.type === 'api_key' && typeof credential.key === 'string' && credential.key && credential.key !== PI_AMBIENT_MARKER) return `apikey:${sha256(credential.key)}`
  if (credential?.type === 'oauth') {
    const claim = oauthSubject(credential, providerId)
    return claim ? `oauth:${sha256(`${providerId}|${claim}`)}` : undefined
  }
  const ambient = piAmbientProvider(providerId) ? PI_AMBIENT_SUBJECT_ENV[providerId] : undefined
  if (ambient) {
    return `ambient:${sha256(`${providerId}|${ambient.map((name) => env[name] ?? '').join('|')}`)}`
  }
  for (const name of PI_PROVIDER_ENV_KEYS[providerId] ?? []) {
    const value = env[name]
    if (value) return `apikey:${sha256(value)}`
  }
  return undefined
}

/**
 * The subject of a keyless local server's connection (`local:<hash>` of its id and address), so its
 * threads keep their Pi session between turns. Ids are never given out again after a removal, and
 * a connection keeps its address, so another server is always another subject.
 */
export function piLocalSubject(providerId: string, root: string): string {
  return `local:${sha256(`${providerId}|${root}`)}`
}

const BUILTIN_IDS = new Set(builtinProviders().map((provider) => provider.id))

/**
 * A Mousse tool's input schema as Pi's model reads it: without `clientRequestId`. Pi's extension sends Pi's own call id
 * in its place on every call (`extension/index.ts`), so a value the model chose would never be read; leaving it out
 * spares the model about 1.3K tokens of schema across the tools that declare it. A schema that refuses unknown fields
 * keeps it, so Pi's own check never refuses a value the model sends anyway.
 */
export function piModelSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const properties = schema.properties as Record<string, unknown> | undefined
  if (!properties || !Object.hasOwn(properties, 'clientRequestId') || schema.additionalProperties === false) return schema
  const { clientRequestId: _unread, ...rest } = properties
  const required = schema.required
  return { ...schema, properties: rest, ...(Array.isArray(required) ? { required: required.filter((name) => name !== 'clientRequestId') } : {}) }
}

/** The profile's `rpc` options for the `pi` driver, or undefined when this build ships no runtime. */
export function piRpcProfileOptions(inputs: PiProfileInputs): PiRpcDriverOptions | undefined {
  const runtime = inputs.runtime
  if (!runtime) return undefined
  // A catalogue's revision moves on whenever what it lists changes, so a warm process re-registers it.
  const revisions = new Map<string, { signature: string; revision: number }>()
  const credential = (providerId: string) => inputs.auth()?.credentials.get(providerId) as unknown as Record<string, unknown> | undefined
  return {
    runtime: () => runtime,
    catalog: (providerId): PiEngineCatalog => {
      const listed = inputs.auth()?.models.getModels(providerId) ?? []
      const template = listed[0]
      // A local server runs only what it lists (`checkLocalTurn` refuses anything else), so it gets no custom models.
      const custom = template && !inputs.auth()?.local?.has(providerId)
        ? (inputs.customModels?.(piInstanceId(providerId)) ?? []).filter((entry) => !listed.some((model) => model.id === entry.id)).map((entry) => customModelDefinition(template, entry))
        : []
      const models: Model<Api>[] = [...listed, ...custom]
      const signature = sha256(JSON.stringify(models.map((model) => [model.id, model.api, model.baseUrl, model.contextWindow, model.maxTokens, model.reasoning, model.input])))
      const previous = revisions.get(providerId)
      const revision = !previous ? 1 : previous.signature === signature ? previous.revision : previous.revision + 1
      revisions.set(providerId, { signature, revision })
      const local = inputs.auth()?.local
      const pin = local?.has(providerId) ? local.pin(providerId) : undefined
      if (pin) {
        const record = local!.get(providerId)
        return { provider: { id: providerId, builtin: false, models, pin, ...(record ? { name: record.label, baseUrl: `${record.root}/v1` } : {}) }, revision }
      }
      return { provider: { id: providerId, builtin: BUILTIN_IDS.has(providerId), models }, revision }
    },
    apiKey: (providerId) => {
      const auth = inputs.auth()
      // A local server's own key, or the placeholder pi-ai needs (the pinned transport never sends it).
      if (auth?.local?.has(providerId)) return auth.local.apiKey(providerId)
      // `has` refuses a Claude subscription token stored as an Anthropic key.
      const key = auth?.has(providerId) ? auth.storedApiKey(providerId) : undefined
      return key === PI_AMBIENT_MARKER ? undefined : key
    },
    local: {
      has: (providerId) => Boolean(inputs.auth()?.local?.has(providerId)),
      facts: (providerId, modelId) => inputs.auth()?.local?.facts(providerId, modelId),
      refresh: async (providerId) => inputs.auth()?.local?.refresh(providerId, { timeoutMs: 400 })
    },
    credentialEnv: (providerId) => {
      const stored = credential(providerId)
      const env = stored?.type === 'api_key' ? stored.env : undefined
      if (!env || typeof env !== 'object') return undefined
      return Object.fromEntries(Object.entries(env as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    },
    ...(inputs.oauth ? { oauth: inputs.oauth } : {}),
    ...(inputs.onBotProcess ? { onBotProcess: inputs.onBotProcess } : {}),
    identity: async (providerId) => {
      const env = inputs.env ?? process.env
      const subject = piCredentialSubject(providerId, credential(providerId), env)
      // A keyless local server has no credential: its connection is the account (a saved key is an `apikey:` subject above).
      if (!subject) {
        const local = inputs.auth()?.local
        const record = local?.has(providerId) ? local.get(providerId) : undefined
        if (record) return piLocalSubject(providerId, record.root)
      }
      if (subject || credential(providerId)?.type !== 'oauth') return subject
      // A sign-in whose token names no account (an opaque or never-expiring token, and one stored
      // before Mousse minted ids) gets a credential id now; refreshes keep it (`FileCredentialStore`).
      await inputs.auth()?.credentials.modify?.(providerId, async (current) => {
        const stored = current as unknown as Record<string, unknown> | undefined
        return stored?.type === 'oauth' && !stored.credentialId ? ({ ...stored, credentialId: randomUUID() } as unknown as typeof current) : undefined
      })
      return piCredentialSubject(providerId, credential(providerId), env)
    },
    ...(inputs.registry
      ? {
          // A definition's turn gets its tools as the definition loop sends them (`listForTurn`).
          mousseTools: (threadId: string, runId?: string): PiMousseTool[] => inputs.registry!().listForTurn(threadId, runId).map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: piModelSchema(tool.inputSchema as Record<string, unknown>),
            class: tool.class
          })),
          userMcpTools: async (threadId: string, runId?: string): Promise<PiMousseTool[]> => ((await inputs.registry!().userMcpListingForTurn?.(threadId, runId)) ?? []).map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema as Record<string, unknown>,
            class: tool.class
          }))
        }
      : {})
  }
}
