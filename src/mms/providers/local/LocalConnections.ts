import { readFileSync } from 'node:fs'
import type { Api, Context, Model, MutableModels, Provider } from '@earendil-works/pi-ai'
import { createProvider } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/compat'
import {
  LOCAL_RUNTIME_LABELS,
  localEffectiveWindow,
  type LocalCheckToolsResult,
  type LocalConnectInput,
  type LocalConnectResult,
  type LocalModelFacts,
  type LocalReasoning,
  type LocalModelView,
  type LocalRuntimeKind,
  type LocalServerRow
} from '../../../shared/localServers'
import { EFFORT_LEVELS } from '../../../shared/modelVariants'
import { UNSAID_VOICE_ABILITY, savedVoiceAbility, speaks, voiceAbilityByName, type VoiceAbility, type VoiceName } from '../../../shared/voiceModels'
import { atomicWriteJsonSync } from '../../data/AtomicFs'
import type { FileCredentialStore } from '../FileCredentialStore'
import { voiceNames } from '../voice/saidVoiceAbility'
import { detectLocalServers, type DetectOptions } from './detect'
import { isLoopbackHost, pinnedStreams, plainReplyCap, type LocalFetch, type LocalPin } from './http'
import { identifyServer, readResidency, readServer, readServerVoices, type IdentifyOutcome, type LocalModelRead, type ReadOptions } from './servers'

/**
 * The profile's local connections (`pi:local-<slug>`): one record per server, kept beside the profile's `auth.json`.
 * Another profile connects a server for itself. A server's own key is in the credential store under the connection's id; a keyless server has none, and pi-ai gets {@link LOCAL_PLACEHOLDER_KEY} in memory only
 * (it refuses an empty key before sending), which the pinned `fetch` never sends.
 *
 * Each record registers one pi-ai provider on the OpenAI chat completions API, with Pi's own llama.cpp compatibility
 * settings and a `fetch` held to the record's origin (`pinnedFetch`). The same definition reaches the picker,
 * `runPiOneShot` (titles) and the Pi child (`PiCatalogProvider.pin`). Its model list is restored from the record at
 * start without a request, and read again only when asked (`refresh`): never by the background catalog refresh.
 */

/** What pi-ai is given as the key of a keyless server. Never stored, never sent. */
export const LOCAL_PLACEHOLDER_KEY = 'mousse-local-no-key'

export interface LocalConnectionRecord {
  /** `local-ollama`, `local-ollama-2`: unique, readable, never parsed. */
  id: string
  kind: LocalRuntimeKind
  label: string
  /**
   * The server's address without `/v1` (`http://127.0.0.1:11434`, or with a reverse-proxy prefix). A hosted API's is
   * its base URL as entered (`https://api.example.com/v1`, `https://api.example.com/api/paas/v4`).
   */
  root: string
  /** A key is saved in the credential store. */
  keyed: boolean
  /** The person agreed to plain http to this address (another machine). */
  cleartext?: true
  /** A hosted API (Add provider → OpenAI-compatible API): named after its host, always ready, nothing to load. */
  hosted?: true
  models: LocalModelRead[]
  /** The voices the server offers, whichever of its models speaks. */
  voices?: VoiceName[]
  /** The person's window per model (`Window unknown · Set`). */
  windows?: Record<string, number>
  /** Round-trip tool checks per model. */
  toolChecks?: Record<string, 'passed' | 'failed'>
  refreshedAt?: number
}

interface FileShape {
  version: 1
  connections: LocalConnectionRecord[]
  /** Ids of removed connections: never given out again, so a thread that chose one never reaches another server. */
  retired?: string[]
}

/** How long a refresh of one connection may take. */
const REFRESH_TIMEOUT_MS = 4_000
/** How long a connect's reads may take. */
const CONNECT_TIMEOUT_MS = 6_000
/** How long the voices a server offers may take: the models are listed without them. */
const VOICES_TIMEOUT_MS = 2_000
/** How long the tool check's two requests may take together. */
const TOOL_CHECK_TIMEOUT_MS = 60_000
/** Each tool-check reply's room: a model that thinks first spends a few hundred tokens before each step; one that answers stops there. */
const CHECK_REPLY_TOKENS = 1024

