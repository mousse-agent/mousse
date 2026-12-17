import { Fragment, useContext, useEffect, useState } from "react";
import { Workflow } from "../../../../lib/icons";
import { useAppStore } from "../../../../stores/appStore";
import { useBackgroundLive } from "../../../../hooks/useNativeSubagents";
import { showAgentWorkflow } from "../../../../stores/agentWorkflowViewStore";
import { getToolStatus } from "../utils/format-tool";
import { TranscriptThread } from "../thread-images";
import { GenericTool } from "./generic-tool";
import { toolRegistry } from "./tool-registry";
import {
  agentWorkflowNote,
  agentWorkflowRunOf,
  isAgentWorkflowOver,
  type AgentWorkflowRecord,
  type AgentWorkflowRun,
} from "../../../adapters/agentWorkflows";
import { formatElapsed } from "./subagent-card-logic";
import { ToolRowBase } from "./tool-row-base";
import "./workflow-tool.css";

function useNow(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [enabled]);
  return now;
}

/** How long the run has gone, or took. */
export function workflowElapsed(run: Pick<AgentWorkflowRun, "startedAt" | "endedAt">, now: number): string | null {
  if (run.startedAt === null) return null;
  const end = run.endedAt ?? now;
  return formatElapsed(Math.max(0, end - run.startedAt));
}

/** One phase on the live card: a dot (accent while it runs, green once done, hollow while it waits), its name and its count. */
function PhaseChip({ phase }: { phase: AgentWorkflowRun["phases"][number] }) {
  const count = phase.state === "waiting" ? "" : phase.state === "done" ? ` ${phase.ended}` : ` ${phase.ended}/${phase.ended + phase.running}`;
  return (
    <span className="awf-phase" data-state={phase.state}>
      <span className="awf-phase-mark" aria-hidden="true" />
      {phase.name}
      {count && <span className="awf-phase-count">{count}</span>}
    </span>
  );
}

/**
 * A runtime workflow at its call in the transcript. While it runs: its row, then its phases in order and how many of
 * its agents run, finished and failed, with its time. Once it is over: one quiet row that says how it ended. Either
 * opens the run in Nest, where its agents are.
 */
export function WorkflowTool({ part }: { part: any }) {
  // A row saved before workflows were followed is a plain call with its result text: it keeps the plain row.
  const typed = Boolean(part.output) && typeof part.output === "object" && typeof part.output.status === "string";
  return typed ? <WorkflowCard part={part} /> : <PlainWorkflowRow part={part} />;
}

/** A Workflow call with no record of its run: the registry's row, in the state the call ended in. */
function PlainWorkflowRow({ part }: { part: any }) {
  const meta = toolRegistry["tool-Workflow"]!;
  const { isPending, isError } = getToolStatus(part);
  return <GenericTool icon={meta.icon} title={meta.title(part)} subtitle={meta.subtitle?.(part)} isPending={isPending} isError={isError} />;
}

function WorkflowCard({ part }: { part: any }) {
  // The thread whose transcript holds the call (a subagent's beside its parent's), else the open one.
  const activeThreadId = useAppStore((state) => state.activeThreadId);
  const threadId = useContext(TranscriptThread) ?? activeThreadId;
  const live = useBackgroundLive(threadId);
  const record = { ...(part.input ?? {}), ...(part.output ?? {}) } as AgentWorkflowRecord;
  const run = agentWorkflowRunOf(String(part.toolCallId ?? ""), record, live);
  const over = isAgentWorkflowOver(run);
  const now = useNow(!over);
  const time = workflowElapsed(run, now);
  const reveal = threadId ? () => void showAgentWorkflow(threadId, run.id) : undefined;

  if (over) {
    const note = agentWorkflowNote(run);
    const label = run.state === "done" ? "Ran workflow" : run.state === "failed" ? "Workflow failed" : "Workflow stopped";
    return (
      <button
        type="button"
        className="awf-card awf-summary"
        data-state={run.state}
        aria-label={`${label} ${run.title}: ${note}. Show it in Nest`}
        title="Show it in Nest"
        onClick={reveal}
      >
        <ToolRowBase
          icon={<Workflow size={18} className="shrink-0" />}
          completeLabel={label}
          isAnimating={false}
          failed={run.state === "failed"}
          detail={run.title}
          badge={
            <span className="awf-summary-note">
              {note.split(" · ").slice(1).map((part, index) => (
                <Fragment key={index}>
                  {index > 0 && " · "}
                  <span className={part.endsWith("failed") ? "awf-failed" : undefined}>{part}</span>
                </Fragment>
              ))}
              {time && <span className="awf-time">{time}</span>}
            </span>
          }
        />
      </button>
    );
  }

  const { counts } = run;
  return (
    <div className="awf-card" data-state={run.state}>
      <button type="button" className="awf-head" aria-label={`Workflow ${run.title}: ${agentWorkflowNote(run)}. Show it in Nest`} title="Show it in Nest" onClick={reveal}>
        <ToolRowBase icon={<Workflow size={18} className="shrink-0" />} shimmerLabel="Workflow" completeLabel="Workflow" isAnimating detail={run.title} />
      </button>
      <div className="awf-body">
        {run.phases.length > 0 && (
          <div className="awf-phases" aria-label="Phases">
            {run.phases.map((phase, index) => (
              <Fragment key={phase.name}>
                {index > 0 && <span className="awf-phase-arrow" aria-hidden="true">→</span>}
                <PhaseChip phase={phase} />
              </Fragment>
            ))}
          </div>
        )}
        <div className="awf-counts">
          <span className="awf-counts-text">
            {run.state === "starting" ? "Starting" : `${counts.running} running · ${counts.done} done`}
            {counts.failed > 0 && <> · <span className="awf-failed">{counts.failed} failed</span></>}
          </span>
          {time && <span className="awf-time">{time}</span>}
        </div>
      </div>
    </div>
  );
}
