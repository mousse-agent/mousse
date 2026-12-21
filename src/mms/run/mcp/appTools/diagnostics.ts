import { createHash, createHmac, randomBytes } from 'node:crypto'
import { redactSensitiveText } from '../../../integrations/secrets'
import { logDebug } from '../../../log/diag'
import { readRefusal } from './refusal'
import { McpToolError, type ToolOutcome } from './types'

export type ToolCallStage =
  | 'unknown_tool'
  | 'admit'
  | 'unwrap'
  | 'address'
  | 'variant'
  | 'authorize'
  | 'approval'
  | 'handler'

export type ToolCallOutcomeKind = 'ok' | 'refused' | 'error' | 'timeout' | 'cancelled'

const STAGE_ORDER: Readonly<Record<ToolCallStage, number>> = {
  unknown_tool: 0,
  admit: 1,
  unwrap: 2,
  address: 3,
  variant: 4,
  authorize: 5,
  approval: 6,
  handler: 7
}

/** Safe, bounded diagnostic record emitted once per registry call (no arguments, results, or raw ids). */
export interface ToolCallDiagnosticEvent {
  stage: ToolCallStage
  outcome: ToolCallOutcomeKind
  durationMs: number
  provider: string
  model?: string
  tool: string
  via?: 'use_tool'
  code?: string
  threadId: string
  runId: string
  callIdHash: string
  repeat: boolean
  retry: boolean
}

export interface ToolCallDiagnosticsSnapshot {
  calls: number
  ok: number
  refusals: number
  errors: number
  timeouts: number
  cancelled: number
  repeats: number
  retries: number
  byStage: Partial<Record<ToolCallStage, number>>
  byCode: Record<string, number>
  byTool: Record<string, number>
  byProvider: Record<string, number>
}

export interface ToolCallDiagnosticsOptions {
  onEvent?: (event: ToolCallDiagnosticEvent) => void
  /** Monotonic ms clock; defaults to `performance.now()`. */
  now?: () => number
  /** Cap for recent repeat/retry fingerprints kept in memory. */
  maxRecentCalls?: number
  /** Cap for distinct keys in `byTool`/`byCode` counters before rolling into `other`. */
  maxCounterKeys?: number
  /** Per-tracker HMAC salt for non-invertible in-memory repeat fingerprints. */
  salt?: Buffer
}

export interface ToolCallTrace {
  readonly startedAt: number
  stage: ToolCallStage
  provider: string
  model?: string
  tool: string
  knownTool: boolean
  via?: 'use_tool'
  threadId: string
  runId: string
  toolCallId: string
  argsFingerprint: string
  fanOut: boolean
  timedOut: boolean
  /** Move stage forward monotonically (used for fan-out calls so the furthest reached stage wins). */
  reach(stage: ToolCallStage): void
}

const MAX_RECENT_CALLS_DEFAULT = 512
const MAX_COUNTER_KEYS_DEFAULT = 128
const MAX_PROVIDER_KEYS = 64
const MAX_LABEL_CHARS = 80
const MAX_CORRELATION_CHARS = 128
const MAX_UNKNOWN_TOOL_CHARS = 64
const MAX_FINGERPRINT_BYTES = 4096
const MAX_FINGERPRINT_DEPTH = 6
const MAX_FINGERPRINT_ENTRIES = 64
const UNKNOWN_TOOL_KEY = '<unknown>'
const OVERFLOW_KEY = 'other'
const OPAQUE_SECRET_PATTERN = /^[A-Za-z0-9+/=_-]+$/
const SAFE_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/
const TIMEOUT_MESSAGE_PATTERN = /\btimed?\s*out\b/i
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f-\u009f]/g

function stripControl(value: string): string {
  return value.replace(CONTROL_CHARS_PATTERN, '').trim()
}

function safeLabel(raw: string | undefined, maxChars = MAX_LABEL_CHARS): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = stripControl(raw)
  if (!cleaned) return undefined
  const redacted = redactSensitiveText(cleaned)
  if (redacted.length > 64 && OPAQUE_SECRET_PATTERN.test(redacted)) return '<redacted>'
  return redacted.length > maxChars ? `${redacted.slice(0, maxChars - 1)}…` : redacted
}

