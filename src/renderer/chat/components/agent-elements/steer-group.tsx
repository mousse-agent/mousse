import { memo, type ComponentType, type ComponentProps, type ReactNode } from "react";
import type { UIMessage } from "ai";
import { ArrowTurnForward } from "../../../lib/icons";
import { UserMessage } from "./user-message";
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

function pendingOf(message: UIMessage): "waiting" | "uncertain" | undefined {
  return (message.metadata as { steerState?: "waiting" | "uncertain" } | undefined)?.steerState;
}

/**
 * Messages sent into a reply that was already running (Steer), where they entered it: one block under a
 * single "Steer" label, the bubbles stacked tight, so several steers read as one interruption. A steer the turn has not
 * read yet shows there too, with why it waits; one whose delivery is uncertain says so, with Resend and Dismiss.
 */
export const SteerGroup = memo(function SteerGroup({ messages, UserMessageComponent, className, enableImagePreview, renderActions }: SteerGroupProps) {
  // While the turn has not read one of these steers, the label row says what it waits for.
  const steerWait = useSteerWait();
  const wait = steerWait?.wait;
  const waiting = wait && messages.some((message) => pendingOf(message) === "waiting" && wait.messageIds.includes(message.id)) ? wait : undefined;
  return (
    <div className="steer-group" role="group" aria-label="Steered messages" data-steer-group={messages[0]?.id}>
      <div className="steer-group-label">
        <span className="steer-group-title" title="Sent into the reply while it ran">
          <ArrowTurnForward size={12} strokeWidth={1.8} aria-hidden="true" />
          Steer
        </span>
        {waiting ? <SteerWaitLine wait={waiting} threadId={steerWait?.threadId} /> : null}
      </div>
      <div className="steer-group-messages">
        {messages.map((message, index) => (
          // `data-prompt-id`: each steered message has its own tick on the prompt rail, which finds it by that id.
          <div key={message.id} data-steered-id={message.id} data-prompt-id={message.id} data-steer-pending={pendingOf(message)} className={`steer-group-item group/user-message${index < messages.length - 1 ? " joined-message" : ""}`}>
            <UserMessageComponent message={message} className={className} enableImagePreview={enableImagePreview} />
            {renderActions?.(message)}
            {pendingOf(message) === "uncertain" ? <UncertainSteerLine itemId={message.id} threadId={steerWait?.threadId} /> : null}
          </div>
        ))}
      </div>
    </div>
  );
});
