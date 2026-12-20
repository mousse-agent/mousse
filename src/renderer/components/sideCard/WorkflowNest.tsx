import { useEffect, useId, useRef, useState } from 'react'
import { ChevronRight, Workflow } from '../../lib/icons'
import type { AgentWorkflowAgent } from '../../../shared/agentWorkflow'
import { agentWorkflowNote, isAgentWorkflowOver, type AgentWorkflowRun } from '../../chat/adapters/agentWorkflows'
import { formatElapsed } from '../../chat/components/agent-elements/tools/subagent-card-logic'
import { useAgentWorkflowViewStore } from '../../stores/agentWorkflowViewStore'
import { openNativeSubagent } from '../../lib/sideThreadActions'
import type { ClickModifiers } from '../../lib/sidePanelOpen'
import { Collapse } from '../ui/Collapse'
import { isQualifiedId } from '../../../shared/threadRef'
import { SubagentAvatar } from '../SubagentAvatar'
import { LINEAGE_RUNNING_COUNT, sliceLineage } from './lineageLogic'

/** Most finished agents the open group lists before "Show N more". */
export const WORKFLOW_FINISHED_SHOWN = 10

const msOf = (iso: string | undefined): number | null => {
  const ms = iso ? Date.parse(iso) : NaN
  return Number.isFinite(ms) ? ms : null
}

/** Running agents, oldest first: the one that has gone longest is the one to look at. */
export function runningWorkflowAgents(agents: readonly AgentWorkflowAgent[]): AgentWorkflowAgent[] {
  return agents.filter((agent) => agent.state === 'running').sort((a, b) => (msOf(a.startedAt) ?? 0) - (msOf(b.startedAt) ?? 0))
}

/** Finished agents: failed and stopped ones first, then the latest to finish. */
export function finishedWorkflowAgents(agents: readonly AgentWorkflowAgent[]): AgentWorkflowAgent[] {
  const rank = (agent: AgentWorkflowAgent) => (agent.state === 'failed' ? 0 : agent.state === 'stopped' ? 1 : 2)
  return agents
    .filter((agent) => agent.state !== 'running')
    .sort((a, b) => rank(a) - rank(b) || (msOf(b.endedAt) ?? 0) - (msOf(a.endedAt) ?? 0))
}

const AGENT_STATUS: Record<AgentWorkflowAgent['state'], string> = { running: 'Working', done: 'Done', failed: 'Failed', stopped: 'Stopped' }

function WorkflowAgentRow({ agent, run, threadId, inheritedProvider, now }: { agent: AgentWorkflowAgent; run: AgentWorkflowRun; threadId: string; inheritedProvider: string | null; now: number }) {
  const running = agent.state === 'running'
  const started = msOf(agent.startedAt)
  const status = running ? (started !== null ? formatElapsed(now - started) : 'Working') : AGENT_STATUS[agent.state]
  const tone = running ? 'running' : agent.state === 'done' ? 'done' : agent.state === 'failed' ? 'failed' : 'idle'
  // An agent's log is read where the run writes it: a thread on another computer has it there, not here.
  const readable = Boolean(run.dir) && !isQualifiedId(threadId)
  const open = (event: ClickModifiers) =>
    readable && void openNativeSubagent({
      threadId,
      toolCallId: run.id,
      workflowAgent: { agentId: agent.id, dir: run.dir ?? '', label: agent.label, ...(agent.phase ? { phase: agent.phase } : {}), runTitle: run.title }
    }, event)
  return (
    <li className="lineage-item">
      <button
        type="button"
        className={`lineage-row${running ? ' is-working' : ''}`}
        title={readable ? agent.label : `${agent.label}: its log is on the computer that runs the workflow`}
        aria-label={`${agent.label}${agent.phase ? `, ${agent.phase}` : ''}, ${running ? `working ${status}` : status}. ${readable ? 'Open its log' : 'Its log is on the computer that runs the workflow'}`}
        aria-disabled={!readable || undefined}
        onClick={open}
      >
        <SubagentAvatar providerId={inheritedProvider ?? ''} tone={tone} />
        <span className="lineage-text">
          <span className="lineage-name">{agent.label}</span>
          {agent.phase && <span className="lineage-model">{agent.phase}</span>}
        </span>
        <span className={`lineage-status${agent.state === 'failed' ? ' awf-failed' : ''}`}>{status}</span>
      </button>
    </li>
  )
}

function ShowMore({ count, onExpand }: { count: number; onExpand: () => void }) {
  return (
    <li>
      <button type="button" className="lineage-row lineage-more" aria-expanded={false} onClick={onExpand}>
        Show {count} more
      </button>
    </li>
  )
}

interface WorkflowNodeProps {
  run: AgentWorkflowRun
  threadId: string
  inheritedProvider: string | null
  now: number
}

