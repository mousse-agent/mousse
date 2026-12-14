import { AppError, knownAppError } from '../../../shared/errors'
import { providerReportedError, providerStatusError, usageLimitError } from '../../orchestrator/providerErrors'
import { VERIFICATION_REQUIRED_CODE } from '../../../shared/harness/verification'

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

/**
 * The notice agy writes as its reply's last line when a model request failed mid-turn, then ends the prompt normally
 * (agy 1.5.30, `\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n`): the sign, Google's status name, its
 * HTTP code and Google's message. The sign starts its line: an indented one is a quote in a code block.
 */
const ERROR_NOTICE = /(?:^|\n)⚠️?[^\S\n]*([A-Z][A-Z_]*) \(code ([45]\d{2})\):[^\S\n]*([^\n]*?)\s*$/

/**
 * A prompt agy ended normally whose reply ends with its notice that a model request failed: never an answer (a bot would
 * post it as its reply), the provider's failure, with its status and message. A spent quota in that form pauses the run
 * as `acpQuotaLimit` reads it. A notice quoted inside a line is an answer. Undefined for any other reply.
 */
export function acpErrorNoticeReply(reply: string, provider: string | undefined, nowMs: number = Date.now()): AppError | undefined {
  const match = ERROR_NOTICE.exec(reply)
  if (!match) return undefined
  const [, name, code, message] = match
  const text = `${name} (code ${code}): ${message}`
  return acpQuotaLimit(text, provider, undefined, nowMs) ?? providerStatusError(Number(code), message || name!, { ...(provider ? { provider } : {}), cause: new Error(text) })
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

/**
 * agy's notice when Google asks to verify the account (agy 1.5), as a prompt's whole reply once trimmed: the sign
 * (either form), then "Verification Required".
 */
const VERIFICATION_NOTICE = /^\u26A0\uFE0F?[^\S\n]*Verification Required$/i

/** The notice's start up to its words: the sign (either form), then whitespace (`VERIFICATION_NOTICE`). */
const NOTICE_SIGN = /^\u26A0\uFE0F?[^\S\n]*/
const NOTICE_WORDS = 'verification required'

/**
 * Whether a prompt's whole reply so far may still be agy's notice alone (`acpVerificationReply`): once trimmed, it is
 * empty, or a start of a form the detector accepts, or one of those forms. Held while it streams, it never shows as an
 * answer; a reply with any other words is an answer, never held.
 */
export function mayBeNoticeReply(reply: string): boolean {
  const trimmed = reply.trim()
  if (!trimmed) return true
  // The sign's emoji form comes in two code units: its first alone may still become it.
  const sign = NOTICE_SIGN.exec(trimmed)
  if (!sign) return false
  const rest = trimmed.slice(sign[0].length).toLowerCase()
  return NOTICE_WORDS.startsWith(rest) || rest === NOTICE_WORDS
}

/**
 * The error a turn ends with when Google asks to verify the account (403 `VALIDATION_REQUIRED`): never an answer, and
 * not a sign-out, since signing in again does not clear it.
 */
export function verificationRequiredError(label: string, provider: string | undefined): AppError {
  return knownAppError({
    code: VERIFICATION_REQUIRED_CODE,
    message: `Google asks you to verify the Google account ${label} uses. Open ${label} or sign in to that account in your browser, complete Google's check, then retry.`,
    details: { ...(provider ? { provider } : {}), status: 403 }
  }, { category: 'denied', retryable: false })
}

/**
 * A prompt agy ended normally whose whole reply, trimmed, is its verification notice ("⚠ Verification Required"): never
 * an answer, the verification error. A notice after other words is an answer that quotes it. Undefined for any other reply.
 */
export function acpVerificationReply(reply: string, label: string, provider: string | undefined): AppError | undefined {
  return VERIFICATION_NOTICE.test(reply.trim()) ? verificationRequiredError(label, provider) : undefined
}
