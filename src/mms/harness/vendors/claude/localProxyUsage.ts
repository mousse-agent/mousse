import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import type { LimitResetOutcome, ProviderUsage, ProviderUsageWindow, UsageAccount, UsagePlanCredits, UsageProxyKeyResult, UsageProxyState, UsageResets, UseLimitResetResponse } from '../../../../shared/providerAuth'
import type { RateLimitSnapshot, RateLimitWindow } from '../codex/protocol'
import { snapshotPlan, usageWindows } from '../codex/rateLimits'
import { claudeLimitWindows, claudeResetGrants } from './usage'

/**
 * Plan limits of a sign-in that runs through a local CLI-to-API proxy (CLIProxyAPI): when Claude
 * Code's base URL, or the base URL of the provider a Codex entry runs on, points at one on this
 * computer or the private network, its management API lists the proxy's sign-ins. Claude and
 * ChatGPT (Codex) sign-ins are read the same way; {@link ProxyVendor} holds what differs: which
 * listed sign-ins count, the usage request the proxy sends for each, and how its reply reads.
 * Each listed Claude sign-in carries the limits Claude sent on the last
 * reply it served (`quota.signals`): the 5-hour and weekly limits. Each sign-in is also read on its
 * own, with the proxy's own credential (`api-call` with `$TOKEN$`), for what only that read reports
 * (weekly limits per model, limit resets): once a quarter hour while its listing is recent, every
 * few minutes otherwise, and never while Anthropic asks the proxy to wait. Mousse never sees those
 * credentials; it needs only the management key the user set in Claude's environment. Nothing
 * here runs for any other address.
 */

export const LOCAL_PROXY_SOURCE = 'via local proxy'
export const PROXY_LIMITS_UNAVAILABLE = 'Limits unavailable (proxy)'
/** Where the management key is read from: Claude's environment and settings, first one set wins. */
export const PROXY_KEY_VARIABLES = ['CLIPROXY_MANAGEMENT_KEY', 'CLI_PROXY_API_MANAGEMENT_KEY', 'MANAGEMENT_PASSWORD'] as const
/** What CLIProxyAPI answers on `GET /`. */
const PROXY_ROOT_MESSAGE = 'CLI Proxy API Server'
/** The account usage the proxy reads for a Claude sign-in (the request its own control panel sends). */
const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
/** The plan usage the proxy reads for a ChatGPT (Codex) sign-in: the numbers Codex's `/status` shows. */
const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
/** A ChatGPT sign-in's banked resets, one by one, and where one is used: the requests the Codex CLI itself sends. */
const CODEX_RESETS_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits'
const CODEX_RESET_CONSUME_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume'
/** The agent the proxy's own control panel sends for that read: ChatGPT may answer a browser's with a challenge. */
const CODEX_USAGE_AGENT = 'codex_cli_rs/0.76.0 (Debian 13.0.0; x86_64) WindowsTerminal'
export const PROXY_DETECT_TIMEOUT_MS = 1_500
export const PROXY_READ_TIMEOUT_MS = 5_000
/** The longest a whole read may take, every sign-in included, whether or not the caller set a limit. */
export const PROXY_TOTAL_TIMEOUT_MS = 10_000
const MAX_BODY_BYTES = 256 * 1024
/** A bound on what one reading lists, far above any real proxy; it never decides which sign-ins show. */
const MAX_ACCOUNTS = 32
const DETECT_CACHE_MS = 60_000
/** How old the limits a listing carries may be and still stand for the sign-in without asking Anthropic. */
export const OBSERVED_FRESH_MS = 30 * 60_000
/** How long a sign-in's own usage read is reused before it is asked again. */
export const ACCOUNT_READ_REUSE_MS = 5 * 60_000
/**
 * How long a sign-in's own read is reused while its listing has recent limits. The listing covers
 * the 5-hour and weekly windows; this read adds what only it reports: weekly limits per model and
 * limit resets.
 */
export const MODEL_LIMITS_REUSE_MS = 15 * 60_000
/**
 * How long a sign-in is not asked again after a read that failed other than with a 429 (expired,
 * a server error, no answer). Under the usage page's 5-minute refresh, so the next one asks.
 */
export const FAILED_READ_WAIT_MS = 4 * 60_000
/** How old a sign-in's last good read may be and still stand in when a newer one fails. */
export const KNOWN_READ_MAX_MS = 60 * 60_000
/** How far ahead of this computer's clock a listing's time may be and still count as recent. */
export const LISTING_CLOCK_AHEAD_MS = 5 * 60_000
/** How long a sign-in is not asked again after a 429: at least this, longer when `Retry-After` says so. */
export const RATE_LIMIT_WAIT_MS = 2 * 60_000
/** The longest wait a `Retry-After` can set. */
const MAX_RATE_LIMIT_WAIT_MS = 30 * 60_000

export type ProxyFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal; redirect: 'manual' }) => Promise<{ status: number; text(): Promise<string> }>

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/**
 * A literal loopback, private, shared (100.64.0.0/10: carrier NAT and Tailscale's private network),
 * link-local or unique-local address, or exactly `localhost` (which the
 * system resolves from its hosts file). No other name counts, not even `*.localhost`: a name a DNS
 * server answers could point anywhere, and could change between the check and the request.
 */
