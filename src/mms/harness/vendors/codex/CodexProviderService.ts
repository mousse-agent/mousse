import { AsyncLocalStorage } from 'node:async_hooks'
import { DELEGATE_IDLE_CLOSE_MS, idleCloseFromEnv } from '../../idleCloseFromEnv'
import { recordSessionReplaced } from '../../sessionTelemetry'
import type { ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, posix, resolve } from 'node:path'
import { AppError, redactSecrets } from '../../../../shared/errors'
import { CODEX_INSTANCE_ID } from '../../../../shared/providerInstances'
import { lowestReasoningLevel, parseThinkingSuffixFromModelId, REASONING_LEVELS, supportedEffortOf } from '../../../../shared/modelVariants'
import { exactDirectory } from '../../../run/approvalFingerprint'
import type { ProviderCheckpoint } from '../../../run/types'
import type { ProviderToolEvent } from '../../../../shared/agentActivity'
import type {
  CliProviderConfig,
  CliProviderConfigPatch,
  CodexStatus,
  ConfiguredProvider,
  ProviderLoginOption,
  ProviderLoginResult
} from '../../../../shared/providerAuth'
import type { LlmModelOption, LlmProviderOption } from '../../../../shared/settings'
import type { ChatImageAttachment } from '../../../../shared/types'
import { providerTakesImage } from '../../../../shared/imageLimits'
import { mousseVersion } from '../../../appVersion'
import { killTree } from '../../spawn'
import { cliNames, codexStandalonePaths, findOnPath, lockedEnv, withEnforced } from '../../env'
import { atomicWriteJsonSync } from '../../../data/AtomicFs'
import type { UserQuestionService } from '../../../orchestrator/UserQuestionService'
import { MOUSSE_MCP_SERVER_NAME, MOUSSE_RELAY_SERVER_NAME, chatgptTokenCommand, codexMcpConfigOverrides, type CliCommand } from '../../../run/mcp/attachment'
import type { CodexModelRoute } from '../../../../shared/harness/modelRoute'
import { chatgptTokenBroker, type ChatGptTokenBroker } from './broker'
import { checkRouteKey, CUSTOM_MODEL_PROVIDER, customProviderArgs, readCodexConfig, routeLayerProblem, routeSubject, routeTable, type KeyCheck, type RunnableTable } from './providerRoute'
import { CODEX_IMAGE_MODEL, codexImageModels, paidChatGptPlan, runCodexImage } from './images'
import type { McpAttachment } from '../../../run/mcp/MousseMcpServer'
import type { LoginSession } from '../../../providers/LoginSession'
import {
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
import {
  CodexAppServerClient,
  CodexRpcError,
  spawnCodexAppServer,
  type CodexCloseReason,
  type CodexConnection,
  type CodexLaunch,
  type CodexProcess
} from './CodexAppServerClient'
import { terminalAuthState, type TerminalAuthState } from './terminalCredentials'
import { CodexTurnTiming, type CodexLaunchTiming } from './codexTurnTiming'
import { logInfo, logMeasurement, logWarn } from '../../../log/diag'
import {
  RPC_INVALID_REQUEST,
  RPC_METHOD_NOT_FOUND,
  codexErrorKind,
  codexHttpStatus,
  notificationParams,
  type AccountReadResponse,
  type CodexNotification,
  type CodexNotificationMap,
  type CodexRequestMap,
  type LoginAccountResponse,
  type CodexServerRequest,
  type CodexServerRequestMap,
  type CodexModel,
  type CodexTurn,
  type ModelListResponse,
  type ConsumeResetCreditResponse,
  type RateLimitSnapshot,
  type RateLimitWindow,
  type SandboxPolicy,
  type ThreadConfig,
  type ThreadItem,
  type TokenUsageBreakdown,
  type TurnError,
  type UserInput
} from './protocol'
import { isUsageLimitFailure, resetFromSnapshot, trimResetCredits } from './rateLimits'
import { appLimitError, isAppLimitText, isAuthUnavailableText, isCapacityLimitText, providerStatusError, readProviderStatus, readUsageLimit, usageLimitError } from '../../../orchestrator/providerErrors'
import { retryCause } from '../../../../shared/providerRetry'
import { normalizePermissionMode, permissionModeAllows, type PermissionMode } from '../../../../shared/permissionMode'
import { PERMISSION_KEYS } from '../../../../shared/permissionKeys'
import { CODEX_BOT_AGENTS_MD_TEXT, CODEX_BOT_FEATURES_REFUSED, type CodexBotSandbox, codexBotSandbox, codexBotSandboxConfig, codexBotSandboxKey, codexBotSandboxUnderRules, codexBotShellEnvironment, codexBotWebOff, type CodexProgram, codexProgram, codexTurnPolicy } from './childPolicy'
import { CODEX_BOT_SETUP_UNREADABLE_TEXT, codexBotMcpCollisionText, codexBotSettingText } from '../../../../shared/harness/codexBotRefusals'
import { STOP_GRACE_MS, commandsAlike, listProcesses, stopCommandProcesses } from '../../stopProcesses'
import { DEFAULT_TREE_TIMING, HelperTree, RpcRefused, ThreadStatuses, TreeOff, isWakeUp, type TreePorts, type TreeTiming } from './helperTree'
import {
  closeEvent,
  codexToolEvent,
  editedLines,
  helperEnd,
  helperNote,
  helperStart,
  planStart,
  planSteps,
  planUpdate,
  type HelperEnd
} from './codexActivity'
import { NativeHelpers, type StrayThread } from './nativeHelpers'
import { codexOptionalFeaturesOff, codexRulesFiles, codexSkillsOff, readCodexUserSetup, type CodexUserSetup } from './userSetup'
import { isMousseTempEntry } from '../../../data/closedPlaces'
import { CODEX_ONE_SHOT_ITEMS, codexOneShotConfig, codexOneShotRunsOn } from './oneShot'
import { CHATGPT_CODEX_BASE_URL, runCodexDirectOneShot, runCodexResponsesOneShot, type CodexDirectStream, type CodexResponsesStream } from './directOneShot'
import type { OneShotEvents, OneShotTransport, OneShotWireRequest } from '../../oneShot/route'
import type { BotAuthority, BotCommandSandbox } from '../../../../shared/bots/personal/authority'
import { CODEX_BOT_USER_MCP_UNREADABLE, codexBotCommand, codexBotFileChange, codexUserMcpOff, readOnlyCodexMcpOff } from './botApprovals'
import { type CodexSandboxProgram, codexSandboxStartFailure } from './botSandbox'
import type { ChildTurnPolicy, DeliveryBatch, DeliveryTrigger, PlanWindowUse, TurnDeliveryPort, TurnReplacement } from '../../adapter'
import { ImageRequestError, ONE_SHOT_TASK_TEXT, type GeneratedImage, type ImageModelFacts, type ImageRequestSpec, type OneShotSpec } from '../../driver'
import { harnessAppError } from '../../../../shared/harness/types'
import { prepareSteerImages, type PrepareImages } from '../../steerImages'
import { QUESTIONS_REFUSED_MESSAGE } from '../../acp/permissions'
import { ensureThreadWorkspace, threadWorkspaceFolder } from '../../threadWorkspace'
import { threadGitEnv } from '../../../git/threadPushes'
import { removeCodexRollouts, SESSION_ID } from '../../sessionFiles'
import { holdsHead, withTurn, withTurnEnd, type SessionHead } from '../../sessionHead'

export const CODEX_PROVIDER_ID = 'codex'
/** How long a live `account/read` result stands before it is checked again. */
export const CODEX_ACCOUNT_TTL_MS = 5 * 60_000
/**
 * Model id that leaves the choice to the user's Codex config (`model` in `config.toml`). Chats and
 * defaults saved with it keep working; it is no longer offered, so an entry lists the models Codex
 * reports (or none, and "Refresh models").
 */
export const CODEX_DEFAULT_MODEL_ID = 'default'
/**
 * Codex's built-in provider for OpenAI models, which uses the ChatGPT sign-in. Codex refuses to let
 * any config layer redefine it (`model_providers` cannot contain built-in ids), so pinning it per
 * thread keeps custom providers from user or workspace config, with their `env_key` or static
 * credentials, out of Mousse turns.
 */
export const CODEX_MODEL_PROVIDER = 'openai'
/** A model route's key check is trusted this long when it passed, and tried again after this when it didn't. */
/** How many bot working folders' Codex rule folders a service keeps (`botRuleFolders`). */
const CODEX_BOT_RULE_FOLDERS_KEPT = 64

/** A working folder as the rule folders are kept by: its real path, else the path resolved. */
function codexFolderKey(folder: string): string {
  try {
    return realpathSync.native(folder)
  } catch {
    return resolve(folder)
  }
}

const KEY_CHECK_OK_MS = 10 * 60_000
const KEY_CHECK_RETRY_MS = 30_000
/** A token refusal the broker passes on as it is (its `failure` marks it as Mousse's own, key-free words). */
function routeRefusal(message: string): Error {
  return Object.assign(new Error(message), { failure: 'model_route' })
}
const INTERRUPT_TIMEOUT_MS = 5_000
/** A stopped `/compact`: how long Codex gets to end its compaction turn before Mousse stops relying on the thread. */
const COMPACT_SETTLE_MS = 5_000
/** A stopped turn must settle on the server before the thread takes a new one. */
const PREVIOUS_TURN_SETTLE_MS = 10_000
/**
 * How long a sweep (Stop, a failed turn, a cap) keeps interrupting the thread's turn and helpers
 * before the run is released, even if one of them has not stopped.
 */
export const CODEX_SWEEP_MS = 10_000
/**
 * A thread id no thread has, for the capability probe: the nil UUID is never a real thread's id, and a
 * fixed one keeps the probe's frames the same in every transcript.
 */
const TREE_PROBE_THREAD_ID = '00000000-0000-0000-0000-000000000000'
/** Timeout of the requests that read the helper tree (`thread/list`, `thread/read`). */
const TREE_REQUEST_MS = 10_000
/** Pages of `thread/list` read per snapshot before the listing is taken as broken. */
const TREE_MAX_PAGES = 100
/**
 * The app-server process is closed once it has been unused this long after a turn (`MOUSSE_CODEX_IDLE_CLOSE_MS` sets it):
 * one process serves every thread, and starting it again costs the next Send a second or more...
 */
export const CODEX_IDLE_CLOSE_MS = idleCloseFromEnv('MOUSSE_CODEX_IDLE_CLOSE_MS', 15 * 60_000)
/** ...or after a sign-in check or model listing that started it. */
export const CODEX_CHECK_CLOSE_MS = 5_000
/**
 * How many Mousse-opened threads (current turns and opens whose replies have yet to arrive included) the
 * process keeps loaded, for its memory: a new thread beyond it unloads that many idle ones at once. It
 * never holds a turn back: a thread being unloaded no longer counts, and with every thread busy the
 * new one loads anyway.
 */
export const CODEX_MAX_LOADED_THREADS = 8
/**
 * A chat held open only by its native helpers is released when none of them has reported anything
 * for this long (the helpers are stopped, the run ends with its own text and a note)...
 */
export const CODEX_HELPER_IDLE_CAP_MS = 30 * 60_000
/** ...or when they have held it this long in total, however active they are. */
export const CODEX_HELPER_PIN_CAP_MS = 4 * 60 * 60_000
/**
 * How long Codex may sit silently on a single `error` (`willRetry: true`) HTTP 429 retry wait
 * before Mousse interrupts the turn and fails cleanly: Codex sleeps the server's full `Retry-After`
 * (e.g. ~8 minutes on capacity cooldowns) without reporting the wait.
 */
export const CODEX_RATE_LIMIT_RETRY_TIMEOUT_MS = 45_000
/**
 * How long Codex may sit silently on any other `error` (`willRetry: true`) retry wait (e.g. a 503
 * with a long `Retry-After`) before Mousse interrupts the turn and fails cleanly. Generous enough
 * for a normal connection drop to recover and begin streaming its first tokens.
 */
export const CODEX_RETRY_WAIT_TIMEOUT_MS = 90_000
/** Levels a turn may send for a model listed without its own (`model/list` reports them per model). */
const EFFORTS: ReadonlySet<string> = new Set(REASONING_LEVELS)

/** Retry metadata Mousse extracts from a Codex `error` (`willRetry: true`) notification. */
export interface CodexRetryDetail {
  maxAttempts?: number
  cause?: string
  delayMs?: number
}

/** HTTP status reported in Codex's `exceeded retry limit, last status: 429 Too Many Requests` text. */
function lastStatusOf(...texts: Array<string | null | undefined>): number | undefined {
  for (const text of texts) {
    if (!text) continue
    const match = /\blast status:\s*([45]\d{2})\b/i.exec(text)
    if (match) return Number(match[1])
  }
  return undefined
}

/** Extracts retry attempt, max attempts, HTTP status, and human-readable cause from Codex's `error` (`willRetry: true`). */
export function codexRetryDetail(error: TurnError, fallbackAttempt: number): { attempt: number; status?: number; detail: CodexRetryDetail } {
  const progress = /(\d+)\s*\/\s*(\d+)/.exec(error.message)
  const parsedAttempt = progress ? Number(progress[1]) : NaN
  const parsedMax = progress ? Number(progress[2]) : NaN
  const validProgress = Number.isInteger(parsedAttempt) && parsedAttempt >= 1 && Number.isInteger(parsedMax) && parsedMax >= parsedAttempt
  const attempt = validProgress ? parsedAttempt : fallbackAttempt
  const maxAttempts = validProgress ? parsedMax : undefined
  const status =
    codexHttpStatus(error.codexErrorInfo) ??
    readProviderStatus(error.additionalDetails ?? '')?.status ??
    readProviderStatus(error.message)?.status ??
    lastStatusOf(error.additionalDetails, error.message)
  const kind = codexErrorKind(error.codexErrorInfo)
  const cause = isAuthUnavailableText(error.message, error.additionalDetails)
    ? `no auth available${status ? ` (${status})` : ''}`
    : isCapacityLimitText(error.message, error.additionalDetails)
      ? `at capacity${status ? ` (${status})` : ''}`
      : retryCause(status, kind === 'serverOverloaded' ? 'overloaded' : undefined)
  return {
    attempt,
    ...(status !== undefined ? { status } : {}),
    detail: { ...(maxAttempts !== undefined ? { maxAttempts } : {}), cause }
  }
}

/** Whether a Codex `error` (`willRetry: true`) carries a non-recoverable cooldown/refusal that should fail fast. */
export function isNonRecoverableCodexRetry(error: TurnError): boolean {
  return (
    isAuthUnavailableText(error.message, error.additionalDetails) ||
    isAppLimitText(error.message, error.additionalDetails) ||
    isCapacityLimitText(error.message, error.additionalDetails)
  )
}

/** Replaces Codex's placeholder `Reconnecting... 1/5` message with the concrete `additionalDetails` when available. */
function concreteRetryError(error: TurnError): TurnError {
  const details = typeof error.additionalDetails === 'string' ? error.additionalDetails.trim() : ''
  if (/^reconnecting\b/i.test(error.message.trim()) && details) {
    return { ...error, message: details }
  }
  return error
}

/**
 * One `model/list` entry as a picker model: every reasoning level Codex reports for it (`ultra` on
 * some models), with Codex's description of each and its default. Codex runs every model with
 * reasoning, so there is no "Off".
 */
export function codexModelOption(model: CodexModel): LlmModelOption {
  const reported = model.supportedReasoningEfforts.filter((effort) => EFFORTS.has(effort.reasoningEffort))
  const efforts = reported.map((effort) => effort.reasoningEffort)
  const descriptions = Object.fromEntries(reported.filter((effort) => effort.description).map((effort) => [effort.reasoningEffort, effort.description]))
  return {
    id: model.id,
    label: model.displayName || model.id,
    ...(efforts.length ? { efforts, thinkingOff: false as const } : {}),
    ...(efforts.length && efforts.includes(model.defaultReasoningEffort) ? { defaultEffort: model.defaultReasoningEffort } : {}),
    ...(Object.keys(descriptions).length ? { effortDescriptions: descriptions } : {}),
    ...(Array.isArray(model.inputModalities) && model.inputModalities.includes('image') ? { images: true as const } : {}),
    // Its subagent tools cannot be turned off in an app-server turn: not offered for titles, unless the
    // instance runs one-shots as direct requests (`CodexProviderService.models`).
    ...(codexOneShotRunsOn(model.multiAgentVersion) ? {} : { oneShot: false as const })
  }
}

type SavedThread = SessionHead & {
  codexThreadId: string
  cwd: string
  /** Hashed ChatGPT identity. Legacy threads rebuild from Mousse history. */
  account?: string
  /** Provider instance that owns the Codex thread; absent means the default `codex` instance. */
  instanceId?: string
  /** A bot's thread: a fingerprint of the system text (developer instructions) it was opened with. */
  instructionsHash?: string
}
type Settings = {
  models?: LlmModelOption[]
  /** ISO time `models` was last listed by Codex. */
  modelsRefreshedAt?: string
  threads?: Record<string, SavedThread>
  /** The plan limits Codex last reported, kept across restarts; `account` is a hash of the account (`codexAccountOwner`). */
  rateLimits?: SavedLimits
}
type SavedLimits = { snapshot: RateLimitSnapshot; at: number; account: string }
type AccountProbe = CodexAccountReading

/** The account a signed-in reading names (as `account()` derives it), `''` when it names none. */
function accountSubject(result: Extract<AccountProbe, { kind: 'signed_in' }>): string {
  return result.subject ?? (result.email ? `chatgpt:${result.email}` : '')
}

/** A one-way ownership key. The subject itself is never written to disk. */
function codexAccountOwner(subject: string | undefined): string | undefined {
  return subject ? createHash('sha256').update(`codex-limits\u0000${subject}`).digest('hex') : undefined
}

/** A window as it is saved: its three numbers only, whatever else Codex sent with it. */
function savedWindow(value: unknown): RateLimitWindow | null {
  if (!value || typeof value !== 'object') return null
  const { usedPercent, windowDurationMins, resetsAt } = value as Partial<RateLimitWindow>
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) return null
  const number = (entry: unknown) => (typeof entry === 'number' && Number.isFinite(entry) ? entry : null)
  return { usedPercent, windowDurationMins: number(windowDurationMins), resetsAt: number(resetsAt) }
}

/** The fields of a snapshot Mousse reads, so nothing else Codex reports is written to disk. */
function savedSnapshot(snapshot: RateLimitSnapshot): RateLimitSnapshot {
  const reached = snapshot.rateLimitReachedType
  const plan = snapshot.planType
  const resets = trimResetCredits(snapshot.rateLimitResetCredits)
  return {
    primary: savedWindow(snapshot.primary),
    secondary: savedWindow(snapshot.secondary),
    ...(typeof reached === 'string' || reached === null ? { rateLimitReachedType: reached } : {}),
    ...(typeof plan === 'string' && /^[a-z_]{1,32}$/i.test(plan) ? { planType: plan } : {}),
    ...(resets ? { rateLimitResetCredits: resets } : {})
  }
}

function savedLimits(value: unknown): SavedLimits | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { snapshot, at, account } = value as Partial<SavedLimits>
  if (!snapshot || typeof snapshot !== 'object' || typeof at !== 'number' || !Number.isFinite(at) || typeof account !== 'string' || !account) return undefined
  return { snapshot: savedSnapshot(snapshot), at, account }
}

/** How often a turn's limit updates are written to disk; every one is kept in memory, and the next save writes the latest. */
const LIMITS_SAVE_MS = 60_000

/** An account check's answer: `label`/`subject` override what `account()` derives from plan and email. */
export type CodexAccountReading =
  | { kind: 'signed_in'; planType: string; email: string | null; label?: string; subject?: string }
  | { kind: 'signed_out'; message: string }
  | { kind: 'error'; message: string }

export type { CodexStatus }

/** Where the account the app-server runs as is read from, instead of `account/read`. */
export interface CodexAccountSource {
  read(signal?: AbortSignal): Promise<CodexAccountReading>
}

/** Where the models are listed from, instead of `model/list`. */
export interface CodexModelSource {
  list(signal?: AbortSignal): Promise<LlmModelOption[]>
}

/** What one app-server launch adds, and what ends with that process. */
export interface CodexLaunchExtras {
  /** Appended after the stored launch args. */
  args: string[]
  env?: Record<string, string>
  /**
   * Called once, when that process has actually exited (or never started). A closed or lost
   * connection is not enough: the process may still run, with whatever it cached.
   */
  onExit(): void
}

/**
 * How one Codex instance runs. Every field is optional: without them the service is the built-in
 * instance (the terminal sign-in, `<profileHome>/providers/codex`, `account/read`, `model/list`).
 */
export interface CodexServiceOptions {
  /** Mousse's state for this instance (settings, saved threads, standalone workspaces). */
  dir?: string
  /** The app-server's environment before the stored launch variables. */
  env?: () => NodeJS.ProcessEnv
  clientInfo?: { name: string; title: string }
  /** The provider every thread runs on, pinned in the request, the config layer and the response check. */
  modelProvider?: string
  /** Runs before each app-server launch. A rejection fails that launch. */
  prepareLaunch?: (signal?: AbortSignal) => Promise<CodexLaunchExtras>
  account?: CodexAccountSource
  models?: CodexModelSource
  /**
   * The executable, extra `app-server` args and variables: the instance config's (the gateway's).
   * Without it Codex runs as found, with none.
   */
  launch?: () => StoredCliConfig
  /**
   * The entry's telemetry switch (Settings → Providers): variables set last on every process, and
   * `app-server` arguments added after every other. Read at each start.
   */
  telemetry?: () => { env?: Readonly<Record<string, string>>; args?: readonly string[] } | undefined
  /** Signed out in Mousse (the instance config's flag, the gateway's); default false. */
  signedOut?: () => boolean
  /** Saves an executable path entered at sign-in to the instance config (the gateway's `configure`). */
  saveLaunch?: (patch: CliProviderConfigPatch) => Promise<void>
  /**
   * For an instance with a home of its own: the sentence that tells the user how to sign it in, used
   * in every message about the sign-in. Without it the messages tell the user to run plain `codex
   * login`, which would sign in their own home instead of this one.
   */
  ownSignIn?: string
  /**
   * The model provider the person agreed to for this entry (`InstanceConfig.modelRoute`), read at
   * each launch, check and thread start; absent = ChatGPT. Not for a service with its own
   * `modelProvider` (the managed entry).
   */
  modelRoute?: () => CodexModelRoute | undefined
  /** Whether single requests run directly without an app-server turn (managed entries set this so cached `oneShot: false` flags are stripped). */
  directOneShots?: boolean
}

/** A turn Codex ended as failed, with what it said about why. The message is redacted. */
export class CodexTurnFailure extends Error {
  readonly codexErrorInfo: TurnError['codexErrorInfo']
  readonly additionalDetails: string | null
  readonly httpStatus?: number

  constructor(message: string, error: TurnError | undefined) {
    super(message)
    this.name = 'CodexTurnFailure'
    this.codexErrorInfo = error?.codexErrorInfo ?? null
    this.additionalDetails = typeof error?.additionalDetails === 'string' ? error.additionalDetails : null
    const status = codexHttpStatus(error?.codexErrorInfo)
    if (status !== undefined) this.httpStatus = status
  }
}

export type CodexServiceDependencies = {
  /** Starts the app-server process; tests and the replay kit substitute it. */
  launch?: (launch: CodexLaunch) => CodexProcess
  /** A custom route's token broker and helper command (tests); default the process's broker and `mousse-cli`. */
  tokenBroker?: ChatGptTokenBroker
  tokenHelper?: (endpoint: string, leaseId: string) => CliCommand
  /** A custom route's key check (tests). */
  fetch?: typeof fetch
  /** Overrides the PATH lookup (tests). */
  findBinary?: () => string | undefined
  /** The platform Codex starts and a bot's sandbox is set up for (`codexProgram`, `codexBotSandbox`; tests). */
  platform?: NodeJS.Platform
  /** Default per-request timeout (initialize, account/read, thread/start ...). */
  requestTimeoutMs?: number
  /** Overrides both idle-close delays (tests). */
  idleCloseMs?: number
  /** Overrides how long a completed delegated child thread stays loaded before `thread/unsubscribe` (tests). */
  delegateUnloadMs?: number
  /** Overrides how long native helpers may be silent / hold a chat open (tests). */
  helperIdleCapMs?: number
  helperPinCapMs?: number
  /** Overrides how long a Codex `willRetry: true` wait may sit silent before Mousse interrupts it (tests). */
  retryRateLimitTimeoutMs?: number
  retryWaitTimeoutMs?: number
  /** Overrides how long a sweep keeps stopping the helpers (tests). */
  helperSweepMs?: number
  /** Overrides the waits of the helper tree (tests). */
  helperTiming?: Partial<TreeTiming>
  /** `codex --version` lookups (tests). */
  versions?: CliVersionCache
  /**
   * How `stopAll` ends a process (tests): after a normal close, the wait before the whole tree is
   * killed, then the wait for its exit before `stopAll` gives up and rejects.
   */
  stopTiming?: { killAfterMs?: number; exitDeadlineMs?: number }
  /** Kills a process and everything it started, settling once the kill has landed (tests substitute it; it may throw). */
  killTree?: (process: CodexProcess) => void | Promise<void>
  /** How long Stop gives Codex to end a thread's running commands while it reads the process list (tests). */
  stopGraceMs?: number
  /** Kills the processes below `roots` running one of `commands` (`stopCommandProcesses`; tests substitute it). */
  stopCommands?: typeof stopCommandProcesses
  /** Reads every running process for a Stop (`listProcesses`; tests substitute it). */
  listProcesses?: typeof listProcesses
  /** How long a stopped `/compact` waits for Codex to end its compaction turn (tests). */
  compactSettleMs?: number
  /** The transport of a direct one-shot (`runCodexDirectOneShot`; tests substitute it). */
  directStream?: CodexDirectStream
  /** The transport of a direct OpenAI Responses one-shot (`runCodexResponsesOneShot`, used for custom routes; tests substitute it). */
  responsesStream?: CodexResponsesStream
  /** Test seam: where a direct one-shot is sent (default the ChatGPT backend, `CHATGPT_CODEX_BASE_URL`). */
  directBaseUrl?: string
  /** How long the browser sign-in may take before it is cancelled (default `CODEX_BROWSER_SIGN_IN_TIMEOUT_MS`; tests). */
  signInTimeoutMs?: number
}

/** Where the user's own Codex is signed in now: from Mousse (its browser sign-in), never a terminal first. */
const CODEX_SIGN_IN_HINT = 'Sign in from Settings → Providers.'

/** How long Codex's browser sign-in (`account/login/start`) may take before Mousse cancels it. */
export const CODEX_BROWSER_SIGN_IN_TIMEOUT_MS = 15 * 60_000

/**
 * Whether a refused `account/login/start` means this Codex has no such method (an older app-server):
 * a JSON-RPC method-not-found, or the invalid request serde reports for an unknown method name.
 */
function loginMethodMissing(error: unknown): boolean {
  if (!(error instanceof CodexRpcError)) return false
  if (error.code === RPC_METHOD_NOT_FOUND) return true
  // -32602 (invalid params): an older Codex that has the method, but not the sign-in type asked for.
  return (error.code === RPC_INVALID_REQUEST || error.code === -32602) && /unknown (?:variant|method)|not (?:found|supported)|unsupported/i.test(error.message)
}

/** Codex's answer to a device code sign-in (`chatgptDeviceCode`): its id, the page and the one-time code. */
function isDeviceCodeLogin(started: LoginAccountResponse): started is Extract<LoginAccountResponse, { type: 'chatgptDeviceCode' }> {
  const answer = started as { type?: unknown; loginId?: unknown; verificationUrl?: unknown; userCode?: unknown }
  return answer.type === 'chatgptDeviceCode' && typeof answer.loginId === 'string' &&
    typeof answer.verificationUrl === 'string' && /^https:\/\//.test(answer.verificationUrl) &&
    typeof answer.userCode === 'string' && answer.userCode.length > 0 && answer.userCode.length <= 64
}

/** `stopAll`: a closed process gets this long before its tree is killed. */
export const CODEX_STOP_KILL_AFTER_MS = 3_000
/** `stopAll`: after the tree kill, how long the exit may take before the stop fails. */
export const CODEX_STOP_EXIT_DEADLINE_MS = 5_000

