import type { MonitorEnd, MonitorKind } from './backgroundWork'
import type { ComputerId } from './ref'
import type { AnsweredQuestion } from './types'

/**
 * What the app shows about one thread's subagents. Built by the daemon from delegations, lineage,
 * runs, pending questions and thread names (`src/mms/run/delegation/subagentView.ts`).
 */

/**
 * How a delegated task ended. Fixed once terminal, whether or not anyone has read the result.
 * `waiting_for_subagents` is not terminal: the child's own run ended but the child is still busy
 * (its own subagents are running, or something addressed to it is unconsumed), so no result is
 * published yet.
 */
export type SubagentTaskOutcome = 'running' | 'waiting_for_subagents' | 'done' | 'failed' | 'stopped' | 'interrupted'

/**
 * What the child thread is doing right now, from its runs and pending questions. `waiting` is a
 * child with no live run that is still busy: an outbound delegation is running, or an inbox row
 * addressed to it is not yet acknowledged. `paused` is a run waiting for a usage limit to reset.
 */
export type SubagentActivity = 'needs_input' | 'queued' | 'starting' | 'working' | 'paused' | 'waiting' | 'idle'

/** What a row shows: the child's activity while it has any, else its latest task's outcome. */
export type SubagentState =
  | Exclude<SubagentActivity, 'idle'>
  | Exclude<SubagentTaskOutcome, 'running' | 'waiting_for_subagents'>
  | 'idle'

/**
 * Why a child whose own turn ended is still held (it reads as `waiting`, its task as `waiting_for_subagents`): every
 * cause that holds now, in this order. `subagents`: a task it gave a subagent of its own is still open. `inbox`: a
 * result, notice or message addressed to it is not consumed yet. `delivery`: a wake or steer for it is on its way.
 * `unread_steers`: its turn holds steers it has not read; they run as its next turn. `background_work`: its agent left a
 * monitor, background command or hold running. `provider_background_work`: its provider still runs background work.
 */
export type SubagentHoldReason = 'subagents' | 'inbox' | 'delivery' | 'unread_steers' | 'background_work' | 'provider_background_work'

/**
 * A thread's current run (its live one, else its latest), as status tools report it, so a run that is paused, continues
 * another or ended badly is told apart from plain `active`/`idle`. Never inferred from elapsed time.
 */
export interface RunStanding {
  runId: string
  status: string
  /** A `paused` run: when its usage limit resets, and whether it continues by itself then. */
  pausedUntil?: string
  autoResume?: boolean
  /** This run continues an earlier one: the run it continues, and who resumed it after a pause. */
  continues?: string
  resumedBy?: 'auto' | 'user'
  /** A run that ended `failed`, `uncertain`, `interrupted` or `cancelled`: why, as far as it is known. */
  endReason?: string
}

/** One subagent a waiting subagent is waiting on. */
export interface SubagentWaitingOn {
  title: string
  state: SubagentState
}

/** Most entries `waitingOn` lists; a waiting subagent can have many. */
export const SUBAGENT_WAITING_ON_LIMIT = 8

export interface SubagentTaskSummary {
  delegationId: string
  childRunId: string
  outcome: SubagentTaskOutcome
  /** The result is published and the parent has not taken it yet. */
  unread: boolean
  /** The child has newer work than this task. */
  continued: boolean
  createdAt: string
  completedAt: string | null
  /** Why a `failed`, `stopped` or `interrupted` task ended, when known. */
  error?: string
  /** The start of the task's result, on a removed subagent's tasks only (its thread, which holds the reply, is gone). */
  summary?: string
}

