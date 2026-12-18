import type { UIMessage } from 'ai'
import { BACKGROUND_SUMMARY, isAcpSubagentTool, type AgentActivityItem } from '../../../shared/agentActivity'
import type { BackgroundTaskNoticeItem, SubagentState } from '../../../shared/subagents'
import type { ChatMessage } from '../../../shared/types'
import type { SubagentCardModel } from './subagentCards'

/**
 * Subagents a runtime started with its own tool (Claude Code's `Agent`/`Task`), not with Mousse's
 * `delegate_task`. They have no thread of their own: their card stands where the call was made and
 * holds the calls the subagent made. A background agent's row is closed when its turn settles ("in the
 * background") and gets its outcome when the agent reports its end; until then it is working while the
 * thread still has background work.
 */

/** What a native subagent card knows beyond a Mousse card's fields. */
export interface NativeSubagentInfo {
  /** The kind of agent the runtime ran ("Explore", "general-purpose"), when it said. */
  agentType: string | null
  /** The model the call named for it ("sonnet"), when it named one. */
  model: string | null
  /** The runtime's task id, which a continuation's notice names. */
  taskId: string | null
  /** What the agent reported when it ended, as Markdown with its line breaks, clipped by the daemon. */
  result: string | null
  /** The provider reported a launch. Its child session is outside the transcript. */
  acp?: { prompt: string | null; launched: boolean }
}

type Part = { type?: unknown; toolCallId?: unknown; callId?: unknown; state?: unknown; input?: unknown; output?: unknown }

/**
 * Whether a row its turn closed as running in the background may still be going. `true`/`false` when only the
 * thread's state is known; a set when the provider names the background tasks it still runs (task ids or call
 * ids): then only a row it names is still going, whatever turn runs now.
 */
export type NativeBackgroundLive = boolean | ReadonlySet<string>

function stillRunning(part: Pick<Part, 'toolCallId' | 'callId' | 'input'>, live: NativeBackgroundLive): boolean {
  if (typeof live === 'boolean') return live
  const ids = [part.callId, part.toolCallId, record(part.input)?.task_id]
  return ids.some((id) => typeof id === 'string' && live.has(id))
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim() : null
}

/** A report as written: Markdown keeps its line breaks. The one-line row strips it itself. */
function report(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function timeOf(value: unknown): number | null {
  if (!value) return null
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value))
  return Number.isFinite(ms) ? ms : null
}

/** A runtime's own subagent call: `tool-Agent` or `tool-Task` at the top of the transcript, not one a subagent made. */
export function isNativeSubagentPart(part: unknown): part is Part & { toolCallId: string } {
  const value = part as Part | undefined
  return (
    (value?.type === 'tool-Agent' || value?.type === 'tool-Task') &&
    typeof value.toolCallId === 'string' &&
    // Work a subagent started is nested under its root as `<root>:<call>`.
    !value.toolCallId.includes(':')
  )
}

/**
 * The state of a native subagent from its row. `backgroundLive`: the thread still has background work (or
 * a turn running), so a row its turn closed as running in the background is still going.
 */
export function nativeSubagentState(part: Pick<Part, 'state' | 'output' | 'toolCallId' | 'callId' | 'input'>, backgroundLive: NativeBackgroundLive): SubagentState {
  if (part.state === 'output-error') return 'failed'
  if (part.state !== 'output-available') return 'working'
  const output = record(part.output)
  if (output?.interrupted === true) return output.summary === 'Stopped' ? 'stopped' : 'interrupted'
  if (output?.summary === BACKGROUND_SUMMARY) return stillRunning(part, backgroundLive) ? 'working' : 'done'
  return 'done'
}

/**
 * The card of a native subagent call. `live`: the call belongs to the turn running now. `hasCalls`: the
 * subagent has made a call of its own. A live call is still spawning until it has a name (its description or
 * agent type) and the runtime has started its task (a task id, a call of its own, or a result).
 */
