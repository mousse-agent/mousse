import { AppError, knownAppError } from '../../../shared/errors'
import { providerReportedError, usageLimitError } from '../../orchestrator/providerErrors'
import { googleAccountsUrl, VERIFICATION_REQUIRED_CODE } from '../../../shared/harness/verification'

/**
 * How a prompt that the agent answered counts for the turn (ACP `stopReason`). `end_turn`, an
 * answer with no reason and a reason Mousse does not know are a finished turn: an agent that
 * names its ending in its own words is not failed for it.
 */
export function promptStopOutcome(label: string, outcome: unknown): AppError | 'cancelled' | undefined {
  const reason = outcome && typeof outcome === 'object' ? (outcome as { stopReason?: unknown }).stopReason : undefined
  if (reason === 'cancelled') return 'cancelled'
  if (reason === 'refusal') return knownAppError({ code: 'acp_refusal', message: `${label} refused this request.` }, { category: 'denied', retryable: false })
  if (reason === 'max_tokens') return incomplete(label, 'it reached its token limit')
  if (reason === 'max_turn_requests') return incomplete(label, 'it reached its limit of model requests')
  return undefined
}

function incomplete(label: string, why: string): AppError {
  return knownAppError({ code: 'acp_incomplete_reply', message: `${label} stopped before it finished (${why}).` }, { category: 'unavailable', retryable: false })
}

/** The error a turn ends with when the agent cancelled the prompt itself; it reads as a stop, not a failure. */
export function agentCancelledError(label: string): Error {
  return Object.assign(new Error(`${label} cancelled the request.`), { name: 'AbortError' })
}

/** JSON-RPC's reserved error codes: an agent's answer that a request failed carries one of them. */
const RPC_ERROR_CODES = { min: -32768, max: -32000 }

/**
 * A request the agent answered with an error (a provider's refusal it passes on, `Internal error: API Error: 400 …`), as
 * the provider's status and message for the transcript. The text comes from the `data` the agent attached when the
 * message is only the SDK's label. Undefined for anything that is not the agent's answer (a closed connection, a stop).
 */
export function acpAgentError(error: unknown, provider?: string): AppError | undefined {
  if (!error || typeof error !== 'object' || error instanceof AppError) return undefined
  const { code, message, data } = error as { code?: unknown; message?: unknown; data?: unknown }
  if (typeof code !== 'number' || code < RPC_ERROR_CODES.min || code > RPC_ERROR_CODES.max) return undefined
  const label = typeof message === 'string' ? message.trim() : ''
  const attached = typeof data === 'string' ? data : data && typeof data === 'object' ? ['message', 'details', 'error'].map((key) => (data as Record<string, unknown>)[key]).find((value): value is string => typeof value === 'string' && value.trim() !== '') : undefined
  // The SDK's label alone (`Internal error`) says nothing: the agent's own text is in `data`.
  const text = attached && (!label || /^internal error\.?$/i.test(label)) ? attached : label || attached
  if (!text) return undefined
  const status = data && typeof data === 'object' ? [(data as { status?: unknown }).status, (data as { statusCode?: unknown }).statusCode].find((value): value is number => typeof value === 'number') : undefined
  return acpQuotaLimit(text, provider, error) ?? providerReportedError(text, { ...(status !== undefined ? { status } : {}), cause: error })
}

/** A wait this short is a rate limit the next attempt may clear, not a plan limit to pause for. */
const QUOTA_MIN_RESET_MS = 10_000

/** `Resets in 4h29m13s` (also days, and spaces between the parts) in milliseconds; undefined without one. */
function resetsInMs(text: string): number | undefined {
  const match = /\bresets? in\s+((?:\d+\s*[dhms]\s*)+)/i.exec(text)
  if (!match) return undefined
  const unit: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 }
  let total = 0
  for (const [, amount, part] of match[1]!.matchAll(/(\d+)\s*([dhms])/gi)) total += Number(amount) * unit[part!.toLowerCase()]!
  return total
}

/**
 * A plan quota an agent reports as its error, as Antigravity does (`RESOURCE_EXHAUSTED (code 429): Individual quota
 * reached. Please upgrade your subscription to increase your limits. Resets in 4h29m13s.`): a usage limit, so the run
 * pauses until the time it names, or an estimate when it names none. A reset only seconds away is left as the rate
 * limit it is. Undefined for any other text.
 */
export function acpQuotaLimit(text: string, provider: string | undefined, cause?: unknown, nowMs: number = Date.now()): AppError | undefined {
  if (!/\bRESOURCE_EXHAUSTED\b|\b429\b/.test(text)) return undefined
  return quotaLimit(text, provider, cause, nowMs)
}

/** The notice agy writes as its reply, or as the reply's last line, when the quota is used up (agy 1.5.13). */
const QUOTA_NOTICE = /(?:^|\n)[^\S\n]*(?:⚠\s*)?(Individual quota reached\b[^\n]*)\s*$/i

