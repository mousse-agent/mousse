import type { ArtifactReference, ExecutionContext, ExecutionPolicySnapshot } from '../execution/types'
import type {
  BrowserAction,
  BrowserActionResult,
  BrowserObservation,
  BrowserSessionRecord,
  BrowserTab,
  BrowserWaitCondition
} from './types'

export const BROWSER_AUTOMATION_TOOLS = [
  'browser_open',
  'browser_tabs',
  'browser_observe',
  'browser_screenshot',
  'browser_find',
  'browser_act',
  'browser_wait',
  'browser_extract',
  'browser_request_human'
] as const

export type BrowserAutomationTool = typeof BROWSER_AUTOMATION_TOOLS[number]
export type BrowserAutomationCapability = 'browser.session' | 'browser.observe' | 'browser.action' | 'browser.extract' | 'browser.task'

export interface BrowserToolDescriptor {
  readonly name: BrowserAutomationTool
  readonly description: string
  readonly capability: BrowserAutomationCapability
  readonly vision: boolean
  readonly effect: 'read' | 'write' | 'external'
}

export interface BrowserToolContext {
  readonly execution: ExecutionContext
  readonly policy: ExecutionPolicySnapshot
  readonly signal?: AbortSignal
  readonly vision?: boolean
  /** Host-selected target. Models cannot supply or change this through tool arguments. */
  readonly target?: { readonly backend: 'electron-attached'; readonly uiTabId: string } | { readonly backend: 'managed-chromium' }
  /**
   * Host-held reader of the files this call may upload into a page (a bot's own folders and those its owner allowed, a
   * thread's project folder). Built by the host from the turn it runs in, never from tool arguments. Absent: no upload.
   */
  readonly uploads?: BrowserUploadSource
}

/** Opens files a browser upload names, each only if the caller may read it (`BrowserToolContext.uploads`). */
export interface BrowserUploadSource {
  /** Opens the file at the full `path`, or throws a refusal (`artifact_denied`) that tells the model why. */
  open(path: string): Promise<BrowserUploadFile>
}

/** One file opened for an upload: read through the handle the access check was made on. */
export interface BrowserUploadFile {
  /** Its real path. */
  readonly real: string
  /** Its size when it was opened. */
  readonly size: number
  /** Reads up to `length` bytes at `position` into `buffer`; resolves with how many it read. */
  read(buffer: Uint8Array, length: number, position: number): Promise<number>
  close(): Promise<void>
}

export interface BrowserOpenArgs {
  url?: string
  persistent?: boolean
  workspaceId?: string
}

/**
 * What `browser_tabs` does: the session's tabs (`list`, `new`, `switch`, `close`), or a subagent's use of its parent's
 * session (`take`, `hand_back`).
 */
export type BrowserTabsOperation = 'list' | 'new' | 'switch' | 'close' | 'take' | 'hand_back'

export interface BrowserTabsArgs {
  /** Every operation names its session, except `take` (default: the parent's newest) and `hand_back` (default: all held). */
  sessionId?: string
  operation?: BrowserTabsOperation
  tabId?: string
  url?: string
}

export interface BrowserObserveArgs {
  sessionId: string
  tabId?: string
  ref?: string
  includeScreenshot?: boolean
  maxElements?: number
}

export interface BrowserFindArgs {
  sessionId: string
  tabId: string
  query: string
  role?: string
  ref?: string
}

export interface BrowserActArgs {
  sessionId: string
  tabId: string
  generation: number
  observationId: string
  controlLeaseId: string
  action: BrowserAction
  timeoutMs?: number
  expected?: BrowserWaitCondition
}

export interface BrowserWaitArgs {
  sessionId: string
  tabId: string
  condition: BrowserWaitCondition
  timeoutMs?: number
}

export interface BrowserExtractArgs {
  sessionId: string
  tabId: string
  ref?: string
  schema?: unknown
}

export interface BrowserRequestHumanArgs {
  sessionId: string
  reason: string
  operation?: string
}

export type BrowserToolArgs =
  | BrowserOpenArgs
  | BrowserTabsArgs
  | BrowserObserveArgs
  | BrowserFindArgs
  | BrowserActArgs
  | BrowserWaitArgs
  | BrowserExtractArgs
  | BrowserRequestHumanArgs

export interface BrowserToolOutput {
  readonly capabilities?: import('./capabilities').BrowserBackendCapabilities
  readonly session?: BrowserSessionRecord
  readonly observation?: BrowserObservation
  readonly tabs?: BrowserTab[]
  /** The tab `browser_tabs` `new` opened (host-side: its caller keeps it, whatever else opened meanwhile). */
  readonly tab?: BrowserTab
  readonly matches?: unknown[]
  readonly observationId?: string
  /** `browser_find`: whether more elements matched than it returned, and the session state it read them in. */
  readonly truncated?: boolean
  readonly generation?: number
  readonly controlLeaseId?: string
  readonly action?: BrowserActionResult
  readonly extraction?: unknown
  readonly artifacts?: ArtifactReference[]
  /** `message`: what the agent should do next, when its host has more to say than the tool's description. */
  readonly handoff?: { requestId: string; state: 'waiting-human'; message?: string }
  /** How the page `browser_open` (or a tab opened on a URL) went: ready, still loading, or failed with its class. */
  readonly navigation?: import('./navigation').BrowserNavigation
  /** `browser_tabs` `hand_back`: the sessions that went back to the parent thread. */
  readonly handedBack?: string[]
}

export interface BrowserToolError {
  readonly errorInfo?: import('../errors').ErrorInfo
  readonly code: string
  readonly message: string
  readonly details?: Record<string, unknown>
}

export type BrowserToolResult =
  | { readonly ok: true; readonly value: BrowserToolOutput }
  | { readonly ok: false; readonly error: BrowserToolError }

export interface BrowserWorkflowRequest {
  readonly nodeType: 'browser-session' | 'browser-observe' | 'browser-action' | 'browser-extract' | 'browser-task'
  readonly config: Record<string, unknown>
  readonly input: unknown
  readonly context: ExecutionContext
  readonly policy: ExecutionPolicySnapshot
  readonly signal: AbortSignal
  readonly vision?: boolean
}

export interface BrowserWorkflowAdapter {
  invoke(request: BrowserWorkflowRequest): Promise<{ output: unknown; artifacts?: ArtifactReference[] }>
}
