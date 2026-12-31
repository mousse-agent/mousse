import { createHash } from 'crypto'
import { dirname, join } from 'path'
import type { ApiKeyCredential, Credential, MutableModels } from '@earendil-works/pi-ai'
import { meteredFetch, recordCall, startChatSpend, trackSpend, tracksSpend } from './apiSpend'
import { readElevenLabsUsage } from './elevenLabsUsage'
import { priceFor } from '../usageHistory/pricing'
import type { UsageDailyRollup } from '../../shared/lineEditStats'
import { readVercelGatewayCredits } from './vercelGatewayCredits'
import { readOpenRouterCredits } from './openRouterCredits'
import { planReplyProblem, UsageProblemError, usageProblemOf } from './planReplies'
import { getEnvApiKey, getSupportedThinkingLevels } from '@earendil-works/pi-ai/compat'
import { parseListedModelId } from '../../shared/modelVariants'
import { getModelEffortLevels } from '../../shared/modelEfforts'
import { builtinModels, builtinProviders } from '@earendil-works/pi-ai/providers/all'
import type { LlmProviderOption } from '../../shared/settings'
import type {
  AmbientProviderInfo,
  ConfiguredProvider,
  ProviderLoginOption,
  ProviderLoginResult,
  ProvidersUsageResponse,
  ProviderUsage,
  ProviderUsageWindow
} from '../../shared/providerAuth'
import { usageText } from './usageText'
import type { ProviderTranscriptionRequest, ProviderTranscriptionResult } from '../../shared/dictation'
import type { ProviderSpeechRequest, ProviderSpeechResult } from '../../shared/readAloud'
import { onlineVoiceAbility, UNSAID_VOICE_ABILITY, voiceOf, type VoiceAbility, type VoiceModel } from '../../shared/voiceModels'
import { getMousseHomeDir } from '../data/paths'
import { isCloudSignIn, signedInCloudOnly } from '../harness/drivers/pi/environmentKeys'
import { EXCLUDED_PI_PROVIDER_IDS } from '../harness/drivers/pi/supportedProviders'
import {
  CLAUDE_PROVIDER_ID,
  isClaudeSubscriptionToken,
  registerClaudeSdkProvider
} from './claudeSdkProvider'
import { FileCredentialStore } from './FileCredentialStore'
import { FileModelsStore } from './FileModelsStore'
import { LoginSession } from './LoginSession'
import { LocalConnections } from './local/LocalConnections'
import { installVercelGateway } from './vercelGateway'
import { enhanceProvidersWithOpenAiCompatibleFetch } from './openAiCompatibleModelFetch'
import { publicModelLists, type PublicModelLists } from './publicModelLists'
import { getProviderDisplayName as getProductProviderDisplayName } from './providerMetadata'
import { AppError } from '../../shared/errors'
import { isSpeechProvider, SPEECH_PROVIDERS, speechUse, type SpeechConnection, type SpeechConnections, type SpeechProviderId } from '../../shared/speechProviders'
import { readElevenVoices } from './voice/elevenVoices'
import { hasModelList, SpeechModelLists } from './voice/speechModelLists'
import { routerBaseUrl, speechConnection, speechPlug } from './voice/speechProviders'
import { openAiVoicePlug } from './voice/openAiVoicePlug'
import { OpenRouterVoices } from './voice/openRouterVoices'
import type { VoiceConnection, VoicePlug } from './voice/voicePlug'
import { fetchGrokCreditsViaGrpc, grokCliBillingHeaders } from './xaiBilling'

const AMBIENT_PROVIDERS: Record<string, AmbientProviderInfo> = {
  'amazon-bedrock': {
    id: 'amazon-bedrock',
    label: 'Amazon Bedrock',
    instructions: [
      'Amazon Bedrock uses AWS credentials instead of a single API key.',
      'Set AWS_PROFILE, or AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY, or AWS_BEARER_TOKEN_BEDROCK in your environment.',
      'Optionally set AWS_REGION (defaults to us-east-1).'
    ]
  },
  'google-vertex': {
    id: 'google-vertex',
    label: 'Google Vertex AI',
    instructions: [
      'Vertex AI uses Google Application Default Credentials.',
      'Run: gcloud auth application-default login',
      'Set GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION in your environment.'
    ]
  }
}

/**
 * Subscription sign-ins Mousse does not offer: Claude's belongs to the Claude Code agent, and
 * ChatGPT's (pi-ai's Sign in with ChatGPT on `openai`) to the Codex agent.
 */
const RETIRED_OAUTH: ReadonlySet<string> = new Set(['anthropic', 'openai'])

/** Providers whose apiKey.login needs multiple prompts (not a single secret field). */
const GUIDED_API_KEY_PROVIDERS = new Set([
  'cloudflare-ai-gateway',
  'cloudflare-workers-ai'
])

type ProviderAuthTypeFilter = 'api_key' | 'oauth'

/** How often to re-fetch dynamic provider model catalogs (Cursor, OpenAI-compatible, Radius, …). */
const DYNAMIC_MODELS_REFRESH_MS = 5 * 60_000
/** Upper bounds so a hung endpoint cannot stall later refreshes forever. */
const CATALOG_REFRESH_TIMEOUT_MS = 60_000
/** One usage read, all its requests together, gives up after this long. */
const USAGE_FETCH_TIMEOUT_MS = 30_000

/** Whether a saved credential signs its provider in: Claude's API never takes a subscription's token. */
export function usableCredential(providerId: string, credential: Credential): boolean {
  if (providerId !== 'anthropic') return true
  return credential.type === 'api_key' && Boolean(credential.key) && !isClaudeSubscriptionToken(credential.key)
}

export interface ProviderAuthOptions {
  /** The lists every profile shares. Its own, kept beside `authPath`, when absent. */
  lists?: PublicModelLists
  /** Whether an API key in Mousse's environment stands in for a missing one (the default profile only). On when absent. */
  environmentKeys?: boolean
  /** Told of every provider signed out or removed here. */
  forgotten?: (providerId: string) => Promise<void>
}

/** One profile's API keys, sign-ins and local servers, with the models they give. Kept beside `authPath`. */
export class ProviderAuthService {
  /**
   * Pi providers with a subscription-usage API, by provider id, and the reader that fetches it.
   * Usage dispatch is a lookup here; every other provider reports no usage.
   */
  private static readonly PI_USAGE_READERS: Readonly<Record<string, (service: ProviderAuthService, provider: ConfiguredProvider) => Promise<ProviderUsage>>> = {
    xai: (service, provider) => service.fetchXaiUsage(provider),
    'opencode-go': (service, provider) => service.fetchOpenCodeGoUsage(provider),
    'vercel-ai-gateway': (service, provider) => service.fetchApiUsage(provider),
    openrouter: (service, provider) => service.fetchApiUsage(provider),
    'speech-vercel': (service, provider) => service.fetchApiUsage(provider),
    'speech-openrouter': (service, provider) => service.fetchApiUsage(provider),
    'speech-elevenlabs': (service, provider) => service.fetchApiUsage(provider)
  }

  private static readonly CHAT_OF_SPEECH: Readonly<Record<string, string>> = { 'speech-openrouter': 'openrouter', 'speech-vercel': 'vercel-ai-gateway' }