/**
 * A runtime workflow in Nest: one node for the run (its name, its phase and counts, its time), open while it runs,
 * with its agents under it. A few running agents show; the ones that finished fold into one group, failed ones first
 * and marked. An agent opens its log on its own page, as a native subagent's does. Watch only: the run is stopped from
 * the background-work pill or the thread's Stop, never from here.
 */
export function WorkflowNode({ run, threadId, inheritedProvider, now }: WorkflowNodeProps) {
  const over = isAgentWorkflowOver(run)
  const [open, setOpen] = useState<boolean | null>(null)
  const [runningAll, setRunningAll] = useState(false)
  const [finishedOpen, setFinishedOpen] = useState(false)
  const [finishedAll, setFinishedAll] = useState(false)
  const nodeRef = useRef<HTMLButtonElement>(null)
  const agentsId = useId()
  const finishedId = useId()
  // Open while it runs, folded once it is over, until the person chooses.
  const isOpen = open ?? !over
  const reveal = useAgentWorkflowViewStore((state) => (state.reveal?.threadId === threadId && state.reveal.runId === run.id ? state.reveal.seq : null))

  useEffect(() => {
    if (reveal === null) return
    setOpen(true)
    const node = nodeRef.current
    if (node) {
      node.scrollIntoView?.({ block: 'nearest', behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
      node.focus({ preventScroll: true })
    }
    useAgentWorkflowViewStore.getState().taken(reveal)
  }, [reveal])

  const running = runningWorkflowAgents(run.agents)
  const finished = finishedWorkflowAgents(run.agents)
  const runningSlice = sliceLineage(running, runningAll, LINEAGE_RUNNING_COUNT)
  const finishedSlice = sliceLineage(finished, finishedAll, WORKFLOW_FINISHED_SHOWN)
  const elapsed = run.startedAt !== null ? formatElapsed(Math.max(0, (run.endedAt ?? now) - run.startedAt)) : null
  const sub = over ? `Workflow · ${agentWorkflowNote(run).split(' · ').slice(1).join(' · ')}` : `Workflow · ${[run.current, `${run.counts.done} done`].filter(Boolean).join(' · ')}`
  const status = over ? (run.state === 'done' ? 'Done' : run.state === 'failed' ? 'Failed' : 'Stopped') : elapsed ?? 'Starting'
  const rowProps = { run, threadId, inheritedProvider, now }
  return (
    <li className="lineage-item lineage-group awf-node" data-open={isOpen}>
      <button
        ref={nodeRef}
        type="button"
        className={`lineage-row${over ? '' : ' is-working'}`}
        aria-expanded={isOpen}
        aria-controls={isOpen ? agentsId : undefined}
        title={run.description ?? run.title}
        onClick={() => setOpen(!isOpen)}
      >
        <span className="awf-node-mark" data-state={run.state} aria-hidden="true">
          <Workflow size={14} />
        </span>
        <span className="lineage-text">
          <span className="lineage-name">{run.title}</span>
          <span className="lineage-model">{sub}</span>
        </span>
        <span className={`lineage-status${run.state === 'failed' ? ' awf-failed' : ''}`}>{status}</span>
      </button>
      <Collapse open={isOpen} as="ul" id={agentsId} className="lineage-list awf-agents" itemCount={runningSlice.visible.length + 1}>
        {runningSlice.visible.map((agent) => <WorkflowAgentRow key={agent.id} agent={agent} {...rowProps} />)}
        {runningSlice.hiddenCount > 0 && <ShowMore count={runningSlice.hiddenCount} onExpand={() => setRunningAll(true)} />}
        {finished.length > 0 && (
          <li className="lineage-group" data-open={finishedOpen}>
            <button
              type="button"
              className="lineage-row lineage-group-toggle"
              aria-expanded={finishedOpen}
              aria-controls={finishedOpen ? finishedId : undefined}
              onClick={() => setFinishedOpen(!finishedOpen)}
            >
              <span className="lineage-group-icon" aria-hidden="true">
                <ChevronRight className="lineage-group-chevron" size={12} strokeWidth={2} />
              </span>
              <span className="lineage-text">
                <span className="lineage-name">
                  {`${run.counts.ended} finished`}
                  {run.counts.failed > 0 && <> · <span className="awf-failed">{run.counts.failed} failed</span></>}
                </span>
              </span>
            </button>
            <Collapse open={finishedOpen} as="ul" id={finishedId} className="lineage-list lineage-sublist" itemCount={finishedSlice.visible.length}>
              {finishedSlice.visible.map((agent) => <WorkflowAgentRow key={agent.id} agent={agent} {...rowProps} />)}
              {finishedSlice.hiddenCount > 0 && <ShowMore count={finishedSlice.hiddenCount} onExpand={() => setFinishedAll(true)} />}
            </Collapse>
          </li>
        )}
        {run.state === 'starting' && !run.agents.length && (
          <li className="lineage-row awf-agents-empty">No agents started yet</li>
        )}
      </Collapse>
    </li>
  )
}
