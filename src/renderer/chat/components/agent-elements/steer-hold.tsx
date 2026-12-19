import { createContext, useContext, useEffect, useState } from "react";
import type { SteerWaitReason, SteerWaitState } from "../../../../shared/types";

/**
 * What the Steer block reads about the live turn's waiting steers: the thread, and its turn's `steerWait` (why the
 * turn has not read them yet). Without it (a list shown on its own) the block shows no wait line and no action.
 */
export type SteerWaitContextValue = { threadId?: string | null; wait?: SteerWaitState };

export const SteerWaitContext = createContext<SteerWaitContextValue | null>(null);

export function useSteerWait(): SteerWaitContextValue | null {
  return useContext(SteerWaitContext);
}

/** The wait line's words, exactly as the service gives the reason; what it waits for in full goes in the tooltip. */
export function steerWaitWords(reason: SteerWaitReason): { label: string; title: string } {
  switch (reason.kind) {
    case "approval":
      return { label: "Waiting for your answer", title: "Goes in once you answer the request. A message does not answer it." };
    case "compaction":
      return { label: "Waiting for compaction", title: "Goes in once the context is compacted." };
    case "turn_end":
      return { label: "Waiting for turn to end", title: "Goes in when the turn ends." };
    case "tool": {
      const [first] = reason.calls;
      const many = reason.calls.length > 1;
      const label = many ? `Waiting for ${reason.calls.length} tools` : `Waiting for ${first?.name ?? "a tool"}`;
      const list = reason.calls.map((call) => (call.detail ? `${call.name}: ${call.detail}` : call.name)).join("\n");
      return { label, title: `Goes in when ${many ? "they finish" : "it finishes"}${list ? `\n${list}` : ""}` };
    }
  }
}

/**
 * "Waiting for Bash · Interrupt & send" in the Steer block's label row. Interrupt & send is offered only while the
 * wait can be interrupted; it names the wait it was shown for (`waitRev`), so a click that comes after the wait
 * changed (the tool ended and another began, a question appeared) is refused and the new wait shows instead.
 */
export function SteerWaitLine({ wait, threadId }: { wait: SteerWaitState; threadId?: string | null }) {
  const [sending, setSending] = useState<number | null>(null);
  // A new wait shows its own button.
  const live = sending === wait.waitRev ? sending : null;
  useEffect(() => {
    if (sending !== null && sending !== wait.waitRev) setSending(null);
  }, [sending, wait.waitRev]);
  const words = steerWaitWords(wait.reason);
  const interrupt = async () => {
    if (live !== null || !threadId) return;
    setSending(wait.waitRev);
    try {
      const result = await window.mousse.queue.interrupt({ threadId, runId: wait.runId, waitRev: wait.waitRev });
      if (!result.ok) setSending(null);
    } catch {
      setSending(null);
    }
  };
  return (
    <>
      <span className="steer-group-sep" aria-hidden="true">·</span>
      <span className="steer-hold-wait" title={words.title} data-steer-wait={wait.reason.kind}>
        {words.label}
      </span>
      {threadId && wait.reason.interruptible ? (
        <>
          <span className="steer-group-sep" aria-hidden="true">·</span>
          <button
            type="button"
            className="steer-hold-send"
            title={live !== null ? undefined : "Stop what the turn is doing and send this now"}
            aria-label={live !== null ? "Interrupting…" : "Interrupt & send"}
            aria-busy={live !== null ? true : undefined}
            // Not `disabled`: the button keeps keyboard focus while it sends.
            aria-disabled={live !== null ? true : undefined}
            onClick={() => void interrupt()}
          >
            {live !== null ? "Interrupting…" : "Interrupt & send"}
          </button>
        </>
      ) : null}
    </>
  );
}

/**
 * A message whose delivery is uncertain (the turn may have read it before Mousse stopped): "May have been delivered",
 * with Resend (send it again as a message of its own) and Dismiss. Nothing is sent again on its own.
 */
export function UncertainSteerLine({ itemId, threadId }: { itemId: string; threadId?: string | null }) {
  const [busy, setBusy] = useState(false);
  const resolve = async (action: "resend" | "dismiss") => {
    if (busy || !threadId) return;
    setBusy(true);
    try {
      await window.mousse.queue.resolveUncertain(threadId, itemId, action, crypto.randomUUID());
    } catch {
      setBusy(false);
    }
  };
  return (
    <div className="steer-uncertain" data-steer-uncertain={itemId}>
      <span className="steer-hold-wait" title="Mousse stopped while the turn had it: it may or may not have been read.">
        May have been delivered
      </span>
      {threadId ? (
        <>
          <span className="steer-group-sep" aria-hidden="true">·</span>
          <button type="button" className="steer-hold-send" aria-disabled={busy || undefined} onClick={() => void resolve("resend")}>
            Resend
          </button>
          <span className="steer-group-sep" aria-hidden="true">·</span>
          <button type="button" className="steer-hold-send" aria-disabled={busy || undefined} onClick={() => void resolve("dismiss")}>
            Dismiss
          </button>
        </>
      ) : null}
    </div>
  );
}