  private static usageReaderFor(providerId: string): ((service: ProviderAuthService, provider: ConfiguredProvider) => Promise<ProviderUsage>) | undefined {
    return Object.hasOwn(ProviderAuthService.PI_USAGE_READERS, providerId) ? ProviderAuthService.PI_USAGE_READERS[providerId] : undefined
  }

  // This store is never registered with the chat model catalogue.
  private readonly speechKeys: FileCredentialStore
  private readonly usageHome: string
  /** Mousse's own tokens per day with a chat provider: the profile's statistics, set once those are open. */
  chatTokens?: (providerId: string) => UsageDailyRollup[]
  readonly credentials: FileCredentialStore
  readonly models: MutableModels
  /** Local model servers (`pi:local-<slug>`): registered from their saved records, read again only when asked. */
  readonly local: LocalConnections
  private readonly modelsStore: FileModelsStore
  private readonly openRouterVoices: OpenRouterVoices
  private readonly speechModels: SpeechModelLists
  private readonly catalogOverlay: PublicModelLists['catalog']
  /** An API key in Mousse's environment stands in for a missing one. */
  readonly environmentKeys: boolean
  private readonly catalogListeners = new Set<() => void>()
  private readonly credentialListeners = new Set<(providerId: string) => void>()
  private catalogSignature = ''
  private activeSessions = new Map<string, LoginSession>()
  private initPromise: Promise<void> | null = null
  private refreshTimer: ReturnType<typeof setInterval> | null = null
  private refreshInFlight: Promise<void> | null = null
  private refreshQueued: Promise<void> | null = null
  private refreshController: AbortController | null = null
  private elevenVoices?: VoiceAbility
  private elevenRefresh?: Promise<void>
  private readonly voicesStop = new AbortController()
  private stopped = false

  constructor(authPath = join(getMousseHomeDir(), 'auth.json'), private readonly options: ProviderAuthOptions = {}) {
    const home = dirname(authPath)
    const lists = options.lists ?? publicModelLists(home)
    this.environmentKeys = options.environmentKeys ?? true
    this.usageHome = home
    const changed = (providerId: string) => {
      if (tracksSpend(providerId) && !isSpeechProvider(providerId) && this.chatTokens) {
        try {
          const key = this.usageKey(providerId)
          if (key) startChatSpend(home, providerId, key, this.chatTokens(providerId))
        } catch { /* Usage tracking must not interrupt a credential change. */ }
      }
      for (const listener of this.credentialListeners) {
        try { listener(providerId) } catch { /* a listener must not break credential persistence */ }
      }
    }
    this.speechKeys = new FileCredentialStore(join(home, 'speech-keys.json'), undefined, changed)
    this.speechModels = new SpeechModelLists(join(home, 'speech-models.json'), (id) => this.speechKey(id))
    this.credentials = new FileCredentialStore(authPath, undefined, changed)
    this.modelsStore = new FileModelsStore(join(home, 'models-cache.json'))
    this.openRouterVoices = lists.voices
    this.models = builtinModels({
      credentials: this.credentials,
      modelsStore: this.modelsStore,
      ...(this.environmentKeys ? {} : { authContext: signedInCloudOnly((providerId) => this.credentials.has(providerId)) })
    })
    for (const id of EXCLUDED_PI_PROVIDER_IDS) this.models.deleteProvider(id)
    installVercelGateway(this.models.getProvider('vercel-ai-gateway'))
    enhanceProvidersWithOpenAiCompatibleFetch(this.models.getProviders())
    this.catalogOverlay = lists.catalog
    for (const provider of this.models.getProviders()) {
      // Anthropic's Claude SDK provider supplies its own live catalog.
      if (provider.id !== CLAUDE_PROVIDER_ID) this.catalogOverlay.attach(provider)
    }
    // Registered after the overlay: a local server's list is its own, never the published catalog's.
    this.local = new LocalConnections(join(home, 'local-connections.json'), this.models, this.credentials)
  }

  /**
   * Ready the catalog without network access: register SDK-backed providers and
   * restore persisted dynamic catalogs. Network refreshes run in the background
   * and announce changes through `onCatalogChanged`.
   */
  init(): Promise<void> {
    this.initPromise ??= (async () => {
      const cachedClaude = await this.modelsStore.read(CLAUDE_PROVIDER_ID).catch(() => undefined)
      await registerClaudeSdkProvider(this.models, this.credentials, {
        allowNetwork: false,
        cached: cachedClaude?.models,
        environment: this.environmentKeys
      })
      try {
        this.local.load()
      } catch {
        // An unreadable record file leaves no local connection; the others still load.
      }
      try {
        await this.models.refresh({ allowNetwork: false })
      } catch {
        // Best-effort; static catalogs remain available.
      }
      this.catalogSignature = this.computeCatalogSignature()
      this.startPeriodicRefresh()
      if (!this.refreshInFlight) void this.refreshDynamicModels().catch(() => undefined)
    })()
    return this.initPromise
  }

  /** Subscribe to catalog changes found by background refreshes. */
  onCatalogChanged(listener: () => void): () => void {
    this.catalogListeners.add(listener)
    return () => this.catalogListeners.delete(listener)
  }

