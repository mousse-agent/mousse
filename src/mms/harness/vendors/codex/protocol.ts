/**
 * The slice of the Codex app-server protocol (codex-cli 0.162, `codex app-server
 * generate-ts`) that Mousse uses, hand-written from the generated schema. Only the fields Mousse
 * reads or sends are typed; servers add fields freely, so readers stay tolerant of extras.
 *
 * Wire format: one JSON object per line on stdio, JSON-RPC 2.0 shaped but without the `jsonrpc`
 * member. A request has `id` and `method`, a notification only `method`, a response `id` with
 * `result` or `error`. Both sides send requests: the server asks the client for approvals and
 * user input.
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

export type RequestId = string | number

export interface RpcError {
  code: number
  message: string
  data?: unknown
}

// ---------------------------------------------------------------------------------------------
// Client → server requests

export interface InitializeParams {
  clientInfo: { name: string; title: string | null; version: string }
  capabilities: { experimentalApi: boolean; requestAttestation: boolean; optOutNotificationMethods?: string[] | null } | null
}
export interface InitializeResponse {
  userAgent: string
  /** Absolute path of the server's `$CODEX_HOME` (the user's `~/.codex` unless inherited). */
  codexHome: string
  platformFamily: string
  platformOs: string
}

export type CodexAccount =
  | { type: 'apiKey' }
  | { type: 'chatgpt'; email: string | null; planType: string }
  | { type: 'amazonBedrock'; usesCodexManagedCredentials: boolean }
export interface AccountReadParams {
  refreshToken?: boolean
}
export interface AccountReadResponse {
  account: CodexAccount | null
  requiresOpenaiAuth: boolean
  workspaceRouting?: { chatgptAccountId: string } | null
}
/** `getAuthStatus`: how Codex is signed in, with its current access token when `includeToken` is set. */
export interface GetAuthStatusParams {
  includeToken?: boolean
  refreshToken?: boolean
}
export interface GetAuthStatusResponse {
  authMethod?: string | null
  authToken?: string | null
}
/**
 * `account/login/start` (codex-cli 0.172 v2 schema). Mousse starts only ChatGPT sign-ins: the browser one (Codex runs
 * its own localhost callback server and answers with the link to open), or, for a sign-in started on another computer,
 * the device code one (a page and a one-time code that work from any browser). Both end with `account/login/completed`.
 */
export interface LoginAccountParams {
  type: 'chatgpt' | 'chatgptDeviceCode'
}
export type LoginAccountResponse =
  | { type: 'chatgpt'; loginId: string; authUrl: string }
  | { type: 'chatgptDeviceCode'; loginId: string; verificationUrl: string; userCode: string }
  | { type: string; loginId?: string }
/** `account/login/cancel`: ends a sign-in `account/login/start` began. */
export interface CancelLoginAccountParams {
  loginId: string
}
export interface CancelLoginAccountResponse {
  status: 'canceled' | 'notFound'
}

export interface ModelListParams {
  cursor?: string | null
  limit?: number | null
  includeHidden?: boolean | null
}
export interface CodexModel {
  id: string
  model: string
  displayName: string
  description: string
  hidden: boolean
  supportedReasoningEfforts: Array<{ reasoningEffort: string; description: string }>
  defaultReasoningEffort: string
  inputModalities?: string[]
  isDefault: boolean
  /** The model's subagent tools: null for none, `v1` or `v2` (`codexOneShotRunsOn`). Absent from older Codex. */
  multiAgentVersion?: string | null
}
export interface ModelListResponse {
  data: CodexModel[]
  nextCursor: string | null
}

export type AskForApproval = 'untrusted' | 'on-request' | 'never'
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type SandboxPolicy =
  | { type: 'readOnly'; networkAccess: boolean }
  | { type: 'dangerFullAccess' }
  | {
      type: 'workspaceWrite'
      writableRoots: string[]
      networkAccess: boolean
      excludeTmpdirEnvVar: boolean
      excludeSlashTmp: boolean
    }

/** Config overrides layered over `config.toml` for one thread; dotted keys are accepted. */
export type ThreadConfig = Record<string, JsonValue>

