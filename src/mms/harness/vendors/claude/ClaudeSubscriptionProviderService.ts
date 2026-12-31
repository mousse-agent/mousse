import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { trackChildProcess, untrackChildProcess } from '../../../diagnostics/liveCounts'
import { turnBoundaryMark } from '../../../diagnostics/turnBoundary'
import { recordSessionReplaced } from '../../sessionTelemetry'
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import type { EffortLevel, ModelInfo, Options, PermissionMode, Query, SDKMessage, SDKResultMessage, SDKUserMessage, SettingSource, Settings as SdkSettings } from '@anthropic-ai/claude-agent-sdk'
import type {
  ClaudeSubscriptionStatus,
  CliProviderConfig,
  CliProviderConfigPatch,
  ConfiguredProvider,
  ProviderLoginOption,
  ProviderLoginResult,
  ProviderUsage,
  UsageAccount,
  UsageAccountIdentity,
  UsageProxyKeyResult
} from '../../../../shared/providerAuth'
import type { LlmModelOption, LlmProviderOption } from '../../../../shared/settings'
import { promptCacheHourOn, type CredentialKind, type PromptCacheHour } from '../../../../shared/harness/status'
import type { ChatImageAttachment } from '../../../../shared/types'
import { providerTakesImage } from '../../../../shared/imageLimits'
import { normalizePermissionMode, permissionModeAllows, type PermissionLimits, type PermissionMode as ThreadPermissionMode } from '../../../../shared/permissionMode'
import { applyEffortToModelId, lowestReasoningLevel, parseThinkingSuffixFromModelId, supportedEffortOf } from '../../../../shared/modelVariants'
import { ONE_SHOT_SINGLE_REQUEST_ENV, ONE_SHOT_SPARE_IDLE_MS, ONE_SHOT_SPARE_SYSTEM, OneShotInput, oneShotLaunchKey, oneShotSpareMessage, oneShotUsesSpare, type OneShotSpare } from './oneShotSpare'
import { releasePlace, reservePlace, spawnInPlace, type PlaceProcess } from '../../oneShot/places'
import type { OneShotEvents, OneShotTransport, OneShotWireRequest } from '../../oneShot/route'
import { AppError } from '../../../../shared/errors'
import { PROVIDER_TURN_CAP, harnessAppError } from '../../../../shared/harness/types'
import type { ProviderToolEvent } from '../../../../shared/agentActivity'
import type { ProviderBackgroundTask } from '../../../../shared/backgroundWork'
import type { ProviderCheckpoint } from '../../../run/types'
import { CLAUDE_INSTANCE_ID } from '../../../../shared/providerInstances'
import { catalogModelsOnRoute, MODEL_CATALOG_FORMAT, type ModelCatalog, type ModelCatalogEntry, type ModelCatalogRoute } from '../../../../shared/modelCatalog'
import { bundledModelCatalog, catalogForThisMousse } from '../../../models/modelCatalog'
import { atomicWriteJsonSync } from '../../../data/AtomicFs'
import type { UserQuestionService } from '../../../orchestrator/UserQuestionService'
import { exactDirectory } from '../../../run/approvalFingerprint'
import { APPROVALS_REFUSED_MESSAGE, QUESTIONS_REFUSED_MESSAGE } from '../../acp/permissions'
import { CLAUDE_MOUSSE_TOOL_PREFIX, claudeMcpServers, isMousseServerTool, MOUSSE_MCP_SERVER_NAME, MOUSSE_RELAY_SERVER_NAME } from '../../../run/mcp/attachment'
import type { McpAttachment, McpRelayAttachment } from '../../../run/mcp/MousseMcpServer'
import { TURN_TOKEN_KEY } from '../../../run/mcp/appTools/registry'
import type { LoginSession } from '../../../providers/LoginSession'
import { lockedEnv, withEnforced } from '../../env'
import { CLAUDE_BOT_FILE_DATA_NOTE, CLAUDE_FILE_TEXT_TOOLS, CLAUDE_BOT_REMOVED_OPTIONS, CLAUDE_PLAN_TOOLS, claudeBotTemp, claudeCommandEnvFile, claudeHeldCommandEnvFile, claudeCommandsRefusal, holdClaudeBotTemp, ClaudeBotGate, claudeBotOptions, claudeBotSettingsFile, claudeOwnStorage, type ClaudeBotTurn } from '../../claude/botTurn'
import {
  claudeExtraArgs,
  cliFingerprint,
  cliLaunch,
  requireExecutable,
  sharedCliVersions,
  storedCliArgs,
  storedCliEnv,
  withUserEnv,
  type CliLaunch,
  type CliVersionCache,
  type StoredCliConfig
} from '../../cliConfig'
import { resolveWindowsShim } from '../../resolveWindowsShim'
import { claudeAccountSubject, claudeAskSources, claudeAutoModeDisabled, claudeBypassDisabled, claudeCacheTtlChoice, claudeChoosesCacheTtl, claudeEffectiveEnvironment, claudeEffectiveVariable, claudeSignInEnvironment, claudeTurnCredentialKey, claudeTurnVariable, type ClaudeSettingsOptions } from './accountSubject'
import {
  ClaudeMetricsCollector,
  ClaudeNativeEditCounter,
  type ClaudeSubscriptionMetrics,
  type ClaudeUsageBaseline
} from './metrics'
import { parseClaudeSubscriptionUsage } from './usage'
import { checkProxyKey, listedProxySeats, localProxyOrigin, previewLocalProxyClaudeAccounts, PROXY_KEY_VARIABLES, readLocalProxyClaudeAccount, readLocalProxyClaudeUsage, readLocalProxySeats, type ProxyUsage, type ProxyUsageOptions } from './localProxyUsage'
import { UsageProxyKeyStore } from '../../../providers/usageProxyKeys'
import { claudeMcpToolBlocked, claudeProxiedMcpServer, type ClaudeTurnIntegrations } from './integrations'
import { claudeHelperFolders, withFoldersOnPath } from '../../../bots/sandbox/linuxHelpers'
import {
  CLAUDE_MCP_POLICY_CODE, claudeInputMcpEnv, claudeLiteralServers, claudeMcpLeftOut, claudeMcpLeftOutText, claudeMcpPolicyForbidsAdded, claudeMcpPolicyText, claudeMcpRegistrationMs, claudeMcpStrings,
  CLAUDE_MCP_START_FOLDER, claudeStartupMcpOptions, sweepClaudeMcpStartFolders, ClaudeStderrTail, dropMousseServers, promptAfter, promptUntil, registerClaudeMcpServers, registerUserServersLater, withoutLiteralDollar,
  type ClaudeMcpLeftOut, type ClaudeMcpServers, type ClaudeStartupChannel
} from './mcpRegistration'
import { claudeActionOf, claudeChildToolDenial, claudePermissionKey } from './childPolicy'
import { claudeReportedMode, describeFullAccessAsker, FULL_ACCESS_REFUSED, fullAccessAsker, type ClaudeAskFacts } from './fullAccessAsk'
import { CancelInProgress, claudeQueryProcess, DEFAULT_LIVE_TIMINGS, lifecycleOf, LiveSession, mainTurnModelOutput, noteClaudeQuerySpawn, type ClaudeProcess, type LiveRun, type LiveTimings } from './liveSession'
import { spawnProviderProcess, windowsProviderTree, type WindowsProviderTree } from '../../windowsProviderProcess'
import { reapProcessTree, type SpawnedRoot } from '../../stopProcesses'
import { CLAUDE_TURN_EXTRA_ARGS, TurnFrames } from './turnFrames'
import { OneShotTurnOutput } from './oneShotTurn'
import { providerApiError, providerReportedError, providerStatusError, readUsageLimit } from '../../../orchestrator/providerErrors'
import type { ProviderRetries } from '../../../../shared/providerRetry'
import { USAGE_LIMIT_HOLD_MS, usageLimitFromResult, usageLimitFromWindows, type RejectedWindows } from './usageLimit'
import type { ChildTurnPolicy, DeliveryBatch, DeliveryTrigger, TurnDeliveryPort, TurnReplacement, TurnStatus } from '../../adapter'
import type { ContinuationInfo, MovedCommandEvent, OneShotSpec, ProviderTaskEnd } from '../../driver'
import { claudeHomeOf, cutBefore, cutRefused, KEPT_TURNS, sessionEnd, type SessionTurn } from './sessionCuts'
import { claudeMaskedToolOutput } from './secretOutput'
import { prepareSteerImages, type PrepareImages } from '../../steerImages'
import type { SecretMasker } from '../../../secrets/secretMasking'
import { SavedSessions } from './savedSessions'
import { ensureThreadWorkspace, threadWorkspaceFolder } from '../../threadWorkspace'
import { threadGitEnv } from '../../../git/threadPushes'
import { removeClaudeSessions } from '../../sessionFiles'
import { holdsHead, withTurnEnd, type SessionHead } from '../../sessionHead'
import { CLAUDE_SESSION_MARKERS } from '../../../terminals/programEnvironment'

/**
 * How long a Claude Code process closed by Stop may take to exit by itself before its tree is killed. Claude Code ends
 * the commands it runs within a few hundred milliseconds of the interrupt; one still running after this ignores the
 * Stop (seen keeping its requests and helpers going for about 7 s).
 */
const CLAUDE_STOP_GRACE_MS = 1_000
/**
 * How long a stopped one-shot query that carries unread steers is still read before the turn decides their fate: its
 * process was sent SIGTERM, and what it wrote before it exited (a sign it read the steers) still counts. Past this the
 * steers it has not been seen reading are handed back. Longer than the grace, so a process `reapClosed` kills is gone by then.
 */
const ONE_SHOT_STOP_DRAIN_MS = 1_500
/**
 * How long a one-shot query that answered may take to exit on its own (Claude Code writes its session and closes, about
 * half a second) before it is closed. The turn does not wait for it; the thread's next start does (`oneShotExits`).
 */
const ONE_SHOT_EXIT_WAIT_MS = 15_000
/**
 * How long a one-shot query may write nothing between turns, its prompt not begun, before its process is ended. Its input
 * stays open for the prompt (`promptUntil`), so a Claude Code that never took it would wait for ever. It says it has a
 * prompt within milliseconds of reading it.
 */
const ONE_SHOT_SILENCE_MS = 30_000

export const CLAUDE_SUBSCRIPTION_PROVIDER_ID = 'claude-subscription'
/**
 * What a live process is started for, in the order of the key `chat` builds; a change needs a new process. The model
 * and the effort are not among them: a running process switches both in place (`LiveFlags`, issue #359). Nor is the
 * Mousse credential alone: a token renewed for the same tools is registered on the running process (#358). The tools
 * Mousse's server offers under it (the agent access level and the caller's policy, `McpAttachment.tools`) are: Claude
 * Code reconnects a server whose header changed and adds the tools it gains, but keeps offering the model the ones it
 * lost.
 * A bot's chat turn adds what its process was started with (`claudeBotLaunchKey`): a change of any of it, the model
 * included, needs a new process; its effort switches in place, as a thread's does (a spoken turn runs lower). So does
 * another account: a process holds the sign-in it started with.
 */
const HARD_PARTS = ['instance', 'folder', 'instructions', 'Mousse server or its tools', 'read-only policy', 'bot launch', 'account', 'turn credentials']
/** Where the account is in the key (`HARD_PARTS`). */
const ACCOUNT_PART = HARD_PARTS.indexOf('account')
const TURN_CREDENTIALS_PART = HARD_PARTS.indexOf('turn credentials')

/** Removes the folder of a bot process's settings file (`claudeBotSettingsFile`) once nothing reads it. Never throws. */
function removeSettingsFolder(folder: string): void {
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch (error) {
    console.warn('[claude] the settings file of a bot turn could not be removed', error instanceof Error ? error.message : String(error))
  }
}

/** How long a bot's warm chat process stays open with no turn before it is closed. */
export const BOT_LIVE_IDLE_CLOSE_MS = 5 * 60_000

/**
 * What a bot's warm chat process is started with, as one digest (`HARD_PARTS`' `bot launch`): the bot's own key (lane,
 * turn kind, compiled grant: `BotAuthority.warm`), the locked launch options (folder, environment, tools, the settings
 * file's content, its system text) and the model. A turn reuses the process only while all of it is equal. The effort
 * is not part of it: the process switches it in place (`switchLiveFlags`), so a spoken turn's lower level and the
 * typed turn after it keep the warm process. Functions (the grant gate, the spawn) are not part of it: they are read
 * from the current turn on every call.
 */
export function claudeBotLaunchKey(warm: string, launch: Partial<Options>, flags: LiveFlags): string {
  const plain = Object.fromEntries(Object.entries(launch).filter(([, value]) => typeof value !== 'function' && !(value instanceof AbortController)))
  const { effort: _effort, ...started } = flags
  return createHash('sha256').update(JSON.stringify([warm, plain, started])).digest('hex')
}

/** The MCP servers registered on a live process (`LiveSession.meta.mcp`), and the Mousse attachment among them. */
interface RegisteredMcp {
  servers: ClaudeMcpServers
  /** Unknown (`token` undefined) after a renewal Claude Code did not take: the next turn registers it again. */
  mousse: { url: string; token: string | undefined; relay?: McpRelayAttachment } | null
}
/** A turn's MCP servers, by how they reach Claude Code (#358, `mcpRegistration`). */
interface TurnMcp {
  /** Registered over its input once it starts, and waited for: Mousse's own, and the user's servers Mousse runs in process. */
  registered: ClaudeMcpServers
  /** The user's other servers: through the channel Claude Code reads at its start, or registered without waiting for them. */
  startup: ClaudeMcpServers
}
/** A turn's servers without the user's: Mousse's own only, for a computer whose Claude Code policy forbids added ones. */
function mousseOnly(turn: TurnMcp): TurnMcp {
  return { registered: Object.fromEntries(Object.entries(turn.registered).filter(([name]) => name === MOUSSE_MCP_SERVER_NAME || name === MOUSSE_RELAY_SERVER_NAME)), startup: {} }
}
/** The values of variables whose names say they hold a credential, for redacting what Claude Code writes. */
function credentialValues(env: Record<string, string | undefined> | undefined): string[] {
  return Object.entries(env ?? {}).flatMap(([name, value]) => value && /KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL/i.test(name) ? [value] : [])
}
/** How a turn starts Claude Code with its MCP servers (`launch`). */
interface LaunchContext {
  threadId: string
  signal?: AbortSignal
  timeoutMs: number
  beforeStart(): void
  /** The user's servers that were left out: their registration failed. */
  leftOut(names: string[]): void
  /** The user's servers that were left out because this computer's Claude Code policy forbids added servers. */
  policy(names: string[]): void
}
/**
 * The model and effort a live process runs a turn on. Ultracode is a level here: it runs at the model's default effort
 * with Claude Code's `ultracode` setting on. Fast is Claude Code's `fastMode` setting.
 */
type LiveFlags = { model: string; effort: string | null; ultracode: boolean; fast: boolean }
/** How long Claude Code may take to switch a live process's model or effort before the turn starts a new process. */
const LIVE_FLAGS_SWITCH_MS = 15_000
const sameFlags = (a: LiveFlags | undefined, b: LiveFlags): boolean =>
  a !== undefined && a.model === b.model && a.effort === b.effort && a.ultracode === b.ultracode && a.fast === b.fast
type SavedSession = SessionHead & {
  sessionId: string
  cwd: string
  model?: string
  usageBaseline?: ClaudeUsageBaseline
  /** Provider instance that owns the session; absent on sessions saved before instances existed. */
  instanceId?: string
  /** Hash of the account and turn credential settings. Absent on older sessions, null for opaque settings. */
  credentialIdentity?: string | null
  /**
   * The session's turns, oldest first (issue #360): an undo or an edit that returns the history to
   * what one of them left resumes the session cut after it. Absent on sessions saved before.
   */
  turns?: SessionTurn[]
  /**
   * A fork's branch that no turn has made yet: the first turn resumes `from` cut at `at` into a new
   * session named `sessionId`, so the source session is never changed.
   */
  fork?: { from: string; at: string }
  /**
   * An earlier service ran the session's last turn and did not see it end. Claude Code outlives a crash of the service
   * until its turn is done, and still writes here: the next turn runs in a copy, so those writes never become the
   * conversation.
   */
  leftRunning?: true
  /** The client name (`CLAUDE_CODE_ENTRYPOINT`) the session last ran under; absent for the Agent SDK default. A compaction resumes with it, so a warm cache still matches. */
  entrypoint?: string
}
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
/** Whether a session read from its file has the shape a turn relies on, whatever else the file holds. */
function isSavedSession(value: object): value is SavedSession {
  const saved = value as Record<keyof SavedSession, unknown>
  const text = (field: unknown): boolean => field === undefined || typeof field === 'string'
  const textOrNull = (field: unknown): boolean => field === null || text(field)
  const { turns, fork, usageBaseline: usage } = saved
  return typeof saved.sessionId === 'string' && typeof saved.cwd === 'string' &&
    text(saved.model) && text(saved.instanceId) && text(saved.entrypoint) && (saved.midTurn === undefined || saved.midTurn === true) && (saved.leftRunning === undefined || saved.leftRunning === true) && textOrNull(saved.headEntryId) && textOrNull(saved.credentialIdentity) &&
    (turns === undefined || (Array.isArray(turns) && turns.every((turn) => isRecord(turn) && text(turn.prompt) && textOrNull(turn.headEntryId)))) &&
    (fork === undefined || (isRecord(fork) && typeof fork.from === 'string' && typeof fork.at === 'string')) &&
    (usage === undefined || (isRecord(usage) && typeof usage.sessionId === 'string' && isRecord(usage.modelUsage) && Object.values(usage.modelUsage).every(isRecord) &&
      (usage.precounted === undefined || isRecord(usage.precounted))))
}
type Settings = {
  /**
   * Always `cli` once loaded: Claude Code uses the sign-in from your terminal. Older versions
   * could store `isolated` (a profile-private sign-in) or nothing; both are migrated on load.
   */
  loginPolicy?: 'cli' | 'isolated'
  /** Older versions: a profile-private sign-in completed. Dropped by the migration. */
  signedIn?: boolean
  models?: LlmModelOption[]
  /** The model each listed alias resolved to, without a `[…]` suffix (`opus` → `claude-opus-5-5`), by `models` id. */
  modelRoutes?: Record<string, string>
  /** ISO time `models` was last listed by Claude Code (absent for the fallback aliases). */
  modelsRefreshedAt?: string
  /** What the older-model check found (`claudeOlderModelCheck`), for the key it ran under. */
  olderModels?: OlderModelsState
}
/**
 * The older-model check's results, by `claude` route id. `key` hashes the Claude Code program file,
 * the account and the candidate route ids: a change to any of them starts the check over. A
 * candidate with no result is unknown and is checked again on the next refresh.
 */
export type OlderModelsState = {
  key: string
  results: Record<string, OlderModelOutcome>
}
/** `runs`: Claude Code reports the model itself as applied. `refused` and `remapped` are not offered. */
export type OlderModelOutcome =
  | { outcome: 'runs'; defaultEffort?: string; ultracode?: true }
  | { outcome: 'refused' }
  | { outcome: 'remapped'; to: string }
export type ClaudeSubscriptionChatInput = {
  threadId: string
  /** Provider instance running the turn; a saved session resumes only on the same instance. */
  instanceId?: string
  /** The thread's secret masker, read at each tool result: Claude Code's tool results are masked before it keeps them. */
  secretMasker?: () => SecretMasker | undefined
  cwd: string
  model: string
  prompt: string
  /** A bot's turn Claude Code saves no session of, and none is resumed for (`TurnInput.unwritten`). */
  unwritten?: true
  /** Prefixed to the prompt: the turn's skills, mode, applet catalogue and usable Mousse tools. */
  turnPreamble?: string
  /** Immutable head entry ID before this turn (`latestModelHeadEntryId`), or `null`. */
  headEntryId?: string | null
  /** Bounded prior turns; injected as a preamble only when starting a fresh session. */
  history?: string
  /** `TurnBridge.replacement`: read when the turn starts a fresh session, in place of `turnPreamble` and `history`. */
  replacement?(): TurnReplacement
  /** Latest durable attempt checkpoint for `(threadId, instanceId)` from `RunEngine.latestCheckpoint`. */
  priorCheckpoint?: {
    sessionId?: string
    headEntryId?: string
    runtimeKey?: string
    nativeCutId?: string
    runStatus: 'completed' | 'interrupted' | 'uncertain'
  }
  /** The prompt carries history handed over from elsewhere (`TurnInput.historyHandedOver`): a fork's branch is not resumed beside it. */
  historyHandedOver?: boolean
  /** Planning this turn's handoffs failed (`TurnInput.handoffUnplanned`): a fork's branch is not trusted. */
  handoffUnplanned?: boolean
  /** The session the turn ran on and the id of the prompt Mousse pushed, once the turn succeeded. */
  onSession?: (session: { sessionId: string; promptId?: string }) => void
  images?: ChatImageAttachment[]
  signal?: AbortSignal
  /**
   * The thread's permission mode for this turn (`ask`, `accept_edits`, `auto`, `full`); absent reads as
   * the default (`accept_edits`). Enforced through Claude Code's own permission mode, the PreToolUse
   * hook and `canUseTool`; a live query follows it turn by turn. `auto` arrives only when the gateway
   * found this Claude Code able to run it (`HarnessCaps.autoPermissionMode`).
   */
  permissionMode?: ThreadPermissionMode
  /** Set for a delegated child's turns (first and resumed); see `claudeChildToolDenial`. */
  child?: ChildTurnPolicy
  /** The Mousse MCP server for this run (SPEC §15.2), and the MCP relay when the turn attaches it; null attaches no server. */
  mcp?: McpAttachment | null
  /**
   * The turn's token, stamped into every Mousse call's input (`_mousse_turn`) by Mousse's own
   * `PreToolUse` hook, so a call Claude made for an earlier turn is refused (`per_call` turn binding).
   */
  mcpTurnToken?: string
  /** Mousse's own instructions, appended to Claude Code's system prompt. */
  systemPromptAppend?: string
  /** The user's choice to keep the prompt cache for an hour on this entry (`promptCacheHourOn`); absent: the automatic default. */
  promptCacheHour?: boolean
  /**
   * `never`: a tool call that needs the user's approval, and `AskUserQuestion`, are denied without
   * asking (`RunPolicy.approvals`): nobody answers this run.
   */
  approvals?: 'never'
  /** The MCP servers and skills the user enabled in Mousse; absent attaches none. */
  integrations?: ClaudeTurnIntegrations
  /**
   * A bot's turn: it runs under `claudeBotOptions` (Claude Code's asking mode, no settings files,
   * plugins or user MCP servers) with Mousse's grant gate on every call, in the owner entry's
   * environment with their sign-in. A chat turn runs on the chat's warm process (`botKeepsWarm`)
   * and every other turn is one query. Integrations and the thread's permission mode do not apply.
   */
  locked?: ClaudeBotTurn
  /**
   * The turn is one Claude started itself, because a background task finished: it joins that turn on
   * the thread's live query and pushes no prompt.
   */
  continuation?: boolean
  /** Which of the thread's turns Claude started itself this is (`ClaudeLiveHost.continuationStarted`); absent takes the oldest. */
  continuationId?: string
  onText: (text: string) => void
  onThinking?: (text: string) => void
  /** A separator of the frames' own in the cumulative text (`TurnFrameSink.onTextSeparator`). */
  onTextSeparator?: (atOffset: number, sep: string) => void
  /** A separator of the frames' own in the cumulative thinking (`TurnFrameSink.onThinkingSeparator`). */
  onThinkingSeparator?: (atOffset: number, sep: string) => void
  /** What Claude is doing while it shows nothing (`TurnSink.status`). */
  onStatus?: (status: TurnStatus) => void
  /** Claude Code tries a failed request again. */
  onRetry?: (retry: { attempt: number; maxAttempts?: number; delayMs?: number; noResponse?: boolean; cause?: string }) => void
  /** Claude Code compacts the session inside the turn (`TurnFrameSink.onCompaction`). */
  onCompaction?: (phase: 'start' | 'complete' | 'unchanged' | 'failed') => void
  onMetrics?: (report: ClaudeSubscriptionMetrics) => void
  onLineEdits?: (lines: number) => void
  /**
   * The turn's queued messages (`TurnControl.delivery`). A live turn takes a batch as a pushed user message (`now` while
   * the model writes, `next` while a tool runs); a one-shot turn is interrupted and restarted with it. A batch is read
   * (`consumed`) once the model answers it.
   */
  delivery?: TurnDeliveryPort
  /** A batch is read: the reply's rows split there. */
  onSteerRead?: (cut?: boolean) => void
  /**
   * The turn has no reply of the model's to show when it wrote none (`TurnResult.noReply`): it ended at the aborted
   * result of a Send now's interrupt (`LiveRun.sendNowAbort`), or it was opened for a finished background task and
   * Claude never ran a turn for it.
   */
  onNoReply?: () => void
  /** A one-shot turn restarted with a steer ended with no words of the model's after it (`TurnResult.steerUnanswered`). */
  onSteerUnanswered?: () => void
  /** `AdapterHost.prepareImages`, applied to steer images right before they are sent. */
  prepareImages?: PrepareImages
  /** A person is asked about the call `callId` (an approval or a question) and it waits for them, or no longer does. */
  onToolAwaiting?: (callId: string, waiting: boolean) => void
  onTool?: (event: ProviderToolEvent) => void
}
/**
 * What the service tells the host that runs its turns (issue #142). Both calls are synchronous and a
 * throw is logged, never propagated.
 */
export interface ClaudeLiveHost {
  /** The thread's background work (agents, shells) started or ended, including an idle-cap expiry. */
  backgroundWork?(threadId: string, active: boolean): void
  /** The background tasks Claude names (its roster) changed; only for display, `backgroundWork` says whether they hold the thread. */
  backgroundTasks?(threadId: string, tasks: ProviderBackgroundTask[]): void
  /**
   * Claude started a turn of its own because background tasks finished. The host runs it as a run of
   * the thread, which calls `chat({ continuation: true, continuationId: info.id })`.
   */
  continuationStarted?(threadId: string, info: ContinuationInfo): void
  /** Something the thread's user should know: a helper's result may not have been delivered. */
  notice?(threadId: string, text: string): void
  /** A task a tool call started (a background agent or shell) ended, possibly after the call's turn settled. */
  taskEnded?(threadId: string, info: ProviderTaskEnd): void
  /** A command the agent waited for went on in the background, or its end was told or is left to Mousse. */
  movedCommand?(threadId: string, event: MovedCommandEvent): void
}
/** What a turn's permission hooks and callback read: the turn running now, not the one that created the query. */
type TurnContext = {
  input: ClaudeSubscriptionChatInput
  controller: AbortController
  integrations: ClaudeTurnIntegrations | undefined
  editCounter: ClaudeNativeEditCounter
  /** A read-only child: every call goes through the hook and canUseTool's read-only allowlist. */
  restricted: boolean
  /** The thread's permission mode this turn runs in (already lowered when Claude Code refuses to bypass). */
  permissionMode: ThreadPermissionMode
  /** A bot turn's grant gate: it decides every call, and nobody is asked. */
  locked?: ClaudeBotGate
}
type Dependencies = {
  /** The entry this service runs (default the built-in `claude`): a single request's place is recorded under it. */
  instanceId?: string
  /**
   * Mousse's model catalog as read, before version limits (default `bundledModelCatalog()`); this
   * service gates it for the running Mousse. Tests use made-up models.
   */
  modelCatalog?: () => ModelCatalog
  /** How long the older-model check may take after the live list is saved (default 20 s; tests). */
  olderCheckMs?: number
  /**
   * Live queries (the default) or `false` for one query per turn. Timings and the cap can be tuned
   * for tests.
   */
  live?: false | Partial<LiveTimings>
  /** How long a turn Claude Code holds after a rejected plan window runs before Mousse ends it (tests). */
  usageLimitHoldMs?: number
  /** `ONE_SHOT_SILENCE_MS`, for tests. */
  oneShotSilenceMs?: number
  /** How long Claude Code may take to switch a live process's model or effort (default `LIVE_FLAGS_SWITCH_MS`; tests). */
  liveFlagsSwitchMs?: number
  /** Reads the limits of a local proxy Claude Code's base URL points at (default `readLocalProxyClaudeUsage`; tests). */
  proxyUsage?: (options: ProxyUsageOptions) => Promise<ProxyUsage | undefined>
  /** The proxy's sign-ins before their usage (default `previewLocalProxyClaudeAccounts`; tests). */
  proxyAccountsPreview?: (options: ProxyUsageOptions) => Promise<ProxyUsage | undefined>
  /** One proxy sign-in's usage (default `readLocalProxyClaudeAccount`; tests). */
  proxyAccount?: (options: ProxyUsageOptions, accountId: string) => Promise<UsageAccount | undefined>
  /** Lists a local proxy's seats (default `readLocalProxySeats`; tests). */
  proxySeats?: (options: ProxyUsageOptions) => Promise<unknown>
  /** Checks a proxy key before it is saved (default `checkProxyKey`; tests). */
  checkProxyKey?: (options: { baseUrl: string | undefined; key: string; signal?: AbortSignal }) => Promise<UsageProxyKeyResult>
  /** Where proxy keys entered in Mousse are kept, encrypted (tests: a scratch file and codec). */
  proxyKeys?: UsageProxyKeyStore
  /**
   * Ends a closed Claude Code process that has not exited by itself (`reapProcessTree`), with the
   * commands it started; tests substitute the grace or the kill.
   */
  reap?: (pid: number, root?: SpawnedRoot) => Promise<'ended' | 'killed' | 'survived'>
  query?: (input: { prompt: string | AsyncIterable<SDKUserMessage>; options: Options }) => Query
  runAuth?: (
    binary: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal
  ) => Promise<string>
  /** The account of the CLI environment (default `claudeAccountSubject`). */
  accountSubject?: typeof claudeAccountSubject
  /** `claude --version` lookups (tests). */
  versions?: CliVersionCache
  /**
   * Where this instance keeps its settings, saved sessions and standalone workspaces. Default:
   * `<profileHome>/providers/claude-subscription` (the `claude` instance).
   */
  stateDir?: string
  /** Finds `claude` when no executable is set; default: PATH and `~/.local/bin`. */
  findBinary?: () => string | undefined
  /**
   * The environment Claude Code starts from, before the user's variables; default `process.env`.
   * An instance with its own Claude home sets `CLAUDE_CONFIG_DIR` here.
   */
  baseEnv?: () => NodeJS.ProcessEnv
  /**
   * The executable, launch args and variables: the instance config's (the gateway's). Without it
   * Claude Code runs as found, with no extra args or variables.
   */
  launchConfig?: () => StoredCliConfig
  /** Signed out in Mousse (the instance config's flag, the gateway's); default false. */
  signedOut?: () => boolean
  /** Saves an executable path entered at sign-in to the instance config (the gateway's `configure`). */
  saveLaunch?: (patch: CliProviderConfigPatch) => Promise<void>
  /** The terminal command that signs this instance in; default `claude auth login`. */
  signInCommand?: string
  /**
   * Applied last to every environment Claude Code starts with, after the user's variables and a
   * turn's integration variables: an API-key instance sets its key here and drops other sign-ins.
   */
  finalEnv?: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv
  /**
   * The entry's telemetry switch (Settings → Providers): variables set after everything else,
   * `finalEnv` included, on every process. Read at each start.
   */
  telemetryEnv?: () => Readonly<Record<string, string>> | undefined
  /**
   * Replaces `claude auth status` for an instance whose sign-in Mousse holds itself (an API key):
   * what the instance runs on, read without starting Claude Code.
   */
  probe?: (env: NodeJS.ProcessEnv) => AuthProbe | Promise<AuthProbe>
  /** The entry pays per token whatever Claude Code reports (an API-key entry): its prompt cache is kept for an hour only by the user's choice. */
  paysPerToken?: boolean
  /** What a turn says when the instance is not signed in (default: run the sign-in command). */
  signedOutMessage?: () => string
  /**
   * The settings files Claude Code loads (default: all, as in a terminal). An API-key entry leaves out
   * `user`, its Mousse-owned home, so nothing there can replace the key or its address.
   */
  settingSources?: SettingSource[]
  /** Launch arguments never passed on (an API-key entry: `--settings`, `--setting-sources`). */
  droppedArgs?: readonly string[]
  /**
   * Read before a turn starts, with its folder: flag-tier settings the turn's query starts with (an
   * API-key entry keeps its key and address over the folder's settings), or why it cannot start
   * there. A refused turn starts no Claude Code.
   */
  turnSettings?: (cwd: string) => Promise<{ settings?: SdkSettings; refuse?: string }>
  /** The channel the user's MCP servers reach Claude Code through at its start (default: the platform's; tests). */
  startupChannel?: ClaudeStartupChannel
  /** Whether this computer's Claude Code policy forbids added MCP servers (default `claudeMcpPolicyForbidsAdded`; tests). */
  mcpPolicy?: (claudeHome: string | undefined) => boolean
}
/** How long the account's name may take beside a usage read before the reading is kept without it. */
const USAGE_ACCOUNT_MS = 3_000

/**
 * The claude.ai account a usage reading belongs to, from Claude Code's own `accountInfo()` on the same query (its email
 * and organization, as Anthropic reports them): never read from its credentials. Undefined for a sign-in that is not
 * claude.ai's (an API key, a cloud provider), when it names no email, or when it does not answer in time.
 */
export async function claudeUsageAccount(query: Pick<Query, 'accountInfo'> | undefined, aborted?: Promise<never>): Promise<UsageAccountIdentity | undefined> {
  if (typeof query?.accountInfo !== 'function') return undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), USAGE_ACCOUNT_MS) })
    const info = await Promise.race([query.accountInfo(), late, ...(aborted ? [aborted] : [])])
    if (!info || (info.apiProvider !== undefined && info.apiProvider !== 'firstParty')) return undefined
    const email = typeof info.email === 'string' ? info.email.trim() : ''
    if (!email || email.length > 254 || !email.includes('@') || /[\s\x00-\x1f\x7f]/.test(email)) return undefined
    const organization = typeof info.organization === 'string' ? info.organization.trim() : ''
    return { email, ...(organization && organization.length <= 128 && !/[\x00-\x1f\x7f]/.test(organization) ? { organization } : {}) }
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/** How `claude auth status` names its sign-in methods, for display. */
const CLAUDE_AUTH_METHOD_LABELS: Record<string, string> = {
  'claude.ai': 'Claude account',
  oauth_token: 'OAuth token',
  api_key: 'API key',
  console: 'Anthropic Console'
}
/**
 * The signed-in account: a display label (plan or sign-in method) and `subject`, a stable id of
 * the account or credential (`claudeAccountSubject`), never shown.
 */
