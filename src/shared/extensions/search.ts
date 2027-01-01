/**
 * Shared contract for Mousse's private extension search capability (`mousse/search/v1`).
 * Browser-safe: types, validation, secret scrubbing and result formatting only.
 */

export const EXTENSION_SEARCH_METHOD = 'mousse/search/v1'
export const EXTENSION_SEARCH_PROTOCOL_VERSION = 1 as const

export const EXTENSION_SEARCH_ERROR_KINDS = [
  'key_exhausted',
  'scope_exhausted',
  'auth_invalid',
  'rate_limited',
  'timeout',
  'transient',
  'invalid_request'
] as const

export type ExtensionSearchErrorKind = (typeof EXTENSION_SEARCH_ERROR_KINDS)[number]

const ERROR_KIND_SET: ReadonlySet<string> = new Set(EXTENSION_SEARCH_ERROR_KINDS)

export interface ExtensionSearchRequest {
  protocolVersion: typeof EXTENSION_SEARCH_PROTOCOL_VERSION
  providerId: string
  query: string
  numResults: number
  maxChars: number
  timeoutMs: number
  type?: 'auto' | 'fast' | 'deep'
  livecrawl?: 'fallback' | 'preferred'
  /** Per-attempt credential supplied by Mousse (never logged or returned in errors). */
  credential?: {
    keyId: string
    secret: string
  }
}

export interface ExtensionSearchResultItem {
  title: string
  url: string
  excerpt: string
  publishedAt?: string
}

export type ExtensionSearchOutcome =
  | {
      status: 'ok'
      results: ExtensionSearchResultItem[]
      engine?: string
      /** Optional verified billing/team scope id reported by the provider (never guessed). */
      scopeId?: string
    }
  | {
      status: 'error'
      kind: ExtensionSearchErrorKind
      message: string
      retryAfterMs?: number
      resetAt?: string
      scopeId?: string
    }

const MAX_RESULTS = 20
const MAX_TITLE_CHARS = 200
const MAX_URL_CHARS = 2048
const MAX_EXCERPT_CHARS = 4000
const MAX_PUBLISHED_AT_CHARS = 64
const MAX_ENGINE_CHARS = 64
const MAX_ERROR_MESSAGE_CHARS = 500
const MAX_SCOPE_ID_CHARS = 128
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000

/** Replaces any non-trivial secret values with `[redacted]` before text reaches logs, status or errors. */
export function scrubSearchSecrets(text: string, secrets?: readonly string[]): string {
  if (!text || !secrets?.length) return text
  let out = text
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 4) continue
    if (out.includes(secret)) out = out.split(secret).join('[redacted]')
  }
  return out
}

function validPublicResultUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_URL_CHARS) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    if (parsed.username || parsed.password) return undefined
    return parsed.toString().slice(0, MAX_URL_CHARS)
  } catch {
    return undefined
  }
}

function boundedLine(raw: unknown, maxChars: number, secrets?: readonly string[]): string {
  if (typeof raw !== 'string') return ''
  return scrubSearchSecrets(raw.replace(/[\r\n]+/g, ' ').trim(), secrets).slice(0, maxChars)
}

function boundedText(raw: unknown, maxChars: number, secrets?: readonly string[]): string {
  if (typeof raw !== 'string') return ''
  return scrubSearchSecrets(raw.replace(/\r/g, '').trim(), secrets).slice(0, maxChars)
}

/**
 * Validates and bounds an extension's `mousse/search/v1` response. Untrusted extension output is never forwarded
 * unchecked: malformed responses become a `transient` error and unsafe URLs are dropped.
 */
export function validateExtensionSearchOutcome(
  raw: unknown,
  maxResults: number,
  scrubSecrets?: readonly string[]
): ExtensionSearchOutcome {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'error', kind: 'transient', message: 'The search extension returned an invalid response.' }
  }
  const obj = raw as Record<string, unknown>
  if (obj.status === 'ok') {
    if (!Array.isArray(obj.results)) {
      return { status: 'error', kind: 'transient', message: 'The search extension returned an invalid result list.' }
    }
    const cap = Math.max(1, Math.min(MAX_RESULTS, Math.floor(maxResults) || 8))
    const results: ExtensionSearchResultItem[] = []
    for (const entry of obj.results) {
      if (results.length >= cap) break
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const row = entry as Record<string, unknown>
      const url = validPublicResultUrl(row.url)
      if (!url) continue
      const safeUrl = scrubSearchSecrets(url, scrubSecrets)
      const title = boundedLine(row.title, MAX_TITLE_CHARS, scrubSecrets)
      const excerpt = boundedText(row.excerpt, MAX_EXCERPT_CHARS, scrubSecrets)
      const publishedAt = boundedLine(row.publishedAt, MAX_PUBLISHED_AT_CHARS, scrubSecrets)
      results.push({
        title,
        url: safeUrl,
        excerpt,
        ...(publishedAt ? { publishedAt } : {})
      })
    }
    const engine = boundedLine(obj.engine, MAX_ENGINE_CHARS, scrubSecrets)
    const scopeId = boundedLine(obj.scopeId, MAX_SCOPE_ID_CHARS, scrubSecrets)
    return { status: 'ok', results, ...(engine ? { engine } : {}), ...(scopeId ? { scopeId } : {}) }
  }

  if (obj.status === 'error') {
    const kind: ExtensionSearchErrorKind =
      typeof obj.kind === 'string' && ERROR_KIND_SET.has(obj.kind) ? (obj.kind as ExtensionSearchErrorKind) : 'transient'
    const message =
      boundedLine(obj.message, MAX_ERROR_MESSAGE_CHARS, scrubSecrets) || 'The search extension failed.'
    const retryAfterMs =
      typeof obj.retryAfterMs === 'number' && Number.isFinite(obj.retryAfterMs) && obj.retryAfterMs >= 0
        ? Math.min(MAX_RETRY_AFTER_MS, Math.round(obj.retryAfterMs))
        : undefined
    const resetAt =
      typeof obj.resetAt === 'string' && Number.isFinite(Date.parse(obj.resetAt))
        ? new Date(Date.parse(obj.resetAt)).toISOString()
        : undefined
    const scopeId = boundedLine(obj.scopeId, MAX_SCOPE_ID_CHARS, scrubSecrets) || undefined
    return {
      status: 'error',
      kind,
      message,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(resetAt ? { resetAt } : {}),
      ...(scopeId ? { scopeId } : {})
    }
  }

  return { status: 'error', kind: 'transient', message: 'The search extension returned an unknown outcome.' }
}

/** Formats validated extension search results in the `Title:` / `URL:` shape that chat site cards parse. */
export function formatExtensionSearchResults(
  results: readonly ExtensionSearchResultItem[],
  maxChars: number
): string {
  if (results.length === 0) return 'No search results found. Please try a different query.'
  const blocks = results.map((item) => {
    const titleLine = item.title
      ? `Title: ${item.title}${item.publishedAt ? ` (${item.publishedAt})` : ''}`
      : item.publishedAt
        ? `Title: (${item.publishedAt})`
        : ''
    return [titleLine, `URL: ${item.url}`, item.excerpt].filter(Boolean).join('\n')
  })
  const gap = '\n\n---\n\n'
  const limit = Math.max(100, Math.floor(maxChars) || 10_000)
  let left = limit
  return blocks
    .map((block, index) => {
      const room = Math.max(1, Math.floor(left / (blocks.length - index)) - gap.length)
      const text = block.length > room ? `${block.slice(0, Math.max(1, room - 1))}…` : block
      left -= text.length + gap.length
      return text
    })
    .join(gap)
    .slice(0, limit)
}
