import { splitMcpName } from '../../../shared/harness/mcpNames'
import { v4 as uuidv4 } from 'uuid'
import {
  ACTIVITY_CHECKPOINT_MS,
  BACKGROUND_SUMMARY,
  INTERRUPTED_SUMMARY,
  activityFromToolCall,
  applyToolResult,
  capRecord,
  mergeActivityPatch,
  normalizeToolName,
  type ActivityInterruptedBy,
  type ActivityPatch,
  type ActivityStatus,
  type AgentActivityItem
} from '../../../shared/agentActivity'
import { isQuestionAskTool, isRelayedResult, RELAYED_RESULT_KEPT } from '../../../shared/ownerRelay'
import { subagentToolName } from '../../../shared/subagentTools'
import { parseProviderToolCall } from '../../../shared/toolCallDisplay'
import type { ChatMessage, TurnPhase } from '../../../shared/types'
import { mousseServerToolOf } from '../mcp/attachment'
import { stopCost, WAIT_TOOL_NAMES } from '../tools/idempotency'
import type {
  StreamingLlmTextEvent,
  StreamingLlmThinkingEvent,
  StreamingLlmToolEvent
} from '../../harness/turnEvents'

/**
 * Where an assembler keeps its open-message bookkeeping. The orchestrator's `ThreadSession`
 * already carries these fields, so the assembler works on them in place and its other readers
 * keep working.
 */
export interface TranscriptStreamState {
  activeAssistantMessageId: string | null
  activeThinkingMessageId: string | null
  /** Provider tool call id → timeline message id, for calls still running. */
  activeToolCallMessageIds: Map<string, string>
  /**
   * Provider tool call id → timeline message id for every call of the turn, finished ones too, so a
   * child that starts after its parent completed still finds the parent's row. Cleared on `reset()`.
   */
  callToMessage?: Map<string, string>
  /** `replace` mode: the reply most recently completed by a `complete` text event. */
  lastCompletedAssistantMessageId?: string | null
  lastCompletedAssistantContent?: string
  /** `append` mode: text of the completed segments of the open reply. */
  assistantStreamBase?: string
}

/** Transcript and stream operations the assembler drives; the owner keeps the transcript. */
export interface TranscriptHooks {
  getMessage(id: string): ChatMessage | undefined
  /** Appends to the transcript; does not emit. */
  addMessage(message: ChatMessage): void
  /** Replaces the message with the same id; does not emit. */
  updateMessage(message: ChatMessage): void
  /** Removes the message and resynchronises observers and storage. */
  removeMessage(id: string): void
  emitAdded(message: ChatMessage): void
  emitUpdated(message: ChatMessage): void
  /** `force` writes now; otherwise the owner may debounce. */
  persist(force: boolean): void
  /** The Run Engine run the current turn executes, stamped on each activity item. */
  currentRunId?(): string | undefined
  /** The reply's text is whole: its last streamed update went out, or the turn's end rewrote it. */
  replyClosed?(id: string): void
  /** `blockedOnWait`: every running tool call is a wait tool (see `WAIT_TOOL_NAMES`). */
  setPhase(phase: TurnPhase, patch?: { activeMessageId?: string; blockedOnWait?: boolean }): void
}

/** A wait tool (`WAIT_TOOL_NAMES`), by its own name or as the Mousse MCP server's tool. */
function isWaitTool(name: string): boolean {
  const served = mousseServerToolOf(name)
  return WAIT_TOOL_NAMES.has(served?.server === 'mousse' ? served.tool : name)
}

/** A foreground call a held steer waits for (`TranscriptAssembler.foregroundTools`). */
export interface ForegroundTool {
  /** The provider's id for the call. */
  callId: string
  /** The tool's display name: `Bash`, `Write`, an MCP tool's own name. */
  toolName: string
  /** The first line of what it runs or touches (a command, a path), when known. */
  detail?: string
  /** It only reads or only waits (`stopCost`): a person's steer may stop it to go in now. */
  safeToStop?: true
}

/** How the cut note names a call: its tool, and what it runs or touches when known (`Bash (npm test)`). */
export function steerCallLabel(call: Pick<ForegroundTool, 'toolName' | 'detail'>): string {
  const detail = call.detail?.trim()
  return detail ? `${call.toolName} (${detail.length > 80 ? `${detail.slice(0, 77)}...` : detail})` : call.toolName
}

function toolNameOf(message: ChatMessage): string {
  return message.activity?.toolName ?? message.toolCall?.toolName ?? message.toolCall?.title ?? ''
}

/** An MCP tool's own name as a window shows it: `create_issue` reads "Create Issue". */
function mcpDisplayName(tool: string): string {
  return tool.replace(/_/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase()).trim() || 'tool'
}

/**
 * The name a window's progress line gives a call ("Running Bash…", from the row's card type), so the Steer block's
 * "Waits for …" names the same call the same way, whatever the provider calls the tool (Codex's `shell` is a command,
 * so "Bash"). Kept in step with `activityPart`/`toolPart` (`mousseToUI.ts`) and `toolProgress` (`turn-progress.tsx`).
 */
