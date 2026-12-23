import { createHash, randomUUID } from 'node:crypto'
import { capRecord, type ActivityPatch } from '../../../shared/agentActivity'
import { subagentToolName } from '../../../shared/subagentTools'
import { classifyCuaCall, guardedInput, guardedOutput, isGuardedCall, mousseToolOfName, USE_TOOL, useToolTargetOf } from '../../../shared/cuaActivity'
import type { ChatImageAttachment } from '../../../shared/types'
import { prepareSteerImages, type PrepareImages } from '../steerImages'
import type { DeliveryBatch, DeliveryTrigger, TurnDeliveryPort } from '../adapter'
import { cursorMcpServers } from '../../run/mcp/attachment'
import { redactCursorText, type CursorAgentSetup, type CursorHostMethods, type CursorUsage } from '../hosts/cursorProtocol'
import { providerReportedError } from '../../orchestrator/providerErrors'
import { interruptWithDeadline, LOAD_DEADLINE_MS, loadWithDeadline, recoverActiveRun, SessionLoadTimeoutError } from '../supervise'
import { DELEGATE_IDLE_CLOSE_MS, idleCloseFromEnv } from '../idleCloseFromEnv'
import { recordSessionReplaced } from '../sessionTelemetry'
import type { McpAttachment } from '../../run/mcp/MousseMcpServer'
import { CursorHostCallError, CursorHostExitedError, type CursorHostClient, type CursorRunListener } from './hostClient'

/**
 * The turn lifecycle of a Cursor instance: one SDK agent per thread, kept between turns while
 * its saved agent still matches the committed history, reopened from the instance's local store
 * after a restart (`Agent.resume`), or created with the history in the first prompt. Steering
 * cancels the run and sends the guidance as the next one; stop is the run's native cancel. The
 * gateway's deadlines apply to both (`supervise.ts`): a run that does not stop in time ends with
 * the host, and each turn the host served ends once, interrupted, never replayed.
 */

/** What `<stateDir>/cursor.json` keeps per thread. */
export interface SavedCursorAgent {
  agentId: string
  cwd: string
  /** Immutable head entry ID the agent holds; absent until a turn commits. */
  headEntryId?: string | null
  /** Runs Mousse started on the agent for this thread (most recent last), for active-run recovery. */
  runIds: string[]
  /** Hash of the session instructions the agent was given in its first prompt. */
  instructionsHash?: string
}

export interface CursorSessionStore {
  saved(threadId: string): SavedCursorAgent | undefined
  setSaved(threadId: string, saved: SavedCursorAgent | undefined): void
  /** Threads with a saved agent. */
  threads(): string[]
}

export interface CursorToolEvent {
  phase: 'start' | 'complete'
  callId: string
  title: string
  toolName?: string
  /** The typed fields Cursor's call carries (a search's pattern, and on completion its result count). */
  activity?: ActivityPatch
  /** A Mousse `use_tool` call: the tool it runs (`cursorUseToolTarget`), on every event of the call. */
  useToolTarget?: string
  /** On completion: `unfinished` when the run ended before the tool reported its own end. */
  status?: 'completed' | 'unfinished'
}

export interface CursorChatInput {
  threadId: string
  cwd: string
  /** `default` lets Cursor choose (its Auto model). */
  model: string
  prompt: string
  /** Prefixed to every prompt (skills, the mode's instructions, the applet catalogue, usable tools). */
  turnPreamble?: string
  headEntryId?: string | null
  history?: string
  images?: ChatImageAttachment[]
  signal?: AbortSignal
  mcp?: McpAttachment | null
  orchestrationInstructions?: string
  /**
   * A bot's turn: its session instructions are its system text (the owner's words, what it may use), so an agent given
   * other ones is not reopened. A new agent gets them and the history in its first prompt, as Codex starts a new thread.
   */
  bot?: true
  /** True when the thread is a delegated child (`TurnInput.child`): shorter idle grace and evicted first under cap pressure. */
  delegated?: true
  onText(text: string): void
  /** The session put `sep` into the cumulative text at `atOffset` (between two runs' replies): not the agent's words. */
  onTextSeparator?(atOffset: number, sep: string): void
  onThinking?(text: string): void
  onTool?(event: CursorToolEvent): void
  /** `AdapterHost.prepareImages`, applied to steer images right before they are sent. */
  prepareImages?: PrepareImages
  /**
   * The turn's queued messages (`TurnControl.delivery`). Text alone goes into the running run (`Run.steer`); a batch
   * with images waits for the run's end, or Send now, so its images travel intact with the next run.
   */
  delivery?: TurnDeliveryPort
  /** A batch is read: the reply's rows split there. */
  onSteerRead?(): void
  /** Another run of the turn was sent. */
  onProviderTurn?(): void
  /**
   * The id provider refs name for interrupt and terminate: a turn key at once, then the agent's id
   * once it is known.
   */
  onSession?(id: string): void
}

export interface CursorChatResult {
  text: string
  /** The turn was stopped, or its host ended: it ends as interrupted and is not replayed. */
  interrupted: boolean
  usage?: CursorUsage
}

export interface CursorSessionsOptions {
  label: string
  host: CursorHostClient
  /** `JsonlLocalAgentStore` directory of the instance. */
  storeDir: string
  /** The credential turns run with; undefined when the instance is signed out. */
  apiKey(): string | undefined
  /** Ambient Cursor settings the agent loads (the user's rules, skills and MCP servers). */
  settingSources: readonly string[]
  store: CursorSessionStore
  /** Cursor refused the credential. */
  markSignedOut(): void
  signInRequiredMessage: string
  notice?(threadId: string, text: string): void
  /** Test seam: how long a cancel may take before the host is ended (`INTERRUPT_DEADLINE_MS`). */
  cancelDeadlineMs?: number
  /** Test seam: how long reopening a saved agent may take (`LOAD_DEADLINE_MS`). */
  loadDeadlineMs?: number
  /** Test seam: how long an idle live agent is kept before closing while preserving saved history (`CURSOR_IDLE_CLOSE_MS`). */
  idleCloseMs?: number
  /** Test seam: how long an idle delegated child's live agent is kept before closing (`DELEGATE_IDLE_CLOSE_MS`). */
  delegateIdleCloseMs?: number
  /** Test seam: how many idle live agents stay open per instance (`CURSOR_MAX_IDLE_AGENTS`). */
  maxIdleAgents?: number
}

