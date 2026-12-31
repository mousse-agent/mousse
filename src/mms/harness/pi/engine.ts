import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { isRetryableAssistantError } from '@earendil-works/pi-ai'
import { AppError } from '../../../shared/errors'
import { piPermissionKey, piToolAction } from '../../../shared/permissionKeys'
import { permissionModeAllows } from '../../../shared/permissionMode'
import { permissionActionForWrite } from '../../files/gitMetadataWrite'
import { harnessAppError } from '../../../shared/harness/types'
import type { CredentialKind } from '../../../shared/harness/status'
import { parseListedModelId } from '../../../shared/modelVariants'
import { LOCAL_AGENT_MIN_WINDOW, localChatOnly, localEffectiveWindow, localToolsUnattended, type LocalModelFacts } from '../../../shared/localServers'
import type { ChatImageAttachment } from '../../../shared/types'
import { atomicWriteFileSync, atomicWriteJsonSync } from '../../data/AtomicFs'
import { recordSessionReplaced } from '../sessionTelemetry'
import { normalizeProviderError } from '../../orchestrator/providerErrors'
import type {
  AdapterHost,
  DeliveryBatch,
  DeliveryTrigger,
  ModelInfo,
  ProviderAdapter,
  ProviderCapabilities,
  TurnControl,
  TurnInput,
  TurnResult,
  TurnSink
} from '../adapter'
import { CuaRowGuard, CumulativeStream } from '../../run/transcript/promptRuntime'
import { mousseToolOfName, USE_TOOL, useToolTargetOf } from '../../../shared/cuaActivity'
import type { ProviderRef } from '../../run/types'
import type { InstanceEnv } from '../env'
import { killTree } from '../spawn'
import { COMMAND_DEADLINE_MS, INTERRUPT_DEADLINE_MS, READY_DEADLINE_MS } from '../supervise'
import { DELEGATE_IDLE_CLOSE_MS } from '../idleCloseFromEnv'
import { logWarn } from '../../log/diag'
import { PiBridge, type PiBridgeRegistration } from './bridge'
import { longerTtl, writtenCacheTtl } from '../promptCache'
import { DescendantTracker, OwnedGroups } from './descendants'
import { WriterEpisode, type PiToolClass } from './episode'
import { authorizeDefinitionCall, recordAuthorizedCall, withoutTransportFields } from '../../agentDefinitions/definitionGate'
import { isShellTool } from '../../agentDefinitions/runtimePolicy'
import { canonicalizeBuiltinToolName } from '../../agentDefinitions/runtimePolicy'
import type { ToolCall } from '@earendil-works/pi-ai'
import type { AgentExecutionLimit } from '../../../shared/agents/execution'
import { ANTHROPIC_OAUTH_REFUSED, BUDGET_EXHAUSTED, CREDENTIAL_UNAVAILABLE, GATE_REFUSALS, GATE_UNAVAILABLE, REQUEST_REFUSED, SPEND_CAP_MISMATCH } from './extension/messages'
import { PI_BRIDGE_ENV, type PiCatalogProvider, type PiChargeRequest, type PiChargeResponse, type PiGateRequest, type PiGateResponse, type PiReadyRequest, type PiRequestRequest, type PiRequestResponse, type PiSettleRequest, type PiTurnResponse, type PiTurnTool, type PiCommandSandbox } from './extension/protocol'
import { addsThinkingBudget, capHonouring, fallbackModels, grantFloor, multipleCandidates, reservationRates, thinkingBudgetFor, type PiReasoning } from '../piReservation'
import type { SpendModelFacts } from '../policy'
import type { TurnBudget } from '../budget'
import { piLaunch, piThinkingLevel, startPiProcess, type PiLaunch, type PiLockedLaunch, type PiProcess, type PiRuntimePaths, type PiThinkingLevel } from './launch'
import { PI_PATH_ARGUMENTS, piResolvePath, piResolveReadPath } from './paths'
import { piCredentialHandler, piOAuthCredential, piOAuthHandle, writePiAuth, type PiOAuthSource } from './oauthBroker'
import type { PiRpcEvent, PiRpcExit, PiRpcRequest } from './rpcClient'
import { preparePiHome, type PiSettingsInput } from './settings'
import { PI_NATIVE_TOOLS } from './nativeTools'
import type { BotAuthority, BotFileReadResult } from '../../../shared/bots/personal/authority'
import { BOT_COMMAND_RUN_LINE, botSandboxRefusal, type BotSandboxReason, type BotSandboxUnavailable } from '../../../shared/bots/personal/sandbox'
import { botRunnerFolders } from '../../bots/sandbox/mousseRunner'
import { botAppToolRefusal, checkBuiltinCall, checkMessage } from '../../../shared/bots/personal/walls'
import { refusalText, type RefusalCode } from '../../run/mcp/appTools/refusal'
import { mcpServersLine } from '../../run/mcp/appTools/threadCatalogue'
import { neutralToolIdempotent, neutralToolsOf } from '../../../shared/harness/tools'
import { sendWithPreparedImages } from '../steerImages'
import { SESSION_ID } from '../sessionFiles'
import { removeOwnedEntry } from '../../data/removeOwnedEntry'
import { holdsHead, withTurn, withTurnEnd, type SessionHead } from '../sessionHead'

/**
 * The Pi RPC engine (PR 2 §4): each thread of a `pi:*` instance runs on its own Pi process
 * (`--mode rpc`), started through the launcher with Mousse's extension, kept warm between turns.
 *
 * A process serves a turn only after its extension reported ready with every available model
 * guarded and the AWS SDK pinned to one attempt; any failure to get there (an exit, a failed
 * provider registration, a missing report within the deadline) kills the tree before `prompt`.
 * Tool calls pass the gate (`/pi/gate`): only the turn's active tools, for the turn's attempt, with
 * the writer episode and its barrier, a definition's authority over Pi's built-ins, and the run's
 * tool-call limit. Every model request is charged first (`/pi/request`): none is sent outside a
 * live turn, and the run's turn limit refuses the next one before it starts (`budgets: 'hard'`).
 * Under token or USD limits each request is also reserved first, at its final wire cap, and settled
 * with its usage (`spendLimits: 'reserved'`, PR 4 §5b).
 * The engine never retries: Pi's own retry (as `settings.json` configures it) is mapped to the
 * status line and, when exhausted, to `retriesExhausted`.
 *
 * Every ref the engine reports names its turn exactly (`nativeTurnId`), from the first one on: a
 * steer, Stop or kill reaches that turn's process or nothing, never another thread's.
 */

const execFileAsync = promisify(execFile)

/** Pi's built-in tools by class. */
const BUILTIN_CLASSES: Record<string, PiToolClass> = {
  read: 'read', grep: 'read', find: 'read', ls: 'read',
  edit: 'mutation', write: 'mutation', bash: 'mutation', powershell: 'mutation'
}
export const PI_READ_ONLY_BUILTINS: readonly string[] = ['read', 'grep', 'find', 'ls']
export const PI_ALL_BUILTINS: readonly string[] = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']
/** How long the writer waits for a dead process's tree and its sweep (the Windows sweep alone can take 20 s). */
export const CLEANUP_DEADLINE_MS = 30_000

/**
 * The variable every bot process carries: its activation. Its children inherit it across `setsid`,
 * so a later sweep can find what a bot started (Bot Phase 1 §5.9, Phase 2).
 */
export const PI_BOT_MARKER = 'MOUSSE_BOT_ACTIVATION'
/** How long a thread's process stays after its turn ended (successfully or not). */
export const PI_WARM_MS = 10 * 60_000
/** Idle Pi RPC processes kept per instance; excess idle delegated children close first, then oldest idle ones. */
export const PI_MAX_IDLE_SESSIONS = 4
/** How long Pi may take to accept a prompt: its preflight can run a compaction (a model request). */
export const PI_PROMPT_DEADLINE_MS = 120_000
/**
 * How a bot's `bash` runs this turn, from its command sandbox (`BotAuthority.sandbox`, read for the turn's entry): open,
 * held with the bot's folders (`botRunnerFolders`) and network, or refused with the words its owner's card has.
 */
export function piCommandSandbox(bot: Pick<BotAuthority, 'sandbox' | 'workspace'>, local?: { enter: readonly string[] }): PiCommandSandbox {
  const { policy, computer } = bot.sandbox
  if (policy.kind === 'open') return { kind: 'open' }
  if (policy.kind === 'unavailable') return { kind: 'unavailable', refusal: botSandboxRefusal(policy, computer) }
  if (policy.runner) return { kind: 'unavailable', refusal: BOT_COMMAND_RUN_LINE }
  // A bot with no folders runs no command (it has nowhere to run one from).
  if (!bot.workspace) return { kind: 'unavailable', refusal: 'A bot with no folders runs no command.' }
  const folders = botRunnerFolders(bot.workspace)
  // Pi's commands run on Mousse's runner, which gives no network or this computer's (`open` on the wire).
  return { kind: 'held', network: policy.network.kind === 'direct' ? 'open' : 'blocked', writable: [...folders.writable], readOnly: [...folders.readOnly], computer, ...(local && policy.network.kind !== 'direct' ? { local: { enter: [...local.enter] } } : {}) }
}

const START_FAILURE_REASONS: ReadonlySet<BotSandboxReason> = new Set(['missing_packages', 'wsl1', 'userns_blocked', 'start_failed'])

/** The start failure the extension reported (`/pi/sandbox`), read field by field; undefined when it is not one. */
function startFailureOf(value: unknown): BotSandboxUnavailable | undefined {
  if (!value || typeof value !== 'object') return undefined
  const failed = value as Record<string, unknown>
  if (typeof failed.reason !== 'string' || !START_FAILURE_REASONS.has(failed.reason as BotSandboxReason)) return undefined
  const missing = Array.isArray(failed.missing) ? failed.missing.filter((name): name is 'socat' | 'bubblewrap' => name === 'socat' || name === 'bubblewrap') : []
  return {
    reason: failed.reason as BotSandboxReason,
    provider: 'Pi',
    repair: failed.reason === 'missing_packages' ? 'install' : 'none',
    ...(failed.reason === 'missing_packages' ? { missing: missing.length ? missing : ['bubblewrap'] } : {}),
    ...(typeof failed.detail === 'string' && failed.detail ? { detail: failed.detail.slice(-600) } : {})
  }
}

/** Whether a turn runs with the thread's tool catalogue: a thread's, never a bot's or a definition's. */
function catalogueTurn(turn: PiTurn): boolean {
  return Boolean(turn.host.bridge?.threadCatalogue && !turn.host.bot && !turn.host.definition)
}

/**
 * Whether a turn is a personal bot's catalogue turn (docs/plans/bot-context.md §15): its catalogued tools are registered
 * hidden, its `use_tool` is judged as the tool it names and shown by that name, as on a thread's catalogue turn. Its
 * grant checks, its budget and its texts stay a bot's own.
 */
function piBotCatalogueTurn(turn: PiTurn): boolean {
  const bot = turn.host.bot
  return Boolean(bot && !turn.host.definition && bot.catalogue === 'use_tool')
}

/** Whether a turn hides catalogued tools behind `use_tool`: a thread's catalogue turn or a bot's (`piBotCatalogueTurn`). */
function hidesCatalogue(turn: PiTurn): boolean {
  return catalogueTurn(turn) || piBotCatalogueTurn(turn)
}

/**
 * A catalogue turn's preamble with the person's MCP servers added to its line of tools (`mcpServersLine`), from the
 * user MCP tools the turn registered with Pi. Unchanged without them, or without the line.
 */
function withMcpServers(preamble: string, tools: readonly PiMousseTool[]): string {
  const line = mcpServersLine(tools.filter((tool) => tool.server !== undefined))
  if (!line) return preamble
  const at = preamble.indexOf(TOOLS_THIS_TURN)
  if (at < 0) return preamble
  const end = preamble.indexOf('\n', at + TOOLS_THIS_TURN.length + 1)
  return end < 0 ? `${preamble}\n${line}` : `${preamble.slice(0, end)}\n${line}${preamble.slice(end)}`
}

const TOOLS_THIS_TURN = '## Mousse tools this turn'

/**
 * The session text and preamble a turn sends: the bridge's, or on a catalogue turn whose model runs with no tool (found
 * `Chat only` when the dispatch read the server's list again) the texts as they are with the catalogue off
 * (`TurnBridge.catalogueOff`), so the text never names a catalogue tool the model cannot call.
 */
function bridgeTexts(turn: PiTurn): { sessionInstructions: string; turnPreamble: string } {
  const bridge = turn.host.bridge
  const off = catalogueTurn(turn) && turn.chatOnly ? bridge?.catalogueOff : undefined
  return off ?? { sessionInstructions: bridge?.sessionInstructions ?? '', turnPreamble: bridge?.turnPreamble ?? '' }
}

export interface PiEngineCatalog {
  provider: PiCatalogProvider
  revision: number
}

/** A Mousse tool the engine offers Pi for a turn (from the Mousse MCP server's listing). */
export interface PiMousseTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  class: PiToolClass
  /** A catalogue turn's catalogued tool: registered and callable, its declaration left out of every request. */
  hidden?: true
  /** A user MCP tool's server, for a catalogue turn's line about the person's MCP servers. */
  server?: string
}

export interface PiRpcEngineOptions {
  instanceId: string
  /** The pi-ai provider id of the instance. */
  provider: string
  label: string
  capabilities: ProviderCapabilities
  env: () => InstanceEnv
  stateDir: string
  runtime: () => PiRuntimePaths
  catalog: () => PiEngineCatalog
  /**
   * A local server's facts for one of its models (`LocalConnections.facts`), for the turn policy: `Chat only` runs
   * tool-free and never for bots, agent definitions or delegated work; an agent turn needs a known window.
   */
  localModel?: (modelId: string) => LocalModelFacts | undefined
  /** Reads a local server's models again at dispatch; `signal` ends its reads at the bound, its failure ignored. */
  refreshLocal?: (signal: AbortSignal) => Promise<unknown>
  /** Where a process finds its provider's key when none is stored (`PiLaunchInput.ambient`). */
  ambient?: NodeJS.ProcessEnv
  /** The stored key of the instance; it reaches Pi only in the factory's catalogue answer. */
  apiKey?: () => string | undefined
  /**
   * Mousse's OAuth credentials (`piOAuthBroker`): the instance provider's one is written to Pi's
   * `auth.json` before every start with an opaque handle for its refresh token, and Pi's refreshes
   * come back to it over `/pi/credential`.
   */
  oauth?: PiOAuthSource
  /** Variables configured on the instance (ids only; the launcher refuses credentials). */
  extraEnv?: () => Readonly<Record<string, string>> | undefined
  /** Git Bash on Windows. */
  shellPath?: () => string | undefined
  compaction?: () => boolean
  /**
   * Mousse's tools for a thread, with their class (the gate and the barrier read it). `runId`: the
   * turn they are sent for, so a definition's turn gets them as its loop would send them.
   */
  mousseTools?: (threadId: string, runId?: string) => PiMousseTool[]
  /**
   * The user's own MCP tools the turn `runId` is offered, proxied through Mousse's MCP server (the
   * driver's `userMcp: 'proxy'`); a definition's turn gets its granted ones only.
   */
  userMcpTools?: (threadId: string, runId?: string) => Promise<PiMousseTool[]>
  warmMs?: number
  /** How long an idle delegated child's Pi process stays warm (`DELEGATE_IDLE_CLOSE_MS`). */
  delegateWarmMs?: number
  /** How many idle Pi processes stay open per instance (`PI_MAX_IDLE_SESSIONS`). */
  maxIdleSessions?: number
  readyDeadlineMs?: number
  commandDeadlineMs?: number
  promptDeadlineMs?: number
  /** How long a steer cut's `abort` and its settlement may take together (`INTERRUPT_DEADLINE_MS`). */
  interruptDeadlineMs?: number
  /** Test seams. */
  settings?: Pick<PiSettingsInput, 'retry'>
  host?: { execPath: string; versions: Partial<NodeJS.ProcessVersions> }
  adjustLaunch?: (launch: Extract<PiLaunch, { runs: 'yes' }>) => Extract<PiLaunch, { runs: 'yes' }>
  /** Every RPC command sent (tests check that no `bash` command is ever sent). */
  onCommand?: (type: string) => void
  /** Test seam: runs inside the cleanup after a Pi process died (tests hold it). */
  sweepHook?: () => Promise<void>
  /** Test seam: delays the answer to the extension's turn request (inside Pi's prompt preflight). */
  holdTurn?: () => Promise<void>
  /** Every Pi process started, by pid (tests watch processes come and go). */
  onSpawn?: (pid: number, threadId: string) => void
  /**
   * Each process a bot turn starts, by pid and the bot thread (Bot Phase 1 §5.9): its active-time
   * supervision (`BotProcessRegistry.attachThread`). When it throws, the process is killed and the
   * turn fails. Without it the engine runs no bot turn.
   */
  onBotProcess?: (pid: number, threadId: string) => void
  /** What the instance runs on (`InstanceSnapshot.auth.credential`), for a bot turn's locked environment. */
  credentialKind?: () => CredentialKind | Promise<CredentialKind>
  /** Variables for a test build of the extension (`MOUSSE_PI_TEST_*`). */
  testEnv?: Readonly<Record<`MOUSSE_PI_TEST_${string}`, string>>
  /**
   * A line for the thread's user (`history_injected`): a turn started a new Pi session with the
   * thread's history handed over as a prompt preamble.
   */
  notice?: (threadId: string, notice: { code: 'history_injected'; message: string }) => void
}

interface SavedThread extends SessionHead {
  sessionId: string
  /** The session's leaf entry after the last completed turn (the cursor of `get_entries since`). */
  leafId?: string
  /** The leaf entry each completed turn left, by the turn's key (`nativeTurnId`): a fork's branch point. */
  turnLeaves?: Record<string, string>
  /**
   * A native fork's branch, bound to the fork's thread before its first turn. The gateway's fence
   * keeps it (the thread has no binding of its own yet); a credential change drops it.
   */
  pendingFork?: true
}

/** How many turns' leaves a thread keeps for forks. */
const FORKABLE_TURNS = 200

/** The file of a Pi session in `dir` (Pi names them `<timestamp>_<sessionId>.jsonl`). */
function sessionFileOf(dir: string, sessionId: string): string | undefined {
  try {
    const name = readdirSync(dir).find((entry) => entry.endsWith(`_${sessionId}.jsonl`))
    return name ? join(dir, name) : undefined
  } catch {
    return undefined
  }
}