function shownToolName(message: ChatMessage): string {
  const activity = message.activity
  switch (activity?.kind) {
    case 'command':
      return 'Bash'
    case 'file_change':
      return activity.changes.length > 0 && activity.changes.every((change) => change.change === 'add') ? 'Write' : 'Edit'
    case 'search':
      return activity.scope === 'code' ? 'Grep' : 'Glob'
    case 'web_search':
      return 'WebSearch'
    case 'subagent':
      // The line reads "Running subagent…".
      return 'subagent'
  }
  const raw = toolNameOf(message)
  const mcp = splitMcpName(raw)
  if (mcp) return mcpDisplayName(mcp.tool)
  // A provider that names the server apart (Codex): `server` with the tool's own name.
  if (activity?.kind === 'generic' && activity.server) return mcpDisplayName(raw)
  if (!raw) return 'tool'
  if (subagentToolName(raw, message.toolCall?.input)) return 'subagent'
  const name = normalizeToolName(raw)
  return name === 'Generic' || name === 'Mcp' ? 'tool' : name
}

/** The call only reads or only waits (`stopCost`): stopping it leaves nothing half-done. */
function safeToStop(message: ChatMessage): boolean {
  const activity = message.activity
  const input = message.toolCall?.input ?? (activity?.kind === 'generic' ? activity.input : undefined)
  return stopCost({
    toolName: toolNameOf(message),
    ...(activity ? { kind: activity.kind } : {}),
    ...(activity?.kind === 'command' ? { command: activity.command } : {}),
    ...(activity?.kind === 'generic' && activity.server ? { server: activity.server } : {}),
    ...(input !== undefined ? { input } : {})
  }) !== 'acts'
}

/** A subagent call (Claude's Task or Agent, Mousse's subagent tools) or a call that runs in the background. */
function isBackgroundOrSubagent(message: ChatMessage): boolean {
  return isNativeSubagentOrBackground(message) || subagentToolName(toolNameOf(message), message.toolCall?.input) !== null
}

/** A runtime's own subagent (Claude Code's `Agent`, a Codex helper) or a background call; not Mousse's subagent tools. */
function isNativeSubagentOrBackground(message: ChatMessage): boolean {
  const activity = message.activity
  if (activity?.kind === 'subagent') return true
  return Boolean(activity && 'background' in activity && activity.background === true)
}

/**
 * The row's parent chain reaches a subagent call or a background call: windows draw it nested under that call, never
 * at the turn's top level. A chain that cannot be resolved counts as not nested.
 */
export function nestedUnderSubagentOrBackground(message: ChatMessage, getMessage: (id: string) => ChatMessage | undefined): boolean {
  const seen = new Set<string>([message.id])
  let parentId = message.activity?.parentId
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId)
    const parent = getMessage(parentId)
    if (!parent) return false
    if (isBackgroundOrSubagent(parent)) return true
    parentId = parent.activity?.parentId
  }
  return false
}

const DETAIL_CHARS = 120

function firstLine(text: string | undefined): string | undefined {
  const line = text?.trim().split('\n')[0]?.trim()
  if (!line) return undefined
  return line.length > DETAIL_CHARS ? `${line.slice(0, DETAIL_CHARS - 1)}…` : line
}

/** What a call runs or touches, in one line: a command, a file, a query. */
function activityDetail(activity: AgentActivityItem | undefined): string | undefined {
  switch (activity?.kind) {
    case 'command':
      return firstLine(activity.command)
    case 'file_change':
      return firstLine(activity.changes[0]?.path)
    case 'search':
    case 'web_search':
      return firstLine(activity.query)
    case 'subagent':
      return firstLine(activity.description)
    default:
      return undefined
  }
}

/**
 * How a text event's `content` relates to the open reply. `replace`: each delta and `complete`
 * carries the whole reply so far (pi loop, vendor runtimes); `complete` closes the reply.
 * `append`: content is relative to the text of earlier completed segments, and `complete` only
 * folds the segment into that base; the owner closes the reply after the turn.
 */
export type TranscriptTextMode = 'replace' | 'append'

/** A running item's output reaches clients at most this often. */
const ACTIVITY_EMIT_MS = 100

/**
 * Streamed reply and thinking text reaches clients at most this often per message: the first delta
 * goes out at once, later ones within the window are folded into one update at its end. Providers
 * send deltas unevenly, often hundreds a second; clients redraw the reply about 20 times a second.
 */
export const TEXT_EMIT_MS = 50

/** Emit and save bookkeeping of one running item. */
interface ItemStream {
  lastEmit: number
  lastCheckpoint: number
  timer?: ReturnType<typeof setTimeout>
}

/** Emit bookkeeping of one streaming reply or thinking message. */
interface TextStream {
  lastEmit: number
  timer?: ReturnType<typeof setTimeout>
}

/** A provider patch without the fields the assembler decides: identity, status and timestamps. */
function withoutOutcome(patch: ActivityPatch): ActivityPatch {
  const {
    id: _id,
    callId: _callId,
    parentId: _parentId,
    runId: _runId,
    status: _status,
    interruptedBy: _by,
    startedAt: _startedAt,
    endedAt: _endedAt,
    ...rest
  } = patch
  return rest as ActivityPatch
}

/**
 * An item whose call ended without a result. A settled turn's backgrounded subagent or launched workflow and open
 * plan (`no_result` only) are done: the first two handed their work off, the last has no completion event.
 * Stop and a restart always win, so they stay interrupted and a restart note can still name them.
 */
