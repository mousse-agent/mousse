/**
 * Claude models go through the official Anthropic/Claude SDK (`@anthropic-ai/sdk`):
 * live `models.list()`, and every Messages stream uses an SDK client.
 * pi-ai stays the orchestrator event/tool layer; it does not own the Anthropic catalog.
 */
import type Anthropic from '@anthropic-ai/sdk'
import {
  createAssistantMessageEventStream,
  createProvider,
  lazyStream,
  type AnthropicOptions,
  type AnyModel,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Credential,
  type CredentialStore,
  type Model,
  type MutableModels,
  type ProviderAuth,
  type SimpleStreamOptions,
  type StreamOptions
} from '@earendil-works/pi-ai'

export const CLAUDE_PROVIDER_ID = 'anthropic'
const CLAUDE_BASE_URL = 'https://api.anthropic.com'

const DEFAULT_CLAUDE_MODEL: Model<'anthropic-messages'> = {
  id: 'claude-sonnet-4-6',
  name: 'Claude Sonnet 4.6',
  api: 'anthropic-messages',
  provider: CLAUDE_PROVIDER_ID,
  baseUrl: CLAUDE_BASE_URL,
  reasoning: true,
  input: ['text', 'image'],
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  contextWindow: 1_000_000,
  maxTokens: 128_000
}

async function loadAnthropicSdk(): Promise<typeof Anthropic> {
  return (await import('@anthropic-ai/sdk')).default
}

async function loadAnthropicMessagesApi() {
  return import('@earendil-works/pi-ai/api/anthropic-messages')
}

function assertNotClaudeSubscriptionToken(secret: string | undefined): void {
  if (isClaudeSubscriptionToken(secret)) {
    throw new Error('Claude subscription credentials cannot be used with the Anthropic Messages API. Use the official Claude Code agent.')
  }
}

function resolveCredentialApiKey(credential?: Credential): string | undefined {
  if (!credential) {
    const apiKey = process.env.ANTHROPIC_API_KEY
    return apiKey && !isClaudeSubscriptionToken(apiKey) ? apiKey : undefined
  }
  if (credential.type === 'api_key' && credential.key) {
    return isClaudeSubscriptionToken(credential.key) ? undefined : credential.key
  }
  return undefined
}

export function createClaudeSdkClient(input: { apiKey?: string } = {}): Promise<Anthropic> {
  assertNotClaudeSubscriptionToken(input.apiKey)
  return loadAnthropicSdk().then((AnthropicCtor) => new AnthropicCtor({ apiKey: input.apiKey, baseURL: CLAUDE_BASE_URL }))
}

export function isClaudeSubscriptionToken(secret: string | undefined): boolean {
  return typeof secret === 'string' && /^sk-ant-(?:oat|ort)/i.test(secret.trim())
}

export function createClaudeSdkClientFromCredential(credential?: Credential): Promise<Anthropic | undefined> {
  const apiKey = resolveCredentialApiKey(credential)
  if (!apiKey) return Promise.resolve(undefined)
  return createClaudeSdkClient({ apiKey })
}

export function toClaudePiModels(
  infos: Array<{ id: string; display_name?: string }>,
  template: Model<'anthropic-messages'> = DEFAULT_CLAUDE_MODEL
): Model<'anthropic-messages'>[] {
  return infos.map((info) => ({
    ...template,
    id: info.id,
    name: info.display_name?.trim() || info.id,
    api: 'anthropic-messages',
    provider: CLAUDE_PROVIDER_ID,
    baseUrl: CLAUDE_BASE_URL
  }))
}

export async function fetchClaudeSdkModels(
  credential: Credential | undefined,
  template: Model<'anthropic-messages'> = DEFAULT_CLAUDE_MODEL,
  signal?: AbortSignal
): Promise<Model<'anthropic-messages'>[]> {
  const apiKey = resolveCredentialApiKey(credential)
  if (!apiKey) return []
  signal?.throwIfAborted()
  const client = await createClaudeSdkClient({ apiKey })
  signal?.throwIfAborted()

  const infos: Array<{ id: string; display_name?: string }> = []
  const page = await client.models.list({ limit: 100 }, { signal })
  for await (const model of page) {
    if (!model.id) continue
    infos.push({ id: model.id, display_name: model.display_name })
  }
  return toClaudePiModels(infos, template)
}

function prepareClaudeStreamOptions<T extends StreamOptions>(options?: T): { options: T & AnthropicOptions; apiKey?: string } {
  const next = { ...(options ?? {}) } as T & AnthropicOptions
  if (next.client) return { options: next }
  const headerAuth = authorizationToken(next.headers)
  if (headerAuth) throw new Error('Bearer credentials cannot be used with the Anthropic Messages provider.')
  if (next.apiKey) {
    assertNotClaudeSubscriptionToken(next.apiKey)
    return { options: next, apiKey: next.apiKey }
  }
  return { options: next, apiKey: resolveCredentialApiKey() }
}