/** The model id that lets Cursor choose. */
export const CURSOR_DEFAULT_MODEL = 'default'
/** How long an idle Cursor live agent is kept before closing while preserving saved history. `MOUSSE_CURSOR_IDLE_CLOSE_MS` sets it. */
export const CURSOR_IDLE_CLOSE_MS = idleCloseFromEnv('MOUSSE_CURSOR_IDLE_CLOSE_MS', 15 * 60_000)
/** Idle live Cursor SDK agents kept per instance; excess idle delegated children close first, then oldest idle agents. */
export const CURSOR_MAX_IDLE_AGENTS = 4
const RECORDED_RUNS = 20

interface LiveAgent {
  agentId: string
  cwd: string
  /** Host generation the agent was opened in; a restarted host no longer holds it. */
  generation: number
  /** True when this thread is a delegated child: shorter idle grace and evicted first under cap pressure. */
  delegated?: boolean
  /** Monotonic order when this agent became idle, for LRU trimming past `CURSOR_MAX_IDLE_AGENTS`. */
  idleOrder: number
  /** Closes the live agent once idle without forgetting the saved session. */
  idleTimer?: ReturnType<typeof setTimeout>
}

interface ActiveRun {
  ended: Promise<void>
  /** Asks the host to cancel the run, once (a stop and the gateway's interrupt may both ask). */
  cancel(): Promise<void>
}

type RunEnd = Parameters<CursorRunListener['end']>[0]

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** A short title for a Cursor tool call (`Shell: npm test`, `Read src/a.ts`). */
export function cursorToolTitle(toolCall: unknown, label = 'Grok Build'): string {
  const call = toolCall && typeof toolCall === 'object' ? (toolCall as { type?: unknown; args?: unknown }) : {}
  const type = str(call.type) ?? 'tool'
  const args = call.args && typeof call.args === 'object' ? (call.args as Record<string, unknown>) : {}
  // A search is named by what it looks for, not the folder it looks in.
  const subject = str(args.command) ?? str(args.pattern) ?? str(args.globPattern) ?? str(args.path) ?? str(args.description) ?? str(args.toolName) ?? str(args.name)
  const name = type.charAt(0).toUpperCase() + type.slice(1)
  if (!subject) return `${label} ${type}`
  const short = subject.length > 80 ? `${subject.slice(0, 77)}…` : subject
  return type === 'shell' ? `Shell: ${short}` : `${name} ${short}`
}

/**
 * Tool names for Cursor's call types. Its `type` is a category, not a tool name: `ls` lists a folder (it is not a file
 * search) and `task` runs a Cursor subagent, not a Mousse one. A type with no card of its own gets a neutral name,
 * so it shows as a plain row ("List Directory") rather than a wrong card.
 */
const CURSOR_TOOL_NAMES: Record<string, string> = {
  shell: 'Bash',
  read: 'Read',
  edit: 'Edit',
  write: 'Write',
  grep: 'Grep',
  glob: 'Glob',
  ls: 'list_directory',
  delete: 'delete_file',
  semSearch: 'semantic_search',
  readLints: 'read_lints',
  updateTodos: 'update_todos',
  createPlan: 'create_plan',
  task: 'cursor_task',
  generateImage: 'generate_image',
  recordScreen: 'record_screen'
}

/** An MCP server's name as a tool-name segment: `my-server` is `my_server`. */
function mcpSegment(name: string): string {
  return name.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
}

/**
 * The tool name a Cursor call shows as: a known type's tool name, or an MCP call's `mcp__<server>__<tool>` (its
 * tool name alone when Cursor does not say which server). Undefined when the call names nothing.
 */
export function cursorToolName(toolCall: unknown): string | undefined {
  const call = toolCall && typeof toolCall === 'object' ? (toolCall as { type?: unknown; args?: unknown }) : {}
  const type = str(call.type)
  if (!type) return undefined
  if (type === 'mcp') {
    const args = call.args && typeof call.args === 'object' ? (call.args as Record<string, unknown>) : {}
    const tool = str(args.toolName)?.trim()
    if (!tool) return undefined
    if (tool.startsWith('mcp__')) return tool
    const server = mcpSegment(str(args.providerIdentifier) ?? '')
    return server ? `mcp__${server}__${tool}` : tool
  }
  if (Object.prototype.hasOwnProperty.call(CURSOR_TOOL_NAMES, type)) return CURSOR_TOOL_NAMES[type]
  // A type added after this list: snake case keeps it a plain row named after it.
  return `cursor_${type.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()}`
}

