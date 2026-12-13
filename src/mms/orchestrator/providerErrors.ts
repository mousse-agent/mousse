import { AppError, createErrorProvider, normalizeAppError, redactSecrets, serializeAppError, type ErrorCategory, type ErrorInfo } from '../../shared/errors'
import { PROVIDER_LABELS } from '../../shared/pauseDisplay'

export const providerErrors = createErrorProvider({
  provider_effort_invalid: { category: 'invalid', retryable: false, message: 'Unknown reasoning effort. Check the model and effort settings.' },
  provider_effort_conflict: { category: 'invalid', retryable: false, message: 'Specify reasoning effort either in the model id or as effort, not both.' },
  provider_effort_unsupported: { category: 'invalid', retryable: false, message: 'The selected model does not support reasoning effort with these settings.' },
  provider_model_unknown: { category: 'invalid', retryable: false, message: 'Unknown model. Choose a configured model in Settings.' },
  provider_not_connected: { category: 'denied', retryable: false, message: 'The provider is not connected. Add or re-authenticate it in Settings.' },
  provider_auth_invalid: { category: 'denied', retryable: false, message: 'Provider authentication failed. Check your provider connection.' },
  provider_permission_denied: { category: 'denied', retryable: false, message: 'The provider denied this request. Check access to the selected model.' },
  provider_context_overflow: { category: 'invalid', retryable: false, message: 'The provider context window is full. Compact the conversation or start a new thread.' },
  provider_request_invalid: { category: 'invalid', retryable: false, message: 'The provider could not accept this request. Check the model and request settings.' },
  provider_quota_exceeded: { category: 'denied', retryable: false, message: 'The provider quota is exhausted. Check your billing or usage limits.' },
  provider_rate_limited: { category: 'unavailable', retryable: true, message: 'The provider is rate limiting requests. Please try again shortly.' },
  provider_usage_limit: { category: 'unavailable', retryable: false, message: 'The provider usage limit was reached.' },
  provider_app_limit: { category: 'unavailable', retryable: false, message: 'Codex limit for Mousse reached. Your plan may still have usage.' },
  provider_unavailable: { category: 'unavailable', retryable: true, message: 'The provider is temporarily unavailable. Please try again.' },
  provider_timeout: { category: 'timeout', retryable: true, message: 'The provider response timed out. Please try again.' },
  provider_cancelled: { category: 'cancelled', retryable: false, message: 'The provider request was cancelled.' },
  provider_retry_exhausted: { category: 'unavailable', retryable: false, message: 'The provider is still unavailable after its retries. Please try again later.' },
  provider_unknown: { category: 'internal', retryable: false, message: 'The provider request failed. Please try again or check your provider connection.' },
  provider_api_error: { category: 'unavailable', retryable: false, message: 'The provider returned an error.' }
})

/** How much of a provider's own error message is kept for the transcript. */
export const PROVIDER_MESSAGE_CHARS = 500
/** A runtime's report of a provider's refusal: `API Error: 400 <message or JSON body>` (Claude Code). */
const API_ERROR = /^API Error:\s*([1-5]\d{2})\b\s*([\s\S]*)$/
/**
 * How runtimes and SDKs put a provider's status before its message: Claude Code's `API Error: 400 …`, Codex's
 * `unexpected status 400 Bad Request: …, url: …`, Gemini's `[API Error: got status: 400 Bad Request. {…}]`, pi-ai's
 * `xai API error (400): …` and the SDKs' `400 …` or `HTTP 400: …`.
 */