export function isLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost') return true
  const kind = isIP(host)
  if (kind === 4) {
    const [a, b] = host.split('.').map(Number) as [number, number]
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)
  }
  if (kind === 6) {
    if (host === '::1') return true
    // An IPv4 address mapped into IPv6, dotted (`::ffff:127.0.0.1`) or in hex as a URL writes it (`::ffff:7f00:1`).
    const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host)
    if (dotted) return isLocalHost(dotted[1]!)
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
    if (hex) {
      const high = parseInt(hex[1]!, 16)
      const low = parseInt(hex[2]!, 16)
      return isLocalHost(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`)
    }
    return /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)
  }
  return false
}

/** The origin of `baseUrl` when it is an http(s) address on this computer or the private network. */
export function localProxyOrigin(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined
  let url: URL
  try {
    url = new URL(baseUrl.trim())
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (url.username || url.password) return undefined
  return isLocalHost(url.hostname) ? url.origin : undefined
}

/**
 * The platform's fetch, reading at most {@link MAX_BODY_BYTES} of a reply: a longer one is dropped
 * without being read to its end, so a local server cannot fill the daemon's memory.
 */
export const cappedFetch: ProxyFetch = async (url, init) => {
  const response = await fetch(url, init)
  return {
    status: response.status,
    async text() {
      const reader = response.body?.getReader()
      if (!reader) return ''
      const chunks: Uint8Array[] = []
      let size = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > MAX_BODY_BYTES) {
          await reader.cancel().catch(() => undefined)
          throw new Error('Reply too large')
        }
        chunks.push(value)
      }
      return Buffer.concat(chunks).toString('utf8')
    }
  }
}

async function request(fetchImpl: ProxyFetch, url: string, init: { method: string; headers: Record<string, string>; body?: string }, timeoutMs: number, signal?: AbortSignal): Promise<{ status: number; body: unknown }> {
  // A caller that already gave up sends nothing.
  signal?.throwIfAborted()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const cancel = () => controller.abort()
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    // Never follows a redirect: the key goes to the checked address only.
    const response = await fetchImpl(url, { ...init, signal: controller.signal, redirect: 'manual' })
    const text = await response.text()
    if (text.length > MAX_BODY_BYTES) return { status: response.status, body: undefined }
    try {
      return { status: response.status, body: JSON.parse(text) as unknown }
    } catch {
      return { status: response.status, body: undefined }
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}

/** Whether CLIProxyAPI answers at `origin` (its root says so); any failure or other answer is no. */
export async function detectCliProxy(origin: string, fetchImpl: ProxyFetch, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<boolean> {
  try {
    const { status, body } = await request(fetchImpl, `${origin}/`, { method: 'GET', headers: { Accept: 'application/json' } }, options.timeoutMs ?? PROXY_DETECT_TIMEOUT_MS, options.signal)
    return status === 200 && isRecord(body) && body.message === PROXY_ROOT_MESSAGE
  } catch {
    return false
  }
}

export interface ProxyAccount {
  /** The credential's own id in the proxy (else its auth index): the only thing two entries are deduped by. */
  id: string
  authIndex: string
  label?: string
  /** A ChatGPT sign-in's workspace (`id_token.chatgpt_account_id`), sent with its usage read so that plan answers. */
  accountId?: string
  /** `active`: its usage is read; `disabled` in the proxy, or an `api_key` with no plan limits: shown, not read. */
  state: 'active' | 'disabled' | 'api_key'
  /** The proxy lists it as a Claude subscription sign-in (an OAuth seat), not only as not an API key. */
  oauth?: true
  /**
   * The proxy marks this sign-in as failing (`status: "error"`, e.g. a refresh that got
   * `invalid_grant`): its message, or a generic one. Its last limits are stale and not shown.
   */
  failure?: string
  /**
   * The proxy marks this sign-in as failing because Claude answered `rate_limit_error`: it hit a
   * limit, but its sign-in still works, so its limits are read as usual. When none can be read, it
   * shows {@link LIMIT_REACHED} rather than the proxy's raw message.
   */
  limitReached?: true
  /** The limits Claude sent on the last reply this sign-in served through the proxy, when the proxy lists them. */
  observed?: ObservedLimits
}
/** A Claude sign-in in the proxy's listing. */
export type ProxyClaudeAccount = ProxyAccount

/** Claude's limit headers from one reply (`anthropic-ratelimit-unified-*`, prefix dropped, lower case) and when it came. */
export interface ObservedLimits {
  at: number
  signals: Record<string, string>
}

const SIGNAL_PREFIX = 'anthropic-ratelimit-unified-'

/** The `quota` a listing entry carries (`{ observed_at, signals }`), when it holds any of Claude's limit headers. */
function observedLimits(value: unknown): ObservedLimits | undefined {
  if (!isRecord(value) || !isRecord(value.signals) || typeof value.observed_at !== 'string') return undefined
  const at = Date.parse(value.observed_at)
  if (!Number.isFinite(at)) return undefined
  const signals: Record<string, string> = {}
  for (const [name, raw] of Object.entries(value.signals).slice(0, 64)) {
    const key = name.toLowerCase()
    if (typeof raw === 'string' && raw.length <= 64 && key.startsWith(SIGNAL_PREFIX)) signals[key.slice(SIGNAL_PREFIX.length)] = raw.trim()
  }
  return Object.keys(signals).length ? { at, signals } : undefined
}

/** The overall windows Claude's limit headers describe: the 5-hour and the weekly one. */
const OBSERVED_WINDOWS = [['five_hour', '5h'], ['seven_day', '7d']] as const

/** A header time: Unix seconds (or milliseconds), or a date. */
function headerTime(raw: string | undefined): number {
  if (!raw) return Number.NaN
  if (/^\d{1,13}(\.\d+)?$/.test(raw)) {
    const value = Number(raw)
    return value > 1e12 ? value : value * 1000
  }
  return raw.length <= 64 ? Date.parse(raw) : Number.NaN
}

/**
 * Observed limit headers in the shape of Claude's account usage reply (`five_hour`, `seven_day`,
 * utilization in percent), so they show like a read of their own. A window whose reset time has
 * passed shows as unused: it reset after the reply that reported it.
 */
export function observedClaudeLimits(observed: ObservedLimits, now: number): Record<string, unknown> | undefined {
  const limits: Record<string, unknown> = {}
  for (const [id, name] of OBSERVED_WINDOWS) {
    const text = observed.signals[`${name}-utilization`]
    // A fraction of the window (0.37 is 37 %); a little over 1 when a limit was passed.
    if (!text || !/^\d+(\.\d+)?$/.test(text) || Number(text) > 1.5) continue
    const reset = headerTime(observed.signals[`${name}-reset`])
    if (Number.isFinite(reset) && reset <= now) {
      limits[id] = { utilization: 0 }
      continue
    }
    limits[id] = { utilization: Math.min(100, Math.round(Number(text) * 10_000) / 100), ...(Number.isFinite(reset) ? { resets_at: new Date(reset).toISOString() } : {}) }
  }
  return Object.keys(limits).length ? limits : undefined
}

/** How a listing names a Claude subscription sign-in (`account_type`). */
const OAUTH_SEAT = /^(oauth|claude[._-]?ai|subscription)$/i

/**
 * What differs between the kinds of sign-in a proxy reads usage for: which listed sign-ins are
 * this kind, the usage request the proxy sends for one (`$TOKEN$` stands for its credential), and
 * how that reply reads. Everything else (detection, the key, the listing, reuse, waits, failures)
 * is the same for every kind.
 */
export interface ProxyVendor {
  id: 'claude' | 'codex'
  /** The listing's `provider` (or `type`) of this kind's sign-ins. */
  provider: RegExp
  call(account: ProxyAccount): { url: string; header: Record<string, string> }
  windows(body: Record<string, unknown>): ProviderUsageWindow[]
  resets(body: Record<string, unknown>): UsageResets | undefined
  plan(body: Record<string, unknown>): string | undefined
  credits(body: Record<string, unknown>): UsagePlanCredits | undefined
  /**
   * A second read some replies need, sent the same way with the same credential, and merged into the
   * usage reply (ChatGPT's banked resets, listed one by one only there). A failed one changes nothing.
   */
  details?: { url: string; wanted(body: Record<string, unknown>): boolean; merge(body: Record<string, unknown>, details: Record<string, unknown>): Record<string, unknown> }
  /** The listing carries the limits of the last reply each sign-in served (`quota.signals`): Claude only. */
  observed: boolean
}

export const CLAUDE_PROXY: ProxyVendor = {
  id: 'claude',
  provider: /^(claude|anthropic|claude[-_](code|oauth))$/i,
  call: () => ({ url: CLAUDE_USAGE_URL, header: { Authorization: 'Bearer $TOKEN$', Accept: 'application/json', 'anthropic-beta': 'oauth-2025-04-20' } }),
  windows: claudeLimitWindows,
  resets: claudeResetGrants,
  plan: () => undefined,
  credits: () => undefined,
  observed: true
}

/** One window of ChatGPT's usage reply (`used_percent`, `limit_window_seconds`, `reset_at` in Unix seconds). */
function codexWindow(value: unknown): RateLimitWindow | null {
  if (!isRecord(value) || typeof value.used_percent !== 'number' || !Number.isFinite(value.used_percent)) return null
  const seconds = value.limit_window_seconds
  const reset = value.reset_at
  return {
    usedPercent: value.used_percent,
    windowDurationMins: typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds / 60) : null,
    resetsAt: typeof reset === 'number' && Number.isFinite(reset) ? reset : null
  }
}

/**
 * ChatGPT's usage reply as the snapshot Codex itself reports (`account/rateLimits/read`), so its
 * windows are named by their length and read like the Codex card's own: a plan with only a weekly
 * limit sends it as the primary window.
 */
export function codexUsageSnapshot(body: Record<string, unknown>): RateLimitSnapshot | undefined {
  const limit = body.rate_limit
  if (!isRecord(limit)) return undefined
  return { primary: codexWindow(limit.primary_window), secondary: codexWindow(limit.secondary_window), planType: typeof body.plan_type === 'string' ? body.plan_type : null }
}

/** A time ChatGPT sends: Unix seconds (or milliseconds), or an ISO date; as ISO, else undefined. */
function isoTime(value: unknown): string | undefined {
  const at = typeof value === 'number' && Number.isFinite(value) && value > 0 ? (value > 1e12 ? value : value * 1000) : typeof value === 'string' && value.length <= 64 ? Date.parse(value) : Number.NaN
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined
}

/**
 * ChatGPT's banked resets: how many are available (`rate_limit_reset_credits.available_count`, which
 * counts even when the list is cut short) and, when the details read listed them, each available
 * one's id, title, type (`codex_rate_limits` as Codex names it, `codexRateLimits`) and expiry.
 */
export function codexResets(body: Record<string, unknown>): UsageResets | undefined {
  const summary = body.rate_limit_reset_credits
  if (!isRecord(summary)) return undefined
  const count = summary.available_count
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > 1_000) return undefined
  const text = (value: unknown, max: number) => (typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : undefined)
  const credits = (Array.isArray(summary.credits) ? summary.credits : []).slice(0, 20).flatMap((item) => {
    if (!isRecord(item) || item.status !== 'available') return []
    const id = text(item.id, 256)
    const title = text(item.title, 120)
    const type = text(item.reset_type, 64)?.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())
    const expiresAt = isoTime(item.expires_at)
    return [{ ...(id ? { id } : {}), ...(title ? { title } : {}), ...(type ? { type } : {}), status: 'available', ...(expiresAt ? { expiresAt } : {}) }]
  })
  return { available: count, ...(credits.length ? { credits } : {}) }
}

/**
 * ChatGPT's credit balance (`credits`), as Codex's `/status` shows it: unlimited, else the balance in
 * whole credits while the account has credits (`has_credits`), or that it has some when the balance
 * is not sent. An account without credits has none to show.
 */
export function codexCredits(body: Record<string, unknown>): UsagePlanCredits | undefined {
  const credits = body.credits
  if (!isRecord(credits)) return undefined
  if (credits.unlimited === true) return { unlimited: true }
  if (credits.has_credits !== true) return undefined
  const balance = credits.balance
  const raw = typeof balance === 'number' ? balance : typeof balance === 'string' && balance.trim() && balance.length <= 64 ? Number(balance.trim()) : Number.NaN
  return Number.isFinite(raw) ? { balance: Math.round(raw) } : {}
}

export const CODEX_PROXY: ProxyVendor = {
  id: 'codex',
  provider: /^codex$/i,
  call: (account) => ({
    url: CODEX_USAGE_URL,
    header: { Authorization: 'Bearer $TOKEN$', Accept: 'application/json', 'User-Agent': CODEX_USAGE_AGENT, ...(account.accountId ? { 'Chatgpt-Account-Id': account.accountId } : {}) }
  }),
  windows: (body) => usageWindows(codexUsageSnapshot(body)),
  resets: codexResets,
  plan: (body) => snapshotPlan(codexUsageSnapshot(body)),
  credits: codexCredits,
  // The usage reply only counts the banked resets; each one's title and expiry come from their own list.
  details: {
    url: CODEX_RESETS_URL,
    wanted: (body) => isRecord(body.rate_limit_reset_credits) && typeof body.rate_limit_reset_credits.available_count === 'number' && body.rate_limit_reset_credits.available_count > 0,
    merge: (body, details) => (Array.isArray(details.credits) && isRecord(body.rate_limit_reset_credits)
      ? { ...body, rate_limit_reset_credits: { ...body.rate_limit_reset_credits, credits: details.credits } }
      : body)
  },
  observed: false
}

/** A ChatGPT workspace id as a listing gives it; anything else is not sent. */
const ACCOUNT_ID = /^[\w-]{1,128}$/

/** Every Claude sign-in in the proxy's credential list (see {@link proxyAccounts}). */
export function claudeProxyAccounts(value: unknown): ProxyClaudeAccount[] {
  return proxyAccounts(value, CLAUDE_PROXY)
}

/**
 * Every sign-in of `vendor`'s kind in the proxy's credential list (`{ files: [...] }`,
 * `{ credentials: [...] }` or a bare list): active, disabled or an API key, each once by its
 * credential id. None is left out.
 */
export function proxyAccounts(value: unknown, vendor: ProxyVendor): ProxyAccount[] {
  const list = Array.isArray(value) ? value : isRecord(value) ? (value.files ?? value.credentials) : undefined
  if (!Array.isArray(list)) return []
  const accounts: ProxyAccount[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!isRecord(item)) continue
    const provider = [item.provider, item.type].find((entry): entry is string => typeof entry === 'string')
    if (!provider || !vendor.provider.test(provider.trim())) continue
    const index = item.auth_index ?? item.authIndex
    const authIndex = typeof index === 'number' && Number.isFinite(index) ? String(index) : typeof index === 'string' ? index.trim() : ''
    if (!authIndex || authIndex.length > 128) continue
    const ownId = typeof item.id === 'string' && item.id.trim() && item.id.length <= 256 ? item.id.trim() : authIndex
    if (seen.has(ownId)) continue
    seen.add(ownId)
    const label = [item.email, item.label, item.account].find((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0 && entry.length <= 128)
    const kind = [item.account_type, item.auth_type, item.accountType].find((entry): entry is string => typeof entry === 'string') ?? ''
    const state = item.disabled === true || item.status === 'disabled' ? 'disabled' : /api[_-]?key/i.test(kind) ? 'api_key' : 'active'
    const failing = state === 'active' && item.status === 'error'
    const limitReached = failing && rateLimitMessage(item.status_message)
    const failure = failing && !limitReached ? failureText(item.status_message) : undefined
    const observed = vendor.observed && !failure ? observedLimits(item.quota) : undefined
    const oauth = state === 'active' && OAUTH_SEAT.test(kind.trim())
    const workspace = isRecord(item.id_token) ? item.id_token.chatgpt_account_id : undefined
    const accountId = typeof workspace === 'string' && ACCOUNT_ID.test(workspace.trim()) ? workspace.trim() : undefined
    accounts.push({ id: ownId, authIndex, state, ...(oauth ? { oauth: true as const } : {}), ...(label ? { label: label.trim() } : {}), ...(accountId ? { accountId } : {}), ...(failure ? { failure } : {}), ...(limitReached ? { limitReached: true as const } : {}), ...(observed ? { observed } : {}) })
    if (accounts.length >= MAX_ACCOUNTS) break
  }
  return accounts
}

/** What a sign-in that hit its limit shows when none of its limits can be read. */
export const LIMIT_REACHED = 'Limit reached'

/** The longest proxy message read for a `rate_limit_error`; a longer one is not parsed. */
const MAX_STATUS_MESSAGE = 8 * 1024

/**
 * Whether the proxy's message for a failing sign-in is Claude's `rate_limit_error` (the sign-in hit
 * a limit, its token still works): Claude's error JSON (`{ type: "error", error: { type:
 * "rate_limit_error" } }`), also after a prefix such as `429 `, or that error named in plain text.
 * Read whole, before {@link failureText} shortens it. A sign-in or permission failure never counts.
 */
export function rateLimitMessage(message: unknown): boolean {
  if (typeof message !== 'string' || !message.trim() || message.length > MAX_STATUS_MESSAGE) return false
  const text = message.trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1)) as unknown
      if (isRecord(parsed)) {
        const type = isRecord(parsed.error) ? parsed.error.type : parsed.type
        if (typeof type === 'string') return type === 'rate_limit_error'
      }
    } catch {
      // Not JSON after all: read as text.
    }
  }
  if (/invalid_grant|invalid grant|authentication_error|permission_error|unauthori[sz]ed|forbidden|\b40[13]\b/i.test(text)) return false
  return /\brate_limit_error\b|would exceed your account's rate limit/i.test(text)
}

/** A short, single-line form of the proxy's message for a failing sign-in. */
function failureText(message: unknown): string {
  const text = typeof message === 'string' ? message.replace(/\s+/g, ' ').trim() : ''
  if (!text) return 'Sign-in failed in proxy'
  return text.length > 80 ? `${text.slice(0, 79)}…` : text
}

/** An upstream answer: its status, its body, and on a 429 how long it asked to wait when it said. */
export interface UpstreamReply {
  status: number
  body: unknown
  retryAfterMs?: number
}

/** `Retry-After` from an `api-call` reply's headers (`{ name: [values] }`), in seconds or as a date. */
function retryAfter(header: unknown, now: number): number | undefined {
  if (!isRecord(header)) return undefined
  const entry = Object.entries(header).find(([name]) => name.toLowerCase() === 'retry-after')?.[1]
  const raw = Array.isArray(entry) ? entry[0] : entry
  if (typeof raw !== 'string' || raw.length > 64) return undefined
  const text = raw.trim()
  if (/^\d+$/.test(text)) return Number(text) * 1000
  const at = Date.parse(text)
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined
}

/** The upstream answer inside an `api-call` reply (`{ status_code, header, body }`, the body as text or JSON). */
export function proxyApiCallBody(value: unknown, now: number = Date.now()): UpstreamReply | undefined {
  if (!isRecord(value) || typeof value.status_code !== 'number') return undefined
  const wait = value.status_code === 429 ? retryAfter(value.header, now) : undefined
  const status = value.status_code
  let body: unknown = value.body
  if (typeof body === 'string') {
    if (body.length > MAX_BODY_BYTES) return { status, body: undefined, ...(wait !== undefined ? { retryAfterMs: wait } : {}) }
    try {
      body = JSON.parse(body) as unknown
    } catch {
      body = undefined
    }
  }
  return { status, body, ...(wait !== undefined ? { retryAfterMs: wait } : {}) }
}

/** One account's windows in a flat list: told apart by the account's label when there are several. */
export function accountWindows(windows: readonly ProviderUsageWindow[], account: ProxyAccount, index: number, several: boolean): ProviderUsageWindow[] {
  const name = account.label ?? `account ${index + 1}`
  return windows.map((window) => several ? { ...window, id: `${index}:${window.id}`, label: `${window.label} · ${name}` } : window)
}

/**
 * Windows from a read that is not this moment's: one whose reset time has passed shows as unused
 * (it reset since). Extra usage is not a window that resets.
 */
function agedWindows(windows: readonly ProviderUsageWindow[], now: number): ProviderUsageWindow[] {
  return windows.map((window) => {
    const reset = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN
    if (window.id === 'extra_usage' || !(reset <= now)) return window
    const unused = { ...window, remainingPercent: 100 }
    delete unused.resetsAt
    return unused
  })
}

/**
 * One sign-in's group on the usage page: its own windows, or why it has none. `upstream` is the
 * account usage reply the proxy relayed (undefined when the proxy itself did not answer).
 */
export function proxyClaudeAccount(account: ProxyAccount, index: number, upstream: { status: number; body: unknown } | undefined, vendor: ProxyVendor = CLAUDE_PROXY): UsageAccount {
  const group = { id: account.id, label: account.label ?? `Account ${index + 1}` }
  if (account.state === 'disabled') return { ...group, windows: [], problem: 'Disabled in proxy' }
  if (account.state === 'api_key') return { ...group, windows: [], problem: 'API key · no plan limits' }
  if (account.failure) return { ...group, windows: [], problem: account.failure }
  // A sign-in the proxy saw hit its limit, with no limits to show: that it hit one, not why the read failed.
  const unread = (problem: string): UsageAccount => ({ ...group, windows: [], problem: account.limitReached ? LIMIT_REACHED : problem })
  if (!upstream) return unread('Not reachable')
  // A 403 on a sign-in that hit its limit says only that its token may not read usage: it still serves.
  if (upstream.status === 401 || (upstream.status === 403 && !account.limitReached)) return { ...group, windows: [], problem: 'Sign-in expired' }
  if (upstream.status === 429) return unread('Rate limited')
  if (upstream.status !== 200) return unread("Couldn't read limits")
  const body = isRecord(upstream.body) ? upstream.body : undefined
  const windows = body ? vendor.windows(body) : []
  const resets = body ? vendor.resets(body) : undefined
  const plan = body ? vendor.plan(body) : undefined
  const planCredits = body ? vendor.credits(body) : undefined
  return windows.length ? { ...group, windows, ...(resets ? { resets } : {}), ...(plan ? { plan } : {}), ...(planCredits ? { planCredits } : {}) } : unread('No limits reported')
}

export type ProxyUsage = Pick<ProviderUsage, 'status' | 'windows' | 'message' | 'source' | 'proxy' | 'accounts' | 'resets' | 'plan' | 'planCredits'>

/** `host:port` of a proxy origin, as the usage page shows it. */
export function proxyAddress(origin: string): string {
  return new URL(origin).host
}

export interface ProxyUsageOptions {
  /** The base URL the provider runs on: Claude Code's (environment and settings), or a Codex entry's provider. */
  baseUrl: string | undefined
  /** The management key: from Claude's environment, else the one saved in Mousse for this origin. */
  managementKey: string | undefined
  /** Where `managementKey` came from (default `environment`). */
  keySource?: 'environment' | 'saved'
  fetch?: ProxyFetch
  signal?: AbortSignal
  timeouts?: { detectMs?: number; readMs?: number; totalMs?: number }
  /** Reuse a credential listing from the last few seconds (a page reading the sign-ins one by one). */
  reuseListing?: boolean
  now?: () => number
}

const detected = new Map<string, { at: number; proxy: boolean }>()

/** Forgets earlier detections, listings and sign-in reads (tests). */
export function resetLocalProxyDetection(): void {
  detected.clear()
  listings.clear()
  accountReads.clear()
  seatReadings.clear()
  seatReads.clear()
}

async function isProxy(origin: string, options: ProxyUsageOptions, fetchImpl: ProxyFetch): Promise<boolean> {
  const now = options.now?.() ?? Date.now()
  const cached = detected.get(origin)
  if (cached && now - cached.at < DETECT_CACHE_MS) return cached.proxy
  const proxy = await detectCliProxy(origin, fetchImpl, { timeoutMs: options.timeouts?.detectMs, signal: options.signal })
  // A read the caller gave up on found nothing out: the next one asks again.
  if (!options.signal?.aborted) detected.set(origin, { at: now, proxy })
  return proxy
}

/** Tries the current management API's path and, when that one is not there, the older one. */
async function management(fetchImpl: ProxyFetch, origin: string, key: string, paths: [v8: string, v0: string], init: { method: string; body?: string }, options: ProxyUsageOptions) {
  const headers: Record<string, string> = { Accept: 'application/json', Authorization: `Bearer ${key}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) }
  const timeoutMs = options.timeouts?.readMs ?? PROXY_READ_TIMEOUT_MS
  const first = await request(fetchImpl, `${origin}/v8/management${paths[0]}`, { ...init, headers }, timeoutMs, options.signal)
  if (first.status !== 404) return first
  return request(fetchImpl, `${origin}/v0/management${paths[1]}`, { ...init, headers }, timeoutMs, options.signal)
}

