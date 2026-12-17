import { AppError, knownAppError, normalizeAppError, serializeAppError } from '../../../shared/errors'
import { browserNavigationUrl, validateBrowserAction, validateBrowserWait } from '../../../shared/browser/validation'
import {
  type BrowserAutomationTool,
  type BrowserRequestHumanArgs,
  type BrowserToolContext,
  type BrowserToolDescriptor,
  type BrowserToolError,
  type BrowserToolResult
} from '../../../shared/browser/automation'
import { BrowserAutomationError, BrowserSessionManager } from './BrowserSessionManager'

const DESCRIPTORS: readonly BrowserToolDescriptor[] = [
  { name: 'browser_open', description: 'Open a session on the host-selected in-app tab or managed browser and return its initial observation.', capability: 'browser.session', vision: false, effect: 'external' },
  { name: 'browser_tabs', description: 'List or mutate tabs supported by the current browser session.', capability: 'browser.session', vision: false, effect: 'external' },
  { name: 'browser_observe', description: 'Collect a bounded structured observation and optional screenshot.', capability: 'browser.observe', vision: true, effect: 'read' },
  { name: 'browser_screenshot', description: 'Capture a tab viewport only when semantic observation is insufficient for visual inspection.', capability: 'browser.observe', vision: true, effect: 'read' },
  { name: 'browser_find', description: 'Find observed elements by bounded text or role query.', capability: 'browser.observe', vision: false, effect: 'read' },
  { name: 'browser_act', description: 'Perform one validated browser action against a fresh observation.', capability: 'browser.action', vision: true, effect: 'external' },
  { name: 'browser_wait', description: 'Wait for an explicit bounded browser condition.', capability: 'browser.observe', vision: false, effect: 'read' },
  { name: 'browser_extract', description: 'Extract bounded untrusted text from an observed browser region.', capability: 'browser.extract', vision: false, effect: 'read' },
  { name: 'browser_request_human', description: 'Create a durable human-control handoff for a browser session.', capability: 'browser.task', vision: false, effect: 'external' }
]

export interface BrowserToolDispatcherOptions {
  sessions: BrowserSessionManager
  requestHuman?: (input: { context: BrowserToolContext; request: BrowserRequestHumanArgs }) => Promise<{ requestId: string; state: 'waiting-human' }>
}

export class BrowserToolDispatcher {
  readonly catalog = DESCRIPTORS
  constructor(private readonly options: BrowserToolDispatcherOptions) {}

  describe(): readonly BrowserToolDescriptor[] { return this.catalog }