export function nativeSubagentModel(
  part: Part & { toolCallId: string },
  createdAt: unknown,
  backgroundLive: NativeBackgroundLive,
  live = false,
  hasCalls = false
): SubagentCardModel {
  const input = record(part.input) ?? {}
  const output = record(part.output)
  const state = nativeSubagentState(part, backgroundLive)
  const summary = report(output?.summary)
  const reported = summary && summary !== BACKGROUND_SUMMARY ? summary : null
  const launched = input.tool_name === 'invoke_subagent' && state === 'done' && !reported
  const agentType = text(input.subagent_type)
  const named = text(input.description) !== null || agentType !== null
  const acp = isAcpSubagentTool(input.tool_name)
  const started = acp || text(input.task_id) !== null || hasCalls || part.state === 'output-available' || part.state === 'output-error'
  const spawning = live && state === 'working' && !(named && started)
  const startedAt = timeOf(output?.startedAt) ?? timeOf(createdAt)
  const duration = typeof output?.totalDurationMs === 'number' && Number.isFinite(output.totalDurationMs) ? output.totalDurationMs : null
  // A background row's end is when its turn settled, not when the agent finished: only its reported duration counts.
  const background = input.run_in_background === true
  const ended = duration !== null && startedAt !== null ? startedAt + duration : background ? null : timeOf(output?.endedAt)
  return {
    toolCallId: part.toolCallId,
    pending: false,
    childThreadId: null,
    delegationId: null,
    title: text(input.description) ?? agentType ?? 'Subagent',
    state: launched ? 'idle' : state,
    provider: text(input.launch_provider),
    model: null,
    continued: false,
    latest: true,
    waitingOn: [],
    exact: true,
    createdAt: startedAt,
    completedAt: state === 'working' ? null : ended,
    ...(state === 'failed' && reported ? { error: reported } : {}),
    ...(spawning ? { spawning: true } : {}),
    native: {
      agentType,
      model: text(input.model),
      taskId: text(input.task_id),
      result: state === 'done' ? reported : null,
      ...(acp ? { acp: { prompt: report(input.prompt), launched } } : {})
    }
  }
}

/**
 * The native subagent cards of a transcript, by the call that started each. `turnActive`: the thread's turn
 * is running, so a call of its last turn may still be spawning.
 */
export function collectNativeSubagentCards(messages: readonly UIMessage[], backgroundLive: NativeBackgroundLive, turnActive = false): Map<string, SubagentCardModel> {
  const cards = new Map<string, SubagentCardModel>()
  // A steer is a user message inside a running turn, not the start of a new one.
  const lastUser = turnActive
    ? messages.reduce((found, message, index) => (message.role === 'user' && !(message.metadata as { steered?: unknown } | undefined)?.steered ? index : found), -1)
    : messages.length
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'assistant') continue
    const parts = message.parts ?? []
    // Work a subagent started is nested under its root as `<root>:<call>`.
    const withCalls = new Set(
      parts.flatMap((part) => {
        const id = (part as Part).toolCallId
        return typeof id === 'string' && id.includes(':') ? [id.slice(0, id.indexOf(':'))] : []
      })
    )
    for (const part of parts) {
      if (!isNativeSubagentPart(part)) continue
      cards.set(
        part.toolCallId,
        nativeSubagentModel(part, (message as { createdAt?: unknown }).createdAt, backgroundLive, index > lastUser, withCalls.has(part.toolCallId))
      )
    }
  }
  return cards
}

/**
 * The background tasks a message reports, read from the structured payload the daemon put on the message
 * that opens a turn the provider started itself. The text, which the model reads, is never parsed.
 */
export function readBackgroundNotice(message: Pick<UIMessage, 'metadata'> | undefined): BackgroundTaskNoticeItem[] | null {
  const raw = (message?.metadata as { backgroundNotice?: unknown } | undefined)?.backgroundNotice
  if (!Array.isArray(raw)) return null
  const items = raw.filter((item): item is BackgroundTaskNoticeItem => Boolean(item) && typeof (item as { taskId?: unknown }).taskId === 'string')
  return items.length > 0 ? items : null
}

/** A background task as a row draws it: `repeats` counts identical rows it stands for (`collapseBackgroundRepeats`). */
export type ShownBackgroundItem = BackgroundTaskNoticeItem & { repeats?: number }

/**
 * Collapse identical background task rows across a turn's notices (the same command, run and finished ten times) into
 * one: the last of them, carrying the count. Returns, per notice, the items it still draws (empty: nothing).
 */