/** A detected proxy with a key and its Claude sign-ins, ready to read each one's usage. */
interface ProxyReading {
  vendor: ProxyVendor
  origin: string
  key: string
  proxy: UsageProxyState
  fetchImpl: ProxyFetch
  reads: ProxyUsageOptions
  /** The caller's own signal, without the read's deadline: only this one gives a read up. */
  callerSignal?: AbortSignal
  accounts: ProxyAccount[]
  now: number
  unavailable: (message?: string, problem?: UsageProxyState['problem']) => ProxyUsage
}

/** How long a credential listing is reused, so a page reading accounts one by one lists them once. */
const LISTING_REUSE_MS = 10_000
/** The last listing per kind and proxy origin, with the key it was read with: reused only for that key, then dropped. */
const listings = new Map<string, { at: number; key: string; accounts: ProxyAccount[] }>()

/**
 * The first steps of every read: the proxy is there, has a key, and lists its sign-ins of
 * `vendor`'s kind. Undefined when the base URL is not a local CLIProxyAPI; a `ProxyUsage` when it
 * cannot go on.
 */
async function openProxy(options: ProxyUsageOptions, vendor: ProxyVendor = CLAUDE_PROXY): Promise<ProxyReading | ProxyUsage | undefined> {
  const origin = localProxyOrigin(options.baseUrl)
  if (!origin) return undefined
  const fetchImpl = options.fetch ?? cappedFetch
  if (!(await isProxy(origin, options, fetchImpl))) return undefined
  const key = options.managementKey?.trim()
  const proxy: UsageProxyState = { address: proxyAddress(origin), key: key ? options.keySource ?? 'environment' : 'none' }
  const unavailable = (message: string = PROXY_LIMITS_UNAVAILABLE, problem?: UsageProxyState['problem']): ProxyUsage =>
    ({ status: 'unavailable', windows: [], message, source: LOCAL_PROXY_SOURCE, proxy: problem ? { ...proxy, problem } : proxy })
  if (!key) return unavailable(`${PROXY_LIMITS_UNAVAILABLE}. Set ${PROXY_KEY_VARIABLES[0]} to show them.`)
  const deadline = AbortSignal.timeout(options.timeouts?.totalMs ?? PROXY_TOTAL_TIMEOUT_MS)
  const reads: ProxyUsageOptions = { ...options, signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline }
  const now = options.now?.() ?? Date.now()
  for (const [listed, listing] of listings) if (now - listing.at >= LISTING_REUSE_MS) listings.delete(listed)
  const listingId = `${vendor.id}\n${origin}`
  const cached = options.reuseListing ? listings.get(listingId) : undefined
  const callerSignal = options.signal
  if (cached && cached.key === key) return { vendor, origin, key, proxy, fetchImpl, reads, callerSignal, accounts: cached.accounts, now, unavailable }
  try {
    const listed = await management(fetchImpl, origin, key, ['/credentials', '/auth-files'], { method: 'GET' }, reads)
    if (listed.status === 401 || listed.status === 403) return unavailable(PROXY_LIMITS_UNAVAILABLE, 'rejected')
    if (listed.status !== 200) return unavailable()
    const accounts = proxyAccounts(listed.body, vendor)
    // The seats Claude Code serves with, for Claude's own checks: only its sign-ins say that.
    if (vendor.id === 'claude') seatReadings.set(origin, { at: now, seats: proxySeats(accounts) })
    if (!accounts.length) return unavailable()
    listings.set(listingId, { at: now, key, accounts })
    return { vendor, origin, key, proxy, fetchImpl, reads, callerSignal, accounts, now, unavailable }
  } catch {
    return unavailable(PROXY_LIMITS_UNAVAILABLE, 'unreachable')
  }
}