/** How long deleting a thread's sessions waits for Codex to start before their files go without it. */
const CODEX_DELETE_CONNECT_MS = 15_000

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Codex did not start within ${ms / 1000} s`)), ms)
    timer.unref?.()
    promise.then((value) => { clearTimeout(timer); resolve(value) }, (error: unknown) => { clearTimeout(timer); reject(error) })
  })
}

/** `thread/delete` of an ephemeral thread the app-server still holds: it was never written, so nothing is on disk. */
function notPersistedCodexThread(error: unknown): boolean {
  return error instanceof CodexRpcError && error.code === -32600 && /\bnot persisted\b/i.test(error.message)
}

function missingCodexThread(error: unknown): boolean {
  return error instanceof CodexRpcError && error.code === -32600 && /^(?:no rollout found for thread id\b|thread not found:)/i.test(error.message)
}

/** The ChatGPT workspace named by the access token the app-server actually holds. */
function chatGptTokenWorkspace(token: string): string | undefined {
  const parts = token.split('.')
  if (parts.length !== 3 || !parts[1]) return undefined
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      'https://api.openai.com/auth'?: { chatgpt_account_id?: unknown }
    }
    const workspace = claims['https://api.openai.com/auth']?.chatgpt_account_id
    return typeof workspace === 'string' && workspace.trim() ? workspace : undefined
  } catch {
    return undefined
  }
}

interface TerminalAuth {
  home: string
  atLaunch: TerminalAuthState
  fileStore: Promise<boolean>
  coldOnly?: boolean
  admitted?: boolean
}

class TerminalCredentialsChanged extends Error {
  constructor() { super('The Codex terminal sign-in changed. Try again.') }
}

interface LoadedCodexThread {
  mcpToken: string | null
  relayKey: string | null
  cwd: string
  childKey: string
  instructionsHash?: string
  /** True when the thread is a delegated child: unloaded early when idle and evicted first under cap pressure. */
  delegated?: boolean
  /** Unloads a completed delegated child thread after `DELEGATE_IDLE_CLOSE_MS` idle, preserving its saved session. */
  idleUnload?: ReturnType<typeof setTimeout>
}

interface CodexApp {
  conn: CodexConnection
  ready: Promise<CodexConnection>
  /** The account this process last reported (`accountSubject`): its loaded threads were opened under it. */
  subject?: string
  threadOwner?: string
  accountRevision: number
  verifiedAccountRevision?: number
  terminal?: TerminalAuth
  /** The model route this process was launched for (`routeKey`); another one now retires it. */
  route: string
  /** A thread opened without reusable configuration, possibly without an id. */
  recycleRequired: boolean
  threadUsers: Set<Set<string>>
  opening: Set<Set<string>>
  unloading: Map<string, Promise<void>>
  capacityWaiters: Set<() => void>
  generation: number
  /** What this process last said about every thread (a broadcast, whichever thread a run holds). */
  statuses: ThreadStatuses
  /**
   * Whether this process lists a thread's descendants by ancestor (`thread/list`, experimental); unset
   * until the capability probe has answered. `off` is final for the process: master's direct-helper tracking.
   */
  tree?: 'on' | 'off'
  treeProbe?: Promise<void>
}

/** A launched app-server, tracked from spawn to its actual exit. */
interface LiveProcess {
  process: CodexProcess
  conn: CodexConnection
  exited: Promise<void>
  done: boolean
}

function defaultKillTree(process: CodexProcess): Promise<void> {
  if (process.pid) return killTree(process as unknown as ChildProcess)
  process.kill('SIGKILL')
  return Promise.resolve()
}

export type CodexToolEvent = ProviderToolEvent

/** A rate-limit snapshot's windows as `ProviderMetrics.quota` names them; undefined when it has none. */
export function quotaOf(snapshot: RateLimitSnapshot | undefined): PlanWindowUse[] | undefined {
  if (!snapshot) return undefined
  const windows = (['primary', 'secondary'] as const).flatMap((kind) => {
    const window = snapshot[kind]
    if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) return []
    return [{ kind, usedPercent: window.usedPercent, ...(typeof window.resetsAt === 'number' ? { resetsAt: window.resetsAt } : {}) }]
  })
  return windows.length ? windows : undefined
}

export interface CodexTurnUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  totalTokens: number
  /** Reasoning tokens, a subset of `output`. */
  reasoning: number
  /** Prompt side of the last model call (the thread's context size) and the model's window. */
  context?: { input: number; cacheRead: number; cacheWrite: number; contextWindow?: number }
  /** The plan's usage windows of the latest rate-limit snapshot the server reported while the run was open. */
  quota?: PlanWindowUse[]
  /** The model requests the run made: the token updates whose thread total grew. */
  requests?: number
}

export type CodexChatInput = {
  /**
   * What a chat that ends in an error or a Stop used before it ended (the token updates of its turns so far), once, just
   * before it throws: those requests were made and are spent. A chat that returns carries its usage in its result
   * (`CodexChatResult.usage`) instead, never both.
   */
  onUnreturnedUsage?(usage: CodexTurnUsage): void
  threadId: string
  /** Provider instance running the turn; a saved Codex thread resumes only on the same instance. */
  instanceId?: string
  cwd: string
  model: string
  prompt: string
  /** Prefixed to the prompt: the turn's skills, mode, applet catalogue and usable Mousse tools. */
  turnPreamble?: string
  /** Immutable head entry ID before this turn; matched against `saved.headEntryId`. */
  headEntryId?: string | null
  /** The turn goes on in the Codex thread its failed request ran in (`TurnInput.continuesFailedRequest`), whatever `headEntryId` says. */
  continuesFailedRequest?: true
  /** Bounded prior turns; injected as a preamble when no matching Codex thread is resumed. */
  history?: string
  /** `TurnBridge.replacement`: read when no matching Codex thread is resumed, in place of `turnPreamble` and `history`. */
  replacement?(): TurnReplacement
  images?: ChatImageAttachment[]
  signal?: AbortSignal
  /**
   * The thread's permission mode for this turn; absent reads as the default (`accept_edits`). It
   * sets Codex's approval policy and sandbox (`codexTurnPolicy`) and decides which approvals Mousse
   * answers without asking.
   */
  permissionMode?: PermissionMode
  /** Set for a delegated child's turns (first and resumed); see `codexTurnPolicy`. */
  child?: ChildTurnPolicy
  /** The Mousse MCP server for this run (SPEC §15.2); null attaches none. */
  mcp?: McpAttachment | null
  /**
   * Codex developer instructions for a new, resumed or forked thread (SPEC §15.3). A loaded thread
   * that continues with other instructions gets the new text in that turn's prompt.
   */
  developerInstructions?: string
  /**
   * `never`: every command and file change that needs approval is declined, and every question to
   * the user refused, without asking (`RunPolicy.approvals`).
   */
  approvals?: 'never'
  /**
   * A bot's turn: it runs in Codex's asking mode (`codexTurnPolicy` for Ask, whatever
   * `permissionMode` says), with the user's own MCP servers switched off, and every approval Codex
   * raises is answered by this authority (`botApprovals.ts`). Questions to the user are refused.
   * Its `tools`, `workspace` and `sandbox` set what its commands run with (`codexBotSandbox`): with "run commands", in
   * the sandbox over its own folders while it holds the bot, without one while the owner turned it off, and no command
   * tool at all while it can't start (or no sandbox is given). A sandbox that fails to start for real is reported to
   * `sandbox.startFailed`.
   */
  bot?: Pick<BotAuthority, 'check'> & Partial<Pick<BotAuthority, 'tools' | 'workspace' | 'appTools' | 'sandbox' | 'lane' | 'allSkills'>>
  /** Codex writes no rollout of the thread, and it is not kept to be resumed (`TurnInput.unwritten`). */
  unwritten?: true
  onText: (text: string) => void
  onThinking?: (text: string) => void
  /** The run put `sep` into the cumulative text at `atOffset` (between two messages): not the model's words. */
  onTextSeparator?: (atOffset: number, sep: string) => void
  /** As `onTextSeparator`, for the cumulative thinking (between two reasoning summaries). */
  onThinkingSeparator?: (atOffset: number, sep: string) => void
  onTool?: (event: CodexToolEvent) => void
  /**
   * Every `item/started` and `item/completed` notification of a tool item, as the server sent it
   * (never the completions `closeTools` adds for rows left open): the drained-turn proof of the
   * turn's Mousse MCP calls.
   */
  onToolNotification?: (event: { phase: 'start' | 'complete'; callId: string; toolName?: string }) => void
  onLineEdits?: (lines: number) => void
  /** Codex compacts the thread inside the turn (its `contextCompaction` item), as `TurnSink.compaction` takes it. */
  onCompaction?: (phase: 'start' | 'complete' | 'failed') => void
  /** The server retries a failed model call itself (`error` with `willRetry`). */
  onRetry?: (attempt: number, detail?: CodexRetryDetail) => void
  /** The Codex thread (and, once known, turn) serving this chat. */
  onSession?: (session: { codexThreadId: string; turnId?: string }) => void
  /** `AdapterHost.prepareImages`, applied to steer images right before they are sent. */
  prepareImages?: PrepareImages
  /**
   * The turn's queued messages (`TurnControl.delivery`): into the open server turn by `turn/steer` (read once its
   * `userMessage` item starts, matched by `clientUserMessageId`), or carried by the next `turn/start` of the run.
   */
  delivery?: TurnDeliveryPort
  /** A batch is read: the reply's rows split there. */
  onSteerRead?: (cut?: boolean) => void
  /** The server accepted another turn of the run. */
  onProviderTurn?: () => void
  /** A person is asked about the call `callId` (an approval or a question); false once it is answered. */
  onToolAwaiting?: (callId: string, waiting: boolean) => void
  /** Liveness while the turn only waits for the native helpers it started. */
  onHeartbeat?: () => void
}

/** A batch of queued messages the turn took (`TurnDelivery.offer`), with its images, by its token. */
interface DrainedSteer {
  text: string
  token: string
  images?: ChatImageAttachment[]
}

/** The images Codex takes: JPEG, PNG, GIF or WebP within the per-image size (`shared/imageLimits.ts`). */
function codexTakesImage(image: ChatImageAttachment): boolean {
  return providerTakesImage(image)
}

function codexImageInput(image: ChatImageAttachment): UserInput {
  return { type: 'image', url: `data:${image.mimeType};base64,${image.data}` }
}

/**
 * Steers as Codex input: their text, one per line, then their images. An image Codex does not take is left out with a
 * warning: the text still goes in now, and the transcript keeps the image.
 */
async function steerInput(entries: readonly DrainedSteer[], prepare: PrepareImages | undefined): Promise<UserInput[]> {
  const images = await prepareSteerImages(prepare, entries.flatMap((entry) => entry.images ?? []))
  const taken = images.filter(codexTakesImage)
  if (taken.length < images.length) console.warn('[codex] a steer image Codex does not take was left out', { left: images.length - taken.length })
  return [textInput(entries.map((entry) => entry.text).join('\n')), ...taken.map(codexImageInput)]
}

export interface CodexChatResult {
  text: string
  codexThreadId: string
  /** The saved thread could not be resumed and the turn ran in a new one (`ProviderMetrics.resumeLost`). */
  resumeLost?: true
  turnId: string
  /** The model Codex ran (resolves `default`). */
  model: string
  usage?: CodexTurnUsage
}

/**
 * The environment of the app-server process of the built-in entry. It reuses the terminal sign-in:
 * `CODEX_HOME` is not set here (an inherited one is kept, as the terminal `codex` would use it), so
 * `~/.codex` and its ChatGPT tokens are shared. An entry with a home of its own sets it before this
 * runs (`harness/env.ts` `ownedLaunchEnv`). API keys and OpenAI routing variables are always removed so a
 * turn can never bill an API key instead of the subscription, and variables a parent Codex
 * session sets for its own sandbox do not leak in.
 */
export function codexEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...source }
  for (const key of Object.keys(env)) {
    if (
      /^(OPENAI_|AZURE_OPENAI_|CODEX_SANDBOX)/.test(key) ||
      ['CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'CODEX_THREAD_ID', 'ELECTRON_RUN_AS_NODE'].includes(key)
    )
      delete env[key]
  }
  return env
}

/** Codex on PATH or in the standalone installer's directory. */
export function findCodexBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return findOnPath(cliNames('codex'), { env, searchPath: codexStandalonePaths(env) })
}

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex')

/** A bot thread's saved fingerprint of the system text it was opened with (`SavedThread.instructionsHash`). */
const botInstructionsKey = (input: Pick<CodexChatInput, 'bot' | 'developerInstructions'>): { instructionsHash?: string } =>
  input.bot && input.developerInstructions ? { instructionsHash: sha256Hex(input.developerInstructions).slice(0, 32) } : {}

/**
 * What the account check says. `ownSignIn` is the instruction for an instance with a home of its own
 * (`CodexServiceOptions.ownSignIn`): plain `codex login` there would sign in the user's own home.
 */
function classifyAccount(response: AccountReadResponse, ownSignIn?: string): AccountProbe {
  const account = response.account
  if (account?.type === 'chatgpt') return { kind: 'signed_in', planType: account.planType, email: account.email }
  if (account)
    return {
      kind: 'signed_out',
      message: ownSignIn
        ? `This account's Codex is signed in without a ChatGPT account. Mousse only uses a ChatGPT sign-in, so turns never bill an API key. ${ownSignIn}`
        : `Codex is signed in without a ChatGPT account. Mousse only uses a ChatGPT sign-in, so turns never bill an API key. ${CODEX_SIGN_IN_HINT}`
    }
  return {
    kind: 'signed_out',
    message: ownSignIn ? `This account is not signed in. ${ownSignIn}` : `Codex is not signed in. ${CODEX_SIGN_IN_HINT}`
  }
}

function usageDelta(start: TokenUsageBreakdown, end: TokenUsageBreakdown): TokenUsageBreakdown {
  const keys: Array<keyof TokenUsageBreakdown> = [
    'totalTokens',
    'inputTokens',
    'cachedInputTokens',
    'cacheWriteInputTokens',
    'outputTokens',
    'reasoningOutputTokens'
  ]
  return Object.fromEntries(keys.map((key) => [key, Math.max(0, (end[key] ?? 0) - (start[key] ?? 0))])) as unknown as TokenUsageBreakdown
}

/** Codex reports input including cached tokens; Mousse counts uncached input separately. */
function promptSide(usage: TokenUsageBreakdown): { input: number; cacheRead: number; cacheWrite: number } {
  const cacheRead = usage.cachedInputTokens ?? 0
  const cacheWrite = usage.cacheWriteInputTokens ?? 0
  return { input: Math.max(0, (usage.inputTokens ?? 0) - cacheRead - cacheWrite), cacheRead, cacheWrite }
}

/** A call that is open on the timeline. */
interface OpenCall {
  callId: string
  title: string
  toolName?: string
  /** A bot's `use_tool` call: the tool it runs, so its closing event says it too. */
  useToolTarget?: string
  /** The turn's plan: it has no completion of its own. */
  plan?: boolean
  /** The helper thread a `subagent` row stands for. */
  helper?: string
}

/** The current episode of a native helper's work. */
interface HelperRow {
  callId: string
  episode: number
  open: boolean
  description?: string
  agentType?: string
}

/** One Mousse chat on one Codex thread: the turns it starts and what they stream. */
class TurnRun {
  turnId: string | undefined
  /** The current Codex turn settled (any status). */
  private settle?: { resolve: (turn: CodexTurn) => void; reject: (error: unknown) => void }
  private readonly order: string[] = []
  /** A turn/steer would discard this visible item until Codex reports item/completed. */
  writingReply?: string
  private readonly parts = new Map<string, string>()
  private thinking = ''
  /** The reasoning summary part (`itemId:summaryIndex`) the last summary delta belonged to. */
  private lastReasoningKey: string | undefined
  private readonly items = new Map<string, ThreadItem>()
  /** The compaction Codex runs now, by its item id. */
  private compacting: string | undefined
  /** Compactions reported complete: a repeated event is not another one. */
  private readonly compacted = new Set<string>()
  /** Calls open on the timeline, by the call id the timeline knows: what closing one needs. */
  private readonly openTools = new Map<string, OpenCall>()
  /** One row per native helper thread (and per episode of work it is sent), by helper thread id. */
  private readonly helperRows = new Map<string, HelperRow>()
  /** Helpers named by more work before the tracker lists them as running: their row opens when they do. */
  private readonly awaitingWork = new Set<string>()
  /** Turns whose plan row was opened (a plan row is never reopened once it ended). */
  private readonly plans = new Set<string>()
  private usageStart: TokenUsageBreakdown | undefined
  private usageEnd: { total: TokenUsageBreakdown; last: TokenUsageBreakdown; window: number | null } | undefined
  /** Token updates whose thread total grew: one per model response (a rate-limit update repeats the total unchanged). */
  private requests = 0
  private retries = 0
  /** Active timer bounding a silent Codex `willRetry: true` wait (e.g. an 8-minute `Retry-After` sleep). */
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  /** Fallback grace timer if Codex does not emit `turn/completed` promptly after a retry-abort `turn/interrupt`. */
  private retryAbortGraceTimer: ReturnType<typeof setTimeout> | undefined
  /** Set when Mousse aborts a non-recoverable or timed-out Codex retry wait so the turn fails with that error. */
  retryAbort: { error: TurnError; reason: 'non_recoverable' | 'cooldown_timeout'; timedOutMs?: number; status?: number } | undefined
  /** The last `error` notification Codex gave up on (`willRetry: false`). */
  lastError: TurnError | undefined
  /** The account's latest rate-limit snapshot the server reported while this run was open. */
  rateLimits: RateLimitSnapshot | undefined
  interruptRequested = false
  /** A `turn/start` is on its way; its turn id is not known yet. */
  startInFlight = false
  /** A turn of this run is running: one Mousse started, or one the server started and the run adopted. */
  turnOpen = false
  /** The run waits for its helpers: a turn the server starts on its own is adopted. */
  holding = false
  /** The helpers of this thread as the server lists them; set once the run first waits for them (tree mode). */
  tree: HelperTree | undefined
  /** Set once the run is being stopped: interrupting everything under the thread, then releasing it. */
  sweeping: Promise<void> | undefined
  /** The turn Stop interrupted itself (the sweep's first round does not send it again). */
  stopInterrupt: string | undefined
  /** The app-server process this run talks to; a sweep never reaches into a replacement process. */
  conn: CodexConnection | undefined
  /** The chat's timing (`codexTurnTiming.ts`): its first item is marked here. */
  timing?: CodexTurnTiming
  /** A turn the server started on its own while the run waited for its helpers. */
  private adoptedTurn: string | undefined
  /** An adopted turn that ended `failed` or `interrupted`: the run fails with it. */
  adoptedFailure: CodexTurn | undefined
  private adoptedFailureWaiters: Array<() => void> = []
  /** The run has interrupted its own thread (Stop, a cap or a failure sweep): an `interrupted` turn is then expected. */
  selfInterrupted = false
  /** Turns a person's steer cut (`turn/interrupt` for a steer): their `interrupted` end is expected, never a failure. */
  readonly cutTurns = new Set<string>()
  /** A steered message's `userMessage` item started (its `clientId`): the turn read it. */
  onUserMessage?: (clientId: string) => void
  /** A turn the run adopted ended while the run waits for its helpers. */
  onAdoptedEnd?: () => void
  /** The chat returned; late events only settle the turn and reach nobody. */
  private muted = false
  private readonly questionsDone = new AbortController()
  /** Ends this run's pending questions: the turn stopped, ended, or lost its process. */
  readonly questionSignal: AbortSignal
  private readonly completedTurns = new Map<string, CodexTurn>()
  private idleWaiters: Array<() => void> = []
  private activityWaiters: Array<() => void> = []
  /** Resolves once the run is released: settled on the server, or the process died. */
  readonly finished: Promise<void>
  /** Codex's own subagents this turn started; they outlive the parent's turn unless Mousse waits for them. */
  readonly helpers: NativeHelpers
  /**
   * Runs `fn` in the async context of the chat that made this run. The process serves every thread, and its output
   * arrives in the context of the chat that started it: this run's events must not run as that other chat's.
   */
  readonly inScope = AsyncLocalStorage.snapshot()
  private finish!: () => void

  constructor(
    readonly codexThreadId: string,
    readonly mousseThreadId: string,
    readonly signal: AbortSignal,
    private readonly input: CodexChatInput,
    stray?: (threadId: string) => StrayThread | undefined,
    private readonly retryOptions?: {
      rateLimitTimeoutMs: number
      waitTimeoutMs: number
      onAbort: (turnId: string | undefined) => void
    }
  ) {
    this.helpers = new NativeHelpers(stray)
    this.finished = new Promise((done) => (this.finish = done))
    this.questionSignal = AbortSignal.any([signal, this.questionsDone.signal])
  }

  /** Clears only the in-flight retry wait watchdog; keeps any retry-abort fallback timer alive until the turn settles. */
  clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
  }

  clearRetryTimers(): void {
    this.clearRetryTimer()
    if (this.retryAbortGraceTimer) {
      clearTimeout(this.retryAbortGraceTimer)
      this.retryAbortGraceTimer = undefined
    }
  }

  /** Unblocks `nextCompletion` after a short grace if Codex does not answer a retry-abort interrupt with `turn/completed`. */
  scheduleRetryAbortFallback(turnId: string, delayMs = 1_000): void {
    if (this.retryAbortGraceTimer) clearTimeout(this.retryAbortGraceTimer)
    this.retryAbortGraceTimer = setTimeout(() => {
      this.retryAbortGraceTimer = undefined
      if (!this.settle) return
      const settle = this.settle
      this.settle = undefined
      settle.resolve({ id: turnId, status: 'interrupted', error: null })
    }, delayMs)
    this.retryAbortGraceTimer.unref?.()
  }

  cancelQuestions(): void {
    this.questionsDone.abort(new Error('The Codex turn ended'))
  }

  /** A person is asked about the call `callId`, or no longer (`CodexChatInput.onToolAwaiting`). */
  toolAwaiting(callId: string, waiting: boolean): void {
    this.input.onToolAwaiting?.(callId, waiting)
  }

  /** The directory this turn runs in. */
  get cwd(): string {
    return resolve(this.input.cwd)
  }

  /** A bot's turn's command sandbox (`BotAuthority.sandbox`), when it has one. */
  get botSandbox(): BotCommandSandbox | undefined {
    return this.input.bot?.sandbox
  }

  /** The bot's sandbox was reported failing to start in this run (`noteSandboxStart`): once is enough. */
  sandboxStartFailed = false

  /** A read-only (`shared`) delegated child: every command and file change is declined, never asked. */
  get readOnlyChild(): boolean {
    return this.input.child?.readOnly === true
  }

  /** The run refuses tools that need approval (`approvals: 'never'`): declined, never asked. */
  get refusesApprovals(): boolean {
    return this.input.approvals === 'never'
  }

  /** The thread's permission mode this turn runs in; a bot's turn always asks. */
  get permissionMode(): PermissionMode {
    return this.input.bot ? 'ask' : normalizePermissionMode(this.input.permissionMode)
  }

  /** A bot's turn: its approvals are answered by the bot's authority (`CodexChatInput.bot`). */
  get bot(): CodexChatInput['bot'] {
    return this.input.bot
  }

  get text(): string {
    return this.order.map((id) => this.parts.get(id) ?? '').filter(Boolean).join('\n\n')
  }

  /** Reports the text so far, after the blank lines `text` puts between messages (they are the run's, not the model's). */
  private publishText(): void {
    let offset = 0
    for (const id of this.order) {
      const part = this.parts.get(id) ?? ''
      if (!part) continue
      if (offset) {
        this.input.onTextSeparator?.(offset, '\n\n')
        offset += 2
      }
      offset += part.length
    }
    this.input.onText(this.text)
  }

  /** Waits for the next `turn/completed` of this thread. */
  nextCompletion(): Promise<CodexTurn> {
    return new Promise((resolveTurn, reject) => (this.settle = { resolve: resolveTurn, reject }))
  }

  mute(): void {
    this.clearRetryTimers()
    this.muted = true
  }

  fail(error: unknown): void {
    this.clearRetryTimers()
    this.helpers.close(error)
    this.cancelQuestions()
    this.settle?.reject(error)
    this.settle = undefined
    this.startInFlight = false
    this.wakeIdle(true)
    this.poke()
    this.finish()
  }

  settled(): void {
    this.finish()
  }

  /** The `turn/start` response named the turn Mousse's input went into (a running server turn takes it as a steer). */
  turnStarted(turn: CodexTurn): void {
    this.turnId = turn.id
    // The input was steered into a turn the run had adopted: that is Mousse's own turn now, and it settles the run.
    if (this.adoptedTurn === turn.id) this.adoptedTurn = undefined
    // A failure noted for an earlier adopted turn does not fail this one.
    if (this.adoptedFailure && this.adoptedFailure.id !== turn.id) this.adoptedFailure = undefined
    this.startInFlight = false
    // A `turn/completed` that came while the response was on its way was held back; only this turn settles the run.
    const done = this.completedTurns.get(turn.id)
    if (done) {
      this.settle?.resolve(done)
      this.settle = undefined
    }
    this.wakeIdle()
  }

  /** Resolves when an adopted turn has ended `failed` or `interrupted` (at once if one already has). */
  whenAdoptedFails(signal: AbortSignal): Promise<void> {
    if (this.adoptedFailure) return Promise.resolve()
    return new Promise((done) => {
      const finish = (): void => {
        signal.removeEventListener('abort', leave)
        done()
      }
      // The hold ended another way: the waiter goes with it.
      const leave = (): void => {
        const index = this.adoptedFailureWaiters.indexOf(finish)
        if (index !== -1) this.adoptedFailureWaiters.splice(index, 1)
      }
      this.adoptedFailureWaiters.push(finish)
      signal.addEventListener('abort', leave, { once: true })
    })
  }

  /** Something concerning this run happened; a sweep waiting for news looks again. */
  poke(): void {
    for (const waiter of this.activityWaiters.splice(0)) waiter()
  }

  /** Resolves after `ms`, on the next `poke`, or when `signal` aborts. */
  nextActivity(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve()
    return new Promise((done) => {
      const finish = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', finish)
        done()
      }
      const timer = setTimeout(finish, Math.max(0, ms))
      timer.unref?.()
      signal?.addEventListener('abort', finish, { once: true })
      this.activityWaiters.push(finish)
    })
  }

  /** The current Codex turn has already settled on the server. */
  turnCompleted(): boolean {
    return this.turnId !== undefined && this.completedTurns.has(this.turnId)
  }

  /** No Codex turn of this run is starting or running on the server. */
  isIdle(): boolean {
    return !this.startInFlight && (!this.turnId || this.completedTurns.has(this.turnId))
  }

  whenIdle(): Promise<void> {
    return this.isIdle() ? Promise.resolve() : new Promise((done) => this.idleWaiters.push(done))
  }

  wakeIdle(force = false): void {
    if (!force && !this.isIdle()) return
    for (const waiter of this.idleWaiters.splice(0)) waiter()
  }

  item(id: string): ThreadItem | undefined {
    return this.items.get(id)
  }

  usage(): CodexTurnUsage | undefined {
    if (!this.usageEnd) return undefined
    const turn = this.usageStart ? usageDelta(this.usageStart, this.usageEnd.total) : this.usageEnd.total
    const side = promptSide(turn)
    const context = promptSide(this.usageEnd.last)
    return {
      ...side,
      output: turn.outputTokens ?? 0,
      reasoning: turn.reasoningOutputTokens ?? 0,
      totalTokens: turn.totalTokens ?? 0,
      context: { ...context, ...(this.usageEnd.window ? { contextWindow: this.usageEnd.window } : {}) },
      ...(quotaOf(this.rateLimits) ? { quota: quotaOf(this.rateLimits)! } : {}),
      ...(this.requests ? { requests: this.requests } : {})
    }
  }

  /** Adds a closing note to the reply (after the Codex text), streamed like any other text. */
  addNote(note: string): void {
    const id = `mousse-note-${this.order.length}`
    this.order.push(id)
    this.parts.set(id, note)
    this.publishText()
  }

  /**
   * Ends every call Codex never reported a result for, so no row outlives its turn and none ends as done
   * by default: `stop` (the turn was stopped or failed) closes every row as stopped, helpers and the plan
   * included, even a helper that settled just before the abort was seen. `no_result` (the turn settled and
   * the call has no result) closes a call as `No result reported`, except the plan (it has no completion of
   * its own) and a helper the run waited for and the tracker no longer lists as running.
   */
  closeTools(reason: 'stop' | 'no_result'): void {
    const running = new Set(this.helpers.running())
    for (const call of this.openTools.values()) {
      const done = reason === 'no_result' && (call.plan || (call.helper !== undefined && !running.has(call.helper)))
      this.input.onTool?.(closeEvent(call, done ? 'done' : reason))
    }
    this.openTools.clear()
    for (const row of this.helperRows.values()) row.open = false
  }

  /** A call opens on the timeline; `call` is what closing it later needs. */
  private openCall(event: ProviderToolEvent, extra: Pick<OpenCall, 'plan' | 'helper'> = {}): void {
    this.openTools.set(event.callId, {
      callId: event.callId,
      title: event.title,
      ...(event.toolName ? { toolName: event.toolName } : {}),
      ...(event.useToolTarget ? { useToolTarget: event.useToolTarget } : {}),
      ...extra
    })
    this.input.onTool?.(event)
  }

  /** Streamed output of a running command; a command that is not open (it ended, or never started) takes none. */
  private streamOutput(callId: string, delta: string): void {
    const open = this.openTools.get(callId)
    if (!open || !delta) return
    this.input.onTool?.({ phase: 'update', callId, title: open.title, ...(open.toolName ? { toolName: open.toolName } : {}), activity: { kind: 'command', output: delta } })
  }

  /** The turn's plan: one row per turn, opened by its first update, done when the turn completes. */
  private planUpdated(turnId: string, plan: unknown): void {
    const steps = planSteps(plan)
    if (!steps.length) return
    const callId = `plan:${turnId}`
    if (this.openTools.has(callId)) this.input.onTool?.(planUpdate(callId, steps))
    else if (!this.plans.has(turnId)) {
      this.plans.add(turnId)
      this.openCall(planStart(callId, steps), { plan: true })
    }
  }

  private finishPlan(turnId: string): void {
    const callId = `plan:${turnId}`
    const open = this.openTools.get(callId)
    if (!open) return
    this.openTools.delete(callId)
    this.input.onTool?.(closeEvent(open, 'done'))
  }

  // ---- native helpers ---------------------------------------------------------------------------

  /**
   * An item of this thread that names native helpers: a launch opens the helper's row (the item that
   * launched it only says so, it does not end it), a report of its end closes it, and the tracker then
   * says whether the helper runs again (more work after its row closed opens a new episode).
   */
  private noteHelperItem(item: ThreadItem): void {
    const note = helperNote(item)
    if (note) {
      for (const launched of note.launched) if (!launched.reuse) this.openHelper(launched.threadId, launched)
      for (const ended of note.ended) this.endHelper(ended.threadId, ended.outcome)
    }
    this.helpers.noteItem(item as never)
    if (!note) return
    // More work for a helper this run has no row for (one an earlier run launched) shows a row only once the
    // tracker says it runs: a helper that already ended has nothing to show.
    for (const launched of note.launched)
      if (launched.reuse) {
        if (this.helperRows.has(launched.threadId) || this.helpers.running().includes(launched.threadId)) this.openHelper(launched.threadId, launched, 'More work')
        else this.awaitingWork.add(launched.threadId)
      }
    for (const threadId of new Set([...note.launched, ...note.ended].map((entry) => entry.threadId))) this.syncHelper(threadId)
  }

  private openHelper(threadId: string, details: { description?: string; agentType?: string }, summary?: string): void {
    const row = this.helperRows.get(threadId)
    if (!row) {
      const callId = `helper:${threadId}`
      this.helperRows.set(threadId, { callId, episode: 1, open: true, ...details })
      this.openCall(helperStart(callId, threadId, { ...details, ...(summary ? { summary } : {}) }), { helper: threadId })
      return
    }
    // A second item naming a running helper can know more about it (the prompt, the model).
    const more = (details.description && !row.description) || (details.agentType && !row.agentType)
    if (!row.open || !more) return
    row.description ??= details.description
    row.agentType ??= details.agentType
    this.input.onTool?.(helperStart(row.callId, threadId, details))
  }

  /** Stop was requested (it may reach the turn's own handler a moment later), or the chat was aborted. */
  private stopRequested(): boolean {
    return this.interruptRequested || this.signal.aborted
  }

  private endHelper(threadId: string, how: HelperEnd): void {
    const row = this.helperRows.get(threadId)
    if (!row?.open) return
    row.open = false
    this.openTools.delete(row.callId)
    // Stop interrupts the helpers and their end can be reported before the abort reaches the turn's own
    // handler: a helper that ends once Stop was requested was stopped, whatever it reports.
    this.input.onTool?.(helperEnd(row.callId, how === 'done' && this.stopRequested() ? 'interrupted' : how))
  }

  /** Brings a helper's row in line with the tracker: closed when the helper stopped running, a new episode when it runs again. */
  private syncHelper(threadId: string): void {
    const row = this.helperRows.get(threadId)
    const running = this.helpers.running().includes(threadId)
    if (!row) {
      if (running && this.awaitingWork.delete(threadId)) this.openHelper(threadId, {}, 'More work')
      return
    }
    if (row.open && !running) this.endHelper(threadId, 'done')
    else if (!row.open && running) {
      const episode = row.episode + 1
      const callId = `helper:${threadId}#${episode}`
      Object.assign(row, { callId, episode, open: true })
      this.openCall(helperStart(callId, threadId, { ...(row.agentType ? { agentType: row.agentType } : {}), summary: 'More work' }), { helper: threadId })
    }
  }

  /**
   * A notification of a native helper's own thread (after the tracker read it): the helper's row follows
   * its turns, and its commands, patches and tool calls nest under the row. A muted run shows nothing.
   */
  helperNotification(threadId: string, notification: CodexNotification): void {
    if (this.muted) return
    const completed = notificationParams(notification, 'turn/completed')
    if (completed && completed.turn.status !== 'completed') {
      const how = completed.turn.status === 'interrupted' ? 'interrupted' : completed.turn.status === 'failed' ? 'failed' : undefined
      if (how) this.endHelper(threadId, how)
    }
    this.syncHelper(threadId)
    const parentCallId = this.helperRows.get(threadId)?.callId
    const output = notificationParams(notification, 'item/commandExecution/outputDelta')
    if (output) {
      this.streamOutput(`${threadId}:${output.itemId}`, output.delta)
      return
    }
    const started = notificationParams(notification, 'item/started')
    const finished = notificationParams(notification, 'item/completed')
    const item = (started ?? finished)?.item
    if (!item) return
    // Item ids are unique per thread only. A helper's own helpers show no rows, so their spawns stay out.
    const event = item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity' ? undefined : codexToolEvent(item, started ? 'start' : 'complete')
    if (!event) return
    const callId = `${threadId}:${item.id}`
    if (started) this.openCall({ ...event, callId, ...(parentCallId ? { parentCallId } : {}) })
    else if (this.openTools.delete(callId)) this.input.onTool?.({ ...event, callId })
  }

  /**
   * One `start` and one end for each `contextCompaction` item of the turn that runs. A late item of a turn that ended
   * neither starts nor ends one. Codex reports no end for a compaction that failed: the next item, or the turn's end, says it is over.
   */
  private observeCompaction(turnId: string, item: ThreadItem, done: boolean): void {
    if (turnId !== this.turnId || this.completedTurns.has(turnId)) return
    if (item.type !== 'contextCompaction') return this.compactionFailed()
    if (this.compacted.has(item.id)) return
    if (this.compacting !== item.id) {
      this.compactionFailed()
      this.compacting = item.id
      this.input.onCompaction?.('start')
    }
    if (!done) return
    this.compacting = undefined
    this.compacted.add(item.id)
    this.input.onCompaction?.('complete')
  }

  private compactionFailed(): void {
    if (this.compacting === undefined) return
    this.compacting = undefined
    this.input.onCompaction?.('failed')
  }

  handle(notification: CodexNotification): void {
    if (this.timing && notification.method.startsWith('item/')) this.timing.mark('firstOutput')
    const started = notificationParams(notification, 'turn/started')
    if (started) {
      if (this.holding && !this.startInFlight && !this.turnOpen && !this.muted) {
        // The server started a turn on its own (a helper's message woke the thread): it is this run's
        // turn now, so Stop interrupts it by id, a steer joins it, and the wait resumes after it.
        this.turnId = started.turn.id
        this.adoptedTurn = started.turn.id
        this.turnOpen = true
        // A turn of the run, as one Mousse starts.
        this.input.onProviderTurn?.()
      } else this.turnId ??= started.turn.id
      return
    }
    const completed = notificationParams(notification, 'turn/completed')
    if (completed) {
      if (!this.turnId || completed.turn.id === this.turnId) this.clearRetryTimers()
      // One a Stop cut is shown as stopped by the orchestrator. One a steer cut is over: what waits goes in next.
      if (!this.muted && completed.turn.id === this.turnId && !this.stopRequested()) this.compactionFailed()
      this.completedTurns.set(completed.turn.id, completed.turn)
      // A stopped or failed turn leaves its plan open for `closeTools`, which ends it as stopped.
      // Nor does a turn that completed after Stop was requested: Stop ends what it shows.
      if (!this.muted && completed.turn.status === 'completed' && !this.stopRequested()) this.finishPlan(completed.turn.id)
      if (this.adoptedTurn === completed.turn.id) {
        this.adoptedTurn = undefined
        // Mousse's own turn may be running by now; it keeps its turn open, and this one's end is not its news.
        const current = this.turnId === completed.turn.id
        if (current) this.turnOpen = false
        // An interruption this run asked for itself (a cap or a Stop sweep) is how the run ends, not a failure. A person's
        // steer that cut the adopted turn is not a failure either: the steer goes in as the next turn of the run.
        const failed = completed.turn.status === 'failed' || (completed.turn.status === 'interrupted' && !this.selfInterrupted && !this.cutTurns.has(completed.turn.id))
        // The adopted turn is over and none of its commands runs: what waits for a turn's end goes in now, as the next
        // turn of the run, rather than waiting for the helpers.
        if (current) this.onAdoptedEnd?.()
        if (current && !failed) void this.input.delivery?.atBoundary()
        if (current && failed) {
          this.adoptedFailure = completed.turn
          for (const waiter of this.adoptedFailureWaiters.splice(0)) waiter()
        }
      } else if (!this.startInFlight && (!this.turnId || completed.turn.id === this.turnId)) {
        // While a `turn/start` is on its way, any turn of the thread may complete: `turnStarted` settles.
        this.settle?.resolve(completed.turn)
        this.settle = undefined
      }
      this.wakeIdle()
      return
    }
    if (this.muted) return
    const delta = notificationParams(notification, 'item/agentMessage/delta')
    if (delta) {
      // An empty delta adds nothing to show.
      if (!delta.delta) return
      this.clearRetryTimer()
      this.retries = 0
      if (!this.parts.has(delta.itemId)) this.order.push(delta.itemId)
      if (this.bot?.lane === 'chat' && !this.writingReply && delta.delta.trim()) {
        this.writingReply = delta.itemId
        this.input.delivery?.writingReply?.(true)
      }
      this.parts.set(delta.itemId, (this.parts.get(delta.itemId) ?? '') + delta.delta)
      this.publishText()
      return
    }
    // Reasoning summaries only: raw reasoning text, when a model streams it too, would repeat them.
    const reasoning = notificationParams(notification, 'item/reasoning/summaryTextDelta')
    if (reasoning) {
      if (!reasoning.delta) return
      this.clearRetryTimer()
      this.retries = 0
      // Each reasoning item, and each summary part of one, is a paragraph of its own.
      const key = `${reasoning.itemId}:${reasoning.summaryIndex ?? 0}`
      if (this.lastReasoningKey !== key && this.thinking && !this.thinking.endsWith('\n\n')) {
        this.input.onThinkingSeparator?.(this.thinking.length, '\n\n')
        this.thinking += '\n\n'
      }
      this.lastReasoningKey = key
      this.thinking += reasoning.delta
      this.input.onThinking?.(this.thinking)
      return
    }
    const output = notificationParams(notification, 'item/commandExecution/outputDelta')
    if (output) {
      this.clearRetryTimer()
      this.streamOutput(output.itemId, output.delta)
      return
    }
    const plan = notificationParams(notification, 'turn/plan/updated')
    if (plan) {
      this.clearRetryTimer()
      this.planUpdated(plan.turnId, plan.plan)
      return
    }
    const itemStarted = notificationParams(notification, 'item/started')
    if (itemStarted) {
      const { item } = itemStarted
      if (item.type !== 'userMessage') {
        this.clearRetryTimer()
        this.retries = 0
      } else {
        // A steered message the turn read now (`turn/steer` `clientUserMessageId`).
        const clientId = (item as { clientId?: unknown }).clientId
        if (typeof clientId === 'string' && clientId) this.onUserMessage?.(clientId)
      }
      this.observeCompaction(itemStarted.turnId, item, false)
      this.noteHelperItem(item)
      this.items.set(item.id, item)
      if (item.type === 'agentMessage' && !this.parts.has(item.id)) {
        this.order.push(item.id)
        this.parts.set(item.id, (item as { text?: string }).text ?? '')
      }
      const event = codexToolEvent(item, 'start')
      if (event) {
        this.input.onToolNotification?.({ phase: 'start', callId: event.callId, toolName: event.toolName })
        this.openCall(event)
      }
      return
    }
    const itemCompleted = notificationParams(notification, 'item/completed')
    if (itemCompleted) {
      const { item } = itemCompleted
      if (item.type === 'contextCompaction') this.observeCompaction(itemCompleted.turnId, item, true)
      this.noteHelperItem(item)
      this.items.set(item.id, item)
      if (item.type === 'agentMessage') {
        const text = (item as { text?: string }).text ?? ''
        if (!this.parts.has(item.id)) this.order.push(item.id)
        if (this.parts.get(item.id) !== text) {
          this.parts.set(item.id, text)
          this.publishText()
        }
        if (this.writingReply === item.id) {
          this.writingReply = undefined
          this.input.delivery?.writingReply?.(false)
        }
      }
      const settled = codexToolEvent(item, 'complete')
      if (settled) this.input.onToolNotification?.({ phase: 'complete', callId: settled.callId, toolName: settled.toolName })
      if (settled && this.openTools.delete(item.id)) this.input.onTool?.(settled)
      if (item.type === 'fileChange' && (item as { status?: string }).status === 'completed') {
        const lines = editedLines(item)
        if (lines) this.input.onLineEdits?.(lines)
      }
      return
    }
    const usage = notificationParams(notification, 'thread/tokenUsage/updated')
    if (usage) {
      this.clearRetryTimer()
      const { total, last, modelContextWindow } = usage.tokenUsage
      // Baseline: the thread total before this chat's first model call.
      this.usageStart ??= usageDelta(last, total)
      if ((total.totalTokens ?? 0) > (this.usageEnd?.total.totalTokens ?? this.usageStart.totalTokens ?? 0)) this.requests++
      this.usageEnd = { total, last, window: modelContextWindow }
      return
    }
    const error = notificationParams(notification, 'error')
    if (error) {
      this.clearRetryTimer()
      if (!error.willRetry) {
        this.lastError = error.error
        return
      }
      if (this.retryAbort) return
      const parsed = codexRetryDetail(error.error, ++this.retries)
      if (isNonRecoverableCodexRetry(error.error)) {
        this.retryAbort = { error: concreteRetryError(error.error), reason: 'non_recoverable', ...(parsed.status !== undefined ? { status: parsed.status } : {}) }
        this.retryOptions?.onAbort(error.turnId || this.turnId)
        return
      }
      this.retries = parsed.attempt
      this.input.onRetry?.(parsed.attempt, parsed.detail)
      if (this.retryOptions) {
        const limitMs = parsed.status === 429 ? this.retryOptions.rateLimitTimeoutMs : this.retryOptions.waitTimeoutMs
        const abortTurnId = error.turnId || this.turnId
        this.retryTimer = setTimeout(() => {
          this.retryTimer = undefined
          if (this.muted || this.retryAbort || this.signal.aborted) return
          this.retryAbort = { error: concreteRetryError(error.error), reason: 'cooldown_timeout', timedOutMs: limitMs, ...(parsed.status !== undefined ? { status: parsed.status } : {}) }
          this.retryOptions?.onAbort(abortTurnId || this.turnId)
        }, limitMs)
        this.retryTimer.unref?.()
      }
    }
  }
}

