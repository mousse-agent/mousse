/**
 * Standalone Exa Search extension backend for Mousse (`mousse/search/v1`).
 *
 * Self-contained ESM with zero external dependencies so it runs on Windows, macOS and Linux using Mousse's bundled
 * runtime without a system Node installation. Calls Exa's REST search endpoint (`POST https://api.exa.ai/search`)
 * with the single per-attempt credential supplied by Mousse and maps Exa's documented REST error codes into typed
 * Mousse search outcomes.
 *
 * Error reference: https://exa.ai/docs/admin/error-codes
 */
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export const EXA_API_BASE_URL = 'https://api.exa.ai'
export const SEARCH_METHOD = 'mousse/search/v1'
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

/** Parses an HTTP `Retry-After` header (seconds or HTTP-date) into milliseconds from `nowMs`. */
export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (typeof headerValue !== 'string') return undefined
  const trimmed = headerValue.trim()
  if (!trimmed) return undefined
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed)
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined
  }
  const targetMs = Date.parse(trimmed)
  if (!Number.isFinite(targetMs)) return undefined
  return Math.max(0, targetMs - nowMs)
}

function parseJsonSafe(text) {
  if (typeof text !== 'string' || !text.trim()) return undefined
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function readStringField(obj, ...keys) {
  if (!obj) return undefined
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function readResetAt(obj, headers) {
  const fromBody = readStringField(obj, 'resetAt', 'reset_at')
  if (fromBody && Number.isFinite(Date.parse(fromBody))) return new Date(Date.parse(fromBody)).toISOString()
  const header = headers?.get?.('x-ratelimit-reset') ?? headers?.get?.('x-budget-reset')
  if (typeof header === 'string' && header.trim()) {
    if (/^\d+$/.test(header.trim())) {
      const epoch = Number(header.trim())
      const ms = epoch > 1e12 ? epoch : epoch * 1000
      if (Number.isFinite(ms)) return new Date(ms).toISOString()
    } else if (Number.isFinite(Date.parse(header.trim()))) {
      return new Date(Date.parse(header.trim())).toISOString()
    }
  }
  return undefined
}

function readScopeId(obj, headers) {
  const fromBody = readStringField(obj, 'scopeId', 'teamId', 'team_id', 'organizationId', 'org_id')
  if (fromBody) return fromBody
  const fromHeader = headers?.get?.('x-exa-team-id') ?? headers?.get?.('x-exa-scope-id')
  return typeof fromHeader === 'string' && fromHeader.trim() ? fromHeader.trim() : undefined
}

/**
 * Maps an Exa REST HTTP error response into a typed Mousse `ExtensionSearchOutcome`.
 * Branches on HTTP status first, then documented `tag` (open-ended), and never assumes team-wide exhaustion on a
 * generic 402 payment error.
 */
export function mapExaHttpError(status, bodyText, headers, nowMs = Date.now()) {
  const body = parseJsonSafe(bodyText)
  const tag = readStringField(body, 'tag')?.toUpperCase()
  const message = readStringField(body, 'error', 'message')
  const retryAfterMs = parseRetryAfterMs(headers?.get?.('retry-after'), nowMs)
  const resetAt = readResetAt(body, headers)
  const scopeId = readScopeId(body, headers)

  if (status === 401 || tag === 'INVALID_API_KEY') {
    return {
      status: 'error',
      kind: 'auth_invalid',
      message: message || 'Exa API key is invalid or unauthorized.'
    }
  }

  if (status === 402) {
    if (tag === 'X402_PAYMENT_REQUIRED') {
      return {
        status: 'error',
        kind: 'auth_invalid',
        message: message || 'Exa API key is missing or rejected.'
      }
    }
    if (tag === 'API_KEY_BUDGET_EXCEEDED') {
      return {
        status: 'error',
        kind: 'key_exhausted',
        message: message || 'This Exa API key has reached its spending limit.',
        ...(resetAt ? { resetAt } : {})
      }
    }
    if (tag === 'NO_MORE_CREDITS' || tag === 'TEAM_BUDGET_EXCEEDED') {
      return {
        status: 'error',
        kind: 'scope_exhausted',
        message:
          message ||
          (tag === 'NO_MORE_CREDITS' ? 'Exa account credits are exhausted.' : 'Exa team budget is exhausted.'),
        ...(scopeId ? { scopeId } : {}),
        ...(resetAt ? { resetAt } : {})
      }
    }
    // Generic 402: treat as per-key exhaustion only; never infer team-wide exhaustion from an untagged 402.
    return {
      status: 'error',
      kind: 'key_exhausted',
      message: message || 'Exa API key budget or credits exhausted.',
      ...(resetAt ? { resetAt } : {})
    }
  }

  if (status === 403) {
    if (tag === 'PROHIBITED_CONTENT' || tag === 'CONTENT_FILTER_ERROR' || tag === 'FEATURE_DISABLED') {
      return {
        status: 'error',
        kind: 'invalid_request',
        message: message || 'Search request is not permitted by Exa.'
      }
    }
    return {
      status: 'error',
      kind: 'auth_invalid',
      message: message || 'This Exa API key does not have permission for search.'
    }
  }

  if (status === 429 || tag === 'RATE_LIMIT_EXCEEDED') {
    return {
      status: 'error',
      kind: 'rate_limited',
      message: message || 'Exa rate limit exceeded.',
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(resetAt ? { resetAt } : {})
    }
  }

  if (status === 400 || status === 422) {
    return {
      status: 'error',
      kind: 'invalid_request',
      message: message || 'Invalid search request.'
    }
  }

  if (status === 408 || status === 504) {
    return {
      status: 'error',
      kind: 'timeout',
      message: message || 'Exa search timed out.'
    }
  }

  return {
    status: 'error',
    kind: 'transient',
    message: message || `Exa search failed (${status}).`
  }
}

async function readBoundedText(response) {
  const declared = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    throw new Error('Exa response exceeded size limit.')
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw new Error('Exa response exceeded size limit.')
    }
    chunks.push(value)
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(combined)
}

function mapExaResults(payload, numResults) {
  const rawResults = Array.isArray(payload?.results) ? payload.results : []
  const items = []
  for (const entry of rawResults) {
    if (items.length >= numResults) break
    if (!entry || typeof entry !== 'object') continue
    const url = typeof entry.url === 'string' ? entry.url.trim() : ''
    if (!url) continue
    const title = typeof entry.title === 'string' ? entry.title.trim() : ''
    let excerpt = ''
    if (Array.isArray(entry.highlights) && entry.highlights.length > 0) {
      excerpt = entry.highlights
        .filter((part) => typeof part === 'string' && part.trim())
        .map((part) => part.trim())
        .join('\n…\n')
    } else if (typeof entry.text === 'string' && entry.text.trim()) {
      excerpt = entry.text.trim()
    } else if (typeof entry.summary === 'string' && entry.summary.trim()) {
      excerpt = entry.summary.trim()
    }
    const publishedAt =
      typeof entry.publishedDate === 'string' && entry.publishedDate.trim() ? entry.publishedDate.trim() : undefined
    items.push({
      title,
      url,
      excerpt,
      ...(publishedAt ? { publishedAt } : {})
    })
  }
  return items
}

/**
 * Executes one `mousse/search/v1` request against Exa's REST search API.
 * `baseUrl` defaults to `https://api.exa.ai` in production; tests may pass a local mock server URL directly.
 */
export async function executeExaSearch(params, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch
  const baseUrl = (options.baseUrl ?? EXA_API_BASE_URL).replace(/\/+$/, '')
  const now = options.now ?? Date.now

  const query = typeof params?.query === 'string' ? params.query.trim() : ''
  if (!query) {
    return { status: 'error', kind: 'invalid_request', message: 'Search query is required.' }
  }
  const secret = typeof params?.credential?.secret === 'string' ? params.credential.secret.trim() : ''
  if (!secret) {
    return { status: 'error', kind: 'auth_invalid', message: 'No Exa API key was supplied for this search.' }
  }

  const numResults = Math.max(1, Math.min(20, Math.floor(Number(params.numResults)) || 8))
  const maxChars = Math.max(1000, Math.min(50_000, Math.floor(Number(params.maxChars)) || 10_000))
  const timeoutMs = Math.max(1, Math.min(60_000, Math.floor(Number(params.timeoutMs)) || 25_000))
  const perResultChars = Math.max(400, Math.min(4000, Math.floor(maxChars / Math.max(1, numResults))))

  const requestBody = {
    query,
    numResults,
    type: params.type === 'fast' || params.type === 'deep' ? params.type : 'auto',
    contents: {
      highlights: {
        maxCharacters: perResultChars
      },
      ...(params.livecrawl === 'fallback' || params.livecrawl === 'preferred' ? { livecrawl: params.livecrawl } : {})
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('Exa search timed out.')), timeoutMs)
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal

  try {
    const response = await fetchImpl(`${baseUrl}/search`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-api-key': secret
      },
      body: JSON.stringify(requestBody),
      signal
    })
    const text = await readBoundedText(response)
    if (!response.ok) {
      return mapExaHttpError(response.status, text, response.headers, now())
    }
    const payload = parseJsonSafe(text)
    if (!payload) {
      return { status: 'error', kind: 'transient', message: 'Exa returned an unreadable response.' }
    }
    const scopeId = readScopeId(payload, response.headers)
    return {
      status: 'ok',
      engine: 'exa',
      results: mapExaResults(payload, numResults),
      ...(scopeId ? { scopeId } : {})
    }
  } catch (error) {
    if (controller.signal.aborted) {
      return { status: 'error', kind: 'timeout', message: 'Exa search timed out.' }
    }
    if (options.signal?.aborted) {
      return { status: 'error', kind: 'timeout', message: 'Exa search was cancelled.' }
    }
    return { status: 'error', kind: 'transient', message: 'Could not reach Exa search.' }
  } finally {
    clearTimeout(timer)
  }
}

