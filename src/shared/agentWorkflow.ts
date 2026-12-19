/**
 * A workflow a runtime runs inside a thread (Claude Code's `Workflow` tool): one call that starts many background
 * agents in phases. Mousse never sees those agents in the run's tool stream; it reads the run's folder on disk
 * (`mms/run/agentWorkflowRuns.ts`) and keeps what it found on the call's row (`AgentActivityItem` of kind
 * `agent_workflow`), so the transcript card, the background-work pill and Nest all read the same record. Watch only:
 * mirroring a workflow gives nobody any authority over it.
 */

export type AgentWorkflowAgentState = 'running' | 'done' | 'failed' | 'stopped'
export type AgentWorkflowState = 'running' | 'done' | 'failed' | 'stopped'

/** One agent of the run, as its journal names it. */
export interface AgentWorkflowAgent {
  /** The runtime's agent id (its log is `agent-<id>.jsonl` in the run's folder). */
  id: string
  /** The script's label for it ("batch 12", "chat-store"); the id when it gave none. */
  label: string
  /** The phase the script started it in, when it named one. */
  phase?: string
  state: AgentWorkflowAgentState
  /** When Mousse first saw it start (the journal has no times), or its log's first write. */
  startedAt?: string
  /** When Mousse saw its result. */
  endedAt?: string
}

/** What Mousse knows of a run, on its call's row. Replaced whole on each change; `rev` grows by one each time. */
export interface AgentWorkflowProgress {
  rev: number
  state: AgentWorkflowState
  /** In the order they started. */
  agents: AgentWorkflowAgent[]
  /**
   * Agents left off `agents` to keep the row small (the earliest finished ones go first), counted, and counted again by
   * phase (`''` for none) so a phase whose agents were all left off still reads as done.
   */
  unlisted?: AgentWorkflowEndedCounts & { phases?: Record<string, AgentWorkflowEndedCounts> }
  /** When the run ended, as the runtime reported it. */
  endedAt?: string
}

export interface AgentWorkflowEndedCounts {
  done: number
  failed: number
  stopped: number
}

/** The most agents a row keeps by name; past it the earliest finished ones are only counted (`unlisted`). */
export const AGENT_WORKFLOW_AGENTS_KEPT = 400

/** The longest phase name kept. */
const PHASE_NAME_CHARS = 120

/**
 * A phase's name as the run's script declares it and as its journal names it, kept the same way on both sides so the
 * two match: one line, at most `PHASE_NAME_CHARS`.
 */
export function agentWorkflowPhaseName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const line = value.replace(/\s+/g, ' ').trim()
  if (!line) return undefined
  return line.length > PHASE_NAME_CHARS ? `${line.slice(0, PHASE_NAME_CHARS - 1)}…` : line
}

export type AgentWorkflowPhaseState = 'waiting' | 'active' | 'done'

export interface AgentWorkflowPhaseView {
  name: string
  running: number
  done: number
  failed: number
  stopped: number
  /** Agents of the phase that ended, however they ended. */
  ended: number
  state: AgentWorkflowPhaseState
}

export interface AgentWorkflowCounts {
  running: number
  done: number
  failed: number
  stopped: number
  /** Every agent that ended, however it ended. */
  ended: number
  /** Every agent the run started so far. The journal never says how many it will start. */
  started: number
}

/** How many of the run's agents run, finished, failed or were stopped, counting the unlisted ones. */
export function agentWorkflowCounts(progress: AgentWorkflowProgress | undefined): AgentWorkflowCounts {
  const counts = { running: 0, done: 0, failed: 0, stopped: 0 }
  for (const agent of progress?.agents ?? []) counts[agent.state] += 1
  const unlisted = progress?.unlisted
  if (unlisted) {
    counts.done += unlisted.done
    counts.failed += unlisted.failed
    counts.stopped += unlisted.stopped
  }
  const ended = counts.done + counts.failed + counts.stopped
  return { ...counts, ended, started: ended + counts.running }
}

/**
 * The run's phases in order: the ones its script declared, then any other its agents named. A phase is done once a
 * later one started (or the run ended) and nothing of it runs; one nothing started yet waits.
 */
export function agentWorkflowPhases(declared: readonly string[] | undefined, progress: AgentWorkflowProgress | undefined): AgentWorkflowPhaseView[] {
  const names: string[] = []
  const add = (name: string | undefined) => {
    if (name && !names.includes(name)) names.push(name)
  }
  for (const name of declared ?? []) add(agentWorkflowPhaseName(name))
  for (const agent of progress?.agents ?? []) add(agent.phase)
  for (const name of Object.keys(progress?.unlisted?.phases ?? {})) add(name || undefined)
  const over = progress !== undefined && progress.state !== 'running'
  const views = names.map((name): AgentWorkflowPhaseView => {
    const mine = (progress?.agents ?? []).filter((agent) => agent.phase === name)
    const left = progress?.unlisted?.phases?.[name]
    const count = (state: AgentWorkflowAgentState) => mine.filter((agent) => agent.state === state).length
    const running = count('running')
    const done = count('done') + (left?.done ?? 0)
    const failed = count('failed') + (left?.failed ?? 0)
    const stopped = count('stopped') + (left?.stopped ?? 0)
    const ended = done + failed + stopped
    return { name, running, done, failed, stopped, ended, state: running || ended ? 'active' : 'waiting' }
  })
  // A started phase with nothing running is done once a later phase started, or the run is over.
  const lastStarted = views.reduce((found, view, index) => (view.running || view.ended ? index : found), -1)
  return views.map((view, index) =>
    view.state === 'active' && !view.running && (over || index < lastStarted) ? { ...view, state: 'done' } : view
  )
}

/** The phase the run is in: the last one with agents running, else the last one that started. */
export function agentWorkflowCurrentPhase(phases: readonly AgentWorkflowPhaseView[]): string | undefined {
  const running = [...phases].reverse().find((phase) => phase.running > 0)
  return (running ?? [...phases].reverse().find((phase) => phase.state !== 'waiting'))?.name
}

/** "3 running · 24 done · 1 failed": the closed pill's and the card's count line; `running: false` leaves the running count out. */
export function agentWorkflowCountLine(counts: AgentWorkflowCounts, options: { running?: boolean } = {}): string {
  const parts = [
    options.running !== false ? `${counts.running} running` : '',
    `${counts.done} done`,
    counts.failed ? `${counts.failed} failed` : '',
    counts.stopped ? `${counts.stopped} stopped` : ''
  ].filter(Boolean)
  return parts.join(' · ')
}

/** One agent's log, as the window reads it (`window.mousse.agentWorkflows.agentLog`) for the agent's page. */
export interface AgentWorkflowAgentLog {
  /** The task the script computed for the agent, without the runtime's frame around it. */
  task: string | null
  /** What the agent ended with: its structured output or its last words. */
  report: string | null
  /** A root row standing for the agent first, then each call it made under it, in order. */
  rows: import('./types').ChatMessage[]
  /**
   * What the agent wrote between its calls (its notes on the way, and its last words), in order. `after` is the id of
   * the row of the call it followed, null before its first call; `last` marks what it wrote after its last call once it
   * ended (its report).
   */
  notes?: Array<{ text: string; at: string; after: string | null; last?: true }>
  /** Its last call has no result yet. */
  open: boolean
  /** The model it ran on, when the log says. */
  model: string | null
  /** When the log was last written; null while there is none. */
  updatedAt?: string | null
}