export type ClaudeAccount = { label?: string; subject?: string; credential?: CredentialKind }
/** Claude Code's cloud routes that sign in with the environment's AWS or Google credentials. */
const CLAUDE_AMBIENT_PROVIDERS: ReadonlySet<string> = new Set(['bedrock', 'vertex', 'anthropicAws', 'anthropicGoogleCloud'])
/**
 * What a signed-in Claude Code runs on, from its own `claude auth status`: a claude.ai sign-in or
 * its OAuth token is the subscription, an API key or Console sign-in is a key, Bedrock and Vertex
 * run on the environment's cloud credentials. Anything else (another provider, a gateway, a method
 * this version does not name) is `unknown`.
 */
export function claudeCredentialKind(status: { authMethod?: string; apiProvider?: string }): CredentialKind {
  if (status.apiProvider && status.apiProvider !== 'firstParty') return CLAUDE_AMBIENT_PROVIDERS.has(status.apiProvider) ? 'ambient' : 'unknown'
  switch (status.authMethod) {
    case 'claude.ai':
    case 'oauth_token':
      return 'subscription'
    case 'api_key':
    case 'console':
      return 'api_key'
    default:
      return 'unknown'
  }
}
/**
 * Why a `claude auth status` gave no sign-in, read from how its process ended and never from its output: `timeout`
 * (no answer in `CLAUDE_AUTH_STATUS_TIMEOUT_MS`), `spawn` (it did not start), `exit` (it ended without a status),
 * `unreadable` (it printed no status Mousse can read), `changed` (the account changed while it ran).
 */
export type AuthCheckFailure = 'timeout' | 'spawn' | 'exit' | 'unreadable' | 'changed'
export type AuthProbe =
  | { kind: 'signed_in'; account?: ClaudeAccount }
  | { kind: 'signed_out'; message: string }
  | { kind: 'error'; message: string; failure?: AuthCheckFailure }

/** Failed checks that say nothing about the account: the command gave no answer. A sign-in that changed while it ran is not one. */
const UNANSWERED_CHECKS: ReadonlySet<AuthCheckFailure | undefined> = new Set(['timeout', 'spawn', 'exit', 'unreadable'])
const unanswered = (result: AuthProbe): result is Extract<AuthProbe, { kind: 'error' }> => result.kind === 'error' && UNANSWERED_CHECKS.has(result.failure)

function signInIdentity(result: AuthProbe | undefined): string | undefined {
  if (result?.kind !== 'signed_in') return undefined
  const { subject, credential } = result.account ?? {}
  return subject && credential && credential !== 'unknown' ? JSON.stringify({ subject, credential }) : undefined
}

/** How long a live `claude auth status` result stands before it is checked again. */
export const CLAUDE_AUTH_STATUS_TTL_MS = 5 * 60_000
/** How long a failed `claude auth status` stands before it is checked again: a failure is retried sooner than a result. */
export const CLAUDE_AUTH_STATUS_RETRY_MS = 30_000
/** How long `claude auth status` may run before Mousse ends it. */
const CLAUDE_AUTH_STATUS_TIMEOUT_MS = 15_000
/** How old a sign-in reading a turn started for itself may be when the turn takes it (`turnSignIn`). */
const TURN_SIGN_IN_FRESH_MS = 30_000

/** Each thread permission mode as the Claude Code permission mode a turn runs in. */
export const CLAUDE_PERMISSION_MODES: Readonly<Record<ThreadPermissionMode, PermissionMode>> = Object.freeze({
  ask: 'default',
  accept_edits: 'acceptEdits',
  auto: 'auto',
  full: 'bypassPermissions'
})

/** Why a thread set to Auto runs as Auto-accept edits on a Claude Code whose settings turn auto mode off. */
export const CLAUDE_AUTO_MODE_DISABLED = 'Claude Code settings turn auto mode off'

/**
 * Whether Mousse's `PreToolUse` hook sends a call to `canUseTool` (Mousse asks the user) instead of
 * leaving it to Claude Code. A command, and under Ask an edit, that the thread's mode does not allow
 * always asks, so the user's own allow rules cannot skip Mousse's check. Under Auto, Claude Code's auto
 * mode decides commands itself: its classifier runs what it judges safe and sends the rest to
 * `canUseTool`, so the hook does not ask first. Edits under Auto go ahead as under Auto-accept edits.
 */
export function claudeModeAsks(mode: ThreadPermissionMode, action: ReturnType<typeof claudeActionOf>): boolean {
  if (action !== 'command' && action !== 'edit') return false
  if (mode === 'auto') return false
  return !permissionModeAllows(mode, action)
}
const FALLBACK_MODELS: LlmModelOption[] = ['sonnet', 'opus', 'haiku'].map((id) => ({
  id,
  label: `Claude ${id[0].toUpperCase()}${id.slice(1)}`
}))

/** What Claude Code's `get_settings` reports for a model besides its listing (`applied`). */
export interface ClaudeModelExtras {
  /** The effort a turn runs at when none is sent (`applied.effort`). */
  defaultEffort?: string
  /** Ultracode can be turned on with this model (`applied.ultracodeAvailable`). */
  ultracode?: boolean
}

/** The efforts Claude Code takes as `effort` (its `EffortLevel`). */
const CLAUDE_EFFORTS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
const ULTRACODE_DESCRIPTION = 'Runs multi-agent workflows on each task, at the default effort.'

/** A model's levels with Ultracode added when Claude Code says the model can run it. */
function withUltracode(efforts: string[] | undefined, ultracode: boolean | undefined): Pick<LlmModelOption, 'efforts' | 'effortDescriptions'> {
  if (!ultracode) return efforts ? { efforts } : {}
  return { efforts: [...(efforts ?? []), 'ultracode'], effortDescriptions: { ultracode: ULTRACODE_DESCRIPTION } }
}

/**
 * A selected Claude model id without its Fast suffix (`opus:fast:high` is `opus:high` with Fast on).
 * Fast is Claude Code's `fastMode` setting, offered for the models its listing marks `supportsFastMode`.
 */
export function claudeSpeedOf(modelId: string): { model: string; fast: boolean } {
  const { baseId, effort } = parseThinkingSuffixFromModelId(modelId)
  if (!baseId.endsWith(':fast')) return { model: modelId, fast: false }
  return { model: applyEffortToModelId(baseId.slice(0, -':fast'.length), effort), fast: true }
}

/**
 * Claude Code names models by family ("Sonnet") and puts the version in the description
 * ("Sonnet 5.5 · …"). Its "default" alias repeats another listed model, so it is dropped;
 * when it points elsewhere it is named after that model instead. The levels are the ones Claude
 * Code reports for the model, plus Ultracode where `get_settings` says the model can run it. A model
 * Claude Code marks `supportsFastMode` offers the Fast speed. Mousse never turns Claude's thinking off,
 * so no model offers "Off".
 */
export function claudeModelOptions(models: ModelInfo[], extras: Record<string, ClaudeModelExtras> = {}): LlmModelOption[] {
  const listed = new Set(models.filter((model) => model.value !== 'default').map((model) => model.resolvedModel))
  return models
    .filter((model) => model.value !== 'default' || !model.resolvedModel || !listed.has(model.resolvedModel))
    .map((model) => {
      const version =
        model.value === 'default'
          ? /\(currently ([^)]+)\)/.exec(model.description)?.[1]
          : /^([A-Za-z]+ \d+(?:\.\d+)*)\s*(?:·|$)/.exec(model.description)?.[1]
      const extra = extras[model.value] ?? {}
      const levels = withUltracode(model.supportedEffortLevels?.length ? [...model.supportedEffortLevels] : undefined, extra.ultracode)
      const efforts = levels.efforts
      return {
        id: model.value,
        label: version?.trim() || model.displayName,
        ...levels,
        ...(efforts?.length ? { thinkingOff: false as const } : {}),
        ...(extra.defaultEffort && efforts?.includes(extra.defaultEffort) ? { defaultEffort: extra.defaultEffort } : {}),
        ...(model.supportsFastMode ? { speeds: ['fast' as const] } : {})
      }
    })
}

/**
 * Each listed model's default effort and Ultracode availability, read from Claude Code's
 * `get_settings` after switching the idle discovery query to the model. Claude Code versions without
 * it (or a model it refuses) report nothing, and the model keeps only its listed levels.
 */
export async function claudeModelExtras(query: Query, models: ModelInfo[], signal: AbortSignal): Promise<Record<string, ClaudeModelExtras>> {
  const settingsOf = appliedSettingsOf(query)
  if (!settingsOf) return {}
  const extras: Record<string, ClaudeModelExtras> = {}
  for (const model of models) {
    if (signal.aborted) break
    if (model.value === 'default') continue
    try {
      await query.setModel(model.value)
      if (signal.aborted) break
      const applied = (await settingsOf())?.applied
      extras[model.value] = {
        ...(typeof applied?.effort === 'string' ? { defaultEffort: applied.effort } : {}),
        ...(applied?.ultracodeAvailable === true ? { ultracode: true } : {})
      }
    } catch {
      // A model Claude Code cannot switch to here keeps its listed levels.
    }
  }
  return extras
}

/**
 * What `get_settings` reports as applied, read through a cast: the SDK types declare neither the
 * method on older versions nor `applied.model` (the model actually running after `setModel`).
 */
type AppliedSettings = { applied?: { model?: unknown; effort?: unknown; ultracodeAvailable?: unknown } }
function appliedSettingsOf(query: Query): (() => Promise<AppliedSettings>) | undefined {
  const settingsOf = (query as Query & { getSettings?: () => Promise<AppliedSettings> }).getSettings
  return typeof settingsOf === 'function' ? () => settingsOf.call(query) : undefined
}

/** A model id as Claude Code lists it, without a `[…]` variant suffix (`claude-fable-5-1[1m]`). */
function bareModelId(id: string): string {
  return id.replace(/\[[^\]]*\]$/, '')
}

/** The model ids Claude Code lists live: each alias and the model it resolves to. */
export function claudeLiveModelIds(models: readonly ModelInfo[]): Set<string> {
  const ids = new Set<string>()
  for (const model of models) {
    ids.add(bareModelId(model.value))
    if (model.resolvedModel) ids.add(bareModelId(model.resolvedModel))
  }
  return ids
}

/** A catalog model on the `claude` route, as the older-model check and the listing use it. */
export type ClaudeOlderCandidate = ModelCatalogEntry & { route: ModelCatalogRoute }

/** Catalog models on the `claude` route that Claude Code does not list live, newest first. */
export function claudeOlderCandidates(catalog: ModelCatalog, live: ReadonlySet<string>): ClaudeOlderCandidate[] {
  return catalogModelsOnRoute(catalog, 'claude').filter((entry) => !live.has(bareModelId(entry.route.id)))
}

/**
 * Claude Code's live listing without the models this Mousse does not handle yet: a row whose alias
 * or resolved model is a `claude` route id the catalog has (`read`) but version limits removed
 * (`gated`). A model with no catalog entry stays.
 */
export function claudeLiveModelsForThisMousse(models: readonly ModelInfo[], read: ModelCatalog, gated: ModelCatalog): ModelInfo[] {
  const allowed = new Set(catalogModelsOnRoute(gated, 'claude').map((entry) => entry.route.id))
  const held = new Set(catalogModelsOnRoute(read, 'claude').map((entry) => entry.route.id).filter((id) => !allowed.has(id)))
  if (!held.size) return [...models]
  return models.filter((model) => !held.has(bareModelId(model.value)) && !(model.resolvedModel && held.has(bareModelId(model.resolvedModel))))
}

/** What a check records for each model; a change checks every model again (2: Ultracode). */
const OLDER_CHECK_RECORDS = 2

/** The cache key of a check: what it records, the Claude Code program file, the account and the candidate route ids. */
export function claudeOlderCheckKey(fingerprint: string | undefined, subject: string | undefined, candidates: readonly ClaudeOlderCandidate[]): string {
  const routes = candidates.map((entry) => entry.route.id).sort()
  return createHash('sha256').update(JSON.stringify([OLDER_CHECK_RECORDS, fingerprint ?? '', subject ?? '', routes])).digest('hex')
}

/** `setModel`'s words when Claude Code refuses a model for this account (`400 unknown provider for model … · model not changed`). */
const REFUSED_MODEL = /model not changed|unknown provider for model/i
/** Words of a failure that may pass on retry: a timeout, a rate limit, a server or network error. */
const PASSING_FAILURE = /\b(?:408|429|5\d\d)\b|time(?:d)? ?out|network|ECONN|ETIMEDOUT|ENOTFOUND|overloaded/i

/**
 * Switches the idle discovery query to each candidate in turn (no prompt is sent) and reads the model
 * Claude Code reports as applied. It runs when that is the route id itself, with the reported effort
 * as its default; it is refused when `setModel` says so, and remapped when another model is applied.
 * A timeout, an abort, any other failure or no reported model leaves the candidate out: unknown, so
 * it is checked again later. `onResult` is called as each outcome is known.
 */
export async function claudeOlderModelCheck(
  query: Query,
  candidates: readonly ClaudeOlderCandidate[],
  signal: AbortSignal,
  onResult: (routeId: string, outcome: OlderModelOutcome) => void
): Promise<void> {
  const settingsOf = appliedSettingsOf(query)
  if (!settingsOf || typeof query.setModel !== 'function') return
  // A call that never answers ends with the budget instead of holding the check.
  const bounded = <T>(pending: Promise<T>): Promise<T> =>
    new Promise<T>((resolveBounded, reject) => {
      const stop = () => reject(new Error('Older-model check stopped'))
      if (signal.aborted) return stop()
      signal.addEventListener('abort', stop, { once: true })
      pending.then(resolveBounded, reject).finally(() => signal.removeEventListener('abort', stop))
    })
  for (const candidate of candidates) {
    if (signal.aborted) return
    const routeId = candidate.route.id
    try {
      await bounded(query.setModel(routeId))
    } catch (error) {
      if (signal.aborted) return
      const message = error instanceof Error ? error.message : String(error)
      if (REFUSED_MODEL.test(message) && !PASSING_FAILURE.test(message)) onResult(routeId, { outcome: 'refused' })
      continue
    }
    let applied: AppliedSettings['applied']
    try {
      applied = (await bounded(settingsOf()))?.applied
    } catch {
      if (signal.aborted) return
      continue
    }
    if (typeof applied?.model !== 'string' || !applied.model) continue
    if (bareModelId(applied.model) !== routeId) {
      onResult(routeId, { outcome: 'remapped', to: applied.model })
      continue
    }
    onResult(routeId, {
      outcome: 'runs',
      ...(typeof applied.effort === 'string' ? { defaultEffort: applied.effort } : {}),
      ...(applied.ultracodeAvailable === true ? { ultracode: true as const } : {})
    })
  }
}

/**
 * The catalog models the check found running, newest first: named by the catalog's short name, with
 * the catalog's levels that Claude Code takes, Ultracode where Claude Code said the model can run it, and
 * the default effort it reported. Only the ones the
 * catalog marks older carry `older`; a current one (a newer model Claude Code does not list yet) does not.
 */
export function claudeOlderModelOptions(candidates: readonly ClaudeOlderCandidate[], results: Readonly<Record<string, OlderModelOutcome>>): LlmModelOption[] {
  const options: LlmModelOption[] = []
  for (const candidate of candidates) {
    const result = results[candidate.route.id]
    if (result?.outcome !== 'runs') continue
    const listed = candidate.efforts?.filter((level) => CLAUDE_EFFORTS.has(level))
    const levels = withUltracode(listed?.length ? listed : undefined, result.ultracode)
    const efforts = levels.efforts
    options.push({
      id: candidate.route.id,
      label: candidate.short,
      ...(efforts?.length ? { ...levels, thinkingOff: false as const } : {}),
      ...(result.defaultEffort && efforts?.includes(result.defaultEffort) ? { defaultEffort: result.defaultEffort } : {}),
      ...(candidate.older ? { older: true as const } : {})
    })
  }
  return options
}

/**
 * The Claude Code listing: the live models, then the ones the check found running. A current one
 * (not `older` in the catalog) is not folded and takes the place of the first live model of its
 * family. A live model the catalog marks `older` folds behind "Show more" once a current model of its
 * family is offered. `routes` maps an alias to the model it resolved to; the alias's entry names it (`resolvedId`).
 */
export function claudeModelListing(
  live: readonly LlmModelOption[],
  found: readonly LlmModelOption[],
  catalog: ModelCatalog,
  routes: Readonly<Record<string, string>>
): LlmModelOption[] {
  const entries = catalogModelsOnRoute(catalog, 'claude')
  const entryOf = (id: string) => {
    const routeId = bareModelId(routes[id] ?? id)
    return entries.find((entry) => entry.route.id === routeId)
  }
  const current = found.filter((model) => !model.older)
  const currentFamilies = new Set(
    [...live, ...current].flatMap((model) => {
      const entry = entryOf(model.id)
      return entry?.family && !entry.older ? [entry.family] : []
    })
  )
  const listing: LlmModelOption[] = []
  const placed = new Set<string>()
  for (const model of live) {
    const entry = entryOf(model.id)
    for (const next of current) {
      if (entry?.family && !placed.has(next.id) && entryOf(next.id)?.family === entry.family) {
        listing.push(next)
        placed.add(next.id)
      }
    }
    listing.push(entry?.older && entry.family && currentFamilies.has(entry.family) ? { ...model, older: true } : model)
  }
  return [...listing, ...current.filter((model) => !placed.has(model.id)), ...found.filter((model) => model.older)].map((model) => withResolvedId(model, routes))
}

/** An alias's listing names the model it resolved to (`haiku` → `claude-haiku-5-5`), for the catalog's ranking. */
function withResolvedId(model: LlmModelOption, routes: Readonly<Record<string, string>>): LlmModelOption {
  const route = routes[model.id]
  const resolvedId = route ? bareModelId(route) : undefined
  return resolvedId && resolvedId !== model.id ? { ...model, resolvedId } : model
}

/**
 * The environment Claude Code starts with: the one Mousse inherited from the user, as a terminal
 * would pass it. The user's own configuration (API keys, tokens, proxies, cloud routing,
 * `CLAUDE_CONFIG_DIR`) is kept; Claude Code then applies its own `settings.json` on top. Only
 * markers that describe Mousse's own process, not the user's setup, are removed:
 * - `ELECTRON_RUN_AS_NODE`: set when Mousse runs as Electron-as-Node. Left in place, any Electron
 *   app the agent starts from its shell would run as plain Node instead.
 * - The variables a running Claude Code session gives the commands it starts, present when Mousse
 *   itself was started from one (`CLAUDECODE`, its session id, PID, messaging socket and so on).
 *   They describe that other session; left in place, Claude Code would treat itself as a child
 *   of it. Settings never set these.
 */
export function claudeSubscriptionEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...source }
  for (const key of ['ELECTRON_RUN_AS_NODE', ...CLAUDE_SESSION_MARKERS]) delete env[key]
  return env
}

/** Variables that send Claude Code's requests to a cloud provider, billed per token. */
/** What a bot turn's Claude Code runs with so it always loads Mousse's tools on demand (docs/plans/bot-context.md §15). */
export const CLAUDE_BOT_TOOL_SEARCH_ENV = { ENABLE_TOOL_SEARCH: 'true' } as const

const CLAUDE_CLOUD_ROUTES = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']
/**
 * The client name (`CLAUDE_CODE_ENTRYPOINT`) Claude Code reports for every process Mousse starts. Without one it
 * reports the Agent SDK's `sdk-ts`, which Anthropic is reported to meter against the 5-hour limit at a higher rate per
 * token than the interactive CLI (anthropics/claude-code#97074).
 */
export const MOUSSE_CLAUDE_ENTRYPOINT = 'mousse'
/** A turn waits this long at most for a proxy's seat listing before it starts. */
const PROXY_SEATS_TURN_WAIT_MS = 2_000
/** A proxy's seat listing stands this long before a turn or a snapshot reads it again. */
const PROXY_SEATS_FRESH_MS = 30 * 60_000
/** A proxy that gave no listing is asked again after this long. */
const PROXY_SEATS_RETRY_MS = 5 * 60_000

/** A base URL that is Anthropic's own API, as with no base URL at all. */
function isAnthropicApi(baseUrl: string): boolean {
  try {
    return new URL(baseUrl.trim()).hostname === 'api.anthropic.com'
  } catch {
    return false
  }
}

/** Claude Code mixes built-in aliases into gateway discovery. Compare the two lists
 * only when discovery is enabled. Never read a saved login. */
async function gatewayModelIds(options: Options, cwd: string, signal: AbortSignal): Promise<Set<string> | undefined> {
  if (options.settingSources || options.settings || 'settings' in (options.extraArgs ?? {}) || 'setting-sources' in (options.extraArgs ?? {})) return
  const env = claudeEffectiveEnvironment(options.env ?? {})
  const base = env.ANTHROPIC_BASE_URL?.trim()
  const enabled = (name: string) => /^(1|true|yes|on)$/i.test(env[name]?.trim() ?? '')
  if (!base || isAnthropicApi(base) || !enabled('CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY') || CLAUDE_CLOUD_ROUTES.some(enabled)) return
  // Never use project settings to choose where to send a credential. If they could
  // change the CLI route, leave discovery entirely to Claude Code.
  const userSettings = resolve(options.env?.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json')
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    for (const name of ['settings.json', 'settings.local.json']) {
      const file = join(dir, '.claude', name)
      if (file === userSettings || (dir === homedir() && name === 'settings.json')) continue
      try {
        const settings = JSON.parse(readFileSync(file, 'utf8'))
        if (settings.apiKeyHelper || Object.keys(settings.env ?? {}).some(key => /^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR)/i.test(key))) return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
      }
    }
    if (dir === dirname(dir)) break
  }
  const url = new URL(base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error('Invalid Claude gateway address')
  url.pathname = url.pathname.replace(/\/+$/, '') + '/v1/models'
  const headers: Record<string, string> = { 'anthropic-version': '2023-06-01' }
  if (env.ANTHROPIC_AUTH_TOKEN) headers.authorization = 'Bearer ' + env.ANTHROPIC_AUTH_TOKEN
  else if (env.ANTHROPIC_API_KEY) headers['x-api-key'] = env.ANTHROPIC_API_KEY
  const ids = new Set<string>()
  for (;;) {
    const response = await fetch(url, { headers, signal, redirect: 'error' })
    if (!response.ok) throw new Error('Claude gateway model discovery failed (' + response.status + ')')
    const page = await response.json()
    if (!Array.isArray(page?.data)) throw new Error('Invalid Claude gateway model list')
    for (const model of page.data) {
      if (typeof model?.id !== 'string' || !model.id) throw new Error('Invalid Claude gateway model id')
      ids.add(model.id)
    }
    if (!page.has_more) return ids
    if (typeof page.last_id !== 'string' || !page.last_id || page.last_id === url.searchParams.get('after_id'))
      throw new Error('Invalid Claude gateway model page')
    url.searchParams.set('after_id', page.last_id)
  }
}

/** Claude Code's launch args that add text to its system prompt. */
const APPEND_SYSTEM_PROMPT_ARGS = ['append-system-prompt', 'append-system-prompt-file'] as const

/**
 * The text the user's `--append-system-prompt-file` and `--append-system-prompt` launch args add,
 * in the order Claude Code uses (file text first, one trailing newline trimmed, then the inline
 * text). Claude Code replaces its own append text with the SDK's `systemPrompt.append`, so this
 * text has to travel there or it is lost. A relative file resolves against the turn's folder,
 * where Claude Code runs. Values the CLI would reject are rejected here too.
 */
export function claudeLaunchAppendSystemPrompt(extraArgs: Record<string, string | null>, cwd: string): string[] {
  const inline = extraArgs['append-system-prompt']
  const file = extraArgs['append-system-prompt-file']
  if (inline === null)
    throw new Error('The --append-system-prompt launch argument has no text. Add it after the flag in the Claude Code launch arguments, then send the message again.')
  if (file === null || file === '')
    throw new Error('The --append-system-prompt-file launch argument has no file path. Add it after the flag in the Claude Code launch arguments, then send the message again.')
  let fileText: string | undefined
  if (file !== undefined) {
    const path = resolve(cwd, file)
    try {
      fileText = readFileSync(path, 'utf8').replace(/\r?\n$/, '')
    } catch {
      throw new Error(`Claude Code could not read the --append-system-prompt-file launch argument at ${path}. Fix the path in the Claude Code launch arguments, then send the message again.`)
    }
  }
  return [fileText, inline].filter((text): text is string => typeof text === 'string' && text.length > 0)
}

/** `claude` on PATH or in `~/.local/bin`; an npm `claude.cmd` shim counts once it resolves. */
function binaryOnPath(): string | undefined {
  const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude']
  for (const directory of [
    ...(process.env.PATH ?? '').split(delimiter),
    join(homedir(), '.local', 'bin')
  ]) {
    if (!directory) continue
    for (const name of names) {
      const candidate = resolve(directory, name)
      try {
        accessSync(candidate, constants.X_OK)
      } catch {
        continue
      }
      if (resolveWindowsShim(candidate)) return candidate
    }
  }
  return undefined
}
/** Runs a `claude auth` command; ended after `timeoutMs` (tests shorten it). */
export function runClaudeAuthCommand(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  timeoutMs = CLAUDE_AUTH_STATUS_TIMEOUT_MS
): Promise<string> {
  return new Promise((resolveResult, reject) =>
    execFile(
      binary,
      args,
      { env, signal, timeout: timeoutMs, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error)
          reject(
            // `claude auth status` exits non-zero when signed out but still prints its JSON. How the process ended
            // (`authCheckFailure`) is kept, never its error output.
            Object.assign(
              new Error(
                signal?.aborted
                  ? 'Claude sign-in cancelled'
                  : 'Claude Code authentication command failed. Install or update the official Claude Code CLI.'
              ),
              {
                stdout: typeof stdout === 'string' ? stdout : undefined,
                exit: { killed: error.killed === true, signal: error.signal ?? undefined, code: error.code ?? undefined }
              }
            )
          )
        else resolveResult(stdout)
      }
    )
  )
}
/**
 * Why `claude auth status` gave no output to read, from how its process ended (`runClaudeAuthCommand`'s `exit`): only the kind,
 * an exit code, a signal name or a system error code, never what it printed.
 */