function settleInterrupted(item: AgentActivityItem, by: ActivityInterruptedBy, summary: string, endedAt: string): AgentActivityItem {
  const { interruptedBy: _by, ...rest } = item
  if (by === 'no_result' && ((item.kind === 'subagent' && item.background) || (item.kind === 'agent_workflow' && item.dir))) {
    return { ...rest, status: 'done', summary: BACKGROUND_SUMMARY, endedAt } as AgentActivityItem
  }
  if (by === 'no_result' && item.kind === 'plan') return { ...rest, status: 'done', endedAt } as AgentActivityItem
  return { ...rest, status: 'interrupted', interruptedBy: by, summary, endedAt } as AgentActivityItem
}

/**
 * What of a turn's whole reply `text` the rows in `shown` (their text, in order) do not hold yet:
 * the text after the last of them, without leading whitespace. All of `text` when one of them is
 * not in it, in that order.
 */
export function unshownReplyText(text: string, shown: readonly string[]): string {
  let rest = text
  for (const content of shown) {
    const part = content.trim()
    if (!part) continue
    const at = rest.indexOf(part)
    if (at === -1) return text
    rest = rest.slice(at + part.length)
  }
  return shown.length ? rest.replace(/^\s+/, '') : text
}

/**
 * What a stopped turn hands back as its reply: the text of its open reply. Only a bot's work cut because it ran out of
 * room (`outOfRoom`) right after a tool call, with none open, hands back the reply it finished last in this turn: that is
 * what it had, and its owner sees it with the ask. Every other stop (a chat's wall, a reload, the owner's Stop) hands back
 * only its open reply, as before.
 */
export function stoppedReplyText(open: string, closed: readonly string[], outOfRoom: boolean): string {
  return outOfRoom && !open ? (closed.at(-1) ?? '').trim() : open
}

/**
 * Turns streamed text, thinking and tool events into `ChatMessage` mutations (SPEC §13.4 shared
 * builders): one assistant reply row per stretch of text (a tool call ends one in `replace` mode),
 * one thinking message at a time, and one timeline message per tool call, with the turn phase
 * following the stream.
 */
export class TranscriptAssembler {
  /** The `blockedOnWait` last published with `tool_running`. */
  private blockedOnWait = false
  /** Open calls whose arguments the model still writes (`StreamingLlmToolEvent.writing`), by the provider's id. */
  private readonly writingCalls = new Set<string>()
  /** Reply rows a `complete` text event closed this turn, oldest first. Cleared on `reset()`. */
  private readonly closedReplyIds: string[] = []
  /** A call started after the last reply row closed: that row was a note before the call. */
  private callAfterReply = false
  private readonly callToMessage: Map<string, string>
  private readonly streams = new Map<string, ItemStream>()
  private readonly textStreams = new Map<string, TextStream>()

  constructor(
    private readonly hooks: TranscriptHooks,
    private readonly state: TranscriptStreamState,
    private readonly mode: TranscriptTextMode = 'replace'
  ) {
    this.callToMessage = state.callToMessage ?? new Map()
  }

  /**
   * Forgets the previous turn's open messages (the messages themselves stay). A call still open
   * is closed as stopped first, so no item outlives its turn.
   */
  reset(): void {
    this.flushText()
    this.textStreams.clear()
    this.closeOpenTools('stop')
    this.callToMessage.clear()
    this.closedReplyIds.length = 0
    this.callAfterReply = false
    this.state.activeToolCallMessageIds.clear()
    this.writingCalls.clear()
    this.blockedOnWait = false
    this.state.activeThinkingMessageId = null
    this.state.activeAssistantMessageId = null
    this.state.lastCompletedAssistantMessageId = null
    this.state.lastCompletedAssistantContent = ''
    if (this.mode === 'append') this.state.assistantStreamBase = ''
  }

  text(event: StreamingLlmTextEvent): void {
    if (event.phase === 'start') {
      if (!this.state.activeAssistantMessageId) {
        const message = this.startAssistant()
        this.state.activeAssistantMessageId = message.id
        if (this.mode === 'append') this.state.assistantStreamBase = ''
      }
      return
    }
    const messageId = this.state.activeAssistantMessageId
    if (!messageId) return
    if (this.mode === 'append') {
      const combined = (this.state.assistantStreamBase ?? '') + event.content
      if (event.phase === 'complete') this.state.assistantStreamBase = combined
      this.updateAssistant(messageId, combined, true)
      return
    }
    if (event.phase === 'delta') {
      this.updateAssistant(messageId, event.content, true)
      return
    }
    // Its text was taken back (`CumulativeStream.rewind`): no row to keep.
    if (!event.content && this.abandonAssistant('', true)) return
    this.updateAssistant(messageId, event.content, false)
    this.state.lastCompletedAssistantMessageId = messageId
    this.state.lastCompletedAssistantContent = event.content
    this.state.activeAssistantMessageId = null
    if (this.closedReplyIds.at(-1) !== messageId) this.closedReplyIds.push(messageId)
    this.callAfterReply = false
  }

  /** The reply rows a `complete` closed this turn, oldest first (a row since removed is left out). */
  closedReplies(): ChatMessage[] {
    return this.closedReplyIds.flatMap((id) => {
      const message = this.hooks.getMessage(id)
      return message ? [message] : []
    })
  }

