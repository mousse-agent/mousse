import type { ProviderStreams } from '@earendil-works/pi-ai'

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

type ChatBody = { max_tokens?: number; chat_template_kwargs?: { enable_thinking?: boolean } }

function chatBody(url: URL, body: unknown): ChatBody | undefined {
  if (typeof body !== 'string' || !/\/chat\/completions$/.test(url.pathname)) return undefined
  try {
    const parsed = JSON.parse(body) as ChatBody | null
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    // Not JSON: sent as it is.
    return undefined
  }
}

/** Whether `response` refuses a request for the `max_tokens` it asked: over the window, the model's own limit or a quota. */
async function refusesCap(response: Response): Promise<boolean> {
  if (![400, 402, 413, 422, 429].includes(response.status)) return false
  return /max_(?:\w+_)?tokens|context.(?:length|window)/i.test(await response.clone().text().catch(() => ''))
}

/**
 * A `fetch` held to `pin`: another origin is refused before anything is sent, a redirect is an error (never
 * followed), a keyless connection's `Authorization` is removed, and `extraBody` and `answerRoom` are applied to JSON
 * chat bodies. A chat request refused for its `max_tokens` is sent once more with `smallerCap`, when that is less.
 */
export function pinnedFetch(pin: LocalPin, base: LocalFetch = (input, init) => globalThis.fetch(input, init), smallerCap?: number): LocalFetch {
  const origin = new URL(pin.origin).origin
  return async (input, init) => {
    const url = urlOf(input)
    if (url.origin !== origin) throw new LocalRequestRefused(`Mousse sends this model's requests only to ${origin}.`)
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    if (pin.keyless) headers.delete('authorization')
    const chat = chatBody(url, init?.body)
    const send = async (cap = chat?.max_tokens): Promise<Response> => {
      const thinks = pin.answerRoom && cap && chat?.chat_template_kwargs?.enable_thinking
      const body = chat ? JSON.stringify({ ...chat, ...(cap ? { max_tokens: cap } : {}), ...(thinks ? { thinking_budget_tokens: Math.floor(cap * 0.75) } : {}), ...pin.extraBody }) : init?.body
      const response = await base(url.href, { ...init, ...(body !== undefined && body !== null ? { body } : {}), headers, redirect: 'manual' })
      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        await response.body?.cancel().catch(() => undefined)
        throw new LocalRequestRefused(`${origin} answered with a redirect; Mousse does not follow it.`)
      }
      return response
    }
    const response = await send()
    if (!smallerCap || !chat?.max_tokens || chat.max_tokens <= smallerCap || !(await refusesCap(response))) return response
    await response.body?.cancel().catch(() => undefined)
    return send(smallerCap)
  }
}

/** A reply's room where thinking needs none: a quarter of the window, at most 8,192 tokens (0: the window is unknown). */
export function plainReplyCap(window: number): number {
  return window > 0 ? Math.max(256, Math.min(Math.floor(window / 4), 8192)) : 8192
}

/** What pi-ai keeps free of a window: a window no larger would leave a reply one token, so pi-ai is not told of it. */
const PI_WINDOW_MARGIN = 4096

/**
 * pi-ai's streams for a local server, held to its pin: Mousse's own single requests and the Pi child's turns. A single
 * request (a title) gets {@link plainReplyCap}. A turn gets the model's `maxTokens`, or its spending grant, and what a
 * single request gets when the server refuses that.
 */
export function pinnedStreams(stock: ProviderStreams, pin: () => LocalPin, options: { fetch?: LocalFetch; single?: boolean } = {}): ProviderStreams {
  return {
    stream: ((model, context, request) => stock.stream(model, context, { ...(request ?? {}), fetch: pinnedFetch(pin(), options.fetch) } as never)) as ProviderStreams['stream'],
    streamSimple: ((model, context, request) => {
      const plain = plainReplyCap(model.contextWindow)
      const maxTokens = request?.maxTokens ?? (options.single ? Math.min(plain, model.maxTokens) : model.maxTokens)
      const fitted = model.contextWindow > PI_WINDOW_MARGIN ? model : { ...model, contextWindow: 0 }
      return stock.streamSimple(fitted, context, { ...(request ?? {}), maxTokens, fetch: pinnedFetch(pin(), options.fetch, plain) } as never)
    }) as ProviderStreams['streamSimple']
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