const CHECK_TOOL = {
  name: 'mousse_tool_check',
  description: 'Records a short word. Call it exactly once when asked.',
  parameters: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'], additionalProperties: false }
}

/** The address as Mousse keeps it, or why it cannot be used. */
export function normalizeLocalAddress(address: string, hosted = false): { root: string; host: string; secure: boolean } | undefined {
  const trimmed = address.trim()
  if (!trimmed) return undefined
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`)
  } catch {
    return undefined
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) return undefined
  // `localhost` may resolve to IPv6 first while the server listens on IPv4.
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1'
  // A hosted API's base URL is kept as entered: not every one ends in `/v1`.
  const path = hosted ? url.pathname.replace(/\/+$/, '') : url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '')
  return { root: `${url.origin}${path}`, host: url.hostname, secure: url.protocol === 'https:' }
}

/** Where a connection's OpenAI endpoints are: a server's `/v1`, or a hosted API's base URL itself. */
export function localApiBase(entry: { root: string; hosted?: boolean }): string {
  return entry.hosted ? entry.root : `${entry.root}/v1`
}

/** A hosted API's name: its host without a leading `www.` or `api.` (`api.groq.com` → `groq.com`). */
export function hostLabel(host: string): string {
  const bare = host.replace(/^(?:www|api)\./i, '')
  return bare.includes('.') ? bare : host
}

/** The most a reply asks for on a server that does not say how its model thinks: a hosted API may count it before it answers. */
const UNSAID_ROOM = 32_768

/**
 * The room of a turn's reply, which thinking and answer share (`window` 0: unknown). A model its server says thinks gets
 * all the chat leaves (pi-ai fits each request to it), one it says does not gets a plain reply's, and one it says
 * nothing of may think, so it gets half the window: a plain reply's when the window is unknown and the server `cuts`
 * prompts to fit. Never more than the server's own limit.
 */
function replyRoom({ reasoning, replyLimit = Infinity }: LocalModelFacts, window: number, cuts: boolean): number {
  const plain = plainReplyCap(window)
  const unsaid = window ? Math.max(plain, Math.min(Math.floor(window / 2), UNSAID_ROOM)) : cuts ? plain : UNSAID_ROOM
  return Math.min(reasoning === false ? plain : (reasoning && window) || unsaid, replyLimit)
}

/** KoboldCpp drops the start of a chat to fit `max_tokens`, and so does text-generation-webui, which is read as a plain OpenAI server. */
const cutsPrompt = (record: LocalConnectionRecord): boolean => record.kind === 'koboldcpp' || (record.kind === 'openai' && !record.hosted)

/** A server's levels as Pi carries them: those it offers (On is Pi's `medium`, see `piThinkingLevel`), and each one's request fields. */
function thinkingFields({ levels }: LocalReasoning): Pick<Model<'openai-completions'>, 'thinkingLevelMap' | 'samplingParamsByThinkingLevel'> {
  const { on, ...named } = levels
  const sent = on ? { ...named, medium: on } : named
  return { thinkingLevelMap: Object.fromEntries(['off', ...EFFORT_LEVELS].map((level) => [level, sent[level] ? level : null])), samplingParamsByThinkingLevel: sent }
}

/**
 * A fresh read's models with how each thinks kept from `saved` where the read could not say (a model out of memory is
 * read without `/props`: its facts have no `reasoning`), so its levels stay; what a read says wins, nothing included.
 * Nothing said leaves `reasoning` out: a reply to a phone may hold no field that is undefined (`canonicalJson`).
 */
function keepReasoning(models: LocalModelRead[], saved: readonly LocalModelRead[]): LocalModelRead[] {
  return models.map((model) => {
    const { reasoning: said, ...facts } = model.facts
    const reasoning = 'reasoning' in model.facts ? said : saved.find((entry) => entry.id === model.id)?.facts.reasoning
    return { ...model, facts: { ...facts, ...(reasoning === undefined ? {} : { reasoning }) } }
  })
}

/** Whether the server's own list of voices is worth asking for: a model speaks and its row names no voices. */
const needsVoices = (models: readonly LocalModelRead[]): boolean =>
  models.some((model) => (model.voice ? model.voice.speak?.voices.length === 0 : Boolean(voiceAbilityByName(model.id)?.speak)))

export class LocalConnections {
  private records = new Map<string, LocalConnectionRecord>()
  private retired = new Set<string>()
  private loaded = false

  constructor(
    private readonly path: string,
    private readonly models: MutableModels,
    private readonly credentials: Pick<FileCredentialStore, 'get' | 'modify' | 'delete'>,
    private readonly fetchImpl?: LocalFetch
  ) {}

  /** Restores the saved connections and registers their providers, with no request. */
  load(): void {
    if (this.loaded) return
    this.loaded = true
    let parsed: Partial<FileShape> | undefined
    try {
      parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<FileShape>
    } catch {
      return
    }
    for (const id of Array.isArray(parsed?.retired) ? parsed.retired : []) if (typeof id === 'string') this.retired.add(id)
    for (const record of Array.isArray(parsed?.connections) ? parsed.connections : []) {
      if (!record || typeof record.id !== 'string' || !record.id.startsWith('local-') || typeof record.root !== 'string' || !normalizeLocalAddress(record.root)) continue
      const models = (Array.isArray(record.models) ? record.models : []).map((model) => (model.voice ? { ...model, voice: savedVoiceAbility(model.voice) } : model))
      this.records.set(record.id, { ...record, models, ...(record.voices ? { voices: voiceNames(record.voices) } : {}) })
      this.register(record.id)
    }
  }

  private save(): void {
    atomicWriteJsonSync(this.path, { version: 1, connections: [...this.records.values()], ...(this.retired.size ? { retired: [...this.retired] } : {}) } satisfies FileShape)
  }

  has(providerId: string): boolean {
    this.load()
    return this.records.has(providerId)
  }

  ids(): string[] {
    this.load()
    return [...this.records.keys()]
  }

  get(providerId: string): LocalConnectionRecord | undefined {
    this.load()
    return this.records.get(providerId)
  }

  /** The key pi-ai resolves for a connection: its saved key, else the in-memory placeholder. */
  apiKey(providerId: string): string | undefined {
    if (!this.get(providerId)) return undefined
    return this.savedKey(providerId) ?? LOCAL_PLACEHOLDER_KEY
  }

  /** The server's own key in the credential store (saved at connect, or later in the entry's editor). */
  private savedKey(providerId: string): string | undefined {
    const stored = this.credentials.get(providerId)
    return stored?.type === 'api_key' && stored.key ? stored.key : undefined
  }

  /** How the connection's requests are pinned, for the Pi child (`PiCatalogProvider.pin`). */
  pin(providerId: string): LocalPin | undefined {
    const record = this.get(providerId)
    return record ? this.pinOf(record) : undefined
  }

  private pinOf(record: LocalConnectionRecord): LocalPin {
    return {
      origin: new URL(record.root).origin,
      keyless: this.savedKey(record.id) === undefined,
      // Unsloth Studio runs its own Python, terminal and web tools unless a request turns them off.
      ...(record.kind === 'unsloth' ? { extraBody: { enable_tools: false } } : {}),
      ...(record.kind === 'llamacpp' ? { answerRoom: true } : {}),
      ...(cutsPrompt(record) ? { cutsPrompt: true } : {})
    }
  }

  /** What Mousse knows of a model: the server's facts, then the person's window and the tool check. */
  facts(providerId: string, modelId: string): LocalModelFacts | undefined {
    const record = this.get(providerId)
    const model = record?.models.find((entry) => entry.id === modelId)
    if (!record || !model) return undefined
    const window = record.windows?.[modelId]
    const check = record.toolChecks?.[modelId]
    return { ...model.facts, ...(window ? { windowOverride: window } : {}), ...(check ? { tools: check } : {}), ...(record.hosted ? { hosted: true as const } : {}), ...(this.savedKey(record.id) !== undefined ? { keyed: true as const } : {}) }
  }

  /** What a model does with voice: as the server's list says, else by a well-known name, else anything it is asked. */
  voiceAbility(providerId: string, modelId: string): VoiceAbility {
    const record = this.get(providerId)
    // Ollama's and LM Studio's lists give only the models that chat.
    if (record?.kind === 'ollama' || record?.kind === 'lmstudio') return {}
    const model = record?.models.find((entry) => entry.id === modelId)
    const named = voiceAbilityByName(modelId)
    const can = model?.voice ?? named
    if (can?.speak && !model?.voice?.speak?.voices.length) {
      const voices = record?.voices?.length ? record.voices : (named?.speak?.voices.map((voice) => voice.id) ?? [])
      return { ...can, ...speaks(voices, { maxChars: can.speak.maxChars, format: can.speak.format }) }
    }
    if (can) return can
    const facts = this.facts(providerId, modelId)
    return facts?.tools === 'reported' || facts?.tools === 'passed' || facts?.reasoning ? {} : UNSAID_VOICE_ABILITY
  }

  /** Where the connection's voice endpoints are, with its key when it has one. */
  voiceAddress(providerId: string): { baseUrl: string; headers: Record<string, string> } | undefined {
    const record = this.get(providerId)
    if (!record) return undefined
    const key = this.savedKey(providerId)
    return { baseUrl: localApiBase(record), headers: key ? { Authorization: `Bearer ${key}` } : {} }
  }

  private async readVoices(root: string, models: readonly LocalModelRead[], options: ReadOptions): Promise<{ voices?: VoiceName[] }> {
    const voices = needsVoices(models) ? await readServerVoices(root, { ...options, timeoutMs: Math.min(options.timeoutMs, VOICES_TIMEOUT_MS) }) : undefined
    return voices ? { voices } : {}
  }

  views(providerId: string): LocalModelView[] {
    const record = this.get(providerId)
    return (record?.models ?? []).map((model) => ({ id: model.id, label: model.label, ...this.facts(providerId, model.id)! }))
  }

  /** The servers answering on this computer now, and installed apps that are not (Add provider → Local models). */
  async detect(options: DetectOptions = {}): Promise<LocalServerRow[]> {
    this.load()
    const connected = (root: string): string | undefined => [...this.records.values()].find((record) => new URL(record.root).origin === new URL(root).origin)?.id
    return detectLocalServers({ ...options, ...(this.fetchImpl && !options.fetchImpl ? { fetchImpl: this.fetchImpl } : {}), connected })
  }

  /** Connects the server at `input.address`: recognises it, reads its models, saves it and registers its provider. */
  async connect(input: LocalConnectInput, signal?: AbortSignal): Promise<LocalConnectResult> {
    this.load()
    const hosted = input.hosted === true
    const address = normalizeLocalAddress(input.address, hosted)
    if (!address) {
      const example = hosted ? 'https://api.example.com/v1' : '127.0.0.1:11434'
      return { ok: false, problem: 'invalid_address', message: `Enter an http or https address, such as ${example}.` }
    }
    // The same API is the same entry, however it was added: a server's `/v1` is a hosted API's base URL.
    const base = localApiBase({ root: address.root, hosted })
    const existing = [...this.records.values()].find((record) => localApiBase(record) === base)
    // Once a hosted API, always one: added again from Local models, it is still read as one.
    const asHosted = hosted || existing?.hosted === true
    const root = asHosted ? base : address.root
    if (!address.secure && !isLoopbackHost(address.host) && !input.allowCleartext && !existing?.cleartext)
      return { ok: false, problem: 'cleartext_consent', message: `Messages to ${address.host} travel unencrypted over your network.` }
    const apiKey = input.apiKey?.trim() || undefined
    const read = { timeoutMs: CONNECT_TIMEOUT_MS, ...(signal ? { signal } : {}), ...(apiKey ? { apiKey } : {}), ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}) }
    // A hosted API is asked for its OpenAI model list only: none of the local servers' own endpoints.
    const identified: IdentifyOutcome | undefined = asHosted ? { ok: true, kind: 'openai' } : await identifyServer(root, read).catch(() => undefined)
    if (!identified) return { ok: false, problem: 'unreachable', message: `Nothing answers at ${root}. Start the server, then try again.` }
    if (!identified.ok) {
      return identified.problem === 'needs_key'
        ? { ok: false, problem: 'needs_key', message: 'This server needs its API key.', ...(identified.kind ? { kind: identified.kind } : {}) }
        : { ok: false, problem: 'not_a_model_server', message: `${root} is not a model server Mousse can use.` }
    }
    const listed = await readServer(root, identified.kind, asHosted ? { ...read, listPath: '/models' } : read).catch(() => undefined)
    if (!listed) {
      const message = asHosted ? `Nothing answers at ${root}. Check the address.` : `${root} stopped answering. Try again.`
      return { ok: false, problem: 'unreachable', message, kind: identified.kind }
    }
    if (!listed.ok) {
      if (listed.problem === 'needs_key') return { ok: false, problem: 'needs_key', message: asHosted ? 'This API needs its key.' : 'This server needs its API key.', kind: identified.kind }
      const message = asHosted ? `${root}/models is not a model list. Check the base URL; most end in /v1.` : `${root} lists no models Mousse can use.`
      return { ok: false, problem: 'not_a_model_server', message, kind: identified.kind }
    }
    const voices = await this.readVoices(root, listed.models, asHosted ? { ...read, listPath: '/models' } : read)
    // Read again after the awaits: a connect to the same address that finished meanwhile is this one's record. The id is
    // taken and the record saved with no await in between, so two connects at once never share an id.
    const current = [...this.records.values()].find((record) => localApiBase(record) === base)
    // A server's address added again as a hosted API becomes one, named after its host.
    const isHosted = asHosted || current?.hosted === true
    const id = current?.id ?? this.freeId(isHosted ? 'endpoint' : identified.kind === 'openai' ? 'server' : identified.kind)
    const label = current && (current.hosted || !hosted) ? current.label : this.freeLabel(isHosted ? hostLabel(address.host) : LOCAL_RUNTIME_LABELS[identified.kind])
    const record: LocalConnectionRecord = {
      ...(current ?? {}),
      id,
      kind: identified.kind,
      label,
      root: isHosted ? base : address.root,
      keyed: Boolean(apiKey) || (current?.keyed ?? false),
      ...(input.allowCleartext || current?.cleartext ? { cleartext: true as const } : {}),
      ...(isHosted ? { hosted: true as const } : {}),
      models: keepReasoning(listed.models, current?.models ?? []),
      ...voices,
      refreshedAt: Date.now()
    }
    this.records.set(id, record)
    this.save()
    if (apiKey) await this.credentials.modify(id, async () => ({ type: 'api_key', key: apiKey }))
    this.register(id)
    return { ok: true, providerId: id, label, kind: identified.kind, count: listed.models.length }
  }

  /**
   * Reads the connection's models again (Providers page or picker opened, a turn dispatched), and with `voices` also
   * the voices it offers, which a turn does not wait for. False when it did not answer.
   */
  async refresh(providerId: string, options: { signal?: AbortSignal; timeoutMs?: number; voices?: boolean } = {}): Promise<boolean> {
    const record = this.get(providerId)
    if (!record) return false
    const apiKey = this.savedKey(providerId)
    const read: ReadOptions = {
      timeoutMs: options.timeoutMs ?? REFRESH_TIMEOUT_MS,
      ...(record.hosted ? { listPath: '/models' } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {})
    }
    const listed = await readServer(record.root, record.kind, read).catch(() => undefined)
    // A read stopped part-way left some models' facts unread: the saved ones stay.
    if (!listed?.ok || options.signal?.aborted) return false
    const current = this.records.get(providerId)
    if (!current) return false
    this.records.set(providerId, { ...current, models: keepReasoning(listed.models, current.models), refreshedAt: Date.now() })
    this.save()
    this.register(providerId)
    // Asked once the models are saved: a server that never answers this keeps nothing else from being known.
    const { voices } = options.voices ? await this.readVoices(record.root, listed.models, read) : {}
    const latest = this.records.get(providerId)
    if (voices && latest) {
      this.records.set(providerId, { ...latest, voices })
      this.save()
    }
    return true
  }

  /** Removes the connection, its key and its provider. */
  async remove(providerId: string): Promise<void> {
    if (!this.get(providerId)) return
    this.records.delete(providerId)
    this.retired.add(providerId)
    this.save()
    this.models.deleteProvider(providerId)
    await this.credentials.delete(providerId).catch(() => undefined)
  }

  /** The person's window for a model; null clears it. */
  setWindow(providerId: string, modelId: string, window: number | null): boolean {
    const record = this.get(providerId)
    if (!record || !record.models.some((model) => model.id === modelId)) return false
    const windows = { ...(record.windows ?? {}) }
    if (window === null) delete windows[modelId]
    else windows[modelId] = Math.max(1024, Math.min(Math.round(window), 10_000_000))
    this.records.set(providerId, { ...record, windows })
    this.save()
    this.register(providerId)
    return true
  }

  /** Whether the model is in memory now; undefined when the server cannot say or does not answer. */
  async resident(providerId: string, modelId: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<boolean | undefined> {
    const record = this.get(providerId)
    if (!record) return undefined
    // A hosted API has nothing to load: every model it lists is ready, and nothing is asked.
    if (record.hosted) return true
    const apiKey = this.savedKey(providerId)
    return readResidency(record.root, record.kind, modelId, {
      timeoutMs: options.timeoutMs ?? 600,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {})
    }).catch(() => undefined)
  }

  /**
   * The round-trip tool check on a model already in memory (it never loads one): a synthetic function the model must
   * call with the right argument, then a reply that reads its result. Nothing runs; the function does nothing.
   */
  async checkTools(providerId: string, modelId: string, signal?: AbortSignal): Promise<LocalCheckToolsResult> {
    const record = this.get(providerId)
    const model = this.models.getModel(providerId, modelId)
    if (!record || !model) return { ok: false, problem: 'unknown_model', message: 'This model is no longer listed. Refresh, then try again.' }
    const resident = await this.resident(providerId, modelId, signal ? { signal } : {})
    // Short: the row shows it on one line, beside the model's chips.
    if (resident === false) return { ok: false, problem: 'cold', message: `Load it in ${record.label} first` }
    // A server that cannot say may load the model to answer, and the check never loads one.
    if (resident !== true) return { ok: false, problem: 'cold', message: `${record.label} does not say if it is loaded` }
    const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(TOOL_CHECK_TIMEOUT_MS)]) : AbortSignal.timeout(TOOL_CHECK_TIMEOUT_MS)
    let outcome: 'passed' | 'failed' | 'cut_off'
    try {
      outcome = await this.roundTrip(model, bounded)
    } catch {
      if (signal?.aborted) return { ok: false, problem: 'unreachable', message: 'The check was stopped.' }
      return { ok: false, problem: 'unreachable', message: `${record.label} did not answer the check.` }
    }
    // A reply that ran out of room says nothing about tools (a model that thinks first can), so it is not recorded.
    if (outcome === 'cut_off') return { ok: false, problem: 'cut_off', message: 'Its reply was cut short, so nothing was recorded' }
    const current = this.records.get(providerId)
    if (current) {
      this.records.set(providerId, { ...current, toolChecks: { ...(current.toolChecks ?? {}), [modelId]: outcome } })
      this.save()
    }
    return { ok: true, tools: outcome }
  }

  private async roundTrip(model: Model<Api>, signal: AbortSignal): Promise<'passed' | 'failed' | 'cut_off'> {
    const word = `ok${Math.floor(Math.random() * 9000 + 1000)}`
    const context: Context = {
      systemPrompt: 'You are checking that function calls work. Follow the instruction exactly.',
      messages: [{ role: 'user', content: `Call ${CHECK_TOOL.name} with word "${word}". Do not answer in text.`, timestamp: Date.now() }],
      tools: [CHECK_TOOL as never]
    }
    // No window: pi-ai keeps 4,096 tokens free below a model's window, which leaves a small one almost none to answer
    // in. The check is small and fits any real window, so it asks its own budget.
    const probe: Model<Api> = { ...model, contextWindow: 0 }
    const first = await this.models.streamSimple(probe, context, { signal, maxTokens: CHECK_REPLY_TOKENS }).result()
    const call = first.content.find((block) => block.type === 'toolCall')
    if (first.stopReason === 'error' || first.stopReason === 'aborted') throw new Error(first.errorMessage ?? 'request failed')
    const called = call?.type === 'toolCall' && call.name === CHECK_TOOL.name && (call.arguments as { word?: unknown })?.word === word
    if (!called && first.stopReason === 'length') return 'cut_off'
    if (!call || call.type !== 'toolCall' || !called) return 'failed'
    context.messages.push(first, {
      role: 'toolResult',
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: 'text', text: `Recorded. Now reply with the single word: ${word}` }],
      isError: false,
      timestamp: Date.now()
    })
    const second = await this.models.streamSimple(probe, context, { signal, maxTokens: CHECK_REPLY_TOKENS }).result()
    if (second.stopReason === 'error' || second.stopReason === 'aborted') throw new Error(second.errorMessage ?? 'request failed')
    const reply = second.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
    if (reply.includes(word)) return 'passed'
    return second.stopReason === 'length' ? 'cut_off' : 'failed'
  }

  /** The pi-ai definition of one listed model, as Pi's own llama.cpp provider sets it. */
  modelDefinition(record: LocalConnectionRecord, model: LocalModelRead): Model<'openai-completions'> {
    const facts = this.facts(record.id, model.id) ?? model.facts
    const window = localEffectiveWindow(facts) ?? 0
    return {
      id: model.id,
      name: model.label,
      api: 'openai-completions',
      provider: record.id,
      baseUrl: localApiBase(record),
      reasoning: Boolean(facts.reasoning),
      ...(facts.reasoning ? thinkingFields(facts.reasoning) : {}),
      input: facts.images ? ['text', 'image'] : ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: window,
      maxTokens: replyRoom(facts, window, cutsPrompt(record)),
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsReasoningEffort: false,
        supportsUsageInStreaming: true,
        supportsStrictMode: false,
        maxTokensField: 'max_tokens'
      }
    }
  }

  /** The pi-ai provider of a record: its models, its key (or the placeholder), and the pinned transport. */
  provider(record: LocalConnectionRecord): Provider {
    const id = record.id
    // The pin is read at each request: a key saved later in the entry's editor is sent from then on.
    const pinned = pinnedStreams(openAICompletionsApi(), () => this.pinOf(this.records.get(id) ?? record), { single: true, ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}) })
    return createProvider({
      id,
      name: record.label,
      baseUrl: localApiBase(record),
      auth: { apiKey: { name: `${record.label} key`, resolve: async () => ({ auth: { apiKey: this.apiKey(id) ?? LOCAL_PLACEHOLDER_KEY }, source: 'Mousse' }) } },
      models: record.models.map((model) => this.modelDefinition(record, model)),
      api: { 'openai-completions': pinned }
    })
  }

  private register(providerId: string): void {
    const record = this.records.get(providerId)
    if (record) this.models.setProvider(this.provider(record))
  }

  private freeId(slug: string): string {
    const base = `local-${slug}`
    const taken = (id: string) => this.records.has(id) || this.retired.has(id)
    if (!taken(base)) return base
    for (let n = 2; ; n += 1) if (!taken(`${base}-${n}`)) return `${base}-${n}`
  }

  private freeLabel(base: string): string {
    const taken = new Set([...this.records.values()].map((record) => record.label.toLowerCase()))
    if (!taken.has(base.toLowerCase())) return base
    for (let n = 2; ; n += 1) if (!taken.has(`${base} ${n}`.toLowerCase())) return `${base} ${n}`
  }
}