/**
 * What the Claude sign-ins a proxy serves with are, from its listing: all subscription (OAuth)
 * seats, all API keys, or a mix (with any seat the listing does not name as either). Disabled
 * sign-ins serve nothing and do not count. Undefined when none is listed.
 */
export type ProxySeats = 'subscription' | 'api_key' | 'mixed'

export function proxySeats(accounts: readonly ProxyAccount[]): ProxySeats | undefined {
  const serving = accounts.filter((account) => account.state !== 'disabled')
  if (!serving.length) return undefined
  if (serving.every((account) => account.oauth)) return 'subscription'
  if (serving.every((account) => account.state === 'api_key')) return 'api_key'
  return 'mixed'
}

/** What each proxy origin's last listing said about its seats (any read: the usage page's or `readLocalProxySeats`). */
const seatReadings = new Map<string, { at: number; seats: ProxySeats | undefined }>()
const seatReads = new Map<string, Promise<void>>()

/**
 * The seats the last listing of the local proxy `baseUrl` points at showed, and when it was read;
 * undefined when Mousse has not listed it (or the base URL is not a local proxy). Reads nothing.
 */
export function listedProxySeats(baseUrl: string | undefined): { at: number; seats: ProxySeats | undefined } | undefined {
  const origin = localProxyOrigin(baseUrl)
  return origin ? seatReadings.get(origin) : undefined
}

