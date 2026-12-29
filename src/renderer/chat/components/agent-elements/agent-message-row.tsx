import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { AgentOrigin } from "../../../../shared/types";
import { Clock, MessageSquare } from "../../../lib/icons";
import { BotSenderFace, SenderName, SendersName, useMessageSender } from "./agent-sender";
import { FIND_REVEAL_EVENT } from "./find/reveal";
import { useFoldLayout } from "./message-fold";
import { NoticeGroupRow, NoticeMark, OpenableRow } from "./tools/SubagentNotice";
import { cn } from "./utils/cn";

/** The messages open now, by id: one stays open when others join its row, or the transcript drops it out of view for a while. */
const openMessages = new Set<string>();

/**
 * A message another agent or a bot sent into the thread: the same quiet row as a note, who sent it and the start of its
 * words, that opens in place on the whole message (`children`). The message stays in the page while the row is closed,
 * so Find and a quote's jump find their words there and open it.
 */
export function AgentMessageRow({ messageId, origin, preview, className, children }: {
  messageId: string;
  origin: AgentOrigin;
  preview: string;
  className?: string;
  children: ReactNode;
}) {
  const sender = useMessageSender(origin);
  const [open, setOpenState] = useState(() => openMessages.has(messageId));
  const setOpen = useCallback((next: boolean) => {
    if (next) openMessages.add(messageId);
    else openMessages.delete(messageId);
    setOpenState(next);
  }, [messageId]);
  const words = useRef<HTMLDivElement>(null);
  const layout = useFoldLayout();
  useEffect(() => {
    const element = words.current;
    if (!element || open) return;
    // Laid out before the event returns: the match is measured right after it.
    const reveal = () => flushSync(() => setOpen(true));
    element.addEventListener(FIND_REVEAL_EVENT, reveal);
    return () => element.removeEventListener(FIND_REVEAL_EVENT, reveal);
  }, [open, setOpen]);
  return (
    <div className={cn("agent-message", className)}>
      <div className="subagent-notice" role="note" aria-label="Message from an agent">
        <OpenableRow
          mark={sender.kind === "agent" ? <NoticeMark icon={MessageSquare} tone="done" /> : <BotSenderFace sender={sender} />}
          name={<SenderName origin={origin} sender={sender} />}
          detail={preview}
          open={open}
          onToggle={() => {
            // Closing near the end of a running reply: the view lands on the new end, over no held space.
            if (open) layout.closing();
            setOpen(!open);
          }}
        >
          <div ref={words} className="subagent-notice-words" data-kind="message" hidden={!open}>
            {children}
          </div>
        </OpenableRow>
      </div>
    </div>
  );
}

/**
 * The triggering prompt of an automation run: collapsed into a single quiet row so the run's report leads the view,
 * while keeping the full prompt expandable in place and searchable via Find.
 */
export function AutomationPromptRow({ messageId, preview, className, children }: {
  messageId: string;
  preview: string;
  className?: string;
  children: ReactNode;
}) {
  const [open, setOpenState] = useState(() => openMessages.has(messageId));
  const setOpen = useCallback((next: boolean) => {
    if (next) openMessages.add(messageId);
    else openMessages.delete(messageId);
    setOpenState(next);
  }, [messageId]);
  const words = useRef<HTMLDivElement>(null);
  const layout = useFoldLayout();
  useEffect(() => {
    const element = words.current;
    if (!element || open) return;
    const reveal = () => flushSync(() => setOpen(true));
    element.addEventListener(FIND_REVEAL_EVENT, reveal);
    return () => element.removeEventListener(FIND_REVEAL_EVENT, reveal);
  }, [open, setOpen]);
  return (
    <div className={cn("agent-message", className)} data-testid="automation-prompt-row">
      <div className="subagent-notice" role="note" aria-label="Automation prompt">
        <OpenableRow
          mark={<NoticeMark icon={Clock} tone="done" />}
          name="Automation prompt"
          detail={preview}
          open={open}
          onToggle={() => {
            if (open) layout.closing();
            setOpen(!open);
          }}
        >
          <div ref={words} className="subagent-notice-words" data-kind="message" hidden={!open}>
            {children}
          </div>
        </OpenableRow>
      </div>
    </div>
  );
}

/** Several agent messages in a row, behind one row that says how many and from whom; it opens on each one's own row. */
export function AgentMessageGroup({ messageIds, origins, children }: { messageIds: readonly string[]; origins: readonly AgentOrigin[]; children: ReactNode }) {
  const [initiallyOpen] = useState(() => messageIds.some((id) => openMessages.has(id)));
  return (
    <div className="agent-message">
      <NoticeGroupRow initiallyOpen={initiallyOpen} mark={<NoticeMark icon={MessageSquare} tone="done" />} label={<>{origins.length} messages from <SendersName origins={origins} /></>}>
        <div className="wake-notice-group-items">{children}</div>
      </NoticeGroupRow>
    </div>
  );
}