/** The quota notice that ends `reply` ("Individual quota reached. … Resets in 3h45m30s."), without its ⚠; undefined when none. */
export function quotaNotice(reply: string): string | undefined {
  return QUOTA_NOTICE.exec(reply)?.[1]?.trim()
}

/**
 * A prompt agy ended normally whose reply ends with its quota notice: never an answer. A usage limit as `acpQuotaLimit`
 * reads it; a reset only seconds away is a rate limit the next attempt may clear. Undefined for any other reply.
 */
export function acpQuotaReply(reply: string, provider: string | undefined, nowMs: number = Date.now()): AppError | undefined {
  const notice = quotaNotice(reply)
  if (!notice) return undefined
  return quotaLimit(notice, provider, undefined, nowMs) ?? providerReportedError(notice, { status: 429, ...(provider ? { provider } : {}) })
}

function quotaLimit(text: string, provider: string | undefined, cause: unknown, nowMs: number): AppError | undefined {
  const resetIn = resetsInMs(text)
  if (resetIn === undefined && !/\bquota (?:was )?reached\b|\busage limit\b/i.test(text)) return undefined
  if (resetIn !== undefined && resetIn <= QUOTA_MIN_RESET_MS) return undefined
  return usageLimitError({
    ...(provider ? { provider } : {}),
    ...(resetIn !== undefined ? { resetsAt: new Date(nowMs + resetIn).toISOString() } : {}),
    estimated: resetIn === undefined
  }, cause, { status: 429 })
}

/** The notice agy writes as its reply, or as the reply's last line, when Google asks to verify the account (agy 1.5). */
const VERIFICATION_NOTICE = /(?:^|\n)[^\S\n]*⚠️?[^\S\n]*Verification Required\s*$/i

/** Whether `reply` ends with agy's notice that Google asks to verify the account ("⚠ Verification Required"). */
export function verificationNotice(reply: string): boolean {
  return VERIFICATION_NOTICE.test(reply)
}

/**
 * The error a turn ends with when Google asks to verify the account (403 `VALIDATION_REQUIRED`): never an answer, and
 * not a sign-out, since signing in again does not clear it. `verifyUrl` is Google's page that does, when known; it is
 * in the message, for chats that show only text, and in `details.verifyUrl`, for a link.
 */
export function verificationRequiredError(label: string, provider: string | undefined, verifyUrl?: string): AppError {
  const message = verifyUrl
    ? `Google asks you to verify your ${label} account. Open the link to verify, then retry: ${verifyUrl}`
    : `Google asks you to verify your ${label} account. Sign in to that Google account in your browser and complete the verification Google asks for, then retry.`
  return knownAppError({
    code: VERIFICATION_REQUIRED_CODE,
    message,
    details: { ...(provider ? { provider } : {}), status: 403, ...(verifyUrl ? { verifyUrl } : {}) }
  }, { category: 'denied', retryable: false })
}

/**
 * A prompt agy ended normally whose reply ends with its verification notice: never an answer, the verification error.
 * `nativeError` reads why agy ended it from its own files (`AcpConnection.nativeError`), for Google's verify link; it is
 * read only for such a reply. Undefined for any other reply.
 */
export function acpVerificationReply(reply: string, label: string, provider: string | undefined, nativeError?: () => string | undefined): AppError | undefined {
  if (!verificationNotice(reply)) return undefined
  let url: string | undefined
  try {
    url = googleVerifyUrl(nativeError?.() ?? '')
  } catch {
    url = undefined
  }
  return verificationRequiredError(label, provider, url)
}

/**
 * Google's verify link in an error agy recorded (403 `PERMISSION_DENIED`, an `ErrorInfo` with reason
 * `VALIDATION_REQUIRED` and `metadata.validation_url`): the HTTP body is JSON inside the text. Only an https link to
 * Google's account pages is kept; undefined for anything else.
 */
export function googleVerifyUrl(text: string): string | undefined {
  if (!text.includes('VALIDATION_REQUIRED')) return undefined
  for (const match of text.matchAll(/\{\s*"error"\s*:/g)) {
    const json = balancedObject(text, match.index)
    if (!json) continue
    let body: unknown
    try {
      body = JSON.parse(json)
    } catch {
      continue
    }
    const details = (body as { error?: { details?: unknown } } | null)?.error?.details
    if (!Array.isArray(details)) continue
    for (const detail of details) {
      if (!detail || typeof detail !== 'object' || (detail as { reason?: unknown }).reason !== 'VALIDATION_REQUIRED') continue
      const url = googleAccountsUrl((detail as { metadata?: { validation_url?: unknown } }).metadata?.validation_url)
      if (url) return url
    }
  }
  return undefined
}

/** The JSON object that starts at `start` in `text`, by its balanced braces outside strings; undefined when it does not close. */
function balancedObject(text: string, start: number): string | undefined {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
    } else if (char === '"') inString = true
    else if (char === '{') depth += 1
    else if (char === '}' && --depth === 0) return text.slice(start, index + 1)
  }
  return undefined
}