  /**
   * The reply the turn had written when it read a steer (the steer's read closes the open row first): the last row
   * closed, unless a call started after it, which makes that row a note before the call.
   */
  replyBeforeSteer(): ChatMessage | undefined {
    return this.callAfterReply ? undefined : this.closedReplies().at(-1)
  }

  thinking(event: StreamingLlmThinkingEvent): void {
    if (event.phase === 'start') {
      const message: ChatMessage = {
        id: uuidv4(),
        role: 'system',
        kind: 'thinking',
        content: '',
        timestamp: new Date().toISOString(),
        thinking: { content: '', status: 'processing' }
      }
      this.add(message)
      this.state.activeThinkingMessageId = message.id
      this.hooks.setPhase('thinking')
      return
    }
    const messageId = this.state.activeThinkingMessageId
    if (!messageId) return
    const status = event.phase === 'complete' ? 'complete' : 'processing'
    this.updateThinking(messageId, event.content, status)
    if (status === 'complete') this.state.activeThinkingMessageId = null
  }

  tool(event: StreamingLlmToolEvent): void {
    // Text streamed before the call reaches clients before the call does.
    this.flushText()
    // Build tools render as MCP calls in the timeline.
    const kind =
      event.kind === 'build_tool_call'
        ? 'mcp_tool_call'
        : event.kind === 'build_tool_result'
          ? 'mcp_tool_result'
          : event.kind

    if (event.phase === 'start' && event.callId) {
      // A runtime that learns a running call's arguments after it started repeats the start with
      // them: that fills in the call's row, it does not open another.
      const openId = this.state.activeToolCallMessageIds.get(event.callId)
      const open = openId ? this.hooks.getMessage(openId) : undefined
      if (open?.toolCall && this.writingCalls.has(event.callId)) {
        // Restated: more is known of the call, or it is written and counts from now.
        if (!event.writing) this.writingCalls.delete(event.callId)
        const parsed = parseProviderToolCall(event)
        const written: ChatMessage = { ...open, toolCall: this.startToolCall(event, parsed), activity: this.startItem(open.id, event, parsed) }
        this.callAfterReply = true
        this.hooks.updateMessage(written)
        this.hooks.emitUpdated(written)
        this.hooks.persist(false)
        this.setToolPhase()
        return
      }
      if (open?.toolCall && (event.input || event.activity || event.parentCallId)) {
        this.refillOpenTool(open, event)
        return
      }
      const parsed = parseProviderToolCall(event)
      const message = this.addTimeline(kind, this.startToolCall(event, parsed), (id) => this.startItem(id, event, parsed))
      this.callAfterReply = true
      if (event.writing) this.writingCalls.add(event.callId)
      this.state.activeToolCallMessageIds.set(event.callId, message.id)
      this.callToMessage.set(event.callId, message.id)
      this.streams.set(message.id, { lastEmit: Date.now(), lastCheckpoint: Date.now() })
      this.setToolPhase()
      return
    }

    if (event.phase === 'update') {
      this.updateTool(event)
      return
    }

    if (event.phase === 'complete' && event.callId) {
      this.writingCalls.delete(event.callId)
      const messageId = this.state.activeToolCallMessageIds.get(event.callId)
      if (messageId) {
        const existing = this.hooks.getMessage(messageId)
        if (existing?.activity) {
          const parsed = parseProviderToolCall(event)
          const item = this.finishItem(existing.activity, event)
          const updated: ChatMessage = {
            ...existing,
            activity: item,
            toolCall: this.completeToolCall(event, parsed, existing.toolCall)
          }
          this.endStream(messageId)
          this.hooks.updateMessage(updated)
          this.hooks.emitUpdated(updated)
          this.hooks.persist(true)
        }
        this.state.activeToolCallMessageIds.delete(event.callId)
        if (this.state.activeToolCallMessageIds.size === 0)
          this.hooks.setPhase(this.state.activeAssistantMessageId ? 'streaming' : 'thinking')
        // A command finishing can leave only wait tools running.
        else if (this.isBlockedOnWait() !== this.blockedOnWait) this.setToolPhase()
        return
      }
      // A repeat of a result, or one that arrives after the turn closed the call, has no row to
      // change: the call already ended, and its row says how.
      if (this.callToMessage.has(event.callId)) return
      // A complete for a call this turn never saw start is recorded as a finished call below.
    }

    const parsed = parseProviderToolCall(event)
    const message = this.addTimeline(kind, this.completeToolCall(event, parsed, undefined), (id) =>
      this.finishItem(this.startItem(id, event, parsed), event)
    )
    if (event.callId) this.callToMessage.set(event.callId, message.id)
  }

  /**
   * Ends every call still running when the turn ended. A call the provider never reported a result
   * for is `interrupted`, never done: `stop` (the user stopped the turn or it failed), `no_result`
   * (it settled and this call has no result) or `daemon_restart` (a profile shutdown aborted it).
   */
  closeOpenTools(reason: ActivityInterruptedBy): void {
    this.flushText()
    let changed = false
    for (const messageId of this.state.activeToolCallMessageIds.values()) {
      const existing = this.hooks.getMessage(messageId)
      if (!existing?.activity) continue
      const item = settleInterrupted(existing.activity, reason, INTERRUPTED_SUMMARY[reason], new Date().toISOString())
      const updated: ChatMessage = {
        ...existing,
        activity: item,
        ...(existing.toolCall ? { toolCall: { ...existing.toolCall, status: 'complete' as const } } : {})
      }
      this.hooks.updateMessage(updated)
      this.hooks.emitUpdated(updated)
      changed = true
    }
    for (const messageId of [...this.streams.keys()]) this.endStream(messageId)
    this.state.activeToolCallMessageIds.clear()
    this.writingCalls.clear()
    this.blockedOnWait = false
    if (changed) this.hooks.persist(true)
  }