  async invoke(name: BrowserAutomationTool, args: unknown, context: BrowserToolContext): Promise<BrowserToolResult> {
    try {
      const descriptor = DESCRIPTORS.find((item) => item.name === name)
      if (!descriptor) return { ok: false, error: { code: 'unsupported', message: `Unknown browser tool ${name}` } }
      if (descriptor.vision && !context.vision && name === 'browser_act' && containsImagePoint(args)) {
        return { ok: false, error: { code: 'unsupported', message: 'Coordinate browser actions require a B2 vision-capable adapter and an exact screenshot observation' } }
      }
      // A session lent to the caller's subagent is the subagent's until it comes back.
      const named = args && typeof args === 'object' && !Array.isArray(args) ? (args as { sessionId?: unknown }).sessionId : undefined
      if (name !== 'browser_open' && typeof named === 'string') this.options.sessions.assertNotLent?.(context.execution, named)
      if (name === 'browser_open') {
        const input = object(args, ['url', 'persistent', 'workspaceId'])
        if (input.url !== undefined) browserNavigationUrl(input.url)
        return { ok: true, value: await this.options.sessions.open(context, { url: optionalString(input.url, 4096, 'url'), persistent: optionalBoolean(input.persistent, 'persistent'), workspaceId: optionalString(input.workspaceId, 4096, 'workspaceId') }) }
      }
      if (name === 'browser_tabs') {
        if (args && typeof args === 'object' && !Array.isArray(args) && 'action' in args) throw new BrowserAutomationError({ code: 'invalid_action', message: 'browser_tabs takes operation (list, new, switch, close, take or hand_back), not action' })
        const input = object(args, ['sessionId', 'operation', 'tabId', 'url'])
        const operation = optionalEnum(input.operation, ['list', 'new', 'switch', 'close', 'take', 'hand_back'], 'operation')
        // take and hand_back may leave the session out (the parent's newest; every one held).
        const sessionId = operation === 'take' || operation === 'hand_back' ? optionalString(input.sessionId, 160, 'sessionId') : requiredString(input.sessionId, 160, 'sessionId')
        return { ok: true, value: await this.options.sessions.tabs(context, sessionId, { operation, tabId: optionalString(input.tabId, 4096, 'tabId'), url: optionalString(input.url, 4096, 'url') }) }
      }
      if (name === 'browser_observe') {
        const input = object(args)
        if (input.includeScreenshot === true && !context.vision) return { ok: false, error: { code: 'unsupported', message: 'Screenshots require an explicitly vision-capable browser adapter' } }
        return { ok: true, value: await this.options.sessions.observe(context, { sessionId: requiredString(input.sessionId, 160, 'sessionId'), tabId: optionalString(input.tabId, 4096, 'tabId'), ref: optionalString(input.ref, 4096, 'ref'), includeScreenshot: optionalBoolean(input.includeScreenshot, 'includeScreenshot'), maxElements: optionalNumber(input.maxElements, 'maxElements'), continuation: optionalString(input.continuation, 4096, 'continuation'), visibleOnly: optionalBoolean(input.visibleOnly, 'visibleOnly') }) }
      }
      if (name === 'browser_screenshot') {
        if (!context.vision) return { ok: false, error: { code: 'unsupported', message: 'Browser screenshots require a model with image input support. Use browser_observe or browser_find instead.' } }
        const input = object(args, ['sessionId', 'tabId', 'maxElements'])
        const maxElements = optionalNumber(input.maxElements, 'maxElements')
        return { ok: true, value: await this.options.sessions.observe(context, { sessionId: requiredString(input.sessionId, 160, 'sessionId'), tabId: optionalString(input.tabId, 4096, 'tabId'), includeScreenshot: true, ...(maxElements === undefined ? {} : { maxElements }) }, 'browser_screenshot') }
      }
      if (name === 'browser_find') {
        const input = object(args)
        const query = optionalString(input.query, 240, 'query')
        const role = optionalString(input.role, 4096, 'role')
        if (query === undefined && role === undefined) throw new BrowserAutomationError({ code: 'invalid_action', message: 'browser_find needs query or role (or both)' })
        return { ok: true, value: await this.options.sessions.find(context, { sessionId: requiredString(input.sessionId, 160, 'sessionId'), tabId: requiredString(input.tabId, 160, 'tabId'), ...(query === undefined ? {} : { query }), ...(role === undefined ? {} : { role }), ref: optionalString(input.ref, 4096, 'ref') }) }
      }
      if (name === 'browser_act') {
        const input = object(args)
        const action = validateBrowserAction(input.action)
        return { ok: true, value: await this.options.sessions.act(context, { sessionId: requiredString(input.sessionId, 160, 'sessionId'), tabId: requiredString(input.tabId, 160, 'tabId'), generation: requiredInteger(input.generation, 'generation'), observationId: requiredString(input.observationId, 160, 'observationId'), controlLeaseId: requiredString(input.controlLeaseId, 160, 'controlLeaseId'), action, timeoutMs: optionalNumber(input.timeoutMs, 'timeoutMs'), expected: input.expected === undefined ? undefined : validateBrowserWait(input.expected) }) }
      }
      if (name === 'browser_wait') {
        const input = object(args)
        return { ok: true, value: await this.options.sessions.wait(context, { sessionId: requiredString(input.sessionId, 160, 'sessionId'), tabId: requiredString(input.tabId, 160, 'tabId'), condition: validateBrowserWait(input.condition), timeoutMs: optionalNumber(input.timeoutMs, 'timeoutMs') }) }
      }
      if (name === 'browser_extract') {
        const input = object(args)
        return { ok: true, value: await this.options.sessions.extract(context, { sessionId: requiredString(input.sessionId, 160, 'sessionId'), tabId: requiredString(input.tabId, 160, 'tabId'), ref: optionalString(input.ref, 4096, 'ref'), schema: input.schema }) }
      }
      const input = object(args) as unknown as BrowserRequestHumanArgs
      if (!this.options.requestHuman) return { ok: false, error: { code: 'approval_required', message: 'Human browser handoff is not configured by the host' } }
      const request = { sessionId: requiredString(input.sessionId, 160, 'sessionId'), reason: requiredString(input.reason, 4096, 'reason'), operation: optionalString(input.operation, 4096, 'operation') }
      this.options.sessions.assertHumanHandoffOwned(context, request)
      return { ok: true, value: { handoff: await this.options.requestHuman({ context, request }) } }
    } catch (error) {
      return { ok: false, error: normalizeError(error) }
    }
  }
}

