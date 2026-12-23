import {
  SUBAGENT_WAITING_ON_LIMIT,
  type RunStanding,
  type SubagentHoldReason,
  type SubagentActivity,
  type SubagentState,
  type SubagentSummary,
  type SubagentTaskOutcome,
  type SubagentTaskSummary
} from '../../../shared/subagents'
import type { ModelOverride } from '../../../shared/providerInstances'
import type { Delegations } from '../Delegations'
import type { Inbox } from '../Inbox'
import type { RunStore } from '../RunStore'
import { stoppedByPerson, TERMINAL_RUN_STATUSES, type DelegationRecord, type RunRecord, type RunStatus } from '../types'
import { botWorkActivationOf, listBotWork } from './botWork'
import { forkOriginOf, isTakeawayTransfer, subagentForkOf, takeawayOf } from './forkedSubagent'
import { ContextTransfers } from '../handoff/Transfers'
import { childBusyInputs, holdReasonsOf, isChildBusy, pickCurrentRun, type ChildBusyInputs } from './hold'
import type { RemoteSubagentOverlay } from './remoteSubagents'

/** What the view reads besides the run store. */
export interface SubagentViewSources {
  delegations: Delegations
  inbox: Inbox
  store: RunStore
  /** The child's thread, or undefined when it is gone (trashed or purged): such a child is not listed. */
  thread: (threadId: string) => { name: string; modelOverride?: ModelOverride } | undefined
  hasPendingQuestion: (threadId: string) => boolean
  /**
   * A remote subagent's computer and what its open task does there (issue #469). Its runs here are
   * stand-ins that stay `queued`, so what it does comes from there.
   */
  remote?: (threadId: string) => RemoteSubagentOverlay | undefined
  /** The thread's agent has a wake-up still to come (`ThreadWakes.has`). */
  hasWake?: (threadId: string) => boolean
}

/**
 * Runs that deliver something to a thread already working on a task, not new work on it. A live
 * run of one of these sources does not make an earlier task "continued".
 */
const NON_CONTINUATION_SOURCES: ReadonlySet<string> = new Set(['wake', 'provider-continuation'])

/** How a terminal child run ended, as a task outcome. A Stop (a person's or an agent's) is `stopped`; a restart is `interrupted`. */
export function outcomeOfRun(status: RunStatus, interruptedBy?: string): SubagentTaskOutcome {
  switch (status) {
    case 'completed':
      return 'done'
    case 'failed':
    case 'uncertain':
      return 'failed'
    case 'cancelled':
      return 'stopped'
    case 'interrupted':
      return stoppedByPerson({ interruptedBy }) ? 'stopped' : 'interrupted'
    default:
      return 'running'
  }
}

/**
 * The outcome of one task, from what it published (`result.runStatus`), never from whether its
 * result was acknowledged: reading a failure does not turn it into a success. A cancelled task is
 * `stopped` even when it had published. A task that has not published yet follows its child run,
 * except that a child whose run ended while it is still `busy` is `waiting_for_subagents`, never
 * `done`.
 */
export function taskOutcome(delegation: DelegationRecord, childRun: RunRecord | null, busy = false): SubagentTaskOutcome {
  if (delegation.status === 'cancelled') return 'stopped'
  const interruptedBy = childRun?.outcome?.interruptedBy
  if (delegation.result) return outcomeOfRun(delegation.result.runStatus, interruptedBy)
  if (delegation.status === 'running') {
    // A bot's work has no run of its own: it goes on until the bots end its projection.
    if (!childRun) return botWorkActivationOf(delegation) ? 'running' : 'interrupted'
    const outcome = outcomeOfRun(childRun.status, interruptedBy)
    return outcome !== 'running' && busy ? 'waiting_for_subagents' : outcome
  }
  // Published (`result_available`, `acknowledged`) tasks carry a result and returned above, so what
  // is left is a task that failed without one.
  return delegation.status === 'failed' ? 'failed' : 'done'
}

/**
 * The child's own state from its runs, pending questions and busy inputs, whatever its tasks say.
 * A child with no live run that is still busy is `waiting`.
 */
export function childActivity(runs: readonly RunRecord[], pendingQuestion: boolean, inputs?: ChildBusyInputs): SubagentActivity {
  if (pendingQuestion) return 'needs_input'
  const live = runs.filter((run) => !TERMINAL_RUN_STATUSES.has(run.status))
  if (live.some((run) => run.status === 'running' || run.status === 'finalizing')) return 'working'
  if (live.some((run) => run.status === 'starting')) return 'starting'
  if (live.some((run) => run.status === 'paused')) return 'paused'
  if (live.some((run) => run.status === 'queued')) return 'queued'
  return inputs && isChildBusy(runs, inputs) ? 'waiting' : 'idle'
}

