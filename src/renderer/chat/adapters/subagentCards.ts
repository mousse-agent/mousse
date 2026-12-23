import type { UIMessage } from 'ai'
import type { SubagentForkOrigin, SubagentState, SubagentSummary, SubagentTaskSummary, SubagentWaitingOn } from '../../../shared/subagents'
import { readSubagentNotice } from './subagentNotice'
import { isRefusedSubagentResult, isSubagentStartTool, readSubagentResult, toolResultText, type SubagentStartTool } from '../../../shared/subagentTools'

/**
 * A subagent card is one task a subagent was given, shown where the parent started it. The row that
 * starts a task (`delegate_task`, `continue_subagent`, or a follow-up `thread_send` or `thread_update`) says when
 * it ran; the daemon's subagent list (`subagents.list`) says what became of it. This joins the two.
 */

/**
 * The task a finished `thread_send` or `thread_update` row gave the caller's own subagent, read from its result:
 * `thread_send` to one's own subagent (`subagent: true`, or by title: `childThreadId`) and `thread_update` with `apply: now` that restarted a
 * subagent's turn both start a follow-up task and name it. Null for any other row, and for these tools when they
 * started no task.
 */
export function subagentFollowUpTask(part: { type?: unknown; state?: unknown; output?: unknown }): { delegationId: string; childThreadId: string | null; title: string | null } | null {
  if (part.state !== 'output-available' || typeof part.type !== 'string') return null
  const tool = /^tool-mcp__mousse__(thread_send|thread_update)$/.exec(part.type)?.[1]
  if (!tool) return null
  const output = part.output
  const text = typeof output === 'string' ? output : Array.isArray(output) ? toolResultText(output) : toolResultText(output ? [output] : undefined)
  const result = readSubagentResult(text ?? output)
  if (!result || typeof result.delegationId !== 'string' || !result.delegationId) return null
  // A follow-up sent by the subagent's title (or an old continue_subagent's arguments) returns that tool's result,
  // which names the subagent's thread as childThreadId.
  const childThreadId = typeof result.threadId === 'string' ? result.threadId : typeof result.childThreadId === 'string' ? result.childThreadId : null
  if (tool === 'thread_send' ? result.subagent !== true && typeof result.childThreadId !== 'string' : result.applied !== 'now') return null
  return {
    delegationId: result.delegationId,
    childThreadId,
    title: typeof result.title === 'string' && result.title.trim() ? result.title : null
  }
}

/**
 * Removed subagents (their thread is gone) named again. The daemon keeps no name once a thread is deleted, but the
 * notices in the parent's transcript name the subagent they report on, as it was called then. A call that recorded
 * only the subagent's title finds its task by that name. A row with a title, or with no notice naming it, is kept.
 */
export function nameRemovedSubagents(removed: readonly SubagentSummary[], messages: readonly UIMessage[]): SubagentSummary[] {
  if (!removed.some((row) => !row.title)) return removed as SubagentSummary[]
  const titles = new Map<string, string>()
  for (const message of messages) {
    for (const item of readSubagentNotice(message) ?? []) {
      if (item.event === 'monitor' || item.event === 'wake') continue
      const title = item.title?.replace(/\s+/g, ' ').trim()
      if (title) titles.set(item.childThreadId, title)
    }
  }
  return removed.map((row) => (row.title || !titles.has(row.childThreadId) ? row : { ...row, title: titles.get(row.childThreadId)! }))
}

/** One start-a-task call in the parent's transcript. */
export interface SubagentCall {
  toolCallId: string
  tool: SubagentStartTool
  /** When the row was written, in ms; null when it has no usable timestamp. */
  startedAt: number | null
  /** The call has not returned yet. */
  pending: boolean
  /** The row belongs to the conversation's last turn, the only one that can still be running. */
  inLastTurn: boolean
  /** The row carries the daemon's record of the call (even if empty so far), so it joins only by what the record names. */
  recorded: boolean
  /** The call errored or was refused, so no task came of it and its raw row stays. */
  failed: boolean
  input: Record<string, unknown>
  output: unknown
}