export interface ThreadStartParams {
  model?: string | null
  /** Model provider id; overrides `model_provider` from any config layer. */
  modelProvider?: string | null
  cwd?: string | null
  approvalPolicy?: AskForApproval | null
  sandbox?: SandboxMode | null
  /** A named permission profile (defined in `config`); never together with `sandbox`. */
  permissions?: string | null
  config?: ThreadConfig | null
  developerInstructions?: string | null
  /** Replaces Codex's own base instructions (a one-shot's system text). */
  baseInstructions?: string | null
  /** Kept in memory only: never written to Codex's session history (a one-shot). */
  ephemeral?: boolean | null
}
export interface ThreadResumeParams extends ThreadStartParams {
  threadId: string
  /** Skip hydrating `thread.turns`; Mousse never reads them. */
  excludeTurns?: boolean
}
export interface CodexThread {
  id: string
}
export interface ThreadStartResponse {
  thread: CodexThread
  /** The model the thread resolved (the config default when none was requested). */
  model: string
  /** The model provider the thread resolved; its credentials pay for the turns. */
  modelProvider: string
  cwd: string
}
export type ThreadResumeResponse = ThreadStartResponse
/** Loads the thread from disk into a new thread, with these overrides applied. */
export type ThreadForkParams = ThreadResumeParams
export type ThreadForkResponse = ThreadStartResponse
export interface ThreadUnsubscribeResponse {
  status: 'notLoaded' | 'notSubscribed' | 'unsubscribed'
}

export type UserInput =
  | { type: 'text'; text: string; text_elements: unknown[] }
  | { type: 'image'; url: string }

export interface TurnStartParams {
  threadId: string
  input: UserInput[]
  cwd?: string | null
  approvalPolicy?: AskForApproval | null
  sandboxPolicy?: SandboxPolicy | null
  /** A named permission profile of the thread's config; never together with `sandboxPolicy`. */
  permissions?: string | null
  model?: string | null
  effort?: string | null
  /** How much of the model's reasoning comes back as summary text; the server sends none unless asked. */
  summary?: 'auto' | 'concise' | 'detailed' | 'none' | null
}
export type TurnStatus = 'completed' | 'interrupted' | 'failed' | 'inProgress'
export interface TurnError {
  message: string
  additionalDetails?: string | null
  codexErrorInfo?: CodexErrorInfo | null
}

/**
 * What kind of failure ended a turn, as the app-server names it: a bare kind (`usageLimitExceeded`,
 * `unauthorized`, `serverOverloaded`, `badRequest`, …) or a one-key object whose value may carry the
 * upstream HTTP status (`{ "responseStreamFailed": { "httpStatusCode": 503 } }`). Kinds are read
 * leniently: an unknown one reads as itself and maps like any other unknown failure.
 */
export type CodexErrorKind =
  | 'contextWindowExceeded'
  | 'usageLimitExceeded'
  | 'serverOverloaded'
  | 'httpConnectionFailed'
  | 'responseStreamConnectionFailed'
  | 'responseStreamDisconnected'
  | 'responseTooManyFailedAttempts'
  | 'internalServerError'
  | 'unauthorized'
  | 'badRequest'
  | 'threadRollbackFailed'
  | 'sandboxError'
  | 'other'
export type CodexErrorInfo = CodexErrorKind | string | { [kind: string]: { httpStatusCode?: number | null } | null | undefined }

/** The kind of a `codexErrorInfo` (a bare string, or the single key of an object variant). */
export function codexErrorKind(info: unknown): string | undefined {
  if (typeof info === 'string') return info || undefined
  if (!info || typeof info !== 'object' || Array.isArray(info)) return undefined
  const keys = Object.keys(info)
  return keys.length === 1 ? keys[0] : undefined
}

/** The upstream HTTP status an object variant of `codexErrorInfo` carries, when it is a valid one. */
export function codexHttpStatus(info: unknown): number | undefined {
  if (!info || typeof info !== 'object' || Array.isArray(info)) return undefined
  const kind = codexErrorKind(info)
  const detail = kind ? (info as Record<string, unknown>)[kind] : undefined
  const status = detail && typeof detail === 'object' ? (detail as { httpStatusCode?: unknown }).httpStatusCode : undefined
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined
}

