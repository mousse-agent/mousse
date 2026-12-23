import { BROWSER_HOST_INPUT_KEYS, BROWSER_HOST_MAX_URL_LENGTH, isValidBrowserTabId, type BrowserHostInputKey } from '../../shared/browserHostTransport'
import type { ExecutionPolicyLayer } from '../../shared/execution/types'
import type { MousseIntegrationsSettings } from '../../shared/integrations'
import { isWebUrl } from '../../shared/nativeBrowser'
import { isPlainObject, type BrowserExecutorAdapter, type CompiledGraph } from '../../shared/workflows'
import { AgentBrowserError, type AgentBrowser, type AgentBrowserAction } from '../browser/AgentBrowser'
import { DomainRpcError } from '../protocol/domainRegistry'
import type { WorkflowRecordSnapshot } from '../workflows/registry/WorkflowRegistry'

/** The steps this browser runs, each with the agent tool that does the same: its switch in Settings is the step's too. */
const STEP_TOOLS: ReadonlyMap<string, string> = new Map([['browser-session', 'browser_open'], ['browser-observe', 'browser_observe'], ['browser-action', 'browser_act']])
const KEYS: ReadonlySet<string> = new Set(BROWSER_HOST_INPUT_KEYS)

function stringField(config: Record<string, unknown>, input: unknown, key: string): string | undefined {
  const fromInput = isPlainObject(input) ? input[key] : undefined
  const value = fromInput !== undefined ? fromInput : config[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new DomainRpcError('invalid_input', `${key} must be a string`)
  return value
}

function tabIdOf(config: Record<string, unknown>, input: unknown): string | undefined {
  const raw = stringField(config, input, 'tabId')
  if (raw === undefined) return undefined
  if (!isValidBrowserTabId(raw)) throw new DomainRpcError('invalid_input', 'tabId is not a valid browser tab id')
  return raw
}

function actionOf(config: Record<string, unknown>, input: unknown): AgentBrowserAction {
  const merged = isPlainObject(input) ? { ...config, ...input } : config
  const kind = merged.action
  switch (kind) {
    case 'click':
      if (typeof merged.x !== 'number' || typeof merged.y !== 'number') {
        throw new DomainRpcError('invalid_input', 'browser-action click requires numeric x and y')
      }
      return { kind: 'click', x: merged.x, y: merged.y }
    case 'scroll':
      if (typeof merged.deltaY !== 'number') {
        throw new DomainRpcError('invalid_input', 'browser-action scroll requires numeric deltaY')
      }
      return {
        kind: 'scroll',
        deltaY: merged.deltaY,
        ...(typeof merged.deltaX === 'number' ? { deltaX: merged.deltaX } : {}),
        ...(typeof merged.x === 'number' ? { x: merged.x } : {}),
        ...(typeof merged.y === 'number' ? { y: merged.y } : {})
      }
    case 'type':
      if (merged.secret !== undefined) {
        if (merged.text !== undefined) throw new DomainRpcError('invalid_input', 'browser-action type takes text or secret, not both')
        if (typeof merged.secret !== 'string' || !merged.secret) throw new DomainRpcError('invalid_input', 'browser-action type secret must be a non-empty string')
        return { kind: 'type', secret: merged.secret }
      }
      if (typeof merged.text !== 'string' || !merged.text) {
        throw new DomainRpcError('invalid_input', 'browser-action type requires non-empty text')
      }
      return { kind: 'type', text: merged.text }
    case 'key':
      if (typeof merged.key !== 'string' || !KEYS.has(merged.key)) {
        throw new DomainRpcError('invalid_input', `browser-action key must be one of ${BROWSER_HOST_INPUT_KEYS.join(', ')}`)
      }
      return { kind: 'key', key: merged.key as BrowserHostInputKey }
    default:
      throw new DomainRpcError('invalid_input', 'browser-action supports only click, scroll, type, or key on the native browser')
  }
}

function toDomainError(error: unknown): never {
  if (error instanceof DomainRpcError) throw error
  if (error instanceof AgentBrowserError) {
    if (error.code === 'unavailable') throw new DomainRpcError('dependency_missing', error.message)
    if (error.code === 'invalid') throw new DomainRpcError('invalid_input', error.message)
    if (error.code === 'cancelled') throw new DomainRpcError('cancelled', error.message)
    if (error.code === 'refused') throw new DomainRpcError('capability_denied', error.message)
    throw new DomainRpcError('tool_error', error.message)
  }
  throw error
}

/**
 * Profile-bound workflow adapter over `AgentBrowser` for the native Electron browser.
 * Handles `browser-session`, `browser-observe`, and `browser-action` honestly; refuses
 * `browser-extract` and `browser-task` (which are also rejected at compile time).
 */
export class MmsWorkflowBrowser {
  readonly adapter: BrowserExecutorAdapter = { kind: 'browser', invoke: (request) => this.invoke(request) }
  private stopped = false
  private readonly workflowRuns = new Set<string>()

  constructor(private readonly browser: () => AgentBrowser | undefined, private readonly tools: () => MousseIntegrationsSettings['tools']) {}

  /** A run's policy with what the browser steps of `records` (its workflow and that one's child workflows) need, and no more. */
  prepare(records: WorkflowRecordSnapshot[], policy: ExecutionPolicyLayer): ExecutionPolicyLayer {
    const allowedCapabilities = new Set(policy.allowedCapabilities)
    const visit = (graph: CompiledGraph): void => {
      for (const node of graph.nodes) {
        if (STEP_TOOLS.has(node.type)) {
          this.assertEnabled(node.type)
          for (const capability of node.requiredCapabilities) allowedCapabilities.add(capability)
        }
        for (const nested of Object.values(node.subgraphs ?? {})) visit(nested)
      }
    }
    for (const record of records) visit(record.compiled.graph)
    return { ...policy, allowedCapabilities: [...allowedCapabilities] }
  }

  private assertEnabled(step: string): void {
    const tool = STEP_TOOLS.get(step), { enabled, enabledTools } = this.tools()
    if (tool && !(enabled && enabledTools.includes(tool))) throw new DomainRpcError('capability_denied', `This workflow uses the browser, and ${tool} is off in Settings → Skills & MCP.`)
  }

  dispose(): void {
    this.stopped = true
    const browser = this.browser()
    for (const runId of this.workflowRuns) browser?.runEnded(runId)
    this.workflowRuns.clear()
  }

  /** The workflow run is over: its tabs are free, and close as those of any earlier run do. */
  runEnded(runId: string): void {
    if (this.workflowRuns.delete(runId)) this.browser()?.runEnded(runId)
  }

  private async invoke(request: Parameters<BrowserExecutorAdapter['invoke']>[0]) {
    if (this.stopped) throw new DomainRpcError('cancelled', 'Workflow browser adapter is disposed')
    if (request.signal.aborted) throw new DomainRpcError('cancelled', 'Workflow browser call cancelled')
    this.assertEnabled(request.nodeType)
    const threadId = request.context.threadId
    if (!threadId) throw new DomainRpcError('invalid_input', 'Workflow browser nodes require a threadId')
    const browser = this.browser()
    if (!browser || !browser.available) {
      throw new DomainRpcError('dependency_missing', 'The browser is not available: the Mousse desktop app is not running on this computer.')
    }
    const ownedByEngine = Boolean(request.context.runId)
    const caller = { threadId, runId: request.context.runId ?? request.idempotencyKey }
    if (ownedByEngine) this.workflowRuns.add(caller.runId)
    try {
      switch (request.nodeType) {
        case 'browser-session': {
          const url = stringField(request.config, request.input, 'url')
          if (url !== undefined && (url.length > BROWSER_HOST_MAX_URL_LENGTH || !isWebUrl(url))) {
            throw new DomainRpcError('invalid_input', 'browser-session url must be an http or https address')
          }
          // Later steps name each session's tab, so every session brings up one of its own and loads over none.
          const { tab } = await browser.open(caller, url, { newTab: true, keepAll: true, maySeeImages: false, signal: request.signal })
          return { output: { ...tab, tabId: tab.id } }
        }
        case 'browser-observe': {
          const tabId = tabIdOf(request.config, request.input)
          const seen = await browser.observe(caller, tabId, { mayAct: true, signal: request.signal })
          return {
            output: {
              tab: seen.tab,
              actionable: seen.actionable,
              imageStatus: seen.imageStatus,
              ...(seen.image ? {
                width: seen.image.width,
                height: seen.image.height,
                mimeType: seen.image.mimeType,
                data: seen.image.data
              } : {}),
              ...(seen.text !== undefined ? { text: seen.text } : {}),
              ...(seen.textTruncated ? { textTruncated: true } : {}),
              ...(seen.note ? { note: seen.note } : {})
            }
          }
        }
        case 'browser-action': {
          const tabId = tabIdOf(request.config, request.input)
          const action = actionOf(request.config, request.input)
          const done = await browser.act(caller, tabId, action, request.signal)
          return { output: { done: action.kind, tabId: done.tabId, ...(done.note ? { note: done.note } : {}) } }
        }
        case 'browser-extract':
          throw new DomainRpcError('invalid_input', 'browser-extract is not supported by the native browser (no semantic DOM extraction).')
        case 'browser-task':
          throw new DomainRpcError('invalid_input', 'browser-task is not supported by the native browser (no built-in autonomous task runner).')
        default:
          throw new DomainRpcError('invalid_input', `Unsupported workflow browser node type: ${request.nodeType}`)
      }
    } catch (error) {
      toDomainError(error)
    } finally {
      if (!ownedByEngine) browser.runEnded(caller.runId)
    }
  }
}
