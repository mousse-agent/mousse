/**
 * Standalone Parallel Search extension backend for Mousse (`mousse/search/v1`).
 *
 * Self-contained ESM with zero external dependencies so it runs on Windows, macOS and Linux using Mousse's bundled
 * runtime without a system Node installation. Calls Parallel's Search REST API (`POST https://api.parallel.ai/v1/search`)
 * with the single per-attempt credential supplied by Mousse and maps Parallel's HTTP error responses into typed Mousse
 * search outcomes.
 */
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export const PARALLEL_API_BASE_URL = 'https://api.parallel.ai'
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
  if (!obj || typeof obj !== 'object') return undefined
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function readErrorMessage(body) {
  if (!body) return undefined
  const direct = readStringField(body, 'message', 'detail')
  if (direct) return direct
  if (typeof body.error === 'string' && body.error.trim()) return body.error.trim()
  if (body.error && typeof body.error === 'object') {
    const nested = readStringField(body.error, 'message', 'detail')
    if (nested) return nested
  }
  return undefined
}

function readErrorCode(body) {
  if (!body) return undefined
  if (body.error && typeof body.error === 'object') {
    const nested = readStringField(body.error, 'code', 'type', 'tag')
    if (nested && nested.toUpperCase() !== 'ERROR') return nested.toUpperCase()
  }
  const direct = readStringField(body, 'code', 'tag')
  if (direct) return direct.toUpperCase()
  const topType = readStringField(body, 'type')
  if (topType && topType.toUpperCase() !== 'ERROR') return topType.toUpperCase()
  return undefined
}

function safeIso(ms) {
  if (!Number.isFinite(ms)) return undefined
  const d = new Date(ms)
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
}

function readResetAt(body, headers) {
  const fromBody =
    readStringField(body, 'resetAt', 'reset_at') ??
    (body?.error && typeof body.error === 'object' ? readStringField(body.error, 'resetAt', 'reset_at') : undefined)
  if (fromBody) {
    const iso = safeIso(Date.parse(fromBody))
    if (iso) return iso
  }
  const header = headers?.get?.('x-ratelimit-reset') ?? headers?.get?.('x-budget-reset')
  if (typeof header === 'string' && header.trim()) {
    if (/^\d+$/.test(header.trim())) {
      const epoch = Number(header.trim())
      const ms = epoch > 1e12 ? epoch : epoch * 1000
      const iso = safeIso(ms)
      if (iso) return iso
    } else {
      const iso = safeIso(Date.parse(header.trim()))
      if (iso) return iso
    }
  }
  return undefined
}

function readScopeId(body, headers) {
  const nested = body?.error && typeof body.error === 'object' ? body.error : undefined
  const fromBody =
    readStringField(body, 'scopeId', 'orgId', 'org_id', 'organizationId', 'workspaceId', 'workspace_id', 'teamId', 'team_id') ??
    readStringField(nested, 'scopeId', 'orgId', 'org_id', 'organizationId', 'workspaceId', 'workspace_id', 'teamId', 'team_id')
  if (fromBody) return fromBody
  const fromHeader =
    headers?.get?.('x-parallel-org-id') ??
    headers?.get?.('x-parallel-workspace-id') ??
    headers?.get?.('x-parallel-scope-id')
  return typeof fromHeader === 'string' && fromHeader.trim() ? fromHeader.trim() : undefined
}

const SCOPE_EXHAUSTION_CODES = new Set([
  'INSUFFICIENT_CREDITS',
  'NO_MORE_CREDITS',
  'ACCOUNT_BUDGET_EXCEEDED',
  'ORG_BUDGET_EXCEEDED',
  'WORKSPACE_BUDGET_EXCEEDED',
  'TEAM_BUDGET_EXCEEDED'
])

/**
 * Maps a Parallel REST HTTP error response into a typed Mousse `ExtensionSearchOutcome`.
 * Never infers org-wide exhaustion from a generic 402 without a verified scope error and scopeId.
 */
export function mapParallelHttpError(status, bodyText, headers, nowMs = Date.now()) {
  const body = parseJsonSafe(bodyText)
  const code = readErrorCode(body)
  const message = readErrorMessage(body)
  const retryAfterMs = parseRetryAfterMs(headers?.get?.('retry-after'), nowMs)
  const resetAt = readResetAt(body, headers)
  const scopeId = readScopeId(body, headers)

  if (status === 401 || code === 'INVALID_API_KEY' || code === 'UNAUTHORIZED') {
    return {
      status: 'error',
      kind: 'auth_invalid',
      message: message || 'Parallel API key is invalid or unauthorized.'
    }
  }

  if (status === 402) {
    if (code && SCOPE_EXHAUSTION_CODES.has(code)) {
      return {
        status: 'error',
        kind: 'scope_exhausted',
        message: message || 'Parallel account credits or budget are exhausted.',
        ...(scopeId ? { scopeId } : {}),
        ...(resetAt ? { resetAt } : {})
      }
    }
    return {
      status: 'error',
      kind: 'key_exhausted',
      message: message || 'This Parallel API key has reached its spending limit or credits are exhausted.',
      ...(resetAt ? { resetAt } : {})
    }
  }

  if (status === 403) {
    if (code === 'PROHIBITED_CONTENT' || code === 'CONTENT_FILTER_ERROR' || code === 'FEATURE_DISABLED') {
      return {
        status: 'error',
        kind: 'invalid_request',
        message: message || 'Search request is not permitted by Parallel.'
      }
    }
    return {
      status: 'error',
      kind: 'auth_invalid',
      message: message || 'This Parallel API key does not have permission for search.'
    }
  }

  if (status === 429 || code === 'RATE_LIMIT_EXCEEDED' || code === 'TOO_MANY_REQUESTS') {
    return {
      status: 'error',
      kind: 'rate_limited',
      message: message || 'Parallel rate limit exceeded.',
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
      message: message || 'Parallel search timed out.'
    }
  }

  return {
    status: 'error',
    kind: 'transient',
    message: message || `Parallel search failed (${status}).`
  }
}