/**
 * Lists the local proxy's Claude sign-ins (one management call, no Anthropic call), reusing a
 * listing from the last few seconds, and returns `listedProxySeats` after it. Reads at the same time
 * share one request. Nothing is sent unless the base URL is a CLIProxyAPI on this computer or the
 * private network and a management key is set.
 */
export async function readLocalProxySeats(options: ProxyUsageOptions): Promise<{ at: number; seats: ProxySeats | undefined } | undefined> {
  const origin = localProxyOrigin(options.baseUrl)
  if (!origin) return undefined
  let reading = seatReads.get(origin)
  if (!reading) {
    reading = openProxy({ ...options, reuseListing: true }).then(() => undefined, () => undefined)
    seatReads.set(origin, reading)
    void reading.finally(() => {
      if (seatReads.get(origin) === reading) seatReads.delete(origin)
    })
  }
  await reading
  return seatReadings.get(origin)
}

/**
 * Each sign-in's own usage read, per proxy and sign-in: the last read that reported limits, the
 * last attempt of any outcome (which sets when the next one may go), and the read in flight that
 * later callers join. Kept only for the key it was read with.
 */
interface AccountReadState {
  key: string
  /** `at` on this computer's clock; `listedAt`: the listing's time when it was made, on the proxy's clock. */
  good?: { at: number; reply: UpstreamReply; listedAt?: number }
  /** The last finished attempt: `reply` is undefined when the proxy did not answer; `waitMs` until the next. */
  last?: { at: number; reply?: UpstreamReply; ok: boolean; waitMs: number }
  inFlight?: Promise<{ reply?: UpstreamReply; aborted?: true }>
}
const accountReads = new Map<string, AccountReadState>()