/** The tool a Cursor MCP call of Mousse's `use_tool` runs, read from its arguments; undefined for any other call. */
export function cursorUseToolTarget(toolCall: unknown): string | undefined {
  const call = record(toolCall)
  if (str(call?.type) !== 'mcp' || mousseToolOfName(cursorToolName(toolCall)) !== USE_TOOL) return undefined
  return useToolTargetOf(record(record(call?.args)?.args))
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(record).filter((item): item is Record<string, unknown> => Boolean(item)) : []
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

interface SearchFound {
  count: number
  lines: string[]
}

/** One folder's grep result, in any of its output modes: matching lines, files, or counts per file. */
function grepFound(value: unknown): SearchFound | undefined {
  const result = record(value)
  const output = record(result?.output)
  if (!result || !output) return undefined
  switch (result.type) {
    case 'content': {
      const matches = records(output.matches)
      const lines = matches.map((match) => {
        const line = typeof match.lineNumber === 'number' ? `:${match.lineNumber}` : ''
        return `${str(match.file) ?? ''}${line}:${typeof match.line === 'string' ? match.line : ''}`
      })
      return { count: count(output.totalMatches) ?? matches.length, lines }
    }
    case 'files': {
      const files = strings(output.files)
      return { count: count(output.count) ?? files.length, lines: files }
    }
    case 'count': {
      const counts = records(output.counts)
      const total = counts.reduce((sum, entry) => sum + (count(entry.count) ?? 0), 0)
      return { count: count(output.total) ?? total, lines: counts.map((entry) => `${str(entry.file) ?? ''}:${count(entry.count) ?? 0}`) }
    }
    default:
      return undefined
  }
}

/** What a finished Cursor search found: a grep's results across its folders, or a glob's files. */
function searchFound(type: 'grep' | 'glob', value: Record<string, unknown>): SearchFound | undefined {
  if (type === 'glob') {
    const files = strings(value.files)
    return { count: count(value.totalFiles) ?? files.length, lines: files }
  }
  const folders = Object.values(record(value.workspaceResults) ?? {}).map(grepFound).filter((found): found is SearchFound => Boolean(found))
  const found = folders.length > 0 ? folders : [grepFound(value.activeEditorResult)].filter((one): one is SearchFound => Boolean(one))
  if (found.length === 0) return undefined
  return { count: found.reduce((sum, one) => sum + one.count, 0), lines: found.flatMap((one) => one.lines) }
}

/**
 * A Cursor grep or glob call's search fields: what it searched for and where, and once it has a result, how many it
 * found and what. Undefined for any other call, or a search without a pattern.
 */
export function cursorToolActivity(toolCall: unknown): ActivityPatch | undefined {
  const call = record(toolCall)
  const type = str(call?.type)
  if (type === 'mcp') {
    // A computer use call (directly or through a bot's use_tool) keeps only what its allowlist lets through: its kept
    // arguments, and once it ends a bounded outcome (a computer_use_request's outcome line) or a fixed failure label.
    // Any other MCP call (a Mousse subagent call aside, which keeps its own record) shows its arguments, bounded, and its
    // result text, as Claude's rows do.
    const args = record(record(call?.args)?.args)
    const name = cursorToolName(toolCall)
    const cua = classifyCuaCall(name, { input: args, useToolTarget: cursorUseToolTarget(toolCall) })
    const result = record(call?.result)
    const value = record(result?.value)
    const ended = result?.status === 'success' || result?.status === 'error'
    const failed = result?.status === 'error' || value?.isError === true
    const text = records(value?.content).map((block) => str(record(block.text)?.text) ?? '').join('\n')
    if (!isGuardedCall(cua)) {
      if (subagentToolName(name, args)) return undefined
      const kept = args && Object.keys(args).length > 0 ? capRecord(args) : undefined
      const plain = { ...(kept ? { input: kept } : {}), ...(ended && text ? { output: text } : {}), ...(ended && failed ? { status: 'failed' } : {}) }
      return Object.keys(plain).length ? ({ kind: 'generic', ...plain } as ActivityPatch) : undefined
    }
    const input = args ? guardedInput(cua, args) : undefined
    const output = ended ? guardedOutput(cua, text, failed) : undefined
    const patch = { ...(input ? { input } : {}), ...(output ? { output } : {}), ...(ended && failed ? { status: 'failed' } : {}) } as ActivityPatch
    return Object.keys(patch).length ? patch : undefined
  }
  if (type !== 'grep' && type !== 'glob') return undefined
  const args = record(call?.args) ?? {}
  const query = type === 'grep' ? str(args.pattern) : str(args.globPattern)
  if (!query) return undefined
  const path = type === 'grep' ? str(args.path) : str(args.targetDirectory)
  const patch = { kind: 'search', scope: type === 'grep' ? 'code' : 'files', query, ...(path ? { path } : {}) } as ActivityPatch
  const result = record(call?.result)
  if (result?.status === 'error') return { ...patch, status: 'failed' }
  const value = record(result?.value)
  const found = result?.status === 'success' && value ? searchFound(type, value) : undefined
  return found ? { ...patch, resultCount: found.count, output: found.lines.join('\n') } as ActivityPatch : patch
}

/** Raised inside a turn when its Stop arrives before the work it waits for. */
class TurnStopped extends Error {
  constructor() {
    super('The turn was stopped.')
    this.name = 'TurnStopped'
  }
}

/** One live turn: everything it waits for settles when it is stopped. */
interface Turn {
  threadId: string
  /** Aborted by Stop: the turn's own signal, or the gateway's interrupt. */
  stop: AbortController
  /** Resolves once the turn has ended, either way. */
  settled: Promise<void>
  /** Hands back the batches the turn took that no run read; called when the turn ends early. */
  handBack?: () => void
}

/** A batch of queued messages the turn took (`TurnDelivery.offer`), with its images, by its token. */
interface DrainedSteer {
  text: string
  token: string
  images?: ChatImageAttachment[]
  person: boolean
}

/** What a turn produced so far; kept when it ends early. */
interface Progress {
  text: string
  usage?: CursorUsage
}

/** `work`, or `TurnStopped` as soon as `stop` aborts. */
function stoppable<T>(work: Promise<T>, stop: AbortSignal): Promise<T> {
  if (stop.aborted) return Promise.reject(new TurnStopped())
  return new Promise<T>((resolve, reject) => {
    const onStop = () => reject(new TurnStopped())
    stop.addEventListener('abort', onStop, { once: true })
    work.then(resolve, reject).finally(() => stop.removeEventListener('abort', onStop))
  })
}

export class CursorSessions {
  private readonly live = new Map<string, LiveAgent>()
  /** Live turns, by the id their provider ref names: a turn key until the agent is known, then both. */
  private readonly turns = new Map<string, Turn>()
  /** Agents no thread uses any more, removed from the store when the host runs next. */
  private readonly toPrune = new Set<string>()
  /** Reopens in flight, by agent: a late answer to an abandoned one must not close the agent another turn is reopening. */
  private readonly reopening = new Map<string, number>()
  /** Agents closed on idle cap eviction right before `commitConversation` saves their history key. */
  private readonly closedAfterTurn = new Map<string, string>()
  private idleSeq = 0
  private generation = 0
  /** The thread whose stuck stop or steer is ending the host. */
  private endingFor: string | undefined
  /** Why the host last exited: for the notice of the other threads it cut short. */
  private lastExit: { endedFor?: string } = {}
  private stopped = false

  constructor(private readonly options: CursorSessionsOptions) {
    options.host.onExit(() => {
      this.lastExit = this.endingFor ? { endedFor: this.endingFor } : {}
      this.endingFor = undefined
      this.generation += 1
      this.clearLiveTimers()
      this.live.clear()
      this.closedAfterTurn.clear()
    })
  }

  private clearLiveTimers(): void {
    for (const live of this.live.values()) {
      if (live.idleTimer) {
        clearTimeout(live.idleTimer)
        live.idleTimer = undefined
      }
    }
  }

  private local(cwd: string) {
    return { cwd, storeDir: this.options.storeDir }
  }

  /** Record the committed head entry cursor for the owning turn. */
  commitConversation(threadId: string, headEntryId: string | null): void {
    const saved = this.options.store.saved(threadId)
    const closedId = this.closedAfterTurn.get(threadId)
    this.closedAfterTurn.delete(threadId)
    if (!saved || (!this.live.has(threadId) && closedId !== saved.agentId)) return
    this.options.store.setSaved(threadId, { ...saved, headEntryId })
  }

  /** Drops the thread's agent; its next turn starts a new one with the history in the prompt. */
  forgetConversation(threadId: string): void {
    this.closedAfterTurn.delete(threadId)
    this.closeLive(threadId)
    const saved = this.options.store.saved(threadId)
    if (!saved) return
    this.options.store.setSaved(threadId, undefined)
    this.prune([saved.agentId])
  }

  /** Drops every thread's agent (the credential changed, or the user signed out). */
  forgetAll(): void {
    for (const threadId of this.options.store.threads()) this.forgetConversation(threadId)
    this.closeAll()
  }

  /** Removes superseded agents from the store: now when the host runs, else before the next turn. */
  private prune(agentIds: string[]): void {
    for (const agentId of agentIds) this.toPrune.add(agentId)
    if (this.options.host.running) void this.flushPrune()
  }

  private async flushPrune(): Promise<void> {
    if (!this.toPrune.size) return
    const agentIds = [...this.toPrune].sort()
    this.toPrune.clear()
    try {
      await this.options.host.request('prune', { storeDir: this.options.storeDir, agentIds })
    } catch {
      // Pruning saves space only; an agent left behind is never resumed.
    }
  }

  private closeLive(threadId: string, opts?: { preserveCommit?: boolean }): void {
    const live = this.live.get(threadId)
    if (!live) return
    if (live.idleTimer) {
      clearTimeout(live.idleTimer)
      live.idleTimer = undefined
    }
    this.live.delete(threadId)
    if (opts?.preserveCommit) this.closedAfterTurn.set(threadId, live.agentId)
    if (live.generation === this.generation && this.options.host.running) {
      void this.options.host.request('close', { agentId: live.agentId }).catch(() => undefined)
    }
  }

  /** Whether `threadId`'s live agent has no active turn or reopen in flight. */
  private isLiveIdle(threadId: string, live: LiveAgent): boolean {
    if (this.turns.has(live.agentId) || (this.reopening.get(live.agentId) ?? 0) > 0) return false
    for (const turn of this.turns.values()) if (turn.threadId === threadId) return false
    return true
  }

  /** Arms the idle close timer for `threadId`'s live agent (preserving its saved session) and trims past the idle cap. */
  private armIdleClose(threadId: string, delegated: boolean): void {
    const live = this.live.get(threadId)
    if (!live || this.stopped || !this.isLiveIdle(threadId, live)) return
    if (live.idleTimer) clearTimeout(live.idleTimer)
    live.delegated = delegated
    live.idleOrder = ++this.idleSeq
    const delay = delegated
      ? (this.options.delegateIdleCloseMs ?? DELEGATE_IDLE_CLOSE_MS)
      : (this.options.idleCloseMs ?? CURSOR_IDLE_CLOSE_MS)
    live.idleTimer = setTimeout(() => {
      live.idleTimer = undefined
      if (this.live.get(threadId) === live && this.isLiveIdle(threadId, live)) this.closeLive(threadId)
    }, delay)
    live.idleTimer.unref?.()
    this.trimIdle()
  }

  /** Closes idle live agents past `CURSOR_MAX_IDLE_AGENTS`, evicting idle delegated children first, then oldest idle ones. */
  private trimIdle(): void {
    const cap = this.options.maxIdleAgents ?? CURSOR_MAX_IDLE_AGENTS
    if (this.stopped || !Number.isFinite(cap)) return
    const idle: Array<[string, LiveAgent]> = []
    for (const [threadId, live] of this.live) {
      if (this.isLiveIdle(threadId, live)) idle.push([threadId, live])
    }
    if (idle.length <= cap) return
    idle.sort(([, a], [, b]) => {
      if (Boolean(a.delegated) !== Boolean(b.delegated)) return a.delegated ? -1 : 1
      return a.idleOrder - b.idleOrder
    })
    for (const [threadId] of idle.slice(0, idle.length - cap)) this.closeLive(threadId, { preserveCommit: true })
  }

  /** Whether a live agent, a turn or a reopen still uses `agentId`. */
  private inUse(agentId: string): boolean {
    if (this.turns.has(agentId) || (this.reopening.get(agentId) ?? 0) > 0) return true
    for (const live of this.live.values()) if (live.agentId === agentId) return true
    return false
  }

  /**
   * An open the turn stopped waiting for: when it still answers, its agent is closed (and removed
   * when new), unless another turn has reopened the same agent meanwhile.
   */
  private abandon(opening: Promise<{ agentId: string }>, options: { prune: boolean }): void {
    void opening.then(({ agentId }) => {
      if (this.inUse(agentId)) return
      void this.options.host.request('close', { agentId }).catch(() => undefined)
      if (options.prune) this.prune([agentId])
    }, () => undefined)
  }

  /** Stops the turn `id` names (its turn key or its agent) and resolves once it has ended. */
  async interrupt(id: string | undefined): Promise<'interrupted' | 'not_active'> {
    const turn = id ? this.turns.get(id) : undefined
    if (!turn) return 'not_active'
    turn.stop.abort()
    await turn.settled
    return 'interrupted'
  }

  /**
   * Ends the host and every turn in it; each ends once, as interrupted. The other threads it cut
   * short are told why.
   */
  terminate(id?: string): void {
    const turn = id ? this.turns.get(id) : undefined
    // Only a running host exits; otherwise nothing would clear the mark.
    if (this.options.host.running) this.endingFor = turn?.threadId
    this.options.host.kill()
  }

  private setup(input: CursorChatInput, apiKey: string): CursorAgentSetup {
    return {
      apiKey,
      ...this.local(input.cwd),
      model: { id: input.model || CURSOR_DEFAULT_MODEL },
      mode: 'agent',
      ...(input.mcp ? { mcpServers: cursorMcpServers(input.mcp) } : {}),
      settingSources: [...this.options.settingSources],
      // Cursor approves tools itself; Auto-review is the gate it offers.
      autoReview: true
    }
  }

  private failure(error: unknown): Error {
    if (error instanceof CursorHostCallError && error.auth) {
      this.options.markSignedOut()
      return new Error(this.options.signInRequiredMessage)
    }
    // Any other refusal the SDK reported (a bad request, an unknown model, a limit): its status and its own message.
    if (error instanceof CursorHostCallError && !error.activeRun && error.message.trim())
      return providerReportedError(redactCursorText(error.message), { provider: 'cursor', ...(error.status !== undefined ? { status: error.status } : {}), cause: error })
    return error instanceof Error ? error : new Error(String(error))
  }

  /**
   * The thread's agent: the live one, the saved one reopened (within the shared load deadline), or
   * a new one. Every wait ends at Stop; an open that answers after it is closed again. The MCP
   * token is not part of the match: each send carries the current one.
   */
  private async open(input: CursorChatInput, apiKey: string, headEntryId: string | null, stop: AbortSignal): Promise<{ agentId: string; resumed: boolean }> {
    const { host, store, label } = this.options
    // A Stop that came first opens nothing (and starts no host).
    if (stop.aborted) throw new TurnStopped()
    const saved = store.saved(input.threadId)
    const instructionsHash = input.orchestrationInstructions ? createHash('sha256').update(input.orchestrationInstructions).digest('hex').slice(0, 32) : undefined
    // An agent reads the instructions in its first prompt only: a bot's agent given other ones is replaced.
    const stale = input.bot === true && instructionsHash !== undefined && saved?.instructionsHash !== instructionsHash
    const matches = saved?.cwd === input.cwd && headEntryId !== null && saved.headEntryId === headEntryId && !stale
    if (saved && !matches) {
      const reason = stale ? 'bot_authority_changed' : saved.cwd !== input.cwd ? 'runtime_key_changed' : 'head_mismatch'
      recordSessionReplaced({ provider: label, threadId: input.threadId, reason, previousSessionId: saved.agentId })
    }
    this.closedAfterTurn.delete(input.threadId)
    const live = this.live.get(input.threadId)
    if (live && live.generation === this.generation && matches && live.agentId === saved?.agentId) {
      if (live.idleTimer) {
        clearTimeout(live.idleTimer)
        live.idleTimer = undefined
      }
      live.delegated = Boolean(input.delegated)
      return { agentId: live.agentId, resumed: true }
    }
    if (live) this.closeLive(input.threadId)
    this.trimIdle()
    const setup = this.setup(input, apiKey)
    if (saved && matches) {
      const resuming = host.request('resume', { ...setup, agentId: saved.agentId })
      this.reopening.set(saved.agentId, (this.reopening.get(saved.agentId) ?? 0) + 1)
      try {
        const { agentId } = await loadWithDeadline(saved.agentId, stoppable(resuming, stop), () => {}, this.options.loadDeadlineMs ?? LOAD_DEADLINE_MS)
        this.live.set(input.threadId, { agentId, cwd: input.cwd, generation: this.generation, delegated: Boolean(input.delegated), idleOrder: 0 })
        return { agentId, resumed: true }
      } catch (error) {
        if (error instanceof TurnStopped) {
          this.abandon(resuming, { prune: false })
          throw error
        }
        if (error instanceof CursorHostCallError && error.auth) throw this.failure(error)
        if (error instanceof CursorHostExitedError) throw error
        // A resume that failed or missed the deadline: the history goes to a new agent instead.
        recordSessionReplaced({ provider: label, threadId: input.threadId, reason: 'provider_session_missing', previousSessionId: saved.agentId })
        if (error instanceof SessionLoadTimeoutError) this.abandon(resuming, { prune: false })
        this.options.notice?.(input.threadId, `${label} could not reopen this chat's agent, so the chat history was handed to a new one.`)
      } finally {
        const left = (this.reopening.get(saved.agentId) ?? 1) - 1
        if (left > 0) this.reopening.set(saved.agentId, left)
        else this.reopening.delete(saved.agentId)
      }
    }
    const creating = host.request('create', setup)
    let agentId: string
    try {
      ;({ agentId } = await stoppable(creating, stop))
    } catch (error) {
      if (error instanceof TurnStopped) this.abandon(creating, { prune: true })
      throw error
    }
    store.setSaved(input.threadId, { agentId, cwd: input.cwd, runIds: [], ...(instructionsHash ? { instructionsHash } : {}) })
    if (saved && saved.agentId !== agentId) this.prune([saved.agentId])
    this.live.set(input.threadId, { agentId, cwd: input.cwd, generation: this.generation, delegated: Boolean(input.delegated), idleOrder: 0 })
    return { agentId, resumed: false }
  }

  /**
   * Starts a run. An agent that still runs another run is recovered once, and only when that run
   * is provably this thread's (`recoverActiveRun`); otherwise the turn fails with the conflict.
   */
  private async startRun(threadId: string, agentId: string, cwd: string, params: CursorHostMethods['send']['params']): Promise<string> {
    const { host, store, label } = this.options
    const send = async () => (await host.request('send', params)).runId
    try {
      return await send()
    } catch (error) {
      if (!(error instanceof CursorHostCallError && error.activeRun)) throw error
      const listed = await host.request('listRuns', { agentId, ...this.local(cwd), limit: 5 })
      const running = listed.runs.find((run) => run.status === 'running')
      const saved = store.saved(threadId)
      const outcome = await recoverActiveRun(
        { agentId, ...(running ? { runId: running.id } : {}) },
        { ...(saved?.agentId ? { nativeAgentId: saved.agentId } : {}), recordedRunIds: new Set(saved?.runIds ?? []) },
        { cancelRun: async (runId) => void (await host.request('cancelRun', { runId, ...this.local(cwd) })), resend: send }
      )
      if (!outcome.recovered) throw new Error(`${label} is still running an earlier request in this chat that Mousse cannot stop safely. Wait for it to finish, then send the message again.`)
      return outcome.value
    }
  }

  async chat(input: CursorChatInput): Promise<CursorChatResult> {
    const { label } = this.options
    if (this.stopped) throw new Error(`${label} is stopped`)
    input.signal?.throwIfAborted()
    const apiKey = this.options.apiKey()
    if (!apiKey) throw new Error(this.options.signInRequiredMessage)
    let settle!: () => void
    const turn: Turn = { threadId: input.threadId, stop: new AbortController(), settled: new Promise<void>((resolve) => { settle = resolve }) }
    // The ref names the turn from the start, so a Stop before its agent exists still finds it.
    const key = `cursor-turn:${randomUUID()}`
    this.turns.set(key, turn)
    input.onSession?.(key)
    let agentId: string | undefined
    const onAbort = () => turn.stop.abort()
    input.signal?.addEventListener('abort', onAbort, { once: true })
    const progress: Progress = { text: '' }
    const interrupted = (): CursorChatResult => ({ text: progress.text, interrupted: true, ...(progress.usage ? { usage: progress.usage } : {}) })
    try {
      return await this.runTurn(input, apiKey, turn, progress, (id) => {
        agentId = id
        this.turns.set(id, turn)
        input.onSession?.(id)
      })
    } catch (error) {
      turn.handBack?.()
      if (error instanceof TurnStopped) return interrupted()
      if (error instanceof CursorHostExitedError) {
        // The prompt may already have reached Cursor: the outcome is unknown, so the turn ends as
        // interrupted, its agent is not resumed, and nothing is sent again.
        this.forgetConversation(input.threadId)
        const { endedFor } = this.lastExit
        if (endedFor && endedFor !== input.threadId) this.options.notice?.(input.threadId, `${label} was restarted to stop another chat, so this reply was cut short.`)
        return interrupted()
      }
      throw error
    } finally {
      input.signal?.removeEventListener('abort', onAbort)
      this.turns.delete(key)
      if (agentId && this.turns.get(agentId) === turn) this.turns.delete(agentId)
      if (!this.stopped && this.live.has(input.threadId)) this.armIdleClose(input.threadId, Boolean(input.delegated))
      settle()
    }
  }

  private async runTurn(input: CursorChatInput, apiKey: string, turn: Turn, progress: Progress, opened: (agentId: string) => void): Promise<CursorChatResult> {
    const { host, store, label } = this.options
    const stop = turn.stop.signal
    // A prune that hangs ends with the turn's Stop like everything else it waits for.
    await stoppable(this.flushPrune(), stop)
    let open: { agentId: string; resumed: boolean }
    try {
      open = await this.open(input, apiKey, input.headEntryId ?? null, stop)
    } catch (error) {
      if (error instanceof TurnStopped || error instanceof CursorHostExitedError) throw error
      throw this.failure(error)
    }
    const { agentId } = open
    opened(agentId)
    if (stop.aborted) throw new TurnStopped()
    const history = !open.resumed && input.history
      ? `Previous conversation (context only; do not repeat earlier actions):\n${input.history}\n\nCurrent request:\n`
      : ''
    const orchestration = !open.resumed && input.orchestrationInstructions
      ? `<mousse_orchestration_instructions>\n${input.orchestrationInstructions}\n</mousse_orchestration_instructions>\n\n`
      : ''
    let prompt = orchestration + history + (input.turnPreamble ? input.turnPreamble + '\n\nCurrent request:\n' : '') + (input.prompt || '(image attachment)')
    let images = (input.images ?? []).map((image) => ({ data: image.data, mimeType: image.mimeType }))
    const model = { id: input.model || CURSOR_DEFAULT_MODEL }
    const mcpServers = input.mcp ? cursorMcpServers(input.mcp) : undefined
    let thinking = ''
    // Batches for the next run, and those the next run carries until it starts: each is read (`consumed`) only once
    // that run started; a failure before hands it back, so it is never lost. A batch the server queued as a follow-up
    // run of its own (`Run.steer` `queued`) is the provider's: the turn goes on with that run, never sends it again.
    const pendingSteers: DrainedSteer[] = []
    let carried: DrainedSteer[] = []
    const followUps: Array<{ runId: string; token: string }> = []
    let steerFailure: Error | undefined
    let running = false
    let currentRun: string | undefined
    let interruptRun: (() => void) | undefined
    // Each open call of the run, with its title and name, so the run's end closes it as the call it was.
    const tools = new Map<string, { title: string; toolName?: string; useToolTarget?: string }>()
    // The run in flight reported something, so Cursor has its prompt: one cancelled before that could be lost.
    let working = false
    // The run in flight is a follow-up the server started: the host reports none of its calls, so one may run unseen.
    let unseen = false
    // Cursor takes a steer only at the run's next safe step, after the calls the model is writing. A person's message
    // the next run carries cancels this one instead, as soon as it works and while no call runs.
    const cutIfWaiting = (): void => {
      if (running && working && !unseen && !tools.size && !stop.aborted && pendingSteers.some((entry) => entry.person)) interruptRun?.()
    }
    let loopDone = false
    // However the turn ends early (a Stop, a failure, the host gone): batches no run carried go back (held after a
    // Stop), and a follow-up the server queued that never started is uncertain.
    turn.handBack = (): void => {
      for (const entry of [...carried.splice(0), ...pendingSteers.splice(0)]) {
        if (stop.aborted) input.delivery?.held(entry.token)
        else input.delivery?.rejected(entry.token)
      }
      for (const followUp of followUps.splice(0)) input.delivery?.uncertain(followUp.token)
    }
    const offer = async (batch: DeliveryBatch, trigger: DeliveryTrigger): Promise<void> => {
      const delivery = input.delivery
      if (!delivery) return
      if (stop.aborted) return delivery.held(batch.token)
      if (steerFailure || loopDone) return delivery.rejected(batch.token, { until: 'turn_end' })
      const entry: DrainedSteer = { text: batch.text, token: batch.token, person: batch.person, ...(batch.images.length ? { images: [...batch.images] } : {}) }
      // Between runs (the boundary): the next run carries it.
      if (trigger === 'boundary' || !running) {
        // An interrupt for what the provider already holds brings no text: that goes in anyway.
        if (!batch.messages.length) return delivery.consumed(batch.token)
        pendingSteers.push(entry)
        return delivery.providerOwned(batch.token)
      }
      if (trigger === 'interrupt') {
        // Checked right before the cancel: a question or a compaction since the click keeps the run going.
        if (!batch.canProceed()) return delivery.rejected(batch.token)
        // Only a person's click stops a run whose calls Mousse does not see: one may be running.
        if (unseen && batch.automatic) {
          if (!batch.messages.length) return delivery.rejected(batch.token)
          delivery.providerOwned(batch.token)
          return steerUnseen(entry)
        }
        // Send now for what Cursor already holds carries nothing of its own.
        if (!batch.messages.length) delivery.consumed(batch.token)
        else {
          pendingSteers.push(entry)
          delivery.providerOwned(batch.token)
        }
        interruptRun?.()
        return
      }
      if (batch.person && !tools.size && !unseen) {
        if (!batch.canProceed()) return delivery.rejected(batch.token)
        pendingSteers.push(entry)
        delivery.providerOwned(batch.token)
        cutIfWaiting()
        return
      }
      if (unseen) {
        if (!batch.canProceed()) return delivery.rejected(batch.token)
        delivery.providerOwned(batch.token)
        return steerUnseen(entry)
      }
      // A batch with images waits for the run's end (or Send now): `Run.steer` takes text alone.
      if (batch.images.length || !currentRun) return delivery.rejected(batch.token, { until: 'turn_end' })
      if (!batch.canProceed()) return delivery.rejected(batch.token)
      const runId = currentRun
      let ack: CursorHostMethods['steer']['result']
      try {
        ack = await host.request('steer', { runId, text: batch.text })
      } catch {
        // Whether the run had it is unknown only once the request reached the host; a refusal there is a refusal.
        return delivery.rejected(batch.token, { until: 'turn_end' })
      }
      if (ack.outcome === 'complete_delivered') {
        input.onSteerRead?.()
        return delivery.consumed(batch.token)
      }
      if (ack.outcome === 'queued') {
        // The server queued it as a follow-up run: the turn goes on with that run once this one ends.
        if (!ack.runId) return delivery.consumed(batch.token)
        followUps.push({ runId: ack.runId, token: batch.token })
        return delivery.providerOwned(batch.token, { until: 'turn_end' })
      }
      // `revert_to_followup`, or a run that cannot be steered: it goes as the next run, at this one's end.
      delivery.rejected(batch.token, { until: 'turn_end' })
    }
    /**
     * Into a follow-up run whose calls the host does not report: by `Run.steer`, at its next safe step. Never a cancel,
     * which could end a call Mousse does not see. What it does not take waits for its end, as the next run.
     */
    const steerUnseen = (entry: DrainedSteer): Promise<void> => {
      const sent = sendUnseen(entry).finally(() => unseenSteers.delete(sent))
      unseenSteers.add(sent)
      return sent
    }
    // Those Cursor has not answered yet: the turn goes on after the run only once it did.
    const unseenSteers = new Set<Promise<void>>()
    const sendUnseen = async (entry: DrainedSteer): Promise<void> => {
      const runId = currentRun
      const ack = entry.images?.length || !runId ? undefined : await host.request('steer', { runId, text: entry.text }).catch(() => undefined)
      if (ack?.outcome === 'complete_delivered' || (ack?.outcome === 'queued' && !ack.runId)) {
        input.onSteerRead?.()
        input.delivery?.consumed(entry.token)
      } else if (ack?.outcome === 'queued' && ack.runId && !loopDone) {
        followUps.push({ runId: ack.runId, token: entry.token })
        input.delivery?.providerOwned(entry.token, { until: 'turn_end' })
      } else if (ack?.outcome === 'queued') input.delivery?.uncertain(entry.token)
      else if (stop.aborted) input.delivery?.held(entry.token)
      else if (loopDone) input.delivery?.rejected(entry.token)
      else {
        // It waits for the run's end, and Send now is offered meanwhile.
        pendingSteers.push(entry)
        input.delivery?.providerOwned(entry.token, { until: 'turn_end' })
      }
    }
    const unregister = input.delivery?.register({ offer })
    let adopt: { runId: string; token: string } | undefined
    try {
    for (;;) {
      if (stop.aborted) throw new TurnStopped()
      if (steerFailure) throw steerFailure
      // What came while the agent opened, or a run was being prepared, goes in with the run.
      while (!adopt && pendingSteers.length) {
        const waiting = pendingSteers.splice(0)
        carried.push(...waiting)
        prompt += `\n\nAdditional guidance:\n${waiting.map((entry) => entry.text).join('\n')}`
        images = [...images, ...(await stoppable(prepareSteerImages(input.prepareImages, waiting.flatMap((entry) => entry.images ?? [])), stop)).map((image) => ({ data: image.data, mimeType: image.mimeType }))]
      }
      working = false
      unseen = Boolean(adopt)
      const params = { agentId, text: prompt, ...(images.length ? { images } : {}), model, mode: 'agent' as const, ...(mcpServers ? { mcpServers } : {}) }
      // The run is registered before it is sent: a Stop while the send is in flight cancels it as
      // soon as its id is known (and the gateway's deadline ends the host when that never comes).
      let endRun!: (end: RunEnd) => void
      const ended = new Promise<RunEnd>((resolve) => { endRun = resolve })
      let started!: (runId: string | undefined) => void
      const runIdKnown = new Promise<string | undefined>((resolve) => { started = resolve })
      let cancelled: Promise<void> | undefined
      const active: ActiveRun = {
        ended: ended.then(() => undefined),
        cancel: () => (cancelled ??= runIdKnown.then(async (id) => void (id ? await host.request('cancel', { runId: id }) : undefined)))
      }
      const onStop = () => void active.cancel().catch(() => undefined)
      stop.addEventListener('abort', onStop, { once: true })
      let runId: string
      if (adopt) {
        // The follow-up run the server started for a steered batch: the turn goes on with it.
        runId = adopt.runId
      } else {
        try {
          runId = await this.startRun(input.threadId, agentId, input.cwd, params)
        } catch (error) {
          started(undefined)
          stop.removeEventListener('abort', onStop)
          if (error instanceof CursorHostExitedError) throw error
          this.closeLive(input.threadId)
          throw this.failure(error)
        }
      }
      started(runId)
      running = true
      currentRun = runId
      input.onProviderTurn?.()
      // The batches this run carries are read now (an adopted follow-up's too).
      const read = adopt ? [adopt.token] : carried.splice(0).map((entry) => entry.token)
      adopt = undefined
      if (read.length) {
        input.onSteerRead?.()
        for (const token of read) input.delivery?.consumed(token)
      }
      // An accepted prompt makes the saved head cursor stale until the turn commits.
      const saved = store.saved(input.threadId)
      if (saved) {
        const { headEntryId: _stale, ...rest } = saved
        store.setSaved(input.threadId, { ...rest, runIds: [...rest.runIds, runId].slice(-RECORDED_RUNS) })
      }
      const base = progress.text ? `${progress.text}\n\n` : ''
      if (base) input.onTextSeparator?.(progress.text.length, '\n\n')
      let runText = ''
      const listener: CursorRunListener = {
        update: (update) => {
          switch (update.type) {
            case 'text-delta':
              // An empty delta adds nothing to show.
              if (typeof update.text !== 'string' || !update.text) return
              runText += update.text
              progress.text = base + runText
              input.onText(progress.text)
              return
            case 'thinking-delta':
              if (typeof update.text !== 'string' || !update.text) return
              thinking += update.text
              input.onThinking?.(thinking)
              return
            case 'tool-call-started': {
              const callId = str(update.callId)
              if (!callId) return
              const title = cursorToolTitle(update.toolCall, label)
              const toolName = cursorToolName(update.toolCall)
              const useToolTarget = cursorUseToolTarget(update.toolCall)
              tools.set(callId, { title, ...(toolName ? { toolName } : {}), ...(useToolTarget ? { useToolTarget } : {}) })
              const activity = cursorToolActivity(update.toolCall)
              input.onTool?.({ phase: 'start', callId, title, ...(toolName ? { toolName } : {}), ...(useToolTarget ? { useToolTarget } : {}), ...(activity ? { activity } : {}) })
              return
            }
            case 'tool-call-completed': {
              const callId = str(update.callId)
              if (!callId) return
              const activity = cursorToolActivity(update.toolCall)
              // The finished call carries its whole call again: its name, as at its start.
              const open = tools.get(callId)
              const toolName = cursorToolName(update.toolCall) ?? open?.toolName
              const useToolTarget = cursorUseToolTarget(update.toolCall) ?? open?.useToolTarget
              input.onTool?.({
                phase: 'complete',
                callId,
                title: open?.title ?? cursorToolTitle(update.toolCall, label),
                ...(toolName ? { toolName } : {}),
                ...(useToolTarget ? { useToolTarget } : {}),
                status: 'completed',
                ...(activity ? { activity } : {})
              })
              tools.delete(callId)
              return
            }
            default:
          }
        },
        end: (end) => endRun(end)
      }
      // Send now: cancel the run (with the gateway's deadline) and send the batch as the next one.
      let cancelling = false
      interruptRun = () => {
        if (!running || cancelling) return
        cancelling = true
        void interruptWithDeadline({
          interrupt: async () => {
            await active.cancel()
            await active.ended
            return 'interrupted'
          },
          terminate: () => {
            steerFailure ??= new Error(`${label} did not stop for the new guidance, so it was ended. Send the guidance again.`)
            this.endingFor = input.threadId
            host.kill()
          },
          forgetConversation: (threadId) => this.forgetConversation(threadId)
        }, { provider: '', sessionId: agentId }, { threadId: input.threadId, ...(this.options.cancelDeadlineMs !== undefined ? { deadlineMs: this.options.cancelDeadlineMs } : {}) })
          .catch((error: unknown) => { steerFailure ??= error instanceof Error ? error : new Error(String(error)) })
      }
      // Watched last: updates that came before this are handed over at once, and the run is cut only once all of them
      // are in (a later one may be a call that already runs).
      let caughtUp = false
      host.watchRun(runId, {
        ...listener,
        update: (update) => {
          listener.update(update)
          working = true
          if (caughtUp) cutIfWaiting()
        }
      })
      caughtUp = true
      cutIfWaiting()
      if (unseen) for (const entry of pendingSteers.splice(0)) void steerUnseen(entry)
      let end: RunEnd
      try {
        end = await ended
      } finally {
        running = false
        currentRun = undefined
        interruptRun = undefined
        stop.removeEventListener('abort', onStop)
      }
      for (const [callId, { title, toolName, useToolTarget }] of tools)
        input.onTool?.({ phase: 'complete', callId, title, ...(toolName ? { toolName } : {}), ...(useToolTarget ? { useToolTarget } : {}), status: 'unfinished' })
      tools.clear()
      if ('hostExited' in end) {
        if (steerFailure) throw steerFailure
        throw new CursorHostExitedError('while the run streamed')
      }
      if (end.usage) progress.usage = addUsage(progress.usage, end.usage)
      if (end.status === 'error') {
        this.closeLive(input.threadId)
        throw this.failure(end.error ? new CursorHostCallError(end.error) : new Error(`${label} failed.`))
      }
      if (end.transportFailure) {
        // The reply was only a transport error: the turn failed once and is not sent again.
        this.closeLive(input.threadId)
        throw new Error(`${label} lost its connection to Grok Build (${end.transportFailure}). Send the message again.`)
      }
      if (stop.aborted) throw new TurnStopped()
      if (steerFailure) throw steerFailure
      if (unseenSteers.size) await stoppable(Promise.all(unseenSteers), stop)
      // A follow-up the server queued for a steered batch runs next: the turn goes on with it.
      adopt = followUps.shift()
      if (adopt) continue
      // The run is over and none of its tools runs: what waits for the run's end goes in as the next run.
      if (end.status !== 'cancelled' || cancelling) await input.delivery?.atBoundary()
      if (steerFailure) throw steerFailure
      if (end.status === 'cancelled' && !pendingSteers.length) throw new TurnStopped()
      if (!pendingSteers.length) {
        loopDone = true
        return { text: progress.text, interrupted: false, ...(progress.usage ? { usage: progress.usage } : {}) }
      }
      carried = pendingSteers.splice(0)
      prompt = carried.map((entry) => entry.text).join('\n')
      // The run a steer becomes carries its images.
      images = (await stoppable(prepareSteerImages(input.prepareImages, carried.flatMap((entry) => entry.images ?? [])), stop)).map((image) => ({ data: image.data, mimeType: image.mimeType }))
    }
    } finally {
      loopDone = true
      unregister?.()
    }
  }

  closeAll(): void {
    for (const threadId of [...this.live.keys()]) this.closeLive(threadId)
  }

  stop(): void {
    this.stopped = true
    this.clearLiveTimers()
    this.live.clear()
    this.closedAfterTurn.clear()
    this.options.host.stop()
  }
}

function addUsage(total: CursorUsage | undefined, next: CursorUsage): CursorUsage {
  if (!total) return { ...next }
  return {
    inputTokens: total.inputTokens + next.inputTokens,
    outputTokens: total.outputTokens + next.outputTokens,
    cacheReadTokens: total.cacheReadTokens + next.cacheReadTokens,
    cacheWriteTokens: total.cacheWriteTokens + next.cacheWriteTokens
  }
}