export interface SubagentCardModel {
  toolCallId: string
  /** No task is known for the call yet: it is still starting, or the subagent list has not loaded. */
  pending: boolean
  childThreadId: string | null
  delegationId: string | null
  title: string
  /** What the card shows: the subagent's state for its latest task, the task's own outcome for an older one. */
  state: SubagentState
  provider: string | null
  model: string | null
  effort?: string
  /** The computer a remote subagent runs on, by name. */
  computer?: string
  /** The subagent has newer work than this task. */
  continued: boolean
  /** This is the subagent's latest task, so its state is the subagent's current one. */
  latest: boolean
  waitingOn: SubagentWaitingOn[]
  /** The subagent waits for a wake-up it set (`SubagentSummary.wakeSet`). */
  wakeSet?: true
  /**
   * The task is certain: the call's own result named it, its title named a subagent's first task, or an
   * old row was joined by order. A provisional match (a lone follow-up taking the only candidate) is not.
   */
  exact: boolean
  createdAt: number | null
  completedAt: number | null
  error?: string
  /**
   * The subagent is still being set up in the running turn: its call has no name yet, or no task or
   * thread has started for it. Its row stays hidden and the turn's progress line says "Starting subagent…".
   */
  spawning?: boolean
  /**
   * Set when the subagent's thread is gone (deleted): the id it had. The card shows what the daemon kept of the task
   * and opens nothing (`childThreadId` is null); this id only matches the subagent's notices to the card.
   */
  removedThreadId?: string
  /** The start of the result the daemon kept for the task, for a card whose thread is gone. */
  summary?: string
  /** Set on a subagent the runtime started with its own tool (Claude Code's `Agent`): it has no thread to open. */
  native?: import('./nativeSubagents').NativeSubagentInfo
  /** Set on a forked subagent (a review): its card opens on the review's reply instead of opening the thread. */
  forkedFrom?: SubagentForkOrigin
}

type Part = { type?: unknown; toolCallId?: unknown; state?: unknown; input?: unknown; output?: unknown; subagentTool?: unknown }

function timeOf(value: unknown): number | null {
  if (!value) return null
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value))
  return Number.isFinite(ms) ? ms : null
}

/** The start-a-task calls in `messages`, in transcript order. */
export function collectSubagentCalls(messages: readonly UIMessage[]): SubagentCall[] {
  const calls: SubagentCall[] = []
  // A steer is a user message inside a running turn, not the start of a new one.
  const startsTurn = (message: UIMessage): boolean => message.role === 'user' && !(message.metadata as { steered?: unknown } | undefined)?.steered
  const lastUser = messages.reduce((found, message, index) => (startsTurn(message) ? index : found), -1)
  for (const [messageIndex, message] of messages.entries()) {
    for (const raw of message.parts ?? []) {
      const part = raw as Part
      if (typeof part.toolCallId !== 'string') continue
      if (part.type !== 'tool-Subagent' || !isSubagentStartTool(part.subagentTool)) {
        // A follow-up sent with a thread tool joins its task by the id its result names, like a recorded call.
        const followUp = subagentFollowUpTask(part)
        if (!followUp) continue
        calls.push({
          toolCallId: part.toolCallId,
          tool: 'continue_subagent',
          startedAt: timeOf((message as { createdAt?: unknown }).createdAt),
          pending: false,
          inLastTurn: messageIndex > lastUser,
          recorded: true,
          failed: false,
          input: { subagent: followUp.title ?? followUp.childThreadId ?? '' },
          output: { delegationId: followUp.delegationId, ...(followUp.childThreadId ? { childThreadId: followUp.childThreadId } : {}), ...(followUp.title ? { title: followUp.title } : {}) }
        })
        continue
      }
      const state = part.state
      const input = part.input && typeof part.input === 'object' && !Array.isArray(part.input) ? (part.input as Record<string, unknown>) : {}
      calls.push({
        toolCallId: part.toolCallId,
        tool: part.subagentTool,
        startedAt: timeOf((message as { createdAt?: unknown }).createdAt),
        pending: state !== 'output-available' && state !== 'output-error',
        inLastTurn: messageIndex > lastUser,
        recorded: typeof input.recordVersion === 'number',
        failed: state === 'output-error' || isRefusedSubagentResult(part.output),
        input,
        output: part.output
      })
    }
  }
  return calls
}