export interface SubagentSummary {
  childThreadId: string
  title: string
  activity: SubagentActivity
  state: SubagentState
  /** The most recent task, oldest-first `tasks` last entry. */
  latestDelegationId: string
  unread: boolean
  /**
   * Provider instance id the child runs on: the one it was asked for, else the parent's it inherited at launch (from
   * its own first run on older subagents). Null when unknown, as for a remote subagent on its computer's default.
   */
  provider: string | null
  model: string | null
  effort?: string
  workspace: 'shared' | 'isolated' | null
  role: string | null
  createdAt: string
  /** The latest of the child's task and run timestamps. */
  updatedAt: string
  /**
   * While this subagent is waiting (`state` or its latest task is waiting), the subagents it
   * started that are still unfinished, oldest first, at most `SUBAGENT_WAITING_ON_LIMIT`. Empty
   * otherwise, and when it waits on something that is not a subagent.
   */
  waitingOn: SubagentWaitingOn[]
  /**
   * While it is waiting with no live run (`activity` `waiting`, or its latest task `waiting_for_subagents`), every cause
   * that holds it, `subagents` included. Absent otherwise. `waitingOn` names the subagents; this says why it waits when
   * it waits on something else.
   */
  holdReasons?: SubagentHoldReason[]
  /** Its live run, else its latest; absent when it has none. */
  currentRun?: RunStanding
  /**
   * Set while the subagent is idle with a wake-up of its own still to come (`wake`): it reads as `waiting`, not
   * finished, though its task already reported back.
   */
  wakeSet?: true
  /** Every task given to this child, oldest first. */
  tasks: SubagentTaskSummary[]
  /** Set on a remote subagent (issue #469): the computer that runs it. */
  computer?: SubagentComputer
  /**
   * The subagent's thread is gone (deleted), so it has no name and nothing to open: only what its tasks left. Such
   * rows come in `subagents.list`'s separate `removed` list, never in `subagents`, so a client that does not know
   * them lists only live subagents.
   */
  removed?: true
  /**
   * Set on a forked subagent (issue #3456): it started with a bounded copy of its parent's conversation up to a
   * finished turn, on the agent, model and level named here. Absent on a subagent that started blank.
   */
  forkedFrom?: SubagentForkOrigin
  /**
   * A takeaway of this subagent's that waits for its parent's next message: a direct review's reply, attached when it
   * finishes, or text a person attached (`subagents.attachTakeaway`). Absent once a
   * turn of the parent takes it; back if that turn ends without delivering it (stopped or failed).
   */
  pendingTakeaway?: SubagentTakeaway
}

/**
 * Who started a forked subagent: a person from the app (`direct`: a review that runs on its own, read-only unless
 * asked otherwise, and never starts or holds a turn of its parent), or the parent's agent (`agent`: `thread_create`
 * with `fork`, whose result reaches that agent as every subagent's does).
 */
export type SubagentForkOriginKind = 'direct' | 'agent'

/** Where a forked subagent's conversation came from, as its card and side panel show it. */
export interface SubagentForkOrigin {
  origin: SubagentForkOriginKind
  /** The parent thread it was forked from. */
  sourceThreadId: string
  /** The parent's finished run its copy of the conversation ends after. */
  sourceRunOrdinal: number
  /** The parent's last message the copy holds (`ChatMessage.id`); null when the copy is empty (after `/clear`). */
  headEntryId: string | null
  /** The passage a person picked to review, when they picked one. */
  excerpt?: SubagentForkExcerpt
  /** What it runs on, fixed when it started: never swapped for another account or model. */
  instanceId: string
  model: string
  effort?: string
  readOnly: boolean
  forkedAt: string
}

export interface SubagentForkExcerpt {
  text: string
  /** The parent message the passage was taken from. */
  messageId?: string
}

/** Longest excerpt a forked subagent takes, in characters. */
export const SUBAGENT_FORK_EXCERPT_MAX_CHARS = 20_000

/** Longest takeaway a subagent hands its parent, in characters. */
export const SUBAGENT_TAKEAWAY_MAX_CHARS = 8_000

/** The takeaway a reply starts as: the whole reply when it fits, else cut at a paragraph or word break with an ellipsis. */
export function takeawayDraft(reply: string, max = SUBAGENT_TAKEAWAY_MAX_CHARS): string {
  const text = reply.trim()
  if (text.length <= max) return text
  const room = text.slice(0, max - 1)
  const paragraph = room.lastIndexOf('\n\n')
  const word = room.search(/\s\S*$/)
  const cut = paragraph >= max * 0.6 ? paragraph : word >= max * 0.6 ? word : room.length
  return `${room.slice(0, cut).trimEnd()}…`
}