/**
 * Codex as a Mousse provider through `codex app-server`, reusing the terminal sign-in
 * (`~/.codex`). One app-server process per profile, started on first use and closed when idle
 * (about 70 MB that would otherwise stay resident for the whole session). Each Mousse thread maps to a Codex thread, resumed while the canonical history it holds
 * matches; command, patch and user-input requests go to Mousse's question service. Disconnect
 * only clears Mousse's state: `account/logout` is never sent, so the terminal sign-in survives.
 */
/** The folder of the profile's own Codex service: its settings, and its folders for threads with no project. */
export function codexProviderDir(profileHome: string): string {
  return join(profileHome, 'providers', CODEX_PROVIDER_ID)
}

export class CodexProviderService {
  private readonly dir: string
  private readonly settingsPath: string
  private settings: Settings = {}
  private settingsError?: string
  /** Another service of this instance writes the settings now (its home changed); this one never writes them again. */
  private settingsFrozen = false
  private stopped = false
  private app?: CodexApp
  /** Bumped when the launch settings change; a process from an older generation is replaced once idle. */
  private launchGeneration = 0
  private authGeneration = 0
  private draining?: Promise<void>
  /** Set while the CLI's owner replaces its executable (`holdExecutable`): no process starts until it resolves. */
  private held?: { done: Promise<void>; release: () => void }
  private probeResult?: { at: number; result: AccountProbe }
  private probing?: Promise<void>
  private modelDiscoveryStarted = false
  /** Bumped by `clearModels`: a listing started before it is not saved. */
  private modelsEpoch = 0
  /** Model listings in flight; they keep the process open. */
  private listing = 0
  /** The plan limits as the process last reported them (a read, or a turn's update), for when a read fails. */
  private lastLimits?: SavedLimits
  /** When `settings.rateLimits` was last written to disk. */
  private limitsSavedAt = 0
  private idleClose?: { timer: ReturnType<typeof setTimeout>; at: number }
  /** Bumped by disconnect; a turn from an older scope does not save its thread. */
  private scope = 0
  /** Running chats by Codex thread id. */
  private readonly turns = new Map<string, TurnRun>()
  /**
   * Codex threads loaded in the current process, with the MCP token, MCP relay and cwd they were opened with.
   * Only cold opens (start, resume of an unloaded thread, fork) record an entry: Codex applies
   * config overrides when it loads a thread and ignores them on an already-loaded one.
   */
  private readonly strays = new Map<string, StrayThread>()
  /** Stops in progress by Mousse thread: the sweep that still interrupts a released chat's turn and helpers. */
  private readonly pendingSweeps = new Map<string, Promise<void>>()
  /** Helpers of finished chats that were told to stop before their turn id was known, with their Mousse thread. */
  private readonly orphans = new Map<NativeHelpers, string>()
  /** Mousse threads with a turn or command that did not confirm its end: it may run on in the shared process or beside it. */
  private readonly unproven = new Set<string>()
  /** The Codex package each app-server process runs (`codexPackageOf`), for a bot's profile. */
  private readonly packages = new WeakMap<CodexConnection, string | undefined>()
  /**
   * The rule folders of Codex's config layers as bot threads' setup read them (`readCodexUserSetup`), by the thread's
   * working folder (`codexFolderKey`): the system and user configs' folders and that folder's own trusted projects'
   * `.codex`. The newest `CODEX_BOT_RULE_FOLDERS_KEPT`.
   */
  private readonly botRuleFolders = new Map<string, string[]>()
  /** The system and user configs' rule folders, as the last bot thread's setup read them: the same for every bot. */
  private botSharedRuleFolders: string[] = []
  /** When each app-server was spawned and how long its spawn and `initialize` took (`CodexTurnTiming`). */
  private readonly launchTimes = new WeakMap<CodexConnection, CodexLaunchTiming>()
  private readonly loaded = new Map<string, LoadedCodexThread>()
  private readonly activeThreads = new Set<string>()
  /**
   * Codex threads compacting for `/compact`, by Codex thread id: the compaction's turn once Codex started it, and
   * its end, resolved by the compaction's `turn/completed`.
   */
  private readonly compactions = new Map<string, CompactionTurn>()
  /** One-shots running, by their ephemeral Codex thread: every notification of that thread goes to its handler. */
  private readonly oneShots = new Map<string, (notification: CodexNotification) => void>()
  private readonly controllers = new Set<AbortController>()
  /** Mousse MCP tokens handed to Codex; never echoed into errors or status messages. */
  private readonly secrets = new Set<string>()

  /** The provider without a model route: the service's own (`options.modelProvider`) or OpenAI's. */
  private readonly baseProvider: string
  /** The model route's last key check, for the account it ran as. */
  private keyCheck?: { subject: string; at: number; result: KeyCheck }
  /** A launch being prepared (`prepareLaunch`); callers arriving meanwhile share it. */
  private launching?: Promise<CodexConnection>
  /** Bumped by `stopAll`: a launch prepared before it never starts. */
  private launchEpoch = 0
  private readonly preparing = new Set<AbortController>()
  /** Every app-server this service started that has not exited yet, attached or not. */
  private readonly processes = new Set<LiveProcess>()
  /**
   * Commands Codex reported as started and not yet as ended, by Codex thread and item, with the Mousse
   * thread they run for (a helper's run for the thread that started the helper). Stop kills the ones
   * still running (`stopThread`).
   */
  private readonly runningCommands = new Map<string, { command: string; owner: string }>()
  /** Called whenever a command ends (`stopThread` waits on it). */
  private readonly commandWaiters = new Set<() => void>()