/** A task starts after its row is written; a little slack absorbs rounding in the two timestamps. */
const START_SLACK_MS = 250

interface TaskEntry {
  subagent: SubagentSummary
  task: SubagentTaskSummary
  index: number
  at: number
}

function normalizedTitle(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim().toLowerCase() : null
}

/** The subagent a call names: `delegate_task` by `title`, `continue_subagent` by its `subagent` reference. */
function namesSubagent(call: SubagentCall, entry: TaskEntry): boolean | null {
  if (call.tool === 'delegate_task') {
    const title = normalizedTitle(call.input.title)
    return title === null ? null : normalizedTitle(entry.subagent.title) === title
  }
  const ref = typeof call.input.subagent === 'string' ? call.input.subagent.trim() : ''
  if (!ref) return null
  return ref === entry.subagent.childThreadId || ref === entry.task.delegationId || normalizedTitle(ref) === normalizedTitle(entry.subagent.title)
}

/** The call's recorded input says which subagent it is for. */
function namesAnySubagent(call: SubagentCall): boolean {
  return normalizedTitle(call.tool === 'delegate_task' ? call.input.title : call.input.subagent) !== null
}

function taskState(subagent: SubagentSummary, task: SubagentTaskSummary, latest: boolean): SubagentState {
  if (latest) return subagent.state === 'idle' ? 'done' : subagent.state
  switch (task.outcome) {
    case 'running':
      return 'working'
    case 'waiting_for_subagents':
      return 'waiting'
    default:
      return task.outcome
  }
}

function modelOf(call: SubagentCall, entry: TaskEntry, exact: boolean): SubagentCardModel {
  const { subagent, task } = entry
  const latest = entry.index === subagent.tasks.length - 1
  const removed = subagent.removed === true
  return {
    toolCallId: call.toolCallId,
    pending: false,
    childThreadId: removed ? null : subagent.childThreadId,
    delegationId: task.delegationId,
    // A deleted subagent's thread name is gone with it: the call names it.
    title: subagent.title || callTitle(call),
    ...(removed ? { removedThreadId: subagent.childThreadId } : {}),
    ...(removed && task.summary ? { summary: task.summary } : {}),
    state: taskState(subagent, task, latest),
    provider: subagent.provider,
    model: subagent.model,
    ...(subagent.effort ? { effort: subagent.effort } : {}),
    ...(subagent.computer && !subagent.computer.local ? { computer: subagent.computer.name } : {}),
    continued: task.continued,
    latest,
    waitingOn: latest ? subagent.waitingOn : [],
    ...(latest && subagent.wakeSet ? { wakeSet: true as const } : {}),
    exact,
    createdAt: timeOf(task.createdAt),
    completedAt: timeOf(task.completedAt),
    ...(task.error ? { error: task.error } : {}),
    ...(subagent.forkedFrom ? { forkedFrom: subagent.forkedFrom } : {})
  }
}

/**
 * The card of a review a person started (`forkedFrom.origin` `direct`): it has no call in the transcript, so its card is
 * made from the subagent alone, for its latest task.
 */
export function forkedReviewCard(subagent: SubagentSummary): SubagentCardModel {
  const index = Math.max(0, subagent.tasks.length - 1)
  const task: SubagentTaskSummary = subagent.tasks[index] ?? {
    delegationId: subagent.latestDelegationId,
    childRunId: '',
    outcome: 'running',
    unread: false,
    continued: false,
    createdAt: subagent.createdAt,
    completedAt: null
  }
  const call: SubagentCall = {
    toolCallId: `direct-review:${subagent.childThreadId}`,
    tool: 'delegate_task',
    startedAt: timeOf(task.createdAt),
    pending: false,
    inLastTurn: false,
    recorded: true,
    failed: false,
    input: { title: 'Review' },
    output: undefined
  }
  // A subagent with no task listed yet reads as that one task, its latest: its state is the subagent's own.
  const source = subagent.tasks.length ? subagent : { ...subagent, tasks: [task] }
  return modelOf(call, { subagent: source, task, index, at: timeOf(task.createdAt) ?? 0 }, true)
}