export function authCheckFailure(error: unknown): Extract<AuthProbe, { kind: 'error' }> {
  const exit = (error as { exit?: { killed?: unknown; signal?: unknown; code?: unknown } } | undefined)?.exit
  if (exit?.killed === true)
    return { kind: 'error', failure: 'timeout', message: `Claude Code did not answer its sign-in check within ${CLAUDE_AUTH_STATUS_TIMEOUT_MS / 1000} seconds.` }
  if (typeof exit?.code === 'number')
    return { kind: 'error', failure: 'exit', message: `Claude Code's sign-in check exited with code ${exit.code} without reporting a status.` }
  if (typeof exit?.signal === 'string' && /^SIG[A-Z0-9]+$/.test(exit.signal))
    return { kind: 'error', failure: 'exit', message: `Claude Code's sign-in check was ended by ${exit.signal} before reporting a status.` }
  if (exit?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
    return { kind: 'error', failure: 'unreadable', message: 'Claude Code printed more than a sign-in status, so Mousse did not read it. Update the Claude Code CLI and recheck.' }
  const code = typeof exit?.code === 'string' && /^E[A-Z0-9_]+$/.test(exit.code) ? ` (${exit.code})` : ''
  return { kind: 'error', failure: 'spawn', message: `Mousse could not start Claude Code to check its sign-in${code}. Check the Claude Code CLI, then recheck.` }
}
/**
 * Whether a failed `claude auth status` ran to an ordinary exit with a code, so its output may still say it is signed
 * out. One that was ended (its timeout, a signal) or never ran is named by how it ended (`authCheckFailure`), whatever
 * it printed first. A runner that keeps only the output (tests) counts as an ordinary exit.
 */
function ordinaryExit(error: unknown): boolean {
  const exit = (error as { exit?: { killed?: unknown; signal?: unknown; code?: unknown } } | undefined)?.exit
  return exit === undefined || (exit.killed !== true && !exit.signal && typeof exit.code === 'number')
}
const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex')
/**
 * Whether a saved session may be resumed by a turn on `instanceId`. Sessions saved before
 * instances existed belong to the default `claude` instance.
 */
function sessionBoundTo(saved: SavedSession, instanceId: string): boolean {
  return (saved.instanceId ?? CLAUDE_INSTANCE_ID) === instanceId
}

function sessionCredentialIdentity(identity: string | undefined, subject: string | undefined, credentialKey: string | undefined): string | null {
  return credentialKey ? sha256Hex(JSON.stringify([identity, subject, credentialKey])) : null
}

function sessionUsesCredential(saved: SavedSession, identity: string | null): boolean {
  // Legacy sessions have no proof of which credential opened them. Opaque settings cannot prove a match either.
  return identity !== null && saved.credentialIdentity === identity
}
/**
 * Where to resume when `headEntryId` matches what an earlier turn of the session left (an undo, an edit):
 * the session cut before the prompt of the turn after it, with the turns kept. Undefined when no
 * remembered turn left this head, the turn after it has no prompt of Mousse's, or the session's
 * file does not hold that prompt.
 */
function cutForHead(saved: SavedSession, headEntryId: string | null, home: string): { at: string; turns: SessionTurn[] } | undefined {
  if (headEntryId === null) return undefined
  const turns = saved.turns ?? []
  for (let index = turns.length - 2; index >= 0; index -= 1) {
    if (turns[index].headEntryId !== headEntryId) continue
    const next = turns[index + 1].prompt
    const at = next ? cutBefore(home, saved.sessionId, next) : undefined
    return at ? { at, turns: turns.slice(0, index + 1) } : undefined
  }
  return undefined
}

/** Stops counting a query's Claude Code once its process exits; the SDK's process object says when. */
function untrackClaudeOnExit(query: unknown, pid: number): void {
  const child = (query as { transport?: { process?: { once?: (event: 'exit', listener: () => void) => unknown } } } | undefined)?.transport?.process
  if (typeof child?.once === 'function') child.once('exit', () => untrackChildProcess(pid))
}

/** The folder of the profile's own Claude service: its settings, and its folders for threads with no project. */
export function claudeSubscriptionDir(profileHome: string): string {
  return join(profileHome, 'providers', CLAUDE_SUBSCRIPTION_PROVIDER_ID)
}

export class ClaudeSubscriptionProviderService {
  private readonly dir: string
  private readonly settingsPath: string
  private settings: Settings = {}
  /** Set when settings.json exists but cannot be read; blocks migration and every write. */
  private settingsError?: string
  /** Another service of the instance writes its settings now (`freezeSettings`). */
  private settingsFrozen = false
  /** The session each thread continues, in files of their own beside `settings.json`. */
  private readonly sessions: SavedSessions<SavedSession>
  private stopped = false
  private readonly queries = new Map<string, Query>()
  /** One-shot queries that answered and are still exiting, by thread: the thread's next start waits for its exit. */
  private readonly oneShotExits = new Map<string, { query: Query; exited: Promise<void> }>()
  /** The Claude Code process started ahead for the next title or branch name (`oneShotSpare.ts`). */
  private oneShotSpare: OneShotSpare | undefined
  /** The account and launch one-shots run under: a sign-out, a reconnect or a stop starts a new one (`oneShot`). */
  private oneShotGeneration = 0
  private latestOneShotKey: string | undefined
  /** Title/branch one-shot process trees being ended (`reapOneShot`); `logout` waits for them. */
  private readonly oneShotReaping = new Set<Promise<void>>()
  private readonly oneShotClosers = new Set<(reason?: unknown) => void>()
  /** Live queries by thread: the Claude processes that outlive a turn. Null disables them (one query per turn). */
  private readonly live = new Map<string, LiveSession<TurnContext>>()
  private readonly liveConfig: LiveTimings | null
  private liveHost: ClaudeLiveHost | null = null
  /** The user's MCP servers each live process has said it started a turn without (`claudeMcpLeftOut`), so each is said once. */
  private readonly mcpNoted = new WeakMap<object, Set<string>>()
  /** Claude Code refused to start with the user's MCP servers for its policy: later starts leave them out (#358). */
  private mcpPolicyRefused = false
  /** The threads told that the user's MCP servers were left out for that policy: each is told once. */
  private readonly mcpPolicyNoted = new Set<string>()
  /** The run whose notifications commit with the conversation, by thread. */
  private readonly liveCommits = new Map<string, { live: LiveSession<TurnContext>; run: LiveRun }>()
  private readonly loginSessions = new Set<LoginSession>()
  private readonly controllers = new Set<AbortController>()
  private readonly activeThreads = new Set<string>()
  /** Threads whose saved session holds a turn this service ran (`SavedSession.leftRunning`). */
  private readonly ranHere = new Set<string>()
  /**
   * The last live `claude auth status` reading: when it started and ended, and the account subject it was taken under
   * (`accountSubject`), when one is known.
   */
  private cliProbe?: { at: number; startedAt: number; result: AuthProbe; subject?: string; launch: string; held?: true }
  /**
   * The last check that read the account signed in and named it (an identity and a subject), with the sign-in epoch
   * and the launch read when it started (`authLaunchKey`). A later check that gives no answer keeps this account's live sessions only while
   * nothing that names the account moved since (`holdsVerified`); it never admits a turn.
   */
  private verified?: { identity: string; subject: string; epoch: number; launch: string; account?: ClaudeAccount }
  /** Each thread's sign-in reading started as its turn's setup began (`warm`), for that turn to take (`turnSignIn`). */
  private readonly warmReadings = new Map<string, { since: number; reading: Promise<unknown> }>()
  private signInRead = 0
  private signInObserved = 0
  private signInEpoch = 0
  private signInAccount?: string
  private probing?: Promise<void>
  private modelDiscoveryStarted = false
  /** The loaded settings already record the terminal sign-in; otherwise `status()` saves the migration. */
  private policyStored = false

  constructor(
    private readonly profileHome: string,
    private readonly questions: UserQuestionService,
    private readonly dependencies: Dependencies = {}
  ) {
    this.dir = dependencies.stateDir ?? claudeSubscriptionDir(profileHome)
    this.settingsPath = join(this.dir, 'settings.json')
    this.sessions = new SavedSessions(this.dir, () => !this.settingsError && !this.settingsFrozen, isSavedSession)
    this.liveConfig = dependencies.live === false ? null : { ...DEFAULT_LIVE_TIMINGS, ...dependencies.live }
    this.loadSettings()
    // Start folders a killed service left behind (`CLAUDE_MCP_START_FOLDER`), removed in the background.
    void sweepClaudeMcpStartFolders(join(this.dir, CLAUDE_MCP_START_FOLDER))
  }
  /**
   * Only a missing file counts as new settings. An unreadable or malformed file is never migrated
   * or overwritten until a Recheck reads it.
   */
  private loadSettings(): void {
    this.settings = {}
    this.settingsError = undefined
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.settingsPath, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
        throw new Error('not an object')
      const policy = (parsed as Settings).loginPolicy
      if (policy !== undefined && policy !== 'cli' && policy !== 'isolated')
        throw new Error('unknown login policy')
      // Sessions have files of their own (`SavedSessions`); a list an older version kept here goes with the next save.
      const { sessions: _older, ...settings } = parsed as Settings & { sessions?: unknown }
      this.settings = settings
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT')
        this.settingsError = `Mousse could not read this profile's Claude settings (${this.settingsPath}). Fix or remove the file, then recheck.`
    }
    this.policyStored = this.settings.loginPolicy === 'cli'
    if (this.policyStored || this.settingsError) return
    // Claude Code always uses the terminal sign-in. Sessions saved by older versions may belong to
    // a profile-private config dir, so they are not resumed; that dir stays on disk untouched.
    this.settings.loginPolicy = 'cli'
    this.sessions.clear()
    delete this.settings.signedIn
  }
  standaloneWorkspace(threadId: string): string {
    return ensureThreadWorkspace(threadWorkspaceFolder(this.dir, threadId))
  }

  private save(): void {
    if (this.settingsError || this.settingsFrozen) return
    mkdirSync(dirname(this.settingsPath), { recursive: true, mode: 0o700 })
    atomicWriteJsonSync(this.settingsPath, this.settings)
    this.policyStored = true
  }
  /** How to start Claude Code: the chosen or detected executable, with an npm shim resolved. */
  private launchTarget(): CliLaunch | undefined {
    return cliLaunch(this.launchSettings().binaryPath || (this.dependencies.findBinary?.() ?? binaryOnPath()))
  }
  /** The program that runs (reported as `resolvedBinaryPath`). */
  private binary(): string | undefined {
    return this.launchTarget()?.path
  }
  /** `claude <args>` as Mousse starts it, for auth commands. */
  private runClaude(args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
    const launch = this.launchTarget()
    if (!launch) return Promise.reject(new Error('Claude Code CLI not found. Install the official Claude Code CLI, then recheck.'))
    return (this.dependencies.runAuth ?? runClaudeAuthCommand)(launch.command, [...launch.args, ...args], env, signal)
  }
  private environment(): NodeJS.ProcessEnv {
    return this.finalEnv(withUserEnv(claudeSubscriptionEnvironment(this.dependencies.baseEnv?.()), storedCliEnv(this.launchSettings())))
  }
  /** The instance's own last word on a process environment (`Dependencies.finalEnv`), then its telemetry switch. */
  private finalEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return withEnforced(this.dependencies.finalEnv?.(env) ?? env, this.dependencies.telemetryEnv?.())
  }
  /** The stored executable, args and variables: the instance config's, never `settings.json`. */
  private launchSettings(): StoredCliConfig {
    return this.dependencies.launchConfig?.() ?? {}
  }
  /** Signed out in Mousse: the instance's flag; the terminal sign-in stays intact. */
  private signedOut(): boolean {
    return this.dependencies.signedOut?.() === true
  }
  /**
   * `claude` as Mousse starts it, with the environment of its own commands (status, turns): what the
   * sign-in and sign-out of an instance with its own home run with. Undefined when no executable is found.
   */
  authLaunch(): { command: string; args: string[]; env: NodeJS.ProcessEnv } | undefined {
    const launch = this.launchTarget()
    return launch ? { command: launch.command, args: [...launch.args], env: this.environment() } : undefined
  }
  /**
   * What `claude auth status` says in this instance's environment now, whatever Mousse recorded (a
   * disconnect included). `unknown`: it did not answer.
   */
  async authState(): Promise<'signed_in' | 'signed_out' | 'unknown'> {
    if (!this.binary()) return 'unknown'
    const { result } = await this.readSignIn(this.environment())
    return result.kind === 'signed_in' ? 'signed_in' : result.kind === 'signed_out' ? 'signed_out' : 'unknown'
  }
  /** The terminal command that signs this instance in. */
  private signInCommand(): string {
    return this.dependencies.signInCommand ?? 'claude auth login'
  }
  /**
   * Drops the saved session of `threadId`, so its next turn starts a new Claude session with the
   * history in the prompt (the account or home it was saved under changed).
   */
  forgetConversation(threadId: string): void {
    if (this.sessions.get(threadId)) this.sessions.drop(threadId)
  }
  /**
   * The thread was deleted for good (`DriverRuntime.forgetThread`): its Claude Code process ends, then the files Claude
   * Code kept of each session it ran on (`sessionIds`, with the one saved here) go from this service's Claude home
   * (`removeClaudeSessions`), and Mousse's own record of it. A session another thread still names (a fork's source)
   * stays. A failure that can clear (a file in use) throws, so the delete tries again.
   */
  async forgetThread(threadId: string, sessionIds: readonly string[]): Promise<void> {
    await this.stopThreadAndWait(threadId)
    const ids = new Set(sessionIds)
    const saved = this.sessions.get(threadId)
    if (saved) ids.add(saved.sessionId)
    // Reads every thread's session: nothing matches until the last one is seen.
    if (ids.size) this.sessions.find((kept, other) => {
      if (other !== threadId) for (const id of [kept.sessionId, kept.fork?.from]) if (id) ids.delete(id)
      return ids.size === 0
    })
    await removeClaudeSessions(claudeHomeOf(this.environment()), [...ids])
    this.forgetConversation(threadId)
  }
  /**
   * Native fork (issue #360): binds `threadId` to a branch of the session that ran the turn whose
   * prompt is `prompt`, cut after that turn, and returns the branch's session id. The cut is read
   * now, so turns the source thread runs later stay out of the fork; the branch itself is made by the
   * fork's first turn (Claude Code copies the session up to the cut into a new one), so the source
   * session is never changed. Null when no saved session of `instanceId` holds that turn any more, or
   * each that does is running a turn or has a session file that cannot be read.
   */
  forkConversation(source: { prompt: string; instanceId?: string }, threadId: string): string | null {
    const instanceId = source.instanceId ?? CLAUDE_INSTANCE_ID
    const turnIndex = (saved: SavedSession) => saved.turns?.findIndex((turn) => turn.prompt === source.prompt) ?? -1
    const home = claudeHomeOf(this.environment())
    const cutAfter = (saved: SavedSession, index: number): string | undefined => {
      const next = saved.turns?.[index + 1]
      if (!next) return sessionEnd(home, saved.sessionId)
      return next.prompt ? cutBefore(home, saved.sessionId, next.prompt) : undefined
    }
    // Earlier forks of the thread hold the same turn: the first session that is not running and can be cut will do.
    let at: string | undefined
    const found = this.sessions.find((saved, thread) => {
      const index = turnIndex(saved)
      if (index < 0 || saved.fork || this.activeThreads.has(thread) || !sessionBoundTo(saved, instanceId)) return false
      at = cutAfter(saved, index)
      return at !== undefined
    })
    if (!found || !at) return null
    const [, saved] = found
    const turns = saved.turns ?? []
    const index = turnIndex(saved)
    const sessionId = randomUUID()
    this.sessions.set(threadId, { sessionId, cwd: saved.cwd, ...(saved.model ? { model: saved.model } : {}), instanceId, credentialIdentity: saved.credentialIdentity, turns: turns.slice(0, index + 1), fork: { from: saved.sessionId, at } })
    return sessionId
  }
  /**
   * `/compact`: Claude Code's own compaction of the thread's saved session, outside a turn: the session is
   * resumed with `/compact <focus>`. False when no saved session holds this history (the next turn starts a
   * new one anyway) or Claude Code compacted nothing, so the caller compacts Mousse's copy instead. The
   * session keeps its fingerprint: the next turn resumes the compacted session.
   *
   * Stopped (`signal`: a Stop, the time limit), at any point, this rejects and a compaction Claude Code finished
   * meanwhile is not taken. Once `/compact` was handed to Claude Code, the session may have been compacted anyway
   * (a process stopped mid-way cannot say), so the saved session is dropped unless Claude Code answered without a
   * compaction: the next turn starts a new session with the full history in the prompt.
   */
  /**
   * Compacts the thread's session with Claude Code's `/compact`, under the client name its last turn ran with
   * (`compactionEntrypoint`), so a warm cache still matches. With the cache gone cold (`cacheCold`), the history is
   * read uncached either way: prompt caching is off for this one process, so it is not written back to a cache the
   * summary replaces at once (a one-hour write costs twice an uncached read). The next turn caches as usual.
   */
  async compactConversation(threadId: string, headEntryId: string | null, instanceId: string | undefined, focus: string | undefined, signal: AbortSignal, options: { cacheCold?: boolean } = {}): Promise<ProviderCheckpoint | null> {
    const saved = this.sessions.get(threadId)
    if (!saved || !sessionBoundTo(saved, instanceId ?? CLAUDE_INSTANCE_ID) || headEntryId === null || saved.headEntryId !== headEntryId || saved.leftRunning) return null
    if (this.activeThreads.has(threadId)) throw new Error('A Claude turn is already running for this thread')
    // The thread is held, and a Stop heard, from here on: a Stop during the sign-in check is not lost.
    this.activeThreads.add(threadId)
    const controller = new AbortController()
    this.controllers.add(controller)
    const abort = (): void => controller.abort()
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) controller.abort()
    const stopped = (): boolean => signal.aborted || controller.signal.aborted
    const throwIfStopped = (): void => {
      if (stopped()) throw signal.reason ?? new Error('Compaction stopped')
    }
    let query: Query | undefined
    /** `/compact` reached Claude Code; until it answers, whether the session changed is unknown. */
    let sent = false
    /** Claude Code answered: `compacted` says whether the session changed. */
    let answered = false
    let compacted = false
    try {
      throwIfStopped()
      if (this.stopped || this.settingsError || this.signedOut() || !this.binary()) return null
      const policy = await this.dependencies.turnSettings?.(saved.cwd)
      throwIfStopped()
      if (policy?.refuse) return null
      const compactionEnv = () => this.finalEnv({
        ...this.environment(),
        ...this.compactionEntrypoint(saved),
        ...(options.cacheCold ? { DISABLE_PROMPT_CACHING: '1' } : {})
      })
      const env = compactionEnv()
      const signIn = await this.readSignIn(env, controller.signal)
      throwIfStopped()
      if (signIn.result.kind !== 'signed_in') return null
      const subject = this.probedSubject(env, signIn.result)
      const canResume = () => this.sessions.get(threadId) === saved &&
        !this.stopped && !this.signedOut() && signIn.epoch === this.signInEpoch &&
        subject === this.accountSubject(compactionEnv()) &&
        sessionUsesCredential(saved, sessionCredentialIdentity(signIn.identity, subject, this.turnCredentialKey(saved.cwd, policy?.settings)))
      if (!canResume()) return null
      // A live process holds the conversation as it was; it is closed so the next turn resumes the compacted one.
      const live = this.live.get(threadId)
      if (live && !live.dead) {
        if (live.busy || live.pendingRuns > 0 || live.obligations.size > 0) throw new Error('Claude is still running background work on this thread.')
        live.close('closed')
        this.live.delete(threadId)
      }
      query = await this.createQuery(`/compact${focus ? ` ${focus}` : ''}`, {
        ...this.options(saved.cwd, controller, env, [], policy?.settings),
        resume: saved.sessionId,
        ...(saved.model ? { model: saved.model } : {}),
        includePartialMessages: false,
        // Compaction runs no tools.
        canUseTool: async () => ({ behavior: 'deny', message: 'No tools run while compacting.' })
      }, undefined, () => {
        throwIfStopped()
        if (!canResume()) throw new Error('The Claude Code session or sign-in changed before compaction could start. Try again.')
        sent = true
      })
      let nextSessionId = saved.sessionId
      for await (const message of query) {
        if (message.type === 'system' && message.subtype === 'compact_boundary') compacted = true
        if (message.type !== 'result') continue
        const failure = resultFailure(message)
        if (failure) throw failure
        answered = true
        if (message.session_id) nextSessionId = message.session_id
        break
      }
      throwIfStopped()
      return compacted
        ? {
            provider: CLAUDE_SUBSCRIPTION_PROVIDER_ID,
            instanceId: saved.instanceId ?? instanceId ?? CLAUDE_INSTANCE_ID,
            sessionId: nextSessionId,
            ...(saved.model ? { model: saved.model } : {}),
            headEntryId
          }
        : null
    } catch (error) {
      if (!stopped()) throw error
      // Stopped: a compaction is never taken. A session that changed, or may have, is not resumed.
      if (sent && (compacted || !answered) && this.sessions.get(threadId)?.sessionId === saved.sessionId) this.forgetConversation(threadId)
      throw signal.reason ?? new Error('Compaction stopped')
    } finally {
      query?.close()
      signal.removeEventListener('abort', abort)
      this.controllers.delete(controller)
      this.activeThreads.delete(threadId)
    }
  }
  /**
   * `claude:cli`: the runner's request (a thread title, a branch name, a pull request draft, a commit message, a bot's
   * name or digest) as one turn with no tools on the chosen model (`oneShotOptions`): no tool offered, no saved session
   * (it never shows in the user's `claude --resume`), nothing of the user's setup that could run a command, and one
   * request on the wire (`CLAUDE_CODE_MAX_RETRIES=0`, no non-streaming fallback). Each process runs in a place of its own
   * (`oneShot/places.ts`), its folder the place's `work`. Reads the sign-in as last checked: it never waits for a check.
   *
   * A title or branch name (`oneShotUsesSpare`) runs on a process started ahead when one is waiting with the same launch
   * (`oneShotSpare.ts`), with its instructions in its message. Only New Thread or Send can leave a spare behind.
   * Both belong to the account and launch they were started under (`oneShotGeneration`): after a sign-out, a reconnect or
   * a stop, the request ends and nothing is started for it again. The handoff fence: a spare that ended before it took
   * the prompt was never asked, so the request starts its own; once it has taken the prompt, nothing sends it again.
   */
  oneShotTransport(spec: Pick<OneShotSpec, 'model' | 'effort' | 'task' | 'namingOrigin'>): OneShotTransport {
    return { send: async (wire, events, signal) => (await this.oneShotRequest(spec, wire, events, signal)).text }
  }
  private async oneShotRequest(spec: Pick<OneShotSpec, 'model' | 'effort' | 'task' | 'namingOrigin'>, wire: OneShotWireRequest, events: OneShotEvents, signal: AbortSignal): Promise<{ text: string }> {
    signal.throwIfAborted()
    const generation = this.oneShotGeneration
    const requireCurrent = (): void => {
      signal.throwIfAborted()
      if (generation !== this.oneShotGeneration) {
        throw new Error('Claude Code was signed out or stopped before it answered.')
      }
    }
    requireCurrent()
    if (!this.signedInAsChecked()) {
      this.dropOneShotSpare()
      // A last check that gave no answer is no sign-out: the request is refused all the same, saying why.
      const last = this.cliProbe?.result
      if (last && unanswered(last) && !this.signedOut())
        throw harnessAppError({ code: 'service_unavailable', message: `${last.message} Mousse could not confirm the sign-in, so the request was not sent.`, instanceId: this.oneShotInstanceId() })
      throw harnessAppError({ code: 'signed_out', message: this.signInRequiredMessage(), instanceId: this.oneShotInstanceId() })
    }
    const { model, effort } = this.oneShotModel(spec)
    const spared = oneShotUsesSpare(spec.task)
    const controller = new AbortController()
    const options: Options = { ...this.oneShotOptions(controller), model, ...(effort ? { effort } : {}), systemPrompt: spared ? ONE_SHOT_SPARE_SYSTEM : wire.system }
    if (!spared) return this.runOneShot(oneShotContent(wire.prompt, wire.images), options, controller, events, signal)
    // The terminal can switch accounts between status checks without changing any launch setting.
    const account = this.accountSubject()
    if (!account) {
      this.latestOneShotKey = undefined
      this.dropOneShotSpare()
      return this.runOneShot(oneShotContent(wire.prompt, wire.images), { ...options, systemPrompt: wire.system }, controller, events, signal)
    }
    const requireSameAccount = (): void => {
      requireCurrent()
      if (this.signedOut() || this.accountSubject() !== account || this.cliProbe?.result.kind !== 'signed_in') {
        throw new Error('The Claude Code sign-in changed before it answered.')
      }
    }
    const message = oneShotContent(oneShotSpareMessage(wire.system, wire.prompt), wire.images)
    const key = oneShotLaunchKey(options, account)
    this.latestOneShotKey = key
    const spare = this.takeOneShotSpare(key)
    let answer = spare ? await this.answerOnSpare(spare, message, events, signal, requireSameAccount) : undefined
    if (!answer) {
      if (spare) requireSameAccount()
      answer = await this.runOneShot(message, options, controller, events, signal)
    }
    requireSameAccount()
    if (this.latestOneShotKey === key && (spec.namingOrigin === 'new_thread' || spec.namingOrigin === 'send')) this.startOneShotSpare(key, generation, options)
    return answer
  }
  /** The entry single requests are recorded under (a place's record). */
  private oneShotInstanceId(): string {
    return this.dependencies.instanceId ?? CLAUDE_INSTANCE_ID
  }
  /**
   * The model and reasoning level a one-shot runs on, at the standard speed. A level the model does not offer runs at the
   * model's default; Ultracode is a turn setting, not a level. A title or branch name whose selection names no level runs
   * at the lowest the model offers (`low`), and at the model's default when it does not offer it: the title model stays
   * the one chosen, and its answer comes sooner.
   */
  private oneShotModel(spec: Pick<OneShotSpec, 'model' | 'effort' | 'task'>): { model: string; effort?: Options['effort'] } {
    const model = claudeSpeedOf(spec.model).model
    const { baseId, effort: suffix } = parseThinkingSuffixFromModelId(model)
    const listed = this.listedByClaude() ? this.models() : []
    let level = spec.effort ?? supportedEffortOf(model, listed, CLAUDE_EFFORTS)
    if (!level && !suffix && oneShotUsesSpare(spec.task)) {
      const offered = (listed.find((entry) => entry.id === baseId) ?? listed.find((entry) => entry.id === model))?.efforts
      level = lowestReasoningLevel(offered)
    }
    const effort = level && CLAUDE_EFFORTS.has(level) ? level as Options['effort'] : undefined
    return { model: baseId, ...(effort ? { effort } : {}) }
  }
  /** One request on a process of its own, started now, with `prompt` (text or multimodal blocks) as its input. */
  private async runOneShot(prompt: SDKUserMessage['message']['content'], options: Options, controller: AbortController, events: OneShotEvents, signal: AbortSignal): Promise<{ text: string }> {
    signal.throwIfAborted()
    // The entry is still the one admitted (the program its check read, its sign-in); the prompt is the process's input,
    // so it leaves as the process starts. The launch path is not compared: an npm install's script is not the program
    // its check read.
    events.sending()
    let input: OneShotInput | undefined
    if (Array.isArray(prompt)) {
      input = new OneShotInput()
      input.push(prompt)
    }
    const { query, close } = this.openOneShot(input ?? (prompt as string), options, controller, input ? () => input.end() : undefined)
    const abort = (): void => close(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    try {
      const started = await query
      signal.throwIfAborted()
      controller.signal.throwIfAborted()
      const answer = await this.readOneShot(started, events, controller.signal)
      signal.throwIfAborted()
      controller.signal.throwIfAborted()
      return answer
    } finally {
      close()
      signal.removeEventListener('abort', abort)
    }
  }
  /** The answer a one-shot's query gives: its result's text, or its failure. Its text streams to the runner's cap. */
  private async readOneShot(query: Query, events: OneShotEvents, signal: AbortSignal, heard?: () => void): Promise<{ text: string }> {
    // A loop's implicit iterator return may close the SDK transport before its process tree is inventoried.
    const messages = query[Symbol.asyncIterator]()
    for (let next = await messages.next(); !next.done; next = await messages.next()) {
      const message = next.value
      heard?.()
      events.activity()
      if (message.type === 'stream_event') {
        const event = message.event as { type?: string; delta?: { type?: string; text?: string } }
        if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta.text) events.text(event.delta.text)
        continue
      }
      // No tool is offered; one the model asks for anyway ends the request.
      if (message.type === 'assistant') {
        const used = (message.message.content as Array<{ type?: string; name?: string }>).find((block) => block.type === 'tool_use')
        if (used) events.tool(used.name ?? 'a tool')
        continue
      }
      if (message.type !== 'result') continue
      const failure = resultFailure(message)
      if (failure) throw failure
      return { text: message.subtype === 'success' ? message.result : '' }
    }
    signal.throwIfAborted()
    throw new Error('Claude Code ended without an answer.')
  }
  /**
   * The request on a process started ahead. Undefined when the process ended (or could not start) before it took the
   * prompt: the request has not been made, and the caller decides whether it may start its own. Once it has taken the
   * prompt (`OneShotInput.taken`) it may have sent it, so its failure is the request's (the handoff fence). The process
   * is closed afterwards either way.
   */
  private async answerOnSpare(spare: OneShotSpare, message: SDKUserMessage['message']['content'], events: OneShotEvents, signal: AbortSignal, requireSameAccount: () => void): Promise<{ text: string } | undefined> {
    const abort = (): void => spare.close(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    let heard = false
    try {
      const query = await spare.query
      if (spare.controller.signal.aborted || signal.aborted) return undefined
      requireSameAccount()
      events.sending()
      spare.input.push(message)
      return await this.readOneShot(query, events, spare.controller.signal, () => { heard = true })
    } catch (error) {
      if (heard || signal.aborted || spare.input.taken) throw error
      return undefined
    } finally {
      signal.removeEventListener('abort', abort)
      this.closeOneShotSpare(spare)
    }
  }
  /** The process started ahead for `key` under the current account, taken; any other is closed. */
  private takeOneShotSpare(key: string): OneShotSpare | undefined {
    const spare = this.oneShotSpare
    if (!spare) return undefined
    this.oneShotSpare = undefined
    if (spare.key === key && spare.generation === this.oneShotGeneration) {
      clearTimeout(spare.timer)
      return spare
    }
    this.closeOneShotSpare(spare)
    return undefined
  }
  /** Closes the process waiting ahead, if it is `spare` (or any, without one). */
  private dropOneShotSpare(spare = this.oneShotSpare): void {
    if (!spare || this.oneShotSpare !== spare) return
    this.oneShotSpare = undefined
    this.closeOneShotSpare(spare)
  }
  /**
   * Starts a process ahead for the next naming request on the launch `options` describes (the request that just answered
   * read them; nothing is read again), unless one is waiting for it already or the account changed since `generation`.
   */
  private startOneShotSpare(key: string, generation: number, options: Options): void {
    if (this.stopped || generation !== this.oneShotGeneration) return
    if (this.oneShotSpare?.key === key && this.oneShotSpare.generation === generation) return
    this.dropOneShotSpare()
    const controller = new AbortController()
    const input = new OneShotInput()
    const { query, close } = this.openOneShot(input, { ...options, abortController: controller }, controller, () => input.end())
    const spare: OneShotSpare = {
      key, generation, input, controller, query, close,
      timer: setTimeout(() => this.dropOneShotSpare(spare), ONE_SHOT_SPARE_IDLE_MS)
    }
    spare.timer.unref?.()
    // One that could not start is dropped; a request that took it meanwhile starts its own.
    query.catch(() => this.dropOneShotSpare(spare))
    this.oneShotSpare = spare
  }
  /** Ends a process started ahead and every process it started. */
  private closeOneShotSpare(spare: OneShotSpare): void {
    clearTimeout(spare.timer)
    spare.close()
  }
  /**
   * A single request's Claude Code process, in a place of its own (`oneShot/places.ts`): its record first, then its
   * folder, whose `work` is the process's working folder; the process tree is recorded before it runs
   * (`spawnInPlace`). Closing ends the query, proves the tree has gone and removes the place; without proof the place is
   * left to the sweep. Registered at once, so sign-out and shutdown wait for it even before the SDK returned the query.
   */
  private openOneShot(prompt: string | OneShotInput, options: Options, controller: AbortController, end?: () => void): { query: Promise<Query>; close: (reason?: unknown) => void } {
    const place = reservePlace(this.profileHome, { route: 'claude:cli', instanceId: this.oneShotInstanceId() })
    const work = join(place.dir, 'work')
    let proc: PlaceProcess | undefined
    let closing = false
    const stderr = options.stderr
    const given: Options = { ...options, cwd: work, spawnClaudeCodeProcess: (target) => {
      if (closing || proc) throw new Error('The single request\'s Claude Code process is already started or closed')
      proc = spawnInPlace(place, { command: target.command, args: target.args, env: target.env as NodeJS.ProcessEnv, purpose: 'claude-one_shot', instanceId: this.oneShotInstanceId(), cwd: work })
      proc.child.stderr.setEncoding('utf8').on('data', (data: string) => stderr?.(data))
      return proc.child
    } }
    let query: Promise<Query>
    try {
      mkdirSync(work, { mode: 0o700 })
      query = this.createQuery(prompt, given)
    } catch (error) {
      void releasePlace(place, undefined)
      throw error
    }
    const report = (error: unknown): void => console.warn('[claude-subscription] a single request\'s process could not be ended', { error: error instanceof Error ? error.message : String(error) })
    const close = (reason?: unknown): void => {
      if (!this.oneShotClosers.delete(close)) return
      closing = true
      controller.abort(reason)
      end?.()
      const stopped = (async () => {
        try { (await query).close() } catch { /* never started, or already closed */ }
        const released = await releasePlace(place, proc)
        if (!released.reaped) console.warn('[claude-subscription] a single request\'s process did not end; its place is left to the sweep', { id: place.id })
      })()
      const reaping = stopped.catch(report).finally(() => this.oneShotReaping.delete(reaping))
      this.oneShotReaping.add(reaping)
    }
    this.oneShotClosers.add(close)
    return { query, close }
  }
  /**
   * The options of a one-shot. Claude Code loads no settings files (`settingSources: []`), so no hook,
   * plugin, MCP server, permission rule or CLAUDE.md of the user's or a project's applies; hooks are
   * also switched off in the flag settings, with none passed in code. None of the user's launch
   * arguments, no tools, one turn, no saved session, and any tool request is denied. The owner's entry
   * keeps its sign-in: the sign-in and proxy variables of the user's and the managed settings' `env`
   * (where a proxy's address and token often live) are applied to its environment, and nothing else
   * from it, so a settings `NODE_OPTIONS` or `PATH` never runs code at start-up (`claudeSignInEnvironment`). A locked entry runs in its own
   * folder and environment, as its model discovery does. Hooks an organisation's managed settings
   * enforce still run: Claude Code gives no caller a switch over those.
   */
  private oneShotOptions(controller: AbortController): Options {
    // The folder is each process's place (`openOneShot`).
    const base = this.options('', controller, this.finalEnv({ ...claudeSignInEnvironment(this.environment()), ...this.entrypointEnv(this.environment()) }))
    return {
      ...base,
      // One request on the wire: no retry of a 429 or a 5xx, and no second, non-streaming request after a failed stream
      // (counted at a stub: 11 requests without them, 1 with them).
      env: { ...base.env, ...ONE_SHOT_SINGLE_REQUEST_ENV },
      settingSources: [],
      settings: { disableAllHooks: true },
      hooks: {},
      plugins: [],
      extraArgs: {},
      mcpServers: {},
      strictMcpConfig: true,
      tools: [],
      allowedTools: [],
      permissionMode: 'default',
      maxTurns: 1,
      persistSession: false,
      includePartialMessages: true,
      canUseTool: async () => ({ behavior: 'deny', message: 'No tools run for a single request.' })
    }
  }
  /** The executable path, launch args and environment set in Settings → Providers. */
  async cliConfig(): Promise<CliProviderConfig> {
    const launch = this.launchTarget()
    return {
      instanceId: CLAUDE_INSTANCE_ID,
      ...(this.launchSettings().binaryPath ? { binaryPath: this.launchSettings().binaryPath } : {}),
      ...(launch ? { resolvedBinaryPath: launch.path } : {}),
      version: await (this.dependencies.versions ?? sharedCliVersions).version(launch, this.environment()),
      args: storedCliArgs(this.launchSettings()),
      env: storedCliEnv(this.launchSettings())
    }
  }
  /**
   * Checks launch settings before the gateway saves them: an executable that cannot run, or args
   * the SDK cannot pass. Each turn starts its own Claude Code process, so the next turn uses them.
   */
  validateLaunch(patch: CliProviderConfigPatch): void {
    if (typeof patch.binaryPath === 'string') requireExecutable(patch.binaryPath, 'Claude Code')
    if (patch.args) claudeExtraArgs(patch.args)
  }
  /**
   * Synchronous view for routing and listings. It reflects the last live `claude auth status`
   * check (see `status()`).
   */
  configured(): boolean {
    if (this.stopped || this.settingsError || this.signedOut() || !this.binary()) return false
    // Refresh a stale result in the background; the first check comes from `status()`.
    if (this.cliProbe && this.checkDue()) void this.status()
    return this.cliProbe?.result.kind === 'signed_in' || this.heldReading()
  }
  /**
   * The last check gave no answer, and the account it holds to is the one verified before it (`holdsVerified`), with
   * nothing that names it changed since: listings keep the instance and its live sessions stay. A turn still needs a
   * check of its own that reads signed in (`turnSignIn`).
   */
  private heldReading(): boolean {
    const verified = this.verified
    return this.cliProbe?.held === true && verified !== undefined && verified.epoch === this.signInEpoch &&
      verified.identity === this.signInAccount && !this.signedOut() && verified.launch === this.authLaunchKey()
  }
  /** The last check gave no sign-in but read no sign-out either: a turn may start and run a check of its own (`turnSignIn`). */
  private recheckable(): boolean {
    return !this.stopped && !this.settingsError && !this.signedOut() && Boolean(this.binary()) && this.cliProbe?.result.kind === 'error'
  }
  /** Signed in as the last check found, read only: a single request neither waits for nor starts a check. */
  private signedInAsChecked(): boolean {
    return !this.stopped && !this.settingsError && !this.signedOut() && Boolean(this.binary()) && this.cliProbe?.result.kind === 'signed_in'
  }
  configuredProvider(): ConfiguredProvider | undefined {
    return this.configured()
      ? {
          id: CLAUDE_SUBSCRIPTION_PROVIDER_ID,
          label: 'Claude Subscription',
          authType: 'oauth',
          source: 'Official Claude Code · Claude-managed billing'
        }
      : undefined
  }
  loginOption(): ProviderLoginOption {
    return {
      id: CLAUDE_SUBSCRIPTION_PROVIDER_ID,
      label: 'Claude Subscription',
      authType: 'oauth',
      configured: this.configured(),
      guidedLogin: true,
      description: 'Official Claude Code · personal account'
    }
  }
  /**
   * The discovered models with the catalog models the check found running (`claudeModelListing`),
   * or the CLI aliases until discovery runs.
   */
  models(): LlmModelOption[] {
    const live = this.settings.models
    // Never listed: the CLI aliases. Listed but empty (every model needs a newer Mousse): older ones only.
    if (!live || !this.listedByClaude()) return FALLBACK_MODELS
    const results = this.settings.olderModels?.results ?? {}
    const listed = new Set(live.map((model) => model.id))
    const found = claudeOlderModelOptions(claudeOlderCandidates(this.catalog(), listed), results).filter((model) => !listed.has(model.id))
    return claudeModelListing(live, found, this.catalog(), this.settings.modelRoutes ?? {})
  }
  /** The model catalog; one that cannot be read offers no older models. */
  private catalog(): ModelCatalog {
    return this.catalogs().gated
  }
  /** The catalog as read, and gated for this Mousse version (`minMousse`). */
  private catalogs(): { read: ModelCatalog; gated: ModelCatalog } {
    try {
      const read = (this.dependencies.modelCatalog ?? bundledModelCatalog)()
      return { read, gated: catalogForThisMousse(read) }
    } catch {
      const empty: ModelCatalog = { format: MODEL_CATALOG_FORMAT, revision: 0, models: [] }
      return { read: empty, gated: empty }
    }
  }
  /** When Claude Code last listed the models, kept with them across restarts. */
  modelsRefreshedAt(): string | undefined {
    return this.listedByClaude() ? this.settings.modelsRefreshedAt : undefined
  }
  /**
   * Claude Code has listed the models: a saved list, or an empty one saved by a refresh (every model it
   * listed needs a newer Mousse). An empty list never saved by a refresh is not a listing.
   */
  private listedByClaude(): boolean {
    const models = this.settings.models
    return Boolean(models && (models.length || this.settings.modelsRefreshedAt))
  }
  llmProvider(): LlmProviderOption | undefined {
    if (!this.configured()) return undefined
    // Offer the CLI aliases until model discovery runs.
    return { id: CLAUDE_SUBSCRIPTION_PROVIDER_ID, label: 'Claude Subscription', models: this.models() }
  }
  /**
   * Any sign-in Claude Code reports counts, whatever its method (Claude account, OAuth token, API
   * key, cloud provider): the CLI is configured however its owner likes.
   */
  private async probe(
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal
  ): Promise<AuthProbe> {
    if (this.dependencies.probe) return this.dependencies.probe(env)
    const unreadable: AuthProbe = {
      kind: 'error',
      failure: 'unreadable',
      message: 'Claude Code did not report its sign-in status. Update the Claude Code CLI and recheck.'
    }
    const subjectBefore = this.accountSubject(env)
    let output: string
    /** The command failed yet printed something: only a sign-out is taken from it. */
    let failed: { error: unknown } | undefined
    try {
      output = await this.runClaude(['auth', 'status'], env, signal)
    } catch (error) {
      signal?.throwIfAborted()
      // A command that was ended or never ran says nothing, whatever it printed: Claude Code can print a status and hang.
      if (!ordinaryExit(error)) return authCheckFailure(error)
      const stdout = (error as { stdout?: unknown } | undefined)?.stdout
      if (typeof stdout !== 'string' || !stdout.trim()) return authCheckFailure(error)
      output = stdout
      failed = { error }
    }
    let status: { loggedIn?: unknown; authMethod?: unknown; apiProvider?: unknown; subscriptionType?: unknown }
    try {
      status = JSON.parse(output) as typeof status
    } catch {
      return unreadable
    }
    if (typeof status?.loggedIn !== 'boolean') return unreadable
    // `claude auth status` exits non-zero when signed out, and still prints its status.
    if (!status.loggedIn)
      return {
        kind: 'signed_out',
        message: `Claude Code isn't signed in. Run \`${this.signInCommand()}\` in a terminal, then check again.`
      }
    // Signed in is taken only from a command that succeeded.
    if (failed) {
      const named = authCheckFailure(failed.error)
      return named.failure === 'exit' ? named : { kind: 'error', failure: 'exit', message: 'Claude Code\'s sign-in check failed, so the status it printed was not taken.' }
    }
    const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined)
    const method = text(status.authMethod)
    const plan = text(status.subscriptionType)
    const label = plan ? `Claude ${plan[0].toUpperCase()}${plan.slice(1)}` : method && (CLAUDE_AUTH_METHOD_LABELS[method] ?? method)
    const subject = this.accountSubject(env)
    if (subject !== subjectBefore)
      return { kind: 'error', failure: 'changed', message: 'The Claude Code sign-in changed during its check. Try again.' }
    const apiProvider = text(status.apiProvider)
    const credential = claudeCredentialKind({ ...(method ? { authMethod: method } : {}), ...(apiProvider ? { apiProvider } : {}) })
    return { kind: 'signed_in', account: { ...(label ? { label } : {}), ...(subject ? { subject } : {}), credential } }
  }
  /** The account of the last live sign-in check, when it was signed in and named one. */
  account(): ClaudeAccount | undefined {
    const result = this.cliProbe?.result
    if (result?.kind === 'signed_in') return result.account
    // A check that gave no answer leaves the account it holds to as last verified, for display and the cache basis.
    return this.heldReading() ? this.verified?.account : undefined
  }
  /** The account this instance runs as (`claudeAccountSubject`), read without starting Claude Code. */
  accountSubject(env = this.environment()): string | undefined {
    return (this.dependencies.accountSubject ?? claudeAccountSubject)(env)
  }
  /** Where the settings of a turn in `cwd` come from: that folder, and the user's own launch arguments `--settings` and `--disallowedTools`. */
  private turnSettingsPlaces(cwd?: string): ClaudeSettingsOptions {
    let args: Record<string, string | null> = {}
    try {
      args = claudeExtraArgs(storedCliArgs(this.launchSettings()))
    } catch {
      // Arguments Claude Code cannot be started with: the turn's own start says so (`options`).
    }
    const launchSettings = args.settings
    const launchDenied = [args.disallowedTools, args['disallowed-tools']].filter(Boolean).join(',')
    return { ...(cwd ? { cwd } : {}), ...(launchSettings ? { launchSettings } : {}), ...(launchDenied ? { launchDenied } : {}) }
  }
  /**
   * Whether the user's Claude settings forbid `bypassPermissions` (`claudeBypassDisabled`) or turn auto
   * mode off (`claudeAutoModeDisabled`) for a turn in `cwd`, read again every time: nothing is cached,
   * and nothing edits the settings.
   */
  permissionLimits(cwd?: string): PermissionLimits | undefined {
    const env = this.environment()
    const options = this.turnSettingsPlaces(cwd)
    const bypassDisabled = claudeBypassDisabled(env, options)
    const autoDisabled = claudeAutoModeDisabled(env, options)
    if (!bypassDisabled && !autoDisabled) return undefined
    return {
      ...(bypassDisabled ? { bypassDisabled: true } : {}),
      ...(autoDisabled ? { unavailable: { auto: CLAUDE_AUTO_MODE_DISABLED } } : {})
    }
  }
  /**
   * Whether this entry's turns may keep the prompt cache for an hour, from what Mousse knows now
   * (it asks nothing itself; `refreshProxySeats` does):
   * - an API-key entry, a cloud route (Bedrock, Vertex, Foundry), an `ANTHROPIC_API_KEY`, or an
   *   API-key sign-in pays per token;
   * - with a base URL, only a local proxy whose last listing shows only subscription seats is a
   *   subscription (only API keys: per token); any other address is unconfirmed;
   * - without one, Claude Code's own subscription sign-in (`claude auth status`) is a subscription,
   *   unless an `ANTHROPIC_AUTH_TOKEN` replaces it.
   * `userSetting` when the user's own environment or Claude settings choose the lifetime. A
   * subscription is always on, so a choice stored for it (from when it had a switch) is ignored.
   */
  promptCacheHour(cwd?: string, env: NodeJS.ProcessEnv = this.environment(), choice?: boolean): PromptCacheHour {
    const options = cwd ? { cwd } : {}
    const basis = this.promptCacheBasis(env, options)
    const userSetting = claudeChoosesCacheTtl(env, options) ? { userSetting: true as const } : {}
    const chosen = basis !== 'subscription' && choice !== undefined ? { choice } : {}
    return { basis, ...userSetting, ...chosen, on: promptCacheHourOn({ basis, ...userSetting }, chosen.choice) }
  }
  private promptCacheBasis(env: NodeJS.ProcessEnv, options: { cwd?: string }): PromptCacheHour['basis'] {
    if (this.dependencies.paysPerToken) return 'per_token'
    const variable = (name: string) => claudeTurnVariable(env, name, options)
    if (CLAUDE_CLOUD_ROUTES.some((name) => /^(1|true|yes|on)$/i.test(variable(name) ?? ''))) return 'per_token'
    const baseUrl = variable('ANTHROPIC_BASE_URL')
    if (baseUrl && !isAnthropicApi(baseUrl)) {
      const seats = listedProxySeats(baseUrl)?.seats
      return seats === 'subscription' ? 'subscription' : seats === 'api_key' ? 'per_token' : 'unconfirmed'
    }
    if (variable('ANTHROPIC_API_KEY')) return 'per_token'
    const credential = this.account()?.credential
    if (credential === 'api_key' || credential === 'ambient') return 'per_token'
    return credential === 'subscription' && !variable('ANTHROPIC_AUTH_TOKEN') ? 'subscription' : 'unconfirmed'
  }
  /**
   * The client name a Claude Code process starts with (`MOUSSE_CLAUDE_ENTRYPOINT`), as a variable to add to its
   * environment, on every route and in every mode. One the user set (the entry's variables, or the `env` of their own
   * or the managed Claude settings) wins: Claude Code reads the name only from its process environment, and Mousse
   * removes an inherited one. A project's settings cannot set it, so a cloned folder cannot choose it.
   */
  private entrypointEnv(env: NodeJS.ProcessEnv): Record<string, string> {
    return { CLAUDE_CODE_ENTRYPOINT: claudeEffectiveVariable(env, 'CLAUDE_CODE_ENTRYPOINT') || MOUSSE_CLAUDE_ENTRYPOINT }
  }
  /**
   * The client name a compaction of a session runs under: Mousse's (`entrypointEnv`) only for a session that ran under
   * it, so a warm cache still matches; a session that ran under another name, or none (older ones), keeps the Agent SDK's
   * default. A user's own name always applies.
   */
  private compactionEntrypoint(saved: SavedSession): Record<string, string> {
    const name = this.entrypointEnv(this.environment()).CLAUDE_CODE_ENTRYPOINT
    return name !== MOUSSE_CLAUDE_ENTRYPOINT || saved.entrypoint === MOUSSE_CLAUDE_ENTRYPOINT ? { CLAUDE_CODE_ENTRYPOINT: name! } : {}
  }
  /**
   * The variable that sets a turn's prompt cache lifetime: an hour when `promptCacheHourOn` says so. A locked turn loads
   * none of the user's settings files and starts from an allowlist, so a lifetime the user chose there or in their
   * environment never reaches it (a bot would write five-minute caches while their threads keep an hour): it carries
   * that choice as the variable instead, or Mousse's own rule when the choice is not a lifetime Claude Code takes.
   */
  private promptCacheEnv(choice: boolean | undefined, cwd: string | undefined, locked = false): Record<string, string> {
    const state = this.promptCacheHour(cwd, undefined, choice)
    if (locked && state.userSetting) {
      const chosen = claudeCacheTtlChoice(this.environment())
      if (chosen) return { CLAUDE_CODE_PROMPT_CACHE_TTL: chosen }
      return promptCacheHourOn({ basis: state.basis }, choice) ? { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' } : {}
    }
    return state.on ? { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' } : {}
  }
  /** When each proxy origin's seats were last asked for here, so a proxy that does not list them is not asked every turn. */
  private readonly seatsAsked = new Map<string, number>()
  /**
   * Lists the seats of the local proxy Claude Code's base URL points at (`readLocalProxySeats`) when
   * no listing from the last half hour is known and none was asked for in the last few minutes.
   * Never fails; `changed` fires when the answer moves the prompt cache basis.
   */
  async refreshProxySeats(cwd?: string, signal?: AbortSignal): Promise<void> {
    try {
      const env = this.environment()
      const baseUrl = claudeTurnVariable(env, 'ANTHROPIC_BASE_URL', cwd ? { cwd } : {})
      const origin = localProxyOrigin(baseUrl)
      if (!origin) return
      const now = Date.now()
      const listed = listedProxySeats(baseUrl)
      if (listed && now - listed.at < PROXY_SEATS_FRESH_MS) return
      const asked = this.seatsAsked.get(origin)
      if (asked !== undefined && now - asked < PROXY_SEATS_RETRY_MS) return
      this.seatsAsked.set(origin, now)
      const options = this.proxyOptions(signal)
      if (!options || localProxyOrigin(options.baseUrl) !== origin) return
      const before = this.promptCacheBasis(env, {})
      await (this.dependencies.proxySeats ?? readLocalProxySeats)(options)
      if (this.promptCacheBasis(env, {}) !== before) this.hooks.changed?.()
    } catch {
      // Unknown seats leave the cache at its default.
    }
  }
  /** Checks the sign-in with the environment the caller captured for its turn. */
  private async authenticated(signal?: AbortSignal, env = this.environment()): Promise<boolean> {
    if (!this.binary()) return false
    return (await this.readSignIn(env, signal)).result.kind === 'signed_in'
  }

  private async readSignIn(env: NodeJS.ProcessEnv, signal?: AbortSignal, owner = true) {
    const read = ++this.signInRead
    const startedAt = Date.now()
    const epochBefore = this.signInEpoch
    // The account the check runs under: a change while it runs makes the probe's own subject differ, or fails it.
    const subjectBefore = this.accountSubject(env)
    // The launch it proves: one changed while it runs (an executable or arguments saved meanwhile) is not proven.
    const launch = this.authLaunchKey()
    let result = await this.probe(env, signal)
    signal?.throwIfAborted()
    if (result.kind === 'signed_in' && this.authLaunchKey() !== launch)
      result = { kind: 'error', failure: 'changed', message: 'The Claude Code launch settings changed during its sign-in check. Try again.' }
    const identity = signInIdentity(result)
    if (owner && !this.stopped) {
      if (read < this.signInObserved) {
        // An overlapping sign-out makes even the newer reading unsafe. Recheck before sending
        // anything else and retire the processes that still hold credentials.
        if (result.kind === 'signed_out') {
          this.signInEpoch += 1
          this.signInAccount = undefined
          this.verified = undefined
          this.cliProbe = undefined
          this.dropOneShotSpare()
          this.closeLive()
        } else if (unanswered(result)) {
          // An older check that gave no answer is its caller's alone: the newer reading stands.
        } else if (!identity || identity !== this.signInAccount) {
          result = { kind: 'error', failure: 'changed', message: 'The Claude Code sign-in changed during its check. Try again.' }
        }
      } else {
        this.signInObserved = read
        if (this.holdsVerified(result, env, subjectBefore, epochBefore, launch)) {
          // No answer, and the account is the one last verified: its live sessions, epoch and account stay. The
          // reading is still a failure, so no turn or one-shot is admitted on it.
          this.cliProbe = { at: Date.now(), startedAt, result, launch, held: true }
          for (const live of this.live.values()) {
            if (live.meta.hardParts?.[ACCOUNT_PART] !== this.signInAccount) this.closeLiveSession(live.threadId, live)
          }
          return { result, identity, epoch: this.signInEpoch }
        }
        if (identity !== this.signInAccount || result.kind !== 'signed_in') {
          this.signInEpoch += 1
          // A spare one-shot process belongs to the account that started it.
          this.dropOneShotSpare()
        }
        this.signInAccount = identity
        const probed = result.kind === 'signed_in' ? result.account?.subject : undefined
        const subject = probed === undefined || probed === subjectBefore ? subjectBefore : undefined
        this.cliProbe = { at: Date.now(), startedAt, result, launch, ...(subject ? { subject } : {}) }
        this.verified = result.kind === 'signed_in' && identity && subject
          ? { identity, subject, epoch: this.signInEpoch, launch, ...(result.account ? { account: result.account } : {}) }
          : undefined
        for (const live of this.live.values()) {
          if (!identity || live.meta.hardParts?.[ACCOUNT_PART] !== identity) this.closeLiveSession(live.threadId, live)
        }
      }
    }
    return { result, identity, epoch: this.signInEpoch }
  }
  /**
   * Whether a check that gave no answer (`unanswered`) may keep the last verified account, proven without it: the
   * same account subject read before and after the check (`claudeAccountSubject`, which names the sign-in, its
   * credentials, managed settings and route), in the check's environment and in the instance's current one (a turn's
   * environment was read when it began, and the instance may have newer settings since), the same launch when the check
   * started and now, and no sign-out, reconnect, stop or account change in Mousse since that verification or during the
   * check. An account Mousse cannot name, an instance whose sign-in Mousse
   * holds itself (`Dependencies.probe`), and a sign-in that changed during its check never qualify.
   */
  private holdsVerified(result: AuthProbe, env: NodeJS.ProcessEnv, subjectBefore: string | undefined, epochBefore: number, launch: string): boolean {
    const verified = this.verified
    if (!unanswered(result) || this.dependencies.probe || !verified || this.signedOut()) return false
    return epochBefore === this.signInEpoch && verified.epoch === this.signInEpoch && verified.identity === this.signInAccount &&
      launch === verified.launch && this.authLaunchKey() === verified.launch &&
      subjectBefore === verified.subject && this.accountSubject(env) === verified.subject && this.accountSubject() === verified.subject
  }
  /**
   * What the instance launches Claude Code with: the program and its launch arguments (`launchTarget`), and the stored
   * arguments every turn adds (`storedCliArgs`), which can choose another settings file and so another sign-in. Hashed,
   * so the arguments themselves are kept nowhere.
   */
  private authLaunchKey(): string {
    const launch = this.launchTarget()
    return launch ? sha256Hex(JSON.stringify([launch.command, launch.args, storedCliArgs(this.launchSettings())])) : ''
  }
  /**
   * A turn of `threadId` is being set up (`DriverRuntime.warm`, before its workspace and snapshots): its own sign-in
   * check starts now, so the turn has the answer when it needs it instead of starting `claude auth status` then (a
   * quarter to a third of a second on every turn). The SDK is loaded too. Never waits and never fails.
   */
  warm(threadId?: string): void {
    if (this.stopped || this.settingsError || this.signedOut() || !this.binary()) return
    if (!this.dependencies.query) void import('@anthropic-ai/claude-agent-sdk').catch(() => undefined)
    if (!threadId) return
    this.live.get(threadId)?.keepOpen()
    const since = Date.now()
    // A due check goes through `status`, as the turn's own would, so the two never start a check each.
    const reading = (this.checkDue() ? this.status() : this.readSignIn(this.environment())).catch(() => undefined)
    const entry = { since, reading }
    this.warmReadings.set(threadId, entry)
    // A turn that never reaches its provider (refused, stopped) leaves its reading behind.
    setTimeout(() => {
      if (this.warmReadings.get(threadId) === entry) this.warmReadings.delete(threadId)
    }, TURN_SIGN_IN_FRESH_MS).unref?.()
  }
  /**
   * The sign-in a turn starts on. Every turn waits for a reading of its own, started after it was asked for (`since`,
   * or its setup's `warm`) and under `TURN_SIGN_IN_FRESH_MS` old, never one taken for an earlier turn. A turn on the
   * instance's own account (a thread's, or a bot's on the owner's entry) takes the one its setup started, or the check
   * its start ran (`status`), when nothing that names the account changed since: no other reading since, and the same
   * account subject read now under the turn's own environment (`claudeAccountSubject`). Any other turn (a bot's on an
   * entry of its own) reads again.
   */
  /** `seen.unanswered`: a check this turn depends on gave no answer, set before its retry starts (a Stop can end that). */
  private async turnSignIn(threadId: string, since: number, env: NodeJS.ProcessEnv, signal: AbortSignal, owner: boolean, seen: { unanswered: boolean } = { unanswered: false }) {
    const warmed = this.warmReadings.get(threadId)
    this.warmReadings.delete(threadId)
    /** A check that gave no answer is tried once more for the turn: one already taken since it began counts as its first. */
    let retried = false
    if (owner) {
      if (warmed) {
        // A Stop ends the wait; the shared reading goes on for whoever else waits on it.
        signal.throwIfAborted()
        await new Promise<void>((settle, reject) => {
          const stop = (): void => reject(signal.reason)
          signal.addEventListener('abort', stop, { once: true })
          void warmed.reading.then(() => settle(), reject).finally(() => signal.removeEventListener('abort', stop))
        })
      }
      const reading = this.cliProbe
      if (
        reading?.result.kind === 'signed_in' && reading.subject !== undefined && reading.startedAt >= Math.min(since, warmed?.since ?? since) &&
        Date.now() - reading.at < TURN_SIGN_IN_FRESH_MS && !this.stopped && !this.signedOut() && this.signInRead === this.signInObserved &&
        this.signInAccount === signInIdentity(reading.result) && this.accountSubject(env) === reading.subject &&
        reading.launch === this.authLaunchKey()
      ) return { result: reading.result, identity: this.signInAccount, epoch: this.signInEpoch }
      retried = reading !== undefined && unanswered(reading.result) && reading.startedAt >= Math.min(since, warmed?.since ?? since)
      if (retried) seen.unanswered = true
    }
    const signIn = await this.readSignIn(env, signal, owner)
    if (retried || !unanswered(signIn.result)) return signIn
    seen.unanswered = true
    return this.readSignIn(env, signal, owner)
  }
  private probedSubject(env: NodeJS.ProcessEnv, result: Extract<AuthProbe, { kind: 'signed_in' }>): string | undefined {
    return this.dependencies.probe ? this.accountSubject(env) : result.account?.subject
  }

  private turnCredentialKey(cwd: string, settings?: SdkSettings): string | undefined {
    const extraArgs = claudeExtraArgs(storedCliArgs(this.launchSettings()))
    if ('settings' in extraArgs || 'setting-sources' in extraArgs) return undefined
    return claudeTurnCredentialKey(cwd, this.dependencies.settingSources, settings)
  }

  /** A live check is due: the last terminal sign-in result is missing or stale. */
  private checkDue(): boolean {
    if (this.stopped || this.settingsError || this.signedOut()) return false
    const at = this.cliProbe?.at
    if (at === undefined) return true
    return Date.now() - at >= (this.cliProbe?.result.kind === 'error' ? CLAUDE_AUTH_STATUS_RETRY_MS : CLAUDE_AUTH_STATUS_TTL_MS)
  }
  private async refreshStatus(): Promise<void> {
    if (!this.binary() || this.stopped) return
    const { result } = await this.readSignIn(this.environment())
    if (this.stopped) return
    if (result.kind === 'signed_in' && !this.listedByClaude() && !this.modelDiscoveryStarted) {
      this.modelDiscoveryStarted = true
      void this.refreshModels(this.dir).catch(
        () => {
          /* the CLI aliases stay available */
        }
      )
    }
  }
  /**
   * Runs a live `claude auth status` when the cached result is missing, older than five minutes,
   * or `force` (Recheck) is set.
   */
  async status(options: { force?: boolean } = {}): Promise<ClaudeSubscriptionStatus> {
    if (options.force) {
      await this.probing
      if (this.settingsError) this.loadSettings()
    }
    // Persist the migration to the terminal sign-in.
    if (!this.policyStored && !this.stopped) this.save()
    if (this.checkDue() || (options.force && !this.stopped && !this.settingsError && !this.signedOut())) {
      this.probing ??= this.refreshStatus()
        .catch(() => {
          /* reported as not checked yet */
        })
        .finally(() => {
          this.probing = undefined
        })
      await this.probing
    }
    return this.snapshot()
  }
  private snapshot(): ClaudeSubscriptionStatus {
    if (this.settingsError) return { state: 'error', message: this.settingsError }
    if (!this.binary())
      return {
        state: 'missing_binary',
        message: 'Claude Code CLI not found. Install the official Claude Code CLI, then recheck.'
      }
    if (this.signedOut())
      return {
        state: 'disconnected',
        message: 'Disconnected in Mousse. The Claude sign-in in your terminal is unchanged.'
      }
    const probe = this.cliProbe
    if (!probe) return { state: 'error', message: 'Mousse has not checked the Claude sign-in yet.' }
    const checkedAt = new Date(probe.at).toISOString()
    if (probe.result.kind === 'signed_in') return { state: 'connected', checkedAt }
    // No timer checks again: a new message runs its own check, and Check again runs one now.
    if (probe.result.kind === 'error' && this.heldReading())
      return { state: 'error', message: `${probe.result.message} Chats already running on the same account keep going. A new message checks the sign-in again before it is sent; Check again checks now.`, checkedAt }
    if (unanswered(probe.result)) return { state: 'error', message: `${probe.result.message} A new message checks the sign-in again before it is sent; Check again checks now.`, checkedAt }
    return { state: probe.result.kind, message: probe.result.message, checkedAt }
  }
  /**
   * Connects Claude Code. The sign-in is managed in the terminal; Mousse never runs
   * `claude auth login` itself, it waits for the user to sign in there.
   */
  async login(session: LoginSession, cwd: string): Promise<ProviderLoginResult> {
    // After every wait: a cancelled sign-in must not prompt again.
    const checkpoint = () => session.abort.signal.throwIfAborted()
    const signedIn = async () => {
      const result = await this.authenticated(session.abort.signal)
      checkpoint()
      return result
    }
    this.loginSessions.add(session)
    try {
      if (this.stopped) throw new Error('Claude provider is stopped')
      if (this.settingsError) throw new Error(this.settingsError)
      const interaction = session.createAuthCallbacks()
      // Which program runs here is set where the terminal permission is checked (the entry's path), never from a sign-in
      // started on another computer.
      if (!this.binary() && session.remote) throw new Error('Claude Code not found on that computer. Install it there, or set its path in this entry’s settings.')
      if (!this.binary()) {
        checkpoint()
        const binary = await interaction.prompt({
          type: 'text',
          message: 'Install the official Claude Code CLI, then enter its absolute executable path',
          placeholder: '/home/me/.local/bin/claude'
        })
        if (!isAbsolute(binary)) throw new Error('Claude Code binary path must be absolute')
        // Saved to the instance config through the gateway, like any other launch setting.
        if (!this.dependencies.saveLaunch) throw new Error('Claude Code executable is unavailable')
        await this.dependencies.saveLaunch({ binaryPath: binary })
        if (!this.binary()) throw new Error('Claude Code executable is unavailable')
      }
      checkpoint()
      while (!(await signedIn())) {
        // Same synchronous segment as the prompt: nothing can cancel in between.
        checkpoint()
        const answer = await interaction.prompt({
          type: 'select',
          message:
            `Claude Code isn't signed in. Run \`${this.signInCommand()}\` in a terminal${session.remote ? ' on that computer' : ''}, then check again. Mousse uses the same sign-in as your terminal.`,
          options: [
            { id: 'check', label: 'Check sign-in' },
            { id: 'cancel', label: 'Cancel' }
          ]
        })
        checkpoint()
        if (answer !== 'check') throw new Error('Claude sign-in cancelled')
      }
      checkpoint()
      try {
        await this.refreshModels(cwd, session.abort.signal)
      } catch {
        session.abort.signal.throwIfAborted()
        if (this.stopped) throw new Error('Claude provider is stopped')
        if (!this.listedByClaude()) this.settings.models = FALLBACK_MODELS
        this.save()
        interaction.notify({
          type: 'progress',
          message:
            'Signed in. Model discovery is unavailable; Claude Code model aliases are available.'
        })
      }
      session.abort.signal.throwIfAborted()
      if (this.stopped) throw new Error('Claude provider is stopped')
      return { success: true, sessionId: session.sessionId }
    } catch (error) {
      return {
        success: false,
        sessionId: session.sessionId,
        error: error instanceof Error ? error.message : String(error)
      }
    } finally {
      this.loginSessions.delete(session)
    }
  }
  /**
   * `startup`: the user's servers Claude Code reads at its start through a channel (`claudeStartupMcpOptions`, #358);
   * `piped` says whether they went that way, which is not possible everywhere; when they did not, the process gets the
   * variables that bound how long they can hold its first prompt (`claudeInputMcpEnv`). `stderr` reads what the process
   * writes to its error stream, whoever spawns it.
   */
  private async createQuery(
    prompt: string | AsyncIterable<SDKUserMessage>,
    options: Options,
    startup?: { servers: ClaudeMcpServers; piped?: boolean; stderr?: ClaudeStderrTail },
    beforeStart?: () => void
  ): Promise<Query> {
    if (this.stopped) throw new Error('Claude provider is stopped')
    // The SDK wraps the process without its pid; it reports the pid when it starts it, so Stop can end the process
    // tree (`reapClosed`). When it was reported anchors the process's creation time, so a later kill never reaches
    // another program given the pid since. The callback is the SDK's own, not in its published types. Mousse's own
    // spawn (the startup channel) reports it the same way.
    let spawned: { pid: number; spawnedAt: number; windowsTree?: WindowsProviderTree } | undefined
    let created: Query | undefined
    const reported = (options as { onProcessSpawned?: (pid: number) => void }).onProcessSpawned
    const onSpawned = (pid: number, windowsTree?: WindowsProviderTree) => {
      if (spawned?.pid === pid) return
      spawned = { pid, spawnedAt: Date.now(), windowsTree }
      // Counted for the memory monitor until the SDK's process exits.
      trackChildProcess(pid, 'claude')
      queueMicrotask(() => { if (created) untrackClaudeOnExit(created, pid) })
      reported?.(pid)
    }
    let given = options
    if (startup && Object.keys(startup.servers).length > 0) {
      const piped = await claudeStartupMcpOptions(options, startup.servers, onSpawned, {
        ...(this.dependencies.startupChannel ? { channel: this.dependencies.startupChannel } : {}),
        // In Mousse's own data, out of the reach of a bot's commands (they can read the shared temporary folder).
        fifoRoot: join(this.dir, CLAUDE_MCP_START_FOLDER),
        ...(startup.stderr ? { onStderr: startup.stderr } : {})
      })
      if (piped) {
        given = piped
        startup.piped = true
      } else given = { ...options, env: claudeInputMcpEnv(options.env ?? {}) }
    }
    // The SDK reads the error stream of a process it spawns itself and hands it on; Mousse's own spawn reads it above.
    const tail = startup?.stderr
    if (tail && !given.spawnClaudeCodeProcess) {
      const own = given.stderr
      given = { ...given, stderr: (data: string) => { tail.push(data); own?.(data) } }
    }
    if (this.dependencies.query) {
      beforeStart?.()
      created = await this.dependencies.query({ prompt, options: given })
      if (startup?.piped) noteClaudeQuerySpawn(created, () => spawned)
      return created
    }
    const sdk = await import('@anthropic-ai/claude-agent-sdk')
    options.abortController?.signal.throwIfAborted()
    if (this.stopped) throw new Error('Claude provider is stopped')
    if (process.platform === 'win32' && !given.spawnClaudeCodeProcess) {
      const stderr = given.stderr
      given = {
        ...given,
        spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
          if (this.stopped) throw new Error('Claude provider is stopped')
          const child = spawnProviderProcess(command, args, { cwd, env, signal })
          const tree = windowsProviderTree(child)!
          this.trackWindowsTree(tree)
          child.stderr.on('data', (chunk: Buffer) => stderr?.(chunk.toString()))
          child.stderr.once('close', () => tail?.end())
          if (child.pid !== undefined) onSpawned(child.pid, tree)
          return child
        }
      }
    }
    beforeStart?.()
    // The SDK also passes how long the spawn took, which is not a `windowsTree`.
    created = sdk.query({ prompt, options: { ...given, onProcessSpawned: (pid: number) => onSpawned(pid) } as Options })
    noteClaudeQuerySpawn(created, () => spawned)
    return created
  }
  /**
   * Starts Claude Code for a turn with its MCP servers (#358): the user's servers through the channel it reads at its
   * start (`mcp.startup`), then Mousse's own over its input (`mcp.registered`), waited for, so the turn never starts
   * without Mousse's tools and never waits for a slow server of the user's. Where no channel can be used the user's
   * servers are registered after Mousse's, without waiting (`registerUserServersLater`). The prompt is held until then:
   * Claude Code reads nothing before it has them. A start that fails or is stopped closes the process and ends everything
   * it started (`reapClosed`), stdio servers it was connecting included, and its error says what Claude Code wrote, redacted.
   * The user's servers are left out, and the thread told once, when this computer's Claude Code policy forbids added
   * servers (`claudeMcpPolicyForbidsAdded`), or when Claude Code refuses to start with them for that reason: the turn then
   * starts again with Mousse's own only. Returns the query and the set registered on it, which a renewal sends again.
   */
  private async launch(prompt: AsyncIterable<SDKUserMessage>, options: Options, mcp: TurnMcp, context: LaunchContext): Promise<{ query: Query; servers: ClaudeMcpServers }> {
    // A literal `${` in a server's value is sent through this variable, which Claude Code must not have (#358).
    const given = options.env ? { ...options, env: withoutLiteralDollar(options.env) } : options
    const users = (turn: TurnMcp) => [...Object.keys(turn.startup), ...Object.keys(turn.registered).filter((name) => name !== MOUSSE_MCP_SERVER_NAME && name !== MOUSSE_RELAY_SERVER_NAME)]
    let turn = mcp
    if (users(turn).length > 0 && (this.mcpPolicyRefused || (this.dependencies.mcpPolicy ?? claudeMcpPolicyForbidsAdded)(claudeHomeOf((given.env ?? {}) as NodeJS.ProcessEnv)))) {
      context.policy(users(turn))
      turn = mousseOnly(turn)
    }
    try {
      return await this.launchOnce(prompt, given, turn, context)
    } catch (error) {
      if (!(error instanceof AppError && error.code === CLAUDE_MCP_POLICY_CODE) || users(turn).length === 0) throw error
      // Claude Code's policy refused the user's servers at its start: never around it, by another way. Remembered for
      // this service's later starts, which leave them out without trying.
      this.mcpPolicyRefused = true
      console.warn('[claude-subscription] Claude Code\'s policy refused the user\'s MCP servers at its start; the turn starts with Mousse\'s own only', { threadId: context.threadId })
      context.policy(users(turn))
      return await this.launchOnce(prompt, given, mousseOnly(turn), context)
    }
  }
  private async launchOnce(prompt: AsyncIterable<SDKUserMessage>, options: Options, mcp: TurnMcp, context: LaunchContext): Promise<{ query: Query; servers: ClaudeMcpServers }> {
    let registered!: () => void
    let refused!: (error: unknown) => void
    const ready = new Promise<void>((resolve, reject) => {
      registered = resolve
      refused = reject
    })
    ready.catch(() => undefined)
    const known = [...claudeMcpStrings(mcp.registered), ...claudeMcpStrings(mcp.startup), ...credentialValues(options.env)]
    const stderr = new ClaudeStderrTail(() => known)
    const startup = { servers: mcp.startup, piped: false, stderr }
    // Held until the servers are registered: a start that fails leaves `prompt` unread, for the start that follows.
    const query = await this.createQuery(promptAfter(ready, prompt), options, startup, context.beforeStart)
    // Where a new process's start goes (`turnBoundary`): its launch, then its start until it has Mousse's tools.
    turnBoundaryMark(context.threadId, 'processStart')
    try {
      let servers = claudeLiteralServers(mcp.registered, 'input')
      if (Object.keys(servers).length > 0) {
        const { failed } = await registerClaudeMcpServers(query, servers, { timeoutMs: context.timeoutMs, ...(context.signal ? { signal: context.signal } : {}), threadId: context.threadId, explain: () => stderr.said(startup.piped ? 1_000 : 250) })
        if (failed.length > 0) context.leftOut(failed)
        turnBoundaryMark(context.threadId, 'tools')
      }
      if (Object.keys(mcp.startup).length > 0 && !startup.piped) servers = registerUserServersLater(query, servers, mcp.startup, context.threadId, context.leftOut)
      if (this.stopped) throw new Error('Claude provider is stopped')
      registered()
      return { query, servers }
    } catch (error) {
      refused(error)
      this.closeUnstarted(query, context.threadId)
      throw error
    }
  }
  /**
   * A one-shot query that answered: what it still writes is read (and dropped) until it exits on its own, or it is closed
   * after `ONE_SHOT_EXIT_WAIT_MS`. Never rejects. The thread's next start waits for it (`oneShotExits`).
   */
  private awaitOneShotExit(threadId: string, query: Query, output: AsyncIterator<SDKMessage>): Promise<void> {
    const exited = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const expired = new Promise<'expired'>((resolve) => { timer = setTimeout(() => resolve('expired'), ONE_SHOT_EXIT_WAIT_MS) })
      try {
        for (;;) {
          const next = await Promise.race([output.next().catch((): IteratorResult<SDKMessage> => ({ done: true, value: undefined })), expired])
          if (next === 'expired' || next.done) break
        }
      } finally {
        clearTimeout(timer)
        const target = claudeQueryProcess(query)
        query.close()
        void this.reapClosed(threadId, target)
      }
    })().catch(() => undefined)
    const entry = { query, exited }
    this.oneShotExits.set(threadId, entry)
    void exited.then(() => { if (this.oneShotExits.get(threadId) === entry) this.oneShotExits.delete(threadId) })
    return exited
  }
  /** Closes a query that never started its turn, and ends its process tree as the other closes do (`reapClosed`). */
  private closeUnstarted(query: Query, threadId: string): void {
    const target = claudeQueryProcess(query)
    query.close()
    void this.reapClosed(threadId, target)
  }
  /**
   * Gives a kept live process the turn's Mousse credential when it holds another one (a new credential epoch for the
   * same tools: a failed turn's bump), over its input and with the servers registered on it, so its background work
   * keeps running (#358). Claude Code reconnects a server whose header changed and lists its tools again. A change of
   * the tools themselves never comes here: it is part of the process's key (`HARD_PARTS`). False when Claude Code did
   * not take it: the process's Mousse server is unknown then, and the next turn registers it again.
   */
  private async renewMousseServer(live: LiveSession<TurnContext>, mousse: McpAttachment | null, input: { timeoutMs: number; signal?: AbortSignal }): Promise<boolean> {
    const registered = live.meta.mcp as RegisteredMcp | undefined
    if (!mousse || !registered?.mousse || registered.mousse.token === mousse.token) return true
    // The address and the relay stay as the process started with them; only the bearer is new.
    const renewed = { ...registered.mousse, token: mousse.token }
    const servers = { ...registered.servers, ...claudeMcpServers(renewed) }
    const options = { timeoutMs: input.timeoutMs, ...(input.signal ? { signal: input.signal } : {}), threadId: live.threadId }
    const hold = live.reserve()
    try {
      // After a renewal it did not take, Claude Code would keep the same config as it is (failed): it goes off first.
      if (registered.mousse.token === undefined) await dropMousseServers(live, registered.servers, options)
      await registerClaudeMcpServers(live, servers, options)
    } catch (error) {
      live.meta.mcp = { ...registered, mousse: { ...registered.mousse, token: undefined } }
      if (input.signal?.aborted) throw error
      return false
    } finally {
      hold()
    }
    live.meta.mcp = { servers, mousse: renewed } satisfies RegisteredMcp
    return true
  }
  /**
   * How Mousse starts Claude Code. It runs as the user set it up: `settingSources` is left out, so
   * the user, project and local settings load as in a terminal (their `env`, MCP servers, hooks,
   * plugins, permission rules, CLAUDE.md and so on). Mousse adds its own MCP servers and
   * instructions per turn on top, and sets the permission mode for each turn.
   */
  private options(
    cwd: string,
    controller: AbortController,
    env: NodeJS.ProcessEnv = this.environment(),
    append: string[] = [],
    settings?: SdkSettings
  ): Options {
    const launch = this.launchTarget()
    // The append flags travel in `systemPrompt.append` (see claudeLaunchAppendSystemPrompt).
    const extraArgs = claudeExtraArgs(storedCliArgs(this.launchSettings()))
    for (const name of [...APPEND_SYSTEM_PROMPT_ARGS, ...(this.dependencies.droppedArgs ?? [])]) delete extraArgs[name]
    // Only Mousse can select a native session, after it verifies the credential that opened it.
    for (const name of ['resume', 'continue', 'from-pr', 'resume-session-at', 'fork-session', 'session-id']) delete extraArgs[name]
    const appendText = append.filter(Boolean).join('\n\n')
    return {
      cwd,
      pathToClaudeCodeExecutable: launch?.path,
      // A JavaScript entry script (npm's Claude Code before native builds) runs under the node the
      // shim names. The SDK passes `executable` to spawn as the command, so a full path works.
      ...(launch && launch.command !== launch.path ? { executable: launch.command as Options['executable'] } : {}),
      env,
      abortController: controller,
      permissionMode: 'default',
      permissionPrompts: 'host',
      // Claude Code's own system prompt, as in a terminal; Mousse only appends to it.
      systemPrompt: { type: 'preset', preset: 'claude_code', ...(appendText ? { append: appendText } : {}) },
      // Never any here: the SDK writes these on Claude Code's command line, where any local process reads their
      // credentials. A turn's servers reach it through a channel it reads at its start or over its input (`launch`, #358).
      mcpServers: {},
      ...(this.dependencies.settingSources ? { settingSources: [...this.dependencies.settingSources] } : {}),
      ...(settings ? { settings } : {}),
      ...(Object.keys(extraArgs).length ? { extraArgs } : {}),
      includePartialMessages: true
    }
  }
  /** The options of a query that runs no turn (model discovery, usage). */
  private housekeepingOptions(cwd: string, controller: AbortController): Options {
    return this.options(cwd, controller)
  }
  async refreshModels(cwd: string, signal?: AbortSignal): Promise<void> {
    // A refresh before the first sign-in check (or after it went stale) checks first.
    if (this.checkDue()) await this.status()
    if (!this.configured()) return
    const controller = new AbortController()
    this.controllers.add(controller)
    const cancel = () => controller.abort()
    signal?.addEventListener('abort', cancel, { once: true })
    const timeout = new Error('Claude Code model discovery timed out')
    const timer = setTimeout(() => controller.abort(timeout), 15_000)
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
    })
    // Cancellation can occur before there is an SDK request to race.
    void aborted.catch(() => {})
    let query: Query | undefined
    // Once the live list is saved, the older-model check may take the idle query over.
    let handedOver = false
    try {
      signal?.throwIfAborted()
      // Streaming input stays empty: initialize/discover only, never submit a billable prompt.
      const idle = async function* (): AsyncGenerator<SDKUserMessage> {
        if (controller.signal.aborted) return
        await new Promise<void>((resolveIdle) =>
          controller.signal.addEventListener('abort', () => resolveIdle(), { once: true })
        )
      }
      const options = this.housekeepingOptions(cwd, controller)
      const pending = this.createQuery(idle(), {
        ...options,
        tools: [],
        canUseTool: async () => ({ behavior: 'deny', message: 'Model discovery cannot run tools' })
      }).then((created) => {
        if (controller.signal.aborted) created.close()
        return created
      })
      query = await Promise.race([pending, aborted])
      controller.signal.throwIfAborted()
      const [listed, gateway] = await Promise.race([
        Promise.all([
          query.supportedModels(),
          // The comparison is optional. An unreachable gateway or unsupported auth cannot veto the CLI listing.
          gatewayModelIds(options, cwd, AbortSignal.any([controller.signal, AbortSignal.timeout(3000)])).catch(() => undefined)
        ]),
        aborted
      ])
      controller.signal.throwIfAborted()
      // A model whose catalog route needs a newer Mousse is not offered, even when Claude Code lists it.
      const { read, gated } = this.catalogs()
      const models = claudeLiveModelsForThisMousse(listed, read, gated)
      // A listing whose every model is gated still replaces the saved one: it is empty, not unknown.
      if (listed.length) {
        const extras = models.length
          ? await Promise.race([claudeModelExtras(query, models, controller.signal), aborted]).catch((error) => {
              // Discovering optional reasoning settings can time out after the live list arrived.
              if (error !== timeout) throw error
              return {}
            })
          : {}
        signal?.throwIfAborted()
        if (controller.signal.reason !== timeout) controller.signal.throwIfAborted()
        this.settings.modelRoutes = Object.fromEntries(models.flatMap((model) => (model.resolvedModel ? [[model.value, bareModelId(model.resolvedModel)]] : [])))
        const routes = this.settings.modelRoutes
        this.settings.models = claudeModelOptions(models, extras).map((model) => {
          const resolved = routes[model.id]
          if (!gateway || gateway.has(bareModelId(model.id)) || (resolved && gateway.has(resolved))) return model
          return { ...model, label: model.label + ' (not listed by gateway)' }
        })
        this.settings.modelsRefreshedAt = new Date().toISOString()
        this.save()
        try {
          if (!controller.signal.aborted) handedOver = this.startOlderCheck(query, controller, listed)
        } catch {
          // The live list is saved; the older models wait for the next refresh.
        }
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      if (!handedOver) {
        controller.abort()
        query?.close()
        this.controllers.delete(controller)
      }
    }
  }
  /** The newest older-model check in progress, if any (tests wait for it). */
  olderCheck: Promise<void> | undefined
  /** The running check's key and the controller that ends it (and closes its query). */
  private olderRun: { key: string; controller: AbortController } | undefined
  /**
   * Starts the older-model check on the idle discovery query once the live list is saved: it owns
   * the query from then on, with its own budget, and `refreshModels` returns without waiting for it.
   * A changed key (Claude Code updated, another account, other candidates) drops the old results at
   * once, and a check still running for the old key is stopped and replaced by this one. Nothing
   * starts when every candidate has a result, or when a check for the same key is running.
   * Returns whether it took the query.
   */
  private startOlderCheck(query: Query, controller: AbortController, live: ModelInfo[]): boolean {
    const candidates = claudeOlderCandidates(this.catalog(), claudeLiveModelIds(live))
    const key = claudeOlderCheckKey(cliFingerprint(this.launchTarget()), this.accountSubject(), candidates)
    if (this.settings.olderModels?.key !== key) {
      this.settings.olderModels = { key, results: {} }
      this.save()
    }
    const results = this.settings.olderModels.results
    const pending = candidates.filter((candidate) => !results[candidate.route.id])
    if (this.stopped || this.olderRun?.key === key) return false
    // A check for another key writes nothing any more: stop it (its own query closes as it ends).
    this.olderRun?.controller.abort()
    if (!pending.length) return false
    const run = { key, controller }
    this.olderRun = run
    const budget = setTimeout(() => controller.abort(), this.dependencies.olderCheckMs ?? 20_000)
    const check = claudeOlderModelCheck(query, pending, controller.signal, (routeId, outcome) => {
      // A later refresh may have changed the key; its results are not this check's to write.
      const state = this.settings.olderModels
      if (this.stopped || state?.key !== key) return
      state.results[routeId] = outcome
      this.save()
      // A model that runs changes the listing: open windows read it again now, not at the next refresh.
      if (outcome.outcome === 'runs') this.notifyChanged()
    })
      .catch(() => {
        /* the candidates left are unknown and checked on the next refresh */
      })
      .finally(() => {
        clearTimeout(budget)
        controller.abort()
        query.close()
        this.controllers.delete(controller)
        if (this.olderRun === run) this.olderRun = undefined
        if (this.olderCheck === check) this.olderCheck = undefined
      })
    this.olderCheck = check
    return true
  }
  /**
   * Who hears about changes this service makes on its own, after the call that started them returned
   * (older models found in the background). The driver points `changed` at its runtime's context.
   */
  readonly hooks: { changed?: () => void } = {}
  private notifyChanged(): void {
    if (this.stopped) return
    try {
      this.hooks.changed?.()
    } catch {
      /* a listener must not break provider work */
    }
  }
  /**
   * The account's plan limits from Claude Code itself; when it has none to give, the limits of the
   * local CLI-to-API proxy its base URL points at, if it is one (labelled with that source).
   */
  async getUsage(cwd: string, signal?: AbortSignal): Promise<ProviderUsage> {
    const usage = await this.accountUsage(cwd, signal)
    if (usage.status === 'available' || signal?.aborted) return usage
    const proxy = await this.localProxyUsage(signal).catch(() => undefined)
    if (!proxy) return usage
    const { message: _own, ...named } = usage
    return { ...named, ...proxy }
  }

  /** Only Claude Code's own base URL counts, and the key only from the user's Claude environment. */
  private async localProxyUsage(signal?: AbortSignal): Promise<ProxyUsage | undefined> {
    const options = this.proxyOptions(signal)
    return options ? (this.dependencies.proxyUsage ?? readLocalProxyClaudeUsage)(options) : undefined
  }

  /** Where Claude Code's base URL points and the key for it: Claude's environment first, else the one saved here for that origin. */
  private proxyOptions(signal?: AbortSignal): ProxyUsageOptions | undefined {
    const env = this.environment()
    const baseUrl = claudeEffectiveVariable(env, 'ANTHROPIC_BASE_URL')
    if (!baseUrl) return undefined
    const fromEnv = PROXY_KEY_VARIABLES.map((name) => claudeEffectiveVariable(env, name)).find(Boolean)
    const origin = localProxyOrigin(baseUrl)
    const saved = fromEnv || !origin ? undefined : this.usageProxyKeys().get(origin)
    const keySource = fromEnv ? 'environment' as const : saved ? 'saved' as const : undefined
    return { baseUrl, managementKey: fromEnv ?? saved, ...(keySource ? { keySource } : {}), ...(signal ? { signal } : {}) }
  }

  /**
   * The local proxy's Claude sign-ins before their usage is read, for a usage page that fills them in
   * one by one; undefined unless Claude Code runs through a proxy with several sign-ins.
   */
  async usageAccountsPreview(signal?: AbortSignal): Promise<ProviderUsage | undefined> {
    if (this.checkDue()) await this.status()
    if (!this.configured()) return undefined
    const options = this.proxyOptions(signal)
    const preview = options ? await (this.dependencies.proxyAccountsPreview ?? previewLocalProxyClaudeAccounts)(options) : undefined
    return preview ? { ...parseClaudeSubscriptionUsage(undefined), ...preview, message: undefined } : undefined
  }

  /** One proxy sign-in's usage, by its credential id (see `usageAccountsPreview`). */
  async usageAccount(accountId: string, signal?: AbortSignal): Promise<UsageAccount | undefined> {
    const options = this.proxyOptions(signal)
    return options ? (this.dependencies.proxyAccount ?? readLocalProxyClaudeAccount)(options, accountId) : undefined
  }

  private proxyKeyStore?: UsageProxyKeyStore
  private usageProxyKeys(): UsageProxyKeyStore {
    return (this.proxyKeyStore ??= this.dependencies.proxyKeys ?? new UsageProxyKeyStore(join(this.dir, 'usage-proxy-keys.json')))
  }

  /**
   * Saves the management key of the local proxy Claude Code's base URL points at, after one
   * management call shows the proxy accepts it. It is kept encrypted, for that origin only, and is
   * never returned.
   */
  async setUsageProxyKey(key: string, signal?: AbortSignal): Promise<UsageProxyKeyResult> {
    const baseUrl = claudeEffectiveVariable(this.environment(), 'ANTHROPIC_BASE_URL')
    const origin = localProxyOrigin(baseUrl)
    if (!origin) return { ok: false, reason: 'no_proxy' }
    const result = await (this.dependencies.checkProxyKey ?? checkProxyKey)({ baseUrl, key, ...(signal ? { signal } : {}) })
    if (result.ok) this.usageProxyKeys().set(origin, key.trim())
    return result
  }

  /** Forgets the key saved for the proxy Claude Code's base URL points at now. */
  clearUsageProxyKey(): void {
    const origin = localProxyOrigin(claudeEffectiveVariable(this.environment(), 'ANTHROPIC_BASE_URL'))
    if (origin) this.usageProxyKeys().clear(origin)
  }

  private async accountUsage(cwd: string, signal?: AbortSignal): Promise<ProviderUsage> {
    const unavailable = parseClaudeSubscriptionUsage(undefined)
    if (this.checkDue()) await this.status()
    if (!this.configured()) return unavailable
    const controller = new AbortController()
    this.controllers.add(controller)
    const cancel = () => controller.abort()
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    let query: Query | undefined
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, 15_000)
    const aborted = new Promise<never>((_, reject) => {
      const fail = () => reject(new Error(timedOut ? 'Usage check timed out' : 'Usage check canceled'))
      controller.signal.addEventListener('abort', fail, { once: true })
      if (controller.signal.aborted) fail()
    })
    // Pre-aborted callers may leave before reaching either race.
    void aborted.catch(() => {})
    try {
      controller.signal.throwIfAborted()
      const idle = async function* (): AsyncGenerator<SDKUserMessage> {
        if (controller.signal.aborted) return
        await new Promise<void>((resolveIdle) =>
          controller.signal.addEventListener('abort', () => resolveIdle(), { once: true })
        )
      }
      const pending = this.createQuery(idle(), {
        ...this.housekeepingOptions(cwd, controller),
        tools: [],
        canUseTool: async () => ({ behavior: 'deny', message: 'Usage checks cannot run tools' })
      }).then((created) => {
        // Initialization may ignore abort: dispose a late query after this request has settled.
        if (controller.signal.aborted) created.close()
        else query = created
        return created
      })
      query = await Promise.race([pending, aborted])
      controller.signal.throwIfAborted()
      const usageQuery = query as Query & {
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: (
          opts: { skipBehaviors: boolean }
        ) => Promise<unknown>
      }
      const readUsage = usageQuery.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET
      if (typeof readUsage !== 'function') return unavailable
      const response = await Promise.race([
        readUsage.call(query, { skipBehaviors: true }),
        aborted
      ])
      controller.signal.throwIfAborted()
      const parsed = parseClaudeSubscriptionUsage(response)
      // Who the limits belong to, as Claude Code reports its own sign-in; a reading never waits on it or fails for it.
      const account = parsed.status === 'available' ? await claudeUsageAccount(query, aborted) : undefined
      return account ? { ...parsed, signedInAs: account } : parsed
    } catch {
      return {
        ...unavailable,
        status: 'error',
        // SDK errors may contain URLs or account details; do not forward their raw text.
        message: timedOut
          ? 'Claude usage check timed out. Try refreshing.'
          : controller.signal.aborted
            ? 'Claude usage check was canceled.'
            : 'Unable to retrieve Claude account usage limits. Try refreshing.'
      }
    } finally {
      clearTimeout(timer)
      controller.abort()
      query?.close()
      this.controllers.delete(controller)
      signal?.removeEventListener('abort', cancel)
    }
  }
  private signInRequiredMessage(): string {
    if (this.settingsError) return 'Connect Claude Subscription in Settings → Providers first.'
    if (this.signedOut())
      return 'Claude Subscription is disconnected. Reconnect it in Settings → Providers.'
    return this.dependencies.signedOutMessage?.() ?? `Claude Code isn't signed in. Run \`${this.signInCommand()}\` in a terminal, then try again.`
  }
  /** Ends one-shots before the account is removed or the profile shuts down. */
  async stopOneShots(): Promise<void> {
    this.oneShotGeneration++
    this.dropOneShotSpare()
    for (const close of this.oneShotClosers) close()
    await Promise.all([...this.oneShotReaping])
  }

  private abortInFlight(): Promise<void> {
    const oneShotsStopped = this.stopOneShots()
    this.signInEpoch += 1
    this.signInObserved = this.signInRead + 1
    this.signInAccount = undefined
    this.verified = undefined
    for (const controller of this.controllers) controller.abort()
    for (const threadId of this.activeThreads) this.questions.dismissAllForThread(threadId)
    for (const session of this.loginSessions) session.abort.abort()
    for (const query of this.queries.values()) query.close()
    this.queries.clear()
    this.closeLive()
    return oneShotsStopped
  }
  /**
   * The thread's turn ended, finished or not, with its history at `headEntryId`. The saved session, when it holds the
   * turn, is resumed from there, and an undo back to there can cut it after this turn. A live process a failed or
   * stopped turn left open continues from there too, though only from there: nothing else says what it holds.
   */
  commitConversation(threadId: string, headEntryId: string | null): void {
    // The turn's end is recorded, so the background-task notifications it consumed are done.
    this.commitObligations(threadId)
    if (this.failedTurnKept(threadId)) this.live.get(threadId)!.meta.expectedHeadEntryId = headEntryId
    const saved = withTurnEnd(this.sessions.get(threadId), headEntryId)
    if (!saved) return
    const turns = saved.turns?.map((turn, index, all) => index === all.length - 1 ? { ...turn, headEntryId } : turn)
    this.sessions.set(threadId, { ...saved, ...(turns ? { turns } : {}), ...(this.ranHere.has(threadId) ? {} : { leftRunning: true }) })
  }
  /** Whether the thread's live process holds a turn that failed or was stopped after its message reached Claude, so the next request can continue it in place. */
  failedTurnKept(threadId: string): boolean {
    const live = this.live.get(threadId)
    return Boolean(live && !live.dead && live.meta.pushedFailed === true)
  }
  private commitObligations(threadId: string): void {
    const pending = this.liveCommits.get(threadId)
    this.liveCommits.delete(threadId)
    pending?.live.commit(pending.run)
  }
  /**
   * The host that runs the turns Claude starts on its own and reads a thread's background work; null
   * removes it. Without one, a turn Claude starts after a background task finished is read and
   * dropped, and its task is done.
   */
  setLiveHost(host: ClaudeLiveHost | null): void {
    this.liveHost = host
  }
  /** Whether Claude still has background agents or shells for the thread that owe it a notification. Synchronous, never throws. */
  hasBackgroundWork(threadId: string): boolean {
    const live = this.live.get(threadId)
    return Boolean(live && !live.dead && live.obligations.size > 0)
  }
  /**
   * Stop reaches Claude's process: the live query is closed, which ends its background agents and
   * shells, and the thread's obligations end with it. Works on a thread whose turn already ended.
   * A process that has not exited by itself shortly after is killed with everything it started
   * (`reapClosed`).
   */
  /** Whether the thread's Claude process is still open between turns (it closes itself after `LIVE_IDLE_CLOSE_MS`). */
  hasLiveProcess(threadId: string): boolean {
    const live = this.live.get(threadId)
    return Boolean(live && !live.dead)
  }

  /**
   * Whether a bot's turn runs on a warm process kept between its turns (`acquireLive` with `bot`), as threads do: a chat
   * turn (the engine marks it, `BotAuthority.warm`), where the process is the SDK's and the turn's signal ends it. A turn
   * may be offered commands: one that runs a command marks its process to close when it ends (`ClaudeBotGate`'s
   * `onCommand`, before the call is let through), and the close ends everything it started (`closeBotLive`), so nothing
   * a command started runs on into a later turn. Every work or run turn stays one process per turn.
   */
  private botKeepsWarm(turn: ClaudeBotTurn): boolean {
    return Boolean(this.liveConfig && turn.authority.warm)
  }
  /** Closes a live process and ends everything it started. */
  private closeLiveSession(threadId: string, live: LiveSession<TurnContext>, reason: 'closed' | 'idle' | 'idle-cap' = 'closed'): void {
    const target = live.process()
    live.close(reason)
    if (this.live.get(threadId) === live) this.live.delete(threadId)
    if (!live.reaping) void this.reapClosed(threadId, target)
  }
  /**
   * A bot's warm chat process on `threadId` is closed: its bot was paused or deleted, or its permissions or model changed.
   * One running a turn closes when that turn ends, which keeps the permissions it started with. True when there was one.
   */
  releaseBotProcess(threadId: string): boolean {
    const live = this.live.get(threadId)
    if (!live || live.dead || !live.meta.bot) return false
    if (this.activeThreads.has(threadId) || live.busy) live.meta.closeAfterTurn = true
    else this.closeLiveSession(threadId, live)
    return true
  }

  /** Stops one background task of the thread's process, leaving the process and its other work running. */
  async stopBackgroundTask(threadId: string, taskId: string): Promise<'stopped' | 'not_active'> {
    const live = this.live.get(threadId)
    if (!live || live.dead) return 'not_active'
    return (await live.stopTask(taskId)) ? 'stopped' : 'not_active'
  }

  async stopThreadHelpers(threadId: string, tasks: ReadonlyArray<{ callId: string; taskId?: string }>): Promise<void> {
    await this.live.get(threadId)?.stopHelpers(tasks)
  }

  stopThread(threadId: string): 'stopped' | 'not_active' {
    return this.stopLiveThread(threadId) ? 'stopped' : 'not_active'
  }

  async stopThreadAndWait(threadId: string): Promise<'stopped' | 'not_active'> {
    const stopped = this.stopLiveThread(threadId)
    if (!stopped) return 'not_active'
    if (!await stopped.reaping) throw new Error('Claude Code process exit could not be confirmed')
    return 'stopped'
  }

  private stopLiveThread(threadId: string): { reaping: Promise<boolean> | undefined } | undefined {
    this.liveCommits.delete(threadId)
    const live = this.live.get(threadId)
    if (!live || live.dead) return undefined
    this.questions.dismissAllForThread(threadId)
    // Taken before the close: what the process is, and its handle, for the kill after the grace.
    const target = live.process()
    live.close('closed')
    this.live.delete(threadId)
    return { reaping: live.reaping ?? this.reapClosed(threadId, target) }
  }
  /**
   * Issue #417: a closed Claude Code process normally exits at once, ending the commands it runs. The
   * one in the foreground was ended by the Stop's interrupt, unless the process was closed without one
   * (a cancel that must drop a steer it cannot cancel, which sends SIGTERM instead, `hooks.reap`); a
   * foreground command that outlives the process is then killed here with the rest. A process that
   * is still running after `CLAUDE_STOP_GRACE_MS`, or one that left commands running, is killed with
   * every process below it, so no command outlives the Stop or cancel; one that cannot be killed is
   * said in the thread, so it does not look stopped while it still runs.
   */
  private reapClosed(threadId: string, target: ClaudeProcess | undefined): Promise<boolean> | undefined {
    if (target === undefined) {
      this.unproven.add(threadId)
      return
    }
    const { pid, root } = target
    // The process is known by its handle and the time it was started, so a pid given to another program meanwhile is never killed.
    const reap = this.dependencies.reap ?? ((at: number, known?: SpawnedRoot) => reapProcessTree(at, { graceMs: CLAUDE_STOP_GRACE_MS, ...(known ? { root: known } : {}) }))
    // Tracked until it settles: `stop` waits for every one.
    const reaping: Promise<boolean> = reap(pid, root).then(
      (outcome) => {
        if (outcome === 'killed') console.warn('[claude-subscription] Claude Code did not exit after Stop; its processes were killed', { threadId, pid })
        if (outcome === 'survived') this.notifyHost(() => this.liveHost?.movedCommand?.(threadId, { kind: 'survived' }))
        if (outcome === 'survived')
          this.notifyHost(() => this.liveHost?.notice?.(threadId, `Stop could not end Claude Code's process for this chat (process ${pid}). It, or a command it started, may still be running.`))
        return outcome !== 'survived'
      },
      (error: unknown) => {
        console.warn('[claude-subscription] could not end a stopped Claude Code process', { threadId, pid, error: error instanceof Error ? error.message : String(error) })
        return false
      }
    ).then((gone) => {
      this.reaping.delete(reaping)
      if (!gone) this.unproven.add(threadId)
      return gone
    })
    this.reaping.set(reaping, threadId)
    return reaping
  }
  /** Process trees being ended (`reapClosed`), with their thread. */
  private readonly reaping = new Map<Promise<boolean>, string>()
  /** Threads with a Claude Code process whose end was not confirmed: closed without a reap, or it survived one. */
  private readonly unproven = new Set<string>()

  /** `ProviderAdapter.threadQuiet`: no turn or process of the thread, and every process it had is confirmed gone. */
  threadQuiet(threadId: string): boolean {
    return !this.activeThreads.has(threadId) && !this.queries.has(threadId) && !this.oneShotExits.has(threadId) && !this.live.has(threadId) &&
      !this.unproven.has(threadId) && ![...this.reaping.values()].includes(threadId)
  }
  private readonly windowsTrees = new Set<WindowsProviderTree>()

  private trackWindowsTree(tree: WindowsProviderTree): void {
    this.windowsTrees.add(tree)
    void tree.exited.then(() => this.windowsTrees.delete(tree), (error: unknown) => {
      this.windowsTrees.delete(tree)
      console.warn('[claude-subscription] Windows provider drain failed', String(error))
    })
  }

  /** Threads that hold a live Claude process (diagnostics and tests). */
  liveThreadIds(): string[] {
    return [...this.live].filter(([, live]) => !live.dead).map(([threadId]) => threadId)
  }
  private closeLive(reason: 'closed' | 'idle' | 'idle-cap' = 'closed'): void {
    for (const live of this.live.values()) this.closeLiveSession(live.threadId, live, reason)
    this.live.clear()
    this.liveCommits.clear()
  }
  /** Live processes that are idle with no background work: the only ones Mousse closes early. A busy or pinned one never is. */
  private idleLive(): LiveSession<TurnContext>[] {
    return [...this.live.values()].filter(
      (live) => !live.dead && !live.busy && live.pendingRuns === 0 && live.obligations.size === 0 && !this.activeThreads.has(live.threadId)
    )
  }
  /**
   * No cap on busy or pinned processes; only idle ones past a generous count (`maxIdleSessions`) close early, least
   * recently used first. Checked when a process is started and whenever one goes idle.
   */
  private trimIdleLive(): void {
    const cap = this.liveConfig?.maxIdleSessions
    if (cap === undefined || this.stopped) return
    let excess = this.idleLive().length - cap
    while (excess-- > 0 && this.evictIdleLive()) { /* the oldest is closed */ }
  }
  /** Closes an idle process with no background work (idle delegated children first, then least recently used); false when every one is needed. */
  private evictIdleLive(): boolean {
    let victim: LiveSession<TurnContext> | undefined
    for (const live of this.idleLive()) {
      const liveDelegated = live.meta.delegated === true
      const victimDelegated = victim?.meta.delegated === true
      if (!victim || (liveDelegated !== victimDelegated ? liveDelegated : live.lastUsed < victim.lastUsed)) victim = live
    }
    if (!victim) return false
    this.closeLiveSession(victim.threadId, victim, 'idle')
    return true
  }
  /**
   * The thread's live process when this turn can use it: it was started for the same instance, folder,
   * instructions, credential and read-only policy (a model or effort change is switched in place), and its conversation is the one this
   * turn continues. That is so when the saved history fingerprint matches (`resume` is its session),
   * or when the last turn on the process ended without saving one (a failure, a stop) and this
   * request's history is the boundary that turn left: the process holds exactly that, nothing was undone.
   */
  private reusableLive(threadId: string, hard: readonly unknown[], resume: string | undefined, headNow: string | null): LiveSession<TurnContext> | undefined {
    const live = this.live.get(threadId)
    if (!hard[ACCOUNT_PART] || !hard[TURN_CREDENTIALS_PART] || !live || live.dead || live.sessionId === undefined) return undefined
    if (JSON.stringify(hard) !== JSON.stringify(live.meta.hardParts)) return undefined
    return resume === live.sessionId || (headNow !== null && live.meta.expectedHeadEntryId === headNow) ? live : undefined
  }
  /**
   * The thread's live query for this turn: the open one when it is still the right one, a new one
   * otherwise, or undefined when the turn has to run as a one-shot query (live queries are off, or at
   * a cap set for tests). The open one switches to the turn's model and effort in place (issue #359), and takes a Mousse credential
   * renewed for the same tools in place (#358); one that cannot is replaced. A new one has its MCP servers before it is
   * returned (`launch`). A query that has background work is never replaced silently: a change that needs a new
   * process is refused, naming the change, because it would end that work.
   *
   * `bot`: a bot's warm chat process (`botKeepsWarm`). It closes after `BOT_LIVE_IDLE_CLOSE_MS` with no turn, and what
   * `create` leaves in `meta.cleanup` (its settings file) goes when it ends.
   */
  private async acquireLive(
    threadId: string,
    key: { hard: readonly unknown[]; soft: string; mode: PermissionMode; flags: LiveFlags; headNow: string | null; entrypoint?: string },
    resume: string | undefined,
    create: (live: LiveSession<TurnContext>) => Options,
    mcp: Omit<LaunchContext, 'threadId'> & { servers: () => TurnMcp; mousse: McpAttachment | null },
    retention?: { idleCloseMs?: number; bot?: true; delegated?: true }
  ): Promise<LiveSession<TurnContext> | undefined> {
    const timings = this.liveConfig
    if (!timings) return undefined
    let live = this.live.get(threadId)
    if (live?.dead) {
      this.live.delete(threadId)
      live = undefined
    }
    if (live) {
      const reusable = this.reusableLive(threadId, key.hard, resume, key.headNow)
      // Launch settings and integrations apply the next time the process starts; pending work keeps this one.
      const keep = reusable !== undefined && (live.meta.softKey === key.soft || live.obligations.size > 0)
      let switchFailed = false
      let renewFailed = false
      if (keep) {
        let switched = sameFlags(live.meta.flags as LiveFlags | undefined, key.flags)
        if (!switched) {
          // The idle release must not close the process while Claude Code switches it.
          const hold = live.reserve()
          try {
            switched = await this.switchLiveFlags(live, key.flags)
          } finally {
            hold()
          }
        }
        if (switched && (await this.renewMousseServer(live, mcp.mousse, mcp))) return live
        if (switched) {
          renewFailed = true
          console.warn('[claude-subscription] Claude Code could not take the new Mousse credential in place; the turn starts a new process', { threadId })
        } else {
          switchFailed = true
          console.warn('[claude-subscription] Claude Code could not switch the model or effort in place; the turn starts a new process', { threadId })
        }
      }
      // Read after the switch: background work may have ended meanwhile.
      const working = live.dead ? 0 : live.obligations.size
      if (working > 0) {
        const previous = (live.meta.hardParts as readonly unknown[] | undefined) ?? []
        const changed = HARD_PARTS.filter((_, index) => JSON.stringify(previous[index]) !== JSON.stringify(key.hard[index]))
        const cause = switchFailed
          ? 'Claude Code could not switch its model or effort in place, which needs a new Claude process'
          : renewFailed
            ? 'Claude Code could not take Mousse\'s new credential in place, which needs a new Claude process'
            : changed.length
              ? `The ${changed.join(' and ')} changed, which needs a new Claude process`
              : 'The conversation changed outside that process (an undo, an edit or a fork), so it cannot continue it'
        const tasks = working === 1 ? 'a background task' : `${working} background tasks`
        // Tasks Claude read whose reply was cut off (or could not be shown) are not running: the next message
        // clears them. They are told apart from the ones still running, which a change would end.
        const unshown = live.obligations.unshownCount()
        const unshownTasks = unshown === 1 ? 'a background task' : `${unshown} background tasks`
        const running = working - unshown
        const runningTasks = running === 1 ? 'a background task' : `${running} background tasks`
        const lost = live.obligations.lostCount()
        const others = working - lost
        const message = lost > 0
          ? `Claude is still holding ${lost === 1 ? 'a background task' : `${lost} background tasks`} for this thread whose ${lost === 1 ? 'result' : 'results'} may not arrive${others > 0 ? `, along with ${others === 1 ? 'another background task' : `${others} other background tasks`}` : ''}. ${cause} and would end that work. Press Stop to release ${working === 1 ? 'it' : 'them'} now, then send again.`
          : unshown > 0 && running === 0
            ? `Claude read the result of ${unshownTasks} for this thread, but ${unshown === 1 ? 'its reply was' : 'their replies were'} cut off or could not be shown. ${cause}. Send a message without the change to clear ${unshown === 1 ? 'it' : 'them'}, or press Stop, then send again.`
            : unshown > 0
              ? `Claude is still running ${runningTasks} for this thread, and read the result of ${unshown === 1 ? 'another background task' : `${unshown} other background tasks`}, whose ${unshown === 1 ? 'reply was' : 'replies were'} cut off or could not be shown. ${cause} and would end the running work (Stop ends it too). Wait for it to finish or press Stop, then send again.`
              : `Claude is still running ${tasks} for this thread. ${cause} and would end that work. Wait for it to finish or press Stop, then send again.`
        throw new AppError({
          code: 'claude_background_work_blocks_change',
          message,
          errorInfo: { category: 'unavailable', retryable: false }
        })
      }
      this.closeLiveSession(threadId, live)
    }
    if (this.live.size >= timings.maxSessions && !this.evictIdleLive()) return undefined
    this.trimIdleLive()
    const created = new LiveSession<TurnContext>(
      threadId,
      {
        backgroundWork: (active) => this.notifyHost(() => this.liveHost?.backgroundWork?.(threadId, active)),
        backgroundTasks: (tasks) => this.notifyHost(() => this.liveHost?.backgroundTasks?.(threadId, tasks)),
        continuationStarted: (run, info) => this.continuationStarted(created, run, info),
        notice: (text) => this.notifyHost(() => this.liveHost?.notice?.(threadId, text)),
        taskEnded: (info) => this.notifyHost(() => this.liveHost?.taskEnded?.(threadId, info)),
        movedCommand: (event) => this.notifyHost(() => this.liveHost?.movedCommand?.(threadId, event)),
        ended: (reason) => {
          if (this.live.get(threadId) === created) this.live.delete(threadId)
          if (reason === 'died') this.unproven.add(threadId)
          const cleanup = created.meta.cleanup as (() => void) | undefined
          created.meta.cleanup = undefined
          cleanup?.()
        },
        reap: (target) => this.reapClosed(threadId, target),
        // Claude's own turn (a background result) ended too: the count of idle processes is checked again.
        idle: () => queueMicrotask(() => this.trimIdleLive())
      },
      retention?.idleCloseMs !== undefined ? { ...timings, idleCloseMs: retention.idleCloseMs } : timings
    )
    created.meta = {
      hardParts: key.hard,
      softKey: key.soft,
      permissionMode: key.mode,
      flags: key.flags,
      entrypoint: key.entrypoint,
      ...(retention?.bot ? { bot: true } : {}),
      ...(retention?.delegated ? { delegated: true } : {})
    }
    this.live.set(threadId, created)
    try {
      // Before its output is read or a prompt pushed (#358): the SDK takes Claude Code's answer by itself.
      const { query, servers } = await this.launch(created.queue, create(created), mcp.servers(), {
        threadId,
        timeoutMs: mcp.timeoutMs,
        ...(mcp.signal ? { signal: mcp.signal } : {}),
        beforeStart: mcp.beforeStart,
        leftOut: mcp.leftOut,
        policy: mcp.policy
      })
      if (this.stopped || created.dead) {
        this.closeUnstarted(query, threadId)
        throw new Error('Claude provider is stopped')
      }
      created.attach(query)
      created.meta.mcp = { servers, mousse: mcp.mousse } satisfies RegisteredMcp
    } catch (error) {
      created.close('closed')
      if (this.live.get(threadId) === created) this.live.delete(threadId)
      throw error
    }
    return created
  }
  /**
   * Switches a live process to `flags` before a turn is pushed: false when Claude Code refused, did not answer in time,
   * or the process ended meanwhile; after a failure the process's flags count as unknown. The model is always named: a `null` one would reset it to Claude Code's default,
   * not the thread's. A `null` effort is the model's default; Ultracode runs at it with `ultracode` on, and leaving
   * Ultracode turns it off, since only a change of level does that by itself. Fast is turned on and off the same way.
   */
  /**
   * Switches a live process to the turn's permission mode. One that refuses, or names another mode as the one in effect,
   * runs in a mode nobody chose: it is closed, so the turn fails and the next one starts a process in the mode asked for.
   */
  private async switchLivePermissionMode(live: LiveSession<TurnContext>, mode: Parameters<Query['setPermissionMode']>[0]): Promise<void> {
    try {
      await live.setPermissionMode(mode)
    } catch (error) {
      this.closeLiveSession(live.threadId, live)
      throw error
    }
  }

  private async switchLiveFlags(live: LiveSession<TurnContext>, flags: LiveFlags): Promise<boolean> {
    const previous = live.meta.flags as LiveFlags | undefined
    const settings: Parameters<Query['applyFlagSettings']>[0] = {
      model: flags.model,
      effortLevel: flags.effort as EffortLevel | null,
      // Off is said when it was on, or when what the process runs is unknown (an earlier switch failed).
      ...(flags.ultracode ? { ultracode: true } : !previous || previous.ultracode ? { ultracode: false } : {}),
      ...(flags.fast ? { fastMode: true } : !previous || previous.fast ? { fastMode: false } : {})
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        live.applyFlagSettings(settings),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Claude Code did not answer in time')), this.dependencies.liveFlagsSwitchMs ?? LIVE_FLAGS_SWITCH_MS)
          timer.unref?.()
        })
      ])
    } catch (error) {
      // What the process runs is unknown now: a switch that timed out may still land. The next turn sends its own
      // switch, which Claude Code applies after this one, rather than trust the flags the process was last known on.
      live.meta.flags = undefined
      console.warn('[claude-subscription] switching the model or effort of a live process failed', {
        threadId: live.threadId,
        error: error instanceof Error ? error.message : String(error)
      })
      return false
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (live.dead) return false
    live.meta.flags = flags
    return true
  }
  private notifyHost(call: () => void): void {
    try {
      call()
    } catch (error) {
      console.warn('[claude-subscription] live host callback failed', error instanceof Error ? error.message : String(error))
    }
  }
  /**
   * Claude started a turn of its own: a background task finished. The host runs it as a run of the
   * thread; without a host it is stopped, and its tasks stay owed until the next committed turn on the
   * process clears them (Claude has read them by then) or Stop or the cap ends the process.
   */
  private continuationStarted(live: LiveSession<TurnContext>, run: LiveRun, info: ContinuationInfo): void {
    // A bot's warm process never runs a turn nobody gave it: it is stopped, and the process with it.
    if (live.meta.bot) {
      live.discardContinuation(run)
      this.closeLiveSession(live.threadId, live)
      return
    }
    const host = this.liveHost
    if (host?.continuationStarted) {
      try {
        host.continuationStarted(live.threadId, info)
        return
      } catch (error) {
        console.warn('[claude-subscription] live host callback failed', error instanceof Error ? error.message : String(error))
      }
    }
    // Nothing can run the turn, so nobody would see it: it is stopped (Claude would otherwise run it
    // unattended, in bypass mode). Its tasks are discharged by the next turn that commits.
    live.discardContinuation(run)
  }
  /** The turn Claude started on its own that is running now on the thread (see `LiveSession.inFlightContinuation`). */
  inFlightContinuation(threadId: string): { id: string; discarded: boolean } | undefined {
    const live = this.live.get(threadId)
    return live && !live.dead ? live.inFlightContinuation() : undefined
  }
  /** Whether Claude started a turn of its own on the thread that no run has taken yet. */
  hasContinuation(threadId: string, id?: string): boolean {
    const live = this.live.get(threadId)
    return Boolean(live && !live.dead && live.hasUnclaimedContinuation(id))
  }
  /** The host could not run the turn Claude started on its own: it is stopped and dropped. */
  discardContinuations(threadId: string, id?: string): void {
    const live = this.live.get(threadId)
    if (!live) return
    // Only the turn the failing run belongs to: another waiting turn is another run's to take.
    if (id !== undefined) {
      const run = live.claimContinuation(id)
      if (run) live.discardContinuation(run)
      return
    }
    for (let run = live.claimContinuation(); run; run = live.claimContinuation()) live.discardContinuation(run)
  }
  /**
   * Mousse's side of one turn's permission decisions; a live query reads the current turn's, not the first's.
   * `reportedMode` is the mode Claude Code last said it runs in (`claudeReportedMode`), undefined until it says one.
   */
  private permissionCallbacks(turnOf: () => TurnContext, reportedMode: () => string | undefined): Pick<Options, 'hooks' | 'canUseTool'> {
    /** Claude Code does not bypass permissions in a turn that asked for it: a setting Mousse did not see forbids it. */
    const refusedFullAccess = (turn: TurnContext) => turn.permissionMode === 'full' && (reportedMode() ?? 'bypassPermissions') !== 'bypassPermissions'
    /** The mode the turn really has: what a limit Mousse does see would have made it. */
    const modeOf = (turn: TurnContext): ThreadPermissionMode => (refusedFullAccess(turn) ? 'accept_edits' : turn.permissionMode)
    return {
      hooks: {
        PreToolUse: [
          {
            hooks: [
              async (event) => {
                const turn = turnOf()
                // A locked turn: the grant gate decides, and a call it passes still goes to canUseTool.
                if (turn.locked && event.hook_event_name === 'PreToolUse') {
                  const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } })
                  // Fails closed: Claude Code reads a hook that throws as no decision, and would go on.
                  try {
                    // No turn runs (between a warm process's turns): nothing is decided, and nothing runs.
                    if (turn.controller.signal.aborted) return deny('No turn of this bot is running, so this call does not run.')
                    const args = (event.tool_input ?? {}) as Record<string, unknown>
                    const decided = turn.locked.preToolUse(event.tool_name, args, event.tool_use_id)
                    if (!decided.ok) return deny(decided.reason)
                    await turn.editCounter.start(event.tool_use_id, event.tool_name, event.tool_input)
                    const stamped = turn.input.mcp && turn.input.mcpTurnToken && isMousseServerTool(event.tool_name)
                      ? { updatedInput: { ...args, [TURN_TOKEN_KEY]: turn.input.mcpTurnToken } }
                      : undefined
                    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', ...stamped } }
                  } catch {
                    return deny('This call could not be checked against the bot\'s permissions, so it does not run.')
                  }
                }
                // Hooks run in every permission mode, so the user's per-server tool limits hold
                // on unattended turns too.
                if (event.hook_event_name === 'PreToolUse' && claudeMcpToolBlocked(turn.integrations?.toolRules, event.tool_name))
                  return {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: 'deny',
                      permissionDecisionReason: 'This tool is turned off for this MCP server in Mousse.'
                    }
                  }
                // A delegated child's policy (no native subagents; read-only for a shared child).
                const childDenial = event.hook_event_name === 'PreToolUse' ? claudeChildToolDenial(turn.input.child, event.tool_name, (event.tool_input ?? {}) as Record<string, unknown>) : undefined
                if (childDenial)
                  return {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: 'deny',
                      permissionDecisionReason: childDenial
                    }
                  }
                if (event.hook_event_name === 'PreToolUse')
                  await turn.editCounter.start(event.tool_use_id, event.tool_name, event.tool_input)
                // Each Mousse call carries the token of the turn it is made in; the server refuses one made
                // for an earlier turn. Claude forwards the changed input to the server unchanged, and the
                // model never sees the key.
                const stamp = event.hook_event_name === 'PreToolUse' && turn.input.mcp && turn.input.mcpTurnToken &&
                  isMousseServerTool(event.tool_name)
                  ? { updatedInput: { ...(event.tool_input as Record<string, unknown>), [TURN_TOKEN_KEY]: turn.input.mcpTurnToken } }
                  : undefined
                // A read-only child's turns route every call through canUseTool so its read-only allowlist holds.
                // So does every command (and, under Ask, every edit) the thread's permission mode
                // does not allow without asking: the user's own allow rules must not skip Mousse's
                // check. Other tools (MCP tools, reads) follow Claude Code's own rules.
                const action = event.hook_event_name === 'PreToolUse' ? claudeActionOf(event.tool_name) : 'read'
                const modeAsks = claudeModeAsks(modeOf(turn), action)
                if (turn.restricted || modeAsks)
                  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', ...stamp } }
                return stamp ? { hookSpecificOutput: { hookEventName: 'PreToolUse', ...stamp } } : {}
              }
            ]
          }
        ],
        PostToolUse: [
          {
            hooks: [
              async (event) => {
                if (event.hook_event_name === 'PostToolUse') {
                  turnOf().locked?.committed(event.tool_use_id)
                  await turnOf().editCounter.success(event.tool_use_id, event.tool_response)
                  // A secret the thread may use is hidden in the result before the model sees it and before Claude
                  // Code saves it in its session file (a read of the secret's own file included).
                  const masked = claudeMaskedToolOutput(event.tool_response, turnOf().input.secretMasker?.())
                  const rewrite = masked === undefined ? {} : { updatedToolOutput: masked }
                  // A bot's command whose sandbox did not start: what to tell the owner, not a failure of the command.
                  const sandboxFailed = turnOf().locked?.commandEnded(event.tool_name, event.tool_response)
                  if (sandboxFailed) return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: sandboxFailed, ...rewrite } }
                  // A bot's file read is framed as data, like its thread and MCP results.
                  if (turnOf().locked && CLAUDE_FILE_TEXT_TOOLS.has(event.tool_name))
                    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: CLAUDE_BOT_FILE_DATA_NOTE, ...rewrite } }
                  if (masked !== undefined) return { hookSpecificOutput: { hookEventName: 'PostToolUse', ...rewrite } }
                }
                return {}
              }
            ]
          }
        ],
        PostToolUseFailure: [
          {
            hooks: [
              async (event) => {
                if (event.hook_event_name === 'PostToolUseFailure') {
                  turnOf().locked?.failed(event.tool_use_id)
                  turnOf().editCounter.failure(event.tool_use_id)
                  const sandboxFailed = turnOf().locked?.commandEnded(event.tool_name, event.error)
                  if (sandboxFailed) return { hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: sandboxFailed } }
                }
                return {}

              }
            ]
          }
        ]
      },
      canUseTool: async (toolName, args, context) => {
        const turn = turnOf()
        const { input, controller } = turn
        if (controller.signal.aborted || context.signal.aborted)
          return { behavior: 'deny', message: 'Turn cancelled' }
        // A locked turn: the second, default-deny check, which writes a granted built-in's ledger row.
        if (turn.locked) {
          try {
            const decided = turn.locked.canUse(toolName, args, context.toolUseID)
            return decided.ok ? { behavior: 'allow', updatedInput: args } : { behavior: 'deny', message: decided.reason }
          } catch {
            return { behavior: 'deny', message: 'This call could not be checked against the bot\'s permissions, so it does not run.' }
          }
        }
        const childDenial = claudeChildToolDenial(input.child, toolName, args)
        if (childDenial) return { behavior: 'deny', message: childDenial }
        // While a person is asked about the call it does not run: a steer waits for their answer instead, and never gives it.
        const asking = <T>(ask: () => Promise<T>): Promise<T> => {
          input.onToolAwaiting?.(context.toolUseID, true)
          return ask().finally(() => {
            this.live.get(input.threadId)?.callAllowed(context.toolUseID)
            input.onToolAwaiting?.(context.toolUseID, false)
          })
        }
        // Mousse's own tools are scoped by the run's credential (caller thread, read-only child);
        // the server refuses what the run may not do, so they need no extra prompt.
        if (input.mcp && toolName.startsWith(CLAUDE_MOUSSE_TOOL_PREFIX))
          return { behavior: 'allow', updatedInput: args }
        // Claude Code defers MCP tool schemas behind ToolSearch; without it the Mousse tools above
        // are unreachable unless the user approves a prompt every turn. Any query is safe, even
        // with the user's own MCP servers loaded: ToolSearch only loads tool definitions, and each
        // tool it reveals is still checked here (or by the user's rules) when it is called.
        if (input.mcp && toolName === 'ToolSearch')
          return { behavior: 'allow', updatedInput: args }
        // (A read-only child's own allowlist is `claudeChildToolDenial`, above.)
        try {
          if (toolName === 'AskUserQuestion') {
            if (input.approvals === 'never') return { behavior: 'deny', message: QUESTIONS_REFUSED_MESSAGE }
            const native = args.questions as
              | Array<{
                  question: string
                  options?: Array<{ label: string; description?: string }>
                  multiSelect?: boolean
                }>
              | undefined
            if (
              !Array.isArray(native) ||
              !native.length ||
              native.length > 4 ||
              native.some((item) => typeof item.question !== 'string')
            )
              return { behavior: 'deny', message: 'Invalid Claude question' }
            const answers = await asking(() => this.questions.requestAnswers(
              native.map((item, index) => ({
                id: String(index),
                prompt: item.question,
                allowMultiple: item.multiSelect,
                options: (item.options ?? []).map((option) => ({
                  id: option.label,
                  label: option.label,
                  description: option.description
                }))
              })),
              input.threadId
            ))
            if (controller.signal.aborted || context.signal.aborted)
              return { behavior: 'deny', message: 'Turn cancelled' }
            return {
              behavior: 'allow',
              updatedInput: {
                ...args,
                answers: Object.fromEntries(
                  native.map((item, index) => [
                    item.question,
                    Array.isArray(answers[String(index)])
                      ? (answers[String(index)] as string[]).join(', ')
                      : answers[String(index)]
                  ])
                )
              }
            }
          }
          if (turn.restricted) return { behavior: 'allow', updatedInput: args }
          // The run refuses what needs approval, and nobody would answer a card.
          if (input.approvals === 'never') return { behavior: 'deny', message: APPROVALS_REFUSED_MESSAGE }
          const action = claudeActionOf(toolName)
          const mode = modeOf(turn)
          // Reading never asks under Ask or Auto-accept edits: Claude Code reaches here only for what
          // it does not allow itself, and a read-only built-in changes nothing.
          if (action === 'read' && mode !== 'full') return { behavior: 'allow', updatedInput: args }
          // Full access asks nothing of its own accord: a call only Claude Code's own check stops there runs, whatever it
          // checks. It still asks when a rule, a hook or a setting of the user's or their organization's wants it to, or
          // may. `mode` is the one the turn really has, after every limit, so a turn held below Full access never gets
          // here as full.
          const asker = mode === 'full'
            ? fullAccessAsker(context, () => claudeAskSources(this.environment(), this.turnSettingsPlaces(input.cwd)))
            : undefined
          if (mode === 'full' && !asker) return { behavior: 'allow', updatedInput: args }
          if (asker === 'unknown') {
            const { decisionReasonType: type, decisionReasonCode: code } = context as ClaudeAskFacts
            console.warn('[claude-subscription] Claude Code asks under Full access for a reason Mousse does not know', { threadId: input.threadId, tool: toolName, type: String(type), code: String(code) })
          }
          // The full command text is kept up to the cap: the card wraps and scrolls.
          const what = action === 'command' ? `run a command (${toolName})` : action === 'edit' ? `edit files (${toolName})` : `use ${toolName}`
          const own = asker ? describeFullAccessAsker(asker) : refusedFullAccess(turn) ? FULL_ACCESS_REFUSED : ''
          // Claude Code says when an ask must not be remembered (a safety check, a path outside the allowed folders, a
          // rule that forces a person's answer): that holds in every mode, so there is no "always" and no rule for it.
          const unskippable = context.suppressAlwaysAllowRule === true || Boolean(context.blockedPath) || Boolean(context.decisionReason) || context.matchedAskRule !== undefined
          const reason = own
            || (unskippable
              ? `Claude Code asks for this itself and does not allow it to be remembered${context.decisionReason ? `: ${context.decisionReason.slice(0, 300)}` : '.'}`
              : '')
          const answer = await asking(() => this.questions.requestAnswers(
            [
              {
                id: 'permission',
                prompt: `${own ? `${own}\n` : ''}Allow Claude Code to ${what}?\n${JSON.stringify(args).slice(0, 4000)}`,
                options: [
                  { id: 'allow', label: 'Allow once' },
                  { id: 'reject', label: 'Reject' }
                ]
              }
            ],
            input.threadId,
            {
              approval: {
                action: action === 'read' ? 'tool' : action,
                permissionKey: claudePermissionKey(toolName),
                options: [
                  { id: 'allow', decision: 'allow', scope: 'once' },
                  { id: 'reject', decision: 'reject' }
                ],
                // The folder is the turn's own, as given: a path with dot segments names no exact place.
                tool: { name: toolName, input: args, ...(exactDirectory(undefined, input.cwd) ? { cwd: exactDirectory(undefined, input.cwd)! } : {}) },
                ...(reason ? { reason } : {})
              }
            }
          ))
          if (
            controller.signal.aborted ||
            context.signal.aborted ||
            answer.permission !== 'allow'
          ) {
            // The user's reason (a denial with a message, or a message that denied the request) goes to the agent.
            const why = typeof answer.feedback === 'string' ? answer.feedback.trim().slice(0, 1000) : ''
            return { behavior: 'deny', message: why ? `Permission rejected: ${why}` : 'Permission rejected' }
          }
          return { behavior: 'allow', updatedInput: args }
        } catch {
          return { behavior: 'deny', message: 'Permission dismissed' }
        }
      }
    }
  }
  /**
   * One turn. A turn that resumed the session cut (an undo, an edit) and that Claude Code refused
   * because the session's file or the cut entry is gone runs again once with the history in the
   * prompt; a fork's first turn that cannot open its branch fails, and the resend forks again. A turn whose
   * saved session is gone also runs again once, in a new one: Claude Code exited before it read the prompt.
   */
  async chat(input: ClaudeSubscriptionChatInput): Promise<string> {
    turnBoundaryMark(input.threadId, 'provider')
    try {
      return await this.chatTurn(input, true)
    } catch (error) {
      if (error instanceof ClaudeTurnCredentialsChanged) return this.chatTurn(input, false, true)
      if (error instanceof SessionMissing) {
        recordSessionReplaced({ provider: 'claude', threadId: input.threadId, reason: 'provider_session_missing', previousSessionId: error.sessionId, ...(error.detail ? { detail: error.detail } : {}) })
        console.warn('[claude-subscription] the saved session is gone; the turn starts a new one', { threadId: input.threadId })
        this.forgetConversation(input.threadId)
        return this.chatTurn(input, false)
      }
      if (!(error instanceof CutRefused)) throw error
      if (error.fork) {
        this.forgetConversation(input.threadId)
        throw new AppError({ code: 'binding_stale', message: 'Claude Code could not open this fork\'s session. Send the message again.', errorInfo: { category: 'unavailable', retryable: true } })
      }
      console.warn('[claude-subscription] could not resume the session cut; the history goes in the prompt', { threadId: input.threadId, error: error.message })
      return this.chatTurn(input, false)
    }
  }
  private async chatTurn(input: ClaudeSubscriptionChatInput, branching: boolean, fresh = false): Promise<string> {
    /** When this attempt began: a sign-in reading from before it is never this turn's (`turnSignIn`). */
    const since = Date.now()
    input.signal?.throwIfAborted()
    // The thread's last one-shot query answered but may still be writing its session: it is resumed once it has exited.
    const previousExit = this.oneShotExits.get(input.threadId)
    if (previousExit) {
      await previousExit.exited
      input.signal?.throwIfAborted()
    }
    if (this.checkDue()) {
      // Reserve the thread while the sign-in check runs so a second turn cannot slip in.
      if (this.activeThreads.has(input.threadId))
        throw new Error('A Claude turn is already running for this thread')
      this.activeThreads.add(input.threadId)
      try {
        await this.status()
      } finally {
        this.activeThreads.delete(input.threadId)
      }
      input.signal?.throwIfAborted()
    }
    // The folder's settings are read before anything starts; whether the instance may run is checked
    // after, so a sign-out while they are read stops the turn here.
    let turnSettings: SdkSettings | undefined
    // A locked turn loads no folder settings, so there is nothing to pin over them (and its scratch
    // folder, which the bot writes, must not be able to refuse its later turns).
    if (this.dependencies.turnSettings && !input.locked) {
      const policy = await this.dependencies.turnSettings(input.cwd)
      input.signal?.throwIfAborted()
      if (policy.refuse) throw new AppError({ code: 'claude_settings_conflict', message: policy.refuse, errorInfo: { category: 'unavailable', retryable: false } })
      turnSettings = policy.settings
    }
    // A last check that failed without reading a sign-out leaves the answer to the turn's own check (`turnSignIn`).
    if (!this.configured() && !this.recheckable()) throw new AppError({ code: 'claude_subscription_not_connected', message: this.signInRequiredMessage(), errorInfo: { category: 'unavailable', retryable: false } })
    // A proxy's seats decide the prompt cache lifetime: a listing older than half an hour is read again first.
    await this.refreshProxySeats(input.locked ? undefined : input.cwd, AbortSignal.timeout(PROXY_SEATS_TURN_WAIT_MS))
    input.signal?.throwIfAborted()
    if (this.activeThreads.has(input.threadId))
      throw new Error('A Claude turn is already running for this thread')
    const locked = input.locked
    if (locked && input.continuation)
      throw new AppError({
        code: 'policy_unenforceable',
        message: 'A bot turn never continues work Claude Code started itself.',
        errorInfo: { category: 'unavailable', retryable: false }
      })
    this.activeThreads.add(input.threadId)
    // A bot turn takes none of the user's MCP servers or skills.
    const integrations = locked ? undefined : input.integrations
    // No MCP credential is in Claude Code's environment, which every command it runs inherits: the servers, their
    // secrets resolved, go through a channel it reads at its start or over its input (`launch`, #358).
    // A bot turn's environment is built from nothing (`lockedEnv`), with the owner's sign-in added.
    // The compaction threshold is set over both: Claude Code's own session holds the tool calls and
    // results that fill its context, so only its auto-compact can keep it under the threshold.
    const compaction = this.promptCacheEnv(input.promptCacheHour, locked ? undefined : input.cwd, Boolean(locked))
    // Bot turns start with the platform allowlist. The owner's entry keeps only its sign-in,
    // including one stored in Claude settings, since the turn loads none of those settings.
    const ownerEnv = this.environment()
    const baseEnv = locked
      ? claudeSignInEnvironment(ownerEnv, {}, lockedEnv({ platform: process.platform, base: ownerEnv, driver: 'claude', credential: 'subscription', scratch: locked.authority.workspace?.scratch ?? locked.cwd }))
      : ownerEnv
    const entrypoint = this.entrypointEnv(baseEnv)
    // A bot turn always defers Mousse's tools behind Claude Code's tool search (the bot's tool catalogue, docs/plans/
    // bot-context.md §15): its tool list stays names only, whatever the size of the list or Claude Code's own default.
    const startEnv = this.finalEnv({ ...baseEnv, ...compaction, ...entrypoint, ...(locked ? {} : threadGitEnv(input.threadId, baseEnv)) })
    // A bot turn's commands never see the provider's credentials. Held in Claude Code's sandbox, its subprocess scrub
    // removes them; otherwise (the sandbox off, or no command runs) the scrub is off, since on Linux it needs
    // bubblewrap and socat and sandboxes every command itself, and Mousse's command file unsets them (`claudeCommandEnvFile`).
    // Held, Mousse's command file sets up the tools they run (`claudeHeldCommandEnvFile`), in a folder of Mousse's the
    // sandbox lets them read only that file of.
    const heldScratch = locked?.commands.kind === 'held' ? locked.authority.workspace?.scratch : undefined
    const commandEnv = !locked ? {} : locked.commands.kind === 'held'
      ? { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1', ...(heldScratch ? claudeHeldCommandEnvFile({ scratch: heldScratch, network: locked.commands.network, folder: join(this.dir, 'bot-commands', 'held') }) : {}) }
      : claudeCommandEnvFile(startEnv, join(this.dir, 'bot-commands'))
    const commandsEnv: NodeJS.ProcessEnv = { ...startEnv, ...(locked ? { ...commandEnv, ...CLAUDE_BOT_TOOL_SEARCH_ENV } : {}) }
    // Held on Linux: the bubblewrap and socat Mousse ships come first on the PATH, where Claude Code looks for them.
    const turnEnv = locked?.commands.kind === 'held' && process.platform === 'linux' ? withFoldersOnPath(commandsEnv, claudeHelperFolders(commandsEnv)) : commandsEnv
    // A bot turn's commands (Linux and macOS): Claude Code keeps its temporary files in a private folder, and
    // the shared one, which holds every session's command output, is closed to them (`claudeBotTemp`).
    const botTemp = locked ? claudeBotTemp(locked.authority, turnEnv, locked.cwd) : undefined
    // Held on Linux, Claude Code makes its sandbox's network sockets in `TMPDIR`: the scratch folder's path is longer than
    // a socket's may be (107 bytes), and the sandbox would never start.
    const sockets = locked?.commands.kind === 'held' && process.platform === 'linux' ? { TMPDIR: botTemp?.dir ?? '/tmp' } : {}
    const env: NodeJS.ProcessEnv = { ...turnEnv, ...sockets, ...(botTemp ? { CLAUDE_CODE_TMPDIR: botTemp.dir } : {}) }
    // A bot turn's gate knows Claude Code's own storage for it (its saved tool output), in the home
    // this turn runs with: reading that back never needs the bot's file access.
    // Its commands are refused outright when their sandbox can't close what it must (`claudeCommandsRefusal`).
    const commandsRefused = locked ? claudeCommandsRefusal(locked.authority) : undefined
    const lockedTurn = locked ? { ...locked, own: claudeOwnStorage(claudeHomeOf(env), locked.cwd), ...(commandsRefused ? { commandsRefused } : {}), ...(botTemp ? { sharedTemp: botTemp.shared, privateTemp: botTemp.dir } : {}), ...('CLAUDE_ENV_FILE' in commandEnv && locked?.commands.kind === 'held' ? { commandFile: commandEnv.CLAUDE_ENV_FILE } : {}) } : undefined
    // This turn's own controller: it gates the turn's permission prompts and hooks and carries its
    // cancellation. A one-shot query also hands it to the SDK; a live query has a lifetime of its own.
    const controller = new AbortController()
    this.controllers.add(controller)
    let query: Query | undefined
    /** A one-shot query that answered and is still exiting (`awaitOneShotExit`): what it uses is let go after it exits. */
    let exiting: Promise<void> | undefined
    let live: LiveSession<TurnContext> | undefined
    let liveRun: LiveRun | undefined
    /** The turn failed with a usage limit: its request is in the session, whatever evidence classified it. */
    let usageLimited = false
    const cancel = () => {
      controller.abort()
      // A live query outlives the turn: the turn is interrupted, and only Stop, an idle release or a
      // replacement closes the query.
      if (live && liveRun) live.abandon(liveRun)
      else if (query) endOneShot(query)
      this.questions.dismissAllForThread(input.threadId)
    }
    /** The last one-shot query whose process is being reaped. */
    let reaped: Query | undefined
    /** Closes a one-shot query that has ended: the SDK's close alone does not say when its process is gone. */
    const closeOneShot = (ended: Query): void => {
      ended.close()
      if (reaped !== ended) this.unproven.add(input.threadId)
    }
    /**
     * A one-shot query ends its process with the turn; one that does not exit is killed (`reapClosed`). One whose prompt
     * carries steers Claude Code has not been seen reading is sent SIGTERM at once through Mousse's handle, as a warm
     * session's is (#905): the SDK's close and the turn's abort only end its input, and Claude Code still runs a prompt
     * it already has (seen sending a steer to the model half a second after the Stop). Its output is not closed here:
     * the turn reads what the process wrote before it died (`drainCarried`), then closes it.
     */
    const endOneShot = (ending: Query): void => {
      reaped = ending
      const target = claudeQueryProcess(ending)
      if (carried) {
        if (!target?.terminate?.())
          console.warn('[claude] could not signal the Claude Code process of a stopped steer; it ends with its input, and may still read the steer', { threadId: input.threadId, ...(target ? { pid: target.pid } : {}) })
      } else ending.close()
      void this.reapClosed(input.threadId, target)
    }
    input.signal?.addEventListener('abort', cancel, { once: true })
    // A turn that finished but was never committed still consumed its notifications.
    this.commitObligations(input.threadId)
    // What this turn leaves behind is its own: a turn that fails before pushing leaves nothing to continue from.
    const previous = this.live.get(input.threadId)
    if (previous && !input.continuation) previous.meta.pushedFailed = false
    const instanceId = input.instanceId ?? CLAUDE_INSTANCE_ID
    /** Nothing is sent yet: a session file that cannot be written ends this turn, never the thread's next one. */
    const changeSaved = (change: () => void): void => {
      try {
        change()
      } catch (error) {
        this.controllers.delete(controller)
        this.activeThreads.delete(input.threadId)
        input.signal?.removeEventListener('abort', cancel)
        throw error
      }
    }
    // A native session belongs to one instance; another instance starts fresh.
    // A turn nothing is kept of goes on with nothing either.
    let stored = input.unwritten ? undefined : this.sessions.get(input.threadId)
    if (stored?.fork && (input.historyHandedOver || input.handoffUnplanned || locked)) {
      // The prompt carries the parent's history, or whether turns ran elsewhere since the branch was made
      // is unknown: the branch is not resumed beside it.
      changeSaved(() => this.forgetConversation(input.threadId))
      stored = undefined
    }
    const candidate = stored && sessionBoundTo(stored, instanceId) ? stored : undefined
    const headNow = input.headEntryId ?? null
    let saved: SavedSession | undefined
    let resume: string | undefined
    /** Set once Claude Code named another session than `resume` (`observe`), and what ends the wait for its answer. */
    let sessionLost: SessionMissing | undefined
    let loseSession: (error: SessionMissing) => void = () => {}
    /** The model worked on this turn's request, on any of its queries (`mainTurnAnswered`): it is never sent again. */
    let modelBegan = false
    /** The session is resumed in a copy, cut at `at` when it is set. */
    let branch: { from: string; at?: string; id: string; turns: SessionTurn[]; fork: boolean } | undefined
    let credentialIdentity: SavedSession['credentialIdentity']
    const metrics = new ClaudeMetricsCollector()
    const editCounter = new ClaudeNativeEditCounter(input.cwd, input.onLineEdits)
    const savedHeadEntryId = stored?.headEntryId
    if (stored) {
      const taken = stored
      changeSaved(() => {
        delete taken.headEntryId
        delete taken.midTurn
        try {
          this.sessions.save(input.threadId)
        } catch (error) {
          // Its file still names the boundary: the next turn may continue from it.
          if (savedHeadEntryId !== undefined) taken.headEntryId = savedHeadEntryId
          throw error
        }
      })
    }
    const frames = new TurnFrames(input, metrics)
    // A Stop cancels the turn's controller: what its aborted result drops reads as stopped.
    frames.stopped = () => controller.signal.aborted
    let success = false
    /** The turn ended at the aborted result of Send now's interrupt (`LiveRun.sendNowAbort`): not a failure, nor a finish. */
    let sendNowCut = false
    /** The id of the prompt this turn pushed (none for a turn Claude started). */
    let promptId: string | undefined
    /** The turns of the session this turn ran on, before it: a cut's kept ones, the saved ones of the session it continued, none of a new one. */
    /**
     * The client name of the process this turn ran on (a kept live process keeps the one it started with), which a
     * compaction resumes the session with; `previous` when the turn started no process at all.
     */
    const ranEntrypoint = (previous?: string): { entrypoint?: string } => {
      let name = previous
      if (live) name = live.meta.entrypoint as string | undefined
      // A finished one-shot detaches its query before saving the session.
      else if (query || frames.sessionId) name = env.CLAUDE_CODE_ENTRYPOINT
      return name ? { entrypoint: name } : {}
    }
    const turnsBefore = (sessionId: string): SessionTurn[] =>
      branch ? branch.turns : saved?.sessionId === sessionId ? saved.turns ?? [] : []
    const withTurn = (sessionId: string): SessionTurn[] =>
      [...turnsBefore(sessionId), promptId ? { prompt: promptId } : {}].slice(-KEPT_TURNS)
    /** Saves `sessionId`, which this turn runs in, as the thread's session; `holds`: it holds this turn (`SessionHead.midTurn`). */
    const saveSession = (sessionId: string, holds: boolean, turns?: SessionTurn[]): void => {
      if (input.unwritten) return
      if (holds) this.ranHere.add(input.threadId)
      const current = this.sessions.get(input.threadId)
      // A fork's branch Claude Code made is the thread's session now, whatever became of the turn.
      const { fork: _made, entrypoint: ranWith, midTurn: _held, ...kept }: Partial<SavedSession> = current?.sessionId === sessionId ? current : {}
      const baseline = metrics.snapshot()
      this.sessions.set(input.threadId, {
        ...kept,
        ...(turns ? { turns } : {}),
        sessionId,
        cwd: resolve(input.cwd),
        // The model the turn ran on, which a compaction resumes the session with.
        model: parseThinkingSuffixFromModelId(claudeSpeedOf(input.model).model).baseId,
        ...(baseline?.sessionId === sessionId ? { usageBaseline: baseline } : {}),
        instanceId,
        ...(credentialIdentity !== undefined ? { credentialIdentity } : {}),
        ...ranEntrypoint(ranWith),
        ...(holds ? { midTurn: true } : {})
      })
    }
    /**
     * A one-shot query's steers (no live session: live queries turned off, or a bot's one-query turn, which takes its
     * owner's notes and its pack after a compaction this way; nobody else steers a bot's thread), collected and waiting
     * to go in as the prompt of the query that restarts the turn. Taken, not accepted: Claude Code has not seen them.
     */
    const steers: OneShotSteer[] = []
    /** The steers the restarted query carries as its prompt, under that prompt's id, until the model answers it. */
    let carried: { id: string; steers: OneShotSteer[] } | undefined
    /** The model answered the restarted query's prompt (`oneShotPromptRead`): the steers it carries are accepted, once. */
    const carriedRead = (): void => {
      const read = carried
      carried = undefined
      for (const steer of read?.steers ?? []) steer.steered()
    }
    /**
     * A one-shot turn that ends by a Stop, an interrupt or a failure hands back every batch Claude Code has not read,
     * oldest first: the ones the restarted query carried unread (its process is killed before it can send them, and
     * what it wrote before it died shows whether it read them), then the ones not sent yet.
     */
    const returnUnreadOneShotSteers = (): void => {
      const unread = [...(carried?.steers ?? []), ...steers.splice(0)]
      carried = undefined
      for (const steer of unread) {
        if (input.signal?.aborted) input.delivery?.held(steer.token)
        else input.delivery?.rejected(steer.token)
      }
    }
    // Checks the usage-limit hold of a live turn (not steers: those come through `delivery`).
    let holdTimer: ReturnType<typeof setInterval> | undefined
    let unregister: (() => void) | undefined
    let interruptRequested = false
    let writingReply = false
    /**
     * Steers pushed into the live turn, by message id. Pushed is not read: a steer is accepted only once the model
     * answers it (`LiveRun.onRead`), never because a message started or Claude Code took it for its next request (a
     * `started` lifecycle comes before that request goes out). One it has not answered when the turn ends is settled by
     * `settleUnreadSteers`.
     */
    const pushedSteers = new Map<string, { token: string; steered: () => void; settled: boolean; placed: boolean }>()
    /** The model answered the steer pushed as `id`: it is accepted, and the reply goes on below it. */
    const steerRead = (id: string): void => {
      const entry = pushedSteers.get(id)
      if (!entry || entry.settled) return
      entry.settled = true
      entry.steered()
      if (!entry.placed) {
        entry.placed = true
        frames.breakParagraph()
      }
    }
    /**
     * Claude Code finishes sending the message it was writing until its cut lands: the steer's place in the reply is
     * where the next message starts, so the old message's last words stay above it. The break is only placed there; the
     * steer is accepted when Claude Code reads it, which a message start (an interrupt's, or a Stop's) does not show.
     */
    const steerPlace = (id: string): void => {
      const entry = pushedSteers.get(id)
      if (!entry || entry.settled || entry.placed) return
      entry.placed = true
      frames.breakParagraph()
    }
    /**
     * Each steer pushed that Claude Code had not read when the turn ended (a Stop, an interrupt, a failure, or a result
     * that came first) is accepted if Claude Code read it after all, and otherwise handed back by its token, so it
     * comes back as queued, and Claude Code must not run it as well (`LiveSession.unreadFate`):
     * - a cancelled turn's interrupt sweeps Claude Code's queue, and a Stop closes the process;
     * - at a result, Claude Code is asked to drop it (`cancelAsyncMessage`, `LiveSession.endAtResult`): dropped, it is
     *   handed back; not dropped, the run stays open for a read signal. Read, the run goes on to the steer's answer;
     *   with no read signal in time, it is handed back.
     * When Claude Code cannot say, it is still handed back: at least once, never lost. A steer Claude Code only took for
     * its next request counts as read only when the turn finished (`success`, and not at Send now's cut): after a Stop, an interrupt or a failure
     * that request may never have gone out, so it is handed back (#928). Never throws.
     */
    const pendingLiveSteers: Array<{ token: string; returned: boolean }> = []
    const dropPendingLiveSteer = (pending: { token: string; returned: boolean }): void => {
      const idx = pendingLiveSteers.indexOf(pending)
      if (idx >= 0) pendingLiveSteers.splice(idx, 1)
    }
    const settleUnreadSteers = async (): Promise<void> => {
      if (live && liveRun) {
        for (const [id, entry] of pushedSteers) {
          if (entry.settled) continue
          // Send now's interrupt aborted the request that would have carried a steer only taken: not read.
          const fate = await live.unreadFate(liveRun, id, success && !sendNowCut)
          if (entry.settled) continue
          if (fate === 'read') {
            steerRead(id)
            continue
          }
          entry.settled = true
          // Claude Code could not confirm it dropped it (a cancel nobody confirmed): it may still run there.
          if (fate === 'unknown' || liveRun.mayRunTwice.has(id)) input.delivery?.uncertain(entry.token)
          else if (input.signal?.aborted) input.delivery?.held(entry.token)
          else input.delivery?.rejected(entry.token)
        }
      }
      // Batches still preparing images or waiting in `liveSteerChain`, oldest first: never pushed.
      for (const pending of pendingLiveSteers.splice(0)) {
        if (pending.returned) continue
        pending.returned = true
        if (input.signal?.aborted) input.delivery?.held(pending.token)
        else input.delivery?.rejected(pending.token)
      }
    }
    // Serializes live steer preparation + dispatch in offer order whenever an image steer is being prepared.
    let liveSteerChain: Promise<void> | undefined
    /**
     * A batch offered to the turn (`TurnDelivery.offer`). On a live turn it is pushed as a user message: `now` while the
     * model writes (it cuts the reply), `next` while a tool runs (Claude Code takes it at its next step, and the tool
     * ends on its own); Send now pushes `now` and stops the running tools. On a one-shot turn the query is
     * interrupted and restarted with it. `canProceed` is asked right before the push and before an interrupt.
     */
    const offer = (batch: DeliveryBatch, trigger: DeliveryTrigger): void => {
      const delivery = input.delivery
      if (!delivery) return
      // A Stop: it waits for the person. A turn that failed or ended takes nothing more.
      if (input.signal?.aborted) return delivery.held(batch.token)
      if (controller.signal.aborted) return delivery.rejected(batch.token, { until: 'turn_end' })
      const token = batch.token
      const images = [...batch.images]
      const steered = (): void => {
        // An interrupt already in flight when text began may still have cut it.
        input.onSteerRead?.(writingReply)
        delivery.consumed(token)
        if (writingReply) {
          writingReply = false
          delivery.writingReply?.(false)
        }
      }
      // On a bot's turn a call its gate let start that Mousse has not seen announced yet keeps it back too.
      const canProceed = (): boolean => !turn.locked?.busy && batch.canProceed()
      if (live && liveRun) {
        if (liveRun.settled || liveRun.abandoned || liveRun.resultSeen) return delivery.rejected(token, { until: 'turn_end' })
        const interrupt = trigger === 'interrupt'
        // Send now for messages Claude Code already holds (`next`): nothing new is pushed; the tools the turn
        // waits for stop, and Claude Code reads them at its next request.
        if (interrupt && !batch.messages.length) {
          const owned = new Set(batch.owned.map((entry) => entry.token))
          const ids = [...pushedSteers].filter(([, entry]) => owned.has(entry.token) && !entry.settled).map(([id]) => id)
          if (!ids.length || !canProceed()) return delivery.rejected(token)
          // Owned until the stop settles: the interrupt it may fall back to is checked against this batch then.
          delivery.providerOwned(token)
          void live.stopFor(liveRun, ids[ids.length - 1]!, frames.foregroundCalls(), canProceed, batch.automatic === true).finally(() => delivery.consumed(token))
          return
        }
        const pushed = (id: string): void => {
          pushedSteers.set(id, { token, steered, settled: false, placed: false })
          frames.atNextMessage(() => steerPlace(id))
          delivery.providerOwned(token)
        }
        const liveSession = live
        const run = liveRun
        const queued = Boolean(liveSteerChain || (input.prepareImages && images.length))
        const pending = queued ? { token, returned: false } : undefined
        if (pending) pendingLiveSteers.push(pending)
        const dispatch = (prepared: readonly ChatImageAttachment[]): Promise<void> => {
          if (pending?.returned) return Promise.resolve()
          // A person's batch cuts the reply being written, where no call it issued is lost by that (`steerCutsReply`);
          // any other, and an agent's note, waits for the next step. Decided again at the push: a call may start while
          // a subagent moves to the background.
          const cuts = (): boolean => interrupt || (batch.person && frames.steerCutsReply())
          return liveSession.steer(run, steerContent(batch.text, prepared), (id) => {
            if (pending) dropPendingLiveSteer(pending)
            pushed(id)
          }, {
            interrupt,
            // Never past a subagent still in the foreground: the cut would end it.
            priority: () => (cuts() && !frames.foregroundSubagents().length ? 'now' : 'next'),
            subagents: cuts() ? frames.foregroundSubagents() : [],
            // Moved once: a later steer does not ask again.
            moved: (callId) => frames.markBackgrounded(callId),
            notMovable: (callId) => {
              frames.markNotMovable(callId)
              const title = frames.tools.get(callId) ?? 'Agent'
              input.onTool?.({ phase: 'update', callId, title, toolName: title, activity: { notMovable: true } })
            },
            canProceed,
            foreground: () => frames.foregroundCalls(),
            ...(batch.automatic ? { automatic: true } : {})
          }).then((id) => {
            if (pending) dropPendingLiveSteer(pending)
            if (id === false && !pending?.returned) {
              if (pending) pending.returned = true
              delivery.rejected(token)
            }
          }, () => {
            if (pending) dropPendingLiveSteer(pending)
            delivery.rejected(token)
            cancel()
          })
        }
        if (queued) {
          const prev = liveSteerChain ?? Promise.resolve()
          const tail = prev.then(() => (pending?.returned ? images : prepareSteerImages(input.prepareImages, images))).then(dispatch).finally(() => {
            if (liveSteerChain === tail) liveSteerChain = undefined
          })
          liveSteerChain = tail
        } else {
          void dispatch(images)
        }
        return
      }
      // A one-shot query: interrupted, then restarted with the batch. At the query's end (the boundary) it is the restart.
      if (trigger !== 'boundary' && !canProceed()) return delivery.rejected(token)
      // Send now for what the restart already carries brings nothing of its own.
      if (!batch.messages.length) delivery.consumed(token)
      else {
        steers.push({ text: batch.text, token, ...(images.length ? { images } : {}), steered })
        delivery.providerOwned(token)
      }
      if (trigger !== 'boundary' && query && !interruptRequested) {
        interruptRequested = true
        // From the check to the interrupt landing, a bot's gate lets no call start: none is cut mid-run.
        turn.locked?.cut(true)
        // An interrupt that fails never ends the turn: the query had already answered (its input ends with its result,
        // and the SDK then rejects the interrupt as "Query closed before response received"), or it runs to its end.
        // Either way the batch waits in `steers` and restarts the turn once the query ends, as an interrupted one would.
        void query.interrupt().catch((error: unknown) => {
          console.warn('[claude] the interrupt for a steer did not land; the steer goes in once the query ends', { threadId: input.threadId, error: error instanceof Error ? error.message : String(error) })
        })
      }
    }
    // Claude Code holds a turn after a rejected plan window and may never answer it: past the hold
    // time Mousse interrupts the turn itself. The turn's own controller stays untouched, so a user
    // Stop remains distinct, and the result that follows is read as the usage limit.
    const endHeldTurn = () => {
      const seen = liveRun ? liveRun.rateLimits : frames.rateLimits
      if (seen.hold || controller.signal.aborted || (liveRun && (liveRun.settled || liveRun.abandoned || liveRun.resultSeen || liveRun.wait))) return
      if (!seen.held(Date.now(), this.dependencies.usageLimitHoldMs ?? USAGE_LIMIT_HOLD_MS)) return
      seen.hold = true
      if (live && liveRun) void live.interrupt().catch(() => undefined)
      else if (query) void query.interrupt().catch(() => cancel())
    }
    const readOnlyChild = input.child?.readOnly === true
    // A read-only child routes every call through the hook and canUseTool's read-only allowlist, in
    // Claude Code's default permission mode.
    const restricted = readOnlyChild
    // Full access needs Claude Code to allow bypassing permissions. The gateway already lowers the
    // mode when the user's settings forbid it; reading them again here keeps a settings edit made
    // since then from ever starting a bypass Claude Code would refuse.
    const settingsPlaces = this.turnSettingsPlaces(input.cwd)
    const bypassDisabled = claudeBypassDisabled(this.environment(), settingsPlaces)
    // A bot turn asks about every call, whatever the input says: its grant gate answers.
    const requestedMode = locked ? 'ask' : normalizePermissionMode(input.permissionMode)
    // The same for auto mode: settings that turned it off since admission make the turn Auto-accept edits.
    const threadMode: ThreadPermissionMode = (requestedMode === 'full' && bypassDisabled) || (requestedMode === 'auto' && claudeAutoModeDisabled(this.environment(), settingsPlaces))
      ? 'accept_edits'
      : requestedMode
    const turn: TurnContext = { input, controller, integrations, editCounter, restricted, permissionMode: threadMode, ...(lockedTurn ? { locked: new ClaudeBotGate(lockedTurn, Boolean(input.mcp), () => { if (live?.meta.bot) live.meta.closeAfterTurn = true }) } : {}) }
    // The bot's private temporary folder is in use until this turn ends; the last of its turns to end empties it.
    const releaseBotTemp = botTemp ? holdClaudeBotTemp(botTemp.dir) : undefined
    // The folder of the turn's settings file (`claudeBotSettingsFile`), removed when it ends.
    let lockedSettingsFolder: string | undefined
    try {
      const owner = true
      /**
       * A turn whose sign-in check gave no answer ends before anything reaches Claude Code, refused or stopped during the
       * retry. The saved session holds what it held: its fingerprint goes back and the next turn may continue it. Mousse
       * keeps the message in the transcript and reports the boundary it leaves (`commitConversation`): the kept process, which never saw it, continues from there, as after a refused change,
       * only when the history before it is what the process holds. An undo or an edit stays refused.
       */
      const keepUnsentBoundary = () => {
        if (stored && savedHeadEntryId !== undefined && this.sessions.get(input.threadId) === stored && stored.headEntryId === undefined) {
          stored.headEntryId = savedHeadEntryId
          this.sessions.save(input.threadId)
        }
        if (input.continuation) return
        const kept = this.live.get(input.threadId)
        const historyHeld =
          (headNow !== null && savedHeadEntryId === headNow && stored?.sessionId === kept?.sessionId) ||
          (headNow !== null && kept?.meta.expectedHeadEntryId === headNow)
        if (kept && !kept.dead && historyHeld) kept.meta.pushedFailed = true
      }
      const seen = { unanswered: false }
      let signIn: Awaited<ReturnType<ClaudeSubscriptionProviderService['turnSignIn']>>
      try {
        signIn = await this.turnSignIn(input.threadId, since, env, controller.signal, owner, seen)
      } catch (error) {
        // Stopped during the retry of a check that gave no answer: nothing was sent either.
        if (seen.unanswered && controller.signal.aborted) keepUnsentBoundary()
        throw error
      }
      if (signIn.result.kind !== 'signed_in') {
        // A check that gave no answer says what happened, not that the user is signed out.
        const unconfirmed = unanswered(signIn.result)
        if (unconfirmed) keepUnsentBoundary()
        const message = unconfirmed ? `${signIn.result.message} Mousse could not confirm the sign-in, so nothing was sent. Try again in a moment.` : signIn.result.message
        throw new AppError({ code: 'claude_subscription_sign_in_required', message, errorInfo: { category: 'unavailable', retryable: false } })
      }
      const turnCredentials = () => locked ? 'locked' : this.turnCredentialKey(input.cwd, turnSettings)
      const credentialKey = turnCredentials()
      const probedSubject = this.probedSubject(env, signIn.result)
      const assertSignIn = (dispatch?: 'live' | 'fresh') => {
        // The sign-in subject covers managed settings and their drop-ins. Reread it after warm SDK setup.
        if (credentialKey !== turnCredentials() || (dispatch && probedSubject !== this.accountSubject(env))) {
          const previous = this.live.get(input.threadId)
          if (previous) this.closeLiveSession(input.threadId, previous)
          if (dispatch === 'live' && !input.continuation && (!owner || !this.signedOut()))
            throw new ClaudeTurnCredentialsChanged()
          throw new Error('The Claude Code sign-in changed before the turn could be sent. Try again.')
        }
        if (owner && (signIn.epoch !== this.signInEpoch || this.signedOut()))
          throw new Error('The Claude Code sign-in changed before the turn could be sent. Try again.')
      }
      assertSignIn()
      // Settings and sign-in can change during setup, even if the adapter admitted the turn on the
      // previous account. Compare with the credential that actually opened the saved session.
      credentialIdentity = sessionCredentialIdentity(signIn.identity, probedSubject, credentialKey)
      if (candidate && sessionUsesCredential(candidate, credentialIdentity)) {
        saved = candidate
        // Adopt a compacted replacement session ID published atomically by RunEngine.runCompaction.
        if (
          input.priorCheckpoint?.sessionId &&
          input.priorCheckpoint.headEntryId &&
          input.priorCheckpoint.headEntryId === headNow &&
          saved.sessionId !== input.priorCheckpoint.sessionId
        ) {
          saved.sessionId = input.priorCheckpoint.sessionId
        }
      }
      const sameSetup = saved?.cwd === resolve(input.cwd)
      // A model change can still continue the same session (issue #359).
      if (!fresh && saved && !saved.fork && sameSetup && holdsHead({ headEntryId: savedHeadEntryId }, headNow)) {
        if (saved.leftRunning) branch = { from: saved.sessionId, id: randomUUID(), turns: saved.turns ?? [], fork: false }
        else resume = saved.sessionId
      }
      // Issue #360: fork from a saved boundary or cut back to an earlier turn on undo or edit.
      if (saved?.fork && branching) branch = { ...saved.fork, id: saved.sessionId, turns: saved.turns ?? [], fork: true }
      else if (saved && !saved.fork && !resume && !branch && sameSetup && branching && !input.continuation && !locked) {
        const cut = cutForHead(saved, headNow, claudeHomeOf(env))
        if (cut) branch = { from: saved.sessionId, at: cut.at, id: randomUUID(), turns: cut.turns, fork: false }
      }
      metrics.beginQuery(resume ?? branch?.from, saved?.usageBaseline)
      turnBoundaryMark(input.threadId, 'signIn')
      controller.signal.throwIfAborted()
      input.signal?.throwIfAborted()
      const chosen = claudeSpeedOf(input.model)
      const selected = parseThinkingSuffixFromModelId(chosen.model)
      // A level the model does not offer (saved for another model) runs at the model's default.
      const level = supportedEffortOf(chosen.model, this.listedByClaude() ? this.models() : [], new Set([...CLAUDE_EFFORTS, 'ultracode']))
      // Ultracode runs at the model's default effort, with Claude Code's `ultracode` setting on.
      const ultracode = level === 'ultracode'
      const effort = level && CLAUDE_EFFORTS.has(level) ? level as Options['effort'] : undefined
      // What a live process is keyed on besides `hard`: the settings without Ultracode and Fast, which switch in place.
      const launchSettings = turnSettings
      if (ultracode && !locked) turnSettings = { ...turnSettings, ultracode: true }
      // Fast is Claude Code's `fastMode` setting; it switches in place like Ultracode. Bot turns run at the standard speed.
      const fast = chosen.fast && !locked
      if (fast) turnSettings = { ...turnSettings, fastMode: true }
      const flags: LiveFlags = { model: selected.baseId, effort: effort ?? null, ultracode: ultracode && !locked, fast }
      // The thread's permission mode, in Claude Code's own terms: Ask asks about everything it would
      // not allow itself, Auto-accept edits lets edits through, Auto hands the decision to Claude Code's
      // auto mode (its classifier runs what it judges safe and asks through canUseTool about the rest),
      // Full access bypasses its checks.
      const permissionMode: PermissionMode = restricted ? 'default' : CLAUDE_PERMISSION_MODES[threadMode]
      const launchAppend = locked ? [] : claudeLaunchAppendSystemPrompt(claudeExtraArgs(storedCliArgs(this.launchSettings())), input.cwd)
      const appendTexts = [input.systemPromptAppend ?? '', ...launchAppend]
      // A bot's chat turn on the owner's entry runs on a warm process (`botKeepsWarm`), started with exactly this launch.
      const botWarm = lockedTurn && this.botKeepsWarm(lockedTurn) ? lockedTurn.authority.warm : undefined
      // What a live process is started for (`HARD_PARTS`); a process the turn can reuse already holds the conversation.
      const hard = [
        instanceId,
        resolve(input.cwd),
        appendTexts.filter(Boolean).join('\n\n'),
        // Not the token: a new one for the same tools is given to the running process (`renewMousseServer`).
        input.mcp ? [input.mcp.url, input.mcp.tools ?? null] : null,
        readOnlyChild,
        botWarm ? claudeBotLaunchKey(botWarm, claudeBotOptions(lockedTurn!, { env, mousseTools: Boolean(input.mcp) }), flags) : null,
        signIn.identity ?? null,
        credentialKey ?? null,
        // A process whose turns are not saved never takes one that is, nor the other way round.
        input.unwritten ?? false
      ]
      const reusable = input.continuation || fresh ? undefined : this.reusableLive(input.threadId, hard, resume, headNow)
      if (!resume && !branch && !reusable && candidate) {
        const reason = !saved
          ? 'credential_changed'
          : fresh
            ? 'provider_switched'
            : !sameSetup
              ? 'runtime_key_changed'
              : 'head_mismatch'
        recordSessionReplaced({ provider: 'claude', threadId: input.threadId, reason, previousSessionId: candidate.sessionId })
      }
      /** The prompt, with the history in front when no session holds it: none resumed, cut or kept warm. */
      const contentFor = (reuse: boolean): SDKUserMessage['message']['content'] => {
        const held = Boolean(resume || branch || reuse)
        const { turnPreamble, history } = (held ? undefined : input.replacement?.()) ?? input
        const prompt = (turnPreamble ? turnPreamble + '\n\nCurrent request:\n' : '') +
          (!held && history
            ? `Previous conversation (context only; do not repeat earlier actions):\n${history}\n\nCurrent request:\n`
            : '') + input.prompt
        for (const image of input.images ?? []) if (!claudeTakesImage(image)) throw new Error(`Unsupported Claude image: ${image.name}`)
        return [{ type: 'text', text: prompt || '(image attachment)' }, ...claudeImageBlocks(input.images ?? [])]
      }
      // A process that holds this history already is the conversation; nothing is cut. A new process started
      // in its place (`acquireLive` could not switch its model) is told again below.
      let content = contentFor(reusable !== undefined)
      const userMessage = (sessionId: string): SDKUserMessage => ({
        type: 'user',
        message: { role: 'user', content },
        parent_tool_use_id: null,
        session_id: sessionId
      })
      // The prompt carries an id of Mousse's, which Claude Code writes it under: a later cut finds it by that id.
      const messages = async function* (): AsyncGenerator<SDKUserMessage> {
        yield { ...userMessage(resume ?? branch?.id ?? ''), ...(promptId ? { uuid: promptId as SDKUserMessage['uuid'] } : {}) }
      }
      // The turn's Mousse servers. A bot's turn has Mousse's own, and the relay only when its work holds the owner's MCP
      // tools (the gateway attaches it then): the relay lists just those, and the grant gate checks each by name.
      const botRelay = locked?.authority.mcpTools?.length ? input.mcp?.relay : undefined
      const mousse: McpAttachment | null = input.mcp ? (locked ? { url: input.mcp.url, token: input.mcp.token, ...(botRelay ? { relay: botRelay } : {}) } : input.mcp) : null
      /**
       * The turn's MCP servers, never named on Claude Code's command line (#358, `launch`): Mousse's own and the ones it
       * runs in process, registered over its input and waited for, Mousse's last so it keeps its name; and the user's
       * others, which Claude Code connects in the background. A locked turn has Mousse's own only.
       */
      const turnServers = (): TurnMcp => {
        const registered: ClaudeMcpServers = {
          // Servers that sign in with OAuth run in this process and call Mousse's own connection.
          ...Object.fromEntries(Object.entries(integrations?.proxiedServers ?? {}).map(([name, proxied]) => [name, claudeProxiedMcpServer(name, proxied)])),
          ...claudeMcpServers(mousse)
        }
        // Never a server under a name of Mousse's own, or one registered beside them: it would shadow it.
        const reserved = new Set([MOUSSE_MCP_SERVER_NAME, MOUSSE_RELAY_SERVER_NAME, ...Object.keys(registered)])
        return { registered, startup: Object.fromEntries(Object.entries(integrations?.mcpServers ?? {}).filter(([name]) => !reserved.has(name))) }
      }
      /**
       * The user's servers Claude Code started a turn without, said once per process in the thread where the owner sees
       * it (a provider notice): from its `system/init` frame (still starting, failed, waiting for a sign-in) or a
       * registration that failed. Names only: Claude Code's errors can repeat a header.
       */
      const userServers = new Set([...Object.keys(integrations?.mcpServers ?? {}), ...Object.keys(integrations?.proxiedServers ?? {})])
      // Per live process (it says each once), else per turn; what the turn said before its process was known goes with it.
      const turnNoted = new Set<string>()
      const noteLeftOut = (left: ClaudeMcpLeftOut[]): void => {
        let said = turnNoted
        if (live) {
          said = this.mcpNoted.get(live) ?? new Set(turnNoted)
          this.mcpNoted.set(live, said)
        }
        const fresh = left.filter((entry) => !said.has(`${entry.name}:${entry.state}`))
        for (const entry of fresh) said.add(`${entry.name}:${entry.state}`)
        if (fresh.length > 0) this.notifyHost(() => this.liveHost?.notice?.(input.threadId, claudeMcpLeftOutText(fresh)))
      }
      const leftOut = (names: string[]): void => noteLeftOut(names.map((name) => ({ name, state: 'failed' as const })))
      // Said once in the thread: the policy holds for every turn after, and repeating it would say nothing new.
      const policy = (names: string[]): void => {
        if (this.mcpPolicyNoted.has(input.threadId)) return
        this.mcpPolicyNoted.add(input.threadId)
        this.notifyHost(() => this.liveHost?.notice?.(input.threadId, claudeMcpPolicyText(names)))
      }
      let framed = false
      let held = false
      const lost = new Promise<never>((_, reject) => { loseSession = reject })
      lost.catch(() => undefined)
      const observe = (message: SDKMessage, measure = true): void => {
        if (sessionLost) return
        // A bot's chat turn carries only what is new to the session it resumes. Claude Code names the session it is in
        // before the model writes or calls anything: another one than asked for holds none of the chat, so the turn ends
        // there and starts over in a new one. Once the model has begun, it is never sent again (`resumeLost`).
        if (mainTurnAnswered(message)) modelBegan = true
        if (!modelBegan && resume && !branch && input.replacement &&
          message.type === 'system' && message.subtype === 'init' && message.session_id !== resume) {
          sessionLost = new SessionMissing(resume, 'substituted_session')
          loseSession(sessionLost)
          return
        }
        if (!framed) { framed = true; turnBoundaryMark(input.threadId, 'firstFrame') }
        if (message.type === 'stream_event' && !message.parent_tool_use_id) {
          if (message.event.type === 'message_start') turnBoundaryMark(input.threadId, 'messageStart')
        }
        if (userServers.size > 0) {
          const left = claudeMcpLeftOut(message, userServers)
          if (left?.length) noteLeftOut(left)
        }
        frames.observe(message, measure)
        // The model works on the request, so the session holds it: a turn a restart cuts off from here on is resumed.
        if (modelBegan && !held && frames.sessionId) {
          held = true
          // Its run names it even if the turn never ends here, so deleting the thread finds its files (`forgetThread`).
          input.onSession?.({ sessionId: frames.sessionId })
          try {
            saveSession(frames.sessionId, true, withTurn(frames.sessionId))
          } catch (error) {
            // The turn goes on; its end saves the session again.
            console.warn('[claude-subscription] the session of a running turn could not be saved', { threadId: input.threadId, error: error instanceof Error ? error.message : String(error) })
          }
        }
      }
      /** The mode the turn's one-shot query says it runs in; a kept process keeps its own (`LiveSession.reportedMode`). */
      let oneShotMode: string | undefined
      /** The session the process continues. Claude Code copies a `branch` into a new one and leaves the source as it was. */
      const continued = (): Options => branch
        ? { resume: branch.from, forkSession: true, sessionId: branch.id, ...(branch.at ? { resumeSessionAt: branch.at } : {}) }
        : resume ? { resume } : {}
      const buildOptions = (sdkController: AbortController, turnOf: () => TurnContext, isLive: boolean, reportedMode: () => string | undefined): Options => {
        // Mousse's instructions first, then the user's own append text.
        const base = this.options(input.cwd, sdkController, env, appendTexts, turnSettings)
        return {
          ...base,
          // A launch argument the user set for the display wins.
          extraArgs: { ...CLAUDE_TURN_EXTRA_ARGS, ...base.extraArgs },
          model: selected.baseId,
          effort,
          ...continued(),
          permissionMode,
          // Claude Code's own plan-mode tools never reach the model: their approval flow would hold the turn.
          disallowedTools: [...CLAUDE_PLAN_TOOLS],
          // A live query can switch to bypass on a later turn even when it starts in ask mode,
          // unless Claude Code's settings forbid bypassing permissions at all.
          ...(permissionMode === 'bypassPermissions' || (isLive && !readOnlyChild && !bypassDisabled) ? { allowDangerouslySkipPermissions: true } : {}),
          // The skills enabled in Mousse reach Claude as a local plugin, next to the user's own.
          ...(integrations?.pluginPath ? { plugins: [{ type: 'local' as const, path: integrations.pluginPath }] } : {}),
          ...this.permissionCallbacks(turnOf, reportedMode)
        }
      }
      // A bot turn: its options over everything above, and nothing that would widen it.
      const lockedOptions = (settingsFolder: string, sdkController: AbortController, turnOf: () => TurnContext): Options => {
        const base = buildOptions(sdkController, turnOf, false, () => undefined)
        const own = claudeBotOptions(lockedTurn!, {
          env,
          mousseTools: Boolean(input.mcp)
        })
        const settings = { ...(typeof base.settings === 'object' ? base.settings : {}), ...(own.settings as SdkSettings) }
        const options: Options = { ...base, ...own, settings: claudeBotSettingsFile(settings, settingsFolder) }
        for (const name of CLAUDE_BOT_REMOVED_OPTIONS) delete options[name]
        // The same thread's own session resumes; nothing else is carried over.
        Object.assign(options, continued())
        if (input.unwritten) options.persistSession = false
        return options
      }
      // A batch offered before the live run exists would have nowhere to go, so a turn takes queued messages only once
      // its message is pushed.
      const startSteering = (): void => {
        // Without a saved session there is nothing to start over from for a message taken in on the way: it waits for the end.
        if (input.unwritten) return
        unregister ??= input.delivery?.register({ offer })
        if (holdTimer) return
        holdTimer = setInterval(() => {
          try {
            endHeldTurn()
          } catch {
            cancel()
          }
        }, 100)
      }
      if (input.continuation) {
        // Claude started this turn itself: it joins the one already in flight and pushes no prompt.
        live = this.live.get(input.threadId)
        const sameCredentials = signIn.identity && credentialKey && live &&
          live.meta.hardParts?.[ACCOUNT_PART] === signIn.identity && live.meta.hardParts[TURN_CREDENTIALS_PART] === credentialKey
        if (live && !sameCredentials) this.closeLiveSession(input.threadId, live)
        const wake = sameCredentials && live && !live.dead ? live.claimContinuation(input.continuationId) : undefined
        if (!live || !wake) throw new Error('Claude has no turn of its own to continue for this thread')
        liveRun = wake
        live.current = turn
        // The user may have changed the thread's mode since the turn that left this work running: the
        // process must not carry on in the wider one. If it cannot be switched, the turn fails.
        if (live.meta.permissionMode !== permissionMode) {
          await this.switchLivePermissionMode(live, permissionMode)
          live.meta.permissionMode = permissionMode
        }
        // The same for a model or effort changed since: the turn runs on the thread's current choice. Claude's own turn
        // has nothing to restart into, so one that cannot switch goes on with what the process has.
        if (!sameFlags(live.meta.flags as LiveFlags | undefined, flags) && !(await this.switchLiveFlags(live, flags)))
          console.warn('[claude-subscription] could not switch the model or effort of Claude\'s own turn; it runs on the previous one', { threadId: input.threadId })
        // And for a Mousse credential renewed since (#358). One the process cannot take would leave it on the revoked
        // one, which Mousse refuses: the turn ends here with the reason, instead of failing at each Mousse call.
        if (!(await this.renewMousseServer(live, mousse, { timeoutMs: claudeMcpRegistrationMs(env), signal: controller.signal }))) {
          console.warn('[claude-subscription] Claude\'s own turn could not take the new Mousse credential; it was ended', { threadId: input.threadId })
          throw new AppError({
            code: 'claude_mcp_unavailable',
            message: 'Claude started a turn of its own after a background task, but Claude Code could not take Mousse\'s new credential, so Mousse\'s tools would have refused every call. That turn was ended; send a message to carry on.',
            errorInfo: { category: 'unavailable', retryable: false }
          })
        }
        metrics.beginQuery(live.sessionId, saved?.usageBaseline)
        assertSignIn('live')
        liveRun.attach(observe)
      } else {
        const key = { hard, soft: this.launchKey(env, integrations, launchSettings, input.mcp?.relay ?? null), mode: permissionMode, flags, headNow, entrypoint: env.CLAUDE_CODE_ENTRYPOINT }
        try {
          // A bot's chat turn on the owner's entry runs on its warm process (`botWarm`); every other bot turn is one query.
          // The warm process's settings file lives as long as it does, in a folder of its own.
          if (!credentialKey) {
            const previous = this.live.get(input.threadId)
            if (previous) this.closeLiveSession(input.threadId, previous)
          }
          live = fresh || (locked && !botWarm) || !signIn.identity || !credentialKey ? undefined : await this.acquireLive(input.threadId, key, resume, (created) => {
            assertSignIn('live')
            created.current = turn
            if (!botWarm) return buildOptions(created.lifetime, () => created.current ?? turn, true, () => created.reportedMode)
            const folder = mkdtempSync(join(tmpdir(), 'mousse-claude-settings-'))
            created.meta.cleanup = () => removeSettingsFolder(folder)
            return lockedOptions(folder, created.lifetime, () => created.current ?? turn)
          }, {
            servers: turnServers, mousse, timeoutMs: claudeMcpRegistrationMs(env), signal: controller.signal,
            beforeStart: () => assertSignIn('live'), leftOut, policy
          }, botWarm
            ? { idleCloseMs: BOT_LIVE_IDLE_CLOSE_MS, bot: true }
            : input.child
              ? { idleCloseMs: this.liveConfig?.delegateIdleCloseMs, delegated: true }
              : undefined)
        } catch (error) {
          // A refused change started nothing: the conversation is as it was, so the next request can resume it.
          // Mousse keeps the refused message in the transcript, so the history the next request carries has
          // it; that boundary is reported (`commitConversation`), and the process, which never saw the message,
          // continues from there without replaying it.
          if (error instanceof AppError && error.code === 'claude_background_work_blocks_change') {
            if (stored && savedHeadEntryId !== undefined) {
              stored.headEntryId = savedHeadEntryId
              this.sessions.save(input.threadId)
            }
            const refusing = this.live.get(input.threadId)
            const historyHeld =
              (headNow !== null && savedHeadEntryId === headNow && stored?.sessionId === refusing?.sessionId) ||
              (headNow !== null && refusing?.meta.expectedHeadEntryId === headNow)
            if (refusing && !refusing.dead && historyHeld) refusing.meta.pushedFailed = true
          }
          throw error
        }
        if (live) turnBoundaryMark(input.threadId, live === reusable ? 'processWarm' : 'processNew')
        if (live && live === reusable) branch = undefined
        // The process found holding the conversation was replaced (its launch settings changed, or it could not switch
        // its model), or the turn runs as a one-shot query: the prompt carries what no resumed session does.
        else if (reusable) content = contentFor(false)
        // Held until the run exists, so the idle release cannot close the process in between.
        const hold = live?.reserve()
        try {
          controller.signal.throwIfAborted()
          if (live) {
            live.current = turn
            // The permission mode follows the composer: a live query switches it for this turn.
            if (live.meta.permissionMode !== permissionMode) {
              await this.switchLivePermissionMode(live, permissionMode)
              live.meta.permissionMode = permissionMode
              controller.signal.throwIfAborted()
            }
            liveRun = live.beginRun(observe)
            // A cancel under way (another turn was cut off) would sweep this prompt up; wait for it.
            for (;;) {
              try {
                assertSignIn('live')
                promptId = live.push(liveRun, userMessage(live.sessionId ?? resume ?? branch?.id ?? ''))
                turnBoundaryMark(input.threadId, 'prompt')
                break
              } catch (error) {
                if (!(error instanceof CancelInProgress)) throw error
                // The wait ends with this turn's own cancellation too, not only with the cancel it waits for.
                await Promise.race([
                  live.afterCancel(),
                  new Promise<never>((_, reject) => {
                    if (controller.signal.aborted) reject(controller.signal.reason ?? new Error('Turn cancelled'))
                    else controller.signal.addEventListener('abort', () => reject(controller.signal.reason ?? new Error('Turn cancelled')), { once: true })
                  })
                ])
                controller.signal.throwIfAborted()
              }
            }
            // A process that is already up has the prompt now: the model is next. A new one says so at its first frame.
            if (live.sessionId) frames.waiting()
          }
        } finally {
          hold?.()
        }
      }
      if (live && liveRun) {
        liveRun.onRead = steerRead
        const [session, waiting] = [live, liveRun]
        liveRun.onWaiting = (command) => input.onStatus?.(command === undefined ? 'waiting' : { command, end: () => session.releaseWait(waiting) })
        liveRun.onTaken = (id) => {
          const entry = pushedSteers.get(id)
          if (entry && !entry.settled) input.delivery?.taken(entry.token)
        }
        startSteering()
        const aborted = new Promise<never>((_, reject) => {
          const fail = () => reject(controller.signal.reason ?? new Error('Turn cancelled'))
          if (controller.signal.aborted) fail()
          else controller.signal.addEventListener('abort', fail, { once: true })
        })
        aborted.catch(() => undefined)
        let outcome: Awaited<typeof liveRun.done>
        try {
          outcome = await Promise.race([liveRun.done, aborted, lost])
        } catch (error) {
          if (sessionLost) throw sessionLost
          // The interrupt that ended a held turn may end the query with an error instead of a result.
          if (liveRun.rateLimits.hold && !controller.signal.aborted && !(error instanceof AppError && error.code === 'provider_usage_limit')) throw usageLimitFromWindows(liveRun.rateLimits)
          throw error
        }
        controller.signal.throwIfAborted()
        const result = outcome.result
        if (result) {
          // Send now's interrupt cut the steer's own request (it landed after Claude Code took the steer): the person
          // asked for that, so the turn ends with what the model wrote, not as a failure. Only a usage limit still fails it.
          sendNowCut = result === liveRun.sendNowAbort
          const failure = sendNowCut ? usageLimitFromResult(result, liveRun.rateLimits) : claudeResultFailure(result, liveRun.rateLimits, frames.retries)
          if (failure) throw failure
          if (sendNowCut || (input.continuation && result.num_turns === 0)) input.onNoReply?.()
          const resultText = 'result' in result ? frames.resultText(result.result) : ''
          if (frames.segmentEmpty && resultText) {
            frames.text += resultText
            input.onText(frames.text)
          }
        } else if (liveRun.rateLimits.hold) {
          // The interrupt that ended a held turn left no result.
          throw usageLimitFromWindows(liveRun.rateLimits)
        } else if (outcome.reason === 'folded') {
          // A wake Claude folded a message of ours into has no turn of its own; the message got the answer.
          throw new AppError({
            code: 'claude_continuation_folded',
            message: 'Claude answered this wake together with a message of yours; it has no turn of its own.',
            errorInfo: { category: 'cancelled', retryable: false }
          })
        } else if (outcome.reason === 'deadline') {
          // Claude never answered. The turn opened with the row that says which task finished; that is all there is to
          // say, and words of ours would read as the agent's. An answer that comes later still opens its own turn.
          input.onNoReply?.()
        }
        frames.sessionId ??= live.sessionId
        success = true
        live.meta.expectedHeadEntryId = undefined
        live.meta.pushedFailed = false
      } else {
        // A one-shot query: the prompt ends with the turn, which ends the process.
        startSteering()
        promptId = randomUUID()
        // The same for a bot's one-shot query: no wait while the last reading said signed in (`signInFresh`).
        const threadId = input.threadId
        let nextPrompt: AsyncIterable<SDKUserMessage> = (async function* (): AsyncGenerator<SDKUserMessage> {
          assertSignIn('fresh')
          turnBoundaryMark(threadId, 'prompt')
          yield* messages()
        })()
        /** The query that answered, still exiting (`awaitOneShotExit`). */
        let detached: Promise<void> | undefined
        /** The query runs on a steer: the turn restarted with it. */
        let resumedWithSteer = false
        /** The last query ran on a steer and ended with no words of the model's after it (`onSteerUnanswered`). */
        let steerUnanswered = false
        // Made before the options: a sandbox that closes Mousse's entries in the temporary folder closes this one too.
        const options = locked ? lockedOptions(lockedSettingsFolder ??= mkdtempSync(join(tmpdir(), 'mousse-claude-settings-')), controller, () => turn) : buildOptions(controller, () => turn, false, () => oneShotMode)
        /**
         * Stop ended a query whose prompt carries steers it had not been seen reading, and sent its process SIGTERM
         * (`endOneShot`). What the process wrote before it died is still read, until its output ends or
         * `ONE_SHOT_STOP_DRAIN_MS` passes: a read frame among it (the model may have the steers) accepts them, so they are
         * not handed back to run a second time. Nothing of it is shown; the turn was stopped.
         */
        const drainCarried = async (output: AsyncIterator<SDKMessage>, turnOutput: OneShotTurnOutput): Promise<void> => {
          let timer: ReturnType<typeof setTimeout> | undefined
          const expired = new Promise<'expired'>((resolve) => { timer = setTimeout(() => resolve('expired'), ONE_SHOT_STOP_DRAIN_MS) })
          try {
            while (carried) {
              const next = await Promise.race([output.next().catch((): IteratorResult<SDKMessage> => ({ done: true, value: undefined })), expired])
              if (next === 'expired' || next.done) return
              metrics.observe(next.value)
              if (turnOutput.take(next.value).some((frame) => oneShotPromptRead(frame, carried!.id))) carriedRead()
            }
          } finally {
            clearTimeout(timer)
          }
        }
        for (;;) {
          const turnTextLength = frames.text.length
          // Checked right before the start: a steer a Stop came before is handed back, and no process ever gets it.
          controller.signal.throwIfAborted()
          assertSignIn('fresh')
          // Each process the turn starts (a steer restarts it) gets the turn's MCP servers before its prompt (#358).
          let endPrompt!: () => void
          const promptOver = new Promise<void>((resolve) => { endPrompt = resolve })
          query = (await this.launch(promptUntil(promptOver, nextPrompt), options, turnServers(), {
            threadId: input.threadId,
            signal: controller.signal,
            timeoutMs: claudeMcpRegistrationMs(env),
            beforeStart: () => assertSignIn('fresh'),
            leftOut,
            policy
          })).query
          const running = query
          this.queries.set(input.threadId, query)
          // A Stop while the query was being started found no query to end: it is ended now, before it reads anything.
          if (controller.signal.aborted) endOneShot(query)
          // Read by hand, not with `for await`: leaving that loop on a Stop would close the SDK's output at once, and
          // the frames the stopped process still writes would never be read (`drainCarried`).
          const output = query[Symbol.asyncIterator]()
          const turnOutput = new OneShotTurnOutput(carried?.id ?? promptId, Boolean(options.resume))
          let silence: ReturnType<typeof setTimeout> | undefined
          let silent = false
          try {
            for (;;) {
              const next = await output.next()
              clearTimeout(silence)
              if (next.done) break
              const message = next.value
              metrics.observe(message)
              oneShotMode = claudeReportedMode(message) ?? oneShotMode
              // Seen before an older Claude Code's unlabelled frames are held back: the turn is not sent again after it.
              if (mainTurnModelOutput(message)) modelBegan = true
              const routed = turnOutput.take(message)
              if (turnOutput.settled) endPrompt()
              if (turnOutput.idle) silence = setTimeout(() => {
                console.warn('[claude] Claude Code did not take the prompt it was sent; its process is ended', { threadId: input.threadId })
                silent = true
                // Signalled first, so that it cannot read the prompt after it is handed back; closed also without a handle.
                endOneShot(running)
                running.close()
              }, this.dependencies.oneShotSilenceMs ?? ONE_SHOT_SILENCE_MS)
              // A steer is accepted before showing its answer, even if Stop arrived just after the answer.
              if (carried && routed.some((frame) => oneShotPromptRead(frame, carried!.id))) carriedRead()
              controller.signal.throwIfAborted()
              // A stopped older CLI may never release its buffered reply. A frame from the resumed session
              // received before Stop is enough to keep that session without showing the frame.
              if (!frames.sessionId && message.session_id === options.resume && turnOutput.bufferedModelOutput)
                frames.sessionId = message.session_id
              // Buffered older-CLI frames are released together with the result that identifies their turn.
              for (const frame of routed) {
                // Only a one-shot chat interrupts to steer. Hold it from the first visible word until
                // the message ends, or a tool takes over (its own gate now decides when to steer).
                const event = locked?.authority.lane === 'chat' && frame.type === 'stream_event' && !frame.parent_tool_use_id ? frame.event : undefined
                if (!writingReply && event?.type === 'content_block_delta' && event.delta.type === 'text_delta' && event.delta.text.trim()) {
                  writingReply = true
                  input.delivery?.writingReply?.(true)
                }
                observe(frame, false)
                if (writingReply && (event?.type === 'message_stop' || (event?.type === 'content_block_start' && event.content_block.type === 'tool_use'))) {
                  writingReply = false
                  input.delivery?.writingReply?.(false)
                }
              }
              if (sessionLost) throw sessionLost
              if (message.type === 'result' && routed.includes(message)) {
                if (
                  (message.subtype !== 'success' || message.is_error || frames.rateLimits.hold) &&
                  !(interruptRequested && steers.length)
                )
                  throw claudeResultFailure(message, frames.rateLimits, frames.retries)
                const resultText = 'result' in message ? frames.resultText(message.result) : ''
                if (frames.text.length === turnTextLength && resultText) {
                  frames.text += resultText
                  input.onText(frames.text)
                }
                steerUnanswered = resumedWithSteer && !frames.text.slice(turnTextLength).trim()
                success = true
                // The answer is complete. Claude Code still writes its session and exits, which the turn does not wait
                // for: the thread's next start does. A steer taken meanwhile restarts the query once it has exited.
                if (!steers.length && !interruptRequested) {
                  detached = exiting = this.awaitOneShotExit(input.threadId, query, output)
                  break
                }
              }
            }
          } catch (error) {
            // Before the steers it carries are handed back: whatever the stopped process wrote before it died is read.
            if (carried && controller.signal.aborted) await drainCarried(output, turnOutput)
            // The query may end with an error of its own after the interrupt that ended a held turn.
            if (frames.rateLimits.hold && !controller.signal.aborted && !(error instanceof AppError && error.code === 'provider_usage_limit')) throw usageLimitFromWindows(frames.rateLimits)
            // The SDK throws after the error result an interrupt produces; a steer resumes from here.
            if (sessionLost || !((interruptRequested && steers.length) || silent) || controller.signal.aborted) throw error
          } finally {
            clearTimeout(silence)
            endPrompt()
            if (carried && turnOutput.bufferedModelOutput) carriedRead()
          }
          // The interrupt that ended a held turn may end the stream without a result.
          if (frames.rateLimits.hold && !success && !controller.signal.aborted) throw usageLimitFromWindows(frames.rateLimits)
          const completed = query
          query = undefined
          // The query is over: what waits for the turn's end restarts it.
          if (!interruptRequested && !controller.signal.aborted) {
            writingReply = false
            await input.delivery?.atBoundary()
          }
          if (!detached) closeOneShot(completed)
          if (!steers.length) {
            if (steerUnanswered) input.onSteerUnanswered?.()
            break
          }
          if (detached) await detached
          detached = undefined
          controller.signal.throwIfAborted()
          const sessionId = frames.sessionId
          if (!sessionId) throw new Error('Claude steering could not identify the active session')
          options.resume = sessionId
          // The cut is made: the steer continues the session the turn runs on.
          delete options.resumeSessionAt
          delete options.forkSession
          delete options.sessionId
          metrics.beginQuery(sessionId)
          // Steers the query just ended carried and never read go first, in the order they were sent.
          const sending = [...(carried?.steers ?? []), ...steers.splice(0)]
          const guidanceId = randomUUID()
          carried = { id: guidanceId, steers: sending }
          for (const steer of sending) input.delivery?.taken(steer.token)
          const preparedGuidanceImages = await new Promise<readonly ChatImageAttachment[]>((resolve, reject) => {
            const onAbort = () => reject(controller.signal.reason ?? new Error('aborted'))
            if (controller.signal.aborted) { onAbort(); return }
            controller.signal.addEventListener('abort', onAbort, { once: true })
            prepareSteerImages(input.prepareImages, sending.flatMap((steer) => steer.images ?? [])).then(
              (prepared) => { controller.signal.removeEventListener('abort', onAbort); resolve(prepared) },
              (error) => { controller.signal.removeEventListener('abort', onAbort); reject(error) }
            )
          })
          const guidance = steerContent(sending.map((steer) => steer.text).join('\n'), preparedGuidanceImages)
          nextPrompt = (async function* (): AsyncGenerator<SDKUserMessage> {
            assertSignIn()
            yield {
              type: 'user',
              message: { role: 'user', content: guidance },
              parent_tool_use_id: null,
              session_id: sessionId,
              uuid: guidanceId as SDKUserMessage['uuid']
            }
          })()
          interruptRequested = false
          turn.locked?.cut(false)
          success = false
          resumedWithSteer = true
          steerUnanswered = false
          // The blank line before the steered reply is Mousse's own: the row that opens after the steer drops it.
          if (frames.text) {
            input.onTextSeparator?.(frames.text.length, '\n\n')
            frames.text += '\n\n'
          }
        }
      }
      input.signal?.throwIfAborted()
      controller.signal.throwIfAborted()
      assertSignIn()
      const sessionId = frames.sessionId
      if (!success || !sessionId) throw new Error('Claude Code ended before completing the turn')
      if (input.unwritten) return frames.text
      saveSession(sessionId, true, withTurn(sessionId))
      if (live && liveRun) this.liveCommits.set(input.threadId, { live, run: liveRun })
      input.onSession?.({ sessionId, ...(promptId ? { promptId } : {}) })
      return frames.text
    } catch (error) {
      // The process in the other session is ended now, not left to run what it was sent; its calls are denied from here.
      if (sessionLost) {
        controller.abort(sessionLost)
        if (live) this.closeLiveSession(input.threadId, live)
        else if (query) {
          reaped = query
          const target = claudeQueryProcess(query)
          target?.terminate?.()
          void this.reapClosed(input.threadId, target)
        }
        throw sessionLost
      }
      if (readUsageLimit(error)) usageLimited = true
      // Claude Code could not open the cut (its file or entry is gone) and started nothing.
      if (resume && !branch && !input.continuation && !modelBegan && !frames.text && cutRefused(error)) throw new SessionMissing(resume)
      if (branch && !frames.text && cutRefused(error)) throw new CutRefused(error instanceof Error ? error.message : String(error), branch.fork)
      throw error
    } finally {
      // Only this turn's controller: a live query is not the turn's to abort.
      controller.abort()
      // Background helpers keep calling tools after the turn ended, or was cancelled: they are checked by
      // this turn's policy under a controller of their own, until the next turn replaces it.
      // A bot's warm process has none: between its turns it runs nothing, and any call it made would be denied (an ended
      // turn's controller), since only the next turn's own grant gate may decide one.
      if (live && live.current === turn) live.current = { ...turn, controller: live.meta.bot ? controller : new AbortController() }
      if (live && liveRun) {
        // A turn that ended without finishing still read what its result carried; a cancelled one did not.
        if (!liveRun.settled) live.abandon(liveRun)
        else if (!success) live.commit(liveRun)
        // No history fingerprint was saved for a turn that did not finish. If its message reached the
        // process, the history boundary it left is reported (`commitConversation`),
        // and only a request that starts from it continues on this process (see `reusableLive`).
        if (!success && liveRun.ids.size > 0) live.meta.pushedFailed = true
        liveRun.onRead = undefined
        liveRun.onWaiting = undefined
        liveRun.onTaken = undefined
      } else if (query) closeOneShot(query)
      // A bot's warm process outlives only a turn that finished: one that failed, was stopped or reached its deadline ends
      // with its process, and the next turn starts a fresh one. So does one asked to close meanwhile (`releaseBotProcess`).
      if (live?.meta.bot && (!success || live.meta.closeAfterTurn)) this.closeLiveSession(input.threadId, live)
      // Nothing more is offered to this turn: a one-shot turn's batches Claude Code never read go back now.
      unregister?.()
      unregister = undefined
      returnUnreadOneShotSteers()
      // After the cancel above has started: a steer Claude Code has not read is accepted or handed back before the turn
      // ends, never left behind.
      try {
        await settleUnreadSteers()
      } catch (error) {
        console.warn('[claude] steers Claude Code had not read could not be settled', error instanceof Error ? error.message : String(error))
      }
      this.queries.delete(input.threadId)
      this.controllers.delete(controller)
      this.activeThreads.delete(input.threadId)
      this.trimIdleLive()
      const settingsFolder = lockedSettingsFolder
      const release = (): void => {
        releaseBotTemp?.()
        // Claude Code read the settings when it started; nothing reads them once the turn ended.
        if (settingsFolder) removeSettingsFolder(settingsFolder)
      }
      if (exiting) void exiting.then(release)
      else release()
      if (holdTimer) clearInterval(holdTimer)
      input.signal?.removeEventListener('abort', cancel)
      const quota = (liveRun?.rateLimits ?? frames.rateLimits).planUse()
      // Asked to resume a session, Claude Code ran the turn in another one: the conversation it held is not there.
      // Not of a turn that starts over (`sessionLost`): the new session is given the whole chat.
      const resumeLost = !sessionLost && resume !== undefined && frames.sessionId !== undefined && frames.sessionId !== resume
      if (resumeLost) console.warn('[claude-subscription] Claude Code was asked to resume a session and started another one', { threadId: input.threadId })
      const report = { ...metrics.report(), ...(quota.length ? { quota } : {}), ...(resumeLost ? { resumeLost: true as const } : {}) }
      try {
        const sessionId = frames.sessionId
        // A turn the user stopped, or that a usage limit ended, once the SDK had a session: its request is in
        // that session, and the next turn resumes it. One that failed otherwise is not resumed from there.
        const stopped = !success && sessionId !== undefined && (input.signal?.aborted === true || usageLimited)
        const savedSessionId = (modelBegan || stopped ? sessionId : undefined) ?? metrics.snapshot()?.sessionId
        if (savedSessionId && !input.unwritten && this.configured()) {
          // The prompt of a turn that did not finish but reached the session is a turn of it: a later cut
          // leaves it out with the turns after it. A finished turn saved its own above.
          const reached = promptId !== undefined && (stopped || (liveRun !== undefined && liveRun.ids.size > 0))
          // A cut whose new session Claude Code never made (it ended or was stopped first) changed nothing:
          // the session saved is the one it came from, which keeps its own turns.
          const cutNotMade = branch !== undefined && savedSessionId !== branch.id
          saveSession(savedSessionId, success || stopped, success || cutNotMade ? undefined : reached ? withTurn(savedSessionId) : turnsBefore(savedSessionId))
        }
      } finally {
        input.onMetrics?.(report)
      }
      // A turn that was stopped or failed stopped its open calls; one that settled never got their results.
      frames.closeTools(success && input.signal?.aborted !== true ? 'no_result' : 'stop')
    }
  }
  /** What a new process would start with besides the turn's model and folder: launch settings and integrations. */
  private launchKey(env: NodeJS.ProcessEnv, integrations: ClaudeTurnIntegrations | undefined, settings?: SdkSettings, relay: McpRelayAttachment | null = null): string {
    const launch = this.launchTarget()
    return createHash('sha256')
      .update(
        JSON.stringify([
          launch?.path,
          launch?.command,
          launch?.args,
          claudeExtraArgs(storedCliArgs(this.launchSettings())),
          Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1)),
          integrations?.mcpServers,
          Object.entries(integrations?.proxiedServers ?? {}).map(([name, proxied]) => [name, proxied.tools]),
          integrations?.pluginPath,
          settings ?? null,
          // The MCP relay and its catalogue revision: Claude Code reads its tool list once per process.
          ...(relay ? [relay] : [])
        ])
      )
      .digest('hex')
  }
  /**
   * Disconnects this profile. Only Mousse-side state is cleared: the terminal sign-in is shared
   * with the user's own `claude`, so `claude auth logout` never runs here. (An instance with its own
   * home signs out in that home first: `claudeCodeDriver`.) The gateway keeps the signed-out flag in
   * the instance config.
   */
  async logout(): Promise<void> {
    // Everything running stops first, whatever saving does next: a turn, a warm process and its
    // helpers, a sign-in. A failed save is reported after.
    await this.abortInFlight()
    this.sessions.clear()
    this.save()
  }
  /**
   * Another service of this instance writes its settings from now on (its home changed): this one
   * finishes its turns but never writes the file again, so one file never has two writers.
   */
  freezeSettings(): void {
    this.settingsFrozen = true
  }
  /**
   * Takes the sign-in the CLI now holds as this instance's: ends every turn and live query that
   * started under the old one, and asks `claude auth status` again with no cached result, whatever
   * Mousse has flagged (the gateway clears a sign-out flag once the sign-in succeeded). True when
   * the home reads signed in.
   */
  async reconnect(): Promise<boolean> {
    await this.abortInFlight()
    this.cliProbe = undefined
    return this.authenticated()
  }
  /**
   * Stops the service for good. Resolves once every Claude Code process it kept open has exited, a tree that outlived
   * the grace killed with everything it started (`reapClosed`), so a daemon that stops never leaves one running.
   */
  async stop(): Promise<void> {
    this.stopped = true
    const oneShotsStopped = this.stopOneShots()
    for (const controller of this.controllers) controller.abort()
    for (const session of this.loginSessions) session.abort.abort()
    for (const [threadId, query] of this.queries) {
      query.close()
      this.questions.dismissAllForThread(threadId)
    }
    this.queries.clear()
    for (const { query } of this.oneShotExits.values()) query.close()
    for (const threadId of this.live.keys()) this.questions.dismissAllForThread(threadId)
    this.closeLive()
    const drain = [...this.windowsTrees].map((tree) => tree.stop())
    const results = await Promise.allSettled([...this.reaping.keys(), ...drain, oneShotsStopped])
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failures.length) throw new AggregateError(failures.map((failure) => failure.reason), 'Claude processes could not be stopped')
  }
}

