import { useEffect, useId, useMemo, useState } from 'react'
import { stopThreadNow } from '../../lib/stopThread'
import { isRunningSubagent } from '../../../shared/subagents'
import { useSubagents } from '../../hooks/useSubagents'
import { useNativeSubagents } from '../../hooks/useNativeSubagents'
import { useAgentWorkflows } from '../../hooks/useAgentWorkflows'
import { isAgentWorkflowOver } from '../../chat/adapters/agentWorkflows'
import { ChevronRight } from '../../lib/icons'
import { openSubagentThread } from '../../lib/sideThreadActions'
import { useProviderSnapshotsStore } from '../../lib/providerSnapshots'
import { revealSubagent } from '../../stores/chatNavigationStore'
import { ComputerBadgeView } from '../ComputerBadge'
import { useThreadRefMenu } from '../ThreadRefMenu'
import { Collapse } from '../ui/Collapse'
import { SubagentAvatar, useThreadProviderId } from '../SubagentAvatar'
import { subagentBadgeTone, subagentIconId } from '../subagentStatus'
import {
  countRunningSubagents,
  finishedGroupLabel,
  groupLineageSubagents,
  LINEAGE_RUNNING_COUNT,
  lineageModelLabel,
  lineageStatusLabel,
  lineageSubagentName,
  lineageTitle,
  nativeLineageEntry,
  sliceLineage,
  type LineageEntry,
  stopAllSubagents
} from './lineageLogic'
import { SideCardSection, type SideCardSectionContext } from './SideCardSection'
import { WorkflowNode } from './WorkflowNest'
import './lineage.css'

/** Relative labels are minutes-coarse, so a slow tick keeps them fresh without churn. */
const LINEAGE_TICK_MS = 30_000

function useLineageNow(enabled: boolean, tickMs = LINEAGE_TICK_MS): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!enabled) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), tickMs)
    return () => window.clearInterval(timer)
  }, [enabled, tickMs])
  return now
}

/** Which parts of the list the user opened: more running rows, the finished group, and more finished rows. */
export interface LineageOpenParts {
  running: boolean
  finished: boolean
  finishedAll: boolean
}

export const LINEAGE_CLOSED: LineageOpenParts = { running: false, finished: false, finishedAll: false }

interface LineageListProps {
  subagents: readonly LineageEntry[]
  now: number
  /** The provider the thread runs on, for subagents that name none. */
  inheritedProvider?: string | null
  open: LineageOpenParts
  onOpenPart: (part: keyof LineageOpenParts, value: boolean) => void
  /** Opens a subagent's own thread (a remote subagent's thread on its computer). */
  onOpen: (threadId: string) => void
  /** Shows a native subagent's card in the conversation (it has no thread). */
  onReveal?: (callId: string) => void
  /** Stops the work a running subagent is doing. */
  onStop: (childThreadId: string) => void
}

interface LineageRowProps {
  subagent: LineageEntry
  now: number
  inheritedProvider?: string | null
  onOpen: (threadId: string) => void
  onReveal?: (callId: string) => void
  onStop: (childThreadId: string) => void
}

function LineageRow({ subagent, now, inheritedProvider, onOpen, onReveal, onStop }: LineageRowProps) {
  const name = lineageSubagentName(subagent)
  const running = isRunningSubagent(subagent)
  // A native subagent runs inside the thread's own process: only the thread's Stop ends it.
  const stoppable = running && !subagent.native
  const model = subagent.native ? (subagent.nativeLabel ?? null) : lineageModelLabel(subagent)
  // A subagent with a thread of its own: right-click copies its reference. A native one has none.
  const refMenu = useThreadRefMenu(subagent.native ? undefined : subagent.computer?.ref ?? subagent.childThreadId)
  return (
    <li className="lineage-item">
      {refMenu.menu}
      <button
        type="button"
        className={`lineage-row${running ? ' is-working' : ''}`}
        title={name}
        {...refMenu.bind}
        // A remote subagent opens on its computer, where its turns run and its questions are answered.
        onClick={() => (subagent.native ? onReveal?.(subagent.childThreadId) : onOpen(subagent.computer?.ref ?? subagent.childThreadId))}
      >
        <SubagentAvatar providerId={subagentIconId(subagent, inheritedProvider)} tone={subagentBadgeTone(subagent)} />
        <span className="lineage-text">
          <span className="lineage-name">{name}</span>
          {model && <span className="lineage-model">{model}</span>}
          {subagent.computer && !subagent.computer.local && (
            <ComputerBadgeView
              name={subagent.computer.name}
              // Offline is how the computer is now, not how the subagent ended: it may still be working there.
              state={subagent.computer.online ? 'online' : 'offline'}
              offline={running ? 'Offline · it may still be working there' : 'Offline'}
              withName
              className="lineage-computer"
            />
          )}
        </span>
        <span className="lineage-status">{lineageStatusLabel(subagent, now)}</span>
      </button>
      {stoppable && (
        <button
          type="button"
          className="lineage-stop"
          aria-label={`Stop ${name}`}
          onClick={() => onStop(subagent.childThreadId)}
        >
          Stop
        </button>
      )}
    </li>
  )
}

function ShowMoreRow({ count, onExpand }: { count: number; onExpand: () => void }) {
  return (
    <li>
      <button type="button" className="lineage-row lineage-more" aria-expanded={false} onClick={onExpand}>
        Show {count} more
      </button>
    </li>
  )
}

/**
 * Subagents this thread started. A few running ones show first; finished ones fold into one
 * "N finished" row that opens to list them. Renders nothing for an empty list; the section collapses instead.
 */