const STATUS_FORMS = [
  API_ERROR,
  /^\[?API Error:\s*got status:\s*([1-5]\d{2})\b[^.{\n]*\.?\s*([\s\S]*?)\]?$/i,
  /^unexpected status ([1-5]\d{2})\b[^:\n]*:\s*([\s\S]*)$/i,
  /^[^\n():]{0,64}\berror \(([45]\d{2})\):\s*([\s\S]*)$/i,
  /^(?:HTTP\s+)?([45]\d{2})(?:\s*:|\s+|$)\s*([\s\S]*)$/
]
/** What Codex adds after the provider's message: the URL it called and the request id. */
const TRAILING_CONTEXT = /(?:,\s*(?:url|request id|cf-ray):\s*\S+)+\s*$/i

/**
 * OpenAI's error envelope with the status inside it, `{"error": {…}, "status": 400}`: how Codex reports a refusal of
 * `/v1/responses` it names no status for (`codexErrorInfo: "other"`). The body is the envelope, whose `error.message`
 * the transcript shows.
 */
function readStatusEnvelope(text: string): { status: number; body: string } | undefined {
  if (!text.startsWith('{')) return undefined
  try {
    const parsed = JSON.parse(text) as { error?: unknown; status?: unknown }
    const status = parsed?.status
    if (parsed?.error === undefined || typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 599) return undefined
    return { status, body: text }
  } catch {
    return undefined
  }
}

/** The status a runtime's or SDK's error text starts with, and the provider's text after it. */
export function readProviderStatus(text: string): { status: number; body: string } | undefined {
  const trimmed = text.trim()
  for (const form of STATUS_FORMS) {
    const match = form.exec(trimmed)
    if (match) return { status: Number(match[1]), body: match[2]!.replace(TRAILING_CONTEXT, '').trim() }
  }
  const envelope = readStatusEnvelope(trimmed)
  if (envelope) return envelope
  return undefined
}

/** Provider keys the shared redaction does not know: xAI (`xai-…`), Google (`AIza…`) and Cursor (`key_…`, `crsr_…`). */
const PROVIDER_KEYS = /\b(?:xai-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|(?:key|crsr)_[A-Za-z0-9_-]{16,})/g

/**
 * A provider's own error text as the transcript shows it: a JSON body gives its `error.message` (or `message`), and the
 * text is trimmed, its credentials removed (`secrets` too), its whitespace collapsed and cut at `PROVIDER_MESSAGE_CHARS`.
 */
export function providerMessageText(text: string, secrets?: Iterable<string>): string {
  let body = text.trim()
  const start = body.indexOf('{')
  if (start >= 0) {
    try {
      const parsed = JSON.parse(body.slice(start)) as { error?: unknown; message?: unknown }
      const error = parsed?.error
      const message = (error && typeof error === 'object' ? (error as { message?: unknown }).message : undefined) ?? parsed?.message ?? error
      if (typeof message === 'string' && message.trim()) body = message.trim()
    } catch {
      // Not JSON: the text is the message.
    }
  }
  body = redactSecrets(body, secrets).replace(PROVIDER_KEYS, '[redacted]').replace(/\s+/g, ' ').trim()
  return body.length > PROVIDER_MESSAGE_CHARS ? `${body.slice(0, PROVIDER_MESSAGE_CHARS - 1).trimEnd()}…` : body
}

/** The category of a provider's HTTP status. */
function statusCategory(status: number | undefined): ErrorCategory {
  if (status === undefined) return 'unavailable'
  return status === 401 || status === 403 ? 'denied' : status === 408 ? 'timeout' : status === 429 || status >= 500 ? 'unavailable' : 'invalid'
}

/**
 * The provider's own refusal as an error whose message is its status and its message (`400 · …`, see
 * `providerMessageText`), or the message alone when the runtime gave no status. The runtime already retried, so it is
 * not retryable unless `errorInfo` says so; `supportId` is the reference the transcript shows. `code` keeps a
 * classification the caller made (`provider_request_invalid`); the default is `provider_api_error`.
 */
export function providerStatusError(
  status: number | undefined,
  text: string,
  options: { provider?: string; code?: string; errorInfo?: ErrorInfo; cause?: unknown; secrets?: Iterable<string>; details?: Record<string, unknown> } = {}
): AppError {
  const body = providerMessageText(text, options.secrets)
  const message = status === undefined ? body || providerErrors.create('provider_api_error').message : body ? `${status} · ${body}` : String(status)
  return new AppError({
    code: options.code ?? 'provider_api_error',
    message,
    errorInfo: options.errorInfo ?? { category: statusCategory(status), retryable: false },
    details: { ...options.details, ...(options.provider ? { provider: options.provider } : {}), ...(status !== undefined ? { status } : {}), supportId: globalThis.crypto.randomUUID() }
  }, options.cause ?? new Error(text))
}

/**
 * The provider's own refusal, as a runtime reported it (`API Error: 400 …`), as an error whose message is the status
 * and the provider's message (`providerStatusError`). Undefined for any other text.
 */
export function providerApiError(text: string, provider?: string, details?: Record<string, unknown>): AppError | undefined {
  const match = API_ERROR.exec(text.trim())
  if (!match) return undefined
  return providerStatusError(Number(match[1]), match[2]!, { ...(provider ? { provider } : {}), ...(details ? { details } : {}) })
}

/** How an ACP SDK labels an agent's error: `Internal error: <the agent's text>`. */
const RPC_LABEL = /^\s*Internal error:\s*/i

/**
 * A failure a runtime reported in its own words (an agent's error, a run's end), as the transcript shows it: the status
 * the text starts with, or `status` when the runtime gave one, and the provider's message (`providerStatusError`).
 */
export function providerReportedError(text: string, options: { status?: number; provider?: string; cause?: unknown; secrets?: Iterable<string>; details?: Record<string, unknown> } = {}): AppError {
  const stripped = text.replace(RPC_LABEL, '')
  const read = readProviderStatus(stripped)
  const own = read && read.status >= 400 && (options.status === undefined || options.status === read.status) ? read : undefined
  const status = options.status !== undefined && options.status >= 400 ? options.status : own?.status
  return providerStatusError(status, own?.body ?? stripped, {
    ...(options.provider ? { provider: options.provider } : {}),
    ...(options.cause !== undefined ? { cause: options.cause } : {}),
    ...(options.secrets ? { secrets: options.secrets } : {}),
    ...(options.details ? { details: options.details } : {})
  })
}

export interface ProviderFailureResponse { status: number; retryAfter?: string }

/** A plan usage limit: which window was hit and when it resets (the provider's time, or an estimate). */
export interface UsageLimit {
  provider?: string
  /** ISO time the limit resets. */
  resetsAt?: string
  /** `resetsAt` is Mousse's estimate, not the provider's. */
  estimated: boolean
  /** The provider's name for the window, e.g. `five_hour`. */
  limitKind?: string
}

/** What a limit with no reported reset is assumed to last. */
export const USAGE_LIMIT_DEFAULT_ESTIMATE_MS = 5 * 60 * 60 * 1000
/** A reset further ahead than this is not believed. */
const USAGE_LIMIT_MAX_RESET_MS = 8 * 24 * 60 * 60 * 1000

export function estimatedReset(nowMs: number): string {
  return new Date(nowMs + USAGE_LIMIT_DEFAULT_ESTIMATE_MS).toISOString()
}

/** A reset this far past is a skewed clock or a reset that just happened, not a stale answer. */
const USAGE_LIMIT_RESET_TOLERANCE_MS = 5 * 60 * 1000
/** What a reset inside the tolerance becomes: shortly from now, so the continue turn is not sent before the provider has switched over. */
const USAGE_LIMIT_RESET_GRACE_MS = 30 * 1000

/**
 * A provider reset time (epoch seconds or ISO text) as ISO; undefined when unparseable, more than
 * 8 days ahead, or past by more than five minutes. A reset that passed within five minutes (the
 * limit just reset, or the local clock runs fast) becomes 30 seconds from now.
 */
export function boundedResetIso(epochSecondsOrIso: number | string | undefined, nowMs: number): string | undefined {
  const at = typeof epochSecondsOrIso === 'number' ? epochSecondsOrIso * 1000 : typeof epochSecondsOrIso === 'string' ? Date.parse(epochSecondsOrIso) : NaN
  if (!Number.isFinite(at) || at - nowMs > USAGE_LIMIT_MAX_RESET_MS || nowMs - at > USAGE_LIMIT_RESET_TOLERANCE_MS) return undefined
  return new Date(at > nowMs ? at : nowMs + USAGE_LIMIT_RESET_GRACE_MS).toISOString()
}

// The labels live with the pause wording the app shares; the failure text uses the same ones.
export { PROVIDER_LABELS }
const LIMIT_KIND_LABELS: Record<string, string> = {
  five_hour: '5-hour',
  seven_day: 'weekly',
  seven_day_opus: 'weekly Opus',
  seven_day_sonnet: 'weekly Sonnet',
  seven_day_overage_included: 'weekly',
  overage: 'extra usage'
}

function usageLimitMessage(limit: UsageLimit, nowMs: number): string {
  const who = limit.provider ? PROVIDER_LABELS[limit.provider] ?? limit.provider : 'The provider'
  const window = limit.limitKind ? LIMIT_KIND_LABELS[limit.limitKind] ?? limit.limitKind.replace(/_/g, ' ') : undefined
  const head = `${who}'s ${window ? `${window} ` : ''}usage limit was reached.`
  // Mousse's guess is not shown as a reset time.
  if (!limit.resetsAt || limit.estimated) return head
  const reset = new Date(limit.resetsAt)
  const sameDay = reset.toDateString() === new Date(nowMs).toDateString()
  const at = reset.toLocaleString([], { ...(sameDay ? {} : { weekday: 'short' }), hour: 'numeric', minute: '2-digit' })
  return `${head} It resets at ${at}.`
}

/**
 * The error for a usage limit. A missing, past or implausible reset becomes a 5-hour estimate.
 * `extra` carries the diagnostic details of the failure it came from (status, request id).
 */
export function usageLimitError(limit: UsageLimit, cause?: unknown, extra: Record<string, unknown> = {}): AppError {
  const nowMs = Date.now()
  const reported = limit.estimated ? undefined : boundedResetIso(limit.resetsAt, nowMs)
  const resolved: UsageLimit = { ...limit, resetsAt: reported ?? estimatedReset(nowMs), estimated: reported === undefined }
  const definition = providerErrors.create('provider_usage_limit')
  return new AppError({
    code: definition.code,
    message: usageLimitMessage(resolved, nowMs),
    errorInfo: definition.errorInfo,
    details: { ...extra, ...(resolved.provider ? { provider: resolved.provider } : {}), resetsAt: resolved.resetsAt, estimated: resolved.estimated, ...(resolved.limitKind ? { limitKind: resolved.limitKind } : {}) }
  }, cause)
}

/** OpenAI's code for the share of a ChatGPT plan that one app signed in with ChatGPT may use, used up. */
export const APP_LIMIT_CODE = 'subscription_sharing_usage_limit_exceeded'

/**
 * An app limit: the weekly share of a ChatGPT plan that ChatGPT gives Mousse (ChatGPT → Settings → Usage → App
 * limits) is used up, while the plan itself may still have usage. Read from OpenAI's code when it is passed on, else
 * from OpenAI's wording ("The ChatGPT user has reached their Subscription Sharing usage limit."), which Codex 0.162
 * sends as a dropped stream with no code. OpenAI says to infer neither an empty plan nor a reset time from it.
 */
export function isAppLimitText(...texts: Array<string | null | undefined>): boolean {
  return texts.some((text) => !!text && (text.includes(APP_LIMIT_CODE) || /subscription sharing usage limit/i.test(text)))
}

/**
 * A local proxy (e.g. CLIProxyAPI) put every account for the model on cooldown and answers with
 * 503 `auth_unavailable` / `no auth available`. Retrying immediately only hammers the cooldown.
 */
export function isAuthUnavailableText(...texts: Array<string | null | undefined>): boolean {
  return texts.some((text) => !!text && /\bauth_unavailable\b|\bno auth available\b/i.test(text))
}

/**
 * A gateway or 5xx refusal whose cause is the provider's own rate limit: a proxy in front of Claude answers 503
 * `auth_unavailable` with `last upstream error: rate_limit_error: This request would exceed your account's rate limit`.
 * That is a usage limit, not an outage, so the run pauses instead of failing on every try.
 */
export function isUpstreamRateLimitText(text: string | null | undefined): boolean {
  return !!text && (/last upstream error:\s*rate_limit_error/i.test(text) || (/rate_limit_error/.test(text) && /would exceed your account's rate limit/i.test(text)))
}

// Each unit is one `\s*\d+[hms]` with no overlapping repetition, so a malformed message cannot make the match slow.
const RESET_AFTER_TEXT = /\(reset after((?:\s*\d{1,9}[hms])+)\s*\)/i
const RETRY_AFTER_TEXT = /retry[- ]after[:\s]{1,8}(\d{1,9})\b/i
const UNIT_SECONDS: Record<string, number> = { h: 3600, m: 60, s: 1 }

/** The seconds a refusal's text says until its limit resets ("(reset after 1h2m)", "retry-after: 90"), if it says. */
export function resetSecondsInText(text: string): number | undefined {
  const after = RESET_AFTER_TEXT.exec(text)
  if (after) return [...after[1]!.matchAll(/(\d+)([hms])/gi)].reduce((sum, [, n, unit]) => sum + Number(n) * UNIT_SECONDS[unit!.toLowerCase()]!, 0)
  const retry = RETRY_AFTER_TEXT.exec(text)
  return retry ? Number(retry[1]) : undefined
}

/** The usage limit an upstream rate limit in a refusal's text stands for: its reset when the text names one, else an estimate. */
export function upstreamRateLimitError(text: string, provider: string | undefined, nowMs: number, cause?: unknown, extra: Record<string, unknown> = {}): AppError {
  const seconds = resetSecondsInText(text)
  const resetsAt = seconds !== undefined ? boundedResetIso(nowMs / 1000 + seconds, nowMs) : undefined
  return usageLimitError({ provider, ...(resetsAt ? { resetsAt } : {}), estimated: resetsAt === undefined }, cause, extra)
}

/**
 * OpenAI's capacity refusal (`turn_rate_limit_exceeded`: "Codex is at capacity, please try again later").
 * Not a personal ChatGPT plan usage limit, and not something tight in-turn retries can clear.
 */
export function isCapacityLimitText(...texts: Array<string | null | undefined>): boolean {
  return texts.some((text) => !!text && /\bturn_rate_limit_exceeded\b|\b(?:codex|model|service|server|system)\s+is\s+at\s+capacity\b/i.test(text))
}

/**
 * The error for an app limit: never a plan usage limit (no pause until a plan reset, the entry is not marked limited)
 * and never retried. OpenAI's wording stays on the cause, for the log.
 */
export function appLimitError(provider: string | undefined, cause?: unknown): AppError {
  return providerErrors.create('provider_app_limit', cause, provider ? { provider } : undefined)
}

/** The usage limit an error stands for, or undefined when it is anything else. */
export function readUsageLimit(error: unknown): UsageLimit | undefined {
  if (!(error instanceof AppError) || error.code !== 'provider_usage_limit') return undefined
  const details = error.details && typeof error.details === 'object' ? error.details as Record<string, unknown> : {}
  const resetsAt = typeof details.resetsAt === 'string' ? details.resetsAt : undefined
  return {
    ...(typeof details.provider === 'string' ? { provider: details.provider } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    estimated: details.estimated !== false || !resetsAt,
    ...(typeof details.limitKind === 'string' ? { limitKind: details.limitKind } : {})
  }
}

/** pi-ai AssistantMessage exposes only errorMessage; host captures allowlisted HTTP metadata. */
export function normalizeProviderError(error: unknown, provider?: string, response?: ProviderFailureResponse): AppError {
  if (error instanceof AppError) return error
  const shape = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown; headers?: { get?: (key: string) => string | null } } : undefined
  const text = typeof shape?.message === 'string' ? shape.message : typeof error === 'string' ? error : ''
  // A status at the start (`429: …`, `HTTP 503 …`), or after pi-ai's label on its Responses and Azure
  // APIs (`xai API error (400): …`, `Azure OpenAI API error (503): …`): without it a provider's
  // refusal would read as an unknown failure.
  const formattedStatus = /^\s*(?:HTTP\s+)?([45]\d{2})(?:\s*:|\s+)/.exec(text) ?? /^[^\n():]{0,64}\berror \(([45]\d{2})\):/i.exec(text)
  const status = typeof shape?.status === 'number' ? shape.status : typeof shape?.statusCode === 'number' ? shape.statusCode : response && response.status >= 400 ? response.status : formattedStatus ? Number(formattedStatus[1]) : undefined
  const code = typeof shape?.code === 'string' ? shape.code.toLowerCase() : ''
  const details = { ...(provider ? { provider } : {}), ...(status !== undefined ? { status } : {}) }
  // A refusal that has no path of its own (a pause, a sign-in, a retry, a compaction) shows the provider's status and
  // message, keeping its classification, instead of a fixed line.
  const refused = (classified: 'provider_permission_denied' | 'provider_request_invalid' | 'provider_api_error'): AppError => status !== undefined && text.trim()
    ? providerStatusError(status, readProviderStatus(text)?.body ?? text, { ...(provider ? { provider } : {}), code: classified, errorInfo: { category: statusCategory(status), retryable: false }, cause: error })
    : providerErrors.create(classified, error, details)
  if (shape?.name === 'AbortError' || /^(?:request (?:was )?aborted|cursor request aborted)/i.test(text)) return providerErrors.create('provider_cancelled', error, details)
  if (shape?.name === 'ProviderStreamStallError') return withRetryDelay(providerErrors.create('provider_timeout', error, details), shape?.headers?.get?.('retry-after') ?? response?.retryAfter, error)
  // Permanent classifications have precedence even if messages contain transport words.
  if (status === 401 || /authentication_error|invalid_api_key/.test(code) || /invalid (?:api key|auth|credential)|authentication (?:failed|required|error)|unauthorized|incorrect api key/i.test(text)) return providerErrors.create('provider_auth_invalid', error, details)
  if (status === 403 || /permission_denied/.test(code) || /permission denied|forbidden|access denied|denied by policy|refused by policy/i.test(text)) return refused('provider_permission_denied')
  if (isAppLimitText(text, code)) return appLimitError(provider, error)
  if (isUpstreamRateLimitText(text)) return upstreamRateLimitError(text, provider, Date.now(), error, details)
  if (isAuthUnavailableText(text, code)) return providerStatusError(status ?? 503, readProviderStatus(text)?.body ?? text, { ...(provider ? { provider } : {}), code: 'provider_unavailable', errorInfo: { category: 'unavailable', retryable: false }, cause: error })
  if (isCapacityLimitText(text, code)) return providerStatusError(status, readProviderStatus(text)?.body ?? text, { ...(provider ? { provider } : {}), code: 'provider_rate_limited', errorInfo: { category: 'unavailable', retryable: false }, cause: error })
  if (/hit your ChatGPT usage limit/i.test(text)) return usageLimitError({ provider, estimated: true }, error, details)
  if (/insufficient_quota|quota_exceeded|billing/.test(code) || /insufficient[_ ]quota|quota (?:exceeded|exhausted)|billing (?:limit|error)|credit balance|GoUsageLimitError|FreeUsageLimitError|monthly usage limit|available balance|out of budget/i.test(text)) return providerErrors.create('provider_quota_exceeded', error, details)
  if (/context(?:_|\s|-)*(?:window|length|limit)|maximum context|too many tokens|prompt is too long/i.test(text)) return providerErrors.create('provider_context_overflow', error, details)
  if ((status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) || /invalid_request|model_not_found/.test(code) || /invalid request|unknown model|model (?:not found|does not exist)/i.test(text)) return refused('provider_request_invalid')
  if (status === 429 || /rate_limit/.test(code) || /rate[_ ]limit|too many requests/i.test(text)) {
    const retryAfter = shape?.headers?.get?.('retry-after') ?? response?.retryAfter
    // A wait too long to retry in-turn is a usage limit; the server's time says when it resets.
    const seconds = retryAfterSeconds(retryAfter)
    if (seconds !== undefined && seconds > 10) return usageLimitError({ provider, resetsAt: new Date(Date.now() + seconds * 1000).toISOString(), estimated: false }, error, details)
    return withRetryDelay(providerErrors.create('provider_rate_limited', error, details), retryAfter, error)
  }
  if (status === 408 || /etimedout|timeout/.test(code) || /timed?\s*out|timeout/i.test(text)) return withRetryDelay(providerErrors.create('provider_timeout', error, details), shape?.headers?.get?.('retry-after') ?? response?.retryAfter, error)
  if (shape?.name === 'APIConnectionError' || (status !== undefined && [500, 502, 503, 504, 529].includes(status)) || /^(?:econnreset|econnrefused|econnaborted|enotfound|eai_again)$/.test(code) || /^connection (?:error|refused|lost)[.!]?(?:$|\s)|fetch failed|network error|websocket error|econn(?:reset|refused|aborted)|enotfound|eai_again|socket hang up|unable to connect|internal server error|temporarily unavailable|provider (?:is )?overloaded|\boverloaded(?:_error)?\b|\bapi_error\b|upstream (?:service )?error|codex error:.*retry your request/i.test(text)) return withRetryDelay(providerErrors.create('provider_unavailable', error, details), shape?.headers?.get?.('retry-after') ?? response?.retryAfter, error)
  if (status !== undefined && text.trim()) return refused('provider_api_error')
  const fallback = normalizeAppError(error, 'provider_unknown')
  return new AppError({ ...fallback, message: `${providerErrors.create('provider_unknown').message} Reference: ${(fallback.details as { supportId: string }).supportId}`, errorInfo: { category: 'internal', retryable: false } }, error)
}

/** A `retry-after` header (seconds or an HTTP date) as seconds from now; undefined when absent or unreadable. */
function retryAfterSeconds(raw: string | null | undefined): number | undefined {
  const seconds = raw ? (/^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : Math.max(0, (Date.parse(raw) - Date.now()) / 1000)) : undefined
  return seconds !== undefined && Number.isFinite(seconds) ? seconds : undefined
}

/** Honor server delay for every recognized transient HTTP failure. */
function withRetryDelay(result: AppError, raw: string | null | undefined, cause: unknown): AppError {
  const seconds = retryAfterSeconds(raw)
  if (seconds === undefined) return result
  const errorInfo = seconds > 10
    ? { ...result.errorInfo, retryable: false }
    : { ...result.errorInfo, retryAfterMs: seconds * 1000 }
  return new AppError({ ...serializeAppError(result), errorInfo }, cause)
}