/** Why a run that did not complete ended, as far as its outcome says; undefined for a completed or live run. */
function endReasonOf(run: Pick<RunRecord, 'status' | 'outcome'>): string | undefined {
  const outcome = run.outcome
  switch (run.status) {
    case 'failed':
      return outcome?.error ?? 'failed'
    case 'uncertain':
      return outcome?.uncertainReason ?? outcome?.error ?? 'its outcome is uncertain'
    case 'cancelled':
      return outcome?.error ?? 'cancelled'
    case 'interrupted': {
      // Resume (or Resume now) handed a paused run over to its continuation: an end, not a failure.
      if (outcome?.pause?.endedBy === 'resume' || outcome?.pause?.endedBy === 'resume_now') return undefined
      const by = outcome?.interruptedBy
      if (by === 'user') return 'stopped by a person'
      if (by === 'agent') return 'stopped by an agent'
      if (by === 'launcher') return 'stopped with the thread that launched it'
      if (by === 'daemon_restart') return outcome?.restartCause && outcome.restartCause !== 'unknown' ? `interrupted by a restart (${outcome.restartCause})` : 'interrupted by a restart'
      if (by === 'provider') return outcome?.error ? `interrupted by its provider: ${outcome.error}` : 'interrupted by its provider'
      if (by === 'bot_wall') return 'ended at a bot limit'
      return outcome?.error ?? 'interrupted'
    }
    default:
      return undefined
  }
}

/**
 * Where a run stands for status tools (`RunStanding`): its status, and what plain `active`/`idle` hides, a pause and
 * when it ends, the run it continues, why it ended badly. Read from the run's record only, never from how long ago
 * anything happened.
 */
export function runStandingOf(run: Pick<RunRecord, 'runId' | 'status' | 'outcome'>): RunStanding {
  const outcome = run.outcome
  const pause = run.status === 'paused' ? outcome?.pause : undefined
  const endReason = endReasonOf(run)
  return {
    runId: run.runId,
    status: run.status,
    ...(pause ? { pausedUntil: pause.until, autoResume: pause.autoResume } : {}),
    ...(outcome?.continuationOf ? { continues: outcome.continuationOf } : {}),
    ...(outcome?.resumedFromPause ? { resumedBy: outcome.resumedFromPause } : {}),
    ...(endReason ? { endReason } : {})
  }
}

/** One row per subagent of `parentThreadId`, oldest first. */
export function buildSubagentView(sources: SubagentViewSources, parentThreadId: string): SubagentSummary[] {
  return buildView(sources, parentThreadId, new Set([parentThreadId]))
}

/** Longest start of a result a removed subagent's task keeps (`SubagentTaskSummary.summary`). */
export const REMOVED_SUMMARY_CHARS = 400

/**
 * One row per subagent of `parentThreadId` whose thread is gone (deleted), oldest first: what its tasks left in the
 * delegation records, so the parent's transcript still shows each task's card with its outcome, and the start of its
 * result while the thread is in the trash (once its delete is final, `forgetThreadText` blanks that text). Each row is
 * `removed`, has no title (the name went with the thread) and waits on nothing.
 */
export function buildRemovedSubagentView(sources: SubagentViewSources, parentThreadId: string): SubagentSummary[] {
  const rows: SubagentSummary[] = []
  for (const lineage of sources.delegations.listChildThreads(parentThreadId)) {
    if (lineage.relationship !== 'subagent' || sources.thread(lineage.threadId)) continue
    const delegations = sources.delegations.listForChildThread(lineage.threadId).filter((task) => task.parentThreadId === parentThreadId)
    if (delegations.length === 0) continue
    const row = summarize({ ...sources, remote: undefined }, lineage.threadId, '', delegations, new Set([parentThreadId, lineage.threadId]))
    rows.push({
      ...row,
      removed: true,
      tasks: row.tasks.map((task, index) => {
        const text = delegations[index]?.result?.text?.replace(/\s+/g, ' ').trim()
        if (!text) return task
        return { ...task, summary: text.length > REMOVED_SUMMARY_CHARS ? `${text.slice(0, REMOVED_SUMMARY_CHARS - 1)}…` : text }
      })
    })
  }
  return rows
}