  /** Stop background catalog polling (called when the profile stops). */
  stop(): void {
    this.stopped = true
    this.refreshController?.abort()
    this.voicesStop.abort()
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer)
      this.refreshTimer = null
    }
    this.catalogListeners.clear()
  }

  private startPeriodicRefresh(): void {
    if (this.stopped || this.refreshTimer) return
    this.refreshTimer = setInterval(() => {
      void this.refreshDynamicModels().catch(() => undefined)
    }, DYNAMIC_MODELS_REFRESH_MS)
    // Unref so the timer alone does not keep a headless process alive.
    this.refreshTimer.unref?.()
  }

  /**
   * Network refresh of every provider with a dynamic model list, plus the
   * published pi-ai catalog overlay. A call made while a refresh is running
   * queues one follow-up so new credentials are never skipped. The voice
   * lists are read beside it: saving a key waits for the rest, never for them.
   */
  refreshDynamicModels(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    void this.refreshVoices().catch(() => undefined)
    if (this.refreshInFlight) {
      this.refreshQueued ??= this.refreshInFlight.catch(() => undefined).then(() => {
        this.refreshQueued = null
        return this.refreshDynamicModels()
      })
      return this.refreshQueued
    }
    this.refreshInFlight = (async () => {
      await this.init()
      if (this.stopped) return
      const controller = new AbortController()
      this.refreshController = controller
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(CATALOG_REFRESH_TIMEOUT_MS)])
      try {
        // pi-ai fences catalog/cache publication after abort, including SDKs
        // whose underlying request cannot be cancelled. Register providers only
        // once at startup so late discovery cannot replace a newer provider.
        await Promise.all([
          this.models.refresh({ allowNetwork: true, signal }),
          this.catalogOverlay.refresh({ signal }).catch(() => false)
        ])
        if (!this.stopped) this.notifyIfCatalogChanged()
      } finally {
        this.refreshController = null
      }
    })().finally(() => {
      this.refreshInFlight = null
    })
    return this.refreshInFlight
  }

  private refreshElevenVoices(): Promise<void> | undefined {
    if (this.stopped || !this.speechKeys.has('speech-elevenlabs')) return
    if (this.elevenRefresh) return this.elevenRefresh
    const connection = this.voiceConnection('speech-elevenlabs', '', 'voices', fetch)
    const reading = readElevenVoices(connection, this.voicesStop.signal).then((voices) => {
      // A replaced or removed key invalidates even an already running read.
      if (!voices || this.stopped || this.elevenRefresh !== reading) return
      this.elevenVoices = voices
      this.localChanged()
    }).catch(() => undefined).finally(() => {
      if (this.elevenRefresh === reading) this.elevenRefresh = undefined
    })
    this.elevenRefresh = reading
    return reading
  }

  async refreshVoices(): Promise<void> {
    await this.init()
    await Promise.all([this.refreshElevenVoices(), this.refreshRouterVoices(), ...this.speechKeys.listProviderIds().filter(hasModelList).map((id) => this.refreshSpeechList(id))])
  }

  private async refreshSpeechList(id: SpeechProviderId, now = false): Promise<void> {
    if (this.stopped || !this.speechKey(id)) return
    await this.speechModels.refresh(id, this.voiceConnection(id, '', 'its models', fetch), this.voicesStop.signal, now)
    this.localChanged()
  }

  /** Reads a provider's speech models and voices again now, however new the ones kept are. `voiceModels` says how it went. */
  async refreshSpeechModels(id: string): Promise<void> {
    await this.init()
    if (id === 'openrouter' || id === 'speech-openrouter') return this.refreshRouterVoices(true)
    if (!hasModelList(id)) throw new AppError({ code: 'invalid_params', message: 'This provider has no list of speech models to read.', errorInfo: { category: 'invalid', retryable: false } })
    await Promise.all([this.refreshSpeechList(id, true), id === 'speech-elevenlabs' ? this.refreshElevenVoices() : undefined])
  }

  /** How the last read of a provider's own list of speech models went; undefined for a provider without one. */
  private listState(id: string): VoiceModel['list'] {
    if (id === 'openrouter' || id === 'speech-openrouter') return this.openRouterVoices.failed ? 'failed' : 'ok'
    return hasModelList(id) ? this.speechModels.state(id) : undefined
  }

  private speechKey(id: SpeechProviderId): string | undefined {
    const saved = this.speechKeys.get(id)
    return saved?.type === 'api_key' ? saved.key : undefined
  }

  private async refreshRouterVoices(force = false): Promise<void> {
    const direct = this.speechKeys.has('speech-openrouter')
    const baseUrl = direct ? routerBaseUrl : this.openAiBaseUrl('openrouter')
    if (!this.stopped && baseUrl && (direct || this.getStoredApiKey('openrouter'))) {
      await this.openRouterVoices.refresh(baseUrl, this.voicesStop.signal, () => this.localChanged(), force)
      // Another profile may have been the one reading them.
      this.localChanged()
    }
  }

  private computeCatalogSignature(): string {
    return JSON.stringify([
      this.models.getProviders().map((provider) => ({ id: provider.id, models: this.models.getModels(provider.id) })),
      this.voiceSignature()
    ])
  }

  /** Differs whenever the voice models do. The providers' snapshots don't have those, so the notice to the windows carries this. */
  voiceSignature(): string {
    const speech = this.speechKeys.listProviderIds().filter(isSpeechProvider)
    const voices = [speech.map((id) => [id, this.listState(id), hasModelList(id) && this.speechModels.models(id)]), this.elevenVoices, this.openRouterVoices.failed, this.openRouterVoices.models(), this.local.ids().map((id) => [this.local.get(id)?.voices, this.local.get(id)?.models.map((model) => model.voice)])]
    return createHash('sha256').update(JSON.stringify(voices)).digest('hex').slice(0, 16)
  }

  /** A local connection was added, read again or changed, or one of OpenRouter's voice lists came in: listeners see it at once. */
  localChanged(): void {
    if (!this.stopped) this.notifyIfCatalogChanged()
  }

  private notifyIfCatalogChanged(): void {
    const signature = this.computeCatalogSignature()
    if (signature === this.catalogSignature) return
    this.catalogSignature = signature
    for (const listener of this.catalogListeners) {
      try {
        listener()
      } catch {
        // A failing subscriber must not break catalog refresh.
      }
    }
  }

  createSession(): LoginSession {
    const session = new LoginSession(crypto.randomUUID())
    this.activeSessions.set(session.sessionId, session)
    session.abort.signal.addEventListener('abort', () => {
      this.activeSessions.delete(session.sessionId)
    })
    return session
  }

  getSession(sessionId: string): LoginSession | undefined {
    return this.activeSessions.get(sessionId)
  }

  endSession(sessionId: string): void {
    const session = this.activeSessions.get(sessionId)
    session?.abort.abort()
    this.activeSessions.delete(sessionId)
  }

  has(providerId: string): boolean {
    if (EXCLUDED_PI_PROVIDER_IDS.has(providerId)) return false
    if (this.local.has(providerId)) return true
    const credential = this.credentials.get(providerId)
    return credential !== undefined && usableCredential(providerId, credential)
  }

  /**
   * What re-reading a million prompt tokens with a cold cache costs on this model, in USD: the cache
   * write price where the catalogue has one (the expired prefix is written again), else the input price.
   * Undefined unless the profile pays this provider by a saved API key (a subscription bills against
   * limits, not dollars) and the catalogue prices the model.
   */
  uncachedInputPrice(providerId: string, modelId: string): number | undefined {
    const credential = this.credentials.get(providerId)
    if (credential?.type !== 'api_key' || !credential.key || isClaudeSubscriptionToken(credential.key)) return undefined
    const cost = this.models.getModel(providerId, modelId)?.cost
    const price = cost && cost.cacheWrite > 0 ? cost.cacheWrite : cost?.input
    return typeof price === 'number' && Number.isFinite(price) && price > 0 ? price : undefined
  }

  /** The API key saved for `providerId` (never an environment fallback), for a move that copies it. */
  storedApiKey(providerId: string): string | undefined {
    const credential = this.credentials.get(providerId)
    return credential?.type === 'api_key' && credential.key ? credential.key : undefined
  }

  getProviderDisplayName(providerId: string): string {
    if (isSpeechProvider(providerId)) return SPEECH_PROVIDERS[providerId]
    const provider = this.models.getProvider(providerId) ?? builtinProviders().find((p) => p.id === providerId)
    return getProductProviderDisplayName(providerId, provider?.name)
  }

  /** The providers Limits lists: the chat ones, and speech keys whose use can be read (never in the chat model inventory). */
  usageProviders(): ConfiguredProvider[] {
    const chat = this.getConfiguredProviders()
    const speech = this.speechKeys.listProviderIds()
      .filter((id) => isSpeechProvider(id) && ProviderAuthService.usageReaderFor(id) && this.spendId(id) === id)
      .map((id) => {
        const beside = chat.some((provider) => provider.id === ProviderAuthService.CHAT_OF_SPEECH[id])
        return { id, label: `${this.getProviderDisplayName(id)}${beside ? ' · Speech' : ''}`, authType: 'api_key' as const }
      })
    return [...chat, ...speech]
  }

  /** Where a key's use is kept and shown: with the provider's chat key when speech uses the same one. */
  private spendId(id: string): string {
    const chat = ProviderAuthService.CHAT_OF_SPEECH[id]
    const key = chat && this.usageKey(chat)
    return key && key === this.usageKey(id) ? chat : id
  }

  getConfiguredProviders(): ConfiguredProvider[] {
    return this.configuredIds()
      .filter((id) => !id.startsWith('web-tool:'))
      .map((id) => {
        const credential = this.credentials.get(id)
        const legacyClaude = id === 'anthropic' && !this.has(id)
        return {
          id,
          label: this.getProviderDisplayName(id),
          authType: credential?.type === 'oauth' ? 'oauth' : 'api_key',
          ...(credential?.type === 'oauth' && this.models.getProvider(id)?.auth.oauth?.isSubscription !== true ? { billedByUse: true as const } : {}),
          source: legacyClaude ? 'unsupported credential; remove' : 'stored'
        } satisfies ConfiguredProvider
      })
      .sort((a, b) => a.label.localeCompare(b.label))
  }

  /**
   * Reads never trigger network work: a refresh would supersede (abort) one
   * already in flight. Startup, the periodic timer and credential changes
   * refresh instead; this only ensures offline init has run.
   */
  private ensureCatalogInitialized(): void {
    void this.init().catch(() => undefined)
  }

  private toLlmProviderOption(id: string): LlmProviderOption | null {
    const isLocal = this.local.has(id)
    const models = this.models.getModels(id).map((model) => {
      // A local model's window is the one the server runs it at (0: unknown, shown as unknown).
      const local = isLocal ? this.local.facts(id, model.id) : undefined
      const voice = isLocal ? this.local.voiceAbility(id, model.id) : undefined
      const reasoning = local?.reasoning
      const efforts = reasoning
        ? Object.keys(reasoning.levels).filter((level) => level !== 'off')
        : getModelEffortLevels(model) ?? (model.reasoning ? getSupportedThinkingLevels(model).filter((level) => level !== 'off') : undefined)
      return {
        id: model.id,
        label: model.name,
        ...(efforts && efforts.length > 0 ? { efforts } : {}),
        ...(reasoning ? { defaultEffort: reasoning.default, ...(reasoning.levels.off ? {} : { thinkingOff: false as const }) } : {}),
        ...(model.input.includes('image') ? { images: true as const } : {}),
        ...(model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
        ...(voice && voice !== UNSAID_VOICE_ABILITY && (voice.listen || voice.speak) ? { speech: true as const } : {}),
        ...(local ? { local } : {})
      }
    })
    if (models.length === 0) return null
    return {
      id,
      label: this.getProviderDisplayName(id),
      models
    }
  }

  /** Live catalogs for every registered provider, including ones without stored credentials. */
  getCatalogLlmProviders(): LlmProviderOption[] {
    this.ensureCatalogInitialized()
    return this.models
      .getProviders()
      .map((provider) => this.toLlmProviderOption(provider.id))
      .filter((provider): provider is LlmProviderOption => provider !== null)
      .sort((a, b) => a.label.localeCompare(b.label))
  }

  /** Every provider with a saved credential, and every local connection (a keyless one has none). */
  private configuredIds(): string[] {
    const ids = this.credentials.listProviderIds().filter((id) => !EXCLUDED_PI_PROVIDER_IDS.has(id))
    return [...ids, ...this.local.ids().filter((id) => !ids.includes(id))]
  }

  getConfiguredLlmProviders(): LlmProviderOption[] {
    const configuredIds = this.configuredIds().filter((id) => this.has(id))
    if (configuredIds.length === 0) return []

    this.ensureCatalogInitialized()

    return configuredIds
      .map((id) => this.toLlmProviderOption(id))
      .filter((provider): provider is LlmProviderOption => provider !== null)
      .sort((a, b) => a.label.localeCompare(b.label))
  }

  getLoginOptions(authType?: ProviderAuthTypeFilter): ProviderLoginOption[] {
    const options: ProviderLoginOption[] = []
    const seen = new Set<string>()

    const pushOption = (option: ProviderLoginOption) => {
      const key = `${option.id}:${option.authType}`
      if (seen.has(key)) return
      seen.add(key)
      options.push(option)
    }

    // Every registered Models provider — include dual-auth as separate options.
    for (const provider of this.models.getProviders()) {
      const id = provider.id
      // Local servers are added through Add provider → Local models, never as an API key.
      if (this.local.has(id)) continue
      const configured = this.has(id)
      const label = this.getProviderDisplayName(id)
      const apiKeyAuth = provider.auth?.apiKey
      const oauthAuth = provider.auth?.oauth

      if ((!authType || authType === 'api_key') && apiKeyAuth) {
        const ambient = id in AMBIENT_PROVIDERS
        pushOption({
          id,
          label,
          authType: 'api_key',
          configured,
          ambient,
          description: ambient
            ? 'Environment credentials'
            : (apiKeyAuth.name ?? 'API key'),
          guidedLogin: !ambient && GUIDED_API_KEY_PROVIDERS.has(id)
        })
      }

      if ((!authType || authType === 'oauth') && oauthAuth && !RETIRED_OAUTH.has(id)) {
        pushOption({
          id,
          label,
          authType: 'oauth',
          configured,
          description: oauthAuth.name ?? 'Subscription / OAuth',
          guidedLogin: true
        })
      }
    }

    // Ambient-only catalog entries that may not be registered on Models yet.
    if (!authType || authType === 'api_key') {
      for (const ambient of Object.values(AMBIENT_PROVIDERS)) {
        pushOption({
          id: ambient.id,
          label: ambient.label,
          authType: 'api_key',
          configured: this.credentials.has(ambient.id),
          ambient: true,
          description: 'Environment credentials'
        })
      }
    }

    return options.sort((a, b) => {
      const byLabel = a.label.localeCompare(b.label)
      if (byLabel !== 0) return byLabel
      return a.authType.localeCompare(b.authType)
    })
  }

  getAmbientProviderInfo(providerId: string): AmbientProviderInfo | undefined {
    return AMBIENT_PROVIDERS[providerId]
  }

  async runOAuthLogin(session: LoginSession, providerId: string): Promise<ProviderLoginResult> {
    if (providerId === 'anthropic') {
      return { success: false, error: 'Claude subscription sign-in belongs to the official Claude Code agent, not the Anthropic Messages provider.' }
    }
    if (RETIRED_OAUTH.has(providerId)) {
      return { success: false, error: 'Sign in with ChatGPT belongs to the Codex agent, not the OpenAI API provider.' }
    }
    const provider = this.models.getProvider(providerId)
    const oauthProvider = provider?.auth.oauth

    if (!oauthProvider) {
      return { success: false, error: `Unknown subscription provider: ${providerId}` }
    }

    try {
      const credentials = await oauthProvider.login(session.createAuthCallbacks())
      // Every sign-in gets an id of its own: the account identity of tokens that name none.
      await this.credentials.modify(providerId, async () => ({ ...credentials, credentialId: crypto.randomUUID() }))
      return { success: true, sessionId: session.sessionId }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { success: false, error: message, sessionId: session.sessionId }
    }
  }

  async runApiKeyLogin(session: LoginSession, providerId: string): Promise<ProviderLoginResult> {
    if (EXCLUDED_PI_PROVIDER_IDS.has(providerId)) return { success: false, error: `Unknown model API provider: ${providerId}` }
    if (providerId in AMBIENT_PROVIDERS) {
      return this.verifyAmbientProvider(providerId)
    }

    const provider = this.models.getProvider(providerId) ?? builtinProviders().find((entry) => entry.id === providerId)

    try {
      const rawCredential = provider?.auth.apiKey?.login
        ? await provider.auth.apiKey.login(session.createAuthCallbacks())
        : await this.promptApiKey(session, providerId)

      const credential = toApiKeyCredential(rawCredential)
      if (providerId === 'anthropic' && isClaudeSubscriptionToken(credential.key)) {
        throw new Error('Claude subscription credentials cannot be used as an Anthropic API key.')
      }
      await this.credentials.modify(providerId, async () => credential)
      return { success: true, sessionId: session.sessionId }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { success: false, error: message, sessionId: session.sessionId }
    }
  }

  private async promptApiKey(session: LoginSession, providerId: string): Promise<ApiKeyCredential> {
    const label = this.getProviderDisplayName(providerId)
    const callbacks = session.createAuthCallbacks()
    const key = await callbacks.prompt({
      type: 'secret',
      message: `Enter API key for ${label}`
    })
    return { type: 'api_key', key }
  }

  async setApiKey(providerId: string, apiKey: string, env?: Record<string, string>): Promise<void> {
    if (EXCLUDED_PI_PROVIDER_IDS.has(providerId)) throw new Error(`Unknown model API provider: ${providerId}`)
    const trimmed = apiKey.trim()
    if (!trimmed) {
      throw new Error('API key cannot be empty')
    }
    if (providerId === 'anthropic' && isClaudeSubscriptionToken(trimmed)) {
      throw new Error('Claude subscription credentials cannot be used as an Anthropic API key.')
    }
    await this.credentials.modify(providerId, async () => ({
      type: 'api_key',
      key: trimmed,
      ...(env && Object.keys(env).length > 0 ? { env } : {})
    }))
  }

  async verifyAmbientProvider(providerId: string): Promise<ProviderLoginResult> {
    const found = getEnvApiKey(providerId)
    // Cloud credentials may be used where a person asks for them; a key itself stays with the default profile.
    const apiKey = this.environmentKeys || isCloudSignIn(found) ? found : undefined
    if (providerId === 'anthropic' && isClaudeSubscriptionToken(apiKey)) {
      return { success: false, error: 'Claude subscription credentials cannot be used as an Anthropic API key.' }
    }
    if (!apiKey) {
      const info = AMBIENT_PROVIDERS[providerId]
      return {
        success: false,
        error: `${info?.label ?? providerId} credentials were not detected in the environment.`
      }
    }

    await this.credentials.modify(providerId, async () => ({ type: 'api_key', key: apiKey }))
    return { success: true }
  }

  async logout(providerId: string): Promise<void> {
    if (this.local.has(providerId)) await this.local.remove(providerId)
    else await this.credentials.delete(providerId)
    await this.options.forgotten?.(providerId)
  }

  /** Fires when a stored provider credential identity/key changes or is deleted. */
  onCredentialsChanged(listener: (providerId: string) => void): () => void {
    this.credentialListeners.add(listener)
    return () => { this.credentialListeners.delete(listener) }
  }

  /**
   * Fetch subscription limits daemon-side; credentials never cross the protocol boundary. `include`
   * leaves providers out before anything is fetched (a profile's removed providers: `providerAccess`).
   */
  async getUsage(include: (providerId: string) => boolean = () => true): Promise<ProvidersUsageResponse> {
    // Keep every configured provider in the response so the usage view is a complete
    // provider inventory (providers without a quota API are explicitly marked unavailable).
    const configuredProviders = this.usageProviders().filter((provider) => include(provider.id))
    const providers = await Promise.all(
      configuredProviders.map(async (provider) => {
        if (this.local.has(provider.id) || provider.id.startsWith('local-')) return {
          ...provider,
          status: 'unavailable' as const,
          windows: [],
          problem: 'local' as const,
          message: 'Local server (no quota).'
        }
        if (provider.id === 'anthropic') return {
          ...provider,
          status: 'unavailable' as const,
          windows: [],
          message: 'Anthropic API key usage is billed through Claude Console; quota data is unavailable here.'
        }
        const reader = ProviderAuthService.usageReaderFor(provider.id)
        if (reader) return reader(this, provider)
        return {
          ...provider,
          status: 'unavailable' as const,
          windows: [],
          message: 'Usage information is not available for this provider.'
        }
      })
    )
    // A sign-in's `source` says where its credential is kept ("stored"), not where the numbers came from.
    return { providers: providers.map(({ source: _credential, ...usage }) => usage), fetchedAt: new Date().toISOString() }
  }

  /**
   * Provider-native subscription usage text for a single provider.
   * Shown by the desktop usage view — never derive or
   * estimate quotas, only render what the provider API returned.
   * Returns undefined when the provider has no quota API.
   */
  async getSubscriptionUsage(providerId: string): Promise<string | undefined> {
    const normalized = providerId.trim()
    if (!normalized) return undefined
    const label = this.getProviderDisplayName(normalized)
    const configured = this.getConfiguredProviders().find((entry) => entry.id === normalized)
    const provider = configured ?? { id: normalized, label, authType: 'api_key' as const }
    const reader = ProviderAuthService.usageReaderFor(normalized)
    const usage = reader ? await reader(this, provider) : undefined
    return usage ? usageText(label, usage) : undefined
  }

  async setSpeechKey(id: string, key: string | null, replace = false): Promise<void> {
    if (!isSpeechProvider(id)) throw new Error('Unknown speech provider')
    const trimmed = key?.trim()
    if (key !== null && !/^[!-~]+$/.test(trimmed ?? '')) {
      throw new AppError({ code: 'invalid_params', message: 'Enter a valid API key.', errorInfo: { category: 'invalid', retryable: false } })
    }
    try {
      if (key === null) await this.speechKeys.delete(id)
      else await this.speechKeys.modify(id, async (current) => {
        // Check inside the queued write. Another window may have connected since the picker opened.
        if (Boolean(current) !== replace) {
          throw new AppError({
            code: 'speech_key_conflict',
            message: current ? 'Already connected. Replace its key in Settings, Speech.' : 'This provider was disconnected. Connect it again.',
            errorInfo: { category: 'conflict', retryable: false }
          })
        }
        return { type: 'api_key', key: trimmed }
      })
    } catch (cause) {
      if (cause instanceof AppError) throw cause
      throw new AppError({
        code: 'speech_key_unavailable',
        message: 'Could not update the speech key. Check that your keyring is unlocked and try again.',
        errorInfo: { category: 'unavailable', retryable: true }
      }, cause)
    }
    if (id === 'speech-elevenlabs') {
      this.elevenRefresh = undefined
      this.elevenVoices = undefined
    }
    this.speechModels.forget(id)
    this.localChanged()
    if (key && this.listState(id)) void this.refreshVoices().catch(() => undefined)
  }

  /** The plug that runs a provider's voice models. */
  private voicePlug(providerId: string): VoicePlug {
    if (isSpeechProvider(providerId))
      return speechPlug(providerId, this.openRouterVoices, hasModelList(providerId) ? this.speechModels.models(providerId) : undefined, providerId === 'speech-elevenlabs' ? this.elevenVoices : undefined)
    if (providerId.startsWith('local-')) return openAiVoicePlug((modelId) => this.local.voiceAbility(providerId, modelId))
    if (providerId === 'openrouter') return openAiVoicePlug((modelId) => this.openRouterVoices.can(modelId), () => this.openRouterVoices.models())
    return openAiVoicePlug((modelId) => onlineVoiceAbility(providerId, modelId))
  }

  /** Keep existing choices usable even when the same service also has a separate speech key. */
  voiceModels(providers: readonly LlmProviderOption[]): VoiceModel[] {
    const direct = this.speechKeys.listProviderIds().filter(isSpeechProvider)
    const speech = direct.flatMap((id) => this.voicePlug(id).list({ id, label: SPEECH_PROVIDERS[id], models: [] }))
    const existing = providers.flatMap((provider) => {
      const duplicate = direct.some((id) => SPEECH_PROVIDERS[id] === provider.label)
      return this.voicePlug(provider.id).list(duplicate ? { ...provider, label: `${provider.label} (chat)` } : provider)
    })
    return [...speech, ...existing].map((model) => {
      const list = this.listState(model.providerId)
      return list ? { ...model, list } : model
    })
  }

  /** The providers that can listen or speak here: those with a speech key, then the ones of `providers` that also can. */
  speechConnections(providers: readonly LlmProviderOption[]): SpeechConnections {
    const own = this.speechKeys.listProviderIds().filter(isSpeechProvider)
    const shared = new Map<string, { label: string; listen: boolean; speak: boolean }>()
    for (const { providerId, providerLabel, can, unsaid } of this.voiceModels(providers)) {
      // A server that doesn't say what its models do is no speech provider yet.
      if (isSpeechProvider(providerId) || unsaid) continue
      const before = shared.get(providerId)
      shared.set(providerId, { label: providerLabel, listen: Boolean(before?.listen || can.listen), speak: Boolean(before?.speak || can.speak) })
    }
    const connections: SpeechConnection[] = [
      ...own.map((id) => ({ id, label: SPEECH_PROVIDERS[id], use: speechUse(id), own: true as const })),
      ...[...shared].map(([id, { label, listen, speak }]) => ({ id, label, use: listen && speak ? ('both' as const) : listen ? ('listen' as const) : ('speak' as const) }))
    ].map((connection) => {
      const list = this.listState(connection.id)
      return list ? { ...connection, list } : connection
    })
    return { connections, version: this.voiceSignature() }
  }

  /** Where a provider's OpenAI-style endpoints are; OpenRouter also lists models at an address of another kind. */
  private openAiBaseUrl(providerId: string, modelId?: string): string | undefined {
    const models = this.models.getModels(providerId)
    const openAi = models.filter((model) => model.api.startsWith('openai-'))
    return (openAi.find((model) => model.id === modelId) ?? openAi[0] ?? models[0])?.baseUrl
  }

  private voiceConnection(providerId: string, modelId: string, use: string, send: typeof fetch): VoiceConnection {
    const label = this.getProviderDisplayName(providerId)
    const paidWith = tracksSpend(providerId) ? this.usageKey(providerId) : undefined
    const fetchImpl = paidWith ? meteredFetch(send, (cost) => {
      // A call that ends after its key was replaced must not take the new key's history away.
      if (this.usageKey(providerId) === paidWith) recordCall(this.usageHome, this.spendId(providerId), paidWith, cost)
    }) : send
    if (isSpeechProvider(providerId)) {
      const key = this.speechKey(providerId)
      if (!key) throw new Error(`Reconnect ${label} in Settings, Speech.`)
      return speechConnection(providerId, key, fetchImpl)
    }
    if (providerId.startsWith('local-')) {
      // A server the person runs may have no key.
      const server = this.local.voiceAddress(providerId)
      if (!server) throw new Error('The server of this model was removed. Add it again in Settings, or choose another model.')
      return { label, ...server, fetch: fetchImpl }
    }
    const baseUrl = this.openAiBaseUrl(providerId, modelId)
    if (!baseUrl) throw new Error(`${label} has no known API address for ${use}`)
    const apiKey = this.getStoredApiKey(providerId)
    if (!apiKey) throw new Error(`${label} is not signed in. Add its API key in Settings.`)
    return { label, baseUrl, headers: { Authorization: `Bearer ${apiKey}` }, fetch: fetchImpl }
  }

  /** Speaks text with a provider's voice model. */
  async synthesizeSpeech(request: ProviderSpeechRequest, fetchImpl: typeof fetch = fetch): Promise<ProviderSpeechResult> {
    const { providerId, modelId, text } = request
    const plug = this.voicePlug(providerId)
    const { speak } = plug.can(modelId)
    if (!speak) throw new Error(`${this.getProviderDisplayName(providerId)} has no supported text-to-speech voice for ${modelId}`)
    return plug.speak(this.voiceConnection(providerId, modelId, 'text-to-speech', fetchImpl), { modelId, text, voice: voiceOf(speak, request.voice, providerId) })
  }

  /** Transcribes a recording with a provider's voice model. */
  async transcribeAudio(request: ProviderTranscriptionRequest, fetchImpl: typeof fetch = fetch): Promise<ProviderTranscriptionResult> {
    const { providerId, modelId, audio, mimeType } = request
    const plug = this.voicePlug(providerId)
    if (!plug.can(modelId).listen) throw new Error(`${this.getProviderDisplayName(providerId)} has no supported speech-to-text model named ${modelId}`)
    return plug.listen(this.voiceConnection(providerId, modelId, 'speech-to-text', fetchImpl), { modelId, audio, mimeType })
  }

  /** Stored API key with env fallback (e.g. OPENCODE_API_KEY for OpenCode Go). */
  private getStoredApiKey(providerId: string): string | undefined {
    const credential = this.credentials.get(providerId) as unknown as Record<string, unknown> | undefined
    // OpenRouter's browser sign-in gives an ordinary key that never expires, kept as an OAuth credential. The token of
    // any other sign-in expires and is no API key.
    const signedInKey = credential?.type === 'oauth' && credential.expires === Number.MAX_SAFE_INTEGER ? readString(credential, 'access') : undefined
    const stored = signedInKey ?? (credential && readString(credential, 'key', 'apiKey', 'api_key'))
    if (stored?.trim()) return stored.trim()
    if (!this.environmentKeys) return undefined
    try {
      const envKey = getEnvApiKey(providerId)
      if (envKey?.trim()) return envKey.trim()
    } catch {
      // Env lookup is best-effort; stored credentials remain authoritative.
    }
    return undefined
  }

  private async refreshOAuthAccess(providerId: string): Promise<string> {
    // getAuth performs the library's normal expiry check/refresh and persists refreshed credentials.
    const model = this.models.getModels(providerId)[0]
    if (model) {
      try {
        await this.models.getAuth(model)
      } catch (error) {
        // Refused (an `invalid_grant`, an expired refresh token): it has to be redone. Anything else may work next time.
        throw new UsageProblemError(signInEnded(error) ? 'session_expired' : 'unavailable', friendlyOAuthError(this.getProviderDisplayName(providerId), error))
      }
    }
    const credential = this.credentials.get(providerId) as unknown as Record<string, unknown> | undefined
    // pi-ai stores OAuth bearer tokens under `access`; retain aliases for imported credentials.
    const token = credential && readString(credential, 'access', 'accessToken', 'access_token', 'token')
    if (!token) {
      throw new Error(`${this.getProviderDisplayName(providerId)} session expired. Reconnect it in Settings.`)
    }
    return token
  }

  private async fetchXaiUsage(provider: ConfiguredProvider) {
    try {
      const token = await this.refreshOAuthAccess(provider.id)
      // SuperGrok subscription usage: CLI proxy REST first, then grok.com gRPC-web
      // (REST ?format=credits currently 500s for some accounts with a serialize error).
      const headers = grokCliBillingHeaders(token)
      const signal = AbortSignal.timeout(USAGE_FETCH_TIMEOUT_MS)
      const [creditsRes, monthlyRes] = await Promise.all([
        fetch('https://cli-chat-proxy.grok.com/v1/billing?format=credits', { headers, signal }),
        fetch('https://cli-chat-proxy.grok.com/v1/billing', { headers, signal })
      ])

      // A reply that says the account has no plan is not a sign-in problem; a 401 is; a bare 403 says neither.
      const problems = await Promise.all([creditsRes, monthlyRes].filter((res) => !res.ok).map(async (res) => planReplyProblem(res.status, await res.clone().json().catch(() => undefined))))
      if (problems.includes('no_subscription')) return { ...provider, status: 'unavailable' as const, windows: [], problem: 'no_subscription' as const, message: 'No subscription' }
      if ([creditsRes.status, monthlyRes.status].includes(401)) {
        throw new UsageProblemError('session_expired', 'Grok session expired. Reconnect Grok (xAI) in Settings.')
      }
      if ([creditsRes.status, monthlyRes.status].includes(403)) {
        throw new UsageProblemError('unavailable', 'Could not load Grok usage (HTTP 403).')
      }

      // Parse each successful response independently. One malformed/empty billing
      // representation must not hide the other one. Credits and monthly endpoints
      // have both returned each other's shapes, so try both parsers on each body.
      const windows: ProviderUsageWindow[] = []
      const seen = new Set<string>()
      const pushUnique = (next: ProviderUsageWindow[]): void => {
        for (const window of next) {
          if (seen.has(window.id)) continue
          seen.add(window.id)
          windows.push(window)
        }
      }
      if (creditsRes.ok) {
        const body = await creditsRes.json().catch(() => undefined)
        pushUnique(parseXaiCreditsUsage(body))
        pushUnique(parseXaiMonthlyUsage(body))
      }
      if (monthlyRes.ok) {
        const body = await monthlyRes.json().catch(() => undefined)
        pushUnique(parseXaiMonthlyUsage(body))
        pushUnique(parseXaiCreditsUsage(body))
      }
      if (!seen.has('weekly')) {
        pushUnique(await fetchGrokCreditsViaGrpc(token, signal))
      }

      if (windows.length === 0) {
        if (!creditsRes.ok && !monthlyRes.ok) {
          throw new Error(`Could not load Grok usage (HTTP ${creditsRes.status || monthlyRes.status}).`)
        }
        return {
          ...provider,
          status: 'error' as const,
          windows: [],
          message: 'Grok usage was returned in an unexpected format.'
        }
      }
      return { ...provider, status: 'available' as const, windows }
    } catch (error) {
      return {
        ...provider,
        status: 'error' as const,
        windows: [],
        problem: usageProblemOf(error),
        message: friendlyUsageMessage(error)
      }
    }
  }

  private usageKey(id: string): string | undefined {
    if (!isSpeechProvider(id)) return this.getStoredApiKey(id)
    const saved = this.speechKeys.get(id)
    return saved?.type === 'api_key' ? saved.key : undefined
  }

  private async fetchApiUsage(provider: ConfiguredProvider): Promise<ProviderUsage> {
    const key = this.usageKey(provider.id)
    if (!key) return { ...provider, status: 'error', windows: [], message: 'No API key' }
    const result: ProviderUsage = { ...provider, ...await (
      provider.id === 'speech-elevenlabs' ? readElevenLabsUsage(key)
        : provider.id === 'openrouter' || provider.id === 'speech-openrouter' ? readOpenRouterCredits(key)
          : readVercelGatewayCredits(key)
    ) }
    if (key !== this.usageKey(provider.id)) return { ...provider, status: 'unavailable', windows: [], message: 'Key changed' }
    if (!result.apiUsage && result.credit) {
      const { usedUsd, balanceUsd } = result.credit
      result.apiUsage = {
        unit: 'USD',
        readings: [{ label: 'Team balance', left: balanceUsd }],
        ...(usedUsd !== undefined ? { counter: { scope: 'Team', used: usedUsd } } : {})
      }
    }
    if (result.apiUsage) {
      trackSpend(this.usageHome, provider.id, key, result.apiUsage, {
        rows: this.chatTokens?.(provider.id) ?? [],
        priceOf: model => {
          const { baseId } = parseListedModelId(model, id => !!this.models.getModel(provider.id, id))
          return this.models.getModel(provider.id, baseId)?.cost ?? priceFor(baseId)
        }
      })
    }
    return result
  }

  private async fetchOpenCodeGoUsage(provider: ConfiguredProvider) {
    try {
      const apiKey = this.getStoredApiKey(provider.id)
      if (!apiKey) {
        return {
          ...provider,
          status: 'error' as const,
          windows: [],
          message: 'OpenCode Go API key is not connected. Add it in Settings.'
        }
      }
      const response = await fetch('https://opencode.ai/zen/go/v1/usage', {
        headers: {
          authorization: `Bearer ${apiKey}`,
          accept: 'application/json'
        },
        signal: AbortSignal.timeout(USAGE_FETCH_TIMEOUT_MS)
      })
      if (!response.ok) {
        const problem = planReplyProblem(response.status, await response.clone().json().catch(() => undefined))
        if (problem === 'no_subscription') return { ...provider, status: 'unavailable' as const, windows: [], problem, message: 'No subscription' }
        if (problem === 'key_expired') throw new UsageProblemError(problem, 'OpenCode Go API key expired. Replace it in Settings.')
        if (problem || response.status === 403) throw new UsageProblemError('key_rejected', 'OpenCode Go API key was rejected. Check the key in Settings.')
      }
      if (response.status === 429) {
        throw new Error('OpenCode Go usage is rate limited. Try again shortly.')
      }
      if (!response.ok) throw new Error(`Could not load OpenCode Go usage (HTTP ${response.status}).`)
      const body: unknown = await response.json()
      const windows = parseOpenCodeGoUsage(body)
      if (windows.length === 0) {
        return {
          ...provider,
          status: 'error' as const,
          windows: [],
          message: 'OpenCode Go usage was returned in an unexpected format.'
        }
      }
      return { ...provider, status: 'available' as const, windows }
    } catch (error) {
      return {
        ...provider,
        status: 'error' as const,
        windows: [],
        problem: usageProblemOf(error),
        message: friendlyUsageMessage(error)
      }
    }
  }
}