  constructor(
    private readonly profileHome: string,
    private readonly questions: UserQuestionService,
    private readonly dependencies: CodexServiceDependencies = {},
    private readonly options: CodexServiceOptions = {}
  ) {
    this.dir = options.dir ?? codexProviderDir(profileHome)
    this.baseProvider = options.modelProvider ?? CODEX_MODEL_PROVIDER
    this.settingsPath = join(this.dir, 'settings.json')
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.settingsPath, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
      this.settings = parsed as Settings
      this.lastLimits = savedLimits(this.settings.rateLimits)
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT')
        this.settingsError = `Mousse could not read this profile's Codex settings (${this.settingsPath}). Fix or remove the file, then recheck.`
    }
  }

  // -------------------------------------------------------------------------------------------
  // Model route (docs/plans/codex-own-provider.md)

  /** The provider every thread runs on now: Mousse's own table for an agreed route, else the service's. */
  private get modelProvider(): string {
    return this.options.modelRoute?.() ? CUSTOM_MODEL_PROVIDER : this.baseProvider
  }

  /** The agreed route as a comparable key ('' = none): a process launched for another one is retired. */
  private routeKey(): string {
    const route = this.options.modelRoute?.()
    return route ? JSON.stringify([route.table, route.baseUrl]) : ''
  }

  /** Whether this entry runs on a provider the person chose instead of ChatGPT. */
  customRoute(): boolean {
    return Boolean(this.options.modelRoute?.())
  }

  /** The route the person agreed to, as stored; undefined = ChatGPT. */
  agreedRoute(): CodexModelRoute | undefined {
    return this.options.modelRoute?.()
  }

  /** The Codex home this service's processes read: their `CODEX_HOME`, else `~/.codex`. */
  codexHome(): string {
    const env = this.environment()
    return env.CODEX_HOME ? resolve(this.dir, env.CODEX_HOME) : join(homedir(), '.codex')
  }

  /**
   * The route's account: its table read now, checked once per key with one request to the provider.
   * The subject is the address and key, one-way, so threads opened with another key aren't reused.
   */
  private async routeAccount(route: CodexModelRoute, signal?: AbortSignal): Promise<CodexAccountReading> {
    const read = routeTable(route, readCodexConfig(this.codexHome()))
    if (!read.ok) return { kind: 'error', message: read.message }
    const { table } = read
    this.secrets.add(table.key)
    const subject = routeSubject(table)
    const cached = this.keyCheck
    const fresh = cached && cached.subject === subject && Date.now() - cached.at < (cached.result.kind === 'ok' ? KEY_CHECK_OK_MS : KEY_CHECK_RETRY_MS)
    const result = fresh ? cached.result : await checkRouteKey(table, { ...(this.dependencies.fetch ? { fetch: this.dependencies.fetch } : {}), ...(signal ? { signal } : {}) })
    if (!fresh) this.keyCheck = { subject, at: Date.now(), result }
    // Only the provider refusing the key stops it. Not reaching it says nothing about the key (a slow
    // /models, a network blip, a proxy Codex honours and Node's fetch doesn't): it stays in use.
    if (result.kind === 'refused') return { kind: 'error', message: `${table.host} refused the API key.` }
    return { kind: 'signed_in', planType: 'api_key', email: null, label: `API key · ${table.host}`, subject }
  }

  /**
   * One launch on the route: Mousse's provider table with `-c`, and a token-helper lease that reads
   * config.toml again for every token, so a changed address or key is never served.
   */
  private async routeLaunch(route: CodexModelRoute): Promise<CodexLaunchExtras> {
    const home = this.codexHome()
    const first = routeTable(route, readCodexConfig(home))
    if (!first.ok) throw new Error(first.message)
    this.secrets.add(first.table.key)
    const subject = routeSubject(first.table)
    const broker = this.dependencies.tokenBroker ?? chatgptTokenBroker()
    const endpoint = await broker.start()
    const lease = broker.register({
      profileId: CODEX_PROVIDER_ID,
      instanceId: this.dir,
      profileKey: subject,
      access: async () => {
        const now = routeTable(route, readCodexConfig(home))
        if (!now.ok) throw routeRefusal(now.message)
        if (routeSubject(now.table) !== subject) throw routeRefusal('The API key in config.toml changed. Send the message again.')
        return now.table.key
      }
    })
    const command = (this.dependencies.tokenHelper ?? chatgptTokenCommand)(endpoint, lease.leaseId)
    return { args: customProviderArgs(first.table, command), env: command.env, onExit: () => lease.release() }
  }

  /** The entry's own launch checks (a private home that is a link never starts) run before the route's. */
  private async routeLaunchAfter(route: CodexModelRoute, signal: AbortSignal): Promise<CodexLaunchExtras> {
    const base = await this.options.prepareLaunch?.(signal)
    try {
      const own = await this.routeLaunch(route)
      return {
        args: [...(base?.args ?? []), ...own.args],
        ...(base?.env || own.env ? { env: { ...base?.env, ...own.env } } : {}),
        onExit: () => { own.onExit(); base?.onExit() }
      }
    } catch (error) {
      base?.onExit()
      throw error
    }
  }

  /**
   * The person chose another provider, or ChatGPT again: every process, and every token it was
   * given, ends now. Running chats fail; the next use starts on the new route.
   */
  async modelRouteChanged(): Promise<void> {
    ;(this.dependencies.tokenBroker ?? chatgptTokenBroker()).revokeInstance(this.dir)
    this.keyCheck = undefined
    this.probeResult = undefined
    // The models listed for the old provider: the next check lists the new one's.
    this.clearModels()
    await this.stopAll('The model provider changed.')
  }

  /** Refuses a thread whose config layers would add to, or pick another, provider than the route's. */
  private async assertRouteLayers(conn: CodexConnection, cwd: string, signal: AbortSignal): Promise<void> {
    if (!this.options.modelRoute?.()) return
    const response = await abortable(conn.request('config/read', { cwd, includeLayers: true }, { timeoutMs: 15_000 }), signal).catch((error: unknown) => {
      signal.throwIfAborted()
      if (error instanceof CodexRpcError) return undefined
      throw error
    })
    const problem = routeLayerProblem(response?.layers as Parameters<typeof routeLayerProblem>[0])
    if (problem) throw new AppError({ code: 'policy_unenforceable', message: problem, errorInfo: { category: 'unavailable', retryable: false } })
  }

  private save(): void {
    if (this.settingsError || this.settingsFrozen) return
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    atomicWriteJsonSync(this.settingsPath, this.settings)
  }

  /** The stored executable, args and variables: the instance config's, never `settings.json`. */
  private launchSettings(): StoredCliConfig {
    return this.options.launch?.() ?? {}
  }

  /** Signed out in Mousse: the instance's flag; the terminal sign-in in `~/.codex` stays intact. */
  private signedOut(): boolean {
    return this.options.signedOut?.() === true
  }


  /** How to start Codex: the chosen or detected executable, with an npm shim resolved. */
  private launchTarget(): CliLaunch | undefined {
    return cliLaunch(this.launchSettings().binaryPath || (this.dependencies.findBinary ?? findCodexBinary)())
  }

  /** The program that runs (reported as `resolvedBinaryPath`). */
  private binary(): string | undefined {
    return this.launchTarget()?.path
  }

  /** The Codex program this service would start (the chosen one, else the one found on PATH). */
  programPath(): string | undefined {
    return this.binary()
  }

  /**
   * The Codex a bot's sandbox probe starts (`codexBotSandboxSupport`): the program this service would run, started as
   * its app-server is (`codexProgram`), with the app-server's environment and `CODEX_HOME` resolved as it is there.
   * Undefined when there is no Codex to start.
   */
  botSandboxProgram(): CodexSandboxProgram | undefined {
    const target = this.launchTarget()
    if (!target) return undefined
    const { launch, codexPackage } = codexProgram(target, this.dependencies.platform)
    const env = this.environment()
    if (env.CODEX_HOME) env.CODEX_HOME = resolve(this.dir, env.CODEX_HOME)
    // The owner's Codex command rules for a bot working in `folder`: the rule folders its own last thread's setup read
    // (its projects' with the system and user configs'), else the system and user configs' alone; and the Codex home.
    const rules = (folder?: string) => codexRulesFiles([...(folder !== undefined ? this.botRuleFolders.get(codexFolderKey(folder)) : undefined) ?? this.botSharedRuleFolders, env.CODEX_HOME ?? this.codexHome()])
    return { launch, env, args: this.appServerArgs(), rules, ...(codexPackage ? { codexPackage } : {}) }
  }

  /** Keeps the rule folders a bot thread's setup read for its working folder `cwd` (`botRuleFolders`). */
  private rememberBotRuleFolders(cwd: string, setup: CodexUserSetup): void {
    const key = codexFolderKey(cwd)
    this.botRuleFolders.delete(key)
    this.botRuleFolders.set(key, setup.ruleFolders ?? [])
    for (const old of this.botRuleFolders.keys()) {
      if (this.botRuleFolders.size <= CODEX_BOT_RULE_FOLDERS_KEPT) break
      this.botRuleFolders.delete(old)
    }
    this.botSharedRuleFolders = setup.sharedRuleFolders ?? []
  }

  /**
   * What every app-server process of this service is started with after `app-server`: the entry's own arguments, a
   * launch's `extras` (the route's provider table and sign-in helper, which never name the sandbox), then the telemetry
   * switch last, since a later `-c` wins. The bot sandbox probe reads the same list (`botSandboxProgram`), so the
   * sandbox it checks, Windows' elevated one included, is the one a bot's commands run in.
   */
  private appServerArgs(extras: readonly string[] = []): string[] {
    return [...storedCliArgs(this.launchSettings()), ...extras, ...(this.options.telemetry?.()?.args ?? [])]
  }

  standaloneWorkspace(threadId: string): string {
    return ensureThreadWorkspace(threadWorkspaceFolder(this.dir, threadId))
  }

  // -------------------------------------------------------------------------------------------
  // Sign-in state

  /**
   * Synchronous view for routing and listings, from the last live `account/read` (see
   * `status()`); a stale result is refreshed in the background.
   */
  configured(): boolean {
    if (this.stopped || this.settingsError || this.signedOut() || !this.binary()) return false
    if (this.probeResult && this.checkDue()) void this.status()
    return this.probeResult?.result.kind === 'signed_in'
  }

  configuredProvider(): ConfiguredProvider | undefined {
    if (!this.configured()) return undefined
    // A route bills its key: the source says so wherever the ChatGPT sign-in was named.
    if (this.customRoute()) return { id: CODEX_PROVIDER_ID, label: 'Codex', authType: 'api_key', source: `Codex CLI · ${this.account()?.label ?? 'API key'}` }
    return { id: CODEX_PROVIDER_ID, label: 'Codex', authType: 'oauth', source: 'Codex CLI · ChatGPT sign-in' }
  }

  loginOption(): ProviderLoginOption {
    return {
      id: CODEX_PROVIDER_ID,
      label: 'Codex',
      authType: 'oauth',
      configured: this.configured(),
      guidedLogin: true,
      description: 'Codex CLI · your ChatGPT sign-in'
    }
  }

  /**
   * The listed models; none until a listing has run. Entries whose single requests run directly
   * with no tools (`directOneShots`, custom routes, or managed ChatGPT plan entries) strip any
   * app-server-only `oneShot: false` flag so every model may name chats.
   */
  models(): LlmModelOption[] {
    const models = this.settings.models ?? []
    if (!this.directOneShots() && !this.customRoute() && !this.options.directOneShots) return models
    return models.map((model) => {
      if (model.oneShot === undefined) return model
      const { oneShot: _appServerOnly, ...rest } = model
      return rest
    })
  }

  /** Whether one-shots run as direct requests to the ChatGPT backend: only on OpenAI's own provider. */
  private directOneShots(): boolean {
    return this.modelProvider === CODEX_MODEL_PROVIDER
  }

  /**
   * The access token of Codex's ChatGPT sign-in, as Codex holds it (`getAuthStatus`, never refreshed:
   * Mousse neither refreshes nor writes Codex's tokens). Undefined for any other sign-in, or a Codex
   * that does not answer with one.
   */
  private async chatGptToken(conn: CodexConnection, signal?: AbortSignal): Promise<string | undefined> {
    try {
      const status = await conn.request('getAuthStatus', { includeToken: true, refreshToken: false }, { timeoutMs: 15_000, signal })
      return status.authMethod === 'chatgpt' && typeof status.authToken === 'string' && status.authToken ? status.authToken : undefined
    } catch (error) {
      if (error instanceof CodexRpcError && !signal?.aborted) return undefined
      throw error
    }
  }

  /** When Codex last listed the models, kept with them across restarts. */
  modelsRefreshedAt(): string | undefined {
    return this.settings.models?.length ? this.settings.modelsRefreshedAt : undefined
  }

  llmProvider(): LlmProviderOption | undefined {
    if (!this.configured()) return undefined
    return {
      id: CODEX_PROVIDER_ID,
      label: 'Codex',
      models: this.models()
    }
  }

  private checkDue(force = false): boolean {
    if (this.stopped || this.settingsError || this.signedOut()) return false
    const terminal = this.app?.terminal
    // A process already waiting to be replaced after its turns (`assertTerminalCredentials`) needs no check: the next
    // one proves its own sign-in.
    return force || Boolean(this.app && !this.app.recycleRequired && this.credentialsChanged(this.app)) || !this.probeResult || Date.now() - this.probeResult.at >= CODEX_ACCOUNT_TTL_MS
  }

  private async probe(): Promise<AccountProbe> {
    for (let attempt = 0; ; attempt += 1) {
      const generation = this.authGeneration
      try {
        // A route's or another source's account is read without starting Codex.
        const conn = this.options.account || this.options.modelRoute?.() ? this.app?.conn : await this.connection()
        const result = await this.readAccount(conn)
        const app = this.app
        if (app && app.conn === conn && app.terminal?.coldOnly && !app.threadUsers.size) {
          void this.drainProcess(app.conn, 'replaced', 'probe: a cold-only server answered its one check')
          this.probeResult = { at: Date.now(), result }
        }
        return result
      } catch (error) {
        if (error instanceof TerminalCredentialsChanged && attempt === 0) continue
        const result = this.accountReadError(error)
        if (generation === this.authGeneration && !this.stopped) this.probeResult = { at: Date.now(), result }
        return result
      }
    }
  }

  private accountReadError(error: unknown): AccountProbe {
    return {
      kind: 'error',
      message: this.redact('Codex did not report its sign-in (' + (error instanceof Error ? error.message : String(error)) + '). Try again.')
    }
  }

  private async readAccount(conn?: CodexConnection, signal?: AbortSignal): Promise<AccountProbe> {
    const generation = this.authGeneration
    const app = this.app
    const terminal = app?.conn === conn ? app?.terminal : undefined
    for (;;) {
      const revision = app?.accountRevision
      let result: AccountProbe
      let nativeSubject: string | undefined
      try {
        const route = this.options.modelRoute?.()
        if (route || this.options.account) {
          result = route ? await this.routeAccount(route, signal) : await this.options.account!.read(signal)
          if (result.kind === 'signed_in') nativeSubject = result.subject
        } else {
          const response = await conn!.request('account/read', { refreshToken: false }, { timeoutMs: 15_000, signal })
          result = classifyAccount(response, this.options.ownSignIn)
          if (terminal && result.kind === 'signed_in') {
            const fileStore = await (signal ? abortable(terminal.fileStore, signal) : terminal.fileStore)
            // The file as the process started and as it reads now: a token refreshed since (by this process or another
            // Codex) is still this file's, as long as the account it names is the same (`terminalAuthState`).
            const fileAccounts = [terminal.atLaunch.account, terminalAuthState(terminal.home).account]
            const selectedWorkspace = response.workspaceRouting?.chatgptAccountId
            if (fileStore && fileAccounts.some(Boolean) && !terminal.coldOnly) {
              // The server can select another workspace even when it holds the bearer from this file.
              const token = await this.chatGptToken(conn!, signal).catch(() => undefined)
              signal?.throwIfAborted()
              const tokenHash = token ? createHash('sha256').update(token).digest('hex') : undefined
              if (!terminal.coldOnly && token && chatGptTokenWorkspace(token) === selectedWorkspace &&
                  fileAccounts.some((file) => file && file.workspace === selectedWorkspace && file.tokenHash === tokenHash)) {
                nativeSubject = JSON.stringify(['chatgpt:terminal-workspace:' + selectedWorkspace, result.email?.trim().toLowerCase() ?? null])
                result = { ...result, subject: nativeSubject }
              }
            }
          }
        }
      } catch (error) {
        signal?.throwIfAborted()
        result = this.accountReadError(error)
      }
      signal?.throwIfAborted()
      if (generation !== this.authGeneration || this.stopped || (conn && this.app?.conn !== conn))
        throw new Error('The Codex sign-in changed during its check. Try again.')
      if (conn) this.assertTerminalCredentials(conn)
      // Initialization can publish workspace routing while the first check is already in flight.
      if (revision !== app?.accountRevision) continue
      if (terminal && result.kind === 'signed_in' && !nativeSubject) terminal.coldOnly = true
      const subject = result.kind === 'signed_in' ? accountSubject(result) : undefined
      if (result.kind === 'signed_in' && !subject)
        result = { kind: 'error', message: 'Codex did not identify its ChatGPT account. Recheck the sign-in and try again.' }
      if (app && (!subject || (app.subject && app.subject !== subject))) this.retireAccount(app.conn, subject ? 'account changed' : 'account not identified', 'readAccount')
      else if (app && app.conn === conn) {
        app.subject = subject
        app.threadOwner = codexAccountOwner(nativeSubject)
        app.verifiedAccountRevision = revision
      }
      this.probeResult = { at: Date.now(), result }
      return result
    }
  }

  /** Closing synchronously rejects in-flight RPCs and fences every new write to the old process. */
  private retireAccount(conn: CodexConnection, reason: CodexCloseReason, caller: string): void {
    if (this.app?.conn !== conn) return
    this.authGeneration += 1
    this.scope += 1
    this.probeResult = undefined
    void this.drainProcess(conn, reason, caller)
  }

  /** The agreed route, or the terminal sign-in `app` started with (`terminalAuthState`), changed since. */
  private credentialsChanged(app: CodexApp): boolean {
    return app.route !== this.routeKey() ||
      Boolean(app.terminal && terminalAuthState(app.terminal.home).fingerprint !== app.terminal.atLaunch.fingerprint)
  }

  /**
   * The route or the terminal sign-in changed since `conn` started. With nothing on the process it is retired now,
   * and the caller retries on a new one (`TerminalCredentialsChanged`). A turn running on it, or admitted to it and
   * still starting, owns it until that turn ends: the process takes no new turn (`recycleRequired`; a new one waits in
   * `awaitRecycle`) and closes after its last one (`recycleAfterLastTurn`). A change never fails a turn under way.
   */
  private assertTerminalCredentials(conn: CodexConnection): void {
    const app = this.app
    if (app?.conn !== conn || !this.credentialsChanged(app)) return
    if (app.threadUsers.size || [...this.turns.values()].some((run) => run.conn === conn)) {
      if (!app.recycleRequired) logInfo('codex', 'the sign-in changed: the app-server is replaced once its turns end')
      app.recycleRequired = true
      return
    }
    this.retireAccount(conn, 'sign-in changed', 'assertTerminalCredentials')
    throw new TerminalCredentialsChanged()
  }

  private assertAccount(conn: CodexConnection): string {
    conn.signal.throwIfAborted()
    const app = this.app
    if (app?.conn !== conn || !app.subject || app.verifiedAccountRevision !== app.accountRevision)
      throw new Error('The Codex sign-in changed before the request could be sent. Try again.')
    this.assertTerminalCredentials(conn)
    return app.subject
  }

  private threadOwner(conn: CodexConnection): string | undefined {
    this.assertAccount(conn)
    return this.app!.threadOwner
  }

  /**
   * Verify the server that will receive input, including a replacement after an observed account switch. `tokenOnly`: it
   * is only asked for its token, which opens no thread, so it never waits for a turn to end (that turn may be the one
   * asking); a server whose sign-in changed under its turns would give the old account's, and is refused.
   */
  private async verifiedConnection(
    signal: AbortSignal, reserved: Set<string>, options: { input?: CodexChatInput; savedId?: string; timing?: CodexTurnTiming; tokenOnly?: boolean } = {}
  ) {
    let replacements = 0
    for (;;) {
      const conn = await abortable(this.connection(), signal)
      options.timing?.processOf(this.launchTimes.get(conn))
      options.timing?.mark('connected')
      try {
        const result = await this.readAccount(conn, signal)
        options.timing?.mark('account')
        if (result.kind !== 'signed_in')
          throw new AppError({ code: 'codex_not_connected', message: result.message, errorInfo: { category: 'unavailable', retryable: false } })
        const app = this.app
        if (app?.conn === conn) {
          const prepared = options.input && this.canAdmitThread(app) ? await this.prepareThread(conn, options.input, signal) : undefined
          // A terminal startup notification can arrive while preparing the thread. Keep writes fenced
          // until its check settles, then validate the same connection before reserving a slot.
          while (this.app === app && app.verifiedAccountRevision !== app.accountRevision && this.probing)
            await abortable(this.probing, signal)
          signal.throwIfAborted()
          const owner = this.threadOwner(conn)
          const savedId = prepared?.saved?.codexThreadId ?? options.savedId
          const loaded = savedId && !app.unloading.has(savedId) ? this.loaded.get(savedId) : undefined
          const reuse = Boolean(loaded && (prepared ? this.canReuseThread(prepared, loaded, owner) : true))
          // No await between checking admission and pinning a loaded thread or reserving a new slot.
          if (options.tokenOnly ? !this.credentialsChanged(app) : this.canAdmitThread(app)) {
            if (savedId && loaded) reserved.add(savedId)
            const opens = !reuse && !options.tokenOnly
            const release = this.holdThreads(app, reserved, opens)
            // The cap never holds a turn back: idle threads over it are unloaded alongside.
            if (opens) this.unloadIdleOverCap(app)
            return { conn, prepared, reuse, release }
          }
          if (options.tokenOnly) throw new ImageRequestError('busy', 'The Codex sign-in changed, and turns still run on the one before.')
          await this.awaitRecycle(app, signal)
          continue
        }
      } catch (error) {
        if (!(error instanceof TerminalCredentialsChanged)) throw error
      }
      if (++replacements === 2) throw new Error('The Codex sign-in changed before the request could be sent. Try again.')
    }
  }

  /**
   * Checks the terminal sign-in with a live `account/read` when the cached result is missing,
   * older than five minutes, or `force` (Recheck, a turn's account check) is set. The last result
   * stays the synchronous view (`configured()`, listings) until the new one arrives.
   */
  async status(options: { force?: boolean } = {}): Promise<CodexStatus> {
    // A check already running may have read the sign-in before it changed: wait, then check again.
    if (options.force) await this.probing
    if (this.binary() && this.checkDue(options.force)) {
      this.probing ??= (async () => {
        const result = await this.probe()
        if (this.stopped) return
        if (this.probeResult?.result === result && result.kind === 'signed_in' && !this.settings.models?.length && !this.modelDiscoveryStarted) {
          this.modelDiscoveryStarted = true
          void this.refreshModels().catch(() => {
            /* "Refresh models" lists them later */
          })
        }
      })().finally(() => {
        this.probing = undefined
        this.closeWhenIdle(CODEX_CHECK_CLOSE_MS)
      })
      await this.probing
    }
    return this.snapshot()
  }

  private snapshot(): CodexStatus {
    if (this.settingsError) return { state: 'error', message: this.settingsError }
    if (!this.binary())
      return { state: 'missing_binary', message: 'Codex CLI not found. Install the Codex CLI, then recheck.' }
    if (this.signedOut())
      return {
        state: 'disconnected',
        message: this.options.ownSignIn ? `Signed out in Mousse. ${this.options.ownSignIn}` : 'Disconnected in Mousse. The Codex sign-in in your terminal is unchanged.'
      }
    const probe = this.probeResult
    if (!probe) return { state: 'error', message: 'Mousse has not checked the Codex sign-in yet.' }
    const checkedAt = new Date(probe.at).toISOString()
    if (probe.result.kind === 'signed_in') return { state: 'connected', checkedAt, planType: probe.result.planType }
    return { state: probe.result.kind, message: probe.result.message, checkedAt }
  }

  /**
   * Signs Codex in on its own home from Mousse: Codex's app-server browser sign-in
   * (`account/login/start`), its link shown in the dialog while Codex's own callback server waits for
   * the browser. It counts only once Codex in that home then reads signed in. A Codex without that
   * method falls back to the check loop (sign in with `codex login` in a terminal, then Check
   * sign-in). Mousse never runs a logout itself.
   */
  async login(session: LoginSession, _cwd: string): Promise<ProviderLoginResult> {
    const checkpoint = (): void => {
      session.abort.signal.throwIfAborted()
      if (this.stopped) throw new Error('Codex provider is stopped')
    }
    try {
      checkpoint()
      if (this.settingsError) throw new Error(this.settingsError)
      const interaction = session.createAuthCallbacks()
      // Which program runs here is set where the terminal permission is checked (the entry's path), never from a sign-in
      // started on another computer.
      if (!this.binary() && session.remote) throw new Error('Codex CLI not found on that computer. Install it there, or set its path in this entry’s settings.')
      if (!this.binary()) {
        const binary = await interaction.prompt({
          type: 'text',
          message: 'Install the Codex CLI, then enter its absolute executable path',
          placeholder: '/home/me/.local/bin/codex'
        })
        checkpoint()
        if (!isAbsolute(binary)) throw new Error('Codex binary path must be absolute')
        // Saved to the instance config through the gateway, like any other launch setting.
        if (!this.options.saveLaunch) throw new Error('Codex executable is unavailable')
        await this.options.saveLaunch({ binaryPath: binary })
        checkpoint()
        if (!this.binary()) throw new Error('Codex executable is unavailable')
      }
      let signedIn = false
      /** Set when this Codex has no browser sign-in: the check loop then says how to sign in instead. */
      let terminalOnly = false
      // Only on a home Mousse starts Codex in directly: never through a prepared launch or another account source.
      if (!this.options.account && !this.options.prepareLaunch) {
        const status = await this.status({ force: true })
        checkpoint()
        signedIn = status.state === 'connected' || (await this.browserLogin(session, checkpoint))
        terminalOnly = !signedIn
      }
      while (!signedIn) {
        const status = await this.status({ force: true })
        checkpoint()
        if (status.state === 'connected') break
        const answer = await interaction.prompt({
          type: 'select',
          message: terminalOnly && session.remote
            ? 'Codex is not signed in, and this Codex cannot sign in from another computer. Run `codex login --device-auth` in a terminal on that computer, or update Codex there, then choose Check sign-in. Mousse shares that sign-in and its ChatGPT usage limits.'
            : terminalOnly
            ? 'Codex is not signed in, and this Codex cannot sign in from Mousse. Run `codex login` in a terminal, then choose Check sign-in. Mousse shares that sign-in and its ChatGPT usage limits.'
            : `${status.message ?? 'Codex is not signed in.'} Mousse shares that sign-in and its ChatGPT usage limits.`,
          options: [
            { id: 'check', label: 'Check sign-in' },
            { id: 'cancel', label: 'Cancel' }
          ]
        })
        checkpoint()
        if (answer !== 'check') throw new Error('Codex sign-in cancelled')
      }
      try {
        await this.refreshModels()
      } catch {
        interaction.notify({ type: 'progress', message: 'Signed in. Models could not be listed yet; use Refresh models to try again.' })
      }
      checkpoint()
      return { success: true, sessionId: session.sessionId }
    } catch (error) {
      return { success: false, sessionId: session.sessionId, error: this.redact(error instanceof Error ? error.message : String(error)) }
    }
  }

  /**
   * Codex's browser sign-in on a process of its own, kept running until Codex reports the end of
   * that sign-in (`account/login/completed` for its `loginId`): the shared process closes when idle
   * and retires on an account change, either of which would end Codex's callback server early. A
   * cancel, a stop of the session or the timeout sends `account/login/cancel`. True once Codex in
   * this home reads signed in on a fresh process; false when this Codex has no such method (an
   * older app-server), so the caller falls back to the check loop. Rejects when the sign-in fails.
   */
  private async browserLogin(session: LoginSession, checkpoint: () => void): Promise<boolean> {
    const target = this.launchTarget()
    if (!target) throw new Error('Codex CLI not found. Install the Codex CLI first.')
    const signal = session.abort.signal
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const process = (this.dependencies.launch ?? spawnCodexAppServer)({
      binary: target.command,
      ...(target.args.length ? { entryArgs: target.args } : {}),
      args: this.appServerArgs(),
      env: withEnforced(this.environment(), this.options.telemetry?.()?.env),
      cwd: this.dir
    })
    const conn = new CodexAppServerClient(process, { defaultTimeoutMs: this.dependencies.requestTimeoutMs, secrets: () => this.secrets })
    // Tracked with the service's other processes: stopping the service ends it too.
    const live = this.trackProcess(process, conn)
    let loginId: string | undefined
    let ended = false
    const completions: Array<CodexNotificationMap['account/login/completed']> = []
    let wake: (() => void) | undefined
    const stopListening = conn.onNotification((notification) => {
      const completed = notificationParams(notification, 'account/login/completed')
      if (!completed) return
      completions.push(completed)
      wake?.()
    })
    const cancelLogin = async () => {
      if (!loginId || ended || conn.signal.aborted) return
      ended = true
      await conn.request('account/login/cancel', { loginId }, { timeoutMs: 5_000 }).catch(() => undefined)
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await abortable(conn.request('initialize', {
        clientInfo: { ...(this.options.clientInfo ?? { name: 'mousse', title: 'Mousse' }), version: mousseVersion() },
        capabilities: { experimentalApi: true, requestAttestation: false }
      }), signal)
      conn.notify('initialized')
      checkpoint()
      // From another computer the browser sign-in would return to this computer's localhost: Codex's device code
      // sign-in (codex-cli 0.172 `chatgptDeviceCode`) finishes from any browser instead.
      const type = session.remote ? 'chatgptDeviceCode' : 'chatgpt'
      let started: LoginAccountResponse
      try {
        started = await abortable(conn.request('account/login/start', { type }, { timeoutMs: 30_000 }), signal)
      } catch (error) {
        if (loginMethodMissing(error)) return false
        throw error
      }
      if (type === 'chatgptDeviceCode') {
        // Any other answer is not the device code sign-in Mousse asked for: the check loop stands in.
        if (!isDeviceCodeLogin(started)) return false
        loginId = started.loginId
        session.createAuthCallbacks().notify({ type: 'device_code', userCode: started.userCode, verificationUri: started.verificationUrl })
      } else {
        // Any other answer is not the browser sign-in Mousse asked for: the check loop stands in.
        if (started.type !== 'chatgpt' || typeof started.loginId !== 'string' || !('authUrl' in started) || typeof started.authUrl !== 'string' || !started.authUrl) return false
        loginId = started.loginId
        session.createAuthCallbacks({ usesCallbackServer: true }).notify({
          type: 'auth_url',
          url: started.authUrl,
          instructions: 'Sign in with your ChatGPT account in the browser. Codex finishes the sign-in on its own.'
        })
      }
      const outcome = await new Promise<CodexNotificationMap['account/login/completed'] | 'cancelled' | 'timed_out' | 'exited'>((done) => {
        const check = () => {
          // A completion without an id is this process's only sign-in.
          const mine = completions.find((completed) => completed.loginId == null || completed.loginId === loginId)
          if (mine) done(mine)
        }
        wake = check
        check()
        if (signal.aborted) done('cancelled')
        if (conn.signal.aborted) done('exited')
        timer = setTimeout(() => done('timed_out'), this.dependencies.signInTimeoutMs ?? CODEX_BROWSER_SIGN_IN_TIMEOUT_MS)
        timer.unref?.()
        signal.addEventListener('abort', () => done('cancelled'), { once: true })
        conn.signal.addEventListener('abort', () => done('exited'), { once: true })
      })
      clearTimeout(timer)
      if (outcome === 'cancelled' || outcome === 'timed_out') {
        await cancelLogin()
        if (outcome === 'cancelled') throw new Error('Login cancelled')
        throw new Error('Sign-in timed out. Start it again.')
      }
      if (outcome === 'exited') throw new Error('Codex stopped before the sign-in finished. Try again.')
      ended = true
      if (!outcome.success) throw new Error(outcome.error ? `Codex did not sign in: ${outcome.error}` : 'Codex did not sign in. Try again.')
    } finally {
      clearTimeout(timer)
      wake = undefined
      stopListening()
      await cancelLogin()
      await this.stopProcesses([live], 'sign-in finished', 'login').catch(() => undefined)
    }
    checkpoint()
    // Only Codex's own check counts, on a fresh process: one started before the sign-in knows nothing of it.
    if (!(await this.reconnect())) throw new Error('Codex said the sign-in finished, but it does not read signed in. If Codex keeps its sign-in in the operating system\'s credential store, set `cli_auth_credentials_store = "file"` in its config.toml, then sign in again.')
    checkpoint()
    // Recorded as this entry's sign-in (the plan, the account), as a check would.
    await this.status({ force: true })
    checkpoint()
    return true
  }

  /** Tracks a started app-server process until it exits, so `stopAll` and `stop` end it with the rest. */
  private trackProcess(process: CodexProcess, conn: CodexConnection, onExit?: () => void): LiveProcess {
    // A spawn `error` with no pid means the process never started; otherwise only `exit` counts.
    const exited = process.windowsTree?.exited ?? new Promise<void>((done) => {
      if (process.exitCode !== null || process.signalCode !== null) return done()
      process.once('exit', () => done())
      process.once('error', () => {
        if (!process.pid) done()
      })
    })
    const live: LiveProcess = { process, conn, exited, done: false }
    this.processes.add(live)
    const finish = () => {
      live.done = true
      this.processes.delete(live)
      onExit?.()
    }
    void exited.then(finish, (error: unknown) => {
      console.warn('[codex] server drain failed', this.redact(String(error)))
      finish()
    })
    // A connection that ended on its own (output closed) leaves a process nobody can use: it is
    // closed too, and still tracked until it exits.
    conn.signal.addEventListener('abort', () => {
      if (!live.done) conn.close()
    }, { once: true })
    return live
  }

  /**
   * Forgets the listed models (the account changed: its plan may list others). A listing that
   * ends after this was asked for the old account and is not saved.
   */
  clearModels(): void {
    this.modelsEpoch += 1
    this.modelDiscoveryStarted = false
    if (!this.settings.models) return
    delete this.settings.models
    delete this.settings.modelsRefreshedAt
    this.save()
  }

  /** Lists the account's models (`model/list`, every page) and stores them for the picker. */
  async refreshModels(): Promise<LlmModelOption[]> {
    // A route lists its provider's models through Codex, not the service's own source (a plan's list).
    if (this.options.models && !this.customRoute()) {
      const epoch = this.modelsEpoch
      const listed = await this.options.models.list()
      if (!listed.length) throw new Error('Codex returned no models')
      if (epoch !== this.modelsEpoch) throw new Error('The account changed while its models were listed. Refresh models again.')
      this.settings.models = listed
      this.settings.modelsRefreshedAt = new Date().toISOString()
      this.save()
      return listed
    }
    this.listing += 1
    try {
      const conn = await this.connection()
      const models: LlmModelOption[] = []
      let cursor: string | null = null
      for (let page = 0; page < 10; page += 1) {
        const response: ModelListResponse = await conn.request('model/list', cursor ? { cursor } : {})
        for (const model of response.data) {
          if (model.hidden) continue
          models.push(codexModelOption(model))
        }
        cursor = response.nextCursor
        if (!cursor) break
      }
      if (!models.length) throw new Error('Codex returned no models')
      this.settings.models = models
      this.settings.modelsRefreshedAt = new Date().toISOString()
      this.save()
      return models
    } finally {
      this.listing -= 1
      this.closeWhenIdle(CODEX_CHECK_CLOSE_MS)
    }
  }

  /**
   * The user's effective Codex setup for `cwd` (its enabled MCP servers), read without changing it;
   * see `readCodexUserSetup`. A read-only child runs with those MCP servers off for its thread, because
   * Mousse cannot deny a Codex MCP tool call. A null field could not be read.
   */
  async userSetup(cwd: string | null): Promise<CodexUserSetup> {
    this.listing += 1
    try {
      return await readCodexUserSetup(await this.connection(), cwd ? resolve(cwd) : null)
    } catch {
      return { mcpServers: null, features: null }
    } finally {
      this.listing -= 1
      this.closeWhenIdle(CODEX_CHECK_CLOSE_MS)
    }
  }

  /**
   * Uses one of the account's limit-reset credits (`account/rateLimitResetCredit/consume`), the one
   * named or else the next the server picks, then reads the limits again so the page shows them.
   * Each call is its own attempt (a fresh idempotency key); it is never retried here.
   */
  async consumeResetCredit(creditId: string | undefined, signal?: AbortSignal): Promise<{ outcome: ConsumeResetCreditResponse['outcome'] }> {
    // One at a time for this Codex sign-in, whichever window or entry asks: each call spends a credit.
    if (this.customRoute()) throw new Error('This entry bills an API key: it has no ChatGPT resets.')
    if (this.resetInFlight) throw new Error('A reset is already being used.')
    this.resetInFlight = true
    this.listing += 1
    try {
      const conn = await this.connection()
      const { outcome } = await conn.request('account/rateLimitResetCredit/consume', { idempotencyKey: randomUUID(), ...(creditId ? { creditId } : {}) }, { timeoutMs: 20_000, signal })
      await this.rateLimits(signal).catch(() => undefined)
      return { outcome }
    } finally {
      this.resetInFlight = false
      this.listing -= 1
      this.closeWhenIdle(CODEX_CHECK_CLOSE_MS)
    }
  }

  /** A limit reset is being used (`consumeResetCredit`); a second one waits for it to finish. */
  private resetInFlight = false

  /**
   * The plan's usage limits (`account/rateLimits/read`), read now from Codex itself: the same
   * numbers `codex` shows, through the user's own sign-in. When the read fails the last snapshot
   * Codex sent stands in (`live: false`, with its age); with none, the failure is thrown.
   */
  async rateLimits(signal?: AbortSignal): Promise<{ snapshot: RateLimitSnapshot; at: number; live: boolean }> {
    if (this.customRoute()) throw new Error('This entry bills an API key: it has no ChatGPT plan limits.')
    this.listing += 1
    try {
      const conn = await this.connection()
      const response = await conn.request('account/rateLimits/read', undefined, { timeoutMs: 10_000, signal })
      // The reset credits come beside the limits in the read reply; they travel with the snapshot.
      const resets = trimResetCredits(response.rateLimitResetCredits)
      const snapshot = resets ? { ...response.rateLimits, rateLimitResetCredits: resets } : response.rateLimits
      this.rememberLimits(snapshot, this.account()?.subject)
      return { snapshot, at: Date.now(), live: true }
    } catch (error) {
      // Only the signed-in account's own last snapshot stands in: never another account's limits.
      const last = this.lastLimits
      if (signal?.aborted || !last || last.account !== codexAccountOwner(this.account()?.subject)) throw error
      return { snapshot: last.snapshot, at: last.at, live: false }
    } finally {
      this.listing -= 1
      this.closeWhenIdle(CODEX_CHECK_CLOSE_MS)
    }
  }

  /**
   * The limits Codex last reported for `subject` (default: the signed-in account), from a read or a
   * turn, without asking Codex now. Undefined when it reported none for that account.
   */
  reportedRateLimits(subject: string | undefined = this.account()?.subject): { snapshot: RateLimitSnapshot; at: number } | undefined {
    const last = this.lastLimits
    const owner = codexAccountOwner(subject)
    return last && owner && last.account === owner ? { snapshot: last.snapshot, at: last.at } : undefined
  }

  /** Keeps limits read elsewhere for this entry's account (`subject`), as if Codex had reported them here. */
  keepRateLimits(snapshot: RateLimitSnapshot, subject: string | undefined): void {
    this.rememberLimits(snapshot, subject)
  }

  /** Keeps the account's latest limits, on disk too, so the usage page has them after a restart. */
  private rememberLimits(snapshot: RateLimitSnapshot, subject: string | undefined): void {
    const account = codexAccountOwner(subject)
    const saved = this.settings.rateLimits
    // A turn's update has no reset credits: the same account keeps the ones the last read reported.
    const previous = this.lastLimits?.account === account ? this.lastLimits?.snapshot.rateLimitResetCredits : undefined
    const merged = snapshot.rateLimitResetCredits || !previous ? snapshot : { ...snapshot, rateLimitResetCredits: previous }
    this.lastLimits = account ? { snapshot: savedSnapshot(merged), at: Date.now(), account } : undefined
    if (!this.lastLimits && !saved) return
    if (this.lastLimits) this.settings.rateLimits = this.lastLimits
    else delete this.settings.rateLimits
    // Codex sends an update after each model reply: the file (which holds every saved thread) is
    // written at once for a new account or none, and at most once a minute for the same one.
    const now = Date.now()
    if (saved && this.lastLimits && saved.account === this.lastLimits.account && now - this.limitsSavedAt < LIMITS_SAVE_MS) return
    this.limitsSavedAt = now
    this.save()
  }

  /**
   * Drops the saved Codex thread of `threadId`, so its next turn starts a new Codex thread with the
   * history in the prompt (the account it was saved under changed).
   */
  forgetConversation(threadId: string): void {
    if (!this.settings.threads?.[threadId]) return
    const { [threadId]: _dropped, ...rest } = this.settings.threads
    this.settings.threads = rest
    this.save()
  }

  /**
   * The thread was deleted for good (`DriverRuntime.forgetThread`): the Codex threads it ran on (`codexThreadIds`, with
   * the one saved here) are deleted, and Mousse forgets its own. Codex deletes each itself (`thread/delete`: its session
   * file and its own records of it). A Codex that cannot be started here, or one too old for that, leaves only its
   * session files to go, from this service's Codex home (`removeCodexRollouts`); its own records of them stay. A failure
   * that can clear (a file in use) throws, so the delete tries again.
   */
  async forgetThread(threadId: string, codexThreadIds: readonly string[]): Promise<void> {
    const ids = new Set(codexThreadIds.filter((id) => SESSION_ID.test(id)))
    const saved = this.settings.threads?.[threadId]
    if (saved && SESSION_ID.test(saved.codexThreadId)) ids.add(saved.codexThreadId)
    let conn: CodexConnection | undefined
    if (ids.size) {
      try {
        conn = await withTimeout(this.connection(), CODEX_DELETE_CONNECT_MS)
      } catch (error) {
        console.warn('[codex] Codex could not be started to delete a deleted thread\'s sessions; their files go without it', { error: error instanceof Error ? error.message : String(error) })
      }
    }
    const byPath: string[] = []
    for (const id of ids) {
      if (!conn) {
        byPath.push(id)
        continue
      }
      try {
        if (this.loaded.has(id)) await this.unloadThread(conn, id).catch(() => undefined)
        await conn.request('thread/delete', { threadId: id })
      } catch (error) {
        // Gone already, or never written (an ephemeral thread): nothing of it is on disk.
        if (missingCodexThread(error) || notPersistedCodexThread(error)) continue
        // Codex answered and refused (one too old for `thread/delete`, say), which trying again does not clear. Its
        // session files still go; what Codex records of the thread stays. A connection that failed throws instead.
        if (!(error instanceof CodexRpcError)) throw error
        console.warn('[codex] Codex did not delete a deleted thread\'s Codex thread; its session files go without it', { error: error.message })
        byPath.push(id)
      }
    }
    await removeCodexRollouts(this.codexHome(), byPath)
    this.forgetConversation(threadId)
  }

  /**
   * `/compact`: Codex's own compaction (`thread/compact/start`) of the thread's saved Codex thread, outside a
   * turn. False when no saved thread holds this history (the next turn starts a new one anyway) or this
   * Codex has no compaction, so the caller compacts Mousse's copy instead. The thread keeps its
   * fingerprint: the next turn resumes the compacted thread.
   *
   * Stopped (`signal`: a Stop, the time limit): Codex compacts on until told to stop, so its compaction turn is
   * interrupted and its end awaited before the thread is let go, and this rejects. When Codex cannot be shown to
   * have stopped short (the interrupt failed, no end came, or the compaction completed anyway), the saved thread
   * is dropped: the next turn starts a new Codex thread with the full history in the prompt.
   */
  async compactConversation(threadId: string, headEntryId: string | null, instanceId: string | undefined, signal: AbortSignal): Promise<ProviderCheckpoint | null> {
    const saved = this.settings.threads?.[threadId]
    if (!saved || headEntryId === null || saved.headEntryId !== headEntryId || (saved.instanceId ?? CODEX_INSTANCE_ID) !== (instanceId ?? CODEX_INSTANCE_ID)) return null
    if (this.activeThreads.has(threadId)) throw new Error('A Codex turn is already running for this thread')
    // Held from here, before anything is awaited: no turn of the thread starts while it compacts.
    this.activeThreads.add(threadId)
    const codexThreadId = saved.codexThreadId
    let releaseThreads: (() => Promise<void> | undefined) | undefined
    let compactOnly: { conn: CodexConnection; id: string } | undefined
    let compactUnload: Promise<void> | undefined
    try {
      // A stopped turn of the thread is still being interrupted, or still settling on the server: the compaction
      // starts after, so none of that turn's events can be taken for the compaction's.
      const sweeping = this.pendingSweeps.get(threadId)
      if (sweeping) await abortable(sweeping, signal)
      const previous = this.turns.get(codexThreadId)
      if (previous) {
        await abortable(Promise.race([previous.finished, new Promise((done) => setTimeout(done, PREVIOUS_TURN_SETTLE_MS).unref?.())]), signal)
        if (this.turns.has(codexThreadId)) throw new Error('The previous Codex turn on this thread is still running')
      }
      if (this.checkDue()) await abortable(this.status(), signal)
      if (signal.aborted) throw stopReason(signal)
      if (!this.configured()) return null
      // The saved thread may have changed while this waited (a sign-out, a new account).
      if (this.settings.threads?.[threadId] !== saved) return null
      const reserved = new Set<string>()
      const admission = await this.verifiedConnection(signal, reserved, { savedId: codexThreadId })
      const { conn } = admission
      releaseThreads = admission.release
      const owner = this.threadOwner(conn)
      if (!owner || saved.account !== owner || this.app!.unloading.has(codexThreadId)) return null
      const wasLoaded = this.loaded.has(codexThreadId)
      if (!wasLoaded) {
        await this.assertRouteLayers(conn, saved.cwd, signal)
        const resumed = await this.requestThread(conn, 'thread/resume', {
          threadId: codexThreadId,
          excludeTurns: true,
          cwd: saved.cwd,
          modelProvider: this.modelProvider,
          config: { model_provider: this.modelProvider }
        }, signal, reserved)
        compactOnly = { conn, id: resumed.thread.id }
        if (resumed.thread.id !== codexThreadId) return null
      }
      // Codex runs the compaction as a turn of its own: its `turn/completed` says how it went.
      let done!: (turn: CodexTurn) => void
      let fail!: (reason: unknown) => void
      const completed = new Promise<CodexTurn>((resolve, reject) => { done = resolve; fail = reject })
      completed.catch(() => undefined)
      const compaction: CompactionTurn = { sent: false, done, fail }
      this.compactions.set(codexThreadId, compaction)
      try {
        if (signal.aborted) throw stopReason(signal)
        // Not tied to the signal: once sent, a stop has to interrupt what Codex started.
        this.assertAccount(conn)
        compaction.sent = true
        const start = conn.request('thread/compact/start', { threadId: codexThreadId })
        try {
          await abortable(start, signal)
          const turn = await abortable(completed, signal)
          if (turn.status === 'failed') throw new Error(this.redact(turn.error?.message ?? 'Codex could not compact this thread'))
          if (turn.status !== 'completed') throw new Error('Codex stopped compacting this thread')
        } catch (error) {
          if (!signal.aborted) {
            // The process went away: whether it compacted the thread before it went cannot be known.
            if (conn.signal.aborted) {
              this.forgetConversation(threadId)
              throw new Error('Codex stopped while compacting this thread')
            }
            throw error
          }
          start.catch(() => undefined)
          if (!(await this.interruptCompaction(conn, codexThreadId, compaction, start, completed))) this.forgetConversation(threadId)
          throw stopReason(signal)
        }
      } finally {
        this.compactions.delete(codexThreadId)
      }
      if (compactOnly) {
        compactUnload = this.unloadThread(conn, compactOnly.id)
        await abortable(compactUnload, signal).catch((error: unknown) => {
          this.forgetConversation(threadId)
          throw error
        })
      }
      // Stopped while the thread was let go: the compaction is not taken, and the thread it compacted is dropped.
      if (signal.aborted) {
        this.forgetConversation(threadId)
        throw stopReason(signal)
      }
      return {
        provider: CODEX_PROVIDER_ID,
        instanceId: saved.instanceId ?? instanceId ?? CODEX_INSTANCE_ID,
        sessionId: codexThreadId,
        headEntryId
      }
    } catch (error) {
      // An older Codex without `thread/compact/start`, or a thread it no longer has.
      if (error instanceof CodexRpcError && !signal.aborted) return null
      throw error
    } finally {
      this.activeThreads.delete(threadId)
      if (compactOnly) {
        const { conn, id } = compactOnly
        if (!compactUnload) void this.unloadThread(conn, id)
        // A subsequent chat needs to resume the compacted thread with its own launch config.
        // A still-loaded compaction thread would silently keep the temporary config.
        if (this.app?.conn === conn && this.app.unloading.has(id)) this.app.recycleRequired = true
      }
      await releaseThreads?.()
      this.closeWhenIdle(CODEX_IDLE_CLOSE_MS)
    }
  }

  /**
   * The runner's single request (a thread title, a branch name, a pull request draft, a commit message, a bot's name or
   * digest; `oneShot/runner.ts`). It reads the sign-in as last checked: it never waits for a check, nor starts one.
   *
   * - `codex:direct` (OpenAI's own provider, a ChatGPT sign-in): one direct request with no tools to the ChatGPT backend
   *   with Codex's own access token (`runCodexDirectOneShot`), on any model Codex lists. Nothing of Codex's setup is in it.
   * - `codex:app_server` (any other provider: a managed entry's): one turn on an ephemeral Codex thread (never written to
   *   Codex's history) with the system text as its base instructions, a read-only sandbox in a folder of its own, no
   *   approvals, Codex's native tools and web search off, and every MCP server off (`codexOneShotConfig`); refused when the
   *   user's MCP servers cannot be listed. Codex still offers tools config cannot remove (`apply_patch` on some models,
   *   `request_user_input`), so any tool call it reports ends the request (best-effort). The answer is the turn's last
   *   agent message.
   */
  oneShotTransport(spec: Pick<OneShotSpec, 'model' | 'effort' | 'task'>): OneShotTransport {
    return { send: async (wire, events, signal) => (await this.oneShotRequest(spec, wire, events, signal)).text }
  }

  /** Signed in as the last check found, read only: a single request neither waits for nor starts a check. */
  private signedInAsChecked(): boolean {
    return !this.stopped && !this.settingsError && !this.signedOut() && Boolean(this.binary()) && this.probeResult?.result.kind === 'signed_in'
  }

  /** The agreed route's address and key, read now for one direct request; throws why it can't be used. */
  private routeTableNow(): RunnableTable {
    if (this.stopped || this.settingsError || this.signedOut() || (this.probeResult && this.probeResult.result.kind !== 'signed_in'))
      throw harnessAppError({ code: 'signed_out', message: this.signInMessage() })
    const read = routeTable(this.agreedRoute()!, readCodexConfig(this.codexHome()))
    if (!read.ok) throw harnessAppError({ code: 'signed_out', message: read.message })
    this.secrets.add(read.table.key)
    return read.table
  }

  /**
   * The picture models of this entry's own account. On an agreed route, the ones its address lists (the key check's
   * answer); on OpenAI's own provider, Codex's own picture model while the ChatGPT plan is a paid one, as Codex offers it.
   */
  imageModels(): ImageModelFacts[] {
    if (this.customRoute()) return codexImageModels(this.keyCheck?.result.kind === 'ok' ? this.keyCheck.result.imageModels : [])
    const account = this.directOneShots() && this.signedInAsChecked() ? this.probeResult?.result : undefined
    return account?.kind === 'signed_in' && paidChatGptPlan(account.planType) ? codexImageModels([CODEX_IMAGE_MODEL]) : []
  }

  /** One picture on this entry's own account (`runCodexImage`): one request, with the sign-in or key its chats use. */
  async generateImage(spec: ImageRequestSpec, signal: AbortSignal): Promise<GeneratedImage> {
    const controller = new AbortController()
    this.controllers.add(controller)
    const ends = AbortSignal.any([signal, controller.signal])
    let sent = false
    try {
      ends.throwIfAborted()
      const access = this.customRoute() ? await this.routeImageAccess(spec.model, ends) : await this.chatGptImageAccess(spec.model, ends)
      sent = true
      return await runCodexImage({ ...spec, ...access }, ends, this.dependencies.fetch)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof ImageRequestError || error instanceof AppError) throw error
      // Codex was stopped, or could not be asked for its sign-in: whether the request had gone out decides if another may be sent.
      throw new ImageRequestError(sent ? 'no_answer' : 'unreachable', this.redact(error instanceof Error ? error.message : String(error)))
    } finally {
      this.controllers.delete(controller)
    }
  }

  /** The account just read may differ from the one a picture was offered on (a replaced key, an ended plan). */
  private assertImageModel(id: string): void {
    if (!this.imageModels().some((model) => model.id === id)) throw new ImageRequestError('unsupported', `This account does not list ${id} now.`)
  }

  private async routeImageAccess(model: string, signal: AbortSignal): Promise<{ token: string; baseUrl: string }> {
    // A key replaced since the last check gets its own, so the models listed are this key's.
    await abortable(this.routeAccount(this.agreedRoute()!, signal), signal)
    const table = this.routeTableNow()
    if (this.keyCheck?.subject !== routeSubject(table)) throw new ImageRequestError('unsupported', 'The API key changed while its models were read.')
    this.assertImageModel(model)
    return { token: table.key, baseUrl: table.baseUrl }
  }

  /** Codex's ChatGPT sign-in for one picture. Its process is let go once it gave the token: the request needs only that. */
  private async chatGptImageAccess(model: string, signal: AbortSignal): Promise<{ token: string; baseUrl: string; headers: Record<string, string> }> {
    if (!this.signedInAsChecked()) throw harnessAppError({ code: 'signed_out', message: this.signInMessage() })
    // Held so the idle close doesn't end the process while it is asked.
    const key = `image:${randomUUID()}`
    this.activeThreads.add(key)
    let release: (() => Promise<void> | undefined) | undefined
    try {
      const admission = await this.verifiedConnection(signal, new Set(), { tokenOnly: true })
      release = admission.release
      const token = await abortable(this.chatGptToken(admission.conn, signal), signal)
      if (!token) throw harnessAppError({ code: 'signed_out', message: 'Codex did not give its ChatGPT sign-in for this request. Sign in to Codex again in Settings → Providers.' })
      this.assertAccount(admission.conn)
      // Changed while it was read: held for this picture, the process is only marked for replacement, and gave the old one.
      if (this.app && this.credentialsChanged(this.app)) throw new ImageRequestError('busy', 'The Codex sign-in changed while it was read.')
      this.assertImageModel(model)
      const account = chatGptTokenWorkspace(token)
      return { token, baseUrl: `${this.dependencies.directBaseUrl ?? CHATGPT_CODEX_BASE_URL}/codex`, headers: { originator: 'mousse', ...(account ? { 'chatgpt-account-id': account } : {}) } }
    } finally {
      this.activeThreads.delete(key)
      void release?.()?.catch(() => undefined)
      this.closeWhenIdle(CODEX_IDLE_CLOSE_MS)
    }
  }

  private async oneShotRequest(spec: Pick<OneShotSpec, 'model' | 'effort' | 'task'>, wire: OneShotWireRequest, events: OneShotEvents, signal: AbortSignal): Promise<{ text: string }> {
    signal.throwIfAborted()
    // Held for the whole request, so the idle close never ends the process under it.
    const key = `one-shot:${randomUUID()}`
    this.activeThreads.add(key)
    let codexThreadId: string | undefined
    let conn: CodexConnection | undefined
    let turnId: string | undefined
    let ended = false
    let lost: (() => void) | undefined
    let releaseThreads: (() => Promise<void> | undefined) | undefined
    try {
      const cachedModels = this.settings.models ?? []
      const effort = spec.effort ?? supportedEffortOf(spec.model, cachedModels, EFFORTS)
      const { baseId } = parseThinkingSuffixFromModelId(spec.model)
      if (this.customRoute()) {
        const table = this.routeTableNow()
        const known = baseId === 'default' ? cachedModels[0] : cachedModels.find((model) => model.id === baseId)
        const modelId = known?.id ?? (baseId === 'default' ? undefined : baseId)
        if (!modelId)
          throw harnessAppError({ code: 'model_unavailable', message: `Codex does not list ${baseId}. Refresh models or choose another title model in Settings → Agents.` })
        const directImages = known?.images ? wire.images : undefined
        const controller = new AbortController()
        this.controllers.add(controller)
        try {
          return await runCodexResponsesOneShot({
            model: modelId,
            effort: effort ?? namingEffortFromOption(spec, known) ?? known?.defaultEffort,
            token: table.key,
            baseUrl: table.baseUrl,
            system: wire.system,
            prompt: wire.prompt,
            ...(directImages?.length ? { images: directImages } : {}),
            events
          }, AbortSignal.any([signal, controller.signal]), this.dependencies.responsesStream)
        } finally {
          this.controllers.delete(controller)
        }
      }
      if (!this.signedInAsChecked()) throw harnessAppError({ code: 'signed_out', message: this.signInMessage() })
      const reserved = new Set<string>()
      const admission = await this.verifiedConnection(signal, reserved)
      conn = admission.conn
      releaseThreads = admission.release
      if (this.directOneShots()) {
        const token = await abortable(this.chatGptToken(conn, signal), signal)
        // The route admitted was a direct request on Codex's ChatGPT sign-in: without its token it is not sent at all.
        if (!token) throw harnessAppError({ code: 'signed_out', message: 'Codex did not give its ChatGPT sign-in for this request. Sign in to Codex again in Settings → Providers.' })
        const listed = await abortable(this.listedModel(conn, baseId), signal)
        if (!listed)
          throw harnessAppError({ code: 'model_unavailable', message: `Codex does not list ${baseId}. Refresh models or choose another title model in Settings → Agents.` })
        this.assertAccount(conn)
        const directImages = Array.isArray(listed.inputModalities) && listed.inputModalities.includes('image') ? wire.images : undefined
        // Always the listed model, `default` included, with its own default effort when none is chosen.
        return await runCodexDirectOneShot({
          model: listed.model || listed.id,
          effort: effort ?? namingEffort(spec, listed) ?? listed.defaultReasoningEffort,
          token,
          system: wire.system,
          prompt: wire.prompt,
          ...(directImages?.length ? { images: directImages } : {}),
          events,
          ...(this.dependencies.directBaseUrl ? { baseUrl: this.dependencies.directBaseUrl } : {})
        }, signal, this.dependencies.directStream)
      }
      const cwd = this.standaloneWorkspace('one-shot')
      await this.assertRouteLayers(conn, cwd, signal)
      const locked = codexOneShotConfig((await abortable(readCodexUserSetup(conn, cwd), signal)).mcpServers)
      if (!locked)
        throw new AppError({ code: 'policy_unenforceable', message: 'Mousse could not read which MCP servers Codex has on, so it did not send this request.', errorInfo: { category: 'unavailable', retryable: false } })
      // Checked with this Codex, not a saved listing: a model whose subagents cannot be turned off never runs one.
      const listed = await abortable(this.listedModel(conn, baseId), signal)
      if (!listed || !codexOneShotRunsOn(listed.multiAgentVersion))
        throw harnessAppError({ code: 'unsupported', message: `${listed?.displayName || baseId} can start subagents that Mousse cannot turn off for a single request, so it cannot ${ONE_SHOT_TASK_TEXT[spec.task ?? 'title']}. Choose another title model in Settings → Agents, or Automatic.` })
      // Always the checked model, `default` included: left out, Codex would run the model the user's or a
      // profile's config names, which was never checked.
      const pinned = listed.model || listed.id
      const model = { model: pinned }
      const turnEffort = effort ?? namingEffort(spec, listed)
      const instructions = [wire.instruction, wire.system].filter((part): part is string => Boolean(part?.trim())).join('\n\n')
      const started = await this.requestThread(conn, 'thread/start', {
        cwd,
        approvalPolicy: 'never',
        sandbox: 'read-only',
        ...model,
        modelProvider: this.modelProvider,
        config: { ...locked, model_provider: this.modelProvider },
        baseInstructions: instructions,
        ephemeral: true
      }, signal, reserved)
      const threadId = started.thread.id
      codexThreadId = threadId
      // A thread Codex opened on another model than the checked one never runs a turn.
      if (started.model !== pinned)
        throw harnessAppError({ code: 'unsupported', message: `Codex opened this request on ${started.model} instead of ${pinned}, so Mousse did not send it.` })
      events.activity()
      // The turn's agent messages by item, and its end.
      const messages = new Map<string, string>()
      let done!: (turn: CodexTurn) => void
      const completed = new Promise<CodexTurn>((resolve) => { done = resolve })
      this.oneShots.set(threadId, (notification) => {
        // A tool ends the request (the runner stops it) before anything else runs, a slow activity callback included.
        const started = notificationParams(notification, 'item/started')?.item
        if (started && !CODEX_ONE_SHOT_ITEMS.has(started.type)) {
          events.tool(started.type)
          return
        }
        events.activity()
        const delta = notificationParams(notification, 'item/agentMessage/delta')
        if (delta) {
          messages.set(delta.itemId, (messages.get(delta.itemId) ?? '') + delta.delta)
          events.text(delta.delta)
          return
        }
        const item = notificationParams(notification, 'item/completed')?.item
        if (item?.type === 'agentMessage' && 'text' in item) {
          messages.delete(item.id)
          messages.set(item.id, item.text)
          return
        }
        const end = notificationParams(notification, 'turn/completed')
        if (end && (turnId === undefined || end.turn.id === turnId)) done(end.turn)
      })
      this.assertAccount(conn)
      events.sending()
      const acceptsImages = Array.isArray(listed.inputModalities) && listed.inputModalities.includes('image')
      const imageInputs = acceptsImages ? (wire.images ?? []).filter(codexTakesImage).map(codexImageInput) : []
      const turn = await conn.request('turn/start', {
        threadId,
        input: [textInput(wire.prompt), ...imageInputs],
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
        ...model,
        ...(turnEffort ? { effort: turnEffort } : {})
      })
      // Not tied to the signal: once sent, a stop has to interrupt the turn Codex started.
      turnId = turn.turn.id
      const connection = conn
      const gone = new Promise<never>((_resolve, reject) => {
        lost = (): void => reject(new Error('Codex stopped before it answered.'))
        if (connection.signal.aborted) lost()
        else connection.signal.addEventListener('abort', lost, { once: true })
      })
      gone.catch(() => undefined)
      const result = await abortable(Promise.race([completed, gone]), signal)
      ended = true
      if (result.status === 'failed') throw new Error(this.redact(result.error?.message ?? 'Codex could not answer.'))
      if (result.status !== 'completed') throw new Error('Codex stopped before it answered.')
      return { text: [...messages.values()].pop() ?? '' }
    } finally {
      if (lost) conn?.signal.removeEventListener('abort', lost)
      if (codexThreadId) this.oneShots.delete(codexThreadId)
      if (conn && codexThreadId && !conn.signal.aborted) {
        // A stopped request ends its turn on Codex's side too; then the thread is let go.
        if (!ended && turnId) await conn.request('turn/interrupt', { threadId: codexThreadId, turnId }, { timeoutMs: 5_000 }).catch(() => undefined)
        void this.unloadThread(conn, codexThreadId)
      }
      this.activeThreads.delete(key)
      await releaseThreads?.()
      this.closeWhenIdle(CODEX_IDLE_CLOSE_MS)
    }
  }

  /**
   * `model` as this Codex lists it (`model/list`, hidden models included), or its default model for
   * `default`. Undefined when Codex does not list it.
   */
  private async listedModel(conn: CodexConnection, model: string): Promise<CodexModel | undefined> {
    let cursor: string | null = null
    for (let page = 0; page < 10; page += 1) {
      const response: ModelListResponse = await conn.request('model/list', { includeHidden: true, ...(cursor ? { cursor } : {}) })
      const found = response.data.find((entry) => (model === CODEX_DEFAULT_MODEL_ID ? entry.isDefault : entry.id === model || entry.model === model))
      if (found) return found
      cursor = response.nextCursor
      if (!cursor) return undefined
    }
    return undefined
  }

  /**
   * Ends a stopped `/compact` on Codex's side: once Codex accepted it, its compaction turn (by id when Codex named
   * it, else whatever turn the thread runs) is interrupted, and its end awaited. True when the thread still holds the
   * full history: Codex refused the compaction, or its turn ended interrupted or failed. False when that cannot be
   * shown in time, or the compaction completed anyway.
   */
  private async interruptCompaction(
    conn: CodexConnection,
    codexThreadId: string,
    compaction: CompactionTurn,
    start: Promise<unknown>,
    completed: Promise<CodexTurn>
  ): Promise<boolean> {
    const deadline = Date.now() + (this.dependencies.compactSettleMs ?? COMPACT_SETTLE_MS)
    const accepted = await settleWithin(start.then(() => true, () => false), deadline - Date.now())
    if (accepted === false) return true
    void conn.request('turn/interrupt', { threadId: codexThreadId, turnId: compaction.turnId ?? '' }, { timeoutMs: INTERRUPT_TIMEOUT_MS }).catch(() => {
      /* the compaction ended meanwhile, or the process is gone: its end (or none) decides */
    })
    const turn = await settleWithin(completed.catch(() => undefined), deadline - Date.now())
    return turn?.status === 'interrupted' || turn?.status === 'failed'
  }

  /** The last verified ChatGPT account. The gateway hashes its subject for account routing. */
  account(): { label?: string; subject?: string; email?: string; workspaceId?: string } | undefined {
    const result = this.probeResult?.result
    if (result?.kind !== 'signed_in') return undefined
    let parsedEmail: string | undefined
    let workspaceId: string | undefined
    const rawSubject = result.subject
    if (rawSubject?.startsWith('chatgpt:')) {
      const candidate = rawSubject.slice('chatgpt:'.length).trim().toLowerCase()
      if (candidate.includes('@')) parsedEmail = candidate
    } else if (rawSubject?.startsWith('[')) {
      try {
        const parsed = JSON.parse(rawSubject) as unknown
        if (Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0].startsWith('chatgpt:terminal-workspace:')) {
          workspaceId = parsed[0].slice('chatgpt:terminal-workspace:'.length).trim() || undefined
          if (typeof parsed[1] === 'string' && parsed[1].includes('@')) parsedEmail = parsed[1].trim().toLowerCase()
        }
      } catch {
        // Ignore unparseable subject strings.
      }
    }
    const email = result.email?.trim().toLowerCase() ?? parsedEmail
    const plan = result.planType ? result.planType[0]!.toUpperCase() + result.planType.slice(1) : ''
    const subject = rawSubject ?? (email ? 'chatgpt:' + email : undefined)
    return {
      label: result.label ?? (plan ? 'ChatGPT ' + plan : 'ChatGPT'),
      ...(subject ? { subject } : {}),
      ...(email ? { email } : {}),
      ...(workspaceId ? { workspaceId } : {})
    }
  }

  /**
   * Disconnects this profile in Mousse only; the terminal sign-in is never logged out. The gateway
   * keeps the signed-out flag in the instance config.
   */
  async logout(): Promise<void> {
    this.scope += 1
    this.settings.threads = {}
    this.probeResult = undefined
    this.lastLimits = undefined
    this.save()
    this.abortInFlight()
    if (this.app) this.closeConnection(this.app.conn, 'disconnected', 'logout')
  }

  /**
   * `codex` as Mousse starts it, with the environment of its own commands (the sign-in check, turns):
   * what the sign-in and sign-out of an instance with its own home run with. Its arguments end with
   * the entry's telemetry switch (`codex -c analytics.enabled=false login …`): the subcommand goes
   * after them. Undefined when no executable is found.
   */
  authLaunch(): { command: string; args: string[]; env: NodeJS.ProcessEnv } | undefined {
    const launch = this.launchTarget()
    return launch ? { command: launch.command, args: [...launch.args, ...(this.options.telemetry?.()?.args ?? [])], env: this.environment() } : undefined
  }

  /**
   * What Codex says of the account in this instance's environment now, whatever Mousse recorded (a
   * disconnect included). A process that is already running
   * answers for the account it started with: callers that just changed the sign-in stop every
   * process first (`stopAll`). `unknown`: it did not answer.
   */
  async authState(): Promise<'signed_in' | 'signed_out' | 'unknown'> {
    if (this.stopped || !this.binary()) return 'unknown'
    try {
      const result = await this.probe()
      return result.kind === 'signed_in' ? 'signed_in' : result.kind === 'signed_out' ? 'signed_out' : 'unknown'
    } finally {
      this.closeWhenIdle(CODEX_CHECK_CLOSE_MS)
    }
  }

  /**
   * Takes the sign-in the CLI now holds in this home as the instance's: every process that started
   * under the old one ends (a long-lived app-server keeps the account it started with), the listed
   * models are forgotten (the plan may list others), and a new process says who is signed in,
   * whatever Mousse has flagged (the gateway clears a sign-out flag once the sign-in succeeded).
   * True when the home reads signed in; rejects when a process could not be stopped.
   */
  async reconnect(): Promise<boolean> {
    await this.stopAll('The Codex sign-in changed')
    this.lastLimits = undefined
    this.clearModels()
    const state = await this.authState()
    this.probeResult = undefined
    return state === 'signed_in'
  }

  /**
   * Another service of this instance writes its settings from now on (its home changed): this one
   * finishes its turns but never writes the file again, so one file never has two writers.
   */
  freezeSettings(): void {
    this.settingsFrozen = true
  }

  /** The executable path, launch args and environment set in Settings → Providers. */
  async cliConfig(): Promise<CliProviderConfig> {
    const launch = this.launchTarget()
    const stored = this.launchSettings()
    return {
      instanceId: CODEX_INSTANCE_ID,
      ...(stored.binaryPath ? { binaryPath: stored.binaryPath } : {}),
      ...(launch ? { resolvedBinaryPath: launch.path } : {}),
      version: await (this.dependencies.versions ?? sharedCliVersions).version(launch, this.environment()),
      args: storedCliArgs(stored),
      env: storedCliEnv(stored)
    }
  }

  /** Checks launch settings before the gateway saves them: an executable that cannot run. */
  validateLaunch(patch: CliProviderConfigPatch): void {
    if (typeof patch.binaryPath === 'string') requireExecutable(patch.binaryPath, 'Codex')
  }

  /**
   * The launch settings changed. The app-server process is long-lived, so one started with the old
   * settings is replaced: at once when idle, otherwise when its running turns and checks finish.
   */
  launchChanged(): void {
    this.launchGeneration += 1
    if (!this.app) return
    if (this.busy()) this.closeWhenIdle(CODEX_CHECK_CLOSE_MS)
    else this.closeProcess('launch settings changed', 'launchChanged')
  }

  /**
   * Stops every app-server process of this service and waits until it has exited, so nothing keeps
   * running with what that process cached (a token of a sign-in that changed). Running chats fail;
   * a launch being prepared never starts. The service stays usable: the next use starts a new
   * process, which checks its account again.
   */
  async stopAll(reason: string): Promise<void> {
    this.authGeneration += 1
    this.launchEpoch += 1
    for (const preparing of this.preparing) preparing.abort(new Error(reason))
    this.abortInFlight(reason)
    this.probeResult = undefined
    // A launch being prepared never starts (the epoch moved on), and a spawned process is tracked
    // from its spawn: one still initializing is closed with the rest at once, never awaited.
    await this.stopProcesses([...this.processes], 'restarted', `stopAll: ${reason}`)
  }

  /**
   * The CLI's owner is replacing its executable (`held`), or has finished. Meanwhile no app-server
   * starts: a turn or request that needs one waits, then starts on the new executable. A process
   * started now would hold the files the update replaces (issue #2264).
   */
  holdExecutable(held: boolean): void {
    if (held) {
      if (this.held) return
      let release!: () => void
      const done = new Promise<void>((resolve) => { release = resolve })
      this.held = { done, release }
      return
    }
    const current = this.held
    this.held = undefined
    current?.release()
  }

  /**
   * A turn on this entry is being set up (its workspace and snapshots, which can take many seconds): the app-server
   * starts and its sign-in is checked now, so the turn finds both done. Nothing when a process is up or starting, the
   * CLI is being updated, or the entry cannot run a turn (stopped, signed out in Mousse, no executable, a sign-in
   * that last read as not signed in). The process then closes as one a turn used would (`CODEX_IDLE_CLOSE_MS`); a
   * failure here is left for the turn to meet and report.
   */
  warm(): void {
    if (this.stopped || this.settingsError || this.signedOut() || !this.binary()) return
    if (this.app) this.closeWhenIdle(CODEX_IDLE_CLOSE_MS)
    if (this.app || this.launching || this.held || this.draining) return
    if (this.probeResult && this.probeResult.result.kind !== 'signed_in') return
    void (async () => {
      await this.connection()
      await this.status()
    })().catch(() => undefined).finally(() => this.closeWhenIdle(CODEX_IDLE_CLOSE_MS))
  }

  /** Resolves once every process this service started has exited (a stopped service's last ones included). */
  async processesExited(): Promise<void> {
    await Promise.all([...this.processes].map((entry) => entry.exited))
  }

  /**
   * Closes `live` (the attached process and detached ones still shutting down), kills each tree
   * that has not exited after the grace, and waits for every exit. Rejects when a kill throws or a
   * process is still running at the deadline: the caller must not assume it stopped.
   */
  private async stopProcesses(live: LiveProcess[], reason: CodexCloseReason, caller: string): Promise<void> {
    if (!live.length) return
    const timing = this.dependencies.stopTiming ?? {}
    const killAfterMs = timing.killAfterMs ?? CODEX_STOP_KILL_AFTER_MS
    const deadlineMs = timing.exitDeadlineMs ?? CODEX_STOP_EXIT_DEADLINE_MS
    // `lost` fails the runs on the attached one; a detached one is closed again (harmless).
    for (const entry of live) this.closeConnection(entry.conn, reason, caller)
    const failures: string[] = []
    await Promise.all(live.map(async (entry) => {
      if (entry.process.windowsTree) {
        try {
          await entry.process.windowsTree.stop()
        } catch (error) {
          failures.push(error instanceof Error ? error.message : String(error))
        }
        return
      }
      if (await exitWithin(entry.exited, killAfterMs)) return
      try {
        // The exit deadline starts once the kill has landed: reading the process list may take seconds on a busy computer.
        await (this.dependencies.killTree ?? defaultKillTree)(entry.process)
      } catch (error) {
        failures.push(`the kill failed (${error instanceof Error ? error.message : String(error)})`)
        return
      }
      if (!(await exitWithin(entry.exited, deadlineMs))) failures.push('it did not exit in time')
    }))
    if (failures.length) throw new Error(`Codex could not be stopped: ${failures.join('; ')}.`)
  }

  /**
   * Stops the service for good. Resolves once every process it started has exited, a tree that outlived the grace
   * killed (`stopProcesses`), so a daemon that stops never leaves one running; one that could not be stopped is logged.
   */
  async stop(): Promise<void> {
    this.stopped = true
    for (const preparing of this.preparing) preparing.abort(new Error('Codex provider is stopped'))
    if (this.idleClose) clearTimeout(this.idleClose.timer)
    this.idleClose = undefined
    this.abortInFlight()
    if (this.app) this.closeConnection(this.app.conn, 'stopped', 'stop')
    const results = await Promise.allSettled([this.stopProcesses([...this.processes], 'stopped', 'stop'), this.draining])
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failures.length) throw new AggregateError(failures.map((failure) => failure.reason), 'Codex processes could not be stopped')
  }

  private abortInFlight(reason = 'Codex was disconnected'): void {
    for (const controller of this.controllers) controller.abort(new Error(reason))
    for (const threadId of this.activeThreads) this.questions.dismissAllForThread(threadId)
  }

  // -------------------------------------------------------------------------------------------
  // App-server process

  private connection(): Promise<CodexConnection> {
    if (this.stopped) return Promise.reject(new Error('Codex provider is stopped'))
    if (this.draining) return this.draining.then(() => this.connection())
    if (this.held) return this.held.done.then(() => this.connection())
    if (this.app && !this.app.conn.signal.aborted) {
      try {
        this.assertTerminalCredentials(this.app.conn)
        return this.app.ready
      } catch (error) {
        if (error instanceof TerminalCredentialsChanged) return this.connection()
        return Promise.reject(error)
      }
    }
    const target = this.launchTarget()
    if (!target) return Promise.reject(new Error('Codex CLI not found. Install the Codex CLI first.'))
    const route = this.options.modelRoute?.()
    const routeKey = this.routeKey()
    const prepare = route ? (signal: AbortSignal) => this.routeLaunchAfter(route, signal) : this.options.prepareLaunch
    if (!prepare) return this.launch(target)
    if (this.launching) return this.launching
    const epoch = this.launchEpoch
    const preparing = new AbortController()
    this.preparing.add(preparing)
    const launching = prepare(preparing.signal)
      .then((extras) => {
        // A stop while the launch was prepared wins: what it prepared is released, nothing starts.
        if (this.stopped || epoch !== this.launchEpoch) {
          extras.onExit()
          throw new Error(this.stopped ? 'Codex provider is stopped' : 'Codex was restarted')
        }
        return this.launch(target, extras, routeKey)
      })
      .finally(() => {
        this.preparing.delete(preparing)
        if (this.launching === launching) this.launching = undefined
      })
    this.launching = launching
    return launching
  }

  /** Starts the app-server process and initializes it. */
  private launch(target: CliLaunch, extras?: CodexLaunchExtras, launchedRoute = this.routeKey()): Promise<CodexConnection> {
    let process: CodexProcess
    let terminalAuth: Pick<TerminalAuth, 'home' | 'atLaunch'> | undefined
    let spawnAt = 0
    let program: CodexProgram
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      const env = withEnforced({ ...this.environment(), ...extras?.env }, this.options.telemetry?.()?.env)
      if (!this.options.account) {
        const home = env.CODEX_HOME ? resolve(this.dir, env.CODEX_HOME) : join(homedir(), '.codex')
        terminalAuth = { home, atLaunch: terminalAuthState(home) }
      }
      // On macOS a standalone install starts by its release's executable, so a bot's sandbox can start it again (`codexProgram`).
      program = codexProgram(target, this.dependencies.platform)
      const { launch } = program
      spawnAt = performance.now()
      process = (this.dependencies.launch ?? spawnCodexAppServer)({
        binary: launch.command,
        ...(launch.args.length ? { entryArgs: launch.args } : {}),
        // The telemetry switch last: a later -c wins over the entry's own and Mousse's.
        args: this.appServerArgs(extras?.args),
        env,
        cwd: this.dir
      })
    } catch (error) {
      extras?.onExit()
      return Promise.reject(error)
    }
    const conn = new CodexAppServerClient(process, { defaultTimeoutMs: this.dependencies.requestTimeoutMs, secrets: () => this.secrets })
    const launchTiming: CodexLaunchTiming = { at: spawnAt, spawnMs: performance.now() - spawnAt }
    this.launchTimes.set(conn, launchTiming)
    // The Codex package this process runs: a bot's commands must be able to read it (`codexPackageOf`).
    this.packages.set(conn, program.codexPackage)
    this.trackProcess(process, conn, () => extras?.onExit())
    const statuses = new ThreadStatuses()
    conn.onNotification((notification) => this.route(conn, notification, statuses))
    conn.setServerRequestHandler(async (request) => {
      this.assertAccount(conn)
      const result = await this.serve(request)
      this.assertAccount(conn)
      return result
    })
    conn.signal.addEventListener('abort', () => this.lost(conn, conn.signal.reason), { once: true })
    const clientInfo = this.options.clientInfo ?? { name: 'mousse', title: 'Mousse' }
    let initializeAt = 0
    const ready = Promise.resolve().then(() => {
      initializeAt = performance.now()
      return conn.request('initialize', {
        clientInfo: { ...clientInfo, version: mousseVersion() },
        // Experimental API: `thread/list` filters by ancestor. It also stops the server dropping experimental
        // notifications and keeps extra fields on approval requests; Mousse ignores both.
        capabilities: { experimentalApi: true, requestAttestation: false }
      })
    })
      .then(() => {
        launchTiming.initializeMs = performance.now() - initializeAt
        logMeasurement(`[codex-process] ${JSON.stringify({ pid: process.pid ?? null, spawnMs: Math.round(launchTiming.spawnMs), initializeMs: Math.round(launchTiming.initializeMs) })}`)
        conn.notify('initialized')
        return conn
      })
    ready.catch(() => this.closeConnection(conn, 'start failed', 'launch: initialize failed'))
    // The current store includes system and profile config. Native reuse also checks the running credential.
    const terminal: TerminalAuth | undefined = terminalAuth && {
      ...terminalAuth,
      fileStore: ready.then(() => conn.request('config/read', { cwd: this.dir }, { timeoutMs: 5_000 }))
        .then(({ config }) => Boolean(config && typeof config === 'object' && !Array.isArray(config) &&
          (config.cli_auth_credentials_store == null || config.cli_auth_credentials_store === 'file')))
        .catch(() => false)
    }
    this.app = { conn, ready, generation: this.launchGeneration, statuses, terminal, route: launchedRoute, accountRevision: 0, recycleRequired: false, threadUsers: new Set(), opening: new Set(), unloading: new Map(), capacityWaiters: new Set() }
    return ready
  }

  private environment(): NodeJS.ProcessEnv {
    return withEnforced(withUserEnv(this.options.env?.() ?? codexEnvironment(), storedCliEnv(this.launchSettings())), this.options.telemetry?.()?.env)
  }

  /** Something is using the process: a check, a model listing, or a turn. */
  private busy(): boolean {
    return Boolean(this.probing || this.listing || this.activeThreads.size || this.turns.size)
  }

  /** Keep replacement launches behind the old server's actual exit. */
  private drainProcess(conn: CodexConnection, reason: CodexCloseReason, caller: string): Promise<void> {
    const entry = [...this.processes].find((process) => process.conn === conn)
    // Closed now, so in-flight requests fail at once with the reason; the stop below then waits for the exit.
    this.closeConnection(conn, reason, caller)
    if (!entry) return Promise.resolve()
    const draining = Promise.resolve().then(() => this.stopProcesses([entry], reason, caller))
    this.draining = draining
    void draining.then(() => {
      if (this.draining === draining) this.draining = undefined
    }, (error: unknown) => console.warn('[codex] server drain failed', this.redact(String(error))))
    return draining
  }

  /**
   * Closes `conn` for `reason`, logged with its process, the caller and what still used it. A close under a turn
   * (one running on it, or admitted to it and starting) is a warning: that turn fails with the reason.
   */
  private closeConnection(conn: CodexConnection, reason: CodexCloseReason, caller: string): void {
    if (!conn.signal.aborted) {
      const app = this.app?.conn === conn ? this.app : undefined
      const fields = {
        pid: [...this.processes].find((entry) => entry.conn === conn)?.process.pid ?? null,
        reason,
        caller,
        turns: [...this.turns.values()].filter((run) => run.conn === conn).length,
        admitted: app?.threadUsers.size ?? 0
      }
      if (fields.turns || fields.admitted) logWarn('codex', 'app-server closed under a turn', undefined, fields)
      else logInfo('codex', `app-server closed ${JSON.stringify(fields)}`)
    }
    conn.close(reason)
  }

  /** Detaches and closes the process; `lost` then treats the exit as expected. */
  private closeProcess(reason: CodexCloseReason, caller: string): void {
    const app = this.app
    if (!app) return
    if (this.idleClose) clearTimeout(this.idleClose.timer)
    this.idleClose = undefined
    this.app = undefined
    this.clearLoaded()
    this.orphans.clear()
    // Its commands end with the process.
    this.forgetCommands()
    if ([...this.processes].some((entry) => entry.conn === app.conn && entry.process.windowsTree)) {
      void this.drainProcess(app.conn, reason, caller)
    } else this.closeConnection(app.conn, reason, caller)
  }

  /**
   * Closes the process `delay` ms from now unless something is using it then; an earlier close
   * already scheduled is pushed back, never brought forward. A process started with older launch
   * settings is the exception: it closes as soon as nothing uses it. The cached sign-in check
   * survives, so Codex stays listed; the next process proves its own sign-in before it gets a turn.
   */
  private closeWhenIdle(delay: number, retry = false): void {
    if (!this.app || this.stopped) return
    const stale = this.app.generation !== this.launchGeneration
    const at = Date.now() + (stale && !retry ? 0 : (this.dependencies.idleCloseMs ?? delay))
    if (this.idleClose && this.idleClose.at >= at && !stale) return
    if (this.idleClose) clearTimeout(this.idleClose.timer)
    const timer = setTimeout(() => {
      this.idleClose = undefined
      const app = this.app
      if (!app) return
      if (this.busy()) {
        this.closeWhenIdle(CODEX_CHECK_CLOSE_MS, true)
        return
      }
      // Detached first, so `lost` treats the exit as expected and keeps the sign-in result.
      this.closeProcess(app.generation === this.launchGeneration ? 'idle' : 'launch settings changed', 'closeWhenIdle')
    }, at - Date.now())
    timer.unref?.()
    this.idleClose = { timer, at }
  }

  /** The process is gone: every chat on it fails; the next use starts a new one. */
  private lost(conn: CodexConnection, reason: unknown): void {
    if (this.app?.conn !== conn) return
    const app = this.app
    this.app = undefined
    if (this.idleClose) clearTimeout(this.idleClose.timer)
    this.idleClose = undefined
    this.wakeCapacityWaiters(app)
    this.clearLoaded()
    this.orphans.clear()
    this.forgetCommands()
    // The next process must prove its own sign-in before it gets a turn. One closed because it takes a single use (an
    // opaque auth store) leaves its check, as `probe` does, so the entry stays listed between uses.
    if (!app.terminal?.coldOnly || this.credentialsChanged(app)) this.probeResult = undefined
    for (const [threadId, run] of [...this.turns]) {
      this.turns.delete(threadId)
      run.fail(reason)
    }
    // A compaction waiting for its end gets none now.
    for (const compaction of this.compactions.values()) compaction.fail(reason ?? new Error('Codex stopped'))
  }

  private route(conn: CodexConnection, notification: CodexNotification, statuses: ThreadStatuses): void {
    const app = this.app
    if (app?.conn !== conn || conn.signal.aborted) return
    if (notification.method === 'account/updated') {
      const updated = notificationParams(notification, 'account/updated')
      if (!app.terminal || (app.subject && (!app.threadOwner || updated?.authMode !== 'chatgpt'))) this.retireAccount(conn, 'account changed', 'account/updated')
      else {
        app.accountRevision += 1
        this.probeResult = undefined
        // Before the first reading, admission already owns the check. Later updates fence writes
        // until a fresh reading confirms the same account and workspace.
        if (app.subject) void this.status()
      }
      return
    }
    const closed = notificationParams(notification, 'thread/closed')
    if (closed) this.threadUnloaded(app, closed.threadId)
    // Recorded here, in the order the process sent them and before any response resolves.
    statuses.note(notification)
    this.noteCommand(notification)
    this.noteSandboxStart(notification)
    if (isWakeUp(notification))
      for (const held of this.turns.values()) {
        held.tree?.noteWake(notification)
        held.poke()
      }
    // Account-wide, not tied to a thread: every open run keeps the latest, for a usage limit it may hit.
    const limits = notificationParams(notification, 'account/rateLimits/updated')
    if (limits) {
      this.rememberLimits(limits.rateLimits, this.account()?.subject)
      for (const held of this.turns.values()) held.rateLimits = limits.rateLimits
      return
    }
    const threadId = (notification.params as { threadId?: unknown } | undefined)?.threadId
    if (typeof threadId !== 'string') return
    const oneShot = this.oneShots.get(threadId)
    if (oneShot) return oneShot(notification)
    const compaction = this.compactions.get(threadId)
    if (compaction?.sent) {
      // Only the compaction's own turn: the first that starts once it was asked for, then that turn by id. An end
      // before any start is another turn's (one stopped earlier still settling).
      const started = notificationParams(notification, 'turn/started')
      if (started?.turn?.id && compaction.turnId === undefined) {
        compaction.turnId = started.turn.id
        return
      }
      const completed = notificationParams(notification, 'turn/completed')
      if (completed && compaction.turnId !== undefined && completed.turn.id === compaction.turnId) {
        compaction.done(completed.turn)
        return
      }
      // The compaction turn's other events are its own too.
      const turnOf = notification.params as { turnId?: unknown; turn?: { id?: unknown } } | undefined
      if (compaction.turnId !== undefined && (turnOf?.turnId === compaction.turnId || turnOf?.turn?.id === compaction.turnId)) return
    }
    const run = this.turns.get(threadId)
    if (run) return run.inScope(() => run.handle(notification))
    // A native helper's own thread: its turn belongs to the run that started it.
    const owner = [...this.turns.values()].find((candidate) => candidate.helpers.has(threadId))
    const tracker = owner?.helpers ?? [...this.orphans.keys()].find((helpers) => helpers.has(threadId))
    if (tracker) {
      tracker.handle(notification)
      // A helper's own helpers keep the run open and are stopped with it, but get no rows of their own.
      if (owner && !tracker.isNested(threadId)) owner.inScope(() => owner.helperNotification(threadId, notification))
      // A stopped tracker is kept only while a helper still lacks its turn id, whichever path resolved it.
      if (!tracker.awaitingTurn()) this.orphans.delete(tracker)
      return
    }
    this.noteStray(notification, threadId)
  }

  private async serve(request: CodexServerRequest): Promise<unknown> {
    const params = (request.params ?? {}) as { threadId?: string; itemId?: string }
    // A native helper's request is the run that started it's own (docs/plans/tool-api.md §2.7): it is asked in that run's
    // thread, under that run's policy (bot, reader, approvals), and its item is read from the helper's own thread.
    const own = params.threadId ? this.turns.get(params.threadId) : undefined
    // Only the command and file-change approvals are a helper's that Mousse asks about; anything else a helper asks is
    // refused as before.
    const asksApproval = request.method === 'item/commandExecution/requestApproval' || request.method === 'item/fileChange/requestApproval'
    const host = !own && asksApproval && params.threadId ? [...this.turns.values()].find((candidate) => candidate.helpers.has(params.threadId!)) : undefined
    const run = own ?? host
    const helper = host ? params.threadId : undefined
    // Item ids are unique per thread only: a helper's item is never looked up among its parent's.
    const itemOf = (itemId: string | undefined): unknown => (itemId === undefined ? undefined : helper ? run!.helpers.item(helper, itemId) : run!.item(itemId))
    // The row a helper's call has in the run (`helperNotification`), so the steer hold sees it waiting on the person.
    const callOf = (itemId: string | undefined): string | undefined => (itemId === undefined ? undefined : helper ? `${helper}:${itemId}` : itemId)
    type Result<M extends keyof CodexServerRequestMap> = CodexServerRequestMap[M]['result']
    switch (request.method) {
      case 'item/commandExecution/requestApproval': {
        const approval = request.params as CodexServerRequestMap['item/commandExecution/requestApproval']['params']
        if (!run || run.questionSignal.aborted) return { decision: 'cancel' } satisfies Result<'item/commandExecution/requestApproval'>
        // A bot's turn: its authority answers, never a person.
        if (run.bot) {
          const asked = approval.command ?? (itemOf(approval.itemId) as { command?: string } | undefined)?.command
          const answer = codexBotCommand(run.bot, { command: typeof asked === 'string' ? asked : undefined, cwd: approval.cwd ? resolve(run.cwd, approval.cwd) : run.cwd, reason: approval.reason ?? null, additionalPermissions: approval.additionalPermissions })
          return { decision: run.questionSignal.aborted ? 'cancel' : answer.decision } satisfies Result<'item/commandExecution/requestApproval'>
        }
        if (run.readOnlyChild || run.refusesApprovals) return { decision: 'decline' } satisfies Result<'item/commandExecution/requestApproval'>
        // Full access never asks (Codex's own profile does not either; this is the backstop).
        if (permissionModeAllows(run.permissionMode, 'command')) return { decision: 'accept' } satisfies Result<'item/commandExecution/requestApproval'>
        const known = approval.command ?? (itemOf(approval.itemId) as { command?: string } | undefined)?.command
        const command = typeof known === 'string' && known.trim() ? known : undefined
        // Where the command runs: the directory Codex names (a relative one is under the turn's), else the turn's own.
        // The accept carries only a decision, so Codex starts the command where it proposed: that exact path is hashed,
        // never a lexically collapsed one. A path that cannot be pinned down gives no fingerprint.
        const where = exactDirectory(run.cwd, approval.cwd)
        const decision = await this.approve(
          run,
          `Allow Codex to run this command?\n${command ?? 'a command'}${approval.cwd ? `\nin ${approval.cwd}` : ''}${approval.reason ? `\n${approval.reason}` : ''}`,
          'command',
          // A command nobody can read has no stable description: no fingerprint, so no grant after a restart.
          // Everything else the request says (its reason, an environment, any field Codex adds) is part of the
          // action: a request that asks for more than the one a person allowed is another action.
          {
            name: 'commandExecution',
            input: command === undefined || where === undefined ? undefined : { command, cwd: where, params: requestDetails(approval, ['command', 'cwd']) },
            ...(where !== undefined ? { cwd: where } : {})
          },
          approval.reason,
          callOf(approval.itemId),
          helper
        )
        return { decision } satisfies Result<'item/commandExecution/requestApproval'>
      }
      case 'item/fileChange/requestApproval': {
        const approval = request.params as CodexServerRequestMap['item/fileChange/requestApproval']['params']
        if (!run || run.questionSignal.aborted) return { decision: 'cancel' } satisfies Result<'item/fileChange/requestApproval'>
        if (run.bot) {
          const listed = (itemOf(approval.itemId) as { changes?: Array<{ path: string; kind?: { type?: string; move_path?: string | null } }> } | undefined)?.changes ?? []
          const answer = codexBotFileChange(run.bot, {
            changes: listed.map((change) => ({ path: change.path, kind: change.kind?.type ?? 'update', ...(change.kind?.move_path ? { movePath: change.kind.move_path } : {}) })),
            cwd: run.cwd,
            grantRoot: approval.grantRoot ?? null
          })
          return { decision: run.questionSignal.aborted ? 'cancel' : answer.decision } satisfies Result<'item/fileChange/requestApproval'>
        }
        if (run.readOnlyChild || run.refusesApprovals) return { decision: 'decline' } satisfies Result<'item/fileChange/requestApproval'>
        // Edits go ahead under Auto-accept edits and Full access.
        if (permissionModeAllows(run.permissionMode, 'edit')) return { decision: 'accept' } satisfies Result<'item/fileChange/requestApproval'>
        const changes = (itemOf(approval.itemId) as { changes?: Array<{ path: string; diff?: string; kind?: unknown }> } | undefined)?.changes ?? []
        const preview = this.redact(changes.flatMap(({ path, diff }) => diff ? [`\n\n${path}\n${diff}`] : []).join(''))
        const decision = await this.approve(
          run,
          `Allow Codex to edit ${changes.length ? changes.map((change) => change.path).join(', ') : 'files'}?${approval.reason ? `\n${approval.reason}` : ''}${preview}`,
          'edit',
          // Only a change set Codex described in full (every change with its diff) has a stable action; a
          // session-wide write root widens the approval, so it is part of it. Otherwise there is no grant.
          {
            name: 'fileChange',
            input: changes.length && changes.every((change) => typeof change.diff === 'string' && change.diff.length > 0)
              ? { changes: changes.map((change) => ({ path: change.path, diff: change.diff, kind: change.kind ?? null })), grantRoot: approval.grantRoot ?? null, params: requestDetails(approval, ['grantRoot']) }
              : undefined,
            cwd: run.cwd
          },
          approval.reason,
          callOf(approval.itemId),
          helper
        )
        return { decision } satisfies Result<'item/fileChange/requestApproval'>
      }
      case 'item/tool/requestUserInput': {
        const input = request.params as CodexServerRequestMap['item/tool/requestUserInput']['params']
        if (!run || run.questionSignal.aborted) throw new Error('No Mousse turn is waiting for this answer')
        // Nobody answers a run whose approvals are `never`, or a bot's turn.
        if (run.refusesApprovals || run.bot) throw new Error(QUESTIONS_REFUSED_MESSAGE)
        // While a person is asked, the call is not a foreground tool: a steer waits for their answer instead, and never gives it.
        run.toolAwaiting(input.itemId, true)
        const answers = await this.questions.requestAnswers(
          input.questions.map((question) => ({
            id: question.id,
            prompt: question.header ? `${question.header}\n${question.question}` : question.question,
            options: (question.options ?? []).map((option) => ({ id: option.label, label: option.label }))
          })),
          run.mousseThreadId,
          { signal: run.questionSignal }
        ).finally(() => run.toolAwaiting(input.itemId, false))
        return {
          answers: Object.fromEntries(
            input.questions.map((question) => {
              const value = answers[question.id]
              return [question.id, { answers: Array.isArray(value) ? value : value ? [value] : [] }]
            })
          )
        } satisfies Result<'item/tool/requestUserInput'>
      }
      case 'item/permissions/requestApproval':
        // Extra sandbox permissions are never granted from Mousse.
        return { permissions: {}, scope: 'turn' } satisfies Result<'item/permissions/requestApproval'>
      case 'mcpServer/elicitation/request':
        return { action: 'decline', content: null, _meta: null } satisfies Result<'mcpServer/elicitation/request'>
      default:
        throw new CodexRpcError(request.method, RPC_METHOD_NOT_FOUND, `Mousse does not handle ${request.method}`)
    }
  }

  /**
   * Asks the user about a command or a file change. Mousse answers Codex with `accept` or `decline`
   * only: Codex's own "for this session" answer is not offered, because Mousse records "Always for
   * this thread" itself, and Codex would remember its allowance past a stricter mode.
   */
  private async approve(
    run: TurnRun,
    prompt: string,
    kind: 'command' | 'edit',
    tool: { name: string; input: unknown; cwd?: string },
    reason?: string | null,
    itemId?: string,
    /** The native helper's thread when the request is a helper's: shown on its mirror thread too, never answered by a rule. */
    helper?: string
  ): Promise<'accept' | 'decline' | 'cancel'> {
    // While a person is asked, the call is not a foreground tool: a steer waits for their answer instead, and never gives it.
    if (itemId) run.toolAwaiting(itemId, true)
    try {
      const answer = await this.questions.requestAnswers(
        [
          {
            id: 'permission',
            prompt,
            options: [
              { id: 'allow', label: 'Allow once' },
              { id: 'reject', label: 'Reject' }
            ]
          }
        ],
        run.mousseThreadId,
        {
          signal: run.questionSignal,
          approval: {
            action: kind,
            permissionKey: kind === 'command' ? PERMISSION_KEYS.codexCommand : PERMISSION_KEYS.codexFileChange,
            options: [
              { id: 'allow', decision: 'allow', scope: 'once' },
              { id: 'reject', decision: 'reject' }
            ],
            tool,
            // A request that says why it asks (a retry outside the sandbox, a network or path escalation) is more
            // than the plain one: never "always", never answered by a rule.
            ...(reason && reason.trim() ? { reason: reason.trim() } : {}),
            ...(helper ? { helper: { agentId: helper } } : {})
          }
        }
      )
      if (run.questionSignal.aborted) return 'cancel'
      return answer.permission === 'allow' ? 'accept' : 'decline'
    } catch {
      return run.questionSignal.aborted ? 'cancel' : 'decline'
    } finally {
      if (itemId) run.toolAwaiting(itemId, false)
    }
  }

  // -------------------------------------------------------------------------------------------
  // Turns

  /** The thread's turn ended, finished or not: its Codex thread, when it holds the turn, now holds the history up to `headEntryId`. */
  commitConversation(threadId: string, headEntryId: string | null): void {
    this.saveThread(threadId, withTurnEnd(this.settings.threads?.[threadId], headEntryId))
  }

  /**
   * Whether the thread still keeps `codexThreadId`, which a failed turn ran in: a turn that continues the failed one
   * resumes it (`continuesFailedRequest`), while the thread's next turn starts a new one.
   */
  keepsThread(threadId: string, codexThreadId: string | undefined): boolean {
    return codexThreadId !== undefined && this.settings.threads?.[threadId]?.codexThreadId === codexThreadId
  }

  /** Records whether the thread's Codex thread, while it is still `codexThreadId`, holds the running turn (`SessionHead.midTurn`). */
  private holdTurn(threadId: string, codexThreadId: string, holds: boolean): void {
    const saved = this.settings.threads?.[threadId]
    if (saved?.codexThreadId === codexThreadId && Boolean(saved.midTurn) !== holds) this.saveThread(threadId, withTurn(saved, holds))
  }

  private saveThread(threadId: string, saved: SavedThread | undefined): void {
    if (!saved) return
    this.settings.threads = { ...this.settings.threads, [threadId]: saved }
    this.save()
  }

  /** Interrupts the running turn on `codexThreadId`, if any. */
  async interrupt(codexThreadId: string | undefined): Promise<'interrupted' | 'not_active'> {
    const run = codexThreadId ? this.turns.get(codexThreadId) : undefined
    if (!run) return 'not_active'
    this.requestInterrupt(run)
    return 'interrupted'
  }

  /**
   * Stop of a Mousse thread (issue #417): the commands Codex started for it or for its helpers that
   * are still running after the Stop's `turn/interrupt` are killed, with everything they started.
   * Codex ends a command it waits on when the turn is interrupted, but a command it keeps as a
   * background terminal runs on until the app-server closes, and the app-server serves every thread.
   * The process list is read at once. Once it is read, or once every command ended (at most
   * `STOP_GRACE_MS`), the commands still running are killed: Codex's own end of a command is not
   * waited for on top of the list. Codex is then told to end what it still runs for those threads
   * (`cleanCommands`). Rejects, naming the command, when one is still running after that; the caller
   * says so in the thread.
   */
  async stopThread(threadId: string): Promise<'stopped' | 'not_active'> {
    const mine = () => [...this.runningCommands].filter(([, entry]) => entry.owner === threadId)
    if (mine().length === 0) return 'not_active'
    // Reading the list takes most of a second on Windows; it is read while Codex ends what it can.
    const listing = (this.dependencies.listProcesses ?? listProcesses)()
    await Promise.race([this.commandsEnd(() => mine().length === 0, this.dependencies.stopGraceMs ?? STOP_GRACE_MS), listing.then(() => undefined, () => undefined)])
    const left = mine()
    if (left.length === 0) return 'stopped'
    for (const [key] of left) this.runningCommands.delete(key)
    const proven = !this.unproven.has(threadId)
    this.unproven.add(threadId)
    const roots = [...this.processes].flatMap((entry) => (!entry.done && entry.process.pid ? [entry.process.pid] : []))
    // No process is left: its commands ended with it.
    if (roots.length === 0) {
      if (proven) this.unproven.delete(threadId)
      return 'stopped'
    }
    // One Codex runs every thread's commands: one that another thread runs too can't be told apart in the list, so only
    // Codex itself ends this thread's.
    const others = [...this.runningCommands.values()]
    const commands = left.map(([, entry]) => entry.command).filter((command) => !others.some((other) => commandsAlike(command, other.command)))
    let survivors: Array<{ pid: number; command: string }>
    let cleaned = false
    try {
      ;({ survivors } = await (this.dependencies.stopCommands ?? stopCommandProcesses)(roots, commands, { list: () => listing }))
    } catch (error) {
      throw new Error(`Codex's ${commands.length === 1 ? 'command' : 'commands'} ${commands.join(', ')} may still be running: ${error instanceof Error ? error.message : String(error)}.`)
    } finally {
      cleaned = await this.cleanCommands(new Set(left.map(([key]) => key.slice(0, key.indexOf('\n')))))
    }
    if (!cleaned && commands.length < left.length) throw new Error(`Codex's ${left.length === 1 ? 'command' : 'commands'} ${left.map(([, entry]) => entry.command).join(', ')} may still be running.`)
    if (survivors.length) {
      const names = survivors.map((entry) => `${entry.command} (process ${entry.pid})`).join(', ')
      throw new Error(`Codex's ${survivors.length === 1 ? 'command' : 'commands'} ${names} could not be stopped and may still be running.`)
    }
    if (proven && cleaned) this.unproven.delete(threadId)
    return 'stopped'
  }

  /**
   * Codex's own end of every command these threads of its still run: it knows each by its process, where the list only
   * matches by text. It ends the command's process group only, so the trees found in the list are killed first. False
   * when Codex could not be asked.
   */
  private async cleanCommands(codexThreadIds: ReadonlySet<string>): Promise<boolean> {
    const conn = this.app?.conn
    if (!conn || conn.signal.aborted) return false
    const asked = await Promise.allSettled([...codexThreadIds].map((threadId) => conn.request('thread/backgroundTerminals/clean', { threadId }, { timeoutMs: INTERRUPT_TIMEOUT_MS })))
    return asked.every((answer) => answer.status === 'fulfilled')
  }

  /**
   * `ProviderAdapter.threadQuiet`: no turn, sweep, helper or command of the thread, each confirmed ended by the process
   * that ran it. While a replaced app-server is still closing it can't tell: what that one still runs is not known.
   */
  threadQuiet(threadId: string): boolean | undefined {
    if (this.activeThreads.has(threadId) || this.pendingSweeps.has(threadId) || this.unproven.has(threadId) ||
      [...this.turns.values()].some((run) => run.mousseThreadId === threadId) ||
      [...this.runningCommands.values()].some((command) => command.owner === threadId) ||
      [...this.orphans.values()].includes(threadId)) return false
    return [...this.processes].every((entry) => entry.conn === this.app?.conn) || undefined
  }

  /**
   * Stop of a native helper's mirror thread (docs/plans/tool-api.md §2.7): interrupts that helper's own turn, and only
   * it; the run that started it goes on. `hostThreadId` is the Mousse thread of that run: a helper of another thread's
   * run is never stopped from here. `not_active` when the run no longer tracks the helper as running.
   */
  stopHelper(hostThreadId: string, helperThreadId: string): 'stopped' | 'not_active' {
    const run = [...this.turns.values()].find((candidate) => candidate.mousseThreadId === hostThreadId && candidate.helpers.has(helperThreadId))
    const conn = run?.conn
    if (!run || !conn || conn.signal.aborted) return 'not_active'
    const stopped = run.helpers.stopOne(helperThreadId, (threadId, turnId) => {
      void conn.request('turn/interrupt', { threadId, turnId }, { timeoutMs: INTERRUPT_TIMEOUT_MS }).catch(() => {
        /* the helper ended meanwhile, or the process is gone */
      })
    })
    return stopped ? 'stopped' : 'not_active'
  }

  async stopThreadHelpers(threadId: string): Promise<void> {
    const app = this.app
    const runs = [...this.turns.values()].filter((run) => run.mousseThreadId === threadId)
    await Promise.all(runs.map(async (run) => {
      const interrupted = new Set<string>()
      this.stopHelpers(run, false, interrupted)
      const conn = run.conn
      if (!conn || app?.conn !== conn || app.tree !== 'on' || run.bot) return
      const tree = this.treeOf(run, conn, app)
      const { snapshot } = await tree.check()
      if (conn.signal.aborted || this.turns.get(run.codexThreadId) !== run) return
      const { interrupt } = this.treePorts(conn)
      for (const id of snapshot.targets) {
        if (!interrupted.has(id)) interrupt(id, '')
      }
    }))
  }

  /** Records a command Codex started for a thread Mousse runs, and forgets one that ended. */
  private noteCommand(notification: CodexNotification): void {
    if (notification.method !== 'item/started' && notification.method !== 'item/completed') return
    const params = notification.params as { threadId?: unknown; item?: { type?: unknown; id?: unknown; command?: unknown } } | undefined
    const item = params?.item
    if (typeof params?.threadId !== 'string' || item?.type !== 'commandExecution' || typeof item.id !== 'string') return
    const key = `${params.threadId}\n${item.id}`
    if (notification.method === 'item/completed') {
      if (!this.runningCommands.delete(key)) return
      for (const waiter of [...this.commandWaiters]) waiter()
      return
    }
    if (typeof item.command !== 'string' || !item.command.trim()) return
    const codexThreadId = params.threadId
    const run = this.turns.get(codexThreadId) ?? [...this.turns.values()].find((candidate) => candidate.helpers.has(codexThreadId))
    if (run) this.runningCommands.set(key, { command: item.command, owner: run.mousseThreadId })
  }

  /**
   * A bot's command whose sandbox failed to start (Codex's own words for it, never the command's own failure,
   * `codexSandboxStartFailure`) while its sandbox held the bot: reported once per run to the bot's sandbox, which makes
   * it unavailable and tells the owner, rather than counted as the command's failure.
   */
  private noteSandboxStart(notification: CodexNotification): void {
    if (notification.method !== 'item/completed') return
    const params = notification.params as { threadId?: unknown; item?: { type?: unknown; exitCode?: unknown; aggregatedOutput?: unknown } } | undefined
    const item = params?.item
    const threadId = params?.threadId
    if (typeof threadId !== 'string' || item?.type !== 'commandExecution' || item.exitCode === 0 || typeof item.aggregatedOutput !== 'string') return
    const run = this.turns.get(threadId) ?? [...this.turns.values()].find((candidate) => candidate.helpers.has(threadId))
    const sandbox = run?.botSandbox
    if (!run || !sandbox?.startFailed || sandbox.policy.kind !== 'held' || run.sandboxStartFailed) return
    const failure = codexSandboxStartFailure(item.aggregatedOutput, this.dependencies.platform ?? process.platform)
    if (!failure) return
    run.sandboxStartFailed = true
    sandbox.startFailed(failure)
  }

  private forgetCommands(): void {
    // The process ended without saying these did.
    for (const { owner } of this.runningCommands.values()) this.unproven.add(owner)
    this.runningCommands.clear()
    for (const waiter of [...this.commandWaiters]) waiter()
  }

  /** Resolves once `done` holds, checked whenever a command ends, or after `ms`. */
  private commandsEnd(done: () => boolean, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer)
        this.commandWaiters.delete(check)
        resolve()
      }
      const check = () => {
        if (done()) finish()
      }
      const timer = setTimeout(finish, ms)
      timer.unref?.()
      this.commandWaiters.add(check)
      check()
    })
  }


  /** Remembers the turn of a thread no run owns yet: a helper's first events can beat the item that names it. */
  private noteStray(notification: CodexNotification, threadId: string): void {
    const turn = (notification.params as { turn?: { id?: string } } | undefined)?.turn
    if (notification.method !== 'turn/started' && notification.method !== 'turn/completed') return
    const stray = this.strays.get(threadId) ?? { completed: false }
    if (notification.method === 'turn/started' && turn?.id) Object.assign(stray, { turnId: turn.id, completed: false })
    else if (notification.method === 'turn/completed') stray.completed = true
    this.strays.delete(threadId)
    this.strays.set(threadId, stray)
    if (this.strays.size > 64) this.strays.delete(this.strays.keys().next().value as string)
  }

  private requestInterrupt(run: TurnRun): void {
    if (run.interruptRequested) return
    run.interruptRequested = true
    if (run.turnId) this.sendInterrupt(run)
    this.stopHelpers(run)
    void this.startSweep(run)
  }

  /**
   * Interrupts the direct helpers master tracks (named by spawn items), those running now and any that
   * start later. The parent's interrupt does not reach them; each helper thread is interrupted on its
   * own. With `everyRound`, a sweep also interrupts each running one without a turn id, which stops
   * whatever turn it runs. In tree mode this is the floor under the listed tree.
   */
  private stopHelpers(run: TurnRun, everyRound = false, interrupted?: Set<string>): void {
    const conn = run.conn
    if (!conn || conn.signal.aborted) return
    const interrupt = (threadId: string, turnId: string): void => {
      interrupted?.add(threadId)
      void conn.request('turn/interrupt', { threadId, turnId }, { timeoutMs: INTERRUPT_TIMEOUT_MS }).catch(() => {
        /* the helper ended meanwhile, or the process is gone */
      })
    }
    run.helpers.stopAll(interrupt)
    if (everyRound) for (const threadId of run.helpers.running()) interrupt(threadId, '')
    // A known helper whose turn has not started is interrupted when it does, even after this chat ended.
    if (run.helpers.awaitingTurn()) this.orphans.set(run.helpers, run.mousseThreadId)
  }

  private sendInterrupt(run: TurnRun): void {
    const conn = run.conn
    if (!conn || conn.signal.aborted || !run.turnId || run.turnCompleted()) return
    run.stopInterrupt = run.turnId
    this.interruptTurn(run, conn, run.turnId)
  }

  /** Interrupts the run's own thread: its turn by id when one is known and running, else whatever turn it runs. */
  private interruptRoot(run: TurnRun, conn: CodexConnection, round: number): void {
    this.interruptTurn(run, conn, run.turnId && !run.turnCompleted() ? run.turnId : '', round)
  }

  /**
   * `turn/interrupt` on the run's thread. Stop sends its own first; the sweep's first round does not repeat
   * that same interrupt, and every later round sends again (a stopped turn can be followed by a queued one).
   */
  private interruptTurn(run: TurnRun, conn: CodexConnection, turnId: string, round?: number): void {
    run.selfInterrupted = true
    if (round === 0 && run.stopInterrupt === turnId) return
    void conn.request('turn/interrupt', { threadId: run.codexThreadId, turnId }, { timeoutMs: INTERRUPT_TIMEOUT_MS }).catch(() => {
      /* the turn ended meanwhile, or the process is gone */
    })
  }

  // -------------------------------------------------------------------------------------------
  // Helper tree

  /** Marks the process as not listing descendants (final for it) and says so once. */
  private treeOff(app: NonNullable<typeof this.app>, why: string): void {
    if (app.tree === 'off') return
    app.tree = 'off'
    console.warn(`[codex] Codex helpers are tracked from their spawn items only: ${why}`)
  }

  /**
   * Whether this process lists a thread's descendants by ancestor. Two requests with a made-up
   * thread id: both filters at once must be refused as exclusive, and one ancestor filter alone
   * must list nothing. An older server ignores the filters and answers a listing; one without a
   * state database answers an error. A transport failure leaves the question open until the next chat.
   */
  private async ensureTreeMode(conn: CodexConnection): Promise<void> {
    const app = this.app
    if (!app || app.conn !== conn || app.tree) return
    app.treeProbe ??= this.probeTree(conn, app).finally(() => {
      app.treeProbe = undefined
    })
    await app.treeProbe
  }

  private async probeTree(conn: CodexConnection, app: NonNullable<typeof this.app>): Promise<void> {
    const probeId = TREE_PROBE_THREAD_ID
    const options = { timeoutMs: this.dependencies.requestTimeoutMs ?? TREE_REQUEST_MS }
    try {
      try {
        await conn.request('thread/list', { parentThreadId: probeId, ancestorThreadId: probeId, limit: 1 }, options)
        return this.treeOff(app, 'thread/list does not refuse exclusive filters')
      } catch (error) {
        if (!(error instanceof CodexRpcError)) throw error
        if (!/mutually exclusive/i.test(error.message)) return this.treeOff(app, `thread/list answered "${error.message}"`)
      }
      const listing = await conn.request('thread/list', { ancestorThreadId: probeId, limit: 1, useStateDbOnly: true }, options)
      if (!Array.isArray(listing?.data) || listing.data.length > 0) return this.treeOff(app, 'thread/list lists threads of an unknown ancestor')
      if (this.app === app) app.tree = 'on'
    } catch (error) {
      if (error instanceof CodexRpcError) this.treeOff(app, `thread/list answered "${error.message}"`)
      // Otherwise the process or the request failed: the question stays open for the next chat.
    }
  }

  private treePorts(conn: CodexConnection): TreePorts {
    const refused = (error: unknown): unknown => (error instanceof CodexRpcError ? new RpcRefused(error.message) : error)
    const timeout = this.dependencies.requestTimeoutMs ?? TREE_REQUEST_MS
    return {
      now: () => Date.now(),
      // A snapshot the tree gave up on aborts `signal`: its pending request fails and no further page is asked.
      read: async (threadId, signal) => {
        try {
          return (await conn.request('thread/read', { threadId }, { timeoutMs: timeout, ...(signal ? { signal } : {}) })).thread
        } catch (error) {
          throw refused(error)
        }
      },
      list: async (ancestorThreadId, signal) => {
        const rows: unknown[] = []
        let cursor: string | null | undefined
        try {
          for (let page = 0; page < TREE_MAX_PAGES; page += 1) {
            signal?.throwIfAborted()
            const response = await conn.request(
              'thread/list',
              { ancestorThreadId, limit: 100, useStateDbOnly: true, ...(cursor ? { cursor } : {}) },
              { timeoutMs: timeout, ...(signal ? { signal } : {}) }
            )
            if (!Array.isArray(response?.data)) throw new RpcRefused('thread/list returned no data')
            rows.push(...response.data)
            cursor = response.nextCursor
            if (!cursor) return rows
          }
        } catch (error) {
          throw refused(error)
        }
        throw new RpcRefused('thread/list returned too many pages')
      },
      interrupt: (threadId, turnId) => {
        void conn.request('turn/interrupt', { threadId, turnId }, { timeoutMs: INTERRUPT_TIMEOUT_MS }).catch(() => {
          /* the thread ended meanwhile, or the process is gone */
        })
      }
    }
  }

  /** The run's tree, created on first use. Only called in tree mode. */
  private treeOf(run: TurnRun, conn: CodexConnection, app: NonNullable<typeof this.app>): HelperTree {
    run.tree ??= new HelperTree(
      run.codexThreadId,
      this.treePorts(conn),
      app.statuses,
      run.helpers,
      this.dependencies.helperTiming ? { ...DEFAULT_TREE_TIMING, ...this.dependencies.helperTiming } : undefined
    )
    return run.tree
  }

  /**
   * Interrupts everything under the run's thread until it is at rest: its own turn, the helpers the
   * server lists (any depth), the ones seen placed under it, and the direct helpers master tracks. Ends
   * at a quiescence pair, when `signal` aborts, when the process is gone, or after `CODEX_SWEEP_MS`
   * even if something has not stopped. Without the capability, master's helper tracking does the same
   * per round.
   */
  private async sweep(run: TurnRun, signal?: AbortSignal): Promise<void> {
    const app = this.app
    const conn = run.conn
    if (!app || !conn || app.conn !== conn || conn.signal.aborted) return
    const deadlineAt = Date.now() + (this.dependencies.helperSweepMs ?? CODEX_SWEEP_MS)
    let fellBack = false
    if (app.tree === 'on') {
      try {
        const outcome = await this.treeOf(run, conn, app).sweep({
          deadlineAt,
          ...(signal ? { signal } : {}),
          interruptRoot: (round) => this.interruptRoot(run, conn, round),
          interruptFloor: () => this.stopHelpers(run, true),
          dead: () => conn.signal.aborted
        })
        if (outcome === 'deadline') this.sweepGaveUp(run)
        return
      } catch (error) {
        if (!(error instanceof TreeOff)) throw error
        this.treeOff(app, error.message)
        run.tree = undefined
        fellBack = true
      }
    }
    // A sweep that fell back from the tree has already interrupted the root once.
    for (let round = fellBack ? 1 : 0; ; round += 1) {
      if (conn.signal.aborted || signal?.aborted) return
      this.stopHelpers(run)
      // Master's view: the turn Mousse knows. A turn still starting is interrupted when its id arrives.
      if (run.turnId && !run.turnCompleted()) this.interruptTurn(run, conn, run.turnId, round)
      if (run.isIdle() && run.helpers.running().length === 0) return
      const left = deadlineAt - Date.now()
      if (left <= 0) {
        this.sweepGaveUp(run)
        return
      }
      await run.nextActivity(Math.min(this.dependencies.helperTiming?.sweepRoundMs ?? 500, left), signal)
    }
  }

  private sweepGaveUp(run: TurnRun): void {
    this.unproven.add(run.mousseThreadId)
    console.warn('[codex] a thread or helper did not stop after being interrupted; releasing the run')
  }

  /**
   * Starts the sweep that ends a stopped or failed run, once: the chat has already been rejected, the
   * thread's turn and helpers are still being interrupted. The run is released when it ends, and the
   * thread's next chat waits for it.
   */
  private startSweep(run: TurnRun): Promise<void> {
    if (run.sweeping) return run.sweeping
    const done = this.sweep(run)
      .catch((error: unknown) => {
        this.unproven.add(run.mousseThreadId)
        console.warn('[codex] stopping the helpers failed', error instanceof Error ? error.message : String(error))
      })
      .then(() => {
        this.release(run)
        if (this.pendingSweeps.get(run.mousseThreadId) === done) this.pendingSweeps.delete(run.mousseThreadId)
      })
    run.sweeping = done
    this.pendingSweeps.set(run.mousseThreadId, done)
    return done
  }

  /** The run no longer receives the thread's events and nothing waits for it. */
  private release(run: TurnRun): void {
    if (this.turns.get(run.codexThreadId) === run) {
      this.turns.delete(run.codexThreadId)
      const app = this.app
      // Stop can release the reservation while the sweep still keeps this thread busy.
      if (app && app.conn === run.conn) this.wakeCapacityWaiters(app)
    }
    run.tree = undefined
    run.settled()
    void this.recycleAfterLastTurn()?.catch(() => undefined)
    this.closeWhenIdle(CODEX_IDLE_CLOSE_MS)
  }

  private holdThreads(app: CodexApp, reserved: Set<string>, opensThread: boolean): () => Promise<void> | undefined {
    app.threadUsers.add(reserved)
    if (opensThread) app.opening.add(reserved)
    if (app.terminal) app.terminal.admitted = true
    return () => {
      app.threadUsers.delete(reserved)
      app.opening.delete(reserved)
      if (this.app === app) {
        const draining = this.recycleAfterLastTurn()
        this.wakeCapacityWaiters(app)
        return draining
      }
    }
  }

  private async requestThread<M extends 'thread/start' | 'thread/resume' | 'thread/fork'>(
    conn: CodexConnection, method: M, params: CodexRequestMap[M]['params'], signal: AbortSignal, reserved: Set<string>
  ): Promise<CodexRequestMap[M]['result']> {
    this.assertAccount(conn)
    signal.throwIfAborted()
    if (!this.app!.opening.has(reserved)) throw new Error('The loaded Codex thread closed before the request could be sent. Try again.')
    try {
      const result = pinnedProvider(this.modelProvider, await conn.request(method, params, { signal }))
      this.assertAccount(conn)
      reserved.add(result.thread.id)
      this.app!.opening.delete(reserved)
      return result
    } catch (error) {
      // An aborted or failed RPC may have opened a thread even if no id came back.
      if (this.app?.conn === conn && !(method === 'thread/resume' && missingCodexThread(error))) this.app.recycleRequired = true
      throw error
    }
  }

  private unloadThread(conn: CodexConnection, threadId: string): Promise<void> {
    const app = this.app
    if (app?.conn !== conn) return Promise.resolve()
    const existing = app.unloading.get(threadId)
    if (existing) return existing
    const pending = Promise.resolve().then(async () => {
      const result = await conn.request('thread/unsubscribe', { threadId }, { timeoutMs: 5_000 })
      if (result.status === 'notLoaded') this.threadUnloaded(app, threadId)
    }).catch(() => undefined).finally(() => this.wakeCapacityWaiters(app))
    app.unloading.set(threadId, pending)
    return pending
  }

  private clearLoadedUnload(entry: LoadedCodexThread | undefined): void {
    if (!entry?.idleUnload) return
    clearTimeout(entry.idleUnload)
    entry.idleUnload = undefined
  }

  private clearLoaded(): void {
    for (const entry of this.loaded.values()) this.clearLoadedUnload(entry)
    this.loaded.clear()
  }

  /** Schedules `thread/unsubscribe` for an idle delegated child thread while keeping its saved conversation resumable. */
  private scheduleThreadUnload(conn: CodexConnection, threadId: string): void {
    if (this.stopped || this.app?.conn !== conn) return
    const entry = this.loaded.get(threadId)
    if (!entry?.delegated) return
    this.clearLoadedUnload(entry)
    const delay = this.dependencies.delegateUnloadMs ?? DELEGATE_IDLE_CLOSE_MS
    entry.idleUnload = setTimeout(() => {
      entry.idleUnload = undefined
      const app = this.app
      if (this.stopped || app?.conn !== conn || this.loaded.get(threadId) !== entry) return
      if (!this.idleThreadIds(app).includes(threadId)) return
      void this.unloadThread(conn, threadId)
    }, delay)
    entry.idleUnload.unref?.()
  }

  private threadUnloaded(app: CodexApp, threadId: string): void {
    if (this.app !== app) return
    app.unloading.delete(threadId)
    this.clearLoadedUnload(this.loaded.get(threadId))
    this.loaded.delete(threadId)
    this.wakeCapacityWaiters(app)
  }

  /** Loaded threads no turn holds and none is unloading, least recently used first. */
  private idleThreadIds(app: CodexApp): string[] {
    const reserved = new Set([...app.threadUsers].flatMap((ids) => [...ids]))
    return [...this.loaded.keys()].filter((id) => !this.turns.has(id) && !reserved.has(id) && !app.unloading.has(id))
  }

  private canAdmitThread(app: CodexApp): boolean {
    return !app.recycleRequired && !(app.terminal?.coldOnly && app.terminal.admitted)
  }

  /**
   * The threads counted against `CODEX_MAX_LOADED_THREADS`: loaded or held ones, plus opens whose ids
   * have yet to arrive. One whose unload was asked for no longer counts, however long Codex takes to
   * close it (it waits for an idle grace, a minute by default, before `thread/closed`).
   */
  private loadedThreadCount(app: CodexApp): number {
    const ids = new Set([...this.loaded.keys(), ...[...app.threadUsers].flatMap((held) => [...held])])
    for (const id of app.unloading.keys()) ids.delete(id)
    return ids.size + app.opening.size
  }

  /**
   * Brings the loaded threads back to `CODEX_MAX_LOADED_THREADS` after an admission, unloading every idle
   * thread over it at once (delegated children first, then the least recently used). Nothing waits for
   * the unloads; with too few idle threads the process stays over the cap until turns end.
   */
  private unloadIdleOverCap(app: CodexApp): void {
    if (this.app !== app || app.terminal?.coldOnly) return
    const over = this.loadedThreadCount(app) - CODEX_MAX_LOADED_THREADS
    if (over <= 0) return
    const idle = this.idleThreadIds(app)
    const order = [...idle.filter((id) => this.loaded.get(id)?.delegated), ...idle.filter((id) => !this.loaded.get(id)?.delegated)]
    for (const id of order.slice(0, over)) void this.unloadThread(app.conn, id)
  }

  private wakeCapacityWaiters(app: CodexApp): void {
    for (const wake of app.capacityWaiters) wake()
    app.capacityWaiters.clear()
  }

  /** Waits for a process that must be replaced (`canAdmitThread` refuses) to drain, or replaces it when nothing uses it. */
  private async awaitRecycle(app: CodexApp, signal: AbortSignal): Promise<void> {
    if (this.app !== app || this.canAdmitThread(app)) return
    if (!app.threadUsers.size && !this.turns.size) {
      await abortable(this.drainProcess(app.conn, 'replaced', 'awaitRecycle'), signal)
      return
    }
    let wake!: () => void
    const available = new Promise<void>((resolve) => { wake = resolve })
    app.capacityWaiters.add(wake)
    try {
      await abortable(available, signal)
    } finally {
      app.capacityWaiters.delete(wake)
    }
  }

  private recycleAfterLastTurn(): Promise<void> | undefined {
    const app = this.app
    if (!app || !(app.recycleRequired || app.terminal?.coldOnly) || app.threadUsers.size || this.turns.size) return
    // Let a queued unsubscribe reach the server before closing the connection.
    return Promise.resolve().then(() => {
      if (this.app === app && !app.threadUsers.size && !this.turns.size) return this.drainProcess(app.conn, 'replaced', 'recycleAfterLastTurn')
    })
  }

  /** Resolve the thread configuration before deciding if the turn needs a new loaded slot. */
  private async prepareThread(conn: CodexConnection, input: CodexChatInput, signal: AbortSignal) {
    await abortable(this.ensureTreeMode(conn), signal)
    const cwd = resolve(input.cwd)
    await this.assertRouteLayers(conn, cwd, signal)
    const instructionsHash = input.developerInstructions ? sha256Hex(input.developerInstructions).slice(0, 32) : undefined
    const mcpToken = input.mcp?.token ?? null
    // The MCP relay and its catalogue revision: Codex lists a server's tools when it loads a thread.
    const relayKey = input.mcp?.relay ? `${input.mcp.relay.url}|${input.mcp.relay.revision}` : null
    // A bot's turn gets none of the user's own MCP servers: Codex would run their tools without asking.
    let botOverrides: Record<string, boolean> | undefined
    let botEnvironment: Record<string, unknown> | undefined
    let botFeaturesOff: Record<string, false> | undefined
    let botSkillsOff: Record<string, unknown> | undefined
    let botSandbox = input.bot ? codexBotSandbox(input.bot, { codexPackage: this.packages.get(conn), platform: this.dependencies.platform }) : undefined
    if (input.bot) {
      const refuse = (message: string): AppError => new AppError({ code: 'policy_unenforceable', message, errorInfo: { category: 'unavailable', retryable: false } })
      const setup = await readCodexUserSetup(conn, cwd)
      signal.throwIfAborted()
      // The owner's own Codex config can't be read: neither its MCP servers nor its process-wide features can be checked.
      if (setup.mcpServers === null || setup.features === null) throw refuse(CODEX_BOT_SETUP_UNREADABLE_TEXT)
      // Even a disabled owner entry leaves keys behind when Codex merges the attachment's table.
      const collisions = [MOUSSE_MCP_SERVER_NAME, MOUSSE_RELAY_SERVER_NAME].filter((name) =>
        setup.reservedMcpServers?.includes(name) &&
        ((name === MOUSSE_MCP_SERVER_NAME && Boolean(input.mcp)) || (name === MOUSSE_RELAY_SERVER_NAME && Boolean(input.mcp?.relay))))
      if (collisions.length) {
        const files = [...new Set(collisions.flatMap((name) => setup.reservedMcpFiles?.[name] ?? ["Codex's config.toml"]))]
        throw refuse(codexBotMcpCollisionText(collisions, files))
      }
      botOverrides = codexUserMcpOff(setup.mcpServers)
      if (!botOverrides) throw refuse(CODEX_BOT_USER_MCP_UNREADABLE)
      // A feature a thread's config can't switch off, on in the owner's config: the bot's turn doesn't run.
      const features = setup.features
      const processWide = CODEX_BOT_FEATURES_REFUSED.filter((name) => features[name] === true)
      if (processWide.length) throw refuse(codexBotSettingText(processWide))
      botFeaturesOff = await codexOptionalFeaturesOff(conn, features) ?? undefined
      signal.throwIfAborted()
      if (!botFeaturesOff) throw refuse(CODEX_BOT_SETUP_UNREADABLE_TEXT)
      // Codex names the owner's skills to the model and reads one into the turn, without asking: none of it for a bot
      // that doesn't hold every skill. Those it was given one by one still come from Mousse's own `skill_load`.
      if (!input.bot.allSkills) {
        const off = await codexSkillsOff(conn, cwd)
        signal.throwIfAborted()
        if (!off) throw refuse(CODEX_BOT_SETUP_UNREADABLE_TEXT)
        botSkillsOff = off
      }
      // The owner's Codex rules decide before any approval, and the app-server can't leave them out of one thread: with
      // the sandbox on, a rule could run a command outside it, so the sandbox is unavailable and the owner gets the card
      // (`codexBotSandboxUnderRules`); with it off they apply as in the owner's own threads. About and the probe read the
      // same folders for this bot's folder (`botSandboxProgram`).
      this.rememberBotRuleFolders(cwd, setup)
      if (botSandbox) {
        const ruled = codexBotSandboxUnderRules(botSandbox, codexRulesFiles([...(setup.ruleFolders ?? []), this.codexHome()]), input.bot.sandbox?.computer ?? 'this computer')
        botSandbox = ruled.sandbox
        if (ruled.unavailable) input.bot.sandbox?.startFailed?.(ruled.unavailable)
      }
      // Its commands, sandbox on or off, get the bot's filtered command environment, never the app-server's own.
      if (botSandbox && botSandbox.commands !== 'off') {
        const scratch = input.bot.workspace?.scratch ?? cwd
        const locked = lockedEnv({ platform: this.dependencies.platform ?? process.platform, base: this.environment(), driver: 'codex', credential: 'unknown', scratch })
        // Under its profile the owner's `~/.config/gh` isn't readable, and gh stops at reading it before anything else:
        // gh gets a config folder of its own in the bot's scratch (no sign-in there; the owner's tokens never reach it).
        if (botSandbox.commands === 'held' && botSandbox.profile) locked.GH_CONFIG_DIR = posix.join(scratch, 'gh')
        botEnvironment = codexBotShellEnvironment(locked, setup.shellEnvironmentPolicy)
      }
    } else if (input.child?.readOnly) {
      // A read-only subagent runs with the user's own MCP servers off for its thread: Mousse can't deny one of their tool
      // calls, and their tools would run under Codex's rules. A setup that can't be read or switched off refuses the turn.
      const setup = await readCodexUserSetup(conn, cwd)
      signal.throwIfAborted()
      botOverrides = readOnlyCodexMcpOff(setup.mcpServers)
      if (!botOverrides) throw new AppError({ code: 'policy_unenforceable', message: 'Mousse could not read your Codex MCP servers, or switch them off, for this read-only subagent, so it does not run on Codex now.', errorInfo: { category: 'unavailable', retryable: false } })
    }
    const overrides = {
      ...botOverrides,
      ...botFeaturesOff,
      ...(botSandbox ? codexBotSandboxConfig(botSandbox) : {}),
      ...botEnvironment,
      ...botSkillsOff,
      // Key by key: the owner's own variables stay, but for a trace of Git set in Codex's settings, which this replaces.
      // A bot gets no trace, and no AGENTS.md of its folders (`CODEX_BOT_AGENTS_MD_TEXT` is for the global one).
      ...(input.bot ? { project_doc_max_bytes: 0 } : Object.fromEntries(Object.entries(threadGitEnv(input.threadId)).map(([name, value]) => [`shell_environment_policy.set.${name}`, value]))),
      ...codexMcpConfigOverrides(input.mcp)
    } as ThreadConfig
    // A bot's turn without the web has Codex's hosted web search off too, whatever the owner's Codex config says.
    const webOff = input.bot !== undefined && codexBotWebOff(input.bot)
    if (webOff) overrides.web_search = 'disabled'
    const { baseId } = parseThinkingSuffixFromModelId(input.model)
    const permissionMode = input.bot ? 'ask' : normalizePermissionMode(input.permissionMode)
    const policy = codexTurnPolicy(input.bot ? undefined : input.child, permissionMode, botSandbox)
    // Mousse's short-lived folders in the temporary folder are left out of it: one that comes and goes doesn't reopen the
    // thread, and one made after the thread opened stays open to its commands until it reopens (docs/bots.md).
    // The policy a loaded thread was opened with: a change of child policy, permission mode, compaction
    // threshold, a bot's sandbox (held, open or no commands, its network, the owner's setting revision), its writable
    // folders or the skills kept from it reopens it (Codex applies thread overrides when it loads a thread and ignores them on a loaded one).
    const childKey = `${input.child ? (input.child.readOnly ? 'read-only' : 'child') : ''}|${policy.approvalPolicy}|${policy.permissions ?? policy.sandbox}${botOverrides ? `|bot:${Object.keys(botOverrides).sort().join(',')}` : ''}${botSandbox ? codexBotSandboxKey(botSandbox, (place) => !isMousseTempEntry(place)) : ''}${webOff ? '|web:off' : ''}${botEnvironment ? `|env:${sha256Hex(JSON.stringify(botEnvironment)).slice(0, 16)}` : ''}${botSkillsOff ? `|skills:${sha256Hex(JSON.stringify(botSkillsOff)).slice(0, 16)}` : ''}`
    const params = {
      cwd,
      approvalPolicy: policy.approvalPolicy,
      // A bot's profile, or a sandbox mode: Codex takes one or the other.
      ...(policy.permissions ? { permissions: policy.permissions } : { sandbox: policy.sandbox }),
      ...(baseId !== CODEX_DEFAULT_MODEL_ID ? { model: baseId } : {}),
      // Pinned twice: the request field and the config layer above user and workspace config.
      modelProvider: this.modelProvider,
      config: { ...overrides, model_provider: this.modelProvider },
      ...(input.developerInstructions ? { developerInstructions: input.developerInstructions } : {}),
      ...(input.unwritten ? { ephemeral: true } : {})
    }
    const saved = input.unwritten ? undefined : this.settings.threads?.[input.threadId]
    const headNow = input.headEntryId ?? null
    const sameInstance = saved && (saved.instanceId ?? CODEX_INSTANCE_ID) === (input.instanceId ?? CODEX_INSTANCE_ID)
    const sameCwd = saved && saved.cwd === cwd
    const sameHead = input.continuesFailedRequest || holdsHead(saved, headNow)
    const resumable = Boolean(sameInstance && sameCwd && sameHead)
    if (saved && !resumable) {
      const reason = !sameInstance ? 'provider_switched' : !sameCwd ? 'runtime_key_changed' : 'head_mismatch'
      recordSessionReplaced({ provider: 'codex', threadId: input.threadId, reason, previousSessionId: saved.codexThreadId })
    }
    return { threadId: input.threadId, saved: resumable ? saved : undefined, params, mcpToken, relayKey, cwd, childKey, instructionsHash, botSandbox, bot: Boolean(input.bot), delegated: Boolean(input.child && !input.bot) }
  }

  private canReuseThread(
    prepared: Awaited<ReturnType<CodexProviderService['prepareThread']>>, loaded: LoadedCodexThread, owner: string | undefined
  ): boolean {
    const { saved, bot, instructionsHash, mcpToken, relayKey, cwd, childKey } = prepared
    const opened = loaded.instructionsHash ?? saved?.instructionsHash
    return Boolean(owner && saved?.account === owner &&
      (!bot || opened === instructionsHash) &&
      loaded.mcpToken === mcpToken && loaded.relayKey === relayKey && loaded.cwd === cwd && loaded.childKey === childKey)
  }

  /** Opens the thread for the turn, reusing the loaded thread when admission pinned it. */
  private async openThread(
    conn: CodexConnection,
    prepared: Awaited<ReturnType<CodexProviderService['prepareThread']>>,
    reuse: boolean,
    signal: AbortSignal,
    reserved: Set<string>
  ): Promise<{ codexThreadId: string; model: string | undefined; continued: boolean; instructionsStale?: boolean; botSandbox?: CodexBotSandbox; resumeLost?: true }> {
    const { threadId, saved, params, mcpToken, relayKey, cwd, childKey, instructionsHash, botSandbox, bot, delegated } = prepared
    const loadedMeta = (): LoadedCodexThread => ({ mcpToken, relayKey, cwd, childKey, instructionsHash, ...(delegated ? { delegated: true } : {}) })
    // A Codex thread belongs to the instance that started it; another instance starts fresh.
    const owner = this.threadOwner(conn)
    if (saved && owner && saved.account === owner && !this.app!.unloading.has(saved.codexThreadId)) {
      const previous = this.turns.get(saved.codexThreadId)
      if (previous) {
        // A stopped turn of this thread is still settling on the server.
        await Promise.race([previous.finished, new Promise((done) => setTimeout(done, PREVIOUS_TURN_SETTLE_MS).unref?.())])
        signal.throwIfAborted()
        if (this.turns.has(saved.codexThreadId)) throw new Error('The previous Codex turn on this thread is still running')
      }
      const loaded = this.loaded.get(saved.codexThreadId)
      // A bot's system text states what its owner allows now. A thread opened with other text keeps it (a loaded thread
      // keeps its developer instructions, and they are what survives Codex's own compaction), so the dispatch starts a
      // new Codex thread under the new text, with the history given in its prompt.
      const opened = loaded?.instructionsHash ?? saved.instructionsHash
      if (bot && opened !== instructionsHash) {
        recordSessionReplaced({ provider: 'codex', threadId, reason: 'bot_authority_changed', previousSessionId: saved.codexThreadId })
        if (loaded) void this.unloadThread(conn, saved.codexThreadId)
        const fresh = await this.requestThread(conn, 'thread/start', params, signal, reserved)
        this.loaded.set(fresh.thread.id, loadedMeta())
        return { codexThreadId: fresh.thread.id, model: fresh.model, continued: false, botSandbox }
      }
      if (loaded && reuse) {
        this.clearLoadedUnload(loaded)
        loaded.delegated = delegated
        // The most recently used now. New admissions evict the oldest first.
        this.loaded.delete(saved.codexThreadId)
        this.loaded.set(saved.codexThreadId, loaded)
        // A loaded thread keeps the developer instructions it was opened with: changed ones go into the prompt.
        const instructionsStale = instructionsHash !== undefined && loaded.instructionsHash !== instructionsHash
        loaded.instructionsHash = instructionsHash
        return { codexThreadId: saved.codexThreadId, model: undefined, continued: true, instructionsStale, botSandbox }
      }
      if (loaded) {
        // The attachment, cwd or child policy changed while the thread is loaded. A resume would
        // keep the old config, so fork it: Codex loads the history into a new thread with the new
        // config, and the old thread is released.
        const forked = await this.requestThread(conn, 'thread/fork', { threadId: saved.codexThreadId, excludeTurns: true, ...params }, signal, reserved)
        this.loaded.set(forked.thread.id, loadedMeta())
        void this.unloadThread(conn, saved.codexThreadId)
        return { codexThreadId: forked.thread.id, model: forked.model, continued: true, botSandbox }
      }
      try {
        const resumed = await this.requestThread(conn, 'thread/resume', { threadId: saved.codexThreadId, excludeTurns: true, ...params }, signal, reserved)
        this.loaded.set(resumed.thread.id, loadedMeta())
        // A resume answered with another thread holds none of the conversation: the history goes in the prompt.
        if (resumed.thread.id !== saved.codexThreadId) {
          recordSessionReplaced({ provider: 'codex', threadId, reason: 'provider_session_missing', previousSessionId: saved.codexThreadId, detail: 'substituted_thread' })
          console.warn('[codex] Codex was asked to resume a thread and opened another one', { threadId })
          return { codexThreadId: resumed.thread.id, model: resumed.model, continued: false, botSandbox, resumeLost: true }
        }
        return { codexThreadId: resumed.thread.id, model: resumed.model, continued: true, botSandbox }
      } catch (error) {
        signal.throwIfAborted()
        conn.signal.throwIfAborted()
        if (!missingCodexThread(error)) throw error
        recordSessionReplaced({ provider: 'codex', threadId, reason: 'provider_session_missing', previousSessionId: saved.codexThreadId })
        const fresh = await this.requestThread(conn, 'thread/start', params, signal, reserved)
        this.loaded.set(fresh.thread.id, loadedMeta())
        return { codexThreadId: fresh.thread.id, model: fresh.model, continued: false, botSandbox, resumeLost: true }
      }
    }
    if (saved && (!owner || saved.account !== owner)) {
      recordSessionReplaced({ provider: 'codex', threadId, reason: 'credential_changed', previousSessionId: saved.codexThreadId })
    }
    const fresh = await this.requestThread(conn, 'thread/start', params, signal, reserved)
    this.loaded.set(fresh.thread.id, loadedMeta())
    return { codexThreadId: fresh.thread.id, model: fresh.model, continued: false, botSandbox }
  }

  async chat(input: CodexChatInput): Promise<CodexChatResult> {
    if (input.bot) input = { ...input, developerInstructions: [input.developerInstructions, CODEX_BOT_AGENTS_MD_TEXT].filter(Boolean).join('\n\n') }
    if (input.mcp?.token) this.secrets.add(input.mcp.token)
    input.signal?.throwIfAborted()
    if (this.activeThreads.has(input.threadId)) throw new Error('A Codex turn is already running for this thread')
    this.activeThreads.add(input.threadId)
    const controller = new AbortController()
    this.controllers.add(controller)
    const forward = (): void => controller.abort(input.signal?.reason)
    input.signal?.addEventListener('abort', forward, { once: true })
    const signal = controller.signal
    let scope = this.scope
    let run: TurnRun | undefined
    let completedDelegateThread: { conn: CodexConnection; id: string } | undefined
    let unwrittenThread: typeof completedDelegateThread
    let releaseThreads: (() => Promise<void> | undefined) | undefined
    let unopened: { conn: CodexConnection; id: string } | undefined
    // Hands back the batches the turn took that Codex never read (set once the turn's delivery exists).
    let handBack: () => void = () => {}
    let unregister: (() => void) | undefined
    // The turn loop is over: a batch offered now rides no turn, and waits for the next one.
    let loopDone = false
    const onAbort = (): void => {
      this.questions.dismissAllForThread(input.threadId)
      if (run) this.requestInterrupt(run)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const timing = new CodexTurnTiming(input.threadId)
    let outcome: 'answered' | 'failed' | 'stopped' = 'failed'
    try {
      // A stopped run on this thread is still interrupting its turn and helpers; the new turn starts after.
      const sweeping = this.pendingSweeps.get(input.threadId)
      if (sweeping) await abortable(sweeping, signal)
      if (this.checkDue()) await this.status()
      signal.throwIfAborted()
      if (!this.configured())
        throw new AppError({
          code: 'codex_not_connected',
          message: this.signInMessage(),
          errorInfo: { category: 'unavailable', retryable: false }
        })
      const images = (input.images ?? []).map((image): UserInput => {
        if (!codexTakesImage(image)) throw new Error(`Codex cannot send image ${image.name}; use JPEG, PNG, GIF or WebP under 10 MiB`)
        return codexImageInput(image)
      })
      const reserved = new Set<string>()
      const { conn, prepared, reuse, release } = await this.verifiedConnection(signal, reserved, { input, timing })
      releaseThreads = release
      timing.mark('admitted')
      scope = this.scope
      const thread = await this.openThread(conn, prepared!, reuse, signal, reserved)
      timing.mark('thread')
      const codexThreadId = thread.codexThreadId
      unopened = { conn, id: codexThreadId }
      signal.throwIfAborted()
      const account = this.threadOwner(conn)
      if (input.unwritten) unwrittenThread = { conn, id: codexThreadId }
      // The thread is not resumable until the turn's end is recorded (`commitConversation`).
      else this.saveThread(input.threadId, { codexThreadId, account, cwd: resolve(input.cwd), instanceId: input.instanceId ?? CODEX_INSTANCE_ID, ...botInstructionsKey(input) })
      input.onSession?.({ codexThreadId })
      let current!: TurnRun
      const abortRetryTurn = (turnId: string | undefined): void => {
        const id = turnId || current.turnId
        if (id && !conn.signal.aborted) {
          void conn.request('turn/interrupt', { threadId: codexThreadId, turnId: id }, { timeoutMs: INTERRUPT_TIMEOUT_MS })
            .catch(() => undefined)
            .finally(() => current.scheduleRetryAbortFallback(id))
        } else {
          current.scheduleRetryAbortFallback(id ?? 'retry-abort', 0)
        }
      }
      current = new TurnRun(codexThreadId, input.threadId, signal, input, (id) => this.strays.get(id), {
        rateLimitTimeoutMs: this.dependencies.retryRateLimitTimeoutMs ?? CODEX_RATE_LIMIT_RETRY_TIMEOUT_MS,
        waitTimeoutMs: this.dependencies.retryWaitTimeoutMs ?? CODEX_RETRY_WAIT_TIMEOUT_MS,
        onAbort: abortRetryTurn
      })
      run = current
      current.conn = conn
      current.timing = timing
      this.turns.set(codexThreadId, current)
      unopened = undefined
      const { baseId } = parseThinkingSuffixFromModelId(input.model)
      // A level the model does not offer (saved for another model) runs at the model's default.
      const effort = supportedEffortOf(input.model, this.settings.models ?? [], EFFORTS)
      const policy = codexTurnPolicy(input.bot ? undefined : input.child, current.permissionMode, thread.botSandbox)
      const turnParams = {
        cwd: resolve(input.cwd),
        approvalPolicy: policy.approvalPolicy,
        ...(policy.permissions ? { permissions: policy.permissions } : { sandboxPolicy: policy.sandboxPolicy }),
        ...(baseId !== CODEX_DEFAULT_MODEL_ID ? { model: baseId } : {}),
        ...(effort ? { effort } : {}),
        // Without it the server streams no reasoning summaries, and thought rows would stay empty.
        summary: 'auto' as const
      }

      // Queued messages (`TurnDelivery.offer`). One is read once Codex shows it has it: the `userMessage` item a
      // `turn/steer` added (by its `clientUserMessageId`, the batch's token), or the `turn/start` that carries it accepted.
      // `waiting`: for the next `turn/start`; `steered`: sent by `turn/steer`, not read yet; `nextSteers`: what the
      // `turn/start` in flight carries. Codex waits for a running command by itself: no settle timer.
      const waiting: DrainedSteer[] = []
      const steered = new Map<string, DrainedSteer>()
      // `turn/steer` requests not answered yet: Codex may have taken them.
      const unanswered = new Set<string>()
      let nextSteers: DrainedSteer[] = []
      // Wakes the wait for native helpers when a batch has to start a turn of its own.
      let steerWake: (() => void) | undefined
      const read = (tokens: readonly string[]): void => {
        if (!tokens.length) return
        // A steer sent before the first word can cross the first delta in flight.
        input.onSteerRead?.(Boolean(current.writingReply))
        for (const token of tokens) input.delivery?.consumed(token)
        if (current.writingReply) {
          current.writingReply = undefined
          input.delivery?.writingReply?.(false)
        }
      }
      current.onUserMessage = (clientId) => {
        if (!steered.delete(clientId)) return
        read([clientId])
      }
      // Steered input an adopted turn never read is not in it any more: the next turn of the run carries it.
      current.onAdoptedEnd = () => {
        if (!steered.size) return
        const unread = [...steered.values()]
        steered.clear()
        waiting.unshift(...unread)
        for (const entry of unread) input.delivery?.providerOwned(entry.token)
        steerWake?.()
      }
      // The chat ends with batches Codex never showed it read. Codex drops unread input with the turn it interrupts, so
      // after a Stop they wait for the person; a `turn/start` in flight when the chat failed may have carried its own.
      handBack = (): void => {
        for (const entry of [...steered.values(), ...waiting.splice(0)]) {
          if (unanswered.has(entry.token)) input.delivery?.uncertain(entry.token)
          else if (signal.aborted) input.delivery?.held(entry.token)
          else input.delivery?.rejected(entry.token)
        }
        steered.clear()
        for (const entry of nextSteers.splice(0)) input.delivery?.uncertain(entry.token)
      }
      const carryNext = (entry: DrainedSteer): void => {
        waiting.push(entry)
        steerWake?.()
      }
      const cutTurns = current.cutTurns
      const cutTurn = (): void => {
        const turnId = current.turnId
        if (!current.turnOpen || !turnId || cutTurns.has(turnId) || signal.aborted) return
        cutTurns.add(turnId)
        void conn.request('turn/interrupt', { threadId: codexThreadId, turnId }, { timeoutMs: INTERRUPT_TIMEOUT_MS }).catch(() => {
          /* the turn ended meanwhile: the batch starts the next turn all the same */
        })
      }
      /** Sends a batch the turn owns into the open server turn; one that cannot go in waits for the next turn. */
      const steerIn = async (entry: DrainedSteer, owned: boolean, check?: () => boolean): Promise<void> => {
        const delivery = input.delivery
        try {
          const preparedInput = await steerInput([entry], input.prepareImages)
          if (!current.turnOpen || !current.turnId || signal.aborted) {
            carryNext(entry)
            if (!owned) delivery?.providerOwned(entry.token)
            return
          }
          // Checked right before the request: a question or a compaction since the offer keeps it back.
          if (check && !check()) return delivery?.rejected(entry.token)
          this.assertAccount(conn)
          steered.set(entry.token, entry)
          unanswered.add(entry.token)
          await conn.request('turn/steer', { threadId: codexThreadId, expectedTurnId: current.turnId, input: preparedInput, clientUserMessageId: entry.token }, { signal })
          unanswered.delete(entry.token)
          if (!owned && steered.has(entry.token)) delivery?.providerOwned(entry.token)
        } catch (error) {
          // Only Codex's own refusal says it never took it; a Stop or a dead process leaves that unknown.
          if (error instanceof CodexRpcError) unanswered.delete(entry.token)
          if (!steered.delete(entry.token)) return
          // Refused (the turn ended meanwhile): the next turn carries it. A Stop or a dead process: the chat's end decides.
          if (!(error instanceof CodexRpcError)) {
            if (!owned) delivery?.uncertain(entry.token)
            else steered.set(entry.token, entry)
            return
          }
          carryNext(entry)
          if (!owned) delivery?.providerOwned(entry.token)
        }
      }
      const offer = async (batch: DeliveryBatch, trigger: DeliveryTrigger): Promise<void> => {
        const delivery = input.delivery
        if (!delivery) return
        if (signal.aborted) return delivery.held(batch.token)
        if (loopDone) return delivery.rejected(batch.token, { until: 'turn_end' })
        const entry: DrainedSteer = { text: batch.text, token: batch.token, ...(batch.images.length ? { images: [...batch.images] } : {}) }
        // Between server turns (the boundary): the next `turn/start` carries it.
        if (trigger === 'boundary' || !current.turnOpen || !current.turnId) {
          carryNext(entry)
          return delivery.providerOwned(batch.token)
        }
        if (trigger === 'interrupt') {
          if (!batch.canProceed()) return delivery.rejected(batch.token)
          // What Codex holds unread stays tracked until the cut turn completes: one it shows it read meanwhile (its
          // `userMessage` item) is read, and only what it never read goes first into the next turn.
          // Send now for what Codex already holds carries nothing of its own.
          if (!batch.messages.length) delivery.consumed(batch.token)
          else {
            carryNext(entry)
            delivery.providerOwned(batch.token)
          }
          cutTurn()
          return
        }
        await steerIn(entry, false, () => batch.canProceed())
      }
      unregister = input.delivery?.register({ offer })
      const aborted = new Promise<never>((_resolve, reject) => {
        const fail = (): void => reject(signal.reason ?? new Error('Codex turn cancelled'))
        if (signal.aborted) fail()
        else signal.addEventListener('abort', fail, { once: true })
      })
      aborted.catch(() => undefined)

      const replacement = thread.continued ? undefined : input.replacement?.()
      const { turnPreamble, history } = replacement ?? input
      const preamble =
        (thread.instructionsStale && input.developerInstructions
          ? `<mousse_session_instructions>\n${input.developerInstructions}\n</mousse_session_instructions>\n\n`
          : '') +
        (thread.botSandbox?.commands === 'off' && thread.botSandbox.note ? `<mousse_note>${thread.botSandbox.note}</mousse_note>\n\n` : '') +
        (turnPreamble ? turnPreamble + '\n\nCurrent request:\n' : '') +
        (!thread.continued && history
          ? `Previous conversation (context only; do not repeat earlier actions):\n${history}\n\nCurrent request:\n`
          : '')
      let nextInput: UserInput[] = [textInput(preamble + (input.prompt || '(image attachment)')), ...images]
      let lastTurn: CodexTurn | undefined
      // When native helpers first held this chat open; the pin cap counts from here.
      let pinnedSince: number | undefined
      // Set when a cap stopped the helpers: the note that ends the reply, once any held steer has run.
      let abandoned: string | undefined
      // A turn ran after the cap stopped the helpers.
      let afterCap = false
      for (;;) {
        // Stop may have landed before this run existed (its handler then had nothing to
        // interrupt); a turn started now could never be stopped.
        signal.throwIfAborted()
        this.assertAccount(conn)
        current.turnId = undefined
        current.retryAbort = undefined
        const completion = current.nextCompletion()
        completion.catch(() => undefined)
        current.startInFlight = true
        // Recorded even when Stop wins the race below, so the interrupt still reaches the turn.
        const starting = conn.request('turn/start', { threadId: codexThreadId, input: nextInput, ...turnParams }).then(
          (started) => {
            timing.mark('turnStarted')
            // Assigned, not defaulted: a server turn that ended just before may have left its id behind.
            current.turnStarted(started.turn)
            if (current.interruptRequested) this.sendInterrupt(current)
            return started
          },
          (error: unknown) => {
            current.startInFlight = false
            // The server refused the turn: it never took what the turn carried.
            if (error instanceof CodexRpcError) waiting.unshift(...nextSteers.splice(0))
            current.wakeIdle()
            throw error
          }
        )
        starting.catch(() => undefined)
        await Promise.race([starting, aborted])
        current.turnOpen = true
        if (scope === this.scope) this.holdTurn(input.threadId, codexThreadId, true)
        input.onProviderTurn?.()
        // The server took the turn that carries the batches: they are read now, and the reply goes on below them.
        read(nextSteers.splice(0).map((entry) => entry.token))
        input.onSession?.({ codexThreadId, turnId: current.turnId })
        // Batches taken while the turn was being started go into it now.
        for (const entry of waiting.splice(0)) void steerIn(entry, true)
        lastTurn = await Promise.race([completion, aborted])
        current.turnOpen = false
        // Steered input Codex never read is not in this turn any more: the next turn carries it first, before what came
        // after it (owned from here, also when its `turn/steer` is still unanswered).
        const unread = [...steered.values()]
        steered.clear()
        waiting.unshift(...unread)
        for (const entry of unread) input.delivery?.providerOwned(entry.token)
        // The server turn is over and none of its commands runs: what waits for the turn's end goes in as the next turn.
        if (lastTurn.status === 'completed' || (lastTurn.status !== 'failed' && !current.retryAbort)) await Promise.race([input.delivery?.atBoundary(), aborted])
        // The run ends with this turn: a batch offered while its failure is read is refused, never carried into a turn
        // that will not start.
        if (lastTurn.status === 'failed' || (current.retryAbort && lastTurn.status !== 'completed')) loopDone = true
        if (current.retryAbort && lastTurn.status !== 'completed') throw await this.retryAbortFailure(current.retryAbort, current, conn, signal)
        if (lastTurn.status === 'failed') throw await this.limitOrFailure(this.turnFailure(lastTurn.error, current.lastError), current, conn, signal)
        if (lastTurn.status === 'interrupted') {
          signal.throwIfAborted()
          // Cut for Send now: the run goes on with what waits, or ends with what it has when Codex had read it all.
          if (!cutTurns.has(lastTurn.id)) throw new Error('Codex interrupted the turn')
        }
        if (!waiting.length) {
          // Codex completes the parent's turn while the helpers it started keep running, so this chat
          // (the child's run) stays open until they settle: the thread's whole helper tree when the
          // process lists it, the helpers seen in the items of the thread and its helpers otherwise. Stop interrupts
          // them and ends the wait; a steer that arrives meanwhile starts a turn; helpers silent for
          // too long are abandoned.
          // A bot's turn runs with Codex's subagents off (`CODEX_BOT_FEATURES_OFF`): it has no helper tree to wait for, and
          // its reply is not held for the tree's quiet check (two reads a quarter of a second apart).
          const treeMode = this.app?.conn === conn && this.app.tree === 'on' && !input.bot
          if ((treeMode || current.helpers.running().length) && !abandoned) {
            pinnedSince ??= Date.now()
            const held = await this.holdChat(current, input, conn, aborted, new Promise<void>((wake) => (steerWake = wake)), pinnedSince)
            steerWake = undefined
            // Stop interrupts the helpers, and their end can be reported before the abort is seen.
            signal.throwIfAborted()
            await this.throwAdoptedFailure(current, signal, conn)
            if (held) {
              // A steer that arrived in the same tick still gets its turn before the run ends.
              await this.stopAbandoned(current, conn, signal)
              abandoned = held
            }
          }
          if (!waiting.length) break
        }
        if (abandoned) afterCap = true
        nextSteers = waiting.splice(0)
        nextInput = await abortable(steerInput(nextSteers, input.prepareImages), signal)
      }
      loopDone = true
      handBack()
      // A turn that ran after the cap (a held steer) does not wait for helpers; its own are interrupted
      // before the run ends.
      await this.throwAdoptedFailure(current, signal, conn)
      if (afterCap) await this.stopAbandoned(current, conn, signal)
      if (abandoned) current.addNote(abandoned)
      this.release(current)
      current.closeTools('no_result')
      if (scope === this.scope && input.child && !input.bot) completedDelegateThread = { conn, id: codexThreadId }
      outcome = 'answered'
      return {
        text: current.text,
        codexThreadId,
        turnId: lastTurn.id,
        model: thread.model ?? baseId,
        usage: current.usage(),
        // A bot's chat given whole again (`replacement`) lost nothing: its next turn goes on from here.
        ...(thread.resumeLost && !replacement ? { resumeLost: true as const } : {})
      }
    } catch (error) {
      // The run is over: what the hand-back and the closed calls below wake is refused, never carried into a turn that
      // will not start.
      loopDone = true
      handBack()
      // What the model used before the chat failed or was stopped is still spent: reported once, here.
      try {
        const spent = run?.usage()
        if (spent) input.onUnreturnedUsage?.(spent)
      } catch {
        // A measurement: the chat's own error is what it throws.
      }
      // A failed or stopped chat leaves nothing of its own running: the thread's turn and every helper
      // under it are interrupted until they are at rest (or the sweep's deadline), after the chat has
      // already been rejected. The run is released when that ends.
      if (run) void this.startSweep(run)
      run?.closeTools('stop')
      const stopped = signal.aborted && input.signal?.aborted
      if (stopped) outcome = 'stopped'
      // The thread exists on the server and holds the turn up to where it ended: after a stop or a usage limit the next
      // turn resumes it. After any other failure only a turn that continues this one does (`keepsThread`).
      if (run) this.holdTurn(input.threadId, run.codexThreadId, scope === this.scope && (input.signal?.aborted === true || readUsageLimit(error) !== undefined))
      if (stopped) throw input.signal?.reason ?? error
      throw error
    } finally {
      loopDone = true
      unregister?.()
      signal.removeEventListener('abort', onAbort)
      input.signal?.removeEventListener('abort', forward)
      this.controllers.delete(controller)
      this.activeThreads.delete(input.threadId)
      if (unopened) void this.unloadThread(unopened.conn, unopened.id)
      // A stopped turn stays registered (for routing) until its sweep ends or the process dies.
      run?.mute()
      run?.cancelQuestions()
      await releaseThreads?.()
      if (unwrittenThread) void this.unloadThread(unwrittenThread.conn, unwrittenThread.id)
      if (completedDelegateThread) this.scheduleThreadUnload(completedDelegateThread.conn, completedDelegateThread.id)
      this.closeWhenIdle(CODEX_IDLE_CLOSE_MS)
      timing.end(outcome)
    }
  }

  /**
   * The wait for helpers: the helper tree the server lists when the process does that, else the
   * helpers seen in the items of the thread and its helpers (master's tracking, also the fallback when the tree turns out
   * unusable). Returns when they have settled or a steer wants a turn (nothing returned), or the note
   * of a cap.
   */
  private async holdChat(
    run: TurnRun,
    input: CodexChatInput,
    conn: CodexConnection,
    aborted: Promise<never>,
    steerArrived: Promise<void>,
    pinnedSince: number
  ): Promise<string | undefined> {
    const app = this.app
    if (app?.conn === conn && app.tree === 'on') {
      try {
        return await this.holdTree(run, input, conn, app, aborted, steerArrived, pinnedSince)
      } catch (error) {
        if (!(error instanceof TreeOff)) throw error
        this.treeOff(app, error.message)
        run.tree = undefined
      }
    }
    return run.helpers.running().length ? this.holdForHelpers(run, input, aborted, steerArrived, pinnedSince) : undefined
  }

  /**
   * What a failed turn stands for: a plan usage limit, with the reset the server reports (asked for
   * once now, else the last snapshot, else an estimate), or the failure itself. The failure stays the
   * limit's cause, so a managed run still maps it for the harness.
   */
  private async limitOrFailure(failure: CodexTurnFailure, run: TurnRun, conn: CodexConnection, signal: AbortSignal): Promise<Error> {
    const info = failure.codexErrorInfo
    // An app limit is its own failure: the plan may have room, so its windows are not read for a reset.
    if (isAppLimitText(failure.message, failure.additionalDetails)) return appLimitError('codex', failure)
    // A kind that names another failure is believed; a transport or generic one leaves the message to say.
    if (!isUsageLimitFailure(info, failure.message, failure.additionalDetails)) return failure
    let fresh: RateLimitSnapshot | undefined
    try {
      fresh = (await conn.request('account/rateLimits/read', undefined, { timeoutMs: 5_000, signal })).rateLimits
    } catch {
      // The snapshot the server last sent stands in.
    }
    const now = Date.now()
    const reset = resetFromSnapshot(fresh, now) ?? resetFromSnapshot(run.rateLimits, now)
    return usageLimitError(
      { provider: 'codex', ...(reset?.resetsAt ? { resetsAt: new Date(reset.resetsAt * 1000).toISOString() } : {}), estimated: reset?.resetsAt === undefined, ...(reset?.limitKind ? { limitKind: reset.limitKind } : {}) },
      failure
    )
  }

  /**
   * Builds the failure thrown when Mousse interrupted a Codex retry loop: either immediately on a
   * non-recoverable refusal (`503 auth_unavailable`, capacity refusal, app limit), or after Codex
   * sat silent on a long `Retry-After` sleep.
   */
  private async retryAbortFailure(
    abort: NonNullable<TurnRun['retryAbort']>,
    run: TurnRun,
    conn: CodexConnection,
    signal: AbortSignal
  ): Promise<Error> {
    const failure = this.turnFailure(abort.error, run.lastError)
    if (abort.reason === 'non_recoverable') {
      return await this.limitOrFailure(failure, run, conn, signal)
    }
    const status = abort.status ?? failure.httpStatus ?? readProviderStatus(failure.message)?.status ?? lastStatusOf(failure.message, failure.additionalDetails)
    if (status === 429) {
      if (!this.options.modelRoute?.()) {
        let fresh: RateLimitSnapshot | undefined
        try {
          fresh = (await conn.request('account/rateLimits/read', undefined, { timeoutMs: 5_000, signal })).rateLimits
        } catch {
          // Fall through to the snapshot or a clear capacity/cooldown failure.
        }
        const now = Date.now()
        const reset = resetFromSnapshot(fresh, now) ?? resetFromSnapshot(run.rateLimits, now)
        if (reset?.resetsAt !== undefined) {
          return usageLimitError(
            { provider: 'codex', resetsAt: new Date(reset.resetsAt * 1000).toISOString(), estimated: false, ...(reset.limitKind ? { limitKind: reset.limitKind } : {}) },
            failure
          )
        }
      }
      const seconds = Math.max(1, Math.round((abort.timedOutMs ?? CODEX_RATE_LIMIT_RETRY_TIMEOUT_MS) / 1000))
      return providerStatusError(429, `Rate limited by provider (wait exceeded ${seconds}s; Codex may be at capacity or on cooldown — try again later)`, {
        provider: 'codex',
        code: 'provider_rate_limited',
        errorInfo: { category: 'unavailable', retryable: false },
        cause: failure
      })
    }
    const read = readProviderStatus(failure.message)
    return providerStatusError(status, read?.body ?? failure.message, {
      provider: 'codex',
      code: status === undefined ? 'provider_unavailable' : 'provider_api_error',
      errorInfo: { category: 'unavailable', retryable: false },
      cause: failure
    })
  }

  /** A turn the run adopted ended `failed` or `interrupted`: the run fails like one of Mousse's own turns, and its sweep follows. */
  private async throwAdoptedFailure(run: TurnRun, signal: AbortSignal, conn: CodexConnection): Promise<void> {
    const turn = run.adoptedFailure
    if (!turn) return
    if (run.retryAbort && turn.status !== 'completed') throw await this.retryAbortFailure(run.retryAbort, run, conn, signal)
    if (turn.status === 'failed') throw await this.limitOrFailure(this.turnFailure(turn.error, run.lastError), run, conn, signal)
    signal.throwIfAborted()
    throw new Error('Codex interrupted the turn')
  }

  /** Ends the helpers a cap gave up on: swept in tree mode, interrupted as master did otherwise. */
  private async stopAbandoned(run: TurnRun, conn: CodexConnection, signal: AbortSignal): Promise<void> {
    if (this.app?.conn === conn && this.app.tree === 'on') await abortable(this.sweep(run, signal), signal)
    else this.stopHelpers(run)
    signal.throwIfAborted()
  }

  /**
   * Waits until the thread's helper tree is quiescent (see `HelperTree`): returns nothing then, or
   * when a steer wants a turn; or a cap's note. A `turn/started` the server sends on its own meanwhile
   * is adopted by the run. Throws `TreeOff` when the process turns out not to list descendants.
   */
  private async holdTree(
    run: TurnRun,
    input: CodexChatInput,
    conn: CodexConnection,
    app: NonNullable<typeof this.app>,
    aborted: Promise<never>,
    steerArrived: Promise<void>,
    pinnedSince: number
  ): Promise<string | undefined> {
    const tree = this.treeOf(run, conn, app)
    const enteredAt = Date.now()
    const cap = this.capTimer(pinnedSince, () => Math.max(run.helpers.lastActivityAt, tree.lastActivityAt, enteredAt))
    const stop = new AbortController()
    const quiet = tree.untilQuiescent(stop.signal).then(() => undefined)
    quiet.catch(() => undefined)
    // The process dying ends the wait: the chat then fails as it would anywhere else.
    const gone = new Promise<never>((_resolve, reject) => {
      const fail = (): void => reject(conn.signal.reason)
      if (conn.signal.aborted) fail()
      else conn.signal.addEventListener('abort', fail, { once: true })
      stop.signal.addEventListener('abort', () => conn.signal.removeEventListener('abort', fail), { once: true })
    })
    gone.catch(() => undefined)
    const beat = setInterval(() => input.onHeartbeat?.(), 5_000)
    beat.unref?.()
    run.holding = true
    try {
      return await Promise.race([quiet, steerArrived.then(() => undefined), run.whenAdoptedFails(stop.signal).then(() => undefined), cap.expired, aborted, gone])
    } finally {
      run.holding = false
      stop.abort()
      clearInterval(beat)
      cap.cancel()
    }
  }

  /**
   * Holds a chat whose own turn is done while its native helpers run. Returns when they have all
   * settled or a steer wants a turn (nothing returned), or when the cap expires: no helper has
   * reported anything for the idle cap, or they have held the chat for the pin cap in total (the
   * note to end the reply with). Stop rejects through `aborted`. Heartbeats keep the run alive.
   */
  private async holdForHelpers(
    run: TurnRun,
    input: CodexChatInput,
    aborted: Promise<never>,
    steerArrived: Promise<void>,
    pinnedSince: number
  ): Promise<string | undefined> {
    const enteredAt = Date.now()
    const cap = this.capTimer(pinnedSince, () => Math.max(run.helpers.lastActivityAt, enteredAt))
    const beat = setInterval(() => input.onHeartbeat?.(), 5_000)
    beat.unref?.()
    try {
      return await Promise.race([run.helpers.whenSettled().then(() => undefined), steerArrived.then(() => undefined), cap.expired, aborted])
    } finally {
      clearInterval(beat)
      cap.cancel()
    }
  }

  /**
   * Resolves with the note of a cap: no activity (as `lastActivity` reports it) for the idle cap, or
   * the pin cap since `pinnedSince`.
   */
  private capTimer(pinnedSince: number, lastActivity: () => number): { expired: Promise<string>; cancel: () => void } {
    const idleCap = this.dependencies.helperIdleCapMs ?? CODEX_HELPER_IDLE_CAP_MS
    const pinCap = this.dependencies.helperPinCapMs ?? CODEX_HELPER_PIN_CAP_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<string>((done) => {
      const check = (): void => {
        const now = Date.now()
        const idleFor = now - lastActivity()
        const pinned = now - pinnedSince
        const minutes = (ms: number): string => {
          const count = Math.max(1, Math.round(ms / 60_000))
          return `${count} minute${count === 1 ? '' : 's'}`
        }
        if (pinned >= pinCap) return done(`Some helpers were abandoned after ${minutes(pinned)}`)
        if (idleFor >= idleCap) return done(`Some helpers were abandoned after ${minutes(idleFor)} without activity`)
        timer = setTimeout(check, Math.max(1, Math.min(idleCap - idleFor, pinCap - pinned)))
        timer.unref?.()
      }
      check()
    })
    return { expired, cancel: () => clearTimeout(timer) }
  }

  /**
   * The failure of a turn Codex ended as failed, its texts redacted: the turn's own error, with the
   * kind of the last error Codex gave up on when the turn's names none.
   */
  private turnFailure(turnError: TurnError | null | undefined, lastError: TurnError | undefined): CodexTurnFailure {
    const error = turnError ? { ...turnError, codexErrorInfo: turnError.codexErrorInfo ?? lastError?.codexErrorInfo ?? null } : lastError
    return new CodexTurnFailure(this.redact(error?.message || 'Codex turn failed'), error ? {
      ...error,
      additionalDetails: typeof error.additionalDetails === 'string' ? this.redact(error.additionalDetails) : null
    } : undefined)
  }

  private redact(text: string): string {
    return redactSecrets(text, this.secrets)
  }

  private signInMessage(): string {
    if (this.signedOut()) return 'Codex is disconnected. Reconnect it in Settings → Providers.'
    if (!this.binary()) return 'Codex CLI not found. Install the Codex CLI, then recheck in Settings → Providers.'
    const probe = this.probeResult?.result
    return probe && probe.kind !== 'signed_in'
      ? probe.message
      : this.options.ownSignIn
        ? `This account is not signed in. ${this.options.ownSignIn}`
        : `Codex is not signed in. ${CODEX_SIGN_IN_HINT}`
  }
}