/** `visited` holds the threads on the path from the requested parent, so a lineage cycle ends. */
function buildView(sources: SubagentViewSources, parentThreadId: string, visited: Set<string>): SubagentSummary[] {
  const summaries: SubagentSummary[] = []
  for (const lineage of sources.delegations.listChildThreads(parentThreadId)) {
    if (lineage.relationship !== 'subagent') continue
    const thread = sources.thread(lineage.threadId)
    if (!thread) continue
    const tasks = sources.delegations.listForChildThread(lineage.threadId).filter((task) => task.parentThreadId === parentThreadId)
    if (tasks.length === 0) continue
    summaries.push(summarize(sources, lineage.threadId, thread.name, tasks, visited))
  }
  // A bot's chat lists its work, with the work's own subagents below it (`delegation/botWork.ts`).
  for (const work of listBotWork(sources.store, parentThreadId)) {
    const thread = sources.thread(work.childThreadId)
    if (thread) summaries.push(summarize(sources, work.childThreadId, thread.name, [work], visited))
  }
  return summaries
}

function summarize(
  sources: SubagentViewSources,
  childThreadId: string,
  title: string,
  delegations: DelegationRecord[],
  visited: Set<string>
): SubagentSummary {
  const runs = sources.store.listRuns(childThreadId)
  const runById = new Map(runs.map((run) => [run.runId, run]))
  // The same inputs the engine publishes by (`settleWaitingDelegations`), so the row and the task agree. Read in full
  // once: the busy flag and the hold reasons both come from it.
  const busyInputs = childBusyInputs(sources.store, childThreadId, { complete: true })
  const busy = isChildBusy(runs, busyInputs)
  const remote = sources.remote?.(childThreadId)
  const local = childActivity(runs, sources.hasPendingQuestion(childThreadId), busyInputs)
  // A stand-in run waits `queued` here while its computer works on it.
  const activity: SubagentActivity = remote?.activity && local === 'queued' ? remote.activity : local
  const continuingOrdinals = runs
    .filter((run) => !TERMINAL_RUN_STATUSES.has(run.status) && !NON_CONTINUATION_SOURCES.has(run.source))
    .map((run) => run.ordinal)
  const tasks: SubagentTaskSummary[] = delegations.map((delegation, index) => {
    const outcome = taskOutcome(delegation, runById.get(delegation.childRunId) ?? null, busy)
    const error = outcome === 'done' || outcome === 'running' || outcome === 'waiting_for_subagents' ? undefined : delegation.result?.error
    return {
      delegationId: delegation.delegationId,
      childRunId: delegation.childRunId,
      outcome,
      unread: delegation.status === 'result_available' || delegation.status === 'failed',
      // Newer work: a later task, or a live run ordered after this task's own run that is not a
      // delivery. A run before it (task A running while B is queued) is older work, not a follow-up.
      continued:
        index < delegations.length - 1 ||
        continuingOrdinals.some((ordinal) => ordinal > (runById.get(delegation.childRunId)?.ordinal ?? Number.NEGATIVE_INFINITY)),
      createdAt: delegation.createdAt,
      completedAt: delegation.completedAt,
      ...(error ? { error } : {})
    }
  })
  const first = delegations[0]
  const latest = delegations[delegations.length - 1]
  const latestTask = tasks[tasks.length - 1]
  let state: SubagentState =
    activity !== 'idle'
      ? activity
      : latestTask.outcome === 'running'
        ? 'working'
        : latestTask.outcome === 'waiting_for_subagents'
          ? 'waiting'
          : latestTask.outcome
  // An idle child whose task finished but that set a wake-up still has work coming: it waits, not finished.
  const wakeSet = activity === 'idle' && state === 'done' && sources.hasWake?.(childThreadId) === true
  if (wakeSet) state = 'waiting'
  const waiting = state === 'waiting' || tasks.some((task) => task.outcome === 'waiting_for_subagents')
  // A forked subagent's origin, and a takeaway of its own still waiting for the parent (issue #3456). One a running turn
  // of the parent took (claimed) waits no longer; a turn that ends without it (stopped, failed) gives it back.
  const transfers = new ContextTransfers(sources.store).listForThread(childThreadId)
  const fork = transfers.map((transfer) => (transfer.targetThreadId === childThreadId ? subagentForkOf(transfer) : undefined)).find(Boolean)
  const takeaway = transfers
    .filter((transfer) => transfer.sourceThreadId === childThreadId && transfer.status === 'pending' && isTakeawayTransfer(transfer) && typeof transfer.payload.claimedByAttemptId !== 'string')
    .at(-1)
  const held = activity === 'waiting' || tasks.some((task) => task.outcome === 'waiting_for_subagents')
  const holdReasons: SubagentHoldReason[] = held ? holdReasonsOf(busyInputs) : []
  // A remote subagent's runs here are stand-ins that stay `queued`: its computer says what it does (`computer`).
  const current = remote ? undefined : pickCurrentRun(runs)
  const stamps = [latest.completedAt ?? latest.createdAt, ...runs.slice(0, 1).map((run) => run.completedAt ?? run.startedAt ?? run.requestedAt)]
  const runsOn = recordedRunsOn(sources, childThreadId, first, runs, Boolean(remote))
  return {
    childThreadId,
    title,
    activity,
    state,
    latestDelegationId: latest.delegationId,
    unread: tasks.some((task) => task.unread),
    provider: runsOn.provider,
    model: runsOn.model,
    ...(runsOn.effort ? { effort: runsOn.effort } : {}),
    workspace: first.workspace,
    role: first.role,
    createdAt: first.createdAt,
    updatedAt: stamps.reduce((a, b) => (a > b ? a : b)),
    waitingOn: waiting ? waitingOn(sources, childThreadId, visited) : [],
    ...(holdReasons.length ? { holdReasons } : {}),
    ...(current ? { currentRun: runStandingOf(current) } : {}),
    ...(wakeSet ? { wakeSet: true as const } : {}),
    tasks,
    ...(fork ? { forkedFrom: forkOriginOf(fork) } : {}),
    ...(takeaway ? { pendingTakeaway: takeawayOf(takeaway) } : {}),
    ...(remote
      ? {
          computer: {
            node: remote.node,
            name: remote.computerName,
            online: remote.online,
            ...(remote.computer ? { computer: remote.computer } : {}),
            ...(remote.ref ? { ref: remote.ref } : {}),
            ...(remote.stopRequested ? { stopRequested: true as const } : {}),
            ...(remote.lastError && (activity !== 'idle' || remote.stopRequested) ? { lastError: remote.lastError } : {})
          }
        }
      : {})
  }
}