/** One plan window of the account's rate limits. */
export interface RateLimitWindow {
  usedPercent: number
  windowDurationMins: number | null
  /** Epoch seconds. */
  resetsAt: number | null
}
export interface RateLimitSnapshot {
  primary: RateLimitWindow | null
  secondary: RateLimitWindow | null
  rateLimitReachedType?: string | null
  /** The ChatGPT plan the limits belong to (`plus`, `pro`), when the server says. */
  planType?: string | null
  /** Mousse's own: the reset credits of the read reply (`rateLimitResetCredits`), kept with the snapshot. */
  rateLimitResetCredits?: RateLimitResetCredits
}
/** Rate-limit reset credits as `account/rateLimits/read` reports them (only the fields Mousse keeps). */
export interface RateLimitResetCredits {
  availableCount: number
  credits?: Array<{ id?: string; resetType?: string; status?: string; title?: string; expiresAt?: number }>
}
/**
 * `account/rateLimitResetCredit/consume`: uses one reset credit. `idempotencyKey` names the attempt
 * (the same key on a retry); without `creditId` the server picks the next available credit.
 */
export interface ConsumeResetCreditParams {
  idempotencyKey: string
  creditId?: string | null
}
export interface ConsumeResetCreditResponse {
  outcome: 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed'
}
export interface RateLimitsReadResponse {
  rateLimits: RateLimitSnapshot
  rateLimitResetCredits?: unknown
}
export interface CodexTurn {
  id: string
  status: TurnStatus
  error: TurnError | null
}
export interface TurnStartResponse {
  turn: CodexTurn
}

export interface TurnSteerParams {
  threadId: string
  input: UserInput[]
  /** Precondition: the request fails unless this is the thread's active turn. */
  expectedTurnId: string
  /** Echoed as the `clientId` of the `userMessage` item the steer becomes, once the turn reads it. */
  clientUserMessageId?: string
}
export interface TurnSteerResponse {
  turnId: string
}

export interface TurnInterruptParams {
  threadId: string
  /**
   * The turn to stop. An empty string submits an interrupt of whatever turn the thread is running
   * (a no-op on an idle thread); the reply only says the interrupt was submitted, not that the
   * turn stopped.
   */
  turnId: string
}
export type TurnInterruptResponse = Record<string, never>

/** What a thread is doing, as the server reports it (`thread.status.type`). */
export type ThreadStatusType = 'idle' | 'active' | 'notLoaded' | 'systemError'
export const THREAD_STATUS_TYPES: readonly string[] = ['idle', 'active', 'notLoaded', 'systemError']

/**
 * `thread/list` filters are experimental (`experimentalApi: true` at `initialize`); an older server
 * ignores them. `parentThreadId` and `ancestorThreadId` exclude each other. `ancestorThreadId`
 * lists the thread's descendants at any depth. Rows are typed loosely: `helperTree` validates them.
 */
export interface ThreadListParams {
  ancestorThreadId?: string | null
  parentThreadId?: string | null
  /** Skip the JSONL scan; relation filters need the state database anyway. */
  useStateDbOnly?: boolean
  limit?: number | null
  cursor?: string | null
}
export interface ThreadListResponse {
  data: unknown[]
  nextCursor?: string | null
}
export interface ThreadReadParams {
  threadId: string
}
export interface ThreadReadResponse {
  /** `id`, `status.type`, `parentThreadId` (null for a root thread) and `createdAt` (unix seconds). */
  thread: unknown
}

export interface ConfigReadParams {
  /** Resolves project config layers as seen from this directory. */
  cwd?: string | null
  includeLayers?: boolean
}
type McpServerEntry = { enabled?: boolean | null } | null
export interface ConfigReadResponse {
  /** The effective config, including the auth store mode and MCP servers. */
  config: { mcp_servers?: Record<string, McpServerEntry> | null } & Record<string, unknown>
  /** Each layer (user, system, project) with why it is switched off, when it is; requires `includeLayers`. */
  layers?: Array<{ name?: { type: string; file?: string; dotCodexFolder?: string }; disabledReason: string | null; config?: { mcp_servers?: Record<string, McpServerEntry> | null } | null }> | null
}