function safeToolName(raw: string, knownTool: boolean): string {
  const cleaned = stripControl(raw)
  if (!cleaned) return UNKNOWN_TOOL_KEY
  if (knownTool) {
    const redacted = redactSensitiveText(cleaned)
    return redacted.length > MAX_LABEL_CHARS ? redacted.slice(0, MAX_LABEL_CHARS) : redacted
  }
  if (cleaned.length > MAX_UNKNOWN_TOOL_CHARS || !SAFE_TOOL_NAME_PATTERN.test(cleaned)) return UNKNOWN_TOOL_KEY
  if (redactSensitiveText(cleaned) !== cleaned) return UNKNOWN_TOOL_KEY
  if (cleaned.length > 40 && OPAQUE_SECRET_PATTERN.test(cleaned)) return UNKNOWN_TOOL_KEY
  return cleaned
}

function safeCorrelation(raw: string | undefined): string {
  return safeLabel(raw, MAX_CORRELATION_CHARS) ?? 'unknown'
}

/** Bounded, cycle-safe HMAC-SHA256 digest of call arguments for ephemeral repeat detection. */
function fingerprintArgs(args: unknown, salt: Buffer): string {
  const hash = createHmac('sha256', salt)
  const seen = new WeakSet<object>()
  let remaining = MAX_FINGERPRINT_BYTES
  const write = (chunk: string): boolean => {
    if (remaining <= 0) return false
    const slice = chunk.length > remaining ? chunk.slice(0, remaining) : chunk
    hash.update(slice)
    remaining -= slice.length
    return remaining > 0
  }
  const visit = (value: unknown, depth: number): void => {
    if (remaining <= 0) return
    if (value === null) {
      write('n')
      return
    }
    const kind = typeof value
    if (kind === 'string') {
      write(`s:${(value as string).length}:`)
      write(value as string)
      write(';')
      return
    }
    if (kind === 'number' || kind === 'boolean' || kind === 'bigint') {
      write(`${kind[0]}:${String(value)};`)
      return
    }
    if (kind === 'undefined') {
      write('u')
      return
    }
    if (kind !== 'object') {
      write(`x:${kind};`)
      return
    }
    const obj = value as object
    if (seen.has(obj)) {
      write('[c]')
      return
    }
    if (depth >= MAX_FINGERPRINT_DEPTH) {
      write('[d]')
      return
    }
    seen.add(obj)
    if (Array.isArray(obj)) {
      write(`a:${obj.length}[`)
      const limit = Math.min(obj.length, MAX_FINGERPRINT_ENTRIES)
      for (let i = 0; i < limit && remaining > 0; i++) {
        visit(obj[i], depth + 1)
        write(',')
      }
      write(']')
      return
    }
    const record = obj as Record<string, unknown>
    const keys = Object.keys(record).sort()
    write(`o:${keys.length}{`)
    const limit = Math.min(keys.length, MAX_FINGERPRINT_ENTRIES)
    for (let i = 0; i < limit && remaining > 0; i++) {
      const key = keys[i]
      if (key === '_mousse_turn' || key === '_mousse_attempt') continue
      write(key)
      write('=')
      try {
        visit(record[key], depth + 1)
      } catch {
        write('[err]')
      }
      write(',')
    }
    write('}')
  }
  try {
    visit(args, 0)
  } catch {
    hash.update('<unserializable>')
  }
  return hash.digest('hex').slice(0, 16)
}

function hashCallId(threadId: string, runId: string, toolCallId: string): string {
  return createHash('sha256').update(`${threadId}\0${runId}\0${toolCallId}`).digest('hex').slice(0, 12)
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as { name?: unknown; category?: unknown; code?: unknown; message?: unknown }
  if (record.name === 'TimeoutError') return true
  if (record.category === 'timeout') return true
  if (record.code === 'ETIMEDOUT' || record.code === 'timeout') return true
  return typeof record.message === 'string' && TIMEOUT_MESSAGE_PATTERN.test(record.message)
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as { name?: unknown; code?: unknown }
  return record.name === 'AbortError' || record.code === 'ABORT_ERR'
}

