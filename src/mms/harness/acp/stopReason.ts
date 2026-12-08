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
const VERIFICATION_NOTICE = /(?:^|\n)[^\S\n]*\u26A0\uFE0F?[^\S\n]*Verification Required\s*$/i

/** The start of the notice's line up to its words: whitespace, the sign (either form), whitespace (`VERIFICATION_NOTICE`). */
const NOTICE_SIGN = /^[^\S\n]*\u26A0\uFE0F?[^\S\n]*/
const NOTICE_WORDS = 'verification required'

/**
 * Whether `line` (a reply's text from the start of a line to its end) is agy's notice, or may still become it as more is
 * written: the form `VERIFICATION_NOTICE` accepts, or any start of it, with any whitespace after the complete words.
 */
function mayBecomeNotice(line: string): boolean {
  const sign = NOTICE_SIGN.exec(line)
  if (!sign || !sign[0].includes('\u26A0')) return false
  const rest = line.slice(sign[0].length).toLowerCase()
  return NOTICE_WORDS.startsWith(rest) || (rest.startsWith(NOTICE_WORDS) && !rest.slice(NOTICE_WORDS.length).trim())
}

/**
 * Where the reply's text stops being safe to show while it streams. What follows the start of its last line with any
 * words in it waits when that line is, or may still become, agy's verification notice (trailing whitespace and line
 * breaks included); so does whitespace after the last line break, which the notice may follow. Nothing
 * `acpVerificationReply` would read as the notice is shown before the prompt ends.
 */
export function noticeTailStart(text: string, chunkStarts: readonly number[] = []): number {
  const end = text.trimEnd().length
  if (end === 0) return 0
  const start = text.lastIndexOf('\n', end - 1) + 1
  if (mayBecomeNotice(text.slice(start))) return start
  // A chunk that starts inside that line may be a steer's prompt's notice, written straight after the earlier prompt's
  // words before Mousse learns that prompt answered (`chunkStarts`, ascending).
  for (const at of chunkStarts) if (at > start && at < end && mayBecomeNotice(text.slice(at))) return at
  // Whitespace after the last line break may still be followed by the notice's sign.
  return end < text.length ? Math.max(end, text.lastIndexOf('\n') + 1) : text.length
}

/**
 * The error a turn ends with when Google asks to verify the account (403 `VALIDATION_REQUIRED`): never an answer, and
 * not a sign-out, since signing in again does not clear it. `verifyUrl`, Google's page that verifies it, is only in
 * `details.verifyUrl` (the transcript's and a bot's Verify account): the words reach logs and a bot's next prompt, and
 * the link carries a sign-in token.
 */
export function verificationRequiredError(label: string, provider: string | undefined, verifyUrl?: string): AppError {
  return knownAppError({
    code: VERIFICATION_REQUIRED_CODE,
    message: `Google asks you to verify the Google account ${label} uses. Verify it, then retry.`,
    details: { ...(provider ? { provider } : {}), status: 403, ...(verifyUrl ? { verifyUrl } : {}) }
  }, { category: 'denied', retryable: false })
}

/**
 * A prompt agy ended normally whose reply ends with its verification notice: never an answer, the verification error.
 * `nativeError` reads why agy ended it from its own files (`AcpConnection.nativeError`), for Google's verify link; it is
 * read only for such a reply. A reply that is the notice alone is the error on its own word; a notice after other text
 * is one only when agy's record says Google refused the prompt for verification (an answer may quote the notice last).
 * Undefined for any other reply.
 */
export function acpVerificationReply(reply: string, label: string, provider: string | undefined, nativeError?: () => string | undefined): AppError | undefined {
  const notice = VERIFICATION_NOTICE.exec(reply)
  if (!notice) return undefined
  let refusal: { url?: string } | undefined
  try {
    refusal = googleValidationRefusal(nativeError?.() ?? '')
  } catch {
    refusal = undefined
  }
  if (reply.slice(0, notice.index).trim() && !refusal) return undefined
  return verificationRequiredError(label, provider, refusal?.url)
}

/**
 * Google's refusal for verification in an error agy recorded: the HTTP body (JSON inside the text) is a 403 (status
 * `PERMISSION_DENIED` when it names one) whose `error.details` has a detail typed
 * `type.googleapis.com/google.rpc.ErrorInfo` with reason `VALIDATION_REQUIRED`. `url` is its `metadata.validation_url` when that
 * is an https link to Google's account pages. Undefined when the text holds no such refusal (the words alone, anywhere
 * in the text, are not one).
 */
export function googleValidationRefusal(text: string): { url?: string } | undefined {
  if (!text.includes('VALIDATION_REQUIRED')) return undefined
  let found: { url?: string } | undefined
  for (const match of text.matchAll(/\{\s*"error"\s*:/g)) {
    const json = balancedObject(text, match.index)
    if (!json) continue
    let body: unknown
    try {
      body = JSON.parse(json)
    } catch {
      continue
    }
    // Google's 403: the code, and its status when the body names one.
    const error = (body as { error?: { code?: unknown; status?: unknown; details?: unknown } } | null)?.error
    if (error?.code !== 403 || (error.status !== undefined && error.status !== 'PERMISSION_DENIED')) continue
    const details = error.details
    if (!Array.isArray(details)) continue
    for (const detail of details) {
      if (!detail || typeof detail !== 'object') continue
      const { reason, '@type': type, metadata } = detail as { reason?: unknown; '@type'?: unknown; metadata?: { validation_url?: unknown } }
      if (reason !== 'VALIDATION_REQUIRED' || type !== 'type.googleapis.com/google.rpc.ErrorInfo') continue
      const url = googleAccountsUrl(metadata?.validation_url)
      if (url) return { url }
      found ??= {}
    }
  }
  return found
}

/** Google's verify link in an error agy recorded (`googleValidationRefusal`); undefined for anything else. */
export function googleVerifyUrl(text: string): string | undefined {
  return googleValidationRefusal(text)?.url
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