/** Refuses a thread whose effective provider is not the one Mousse pinned (`expected`). */
/** Every field of an approval request except its ids and the ones the caller already names: all of it is the action. */
function requestDetails(request: object, named: string[]): Record<string, unknown> {
  const skip = new Set(['threadId', 'turnId', 'itemId', 'startedAtMs', ...named])
  return Object.fromEntries(Object.entries(request).filter(([key]) => !skip.has(key)))
}

function pinnedProvider<T extends { modelProvider?: string }>(expected: string, response: T): T {
  if (response.modelProvider !== expected)
    throw new AppError({
      code: 'codex_provider_not_chatgpt',
      // Static text: the provider name comes from the process and could carry anything.
      message: 'Codex chose another model provider than the one Mousse set; Mousse only runs Codex on that one.',
      errorInfo: { category: 'unavailable', retryable: false }
    })
  return response
}

function textInput(text: string): UserInput {
  return { type: 'text', text, text_elements: [] }
}

/** A `/compact` running on a Codex thread: whether it was asked for yet, its turn once Codex started it, and its end. */
interface CompactionTurn {
  sent: boolean
  turnId?: string
  done: (turn: CodexTurn) => void
  /** The process went away before the compaction ended. */
  fail: (reason: unknown) => void
}

/** The reason a stopped `/compact` rejects with. */
function stopReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('Compaction stopped')
}

