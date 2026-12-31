import { memo, type ComponentType, type ComponentProps, type ReactNode } from "react";
import type { UIMessage } from "ai";
import type { SteerRowState } from "../../../lib/pendingSteers";
import { ArrowTurnForward } from "../../../lib/icons";
import { UserMessage } from "./user-message";
import { agentOriginOfMessage } from "../../adapters/agentOrigin";
import { AgentMessageGroup } from "./agent-message-row";
import { SteerWaitLine, UncertainSteerLine, useSteerWait } from "./steer-hold";
import "../../../styles/steer-group.css";

interface SteerGroupProps {
  /** The messages steered into the reply one after another, in the order sent. */
  messages: UIMessage[];
  UserMessageComponent: ComponentType<ComponentProps<typeof UserMessage>>;
  className?: string;
  enableImagePreview?: boolean;
  /**
   * A steered message's actions (time, Read aloud, Copy, Repeat this), shown on hover or focus: below the last bubble,
   * beside the others (`.joined-message`).
   * No Edit or Undo: a steer has no checkpoint of its own to rewind to.
   */
  renderActions?: (message: UIMessage) => ReactNode;
}

/** What a message the agent does not have yet waits as. One it has (`taken`) looks like any steered message. */
function pendingOf(message: UIMessage): Exclude<SteerRowState, "taken"> | undefined {
  const state = (message.metadata as { steerState?: SteerRowState } | undefined)?.steerState;
  return state === "taken" ? undefined : state;
}

/** The block's messages in order, with those agents sent one after another together. */
function runsOf(messages: UIMessage[]): Array<{ agent: boolean; messages: UIMessage[] }> {
  const runs: Array<{ agent: boolean; messages: UIMessage[] }> = [];
  for (const message of messages) {
    const agent = agentOriginOfMessage(message) !== undefined;
    const last = runs[runs.length - 1];
    if (last?.agent === agent) last.messages.push(message);
    else runs.push({ agent, messages: [message] });
  }
  return runs;
}

/**
 * Messages sent into a reply that was already running (Steer), where they entered it: one block under a
 * single "Steer" label, the bubbles stacked tight, so several steers read as one interruption. A steer the turn has not
 * read yet shows there too, with why it waits; one whose delivery is uncertain says so, with Resend and Dismiss.
 * A message another agent sent is its small row instead (`AgentMessageRow`), several in a row one row that opens on
 * them; it is not the person's steer, so a block of only those has no "Steer" label.
 */
export const SteerGroup = memo(function SteerGroup({ messages, UserMessageComponent, className, enableImagePreview, renderActions }: SteerGroupProps) {
  // While the turn has not read one of these steers, the label row says what it waits for.
  const steerWait = useSteerWait();
  const wait = steerWait?.wait;
  const unread = messages.filter((message) => pendingOf(message) === "waiting" || pendingOf(message) === "held");
  const waiting = wait && unread.some((message) => wait.messageIds.includes(message.id)) ? wait : undefined;
  // The provider holds it and names no reason: said only when that lasts (`.is-late`), as it usually goes in at once.
  const holding = !waiting && Boolean(steerWait?.threadId) && unread.length > 0;
  const runs = runsOf(messages);
  const steered = runs.some((run) => !run.agent);
  const item = (message: UIMessage, joined: boolean, agent: boolean) => (
    // `data-prompt-id`: each steered message has its own tick on the prompt rail, which finds it by that id.
    <div
      key={message.id}
      data-steered-id={message.id}
      data-prompt-id={message.id}
      data-steer-pending={pendingOf(message)}
      className={`${agent ? "agent-message-item" : "steer-group-item"} group/user-message${joined ? " joined-message" : ""}`}
    >
      <UserMessageComponent message={message} className={className} enableImagePreview={enableImagePreview} />
      {renderActions?.(message)}
      {pendingOf(message) === "uncertain" ? <UncertainSteerLine itemId={message.id} threadId={steerWait?.threadId} /> : null}
    </div>
  );
  return (
    <div className="steer-group" role="group" aria-label={steered ? "Steered messages" : "Messages from agents"} data-steer-group={messages[0]?.id}>
      {(steered || waiting) && (
        <div className="steer-group-label">
          {steered && (
            <span className="steer-group-title" title="Sent into the reply while it ran">
              <ArrowTurnForward size={12} strokeWidth={1.8} aria-hidden="true" />
              Steer
            </span>
          )}
          {waiting ? <SteerWaitLine wait={waiting} /> : null}
          {holding ? <span className="steer-hold-wait is-late" title="Goes in at the agent's next step.">· Waiting for next step</span> : null}
        </div>
      )}
      <div className="steer-group-messages">
        {runs.map((run) => {
          const rows = run.messages.map((message) => item(message, !run.agent && message !== run.messages[run.messages.length - 1], run.agent));
          return run.agent && rows.length > 1
            ? <AgentMessageGroup key={`agents-${run.messages[0]!.id}`} messageIds={run.messages.map(({ id }) => id)} origins={run.messages.map((message) => agentOriginOfMessage(message)!)}>{rows}</AgentMessageGroup>
            : rows;
        })}
      </div>
    </div>
  );
});