/** Request methods Mousse calls, with their params and results. `account/logout` is deliberately absent. */
export interface CodexRequestMap {
  initialize: { params: InitializeParams; result: InitializeResponse }
  'config/read': { params: ConfigReadParams; result: ConfigReadResponse }
  'experimentalFeature/list': { params: { limit: number }; result: { data: Array<{ name: string; defaultEnabled: boolean }> } }
  /** The skills Codex finds for each folder, its own and the user's. `forceReload` reads the disk again. */
  'skills/list': { params: { cwds: string[]; forceReload?: boolean }; result: { data: Array<{ skills: Array<{ path: string }> }> } }
  /** Ends every command the thread still runs (experimental; in 0.162.1 and 0.180.0). */
  'thread/backgroundTerminals/clean': { params: { threadId: string }; result: Record<string, never> }
  'account/read': { params: AccountReadParams; result: AccountReadResponse }
  getAuthStatus: { params: GetAuthStatusParams; result: GetAuthStatusResponse }
  'account/login/start': { params: LoginAccountParams; result: LoginAccountResponse }
  'account/login/cancel': { params: CancelLoginAccountParams; result: CancelLoginAccountResponse }
  'account/rateLimits/read': { params: undefined; result: RateLimitsReadResponse }
  'account/rateLimitResetCredit/consume': { params: ConsumeResetCreditParams; result: ConsumeResetCreditResponse }
  'model/list': { params: ModelListParams; result: ModelListResponse }
  'thread/start': { params: ThreadStartParams; result: ThreadStartResponse }
  'thread/resume': { params: ThreadResumeParams; result: ThreadResumeResponse }
  'thread/fork': { params: ThreadForkParams; result: ThreadForkResponse }
  'thread/unsubscribe': { params: { threadId: string }; result: ThreadUnsubscribeResponse }
  /** Deletes a thread for good: its session file and what Codex records of it (Codex 0.177 and later). */
  'thread/delete': { params: { threadId: string }; result: Record<string, never> }
  /** Compacts the thread's context now; it runs as a turn and ends with that turn's `turn/completed`. */
  'thread/compact/start': { params: { threadId: string }; result: Record<string, never> }
  'turn/start': { params: TurnStartParams; result: TurnStartResponse }
  'turn/steer': { params: TurnSteerParams; result: TurnSteerResponse }
  'turn/interrupt': { params: TurnInterruptParams; result: TurnInterruptResponse }
  'thread/list': { params: ThreadListParams; result: ThreadListResponse }
  'thread/read': { params: ThreadReadParams; result: ThreadReadResponse }
}
export type CodexMethod = keyof CodexRequestMap

// ---------------------------------------------------------------------------------------------
// Server → client notifications

export type ThreadItem =
  | { type: 'userMessage'; id: string; content?: UserInput[]; clientId?: string }
  | { type: 'agentMessage'; id: string; text: string; phase?: string | null }
  | { type: 'reasoning'; id: string; summary?: string[]; content?: string[] }
  | { type: 'plan'; id: string; text?: string }
  | {
      type: 'commandExecution'
      id: string
      command: string
      cwd?: string
      /** `inProgress`, `completed`, `failed` or `declined`. */
      status: string
      exitCode?: number | null
      /** stdout and stderr together, whole, on `item/completed`. */
      aggregatedOutput?: string | null
      durationMs?: number | null
      processId?: string | null
    }
  | {
      type: 'fileChange'
      id: string
      /** `diff` is a unified diff for an update, and the file's text as it is for an add or a delete. */
      changes: Array<{ path: string; kind: { type: string; move_path?: string | null }; diff: string }>
      status: string
    }
  | {
      type: 'mcpToolCall'
      id: string
      server: string
      tool: string
      status: string
      arguments?: unknown
      result?: { content?: unknown; structuredContent?: unknown } | null
      error?: { message?: string } | null
      durationMs?: number | null
    }
  | {
      type: 'dynamicToolCall'
      id: string
      tool: string
      status: string
      arguments?: unknown
      contentItems?: Array<{ type: string; text?: string }> | null
      success?: boolean | null
      durationMs?: number | null
    }
  | {
      type: 'webSearch'
      id: string
      query?: string
      action?: { type: 'search'; query?: string; queries?: string[] } | { type: 'open_page'; url?: string } | { type: string } | null
      results?: unknown[] | null
    }
  | {
      type: 'collabAgentToolCall'
      id: string
      /** `spawnAgent` starts a helper (`receiverThreadIds` names it); the others talk to or wait for one. */
      tool: string
      status?: string
      receiverThreadIds?: string[]
      prompt?: string | null
      model?: string | null
      agentsStates?: Record<string, { status?: string; message?: string | null }>
    }
  | { type: 'subAgentActivity'; id: string; kind: string; agentThreadId: string; model?: string | null }
  /**
   * Codex compacts the thread inside a turn, before the turn's message or between its steps: `item/started`, then
   * `item/completed` once the summary replaced the history. A failed one gets no completion (Codex 0.180).
   */
  | { type: 'contextCompaction'; id: string }
  | { type: string; id: string }

export interface TokenUsageBreakdown {
  totalTokens: number
  inputTokens: number
  cachedInputTokens: number
  cacheWriteInputTokens: number
  outputTokens: number
  reasoningOutputTokens: number
}

