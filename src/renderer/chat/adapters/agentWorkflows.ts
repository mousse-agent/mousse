import {
  agentWorkflowCounts,
  agentWorkflowCurrentPhase,
  agentWorkflowPhases,
  type AgentWorkflowAgent,
  type AgentWorkflowCounts,
  type AgentWorkflowPhaseView,
  type AgentWorkflowProgress
} from '../../../shared/agentWorkflow'
import type { ActivityStatus } from '../../../shared/agentActivity'
import type { ChatMessage } from '../../../shared/types'

/**
 * A runtime workflow (Claude Code's `Workflow` call) as the window shows it: in the transcript card at its call, as a
 * line of the background-work pill, and as a node in Nest. All three read the call's row (`agent_workflow` activity),
 * where the daemon keeps what it read of the run.
 */

export type AgentWorkflowRunState = 'starting' | 'running' | 'done' | 'failed' | 'stopped'

export interface AgentWorkflowRun {
  /** The transcript row's id, which the card's part carries as its `toolCallId`. */
  id: string
  title: string
  description: string | null
  state: AgentWorkflowRunState
  phases: AgentWorkflowPhaseView[]
  /** The phase it is in, while it runs. */
  current: string | null
  counts: AgentWorkflowCounts
  /** In the order they started. */
  agents: AgentWorkflowAgent[]
  startedAt: number | null
  endedAt: number | null
  /** The runtime's task id for the run (its background roster names it). */
  taskId: string | null
  /** The run's folder on the computer that runs it, where its agents' logs are. */
  dir: string | null
}

/** What a run is read from: the call's row, or the card's part (its input and output together). */
export interface AgentWorkflowRecord {
  name?: string
  description?: string
  phases?: string[]
  nativeId?: string
  dir?: string
  progress?: AgentWorkflowProgress
  status?: ActivityStatus
  summary?: string
  startedAt?: string
  endedAt?: string
}

const BACKGROUND_SUMMARY = 'Running in the background'

function timeOf(value: string | undefined): number | null {
  const ms = value ? Date.parse(value) : NaN
  return Number.isFinite(ms) ? ms : null
}

/** "purge-low-signal-tests" → "Purge low signal tests": the script's name in words; its description when it has none. */
export function agentWorkflowTitle(name: string | undefined, description: string | undefined): string {
  const words = name?.trim().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ')
  if (words) return words[0]!.toUpperCase() + words.slice(1)
  return description?.trim() || 'Workflow'
}

/**
 * How a run stands. The daemon's record says, once it has one; before that the call's row does (it waits for the
 * launch, or the launch failed). `live` false means the thread's work has ended: a run still marked running is no
 * longer followed, and reads as stopped.
 */
export function agentWorkflowState(record: AgentWorkflowRecord, live: boolean): AgentWorkflowRunState {
  const progress = record.progress
  if (progress && progress.state !== 'running') return progress.state
  if (record.status === 'failed') return 'failed'
  if (record.status === 'interrupted') return 'stopped'
  const open = record.status === 'running' || (record.status === 'done' && record.summary === BACKGROUND_SUMMARY) || progress?.state === 'running'
  if (!open) return progress ? 'done' : record.status === 'done' ? 'done' : 'starting'
  if (!live && record.status !== 'running') return 'stopped'
  return progress ? 'running' : 'starting'
}

export function agentWorkflowRunOf(id: string, record: AgentWorkflowRecord, live: boolean): AgentWorkflowRun {
  const state = agentWorkflowState(record, live)
  const phases = agentWorkflowPhases(record.phases, record.progress)
  const over = state === 'done' || state === 'failed' || state === 'stopped'
  return {
    id,
    title: agentWorkflowTitle(record.name, record.description),
    description: record.description?.trim() || null,
    state,
    phases,
    current: over ? null : agentWorkflowCurrentPhase(phases) ?? null,
    counts: agentWorkflowCounts(record.progress),
    agents: record.progress?.agents ?? [],
    startedAt: timeOf(record.startedAt),
    endedAt: over ? timeOf(record.progress?.endedAt ?? record.endedAt) : null,
    taskId: record.nativeId ?? null,
    dir: record.dir ?? null
  }
}

/** The runs a transcript holds, in order. */
export function agentWorkflowsOfMessages(messages: readonly ChatMessage[], live: boolean): AgentWorkflowRun[] {
  const runs: AgentWorkflowRun[] = []
  for (const message of messages) {
    const activity = message.activity
    if (activity?.kind !== 'agent_workflow' || activity.parentId) continue
    runs.push(agentWorkflowRunOf(message.id, activity, live))
  }
  return runs
}

export const isAgentWorkflowOver = (run: Pick<AgentWorkflowRun, 'state'>): boolean => run.state === 'done' || run.state === 'failed' || run.state === 'stopped'

/** "Audit · 6 running · 24 done": what a running run is doing, in a line; "Done · 42 agents · 2 failed" once over. */
export function agentWorkflowNote(run: AgentWorkflowRun): string {
  const { counts } = run
  if (run.state === 'starting') return 'Starting'
  if (isAgentWorkflowOver(run)) {
    const head = run.state === 'done' ? 'Done' : run.state === 'failed' ? 'Failed' : 'Stopped'
    return [head, `${counts.started} ${counts.started === 1 ? 'agent' : 'agents'}`, counts.failed ? `${counts.failed} failed` : ''].filter(Boolean).join(' · ')
  }
  return [run.current ?? '', `${counts.running} running`, `${counts.done} done`, counts.failed ? `${counts.failed} failed` : ''].filter(Boolean).join(' · ')
}