export function collapseBackgroundRepeats(notices: ReadonlyArray<readonly BackgroundTaskNoticeItem[] | null>): Array<ShownBackgroundItem[] | null> {
  const counts = new Map<string, number>()
  const last = new Map<string, string>()
  notices.forEach((items, index) => {
    items?.forEach((item, at) => {
      const name = backgroundNoticeName(item)
      counts.set(name, (counts.get(name) ?? 0) + 1)
      last.set(name, `${index}:${at}`)
    })
  })
  return notices.map((items, index) => {
    if (!items) return null
    const kept: ShownBackgroundItem[] = []
    items.forEach((item, at) => {
      const name = backgroundNoticeName(item)
      if (last.get(name) !== `${index}:${at}`) return
      const repeats = counts.get(name) ?? 1
      kept.push(repeats > 1 ? { ...item, repeats } : item)
    })
    return kept
  })
}

/** One line for a background task the notice reports: its name, or what it was. */
export function backgroundNoticeName(item: BackgroundTaskNoticeItem): string {
  return item.description?.replace(/\s+/g, ' ').trim() || 'Background task'
}

export function nativeSubagentInput(activity: Extract<AgentActivityItem, { kind: 'subagent' }>, provider?: string): Record<string, unknown> {
  return {
    subagent_type: activity.agentType,
    model: activity.model,
    description: activity.description,
    run_in_background: activity.background || undefined,
    task_id: activity.nativeId,
    launch_provider: provider,
    ...(isAcpSubagentTool(activity.toolName) ? { tool_name: activity.toolName, prompt: activity.prompt } : {})
  }
}

type SavedMessage = Pick<ChatMessage, 'id' | 'role' | 'hidden' | 'timestamp' | 'activity' | 'turnId' | 'modelSelection' | 'steered' | 'notSent'>

export function nativeSubagentProviders(messages: readonly SavedMessage[]): Map<string, string> {
  const byTurn = new Map<string, string>()
  const providers = new Map<string, string>()
  let previous: string | undefined
  for (const message of messages) {
    if (message.hidden) continue
    if (message.role === 'user' && !message.steered && !message.notSent && message.modelSelection) {
      previous = message.modelSelection.provider || undefined
      if (message.turnId && previous) byTurn.set(message.turnId, previous)
    }
    if (message.activity?.kind !== 'subagent') continue
    const runId = message.activity.runId ?? message.turnId
    const provider = (runId && byTurn.get(runId)) || previous
    if (provider) providers.set(message.id, provider)
  }
  return providers
}

/**
 * The native subagents a thread's saved messages started, in order, as card models (the call's message id
 * is the card's). Only calls at the top of the conversation: a subagent's own subagent stays under it.
 * `turnActive`: the thread's turn is running, so a subagent of it may still be starting; one that is (no
 * name, or not started yet) is left out, as its card is in the conversation.
 */
export function nativeSubagentsOfMessages(messages: readonly SavedMessage[], backgroundLive: NativeBackgroundLive, turnActive = false): SubagentCardModel[] {
  const out: SubagentCardModel[] = []
  const providers = nativeSubagentProviders(messages)
  // A subagent that made a call of its own has started.
  const withCalls = new Set(messages.flatMap((message) => (message.activity?.parentId ? [message.activity.parentId] : [])))
  for (const message of messages) {
    const activity = message.activity
    if (message.hidden || activity?.kind !== 'subagent' || activity.parentId) continue
    const part = {
      toolCallId: message.id,
      callId: activity.callId,
      state: activity.status === 'failed' ? 'output-error' : activity.status === 'running' ? 'input-available' : 'output-available',
      input: nativeSubagentInput(activity, providers.get(message.id)),
      output:
        activity.status === 'running'
          ? undefined
          : {
              interrupted: activity.status === 'interrupted',
              summary: activity.summary,
              totalDurationMs: activity.durationMs,
              startedAt: activity.startedAt,
              endedAt: activity.endedAt
            }
    }
    const card = nativeSubagentModel(part, message.timestamp, backgroundLive, turnActive, withCalls.has(message.id))
    if (!card.spawning) out.push(card)
  }
  return out
}