function abortedClaudeStream(model: Model<'anthropic-messages'>): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream()
  const message: AssistantMessage = {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: 'aborted',
    errorMessage: 'Request was aborted',
    timestamp: Date.now()
  }
  queueMicrotask(() => {
    stream.push({ type: 'error', reason: 'aborted', error: message })
    stream.end(message)
  })
  return stream
}

function authorizationToken(headers?: StreamOptions['headers']): string | undefined {
  if (!headers) return undefined
  const raw = headers.Authorization ?? headers.authorization
  if (typeof raw !== 'string') return undefined
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim())
  return match?.[1]
}

export function createClaudeSdkProvider(
  baseline: readonly Model<'anthropic-messages'>[],
  auth: ProviderAuth
) {
  const template = baseline[0] ?? DEFAULT_CLAUDE_MODEL
  const models = baseline.length > 0 ? baseline : [DEFAULT_CLAUDE_MODEL]

  return createProvider({
    id: CLAUDE_PROVIDER_ID,
    name: 'Anthropic',
    baseUrl: CLAUDE_BASE_URL,
    auth,
    models,
    fetchModels: async (context) => {
      if (!context.allowNetwork) return models
      try {
        const listed = await fetchClaudeSdkModels(context.credential, template, context.signal)
        if (listed.length === 0) return models
        const byId = new Map(listed.map((model) => [model.id, model]))
        for (const model of models) {
          if (!byId.has(model.id)) byId.set(model.id, model)
        }
        return [...byId.values()]
      } catch {
        return models
      }
    },
    api: {
      stream: (model, context, options) => {
        const claudeModel = model as Model<'anthropic-messages'>
        const prepared = prepareClaudeStreamOptions(options as StreamOptions)
        if (prepared.options.signal?.aborted) return abortedClaudeStream(claudeModel)
        return lazyStream(claudeModel, async () => {
          const [api, AnthropicCtor] = await Promise.all([
            loadAnthropicMessagesApi(),
            !prepared.options.client && prepared.apiKey ? loadAnthropicSdk() : Promise.resolve(undefined)
          ])
          if (prepared.options.signal?.aborted) return abortedClaudeStream(claudeModel)
          if (AnthropicCtor && prepared.apiKey) {
            prepared.options.client = new AnthropicCtor({ apiKey: prepared.apiKey, baseURL: CLAUDE_BASE_URL })
          }
          return api.stream(claudeModel, context, prepared.options)
        })
      },
      streamSimple: (model, context, options) => {
        const claudeModel = model as Model<'anthropic-messages'>
        const prepared = prepareClaudeStreamOptions(options as SimpleStreamOptions)
        if (prepared.options.signal?.aborted) return abortedClaudeStream(claudeModel)
        return lazyStream(claudeModel, async () => {
          const [api, AnthropicCtor] = await Promise.all([
            loadAnthropicMessagesApi(),
            !prepared.options.client && prepared.apiKey ? loadAnthropicSdk() : Promise.resolve(undefined)
          ])
          if (prepared.options.signal?.aborted) return abortedClaudeStream(claudeModel)
          if (AnthropicCtor && prepared.apiKey) {
            prepared.options.client = new AnthropicCtor({ apiKey: prepared.apiKey, baseURL: CLAUDE_BASE_URL })
          }
          return api.streamSimple(claudeModel, context, prepared.options)
        })
      }
    }
  })
}

/**
 * Replace pi-ai's static Anthropic provider with the SDK-backed one. Offline
 * registration (daemon startup) uses the last cached listing instead of calling
 * `models.list()`; the network listing happens during background refresh.
 */
export async function registerClaudeSdkProvider(
  models: MutableModels,
  credentials: CredentialStore,
  options: { allowNetwork?: boolean; cached?: readonly AnyModel[] } = {}
): Promise<void> {
  const existing = models.getProvider(CLAUDE_PROVIDER_ID)
  if (!existing) return
  const baseline = existing.getModels() as readonly Model<'anthropic-messages'>[]
  let listed: Model<'anthropic-messages'>[] = []
  if (options.allowNetwork === false) {
    listed = (options.cached ?? []).filter(
      (model): model is Model<'anthropic-messages'> =>
        model.provider === CLAUDE_PROVIDER_ID && model.api === 'anthropic-messages'
    )
  } else {
    try {
      const credential = await credentials.read(CLAUDE_PROVIDER_ID)
      listed = await fetchClaudeSdkModels(credential, baseline[0] ?? DEFAULT_CLAUDE_MODEL)
    } catch {
      listed = []
    }
  }
  models.setProvider(
    createClaudeSdkProvider(listed.length > 0 ? listed : baseline, existing.auth)
  )
}

export async function refreshClaudeSdkProvider(
  models: MutableModels,
  credentials: CredentialStore
): Promise<void> {
  await registerClaudeSdkProvider(models, credentials)
}