  /** The row's `toolCall` when a call starts: the short provider strings, never the arguments or a result. */
  private startToolCall(
    event: StreamingLlmToolEvent,
    parsed: { toolName?: string; input?: Record<string, unknown> }
  ): NonNullable<ChatMessage['toolCall']> {
    // A runtime that reports its tool by name (Claude Code, Codex) sends no `Tool:` detail: the name is on its typed fields.
    const named = parsed.toolName ?? event.activity?.toolName
    const toolName = named ?? event.title
    const input = event.input ?? parsed.input
    return {
      title: event.title,
      summary: event.summary,
      details: event.details,
      status: 'processing',
      ...(named ? { toolName: named } : {}),
      // Only a Mousse subagent call keeps its (bounded) record; any other arguments live on the item, capped.
      ...(subagentToolName(toolName, input) && input ? { input } : {})
    }
  }

  private completeToolCall(
    event: StreamingLlmToolEvent,
    parsed: { toolName?: string; input?: Record<string, unknown> },
    existing: ChatMessage['toolCall'] | undefined
  ): NonNullable<ChatMessage['toolCall']> {
    const toolName = parsed.toolName ?? existing?.toolName ?? event.activity?.toolName
    const input = event.input ? { ...existing?.input, ...event.input } : (existing?.input ?? parsed.input)
    const subagent = subagentToolName(toolName ?? event.title, input)
    return {
      title: event.title,
      summary: event.summary,
      details: event.details,
      status: 'complete',
      // Preserve start-phase args: complete events carry result text, not args JSON.
      ...(toolName ? { toolName } : {}),
      ...(subagent && input ? { input } : {})
    }
  }

  /** The item of a call that has just started: the provider's typed fields over what the name and arguments say. */
  private startItem(
    id: string,
    event: StreamingLlmToolEvent,
    parsed: { toolName?: string; input?: Record<string, unknown> }
  ): AgentActivityItem {
    const toolName = event.activity?.toolName ?? parsed.toolName ?? event.title
    const server = event.details.find((detail) => detail.startsWith('Server:'))?.slice('Server:'.length).trim().split(/\s+/)[0]
    const startedAt = new Date().toISOString()
    const draft = activityFromToolCall({ toolName, input: event.input ?? parsed.input, startedAt, ...(server ? { server } : {}) })
    const runId = this.hooks.currentRunId?.()
    const parentId = event.parentCallId ? this.callToMessage.get(event.parentCallId) : undefined
    const item = {
      ...draft,
      id,
      callId: event.callId ?? id,
      status: 'running' as const,
      ...(parentId ? { parentId } : {}),
      ...(runId ? { runId } : {})
    } as AgentActivityItem
    return event.activity ? this.keptOutput({ ...mergeActivityPatch(item, withoutOutcome(event.activity)), status: 'running' }) : item
  }

  /** A repeated start of a running call: its arguments or typed fields arrived after it started. */
  private refillOpenTool(open: ChatMessage, event: StreamingLlmToolEvent): void {
    let activity = open.activity
    if (activity && event.activity) activity = this.keptOutput(mergeActivityPatch(activity, withoutOutcome(event.activity)))
    if (activity && event.input && activity.kind === 'generic' && !event.activity?.input) {
      activity = { ...activity, input: capRecord({ ...activity.input, ...event.input }) }
    }
    // A parent the provider only names on a repeated start.
    const parentId = activity && !activity.parentId && event.parentCallId ? this.callToMessage.get(event.parentCallId) : undefined
    if (activity && parentId && parentId !== activity.id) activity = { ...activity, parentId }
    const toolName = open.toolCall?.toolName ?? open.activity?.toolName ?? open.toolCall?.title ?? ''
    const keepsInput = !activity || subagentToolName(toolName, event.input ?? open.toolCall?.input) !== null
    const updated: ChatMessage = {
      ...open,
      ...(activity ? { activity } : {}),
      ...(event.input && keepsInput && open.toolCall
        ? { toolCall: { ...open.toolCall, input: { ...open.toolCall.input, ...event.input } } }
        : {})
    }
    this.hooks.updateMessage(updated)
    this.hooks.emitUpdated(updated)
    this.hooks.persist(false)
  }