/** A steer a one-shot query took: its text and images, its drain's token when it had one, and its acceptance. */
type OneShotSteer = { text: string; token: string; images?: ChatImageAttachment[]; steered: () => void }

/** The images Claude takes: JPEG, PNG, GIF or WebP within the per-image size (`shared/imageLimits.ts`). */
function claudeTakesImage(image: ChatImageAttachment): boolean {
  return providerTakesImage(image)
}

/** Images as Claude's base64 image blocks (each one `claudeTakesImage` accepts). */
function claudeImageBlocks(images: readonly ChatImageAttachment[]): Exclude<SDKUserMessage['message']['content'], string> {
  return images.filter(claudeTakesImage).map((image) => ({
    type: 'image' as const,
    source: { type: 'base64' as const, media_type: image.mimeType as 'image/png', data: image.data }
  }))
}

/** A one-shot request's user message: plain text, or text plus Claude base64 image blocks when images are attached. */
function oneShotContent(text: string, images?: readonly ChatImageAttachment[]): SDKUserMessage['message']['content'] {
  if (!images?.length) return text
  const blocks = claudeImageBlocks(images)
  return blocks.length ? [{ type: 'text', text }, ...blocks] : text
}

/**
 * A steer's message content: its text alone, or its text and its images as blocks. An image Claude does not take is
 * left out with a warning: the text still goes in now, and the transcript keeps the image.
 */
