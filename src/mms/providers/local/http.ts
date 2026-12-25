import { createAssistantMessageEventStream, type AssistantMessageEventStream, type Context, type ProviderStreams } from '@earendil-works/pi-ai'

/**
 * Requests to a local model server. Every request goes only to the connection's saved origin and never follows a
 * redirect: a redirect could carry a prompt, or the server's key, somewhere else. Imported by the Pi extension
 * bundle too (`harness/pi/extension/index.ts`), so it uses only the global `fetch` and nothing else of Mousse's.
 */

/** pi-ai's `StreamOptions.fetch`: what the OpenAI client calls. */
export type LocalFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** How a connection's requests are pinned (`PiCatalogProvider.pin`). */
export interface LocalPin {
  /** `http://127.0.0.1:11434`: the only origin requests may go to. */
  origin: string
  /** No key: the placeholder pi-ai needs is never sent (`Authorization` is dropped). */
  keyless: boolean
  /** Fields added to every chat request body (Unsloth Studio's `enable_tools: false`). */
  extraBody?: Record<string, unknown>
  /**
   * llama.cpp stops thinking only at a budget, and thoughts and answer share `max_tokens`: a chat request that turns
   * thinking on gets three quarters of its `max_tokens` to think in, so the answer always has the rest.
   */
  answerRoom?: boolean
  /** The server may drop the start of a chat, saying nothing, so that `max_tokens` fits its window. */
  cutsPrompt?: boolean
}

export class LocalRequestRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LocalRequestRefused'
  }
}

function urlOf(input: string | URL | Request): URL {
  if (typeof input === 'string') return new URL(input)
  if (input instanceof URL) return input
  return new URL(input.url)
}

/**
 * A `fetch` held to `pin`: another origin is refused before anything is sent, a redirect is an error (never
 * followed), a keyless connection's `Authorization` is removed, and `extraBody` and `answerRoom` are applied to JSON chat bodies.
 */
export function pinnedFetch(pin: LocalPin, base: LocalFetch = (input, init) => globalThis.fetch(input, init)): LocalFetch {
  const origin = new URL(pin.origin).origin
  return async (input, init) => {
    const url = urlOf(input)
    if (url.origin !== origin) throw new LocalRequestRefused(`Mousse sends this model's requests only to ${origin}.`)
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    if (pin.keyless) headers.delete('authorization')
    let body = init?.body ?? undefined
    if ((pin.extraBody || pin.answerRoom) && typeof body === 'string' && /\/chat\/completions$/.test(url.pathname)) {
      try {
        const parsed = JSON.parse(body) as { max_tokens?: number; chat_template_kwargs?: { enable_thinking?: boolean } } | null
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const thinks = pin.answerRoom && parsed.max_tokens && parsed.chat_template_kwargs?.enable_thinking
          body = JSON.stringify({ ...parsed, ...(thinks ? { thinking_budget_tokens: Math.floor(parsed.max_tokens! * 0.75) } : {}), ...pin.extraBody })
        }
      } catch {
        // Not JSON: sent as it is.
      }
    }
    const response = await base(url.href, { ...init, ...(body !== undefined ? { body } : {}), headers, redirect: 'manual' })
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => undefined)
      throw new LocalRequestRefused(`${origin} answered with a redirect; Mousse does not follow it.`)
    }
    return response
  }
}

/** A reply's room where thinking needs none: a quarter of the window, at most 8,192 tokens (0: the window is unknown). */
export function plainReplyCap(window: number): number {
  return window > 0 ? Math.max(256, Math.min(Math.floor(window / 4), 8192)) : 8192
}

/** The tokens pi-ai keeps free of a window. One under twice that keeps a quarter free, or a reply would get one token. */
const PI_WINDOW_MARGIN = 4096

/**
 * The most tokens `messages` can be: what `modelId` counted at its last reply, then a token a byte for all it did not
 * count, that reply included. As in pi-ai, a count from before a newer message ahead of it (a compaction's summary)
 * covers nothing.
 */
function mostTokens(messages: Context['messages'], modelId: string): number {
  let counted = 0
  let from = 0
  let newest = -Infinity
  for (const [index, message] of messages.entries()) {
    if (message.role === 'assistant' && message.model === modelId && message.stopReason !== 'error' && message.stopReason !== 'aborted' && message.timestamp >= newest) {
      const { input, cacheRead, cacheWrite, output } = message.usage
      const prompt = input + cacheRead + cacheWrite
      if (prompt > 0) [counted, from] = [prompt + output, output > 0 ? index + 1 : index]
    }
    newest = Math.max(newest, message.timestamp)
  }
  return counted + new TextEncoder().encode(JSON.stringify(messages.slice(from))).length
}

/**
 * pi-ai's streams for a local server, held to its pin: Mousse's own single requests and the Pi child's turns. A single
 * request (a title) gets {@link plainReplyCap}. A turn gets the model's `maxTokens`, or its spending grant; more than a
 * plain reply's only where the chat surely fits beside it, on a server that would cut the chat to make room.
 */
