/** Plain, browser-safe errors shared by services, protocol clients and UI. */
export const ERROR_INFO_CAPABILITY = 'errors.v1'
export const ERROR_CATEGORIES = ['invalid', 'denied', 'unavailable', 'cancelled', 'timeout', 'conflict', 'unsupported', 'internal'] as const
export type ErrorCategory = (typeof ERROR_CATEGORIES)[number]
export interface ErrorInfo {
  category: ErrorCategory
  /** Classification only. The operation owner must also establish replay safety. */
  retryable: boolean
  retryAfterMs?: number
}
export interface AppErrorShape {
  code: string
  message: string
  details?: unknown
  errorInfo?: ErrorInfo
}
export interface ErrorDefinition extends ErrorInfo { message: string }

export function parseErrorInfo(value: unknown): ErrorInfo | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const info = value as Record<string, unknown>
  if (!ERROR_CATEGORIES.includes(info.category as ErrorCategory) || typeof info.retryable !== 'boolean') return undefined
  if (info.retryAfterMs !== undefined && (typeof info.retryAfterMs !== 'number' || !Number.isFinite(info.retryAfterMs) || info.retryAfterMs < 0 || info.retryAfterMs > 10_000)) return undefined
  return { category: info.category as ErrorCategory, retryable: info.retryable, ...(info.retryAfterMs === undefined ? {} : { retryAfterMs: info.retryAfterMs as number }) }
}

export class AppError extends Error implements AppErrorShape {
  readonly code: string
  readonly details?: unknown
  readonly errorInfo: ErrorInfo
  constructor(shape: AppErrorShape & { errorInfo: ErrorInfo }, cause?: unknown) {
    super(shape.message, cause === undefined ? undefined : { cause })
    this.name = 'AppError'
    this.code = shape.code
    this.details = safeErrorDetails(shape.details)
    this.errorInfo = { ...shape.errorInfo }
  }
}

/** Each domain owns a closed catalog; there is no mutable global registry. */
export function createErrorProvider<const T extends Record<string, ErrorDefinition>>(definitions: T) {
  return {
    create(code: keyof T & string, cause?: unknown, details?: unknown): AppError {
      const definition = definitions[code]
      return new AppError({ code, message: definition.message, errorInfo: { category: definition.category, retryable: definition.retryable }, details }, cause)
    }
  }
}

const commonErrors = createErrorProvider({
  internal_error: { category: 'internal', retryable: false, message: 'Something went wrong. Please try again or report this error.' },
  cancelled: { category: 'cancelled', retryable: false, message: 'The operation was cancelled.' }
})

/** A call to Mousse's background service whose connection dropped before it answered. */
export const SERVICE_STOPPED_ANSWERING = 'Mousse’s background service stopped answering. Try again.'
/**
 * A call this app never wrote: its connection to the background service was down or being opened again
 * (`service_reconnecting`). Nothing reached the service, so sending it again is safe.
 */
export const SERVICE_RECONNECTING = 'Mousse is reconnecting to its background service. Try again in a moment.'
/** The code of that failure, which a window may send again once its connection is open. */
export const SERVICE_RECONNECTING_CODE = 'service_reconnecting'
/** A call to Mousse's background service that got no answer in time; the work may still have happened. */
export const SERVICE_ANSWERED_LATE = 'Mousse’s background service didn’t answer in time. Try again.'

/** A generic failure's reference, its code, what was being done and its redacted causes: one line of a local log. */
export interface ErrorReferenceEntry {
  reference: string
  code: string
  operation?: string
  cause?: string
}

let errorReferenceSink: ((entry: ErrorReferenceEntry) => void) | null = null

/**
 * Where the process writes each `Reference: <id>` it hands out, so the id can be looked up later. Main and the
 * background service each set one that writes to a log file under `<home>/logs`; null stops it.
 */