export function steerContent(text: string, images: readonly ChatImageAttachment[]): SDKUserMessage['message']['content'] {
  if (!images.length) return text
  const blocks = claudeImageBlocks(images)
  if (blocks.length < images.length) console.warn('[claude] a steer image Claude does not take was left out', { left: images.length - blocks.length })
  return blocks.length ? [{ type: 'text', text }, ...blocks] : text
}

/**
 * The model answered the prompt a one-shot query was started with (`id`): it streams or writes a message, Claude Code's
 * `command_lifecycle` frame says `completed`, or the query ends with a successful result. The prompt is that query's
 * only message, so anything the model writes answers it.
 *
 * A `started` lifecycle is not a read: it says only that Claude Code took the prompt for its next request, about 200 ms
 * before that request goes out (hands-on, #928). A Stop in between kills the process before the model gets the steer,
 * and the session keeps no copy of it, so a steer accepted then would be lost. Every way a one-shot query ends without
 * an answer (a Stop, an interrupt, a failure, the process dying) hands the steer back; a query that runs to its end
 * answers it. Starting the process (`system` frames), a failed result, and a message Claude Code makes up itself (a
 * `<synthetic>` one, such as the "No response requested." it writes on resuming an interrupted session) are not reads.
 *
 * On a Stop the query's process is sent SIGTERM at once, and the frames it wrote before it exited are still checked
 * (`drainCarried`). What remains is at least once, never lost: a steer is handed back, though the model may have it,
 * when Claude Code sent it to the model but was killed before the model's first frame reached Mousse, when the process
 * did not exit and wrote nothing within `ONE_SHOT_STOP_DRAIN_MS`, or when it could not be signalled at all.
 */