export function LineageList({ subagents, now, inheritedProvider, open, onOpenPart, onOpen, onReveal, onStop }: LineageListProps) {
  const finishedId = useId()
  if (subagents.length === 0) return null

  const { running, finished } = groupLineageSubagents(subagents)
  const runningSlice = sliceLineage(running, open.running, LINEAGE_RUNNING_COUNT)
  const finishedSlice = sliceLineage(finished, open.finishedAll)
  const rowProps = { now, inheritedProvider, onOpen, onReveal, onStop }
  return (
    <ul className="lineage-list">
      {runningSlice.visible.map((subagent) => <LineageRow key={subagent.childThreadId} subagent={subagent} {...rowProps} />)}
      {runningSlice.hiddenCount > 0 && <ShowMoreRow count={runningSlice.hiddenCount} onExpand={() => onOpenPart('running', true)} />}
      {finished.length > 0 && (
        <li className="lineage-group" data-open={open.finished}>
          <button
            type="button"
            className="lineage-row lineage-group-toggle"
            aria-expanded={open.finished}
            aria-controls={open.finished ? finishedId : undefined}
            onClick={() => onOpenPart('finished', !open.finished)}
          >
            <span className="lineage-group-icon" aria-hidden="true">
              <ChevronRight className="lineage-group-chevron" size={12} strokeWidth={2} />
            </span>
            <span className="lineage-text">
              <span className="lineage-name">{finishedGroupLabel(finished)}</span>
            </span>
            {!open.finished && <span className="lineage-status">{lineageStatusLabel(finished[0], now)}</span>}
          </button>
          <Collapse open={open.finished} as="ul" id={finishedId} className="lineage-list lineage-sublist" itemCount={finishedSlice.visible.length}>
            {finishedSlice.visible.map((subagent) => <LineageRow key={subagent.childThreadId} subagent={subagent} {...rowProps} />)}
            {finishedSlice.hiddenCount > 0 && <ShowMoreRow count={finishedSlice.hiddenCount} onExpand={() => onOpenPart('finishedAll', true)} />}
          </Collapse>
        </li>
      )}
    </ul>
  )
}

/** Lists the subagents the selected thread started. */
export function LineageSection({ threadId }: SideCardSectionContext) {
  const subagents = useSubagents(threadId)
  const native = useNativeSubagents(threadId)
  const entries = useMemo<LineageEntry[]>(() => (native.length ? [...subagents, ...native.map(nativeLineageEntry)] : subagents), [subagents, native])
  const workflows = useAgentWorkflows(threadId)
  const workflowRunning = workflows.filter((run) => !isAgentWorkflowOver(run))
  const inheritedProvider = useThreadProviderId(threadId)
  // Model names come from the providers' lists: a list that loads later renames the rows.
  useProviderSnapshotsStore((state) => state.scopes)
  // Remembering which thread the choices belong to resets the list on a thread change
  // without an effect.
  const [openState, setOpenState] = useState<{ threadId: string | null; parts: LineageOpenParts }>({ threadId: null, parts: LINEAGE_CLOSED })
  const open = threadId !== null && openState.threadId === threadId ? openState.parts : LINEAGE_CLOSED

  // A running workflow's agents show their running time in seconds.
  const now = useLineageNow(entries.length > 0 || workflows.length > 0, workflowRunning.length ? 1000 : LINEAGE_TICK_MS)
  const runningAgents = workflowRunning.reduce((sum, run) => sum + run.counts.running, 0)

  // With nothing to list the section is one quiet line without a heading, like Git without a repository.
  if (entries.length === 0 && workflows.length === 0) {
    return (
      <div className="side-card-section lineage-collapsed" data-thread-id={threadId ?? undefined}>
        <p className="lineage-empty">No subagents started yet</p>
      </div>
    )
  }

  return (
    <SideCardSection
      // A running workflow's agents count as running work.
      title={runningAgents ? `Nest · ${countRunningSubagents(entries) + runningAgents} running` : lineageTitle(entries)}
      // The section was called Lineage; its saved collapse choice keeps that key.
      collapseKey="Lineage"
      threadId={threadId}
      action={
        // Stop all stops each subagent that is working, with everything below it, and leaves this thread's own turn running.
        threadId !== null && countRunningSubagents(subagents) > 0 ? (
          <button
            type="button"
            className="lineage-stop-all"
            aria-label="Stop all subagents"
            onClick={() =>
              void stopAllSubagents({ stopAll: window.mousse.subagents.stopAll, abort: window.mousse.orchestrator.abort }, threadId, subagents)
            }
          >
            Stop all
          </button>
        ) : undefined
      }
    >
      {threadId !== null && workflows.length > 0 && (
        <ul className="lineage-list" aria-label="Workflows">
          {workflows.map((run) => <WorkflowNode key={`${threadId}:${run.id}`} run={run} threadId={threadId} inheritedProvider={inheritedProvider} now={now} />)}
        </ul>
      )}
      <LineageList
        // A thread switch starts a fresh list, so the finished group's reset to closed does not animate.
        key={threadId ?? ''}
        subagents={entries}
        now={now}
        inheritedProvider={inheritedProvider}
        open={open}
        onOpenPart={(part, value) => setOpenState({ threadId, parts: { ...open, [part]: value } })}
        onOpen={(id) => void openSubagentThread(id)}
        // The transcript lands the card's turn, opens a folded group around it and opens the card.
        onReveal={revealSubagent}
        onStop={(childThreadId) => void stopThreadNow(childThreadId)}
      />
    </SideCardSection>
  )
}