/** Whether a sign-in that could not be renewed was refused, not merely out of reach: only a new sign-in helps then. */
function signInEnded(error: unknown): boolean {
  return /invalid_grant|invalid_token|refresh token|expired|HTTP 40[01]\b/i.test(error instanceof Error ? error.message : String(error))
}

/** Collapse verbose OAuth/stack traces into a short reconnect prompt. */
export function friendlyOAuthError(providerLabel: string, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error)
  if (signInEnded(error)) return `${providerLabel} session expired. Reconnect it in Settings.`
  // A renewal that runs out of time ends as "Login cancelled".
  if (/network|enotfound|fetch failed|timed? ?out|login cancelled|HTTP (?:429|5\d\d)\b/i.test(detail)) {
    return `Could not reach ${providerLabel}. Check your connection and try again.`
  }
  return `Could not refresh ${providerLabel} login. Reconnect it in Settings.`
}

export function friendlyUsageMessage(error: unknown): string {
  if (!(error instanceof Error) || !error.message.trim()) {
    return 'Usage information could not be loaded.'
  }
  // Already user-facing short messages we threw above.
  if (
    error.message.includes('Reconnect') ||
    error.message.includes('Could not load') ||
    error.message.includes('Check your connection') ||
    error.message.includes('session expired') ||
    error instanceof UsageProblemError
  ) {
    return error.message
  }
  return friendlyOAuthError('Provider', error)
}