/** A usage reply that reports at least one limit: only such a read replaces the last good one. */
function reportsLimits(vendor: ProxyVendor, reply: UpstreamReply | undefined): boolean {
  return reply !== undefined && reply.status === 200 && isRecord(reply.body) && vendor.windows(reply.body).length > 0
}

/** A window entry of Claude's account usage that holds a number. */
function usableWindow(value: unknown): boolean {
  return isRecord(value) && typeof value.utilization === 'number' && Number.isFinite(value.utilization)
}

/**
 * The limits shown for a sign-in: everything from its own read, with the 5-hour and weekly
 * windows from the listing where the listing is newer or the read has no number for them.
 */
function mergedLimits(read: Record<string, unknown> | undefined, listed: Record<string, unknown> | undefined, listedNewer: boolean): Record<string, unknown> | undefined {
  if (!listed) return read
  if (!read) return listed
  const limits = { ...read }
  for (const [id] of OBSERVED_WINDOWS) {
    const fromRead = !listedNewer && usableWindow(read[id])
    if (!fromRead && listed[id] !== undefined) limits[id] = listed[id]
  }
  return limits
}

/** Asks the sign-in's provider (Anthropic, ChatGPT) for its usage through the proxy's `api-call`. */
async function askAccountUsage(reading: ProxyReading, account: ProxyAccount): Promise<{ reply?: UpstreamReply; aborted?: true }> {
  const { vendor } = reading
  const call = { auth_index: account.authIndex, method: 'GET', ...vendor.call(account) }
  const send = (body: object) => management(reading.fetchImpl, reading.origin, reading.key, ['/requests/api-call', '/api-call'], { method: 'POST', body: JSON.stringify(body) }, reading.reads)
  try {
    const answer = await send(call)
    const reply = answer.status === 200 ? proxyApiCallBody(answer.body, reading.now) : undefined
    const details = vendor.details
    if (reply && details && reply.status === 200 && isRecord(reply.body) && details.wanted(reply.body)) {
      // Only adds to the reply: a details read that fails, or a caller giving up on it, keeps the reply as it is.
      const listed = await send({ ...call, url: details.url }).then((more) => (more.status === 200 ? proxyApiCallBody(more.body, reading.now) : undefined), () => undefined)
      if (listed?.status === 200 && isRecord(listed.body)) reply.body = details.merge(reply.body, listed.body)
    }
    return reply ? { reply } : {}
  } catch {
    // Given up by the caller: not an attempt. The read's own deadline is one: it did not answer.
    return reading.callerSignal?.aborted ? { aborted: true } : {}
  }
}