function object(value: unknown, allowedKeys?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BrowserAutomationError({ code: 'invalid_action', message: 'Browser tool arguments must be an object' })
  const unexpected = allowedKeys ? Object.keys(value).filter((key) => !allowedKeys.includes(key)) : []
  if (unexpected.length) throw new BrowserAutomationError({ code: 'invalid_action', message: `Unexpected browser tool argument ${unexpected.join(', ')}; the host selects the browser target` })
  return value as Record<string, unknown>
}
function requiredString(value: unknown, max = 160, name = 'string argument'): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new BrowserAutomationError({ code: 'invalid_action', message: `Invalid browser tool argument ${name}: expected a non-empty string of at most ${max} characters` })
  return value
}
function optionalString(value: unknown, max = 4096, name?: string): string | undefined { return value === undefined ? undefined : requiredString(value, max, name) }
function optionalBoolean(value: unknown, name = 'boolean argument'): boolean | undefined { if (value === undefined) return undefined; if (typeof value !== 'boolean') throw new BrowserAutomationError({ code: 'invalid_action', message: `Invalid browser tool argument ${name}: expected a boolean` }); return value }
function optionalNumber(value: unknown, name = 'numeric argument'): number | undefined { if (value === undefined) return undefined; if (typeof value !== 'number' || !Number.isFinite(value)) throw new BrowserAutomationError({ code: 'invalid_action', message: `Invalid browser tool argument ${name}: expected a finite number` }); return value }
function requiredInteger(value: unknown, name = 'generation'): number { const n = optionalNumber(value, name); if (n === undefined || !Number.isSafeInteger(n) || n < 1) throw new BrowserAutomationError({ code: 'invalid_action', message: `Invalid browser tool argument ${name}: expected a positive integer` }); return n }
function optionalEnum<T extends string>(value: unknown, values: readonly T[], name = 'operation'): T | undefined { if (value === undefined) return undefined; if (typeof value !== 'string' || !values.includes(value as T)) throw new BrowserAutomationError({ code: 'invalid_action', message: `Invalid browser tool argument ${name}: expected one of ${values.join(', ')}` }); return value as T }
function containsImagePoint(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some(containsImagePoint)
  if ((value as { kind?: unknown }).kind === 'image-point') return true
  return Object.values(value as Record<string, unknown>).some(containsImagePoint)
}
function normalizeError(error: unknown): BrowserToolError {
  const normalized = error instanceof BrowserAutomationError
    ? knownAppError(error, { category: error.code === 'cancelled' ? 'cancelled' : error.code === 'unsupported' ? 'unsupported' : error.code === 'timeout' ? 'timeout' : 'invalid', retryable: false })
    : error instanceof AppError ? error : normalizeAppError(error, 'browser_internal_error')
  const shape = serializeAppError(normalized)
  return { code: shape.code, message: shape.message, errorInfo: shape.errorInfo, ...(shape.details ? { details: shape.details as Record<string, unknown> } : {}) }
}