function readString(value: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) if (typeof value[key] === 'string') return value[key] as string
  return undefined
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
}

/** OpenAI-style used percentages are already 0–100. */
function percentRemainingFromUsedPercent(used: unknown): number | undefined {
  if (typeof used !== 'number' || !Number.isFinite(used)) return undefined
  return Math.max(0, Math.min(100, 100 - used))
}

function readNestedNumber(value: unknown, ...keys: string[]): number | undefined {
  let current: unknown = value
  for (const key of keys) {
    const record = object(current)
    if (!record) return undefined
    current = record[key]
  }
  const parsed = typeof current === 'string' && current.trim() ? Number(current) : current
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : undefined
}

/** Billing responses have shipped both directly and wrapped in `data`/`result`. */
function xaiBillingConfig(value: unknown): Record<string, unknown> | undefined {
  const root = object(value)
  if (!root) return undefined
  for (const candidate of [root, object(root.data), object(root.result), object(root.billing)]) {
    if (!candidate) continue
    const config = object(candidate.config) ?? candidate
    if (
      'creditUsagePercent' in config || 'credit_usage_percent' in config ||
      'monthlyLimit' in config || 'monthly_limit' in config ||
      'used' in config || 'includedUsed' in config ||
      'usedCredits' in config || 'used_credits' in config ||
      'totalCredits' in config || 'total_credits' in config
    ) return config
  }
  return undefined
}