export function pinnedStreams(stock: ProviderStreams, pin: () => LocalPin, options: { fetch?: LocalFetch; single?: boolean } = {}): ProviderStreams {
  return {
    stream: ((model, context, request) => stock.stream(model, context, { ...(request ?? {}), fetch: pinnedFetch(pin(), options.fetch) } as never)) as ProviderStreams['stream'],
    streamSimple: ((model, context, request) => {
      const { contextWindow } = model
      const plain = plainReplyCap(contextWindow)
      let maxTokens = Math.min(request?.maxTokens ?? (options.single ? plain : Infinity), model.maxTokens)
      if (maxTokens > plain && pin().cutsPrompt) maxTokens = Math.max(plain, Math.min(maxTokens, contextWindow - mostTokens(context.messages, model.id)))
      const spared = contextWindow > 0 && contextWindow < 2 * PI_WINDOW_MARGIN ? PI_WINDOW_MARGIN - Math.floor(contextWindow / 4) : 0
      return stock.streamSimple({ ...model, contextWindow: contextWindow + spared }, context, { ...(request ?? {}), maxTokens, fetch: pinnedFetch(pin(), options.fetch) } as never)
    }) as ProviderStreams['streamSimple']
  }
}

/**
 * A server's refusal of a request for its `max_tokens`: over the window, the model's own limit or a quota. Only the
 * statuses that refuse before a model runs (a gateway's 504 may follow a reply that was billed).
 */
const REFUSES_ROOM = /^(?:400|402|413|422|429)\b[^]*(?:\bmax_(?:\w+_)?tokens\b|context.(?:length|window)|\brequested:? \d{4})/i

/**
 * `stream`, asking once more for a plain reply's room when the server refuses what a turn asked. It goes over the
 * request gate, so the second request is charged and reserved like any other.
 */
export function askingSmaller(stream: ProviderStreams['streamSimple']): ProviderStreams['streamSimple'] {
  return (model, context, request) => {
    const plain = plainReplyCap(model.contextWindow)
    const out = createAssistantMessageEventStream()
    let asked = 0
    const pass = async (from: AssistantMessageEventStream, again?: () => Promise<void>): Promise<void> => {
      let first = true
      for await (const event of from) {
        if (first && again && event.type === 'error' && asked > plain && REFUSES_ROOM.test(event.error.errorMessage ?? '')) return again()
        first = false
        out.push(event)
      }
      out.end(await from.result())
    }
    const onPayload: NonNullable<typeof request>['onPayload'] = async (params, payloadModel) => {
      const sent = (await request?.onPayload?.(params, payloadModel)) ?? params
      asked = (sent as { max_tokens?: number }).max_tokens ?? 0
      return sent
    }
    void pass(stream(model, context, { ...request, onPayload }), () => pass(stream(model, context, { ...request, maxTokens: plain })))
    return out
  }
}

/** One JSON read of a local server: its status and parsed body (undefined when not JSON or too big). */
export interface LocalReply {
  status: number
  json?: unknown
}

/** The largest body a metadata read accepts. */
const MAX_BODY_BYTES = 4 * 1024 * 1024

/**
 * A GET (or a read-only POST such as Ollama's `/api/show`) to `root` + `path` (`root` may carry a reverse-proxy
 * prefix), bounded by `timeoutMs` and `signal`. Throws only when nothing answered (refused, timed out, stopped);
 * any HTTP status is a reply.
 */
export async function localRequest(
  root: string,
  path: string,
  options: { timeoutMs: number; signal?: AbortSignal; apiKey?: string; body?: unknown; fetchImpl?: LocalFetch }
): Promise<LocalReply> {
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]) : AbortSignal.timeout(options.timeoutMs)
  const origin = new URL(root).origin
  const fetchImpl = pinnedFetch({ origin, keyless: !options.apiKey }, options.fetchImpl)
  const headers: Record<string, string> = { accept: 'application/json' }
  if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  let response: Response
  try {
    response = await fetchImpl(`${root.replace(/\/+$/, '')}${path}`, {
      method: options.body === undefined ? 'GET' : 'POST',
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal
    })
  } catch (error) {
    // A redirect is an answer: not a model server Mousse uses.
    if (error instanceof LocalRequestRefused) return { status: 310 }
    throw error
  }
  const length = Number(response.headers.get('content-length') ?? '0')
  if (length > MAX_BODY_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    return { status: response.status }
  }
  const text = await response.text().catch(() => '')
  if (text.length > MAX_BODY_BYTES) return { status: response.status }
  try {
    return { status: response.status, json: text ? (JSON.parse(text) as unknown) : undefined }
  } catch {
    return { status: response.status }
  }
}

/** Whether `host` is this computer (loopback), where plain http needs no consent. */
export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase()
  return bare === 'localhost' || bare === '::1' || /^127(?:\.\d{1,3}){3}$/.test(bare)
}