function classify(input: { outcome?: ToolOutcome; error?: unknown; signal?: AbortSignal; timedOut?: boolean }): { outcome: ToolCallOutcomeKind; code?: string } {
  const { outcome, error, signal, timedOut } = input
  if (error !== undefined) {
    if (timedOut || isTimeoutError(error) || (signal?.aborted && isTimeoutError(signal.reason))) {
      return { outcome: 'timeout', code: 'timeout' }
    }
    if (error instanceof McpToolError) {
      return { outcome: 'refused', code: error.code }
    }
    if (isAbortError(error) || signal?.aborted) {
      return { outcome: 'cancelled', code: 'cancelled' }
    }
    return { outcome: 'error', code: 'error' }
  }
  if (timedOut && !outcome?.isError) return { outcome: 'timeout', code: 'timeout' }
  if (!outcome || !outcome.isError) return { outcome: 'ok' }
  const refusal = readRefusal(outcome.text)
  if (refusal) {
    if (
      timedOut ||
      refusal.code === 'work_required' ||
      refusal.code === 'uncertain' ||
      (signal?.aborted && isTimeoutError(signal.reason)) ||
      TIMEOUT_MESSAGE_PATTERN.test(refusal.message)
    ) {
      return { outcome: 'timeout', code: refusal.code === 'failed' ? 'timeout' : refusal.code }
    }
    if (refusal.code === 'cancelled') return { outcome: 'cancelled', code: 'cancelled' }
    return { outcome: 'refused', code: refusal.code }
  }
  if (timedOut || (signal?.aborted && isTimeoutError(signal.reason)) || (!outcome.ran && TIMEOUT_MESSAGE_PATTERN.test(outcome.text))) {
    return { outcome: 'timeout', code: 'timeout' }
  }
  if (signal?.aborted) return { outcome: 'cancelled', code: 'cancelled' }
  return { outcome: 'error', code: 'error' }
}

function touchLru(map: Map<string, true>, key: string, max: number): boolean {
  const hit = map.has(key)
  if (hit) map.delete(key)
  map.set(key, true)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  return hit
}

function incrementBounded(map: Map<string, number>, key: string, max: number): void {
  if (map.has(key)) {
    map.set(key, (map.get(key) ?? 0) + 1)
    return
  }
  if (map.size >= max) {
    map.set(OVERFLOW_KEY, (map.get(OVERFLOW_KEY) ?? 0) + 1)
    return
  }
  map.set(key, 1)
}

/**
 * Per-registry bounded diagnostic tracker (no persistence, no raw payloads).
 * Emits one structured event per dispatch via `onEvent` and `logDebug('ToolRegistry', ...)`.
 */
export class ToolCallDiagnostics {
  private readonly now: () => number
  private readonly maxRecentCalls: number
  private readonly maxCounterKeys: number
  private readonly salt: Buffer
  private readonly onEvent?: (event: ToolCallDiagnosticEvent) => void

  private readonly recentRetries = new Map<string, true>()
  private readonly recentCalls = new Map<string, true>()

  private calls = 0
  private ok = 0
  private refusals = 0
  private errors = 0
  private timeouts = 0
  private cancelled = 0
  private repeats = 0
  private retries = 0

  private readonly byStage = new Map<ToolCallStage, number>()
  private readonly byCode = new Map<string, number>()
  private readonly byTool = new Map<string, number>()
  private readonly byProvider = new Map<string, number>()

  constructor(options: ToolCallDiagnosticsOptions = {}) {
    this.now = options.now ?? (() => performance.now())
    this.maxRecentCalls = Math.max(1, options.maxRecentCalls ?? MAX_RECENT_CALLS_DEFAULT)
    this.maxCounterKeys = Math.max(1, options.maxCounterKeys ?? MAX_COUNTER_KEYS_DEFAULT)
    this.salt = options.salt ?? randomBytes(16)
    this.onEvent = options.onEvent
  }

  begin(input: {
    tool: string
    knownTool: boolean
    provider: string
    threadId: string
    runId: string
    toolCallId: string
    args: unknown
    stage: ToolCallStage
  }): ToolCallTrace {
    const trace: ToolCallTrace = {
      startedAt: this.now(),
      stage: input.stage,
      provider: input.provider,
      tool: input.tool,
      knownTool: input.knownTool,
      threadId: input.threadId,
      runId: input.runId,
      toolCallId: input.toolCallId,
      argsFingerprint: fingerprintArgs(input.args, this.salt),
      fanOut: false,
      timedOut: false,
      reach(stage: ToolCallStage) {
        if (!this.fanOut || STAGE_ORDER[stage] >= STAGE_ORDER[this.stage]) this.stage = stage
      }
    }
    return trace
  }