/** What `promise` resolves to, or undefined when it does not within `ms`. */
function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), Math.max(0, ms))
    })
  ]).finally(() => clearTimeout(timer))
}

/** Whether `exited` settles within `ms`. */
function exitWithin(exited: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms)
    })
  ]).finally(() => clearTimeout(timer))
}

/** `promise`, or the signal's reason once it aborts first (the promise itself keeps running). */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Codex turn cancelled'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new Error('Codex turn cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/** Builds the profile's Codex service (registration seam; `MmsProfileServices` calls it). */
export function createCodexProviderService(
  profileHome: string,
  questions: UserQuestionService,
  deps: CodexServiceDependencies = {},
  options: CodexServiceOptions = {}
): CodexProviderService {
  return new CodexProviderService(profileHome, questions, deps, options)
}

/**
 * A thread title or branch name with no reasoning level chosen runs at the lowest level the model
 * offers: a short naming answer gains nothing from more reasoning, and it comes sooner. Any other
 * request, or a chosen level, is left alone.
 */
function namingEffort(spec: Pick<OneShotSpec, 'task'>, listed: Pick<CodexModel, 'supportedReasoningEfforts'>): string | undefined {
  if (spec.task !== 'title' && spec.task !== 'branch_name') return undefined
  return lowestReasoningLevel(listed.supportedReasoningEfforts.map((effort) => effort.reasoningEffort))
}

function namingEffortFromOption(spec: Pick<OneShotSpec, 'task'>, listed: Pick<LlmModelOption, 'efforts'> | undefined): string | undefined {
  if (spec.task !== 'title' && spec.task !== 'branch_name') return undefined
  return lowestReasoningLevel(listed?.efforts)
}