/**
 * `subagents.fork`: a person starts a forked subagent of `threadId` (the composer's "Review with…"). It runs on exactly
 * `instanceId`/`model`/`effort`: one that cannot run now is refused, never replaced.
 */
export interface SubagentForkRequest {
  threadId: string
  /** The subagent's task ("Review the plan above"). */
  prompt: string
  instanceId: string
  model: string
  effort?: string
  title?: string
  /** Fork after this message of the parent (it must belong to a finished turn). Absent: after `atRunOrdinal`. */
  headEntryId?: string
  /** Fork after this finished run of the parent. Absent with `headEntryId` absent: after its latest finished run. */
  atRunOrdinal?: number
  excerpt?: SubagentForkExcerpt
  /** Default true: a direct review reads, it does not edit. */
  readOnly?: boolean
  /** A retry with the same id returns the first result and starts nothing more. */
  clientRequestId?: string
}

/** Why a forked subagent did not start. Nothing was created. */
export type SubagentForkRefusalCode =
  | 'unknown_instance'
  | 'instance_unavailable'
  | 'model_not_offered'
  | 'effort_not_offered'
  | 'usage_limited'
  | 'incognito'
  | 'no_forkable_run'
  | 'run_not_found'
  | 'run_not_forkable'
  | 'entry_not_found'
  | 'entry_not_forkable'
  | 'read_only_needs_folder'
  /** The agent cannot be held read-only (or this computer's setup keeps it from being): it can run without read-only. */
  | 'shared_unsupported_for_provider'
  | 'title_taken'
  | 'reserved_title'
  | 'bot_subagent_nesting'

export type SubagentForkResult =
  | {
      started: true
      delegationId: string
      childThreadId: string
      childRunId: string
      title: string | null
      forkedFrom: SubagentForkOrigin
      replayed?: true
    }
  | { started: false; code: SubagentForkRefusalCode; message: string }

/** A subagent's takeaway for its parent: delivered once, with the parent's next message, and attributed to it. */
export interface SubagentTakeaway {
  transferId: string
  childThreadId: string
  text: string
  createdAt: string
}

/** `subagents.attachTakeaway`: replaces any takeaway of the same subagent that has not been delivered yet. */
export interface SubagentTakeawayRequest {
  /** The parent the takeaway goes to. */
  threadId: string
  childThreadId: string
  text: string
  clientRequestId?: string
}

export type SubagentTakeawayResult =
  | { attached: true; takeaway: SubagentTakeaway; replayed?: true }
  | { attached: false; code: 'not_a_subagent' | 'empty_takeaway' | 'takeaway_too_long'; message: string }

/** `subagents.cancelTakeaway`: removes a takeaway its parent has not taken yet. */
export interface SubagentTakeawayCancelRequest {
  threadId: string
  transferId: string
}

export type SubagentTakeawayCancelResult =
  | { cancelled: true }
  | { cancelled: false; code: 'not_found' | 'already_delivered' | 'delivering'; message: string }

/** The computer a remote subagent runs on, as its row shows it. */
export interface SubagentComputer {
  /** Its Net node id. */
  node: string
  name: string
  /** Connected now. An offline computer's subagent may still be working there: this is not an outcome. */
  online: boolean
  /** Its thread there, as a qualified id this computer opens; absent until that computer created it. */
  ref?: string
  /** Why the latest call to that computer failed, while its task is still open. */
  lastError?: string
  /** A Stop has not reached that computer yet; it is sent when that computer answers. */
  stopRequested?: true
  /** Its public id, which names it on every computer (`ThreadRunsOn.computer`). */
  computer?: ComputerId
  /** True when the subagent runs on the computer currently viewing the parent thread (`ref` is its plain local thread id). */
  local?: true
  /** The computer viewing the parent thread is not connected to the one the subagent runs on, so there is no `ref`. */
  unpaired?: true
}

/**
 * One subagent task a delivered notice reports. A notice message carries these, so the app shows
 * outcome cards without reading the notice text.
 */