/** The subagent's name as the call gives it: the title its result names, the title it asked for, or the subagent it addressed. */
function callTitle(call: SubagentCall): string {
  const named = readSubagentResult(call.output)?.title
  return (
    (typeof named === 'string' && named.trim()) ||
    (call.tool === 'delegate_task' && typeof call.input.title === 'string' && call.input.title.trim()) ||
    (typeof call.input.subagent === 'string' && call.input.subagent.trim()) ||
    'Subagent'
  )
}

function pendingModel(call: SubagentCall, spawning: boolean): SubagentCardModel {
  return {
    toolCallId: call.toolCallId,
    pending: true,
    childThreadId: null,
    delegationId: null,
    title: callTitle(call),
    state: 'starting',
    provider: null,
    model: null,
    continued: false,
    latest: true,
    waitingOn: [],
    exact: false,
    createdAt: call.startedAt,
    completedAt: null,
    ...(spawning ? { spawning: true } : {})
  }
}

export interface JoinOptions {
  /** The daemon has answered `subagents.list` for this thread. Until then a finished call may still gain a card. */
  loaded: boolean
  /** Cards joined last time: one whose subagent has dropped out of the list (a trashed thread) stays. */
  previous?: ReadonlyMap<string, SubagentCardModel>
  /**
   * The thread's turn is running. A call that never returned is starting only while its turn is live;
   * a row left unfinished by a crash or a stop is not a pending card and keeps its plain row.
   * Defaults to running.
   */
  turnActive?: boolean
}

/**
 * The card of each start-a-task call that became a task, by tool call id.
 *
 * A call joins the task the daemon recorded for it, in this order: by the delegation id in its
 * recorded result; else by the subagent its recorded input names (a title, or the `subagent` a
 * follow-up addresses); else, only for rows that record neither (written before the daemon kept
 * them), by order and time, the earliest task no other call has taken. `delegate_task` starts a
 * subagent's first task and `continue_subagent` a later one. A call that errored or was refused
 * keeps its raw row; so does a finished call no task matches once the list has loaded. A call of the
 * running turn that has not returned and matches no task yet is a spawning card (`spawning`), which is not drawn.
 */