export interface CodexNotificationMap {
  'turn/started': { threadId: string; turn: CodexTurn }
  'turn/completed': { threadId: string; turn: CodexTurn }
  'item/started': { threadId: string; turnId: string; item: ThreadItem }
  'item/completed': { threadId: string; turnId: string; item: ThreadItem }
  'item/agentMessage/delta': { threadId: string; turnId: string; itemId: string; delta: string }
  /** A running command's output, in order, until its `item/completed` brings the whole of it. */
  'item/commandExecution/outputDelta': { threadId: string; turnId: string; itemId: string; delta: string }
  /** The model's plan for the turn; there is no completion of its own. */
  'turn/plan/updated': { threadId: string; turnId: string; explanation: string | null; plan: Array<{ step: string; status: string }> }
  /** `summaryIndex`: which summary part of the reasoning item the delta belongs to; a new part is a new paragraph. */
  'item/reasoning/summaryTextDelta': { threadId: string; turnId: string; itemId: string; delta: string; summaryIndex?: number }
  'thread/tokenUsage/updated': {
    threadId: string
    turnId: string
    tokenUsage: { total: TokenUsageBreakdown; last: TokenUsageBreakdown; modelContextWindow: number | null }
  }
  error: { threadId: string; turnId: string; error: TurnError; willRetry: boolean }
  'account/updated': { authMode: string | null; planType?: string | null }
  /** The end of a sign-in `account/login/start` began, for its `loginId`. */
  'account/login/completed': { loginId?: string | null; success: boolean; error?: string | null }
  'account/rateLimits/updated': { rateLimits: RateLimitSnapshot }
  /** Broadcast to every connection, not only subscribers of the thread. */
  'thread/status/changed': { threadId: string; status: { type: string } }
  'thread/closed': { threadId: string }
}

export interface CodexNotification {
  method: string
  params: unknown
}

/** `params` of `notification` when it is `method`; undefined otherwise. */
export function notificationParams<M extends keyof CodexNotificationMap>(
  notification: CodexNotification,
  method: M
): CodexNotificationMap[M] | undefined {
  return notification.method === method && notification.params && typeof notification.params === 'object'
    ? (notification.params as CodexNotificationMap[M])
    : undefined
}

// ---------------------------------------------------------------------------------------------
// Server → client requests

export type CommandApprovalDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel'
export interface CommandExecutionApprovalParams {
  threadId: string
  turnId: string
  itemId: string
  reason?: string | null
  command?: string | null
  cwd?: string | null
  /** Sandbox permissions the command asks for beyond its thread's (experimental). */
  additionalPermissions?: unknown
}
export type FileChangeApprovalDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel'
export interface FileChangeApprovalParams {
  threadId: string
  turnId: string
  itemId: string
  reason?: string | null
  grantRoot?: string | null
}
export interface ToolRequestUserInputParams {
  threadId: string
  turnId: string
  itemId: string
  questions: Array<{
    id: string
    header: string
    question: string
    isOther: boolean
    isSecret: boolean
    options: Array<{ label: string; description: string }> | null
  }>
}
export interface ToolRequestUserInputResponse {
  answers: Record<string, { answers: string[] }>
}

export interface CodexServerRequestMap {
  'item/commandExecution/requestApproval': {
    params: CommandExecutionApprovalParams
    result: { decision: CommandApprovalDecision }
  }
  'item/fileChange/requestApproval': {
    params: FileChangeApprovalParams
    result: { decision: FileChangeApprovalDecision }
  }
  'item/tool/requestUserInput': { params: ToolRequestUserInputParams; result: ToolRequestUserInputResponse }
  'item/permissions/requestApproval': {
    params: { threadId: string; turnId: string; itemId: string; reason: string | null }
    result: { permissions: Record<string, never>; scope: 'turn' | 'session' }
  }
  'mcpServer/elicitation/request': {
    params: { threadId: string; turnId: string | null; serverName: string; message?: string }
    result: { action: 'accept' | 'decline' | 'cancel'; content: null; _meta: null }
  }
}

export interface CodexServerRequest {
  id: RequestId
  method: string
  params: unknown
}

/** Error codes the server uses and Mousse reports back. */
export const RPC_INVALID_REQUEST = -32600
export const RPC_METHOD_NOT_FOUND = -32601
export const RPC_INTERNAL_ERROR = -32603