export function setErrorReferenceSink(sink: ((entry: ErrorReferenceEntry) => void) | null): void {
  errorReferenceSink = sink
}

/**
 * Unknown text is never made public merely because it has a code property. The public message ends with a
 * reference; the cause behind it goes, redacted, only to the process's error reference log (`operation` says
 * what was being done, such as the request's method).
 */
export function normalizeAppError(error: unknown, fallbackCode = 'internal_error', operation?: string): AppError {
  if (error instanceof AppError) return error
  if (error instanceof Error && error.name === 'AbortError') return commonErrors.create('cancelled', error)
  const supportId = globalThis.crypto.randomUUID()
  const result = commonErrors.create('internal_error', error, { supportId })
  const normalized = new AppError({ ...serializeAppError(result), code: fallbackCode, message: `${result.message} Reference: ${supportId}`, errorInfo: result.errorInfo }, error)
  if (errorReferenceSink) {
    try {
      const cause = errorCauseText(normalized)
      errorReferenceSink({ reference: supportId, code: normalized.code, ...(operation ? { operation: operation.slice(0, 96) } : {}), ...(cause ? { cause } : {}) })
    } catch {
      // A log that cannot be written never changes the error.
    }
  }
  return normalized
}

/** Known domain errors retain their audited messages and legacy codes. */
export function knownAppError(error: AppErrorShape, info: ErrorInfo = { category: 'internal', retryable: false }): AppError {
  return new AppError({ code: error.code, message: redactErrorText(error.message), details: error.details, errorInfo: parseErrorInfo(error.errorInfo) ?? info })
}

export function serializeAppError(error: AppErrorShape): AppErrorShape {
  const details = safeErrorDetails(error.details)
  const errorInfo = parseErrorInfo(error.errorInfo)
  return { code: error.code.slice(0, 128), message: redactErrorText(error.message), ...(details === undefined ? {} : { details }), ...(errorInfo ? { errorInfo } : {}) }
}