/**
 * One sign-in's usage. Its own read goes at most once a quarter hour while its listing has recent
 * limits, every few minutes otherwise; after a failed read it waits a few minutes, after a 429 as
 * long as Anthropic asks. Reads at the same time share one request. What shows is that read with
 * the listing's 5-hour and weekly numbers where the listing is newer (on the proxy's own clock) or
 * the read has none; weekly limits per model and resets come from the read. When a read fails,
 * the last limits known stand in: an older read for an hour at most, its windows past their reset
 * shown unused. A 401 says the sign-in expired whatever the listing says; a 403 only without
 * recent listed limits, and never for a sign-in the proxy says hit its limit, since a token may
 * serve requests and still not be allowed to read usage.
 */
async function readProxyAccount(reading: ProxyReading, account: ProxyAccount, index: number): Promise<UsageAccount> {
  const { now, vendor } = reading
  const group = (upstream: { status: number; body: unknown } | undefined) => proxyClaudeAccount(account, index, upstream, vendor)
  // A disabled sign-in or an API key has no plan limits to read: it is listed, not asked.
  // A sign-in the proxy marks as failing is not asked either: its token cannot read usage, and any
  // limits known for it are stale (often reported full) and would distort the totals. One that only
  // hit a limit (`limitReached`) is not failing: it is read like any other, so its real limits show.
  if (account.state !== 'active' || account.failure) return group(undefined)
  const listedAt = account.observed?.at
  const observed = account.observed ? observedClaudeLimits(account.observed, now) : undefined
  // A listing stamped well ahead of this computer's clock has an age no one can tell: not recent.
  const listingAge = listedAt === undefined ? Number.NaN : now - listedAt
  const observedFresh = observed !== undefined && listingAge <= OBSERVED_FRESH_MS && listingAge >= -LISTING_CLOCK_AHEAD_MS

  const id = `${vendor.id}\n${reading.origin}\n${account.id}`
  let state = accountReads.get(id)
  if (!state || state.key !== reading.key) accountReads.set(id, (state = { key: reading.key }))

  /** The last good read (an hour old at most) with the listing; `aged` when that read is not this moment's. */
  const known = (aged: boolean): UsageAccount | undefined => {
    const good = state.good && now - state.good.at <= KNOWN_READ_MAX_MS ? state.good : undefined
    const listedNewer = good !== undefined && listedAt !== undefined && listedAt > (good.listedAt ?? good.at)
    const limits = mergedLimits(good && isRecord(good.reply.body) ? good.reply.body : undefined, observed, listedNewer)
    if (!limits) return undefined
    const shown = group({ status: 200, body: limits })
    return aged ? { ...shown, windows: agedWindows(shown.windows, now) } : shown
  }
  /** After a read that failed; `failed` is undefined when the proxy did not answer. */
  const afterFailure = (failed: UpstreamReply | undefined): UsageAccount => {
    if (failed?.status === 401 || (failed?.status === 403 && !observedFresh && !account.limitReached)) return group(failed)
    return known(true) ?? group(failed)
  }
  const answer = (reply: UpstreamReply | undefined): UsageAccount => (reportsLimits(vendor, reply) ? known(false) ?? afterFailure(reply) : afterFailure(reply))

  const { last } = state
  if (last) {
    const waitMs = last.ok ? (observedFresh ? MODEL_LIMITS_REUSE_MS : ACCOUNT_READ_REUSE_MS) : last.waitMs
    if (now - last.at < waitMs) return last.ok ? known(true) ?? afterFailure(last.reply) : afterFailure(last.reply)
  }
  if (state.inFlight) {
    const joined = await state.inFlight
    // The read joined was given up by its caller: this one asks for itself.
    if (!joined.aborted) return answer(joined.reply)
  }
  const asking = askAccountUsage(reading, account)
  state.inFlight = asking
  let result: Awaited<typeof asking>
  try {
    result = await asking
  } finally {
    if (state.inFlight === asking) state.inFlight = undefined
  }
  const { reply } = result
  if (result.aborted) return known(true) ?? group(undefined)
  const ok = reportsLimits(vendor, reply)
  if (ok && reply) state.good = { at: now, reply, ...(listedAt !== undefined ? { listedAt } : {}) }
  const waitMs = ok ? 0 : reply?.status === 429 ? Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.max(RATE_LIMIT_WAIT_MS, reply.retryAfterMs ?? 0)) : FAILED_READ_WAIT_MS
  state.last = { at: now, ok, waitMs, ...(reply ? { reply } : {}) }
  return answer(reply)
}

/** The Claude limits a local proxy reads for its Claude sign-ins (see {@link readLocalProxyUsage}). */
export function readLocalProxyClaudeUsage(options: ProxyUsageOptions): Promise<ProxyUsage | undefined> {
  return readLocalProxyUsage(options, CLAUDE_PROXY)
}

/** The ChatGPT plan limits a local proxy reads for its Codex sign-ins (see {@link readLocalProxyUsage}). */
export function readLocalProxyCodexUsage(options: ProxyUsageOptions): Promise<ProxyUsage | undefined> {
  return readLocalProxyUsage(options, CODEX_PROXY)
}

/**
 * The limits a local proxy reads for its sign-ins of `vendor`'s kind, or undefined when the base
 * URL is not a CLIProxyAPI on this computer or the private network (the caller keeps its own
 * answer then). A proxy that cannot tell (no key, refused, no such sign-in, no numbers) is
 * "Limits unavailable". The sign-ins are read together, not one after another.
 */