/** Runs the newline-delimited JSON-RPC stdio server answering `initialize` and `mousse/search/v1`. */
export function startExaStdioServer(options = {}) {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const inFlight = new Map()
  const send = (payload) => {
    output.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`)
  }
  const rl = createInterface({ input })
  rl.on('close', () => {
    for (const controller of inFlight.values()) controller.abort(new Error('stdin closed'))
    inFlight.clear()
  })
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let message
    try {
      message = JSON.parse(trimmed)
    } catch {
      return
    }
    if (message.method === 'notifications/cancelled') {
      const reqId = message.params?.requestId
      if (reqId !== undefined && inFlight.has(reqId)) {
        inFlight.get(reqId).abort(new Error('cancelled'))
        inFlight.delete(reqId)
      }
      return
    }
    if (message.id === undefined || message.id === null) return

    if (message.method === 'initialize') {
      send({
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion ?? '2024-11-05',
          capabilities: {},
          serverInfo: { name: 'mousse-exa-search', version: '1.0.0' }
        }
      })
      return
    }

    if (message.method === 'tools/list') {
      send({ id: message.id, result: { tools: [] } })
      return
    }

    if (message.method === SEARCH_METHOD) {
      const controller = new AbortController()
      inFlight.set(message.id, controller)
      const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal
      void executeExaSearch(message.params, { ...options, signal }).then(
        (outcome) => {
          inFlight.delete(message.id)
          if (!controller.signal.aborted) send({ id: message.id, result: outcome })
        },
        () => {
          inFlight.delete(message.id)
          if (!controller.signal.aborted) {
            send({ id: message.id, result: { status: 'error', kind: 'transient', message: 'Exa search failed.' } })
          }
        }
      )
      return
    }

    send({ id: message.id, error: { code: -32601, message: 'Method not found' } })
  })
  return rl
}

function isMainEntry() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

if (isMainEntry()) {
  startExaStdioServer()
}