/** Defence in depth for audited domain messages; unknown causes use static text. */
export function redactErrorText(text: string): string {
  return text.slice(0, 4096)
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, '[redacted]')
    .replace(/\b(?:sk-[a-zA-Z0-9_-]+|gh[pousr]_[a-zA-Z0-9_]+)\b/g, '[redacted]')
    .replace(/([?&](?:api[_-]?key|token|secret|password|access_token)=)[^&#\s]+/gi, '$1[redacted]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
}

/**
 * Removes credentials from text that may become an error, a log line or a status message:
 * each known `secrets` value (replaced literally), `Bearer`/`Basic` credentials and
 * `Authorization` values, JWTs (ChatGPT access tokens), Mousse MCP bearer tokens (32 random bytes
 * in base64url) and the shapes `redactErrorText` already covers.
 */
export function redactSecrets(text: unknown, secrets: Iterable<string> = []): string {
  // Protocol values are untrusted: anything that is not a string becomes bounded text, never a throw.
  let result: string
  try {
    result = typeof text === 'string' ? text : text === undefined || text === null ? '' : String(text).slice(0, 4096)
  } catch {
    result = ''
  }
  for (const secret of secrets) if (secret && secret.length >= 8) result = result.split(secret).join('[redacted]')
  return redactErrorText(result)
    .replace(/(authorization["']?\s*[:=]\s*["']?)[^\r\n"',;]+/gi, '$1[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, '[redacted]')
}

const ERROR_DETAIL_KEYS = new Set(['supportId', 'operation', 'operationId', 'requestId', 'provider', 'status', 'attempt', 'projectId', 'profileId', 'profileRef', 'taskId', 'threadId', 'runId', 'epoch', 'expectedEpoch', 'actualEpoch', 'expectedRevision', 'actualRevision', 'expectedGeneration', 'actualGeneration', 'capability', 'revision', 'expected', 'actual', 'state', 'path', 'label', 'reason', 'pointer', 'pointers', 'runtimeKind', 'hostBindings', 'workspace', 'projectBound', 'issues', 'diagnostics', 'code', 'severity', 'location', 'field', 'index', 'limit', 'count', 'retryAfterMs', 'resetsAt', 'estimated', 'limitKind', 'missing', 'kind', 'retriesExhausted', 'promptTaken', 'files', 'conflict', 'discard',
  // A browser page that failed (`BrowserProblem`): its class, the site's host name and why the browser can't start.
  'problem', 'host', 'cause',
  // Which threads a device's agents may change on the computer that refused (`agent_reach`): none, launched or all.
  'reach',
  // The access level that computer keeps for the device (`agent_reach`): view, work, full or custom.
  'level',
  // How many retries a provider's failed request had (`ProviderRetries`): `{ attempt, max }`.
  'retries', 'max',
  // A harness `rate_limited` error's reset (ISO), and whether it holds the whole entry or one model (`HarnessError.scope`).
  'resetAt', 'scope',
  // What the person's Archive would stop (`thread_busy`): each one's kind and words, a wake-up's time, a queue's count.
  'blockers', 'at',
  // Which threads of a device still run (`work_running`), as the answer names them.
  'runs',
  // The computer a call to another computer failed on (`mms/bridge/routed/computerErrors.ts`): its node and name, when
  // it was last seen, which side needs a Mousse update, and the action it did not have.
  'node', 'name', 'lastSeen', 'needsUpdate', 'method',
  // The last lines Git printed when a clone failed (`cloneHere`), redacted.
  'gitOutput',
  // A thread not found because its delete is still under way and may yet put it back (`threads.get`), also when the
  // computer that has it answers another computer's read.
  'deleting'])

/** Explicit safe detail vocabulary. New domain fields need an audited addition. */
export function safeErrorDetails(value: unknown): unknown {
  const seen = new Set<object>()
  let remaining = 64
  function visit(item: unknown, depth: number): unknown {
    if (remaining-- <= 0 || depth > 4) return undefined
    if (item === null || typeof item === 'boolean') return item
    if (typeof item === 'number') return Number.isFinite(item) ? item : undefined
    if (typeof item === 'string') return redactErrorText(item).slice(0, 1024)
    if (!item || typeof item !== 'object' || seen.has(item)) return undefined
    seen.add(item)
    if (Array.isArray(item)) return item.slice(0, 16).map((entry) => visit(entry, depth + 1)).filter((entry) => entry !== undefined)
    if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) return undefined
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(item).slice(0, 32)) {
      if (!ERROR_DETAIL_KEYS.has(key)) continue
      const descriptor = Object.getOwnPropertyDescriptor(item, key)
      if (!descriptor || !('value' in descriptor)) continue
      const next = visit(descriptor.value, depth + 1)
      if (next !== undefined) result[key.slice(0, 96)] = next
    }
    return result
  }
  return visit(value, 0)
}

/** How many links of an error's `cause` chain `errorCauseText` reads, and how much of each. */
const CAUSE_DEPTH = 4
const CAUSE_CHARS = 400

/** How `execFile` reports a command that failed: this, the command line, then what the command printed. */
const COMMAND_FAILED = 'Command failed: '

/**
 * Two or more `-c name=value` options in a row on a command line. Mousse's own hooks path on Windows
 * (`NO_HOOKS_PATH`: `<Mousse>.exe/no-hooks`, which may hold spaces, as under `C:/Program Files`) is one value; it never
 * reaches past the next `-c`, so another hooks path (`/dev/null`) never takes the subcommand or its arguments with it.
 */
const CONFIG_OPTION_RUN = /(?:\s+-c\s+(?:core\.hooksPath=(?:(?!\s+-c\s)[^\n])*?\.exe\/no-hooks(?=\s|$)|[^\s=]+=\S*)){2,}/g

/** The most of a failed command's line a cause keeps, so what the command printed still fits in `CAUSE_CHARS`. */
const COMMAND_LINE_CHARS = 240

/**
 * A failed command as a cause shows it: its line with each run of `-c` options counted (`[42 -c options]`) and cut to
 * `COMMAND_LINE_CHARS`, then what it printed, unchanged. Mousse runs Git with one `-c` option per hook it turns off,
 * about forty, which alone filled a cause and cut off the subcommand and Git's error. Any other text is unchanged.
 */
function compactCommandFailure(text: string): string {
  if (!text.startsWith(COMMAND_FAILED)) return text
  const end = text.indexOf('\n')
  const line = (end === -1 ? text : text.slice(0, end))
    .replace(CONFIG_OPTION_RUN, (run) => ` [${run.match(/(?:^|\s)-c\s/g)?.length ?? 0} -c options]`)
  const kept = line.length > COMMAND_LINE_CHARS ? `${line.slice(0, COMMAND_LINE_CHARS - 1)}…` : line
  return end === -1 ? kept : `${kept}${text.slice(end)}`
}

/**
 * The messages behind an error, for a local log line only (never a client payload): each link of
 * its `cause` chain whose message is not the public one, as `Name: message`, bounded and redacted
 * (`redactSecrets`, plus any long token mixing letters and digits, such as a provider key
 * `xai-…`). A failed command's line is shortened so what it printed fits (`compactCommandFailure`). Undefined when no
 * cause says anything more.
 */
export function errorCauseText(error: unknown): string | undefined {
  const parts: string[] = []
  const seen = new Set<unknown>()
  const publicMessage = error instanceof Error ? error.message : undefined
  let link: unknown = error instanceof Error ? error.cause : undefined
  for (let depth = 0; depth < CAUSE_DEPTH && link !== undefined && link !== null && !seen.has(link); depth += 1) {
    seen.add(link)
    let name = 'Cause'
    let message = ''
    try {
      if (link instanceof Error) {
        name = link.name || 'Error'
        message = link.message
      } else if (typeof link === 'string') message = link
      else if (typeof link === 'object' && typeof (link as { message?: unknown }).message === 'string') message = (link as { message: string }).message
    } catch {
      message = ''
    }
    // Redacted whole first: shortening a command line must never cut a token the redaction would have caught.
    const redacted = redactSecrets(message)
      .replace(/(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/g, '[redacted]')
    const text = compactCommandFailure(redacted)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, CAUSE_CHARS)
    if (text && text !== publicMessage && !parts.some((part) => part.endsWith(`: ${text}`))) parts.push(`${name.slice(0, 64)}: ${text}`)
    link = link instanceof Error ? link.cause : undefined
  }
  return parts.length ? parts.join(' <- ') : undefined
}

/** Bounded diagnostic record: correlate public references without dumping causes. */
export function errorDiagnostic(error: AppErrorShape, operation: string): Record<string, unknown> {
  const details = safeErrorDetails(error.details) as Record<string, unknown> | undefined
  const cause = error instanceof Error ? error.cause : undefined
  const causeName = cause instanceof Error && ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'APIConnectionError', 'AbortError'].includes(cause.name) ? cause.name : undefined
  const causeCode = cause && typeof cause === 'object' && 'code' in cause && ['ENOENT', 'EACCES', 'EPERM', 'EBUSY', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT'].includes(String(cause.code)) ? String(cause.code) : undefined
  return { ...(causeName ? { causeName } : {}), ...(causeCode ? { causeCode } : {}), code: error.code.slice(0, 128), operation: operation.slice(0, 96), category: parseErrorInfo(error.errorInfo)?.category ?? 'internal',
    ...(typeof details?.supportId === 'string' ? { supportId: details.supportId } : {}),
    ...(typeof details?.provider === 'string' ? { provider: details.provider } : {}),
    ...(typeof details?.status === 'number' ? { status: details.status } : {}) }
}