  /** Streamed output or changed fields of a running call: kept in memory, emitted and saved at most every so often. */
  private updateTool(event: StreamingLlmToolEvent): void {
    const messageId = event.callId ? this.state.activeToolCallMessageIds.get(event.callId) : undefined
    const existing = messageId ? this.hooks.getMessage(messageId) : undefined
    if (!messageId || !existing?.activity || !event.activity) return
    const activity = this.keptOutput(mergeActivityPatch(existing.activity, withoutOutcome(event.activity), 'append'))
    const updated: ChatMessage = { ...existing, activity }
    this.hooks.updateMessage(updated)
    const stream = this.streams.get(messageId) ?? { lastEmit: 0, lastCheckpoint: Date.now() }
    this.streams.set(messageId, stream)
    const now = Date.now()
    if (now - stream.lastEmit >= ACTIVITY_EMIT_MS) {
      stream.lastEmit = now
      this.hooks.emitUpdated(updated)
    } else if (!stream.timer) {
      stream.timer = setTimeout(() => {
        stream.timer = undefined
        stream.lastEmit = Date.now()
        const latest = this.hooks.getMessage(messageId)
        if (latest) this.hooks.emitUpdated(latest)
      }, ACTIVITY_EMIT_MS - (now - stream.lastEmit))
      stream.timer.unref?.()
    }
    // A running item is rewritten with the whole thread file, so it checkpoints, not per delta.
    if (now - stream.lastCheckpoint >= ACTIVITY_CHECKPOINT_MS) {
      stream.lastCheckpoint = now
      this.hooks.persist(false)
    }
  }

  private endStream(messageId: string): void {
    const stream = this.streams.get(messageId)
    if (stream?.timer) clearTimeout(stream.timer)
    this.streams.delete(messageId)
  }

  /**
   * The rows of Mousse's `question_ask` calls whose result was known as relayed while it streamed, by row id: what
   * streams into them after (the answers) is never kept either. Known by this call's own row, never by its text.
   */
  private readonly relayedRows = new Set<string>()

  /**
   * An item as the thread keeps it: an owner's answer a bot relayed (a relayed result of Mousse's `question_ask`) is kept
   * in its answered row only, where Forget reaches it, never in a tool row's output (docs/plans/owner-answer-relay.md).
   */
  private keptOutput<T extends AgentActivityItem>(item: T): T {
    if (!('output' in item) || typeof item.output !== 'string' || !isQuestionAskTool(item.toolName)) return item
    if (!this.relayedRows.has(item.id)) {
      if (!isRelayedResult(item.output)) return item
      this.relayedRows.add(item.id)
    }
    if (item.output === RELAYED_RESULT_KEPT) return item
    const { outputBytes: _bytes, outputTruncated: _truncated, ...rest } = item as T & { outputBytes?: number; outputTruncated?: boolean }
    return { ...rest, output: RELAYED_RESULT_KEPT } as unknown as T
  }

  /** The item once its call reported a result (or was closed by its provider). */
  private finishItem(started: AgentActivityItem, event: StreamingLlmToolEvent): AgentActivityItem {
    const patch = event.activity
    const endedAt = new Date().toISOString()
    // A closer's summary goes through `settleInterrupted`, which may turn the item into done.
    const folded = patch && patch.status === 'interrupted' ? { ...withoutOutcome(patch), summary: undefined } : patch && withoutOutcome(patch)
    let item = folded ? mergeActivityPatch(started, folded) : started
    const failed = /returned an error/i.test(event.summary ?? '')
    if (event.response !== undefined && patch?.output === undefined) {
      item = applyToolResult(item, { response: event.response, failed })
    }
    if (event.input && item.kind === 'generic' && !patch?.input) {
      item = { ...item, input: capRecord({ ...item.input, ...event.input }) }
    }
    item = this.keptOutput(item)
    // The call has ended: nothing more streams into its row.
    this.relayedRows.delete(item.id)
    if (patch?.status === 'interrupted') {
      const by = patch.interruptedBy ?? 'stop'
      return settleInterrupted(item, by, patch.summary ?? INTERRUPTED_SUMMARY[by], endedAt)
    }
    const status: ActivityStatus = patch?.status === 'done' || patch?.status === 'failed' ? patch.status : failed ? 'failed' : 'done'
    const { interruptedBy: _interruptedBy, ...rest } = item
    return { ...rest, status, endedAt, ...(patch?.summary ? { summary: patch.summary } : {}) } as AgentActivityItem
  }

  /** Opens an empty streaming assistant reply and moves the turn to `streaming`. */
  startAssistant(): ChatMessage {
    const message: ChatMessage = {
      id: uuidv4(),
      role: 'assistant',
      content: '',
      timestamp: new Date().toISOString(),
      streaming: true
    }
    this.add(message)
    this.hooks.setPhase('streaming', { activeMessageId: message.id })
    return message
  }

  /** Rewrites an assistant reply; a non-streaming update is persisted at once and records when the reply ended. */
  updateAssistant(
    messageId: string,
    content: string,
    streaming: boolean,
    responseMetadata?: ChatMessage['responseMetadata'],
    incomplete?: boolean
  ): void {
    const existing = this.hooks.getMessage(messageId)
    if (!existing) return
    const updated: ChatMessage = {
      ...existing,
      content,
      streaming,
      ...(responseMetadata ? { responseMetadata } : {}),
      ...(incomplete ? { incomplete: true } : {}),
      ...(streaming ? {} : { completedAt: new Date().toISOString() })
    }
    this.hooks.updateMessage(updated)
    this.emitText(updated, streaming)
    this.hooks.persist(!streaming)
    if (!streaming) this.hooks.replyClosed?.(messageId)
  }