export async function readLocalProxyUsage(options: ProxyUsageOptions, vendor: ProxyVendor): Promise<ProxyUsage | undefined> {
  const reading = await openProxy(options, vendor)
  if (!reading || !('accounts' in reading && 'key' in reading)) return reading as ProxyUsage | undefined
  const { accounts, proxy, unavailable } = reading
  const several = accounts.length > 1
  const groups = await Promise.all(accounts.map((account, index) => readProxyAccount(reading, account, index)))
  if (groups.every((group) => group.problem === 'Not reachable') && accounts.some((account) => account.state === 'active'))
    return unavailable(PROXY_LIMITS_UNAVAILABLE, 'unreachable')
  // The flat windows (labelled by account when there are several) serve text readers; the page groups by account.
  const windows = groups.flatMap((group, index) => accountWindows(group.windows, accounts[index]!, index, several))
  if (!windows.length) return several ? { ...unavailable(), accounts: groups } : unavailable()
  // One sign-in: its resets, plan and credits go on the card itself.
  const single = !several ? groups[0] : undefined
  return {
    status: 'available', windows, source: LOCAL_PROXY_SOURCE, proxy,
    ...(several ? { accounts: groups } : {}),
    ...(single?.resets ? { resets: single.resets } : {}),
    ...(single?.plan ? { plan: single.plan } : {}),
    ...(single?.planCredits ? { planCredits: single.planCredits } : {})
  }
}

/**
 * The proxy's Claude sign-ins before any usage is read, for a page that fills them in one by one:
 * each active one `pending`, a disabled one or an API key already with its note. Undefined unless
 * the proxy has several sign-ins (then the caller reads the provider whole).
 */
export async function previewLocalProxyClaudeAccounts(options: ProxyUsageOptions): Promise<ProxyUsage | undefined> {
  const reading = await openProxy({ ...options, reuseListing: true })
  if (!reading || !('key' in reading) || reading.accounts.length < 2) return undefined
  const accounts = reading.accounts.map((account, index): UsageAccount => (account.state === 'active'
    ? { id: account.id, label: account.label ?? `Account ${index + 1}`, windows: [], pending: true }
    : proxyClaudeAccount(account, index, undefined)))
  return { status: 'available', windows: [], source: LOCAL_PROXY_SOURCE, proxy: reading.proxy, accounts }
}

/** One proxy sign-in's group, by its credential id; undefined when the proxy no longer lists it. */
export async function readLocalProxyClaudeAccount(options: ProxyUsageOptions, accountId: string): Promise<UsageAccount | undefined> {
  const reading = await openProxy({ ...options, reuseListing: true })
  if (!reading || !('key' in reading)) return undefined
  const index = reading.accounts.findIndex((account) => account.id === accountId)
  if (index < 0) return undefined
  return readProxyAccount(reading, reading.accounts[index]!, index)
}

/** How ChatGPT answers using a reset (`code`), as the usage page names it. */
const RESET_OUTCOMES: Readonly<Record<string, LimitResetOutcome>> = { reset: 'reset', nothing_to_reset: 'nothingToReset', no_credit: 'noCredit', already_redeemed: 'alreadyRedeemed' }

/**
 * Uses one of a ChatGPT sign-in's banked resets through the local proxy (`api-call` with the
 * proxy's credential), the request the Codex CLI sends: the reset named, else the one ChatGPT
 * picks. `requestId` names this attempt, so ChatGPT never spends two for it. Only a proxy with one
 * ChatGPT sign-in in use can say whose reset it is; any other answer throws, saying why. The
 * sign-in's next usage read asks ChatGPT again.
 */
export async function useLocalProxyCodexReset(options: ProxyUsageOptions, creditId: string | undefined, requestId: string = randomUUID()): Promise<UseLimitResetResponse> {
  const reading = await openProxy(options, CODEX_PROXY)
  if (!reading) throw new Error('Proxy not detected')
  if (!('key' in reading)) throw new Error(reading.proxy?.key === 'none' ? 'Enter the proxy key first' : reading.proxy?.problem === 'rejected' ? 'Proxy key rejected' : 'Proxy not reachable')
  const active = reading.accounts.filter((account) => account.state === 'active')
  if (active.length !== 1) throw new Error(active.length ? 'Several ChatGPT sign-ins in the proxy' : 'No ChatGPT sign-in in the proxy')
  const account = active[0]!
  const { header } = CODEX_PROXY.call(account)
  const call = {
    auth_index: account.authIndex,
    method: 'POST',
    url: CODEX_RESET_CONSUME_URL,
    header: { ...header, 'Content-Type': 'application/json' },
    data: JSON.stringify({ redeem_request_id: requestId, ...(creditId ? { credit_id: creditId } : {}) })
  }
  const answer = await management(reading.fetchImpl, reading.origin, reading.key, ['/requests/api-call', '/api-call'], { method: 'POST', body: JSON.stringify(call) }, reading.reads)
  // Whatever happened, the limits are read again next time.
  accountReads.delete(`${CODEX_PROXY.id}
${reading.origin}
${account.id}`)
  const upstream = answer.status === 200 ? proxyApiCallBody(answer.body, reading.now) : undefined
  if (!upstream) throw new Error("The proxy couldn't send the reset")
  if (upstream.status === 401 || upstream.status === 403) throw new Error('ChatGPT refused the reset')
  if (upstream.status !== 200) throw new Error(`ChatGPT couldn't use the reset (${upstream.status})`)
  const outcome = isRecord(upstream.body) && typeof upstream.body.code === 'string' ? RESET_OUTCOMES[upstream.body.code] : undefined
  if (!outcome) throw new Error('Unknown answer from ChatGPT')
  return { outcome }
}

/**
 * Whether the proxy Claude Code's base URL points at accepts `key`: one management call, nothing
 * read beyond its status. Only a local or private CLIProxyAPI is ever sent the key.
 */
export async function checkProxyKey(options: { baseUrl: string | undefined; key: string; fetch?: ProxyFetch; signal?: AbortSignal; timeoutMs?: number }): Promise<UsageProxyKeyResult> {
  const origin = localProxyOrigin(options.baseUrl)
  const key = options.key.trim()
  if (!origin || !key) return { ok: false, reason: 'no_proxy' }
  const fetchImpl = options.fetch ?? cappedFetch
  const read: ProxyUsageOptions = { baseUrl: options.baseUrl, managementKey: key, ...(options.signal ? { signal: options.signal } : {}), timeouts: { readMs: options.timeoutMs ?? PROXY_READ_TIMEOUT_MS } }
  try {
    if (!(await isProxy(origin, read, fetchImpl))) return { ok: false, reason: 'no_proxy' }
    const { status } = await management(fetchImpl, origin, key, ['/credentials', '/auth-files'], { method: 'GET' }, read)
    if (status === 200) return { ok: true }
    return { ok: false, reason: status === 401 || status === 403 ? 'rejected' : 'unreachable' }
  } catch {
    return { ok: false, reason: 'unreachable' }
  }
}