export function joinSubagentCards(calls: readonly SubagentCall[], subagents: readonly SubagentSummary[], options: JoinOptions): Map<string, SubagentCardModel> {
  const entries: TaskEntry[] = subagents
    .flatMap((subagent) => subagent.tasks.map((task, index) => ({ subagent, task, index, at: timeOf(task.createdAt) ?? 0 })))
    .sort((a, b) => a.at - b.at)
  const byDelegation = new Map(entries.map((entry) => [entry.task.delegationId, entry]))
  const claimed = new Set<string>()
  const assigned = new Map<string, { entry: TaskEntry; exact: boolean }>()

  const take = (call: SubagentCall, entry: TaskEntry | undefined, exact: boolean): boolean => {
    if (!entry || claimed.has(entry.task.delegationId)) return false
    claimed.add(entry.task.delegationId)
    assigned.set(call.toolCallId, { entry, exact })
    return true
  }
  const recordedId = (call: SubagentCall): string | null => {
    const id = readSubagentResult(call.output)?.delegationId
    return typeof id === 'string' && id ? id : null
  }
  const turnActive = options.turnActive ?? true
  const starting = (call: SubagentCall): boolean => turnActive && call.inLastTurn
  const live = calls.filter((call) => !call.failed)

  // 1. A recorded result names its task outright. Only this, and an old row joined by order, is
  //    certain; it always wins, and no other card keeps a task it names.
  for (const call of live) {
    const id = recordedId(call)
    if (id) take(call, byDelegation.get(id), true)
  }

  // 2. A call that already has a card for a certain task keeps it, listed or not, before any other
  //    call is matched: a task that dropped out of the list must not be handed to a neighbour. A
  //    provisional match is not kept; it is worked out again from what is known now. A certain task
  //    that another call has claimed is lost to it, so two cards never hold one task.
  const reserved = new Set<string>()
  for (const call of live) {
    if (assigned.has(call.toolCallId)) continue
    const before = options.previous?.get(call.toolCallId)
    if (!before || before.pending || !before.exact || !before.delegationId) continue
    const listed = byDelegation.get(before.delegationId)
    if (!listed) reserved.add(call.toolCallId)
    else if (take(call, listed, true)) reserved.add(call.toolCallId)
  }

  // 3. A recorded input names the subagent. This is provisional, because a title can be reused (a
  //    subagent trashed and started again under its name): a started subagent is found by its title,
  //    a follow-up takes that subagent's later task only when exactly one task is a candidate, and
  //    neither is matched while another unresolved call names the same subagent. Such a call waits for
  //    its own result. A call that never returned and is not running takes nothing.
  const open = (call: SubagentCall): boolean => !(call.pending && !starting(call))
  const unresolved = live.filter((call) => !assigned.has(call.toolCallId) && !reserved.has(call.toolCallId) && !recordedId(call) && open(call))
  const subagentsNamed = (call: SubagentCall): Set<string> =>
    new Set(entries.filter((entry) => namesSubagent(call, entry) === true).map((entry) => entry.subagent.childThreadId))
  for (const call of unresolved) {
    const named = entries.filter((entry) => namesSubagent(call, entry) === true && !claimed.has(entry.task.delegationId))
    const later = call.tool === 'delegate_task' ? named.filter((entry) => entry.index === 0) : named.filter((entry) => entry.index >= 1 && (call.startedAt === null || entry.at >= call.startedAt - START_SLACK_MS))
    if (!call.recorded) {
      take(call, later[0], false)
      continue
    }
    const mine = subagentsNamed(call)
    const rivals = unresolved.some(
      (other) => other !== call && other.recorded && other.tool === call.tool && !assigned.has(other.toolCallId) && namesAnySubagent(other) && [...subagentsNamed(other)].some((id) => mine.has(id))
    )
    if (!rivals && later.length === 1) take(call, later[0], false)
  }

  // 4. Rows written before the daemon kept a record join by order and time. A recorded row never
  //    does, whatever it has named so far: until its result or title arrives it stays pending, so
  //    two calls started together cannot swap children. A row that names its task or subagent is
  //    not matched this way either, so it cannot take another call's task.
  for (const call of live) {
    if (assigned.has(call.toolCallId) || reserved.has(call.toolCallId) || call.recorded || recordedId(call) || namesAnySubagent(call) || !open(call)) continue
    take(
      call,
      entries.find(
        (entry) =>
          !claimed.has(entry.task.delegationId) &&
          (call.tool === 'delegate_task' ? entry.index === 0 : entry.index >= 1) &&
          (call.startedAt === null || entry.at >= call.startedAt - START_SLACK_MS)
      ),
      true
    )
  }

  const cards = new Map<string, SubagentCardModel>()
  for (const call of calls) {
    const match = assigned.get(call.toolCallId)
    if (match) {
      cards.set(call.toolCallId, modelOf(call, match.entry, match.exact))
      continue
    }
    if (call.failed) continue
    const kept = options.previous?.get(call.toolCallId)
    // A kept card never holds a task another call has claimed.
    if (kept && !kept.pending && kept.exact && !(kept.delegationId && claimed.has(kept.delegationId))) cards.set(call.toolCallId, kept)
    // A call of the running turn that has not returned is still starting its subagent.
    else if (call.pending ? starting(call) : !options.loaded) cards.set(call.toolCallId, pendingModel(call, call.pending))
  }
  return cards
}
