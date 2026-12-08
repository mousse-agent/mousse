import { request as httpRequest } from 'node:http'
import type { Api, ImageContent, Model, Provider, ProviderStreams, TextContent } from '@earendil-works/pi-ai'
import {
  anthropicMessagesApi,
  azureOpenAIResponsesApi,
  bedrockConverseStreamApi,
  createProvider,
  getApiProviders,
  googleGenerativeAIApi,
  googleVertexApi,
  mistralConversationsApi,
  openAICodexResponsesApi,
  openAICompletionsApi,
  openAIResponsesApi,
  piMessagesApi,
  registerApiProvider,
  registerBuiltInApiProviders
} from '@earendil-works/pi-ai/compat'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import { builtinDefinition, builtinOptionsOf, isSlimBuiltin } from './slimBuiltins'
import { createBashToolDefinition, createLocalBashOperations, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent'
import { guardProvider, guardStreams, isGuarded, type GuardObserver, type RequestGate } from './guard'
import { BUDGET_EXHAUSTED, GATE_REFUSALS, GATE_UNAVAILABLE, REQUEST_REFUSED } from './messages'
import { refusalText } from '../../../run/mcp/appTools/refusal'
import { brokerOAuth, type PiCredentialPost } from './oauth'
import { inputBound, sizedMaxTokens, wirePlan, type PiReasoning, type ThinkingBudgets } from '../reservation'
import { botBashOperations, botBashSpawn, containedBashOperations } from './shell'
import { toolOutputClearingEdits } from './toolOutputClearing'
import { mousseCompaction } from './compaction'
import { rehydrationSection } from './rehydrate'
import { pinnedFetch } from '../../../providers/local/http'

/** The input key the app-tool registry reads a `per_call` runtime's turn token from (`registry.ts`). */
const TURN_TOKEN_KEY = '_mousse_turn'
import {
  PI_BRIDGE_ENV,
  type PiBridgeAddress,
  type PiCatalogResponse,
  type PiChargeRequest,
  type PiChargeResponse,
  type PiFatalRequest,
  type PiGateRequest,
  type PiGateResponse,
  type PiQuiesceResponse,
  type PiReadyRequest,
  type PiRequestRequest,
  type PiRequestResponse,
  type PiSandboxRequest,
  type PiSettleRequest,
  type PiSpendRequest,
  type PiTurnResponse,
  type PiTurnTool
} from './protocol'

/**
 * Mousse's extension for Pi's agent: the only extension a Mousse-started Pi loads (`-e`; since Pi
 * 0.99 `--no-extensions` also drops Pi's built-in ones). It is bundled on its own into
 * `out/pi-runtime/mousse-extension.js` and imports only Node built-ins and the modules Pi provides
 * to extensions, which are the instances Pi itself runs (`PI_EXTENSION_FILE` says why it is no `.mjs`).
 *
 * - **Providers (PR 2 §4).** The factory registers every pi-ai built-in provider and the instance's
 *   provider (with Mousse's catalogue and key) in the native form, each with its stream functions
 *   guarded (`guard.ts`), and wraps the global api registry too. At every `session_start` it
 *   guards whatever else is registered (none today), then reports the guarded set to
 *   `/pi/ready`. A registration that fails after bind is reported to `/pi/fatal` and rethrown.
 * - **Turns.** `before_agent_start` fetches the turn from `/pi/turn`: Mousse's tools (registered
 *   per turn, delegation tools sequential), the active built-ins, the session instructions.
 * - **Gate.** Every `tool_call` is allowed only by `/pi/gate` for the turn's attempt token; an
 *   unreachable gate blocks.
 * - **Requests (PR 4 §5a).** Every model request the guard admits, compactions, summaries and Pi's
 *   own retries included, is charged first through `/pi/request`; a refusal or an unreachable
 *   endpoint ends it with a fixed text Pi does not retry, before any network I/O. The charge
 *   carries the request's input bound and final wire cap (`reservation.ts`); when the live turn
 *   has token or USD limits (PR 4 §5b) Mousse answers with a grant that sizes it (`guard.ts`), and
 *   `/pi/settle` ends it.
 */

/**
 * A command that does nothing: `get_commands` lists it with this file as its source, which is how
 * the runtime check and tests see that Pi loaded the extension (a failed load is only a startup
 * warning, and Pi answers without it).
 */
export const MOUSSE_EXTENSION_MARKER = 'mousse-extension'

/** Set by test builds only (esbuild `define`); production builds drop the code it guards. */
declare const __MOUSSE_PI_TEST__: boolean | undefined

/**
 * The stock implementations of every API pi-ai ships, for a Mousse custom provider. Keys are API
 * ids, not providers (`azure-openai-responses` is the API of the `azure` provider's Responses models).
 */
function stockApis(): Record<string, ProviderStreams> {
  return {
    'anthropic-messages': anthropicMessagesApi(),
    'azure-openai-responses': azureOpenAIResponsesApi(),
    'bedrock-converse-stream': bedrockConverseStreamApi(),
    'google-generative-ai': googleGenerativeAIApi(),
    'google-vertex': googleVertexApi(),
    'mistral-conversations': mistralConversationsApi(),
    'openai-codex-responses': openAICodexResponsesApi(),
    'openai-completions': openAICompletionsApi(),
    'openai-responses': openAIResponsesApi(),
    'pi-messages': piMessagesApi()
  }
}

/** Reads the bridge address and removes it from the environment, so nothing Pi starts inherits it. */
function takeBridge(): PiBridgeAddress {
  const raw = process.env[PI_BRIDGE_ENV]
  delete process.env[PI_BRIDGE_ENV]
  if (!raw) throw new Error(`${PI_BRIDGE_ENV} is not set; Mousse's extension runs only under Mousse`)
  const parsed = JSON.parse(raw) as Partial<PiBridgeAddress>
  if (typeof parsed.url !== 'string' || typeof parsed.token !== 'string') throw new Error(`${PI_BRIDGE_ENV} is malformed`)
  return { url: parsed.url, token: parsed.token }
}

/**
 * POSTs JSON to a local address with `node:http`, never `fetch`: Pi installs a global dispatcher
 * that follows the user's proxy settings, and the bridge is on loopback.
 */
function postJson<T>(url: string, token: string, body: unknown, signal?: AbortSignal, headers: Record<string, string> = {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const payload = JSON.stringify(body ?? {})
    const req = httpRequest(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), authorization: `Bearer ${token}`, ...headers },
      ...(signal ? { signal } : {})
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        if (!res.statusCode || res.statusCode >= 300) return reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 200)}`))
        try {
          resolve((text ? JSON.parse(text) : {}) as T)
        } catch (error) {
          reject(error)
        }
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(payload)
  })
}

/**
 * The stock APIs with every request of a local server held to its pin (`PiCatalogProvider.pin`): its origin only, no
 * redirect, no `Authorization` when keyless. The same `pinnedFetch` serves Mousse's own one-shots.
 */
function pinnedApis(pin: NonNullable<PiCatalogResponse['provider']['pin']>): Record<string, ProviderStreams> {
  const fetch = pinnedFetch(pin)
  const pinned = (streams: ProviderStreams): ProviderStreams => ({
    stream: ((model, context, options) => streams.stream(model, context, { ...(options ?? {}), fetch } as never)) as ProviderStreams['stream'],
    streamSimple: ((model, context, options) => streams.streamSimple(model, context, { ...(options ?? {}), fetch } as never)) as ProviderStreams['streamSimple']
  })
  return { 'openai-completions': pinned(openAICompletionsApi()) }
}

/** The instance's provider: the stock one with Mousse's catalogue and key, or a custom one on the stock APIs. */
function instanceProvider(catalog: PiCatalogResponse, builtins: Map<string, Provider>): Provider {
  const spec = catalog.provider
  const models = spec.models.map((model) => ({ ...model, provider: spec.id }))
  const stock = spec.builtin ? builtins.get(spec.id) : undefined
  const key = catalog.apiKey
  if (spec.pin) {
    // A local server: only the pinned transport, so no request of it can go anywhere else.
    return createProvider({
      id: spec.id,
      ...(spec.name ? { name: spec.name } : {}),
      ...(spec.baseUrl ? { baseUrl: spec.baseUrl } : {}),
      auth: { apiKey: { name: `${spec.name ?? spec.id} key`, resolve: async () => ({ auth: { apiKey: key ?? '' }, source: 'Mousse' }) } },
      models,
      api: pinnedApis(spec.pin)
    })
  }
  if (!stock) {
    return createProvider({
      id: spec.id,
      ...(spec.name ? { name: spec.name } : {}),
      ...(spec.baseUrl ? { baseUrl: spec.baseUrl } : {}),
      ...(spec.headers ? { headers: spec.headers } : {}),
      auth: { apiKey: { name: `${spec.name ?? spec.id} API key`, resolve: async () => ({ auth: { apiKey: key ?? '' }, source: 'Mousse' }) } },
      models,
      api: stockApis()
    })
  }
  const stockModels = stock.getModels()
  const merged = [...models, ...stockModels.filter((model) => !models.some((entry) => entry.id === model.id))]
  const auth = key && stock.auth.apiKey
    ? { ...stock.auth, apiKey: Object.assign(Object.create(Object.getPrototypeOf(stock.auth.apiKey) as object) as NonNullable<Provider['auth']['apiKey']>, stock.auth.apiKey, {
        resolve: async (input: Parameters<NonNullable<Provider['auth']['apiKey']>['resolve']>[0]) => {
          // The stock resolver sees Mousse's key as the stored credential, so providers that build
          // their address from ids beside it (Cloudflare's account) find them in the environment.
          const resolved = await stock.auth.apiKey!.resolve({ ...input, credential: { type: 'api_key', key } } as typeof input).catch(() => undefined)
          return { ...(resolved ?? {}), auth: { ...(resolved?.auth ?? {}), apiKey: key }, source: 'Mousse' }
        },
        check: async () => ({ type: 'api_key' as const, source: 'Mousse' })
      }) }
    : stock.auth
  return Object.assign(Object.create(Object.getPrototypeOf(stock) as object) as Provider, stock, {
    auth,
    getModels: () => merged as readonly Model<Api>[],
    // The catalogue is Mousse's: Pi runs offline and never refreshes it.
    refreshModels: undefined
  })
}

/** A tool result for Pi from an MCP `tools/call` result. */
function toolContent(result: { content?: Array<Record<string, unknown>> }): (TextContent | ImageContent)[] {
  const content: (TextContent | ImageContent)[] = []
  for (const block of result.content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') content.push({ type: 'text', text: block.text })
    else if (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string')
      content.push({ type: 'image', data: block.data, mimeType: block.mimeType })
  }
  return content.length ? content : [{ type: 'text', text: '(empty tool result)' }]
}

/** Whether a tool's schema declares `clientRequestId` itself (one of the user's own MCP tools may). */
function declaresRetryKey(parameters: unknown): boolean {
  const properties = (parameters as { properties?: unknown } | undefined)?.properties
  return Boolean(properties) && typeof properties === 'object' && Object.hasOwn(properties as object, 'clientRequestId')
}

/** The name of the catalogue's call tool (`threadCatalogue.ts`): on a catalogue turn it hides the catalogued declarations. */
const USE_TOOL = 'use_tool'

/**
 * A `use_tool` call's arguments as the registry reads them: without `clientRequestId`, and with `arguments` sent as a
 * JSON string of an object parsed. A string that is not JSON stays as it is, for the registry to refuse with the schema.
 */
function useToolArguments(args: unknown): never {
  const prepared = withoutRetryKey(args) as unknown
  if (!prepared || typeof prepared !== 'object' || Array.isArray(prepared)) return prepared as never
  const given = (prepared as Record<string, unknown>).arguments
  if (typeof given !== 'string') return prepared as never
  try {
    const parsed = JSON.parse(given) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ...(prepared as Record<string, unknown>), arguments: parsed } as never
  } catch {
    // The registry refuses it with the tool's schema.
  }
  return prepared as never
}

/** A tool result's text, for the refusal Pi gave a call before the gate. */
function resultText(result: unknown): string {
  const content = (result as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content ?? []
  return content.map((block) => (block.type === 'text' && typeof block.text === 'string' ? block.text : '')).join('\n')
}

/** A call's arguments without `clientRequestId`, which the extension sets to Pi's call id anyway. */
function withoutRetryKey(args: unknown): never {
  if (!args || typeof args !== 'object' || Array.isArray(args) || !Object.hasOwn(args, 'clientRequestId')) return args as never
  const { clientRequestId: _replaced, ...rest } = args as Record<string, unknown>
  return rest as never
}

export default async function mousseExtension(pi: ExtensionAPI): Promise<void> {
  const bridge = takeBridge()
  const call = <T>(name: string, body: unknown, signal?: AbortSignal): Promise<T> => postJson<T>(`${bridge.url}/pi/${name}`, bridge.token, body, signal)

  // Test builds record each request the guard let through, beside the recorder's own count, and can
  // force a provider registration to fail (`factory`, or `revision` on a new catalogue revision).
  let observer: GuardObserver | undefined
  let failRegistration: string | undefined
  if (typeof __MOUSSE_PI_TEST__ !== 'undefined' && __MOUSSE_PI_TEST__) {
    const { appendFileSync } = await import('node:fs')
    const log = process.env.MOUSSE_PI_TEST_GUARD_LOG
    failRegistration = process.env.MOUSSE_PI_TEST_FAIL_REGISTRATION
    delete process.env.MOUSSE_PI_TEST_GUARD_LOG
    delete process.env.MOUSSE_PI_TEST_FAIL_REGISTRATION
    if (log) observer = { admitted: (model) => appendFileSync(log, `${JSON.stringify({ provider: model.provider, id: model.id, api: model.api })}\n`) }
    // The final hook parameters of each reserved request, as `onPayload` saw them after Mousse's check.
    const payloads = process.env.MOUSSE_PI_TEST_PAYLOAD_LOG
    delete process.env.MOUSSE_PI_TEST_PAYLOAD_LOG
    if (payloads) observer = { ...observer, payload: (model, params, grant) => appendFileSync(payloads, `${JSON.stringify({ api: model.api, id: model.id, cap: grant.cap, thinkingBudget: grant.thinkingBudget, params })}\n`) }
    // A `before_provider_request` that raises the output cap, as a careless extension could.
    // Or that sets fields of its own (`MOUSSE_PI_TEST_PAYLOAD_PATCH`, JSON), such as `n`.
    const raise = process.env.MOUSSE_PI_TEST_RAISE_CAP
    const patch = process.env.MOUSSE_PI_TEST_PAYLOAD_PATCH
    delete process.env.MOUSSE_PI_TEST_RAISE_CAP
    delete process.env.MOUSSE_PI_TEST_PAYLOAD_PATCH
    if (raise || patch) {
      pi.on('before_provider_request', (event) => {
        const payload = { ...(event.payload as Record<string, unknown>), ...(patch ? (JSON.parse(patch) as Record<string, unknown>) : {}) }
        if (raise) for (const key of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) if (typeof payload[key] === 'number') payload[key] = (payload[key] as number) + 1_000
        return payload
      })
    }
  }

  // The turn fetched last (`before_agent_start`); its token goes with each request charge.
  let turn: PiTurnResponse | undefined

  // Linux and macOS record each command's process group. Bot commands on every platform
  // get only the platform allowlist, even when the model process needs cloud credentials, and
  // run as the turn's command sandbox says: open, in Mousse's sandbox, or not at all.
  const botCommands = Boolean(process.env.MOUSSE_BOT_ACTIVATION)
  if (process.platform !== 'win32' || botCommands) {
    const contained = (wrap?: Parameters<typeof containedBashOperations>[0]['wrap']) => containedBashOperations({ report: (pgid, signal) => call('group', { pgid }, signal), ended: (pgid) => call('group', { pgid, ended: true }), ...(wrap ? { wrap } : {}) })
    const own = process.platform !== 'win32' ? contained() : undefined
    const operations = botCommands
      ? botBashOperations({
          sandbox: () => turn?.commandSandbox,
          open: own ?? createLocalBashOperations(),
          held: (wrap) => contained(wrap),
          failed: (failed) => call('sandbox', { failed } satisfies PiSandboxRequest)
        })
      : own
    pi.registerTool(createBashToolDefinition(process.cwd(), {
      ...(operations ? { operations } : {}),
      ...(botCommands ? { spawnHook: botBashSpawn } : {})
    }) as never)
  }

  pi.registerCommand(MOUSSE_EXTENSION_MARKER, { description: "Mousse's extension is loaded (does nothing)", handler: async () => {} })
  // Mousse charges every request to the live turn before it goes, or refuses it. The text thrown
  // is always one of the fixed ones, never the transport's (Pi would retry "fetch failed").
  // Mousse decides from the live turn whether a request is reserved: Pi compacts before a prompt,
  // ahead of `before_agent_start`, so the extension cannot know the turn's limits. A request goes
  // with what it would spend when the last answer asked for it (sizing serialises the whole
  // context, so unbudgeted turns skip it); otherwise Mousse answers `spendRequired`, charging
  // nothing, and the request asks again with it. Only `streamSimple` (every request Pi's agent,
  // compactions and summaries make) can be sized; anything else is refused under spend limits.
  let reserving = false
  const spendOf = (model: Model<Api>, context: unknown, options: Record<string, unknown>): { spend: PiSpendRequest; thinkingBudget: number } => {
    const typed = context as Parameters<typeof wirePlan>[1]
    const plan = wirePlan(model, typed, typeof options.maxTokens === 'number' ? options.maxTokens : undefined, options.reasoning as PiReasoning | undefined, options.thinkingBudgets as ThinkingBudgets | undefined)
    return { spend: { inputBound: inputBound(typed, model.api) ?? null, wireCap: plan.wireCap ?? null, thinkingBudget: plan.thinkingBudget, model: { provider: model.provider, id: model.id, api: model.api } }, thinkingBudget: plan.thinkingBudget }
  }
  const ask = async (body: PiRequestRequest): Promise<PiRequestResponse> => {
    try {
      return await call<PiRequestResponse>('request', body)
    } catch {
      throw new Error(GATE_UNAVAILABLE)
    }
  }
  const gate: RequestGate = {
    request: async (model, context, options, fn) => {
      let sized = fn === 'streamSimple' && reserving ? spendOf(model, context, options) : undefined
      let answer = await ask({ attemptToken: turn?.attemptToken ?? '', kind: 'request', ...(sized ? { spend: sized.spend } : {}) })
      if (answer?.ok === false && answer.spendRequired && !sized && fn === 'streamSimple') {
        sized = spendOf(model, context, options)
        answer = await ask({ attemptToken: turn?.attemptToken ?? '', kind: 'request', spend: sized.spend })
      }
      reserving = answer?.ok === true ? Boolean(answer.reservation) : answer?.ok === false && Boolean(answer.spendRequired) ? true : reserving
      const spend = sized?.spend
      const thinkingBudget = sized?.thinkingBudget ?? 0
      if (answer?.ok === true) {
        const reservation = answer.reservation
        if (!reservation) return undefined
        if (!spend || typeof reservation.cap !== 'number' || typeof reservation.id !== 'string') throw new Error(REQUEST_REFUSED)
        return { id: reservation.id, cap: reservation.cap, maxTokens: sizedMaxTokens(reservation.cap, { thinkingBudget }), thinkingBudget }
      }
      throw new Error(answer?.ok === false && answer.reason === BUDGET_EXHAUSTED ? BUDGET_EXHAUSTED : REQUEST_REFUSED)
    },
    settle: async (grant, outcome) => {
      const body: PiSettleRequest = { reservationId: grant.id, outcome }
      await call('settle', body).catch(() => undefined)
    }
  }

  // The global api registry, for any composition that falls through to it.
  registerBuiltInApiProviders()
  for (const entry of getApiProviders()) registerApiProvider(guardStreams({ api: entry.api, stream: entry.stream, streamSimple: entry.streamSimple }, undefined, observer, gate) as never)

  let catalog = await call<PiCatalogResponse>('catalog', {})
  // Mousse is the only OAuth refresher: every OAuth provider's `refresh` asks Mousse (`oauth.ts`).
  const credential: PiCredentialPost = (request, signal) => call('credential', request, signal)
  const builtins = new Map(builtinProviders().map((provider) => [provider.id, brokerOAuth(provider, credential)]))
  // Every built-in, guarded; the instance's provider with Mousse's catalogue and key. Queued now and
  // flushed before the session's options resolve, so `--model` finds Mousse's model.
  for (const provider of builtins.values()) if (provider.id !== catalog.provider.id) pi.registerProvider(guardProvider(provider, observer, gate))
  pi.registerProvider(guardProvider(instanceProvider(catalog, builtins), observer, gate))
  /** An invalid registration (an empty id), for the failure tests only. */
  const broken = (provider: Provider): Provider => Object.assign(Object.create(provider) as Provider, { id: '' })
  if (failRegistration === 'factory') pi.registerProvider(broken(guardProvider(instanceProvider(catalog, builtins), observer, gate)))
  const key = catalog.apiKey

  const fatal = async (body: PiFatalRequest): Promise<void> => {
    await call('fatal', body).catch(() => undefined)
  }
  /** A registration after bind: applied at once; a failure is fatal to the process. */
  const registerNow = async (provider: Provider): Promise<void> => {
    try {
      pi.registerProvider(provider)
    } catch (error) {
      await fatal({ reason: 'register_provider', message: error instanceof Error ? error.message : String(error) })
      throw error
    }
  }

  pi.on('session_start', async (event, ctx: ExtensionContext) => {
    // Whatever another extension registered is guarded too.
    const registry = ctx.modelRegistry
    const ids = new Set<string>([...builtins.keys(), ...registry.getRegisteredProviderIds(), ...registry.getAll().map((model) => model.provider)])
    for (const id of ids) {
      if (isGuarded(registry.getRegisteredNativeProvider(id))) continue
      const current = registry.getProvider(id)
      if (current) await registerNow(guardProvider(brokerOAuth(current, credential), observer, gate))
    }
    const guarded = [...ids].filter((id) => isGuarded(registry.getRegisteredNativeProvider(id)))
    const ready: PiReadyRequest = {
      guarded,
      aws: { maxAttempts: process.env.AWS_MAX_ATTEMPTS ?? null, retryMode: process.env.AWS_RETRY_MODE ?? null },
      reason: (event as { reason?: string }).reason ?? 'startup'
    }
    await call('ready', ready)
  })

  // A catalogue turn (docs/plans/local-tool-catalogue.md): the catalogued tools' names, whose declarations `use_tool`
  // leaves out of every request (`prepareLoadout`); the calls the gate saw; the calls whose gate answer says to quiesce
  // first; and the text a call Pi refused before the gate gets instead of Pi's (`/pi/charge`).
  let hidden: ReadonlySet<string> = new Set()
  const gated = new Set<string>()
  const quiescing = new Set<string>()
  const rewrites = new Map<string, string>()

  // The turn's tools, registered when new or changed.
  const registered = new Map<string, string>()
  const registerTool = (tool: PiTurnTool, catalogue: boolean): void => {
    // The catalogue's `use_tool` is registered apart from a bot's tool of the same name.
    const catalogueUse = catalogue && tool.name === USE_TOOL
    const signature = JSON.stringify([tool.description, tool.parameters, tool.class, catalogueUse])
    if (registered.get(tool.name) === signature) return
    registered.set(tool.name, signature)
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.parameters as never,
      // `clientRequestId` is Pi's call id on every call (below), so the model is not asked for one (`piModelSchema`); a
      // value it sends anyway is dropped before Pi checks the arguments, never refused. A tool that declares it keeps it.
      ...(catalogueUse ? { prepareArguments: useToolArguments } : declaresRetryKey(tool.parameters) ? {} : { prepareArguments: withoutRetryKey }),
      // A batch with a delegation runs one tool at a time, in order (the writer barrier's first layer). So does one with
      // the catalogue's `use_tool`, which may run a delegation: the gate says which once it judged the tool it names.
      ...(tool.class === 'delegation' || catalogueUse ? { executionMode: 'sequential' as const } : {}),
      // The catalogued tools stay registered and active, so a direct call of one runs; their declarations never reach a
      // request. No Mousse tool carries a prompt snippet or guideline, so Pi's system prompt never names them either.
      ...(catalogueUse ? { prepareLoadout: () => (hidden.size ? { hiddenDeclarations: [...hidden] } : undefined) } : {}),
      execute: async (toolCallId, params, signal) => {
        const current = turn
        // Refused here as the Mousse MCP server refuses: an error whose text is the refusal shape.
        if (!current?.mcp) throw new Error(refusalText('unavailable', `${tool.name} is not available in this turn`))
        const quiesce = quiescing.delete(toolCallId)
        if (tool.class === 'delegation' || quiesce) {
          const quiet = await call<PiQuiesceResponse>('quiesce', { attemptToken: current.attemptToken, toolCallId }, signal)
          if (!quiet.ok) throw new Error(refusalText('conflict', quiet.reason, { retry: 'later' }))
        }
        const response = await postJson<{ result?: { content?: Array<Record<string, unknown>>; isError?: boolean }; error?: { message?: string } }>(
          current.mcp.url,
          current.mcp.token,
          { jsonrpc: '2.0', id: toolCallId, method: 'tools/call', params: { name: tool.name, arguments: { ...(params as Record<string, unknown>), clientRequestId: toolCallId, [TURN_TOKEN_KEY]: current.attemptToken } } },
          signal,
          { accept: 'application/json, text/event-stream' }
        )
        if (response.error) throw new Error(response.error.message ?? `${tool.name} failed`)
        const content = toolContent(response.result ?? {})
        if (response.result?.isError) throw new Error(content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'))
        return { content, details: undefined }
      }
    })
  }

  // Pi's file tools on a compact bot turn: registered again slim, run by Pi's own definitions (`slimBuiltins.ts`). Pi's
  // own declarations stay until a compact turn first needs one; a later turn that is not compact registers Pi's again.
  const slimmed = new Map<string, boolean>()
  const registerBuiltins = (slim: boolean, active: readonly string[]): void => {
    for (const name of slim ? active : [...slimmed.keys()]) {
      if (!isSlimBuiltin(name) || (slimmed.get(name) ?? false) === slim) continue
      slimmed.set(name, slim)
      // Built as Pi builds its own (`images.autoResize` for `read`), so a full turn after a compact one runs the same.
      pi.registerTool(builtinDefinition(name, process.cwd(), slim, builtinOptionsOf(pi.getSettings())) as never)
    }
  }

  pi.on('before_agent_start', async (event) => {
    turn = await call<PiTurnResponse>('turn', {})
    if (turn.catalogRevision !== catalog.catalogRevision) {
      // A new catalogue: the instance's provider is registered again in full, never one model.
      const next = await call<PiCatalogResponse>('catalog', {})
      catalog = { ...next, apiKey: next.apiKey ?? key }
      const provider = guardProvider(instanceProvider(catalog, builtins), observer, gate)
      await registerNow(failRegistration === 'revision' ? broken(provider) : provider)
    }
    const active = [...turn.activeBuiltins, ...turn.tools.map((tool) => tool.name)]
    const catalogue = turn.catalogue === true
    // Read by `use_tool`'s `prepareLoadout` when the active tools are set below.
    hidden = new Set(catalogue ? turn.tools.filter((tool) => tool.hidden).map((tool) => tool.name) : [])
    for (const tool of turn.tools) registerTool(tool, catalogue)
    registerBuiltins(turn.slimBuiltins === true, turn.activeBuiltins)
    pi.setActiveTools(active)
    // An agent definition's turn runs on its own system prompt, never on Pi's.
    if (turn.systemPrompt !== undefined) return { systemPrompt: turn.systemPrompt }
    if (!turn.sessionInstructions) return undefined
    // Pi's prompt with Mousse's text as its addendum, rendered with the tools just activated (the event's options still
    // hold the four built-ins a new process starts with, so turn 1 would differ from turn 2) and with `<cwd>` last, so
    // threads in other folders share all of it but that line. Sent as the prompt itself, which Pi always puts first,
    // whatever the session already holds; Pi's own options are left as they were.
    const options = event.systemPromptOptions
    const { selectedTools, appendSystemPrompt, hiddenTools } = options
    options.selectedTools = active
    // A catalogue turn's prompt is rendered with its hidden tools from the first turn on, as Pi renders later ones.
    if (catalogue) options.hiddenTools = [...hidden]
    options.appendSystemPrompt = [appendSystemPrompt, turn.sessionInstructions].filter(Boolean).join('\n\n')
    const systemPrompt = event.systemPrompt
    Object.assign(options, { selectedTools, appendSystemPrompt })
    if (catalogue) options.hiddenTools = hiddenTools
    return { systemPrompt }
  })

  // Default deny: only what the gate allows for this attempt runs.
  pi.on('tool_call', async (event) => {
    const current = turn
    if (!current) return { block: true, reason: GATE_REFUSALS.denied }
    const body: PiGateRequest = { attemptToken: current.attemptToken, toolCallId: event.toolCallId, toolName: event.toolName, input: event.input as Record<string, unknown> }
    if (current.catalogue) gated.add(event.toolCallId)
    try {
      const decision = await call<PiGateResponse>('gate', body)
      if (decision.allow !== true) return { block: true, reason: decision.reason || GATE_REFUSALS.denied }
      if (decision.quiesce) quiescing.add(event.toolCallId)
      // The arguments the gate checked are the ones the tool runs with.
      if (decision.input) Object.assign(event.input as Record<string, unknown>, decision.input)
      return undefined
    } catch {
      return { block: true, reason: GATE_REFUSALS.unreachable }
    }
  })

  // A catalogue turn: a call Pi refused before the gate saw it is charged once, here, before Pi prepares the next call of
  // its batch (Pi awaits this listener); the catalogue may answer it in place of Pi's text, on the result's message end.
  pi.on('tool_execution_end', async (event) => {
    const current = turn
    const seen = gated.delete(event.toolCallId)
    if (!current?.catalogue || seen || event.parentToolCallId) return
    const request: PiChargeRequest = { attemptToken: current.attemptToken, toolCallId: event.toolCallId, toolName: event.toolName, error: resultText(event.result) }
    const answer = await call<PiChargeResponse>('charge', request).catch(() => ({}) as PiChargeResponse)
    if (answer.rewrite) rewrites.set(event.toolCallId, answer.rewrite)
  })
  pi.on('message_end', (event) => {
    const message = event.message as { role?: string; toolCallId?: string; content?: unknown }
    if (message.role !== 'toolResult' || !message.toolCallId) return undefined
    const rewrite = rewrites.get(message.toolCallId)
    if (rewrite === undefined) return undefined
    rewrites.delete(message.toolCallId)
    return { message: { ...message, content: [{ type: 'text', text: rewrite }] } as typeof event.message }
  })

  // Older tool results are cleared once the context passes half the window (`toolOutputClearing.ts`). The edits are
  // entries of the session, so the next request, a resumed session and Pi's own compaction all see them.
  pi.on('turn_end', (event, ctx: ExtensionContext) => {
    const clearing = turn?.toolOutputClearing
    if (!clearing) return undefined
    const entries = toolOutputClearingEdits(event, ctx.getContextUsage(), clearing.sizeTokens)
    return entries.length ? { entries } : undefined
  })

  // Every compaction (Pi's threshold, an overflow, `/compact <focus>`) is Mousse's full summary (`compaction.ts`);
  // Pi's own runs only when that summary fails. With compaction turned off, Pi's threshold compacts nothing (the turn
  // fetched last says so; Pi compacts before a prompt, ahead of `before_agent_start`).
  // After the checkpoint come the thread's tasks and running work (asked of Mousse for the live turn; a stale turn's
  // token is refused and they are left out) and the files used last (`rehydrate.ts`).
  const mousseToolText = async (name: string): Promise<string | undefined> => {
    const current = turn
    if (!current?.mcp || !current.attemptToken) return undefined
    const id = `compaction-${name}-${Date.now()}`
    const response = await postJson<{ result?: { content?: Array<Record<string, unknown>>; isError?: boolean }; error?: unknown }>(
      current.mcp.url,
      current.mcp.token,
      { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { clientRequestId: id, [TURN_TOKEN_KEY]: current.attemptToken } } },
      AbortSignal.timeout(5_000),
      { accept: 'application/json, text/event-stream' }
    )
    if (response.error || !response.result || response.result.isError) return undefined
    return resultText(response.result)
  }
  const restore = (branch: Parameters<typeof rehydrationSection>[0], window: number) => rehydrationSection(branch, window, {
    cwd: process.cwd(),
    // A bot's files are read only through its gate-checked tools.
    readFiles: !turn?.commandSandbox && !botCommands,
    mousseTool: mousseToolText
  })
  pi.on('session_before_compact', (event, ctx: ExtensionContext) =>
    event.reason === 'threshold' && turn?.compactionOff ? { cancel: true } : mousseCompaction(event, ctx, undefined, hidden, restore))

  // A second layer only: the request wrapper is what refuses.
  pi.on('before_provider_headers', (event) => {
    for (const [name, value] of Object.entries(event.headers)) {
      if (typeof value !== 'string') continue
      if (value.includes('sk-ant-oat') || value.includes('sk-ant-ort') || value.toLowerCase().includes('oauth-2025-04-20')) event.headers[name] = null
    }
  })
}