async function readBoundedText(response) {
  const declared = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    throw new Error('Parallel response exceeded size limit.')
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
      throw new Error('Parallel response exceeded size limit.')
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

function mapParallelResults(payload, numResults) {
  const rawResults = Array.isArray(payload?.results) ? payload.results : []
  const items = []
  for (const entry of rawResults) {
    if (items.length >= numResults) break
    if (!entry || typeof entry !== 'object') continue
    const url = typeof entry.url === 'string' ? entry.url.trim() : ''
    if (!url) continue
    const title = typeof entry.title === 'string' ? entry.title.trim() : ''
    let excerpt = ''
    if (Array.isArray(entry.excerpts) && entry.excerpts.length > 0) {
      excerpt = entry.excerpts
        .filter((part) => typeof part === 'string' && part.trim())
        .map((part) => part.trim())
        .join('\n…\n')
    } else if (typeof entry.text === 'string' && entry.text.trim()) {
      excerpt = entry.text.trim()
    }
    const publishedAt =
      typeof entry.publish_date === 'string' && entry.publish_date.trim()
        ? entry.publish_date.trim()
        : typeof entry.publishedDate === 'string' && entry.publishedDate.trim()
          ? entry.publishedDate.trim()
          : undefined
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
 * Executes one `mousse/search/v1` request against Parallel's Search REST API (`POST /v1/search`).
 * `baseUrl` defaults to `https://api.parallel.ai` in production; tests may pass a local mock server URL directly.
 */
export async function executeParallelSearch(params, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch
  const baseUrl = (options.baseUrl ?? PARALLEL_API_BASE_URL).replace(/\/+$/, '')
  const now = options.now ?? Date.now

  const query = typeof params?.query === 'string' ? params.query.trim() : ''
  if (!query) {
    return { status: 'error', kind: 'invalid_request', message: 'Search query is required.' }
  }
  const secret = typeof params?.credential?.secret === 'string' ? params.credential.secret.trim() : ''
  if (!secret) {
    return { status: 'error', kind: 'auth_invalid', message: 'No Parallel API key was supplied for this search.' }
  }

  const numResults = Math.max(1, Math.min(20, Math.floor(Number(params.numResults)) || 8))
  const timeoutMs = Math.max(1, Math.min(60_000, Math.floor(Number(params.timeoutMs)) || 25_000))
  const mode = params.type === 'deep' ? 'advanced' : 'fast'

  const requestBody = {
    objective: query,
    search_queries: [query],
    mode,
    advanced_settings: {
      max_results: numResults
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('Parallel search timed out.')), timeoutMs)
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal

  try {
    const response = await fetchImpl(`${baseUrl}/v1/search`, {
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
      return mapParallelHttpError(response.status, text, response.headers, now())
    }
    const payload = parseJsonSafe(text)
    if (!payload) {
      return { status: 'error', kind: 'transient', message: 'Parallel returned an unreadable response.' }
    }
    const scopeId = readScopeId(payload, response.headers)
    return {
      status: 'ok',
      engine: 'parallel',
      results: mapParallelResults(payload, numResults),
      ...(scopeId ? { scopeId } : {})
    }
  } catch {
    if (controller.signal.aborted) {
      return { status: 'error', kind: 'timeout', message: 'Parallel search timed out.' }
    }
    if (options.signal?.aborted) {
      return { status: 'error', kind: 'timeout', message: 'Parallel search was cancelled.' }
    }
    return { status: 'error', kind: 'transient', message: 'Could not reach Parallel search.' }
  } finally {
    clearTimeout(timer)
  }
}

/** Runs the newline-delimited JSON-RPC stdio server answering `initialize` and `mousse/search/v1`. */
export function startParallelStdioServer(options = {}) {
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
          serverInfo: { name: 'mousse-parallel-search', version: '1.0.0' }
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
      void executeParallelSearch(message.params, { ...options, signal }).then(
        (outcome) => {
          inFlight.delete(message.id)
          if (!controller.signal.aborted) send({ id: message.id, result: outcome })
        },
        () => {
          inFlight.delete(message.id)
          if (!controller.signal.aborted) {
            send({ id: message.id, result: { status: 'error', kind: 'transient', message: 'Parallel search failed.' } })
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
  startParallelStdioServer()
}