  /**
   * Sends every text update still held back by the coalescing window now, so it reaches clients
   * before whatever is emitted next. The assembler calls it before each of its other emits (a new
   * message, a tool event, a final reply or thinking update), from `closeOpenTools`, which the
   * owner calls when a turn ends, and from `reset`.
   */
  flushText(): void {
    for (const [messageId, stream] of this.textStreams) {
      if (!stream.timer) continue
      clearTimeout(stream.timer)
      stream.timer = undefined
      stream.lastEmit = Date.now()
      const latest = this.hooks.getMessage(messageId)
      if (latest) this.hooks.emitUpdated(latest)
    }
  }

  /**
   * Emits a reply or thinking update. A streaming one goes out at once when the message has not
   * been sent for `TEXT_EMIT_MS`, otherwise once at the end of that window with the message as it
   * is then. A final one goes out at once, after any other held-back text.
   */
  private emitText(message: ChatMessage, streaming: boolean): void {
    if (!streaming) {
      const stream = this.textStreams.get(message.id)
      if (stream?.timer) clearTimeout(stream.timer)
      this.textStreams.delete(message.id)
      this.flushText()
      this.hooks.emitUpdated(message)
      return
    }
    const now = Date.now()
    let stream = this.textStreams.get(message.id)
    if (!stream) {
      stream = { lastEmit: 0 }
      this.textStreams.set(message.id, stream)
    }
    if (stream.timer) return
    const wait = TEXT_EMIT_MS - (now - stream.lastEmit)
    if (wait <= 0) {
      stream.lastEmit = now
      this.hooks.emitUpdated(message)
      return
    }
    const held = stream
    held.timer = setTimeout(() => {
      held.timer = undefined
      held.lastEmit = Date.now()
      const latest = this.hooks.getMessage(message.id)
      if (latest) this.hooks.emitUpdated(latest)
    }, wait)
    held.timer.unref?.()
  }

  /** Content of the open assistant reply, or undefined when none is open. */
  openAssistantContent(): string | undefined {
    const messageId = this.state.activeAssistantMessageId
    return messageId ? (this.hooks.getMessage(messageId)?.content ?? '') : undefined
  }

  /**
   * After a failed or stopped turn: keeps the open reply as an incomplete `content`, or removes it
   * when `content` is empty and `removeWhenEmpty`. Returns false when no reply was open.
   */
  abandonAssistant(content: string, removeWhenEmpty: boolean): boolean {
    const messageId = this.state.activeAssistantMessageId
    if (!messageId) return false
    if (!content && removeWhenEmpty) this.hooks.removeMessage(messageId)
    else this.updateAssistant(messageId, content, false, undefined, true)
    this.state.activeAssistantMessageId = null
    return true
  }

  /** After the turn: completes a thinking message the stream left processing. */
  closeThinking(): void {
    const messageId = this.state.activeThinkingMessageId
    if (!messageId) return
    const message = this.hooks.getMessage(messageId)
    if (message?.thinking?.status === 'processing')
      this.updateThinking(messageId, message.thinking.content, 'complete')
    this.state.activeThinkingMessageId = null
  }

  /**
   * The turn's own calls that are announced or running and whose result the turn waits for, oldest first
   * (docs/design/steer-and-interruptions.md §0, §2.2). Left out: a call a person is asked about
   * (`waitingOnPerson`, the provider's call ids), a background call, a subagent call (unless the provider could not
   * move it to the background: `notMovable`), a wait-only tool, and every call whose parent chain reaches a subagent
   * or background call. A call whose parent cannot be found counts as the turn's own: it may hold, never cut.
   *
   * `asksPerson`: while the thread has a question pending that no provider call reported (`waitingOnPerson` only knows
   * the provider's own approvals and questions), the calls that may be the one asking it: Mousse's own tools that ask
   * the person (`question_ask`, an approval). Such a call is left out: the steer waits for the person's answer instead
   * (`SteerHold` `asking`), as for the provider's own questions.
   */
  foregroundTools(waitingOnPerson: ReadonlySet<string> = new Set(), asksPerson?: (toolName: string) => boolean): ForegroundTool[] {
    const tools: ForegroundTool[] = []
    for (const [callId, messageId] of this.state.activeToolCallMessageIds) {
      // Nothing runs while the call is written: a steer cuts in as it does in text.
      if (waitingOnPerson.has(callId) || this.writingCalls.has(callId)) continue
      const message = this.hooks.getMessage(messageId)
      if (!message || !this.ownsForeground(message)) continue
      const toolName = toolNameOf(message)
      if (asksPerson?.(toolName)) continue
      const detail = activityDetail(message.activity)
      tools.push({ callId, toolName: shownToolName(message), ...(detail ? { detail } : {}), ...(safeToStop(message) ? { safeToStop: true as const } : {}) })
    }
    return tools
  }

  /**
   * Whether one of the turn's own open calls (never one under a subagent or a background call) may be the one asking
   * the person a question that is pending (`asksPerson`, the same test `foregroundTools` leaves such calls out by). A
   * question a subagent's call asks does not count: the turn's own work goes on without its answer, and a steer must
   * not answer it.
   */
  ownCallMayAsk(asksPerson: (toolName: string) => boolean): boolean {
    for (const messageId of this.state.activeToolCallMessageIds.values()) {
      const message = this.hooks.getMessage(messageId)
      if (message && this.ownsForeground(message) && asksPerson(toolNameOf(message))) return true
    }
    return false
  }

