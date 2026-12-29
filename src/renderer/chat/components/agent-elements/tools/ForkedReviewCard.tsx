import { useEffect, useMemo, useRef, useState } from "react";
import { forkedReviewCard, type SubagentCardModel } from "../../../adapters/subagentCards";
import type { SubagentForkOrigin, SubagentSummary } from "../../../../../shared/subagents";
import type { InstanceSnapshot } from "../../../../../shared/harness/status";
import { ArrowUpRight, CircleCheck, CircleMinus, CircleX, Clock, IconChevronDown } from "../../../../lib/icons";
import { openSubagentThread } from "../../../../lib/sideThreadActions";
import { DEVICE_SCOPE, scopeKey, useProviderSnapshotsStore } from "../../../../lib/providerSnapshots";
import { lineageModelLabel } from "../../../../components/sideCard/lineageLogic";
import { subagentBadgeTone } from "../../../../components/subagentStatus";
import { Collapse } from "../../../../components/ui/Collapse";
import { Spinner } from "../../../../components/ui/Spinner";
import { Markdown } from "../markdown";
import { useThreadRefMenu } from "../../../../components/ThreadRefMenu";
import { useInheritedProvider } from "./subagent-cards-context";
import { SubagentRowBody, useOnceVisible, useTick } from "./SubagentCard";
import { cardElapsedLabel, cardStateNote, cardStatusLabel, cardTitle, isCardRunning, lastReplyMarkdown, lastResultText, LruCache, RESULT_CACHE_LIMIT } from "./subagent-card-logic";

/** A review longer than this opens cut to a few lines, with the rest one click away in the side panel. */
export const REVIEW_INLINE_CHARS = 1600;

/** What a running review's row says while nothing it wrote is finished: one a person started, and one an agent started. */
export const REVIEW_RUNNING_TEXT = "Reviewing forked context…";
export const AGENT_FORK_RUNNING_TEXT = "Working on forked context…";

/**
 * What a forked review runs on, as its row names it: the model, and the account when another account of the same agent
 * could have run it ("Gemini Neon · agy2"). Always the account it was started on, never another one.
 */
export function forkedReviewLabel(
  origin: Pick<SubagentForkOrigin, "instanceId" | "model" | "effort">,
  snapshots: readonly Pick<InstanceSnapshot, "instanceId" | "driver" | "displayName">[] | undefined,
): string | null {
  const model = lineageModelLabel({ provider: origin.instanceId, model: origin.model, ...(origin.effort ? { effort: origin.effort } : {}) });
  const instance = snapshots?.find((snapshot) => snapshot.instanceId === origin.instanceId);
  const siblings = instance ? snapshots!.filter((snapshot) => snapshot.driver === instance.driver).length : 0;
  const account = instance && siblings > 1 ? instance.displayName.trim() : "";
  return [model, account].filter(Boolean).join(" · ") || null;
}

/** Replies already read from review threads, by thread and finish time. */
const replyCache = new LruCache<string | null>(RESULT_CACHE_LIMIT);

/** Reviews the person folded back to their row, so a remount keeps them folded. */
const folded = new Set<string>();

/**
 * The whole reply of a finished review, read from its thread the first time its card is on screen. Only for the
 * subagent's latest task: an earlier task of one that was continued has no reply of its own (its thread's last reply
 * is the newer task's), so its card stays a row.
 */
function useReviewReply(card: SubagentCardModel, visible: boolean): string | null {
  const key = card.childThreadId && card.latest && !card.continued && card.state === "done" ? `${card.childThreadId}:${card.completedAt ?? ""}` : null;
  const [fetched, setFetched] = useState<{ key: string; text: string | null } | null>(null);
  useEffect(() => {
    if (!key || !visible || replyCache.has(key)) return;
    let cancelled = false;
    void window.mousse.orchestrator
      .getMessages(card.childThreadId!)
      .then((messages) => lastReplyMarkdown(messages), () => null)
      .then((text) => {
        if (text !== null) replyCache.set(key, text);
        if (!cancelled) setFetched({ key, text });
      });
    return () => {
      cancelled = true;
    };
  }, [key, visible, card.childThreadId]);
  if (!key) return null;
  return replyCache.get(key) ?? (fetched?.key === key ? fetched.text : null);
}

const STATE_ICONS = { attention: Clock, done: CircleCheck, failed: CircleX, idle: CircleMinus };

/** The review's state, beside its time: going, waiting, done, failed or stopped. */
function StateIcon({ card }: { card: SubagentCardModel }) {
  const tone = subagentBadgeTone(card);
  if (tone === "running") return <Spinner size={14} className="subagent-card-state" />;
  const Icon = STATE_ICONS[tone];
  return <Icon size={14} strokeWidth={1.8} className="subagent-card-state" data-tone={tone} aria-hidden="true" />;
}