function oneShotPromptRead(message: SDKMessage, id: string): boolean {
  const lifecycle = lifecycleOf(message)
  if (lifecycle) return lifecycle.id === id && lifecycle.state === 'completed'
  return mainTurnAnswered(message)
}

/** The model worked on the request: it wrote or called something, or its answer came in a successful result alone. */
function mainTurnAnswered(message: SDKMessage): boolean {
  if (mainTurnModelOutput(message)) return true
  return message.type === 'result' && message.subtype === 'success' && !message.is_error
}

/** The prompt is still unsent, so it can be retried with the transcript in a fresh process. */
class ClaudeTurnCredentialsChanged extends Error {}

/** Claude Code could not resume a session cut (`cutRefused`); `fork` when the cut was a fork's branch. */
class CutRefused extends Error {
  constructor(message: string, readonly fork: boolean) {
    super(message)
  }
}

/** Claude Code has no session with the id it was asked to resume, or began another one: the model did nothing yet. */
class SessionMissing extends Error {
  constructor(readonly sessionId: string, readonly detail?: string) {
    super(`No conversation found with session ID: ${sessionId}`)
  }
}

/** `resultFailure`, except that a plan usage limit (or a turn Mousse ended because Claude Code held it) is a `provider_usage_limit`. */
function claudeResultFailure(message: SDKResultMessage, seen: RejectedWindows, retries?: ProviderRetries): Error | undefined {
  return usageLimitFromResult(message, seen) ?? resultFailure(message, retries)
}