/** SuperGrok weekly credits payload from cli-chat-proxy `/v1/billing?format=credits`. */
export function parseXaiCreditsUsage(value: unknown): ProviderUsageWindow[] {
  const config = xaiBillingConfig(value)
  if (!config) return []

  const usedPercent =
    readNestedNumber(config, 'creditUsagePercent') ??
    readNestedNumber(config, 'credit_usage_percent') ??
    readNestedNumber(config, 'creditUsagePercent', 'val') ??
    readNestedNumber(config, 'credit_usage_percent', 'val')

  let remainingPercent = percentRemainingFromUsedPercent(usedPercent)
  if (remainingPercent === undefined) {
    const total =
      readNestedNumber(config, 'totalCredits', 'val') ??
      readNestedNumber(config, 'total_credits', 'val') ??
      readNestedNumber(config, 'creditLimit', 'val') ??
      readNestedNumber(config, 'credit_limit', 'val')
    const used =
      readNestedNumber(config, 'usedCredits', 'val') ??
      readNestedNumber(config, 'used_credits', 'val') ??
      readNestedNumber(config, 'used', 'val') ??
      readNestedNumber(config, 'includedUsed', 'val')
    if (total !== undefined && total > 0 && used !== undefined) {
      remainingPercent = Math.max(0, Math.min(100, ((total - used) / total) * 100))
    }
  }
  if (remainingPercent === undefined) return []

  const period = object(config.currentPeriod ?? config.current_period)
  const resetsAt =
    readString(period ?? {}, 'end') ??
    readString(config, 'billingPeriodEnd', 'billing_period_end')

  return [
    {
      id: 'weekly',
      label: 'Weekly',
      remainingPercent,
      resetsAt
    }
  ]
}