  /** Record timeout classification from a thrown error before it is flattened into a tool outcome. */
  noteError(trace: ToolCallTrace, error: unknown): void {
    if (isTimeoutError(error)) trace.timedOut = true
  }

  updateArgs(trace: ToolCallTrace, args: unknown): void {
    trace.argsFingerprint = fingerprintArgs(args, this.salt)
  }

  finish(trace: ToolCallTrace, result: { outcome?: ToolOutcome; error?: unknown; signal?: AbortSignal }): ToolCallDiagnosticEvent {
    const durationMs = Math.max(0, Math.round(this.now() - trace.startedAt))
    const classified = classify({ ...result, timedOut: trace.timedOut })
    const provider = safeLabel(trace.provider) ?? 'unknown'
    const model = safeLabel(trace.model)
    const tool = safeToolName(trace.tool, trace.knownTool)
    const threadId = safeCorrelation(trace.threadId)
    const runId = safeCorrelation(trace.runId)
    const callIdHash = hashCallId(trace.threadId, trace.runId, trace.toolCallId)
    const toolCounterKey = trace.knownTool ? tool : UNKNOWN_TOOL_KEY

    const retryKey = trace.toolCallId
      ? createHmac('sha256', this.salt).update(`r\0${trace.threadId}\0${trace.runId}\0${tool}\0${trace.toolCallId}`).digest('hex').slice(0, 16)
      : ''
    const callKey = createHmac('sha256', this.salt).update(`c\0${trace.runId}\0${tool}\0${trace.argsFingerprint}`).digest('hex').slice(0, 16)

    const retry = retryKey ? touchLru(this.recentRetries, retryKey, this.maxRecentCalls) : false
    const sameCall = touchLru(this.recentCalls, callKey, this.maxRecentCalls)
    const repeat = retry || sameCall

    this.calls += 1
    if (classified.outcome === 'ok') this.ok += 1
    else if (classified.outcome === 'refused') this.refusals += 1
    else if (classified.outcome === 'timeout') this.timeouts += 1
    else if (classified.outcome === 'cancelled') this.cancelled += 1
    else this.errors += 1
    if (retry) this.retries += 1
    if (repeat) this.repeats += 1

    this.byStage.set(trace.stage, (this.byStage.get(trace.stage) ?? 0) + 1)
    if (classified.code) incrementBounded(this.byCode, classified.code, this.maxCounterKeys)
    incrementBounded(this.byTool, toolCounterKey, this.maxCounterKeys)
    incrementBounded(this.byProvider, provider, MAX_PROVIDER_KEYS)

    const event: ToolCallDiagnosticEvent = {
      stage: trace.stage,
      outcome: classified.outcome,
      durationMs,
      provider,
      ...(model ? { model } : {}),
      tool,
      ...(trace.via ? { via: trace.via } : {}),
      ...(classified.code ? { code: classified.code } : {}),
      threadId,
      runId,
      callIdHash,
      repeat,
      retry
    }

    logDebug('ToolRegistry', `call ${event.outcome} at ${event.stage}`, undefined, event as unknown as Record<string, unknown>)
    if (this.onEvent) {
      try {
        this.onEvent(event)
      } catch {
        // A failing diagnostic observer must not break tool dispatch.
      }
    }
    return event
  }

  snapshot(): ToolCallDiagnosticsSnapshot {
    return {
      calls: this.calls,
      ok: this.ok,
      refusals: this.refusals,
      errors: this.errors,
      timeouts: this.timeouts,
      cancelled: this.cancelled,
      repeats: this.repeats,
      retries: this.retries,
      byStage: Object.fromEntries(this.byStage),
      byCode: Object.fromEntries(this.byCode),
      byTool: Object.fromEntries(this.byTool),
      byProvider: Object.fromEntries(this.byProvider)
    }
  }

  reset(): void {
    this.recentRetries.clear()
    this.recentCalls.clear()
    this.calls = 0
    this.ok = 0
    this.refusals = 0
    this.errors = 0
    this.timeouts = 0
    this.cancelled = 0
    this.repeats = 0
    this.retries = 0
    this.byStage.clear()
    this.byCode.clear()
    this.byTool.clear()
    this.byProvider.clear()
  }
}