/**
 * What a subagent runs on: what its first task recorded (named, or inherited at launch). A task from before launches
 * recorded an inherited choice has none, so its own first run's binding says, never what its parent runs on now. Null
 * when neither is known. A remote subagent binds on its computer: its stand-in keeps what that computer said its run
 * runs on (`RemoteSubagents.follow`), and until then only what the task asked for is known.
 */
function recordedRunsOn(
  sources: SubagentViewSources,
  childThreadId: string,
  first: DelegationRecord,
  runs: readonly RunRecord[],
  remote: boolean
): { provider: string | null; model: string | null; effort?: string } {
  const store = sources.store
  const there = remote ? sources.thread(childThreadId)?.modelOverride : undefined
  if (there) return { provider: there.instanceId, model: there.model, ...(there.effort ? { effort: there.effort } : {}) }
  const recorded = { provider: first.provider, model: first.model, ...(first.effort ? { effort: first.effort } : {}) }
  if (first.provider || remote) return recorded
  // Its first task's run, then its other runs oldest first (`runs` is newest first).
  const runIds = [first.childRunId, ...runs.map((run) => run.runId).reverse().filter((id) => id !== first.childRunId)]
  for (const runId of runIds) {
    const binding = store.listAttempts(runId).map((attempt) => attempt.executionBinding).filter((bound) => bound !== undefined).at(-1)
    if (!binding) continue
    const effort = first.effort ?? binding.effort
    return { provider: binding.instanceId, model: first.model ?? binding.model, ...(effort ? { effort } : {}) }
  }
  return recorded
}

/** The unfinished subagents `childThreadId` started, bounded. */
function waitingOn(sources: SubagentViewSources, childThreadId: string, visited: Set<string>): SubagentSummary['waitingOn'] {
  if (visited.has(childThreadId)) return []
  const below = buildView(sources, childThreadId, new Set([...visited, childThreadId]))
  return below
    .filter((row) => row.tasks.some((task) => task.outcome === 'running' || task.outcome === 'waiting_for_subagents'))
    .slice(0, SUBAGENT_WAITING_ON_LIMIT)
    .map((row) => ({ title: row.title, state: row.state }))
}