/** Monthly included-usage payload from cli-chat-proxy `/v1/billing`. */
export function parseXaiMonthlyUsage(value: unknown): ProviderUsageWindow[] {
  const config = xaiBillingConfig(value)
  if (!config) return []

  const limit =
    readNestedNumber(config, 'monthlyLimit', 'val') ??
    readNestedNumber(config, 'monthly_limit', 'val')
  const used =
    readNestedNumber(config, 'used', 'val') ??
    readNestedNumber(config, 'includedUsed', 'val')
  // A zero monthly cap means this account is credits-tier (or uncapped here);
  // do not invent a window from empty quota fields.
  if (limit === undefined || limit <= 0 || used === undefined) return []

  const remainingPercent = Math.max(0, Math.min(100, ((limit - used) / limit) * 100))
  return [
    {
      id: 'monthly',
      label: 'Monthly',
      remainingPercent,
      resetsAt: readString(config, 'billingPeriodEnd', 'billing_period_end')
    }
  ]
}

const OPENCODE_GO_USAGE_WINDOWS = [
  ['rolling', 'Rolling'],
  ['weekly', 'Weekly'],
  ['monthly', 'Monthly']
] as const

/**
 * OpenCode Go `GET /zen/go/v1/usage` payload:
 * `{ usage: { rolling: { status, percent, resetsAt }, weekly, monthly } }`
 * where `percent` is used percent (0-100). Mousse windows track remaining.
 */
export function parseOpenCodeGoUsage(value: unknown): ProviderUsageWindow[] {
  const root = object(value)
  if (!root) return []
  const usage = object(root.usage)
  if (!usage) return []

  const windows: ProviderUsageWindow[] = []
  for (const [id, label] of OPENCODE_GO_USAGE_WINDOWS) {
    const window = object(usage[id])
    if (!window) continue
    const status = window.status
    if (typeof status === 'string' && status.toLowerCase() !== 'ok') continue
    const percentRaw = window.percent
    const percent =
      typeof percentRaw === 'string' && percentRaw.trim()
        ? Number(percentRaw)
        : (percentRaw as number | undefined)
    if (typeof percent !== 'number' || !Number.isFinite(percent)) continue
    const remainingPercent = Math.max(0, Math.min(100, 100 - percent))
    const resetsAt = readString(window, 'resetsAt', 'resets_at')
    windows.push({ id, label, remainingPercent, resetsAt })
  }
  return windows
}

function toApiKeyCredential(raw: ApiKeyCredential): ApiKeyCredential {
  return {
    type: 'api_key',
    key: raw.key ?? '',
    ...(raw.env ? { env: raw.env } : {})
  }
}