/**
 * The error a result frame stands for, or undefined when the turn succeeded. A provider's failure (`API Error: …`, or
 * any failure after retries) keeps the provider's words as its message (redacted, see `providerMessageText`); `retries`
 * are the retries Claude Code made of the request before it gave up.
 */
export function resultFailure(message: SDKResultMessage, retries?: ProviderRetries): Error | undefined {
  if (message.subtype === 'success' && !message.is_error) return undefined
  // Only a bot's turn sets `maxTurns`: reaching it ends this turn, not the work, which a bot carries on in its next one.
  if (message.subtype === 'error_max_turns') return new AppError({ code: PROVIDER_TURN_CAP, message: 'Claude Code reached the most steps one turn may take.', errorInfo: { category: 'internal', retryable: false } })
  // A failed `success` frame carries Claude Code's reason (a sign-in failure, say) as its result text.
  const failure = 'errors' in message ? message.errors.join('\n') : message.result?.trim() || 'Claude Code turn failed'
  if (/Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh/i.test(failure)) {
    return new AppError({
      code: 'claude_subscription_auth_refresh_busy',
      message: 'Claude is refreshing your subscription sign-in. Your conversation is saved. Wait a minute and send your message again; if this continues, reconnect Claude Subscription in Settings → Providers.',
      errorInfo: { category: 'unavailable', retryable: true }
    })
  }
  const details = retries ? { retries } : undefined
  // The provider refused the request (`API Error: 400 …`): the transcript shows its status and message.
  const refused = providerApiError(failure, 'claude', details)
  if (refused) return refused
  // The request got no answer at all (`API Error: Connection refused …`, a timeout): the provider is unreachable.
  const unreachable = NO_STATUS_API_ERROR.exec(failure.trim())
  if (unreachable)
    return providerStatusError(undefined, unreachable[1]!, {
      provider: 'claude', code: 'provider_unavailable', errorInfo: { category: 'unavailable', retryable: true }, ...(details ? { details } : {})
    })
  // After retries the text is the provider's last failure; any other text may be an internal exception of Claude Code's,
  // which keeps Mousse's generic line and its reference.
  return details ? providerReportedError(failure, { provider: 'claude', details }) : new Error(failure)
}

/** Claude Code's report of a request that got no HTTP answer: `API Error: <reason>`, with no status first. */
const NO_STATUS_API_ERROR = /^API Error:\s*(?![1-5]\d{2}\b)(\S[\s\S]*)$/