export interface SubagentNoticeItem {
  delegationId: string
  childThreadId: string
  title: string | null
  /** The status of the run that produced the result (`completed`, `failed`, ...). */
  runStatus: string
  /** The whole result is in the notice; otherwise the agent reads it with `task_status`. */
  fullyShown: boolean
  /**
   * What the notice says when it is not a task's result: its subagent waits for an answer (`question`), or the task
   * was stopped before it finished (`stopped`). Such an item has nothing to read with `task_status`.
   * `answer` is not about a subagent: the person answered (or dismissed) a question this thread's own agent asked
   * without waiting. Its `childThreadId` is the thread itself. The transcript shows nothing for it: the answers row was
   * recorded when the person answered. A queued copy that waits for its turn shows `answers`.
   */
  event?: 'question' | 'stopped' | 'answer' | 'note' | 'monitor' | 'wake'
  /** With `event: 'question'`: the question the subagent waits on. With `event: 'answer'`: the question answered. */
  requestId?: string
  /** With `event: 'answer'`: the answers as the transcript shows them. */
  answers?: AnsweredQuestion[]
  /**
   * With `event: 'note'`: another agent's note (`thread_send` intent `note`). `childThreadId` and `title` are its
   * sender's; `from` says where the sender stands to this thread. The transcript shows its words, not the notice text.
   */
  note?: { from: 'parent' | 'ancestor' | 'subagent' | 'sibling' | 'launched' | 'bot' | 'relay'; text: string }
  /**
   * With `event: 'monitor'`: what this thread's monitor, background command or hold reported (`delegationId` is its id,
   * `title` its description, `childThreadId` the thread itself), shortly before its time runs out how many minutes it has
   * left, and on its last notice how it ended.
   */
  monitor?: { kind: MonitorKind; lines: string[]; dropped?: number; minutesLeft?: number; end?: MonitorEnd; tail?: string }
  /**
   * With `event: 'wake'`: this thread's own wake-up (`wake`) is due or what it waited on happened (`delegationId` is its
   * id, `title` what happened in a few words, `childThreadId` the thread itself); `brief` is what the agent wrote for itself.
   */
  wake?: { brief: string }
}

/**
 * One provider background task (a Claude Code background agent or shell) a continuation message reports:
 * the message Claude's own turn opens with when such a task finished. The app shows it as a notice row,
 * or on the task's subagent card, and never reads the message text.
 */
export interface BackgroundTaskNoticeItem {
  /** The provider's task id: a background agent's row carries it as `nativeId`. */
  taskId: string
  /** What the provider calls the task ("Map design language", "Install dependencies"), when it named it. */
  description?: string
}

export interface SubagentsUpdatedEvent {
  parentThreadId: string
}

/** States of a subagent that has not finished: it is working, queued, needs input, or waits on its own subagents. */
const RUNNING_SUBAGENT_STATES: ReadonlySet<SubagentState> = new Set<SubagentState>(['needs_input', 'queued', 'starting', 'working', 'paused', 'waiting'])

/** States of a subagent doing work now: its run is queued, starting or working. */
const WORKING_SUBAGENT_STATES: ReadonlySet<SubagentState> = new Set<SubagentState>(['queued', 'starting', 'working'])

/**
 * True while a subagent is doing work now, unlike `isRunningSubagent`: one paused on a usage limit or waiting for a
 * person's answer is not, however long that lasts. One waiting on subagents of its own is while one of those works
 * (or while it waits on something that is not a subagent).
 */
export function isWorkingSubagent(subagent: Pick<SubagentSummary, 'state' | 'waitingOn' | 'wakeSet'>): boolean {
  if (WORKING_SUBAGENT_STATES.has(subagent.state)) return true
  if (subagent.state !== 'waiting') return false
  // A wake-up may be hours away: nothing works until it comes.
  if (subagent.wakeSet && subagent.waitingOn.length === 0) return false
  return subagent.waitingOn.length === 0 || subagent.waitingOn.some((entry) => entry.state === 'waiting' || WORKING_SUBAGENT_STATES.has(entry.state))
}

/** True while a subagent is still going, so a list can count it as "running". */
export function isRunningSubagent(subagent: Pick<SubagentSummary, 'state'>): boolean {
  return RUNNING_SUBAGENT_STATES.has(subagent.state)
}