/** The header line of a Pi session file (`{type:'session', id, cwd, ...}`), read without loading the file. */
function sessionHeaderOf(file: string): { line: string; header: { type?: unknown; id?: unknown; cwd?: unknown } } | undefined {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const buffer = Buffer.alloc(64 * 1024)
    const read = readSync(fd, buffer, 0, buffer.length, 0)
    const text = buffer.subarray(0, read).toString('utf8')
    const end = text.indexOf('\n')
    if (end < 0) return undefined
    const line = text.slice(0, end)
    const header = JSON.parse(line) as { type?: unknown; id?: unknown; cwd?: unknown }
    return header?.type === 'session' ? { line, header } : undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * A saved session is resumable in `cwd` only when its file is there and its header names `cwd`:
 * Pi finds `--session <id>` among the sessions of its working directory, and one recorded for
 * another directory (a fork's first turn in its own worktree) would make it ask on stdin. Mousse
 * owns the files, so the header is moved to `cwd`. False when the session cannot be resumed.
 */
function prepareSession(dir: string, sessionId: string, cwd: string): boolean {
  const file = sessionFileOf(dir, sessionId)
  const found = file ? sessionHeaderOf(file) : undefined
  if (!file || !found || found.header.id !== sessionId) return false
  const target = resolvePath(cwd)
  if (typeof found.header.cwd === 'string' && resolvePath(found.header.cwd) === target) return true
  try {
    const content = readFileSync(file, 'utf8')
    atomicWriteFileSync(file, `${JSON.stringify({ ...found.header, cwd: target })}${content.slice(found.line.length)}`, { mode: 0o600 })
    return true
  } catch {
    return false
  }
}

/** A Pi process failed before or during a turn in a way Mousse must not paper over. */
function protocolError(instanceId: string, message: string): AppError {
  return harnessAppError({ code: 'protocol', message, instanceId })
}

/** The crash rule: a turn whose process died under it ends interrupted, once. */
function interruptedError(message: string): AppError {
  return new AppError({ code: 'interrupted', message, errorInfo: { category: 'unavailable', retryable: false } })
}

/** What a turn that hit a limit says. */
function limitMessage(limit: AgentExecutionLimit | undefined, overshoot?: number): string {
  if (overshoot !== undefined && limit?.kind === 'input_tokens') return `The provider counted ${overshoot} more input token${overshoot === 1 ? '' : 's'} than Mousse reserved for the request, so this run stopped.`
  if (overshoot !== undefined && limit?.kind === 'cost_usd') return `The request cost $${overshoot.toFixed(6)} more than Mousse reserved for it, so this run stopped.`
  if (overshoot !== undefined) return `The provider exceeded its output cap by ${overshoot} token${overshoot === 1 ? '' : 's'}, so this run stopped.`
  if (limit?.kind === 'turns') return `This run reached its limit of ${limit.limit} model request${limit.limit === 1 ? '' : 's'}, so the next one was not sent.`
  if (limit?.kind === 'tool_calls') return `This run reached its limit of ${limit.limit} tool call${limit.limit === 1 ? '' : 's'}, so it stopped before the next step.`
  if (limit?.kind === 'input_tokens') return `The next model request could go over this run's limit of ${limit.limit} input tokens, so it was not sent.`
  if (limit?.kind === 'output_tokens') return `Too little of this run's limit of ${limit.limit} output tokens is left for the next model request at this effort, so it was not sent.`
  if (limit?.kind === 'cost_usd') return `The next model request could go over this run's cost limit of $${limit.limit}, so it was not sent.`
  return 'This run reached one of its limits, so the next step was not sent.'
}

/** The folder a Pi entry whose state folder is `stateDir` runs a thread with no project in. */
export function piChatFolder(stateDir: string, threadId: string): string {
  return join(stateDir, 'chats', fingerprint(threadId).slice(0, 16))
}

function fingerprint(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** Images as Pi's image content (its `prompt` and `steer` commands take them). */
function piImages(images: readonly ChatImageAttachment[] | undefined): Array<{ type: 'image'; data: string; mimeType: string }> {
  return (images ?? []).map((image) => ({ type: 'image' as const, data: image.data, mimeType: image.mimeType }))
}

function textOf(message: unknown): string {
  const content = (message as { content?: unknown })?.content
  if (!Array.isArray(content)) return ''
  return content.filter((block): block is { type: 'text'; text: string } => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('')
}

/** The tool calls an assistant message ends with (pi-ai `toolCall` blocks), in order. */
function toolCallsOf(message: unknown): Array<{ id: string; name: string; arguments: unknown }> {
  const content = (message as { content?: unknown })?.content
  if (!Array.isArray(content)) return []
  return content
    .filter((block): block is { type: 'toolCall'; id: string; name: string; arguments?: unknown } => block?.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string')
    .map((block) => ({ id: block.id, name: block.name, arguments: block.arguments }))
}

/** A call the model is writing. `args`: a `use_tool` call's arguments so far, until they name the tool it runs. */
interface WritingCall { name: string; index: number; args?: string; useToolTarget?: string; chars: number; countAt: number }
/** A call written for this long says how much of it is written, then again at most this often. */
const WRITTEN_COUNT_AFTER_MS = 2_000
const WRITTEN_COUNT_EVERY_MS = 500
/** About how much text a token is: a provider says the real count only once the request ends. */
const CHARS_PER_TOKEN = 4
/** How far into a `use_tool` call's arguments its tool's name is looked for: it is written before the tool's own. */
const TARGET_CHARS = 2_000

/** One `message_update`; `id` and `toolName` come with a `toolcall_start`. */
type PiStreamUpdate = { type: string; contentIndex: number; delta?: string; content?: string; id?: string; toolName?: string }

function linesOf(text: unknown): number {
  return typeof text === 'string' && text ? text.split('\n').length : 0
}

/** How long a dispatch waits for a local server's list (one loopback read). */
const LOCAL_DISPATCH_REFRESH_MS = 400

/** Resolves after `promise` settles or `ms` passes, whichever is first. */
function within(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
    void promise.then(() => resolve(), () => resolve()).finally(() => clearTimeout(timer))
  })
}

/**
 * Windows keeps a dead parent's pid in its children's `ParentProcessId`, so the descendants of a Pi
 * that died on its own can still be found and killed (POSIX reparents them; there the group kill
 * of `killTree` is the best effort). Only processes started after Pi are considered, so a reused
 * pid is never followed.
 */
async function killOrphans(pid: number, startedAt: number): Promise<void> {
  if (process.platform !== 'win32') return
  // Asynchronous throughout: the daemon's event loop never waits on the sweep.
  const listed = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $([int64]($_.CreationDate.ToUniversalTime() - [datetime]\'1970-01-01\').TotalMilliseconds)" }'],
  { encoding: 'utf8', windowsHide: true, timeout: 10_000 }).catch(() => undefined)
  if (!listed?.stdout) return
  const table = listed.stdout.split(/\r?\n/).map((line) => line.trim().split(' ').map(Number)).filter((row) => row.length === 3 && row.every(Number.isFinite))
  const found = new Set<number>()
  let frontier = [pid]
  while (frontier.length) {
    const next: number[] = []
    for (const [child, parent, created] of table) {
      if (!frontier.includes(parent) || found.has(child) || created + 1000 < startedAt) continue
      found.add(child)
      next.push(child)
    }
    frontier = next
  }
  await Promise.allSettled([...found].map((child) => execFileAsync('taskkill', ['/PID', String(child), '/T', '/F'], { windowsHide: true, timeout: 10_000 })))
}

/**
 * A steer the turn owns, in exactly one state (docs/design/steer-and-interruptions.md §3.2): `sending` (Pi's native
 * `steer` was sent and not answered), `queued` (Pi accepted it into its queue), `cutHeld` (a cut holds it for the
 * continuation prompt). A steer Pi read, or one handed back, leaves the list.
 */
interface PiSteer {
  text: string
  token: string
  /** The images sent with it: they go to Pi with the text. */
  images?: ChatImageAttachment[]
  /** A person's message: once a reply started after it was sent, it cuts in rather than wait for Pi's next step. */
  person: boolean
  /** The offer's check right before an abort (`DeliveryBatch.canProceed`); absent: always. */
  canProceed?: () => boolean
  /** Send now: the abort may stop a running tool. */
  forced?: boolean
  state: 'sending' | 'queued' | 'cutHeld'
  /** An assistant reply started after the native send while it was still unread. */
  replyStarted?: boolean
  /**
   * The cut's `clear_queue` returned it. Pi takes a steer out of its queue at a step's end but keeps its text, which
   * `clear_queue` returns, until it shows it after preparing the next step: until the cut's settlement such a steer
   * may still be read, and is then taken rather than carried into the continuation as well.
   */
  cleared?: boolean
}

/** A steer cut in progress (§3.2, "The cut"). */
interface PiCut {
  /** The operation generation it runs under: a Stop or a later cut raises the turn's. */
  gen: number
  /** `aborting` from the moment `abort` is written until its settlement barrier; `continuing` while the prompt is sent. */
  stage: 'clearing' | 'aborting' | 'continuing'
  /** Pi settled the prompt on its own before the abort was written: nothing is left to abort. */
  settled: boolean
  /** The continuation settled before its `prompt` was answered: the turn settles once it is. */
  deferredSettle: boolean
  /** Resolves the wait for the settlement barrier: the first `agent_settled` after the `abort` request. */
  barrier?: () => void
  /**
   * The continuation `prompt` and Pi's answer to it, once sent. Pi records the prompt's user message as soon as it
   * accepts it, even when an abort comes before any request (spike S3 item 7): a Stop waits for this answer.
   */
  continuation?: Promise<'started' | 'refused'>
  /** The steers the continuation carries. */
  carried?: PiSteer[]
}

/** Holds each call's row of a turn to what a transcript keeps of a computer use call, from its start to its end. */
const turnToolRows = new WeakMap<object, CuaRowGuard>()
function toolRowsOf(turn: object): CuaRowGuard {
  let guard = turnToolRows.get(turn)
  if (!guard) turnToolRows.set(turn, (guard = new CuaRowGuard()))
  return guard
}

/** One turn on a process: the attempt, its tools, the episode and the event state. */
class PiTurn {
  readonly episode: WriterEpisode
  /**
   * A `Chat only` local model runs the turn with no tool at all, read once from the facts the dispatch just refreshed, so
   * the tools and the texts of every request of the turn follow the same answer.
   */
  chatOnly = false
  /** A bot's turn whose `bash` is held: the bot's own sandbox network its commands join (`BotCommandSandbox.localNetwork`). */
  localNetwork?: { enter: readonly string[] }
  readonly classes = new Map<string, PiToolClass>()
  readonly active: Set<string>
  /**
   * `running` until `agent_end`; `ending` after it (a steer then waits); `retrying` during a backoff; `cutting` while a
   * steer cut runs (no native steer is sent, the poll only peeks); `stopping` after Stop.
   */
  phase: 'running' | 'ending' | 'retrying' | 'cutting' | 'stopping' = 'running'
  /** Raised at each cut and at Stop: an older generation's operation neither continues nor settles the turn. */
  opGen = 0
  /** The turn's control lane: a cut's steps run here one after another, and Stop waits for it. */
  lane: Promise<void> = Promise.resolve()
  cut: PiCut | undefined
  /** Ends a cut's waits once Stop comes. */
  readonly halt = new AbortController()
  /**
   * Where Pi's own run is, whatever Mousse does with the turn (a cut or a Stop): `running` from a `turn_start`,
   * `ending` from an `agent_end`, `retrying` from an `auto_retry_start`. A cut that ends without an abort goes back to it.
   */
  piPhase: 'running' | 'ending' | 'retrying' = 'running'
  /**
   * Pi's step ended (`turn_end`) and its next request has not started: Pi may have taken a steer out of its queue and
   * show it once the next step is prepared (a compaction can come first). A cut waits for this to end before `abort`.
   */
  stepGap = false
  /** Calls whose approval the person is asked for now: a steer that cuts answers them. */
  readonly asking = new Set<string>()
  /**
   * Aborted when a cut is about to abort Pi, or at Stop: a call waiting at the gate (for the person's approval, or for
   * the writer) is refused at once, since Pi's abort waits for the gate. A cut's continuation gets a new one.
   */
  gateRelease = new AbortController()
  /** Woken after each Pi event, a Stop and a crash: a cut waiting for a condition checks it again. */
  readonly wakers = new Set<() => void>()
  /** An assistant message is open (between its `message_start` and its `message_end`). */
  replyOpen = false
  /** Pi compacts its context: a person's steer waits for it, and never stops it. */
  compacting = false
  /** Unregisters the turn's offer (`TurnDelivery`) once the turn ends. */
  unregister: (() => void) | undefined
  /**
   * Tool calls reported at their assistant message's end that Pi has not started yet (a person's steer waits for them).
   * After an abort Pi starts none of the rest of the batch: those still here at the step's `turn_end` never ran.
   */
  readonly announced = new Set<string>()
  /** The step ran tools and has not reached its `turn_end` yet: a steer released by their results goes in there. */
  stepTools = false
  pendingError: string | undefined
  /**
   * A local server's last reply stopped because its room was gone (thinking counts toward it), and no other began: how
   * many of `texts` came before it.
   */
  outOfRoom: number | undefined
  /**
   * Mousse refused a request or tool call of this turn (one of the fixed request-path texts). It
   * decides the turn's end whatever Pi reports after it: an automatic compaction whose summary was
   * refused ends only in a `compaction_end` error, never in a failed assistant message.
   */
  refusal: string | undefined
  retryExhaustedError: AppError | undefined
  /** Pi's retry limit, as its last `auto_retry_start` stated it. */
  maxRetries = 0
  /**
   * The next model request answers the person (the turn's prompt, or a steer just sent): it shows as waiting for the
   * model. A request between tool calls does not; the turn reads as thinking there, as with every runtime.
   */
  awaitingModel = true
  /** The text of each assistant message that ended the turn's steps, in order (the reply joins them). */
  readonly texts: string[] = []
  /** The Stop in progress: a second caller (thread Stop after a turn Stop) waits for the same one. */
  stopping: Promise<'interrupted' | 'not_active'> | undefined
  /** Pi acknowledged the prompt (its preflight ended); before that, Stop must kill the process. */
  promptAccepted = false
  /** The model answered, so Pi's session holds the turn's request (`SessionHead.midTurn`). */
  held = false
  /** A steer Pi was given came back unanswered: whether Pi read it is not known. */
  steerInDoubt = false
  progressed = false
  readonly startedAt = Date.now()
  readonly openTools = new Map<string, { name: string; mousse: boolean; useToolTarget?: string }>()
  /** Calls the model is still writing, by id: shown from their first word, not announced or run (`openTools`) yet. */
  readonly writing = new Map<string, WritingCall>()
  /** Pi file calls awaiting their success and truncation result, by call id. */
  readonly fileCalls = new Map<string, { completed(success: boolean, read?: BotFileReadResult): void }>()
  /** A bot's built-in calls with a `started` ledger row, by call id. */
  readonly ledgerRows = new Map<string, string>()
  /** Steers the turn owns and Pi has not read, each with its drain's token: it is accepted by that token alone. */
  readonly steers: PiSteer[] = []
  /** Native `steer` requests sent at `turn_end` and not answered yet; the turn's end and Stop wait for them before `clear_queue`. */
  readonly steerSends = new Set<Promise<void>>()
  usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  hasUsage = false
  /** The monotonic clock at the start, for the output speed: a turn shorter than a millisecond still has one. */
  readonly startedTick = performance.now()
  /** When the turn's last request was answered, and the longest cache lifetime its requests wrote (`cacheWrite1h`). */
  promptCache: { at?: number; ttlMs?: number } = {}
  /** The current assistant message's text blocks by `contentIndex`. */
  text = new Map<number, string>()
  /** The turn's reply as one cumulative stream, broken at tool calls and queued messages Pi reads. */
  readonly reply: CumulativeStream
  thinking = ''
  settled!: () => void
  failed!: (error: unknown) => void
  readonly done: Promise<void>

  constructor(
    /** Names this turn in every ref it reports (`nativeTurnId`). */
    readonly key: string,
    /**
     * Stamped on every Mousse MCP call of the turn (`_mousse_turn`): the turn token the app-tool
     * registry registered for this run, so a call of an earlier turn is refused.
     */
    readonly attemptToken: string,
    readonly input: TurnInput,
    readonly sink: TurnSink,
    readonly ctl: TurnControl,
    readonly host: AdapterHost,
    readonly tools: PiMousseTool[],
    builtins: readonly string[]
  ) {
    for (const tool of tools) this.classes.set(tool.name, tool.class)
    for (const name of builtins) this.classes.set(name, BUILTIN_CLASSES[name] ?? 'mutation')
    this.active = new Set([...builtins, ...tools.map((tool) => tool.name)])
    const access = host.tools.toolAccess
    // The parent's writer, held for the whole episode (`runWriter` through the turn's tool access).
    const writer = !input.child?.readOnly && access
      ? (released: Promise<void>) => new Promise<void>((acquired, refused) => {
          access.execute('pi_writer_episode', {}, () => {
            acquired()
            return released
          }).catch(refused)
        })
      : undefined
    this.episode = new WriterEpisode(writer ? { acquire: writer } : {})
    this.reply = new CumulativeStream((phase, content) => sink.text({ phase, content, contentIndex: 0 }))
    this.done = new Promise<void>((resolve, reject) => {
      this.settled = resolve
      this.failed = reject
    })
    // A turn that ended through one path must not also reject unobserved through another.
    this.done.catch(() => {})
  }

  /** The reply so far: every ended step's text, then the current message's. */
  replyText(): string {
    const current = [...this.text.entries()].sort(([a], [b]) => a - b).map(([, text]) => text).join('')
    const parts = [...this.texts, current].filter((text) => text.trim())
    // The blank line between two steps' texts is the join's, not the model's: a reply row that opens there drops it.
    let offset = 0
    for (const [index, part] of parts.entries()) {
      if (index) {
        this.reply.markSyntheticSeparator(offset, '\n\n')
        offset += 2
      }
      offset += part.length
    }
    return parts.join('\n\n')
  }

  /** Wakes every wait on the turn's state (`PiRpcEngine.until`). */
  wake(): void {
    for (const waker of [...this.wakers]) waker()
  }

  /**
   * The model produced output. Said on every output, as other runtimes do: it ends a step the line under Working
   * shows (a retry's wait, say) when the retried reply streams into the same row.
   */
  progress(): void {
    this.progressed = true
    this.sink.progress()
    this.ctl.heartbeat()
  }
}

/** A thread's Pi process. */
class PiThreadProcess {
  ready = false
  readyReport: PiReadyRequest | undefined
  fatal: string | undefined
  /** The Pi process itself is gone (its descendants may not be yet). */
  dead = false
  /** Mousse killed it (its tree went with it); otherwise its death was unexpected. */
  killed = false
  /** Stopped or killed: a start in progress spawns nothing more, and the thread is never reused. */
  cancelled = false
  /** The start in progress, awaited by a Stop that cancelled it. */
  starting: Promise<unknown> | undefined
  /** POSIX: Pi's descendants, recorded while it runs (its shells run in groups of their own). */
  descendants: DescendantTracker | undefined
  tracking: ReturnType<typeof setInterval> | undefined
  /** POSIX: the shells' process groups the extension reported, verified as Mousse's. */
  groups = new OwnedGroups()
  exit: PiRpcExit | undefined
  turn: PiTurn | undefined
  /** Reservations not settled yet, by id, with the turn and budget they were made for. */
  readonly reservations = new Map<string, { turn: PiTurn; budget: TurnBudget }>()
  warm: ReturnType<typeof setTimeout> | undefined
  /** The Mousse thread whose turn started it: a definition's or a bot's process has a key of its own (`threadId`). */
  owner: string | undefined
  /** True when this thread is a delegated child: shorter warm grace and evicted first under cap pressure. */
  delegated = false
  /** Monotonic order when this process became idle, for LRU trimming past `PI_MAX_IDLE_SESSIONS`. */
  idleOrder = 0
  sessionId: string | undefined
  /** The stored key it was started with (a rotated key restarts it). */
  keyFingerprint = ''
  readonly startedAt = Date.now()
  readonly readyWaiters = new Set<() => void>()
  readonly failures = new Set<(reason: string) => void>()
  process: PiProcess | undefined
  registration: PiBridgeRegistration | undefined

  constructor(
    readonly threadId: string,
    readonly cwd: string,
    public model: string,
    public thinking: PiThinkingLevel,
    /** An agent definition's or a bot's turn: a process and an in-memory session of its own, never saved, resumed or kept warm. */
    readonly ephemeral = false,
    /** A bot's turn: the process runs in the locked environment and is reported to its supervision. */
    readonly bot?: PiBotProcess
  ) {}

  get alive(): boolean {
    return !this.exit && !this.dead && !this.fatal
  }

  /** Settles once the process and everything holding its output are gone. */
  get closed(): Promise<unknown> {
    // The sweep is created when the process exits (an explicit kill included), so it is read after.
    return (this.process?.client.exited ?? Promise.resolve()).then(() => this.sweep)
  }

  /** The orphan sweep after an unexpected death (Windows). */
  sweep: Promise<void> | undefined

  fail(reason: string): void {
    if (!this.fatal) this.fatal = reason
    for (const listener of [...this.failures]) listener(reason)
  }
}

/** A turn between its first ref and its process: Stop and kill find it by its key. */
/** What a bot turn's process is started with (Bot Phase 1 §5.9). */
interface PiBotProcess {
  /** The bot thread the turn runs on (its supervision finds the dispatch by it). */
  threadId: string
  locked: PiLockedLaunch
}

interface StartingTurn {
  threadId: string
  thread?: PiThreadProcess
  turn?: PiTurn
  cancelled: boolean
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g

/**
 * The path a Pi file tool writes, spelled as Pi resolves it (`resolveToCwd` in pi-coding-agent): odd spaces read as
 * spaces, a leading `@` is dropped, and `~` is the home folder. Relative paths stay relative to the thread's folder.
 */
function piToolPath(path: string): string {
  let normalized = path.replace(UNICODE_SPACES, ' ')
  if (normalized.startsWith('@')) normalized = normalized.slice(1)
  if (normalized === '~') return homedir()
  if (normalized.startsWith('~/') || (process.platform === 'win32' && normalized.startsWith('~\\'))) return join(homedir(), normalized.slice(2))
  if (/^file:\/\//.test(normalized)) {
    try {
      return fileURLToPath(normalized)
    } catch {
      return normalized
    }
  }
  return normalized
}

export class PiRpcEngine implements ProviderAdapter {
  readonly driver = 'pi' as const
  readonly capabilities: ProviderCapabilities
  private readonly bridge = new PiBridge()
  private readonly threads = new Map<string, PiThreadProcess>()
  /** Every turn by its key, from its first ref to its end. */
  private readonly turns = new Map<string, StartingTurn>()
  /** Processes killed or dead whose tree has not finished closing; `stop()` waits for them. */
  private readonly closing = new Set<PiThreadProcess>()
  private readonly starts = new Set<Promise<unknown>>()
  private idleSeq = 0
  private stopped = false
  /**
   * The `refresh` Pi holds in `auth.json`: opaque, for this instance and this engine only. Every
   * process of the instance shares its agent dir (and so the file); a handle from another instance
   * or an earlier run of Mousse is refused.
   */
  private oauthHandle: string
  /** The credential retirement in progress, if any; starts and forks wait for it. */
  private retiring: Promise<void> | undefined
  /** The credential epoch in which a start last wrote `auth.json`. */
  private authWrittenEpoch = -1
  /** Moves on with every credential change; a start or refresh across one is refused. */
  private credentialEpoch = 0
  /** The account claim of the credential the processes were given (when it has one). */
  private oauthSubject: string | undefined
  /** Threads already told their history went into a new session (once per thread). */
  private readonly historyNoticed = new Set<string>()

  constructor(private readonly options: PiRpcEngineOptions) {
    this.capabilities = options.capabilities
    this.oauthHandle = piOAuthHandle(options.instanceId)
  }

  describe(_model: string): ModelInfo {
    return { contextUsage: 'reported' }
  }

  // -- Saved sessions ------------------------------------------------------------------------------

  private get savedPath(): string {
    return join(this.options.stateDir, 'threads.json')
  }

  private saved(): Record<string, SavedThread> {
    try {
      const parsed = JSON.parse(readFileSync(this.savedPath, 'utf8')) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, SavedThread>) : {}
    } catch {
      return {}
    }
  }

  private save(threadId: string, entry: SavedThread | undefined): void {
    const all = this.saved()
    const previous = all[threadId]?.sessionId
    if (entry) all[threadId] = entry
    else delete all[threadId]
    mkdirSync(this.options.stateDir, { recursive: true, mode: 0o700 })
    atomicWriteJsonSync(this.savedPath, all, { mode: 0o600 })
    // A session no thread maps to is never resumed or forked again: its file goes (best effort: a
    // process still closing may hold it open on Windows).
    // Never one a thread's live process runs, either.
    const live = [...this.threads.values()].some((thread) => thread.sessionId === previous && !thread.dead)
    if (previous && previous !== entry?.sessionId && !live && !Object.values(all).some((other) => other.sessionId === previous)) {
      const file = sessionFileOf(this.sessionsDir, previous)
      if (file) {
        try {
          rmSync(file, { force: true })
        } catch {
          // Held open: it stays, unreferenced.
        }
      }
    }
  }

  /** The thread's turn ended, finished or not: its session, when it holds the turn, now holds the history up to `headEntryId`. */
  commitConversation(threadId: string, headEntryId: string | null): void {
    const saved = withTurnEnd(this.saved()[threadId], headEntryId)
    if (saved) this.save(threadId, saved)
  }

  /**
   * The thread's next turn starts a new Pi session with the history handed over. A native fork's
   * branch waiting for its first turn is kept: it was made for this thread under the current
   * credential (a credential change drops it, `retireCredentials`).
   */
  forgetConversation(threadId: string): void {
    if (!this.saved()[threadId]?.pendingFork) this.save(threadId, undefined)
    const thread = this.threads.get(threadId)
    if (thread && !thread.turn) void this.kill(thread)
  }

  /**
   * The thread was deleted for good (`DriverRuntime.forgetThread`): its process ends, its record goes from
   * `threads.json`, and the session files of `sessionIds` and the one it saved go from this entry's `sessions` folder,
   * each by `removeOwnedEntry` inside the entry's state folder. A session another thread names stays. A failure that can
   * clear (a file in use) throws, so the delete tries again.
   */
  async forgetThread(threadId: string, sessionIds: readonly string[]): Promise<void> {
    const all = this.saved()
    const ids = new Set(sessionIds.filter((id) => SESSION_ID.test(id)))
    const own = all[threadId]?.sessionId
    if (own && SESSION_ID.test(own)) ids.add(own)
    for (const [other, entry] of Object.entries(all)) if (other !== threadId && entry.sessionId) ids.delete(entry.sessionId)
    for (const [other, thread] of this.threads) if (other !== threadId && thread.sessionId && !thread.dead) ids.delete(thread.sessionId)
    const thread = this.threads.get(threadId)
    if (thread) await within(this.kill(thread), CLEANUP_DEADLINE_MS)
    if (all[threadId]) this.save(threadId, undefined)
    for (const id of ids) {
      const file = sessionFileOf(this.sessionsDir, id)
      if (!file) continue
      const removed = await removeOwnedEntry(this.options.stateDir, file)
      if (removed.result === 'refused') console.warn('a Pi session of a deleted thread was left: a link is on its way', { reason: removed.reason })
    }
  }

  /**
   * The provider's credential changed (sign-in, sign-out, another account): every process goes,
   * with the handle it held, so none refreshes into the next account; Pi's `auth.json` is removed
   * once they closed (a refresh answered just before cannot write it back), and pending forks made
   * under the old credential are dropped.
   *
   * Starts and forks wait until it finished (`afterRetirement`), so nothing of the new credential
   * exists while it cleans up: it never removes another epoch's `auth.json`, branch or session.
   */
  retireCredentials(): Promise<void> {
    const previous = this.retiring ?? Promise.resolve()
    // A failed retirement does not skip the next one.
    const retiring = previous.catch(() => {}).then(() => this.retire())
    const gate = retiring.finally(() => {
      if (this.retiring === gate) this.retiring = undefined
    })
    this.retiring = gate
    return gate
  }

  private async retire(): Promise<void> {
    const epoch = ++this.credentialEpoch
    this.oauthHandle = piOAuthHandle(this.options.instanceId)
    this.oauthSubject = undefined
    // The processes and the token go first: a failed write of the thread list below cannot keep them.
    const closing = [...this.threads.values()].map((thread) => this.kill(thread))
    this.removeAuthFile()
    try {
      for (const [threadId, entry] of Object.entries(this.saved())) if (entry.pendingFork) this.save(threadId, undefined)
    } catch (error) {
      console.warn('[harness] could not drop pending forks', { instanceId: this.options.instanceId, error: error instanceof Error ? error.message : String(error) })
    }
    await within(Promise.allSettled([...closing, ...[...this.closing].map((thread) => thread.closed)]), CLEANUP_DEADLINE_MS)
    // Again once the old processes closed (a refresh answered just before cannot write it back).
    if (epoch === this.credentialEpoch && this.authWrittenEpoch !== epoch) this.removeAuthFile()
  }

  /** Waits while a credential retirement runs (a start or fork then belongs to the new credential). */
  private async afterRetirement(): Promise<void> {
    while (this.retiring) await this.retiring.catch(() => {})
  }

  /**
   * An API key or ambient credential changed: processes not running a turn go (the next turn starts
   * with the new credential, as a rotated key restarts a process anyway); running turns finish.
   */
  releaseIdle(): void {
    // Idle: between turns, in its warm period (not starting, not handed to a turn being set up).
    for (const thread of [...this.threads.values()]) if (thread.warm && !thread.turn && !thread.starting) void this.kill(thread)
  }

  /** Arms the warm idle close timer for `thread` after a turn ends (shorter grace for delegated children). */
  private armWarm(thread: PiThreadProcess): void {
    if (thread.warm) clearTimeout(thread.warm)
    thread.warm = undefined
    if (!thread.alive || thread.ephemeral || this.stopped) return
    thread.idleOrder = ++this.idleSeq
    const delay = thread.delegated
      ? (this.options.delegateWarmMs ?? DELEGATE_IDLE_CLOSE_MS)
      : (this.options.warmMs ?? PI_WARM_MS)
    thread.warm = setTimeout(() => void this.kill(thread), delay)
    thread.warm.unref?.()
  }

  /** Closes idle processes past `PI_MAX_IDLE_SESSIONS`, evicting idle delegated children first, then oldest idle ones. */
  private trimIdle(exclude?: PiThreadProcess): void {
    const cap = this.options.maxIdleSessions ?? PI_MAX_IDLE_SESSIONS
    if (this.stopped || !Number.isFinite(cap)) return
    const idle = [...this.threads.values()].filter(
      (candidate) => candidate !== exclude && candidate.alive && !candidate.ephemeral && !candidate.turn && !candidate.starting && candidate.warm !== undefined
    )
    if (idle.length <= cap) return
    idle.sort((a, b) => {
      if (a.delegated !== b.delegated) return a.delegated ? -1 : 1
      return a.idleOrder - b.idleOrder
    })
    for (const victim of idle.slice(0, idle.length - cap)) void this.kill(victim)
  }

  /** Pi's private `auth.json` (an OAuth access token) is removed. */
  private removeAuthFile(): void {
    const home = this.options.env().home
    if (!home || !this.options.oauth) return
    try {
      writePiAuth(home, this.options.provider, undefined)
    } catch (error) {
      console.warn('[harness] could not remove the Pi auth file', { instanceId: this.options.instanceId, error: error instanceof Error ? error.message : String(error) })
    }
  }

  // -- Processes ----------------------------------------------------------------------------------

  /** Kills the thread's whole tree; it stays tracked (for `stop()`) until it closed. */
  private kill(thread: PiThreadProcess): Promise<unknown> {
    thread.cancelled = true
    if (thread.tracking) clearInterval(thread.tracking)
    if (thread.warm) clearTimeout(thread.warm)
    thread.warm = undefined
    thread.registration?.close()
    if (this.threads.get(thread.threadId) === thread) this.threads.delete(thread.threadId)
    if (!thread.process) return Promise.resolve()
    if (!thread.exit) {
      if (!thread.dead && !thread.killed) {
        thread.killed = true
        // `closed` below settles once the process has gone, the kill's own wait included.
        void killTree(thread.process.child)
      }
      this.closing.add(thread)
      void thread.closed.finally(() => this.closing.delete(thread))
    }
    return thread.closed
  }

  /** The turn a ref names: by its key, else by its native session. Never any other thread's. */
  private target(ref: ProviderRef): { entry?: StartingTurn; thread?: PiThreadProcess } {
    if (ref.nativeTurnId) {
      const entry = this.turns.get(ref.nativeTurnId)
      return entry ? { entry, ...(entry.thread ? { thread: entry.thread } : {}) } : {}
    }
    if (ref.sessionId) {
      const thread = [...this.threads.values()].find((candidate) => candidate.sessionId === ref.sessionId)
      return thread ? { thread } : {}
    }
    return {}
  }

  /** Kills the processes serving `ref` (the gateway's deadline); its live turn ends. */
  terminate(ref: ProviderRef): void {
    const { entry, thread } = this.target(ref)
    if (entry) entry.cancelled = true
    if (thread) void this.kill(thread)
  }

  /** Kills every process, a process still starting included; settles once all of them closed. */
  async stop(): Promise<void> {
    this.stopped = true
    // Killed first: a process still starting fails its ready wait at once instead of at its deadline.
    const killed = [...this.threads.values()].map((thread) => this.kill(thread))
    await Promise.allSettled([...this.starts])
    const closed = [...killed, ...[...this.threads.values()].map((thread) => this.kill(thread))]
    await Promise.allSettled([...closed, ...[...this.closing].map((thread) => thread.closed)])
    this.bridge.stop()
    // The access token does not outlive the engine on disk.
    this.removeAuthFile()
  }

  /**
   * What token and USD limits need from `model` (a catalogue id with its effort suffix): an API
   * whose cap pi-ai always sends, a price, and the smallest wire cap a request at this effort can
   * carry (the thinking budget plus the answer room on budget-thinking models, else 256).
   */
  spendModel(model: string): SpendModelFacts | undefined {
    const { baseId, effort } = this.parseModel(model)
    const entry = this.options.catalog().provider.models.find((candidate) => candidate.id === baseId)
    if (!entry) return undefined
    const level = piThinkingLevel(effort ?? this.defaultEffort(baseId))
    const reasoning = level === 'off' || !entry.reasoning ? undefined : (level as PiReasoning)
    const rates = reservationRates(entry.api, entry.cost, fallbackModels(entry).map((fallback) => fallback.cost))
    return {
      label: entry.name || entry.id,
      outputCap: capHonouring(entry) && !multipleCandidates(entry),
      // A USD limit needs both an input and an output price (held at their highest rates).
      priced: rates !== undefined,
      effort: reasoning ?? 'off',
      smallestCap: grantFloor(addsThinkingBudget(entry, reasoning) ? thinkingBudgetFor(reasoning!) : 0),
      ...(rates ? { outputUsdPerToken: rates.output } : {})
    }
  }

  /** A model id and its effort; an id the catalogue lists exactly is never split (`phi3:medium` on a local server). */
  private parseModel(model: string): { baseId: string; effort?: string } {
    return parseListedModelId(model, (id) => this.options.catalog().provider.models.some((candidate) => candidate.id === id))
  }

  private thinkingFor(model: string): { modelId: string; thinking: PiThinkingLevel } {
    const { baseId, effort } = this.parseModel(model)
    const thinking = piThinkingLevel(effort ?? this.defaultEffort(baseId))
    return { modelId: baseId, thinking }
  }

  /**
   * The level a model runs at when the thread chose none: a local server's model runs at
   * its server's default, as its picker says; any other model at none.
   */
  private defaultEffort(baseId: string): string | undefined {
    const reasoning = this.options.localModel?.(baseId)?.reasoning
    return reasoning ? reasoning.default : undefined
  }

  /**
   * One RPC command under a deadline: past it the process is killed and its session forgotten.
   * `signal` (the turn's) cancels the wait.
   */
  private send<T>(thread: PiThreadProcess, command: PiRpcRequest, deadlineMs = this.options.commandDeadlineMs ?? COMMAND_DEADLINE_MS, signal?: AbortSignal): Promise<T> {
    this.options.onCommand?.(command.type)
    const process = thread.process
    if (!process) return Promise.reject(protocolError(this.options.instanceId, `${this.options.label} is not running.`))
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        // Rejected first, so the race ends with the deadline and not with the aborted command.
        reject(protocolError(this.options.instanceId, `${this.options.label} did not answer ${command.type} in time.`))
        controller.abort()
        if (!thread.ephemeral) this.save(thread.threadId, undefined)
        void this.kill(thread)
      }, deadlineMs)
      timer.unref?.()
    })
    const onAbort = () => controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) controller.abort()
    return Promise.race([process.client.send(command, { signal: controller.signal }) as unknown as Promise<T>, deadline]).finally(() => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    })
  }

  /** The thread's process for this turn: the warm one, or a new one that reported ready. */
  private async processFor(
    input: TurnInput, cwd: string, resume: string | undefined, starting: StartingTurn,
    /** An agent definition's or a bot's turn: a new process under a key of its own (never the thread's warm one). */
    ephemeral?: { key: string; bot?: PiBotProcess }
  ): Promise<{ thread: PiThreadProcess; resumed: boolean }> {
    // Before the process is registered: a credential retirement in progress would count it as one
    // of the old credential's and kill it.
    await this.afterRetirement()
    if (starting.cancelled || this.stopped) throw protocolError(this.options.instanceId, `${this.options.label} was stopped while it started.`)
    const { modelId, thinking } = this.thinkingFor(input.model)
    const keyFingerprint = fingerprint(this.options.apiKey?.() ?? '')
    const processKey = ephemeral?.key ?? input.threadId
    const existing = this.threads.get(processKey)
    if (existing && existing.alive && existing.ready && existing.cwd === cwd && !existing.turn && resume && existing.sessionId === resume && existing.keyFingerprint === keyFingerprint) {
      starting.thread = existing
      existing.delegated = Boolean(input.child)
      if (existing.warm) clearTimeout(existing.warm)
      existing.warm = undefined
      if (existing.model !== modelId) {
        await this.send(existing, { type: 'set_model', provider: this.options.provider, modelId })
        existing.model = modelId
      }
      if (existing.thinking !== thinking) {
        await this.send(existing, { type: 'set_thinking_level', level: thinking })
        existing.thinking = thinking
      }
      return { thread: existing, resumed: true }
    }
    // A rotated key, another workspace or a stale session: a new process.
    if (existing) await within(this.kill(existing), INTERRUPT_DEADLINE_MS)
    // Stopped while the old process went: no replacement.
    if (starting.cancelled || this.stopped) throw protocolError(this.options.instanceId, `${this.options.label} was stopped while it started.`)
    const thread = new PiThreadProcess(processKey, cwd, modelId, thinking, Boolean(ephemeral), ephemeral?.bot)
    thread.owner = input.threadId
    thread.delegated = Boolean(input.child)
    thread.keyFingerprint = keyFingerprint
    starting.thread = thread
    this.threads.set(processKey, thread)
    this.trimIdle(thread)
    const started = this.start(thread, resume, () => starting.cancelled)
    thread.starting = started
    this.starts.add(started)
    try {
      await started
    } finally {
      this.starts.delete(started)
      // Started (or failed): no longer starting, so `releaseIdle` sees it as the idle process it is.
      if (thread.starting === started) thread.starting = undefined
    }
    if (starting.cancelled) {
      await within(this.kill(thread), CLEANUP_DEADLINE_MS)
      throw protocolError(this.options.instanceId, `${this.options.label} was stopped while it started.`)
    }
    return { thread, resumed: Boolean(resume) }
  }

  private async start(thread: PiThreadProcess, sessionId: string | undefined, cancelled: () => boolean = () => false): Promise<void> {
    await this.afterRetirement()
    const stopping = () => protocolError(this.options.instanceId, `${this.options.label} is stopping.`)
    if (this.stopped) throw stopping()
    await this.bridge.start()
    if (this.stopped || thread.cancelled || cancelled()) throw stopping()
    const env = this.options.env()
    if (!env.home) throw protocolError(this.options.instanceId, 'Pi runs only with its Mousse-owned home.')
    const shellPath = this.options.shellPath?.()
    preparePiHome(env.home, {
      ...(shellPath ? { shellPath } : {}),
      ...(this.options.compaction ? { compaction: this.options.compaction() } : {}),
      ...(this.options.settings?.retry ? { retry: this.options.settings.retry } : {})
    })
    const epoch = this.credentialEpoch
    const grant = await this.options.oauth?.credential(this.options.provider)
    if (this.stopped || thread.cancelled || cancelled()) throw stopping()
    // The credential changed while it was read: this start does not get it.
    if (epoch !== this.credentialEpoch) throw protocolError(this.options.instanceId, `${this.options.label}'s sign-in changed while it started.`)
    if (grant) this.oauthSubject ??= grant.subject
    writePiAuth(env.home, this.options.provider, grant ? piOAuthCredential(grant, this.oauthHandle) : undefined)
    this.authWrittenEpoch = epoch
    const registration = this.bridge.register({
      ...(this.options.oauth
        ? {
            credential: piCredentialHandler({
              provider: this.options.provider,
              source: this.options.oauth,
              // The handle of this process's credential epoch; a credential change replaces it.
              handle: () => (epoch === this.credentialEpoch ? this.oauthHandle : undefined),
              // A refresh that returns another account's credential retires every process.
              accept: (next) => {
                if (epoch !== this.credentialEpoch) return false
                if (this.oauthSubject && next.subject && next.subject !== this.oauthSubject) {
                  void this.retireCredentials()
                  return false
                }
                return true
              }
            })
          }
        : {}),
      catalog: async (first) => {
        const catalog = this.options.catalog()
        const key = first ? this.options.apiKey?.() : undefined
        return { provider: catalog.provider, catalogRevision: catalog.revision, ...(key ? { apiKey: key } : {}) }
      },
      ready: (report) => {
        thread.readyReport = report
        for (const waiter of [...thread.readyWaiters]) waiter()
      },
      turn: async () => {
        await this.options.holdTurn?.()
        return this.turnFor(thread)
      },
      gate: (request) => this.gate(thread, request),
      charge: (request) => this.chargeRefused(thread, request),
      request: async (request) => this.admitRequest(thread, request),
      settle: (request) => this.settleRequest(thread, request),
      quiesce: async (request, signal) => {
        const turn = thread.turn
        if (!turn || turn.attemptToken !== request.attemptToken) return { ok: false, reason: GATE_REFUSALS.denied }
        try {
          await turn.episode.quiesce(request.toolCallId, signal)
          return { ok: true }
        } catch (error) {
          return { ok: false, reason: error instanceof Error ? error.message : GATE_REFUSALS.denied }
        }
      },
      sandbox: ({ failed }) => {
        // Only a bot's turn has a sandbox to tell; the reason is read back field by field, never taken whole.
        const sandbox = thread.turn && !thread.turn.host.definition ? thread.turn.host.bot?.sandbox : undefined
        const reason = startFailureOf(failed)
        if (sandbox && reason) sandbox.startFailed?.(reason)
      },
      group: async ({ pgid, ended }) => {
        if (!Number.isInteger(pgid) || pgid <= 1) throw new Error('bad group')
        // A group that cannot be verified is refused: the shell then runs nothing.
        if (ended) await thread.groups.ended()
        else await thread.groups.record(pgid)
      },
      fatal: (request) => {
        thread.fail(`${request.reason}: ${request.message}`)
        void this.kill(thread)
      }
    })
    thread.registration = registration
    const extraEnv = this.options.extraEnv?.()
    const launched = piLaunch({
      env,
      runtime: this.options.runtime(),
      stateDir: this.options.stateDir,
      provider: this.options.provider,
      model: thread.model,
      thinking: thread.thinking,
      ...(sessionId ? { sessionId } : {}),
      ...(thread.ephemeral ? { ephemeral: true } : {}),
      ...(thread.bot ? { locked: thread.bot.locked } : {}),
      ...(extraEnv ? { extraEnv } : {}),
      ...(this.options.ambient ? { ambient: this.options.ambient } : {}),
      engineEnv: { ...(this.options.testEnv ?? {}), [PI_BRIDGE_ENV]: JSON.stringify(registration.address) } as Record<`MOUSSE_PI_${string}`, string>,
      ...(this.options.host ? { host: this.options.host } : {})
    })
    if (launched.runs !== 'yes') {
      registration.close()
      if (this.threads.get(thread.threadId) === thread) this.threads.delete(thread.threadId)
      throw harnessAppError({ code: 'wont_run', message: launched.reason, instanceId: this.options.instanceId })
    }
    const launch = this.options.adjustLaunch ? this.options.adjustLaunch(launched) : launched
    // Checked again right before the spawn: Stop may have come while the home was prepared.
    if (this.stopped || thread.cancelled || cancelled()) {
      registration.close()
      if (this.threads.get(thread.threadId) === thread) this.threads.delete(thread.threadId)
      throw stopping()
    }
    const bot = thread.bot
    const onBotProcess = this.options.onBotProcess
    let started: PiProcess
    try {
      started = startPiProcess(env, launch, {
        cwd: thread.cwd,
        handlers: {
          event: (event) => this.event(thread, event),
          exit: (exit) => this.closed(thread, exit)
        },
        // A bot's process is supervised from its start: one that cannot be is killed at once.
        ...(bot && onBotProcess ? { onProcess: (pid: number) => onBotProcess(pid, bot.threadId) } : {}),
        ...(!bot && thread.owner ? { gitThread: thread.owner } : {})
      })
    } catch (error) {
      registration.close()
      if (this.threads.get(thread.threadId) === thread) this.threads.delete(thread.threadId)
      throw protocolError(this.options.instanceId, `${this.options.label} could not supervise this bot's process (${error instanceof Error ? error.message : String(error)}), so it was stopped.`)
    }
    thread.process = started
    if (started.child.pid) this.options.onSpawn?.(started.child.pid, thread.threadId)
    // The process itself is gone: its descendants are killed now, before its output closes.
    started.child.once('exit', () => this.died(thread))
    if (this.stopped || thread.cancelled) {
      thread.killed = false
      void this.kill(thread)
      throw stopping()
    }
    if (process.platform !== 'win32' && started.child.pid) {
      // Recorded while Pi runs: after Pi's death its shells are reparented and untraceable.
      const tracker = new DescendantTracker(started.child.pid)
      thread.descendants = tracker
      thread.tracking = setInterval(() => {
        if (thread.turn?.openTools.size) void tracker.snapshot()
        if (thread.groups.size) void thread.groups.refresh().catch(() => {})
      }, 1000)
      thread.tracking.unref?.()
    }
    await this.awaitReady(thread)
  }

  /**
   * Ready: the extension's report (every provider guarded, the AWS pins seen), then every model Pi
   * offers belongs to a guarded provider. Anything else kills the tree; no prompt was sent.
   */
  private async awaitReady(thread: PiThreadProcess): Promise<void> {
    const deadlineMs = this.options.readyDeadlineMs ?? READY_DEADLINE_MS
    const failed = (message: string): never => {
      void this.kill(thread)
      throw protocolError(this.options.instanceId, message)
    }
    try {
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const done = (error?: Error) => {
          clearTimeout(timer)
          thread.readyWaiters.delete(onReady)
          thread.failures.delete(onFailure)
          if (error) reject(error)
          else resolve()
        }
        const onReady = () => done()
        const onFailure = (reason: string) => done(new Error(reason))
        if (thread.fatal) return done(new Error(thread.fatal))
        if (thread.exit || thread.dead) return done(new Error('exited'))
        if (thread.readyReport) return done()
        thread.readyWaiters.add(onReady)
        thread.failures.add(onFailure)
        timer = setTimeout(() => done(new Error(`no ready report within ${Math.round(deadlineMs / 1000)} seconds`)), deadlineMs)
        timer.unref?.()
      })
    } catch (error) {
      const stderr = thread.process?.stderr().trim().split('\n').slice(-5).join('\n')
      if (stderr) console.warn('[harness] Pi did not start', { instanceId: this.options.instanceId, stderr })
      failed(`${this.options.label} could not start (${error instanceof Error ? error.message : String(error)}).`)
    }
    const report = thread.readyReport!
    if (report.aws.maxAttempts !== '1' || report.aws.retryMode !== 'standard')
      failed(`${this.options.label} started without Mousse's AWS retry settings.`)
    const { models } = await this.send<{ models: Array<{ provider: string }> }>(thread, { type: 'get_available_models' })
    const guarded = new Set(report.guarded)
    const unguarded = [...new Set(models.map((model) => model.provider))].filter((provider) => !guarded.has(provider))
    if (unguarded.length) failed(`${this.options.label} offered models Mousse cannot guard (${unguarded.join(', ')}).`)
    if (thread.fatal) failed(`${this.options.label} could not register its providers.`)
    const state = await this.send<{ sessionId?: string }>(thread, { type: 'get_state' })
    thread.sessionId = state.sessionId
    thread.ready = true
  }

  // -- Turns --------------------------------------------------------------------------------------

  /** Whether a local server's model runs this turn tool-free (`Chat only`). */
  private chatOnly(model: string): boolean {
    const facts = this.options.localModel?.(this.parseModel(model).baseId)
    return facts !== undefined && localChatOnly(facts)
  }

  /**
   * A local server's model, checked before anything starts (the list read again first, within {@link LOCAL_DISPATCH_REFRESH_MS}):
   * a `Chat only` model runs a person's thread tool-free and is refused for bots, agent definitions and delegated work;
   * an agent turn needs a window that is known and large enough for Mousse's tools.
   */
  private async checkLocalTurn(input: TurnInput, host: AdapterHost): Promise<void> {
    if (!this.options.localModel) return
    // The bound stops the reads too, not only the wait: a slow server gets no more requests after it.
    if (this.options.refreshLocal) await within(this.options.refreshLocal(AbortSignal.timeout(LOCAL_DISPATCH_REFRESH_MS)), LOCAL_DISPATCH_REFRESH_MS)
    const model = this.parseModel(input.model).baseId
    const facts = this.options.localModel(model)
    const refuse = (message: string): never => {
      throw harnessAppError({ code: 'unsupported', message, instanceId: this.options.instanceId })
    }
    // Only what the server lists runs: an unlisted id (a custom model) has no checked tools and no known window.
    if (!facts) refuse(`${this.options.label} does not list ${model}. Load it on the server, then refresh in Settings → Providers.`)
    const unattended = Boolean(host.bot || host.definition || input.child)
    const who = host.bot ? 'Bots' : host.definition ? 'Agent definitions' : 'Delegated work'
    if (localChatOnly(facts!)) {
      if (unattended) refuse(`${model} is Chat only: it cannot call tools. ${who} need a model that can. Choose another model.`)
      return
    }
    if (unattended && !localToolsUnattended(facts!.tools))
      refuse(`${who} need a model whose tools passed a check. Run Check tools on ${model} in Settings → Providers → ${this.options.label}.`)
    const window = localEffectiveWindow(facts!)
    if (!window) refuse(`${model}'s window is unknown. Set it in Settings → Providers → ${this.options.label} before agent turns.`)
    if (window! < LOCAL_AGENT_MIN_WINDOW)
      refuse(`${model} runs with a ${Math.round(window! / 1024)}K window; agent turns need at least ${LOCAL_AGENT_MIN_WINDOW / 1024}K. Raise it in the server's settings, then refresh.`)
  }

  private turnFor(thread: PiThreadProcess): PiTurnResponse {
    const turn = thread.turn
    const catalogRevision = this.options.catalog().revision
    if (!turn) return { attemptToken: '', sessionInstructions: '', tools: [], activeBuiltins: [], mcp: null, catalogRevision }
    // A `Chat only` local model runs with no tool at all, Pi's own included.
    const { chatOnly } = turn
    // A catalogue turn's catalogued tools are registered hidden: active and callable, never declared.
    const catalogue = !chatOnly && hidesCatalogue(turn)
    const tools: PiTurnTool[] = chatOnly ? [] : turn.tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.inputSchema, class: tool.class, ...(catalogue && tool.hidden ? { hidden: true as const } : {}) }))
    // An agent definition's system prompt (with its granted skills, as the loop sends them) replaces
    // Pi's as written: none of Mousse's chat instructions (orchestration, applets) is added.
    const definitionPrompt = turn.input.instructions?.placement === 'replace' ? turn.input.instructions.text : undefined
    // A bot's turn (not an agent definition's) runs on its own instructions alone: Pi's coding-agent prompt (its docs,
    // "operating inside pi") contradicts them and costs every turn. Empty instructions keep Pi's prompt.
    const botText = turn.host.bot && !turn.host.definition && definitionPrompt === undefined ? bridgeTexts(turn).sessionInstructions : ''
    const instructions = definitionPrompt ?? (botText ? botText : undefined)
    return {
      attemptToken: turn.attemptToken,
      sessionInstructions: instructions === undefined ? bridgeTexts(turn).sessionInstructions : '',
      ...(instructions !== undefined ? { systemPrompt: instructions } : {}),
      tools,
      activeBuiltins: chatOnly ? [] : [...turn.active].filter((name) => Object.hasOwn(BUILTIN_CLASSES, name)),
      mcp: turn.host.bridge?.mcp ?? null,
      catalogRevision,
      // A bot's turn: how its `bash` runs. Without its sandbox (never so on a real turn) the extension runs no command.
      ...(turn.host.bot?.sandbox && !turn.host.definition ? { commandSandbox: piCommandSandbox(turn.host.bot, turn.localNetwork) } : {}),
      ...(catalogue ? { catalogue: true as const } : {}),
      ...(!chatOnly && turn.host.bot?.promptProfile === 'compact' && !turn.host.definition ? { slimBuiltins: true as const } : {})
    }
  }

  /**
   * A catalogue turn's call Pi refused before the gate saw it (an unknown name, arguments that failed Pi's check or did
   * not parse, a call of a message cut by the output limit): charged once to the run's tool-call limit, in call order
   * (Pi awaits the extension's `tool_execution_end` listener before it prepares the next call). An unknown name, and a
   * hidden tool's failed check, get the catalogue's answer instead of Pi's text (`catalogueAnswer`); anything else keeps
   * Pi's. Off a catalogue turn nothing is charged or answered here.
   */
  private chargeRefused(thread: PiThreadProcess, request: PiChargeRequest): PiChargeResponse {
    const turn = thread.turn
    if (!turn || turn.attemptToken !== request.attemptToken || !hidesCatalogue(turn)) return {}
    // A bot's turn keeps its own budget rules: only a call its gate saw is charged.
    if (catalogueTurn(turn)) {
      const counted = turn.host.budget?.toolCall() ?? { ok: true }
      if (!counted.ok) turn.refusal ??= BUDGET_EXHAUSTED
    }
    const error = typeof request.error === 'string' ? request.error : ''
    const kind = /^Tool \S+ not found$/.test(error) ? 'unknown' : /^(?:Validation failed for tool|Invalid arguments for tool)/.test(error) ? 'arguments' : undefined
    const rewrite = kind ? turn.host.tools.catalogueAnswer?.(String(request.toolName), kind) : undefined
    return rewrite ? { rewrite } : {}
  }

  /**
   * One model request about to go (an agent request, a compaction, a summary or one of Pi's
   * retries): refused outside a live turn and after Stop; under a count limit it is charged to the
   * run, and refused once the run's turn limit (or an earlier limit) is reached. Under a token or
   * USD limit it is then reserved: the grant is the wire cap it must carry, at most the one it asked
   * for. The model must be the turn's, and its cap support and prices are read from Mousse's own
   * catalogue, never from the request; a request that cannot show its spend (no bound, no cap, a
   * model whose cap is not honoured, no price under a USD limit) is refused.
   */
  private admitRequest(thread: PiThreadProcess, request: Partial<PiRequestRequest> = {}): PiRequestResponse {
    const turn = thread.turn
    if (!turn || turn.phase === 'stopping' || !thread.alive) {
      if (turn && turn.phase !== 'stopping') turn.refusal ??= REQUEST_REFUSED
      return { ok: false, reason: REQUEST_REFUSED }
    }
    const budget = turn.host.budget
    // Asked without its spend under a spend limit: nothing is charged, the request asks again with it.
    if (budget?.reserves && !request.spend && !budget.exhausted) return { ok: false, reason: REQUEST_REFUSED, spendRequired: true }
    const decision = budget?.request() ?? { ok: true }
    if (!decision.ok) {
      turn.refusal ??= BUDGET_EXHAUSTED
      return { ok: false, reason: BUDGET_EXHAUSTED }
    }
    if (!budget?.reserves) return { ok: true }
    const spend = request.spend
    const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
    const modelId = this.parseModel(turn.input.model).baseId
    const entry = this.options.catalog().provider.models.find((candidate) => candidate.id === modelId)
    const rates = entry ? reservationRates(entry.api, entry.cost, fallbackModels(entry).map((fallback) => fallback.cost)) : undefined
    const refuse = (): PiRequestResponse => {
      turn.refusal ??= REQUEST_REFUSED
      return { ok: false, reason: REQUEST_REFUSED }
    }
    if (!spend || !entry || spend.model?.provider !== this.options.provider || spend.model.id !== modelId || spend.model.api !== entry.api) return refuse()
    if (!capHonouring(entry) || multipleCandidates(entry) || !finite(spend.inputBound) || !finite(spend.wireCap) || !finite(spend.thinkingBudget)) return refuse()
    if (budget.limits.maxUsd !== undefined && !rates) return refuse()
    const reserved = budget.reserve({
      inputBound: spend.inputBound,
      wireCap: spend.wireCap,
      floor: grantFloor(spend.thinkingBudget),
      price: rates ?? { input: 0, output: 0 }
    })
    if (!reserved.ok) {
      turn.refusal ??= BUDGET_EXHAUSTED
      return { ok: false, reason: BUDGET_EXHAUSTED }
    }
    thread.reservations.set(reserved.id, { turn, budget })
    return { ok: true, reservation: { id: reserved.id, cap: reserved.cap } }
  }

  /**
   * A reserved request ended. A request that went over its reservation (output above the cap it was
   * sent, input above its bound, or cost above what was held) ends the run: the turn fails
   * `budget_exhausted` with the overshoot, and every later step is refused. A reservation that is
   * never settled (the process died mid-request) stays charged in full.
   */
  private settleRequest(thread: PiThreadProcess, request: PiSettleRequest): void {
    const held = thread.reservations.get(request.reservationId)
    if (!held) return
    thread.reservations.delete(request.reservationId)
    const { turn, budget } = held
    const outcome = request.outcome
    const amount = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
    const settled = budget.settle(request.reservationId, outcome?.kind === 'released'
      ? { kind: 'released' }
      : { kind: 'used', input: amount(outcome?.input), output: amount(outcome?.output), usd: amount(outcome?.usd), ...(outcome?.partial ? { partial: true } : {}) })
    if (!settled.ok) turn.refusal ??= BUDGET_EXHAUSTED
  }

  /**
   * Default deny: the turn's active tools, for its attempt, under the writer barrier. A read-only
   * child's built-ins, and a definition's, are checked on the path Pi would open (Pi's own
   * resolution: `@`, `~`, `file://`, Git Bash drive paths), and Pi is handed that checked absolute
   * path to run on. A definition run holds Pi's built-ins to its grants, policy and approvals (its
   * app tools are held by the Mousse MCP registry). An allowed call is then charged to the run's
   * tool-call limit; the call that would pass it never runs.
   */
  private async gate(thread: PiThreadProcess, request: PiGateRequest): Promise<PiGateResponse> {
    const turn = thread.turn
    if (!turn || turn.attemptToken !== request.attemptToken || turn.phase === 'stopping') return { allow: false, reason: GATE_REFUSALS.denied }
    // A cut is aborting this prompt: Pi runs none of its calls.
    if (turn.gateRelease.signal.aborted) return { allow: false, reason: GATE_REFUSALS.denied }
    // A catalogue turn charges every call before judging it, so a refused call counts too, in call order (rule 7 of
    // docs/plans/local-tool-catalogue.md); a call Pi refused before the gate is charged through `/pi/charge`.
    const catalogue = catalogueTurn(turn)
    if (catalogue) {
      const counted = turn.host.budget?.toolCall() ?? { ok: true }
      if (!counted.ok) {
        turn.refusal ??= BUDGET_EXHAUSTED
        return { allow: false, reason: GATE_REFUSALS.budget }
      }
    }
    const builtin = Object.hasOwn(BUILTIN_CLASSES, request.toolName)
    // A refusal of a Mousse or proxied MCP tool is in the refusal shape every Mousse tool refuses in; Pi gives the reason
    // to the model as the tool's error text. A built-in's stays in words.
    const refuse = (code: RefusalCode, reason: string): PiGateResponse => ({ allow: false, reason: builtin ? reason : refusalText(code, reason) })
    if (!turn.active.has(request.toolName)) return refuse('unavailable', `${GATE_REFUSALS.denied}: ${request.toolName} is not available in this turn`)
    // A read-only child's built-ins are held to its workspace (`toolAccess`). Its Mousse and MCP tools are held by the
    // registry's read-only rules, which list and run only what a read-only subagent may call, as on every other runtime.
    const access = builtin && turn.input.child?.readOnly ? turn.host.tools.toolAccess : undefined
    const definition = turn.host.definition
    let input = request.input
    let rewritten: Record<string, unknown> | undefined
    // An app tool is judged as the registry will run it (`resolveAppCall`): its variant, with the arguments the variant
    // takes (Pi's extension sends Pi's call id as the clientRequestId, which the registry keys a retry by).
    const app = builtin ? undefined : turn.host.tools.resolveAppCall?.(request.toolName, { ...request.input, clientRequestId: request.toolCallId })
    if (app && 'refused' in app) return { allow: false, reason: app.refused.text }
    // A catalogue turn's `use_tool` is judged as the tool it names (`resolveCall` unwrapped it): that tool must be one the
    // turn offers (hidden tools are active), and its class decides the writer barrier and whether the call quiesces first.
    const inner = (catalogue || piBotCatalogueTurn(turn)) && app?.via ? app.name : undefined
    // A bot's owner MCP tool reached through `use_tool` need not be registered (a chat lists none): its grant decides below.
    const innerMcp = inner !== undefined && turn.host.bot?.mcpTools?.some((tool) => tool.providerName === inner)
    if (inner !== undefined && !innerMcp && !turn.active.has(inner)) {
      // A bot's tool it does not hold is not registered: it gets its grant's reason (how to ask for it), never its schema.
      const why = turn.host.bot && app && !('refused' in app) ? botAppToolRefusal(turn.host.bot, app.variant, withoutTransportFields(app.args)) : undefined
      if (why) return refuse('not_granted', why)
      return refuse('unavailable', `${GATE_REFUSALS.denied}: ${inner} is not available in this turn`)
    }
    const kind = turn.classes.get(inner ?? request.toolName) ?? 'mutation'
    // An app or MCP tool is approved as the registry will run it: without transport fields.
    if (definition && !builtin) input = withoutTransportFields(app?.args ?? request.input)
    if (access || ((definition || turn.host.bot) && builtin)) {
      input = { ...request.input }
      const argument = PI_PATH_ARGUMENTS[request.toolName]
      if (argument) {
        const raw = input[argument.key] ?? argument.fallback
        if (typeof raw !== 'string') return { allow: false, reason: `${GATE_REFUSALS.denied}: ${request.toolName} needs a path` }
        const home = this.options.env().env.HOME ?? this.options.env().env.USERPROFILE
        // `read` opens a variant of a missing path when one exists: the gate checks that one.
        const resolved = (request.toolName === 'read' ? piResolveReadPath : piResolvePath)(raw, thread.cwd, home ? { home } : {})
        input[argument.key] = resolved
        rewritten = { [argument.key]: resolved }
      }
    }
    if (access) {
      try {
        await access.execute(request.toolName, input, async () => undefined)
      } catch (error) {
        return refuse('read_only', error instanceof Error ? error.message : GATE_REFUSALS.denied)
      }
    }
    // A bot turn: each built-in is held to the bot's grant (tools, roots, scratch) on the path Pi
    // will open. Its app and MCP tools are held by the Mousse MCP registry. Nobody is asked.
    const bot = turn.host.bot
    if (bot && builtin) {
      const decided = checkBuiltinCall(bot, PI_NATIVE_TOOLS, request.toolName, input)
      if (!decided.ok) return { allow: false, reason: checkMessage(decided) }
    }
    // A bot's app tool, or one of its owner's MCP tools the turn was offered (by its proxied name), is checked here too
    // (the registry checks it again when it runs), so a refused call never costs a tool call. An MCP tool is checked as
    // the grant holds it (server and tool), as Claude Code's gate checks a relayed one.
    if (bot && !builtin) {
      const args = withoutTransportFields(inner !== undefined && app ? app.args : request.input)
      const mcp = bot.mcpTools?.find((tool) => tool.providerName === (inner ?? request.toolName))
      if (mcp) {
        const decided = bot.check({ kind: 'mcp', server: mcp.server, tool: mcp.tool, serverName: mcp.serverName, args })
        if (!decided.ok) return refuse('not_granted', checkMessage(decided))
      } else {
        const refusal = botAppToolRefusal(bot, app?.variant ?? request.toolName, app ? withoutTransportFields(app.args) : args)
        if (refusal) return refuse('not_granted', refusal)
      }
    }
    // A definition run: every call, built-in or app/MCP, is authorized in full (approval included)
    // before it is charged, so a refused call never costs a tool call.
    if (definition) {
      // Where Pi's shell is not contained (`weak`: a no-shell record), a shell command asks a person
      // first whatever the grants say, bound to these exact arguments, and an unattended run runs none.
      const uncontainedShell = builtin && isShellTool(request.toolName) && this.capabilities.containment !== 'strong'
      // The arguments checked (and approved) are the ones the tool runs with.
      const decided = await authorizeDefinitionCall(definition, { toolName: request.toolName, args: input, projectPath: thread.cwd, signal: turn.input.signal, ...(uncontainedShell ? { uncontainedShell } : {}) })
      if (!decided.allowed) return refuse('not_granted', decided.message)
      // Stopped while the approval was pending, or the run is no longer the thread's active run (it
      // ended elsewhere, or another took the thread): nothing runs, as on the loop and the MCP path.
      if (thread.turn !== turn || (turn.phase as PiTurn['phase']) === 'stopping') return { allow: false, reason: GATE_REFUSALS.denied }
      if (turn.host.tools.runActive?.() === false) return { allow: false, reason: `${GATE_REFUSALS.denied}: the run is no longer active` }
    }
    // The thread's permission mode: a command (and, under Ask, an edit) asks the user first. A definition
    // run and a bot run are held to their own grants above and never ask a person.
    if (!definition && !bot && builtin) {
      const refusal = await this.askPermission(turn, request.toolName, input, thread.cwd, request.toolCallId)
      if (refusal) return refusal
      if (thread.turn !== turn || (turn.phase as PiTurn['phase']) === 'stopping') return { allow: false, reason: GATE_REFUSALS.denied }
    }
    // The writer wait ends when a cut aborts Pi or Stop comes (`gateRelease`): Pi's abort waits for the gate.
    const decision = await turn.episode.authorize(request.toolCallId, kind, turn.gateRelease.signal)
    if (!decision.allow) return decision
    // A definition's call is checked once more right before it is charged and runs (the writer wait
    // above can be long): a run that is no longer the thread's active one runs nothing.
    if (definition && (turn.host.tools.runActive?.() === false || thread.turn !== turn || (turn.phase as PiTurn['phase']) === 'stopping')) {
      turn.episode.ended(request.toolCallId)
      return { allow: false, reason: `${GATE_REFUSALS.denied}: the run is no longer active` }
    }
    // After the writer wait, before any count or ledger row. A stale file is a tool error,
    // never a wall or an ask. Other runtimes never call this Pi-only hook.
    const fileCall = bot && builtin ? bot.piFileCall?.(request.toolName, input) : undefined
    if (fileCall && 'refused' in fileCall) {
      turn.episode.ended(request.toolCallId)
      return { allow: false, reason: fileCall.refused }
    }
    const counted = catalogue ? { ok: true } : turn.host.budget?.toolCall() ?? { ok: true }
    if (!counted.ok) {
      turn.episode.ended(request.toolCallId)
      turn.refusal ??= BUDGET_EXHAUSTED
      return { allow: false, reason: GATE_REFUSALS.budget }
    }
    // An app or MCP tool runs through the Mousse MCP registry, which takes this authorization
    // instead of asking for approval a second time.
    if (definition && !builtin) recordAuthorizedCall(definition, { turnToken: turn.attemptToken, toolName: request.toolName, callId: request.toolCallId, args: input })
    // A bot's or a definition's built-in is in the run's tool ledger before it runs (`started`, then
    // `committed` or `failed` from its end event), by its neutral class's idempotency: an `edit`
    // cut off without an outcome is then found and shown to the owner. A bot: no row, no call. A
    // definition: the same wherever the host keeps a ledger (the orchestrator always does).
    if ((bot || (definition && turn.host.tools.toolLedger)) && builtin) {
      const ledger = turn.host.tools.toolLedger
      const neutral = neutralToolsOf(PI_NATIVE_TOOLS, request.toolName)
      const row = ledger?.start({ type: 'toolCall', id: request.toolCallId, name: request.toolName, arguments: input } as ToolCall, { idempotent: neutral.length > 0 && neutral.every(neutralToolIdempotent) })
      if (!row) {
        turn.episode.ended(request.toolCallId)
        return { allow: false, reason: `${GATE_REFUSALS.denied}: the call could not be recorded` }
      }
      turn.ledgerRows.set(request.toolCallId, row)
    }
    if (fileCall) turn.fileCalls.set(request.toolCallId, fileCall)
    // A `use_tool` of a delegation waits for the parent's writers first, as a delegation tool does (the extension asks).
    const quiesce = inner !== undefined && kind === 'delegation' ? { quiesce: true as const } : {}
    return rewritten ? { allow: true, input: rewritten, ...quiesce } : { allow: true, ...quiesce }
  }

  /**
   * Asks the user before a built-in tool the turn's permission mode does not allow without asking
   * (`bash` under Ask and Auto-accept edits, `edit` and `write` under Ask). An edit or write into Git's
   * own files counts as a command (`permissionActionForWrite`) and names the file. Null when the call may
   * go on. A turn with no way to ask, or whose approvals are refused, denies: nothing runs unapproved.
   */
  private async askPermission(turn: PiTurn, toolName: string, input: Record<string, unknown>, cwd: string, callId?: string): Promise<PiGateResponse | null> {
    const kind = piToolAction(toolName)
    // Full access runs commands and edits alike without asking.
    if (!kind || permissionModeAllows(turn.input.permissionMode, 'command')) return null
    const target = typeof input.path === 'string' ? input.path : undefined
    const write = kind === 'edit' && target !== undefined ? await permissionActionForWrite(cwd, piToolPath(target)) : undefined
    const action = write?.action ?? kind
    if (permissionModeAllows(turn.input.permissionMode, action)) return null
    const prompter = turn.host.bridge?.permission
    const denied = (reason: string): PiGateResponse => ({ allow: false, reason })
    if (!prompter || prompter.approvals === 'never') return denied(`${GATE_REFUSALS.denied}: ${toolName} needs the user's approval and this turn cannot ask`)
    const detail = typeof input.command === 'string' ? input.command : target ?? JSON.stringify(input)
    const what = write?.action === 'command' ? "change Git's own files" : kind === 'command' ? 'run this command' : 'edit this file'
    // A steer never answers the question: it waits for the person's answer (docs/design/steer-and-interruptions.md §2.1).
    // A Stop ends it, and so does a cut forced before the call asked: Pi's abort waits for this gate, so the wait ends
    // with the Stop or the cut (`gateRelease`).
    const release = turn.gateRelease.signal
    const steered = (): PiGateResponse => turn.phase === 'stopping' || turn.input.signal.aborted
      ? denied(`The user stopped the run before approving the request to ${what}.`)
      : denied(`The request to ${what} was not answered: the run was cut to deliver a new message. Nobody declined it; run it again if it is still needed.`)
    if (release.aborted) return steered()
    // While the person is asked, the call is not a running tool: a steer waits for their answer instead. Nor is any
    // other call of its batch: Pi passes every call of a batch through this gate before it runs any (in parallel mode), or
    // runs them one after another (sequential mode, where the earlier ones have ended), so none runs meanwhile.
    const behind = callId ? [...turn.openTools.keys()].filter((id) => id !== callId) : []
    if (callId) {
      turn.asking.add(callId)
      for (const id of [callId, ...behind]) turn.sink.toolAwaiting?.(id, true)
    }
    let onRelease: (() => void) | undefined
    try {
      const released = new Promise<'released'>((resolve) => {
        onRelease = () => resolve('released')
        release.addEventListener('abort', onRelease, { once: true })
      })
      const chosen = await Promise.race([released, prompter.choose({
        threadId: turn.input.threadId,
        title: write?.action === 'command' ? `Allow Pi to ${what} (${write.gitFile})?` : `Allow Pi to ${what}?\n${detail.slice(0, 4000)}`,
        options: [
          { optionId: 'allow', kind: 'allow_once', label: 'Allow once', scope: 'once' },
          { optionId: 'reject', kind: 'reject_once', label: 'Reject', scope: 'once' }
        ],
        // The key stays the tool's class (an edit); the action is what the mode and who may answer go by.
        approval: { action, permissionKey: piPermissionKey(kind), tool: { name: toolName, input, cwd } }
      }, { signal: release })])
      if (chosen === 'released' || release.aborted) return steered()
      if (chosen === 'allow' && !turn.input.signal.aborted) return null
      return denied(`The user rejected the request to ${what}. Do not retry it unless they ask.`)
    } catch {
      if (release.aborted) return steered()
      return denied(`${GATE_REFUSALS.denied}: the user did not approve ${toolName}`)
    } finally {
      if (onRelease) release.removeEventListener('abort', onRelease)
      if (callId) {
        turn.asking.delete(callId)
        for (const id of [callId, ...behind]) turn.sink.toolAwaiting?.(id, false)
      }
    }
  }

  /** The folder a thread with no project runs in (`ProviderAdapter.standaloneWorkspace`), made when first asked for. */
  standaloneWorkspace(threadId: string): string {
    const directory = this.chatFolder(threadId)
    mkdirSync(directory, { recursive: true })
    return directory
  }

  private chatFolder(threadId: string): string {
    return piChatFolder(this.options.stateDir, threadId)
  }

  async startTurn(input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    // An agent definition's turn (PR 4 4d-rpc) comes whole: its authority, its own system prompt in
    // place of Pi's, and a session of its own. Anything less is refused before anything runs.
    const definitionTurn = input.session === 'ephemeral' || input.instructions !== undefined || host.definition !== undefined
    if (definitionTurn && (input.session !== 'ephemeral' || input.instructions?.placement !== 'replace' || !host.definition))
      throw harnessAppError({
        code: 'policy_unenforceable',
        message: "This turn does not carry everything an agent definition needs (its authority, its instructions and a session of its own), so it does not run.",
        missing: ['toolControl'],
        instanceId: this.options.instanceId
      })
    // The turn registers itself in the same tick as the dispatch, so a Stop sent right after it reaches the starting
    // turn, also while a local server's list is read again below.
    const key = randomUUID()
    const ref: ProviderRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model, nativeTurnId: key }
    const starting: StartingTurn = { threadId: input.threadId, cancelled: false }
    this.turns.set(key, starting)
    const startedAt = Date.now()
    // Stop during a cold start: the starting process is killed and the turn ends aborted.
    const onEarlyAbort = () => {
      starting.cancelled = true
      if (!starting.turn && starting.thread) void this.kill(starting.thread)
    }
    input.signal.addEventListener('abort', onEarlyAbort, { once: true })
    if (this.options.localModel) {
      // A Stop meanwhile ends the turn aborted before anything starts or changes.
      let refused: unknown
      try {
        await this.checkLocalTurn(input, host)
      } catch (error) {
        refused = error
      }
      const stopped = input.signal.aborted || starting.cancelled
      if (refused !== undefined || stopped) {
        input.signal.removeEventListener('abort', onEarlyAbort)
        this.turns.delete(key)
        if (stopped) return this.abortedResult(input, ref, startedAt)
        throw refused
      }
    }
    // The ref is published once the turn may run: a refused turn leaves none on its attempt, so a later switch never
    // plans a handoff from it. For any other instance this is still the dispatch's tick.
    sink.providerRef(ref)
    if (definitionTurn || host.bot) {
      try {
        return await this.ephemeralTurn(key, ref, starting, startedAt, input, sink, ctl, host)
      } finally {
        input.signal.removeEventListener('abort', onEarlyAbort)
        this.turns.delete(key)
      }
    }
    try {
      const cwd = input.cwd ?? this.standaloneWorkspace(input.threadId)
      mkdirSync(cwd, { recursive: true })
      const headNow = input.headEntryId ?? null
      const history = input.priorHistory ?? ''
      let saved: SavedThread | undefined = this.saved()[input.threadId]
      // History the orchestrator handed over in the prompt (a provider switch, or a fork that could
      // not branch natively) stands in for any native session of the thread.
      const handedOver = input.historyHandedOver === true
      // Unplanned handoffs: whether a turn ran elsewhere since the branch is unknown, so the branch
      // is not trusted and the raw history is handed over (as before native forks).
      if (saved?.pendingFork && input.handoffUnplanned === true && !handedOver && !history) {
        // Nothing to hand over in the branch's place: the fork's own history is empty, and running
        // without the parent's would answer out of context. The turn fails; the resend plans again.
        throw harnessAppError({ code: 'binding_stale', message: `${this.options.label} could not prepare this fork's history. Send the message again.`, instanceId: this.options.instanceId })
      }
      if (saved?.pendingFork && (handedOver || input.handoffUnplanned === true)) {
        // The prompt carries the parent's history: the branch (made before turns elsewhere, or before
        // a re-fork that did not happen) is not resumed beside it.
        this.save(input.threadId, undefined)
        saved = undefined
      }
      // A pending fork resumes its branch whatever the thread's history holds: every turn of the fork
      // thread since the branch was made ran here and failed or stopped (one that completed replaced
      // the mapping; one elsewhere comes back with the history handed over), and its message is resent.
      const matches = !handedOver && holdsHead(saved, headNow)
      let resume = saved && (saved.pendingFork || matches) ? saved.sessionId : undefined
      // A cold resume needs the session's file, in this workspace (a fork's first turn runs in its own).
      const warm = this.threads.get(input.threadId)
      const warmOnIt = warm?.alive && warm.cwd === cwd && warm.sessionId === resume
      let missingFile = false
      if (resume && !warmOnIt && !prepareSession(this.sessionsDir, resume, cwd)) {
        resume = undefined
        missingFile = true
      }
      if (saved && !resume) {
        const reason = missingFile ? 'provider_session_missing' : handedOver ? 'provider_switched' : 'head_mismatch'
        recordSessionReplaced({ provider: 'pi', threadId: input.threadId, reason, previousSessionId: saved.sessionId })
      }
      if (saved?.pendingFork && !resume) {
        // A fork's first turn has no history of its own: running it on a new session would lose the
        // parent's. The branch is dropped, so the retry forks again or hands the history over.
        this.save(input.threadId, undefined)
        throw harnessAppError({ code: 'binding_stale', message: `${this.options.label} could not open this fork's session. Send the message again.`, instanceId: this.options.instanceId })
      }
      let started: { thread: PiThreadProcess; resumed: boolean }
      try {
        if (input.signal.aborted || starting.cancelled) throw new Error('aborted')
        started = await this.processFor(input, cwd, resume, starting)
      } catch (error) {
        if (input.signal.aborted || starting.cancelled) return this.abortedResult(input, ref, startedAt)
        throw error
      }
      if (history && !resume) this.historyNotice(input.threadId)
      return await this.runTurn(started.thread, started.resumed, key, starting, ref, input, sink, ctl, host, history)
    } finally {
      input.signal.removeEventListener('abort', onEarlyAbort)
      this.turns.delete(key)
    }
  }

  /**
   * An agent definition's or a bot's turn: a new Pi process with an in-memory session
   * (`--no-session`) under a key of its own, so it never resumes, saves or warms a session and never
   * touches the thread's own process. Its prior conversation goes in the prompt, and the process is
   * gone when the turn ends. A definition's system prompt replaces Pi's (`before_agent_start`) and
   * its tools are exactly its grants. A bot's process (Bot Phase 1 §5.9) runs in the locked
   * environment (`lockedEnv`, with the bot marker) and is reported to its supervision as it starts.
   */
  private async ephemeralTurn(
    key: string, ref: ProviderRef, starting: StartingTurn, startedAt: number,
    input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost
  ): Promise<TurnResult> {
    // A bot's turn works in its files folder, as on Claude Code and Codex: its commands start there,
    // and the gate resolves every relative path against it (`gate`).
    const files = host.bot && !host.definition ? host.bot.workspace?.files : undefined
    const cwd = files ?? input.cwd ?? this.standaloneWorkspace(input.threadId)
    mkdirSync(cwd, { recursive: true })
    let bot: PiBotProcess | undefined
    if (host.bot && !host.definition) {
      if (!this.options.onBotProcess)
        throw harnessAppError({ code: 'policy_unenforceable', message: `${this.options.label} has no bot supervision here, so a bot does not run on it.`, missing: ['containment'], instanceId: this.options.instanceId })
      const scratch = host.bot.workspace?.scratch ?? cwd
      mkdirSync(join(scratch, 'tmp'), { recursive: true, mode: 0o700 })
      const credential = (await this.options.credentialKind?.()) ?? 'unknown'
      bot = { threadId: input.threadId, locked: { credential, scratch, marker: { [PI_BOT_MARKER]: host.bot.activationId } } }
    }
    let started: { thread: PiThreadProcess; resumed: boolean }
    try {
      if (input.signal.aborted || starting.cancelled) throw new Error('aborted')
      started = await this.processFor(input, cwd, undefined, starting, bot ? { key: `bot:${key}`, bot } : { key: `definition:${key}` })
    } catch (error) {
      if (input.signal.aborted || starting.cancelled) return this.abortedResult(input, ref, startedAt)
      throw error
    }
    try {
      return await this.runTurn(started.thread, false, key, starting, ref, input, sink, ctl, host, input.priorHistory ?? '')
    } finally {
      await within(this.kill(started.thread), CLEANUP_DEADLINE_MS)
    }
  }

  private abortedResult(input: TurnInput, ref: ProviderRef, startedAt: number): TurnResult {
    const contextKey = `${input.llmProvider}:${input.model}`
    return {
      text: '', aborted: true, modelName: input.model, totalResponseTimeMs: Date.now() - startedAt,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextSignature: contextKey, contextModelKey: contextKey, providerRef: ref
    }
  }

  private async runTurn(
    thread: PiThreadProcess, resumed: boolean, key: string, starting: StartingTurn, baseRef: ProviderRef,
    input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost, history: string
  ): Promise<TurnResult> {
    const ref: ProviderRef = { ...baseRef, ...(thread.sessionId ? { sessionId: thread.sessionId } : {}) }
    if (thread.sessionId) sink.providerRef(ref)
    let builtins = !input.cwd ? [] : input.child?.readOnly ? PI_READ_ONLY_BUILTINS : PI_ALL_BUILTINS
    let tools = host.bridge?.mcp ? this.options.mousseTools?.(input.threadId, input.runId) ?? [] : []
    // The user's own MCP servers reach Pi's agent through Mousse's MCP server, like the app tools.
    if (host.bridge?.mcp && host.bridge.userMcp === 'proxy' && this.options.userMcpTools) {
      const appTools = new Set(tools.map((tool) => tool.name))
      tools = [...tools, ...(await this.options.userMcpTools(input.threadId, input.runId)).filter((tool) => !appTools.has(tool.name))]
    }
    // An agent definition's turn offers exactly its granted built-ins (the policy's allowlist, else its effective
    // grants). Its Mousse and MCP tools come already held to its grants (`ToolRegistry.listForTurn`).
    if (host.definition) {
      const { grants } = host.definition
      const allowed = new Set(host.bridge?.toolPolicy?.allow ?? grants.builtinTools.map((grant) => canonicalizeBuiltinToolName(grant.id)))
      builtins = builtins.filter((name) => allowed.has(name))
    }
    // A bot's turn offers only its granted built-ins: an ungranted one does not exist for the model,
    // as on the locked Claude turn (`permission_ask` is how it asks). `bash` comes with "run commands",
    // granted as a whole; it runs in the locked environment, from the bot's files folder.
    if (host.bot) {
      const granted = new Set([...host.bot.tools].flatMap((tool) => PI_NATIVE_TOOLS[tool] ?? []))
      builtins = builtins.filter((name) => granted.has(name))
      // A network Pi's own `bash` can't give: Mousse's runner runs the commands (`command_run`).
      const commands = host.bot.sandbox?.policy
      if (commands?.kind === 'held' && commands.runner) builtins = builtins.filter((name) => name !== 'bash')
    }
    const turn = new PiTurn(key, host.bridge?.turnToken ?? key, input, sink, ctl, host, tools, builtins)
    turn.chatOnly = this.chatOnly(input.model)
    // A bot whose `bash` is held: its commands join its own sandbox network, started now (none: each its own).
    if (host.bot?.sandbox?.policy.kind === 'held' && builtins.includes('bash')) {
      try {
        turn.localNetwork = await host.bot.sandbox.localNetwork?.(host.bot.sandbox.policy)
      } catch {
        // No shared network: each command keeps its own.
      }
    }
    thread.turn = turn
    starting.turn = turn
    const onAbort = () => void this.stopTurn(thread, turn)
    input.signal.addEventListener('abort', onAbort, { once: true })
    const before = thread.ephemeral ? undefined : this.saved()[input.threadId]
    let failure: unknown
    try {
      if (input.signal.aborted) throw new Error('aborted')
      if (before && before.sessionId === thread.sessionId) this.save(input.threadId, withTurn(before, false))
      const handoff = !resumed && history ? `Previous conversation (context only; do not repeat earlier actions):\n${history}\n\nCurrent request:\n` : ''
      // A definition's message is its own: no chat preamble (applets, the Mousse tools usable now). A catalogue turn's
      // line of tools names the person's MCP servers from the listing Pi registered, which the orchestrator never sees.
      // A `Chat only` model is sent no tool, so its line names no server either.
      const texts = bridgeTexts(turn)
      const turnPreamble = texts.turnPreamble && !host.definition ? withMcpServers(texts.turnPreamble, catalogueTurn(turn) && !turn.chatOnly ? tools : []) : ''
      const preamble = turnPreamble ? `${turnPreamble}\n\n` : ''
      let message = `${handoff}${preamble}${input.prompt || '(image attachment)'}`
      // A leading `/` would run a Pi extension command instead of reaching the model.
      if (message.startsWith('/')) message = ` ${message}`
      const images = piImages(input.images)
      // Pi answers a prompt after its preflight (auth, compaction, extensions): bounded, and Stop cancels the wait.
      await this.send(thread, { type: 'prompt', message, ...(images.length ? { images } : {}) }, this.options.promptDeadlineMs ?? PI_PROMPT_DEADLINE_MS, input.signal)
      turn.promptAccepted = true
      // Queued messages from here on: a person's cuts in while Pi writes, an agent's goes into Pi's own queue.
      turn.unregister = ctl.delivery.register({ offer: (batch, trigger) => this.offerSteer(thread, turn, batch, trigger) })
      await turn.done
    } catch (error) {
      failure = error
    } finally {
      input.signal.removeEventListener('abort', onAbort)
      turn.unregister?.()
    }
    const stopped = input.signal.aborted || turn.phase === 'stopping'
    if (stopped && failure !== undefined && !thread.dead) await turn.done.catch(() => {})
    // A process that died keeps the episode (and the writer) until its tree is gone.
    if (thread.dead || thread.exit) await within(thread.closed, CLEANUP_DEADLINE_MS)
    turn.episode.close()
    if (thread.turn === turn) thread.turn = undefined
    // A turn that failed leaves the thread's session saved as it was before, and so does a stopped one whose process went
    // with a steer it may have read: the steer came back and runs again.
    if (!thread.ephemeral && (stopped ? !thread.alive && turn.steerInDoubt : failure !== undefined) && this.saved()[input.threadId]) this.save(input.threadId, before)
    // Every ended turn, failed or not, leaves its process for the warm period only (a definition's
    // or a bot's process goes when its turn ends: `ephemeralTurn`).
    if (thread.alive && !thread.ephemeral) this.armWarm(thread)
    if (failure !== undefined && !stopped) {
      this.trimIdle()
      if (thread.fatal) throw protocolError(this.options.instanceId, `${this.options.label} could not register its providers, so the turn was stopped before any request.`)
      throw failure
    }
    // Context for the gauge, from Pi's own measurement.
    let context: { input: number; cacheRead: number; cacheWrite: number; contextWindow?: number; modelName?: string } | undefined
    if (thread.alive && !stopped) {
      try {
        const stats = await this.send<{ contextUsage?: { tokens: number | null; contextWindow: number } }>(thread, { type: 'get_session_stats' })
        if (stats.contextUsage?.tokens != null)
          context = { input: stats.contextUsage.tokens, cacheRead: 0, cacheWrite: 0, contextWindow: stats.contextUsage.contextWindow, modelName: thread.model }
      } catch {
        // The gauge waits for the next turn.
      }
    }
    this.trimIdle()
    const totalResponseTimeMs = Math.max(0, Date.now() - turn.startedAt)
    const totalTokensUsed = turn.hasUsage
      ? turn.usage.input + turn.usage.output + turn.usage.cacheRead + turn.usage.cacheWrite
      : undefined
    const elapsedMs = performance.now() - turn.startedTick
    const tokensPerSecond =
      turn.hasUsage && elapsedMs > 0
        ? Math.round((turn.usage.output / elapsedMs) * 1000 * 10) / 10
        : undefined
    sink.providerMetrics({
      totalResponseTimeMs,
      ...(totalTokensUsed !== undefined ? { totalTokensUsed } : {}),
      ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
      ...(context ? { context } : {}),
      ...(turn.promptCache.at ? { promptCache: { ...turn.promptCache } } : {})
    })
    // Every step's text, as the legacy loop's reply joins them (a steered turn answers more than once).
    // A stopped turn keeps its partial reply; a finished one is every step's text, joined.
    const text = stopped ? turn.replyText() : turn.texts.join('\n\n')
    // A stopped or failed reply stays open: the orchestrator closes it as incomplete.
    if (!stopped) turn.reply.complete(text)
    // A definition's in-memory session is never mapped to the thread.
    if (!thread.ephemeral && thread.sessionId && (!stopped || thread.alive)) {
      const leaves = stopped ? this.leavesOf(input.threadId, thread.sessionId) : await this.turnLeaf(thread, input.threadId, key)
      this.save(input.threadId, { sessionId: thread.sessionId, midTurn: true, ...leaves })
    }
    const contextKey = `${input.llmProvider}:${input.model}`
    return {
      text,
      aborted: stopped,
      modelName: input.model,
      totalResponseTimeMs,
      ...(totalTokensUsed !== undefined ? { totalTokensUsed } : {}),
      ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
      usage: turn.usage,
      contextSignature: contextKey,
      contextModelKey: contextKey,
      providerRef: ref
    }
  }

  /**
   * Stop: fence steers, clear Pi's queue (returning what it held once), revoke the episode, abort.
   * Past the deadline the tree is killed, and the turn ends only once it is gone.
   */
  private stopTurn(thread: PiThreadProcess, turn: PiTurn): Promise<'interrupted' | 'not_active'> {
    // One graceful Stop per turn: a later caller (thread Stop, deletion) waits for it instead of
    // cutting it off with a kill before `clear_queue` and `abort` reached Pi.
    turn.stopping ??= this.stopTurnOnce(thread, turn)
    return turn.stopping
  }

  private async stopTurnOnce(thread: PiThreadProcess, turn: PiTurn): Promise<'interrupted' | 'not_active'> {
    turn.phase = 'stopping'
    const cut = turn.cut
    // A Stop during a cut wins: the cut's next step sees the new generation and starts nothing, its waits end now, and
    // what it held comes back first in the queue (below).
    turn.opGen += 1
    turn.halt.abort()
    turn.cut?.barrier?.()
    // Pi's abort waits for the gate: a call waiting there (an approval, the writer) is refused now, so neither a cut's
    // abort nor Stop's own waits for a person who may never answer.
    this.releaseGate(turn)
    turn.wake()
    turn.episode.revoke()
    if (!thread.alive) {
      await within(thread.closed, INTERRUPT_DEADLINE_MS)
      turn.settled()
      return 'interrupted'
    }
    if (!turn.promptAccepted) {
      // Pi runs an accepted-later prompt detached from `abort` (its preflight: compaction,
      // `before_agent_start`): the process goes, and its session with the half-started prompt.
      if (!thread.ephemeral) this.save(thread.threadId, undefined)
      this.giveBackSteers(turn)
      await within(this.kill(thread), CLEANUP_DEADLINE_MS)
      turn.settled()
      return 'interrupted'
    }
    // A cut's request in flight (a `clear_queue` whose answer moves steers to the cut) is applied before Stop's own.
    await within(turn.lane, this.options.interruptDeadlineMs ?? INTERRUPT_DEADLINE_MS)
    // A native `steer` sent at `turn_end` and not answered yet would be queued after `clear_queue`, and the model
    // would read it as well as its next turn: Stop waits for its answer first, within the command deadline.
    await within(this.steerSendsAnswered(turn), this.options.commandDeadlineMs ?? COMMAND_DEADLINE_MS)
    if (thread.killed || !thread.alive) {
      // Its deadline killed Pi, and Pi's queue went with it: nothing goes to the dying process.
      this.giveBackSteers(turn)
      await within(this.kill(thread), CLEANUP_DEADLINE_MS)
      turn.settled()
      return 'interrupted'
    }
    try {
      const cleared = await this.send<{ steering: string[]; followUp: string[] }>(thread, { type: 'clear_queue' })
      this.returnCleared(turn, cleared)
      // `abort` also cancels a pending retry backoff.
      await this.send(thread, { type: 'abort' }, INTERRUPT_DEADLINE_MS)
    } catch {
      // The command deadline killed the tree: the writer is released only once it is gone, and the
      // steers Pi still held come back once. A continuation Pi may have recorded goes with the session.
      if (cut?.continuation && !thread.ephemeral) this.save(thread.threadId, undefined)
      this.giveBackSteers(turn)
      await within(this.kill(thread), CLEANUP_DEADLINE_MS)
    }
    // A cut's continuation prompt: Pi records its user message once it accepts it, even when the abort comes before
    // any request (spike S3 item 7), and the next turn resumes that session. So it is taken once Pi answers it; if Pi
    // never answers, the process goes with its session (as for a first prompt Pi never accepted), and it comes back.
    if (cut?.continuation) {
      let outcome: 'started' | 'refused' | undefined
      await within(cut.continuation.then((value) => { outcome = value }), thread.alive && !thread.killed ? this.options.interruptDeadlineMs ?? INTERRUPT_DEADLINE_MS : 0)
      if (outcome === 'started') {
        for (const steer of cut.carried ?? []) if (turn.steers.includes(steer)) this.steerRead(turn, steer)
      } else if (outcome === undefined) {
        if (!thread.ephemeral) this.save(thread.threadId, undefined)
        await within(this.kill(thread), CLEANUP_DEADLINE_MS)
      }
    }
    // What a cut still holds never reached Pi: it comes back once, before the turn ends (Pi settles before it answers
    // the abort, and a hand-back after the turn's end would land nowhere).
    this.giveBackSteers(turn, 'cutHeld')
    turn.settled()
    return 'interrupted'
  }

  /** Hands back, once, every steer the turn owns that Pi did not take (only those in `state`, when given). */
  private giveBackSteers(turn: PiTurn, state?: PiSteer['state']): void {
    const back = turn.steers.filter((steer) => !state || steer.state === state)
    for (const steer of back) turn.steers.splice(turn.steers.indexOf(steer), 1)
    for (const steer of back) this.giveBack(turn, steer)
    if (back.length && !state) turn.steerInDoubt = true
  }

  async interrupt(ref: ProviderRef): Promise<'interrupted' | 'not_active'> {
    const { entry, thread } = this.target(ref)
    if (entry && !entry.turn) {
      // Still starting: the start is cancelled and its process killed.
      entry.cancelled = true
      if (entry.thread) await within(this.kill(entry.thread), INTERRUPT_DEADLINE_MS)
      return 'interrupted'
    }
    const turn = entry?.turn ?? thread?.turn
    const owner = entry?.thread ?? thread
    if (!turn || !owner || owner.turn !== turn) return 'not_active'
    return this.stopTurn(owner, turn)
  }

  /**
   * Stop for a thread (also on its deletion): its live turn, then its whole tree, warm or not,
   * background work included. Settles once the tree is gone.
   */
  async stopThread(threadId: string): Promise<'stopped' | 'not_active'> {
    const starting = [...this.turns.values()].filter((entry) => entry.threadId === threadId && !entry.turn)
    for (const entry of starting) entry.cancelled = true
    // A definition's or a bot's turn runs on a process of its own, under its own key.
    const ephemeral = [...this.turns.values()].filter((entry) => entry.threadId === threadId && entry.turn && entry.thread?.ephemeral)
    for (const entry of ephemeral) {
      await this.stopTurn(entry.thread!, entry.turn!)
      await within(this.kill(entry.thread!), INTERRUPT_DEADLINE_MS)
    }
    const thread = this.threads.get(threadId) ?? starting.find((entry) => entry.thread)?.thread
    if (!thread) return starting.length || ephemeral.length ? 'stopped' : 'not_active'
    if (thread.turn) await this.stopTurn(thread, thread.turn)
    await within(this.kill(thread), INTERRUPT_DEADLINE_MS)
    // A start still in progress spawns nothing more; one that already spawned is killed with its tree.
    if (thread.starting) {
      await within(thread.starting, INTERRUPT_DEADLINE_MS)
      await within(this.kill(thread), INTERRUPT_DEADLINE_MS)
    }
    return 'stopped'
  }

  /** `ProviderAdapter.threadQuiet`: no turn of the thread, and no process of it that runs or whose tree is still closing. */
  threadQuiet(threadId: string): boolean {
    return ![...this.turns.values()].some((entry) => entry.threadId === threadId) &&
      ![...this.threads.values(), ...this.closing].some((thread) => (thread.owner ?? thread.threadId) === threadId)
  }

  /**
   * Native fork (SPEC §16.2): a new Pi session holding the source session up to the end of the turn
   * `ref` names (its key, `nativeTurnId`, not the ordinal: Mousse's run ordinals do not count Pi's
   * prompts). `clone` when that turn is the session's latest, else `fork` before the prompt that
   * followed it. A process of its own on the source session does it, so the source thread's process
   * is untouched, under the command deadline. `target` is the thread the fork belongs to: its first
   * turn resumes the new session. Null (a portable handoff) without a target to bind the session
   * to, when the turn's branch point is unknown (a turn before 2c, a stopped one) or Pi declines.
   */
  async forkSession(ref: ProviderRef, _atTurnOrdinal: number, target?: { threadId: string }): Promise<ProviderRef | null> {
    await this.afterRetirement()
    if (!target || !ref.sessionId || !ref.nativeTurnId || !ref.model || this.stopped) return null
    const leaf = Object.values(this.saved()).find((entry) => entry.sessionId === ref.sessionId)?.turnLeaves?.[ref.nativeTurnId]
    const file = leaf ? sessionFileOf(this.sessionsDir, ref.sessionId) : undefined
    const cwd = file ? sessionHeaderOf(file)?.header.cwd : undefined
    if (!leaf || typeof cwd !== 'string') return null
    const { modelId, thinking } = this.thinkingFor(ref.model)
    const thread = new PiThreadProcess(`fork:${randomUUID()}`, cwd, modelId, thinking)
    thread.keyFingerprint = fingerprint(this.options.apiKey?.() ?? '')
    // Tracked like a thread's process, so `stop()` kills it; no turn ever runs on it.
    this.threads.set(thread.threadId, thread)
    try {
      const started = this.start(thread, ref.sessionId)
      thread.starting = started
      this.starts.add(started)
      try {
        await started
      } finally {
        this.starts.delete(started)
        if (thread.starting === started) thread.starting = undefined
      }
      const after = await this.send<{ entries: Array<{ id: string; type: string; message?: { role?: string } }> }>(thread, { type: 'get_entries', since: leaf })
      // Pi 1.x records a system message before a turn whose prompt or tools changed: the next turn
      // starts at its first user message.
      const next = after.entries.find((entry) => entry.type === 'message' && entry.message?.role !== 'system')
      if (!next) {
        if ((await this.send<{ cancelled: boolean }>(thread, { type: 'clone' })).cancelled) return null
      } else {
        const { messages } = await this.send<{ messages: Array<{ entryId: string }> }>(thread, { type: 'get_fork_messages' })
        if (next.message?.role !== 'user' || !messages.some((message) => message.entryId === next.id)) return null
        if ((await this.send<{ cancelled: boolean }>(thread, { type: 'fork', entryId: next.id })).cancelled) return null
      }
      const { sessionId } = await this.send<{ sessionId?: string }>(thread, { type: 'get_state' })
      // Pi writes a branch once it holds a reply; one it did not write cannot be resumed.
      if (!sessionId || sessionId === ref.sessionId || !sessionFileOf(this.sessionsDir, sessionId)) return null
      // The fork's thread has no history of its own before its first turn, which resumes the branch.
      this.save(target.threadId, { sessionId, headEntryId: null, pendingFork: true })
      return { provider: ref.provider, ...(ref.instanceId ? { instanceId: ref.instanceId } : {}), model: ref.model, sessionId }
    } finally {
      await within(this.kill(thread), CLEANUP_DEADLINE_MS)
    }
  }

  // -- Sessions handed over -------------------------------------------------------------------------

  private get sessionsDir(): string {
    return join(this.options.stateDir, 'sessions')
  }

  /** The thread is told its history was handed to a new session (`history_injected`). */
  private historyNotice(threadId: string): void {
    if (this.historyNoticed.has(threadId)) return
    this.historyNoticed.add(threadId)
    try {
      this.options.notice?.(threadId, { code: 'history_injected', message: `${this.options.label} started a new session for this chat, with the chat history handed over.` })
    } catch (error) {
      console.warn('[harness] notice failed', error instanceof Error ? error.message : String(error))
    }
  }

  /** The fork points the thread keeps for `sessionId` (none when it ran another session). */
  private leavesOf(threadId: string, sessionId: string): Pick<SavedThread, 'leafId' | 'turnLeaves'> {
    const saved = this.saved()[threadId]
    if (saved?.sessionId !== sessionId) return {}
    return { ...(saved.leafId ? { leafId: saved.leafId } : {}), ...(saved.turnLeaves ? { turnLeaves: saved.turnLeaves } : {}) }
  }

  /**
   * The session's leaf after a completed turn, kept under the turn's key beside the thread's earlier
   * turns in the same session. Read with `get_entries since` the previous leaf, so only the turn's
   * own entries cross the pipe. Without it the turn cannot be forked natively.
   */
  private async turnLeaf(thread: PiThreadProcess, threadId: string, key: string): Promise<Pick<SavedThread, 'leafId' | 'turnLeaves'>> {
    const kept = this.leavesOf(threadId, thread.sessionId ?? '')
    const read = async (since?: string): Promise<string | undefined> => {
      if (!thread.alive) return undefined
      try {
        const { leafId } = await this.send<{ leafId: string | null }>(thread, { type: 'get_entries', ...(since ? { since } : {}) })
        return leafId ?? undefined
      } catch {
        return undefined
      }
    }
    // A cursor Pi no longer knows is read again from the start.
    const leafId = (await read(kept.leafId)) ?? (kept.leafId ? await read() : undefined)
    if (!leafId) return kept
    return { leafId, turnLeaves: Object.fromEntries(Object.entries({ ...kept.turnLeaves, [key]: leafId }).slice(-FORKABLE_TURNS)) }
  }

  // -- Events -------------------------------------------------------------------------------------

  /** The Pi process exited (its output may stay open while descendants hold it). */
  private died(thread: PiThreadProcess): void {
    if (thread.dead) return
    thread.dead = true
    thread.registration?.close()
    if (thread.warm) clearTimeout(thread.warm)
    if (this.threads.get(thread.threadId) === thread) this.threads.delete(thread.threadId)
    const child = thread.process?.child
    if (thread.tracking) clearInterval(thread.tracking)
    // An unexpected death: whatever Pi started is found and killed (a kill by Mousse took the tree,
    // and the recorded shell groups go too).
    if (child && !thread.killed) {
      try {
        void killTree(child)
      } catch {
        // Best effort: the orphan sweep follows.
      }
    }
    if (child?.pid && !thread.sweep) thread.sweep = this.sweep(thread, child.pid, !thread.killed)
    // Set before tracking: `closed` includes the sweep.
    this.closing.add(thread)
    void thread.closed.finally(() => this.closing.delete(thread))
    for (const listener of [...thread.failures]) listener(`exited with code ${child?.exitCode ?? child?.signalCode ?? 'unknown'}`)
    const turn = thread.turn
    if (!turn) return
    // The crash rule: open tools end interrupted once, waiting delegations reject.
    for (const [callId, tool] of turn.openTools)
      turn.sink.tool({ kind: tool.mousse ? 'mcp_tool_call' : 'build_tool_result', phase: 'complete', callId, title: `Tool ${tool.name}`, summary: 'Interrupted: the agent stopped.', details: [] })
    turn.openTools.clear()
    this.closeWriting(turn)
    turn.episode.revoke()
    // A cut waiting for its settlement ends here: the process that would settle is gone, and its steers come back below.
    turn.opGen += 1
    turn.cut?.barrier?.()
    turn.gateRelease.abort()
    turn.wake()
    this.giveBackSteers(turn)
    if (turn.phase === 'stopping' || turn.input.signal.aborted) turn.settled()
    else if (thread.fatal) turn.failed(protocolError(this.options.instanceId, `${this.options.label} could not register its providers, so the turn was stopped before any request.`))
    else turn.failed(interruptedError(`${this.options.label} stopped unexpectedly during the turn (exit code ${child?.exitCode ?? 'none'}${child?.signalCode ? `, ${child.signalCode}` : ''}).`))
  }

  /**
   * After Pi's death: the shell groups it reported (POSIX), the descendants recorded as a backup,
   * and on Windows the orphans found by their parent id (only after an unexpected death).
   */
  private async sweep(thread: PiThreadProcess, pid: number, unexpected: boolean): Promise<void> {
    try {
      await this.options.sweepHook?.()
      await Promise.all([
        thread.groups.kill(),
        unexpected ? killOrphans(pid, thread.startedAt) : undefined,
        unexpected ? thread.descendants?.killRecorded() : undefined
      ])
    } catch {
      // Best effort.
    }
  }

  /** The process and everything holding its output are gone. */
  private closed(thread: PiThreadProcess, exit: PiRpcExit): void {
    thread.exit = exit
    this.died(thread)
    // Tracking ends with `thread.closed` (the pipes and the orphan sweep), not here.
    thread.turn?.episode.crashed()
  }

  private event(thread: PiThreadProcess, event: PiRpcEvent): void {
    if (event.type === 'extension_ui_request') {
      // Every dialog is cancelled; fire-and-forget requests need no answer.
      if (['select', 'confirm', 'input', 'editor'].includes(String(event.method)))
        thread.process?.client.respond({ type: 'extension_ui_response', id: String(event.id), cancelled: true })
      return
    }
    if (event.type === 'extension_error') {
      // A provider registration that failed at bind left a built-in unguarded: fatal before any prompt.
      if (event.event === 'register_provider') {
        thread.fail(`register_provider: ${String(event.error)}`)
        void this.kill(thread)
      }
      return
    }
    const turn = thread.turn
    if (!turn) return
    this.turnEvent(thread, turn, event)
    // A cut waiting on Pi's state looks again.
    turn.wake()
  }

  private turnEvent(thread: PiThreadProcess, turn: PiTurn, event: PiRpcEvent): void {
    const { sink } = turn
    switch (event.type) {
      case 'turn_start':
        turn.piPhase = 'running'
        // A step's leftovers never outlive it: a missed end event would hold a steer for the rest of the turn.
        turn.stepTools = false
        this.compactionOver(turn)
        // A cut keeps its phase until its continuation is accepted; a retry's next attempt runs again.
        if (turn.phase !== 'stopping' && turn.phase !== 'cutting') turn.phase = 'running'
        if (turn.awaitingModel) {
          turn.awaitingModel = false
          sink.status?.('waiting')
        }
        return
      case 'turn_end': {
        turn.stepTools = false
        // The batch is over: a call Pi never started (an abort stops the rest of a batch) will not run.
        this.closeUnstarted(turn)
        // Pi now takes a steer from its queue for the next step and shows it once that step is prepared. A failed
        // attempt's end is not a step: Pi retries the request.
        if (turn.pendingError === undefined) turn.stepGap = true
        // Pi's step boundary: what waits goes in natively, as Pi's next step, with no cut. During a cut nothing new is
        // sent to Pi; a failed attempt's end is not a step (Pi retries the request).
        if (turn.phase !== 'running' || turn.pendingError !== undefined) return
        void turn.ctl.delivery.atBoundary()
        return
      }
      case 'message_start': {
        const message = event.message as { role?: string }
        if (message?.role === 'assistant') {
          if (!turn.held && !thread.ephemeral && thread.sessionId) {
            turn.held = true
            this.save(thread.threadId, { sessionId: thread.sessionId, midTurn: true, ...this.leavesOf(thread.threadId, thread.sessionId) })
          }
          turn.text = new Map()
          turn.thinking = ''
          turn.replyOpen = true
          turn.outOfRoom = undefined
          // Pi showed what it took from its queue for this step (it does so before the request).
          turn.stepGap = false
          // A reply that starts while a person's steer is still unread: Pi will not read it before this reply ends.
          for (const steer of turn.steers) if (steer.state === 'sending' || steer.state === 'queued') steer.replyStarted = true
          this.releaseCheck(thread, turn)
        } else if (message?.role === 'user' && turn.steers.length) {
          // Pi reads its queue in order, one user message per steer. Exact text, oldest first. A steer a cut holds is
          // matched only while Pi may still show it (`cleared`); the continuation prompt is matched by its own response,
          // not by its text.
          const text = textOf(message).trim()
          const steer = turn.steers.find((entry) => (entry.state === 'sending' || entry.state === 'queued' || (entry.state === 'cutHeld' && entry.cleared === true)) && entry.text.trim() === text)
          if (steer) {
            // Pi has finished the preceding step. Keep its final text above the message it just read.
            turn.reply.update(turn.replyText())
            turn.reply.break()
            this.steerRead(turn, steer)
          }
        }
        return
      }
      case 'message_update':
        return this.streamUpdate(turn, event.assistantMessageEvent as PiStreamUpdate | undefined)
      case 'message_end': {
        const message = event.message as { role?: string; content?: unknown; usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number; cost?: { total?: number } }; stopReason?: string; errorMessage?: string }
        if (message?.role !== 'assistant') return
        turn.replyOpen = false
        // The calls it ends with run next; one it was still writing (it failed, or was aborted) never will.
        const calls = message.stopReason === 'error' || message.stopReason === 'aborted' ? [] : toolCallsOf(message)
        this.closeWriting(turn, new Set(calls.map((call) => call.id)))
        // Every attempt's usage, failed ones included: they can be billable.
        const usage = message.usage ?? {}
        const reported = { input: usage.input ?? 0, output: usage.output ?? 0, cacheRead: usage.cacheRead ?? 0, cacheWrite: usage.cacheWrite ?? 0 }
        // Pi's own price of the request, from the catalogue Mousse registered.
        const cost = usage.cost?.total
        if (reported.input || reported.output || reported.cacheRead || reported.cacheWrite) {
          turn.hasUsage = true
          sink.usage({ ...reported, ...(typeof cost === 'number' && Number.isFinite(cost) && cost > 0 ? { costUsd: cost } : {}) })
          turn.usage = { input: turn.usage.input + reported.input, output: turn.usage.output + reported.output, cacheRead: turn.usage.cacheRead + reported.cacheRead, cacheWrite: turn.usage.cacheWrite + reported.cacheWrite }
          // A lifetime only where pi reports the one-hour share (its Anthropic transport): the rest of a write
          // is then the default five minutes. Other providers say nothing of a lifetime.
          const oneHour = usage.cacheWrite1h
          const ttlMs = typeof oneHour === 'number' ? writtenCacheTtl({ oneHour, fiveMinute: reported.cacheWrite - oneHour }) : undefined
          turn.promptCache = { at: Date.now(), ttlMs: longerTtl(turn.promptCache.ttlMs, ttlMs) }
        }
        if (message.stopReason === 'error') {
          turn.pendingError = message.errorMessage || 'The provider request failed'
          return
        }
        if (message.stopReason === 'aborted') {
          // A steer's cut: what was shown stays as written, above the Steer block, and the continuation opens a new
          // segment (§3.2 step 3). Only the words shown: what Pi received but never streamed stays out. A Stop keeps
          // the partial reply as it is.
          if (turn.phase === 'cutting') {
            const shown = [...turn.text.entries()].sort(([a], [b]) => a - b).map(([, text]) => text).join('')
            if (shown.trim()) turn.texts.push(shown)
            turn.text = new Map()
            turn.reply.break()
          }
          return
        }
        turn.pendingError = undefined
        if (message.stopReason === 'length' && this.options.localModel) turn.outOfRoom = turn.texts.length
        const text = textOf(message)
        if (text.trim()) turn.texts.push(text)
        // Counted once: the message's blocks are in `texts` now.
        turn.text = new Map()
        // The calls this message ends with are announced: Pi runs them next, and a person's steer waits for them.
        if (calls.length) turn.stepTools = true
        for (const call of calls) this.toolStarted(thread, turn, call.id, call.name, call.arguments, true)
        return
      }
      case 'tool_execution_start': {
        void thread.descendants?.snapshot()
        void thread.groups.refresh().catch(() => {})
        this.toolStarted(thread, turn, String(event.toolCallId), String(event.toolName), event.args, false)
        return
      }
      case 'tool_execution_update':
        void thread.descendants?.snapshot()
        void thread.groups.refresh().catch(() => {})
        turn.ctl.heartbeat()
        return
      case 'tool_execution_end': {
        const callId = String(event.toolCallId)
        const name = String(event.toolName)
        const open = turn.openTools.get(callId)
        turn.openTools.delete(callId)
        turn.announced.delete(callId)
        turn.episode.ended(callId)
        const failed = event.isError === true
        const fileCall = turn.fileCalls.get(callId)
        turn.fileCalls.delete(callId)
        const details = (event.result as { details?: { truncation?: { truncated?: boolean; firstLineExceedsLimit?: boolean; outputLines?: number } } } | undefined)?.details
        fileCall?.completed(!failed, details?.truncation)
        const row = turn.ledgerRows.get(callId)
        if (row) {
          turn.ledgerRows.delete(callId)
          if (failed) turn.host.tools.toolLedger?.failed(row)
          else turn.host.tools.toolLedger?.commit(row)
        }
        // A computer use call's row keeps only its allowlisted outcome (`CuaRowGuard`), known by the call's id.
        sink.tool(toolRowsOf(turn).apply({
          kind: open?.mousse ? 'mcp_tool_call' : 'build_tool_result',
          phase: 'complete',
          callId,
          title: `Tool ${(hidesCatalogue(turn) ? open?.useToolTarget : undefined) ?? name}`,
          summary: failed ? 'The tool returned an error.' : 'The tool returned successfully.',
          details: [`Tool: ${(hidesCatalogue(turn) ? open?.useToolTarget : undefined) ?? name}`],
          response: textOf(event.result).slice(0, 4000)
        }, { toolName: name, ...(open?.useToolTarget ? { useToolTarget: open.useToolTarget } : {}), ...(failed ? { status: 'failed' } : {}) }))
        if (!failed && (name === 'edit' || name === 'write')) {
          const args = (event.args ?? {}) as { content?: string; newText?: string; edits?: Array<{ newText?: string }> }
          const lines = name === 'write' ? linesOf(args.content) : linesOf(args.newText) + (args.edits ?? []).reduce((sum, edit) => sum + linesOf(edit.newText), 0)
          if (lines) sink.lineEdits(lines)
        }
        return
      }
      case 'auto_retry_start':
        // The failed attempt's partial text is not part of the reply.
        turn.text = new Map()
        // Pi dropped the failed attempt from its context; its partial output is superseded.
        turn.pendingError = undefined
        turn.maxRetries = Number(event.maxAttempts) || turn.maxRetries
        turn.piPhase = 'retrying'
        if (turn.phase === 'running' || turn.phase === 'ending') turn.phase = 'retrying'
        sink.retry(Number(event.attempt) || 1, {
          ...(turn.maxRetries ? { maxAttempts: turn.maxRetries } : {}),
          ...(Number.isFinite(Number(event.delayMs)) && event.delayMs !== undefined ? { delayMs: Number(event.delayMs) } : {})
        })
        return
      case 'auto_retry_end': {
        if (event.success === true || turn.phase === 'stopping' || event.finalError === 'Retry cancelled') return
        // Exhausted only when the last attempt was the last allowed one; a later attempt that failed
        // for another reason (a refusal, an auth error) keeps its own classification.
        if (!turn.maxRetries || (Number(event.attempt) || 0) < turn.maxRetries) return
        if (!isRetryableAssistantError({ stopReason: 'error', errorMessage: String(event.finalError ?? '') } as Parameters<typeof isRetryableAssistantError>[0])) return
        const cause = new Error(String(event.finalError ?? 'The provider request failed'))
        const normalized = normalizeProviderError(cause, this.options.provider)
        turn.retryExhaustedError = new AppError({
          code: normalized.code,
          message: normalized.message,
          errorInfo: normalized.errorInfo,
          details: {
            ...((normalized.details as Record<string, unknown> | undefined) ?? {}),
            retriesExhausted: true,
            retries: { attempt: Number(event.attempt) || turn.maxRetries, max: turn.maxRetries }
          }
        }, cause)
        return
      }
      case 'compaction_start':
        turn.compacting = true
        // Pi compacts while it prepares its next request: nothing goes in until it ends ("Waiting for compaction").
        sink.compaction('start')
        return
      case 'compaction_end': {
        turn.compacting = false
        // Pi drops the reply that ran out of room and answers again: what it said is no part of the reply.
        if (event.willRetry === true && turn.outOfRoom !== undefined) {
          turn.texts.length = turn.outOfRoom
          turn.reply.rewind(turn.replyText())
        }
        // A summary request Mousse refused (or could not be asked about) fails the compaction only.
        const failure = typeof event.errorMessage === 'string' ? event.errorMessage : ''
        const refusal = [BUDGET_EXHAUSTED, REQUEST_REFUSED, GATE_UNAVAILABLE, SPEND_CAP_MISMATCH].find((text) => failure.includes(text))
        if (refusal) turn.refusal ??= refusal
        sink.compaction(event.result ? 'complete' : 'unchanged')
        return
      }
      case 'agent_end':
        turn.piPhase = 'ending'
        // Pi took nothing from its queue for another step: it would have run it.
        turn.stepGap = false
        if (turn.phase === 'running') turn.phase = 'ending'
        return
      case 'agent_settled':
        turn.stepGap = false
        turn.stepTools = false
        this.compactionOver(turn)
        // A turn being stopped is settled by its Stop, once it has handed back what the turn holds: Pi settles before
        // it answers Stop's `abort`.
        if (turn.phase === 'stopping') return turn.stopping ? undefined : turn.settled()
        if (turn.phase === 'cutting' && turn.cut) {
          const cut = turn.cut
          // The settlement barrier: the first `agent_settled` after the abort was written. Several `agent_end`s (a
          // retry's) may come before it; only this one says the aborted prompt is over.
          if (cut.barrier) {
            const release = cut.barrier
            cut.barrier = undefined
            return release()
          }
          // The continuation settled before its `prompt` was answered: the turn settles once it is.
          if (cut.stage === 'continuing') {
            cut.deferredSettle = true
            return
          }
          // Pi finished the prompt on its own while the cut cleared its queue: there is nothing left to abort.
          cut.settled = true
          return
        }
        return this.settle(thread, turn)
      default:
        return
    }
  }

  /**
   * The prompt settled (not stopped, not cut). A steer sent at the last `turn_end` that Pi never read would stay in
   * Pi's queue and reach the model at the next prompt, while Mousse also runs it as a turn of its own: Pi's queue is
   * emptied first (#368). The turn ends whatever the hand-back does: a steer not handed back keeps its row
   * `steering`, and the step before the next claim (`returnOrphanedSteers`) runs it once.
   */
  private settle(thread: PiThreadProcess, turn: PiTurn): void {
    // Pi is idle: no cut starts, and one on the lane acts no more (an abort now would reach an idle Pi and never settle).
    if (turn.phase !== 'stopping') turn.phase = 'ending'
    turn.piPhase = 'ending'
    turn.opGen += 1
    turn.wake()
    if (turn.steers.length || turn.steerSends.size) {
      void this.returnUnreadAtEnd(thread, turn)
        .catch((error: unknown) => this.handBackFailed(thread, error))
        // A Stop that came meanwhile settles the turn itself, once it has handed back what the turn holds.
        .finally(() => { if (!turn.stopping) this.endTurn(turn) })
      return
    }
    return this.endTurn(turn)
  }

  /**
   * The step's `turn_end`: Pi has run its batch. A call it announced and never started (an abort stops the rest of a
   * batch, `pi-agent-core` `executeToolCalls`) gets no start or end event of its own: its row closes here, so it holds
   * no steer for the rest of the turn.
   */
  private closeUnstarted(turn: PiTurn): void {
    for (const callId of turn.announced) {
      const tool = turn.openTools.get(callId)
      turn.openTools.delete(callId)
      if (tool) turn.sink.tool({ kind: tool.mousse ? 'mcp_tool_call' : 'build_tool_result', phase: 'complete', callId, title: `Tool ${tool.name}`, summary: 'Not run: the agent stopped before this call started.', details: [`Tool: ${tool.name}`] })
    }
    turn.announced.clear()
  }

  /**
   * The model starts writing a call (`toolcall_start`). Its arguments can take minutes (an applet's whole page), so its
   * row opens now. The reply above stays open: a retried request writes it again.
   */
  private toolWriting(turn: PiTurn, index: number, callId: string | undefined, name: string | undefined): void {
    // Some providers send the id or the name later: the row then opens when the call is announced.
    if (!callId || !name || turn.writing.has(callId) || turn.openTools.has(callId)) return
    const mousse = !Object.hasOwn(BUILTIN_CLASSES, name)
    const call: WritingCall = { name, index, chars: 0, countAt: Date.now() + WRITTEN_COUNT_AFTER_MS, ...(mousse && mousseToolOfName(name) === USE_TOOL ? { args: '' } : {}) }
    turn.writing.set(callId, call)
    this.showWriting(turn, callId, call)
  }

  /**
   * More of a call's arguments (`toolcall_delta`): a long one says how much is written, and a `use_tool` row which tool
   * it runs once they name it.
   */
  private argumentsWriting(turn: PiTurn, index: number, delta: string): void {
    for (const [callId, call] of turn.writing) {
      if (call.index !== index) continue
      call.chars += delta.length
      this.countWriting(turn, callId, call)
      if (call.args === undefined) return
      call.args += delta
      const target = useToolTargetOf({ tool: /^\s*\{\s*"tool"\s*:\s*"([\w.-]+)"/.exec(call.args)?.[1] })
      if (target) call.useToolTarget = target
      else if (call.args.length < TARGET_CHARS) return
      delete call.args
      if (target) this.showWriting(turn, callId, call)
      return
    }
  }

  private countWriting(turn: PiTurn, callId: string, call: WritingCall): void {
    const now = Date.now()
    if (now < call.countAt) return
    call.countAt = now + WRITTEN_COUNT_EVERY_MS
    const { name, useToolTarget } = call
    turn.sink.tool(toolRowsOf(turn).apply({
      kind: Object.hasOwn(BUILTIN_CLASSES, name) ? 'build_tool_call' : 'mcp_tool_call',
      phase: 'update', writing: true, callId, title: `Tool ${name}`, summary: '', details: [],
      activity: { writtenTokens: Math.ceil(call.chars / CHARS_PER_TOKEN) }
    }, { toolName: name, ...(useToolTarget ? { useToolTarget } : {}) }))
  }

  private showWriting(turn: PiTurn, callId: string, { name, useToolTarget }: WritingCall): void {
    const mousse = !Object.hasOwn(BUILTIN_CLASSES, name)
    const shown = (hidesCatalogue(turn) ? useToolTarget : undefined) ?? name
    turn.sink.tool(toolRowsOf(turn).apply({
      kind: mousse ? 'mcp_tool_call' : 'build_tool_call',
      phase: 'start',
      writing: true,
      callId,
      title: `Tool ${shown}`,
      summary: mousse ? shown : 'Called a local project tool (Pi coding agent).',
      details: [`Tool: ${shown}`]
    }, { toolName: name, ...(useToolTarget ? { useToolTarget } : {}) }))
  }

  /** Ends the rows of calls whose writing stopped, but for those in `kept`. */
  private closeWriting(turn: PiTurn, kept: ReadonlySet<string> = new Set()): void {
    const interruptedBy = turn.phase === 'stopping' || turn.input.signal.aborted ? 'stop' : 'no_result'
    for (const [callId, { name, useToolTarget }] of turn.writing) {
      if (kept.has(callId)) continue
      turn.writing.delete(callId)
      const shown = (hidesCatalogue(turn) ? useToolTarget : undefined) ?? name
      const summary = 'Not run: the agent stopped before this call was written.'
      turn.sink.tool(toolRowsOf(turn).apply({
        kind: Object.hasOwn(BUILTIN_CLASSES, name) ? 'build_tool_result' : 'mcp_tool_call',
        phase: 'complete', writing: true, callId, title: `Tool ${shown}`, summary, details: [`Tool: ${shown}`],
        activity: { status: 'interrupted', interruptedBy, summary }
      }, { toolName: name, ...(useToolTarget ? { useToolTarget } : {}) }))
    }
  }

  /** A compaction whose end never came is over (a new step started, or the prompt settled): a steer waits no more. */
  private compactionOver(turn: PiTurn): void {
    if (!turn.compacting) return
    turn.compacting = false
    turn.sink.compaction('unchanged')
  }

  /**
   * A tool call starts: announced at the end of the assistant message that holds it (`announced`), or run
   * (`tool_execution_start`). It opens once, at the first of the two, so a person's steer waits from there; a row shown
   * while the call was written (`toolWriting`) is filled in then.
   */
  private toolStarted(thread: PiThreadProcess, turn: PiTurn, callId: string, name: string, args: unknown, announced: boolean): void {
    const mousse = !Object.hasOwn(BUILTIN_CLASSES, name)
    if (!announced) {
      turn.progress()
      turn.announced.delete(callId)
    }
    if (turn.openTools.has(callId)) return
    turn.writing.delete(callId)
    if (announced) turn.announced.add(callId)
    // A bot's use_tool keeps the tool it runs, so its end is held as that call too.
    const useToolTarget = mousse && mousseToolOfName(name) === USE_TOOL ? useToolTargetOf(args) : undefined
    turn.openTools.set(callId, { name, mousse, ...(useToolTarget ? { useToolTarget } : {}) })
    // A note that came before this call keeps its own row, above it; the next one starts below.
    turn.reply.break()
    // A catalogue turn's `use_tool` call shows as the tool it runs (rule 1); the guard still reads it as `use_tool`.
    const shown = (hidesCatalogue(turn) ? useToolTarget : undefined) ?? name
    turn.sink.tool(toolRowsOf(turn).apply({
      kind: mousse ? 'mcp_tool_call' : 'build_tool_call',
      phase: 'start',
      callId,
      title: `Tool ${shown}`,
      summary: mousse ? shown : 'Called a local project tool (Pi coding agent).',
      details: [`Tool: ${shown}`],
      response: JSON.stringify(args ?? {}, null, 2)
    }, { toolName: name, args: args ?? {}, ...(useToolTarget ? { useToolTarget } : {}) }))
  }

  // -- Steers (docs/design/steer-and-interruptions.md §3.2) ---------------------------------------

  /** Pi read `steer` from its queue (its user message): taken and accepted by its own token, once. */
  private steerRead(turn: PiTurn, steer: PiSteer): void {
    turn.steers.splice(turn.steers.indexOf(steer), 1)
    turn.ctl.delivery.consumed(steer.token)
  }

  /**
   * A batch offered to the turn (`TurnDelivery.offer`). A person's batch while Pi writes, thinks or waits to retry cuts
   * in (`clear_queue`, `abort`, then a continuation that carries it after what Pi already holds); once the step's tools
   * have their results, Pi's next step reads it natively. An agent's note or a notice goes into Pi's own queue
   * (`steer`), read at Pi's next step. Send now cuts in whatever runs. While a cut runs, a batch joins it.
   * A batch is read only when Pi shows it (its user message), never on a native send's answer alone.
   */
  private offerSteer(thread: PiThreadProcess, turn: PiTurn, batch: DeliveryBatch, trigger: DeliveryTrigger): void {
    const delivery = turn.ctl.delivery
    if (turn.phase === 'stopping' || turn.input.signal.aborted) return delivery.held(batch.token)
    if (!thread.alive || thread.turn !== turn || turn.phase === 'ending') return delivery.rejected(batch.token, { until: 'turn_end' })
    const steer: PiSteer = {
      text: batch.text,
      token: batch.token,
      ...(batch.images.length ? { images: [...batch.images] } : {}),
      person: batch.person,
      canProceed: () => batch.canProceed(),
      ...(trigger === 'interrupt' ? { forced: true } : {})
    } as PiSteer
    // A cut is under way: the batch joins its continuation (cut on its own, it would only abort it).
    if (turn.phase === 'cutting') {
      turn.steers.push({ ...steer, state: 'cutHeld' })
      return delivery.providerOwned(batch.token)
    }
    // A person's batch cuts in while Pi writes, and whenever Pi's own queue holds a note it has not read (the cut takes
    // it back out and carries both, in order, into one continuation); once the step's tools have their results, Pi's
    // next step reads it natively.
    const ownedUnread = turn.steers.some((steer) => steer.state === 'sending' || steer.state === 'queued')
    const stepEnding = turn.stepTools && turn.openTools.size === 0
    // The step's tools have their results and its `turn_end` is a moment away: it goes in natively there.
    if (batch.person && trigger === 'mid_turn' && stepEnding && !ownedUnread) return delivery.rejected(batch.token, { until: 'turn_end' })
    const cuts = trigger === 'interrupt' || (batch.person && (ownedUnread || (trigger === 'mid_turn' && !stepEnding)))
    if (cuts && !turn.compacting) {
      if (!batch.canProceed()) return delivery.rejected(batch.token)
      delivery.providerOwned(batch.token)
      return this.startCut(thread, turn, { ...steer, state: 'cutHeld' })
    }
    // Pi's own queue: read at its next step.
    this.sendNativeSteer(thread, turn, { ...steer, state: 'sending' })
  }

  /** A native `steer` (Pi's next step reads it). Its answer moves it to `queued` and checks the release condition. */
  private sendNativeSteer(thread: PiThreadProcess, turn: PiTurn, steer: PiSteer): void {
    turn.steers.push(steer)
    turn.awaitingModel = true
    // Pi's queue owns it from the send: the next batch may be offered meanwhile (a person's cut then waits for this
    // send's answer before it clears Pi's queue). It is read only when Pi shows it, never on the answer alone.
    turn.ctl.delivery.providerOwned(steer.token)
    // A leading `/` would be expanded by Pi (a skill or prompt template), and the text it shows would match no steer.
    const message = steer.text.startsWith('/') ? ` ${steer.text}` : steer.text
    const sending: Promise<void> = sendWithPreparedImages(turn.host.prepareImages, steer.images ?? [], (prepared) => {
      const images = piImages(prepared)
      return this.send(thread, { type: 'steer', message, ...(images.length ? { images } : {}) })
    }).then(() => {
      // Applied whatever the generation: a steer Pi read meanwhile stays taken, one still `sending` is queued now.
      if (steer.state === 'sending' && turn.steers.includes(steer)) steer.state = 'queued'
      this.releaseCheck(thread, turn)
    }, () => {
      const index = turn.steers.indexOf(steer)
      if (index < 0) return
      turn.steers.splice(index, 1)
      // Pi refused it: it waits for Pi's next step boundary.
      turn.ctl.delivery.rejected(steer.token, { until: 'turn_end' })
    }).finally(() => turn.steerSends.delete(sending))
    turn.steerSends.add(sending)
  }

  /**
   * The release condition (§3.2, "Release at `turn_end`"): while an assistant reply that started after the native
   * send is open, and a person's steer from that send is `sending` or `queued`, Pi will not read it before the reply
   * ends, so the cut runs for it. Checked at the reply's start and when the native send is answered.
   */
  private releaseCheck(thread: PiThreadProcess, turn: PiTurn): void {
    if (turn.phase !== 'running' || !turn.replyOpen || !thread.alive) return
    if (!turn.steers.some((steer) => steer.person && steer.replyStarted && (steer.state === 'sending' || steer.state === 'queued'))) return
    this.startCut(thread, turn)
  }

  /** Starts a cut (§3.2 step 1): from here no native steer is sent, and the lane runs its steps. */
  private startCut(thread: PiThreadProcess, turn: PiTurn, held?: PiSteer): void {
    turn.phase = 'cutting'
    turn.opGen += 1
    const cut: PiCut = { gen: turn.opGen, stage: 'clearing', settled: false, deferredSettle: false }
    turn.cut = cut
    if (held) turn.steers.push(held)
    turn.lane = turn.lane.then(() => this.runCut(thread, turn, cut)).catch((error: unknown) => {
      logWarn('PiRpcEngine', 'a steer cut failed', error, { instanceId: this.options.instanceId, threadId: thread.threadId })
    })
  }

  /** The cut's steps on the lane (§3.2 step 2). Each wait ends at a Stop or a crash, which hand its steers back. */
  private async runCut(thread: PiThreadProcess, turn: PiTurn, cut: PiCut): Promise<void> {
    const current = () => turn.opGen === cut.gen && turn.phase === 'cutting' && thread.turn === turn && thread.alive && !thread.killed
    const held = () => turn.steers.filter((steer) => steer.state === 'cutHeld')
    /** Nothing to abort: Pi settled on its own, or it is past its run (`agent_end`), where only a compaction can run. */
    const over = () => cut.settled || turn.piPhase === 'ending'
    // 2.1 A native steer still unanswered is answered first, so it cannot be queued behind `clear_queue`.
    await this.steerSendsAnswered(turn)
    if (!current()) return
    // Pi read every steer this cut was for meanwhile, or it has nothing left to cut: no abort.
    if (over() || (!held().length && !turn.steers.some((steer) => steer.person && steer.state === 'queued'))) return this.endCutWithoutAbort(thread, turn, cut)
    // 2.2 Pi's queue comes out, in order. An abort does not empty it (spike S3).
    let cleared: { steering: string[]; followUp: string[] } | undefined
    try {
      cleared = await this.send<{ steering: string[]; followUp: string[] }>(thread, { type: 'clear_queue' })
    } catch {
      // Its deadline killed Pi: the crash hands every steer back.
      return
    }
    // Applied whatever the generation: a Stop hands back what the cut now holds.
    this.moveCleared(turn, cleared)
    if (!current()) return
    // Pi may have taken a steer out of its queue at the step's end and show it once the next step is prepared (a
    // compaction can come first), and Pi's abort stops a compaction: the abort waits until Pi's next request starts
    // (or the prompt ends) and no compaction runs. A steer Pi shows meanwhile is taken (`cleared`), not carried twice.
    await this.until(turn, () => !current() || over() || (!turn.stepGap && !turn.compacting))
    if (!current()) return
    if (over() || !held().length) return this.endCutWithoutAbort(thread, turn, cut)
    // 2.3 The check right before the abort: a question or a compaction since the offer (or, for a person's steer, a
    // tool announced meanwhile) keeps the steers back.
    const toolsQuiet = turn.openTools.size === 0 && turn.announced.size === 0
    if (!held().some((steer) => (steer.canProceed?.() ?? true) && (steer.forced || toolsQuiet))) return this.endCutWithoutAbort(thread, turn, cut)
    // 2.4–2.5 `abort`, then the settlement barrier, within one deadline together.
    const deadlineMs = this.options.interruptDeadlineMs ?? INTERRUPT_DEADLINE_MS
    cut.stage = 'aborting'
    // Pi's abort waits for the gate: a writer wait lets go. The hold never cuts while a call waits for the person.
    this.releaseGate(turn)
    const settled = new Promise<void>((resolve) => { cut.barrier = resolve })
    const aborted = this.send(thread, { type: 'abort' }, deadlineMs + COMMAND_DEADLINE_MS).catch(() => undefined)
    const inTime = await new Promise<boolean>((resolve) => {
      const done = (value: boolean) => {
        clearTimeout(timer)
        turn.halt.signal.removeEventListener('abort', halted)
        resolve(value)
      }
      // A Stop does not wait for this abort: it sends its own.
      const halted = () => done(true)
      const timer = setTimeout(() => done(false), deadlineMs)
      timer.unref?.()
      turn.halt.signal.addEventListener('abort', halted, { once: true })
      void Promise.all([aborted, settled]).then(() => done(true))
    })
    if (!current()) return
    if (!inTime) return this.cutTimedOut(thread, turn)
    // After the barrier nothing of the aborted prompt is left: a steer still `queued` was taken out of Pi's queue
    // and never shown, so the continuation carries it; nothing held can be shown by Pi any more.
    for (const steer of turn.steers) {
      if (steer.state === 'queued') steer.state = 'cutHeld'
      steer.cleared = false
    }
    // A Send now that carries nothing new only cut for what Pi held: it has no text of its own to carry.
    for (const steer of held()) if (!steer.text.trim() && !steer.images?.length) this.steerRead(turn, steer)
    const texts = held()
    if (!texts.length) {
      // Pi showed every steer before its prompt ended: the turn ends with what it has, and nothing goes in twice.
      turn.cut = undefined
      return this.settle(thread, turn)
    }
    // 2.6 The continuation, in the same process and session. Its calls pass the gate again.
    cut.stage = 'continuing'
    turn.awaitingModel = true
    turn.gateRelease = new AbortController()
    let message = texts.map((steer) => steer.text.trim()).join('\n')
    if (message.startsWith('/')) message = ` ${message}`
    // The steers' images go with their text.
    // Its answer is kept on the cut: a Stop meanwhile waits for it, since Pi keeps an accepted prompt in its session.
    const answer = sendWithPreparedImages(turn.host.prepareImages, texts.flatMap((steer) => steer.images ?? []), (prepared) => {
      const images = piImages(prepared)
      return this.send(thread, { type: 'prompt', message, ...(images.length ? { images } : {}) }, this.options.promptDeadlineMs ?? PI_PROMPT_DEADLINE_MS)
    }).then(() => 'started' as const, () => 'refused' as const)
    cut.continuation = answer
    cut.carried = texts
    const halted = new Promise<'halted'>((resolve) => {
      if (turn.halt.signal.aborted) resolve('halted')
      else turn.halt.signal.addEventListener('abort', () => resolve('halted'), { once: true })
    })
    const outcome = await Promise.race([answer, halted])
    if (!current()) return
    if (outcome === 'refused') {
      // Refused: the steers come back and run as the next turn; the turn ends with what it has.
      turn.cut = undefined
      this.giveBackSteers(turn, 'cutHeld')
      return this.settle(thread, turn)
    }
    // 4. Accepted: each steer is taken and accepted by its own token.
    for (const steer of texts) if (turn.steers.includes(steer)) this.steerRead(turn, steer)
    turn.cut = undefined
    turn.phase = 'running'
    turn.piPhase = 'running'
    if (cut.deferredSettle) this.settle(thread, turn)
  }

  /**
   * A cut ends with no abort: what it still holds goes back to the orchestrator (the hold resumes, or after Pi's
   * `agent_end` it runs as the next turn), the turn goes back to where Pi is (`piPhase`), and a prompt that settled
   * during the cut settles the turn now.
   */
  private endCutWithoutAbort(thread: PiThreadProcess, turn: PiTurn, cut: PiCut): void {
    if (turn.cut === cut) turn.cut = undefined
    if (turn.phase === 'cutting') turn.phase = turn.piPhase
    for (const steer of turn.steers) steer.cleared = false
    this.giveBackSteers(turn, 'cutHeld')
    if (cut.settled) this.settle(thread, turn)
  }

  /** The gate lets go of every call of the prompt being aborted: Pi's abort waits for the gate. */
  private releaseGate(turn: PiTurn): void {
    turn.gateRelease.abort()
  }

  /** Resolves once `ready()` holds, checked after each Pi event, a Stop and a crash (and at once). */
  private until(turn: PiTurn, ready: () => boolean): Promise<void> {
    if (ready() || turn.halt.signal.aborted) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const check = () => {
        if (!ready() && !turn.halt.signal.aborted) return
        turn.wakers.delete(check)
        resolve()
      }
      turn.wakers.add(check)
    })
  }

  /**
   * `clear_queue`'s steers move to the cut, oldest first; a text that matches none goes back as text, so nothing is
   * dropped. Pi may still show one it took out of its queue at the step's end (`cleared`).
   */
  private moveCleared(turn: PiTurn, cleared: { steering: string[]; followUp: string[] } | undefined): void {
    for (const text of [...(cleared?.steering ?? []), ...(cleared?.followUp ?? [])]) {
      const steer = turn.steers.find((entry) => entry.state === 'queued' && entry.text.trim() === text.trim())
      if (steer) {
        steer.state = 'cutHeld'
        steer.cleared = true
      } else logWarn('PiRpcEngine', 'Pi returned queued text no steer of the turn matches; it is dropped', undefined, { instanceId: this.options.instanceId, length: text.length })
    }
  }

  /** The abort or its settlement missed the deadline: the steers come back and the turn ends as a Stop would. */
  private async cutTimedOut(thread: PiThreadProcess, turn: PiTurn): Promise<void> {
    turn.cut = undefined
    // Not a person's Stop: what the cut held goes back to the queue, to run as the next turn.
    this.giveBackSteers(turn)
    turn.phase = 'stopping'
    await within(this.kill(thread), CLEANUP_DEADLINE_MS)
    turn.settled()
  }

  /** The prompt settled (not stopped): the turn ends as Mousse's own record of it says. */
  private endTurn(turn: PiTurn): void {
    // Mousse's own record decides: a refused step ends the turn, whatever Pi made of it.
    if (turn.refusal) return turn.failed(this.requestError(turn.refusal, turn))
    if (turn.pendingError && this.mousseRefusal(turn.pendingError)) return turn.failed(this.requestError(turn.pendingError, turn))
    if (turn.retryExhaustedError) return turn.failed(turn.retryExhaustedError)
    if (turn.pendingError) return turn.failed(this.requestError(turn.pendingError, turn))
    // Settled, a cut reply would read as finished ("Done." when it only thought).
    if (turn.outOfRoom !== undefined)
      return turn.failed(harnessAppError({ code: 'context_overflow', message: 'The model ran out of room before it finished its reply. Its thinking counts toward that room. Ask it to go on, or start a new thread if this one is long.', instanceId: this.options.instanceId }))
    return turn.settled()
  }

  /**
   * The turn's end with steers Pi was sent and never read (#368): wait for any native `steer` still unanswered, then
   * `clear_queue`, and hand back once each steer it returns and each one still held, as Stop does. Each then runs
   * once, as the next turn, and Pi's queue holds nothing. A `clear_queue` that fails killed Pi on its deadline, and
   * its queue with it: the steers are handed back all the same.
   */
  private async returnUnreadAtEnd(thread: PiThreadProcess, turn: PiTurn): Promise<void> {
    await this.steerSendsAnswered(turn)
    // A Stop meanwhile hands them back itself, once the same steer sends are answered.
    if (!turn.steers.length || turn.phase === 'stopping') return
    // A steer send past its deadline killed Pi, and its queue went with it: nothing goes to the dying process, the
    // steers come back, and the reply Pi finished stands.
    if (thread.killed || !thread.alive) return this.giveBackSteers(turn)
    let cleared: { steering: string[]; followUp: string[] } | undefined
    try {
      cleared = await this.send<{ steering: string[]; followUp: string[] }>(thread, { type: 'clear_queue' })
    } catch {
      // Handed back below.
    }
    this.returnCleared(turn, cleared)
    // Pi neither showed nor returned them: it does not have them.
    this.giveBackSteers(turn)
  }

  /** Waits until every native `steer` the turn sent is answered or failed; each is bounded by the command deadline. */
  private async steerSendsAnswered(turn: PiTurn): Promise<void> {
    while (turn.steerSends.size) await Promise.allSettled([...turn.steerSends])
  }

  /** Hands back, once, each steer `clear_queue` took out of Pi's queue. */
  private returnCleared(turn: PiTurn, cleared: { steering: string[]; followUp: string[] } | undefined): void {
    for (const text of [...(cleared?.steering ?? []), ...(cleared?.followUp ?? [])]) {
      // A steer a cut holds is not in Pi's queue: only one Pi was sent can come out of it.
      const index = turn.steers.findIndex((steer) => steer.state !== 'cutHeld' && steer.text.trim() === text.trim())
      const steer = index >= 0 ? turn.steers.splice(index, 1)[0] : undefined
      // Pi confirmed it unread: held after a Stop, queued again otherwise.
      if (steer) this.giveBack(turn, steer)
    }
  }

  /** A steer Pi did not read goes back: held for the person after a Stop, queued again otherwise. */
  private giveBack(turn: PiTurn, steer: PiSteer): void {
    if (turn.phase === 'stopping' || turn.input.signal.aborted) turn.ctl.delivery.held(steer.token)
    else turn.ctl.delivery.rejected(steer.token)
  }

  /** A steer hand-back threw: its row stays `steering`, and the step before the next claim runs it once. */
  private handBackFailed(thread: PiThreadProcess, error: unknown): void {
    logWarn('PiRpcEngine', 'a steer could not be handed back; it runs before the next queued message', error, { instanceId: this.options.instanceId, threadId: thread.threadId })
  }

  private streamUpdate(turn: PiTurn, update: PiStreamUpdate | undefined): void {
    if (!update) return
    const { sink } = turn
    turn.progress()
    switch (update.type) {
      // The reply is every step's text, joined; a tool call closes its row (see `tool_execution_start`).
      case 'text_start':
        turn.text.set(update.contentIndex, '')
        return turn.reply.update(turn.replyText())
      case 'text_delta':
        turn.text.set(update.contentIndex, `${turn.text.get(update.contentIndex) ?? ''}${update.delta ?? ''}`)
        return turn.reply.update(turn.replyText())
      case 'text_end':
        turn.text.set(update.contentIndex, update.content ?? turn.text.get(update.contentIndex) ?? '')
        return turn.reply.update(turn.replyText())
      case 'thinking_start':
        turn.thinking = ''
        return sink.thinking({ phase: 'start', content: '' })
      case 'thinking_delta':
        turn.thinking += update.delta ?? ''
        return sink.thinking({ phase: 'delta', content: turn.thinking })
      case 'thinking_end':
        turn.thinking = update.content ?? turn.thinking
        return sink.thinking({ phase: 'complete', content: turn.thinking })
      case 'toolcall_start':
        return this.toolWriting(turn, update.contentIndex, update.id, update.toolName)
      case 'toolcall_delta':
        return this.argumentsWriting(turn, update.contentIndex, update.delta ?? '')
      default:
        return
    }
  }

  private mousseRefusal(message: string): boolean {
    return [ANTHROPIC_OAUTH_REFUSED, CREDENTIAL_UNAVAILABLE, BUDGET_EXHAUSTED, REQUEST_REFUSED, GATE_UNAVAILABLE, SPEND_CAP_MISMATCH].some((text) => message.includes(text))
  }

  /**
   * A failed request's error: Mousse's own refusals by kind, anything else as a provider error. A
   * budget refusal names the limit from the run's counter record, never from Pi's text.
   */
  private requestError(message: string, turn: PiTurn): Error {
    if (message.includes(BUDGET_EXHAUSTED)) {
      const limit = turn.host.budget?.exhausted
      const text = turn.host.budget?.lost
        ? "This run's earlier usage is no longer known (Mousse restarted, or the run had already ended), so it cannot continue under its limits."
        : limitMessage(limit, turn.host.budget?.overshoot)
      return harnessAppError({ code: 'budget_exhausted', message: text, ...(limit ? { limit } : {}), instanceId: this.options.instanceId })
    }
    if (message.includes(SPEND_CAP_MISMATCH))
      return protocolError(this.options.instanceId, `${this.options.label} built a model request whose output cap did not match its reservation, so nothing was sent.`)
    if (message.includes(REQUEST_REFUSED) || message.includes(GATE_UNAVAILABLE))
      return protocolError(this.options.instanceId, `${this.options.label} could not get Mousse's approval for a model request, so nothing was sent.`)
    if (message.includes(ANTHROPIC_OAUTH_REFUSED))
      return harnessAppError({ code: 'auth_expired', message: `${this.options.label} will not send a Claude subscription credential. Use an Anthropic API key here, or Claude Code for a Claude subscription.`, instanceId: this.options.instanceId })
    if (message.includes(CREDENTIAL_UNAVAILABLE))
      return harnessAppError({ code: 'signed_out', message: `${this.options.label} has no usable credential. Sign in again from Providers.`, instanceId: this.options.instanceId })
    return normalizeProviderError(new Error(message), this.options.provider)
  }
}