/**
 * A forked review in its parent's timeline: the subagent row (provider icon, name, model and account, state, time),
 * opening once the review is done on its reply, quietly, and folding back to the row on a click. Long replies are cut
 * with the rest in the side panel, which the ↗ button opens at any time.
 */
export function ForkedReviewCardView({ card, now, reply, inheritedProvider, onOpen }: {
  card: SubagentCardModel;
  now: number;
  /** The review's reply as Markdown, once it is done and read. */
  reply: string | null;
  inheritedProvider?: string | null;
  onOpen: (childThreadId: string) => void;
}) {
  const snapshots = useProviderSnapshotsStore((state) => state.scopes[scopeKey(DEVICE_SCOPE)]?.snapshots);
  const foldKey = `${card.childThreadId ?? card.toolCallId}:${card.completedAt ?? ""}`;
  const [open, setOpen] = useState(() => !folded.has(foldKey));
  const title = cardTitle(card);
  const status = cardStatusLabel(card);
  const elapsed = cardElapsedLabel(card, now);
  const label = (card.forkedFrom && forkedReviewLabel(card.forkedFrom, snapshots)) || null;
  const running = isCardRunning(card);
  // Why it failed, without the code in front.
  const failed = !running && card.state !== "done" && card.error?.replace(/^\[[a-z0-9_.-]+\]\s*/i, "");
  // The row's own line: while it runs, what it is doing (unless a state worth reading says more); else what it said.
  const runningText = card.forkedFrom?.origin === "agent" ? AGENT_FORK_RUNNING_TEXT : REVIEW_RUNNING_TEXT;
  const line = running && !cardStateNote(card) ? runningText : failed || (reply ? lastResultText([{ role: "assistant", content: reply }]) : null);
  const expandable = Boolean(reply) && card.state === "done" && card.latest && !card.continued;
  const shown = expandable && open;
  const capped = Boolean(reply && reply.length > REVIEW_INLINE_CHARS);
  const childThreadId = card.childThreadId;
  // Right-click: Copy reference, as on every subagent row.
  const refMenu = useThreadRefMenu(childThreadId ?? undefined);
  const toggle = () => {
    const next = !open;
    if (next) folded.delete(foldKey);
    else folded.add(foldKey);
    setOpen(next);
  };
  return (
    <div className="subagent-card-review" data-forked-review={childThreadId ?? undefined} data-open={shown || undefined}>
      <div className="subagent-card-review-row">
        <button
          type="button"
          className="subagent-card"
          data-state={card.pending ? "pending" : card.state}
          title={expandable ? undefined : childThreadId ? `Open ${title}` : title}
          aria-label={`${title}, ${status}`}
          aria-expanded={expandable ? shown : undefined}
          disabled={!expandable && !childThreadId}
          onClick={() => {
            if (expandable) toggle();
            else if (childThreadId) onOpen(childThreadId);
          }}
          {...refMenu.bind}
        >
          <SubagentRowBody card={card} result={line} label={label} inheritedProvider={inheritedProvider} dot={false} nameOnly={shown} />
          <StateIcon card={card} />
          {elapsed && <span className="subagent-card-elapsed">{elapsed}</span>}
          {expandable && <IconChevronDown className="subagent-card-chevron ui-collapse-chevron" data-open={shown || undefined} aria-hidden="true" />}
        </button>
        {childThreadId && (
          <button type="button" className="subagent-card-open" title="Open in side panel" aria-label={`Open ${title} in side panel`} onClick={() => onOpen(childThreadId)}>
            <ArrowUpRight size={14} aria-hidden="true" />
          </button>
        )}
      </div>
      {expandable && (
        <Collapse open={shown} className="subagent-card-review-body">
          <div className="subagent-card-review-reply" data-capped={capped || undefined}>
            <Markdown content={reply!} />
          </div>
          {capped && childThreadId && (
            <button type="button" className="subagent-card-review-more" onClick={() => onOpen(childThreadId)}>
              Read the rest in the side panel
            </button>
          )}
        </Collapse>
      )}
      {refMenu.menu}
    </div>
  );
}

/** A forked review's card, live: its clock while it runs, and its reply once it is done. */
export function ForkedReviewCard({ card }: { card: SubagentCardModel }) {
  const ref = useRef<HTMLDivElement>(null);
  const visible = useOnceVisible(ref);
  const now = useTick(isCardRunning(card));
  const reply = useReviewReply(card, visible);
  const inheritedProvider = useInheritedProvider();
  return (
    <div ref={ref} className="subagent-card-slot">
      <ForkedReviewCardView card={card} now={now} reply={reply} inheritedProvider={inheritedProvider} onOpen={(threadId) => void openSubagentThread(threadId)} />
    </div>
  );
}

/** A review a person started, drawn in its parent's timeline where its copy of the conversation ends. */
export function DirectReviewCard({ subagent }: { subagent: SubagentSummary }) {
  const card = useMemo(() => forkedReviewCard(subagent), [subagent]);
  return <ForkedReviewCard card={card} />;
}