  /**
   * Whether `callId` is one of the turn's own foreground calls (open or ended): its events restart a held steer's
   * release window (§2.3); a subagent's, a background call's or a wait tool's do not. A call with no row counts.
   */
  ownsForegroundCall(callId: string | undefined): boolean {
    if (!callId) return true
    const messageId = this.state.activeToolCallMessageIds.get(callId) ?? this.callToMessage.get(callId)
    const message = messageId ? this.hooks.getMessage(messageId) : undefined
    return !message || this.ownsForeground(message)
  }

  /**
   * The turn's own open calls a cut would end, by name: its foreground calls and the waits (`thread_wait`) that do not
   * hold a steer. A steer that cuts in names them to the model, so a call ended by the cut never reads as declined.
   */
  openCalls(waitingOnPerson: ReadonlySet<string> = new Set(), asksPerson?: (toolName: string) => boolean): ForegroundTool[] {
    const calls: ForegroundTool[] = []
    for (const [callId, messageId] of this.state.activeToolCallMessageIds) {
      // A call a person is asked about is answered by the steer: it is not stopped by it.
      if (waitingOnPerson.has(callId) || this.writingCalls.has(callId)) continue
      const message = this.hooks.getMessage(messageId)
      if (!message || !this.ownsForeground(message, { waits: true })) continue
      if (asksPerson?.(toolNameOf(message))) continue
      const detail = activityDetail(message.activity)
      calls.push({ callId, toolName: shownToolName(message), ...(detail ? { detail } : {}) })
    }
    return calls
  }

  /** A call of the turn, open or ended, as the cut note names it (`steerCutNote`); undefined for an unknown call. */
  callLabel(callId: string): string | undefined {
    const messageId = this.state.activeToolCallMessageIds.get(callId) ?? this.callToMessage.get(callId)
    const message = messageId ? this.hooks.getMessage(messageId) : undefined
    return message ? steerCallLabel({ toolName: shownToolName(message), detail: activityDetail(message.activity) }) : undefined
  }

  /**
   * The call is the turn's own foreground call: not excluded itself, and no subagent or background call above it.
   * Mousse's own subagent tools (`thread_create` with `kind: subagent`, `delegate_task`) are calls like any other: they
   * return at once, and the runtime cancels one a steer cuts into. Only a native subagent (Claude Code's `Agent`, a
   * Codex helper) or a background call is left out: it is moved to the background, or keeps running, when a steer goes in.
   */
  private ownsForeground(message: ChatMessage, opts: { waits?: boolean } = {}): boolean {
    if (isNativeSubagentOrBackground(message) && !message.activity?.notMovable) return false
    if (!opts.waits && isWaitTool(toolNameOf(message))) return false
    // A plan row (Codex's `turn/plan/updated`) stays open for the whole provider turn, and nothing runs in it.
    if (message.activity?.kind === 'plan') return false
    const seen = new Set<string>([message.id])
    let parentId = message.activity?.parentId
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId)
      const parent = this.hooks.getMessage(parentId)
      // Unresolvable: the call is counted as the turn's own.
      if (!parent) return true
      // A subagent's own calls never hold, whether it runs in the foreground or was moved to the background.
      if (isBackgroundOrSubagent(parent)) return false
      parentId = parent.activity?.parentId
    }
    return true
  }

  private setToolPhase(): void {
    this.blockedOnWait = this.isBlockedOnWait()
    this.hooks.setPhase('tool_running', this.blockedOnWait ? { blockedOnWait: true } : undefined)
  }

  /** True when tool calls are running and every one is a wait tool. */
  private isBlockedOnWait(): boolean {
    if (this.state.activeToolCallMessageIds.size === 0) return false
    for (const messageId of this.state.activeToolCallMessageIds.values()) {
      const message = this.hooks.getMessage(messageId)
      const call = message?.toolCall
      // Vendor runtimes name the tool in the title; the pi loop parses it into `toolName`.
      if (!isWaitTool(message?.activity?.toolName ?? call?.toolName ?? call?.title ?? '')) return false
    }
    return true
  }

  private add(message: ChatMessage): void {
    // Text streamed so far reaches clients before the new message does.
    this.flushText()
    this.hooks.addMessage(message)
    this.hooks.emitAdded(message)
    this.hooks.persist(false)
  }

  private addTimeline(
    kind: NonNullable<ChatMessage['kind']>,
    toolCall: NonNullable<ChatMessage['toolCall']>,
    activity?: (id: string) => AgentActivityItem
  ): ChatMessage {
    const id = uuidv4()
    const message: ChatMessage = {
      id,
      role: 'system',
      kind,
      content: '',
      timestamp: new Date().toISOString(),
      toolCall,
      ...(activity ? { activity: activity(id) } : {})
    }
    this.add(message)
    return message
  }

  private updateThinking(
    messageId: string,
    content: string,
    status: NonNullable<ChatMessage['thinking']>['status']
  ): void {
    const existing = this.hooks.getMessage(messageId)
    if (!existing) return
    const updated: ChatMessage = { ...existing, thinking: { content, status } }
    this.hooks.updateMessage(updated)
    this.emitText(updated, status !== 'complete')
    this.hooks.persist(status === 'complete')
  }
}
