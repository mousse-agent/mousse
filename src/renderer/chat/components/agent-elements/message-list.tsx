import React, {
  Fragment,
  memo,
  useId,
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  useState,
  useMemo,
} from "react";
import { flushSync } from "react-dom";
import type { UIMessage, ChatStatus } from "ai";
import { cn } from "./utils/cn";
import { motionOff, motionScale } from "../../../lib/motion";
import { ProviderIcon } from "../../../lib/providerIcons";
import { readWarmScroll, takeWarmScroll } from "../../../lib/warmHandover";
import { inferModelBrand } from "../../../../shared/modelVariants";
import { useProviderSnapshotsStore } from "../../../lib/providerSnapshots";
import { resolveModelChoice } from "../../../lib/modelChoice";
import { modelLabel, reasoningChange } from "../../../../shared/modelChoice";
import { isTurnActivePhase, type TurnEnd } from "../../../../shared/types";
import { providerRetryText, type ProviderRetryState } from "../../../../shared/providerRetry";

import { agentOriginOfMessage } from "../../adapters/agentOrigin";
import { UserMessage } from "./user-message";
import { CopyButton } from "./copy-button";
import { AfterTurnsLayoutProvider, type AfterTurnsLayout } from "./after-turns";
import { FoldLayoutProvider } from "./message-fold";
import { ImageGalleryProvider } from "./image-gallery";
import { collectThreadImages } from "./image-sources";
import { AppletCard, isAppletPart } from "../../../components/applets/AppletCard";
import { APPLET_OPENS_EVENT } from "../../../components/applets/appletHeights";
import { HandedFileChips, handedPictureUrl, isHandedFilesPart } from "../../../components/handedFiles/HandedFileChips";
import { holdReplyPacing } from "../../../lib/replyPacingSetting";
import { watchReading } from "../../../lib/transcriptSelection";
import { LiveMarkdown } from "./live-markdown";
import { ReplyTurnContext } from "./paced-markdown";
import { ReplyImageMessage, ReplyPictures, TranscriptThread, THREAD_IMAGES, threadImageUrl } from "./thread-images";
import { isQualifiedId } from "../../../../shared/threadRef";
import { ErrorMessage } from "./error-message";
import { errorAction, offersRollback } from "../../adapters/mousseToUI";
import { useTurnActions } from "./turn-actions";
import { copiedLinkText } from "../../../../shared/linkPreview";
import { sentMessageWords } from "../../../lib/composerReply";
import { ReviewWithMenu } from "../../../components/ReviewModelMenu";
import type { CustomToolRendererProps } from "./types";
import { ToolRowBase } from "./tools/tool-row-base";
import { ArrowShrink, CircleCheck, Clock, GitFork, History, ThinkingIcon, IconChevronDown, IconChevronRight, IconInfoCircle, IconX, MessageSquare, RefreshCw, Reply, RowSubagent, RowTools, Square } from "../../../lib/icons";
import {
  formatResponseTime,
  formatTokens,
  formatTokensPerSecond,
} from "../../../utils/assistantMessageActions";
import { takeLiveRunFocus, ToolOpenContext } from "./tools/tool-open-state";
import { threadOpenMemory, type FoldMode, type ThreadOpenMemory } from "./thread-open-memory";
import { Collapse } from "../../../components/ui/Collapse";
import { ToolRenderer as DefaultToolRenderer } from "./tools/tool-renderer";
import { ToolCallsGroup } from "./tools/tool-calls-group";
import { callTitle, TurnProgressRow, useTurnProgressState, type LiveRun, type ThreadSyncLine } from "./turn-progress";
import { useThreadCatchUp } from "../../../hooks/useThreadCatchUp";
import { useAppStore } from "../../../stores/appStore";
import { ToolIcon } from "./tools/tool-icon";
import {
  PermissionRequestRow,
  isPermissionRequestPart,
  isWaitingPermissionRequest,
} from "./tools/permission-request";
import { SubagentCardGroup } from "./tools/SubagentCard";
import { DirectReviewCard } from "./tools/ForkedReviewCard";
import { placeDirectReviews } from "../../adapters/directReviews";
import type { SubagentSummary } from "../../../../shared/subagents";
import { isCardRunning } from "./tools/subagent-card-logic";
import type { SubagentCardModel } from "../../adapters/subagentCards";
import { SecretRequestInline, isSecretRequestPart, isWaitingSecretRequest } from "../../../components/secrets/secretRequestPart";
import { SecretShareChip } from "../../../components/secrets/SecretShareChip";
import { BackgroundNotice, NoticeGroup, SettleNotice, SubagentNotice, type NoticeGroupKind } from "./tools/SubagentNotice";
import { SteerGroup } from "./steer-group";
import { usePillRoom } from "./composer-pill-room";
import { isRunningSubagent } from "../../../../shared/subagents";
import { useForkedReviews, useSubagentCards } from "./tools/subagent-cards-context";
import { collapseMonitorRepeats, collapseThreadRepeats, isMonitorOnlyNotice, isNoteOnlyNotice, noticeItemThread, noticeOutcome, readSubagentNotice, type ShownNoticeItem } from "../../adapters/subagentNotice";
import { readSettleNoticeMeta, settleNoticeOutcome, type ShownSettleItem } from "../../adapters/settleNotice";
import { collapseBackgroundRepeats, readBackgroundNotice } from "../../adapters/nativeSubagents";
import { openThread } from "../../../lib/openThread";
import { normalizeAssistantToolParts } from "./utils/tool-part-normalizer";
import { getToolStatus } from "./utils/format-tool";
import {
  analyzeAssistantMessage,
  foldTurnWork,
  isStandaloneToolType,
  pendingFailures,
  settleEarlierThoughts,
  workGroupIconType,
  workGroupHeading,
  type FoldRow,
  isErrorPart,
  isRecord,
  isTextPart,
  isV5ToolPart,
  partitionTurnSegments,
  SUBAGENT_BURST_GAP_MS,
  isCompactionRow,
  isWorkCompaction,
  isProviderRetryRow,
  settleFinishedTurn,
  showsMore,
  turnAnswer,
  type AssistantToolItem,
  isModelSwitch,
  turnFoldParts,
  turnSections,
  noticeRuns,
  betweenRuns,
  partWorkTimes,
  turnWaitSpans,
  activeMs,
  type WaitSpan,
  type ToolPartBase,
  type TurnSegment,
} from "./utils/assistant-blocks";
import { PromptEditButton, PromptUndoButton, PromptVersionSwitcher } from "../../../components/PromptUndoControls";
import { RepeatThisMenu } from "../../../components/automations/RepeatThis";
import { TurnEditSummary } from "./turn-edit-summary";
import { SpiralLoader } from "./spiral-loader";
import { showChatOnly } from "../../../../shared/chatOnly";
import { handedFilesOf, shownPicturesOf } from "../../../../shared/handedFiles";
import { hasSpeechAttachments, type SpeechAttachments } from "../../../readAloud/speechText";
import { ReadAloudButton, useIsReadingAloud } from "../../../readAloud/ReadAloudButton";
import { useVisiblePromptIds } from "./use-visible-prompt-ids";
import { formatContinuedFor, formatDurationLong, formatSpanShort, formatWorkedFor, formatWorkingFor } from "../../../utils/responseTimeline";
import {
  classifyIntent,
  nextComposerCompact,
  reduceFollow,
  type FollowEvent,
  type FollowMode,
  type Intent,
  type KeyFocus,
} from "./virtual/follow-mode";
import {
  RENDER_ALL_THRESHOLD,
  estimateTurnHeight,
  JOINED_ROW_GAP,
  lastIndexAtOrBefore,
  holdLeadTurnKey,
  resolveTurnKey,
  shouldGlide,
  windowRowItems,
  type RowItem,
} from "./virtual/turn-window";
import { useTurnWindow } from "./virtual/use-turn-window";
import { createEndFollower, type EndFollower } from "./virtual/end-follower";
import { useSentPop } from "./virtual/use-sent-pop";
import { APPLET_OPENS_ATTR, captureFoldHold, runFoldHold, type FoldHold } from "./virtual/fold-hold";
import { TurnIdContext } from "./turn-context";
import { countRender } from "./render-counts";
import { FindInThreadBar } from "./find/FindInThreadBar";
import { findBarHost, placeFindBar } from "./find/find-bar-host";
import { useThreadFind } from "./find/use-thread-find";
import { FindRailButton } from "./find/FindRailButton";
import { cappedWords, markdownPreviewText } from "./utils/preview-text";
import { formatMessageTime } from "./utils/message-time";
import { flashLocated, messageElement, revealMessage } from "./reveal-message";
import { findQuotedMessage, quoteRanges, quoteSpan, showQuoted } from "./quote-jump";
import { revealMatch } from "./find/reveal";
import { isStale, useChatNavigationStore } from "../../../stores/chatNavigationStore";
import "../../../styles/prompt-visibility.css";

export type MessageListProps = {
  messages: UIMessage[];
  status: ChatStatus;
  /** Active run opening a new transcript turn whose prompt may not be saved yet (`TurnState.opensTurn`). */
  openingTurn?: import("./types").OpeningTurn | null;
  /** When an optimistically starting empty thread began, before the daemon reports a turn state. */
  startingSince?: string;
  /**
   * The queued message the daemon took for the turn now starting, until that turn's saved prompt shows: drawn as the
   * turn's prompt, above its Working row.
   */
  openingPrompt?: UIMessage | null;
  /** The thread shown: the folds, rows and groups the person opens stay open for it while the app runs. */
  threadId?: string | null;
  className?: string;
  onAtBottomChange?: (atBottom: boolean) => void;
  /** The composer should fold to one line: the reader is browsing earlier messages. */
  /** `animate` false: the composer takes the new size at once (a list that opens folded). */
  onComposerCompactChange?: (compact: boolean, animate?: boolean) => void;
  lastTurnNotice?: React.ReactNode;
  /**
   * Drawn after the last turn (the thread's queued messages), above the reply gap. Outside the
   * windowed rows, so it follows the end.
   */
  afterTurns?: React.ReactNode;
  /** Drawn above the first turn, outside the windowed rows (a side chat's fork line). */
  beforeTurns?: React.ReactNode;
  showCopyToolbar?: boolean;
  suppressQuestionTool?: boolean;
  /**
   * Where to position the scroll container on initial mount.
   * - "bottom" (default): classic chat behavior, pinned to the latest message.
   * - "top": start from the top of the conversation — useful for static demos
   *   or read-only transcripts where the user should read top-to-bottom.
   */
  initialScrollBehavior?: "bottom" | "top";
  /**
   * When true (default) clicking an attached image in a user message opens
   * the fullscreen lightbox preview. Set to false to disable previews.
   */
  enableImagePreview?: boolean;
  /**
   * When true, Ctrl/Cmd+F opens a find bar over the transcript that searches
   * the whole thread, including turns that are not mounted. Off by default:
   * only the list the app shows as its open thread turns it on.
   */
  enableFind?: boolean;
  slots?: {
    UserMessage?: React.ComponentType<{
      message: UIMessage;
      className?: string;
      enableImagePreview?: boolean;
    }>;
    ToolRenderer?: React.ComponentType<ToolRendererProps>;
  };
  classNames?: {
    userMessage?: string;
  };
  toolRenderers?: Record<string, React.ComponentType<CustomToolRendererProps>>;
};

const SCROLL_THRESHOLD = 80;
/** The most pages of earlier messages a reply's quote loads while looking for the message it quotes. */
const QUOTE_MAX_PAGES = 50;
/** How many earlier pages a thread reopened up in its history loads to find the turn it was left at. */
const RESTORE_MAX_PAGES = 10;
/** How many times a windowed thread moves its window to the turn it reopens at before it lands where the window is. */
const RESTORE_MAX_LANDINGS = 4;
/**
 * The space under the newest text while a reply is in progress: about three lines above the
 * composer (with the list's end padding). A finished last turn's toolbar takes the same space,
 * since it overlaps that padding by the rest of its height, so the text does not move when the
 * reply ends.
 */
const REPLY_GAP_CLASS = "h-[44px]";
const TURN_TOOLBAR_CLASS = "h-[48px] flex items-start w-full";
const LAST_TURN_TOOLBAR_CLASS = `${TURN_TOOLBAR_CLASS} -mb-1`;
type ToolRendererProps = {
  part: ToolPartBase;
  nestedTools?: ToolPartBase[];
  chatStatus?: string;
  toolRenderers?: Record<string, React.ComponentType<CustomToolRendererProps>>;
};

function normalizeMessages(messages: UIMessage[]): UIMessage[] {
  let changed = false;
  const normalized = messages.map((message) => {
    if (Array.isArray(message.parts) && message.parts.length > 0)
      return message;
    const raw = message as { content?: string; text?: string };
    const content = raw.content ?? raw.text;
    if (typeof content !== "string" || !content) return message;
    changed = true;
    return {
      ...message,
      parts: [{ type: "text", text: content }],
    } as UIMessage;
  });
  return changed ? normalized : messages;
}

function getLastAssistantHasContent(messages: UIMessage[]) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    return (msg.parts ?? []).some((part) => {
      if (isTextPart(part)) return part.text.trim().length > 0;
      if (isRecord(part) && part.type === "data-applet-pending") return true;
      if (isPermissionRequestPart(part) || isSecretRequestPart(part)) return true;
      return isV5ToolPart(part) || isAppletPart(part) || isHandedFilesPart(part);
    });
  }
  return false;
}

function readCreatedAt(message: UIMessage | undefined): number | null {
  const raw = (message as { createdAt?: Date | string } | undefined)?.createdAt;
  if (!raw) return null;
  const ms = raw instanceof Date ? raw.getTime() : Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * When a turn's prompt was sent. One sent from this window counts from the click (`sentAt`, by its turn's key), not
 * from the later moment the service saved it: a new thread's workspace may take minutes to set up first.
 */
function sentAtOf(user: UIMessage | undefined, memory: ThreadOpenMemory): number | null {
  const saved = readCreatedAt(user);
  const sent = user ? memory.sentAt.get(memory.turnKeys.get(user.id) ?? user.id) : undefined;
  return sent != null && (saved == null || sent < saved) ? sent : saved;
}

/** A line Mousse adds to the thread (see `ThreadNotice`); it is not part of a turn's work. */
function isThreadNotice(message: UIMessage | undefined): boolean {
  return (message?.metadata as { notice?: boolean } | undefined)?.notice === true;
}

/** Mousse's own line in the thread, quiet and apart from the agent's answer. Backticks mark a command. */
function ThreadNotice({ text }: { text: string }) {
  return <div role="note" className="w-full py-1.5 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
    {text.split("`").map((part, index) => index % 2 ? <code key={index} className="font-mono text-[11px] text-foreground/80">{part}</code> : part)}
  </div>;
}

/** When a reply stopped streaming (`completedAt`), or when it started for one saved without it. */
function readEndedAt(message: UIMessage): number | null {
  const raw = (message as { completedAt?: string }).completedAt;
  const ms = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(ms) ? ms : readCreatedAt(message);
}

/**
 * When a finished turn's work really ended, from what its messages saved: the newest end among them, once its newest
 * message has saved one (`completedAt`). Null while that message has none yet (still streaming, or not saved).
 */
function savedWorkEndedAt(assistants: UIMessage[]): number | null {
  const work = assistants.filter((message) => !isThreadNotice(message) && !isCompactionRow(message) && !isProviderRetryRow(message));
  const newest = work.at(-1);
  const raw = newest ? (newest as { completedAt?: string }).completedAt : undefined;
  if (!raw || !Number.isFinite(Date.parse(raw))) return null;
  let end: number | null = null;
  for (const message of work) {
    const at = readEndedAt(message);
    if (at != null && (end == null || at > end)) end = at;
  }
  return end;
}

function TurnWorkStatus({
  active,
  startedAt,
  durationMs,
  waitingLabel,
  end,
  endYieldsToNotice = false,
  fold,
  foldedReplies = 0,
  foldedSubagents = 0,
  waits,
  continued = false,
}: {
  active: boolean;
  startedAt?: number | null;
  durationMs: number | null;
  /** Said instead of the time while the reply waits for the user (an approval). */
  waitingLabel?: string;
  /** A finished turn that a Stop, a restart or a crash cut off. */
  end?: TurnEndMark;
  /** The last turn's mark gives way while the "Run interrupted" notice shows for the same turn. */
  endYieldsToNotice?: boolean;
  /**
   * A finished turn whose work folds behind this line: the line is the control that opens the full trace
   * ("Worked for 32s ›"), and when the fold hides earlier text replies, the reply count beside it opens only those
   * replies ("· 💬 N") while keeping tools and thoughts collapsed.
   */
  fold?: {
    open: boolean;
    repliesOpen: boolean;
    onToggle: () => void;
    onToggleReplies: () => void;
    hiddenRuns?: readonly string[];
  };
  /** How many replies with text the fold hides, said on a finished turn's line so an earlier answer is not missed. */
  foldedReplies?: number;
  /** How many distinct subagents the fold hides, said on a finished turn's line beside the reply count. */
  foldedSubagents?: number;
  /** While the turn runs: when it waited on the person, which its time does not count. */
  waits?: readonly WaitSpan[];
  /** The line after a steered message: "Continued for …", the time of the work that answered it. */
  continued?: boolean;
}) {
  // The live row's chevron, or the run's group line that took its focus, had focus when the turn ended and folded that
  // run away: the line that opens it takes focus. Both leave in the commit this line appears, even while the fold still
  // draws its work for the close: moving into the fold's Collapse remounts every row it holds.
  const foldToggleRef = useRef<HTMLButtonElement>(null);
  const hiddenRuns = fold?.hiddenRuns?.join("\n") ?? "";
  useLayoutEffect(() => {
    if (hiddenRuns && hiddenRuns.split("\n").some(takeLiveRunFocus)) foldToggleRef.current?.focus();
  }, [hiddenRuns]);
  if (active) {
    return (
      <div className="turn-work" data-find-ignore>
        <LiveWorkLabel startedAt={startedAt ?? null} waits={waits ?? NO_WAITS} waitingLabel={waitingLabel} />
      </div>
    );
  }
  const finished = end
    ? endYieldsToNotice
      ? <LastTurnFinishedLabel durationMs={durationMs} continued={continued} end={end} />
      : <FinishedLabel durationMs={durationMs} continued={continued} end={end} />
    : <FinishedLabel durationMs={durationMs} continued={continued} />;
  // A turn with work to open always has its line, even when it has no time to show.
  if (durationMs == null && !end && !fold) return null;
  return (
    <div className="turn-work turn-work-finished" data-find-ignore>
      {fold ? (
        foldedReplies > 0 ? (
          <div className="turn-work-row">
            <button
              ref={foldToggleRef}
              type="button"
              className="turn-work-label turn-work-toggle"
              aria-expanded={fold.open}
              onClick={fold.onToggle}
            >
              {finished}
              {foldedSubagents > 0 ? <FoldedSubagentsCount count={foldedSubagents} /> : null}
              <IconChevronRight className="turn-work-chevron" data-open={fold.open || undefined} aria-hidden="true" />
            </button>
            <span className="turn-work-label turn-work-sep" aria-hidden="true">·</span>
            <FoldedRepliesToggle
              count={foldedReplies}
              open={fold.repliesOpen}
              workOpen={fold.open}
              onToggle={fold.onToggleReplies}
            />
          </div>
        ) : (
          <button
            ref={foldToggleRef}
            type="button"
            className="turn-work-label turn-work-toggle"
            aria-expanded={fold.open}
            onClick={fold.onToggle}
          >
            {finished}
            {foldedSubagents > 0 ? <FoldedSubagentsCount count={foldedSubagents} /> : null}
            <IconChevronRight className="turn-work-chevron" data-open={fold.open || undefined} aria-hidden="true" />
          </button>
        )
      ) : (
        <div className="turn-work-label">{finished}</div>
      )}
    </div>
  );
}

const NO_WAITS: readonly WaitSpan[] = [];
const EMPTY_UI_MESSAGES: UIMessage[] = [];
/** The work clock of a turn under way before its prompt is saved (`StartingTurnRow`). */
const STARTING_TURN_ID = "__starting__";

type WorkClock = { turnId: string; startedAt: number; endedAt: number | null };

/**
 * A turn already under way whose prompt has not been saved yet (a newly started subagent setting up
 * its worktree, or a queued / remote turn whose run was admitted before setup saved its message):
 * the same Working header and Starting… progress row that a turn with a prompt shows before its
 * first output arrives. The list's work clock owns the timer and hands it off when the prompt lands.
 */
function StartingTurnRow({ startedAt, prompt = null, working = true, CustomUserMessage, userMessageClassName, enableImagePreview }: {
  startedAt: number | null;
  /** Its prompt, not saved yet (a queued message the daemon took for this turn): above the Working row, as a turn's. */
  prompt?: UIMessage | null;
  /** Its Working row: off while a prompt shows before its run is reported. */
  working?: boolean;
  CustomUserMessage: React.ComponentType<React.ComponentProps<typeof UserMessage>>;
  userMessageClassName?: string;
  enableImagePreview?: boolean;
}) {
  const state = useTurnProgressState();
  const resolvedStart = useMemo(() => {
    if (startedAt != null) return startedAt;
    if (!state?.startedAt) return null;
    const ms = Date.parse(state.startedAt);
    return Number.isFinite(ms) ? ms : null;
  }, [startedAt, state?.startedAt]);
  return (
    <div data-turn-key={STARTING_TURN_ID} className="relative space-y-2">
      {prompt && (
        <div className="group/user-message relative" data-prompt-id={prompt.id}>
          <CustomUserMessage message={prompt} className={userMessageClassName} enableImagePreview={enableImagePreview} />
          {/* Where a saved prompt's toolbar goes: the turn keeps its height when that prompt takes this one's place. An
              agent's row has its toolbar on its own line. */}
          {agentOriginOfMessage(prompt) === undefined && <div aria-hidden className="h-[28px]" />}
        </div>
      )}
      {working && (
        <div className="group/assistant-turn">
          <TurnWorkStatus active startedAt={resolvedStart} durationMs={null} />
          <div data-mousse="assistant-message" className="turn-answer flex flex-col gap-3">
            <TurnProgressRow messages={EMPTY_UI_MESSAGES} standalone />
          </div>
        </div>
      )}
    </div>
  );
}

/** A message sent from this window whose saved copy has not arrived yet. */
const isSentCopy = (message: UIMessage): boolean => message.id.startsWith("optimistic:");

/**
 * A prompt on its way: a small clock under its bubble's corner, where its time shows on hover, and gone once the
 * service has the message (`taken`) or its saved prompt takes its place. No words, no motion. Its place is kept until
 * then, so nothing moves as the clock goes.
 */
function SendingClock({ message }: { message: UIMessage }) {
  if ((message.metadata as { taken?: unknown } | undefined)?.taken === true) {
    return <span className="chat-user-sending invisible" aria-hidden><Clock size={10} strokeWidth={1.5} /></span>;
  }
  return (
    <span className="chat-user-sending" role="img" aria-label="Sending" title="Sending">
      <Clock size={10} strokeWidth={1.5} />
    </span>
  );
}

/**
 * "(message icon) 3" beside a finished turn's "Worked for … ›" line: toggles only the hidden text replies in that
 * part's fold without expanding tools, thoughts, or settled subagent cards.
 */
function FoldedRepliesToggle({
  count,
  open,
  workOpen,
  onToggle,
}: {
  count: number;
  open: boolean;
  workOpen: boolean;
  onToggle: () => void;
}) {
  const noun = count === 1 ? "reply" : "replies";
  const label = open
    ? `Hide ${count} ${noun}`
    : workOpen
      ? `Show only ${count} hidden ${noun}`
      : `Show ${count} hidden ${noun}`;
  return (
    <button
      type="button"
      className="turn-work-label turn-work-replies-toggle"
      aria-expanded={open}
      aria-label={label}
      data-open={open || undefined}
      title={label}
      onClick={onToggle}
    >
      <MessageSquare className="turn-work-replies-icon" aria-hidden="true" />
      <span aria-hidden="true">{count}</span>
    </button>
  );
}

/**
 * " · (subagent icon) 4" after a finished turn's time: how many distinct subagents its fold hides. Only the icon and
 * number show; the tooltip and screen readers get "4 subagents inside".
 */
function FoldedSubagentsCount({ count }: { count: number }) {
  const label = `${count} ${count === 1 ? "subagent" : "subagents"} inside`;
  return (
    <span className="turn-work-replies" title={label}>
      <span aria-hidden="true">·</span>
      <RowSubagent className="turn-work-replies-icon" aria-hidden="true" />
      <span aria-hidden="true">{count}</span>
      <span className="sr-only">, {label}</span>
    </span>
  );
}

/** A crash whose reason was a full disk (`TurnEnd.reason`). */
const DISK_FULL_WORDS = { word: "Interrupted", detail: "Mousse stopped during this turn because the disk was full." };

const TURN_END_WORDS: Record<TurnEnd["cause"], { word: string; detail: string }> = {
  user: { word: "Stopped", detail: "You stopped this turn before it finished." },
  agent: { word: "Stopped", detail: "An agent in another thread stopped this turn." },
  launcher: { word: "Stopped", detail: "The thread that started this one was stopped, which stopped this turn." },
  daemon_restart: { word: "Interrupted", detail: "Mousse restarted during this turn." },
  crash: { word: "Interrupted", detail: "Mousse quit during this turn." },
};

/**
 * A finished turn's line: "Worked for 32s", "Continued for 8s" after a steered message, or "Stopped after 32s" for a
 * turn a Stop, a restart or a crash cut off, with why in its tooltip. The line takes no focus of its own, so screen
 * readers get why as hidden text too; find in thread skips it with the rest of the header (`data-find-ignore`).
 */
function FinishedLabel({ durationMs, continued = false, end }: { durationMs: number | null; continued?: boolean; end?: TurnEndMark }) {
  if (!end) {
    const long = durationMs == null ? undefined : `${continued ? "Continued for" : "Worked for"} ${formatDurationLong(durationMs)}`;
    const text = durationMs == null ? (continued ? "Continued" : "Worked") : continued ? formatContinuedFor(durationMs) : formatWorkedFor(durationMs);
    return <span title={long}>{text}</span>;
  }
  const { word, detail } = end.cause === "crash" && end.reason === "disk_full" ? DISK_FULL_WORDS : TURN_END_WORDS[end.cause] ?? TURN_END_WORDS.user;
  const why = end.tools?.length ? `${detail} May have run: ${end.tools.join(", ")}` : detail;
  return (
    <span className="turn-work-end" data-turn-end={end.cause} title={why}>
      {durationMs == null ? word : `${word} after ${formatSpanShort(durationMs)}`}
      <span className="sr-only">: {why}</span>
    </span>
  );
}

/**
 * The last turn's line says only its time while the thread's turn is stopped: the "Run interrupted" notice under its
 * prompt already says it stopped. Only the last turn reads the thread's turn, so earlier turns do not render again as
 * it changes.
 */
function LastTurnFinishedLabel(props: { durationMs: number | null; continued?: boolean; end: TurnEndMark }) {
  if (useTurnProgressState()?.phase === "stopped") return <FinishedLabel durationMs={props.durationMs} continued={props.continued} />;
  return <FinishedLabel {...props} />;
}

/**
 * A running turn's header: "Working · 1m 4s", or what the run waits for when it is the person (an approval, a secret,
 * an answer to its question). Time spent waiting on the person does not count: `waits` from the turn's messages, and
 * the waits this line saw itself (the turn's phase said so). Only a running turn reads the thread's turn, so a
 * finished one does not render again as it changes.
 */
function LiveWorkLabel({ startedAt, waits, waitingLabel }: { startedAt: number | null; waits: readonly WaitSpan[]; waitingLabel?: string }) {
  const state = useTurnProgressState();
  const phase = state?.phase;
  const offline = state?.offlineComputer;
  const fallbackStartRef = useRef<number | null>(null);
  if (startedAt == null && fallbackStartRef.current == null) fallbackStartRef.current = Date.now();
  const origin = startedAt ?? fallbackStartRef.current!;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (offline) return;
    const tick = () => setNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [offline]);
  const waiting = phase === "awaiting_input" || Boolean(waitingLabel);
  const seen = useRef<{ open: number | null; spans: WaitSpan[] }>({ open: null, spans: [] }).current;
  if (waiting && seen.open == null) seen.open = Date.now();
  else if (!waiting && seen.open != null) {
    seen.spans = [...seen.spans, { from: seen.open, to: Date.now() }];
    seen.open = null;
  }
  if (waitingLabel) return <div className="turn-work-label">{waitingLabel}</div>;
  if (phase === "awaiting_input") return <div className="turn-work-label">Waiting for your answer</div>;
  // Its last state came before the connection was lost: it may have finished since, so no time counts up. A message
  // still on its way has no turn there yet, as far as this computer knows.
  if (offline) return <div className="turn-work-label">{phase && isTurnActivePhase(phase) ? `Was working when ${offline} went offline` : `${offline} is offline`}</div>;
  const elapsed = activeMs(origin, Math.max(origin, now), [...waits, ...seen.spans]);
  return <div className="turn-work-label" title={`Working for ${formatDurationLong(elapsed)}`}>{formatWorkingFor(elapsed)}</div>;
}

function getTextFromParts(parts: unknown[], joiner: string): string {
  return parts
    .filter(isTextPart)
    .map((part) => part.text)
    .join(joiner);
}

/** A reply's text as it reads: each part with its `chat-only` text drawn in, so a block left open ends with its part. */
function replyTextFromParts(parts: unknown[]): string {
  return parts
    .filter(isTextPart)
    .map((part) => showChatOnly(part.text))
    .join("\n\n");
}

/**
 * A prompt open for editing, in place of its bubble. Send (or Enter) sends the edited text as a new version of the
 * prompt; Cancel (or Escape) closes it unchanged. Shift+Enter adds a line.
 */
function PromptEditor({ initial, onCancel, onSend }: { initial: string; onCancel: () => void; onSend: (text: string) => Promise<void> }) {
  const [text, setText] = useState(initial);
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    const area = ref.current;
    if (!area) return;
    area.focus();
    area.setSelectionRange(area.value.length, area.value.length);
  }, []);
  useEffect(() => {
    const area = ref.current;
    if (!area) return;
    area.style.height = "auto";
    area.style.height = `${Math.min(area.scrollHeight, 320)}px`;
  }, [text]);
  const send = () => {
    const value = text.trim();
    if (!value || sending) return;
    setSending(true);
    void onSend(value).finally(() => setSending(false));
  };
  return (
    <div className="ml-auto w-full max-w-[85%] rounded-2xl border border-an-border bg-an-background-secondary p-2" data-find-ignore>
      <textarea
        ref={ref}
        aria-label="Edit message"
        value={text}
        disabled={sending}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") { event.preventDefault(); onCancel(); }
          else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); }
        }}
        rows={1}
        className="w-full resize-none bg-transparent px-2 py-1 text-sm text-an-foreground outline-none"
      />
      <div className="flex justify-end gap-2 pt-1">
        <button type="button" onClick={onCancel} disabled={sending} className="rounded-md px-2.5 py-1 text-xs text-an-foreground-muted hover:bg-an-foreground/10">Cancel</button>
        <button type="button" onClick={send} disabled={sending || !text.trim()} className="rounded-md bg-an-foreground px-2.5 py-1 text-xs text-an-background disabled:opacity-40">{sending ? "Sending…" : "Send"}</button>
      </div>
    </div>
  );
}

/** Fork from here: a new thread that starts after this finished turn, with the conversation up to it. */
function ForkFromTurnButton({ turnId }: { turnId: string }) {
  const turnActions = useTurnActions();
  const [forking, setForking] = useState(false);
  if (!turnActions?.forkFrom) return null;
  const forkFrom = turnActions.forkFrom;
  return (
    <button
      type="button"
      disabled={forking}
      onClick={() => {
        setForking(true);
        forkFrom(turnId);
        window.setTimeout(() => setForking(false), 1500);
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      title="Fork from here"
      aria-label="Fork from here"
      className={cn(
        "size-6 flex items-center justify-center rounded-md active:scale-[0.97] transition-[background-color,opacity,transform] duration-150 ease-out",
        "opacity-50 bg-transparent enabled:hover:opacity-100 enabled:hover:bg-an-foreground/10 disabled:cursor-default",
      )}
    >
      <GitFork className="w-3.5 h-3.5 text-an-foreground-muted" />
    </button>
  );
}

/** What Reply on a message quotes: the message to show again and its words. */
type ReplyTarget = { messageId: string; text: string };

/**
 * Review with… on a finished reply (issue #3456): a model list opens; the model and account picked become the
 * composer's review target, anchored at this reply. Shown only where the thread offers direct reviews.
 */
function ReviewWithButton({ target, onOpenChange }: { target: ReplyTarget; onOpenChange?: (open: boolean) => void }) {
  const turnActions = useTurnActions();
  const [open, setOpen] = useState(false);
  // The toolbar stays shown while the menu is open, as it does for the metadata popup.
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  useEffect(() => {
    onOpenChangeRef.current?.(open);
    return () => {
      if (open) onOpenChangeRef.current?.(false);
    };
  }, [open]);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const reviewWith = turnActions?.reviewWith;
  if (!reviewWith) return null;
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        title="Review with…"
        aria-label="Review with…"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        className={cn(
          "size-6 flex items-center justify-center rounded-md active:scale-[0.97] transition-[background-color,opacity,transform] duration-150 ease-out",
          "opacity-50 bg-transparent hover:opacity-100 hover:bg-an-foreground/10",
          open && "opacity-100 bg-an-foreground/10",
        )}
      >
        <MessageSquare className="w-3.5 h-3.5 text-an-foreground-muted" />
      </button>
      {open && (
        <ReviewWithMenu
          anchorRef={buttonRef}
          onClose={() => setOpen(false)}
          onPick={(pick) => {
            setOpen(false);
            reviewWith(target, pick);
          }}
        />
      )}
    </>
  );
}

/** Reply: this message becomes the composer's reply (`lib/composerReply.ts`), and the composer takes focus. */
function ReplyToMessageButton({ target }: { target: ReplyTarget }) {
  const turnActions = useTurnActions();
  const reply = turnActions?.reply;
  if (!reply) return null;
  return (
    <button
      type="button"
      onClick={() => reply(target)}
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      title="Reply"
      aria-label="Reply"
      className={cn(
        "size-6 flex items-center justify-center rounded-md active:scale-[0.97] transition-[background-color,opacity,transform] duration-150 ease-out",
        "opacity-50 bg-transparent hover:opacity-100 hover:bg-an-foreground/10",
      )}
    >
      <Reply className="w-3.5 h-3.5 text-an-foreground-muted" />
    </button>
  );
}

/** LLM details carried on UIMessage.metadata via mousseToUIMessages(). */
export type ResponseMetadata = {
  modelName?: string;
  totalResponseTimeMs?: number;
  tokensUsed?: number;
  tokensPerSecond?: number;
};

function collectTurnAttachments(assistantMsgs: UIMessage[]): SpeechAttachments | undefined {
  const applets: string[] = [];
  let images = 0;
  let files = 0;
  for (const message of assistantMsgs) {
    for (const part of message.parts ?? []) {
      if (isAppletPart(part)) {
        applets.push(part.data.title);
      } else if (isHandedFilesPart(part)) {
        for (const file of handedFilesOf(part.data)) {
          if (file.type === "image") images += 1;
          else files += 1;
        }
      }
    }
  }
  if (!applets.length && !images && !files) return undefined;
  return {
    ...(applets.length ? { applets } : {}),
    ...(images ? { images } : {}),
    ...(files ? { files } : {}),
  };
}

/**
 * A finished turn shows its toolbar when it has text to copy, attachments to read aloud, or a reply's metadata.
 * The list keeps the reply gap under a last turn without one, so neither ending a reply nor opening the thread
 * moves the text.
 */
function finishedTurnHasToolbar(assistantMsgs: UIMessage[], showCopyToolbar: boolean): boolean {
  if (assistantMsgs.some((message) => getResponseMetadata(message) !== undefined)) return true;
  if (collectTurnAttachments(assistantMsgs)) return true;
  return showCopyToolbar && Boolean(getTextFromParts(assistantMsgs.flatMap((message) => message.parts ?? []), "\n\n").trim());
}

function getResponseMetadata(msg: UIMessage): ResponseMetadata | undefined {
  const raw = (msg as { metadata?: unknown }).metadata;
  if (!raw || typeof raw !== "object") return undefined;
  const meta = raw as Record<string, unknown>;
  const pickNumber = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const pickString = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() ? value : undefined;
  const resolved: ResponseMetadata = {
    modelName: pickString(meta.modelName),
    totalResponseTimeMs: pickNumber(meta.totalResponseTimeMs),
    tokensUsed: pickNumber(meta.tokensUsed),
    tokensPerSecond: pickNumber(meta.tokensPerSecond),
  };
  if (
    resolved.modelName === undefined &&
    resolved.totalResponseTimeMs === undefined &&
    resolved.tokensUsed === undefined &&
    resolved.tokensPerSecond === undefined
  ) {
    return undefined;
  }
  return resolved;
}

function MetadataButton({
  metadata,
  onOpenChange,
}: {
  metadata: ResponseMetadata;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open ]);

  const buttonClass = cn(
    "size-6 flex items-center justify-center rounded-md active:scale-[0.97] transition-[background-color,opacity,transform] duration-150 ease-out",
    "opacity-50 bg-transparent hover:opacity-100 hover:bg-an-foreground/10",
    open && "opacity-100 bg-an-foreground/10",
  );

  return (
    <div ref={rootRef} className="relative flex items-center">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        onPointerDown={(event) => {
          event.stopPropagation();
        }}
        onMouseDown={(event) => event.stopPropagation()}
        title="Details"
        aria-label="Details"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={panelId}
        className={buttonClass}
      >
        <IconInfoCircle className="w-3.5 h-3.5 text-an-foreground-muted" />
      </button>
      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-label="Response metadata"
          className="absolute bottom-full left-0 z-20 mb-2 w-64 rounded-lg border border-an-border-color bg-an-background p-3 shadow-lg"
          onMouseDown={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-medium text-an-foreground">
              Response metadata
            </span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Close response metadata"
              className="flex size-5 items-center justify-center rounded-md opacity-60 hover:opacity-100 hover:bg-an-foreground/10"
            >
              <IconX className="size-3.5 text-an-foreground-muted" />
            </button>
          </div>
          <dl className="space-y-1.5 text-xs">
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-an-foreground-muted">Model</dt>
              <dd className="text-right font-medium text-an-foreground">
                {metadata.modelName ? <span title={metadata.modelName}>{modelLabel(resolveModelChoice({ provider: "", model: metadata.modelName }))}</span> : "Unavailable"}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-an-foreground-muted">Time taken</dt>
              <dd className="text-right font-medium text-an-foreground">
                {formatResponseTime(metadata.totalResponseTimeMs)}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-an-foreground-muted">Tokens</dt>
              <dd className="text-right font-medium text-an-foreground">
                {formatTokens(metadata.tokensUsed)}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-an-foreground-muted">Speed</dt>
              <dd className="text-right font-medium text-an-foreground">
                {formatTokensPerSecond(metadata.tokensPerSecond)} tok/s
              </dd>
            </div>
          </dl>
        </div>
      )}
    </div>
  );
}

export function MessageToolbar({
  text,
  timestamp,
  heightClass,
  hoverClass,
  isVisible,
  alignClass,
  onCopied,
  undoMessageId,
  promptTurnId,
  onEdit,
  forkTurnId,
  metadata,
  speechKey,
  speechText,
  speechAttachments,
  repeatText,
  replyTarget,
  reviewTarget,
}: {
  text?: string;
  timestamp?: string;
  heightClass: string;
  hoverClass: string;
  isVisible: boolean;
  alignClass: string;
  onCopied?: () => void;
  undoMessageId?: string;
  /** The prompt's turn, for Edit and its versions. */
  promptTurnId?: string;
  onEdit?: () => void;
  /** The finished turn Fork from here starts after (its run, the `turnId` of its messages). */
  forkTurnId?: string;
  metadata?: ResponseMetadata;
  /** Identifies the message for read aloud; the button shows only with text. */
  speechKey?: string;
  /** What read aloud reads, when not all of `text` (a turn's answer, without its notes). */
  speechText?: string;
  /** Non-markdown items shown alongside the turn (applets, images, handed files). */
  speechAttachments?: SpeechAttachments;
  /** A prompt the person wrote: its menu offers Repeat this… (an automation that sends it again). */
  repeatText?: string;
  /** The message Reply answers; without it, or where nothing can be sent, there is no Reply. */
  replyTarget?: ReplyTarget;
  /** A finished reply Review with… anchors a direct review at; absent where the thread offers none. */
  reviewTarget?: ReplyTarget;
}) {
  const [metadataOpen, setMetadataOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [undoOpen, setUndoOpen] = useState(false);
  const reading = useIsReadingAloud(speechKey);
  // Keep the toolbar interactive while a popup is open — otherwise the
  // hover-gated opacity hides the popup the moment the cursor leaves (or
  // focus moves into the Review with… menu or Undo's question, which are
  // portaled outside it).
  const visible = isVisible || metadataOpen || reviewOpen || undoOpen || reading;
  return (
    <div
      data-find-ignore
      className={cn(
        // Keyboard focus shows the toolbar the same way hover does.
        "chat-message-toolbar relative flex items-center gap-1 pt-1 text-sm text-an-foreground-muted/70 opacity-0 transition-opacity duration-100 pointer-events-none focus-within:opacity-100 focus-within:pointer-events-auto",
        heightClass,
        alignClass,
        hoverClass,
        visible && "opacity-100 pointer-events-auto",
      )}
      // Set while it shows without hover or focus: copied, read aloud, or its menu open.
      data-pinned={visible || undefined}
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {timestamp && <span>{timestamp}</span>}
      {undoMessageId && <PromptUndoButton messageId={undoMessageId} onOpenChange={setUndoOpen} />}
      {onEdit && <PromptEditButton turnId={promptTurnId} onEdit={onEdit} />}
      {speechKey && ((speechText ?? text) || hasSpeechAttachments(speechAttachments)) && (
        <ReadAloudButton speechKey={speechKey} markdown={speechText ?? text ?? ""} attachments={speechAttachments} />
      )}
      {text && <CopyButton text={text} onCopied={onCopied} />}
      {replyTarget && <ReplyToMessageButton target={replyTarget} />}
      {forkTurnId && <ForkFromTurnButton turnId={forkTurnId} />}
      {repeatText && <RepeatThisMenu text={repeatText} />}
      {reviewTarget && <ReviewWithButton target={reviewTarget} onOpenChange={setReviewOpen} />}
      {metadata && (
        <span onPointerDown={(event) => event.stopPropagation()}>
          <MetadataButton metadata={metadata} onOpenChange={setMetadataOpen} />
        </span>
      )}
    </div>
  );
}

/**
 * Group flat messages into turns: a message the user wrote and everything that
 * follows it. Subagent results delivered to the thread are not something the
 * user wrote: they join the reply in progress, in place, with only their
 * structured notice kept (their text is what the model reads).
 */
export type Turn = { userMsg?: UIMessage; assistantMsgs: UIMessage[]; /** Its runs that were cut off. */ ends?: TurnEndMark[] };

/** Why a run was cut off before it finished (a Stop, a restart, a crash), read from Mousse's line for it. */
export type TurnEndMark = {
  messageId: string;
  /** The run it cut off. */
  runId?: string;
  cause: TurnEnd["cause"];
  /** With `crash`: what brought Mousse down, when known (`disk_full`). */
  reason?: TurnEnd["reason"];
  tools?: string[];
  /**
   * When a Stop ended the turn: its line is written as the turn stops. A restart's or a crash's line can be written at
   * the next boot, long after the turn, so it gives no end time.
   */
  endedAt?: number;
};

function readTurnEnd(message: UIMessage): TurnEnd | undefined {
  if ((message.role as string) !== "system") return undefined;
  const end = (message.metadata as { turnEnd?: TurnEnd } | undefined)?.turnEnd;
  return end && typeof end.cause === "string" ? end : undefined;
}

/** One mark per marker message, so a turn's `end` keeps its identity while its marker does (memoised rows). */
const turnEndMarks = new WeakMap<UIMessage, TurnEndMark>();

function turnEndMark(marker: UIMessage, end: TurnEnd): TurnEndMark {
  let mark = turnEndMarks.get(marker);
  if (!mark) {
    const stoppedAt = end.cause === "user" || end.cause === "agent" || end.cause === "launcher" ? readCreatedAt(marker) : null;
    mark = {
      messageId: marker.id,
      runId: messageTurnId(marker),
      cause: end.cause,
      ...(end.reason ? { reason: end.reason } : {}),
      ...(end.tools?.length ? { tools: end.tools } : {}),
      ...(stoppedAt != null ? { endedAt: stoppedAt } : {}),
    };
    turnEndMarks.set(marker, mark);
  }
  return mark;
}

function messageTurnId(message: UIMessage | undefined): string | undefined {
  return (message as { turnId?: string } | undefined)?.turnId;
}

/** A message that reports results (a subagent's, or the runtime's own background tasks): not something the user wrote. */
function isResultNotice(msg: UIMessage | undefined): boolean {
  return Boolean(readSubagentNotice(msg) || readBackgroundNotice(msg) || readSettleNoticeMeta(msg));
}

/** The empty-parts copy of a subagent-results message that joins a reply, one per message. */
const noticeCopies = new WeakMap<UIMessage, UIMessage>();

/** A user message sent into a reply already in progress (Steer): it joins that reply, not a turn of its own. */
function isSteeredMessage(message: UIMessage): boolean {
  return (message.metadata as { steered?: unknown } | undefined)?.steered === true;
}

/** The messages a steer group row stands for, or undefined when the row is not one. */
export function readSteerGroup(message: UIMessage): UIMessage[] | undefined {
  const group = (message.metadata as { steerGroup?: unknown } | undefined)?.steerGroup;
  return Array.isArray(group) ? (group as UIMessage[]) : undefined;
}

/** True for a steered message the agent does not have yet: still sending, waiting, or its delivery uncertain. */
function isPendingSteer(message: UIMessage): boolean {
  const state = (message.metadata as { steerState?: unknown } | undefined)?.steerState;
  return message.id.startsWith("optimistic:") || state === "waiting" || isHeldSteer(message);
}

/** True for a steered message that stays unread for a reason: the turn says what it waits for, or its delivery is uncertain. */
function isHeldSteer(message: UIMessage): boolean {
  const state = (message.metadata as { steerState?: unknown } | undefined)?.steerState;
  return state === "held" || state === "uncertain";
}

/** True when a turn segment is a steer group and `test` holds for its messages. */
function isSteerSegment(segment: TurnSegment, answerMsgs: readonly UIMessage[], test: (group: UIMessage[]) => boolean): boolean {
  if (segment.kind !== "message") return false;
  const group = readSteerGroup(answerMsgs[segment.msgIndex]!);
  return Boolean(group?.length) && test(group!);
}

/** True for a message the person sent: not an agent's or a bot's, not a notice, and with something to show. */
function isPersonPrompt(message: UIMessage | null | undefined): boolean {
  return message?.role === "user" && !isResultNotice(message) && agentOriginOfMessage(message) === undefined && (message.parts ?? []).length > 0;
}

/** True for a turn that is the person's message alone: nothing answered it. */
function isUnansweredPrompt(turn: Turn): boolean {
  return turn.assistantMsgs.length === 0 && isPersonPrompt(turn.userMsg);
}

/** A joined row: what is left of the rows' `gap-6` under it is `JOINED_ROW_GAP`. */
const JOINED_ROW_STYLE: React.CSSProperties = { marginBottom: `calc(${JOINED_ROW_GAP}px - var(--spacing) * 6)` };

/** True when `key` is the copy key (`user-<id>`) of a message steered into this turn's reply. */
function isSteerCopyKeyOf(turn: Turn, key: string): boolean {
  if (!key.startsWith("user-")) return false;
  return turn.assistantMsgs.some((message) => readSteerGroup(message)?.some((steered) => `user-${steered.id}` === key));
}

/** Steer group rows by their first message, kept while their messages are the same objects (memoised rows). */
const steerGroups = new WeakMap<UIMessage, UIMessage>();

function steerGroupRow(members: UIMessage[]): UIMessage {
  const first = members[0]!;
  const cached = steerGroups.get(first);
  const same = cached && readSteerGroup(cached)?.length === members.length &&
    readSteerGroup(cached)!.every((message, index) => message === members[index]);
  if (cached && same) return cached;
  const row = {
    id: `steer-group:${first.id}`,
    role: "user",
    parts: [],
    metadata: { steerGroup: members },
  } as unknown as UIMessage;
  steerGroups.set(first, row);
  return row;
}

/** A model switch that sits just ahead of its own prompt: saved threads can hold one stamped a moment too early. */
function isSwitchOf(message: UIMessage, prompt: UIMessage | undefined): boolean {
  if (prompt?.role !== "user" || isSteeredMessage(prompt) || isResultNotice(prompt) || !isModelSwitch(message)) return false;
  return messageTurnId(message) !== undefined && messageTurnId(message) === messageTurnId(prompt);
}

export function groupMessagesIntoTurns(messages: UIMessage[]): Turn[] {
  const turns: Turn[] = [];
  let current: Turn | null = null;
  // Messages steered into the reply one after another, with nothing of the reply between them: one block. Those it
  // holds back for a reason are a second one: what it does now shows between them. One just sent joins the first at
  // once, where it is once read, a moment later.
  let steered: UIMessage[] = [];
  const flushSteered = () => {
    if (!steered.length || !current) return;
    current.assistantMsgs.push(steerGroupRow(steered));
    steered = [];
  };
  // A cut-off run's marker goes to the turn the run opened (the user message with its `turnId`) or went on in (a
  // wake-up), wherever it sits: a boot writes it after newer turns. One with no such turn (an older line) goes to the
  // turn it falls inside.
  const endMarkers: Array<{ marker: UIMessage; end: TurnEnd; inside: Turn | null }> = [];

  for (const [index, msg] of messages.entries()) {
    if (msg.role === "user" && current && isSteeredMessage(msg) && !isResultNotice(msg)) {
      if (steered.length && !isHeldSteer(steered[steered.length - 1]!) && isHeldSteer(msg)) flushSteered();
      steered.push(msg);
      continue;
    }
    flushSteered();
    const end = readTurnEnd(msg);
    if (end) {
      endMarkers.push({ marker: msg, end, inside: current });
      continue;
    }
    if (msg.role === "user") {
      if (current && isResultNotice(msg)) {
        let copy = noticeCopies.get(msg);
        if (!copy) {
          copy = { ...msg, parts: [] };
          noticeCopies.set(msg, copy);
        }
        current.assistantMsgs.push(copy);
        continue;
      }
      if (current) turns.push(current);
      const before = messages[index - 1];
      current = { userMsg: msg, assistantMsgs: before && isSwitchOf(before, msg) ? [before] : [] };
    } else if (msg.role === "assistant") {
      if (isSwitchOf(msg, messages[index + 1])) continue;
      if (!current) current = { assistantMsgs: [] };
      current.assistantMsgs.push(msg);
    }
  }
  flushSteered();
  if (current) turns.push(current);
  if (endMarkers.length) {
    const byRun = new Map<string, Turn>();
    for (const turn of turns) {
      const runId = messageTurnId(turn.userMsg);
      if (runId && !byRun.has(runId)) byRun.set(runId, turn);
    }
    for (const turn of turns) {
      for (const message of turn.assistantMsgs) {
        const runId = messageTurnId(message);
        if (runId && !byRun.has(runId)) byRun.set(runId, turn);
      }
    }
    for (const { marker, end, inside } of endMarkers) {
      const runId = messageTurnId(marker);
      const turn = (runId ? byRun.get(runId) : undefined) ?? inside;
      if (turn) (turn.ends ??= []).push(turnEndMark(marker, end));
    }
  }
  return turns;
}

function sameTurn(a: Turn, b: Turn): boolean {
  if (a.userMsg !== b.userMsg) return false;
  if (a.ends?.length !== b.ends?.length || a.ends?.some((end, index) => end !== b.ends![index])) return false;
  if (a.assistantMsgs.length !== b.assistantMsgs.length) return false;
  return a.assistantMsgs.every((message, index) => message === b.assistantMsgs[index]);
}

/**
 * `next` with every turn whose messages are the same objects as in `previous` replaced by the
 * previous turn, so memoised rows of unchanged turns skip rendering. Turns are matched by position:
 * a thread only grows at the end, and a page of earlier messages shifts every turn (a cache miss).
 */
function reuseTurns(previous: Turn[], next: Turn[]): Turn[] {
  let reused = 0;
  const merged = next.map((turn, index) => {
    const before = previous[index];
    if (before && sameTurn(before, turn)) {
      reused += 1;
      return before;
    }
    return turn;
  });
  return reused === next.length && next.length === previous.length ? previous : merged;
}

/**
 * A tick on the prompt rail: a turn's prompt, or a message steered into its reply (`steer`, with the prompt of its
 * turn as `turnId`). A steered message has no reply of its own, so its `responsePreview` is empty.
 */
type PromptMarker = { id: string; offset: number; preview: string; responsePreview: string; steer?: boolean; turnId?: string };

/**
 * What the overlay needs from a windowed list, where most prompts are not in
 * the DOM: every prompt's offset from the layout, and an instant, settled jump.
 */
export type PromptMarkerLayout = {
  offsetOf: (id: string) => number | undefined;
  /** Settles once the row has landed; with `false` when another jump took over first. */
  scrollTo: (id: string) => Promise<unknown> | void;
  subscribe: (listener: () => void) => () => void;
};


/** Where a tick's message is on the page: its row, or the closed group of agent messages it is folded behind. */
function shownPrompt(element: Element | null): Element | null {
  return element?.closest("details.wake-notice-group:not([open])") ?? element;
}

/** Width of the tick column (`.chat-prompt-ticks`), its distance from the pane's left edge, and the least gap it keeps to the transcript text. */
const PROMPT_RAIL_WIDTH = 40;
const PROMPT_RAIL_EDGE = 12;
const PROMPT_RAIL_GAP = 8;
/** The rail shows once the thread has this many messages to move between (prompts and steers), however short the thread is. */
const PROMPT_RAIL_MIN_PROMPTS = 2;

/**
 * Where the rail sits (px from the left of the list): close to the pane's left edge, or null when the
 * thread has a single prompt or the gutter is too narrow for the rail to stay clear of the text.
 */
export function promptRailLeft({ textLeft, prompts }: {
  textLeft: number;
  prompts: number;
}): number | null {
  if (prompts < PROMPT_RAIL_MIN_PROMPTS) return null;
  return textLeft - PROMPT_RAIL_EDGE - PROMPT_RAIL_WIDTH >= PROMPT_RAIL_GAP ? PROMPT_RAIL_EDGE : null;
}

/**
 * Conversation ticks. Deliberately isolated with its own state: position
 * recomputes (ResizeObserver + streaming + expand/collapse) must never
 * re-render the message list — that was the expand/collapse stutter whenever
 * the markers were visible. Marker updates only re-render this tiny overlay.
 */
/** A turn's tick tooltip text, kept per turn object: only a turn whose messages changed is read again. */
const markerPreviews = new WeakMap<Turn, { preview: string; responsePreview: string }>();

function markerPreview(turn: Turn): { preview: string; responsePreview: string } {
  let cached = markerPreviews.get(turn);
  if (!cached) {
    // The tooltip shows plain text: Markdown syntax in the prompt or the reply is dropped.
    cached = {
      preview: cappedWords(markdownPreviewText(getTextFromParts(turn.userMsg?.parts ?? [], "\n")), 10),
      responsePreview: cappedWords(
        markdownPreviewText(
          turn.assistantMsgs.map((message) => replyTextFromParts(message.parts ?? [])).join("\n\n"),
        ),
        24,
      ),
    };
    markerPreviews.set(turn, cached);
  }
  return cached;
}

/** A steered message's tick tooltip text, kept per message object. */
const steerPreviews = new WeakMap<UIMessage, string>();

function steerPreview(message: UIMessage): string {
  let cached = steerPreviews.get(message);
  if (cached === undefined) {
    cached = cappedWords(markdownPreviewText(getTextFromParts(message.parts ?? [], "\n")), 10);
    steerPreviews.set(message, cached);
  }
  return cached;
}

/** The messages steered into a turn's reply, in the order sent. */
function steeredMessagesOf(turn: Turn): UIMessage[] {
  return turn.assistantMsgs.flatMap((message) => readSteerGroup(message) ?? []);
}

/**
 * While the transcript grows (a streamed reply, an image loading), ticks are placed again at most
 * this often. Adding or removing a prompt places them at once.
 */
const MARKER_GROWTH_MS = 500;

export const PromptMarkersOverlay = memo(function PromptMarkersOverlay({
  messages,
  turns: givenTurns,
  containerRef,
  contentRef,
  visible,
  onActive,
  onUserNavigate,
  markProgrammatic,
  scrollAnimRef,
  layout,
  onFind,
}: {
  /** The transcript; `turns` instead when the list already grouped it. */
  messages?: UIMessage[];
  turns?: Turn[];
  containerRef: React.RefObject<HTMLDivElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
  visible: boolean;
  onActive: () => void;
  onUserNavigate: () => void;
  markProgrammatic: () => void;
  scrollAnimRef: React.MutableRefObject<number>;
  /** Set while the list is windowed; without it every prompt is read from the DOM. */
  layout?: PromptMarkerLayout;
  /** Opens find in thread: a search button sits above the ticks. */
  onFind?: (() => void) | null;
}) {
  const [markers, setMarkers] = useState<PromptMarker[]>([]);
  const [activeId, setActiveId] = useState<string>();
  const [previewId, setPreviewId] = useState<string>();
  const [railLeft, setRailLeft] = useState<number | null>(null);
  const markerPositionsRef = useRef<PromptMarker[]>([]);
  const markerOffsetsRef = useRef<number[]>([]);
  const rafRef = useRef(0);
  const growthTimerRef = useRef(0);
  /** The transcript column's left edge (viewport px) when the rail was last placed. */
  const columnLeftRef = useRef<number | null>(null);
  const turns = useMemo(
    () => givenTurns ?? groupMessagesIntoTurns(normalizeMessages(messages ?? [])),
    [givenTurns, messages],
  );
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  // The messages the ticks stand for. A streamed delta leaves it unchanged, so it does not place the ticks again.
  const promptKey = useMemo(
    () =>
      turns
        .map((turn) =>
          [turn.userMsg && !isResultNotice(turn.userMsg) ? turn.userMsg.id : "", ...steeredMessagesOf(turn).map((message) => message.id)].join(" "),
        )
        .join("\n"),
    [turns],
  );

  const updateActiveMarker = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const atBottom = container.scrollHeight > container.clientHeight &&
      container.scrollTop + container.clientHeight >= container.scrollHeight - 2;
    if (layout) {
      // Offsets are ascending and all finite: binary search instead of a scan.
      const all = markerPositionsRef.current;
      if (!all.length) return;
      const index = lastIndexAtOrBefore(markerOffsetsRef.current, container.scrollTop + 24);
      setActiveId((atBottom ? all[all.length - 1] : all[Math.max(index, 0)])?.id);
      return;
    }
    const positions = markerPositionsRef.current.filter((marker) => Number.isFinite(marker.offset));
    if (!positions.length) return;
    let current = positions[0];
    for (const marker of positions) {
      if (atBottom || marker.offset <= container.scrollTop + 24) current = marker;
      else break;
    }
    setActiveId(current?.id);
  }, [containerRef, layout]);

  const updateMarkers = useCallback(() => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    if (growthTimerRef.current) {
      window.clearTimeout(growthTimerRef.current);
      growthTimerRef.current = 0;
    }
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      countRender("updateMarkers");
      const container = containerRef.current;
      const content = contentRef.current;
      if (!container || !content) return;
      // Not laid out yet (a hidden pane): the container's observer places the rail once it is.
      if (!container.scrollHeight) return;
      const escapeId =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? (id: string) => CSS.escape(id)
          : (id: string) => id.replace(/["\\]/g, "\\$&");
      const next: PromptMarker[] = [];
      const containerRect = container.getBoundingClientRect();
      // Rect-based so nested `relative` wrappers / transforms can't skew it.
      const measured = (id: string) => {
        const target = shownPrompt(content.querySelector(`[data-prompt-id="${escapeId(id)}"]`));
        // A turn skipped while a divider is dragged (`skipTurnsOutOfSight`) keeps its last offset: reading it here would
        // lay it out. The drag's end resizes the content, which places every tick again.
        if (target?.checkVisibility?.({ contentVisibilityAuto: true }) === false) return undefined;
        return target instanceof HTMLElement
          ? target.getBoundingClientRect().top - containerRect.top + container.scrollTop
          : undefined;
      };
      const previous = (id: string) => markerPositionsRef.current.find((marker) => marker.id === id)?.offset;
      for (const turn of turnsRef.current) {
        const userMsg = turn.userMsg;
        // A message that delivers subagent results is not a prompt the user wrote; messages steered into its reply are.
        if (userMsg && !isResultNotice(userMsg)) {
          const { preview, responsePreview } = markerPreview(turn);
          next.push({
            id: userMsg.id,
            offset: (layout ? layout.offsetOf(userMsg.id) : measured(userMsg.id) ?? previous(userMsg.id)) ?? Infinity,
            preview: preview || "Your prompt",
            responsePreview: responsePreview || "No response yet",
          });
        }
        for (const steered of steeredMessagesOf(turn)) {
          // A steered message sits inside its turn's row: a windowed list knows only where that row starts.
          const y = measured(steered.id) ?? (layout ? (userMsg ? layout.offsetOf(userMsg.id) : undefined) : previous(steered.id));
          next.push({
            id: steered.id,
            offset: y ?? Infinity,
            preview: steerPreview(steered) || "Your message",
            responsePreview: "",
            steer: true,
            turnId: userMsg?.id,
          });
        }
      }
      markerPositionsRef.current = next;
      markerOffsetsRef.current = next.map((marker) => marker.offset);
      const listLeft = (container.parentElement ?? container).getBoundingClientRect().left;
      const columnLeft = content.getBoundingClientRect().left;
      columnLeftRef.current = columnLeft;
      setRailLeft(promptRailLeft({
        textLeft: columnLeft - listLeft + (parseFloat(getComputedStyle(content).paddingLeft) || 0),
        prompts: next.length,
      }));
      updateActiveMarker();
      setMarkers((prev) => {
        if (
          prev.length === next.length &&
          prev.every(
            (m, i) =>
              m.id === next[i]!.id &&
              m.preview === next[i]!.preview &&
              m.responsePreview === next[i]!.responsePreview &&
              m.turnId === next[i]!.turnId,
          )
        ) {
          return prev;
        }
        return next;
      });
    });
    // `promptKey` stands for the turns, which are read through `turnsRef`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [promptKey, containerRef, contentRef, updateActiveMarker, layout]);
  // Growth of the transcript places the ticks again at most every MARKER_GROWTH_MS.
  const updateMarkersSoon = useCallback(() => {
    if (growthTimerRef.current || rafRef.current) return;
    growthTimerRef.current = window.setTimeout(() => {
      growthTimerRef.current = 0;
      updateMarkers();
    }, MARKER_GROWTH_MS);
  }, [updateMarkers]);
  const visiblePromptIds = useVisiblePromptIds(containerRef, contentRef, updateMarkers);

  // The layout moves without the DOM saying so: rows measured, window shifted.
  useEffect(() => layout?.subscribe(updateMarkers), [layout, updateMarkers]);

  useEffect(() => {
    const container = containerRef.current;
    container?.addEventListener("scroll", updateActiveMarker, { passive: true });
    return () => container?.removeEventListener("scroll", updateActiveMarker);
  }, [containerRef, updateActiveMarker]);

  // Keep ticks in sync with layout (streaming text, images, expanding tool
  // cards all change offsets after first paint).
  useLayoutEffect(() => {
    updateMarkers();
  }, [updateMarkers]);

  useEffect(() => {
    const container = containerRef.current;
    const content = contentRef.current;
    if (!container || !content) return;
    // The content grows with every streamed delta, which moves no tick above the reply.
    const contentObserver = new ResizeObserver(() => updateMarkersSoon());
    contentObserver.observe(content);
    const containerObserver = new ResizeObserver(() => updateMarkers());
    containerObserver.observe(container);
    window.addEventListener("resize", updateMarkers);
    return () => {
      contentObserver.disconnect();
      containerObserver.disconnect();
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
      if (growthTimerRef.current) window.clearTimeout(growthTimerRef.current);
      growthTimerRef.current = 0;
      window.removeEventListener("resize", updateMarkers);
    };
  }, [updateMarkers, updateMarkersSoon, containerRef, contentRef]);

  // The column can move with nothing resizing: the docked side card takes width on the right and the
  // column slides left, and slides back when the card goes (Chats, Settings, Usage, the card's button).
  // The pane's style or class changes first, and a slide ends with a transition on the column.
  useEffect(() => {
    const container = containerRef.current;
    const content = contentRef.current;
    if (!container || !content) return;
    let frame = 0;
    const placeIfMoved = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (content.getBoundingClientRect().left !== columnLeftRef.current) updateMarkers();
      });
    };
    const ancestors = new MutationObserver(placeIfMoved);
    for (let element = container.parentElement; element; element = element.parentElement) {
      ancestors.observe(element, { attributes: true, attributeFilter: ["style", "class"] });
    }
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target === content) placeIfMoved();
    };
    content.addEventListener("transitionend", onTransitionEnd);
    content.addEventListener("transitioncancel", onTransitionEnd);
    return () => {
      ancestors.disconnect();
      if (frame) cancelAnimationFrame(frame);
      content.removeEventListener("transitionend", onTransitionEnd);
      content.removeEventListener("transitioncancel", onTransitionEnd);
    };
  }, [updateMarkers, containerRef, contentRef]);

  const cancelScroll = useCallback(() => {
    if (scrollAnimRef.current) {
      cancelAnimationFrame(scrollAnimRef.current);
      scrollAnimRef.current = 0;
    }
  }, [scrollAnimRef]);

  const scrollToPrompt = useCallback(
    (id: string) => {
      const container = containerRef.current;
      const content = contentRef.current;
      if (!container || !content) return;
      const escapeId =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(id)
          : id;
      const el = shownPrompt(content.querySelector(`[data-prompt-id="${escapeId}"]`));
      const y = el instanceof HTMLElement
        ? el.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
        : layout?.offsetOf(id) ?? markerPositionsRef.current.find((marker) => marker.id === id)?.offset;
      if (y === undefined || !Number.isFinite(y)) return;
      onUserNavigate();
      onActive();
      const targetTop = Math.max(0, y - 16);
      const start = container.scrollTop;
      const distance = targetTop - start;
      const steer = markerPositionsRef.current.find((marker) => marker.id === id && marker.steer);
      // A prompt that is not mounted, or is far away, lands instantly and is
      // corrected against the real DOM; gliding across rows that are still
      // being measured would aim at an estimate.
      if (layout && (!(el instanceof HTMLElement) || !shouldGlide(distance, container.clientHeight))) {
        cancelScroll();
        if (!steer) {
          void layout.scrollTo(id);
          return;
        }
        // A steered message sits inside its turn's row: land the row, then the message in it.
        if (!steer.turnId) return;
        void Promise.resolve(layout.scrollTo(steer.turnId)).then((settled) => {
          // `false`: another jump took over before the row landed.
          if (settled === false) return;
          const landed = shownPrompt(content.querySelector(`[data-prompt-id="${escapeId}"]`));
          if (!(landed instanceof HTMLElement)) return;
          markProgrammatic();
          container.scrollTop = Math.max(0, landed.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - 16);
        });
        return;
      }
      if (Math.abs(distance) < 4) {
        container.scrollTop = targetTop;
        return;
      }
      cancelScroll();
      // Animation speed (or the OS reduced-motion setting) scales the glide; Off jumps.
      const scale = motionScale();
      if (scale === 0) {
        container.scrollTop = targetTop;
        return;
      }
      // Custom eased glide — native smooth scroll is janky over long
      // distances. Distance-based duration keeps short hops snappy.
      const duration = Math.min(900, 320 + Math.abs(distance) * 0.22) * scale;
      const startedAt = performance.now();
      const step = (now: number) => {
        const t = Math.min(1, (now - startedAt) / duration);
        const eased =
          t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
        markProgrammatic();
        container.scrollTop = start + distance * eased;
        if (t < 1) {
          scrollAnimRef.current = requestAnimationFrame(step);
        } else {
          scrollAnimRef.current = 0;
          // Rows measured on the way may have moved the target (a steered message's row is its turn's,
          // so landing that row would move off the message).
          if (!steer) void layout?.scrollTo(id);
        }
      };
      scrollAnimRef.current = requestAnimationFrame(step);
    },
    [
      containerRef,
      contentRef,
      onUserNavigate,
      onActive,
      cancelScroll,
      markProgrammatic,
      scrollAnimRef,
      layout,
    ],
  );

  if (markers.length === 0 || railLeft === null) return null;
  const previewMarker = markers.find((marker) => marker.id === previewId);
  const highlightedIndex = markers.findIndex((marker) => marker.id === previewId);
  let promptNumber = 0;

  return (
    <div
      data-testid="prompt-markers"
      data-find-ignore
      className={cn("chat-prompt-rail", visible && "is-active", previewId && "is-previewing")}
      style={{ left: railLeft }}
      onMouseLeave={(event) => {
        const focused = document.activeElement;
        setPreviewId(focused instanceof HTMLButtonElement && event.currentTarget.contains(focused)
          ? focused.dataset.promptMarkerId
          : undefined);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setPreviewId(undefined);
      }}
    >
      {/* The column the ticks centre in; the find button hangs above it, so the ticks do not move. */}
      <div className="chat-prompt-column">
      {onFind && <FindRailButton onOpen={onFind} />}
      <nav className="chat-prompt-ticks" aria-label="Conversation turns">
      {markers.map((marker, index) => {
        // Prompts count among themselves; a steered message's tick is shorter, as it is part of its prompt's turn.
        if (!marker.steer) promptNumber += 1;
        const width = highlightedIndex < 0 ? 12 : Math.max(12, 36 - Math.abs(index - highlightedIndex) * 8);
        return (
        <button
          key={marker.id}
          type="button"
          aria-label={marker.steer ? `Jump to steered message: ${marker.preview}` : `Jump to prompt ${promptNumber}: ${marker.preview}`}
          aria-current={marker.id === activeId ? "location" : undefined}
          data-visible={visiblePromptIds.has(marker.id) ? "true" : undefined}
          data-prompt-marker-id={marker.id}
          onClick={() => scrollToPrompt(marker.id)}
          onMouseEnter={() => { onActive(); setPreviewId(marker.id); }}
          onFocus={() => { onActive(); setPreviewId(marker.id); }}
          onKeyDown={(event) => {
            if (event.key === "Escape") setPreviewId(undefined);
          }}
          className="chat-prompt-tick"
        >
          <span style={{ width: `${marker.steer ? Math.round((width * 2) / 3) : width}px` }} />
        </button>
        );
      })}
      </nav>
      </div>
      {previewMarker && (
        <div className="chat-prompt-preview" aria-hidden="true">
          <strong>{previewMarker.preview}</strong>
          {/* A steered message has no reply of its own: its card is the message alone. */}
          {previewMarker.responsePreview && <p>{previewMarker.responsePreview}</p>}
        </div>
      )}
    </div>
  );
});

export const MessageList = memo(function MessageList({
  messages,
  status,
  openingTurn = null,
  startingSince,
  openingPrompt = null,
  className,
  showCopyToolbar = true,
  lastTurnNotice,
  afterTurns,
  beforeTurns,
  onAtBottomChange,
  onComposerCompactChange,
  suppressQuestionTool = false,
  initialScrollBehavior = "bottom",
  enableImagePreview = true,
  enableFind = false,
  slots,
  classNames,
  toolRenderers,
  threadId,
}: MessageListProps) {
  countRender("MessageList");
  // The folds, rows and groups the person opened, kept per thread while the app runs (thread-open-memory.ts): the
  // list mounts per thread, so switching away and back finds them as they were.
  const [openMemory] = useState(() => threadOpenMemory(threadId));
  const toolOpenStore = openMemory.tools;
  // Where the thread opens when it was read up from its end: where the warm start showed it (`takeWarmScroll`, taken
  // once per list), else where the person left it last time (`openMemory.position`). Null opens at the end and
  // follows it. The position waits (`restoreRef`) until its turn is in the transcript, and is dropped once the person
  // scrolls, jumps or sends meanwhile.
  const [openAt] = useState(() => {
    const at = takeWarmScroll(threadId) ?? openMemory.position;
    return at && !at.pinned && at.turnKey !== undefined ? { key: at.turnKey, offset: at.offset ?? 0 } : null;
  });
  const restoreRef = useRef(openAt);
  const chatContainerRef = useRef<HTMLDivElement>(null);
  const contentWrapperRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  // What is drawn after the turns (the queued messages): the next turn starts from it.
  const afterTurnsRef = useRef<HTMLDivElement>(null);
  // Follow the end of the thread, or leave it alone. Changed only by what the
  // user does (see `virtual/follow-mode.ts`), never by a scroll position.
  const followModeRef = useRef<FollowMode>(
    initialScrollBehavior === "top" || openAt ? "free" : "following-end",
  );
  const [activeCopyId, setActiveCopyId] = useState<string | null>(null);
  /** The prompt open for editing, by message id. */
  const [editingPromptId, setEditingPromptId] = useState<string | null>(null);
  const turnActionsForEdit = useTurnActions();
  const [isMounted, setIsMounted] = useState(false);
  const [isPinned, setIsPinned] = useState(initialScrollBehavior !== "top" && !openAt);
  useEffect(() => { onAtBottomChange?.(isPinned) }, [isPinned, onAtBottomChange]);

  const [scrollbarActive, setScrollbarActive] = useState(false);
  const scrollActiveTimerRef = useRef<number | null>(null);
  // Shared with PromptMarkersOverlay: the parent cancels an in-flight
  // marker glide on manual scroll (wheel/touch/pointer), the overlay drives
  // it. Marker position state itself lives in the overlay so recomputes
  // never re-render the message list.
  const promptScrollAnimRef = useRef(0);
  const workClockRef = useRef<WorkClock | null>(null);
  const [settledWork, setSettledWork] = useState<Record<string, number>>({});
  // The optimistic send id is replaced by the saved id a moment later. Keep
  // one React key so the bubble does not unmount and land again. The aliases
  // are the thread's (`openMemory`): the turn keeps that key after the list
  // remounts, and so do the folds opened under it.
  const turnKeyAliasRef = useRef<Map<string, string>>(openMemory.turnKeys);
  // A turn's key: its prompt's alias (a prompt sent here, or a turn that showed without its prompt first), its prompt's
  // id, or the key of a first turn that has no prompt yet (`holdLeadTurnKey`, called on each render below).
  const [turnKeyNames] = useState(() => ({
    get: (id: string) => turnKeyAliasRef.current.get(id) ?? openMemory.lead.aliases.get(id),
  }));
  const keyOfTurn = (turn: Turn, index: number) =>
    resolveTurnKey(turn, index, turnKeyNames, openMemory.lead.held?.key);
  const replyHoldRef = useRef<{ sawStreaming: boolean } | null>(null);
  const liveOptimisticKeyRef = useRef<string | null>(null);

  const CustomUserMessage = slots?.UserMessage || UserMessage;
  const CustomToolRenderer = slots?.ToolRenderer || DefaultToolRenderer;
  // Tool calls drawn as subagent cards: they stay out of the collapsed activity groups.
  const subagentCards = useSubagentCards();
  const subagentCardIds = useMemo(
    () => new Set(subagentCards.keys()),
    [subagentCards],
  );
  // Cards still starting: not drawn yet, the turn's progress line stands for them.
  const spawningCardIds = useMemo(
    () => new Set([...subagentCards.values()].filter((card) => card.spawning).map((card) => card.toolCallId)),
    [subagentCards],
  );
  // Finished turns' folds that are open, by fold key (`foldKey`) and mode ("all" or "replies"): kept per thread.
  const [openWork, setOpenWork] = useState<ReadonlyMap<string, FoldMode>>(() => new Map(openMemory.folds));
  const openWorkRef = useRef(openWork);
  openWorkRef.current = openWork;
  const dispatchFollowRef = useRef<((event: FollowEvent) => void) | null>(null);
  const toggleWork = useCallback((turnKey: string, part: number, mode: FoldMode = "all") => {
    const key = foldKey(turnKey, part);
    const current = openWorkRef.current.get(key);
    const nextMode: FoldMode | undefined = current === mode ? undefined : mode;
    // Opening grows the turn under the line that was clicked: the view stays where it is instead of following
    // the end, so the line does not move away from the pointer.
    if (nextMode && (!current || (current === "replies" && nextMode === "all"))) {
      dispatchFollowRef.current?.({ type: "navigate" });
    }
    if (nextMode) openMemory.folds.set(key, nextMode);
    else openMemory.folds.delete(key);
    setOpenWork((prev) => {
      const next = new Map(prev);
      if (nextMode) next.set(key, nextMode);
      else next.delete(key);
      return next;
    });
  }, [openMemory]);
  // Tasks whose state a card in the thread shows, and the subagents those cards are for. A notice that names its task
  // is matched by task only: a subagent's older card says nothing about a later task it was given, so that task's
  // result keeps its own line. A notice that names no task (an answer, an older question) is matched by subagent.
  const { cardedSubagents, cardedThreads } = useMemo(() => {
    const ids = new Set<string>();
    const threads = new Set<string>();
    for (const card of subagentCards.values()) {
      if (card.delegationId) ids.add(card.delegationId);
      // A deleted subagent's card opens nothing, but its notices are still its own.
      const thread = card.childThreadId ?? card.removedThreadId;
      if (thread) threads.add(thread);
      if (card.native?.taskId) ids.add(card.native.taskId);
    }
    return { cardedSubagents: ids, cardedThreads: threads };
  }, [subagentCards]);

  const markCopied = useCallback((id: string) => {
    setActiveCopyId(id);
  }, []);

  useEffect(() => {
    setIsMounted(true);
  }, []);

  useEffect(() => {
    const handlePointerDown = () => {
      setActiveCopyId(null);
    };
    window.addEventListener("pointerdown", handlePointerDown);
    return () => window.removeEventListener("pointerdown", handlePointerDown);
  }, []);

  const isStreaming = status === "streaming" || status === "submitted";

  // Folded or not, recomputed with every follow event; reported only on change.
  const composerCompactRef = useRef(false);
  const onComposerCompactChangeRef = useRef(onComposerCompactChange);
  onComposerCompactChangeRef.current = onComposerCompactChange;

  const dispatchFollow = useCallback((event: FollowEvent) => {
    // The person moved, jumped or sent before the reading position it opens at could be shown: theirs wins.
    if (event.type !== "scroll" && event.type !== "thread-open" && event.type !== "reading") restoreRef.current = null;
    const next = reduceFollow(followModeRef.current, event);
    followModeRef.current = next;
    setIsPinned(next !== "free");
    const container = chatContainerRef.current;
    container?.toggleAttribute("data-following-end", next === "following-end");
    const compact = nextComposerCompact(composerCompactRef.current, {
      mode: next,
      distanceFromEnd: container
        ? container.scrollHeight - container.scrollTop - container.clientHeight
        : 0,
    });
    if (compact !== composerCompactRef.current) {
      composerCompactRef.current = compact;
      onComposerCompactChangeRef.current?.(compact);
    }
  }, []);
  dispatchFollowRef.current = dispatchFollow;
  const onReading = useCallback((reading: boolean) => {
    dispatchFollowRef.current?.({ type: "reading", reading });
    if (!reading) followerRef.current?.resume();
  }, []);

  // What the user just did to the scroll position. Assigned on every render so
  // the listeners attached once with the element always see current callbacks.
  const handleIntentRef = useRef<(intent: Intent) => void>(() => {});
  const containerCleanupRef = useRef<(() => void) | null>(null);

  const containerRefCallback = useCallback((el: HTMLDivElement | null) => {
    (
      chatContainerRef as React.MutableRefObject<HTMLDivElement | null>
    ).current = el;

    containerCleanupRef.current?.();
    containerCleanupRef.current = null;
    if (el) {
      // Attached when the element mounts: no timers, no retries.
      const overflowing = () => el.scrollHeight > el.clientHeight;
      const onWheel = (event: WheelEvent) =>
        handleIntentRef.current(
          classifyIntent({
            type: "wheel",
            deltaY: event.deltaY,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
            overflowing: overflowing(),
          }),
        );
      const onPointerDown = (event: PointerEvent) =>
        handleIntentRef.current(
          classifyIntent({
            type: "pointerdown",
            onContainer: event.target === el,
            offsetX: event.offsetX,
            clientWidth: el.clientWidth,
            overflowing: overflowing(),
          }),
        );
      const onTouchMove = () =>
        handleIntentRef.current(
          classifyIntent({
            type: "touchmove",
            atBottom:
              el.scrollHeight - el.scrollTop - el.clientHeight < SCROLL_THRESHOLD,
            overflowing: overflowing(),
          }),
        );
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.defaultPrevented) return;
        const active = document.activeElement;
        let focus: KeyFocus = "other";
        if (
          active instanceof HTMLElement &&
          (active.isContentEditable ||
            active instanceof HTMLInputElement ||
            active instanceof HTMLTextAreaElement ||
            active instanceof HTMLSelectElement)
        ) {
          focus = "editable";
        } else if (
          !active ||
          active === document.body ||
          active === document.documentElement
        ) {
          focus = "body";
        } else if (el.contains(active)) {
          focus = "container";
        }
        handleIntentRef.current(
          classifyIntent({
            type: "keydown",
            key: event.key,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
            altKey: event.altKey,
            shiftKey: event.shiftKey,
            focus,
            overflowing: overflowing(),
          }),
        );
      };
      el.addEventListener("wheel", onWheel, { passive: true });
      el.addEventListener("pointerdown", onPointerDown);
      el.addEventListener("touchmove", onTouchMove, { passive: true });
      document.addEventListener("keydown", onKeyDown);
      // Pressed in an applet: as with a fold, the view stays where it is instead of following the end, until the
      // applet's new height is drawn and the windowed list has measured it, which can take it a second frame. Still at
      // the very end then (it closed again), it follows on; only near it, following would take the view there at once.
      let opened = 0;
      const onAppletOpens = () => {
        if (followModeRef.current !== "free") dispatchFollowRef.current?.({ type: "navigate" });
        el.setAttribute(APPLET_OPENS_ATTR, "");
        cancelAnimationFrame(opened);
        const settle = (frames: number) => {
          opened = requestAnimationFrame(() => {
            if (frames > 1) return settle(frames - 1);
            el.removeAttribute(APPLET_OPENS_ATTR);
            if (el.scrollHeight - el.scrollTop - el.clientHeight < 2)
              dispatchFollowRef.current?.({ type: "scroll", atBottom: true, programmatic: false });
          });
        };
        settle(3);
      };
      el.addEventListener(APPLET_OPENS_EVENT, onAppletOpens);
      const stopWatching = watchReading(el, onReading);
      containerCleanupRef.current = () => {
        stopWatching();
        cancelAnimationFrame(opened);
        el.removeAttribute(APPLET_OPENS_ATTR);
        el.removeEventListener(APPLET_OPENS_EVENT, onAppletOpens);
        el.removeEventListener("wheel", onWheel);
        el.removeEventListener("pointerdown", onPointerDown);
        el.removeEventListener("touchmove", onTouchMove);
        document.removeEventListener("keydown", onKeyDown);
      };
    }
  }, []);

  // Timestamp of the last programmatic scrollTop write (streaming follow,
  // mount pin, marker glide). Scroll events within the window after one are
  // auto-scroll noise — only human scrolling should reveal the markers.
  const programmaticScrollAtRef = useRef(0);
  const markProgrammaticScroll = useCallback(() => {
    programmaticScrollAtRef.current = performance.now();
  }, []);
  // Lands on the end as the reply grows, holding it while something near it is replaced (virtual/end-follower.ts).
  const followerRef = useRef<EndFollower | null>(null);
  followerRef.current ??= createEndFollower({
    container: () => chatContainerRef.current,
    after: () => afterTurnsRef.current,
    tailAnchor: () => {
      const row = rowsRef.current?.lastElementChild;
      if (!row) return null;
      const prompt = row.firstElementChild;
      // The last turn of the transcript: the row before the Starting row when one stands in for a new turn.
      let turn: Element | null = row;
      while (turn && (turn.getAttribute("data-turn-key") ?? STARTING_TURN_ID) === STARTING_TURN_ID) {
        turn = turn.previousElementSibling;
      }
      return { row, prompt: prompt?.hasAttribute("data-prompt-id") ? prompt : null, turn };
    },
    mode: () => followModeRef.current,
    onProgrammaticScroll: () => {
      programmaticScrollAtRef.current = performance.now();
    },
  });
  const follower = followerRef.current;
  useEffect(() => () => followerRef.current?.dispose(), []);
  // The pill above the composer covers the end of the transcript: the end stands that much higher while it shows. A
  // pill there from the first frame has its room at once; one that comes, goes or changes size later eases it.
  const pillRoom = usePillRoom();
  useLayoutEffect(() => {
    if (!pillRoom) return;
    let painted = false;
    const frame = requestAnimationFrame(() => { painted = true; });
    followerRef.current?.setPillRoom(pillRoom.get(), true);
    const unsubscribe = pillRoom.subscribe((px) => followerRef.current?.setPillRoom(px, !painted));
    return () => {
      cancelAnimationFrame(frame);
      unsubscribe();
    };
  }, [pillRoom]);
  // The queued messages after the turns, and a message in the turns that folds (`FoldLayoutProvider`), tell the end
  // follower when they change size by themselves.
  const afterTurnsLayout = useMemo<AfterTurnsLayout>(() => ({
    resized: () => followerRef.current?.follow(),
    closing: () => followerRef.current?.closeNext(),
  }), []);

  const isAtBottom = useCallback(() => {
    const container = chatContainerRef.current;
    if (!container) return true;
    return (
      container.scrollHeight - container.scrollTop - container.clientHeight <
      SCROLL_THRESHOLD
    );
  }, []);

  const flashScrollbarActive = useCallback(() => {
    setScrollbarActive(true);
    if (scrollActiveTimerRef.current) {
      window.clearTimeout(scrollActiveTimerRef.current);
    }
    scrollActiveTimerRef.current = window.setTimeout(() => {
      setScrollbarActive(false);
      scrollActiveTimerRef.current = null;
    }, 1200);
  }, []);

  const cancelPromptScroll = useCallback(() => {
    if (promptScrollAnimRef.current) {
      cancelAnimationFrame(promptScrollAnimRef.current);
      promptScrollAnimRef.current = 0;
    }
  }, []);

  useEffect(() => {
    return () => {
      if (scrollActiveTimerRef.current) {
        window.clearTimeout(scrollActiveTimerRef.current);
      }
      if (promptScrollAnimRef.current) {
        cancelAnimationFrame(promptScrollAnimRef.current);
      }
    };
  }, []);

  // True while the thread is long enough to be windowed.
  const windowedRef = useRef(false);
  // Set after `useTurnWindow` below; the callbacks that need it run later.
  const virtualizationRef = useRef<ReturnType<typeof useTurnWindow> | null>(null);

  // A scroll caused by our own writes (streaming follow, landings, marker
  // glide) is not the user moving.
  const isProgrammaticScroll = useCallback(
    () =>
      Boolean(virtualizationRef.current?.isNavigating()) ||
      promptScrollAnimRef.current !== 0 ||
      performance.now() - programmaticScrollAtRef.current <= 150,
    [],
  );

  // Where the person reads this thread, kept for when they switch back to it (`openMemory.position`): after
  // their own scrolls and when the list goes. Not while the transcript is empty (still loading) or while its own
  // reading position is still waiting to be shown, so a loading frame never replaces the place it was left at.
  const turnCountRef = useRef(0);
  const savePositionFrameRef = useRef(0);
  const saveReadingPositionRef = useRef(() => {});
  saveReadingPositionRef.current = () => {
    const container = chatContainerRef.current;
    if (!threadId || restoreRef.current || turnCountRef.current === 0 || !container || container.clientHeight === 0) return;
    if (followModeRef.current !== "free") {
      openMemory.position = { pinned: true };
      return;
    }
    const { pinned, turnKey, offset } = readWarmScroll(threadId, container);
    openMemory.position = turnKey === undefined || pinned ? { pinned } : { pinned, turnKey, offset: offset ?? 0 };
  };
  useLayoutEffect(() => () => {
    cancelAnimationFrame(savePositionFrameRef.current);
    saveReadingPositionRef.current();
  }, []);

  handleIntentRef.current = (intent: Intent) => {
    if (intent === null) return;
    // Any user motion ends a landing in progress, whatever the follow mode.
    virtualizationRef.current?.cancelNavigation();
    cancelPromptScroll();
    follower.cancel();
    dispatchFollow({ type: "intent", intent });
    // Going back down: the scrolls that follow are the reader's, even right after one of ours.
    if (intent === "scroll-toward" && followModeRef.current === "free") programmaticScrollAtRef.current = -Infinity;
    follower.settle();
  };

  const handleScroll = useCallback(() => {
    const container = chatContainerRef.current;
    if (!container) return;

    const programmatic = isProgrammaticScroll() || Boolean(followerRef.current?.unmoved());
    dispatchFollow({ type: "scroll", atBottom: isAtBottom(), programmatic });
    followerRef.current?.settle();
    // Skip auto-scroll noise (streaming follow, mount pin, marker glide) —
    // only a human moving the scrollbar reveals the markers.
    if (!programmatic) {
      flashScrollbarActive();
      if (!savePositionFrameRef.current) {
        savePositionFrameRef.current = requestAnimationFrame(() => {
          savePositionFrameRef.current = 0;
          saveReadingPositionRef.current();
        });
      }
    }
  }, [isAtBottom, flashScrollbarActive, isProgrammaticScroll, dispatchFollow]);

  // A marker-dot jump hands control to the user: stop following the stream
  // and hide the jump-to-latest button. The glide itself is driven by the
  // overlay (shared `promptScrollAnimRef`).
  const handleMarkerNavigateStart = useCallback(() => {
    dispatchFollow({ type: "navigate" });
  }, [dispatchFollow]);

  // Reveal markers when the cursor drifts to the scrollbar edge. Attached to
  // the wrap (bubbles up) so no overlay ever sits between the pointer and
  // the native scrollbar to steal the grab.
  const handleGutterHover = useCallback(
    (event: React.MouseEvent) => {
      const wrap = event.currentTarget as HTMLElement;
      if (event.clientX >= wrap.getBoundingClientRect().right - 28) {
        flashScrollbarActive();
      }
    },
    [flashScrollbarActive],
  );

  useLayoutEffect(() => {
    const container = chatContainerRef.current;
    const contentWrapper = contentWrapperRef.current;
    if (!container || !contentWrapper) return;

    // A thread reopened up in its history waits at its end, not following it, until its reading position is shown
    // (the layout effect after `useTurnWindow`). Once shown (or dropped for what the person did), the open is over:
    // Strict Mode's second run of this effect leaves the view and the follow mode as they are.
    const restoring = openAt !== null;
    if (!restoring || restoreRef.current) {
      const initial: "top" | "bottom" = initialScrollBehavior === "top" || restoring ? "top" : "bottom";
      programmaticScrollAtRef.current = performance.now();
      container.scrollTop = initial === "top" && !restoring ? 0 : container.scrollHeight;
      followModeRef.current = reduceFollow(followModeRef.current, {
        type: "thread-open",
        initial,
      });
      container.toggleAttribute("data-following-end", followModeRef.current === "following-end");
    }

    // The one writer that follows the end: the transcript grew (a streamed
    // delta, an image, a tool card opening, the reply gap) or the viewport
    // changed, and the observer runs after layout and before paint. The
    // follower resizes any held space under the content, then lands on the end
    // in the same frame (virtual/end-follower.ts).
    // When reading history (free) nothing is written: streamed text appends
    // below the viewport, and growth above it is held by native scroll
    // anchoring (or by `useTurnWindow` in a windowed list).
    const resizeObserver = new ResizeObserver(() => followerRef.current?.follow());

    // The border box: the content's end padding is the composer's height, and the composer
    // unfolding grows only the padding.
    resizeObserver.observe(contentWrapper, { box: "border-box" });
    resizeObserver.observe(container);
    return () => {
      resizeObserver.disconnect();
    };
  }, []);

  const normalizedMessages = useMemo(
    () => normalizeMessages(messages),
    [messages],
  );
  const previousTurnsRef = useRef<Turn[]>([]);
  const turns = useMemo(() => {
    const next = reuseTurns(previousTurnsRef.current, groupMessagesIntoTurns(normalizedMessages));
    previousTurnsRef.current = next;
    return next;
  }, [normalizedMessages]);
  turnCountRef.current = turns.length;
  const lastTurn = turns[turns.length - 1];
  const trailingUser = lastTurn?.userMsg;
  const trailingHasAssistant = (lastTurn?.assistantMsgs.length ?? 0) > 0;
  const trailingOptimistic = Boolean(
    trailingUser?.id.startsWith("optimistic:"),
  );
  // The message that started the reply in progress. Subagent results that
  // join that reply do not start a new one.
  const lastUserMessageId = trailingUser?.id ?? null;
  // A run admitted to open a new transcript turn whose prompt has not been saved yet: the previous
  // turn stays finished while a Starting row stands in for the new turn. An optimistic prompt sent
  // from this window already represents that turn and counts from the click.
  // A long turn can fill all of the thread this window loaded: when even the oldest row was written after the run
  // started, the run's prompt is saved, on a page not loaded, and the rows shown are its own.
  const openedAt = Date.parse(openingTurn?.startedAt ?? "");
  const promptNotLoadedSince = (readCreatedAt(normalizedMessages[0]) ?? -Infinity) > openedAt ? openedAt : null;
  const hasOpeningPrompt = Boolean(
    openingTurn &&
      (promptNotLoadedSince !== null || normalizedMessages.some(
        (message) => message.role === "user" && messageTurnId(message) === openingTurn.runId,
      )),
  );
  const pendingTurn =
    isStreaming && openingTurn && !trailingOptimistic && !hasOpeningPrompt
      ? openingTurn
      : null;
  // The last reply launched subagents that are still working: their results
  // continue it, so it is still in progress while the thread waits for them.
  const awaitingSubagents = useMemo(() => {
    if (!lastTurn?.userMsg) return false;
    return lastTurn.assistantMsgs.some((message) =>
      (message.parts ?? []).some((part: unknown) => {
        if (!isV5ToolPart(part) || !part.toolCallId) return false;
        const card = subagentCards.get(part.toolCallId);
        // A card with no task known yet (the list has not loaded) says nothing.
        return card != null && !card.pending && isRunningSubagent(card);
      }),
    );
  }, [lastTurn, subagentCards]);
  const replyActive = isStreaming || awaitingSubagents;
  const lastTurnStreaming = isStreaming && !pendingTurn;
  const lastTurnLive = replyActive && !pendingTurn;
  const startingShown = Boolean(pendingTurn || (turns.length === 0 && isStreaming));
  const startingStartedAt = useMemo(() => {
    const raw = pendingTurn?.startedAt ?? startingSince;
    if (!raw) return null;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }, [pendingTurn?.startedAt, startingSince]);
  const liveClockId = startingShown
    ? STARTING_TURN_ID
    : lastTurnLive
      ? lastUserMessageId
      : null;

  useEffect(() => {
    const clock = workClockRef.current;

    if (clock && clock.endedAt == null && clock.turnId !== liveClockId) {
      const replaced = !normalizedMessages.some((message) => message.id === clock.turnId);
      if (liveClockId && liveClockId !== STARTING_TURN_ID && replaced) {
        // The same turn under a new prompt id: StartingTurnRow handed off to its saved prompt, or
        // the service's saved copy replaced the optimistic prompt shown on send. Keep its start.
        clock.turnId = liveClockId;
      } else if (clock.turnId === STARTING_TURN_ID) {
        // Setup ended (stopped, failed, or requeued) before its prompt was saved: times nothing later.
        workClockRef.current = null;
      } else {
        // A saved turn finished (idle, or a new turn took over). On a handover (`liveClockId != null`),
        // only record a settled duration from the turn's own saved end and never overwrite an earlier
        // settle, so setup time for the next turn never inflates the previous turn's "Worked for".
        const prevTurn = turns.find((turn) => turn.userMsg?.id === clock.turnId);
        const saved = prevTurn ? savedWorkEndedAt(prevTurn.assistantMsgs) : null;
        const now = Date.now();
        const validSaved = saved != null && saved >= clock.startedAt && saved <= now ? saved : null;
        if (liveClockId === null || validSaved != null) {
          const endedAt = validSaved ?? now;
          clock.endedAt = endedAt;
          const durationMs = Math.max(0, endedAt - clock.startedAt);
          const prevId = clock.turnId;
          setSettledWork((current) =>
            (liveClockId !== null && prevId in current) || current[prevId] === durationMs
              ? current
              : { ...current, [prevId]: durationMs },
          );
        } else {
          clock.endedAt = now;
        }
      }
    }

    if (!liveClockId) {
      if (workClockRef.current?.turnId === STARTING_TURN_ID) workClockRef.current = null;
      return;
    }

    const current = workClockRef.current;
    if (current?.turnId === liveClockId) {
      if (current.endedAt != null) {
        // The same reply goes on after a pause (an answered approval or question, or a subagent
        // result wake): its time runs to where it really ends.
        current.endedAt = null;
      } else if (liveClockId === STARTING_TURN_ID && startingStartedAt != null && startingStartedAt < current.startedAt) {
        current.startedAt = startingStartedAt;
      }
    } else if (liveClockId === STARTING_TURN_ID) {
      workClockRef.current = {
        turnId: STARTING_TURN_ID,
        startedAt: startingStartedAt ?? Date.now(),
        endedAt: null,
      };
    } else {
      const user = normalizedMessages.find((message) => message.id === liveClockId);
      workClockRef.current = {
        turnId: liveClockId,
        startedAt: sentAtOf(user, openMemory) ?? Date.now(),
        endedAt: null,
      };
    }
  }, [liveClockId, startingStartedAt, normalizedMessages, turns, openMemory]);

  useSentPop({ rowsRef, afterTurnsRef, messages: normalizedMessages, follower });
  const lastUserMessageIdRef = useRef(lastUserMessageId);
  // The last turn ended with messages still queued: the next prompt to arrive is the queue's next turn.
  const queuedTurnNextRef = useRef(false);
  useLayoutEffect(() => {
    if (
      lastUserMessageId &&
      lastUserMessageId !== lastUserMessageIdRef.current
    ) {
      queuedTurnNextRef.current = false;
      // A prompt the person just sent here takes them to the end. A turn the queue started (a queued
      // message's turn) leaves a reader of earlier messages where they are; at the end, the end is followed.
      const sentHere =
        lastUserMessageId.startsWith("optimistic:") ||
        turnKeyAliasRef.current.has(lastUserMessageId);
      // The transcript of a thread reopened up in its history arrived (it was still loading): not a new turn.
      const arrived = lastUserMessageIdRef.current === null && !lastUserMessageId.startsWith("optimistic:");
      if ((sentHere || followModeRef.current === "following-end") && !(arrived && restoreRef.current)) {
        dispatchFollow({ type: "new-turn" });
        // The prompt shows at the end and the reply grows from there, the view on the end.
        followerRef.current?.turnStarted();
        // Gliding there already: a landing would cut it short.
        if (!followerRef.current?.gliding()) void virtualizationRef.current?.settleToEnd();
      }
      lastUserMessageIdRef.current = lastUserMessageId;
    }
  }, [lastUserMessageId, dispatchFollow]);

  // The queue's next turn: its prompt arrives a moment before its run's status does. It is starting
  // already, so it waits for its reply from this render on, as a prompt sent here does: its header
  // renders with the row (no hop of the queue a frame later).
  const queuedTurnArrived =
    queuedTurnNextRef.current &&
    lastUserMessageId !== lastUserMessageIdRef.current &&
    !trailingHasAssistant;
  if (!trailingUser || trailingHasAssistant) {
    replyHoldRef.current = null;
  } else if (
    trailingOptimistic ||
    queuedTurnArrived ||
    lastTurnStreaming ||
    replyHoldRef.current
  ) {
    const sawStreaming = Boolean(
      replyHoldRef.current?.sawStreaming || lastTurnStreaming,
    );
    const settledWithoutReply =
      (status === "error" || (status === "ready" && sawStreaming)) &&
      !trailingOptimistic &&
      !lastTurnStreaming;
    replyHoldRef.current = settledWithoutReply ? null : { sawStreaming };
  }
  const showAwaitingReply = Boolean(
    trailingUser && !trailingHasAssistant && replyHoldRef.current,
  );
  follower.setLive(replyActive);
  const turnLive = replyActive || showAwaitingReply;
  // The last turn whose reply was seen running. A queued turn waiting for its run is not ended
  // until its reply has run and ended.
  const liveTurnRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (turnLive) {
      liveTurnRef.current = lastUserMessageId;
      return;
    }
    // With messages still queued the next turn starts from them: the end is held for it.
    const nextQueued = (afterTurnsRef.current?.childElementCount ?? 0) > 0;
    queuedTurnNextRef.current = nextQueued;
    if (liveTurnRef.current === lastUserMessageId || trailingHasAssistant) followerRef.current?.turnEnded(nextQueued);
  }, [turnLive, lastUserMessageId, trailingHasAssistant]);
  if (trailingOptimistic && trailingUser) {
    liveOptimisticKeyRef.current = trailingUser.id;
    turnKeyAliasRef.current.set(trailingUser.id, trailingUser.id);
    const sentAt = readCreatedAt(trailingUser);
    if (sentAt != null && !openMemory.sentAt.has(trailingUser.id)) openMemory.sentAt.set(trailingUser.id, sentAt);
  } else if (
    trailingUser &&
    showAwaitingReply &&
    liveOptimisticKeyRef.current &&
    !turnKeyAliasRef.current.has(trailingUser.id)
  ) {
    turnKeyAliasRef.current.set(
      trailingUser.id,
      liveOptimisticKeyRef.current,
    );
    liveOptimisticKeyRef.current = null;
  }
  // A first turn without its prompt (a long thread shows its newest messages first) keeps one key while earlier
  // pages fill it in from above and bring its prompt: a new key would mount it again and lose the reader's place.
  holdLeadTurnKey(turns, openMemory.lead);
  // Not memoized: the alias maps are mutated by the blocks above.
  const turnKeys = turns.map((turn, index) => keyOfTurn(turn, index));
  // Long threads mount only the turns near the viewport; short ones (and any
  // render without a window) keep every row.
  const windowed =
    typeof window !== "undefined" && turns.length > RENDER_ALL_THRESHOLD;
  windowedRef.current = windowed;
  // The reply just ended and its work is about to fold: a reader up in the thread keeps their place
  // (virtual/fold-hold.ts). Measured now, while the rows on screen are still the running turn's. A windowed thread's
  // own holder stands down while the hold runs; a thread that follows the end has the follower.
  const replyActiveSeenRef = useRef(lastTurnLive);
  const foldHoldRef = useRef<FoldHold | null>(null);
  if (replyActiveSeenRef.current !== lastTurnLive) {
    replyActiveSeenRef.current = lastTurnLive;
    foldHoldRef.current =
      !lastTurnLive && followModeRef.current !== "following-end"
        ? captureFoldHold(chatContainerRef.current, rowsRef.current)
        : null;
  }
  const stopFoldHoldRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const hold = foldHoldRef.current;
    if (!hold) return;
    foldHoldRef.current = null;
    stopFoldHoldRef.current?.();
    stopFoldHoldRef.current = runFoldHold(hold, {
      following: () => followModeRef.current === "following-end",
      onWrite: markProgrammaticScroll,
    });
  });
  useEffect(() => () => stopFoldHoldRef.current?.(), []);
  // Older messages exist above the pages loaded here (`earlierByThread`).
  const hasEarlier = useAppStore((s) => Boolean(threadId && s.earlierByThread[threadId]));
  // Reviews a person started, each at the end of the turn its fork ends after (by time when that turn is not loaded;
  // left out while it may be on an earlier page). A turn keeps the same list while its reviews are the same, so a
  // streamed delta does not draw an older turn again.
  const forkedReviews = useForkedReviews();
  const previousReviewsRef = useRef<Map<number, SubagentSummary[]>>(new Map());
  const reviewsByTurn = useMemo(() => {
    const next = placeDirectReviews(turns, forkedReviews, { earlierUnloaded: hasEarlier });
    for (const [index, list] of next) {
      const before = previousReviewsRef.current.get(index);
      if (before && before.length === list.length && before.every((review, at) => review === list[at])) next.set(index, before);
    }
    previousReviewsRef.current = next;
    return next;
  }, [turns, forkedReviews, hasEarlier]);
  // The person's messages sent in a row, with no reply between them, read as one group: every one of them but the last
  // is joined to the next. One open for editing keeps its room.
  const opensNext = openingPrompt && !lastTurnLive ? openingPrompt : undefined;
  const joinedTurns = useMemo(
    () => turns.map((turn, index) =>
      isUnansweredPrompt(turn) && !reviewsByTurn.has(index) && turn.userMsg!.id !== editingPromptId &&
      isPersonPrompt(index === turns.length - 1 ? opensNext : turns[index + 1]!.userMsg)),
    [turns, reviewsByTurn, editingPromptId, opensNext],
  );
  const virtualization = useTurnWindow({
    containerRef: chatContainerRef,
    rowsRef,
    keys: turnKeys,
    estimate: (_key, index) => estimateTurnHeight(turns[index]!, joinedTurns[index]),
    joined: (index) => joinedTurns[index] === true,
    enabled: windowed,
    modeRef: followModeRef,
    openAt: restoreRef.current,
    onProgrammaticScroll: markProgrammaticScroll,
    followEnd: () => followerRef.current?.follow(),
  });
  virtualizationRef.current = virtualization;
  // Find reads the message data, so it covers the turns that are not mounted.
  const findTurns = useMemo(
    () =>
      turns.map((turn, index) => ({
        key: keyOfTurn(turn, index),
        userMsg: turn.userMsg,
        // A Steer block's messages are found as themselves, in the order they were sent.
        assistantMsgs: turn.assistantMsgs.flatMap((message) => readSteerGroup(message) ?? [message]),
      })),
    [turns],
  );
  const find = useThreadFind({
    enabled: enableFind && typeof window !== "undefined",
    turns: findTurns,
    isStreaming,
    containerRef: chatContainerRef,
    rowsRef,
    virtualization,
    onNavigate: () => dispatchFollow({ type: "navigate" }),
    onProgrammaticScroll: markProgrammaticScroll,
  });
  // Find searches the reply's whole text, so while its bar is open nothing is held back.
  useEffect(() => (find.open ? holdReplyPacing() : undefined), [find.open]);
  const rowItems: RowItem[] = windowed
    ? windowRowItems(turns.length, virtualization.window)
    : turns.map((_, index) => ({ kind: "row", index }));
  const markerLayout = useMemo(
    () =>
      windowed
        ? {
            offsetOf: (id: string) =>
              virtualizationRef.current?.offsetOf(
                turnKeyNames.get(id) ?? id,
              ),
            scrollTo: (id: string) =>
              virtualizationRef.current?.scrollToKey(
                turnKeyNames.get(id) ?? id,
                { align: "start", offset: 16 },
              ),
            subscribe: (listener: () => void) =>
              virtualizationRef.current?.subscribe(listener) ?? (() => {}),
          }
        : undefined,
    [windowed],
  );

  // `scrollToMessage` from elsewhere (search, the composer's approval cue): the transcript that has
  // the message takes the request, lands its turn, centres it and highlights it for a moment.
  const messageRequest = useChatNavigationStore((state) => state.message);
  useEffect(() => {
    if (!messageRequest) return;
    const { settleMessage } = useChatNavigationStore.getState();
    if (isStale(messageRequest)) {
      settleMessage(messageRequest.seq);
      return;
    }
    const { messageId } = messageRequest;
    const index = turns.findIndex(
      (turn) =>
        turn.userMsg?.id === messageId ||
        turn.assistantMsgs.some(
          (message) => message.id === messageId || Boolean(readSteerGroup(message)?.some((steered) => steered.id === messageId)),
        ),
    );
    const container = chatContainerRef.current;
    const rows = rowsRef.current;
    const virtualization = virtualizationRef.current;
    if (index < 0 || !container || !rows || !virtualization) return;
    settleMessage(messageRequest.seq);
    dispatchFollow({ type: "navigate" });
    const navigation = virtualization.beginNavigation();
    void revealMessage(
      { turnKey: keyOfTurn(turns[index]!, index), messageId },
      navigation,
      {
        container,
        rows,
        scrollToKey: windowed ? (key, target) => virtualization.scrollToKey(key, target, navigation) : undefined,
        onProgrammaticScroll: markProgrammaticScroll,
      },
    ).then((element) => {
      if (element) flashLocated(element);
    });
  }, [messageRequest, turns, windowed, dispatchFollow, markProgrammaticScroll]);

  // `showQuote` from a reply's quote (a sent message's quote pill, the composer's reply): this thread's transcript
  // finds the message quoted (`quote-jump.ts`), loading a long thread's earlier pages while it is not among the loaded
  // ones, lands its turn, brings the quoted words (else the message) into view and makes them (else the message) blink twice.
  const quoteRequest = useChatNavigationStore((state) => state.quote);
  const loadEarlier = turnActionsForEdit?.loadEarlier;
  // The quote request pages of earlier messages are loading for; a page that came in looks again (`quotePass`).
  const quotePageRef = useRef<{ seq: number; pages: number; loading: boolean; done: boolean } | null>(null);
  const [quotePass, setQuotePass] = useState(0);
  useEffect(() => {
    if (!quoteRequest) return;
    const { settleQuote } = useChatNavigationStore.getState();
    if (isStale(quoteRequest)) {
      settleQuote(quoteRequest.seq);
      return;
    }
    if (!threadId || quoteRequest.threadId !== threadId) return;
    const container = chatContainerRef.current;
    const rows = rowsRef.current;
    const virtualization = virtualizationRef.current;
    if (!container || !rows || !virtualization) return;
    const { seq, text } = quoteRequest;
    if (quotePageRef.current?.seq !== seq) quotePageRef.current = { seq, pages: 0, loading: false, done: false };
    const paging = quotePageRef.current;
    if (paging.loading) return;
    const found = findQuotedMessage(findTurns, quoteRequest);
    // Not here whole: an earlier page of a long thread may hold it, and a message there with the whole quote comes
    // before one here that only ends with its opening lines.
    if (!found || found.partial) {
      if (loadEarlier && !paging.done && paging.pages < QUOTE_MAX_PAGES) {
        paging.loading = true;
        paging.pages += 1;
        void loadEarlier()
          .catch(() => false)
          .then((more) => {
            paging.loading = false;
            if (!more) paging.done = true;
            setQuotePass((pass) => pass + 1);
          });
        return;
      }
      // Gone (deleted, compacted away) or never here: nothing is shown.
      if (!found) {
        settleQuote(seq);
        return;
      }
    }
    settleQuote(seq);
    dispatchFollow({ type: "navigate" });
    const navigation = virtualization.beginNavigation();
    const { messageId, whole } = found;
    const turnKey = findTurns[found.turnIndex]!.key;
    const turnRow = () =>
      Array.from(rows.children).find(
        (child): child is HTMLElement => child instanceof HTMLElement && child.dataset.turnKey === turnKey,
      ) ?? null;
    const light = () => {
      const row = turnRow();
      const ranges = row && !whole ? quoteRanges(row, messageId, text) : [];
      // The part of the message the words are in (a reply can have several), else the message.
      const first = ranges[0]?.startContainer;
      const part = (first instanceof Element ? first : first?.parentElement)?.closest<HTMLElement>("[data-find-text]");
      const element = part ?? messageElement(rows, messageId) ?? (whole ? row : null);
      if (element) showQuoted(element, ranges);
    };
    const scrollToKey = windowed
      ? (key: string, target: { align: "start" }) => virtualization.scrollToKey(key, target, navigation)
      : undefined;
    const revealQuote = async () => {
      if (!turnRow() && scrollToKey) await scrollToKey(turnKey, { align: "start" });
      if (!navigation.isCurrent()) return;
      const marker = Array.from(turnRow()?.querySelectorAll<HTMLElement>("[data-folded-quote-id]") ?? [])
        .find((element) => element.dataset.foldedQuoteId === messageId);
      if (marker) {
        const key = foldKey(turnKey, Number(marker.dataset.foldedQuotePart));
        openMemory.folds.set(key, "replies");
        flushSync(() => setOpenWork((current) => new Map(current).set(key, "replies")));
      }
      if (whole) {
        void revealMessage({ turnKey, messageId }, navigation, {
          container,
          rows,
          scrollToKey,
          onProgrammaticScroll: markProgrammaticScroll,
        }).then((element) => {
          if (element) light();
        });
        return;
      }
      // The quoted words are brought into view by their own place, as a find match is: a tall message does not show its
      // top instead, and a folded prompt opens on them. Words not found in the page fall back to the message.
      const words = (): Range | null => {
        const row = turnRow();
        if (!row) return null;
        const span = quoteSpan(quoteRanges(row, messageId, text));
        if (span) return span;
        const element = messageElement(row, messageId);
        if (!element) return null;
        const range = document.createRange();
        range.selectNodeContents(element);
        return range;
      };
      void revealMatch({ turnKey, messageId, partIndex: 0, ordinal: 0 }, navigation, {
        container,
        painter: { row: turnRow, locate: words, locateFirstInPart: () => null, setActive: () => {} },
        scrollToKey: scrollToKey ?? (async () => true),
        onProgrammaticScroll: markProgrammaticScroll,
      }).then((result) => {
        if (result === "revealed") light();
      });
    };
    // If the destination is folded, mount its text before looking for a range.
    void Promise.resolve().then(revealQuote);
  }, [quoteRequest, quotePass, threadId, findTurns, loadEarlier, windowed, dispatchFollow, markProgrammaticScroll, openMemory]);

  // `revealSubagent` from Nest: a runtime's own subagent has no thread, so its card is what opens. The request
  // waits in the store while its turn lands, so the folded group and the card open themselves as they mount.
  const subagentRequest = useChatNavigationStore((state) => state.subagent);
  const takenSubagentRef = useRef<number | null>(null);
  useEffect(() => {
    if (!subagentRequest || takenSubagentRef.current === subagentRequest.seq) return;
    const { settleSubagent } = useChatNavigationStore.getState();
    if (isStale(subagentRequest)) {
      settleSubagent(subagentRequest.seq);
      return;
    }
    const { toolCallId, seq } = subagentRequest;
    let messageId: string | null = null;
    const index = turns.findIndex((turn) =>
      turn.assistantMsgs.some((message) => {
        const found = (message.parts as Array<{ toolCallId?: unknown }> | undefined)?.some((part) => part?.toolCallId === toolCallId);
        if (found) messageId = message.id;
        return Boolean(found);
      }),
    );
    const container = chatContainerRef.current;
    const rows = rowsRef.current;
    const virtualization = virtualizationRef.current;
    if (index < 0 || !messageId || !container || !rows || !virtualization) return;
    const turnKey = keyOfTurn(turns[index]!, index);
    const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(toolCallId) : toolCallId.replace(/["\\]/g, "\\$&");
    // A finished turn folds settled subagent cards behind "Worked for": open that part's fold first so the card mounts.
    if (!rows.querySelector(`[data-native-subagent="${escaped}"]`)) {
      const { userMsg, assistantMsgs: messages } = turns[index]!;
      const part = turnSections(messages, messageTurnId(userMsg))[messages.findIndex((message) => message.id === messageId)] ?? 0;
      const key = foldKey(turnKey, part);
      if (openWorkRef.current.get(key) !== "all") {
        openMemory.folds.set(key, "all");
        setOpenWork((current) => {
          const next = new Map(current);
          next.set(key, "all");
          return next;
        });
        return;
      }
    }
    takenSubagentRef.current = seq;
    dispatchFollow({ type: "navigate" });
    const navigation = virtualization.beginNavigation();
    void revealMessage(
      {
        turnKey,
        messageId,
        element: (root) => root.querySelector<HTMLElement>(`[data-native-subagent="${escaped}"]`),
      },
      navigation,
      {
        container,
        rows,
        scrollToKey: windowed ? (key, target) => virtualization.scrollToKey(key, target, navigation) : undefined,
        onProgrammaticScroll: markProgrammaticScroll,
      },
    ).then((element) => {
      settleSubagent(seq);
      if (!element) return;
      flashLocated(element);
      element.querySelector<HTMLButtonElement>("button.subagent-card")?.focus({ preventScroll: true });
    });
  }, [subagentRequest, turns, windowed, dispatchFollow, markProgrammaticScroll, openMemory, openWork]);

  const showPlanning = useMemo(() => {
    if (!lastTurnStreaming) return false;
    const lastMessage = normalizedMessages[normalizedMessages.length - 1];
    if (!lastMessage) return false;
    const lastTurn = turns[turns.length - 1];
    const hasAssistant = Boolean(lastTurn && lastTurn.assistantMsgs.length > 0);
    if (lastMessage.role === "user" && !hasAssistant) return true;
    return lastTurnStreaming && !getLastAssistantHasContent(normalizedMessages);
  }, [lastTurnStreaming, normalizedMessages, turns]);
  // A small, fixed gap under the reply in progress (REPLY_GAP_CLASS), so the
  // newest text sits about three lines above the composer, never a share of the
  // viewport. The last turn's toolbar takes its place when the reply ends; a
  // last turn without one (only tool calls, or stopped before any text), or
  // one ending with direct review cards below its toolbar, keeps the gap. The
  // pill floating above the composer has its own room below it (`usePillRoom`).
  const lastTurnHasToolbar = useMemo(() => {
    const last = turns[turns.length - 1];
    return Boolean(last && last.assistantMsgs.length > 0 && finishedTurnHasToolbar(last.assistantMsgs, showCopyToolbar));
  }, [turns, showCopyToolbar]);

  // Instant, and corrected against the real DOM until it holds: a smooth
  // scroll outlives the programmatic window and fights the settle loop.
  const handleJumpToLatest = useCallback(() => {
    dispatchFollow({ type: "jump-to-latest" });
    void virtualizationRef.current?.settleToEnd();
  }, [dispatchFollow]);

  const showJumpButton = !isPinned && normalizedMessages.length > 0;

  // Catching up with the thread's computer (`useThreadCatchUp`): "Syncing…" on the live line when slow, and what the
  // live thread brought arrives in one render. New turns fade in; a reader scrolled up keeps their place and the jump
  // control says what arrived ("New reply", "3 new messages"), taking them to the first new message.
  const catchUp = useThreadCatchUp(threadId);
  const syncLine = useMemo<ThreadSyncLine | undefined>(
    () => (catchUp.phase === "shown" || catchUp.phase === "leaving" ? { phase: catchUp.phase, name: catchUp.name, named: catchUp.named } : undefined),
    [catchUp.phase, catchUp.name, catchUp.named],
  );
  const catching = catchUp.phase === "waiting" || catchUp.phase === "shown";
  const syncSeenRef = useRef<Set<string> | null>(null);
  // How far the reader was from the end while catching up, before what arrived moved it.
  const syncDistanceRef = useRef(0);
  const [arrived, setArrived] = useState<{ messageId: string; turnKey: string; count: number; reply: boolean } | null>(null);
  useEffect(() => {
    const container = chatContainerRef.current;
    if (!catching || !container) return;
    const measure = () => {
      syncDistanceRef.current = container.scrollHeight - container.scrollTop - container.clientHeight;
    };
    measure();
    container.addEventListener("scroll", measure, { passive: true });
    return () => container.removeEventListener("scroll", measure);
  }, [catching]);
  useLayoutEffect(() => {
    if (catching) {
      if (!syncSeenRef.current) syncSeenRef.current = new Set(normalizedMessages.map((message) => message.id));
      return;
    }
    const seen = syncSeenRef.current;
    if (!seen) return;
    syncSeenRef.current = null;
    const fresh = normalizedMessages.filter((message) => !seen.has(message.id));
    if (!fresh.length) return;
    const freshIds = new Set(fresh.map((message) => message.id));
    const rows = rowsRef.current;
    if (rows) markArrived(rows, turns.map((turn, index) => ({ key: keyOfTurn(turn, index), turn })), freshIds);
    // At the end the view moves to what arrived by itself, however far that end was when last measured.
    if (followModeRef.current === "following-end" || syncDistanceRef.current <= ARRIVED_SCROLLED_UP_PX) return;
    const first = fresh[0]!;
    const index = turns.findIndex((turn) => turn.userMsg?.id === first.id || turn.assistantMsgs.some((message) => message.id === first.id));
    if (index < 0) return;
    setArrived({ messageId: first.id, turnKey: keyOfTurn(turns[index]!, index), count: fresh.length, reply: fresh.length === 1 && first.role === "assistant" });
  }, [catching, normalizedMessages, turns]);
  // At the end again, the reader has seen what arrived.
  useEffect(() => {
    if (isPinned) setArrived(null);
  }, [isPinned]);
  const jumpToArrived = useCallback(() => {
    const target = arrived;
    setArrived(null);
    const container = chatContainerRef.current;
    const rows = rowsRef.current;
    const virtualization = virtualizationRef.current;
    if (!target || !container || !rows || !virtualization) return;
    dispatchFollow({ type: "navigate" });
    const navigation = virtualization.beginNavigation();
    void revealMessage({ turnKey: target.turnKey, messageId: target.messageId }, navigation, {
      container,
      rows,
      scrollToKey: windowed ? (key, at) => virtualization.scrollToKey(key, at, navigation) : undefined,
      onProgrammaticScroll: markProgrammaticScroll,
    });
  }, [arrived, windowed, dispatchFollow, markProgrammaticScroll]);
  const jumpShown = showJumpButton || arrived !== null;
  // When the reply in progress started, as the work clock saw it (the clock is set in an effect). An open clock whose
  // prompt id left the transcript (`__starting__`, or a swapped optimistic copy) carries into the new id on render,
  // before the effect moves it, so the time never jumps back — while a previous saved turn's clock never carries over.
  const workClock = workClockRef.current;
  const liveStartedAt =
    lastTurnLive &&
    lastUserMessageId != null &&
    workClock &&
    (workClock.turnId === lastUserMessageId ||
      (workClock.endedAt == null && !normalizedMessages.some((message) => message.id === workClock.turnId)))
      ? workClock.startedAt
      : lastTurnLive && lastUserMessageId == null ? promptNotLoadedSince : null;
  // Tick position and active-turn state live in PromptMarkersOverlay so
  // scrolling never re-renders the conversation to update the rail.

  // An image opened anywhere in the thread steps through all of the thread's images (subagent results joined
  // to a reply show none of their own).
  const threadImages = () =>
    collectThreadImages(
      normalizedMessages.filter((message) => !isResultNotice(message)),
      (src, messageId) => threadImageUrl(src, messageId, threadId),
      isQualifiedId(threadId) ? undefined : handedPictureUrl,
    );

  // A thread opened at its newest page while older messages exist above it (`earlierByThread`) anchors a short
  // initial page to the bottom of the scrollport, so auto-fetched earlier pages fill in above without pushing the
  // visible turns down. Latched per thread mount so clearing `earlier` never snaps a short transcript back up.
  const tailAnchorRef = useRef<{ threadId: string | null | undefined; anchored: boolean }>({ threadId, anchored: false });
  if (tailAnchorRef.current.threadId !== threadId) {
    tailAnchorRef.current = { threadId, anchored: false };
  }
  if (hasEarlier) tailAnchorRef.current.anchored = true;

  const lastTurnHasDirectReviews = (reviewsByTurn.get(turns.length - 1)?.length ?? 0) > 0;
  const showReplyGap =
    replyActive || showAwaitingReply || showPlanning || (turns.length > 0 && (!lastTurnHasToolbar || lastTurnHasDirectReviews));
  const tailAnchored = tailAnchorRef.current.anchored && initialScrollBehavior !== "top";

  // The reading position the thread opens at (`openAt`), shown once its turn is in the transcript. After the turn
  // window's own layout effect, so a windowed thread lands its turn with the rows and spacers in place. A thread still
  // loading waits; one whose turn is on an earlier page loads pages until it is there. A turn that is gone opens the
  // thread at its end, following it, as a first open does.
  const restorePagingRef = useRef({ pages: 0, loading: false, landings: 0 });
  const [, setRestorePass] = useState(0);
  useLayoutEffect(() => {
    const target = restoreRef.current;
    const container = chatContainerRef.current;
    if (!target || !container || turns.length === 0) return;
    if (!turnKeys.includes(target.key)) {
      const paging = restorePagingRef.current;
      if (!paging.loading && hasEarlier && loadEarlier && paging.pages < RESTORE_MAX_PAGES) {
        paging.loading = true;
        paging.pages += 1;
        void loadEarlier()
          .catch(() => false)
          .then((more) => {
            paging.loading = false;
            if (!more) paging.pages = RESTORE_MAX_PAGES;
            setRestorePass((pass) => pass + 1);
          });
      }
      if (paging.loading) {
        // Waiting at the end, as the thread would show without a reading position.
        markProgrammaticScroll();
        container.scrollTop = container.scrollHeight;
        return;
      }
      restoreRef.current = null;
      dispatchFollow({ type: "jump-to-latest" });
      markProgrammaticScroll();
      container.scrollTop = container.scrollHeight;
      void virtualizationRef.current?.settleToEnd();
      return;
    }
    const row = [...(rowsRef.current?.children ?? [])].find(
      (child): child is HTMLElement => child instanceof HTMLElement && child.dataset.turnKey === target.key,
    );
    const landing = restorePagingRef.current;
    if (!row && windowed && landing.landings < RESTORE_MAX_LANDINGS) {
      // Not mounted yet: move the window to it. Its rows commit before the next paint (the window's state is set in a
      // layout effect), and the next pass puts the turn exactly where it was.
      landing.landings += 1;
      virtualizationRef.current?.cancelNavigation();
      void virtualizationRef.current
        ?.scrollToKey(target.key, { align: "start", offset: target.offset })
        .then(() => setRestorePass((pass) => pass + 1));
      return;
    }
    restoreRef.current = null;
    if (row) {
      // The turn is on the page: placed by where it is, not by the window's estimates.
      virtualizationRef.current?.cancelNavigation();
      markProgrammaticScroll();
      container.scrollTop += row.getBoundingClientRect().top - container.getBoundingClientRect().top - target.offset;
    }
    // Read away from the end, the composer is folded as it was left: from the first frame, unmoving.
    const compact = nextComposerCompact(composerCompactRef.current, {
      mode: followModeRef.current,
      distanceFromEnd: container.scrollHeight - container.scrollTop - container.clientHeight,
    });
    if (compact !== composerCompactRef.current) {
      composerCompactRef.current = compact;
      onComposerCompactChangeRef.current?.(compact, false);
    }
  });

  return (
    <ToolOpenContext.Provider value={toolOpenStore}>
    <TranscriptThread.Provider value={threadId ?? null}>
    <ImageGalleryProvider images={threadImages}>
    <div
      className="an-message-list-wrap relative flex-1 min-h-0 flex flex-col"
      data-quote-source
      onMouseMove={handleGutterHover}
    >
    <div
      ref={containerRefCallback}
      onScroll={handleScroll}
      onWheel={cancelPromptScroll}
      onTouchMove={cancelPromptScroll}
      onPointerDown={cancelPromptScroll}
      data-windowed={windowed || undefined}
      data-tail-anchored={tailAnchored || undefined}
      data-mousse="transcript"
      className={cn(
        "an-message-list flex-1 min-h-0 overflow-y-auto overscroll-contain",
        className,
      )}
    >
      <div ref={contentWrapperRef} className="mx-auto px-6 py-6 max-w-an">
        <FoldLayoutProvider value={afterTurnsLayout}>
        {beforeTurns != null && rowItems.length > 0 && <div data-before-turns>{beforeTurns}</div>}
        <div ref={rowsRef} className="flex flex-col gap-6">
          {rowItems.map((item) => {
            // Spacers stand in for the turns outside the window. They are not
            // rendered at all when empty: in a `gap-6` column even a
            // zero-height element would add two gaps.
            if (item.kind !== "row") {
              return (
                <div
                  key={item.kind}
                  ref={
                    item.kind === "top-spacer"
                      ? virtualization.topSpacerRef
                      : virtualization.bottomSpacerRef
                  }
                  aria-hidden="true"
                  data-spacer
                />
              );
            }
            const turnIndex = item.index;
            const turn = turns[turnIndex]!;
            const isLastTurn = turnIndex === turns.length - 1;
            const turnKey = turnKeys[turnIndex]!;

            const userCopyKey = turn.userMsg ? `user-${turn.userMsg.id}` : null;
            const copyKey = `assistant-${turnKey}-all`;
            return (
              <TurnRow
                key={turnKey}
                threadId={threadId}
                turn={turn}
                turnKey={turnKey}
                rowRef={windowed ? virtualization.rowRef(turnKey) : undefined}
                isLastTurn={isLastTurn}
                joined={joinedTurns[turnIndex]}
                replyActive={isLastTurn && lastTurnLive}
                syncing={isLastTurn ? syncLine : undefined}
                isStreaming={isLastTurn && lastTurnStreaming}
                showPlanning={isLastTurn && showPlanning}
                showAwaitingReply={isLastTurn && showAwaitingReply}
                lastTurnNotice={isLastTurn ? lastTurnNotice : undefined}
                liveStartedAt={isLastTurn ? liveStartedAt : null}
                sentAt={sentAtOf(turn.userMsg, openMemory)}
                settledMs={turn.userMsg ? settledWork[turn.userMsg.id] : undefined}
                copyActive={activeCopyId !== null && (activeCopyId === userCopyKey || activeCopyId === copyKey || isSteerCopyKeyOf(turn, activeCopyId)) ? activeCopyId : null}
                editingPromptId={turn.userMsg && editingPromptId === turn.userMsg.id ? editingPromptId : null}
                setEditingPromptId={setEditingPromptId}
                markCopied={markCopied}
                isMounted={isMounted}
                showCopyToolbar={showCopyToolbar}
                enableImagePreview={enableImagePreview}
                userMessageClassName={classNames?.userMessage}
                CustomUserMessage={CustomUserMessage}
                CustomToolRenderer={CustomToolRenderer}
                toolRenderers={toolRenderers}
                suppressQuestionTool={suppressQuestionTool}
                cardedSubagents={cardedSubagents}
                cardedThreads={cardedThreads}
                subagentCards={subagentCards}
                subagentCardIds={subagentCardIds}
                spawningCardIds={spawningCardIds}
                directReviews={reviewsByTurn.get(turnIndex) ?? NO_DIRECT_REVIEWS}
                openFolds={openFoldsOf(openWork, turnKey)}
                onToggleWork={toggleWork}
              />
            );
          })}
          {(startingShown || openingPrompt) && (
            <StartingTurnRow
              startedAt={startingStartedAt}
              prompt={openingPrompt}
              working={startingShown}
              CustomUserMessage={CustomUserMessage}
              userMessageClassName={classNames?.userMessage}
              enableImagePreview={enableImagePreview}
            />
          )}
          {!startingShown && turns.length === 0 && syncLine && (
            <div className="turn-answer flex flex-col gap-3">
              <TurnProgressRow messages={EMPTY_UI_MESSAGES} standalone quiet syncing={syncLine} />
            </div>
          )}
        </div>
        {afterTurns != null && (
          // Clear of the last turn's toolbar, which reaches into the space below the rows.
          <div ref={afterTurnsRef} data-after-turns className="[&:not(:empty)]:mt-5">
            <AfterTurnsLayoutProvider value={afterTurnsLayout}>{afterTurns}</AfterTurnsLayoutProvider>
          </div>
        )}
        {showReplyGap && (
          <div aria-hidden="true" data-reply-gap className={cn(REPLY_GAP_CLASS, "w-full")} />
        )}
        </FoldLayoutProvider>
      </div>
      {/* The space that holds the end while something near it is replaced; sized by the follower, 0 otherwise. */}
      <div ref={follower.reserveRef} aria-hidden="true" data-end-reserve />
    </div>
    <PromptMarkersOverlay
      turns={turns}
      containerRef={chatContainerRef}
      contentRef={contentWrapperRef}
      visible={scrollbarActive}
      onActive={flashScrollbarActive}
      onUserNavigate={handleMarkerNavigateStart}
      markProgrammatic={markProgrammaticScroll}
      scrollAnimRef={promptScrollAnimRef}
      layout={markerLayout}
      onFind={find.openFind}
    />
    {find.barProps && placeFindBar(<FindInThreadBar {...find.barProps} />, findBarHost(chatContainerRef.current))}
    {/* Mounted while the thread has messages, so it fades both ways; hidden (and inert) while the view
        follows the end of the thread. */}
    {normalizedMessages.length > 0 && (
      <button
        type="button"
        onClick={arrived ? jumpToArrived : handleJumpToLatest}
        data-find-ignore
        data-hidden={jumpShown ? undefined : "true"}
        data-arrived={arrived ? "" : undefined}
        inert={!jumpShown}
        aria-hidden={!jumpShown || undefined}
        className="chat-jump absolute left-1/2 z-10 -translate-x-1/2"
      >
        {isStreaming && <span aria-hidden="true" className="chat-jump-live" />}
        <IconChevronDown className="chat-jump-icon" aria-hidden="true" />
        <span>{arrived ? arrivedLabel(arrived.count, arrived.reply) : "Go to latest"}</span>
      </button>
    )}
    </div>
    </ImageGalleryProvider>
    </TranscriptThread.Provider>
    </ToolOpenContext.Provider>
  );
});

/** A reader further than this from the end when the live thread arrives is told what arrived, and not moved. */
const ARRIVED_SCROLLED_UP_PX = 48;
/** The most new turns that arrive with a stagger; later ones arrive with the last of them. */
const ARRIVE_STAGGER_MAX = 4;

/** The jump control's words for what the live thread brought while the reader was scrolled up. */
export function arrivedLabel(count: number, reply: boolean): string {
  return reply ? "New reply" : count === 1 ? "1 new message" : `${count} new messages`;
}

/** Turns holding a message that just arrived fade in and rise, 25ms apart (`turn-arrived` in turn-progress.css). */
function markArrived(rows: HTMLElement, turns: Array<{ key: string; turn: Turn }>, fresh: ReadonlySet<string>): void {
  const keys = new Set(
    turns
      .filter(({ turn }) => (turn.userMsg && fresh.has(turn.userMsg.id)) || turn.assistantMsgs.some((message) => fresh.has(message.id)))
      .map(({ key }) => key),
  );
  let index = 0;
  for (const element of rows.querySelectorAll<HTMLElement>("[data-turn-key]")) {
    if (!keys.has(element.dataset.turnKey ?? "")) continue;
    element.style.setProperty("--arrive-index", String(Math.min(index++, ARRIVE_STAGGER_MAX - 1)));
    element.classList.add("turn-arrived");
    element.addEventListener("animationend", () => element.classList.remove("turn-arrived"), { once: true });
  }
}

/** The key of a finished turn's fold: the turn's key for its first part, then one per section (`turnSections`). */
function foldKey(turnKey: string, part: number): string {
  return part === 0 ? turnKey : `${turnKey}#${part}`;
}

/** The parts of a turn whose fold is open, as `TurnRow` takes them: a string, so an unchanged turn keeps its props. */
function openFoldsOf(open: ReadonlyMap<string, FoldMode>, turnKey: string): string {
  const parts: Array<[number, FoldMode]> = [];
  for (const [key, mode] of open) {
    if (key === turnKey) parts.push([0, mode]);
    else if (key.startsWith(`${turnKey}#`)) parts.push([Number(key.slice(turnKey.length + 1)), mode]);
  }
  return parts
    .sort((a, b) => a[0] - b[0])
    .map(([part, mode]) => `${part}:${mode}`)
    .join(",");
}

function parseOpenFolds(openFolds: string): Map<number, FoldMode> {
  const modes = new Map<number, FoldMode>();
  if (!openFolds) return modes;
  for (const entry of openFolds.split(",")) {
    const [partStr, mode] = entry.split(":");
    if (mode === "all" || mode === "replies") modes.set(Number(partStr), mode);
  }
  return modes;
}

/**
 * True for the first two frames after a turn shown running ends: its work is still drawn open, inside the folds it
 * is about to close, so the close plays as motion (the `Collapse` it is drawn in) instead of the rows vanishing.
 * A turn that was already finished when it was drawn (a thread opened, a remount) folds without motion, and so
 * does every turn when motion is off.
 */
function useFoldingIn(running: boolean): boolean {
  const [seen, setSeen] = useState({ running, folding: false });
  if (seen.running !== running) setSeen({ running, folding: !running && !motionOff() });
  const folding = seen.folding && !running;
  useEffect(() => {
    if (!folding) return;
    const done = () => setSeen((current) => (current.folding ? { ...current, folding: false } : current));
    if (typeof requestAnimationFrame !== "function") {
      const timer = setTimeout(done, 0);
      return () => clearTimeout(timer);
    }
    let second = 0;
    // Two frames: the open rows are painted once in their fold before it starts to close.
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(done);
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [folding]);
  return folding;
}

type TurnRowProps = {
  threadId?: string | null;
  turn: Turn;
  turnKey: string;
  rowRef?: (el: HTMLDivElement | null) => void;
  isLastTurn: boolean;
  /** A prompt with no reply, followed by the person's next one: it sits tight against it (`joinedTurns`). */
  joined?: boolean;
  /** The flags below describe the reply in progress; they are false on every turn but the last. */
  replyActive: boolean;
  /** "Syncing…" on the last turn's live line while the thread catches up (`ThreadSyncLine`); undefined otherwise. */
  syncing?: ThreadSyncLine;
  isStreaming: boolean;
  showPlanning: boolean;
  showAwaitingReply: boolean;
  lastTurnNotice?: React.ReactNode;
  /** When the reply in progress started, as the work clock saw it; null when it did not see it start. */
  liveStartedAt: number | null;
  /** When its prompt was sent (`sentAtOf`). */
  sentAt: number | null;
  /** How long the turn worked, measured in this view when it ended here. */
  settledMs?: number;
  /** The copy key of this turn that was just copied, or null. */
  copyActive: string | null;
  /** This turn's prompt when it is open for editing, or null. */
  editingPromptId: string | null;
  setEditingPromptId: (id: string | null) => void;
  markCopied: (id: string) => void;
  isMounted: boolean;
  showCopyToolbar: boolean;
  enableImagePreview: boolean;
  userMessageClassName?: string;
  CustomUserMessage: React.ComponentType<React.ComponentProps<typeof UserMessage>>;
  CustomToolRenderer: React.ComponentType<ToolRendererProps>;
  toolRenderers?: Record<string, React.ComponentType<CustomToolRendererProps>>;
  suppressQuestionTool: boolean;
  cardedSubagents: Set<string>;
  cardedThreads: Set<string>;
  subagentCards: ReadonlyMap<string, SubagentCardModel>;
  subagentCardIds: Set<string>;
  spawningCardIds: Set<string>;
  /** Reviews a person started whose fork ends in this turn: drawn after it. */
  directReviews: readonly SubagentSummary[];
  /** Which parts of this finished turn (see `turnFoldParts`) have their work or replies open ("0:replies,2:all"). */
  openFolds: string;
  /** Opens or closes the work or hidden replies of a finished turn's part, by turn key, part number, and mode. */
  onToggleWork: (turnKey: string, part: number, mode?: FoldMode) => void;
};

/** A subagent card that stays visible outside a finished turn's fold: still going, or failed without being continued. */
function cardStaysOut(card: SubagentCardModel | undefined): boolean {
  if (!card) return false;
  return isCardRunning(card) || (card.state === "failed" && !card.continued);
}

/** Stable identity of a subagent across tasks so continuations count once in a fold's summary. */
function subagentIdentity(card: SubagentCardModel): string {
  return card.childThreadId ?? card.removedThreadId ?? card.native?.taskId ?? card.delegationId ?? card.toolCallId;
}

/** A failed call the agent did not get past: it stays in view when the turn's work folds. */
function isUnrecoveredFailure(part: unknown): boolean {
  return isV5ToolPart(part) && getToolStatus(part).isError && !(part as { failureRecovered?: boolean }).failureRecovered;
}

const NO_FAILURES: ReadonlySet<string> = new Set();
const NO_DIRECT_REVIEWS: readonly SubagentSummary[] = [];

/**
 * What folding needs to know of one message of a finished turn: whether it is work (calls, thoughts), narration or
 * an answer (text), a person's steered message, or something that stays in view whatever the fold (an error, a
 * question or an approval, a notice, a compaction that runs or that a person started, Mousse's own markers, an applet).
 */
function foldRowOf(msg: UIMessage, toolsOnly: boolean, suppressQuestionTool: boolean): FoldRow {
  if (readSteerGroup(msg)) return { kind: "message", steer: true };
  if (toolsOnly) return { kind: "message", toolsOnly: true, keep: (msg.parts ?? []).some(isUnrecoveredFailure) };
  const metadata = (msg.metadata ?? {}) as Record<string, unknown>;
  // What this thread's monitors and background commands reported, and the provider's own background tasks that
  // finished, is the work's own bookkeeping: it folds with the work (the composer shows what still runs). So does a
  // compaction the agent made by itself.
  const notice = readSubagentNotice(msg);
  if ((notice && (isMonitorOnlyNotice(notice) || isNoteOnlyNotice(notice))) || (!notice && readBackgroundNotice(msg)) || isWorkCompaction(msg)) return { kind: "message" };
  if (
    notice || readSettleNoticeMeta(msg) || isThreadNotice(msg) || isCompactionRow(msg) || isProviderRetryRow(msg) ||
    metadata.contextHandoff != null || metadata.contextCleared || metadata.scheduledRun != null
  ) {
    return { kind: "message", keep: true };
  }
  let text = false;
  let work = false;
  let failed = false;
  for (const part of normalizeAssistantToolParts(msg.parts ?? []) as unknown[]) {
    if (isTextPart(part)) {
      if (part.text.trim()) text = true;
      continue;
    }
    if (isErrorPart(part) || isPermissionRequestPart(part) || isSecretRequestPart(part)) return { kind: "message", keep: true };
    if (isRecord(part) && part.type === "data-applet-pending") return { kind: "message", keep: true };
    if (isV5ToolPart(part)) {
      if (suppressQuestionTool && part.type === "tool-Question") continue;
      if (isStandaloneToolType(part.type)) return { kind: "message", keep: true };
      work = true;
      if (isUnrecoveredFailure(part)) failed = true;
    }
  }
  // A failure the agent did not get past stays in view, with whatever text is beside it.
  if (failed) return { kind: "message", text, keep: true };
  if (showsMore(msg)) return { kind: "message", text, shows: true };
  // Calls alone are work. Text written beside calls in one message was said to the person: the message is a reply,
  // and stays with its calls when it is its part's last one.
  if (work && !text) return { kind: "message", toolsOnly: true };
  return { kind: "message", text };
}

/**
 * One turn of the transcript. Memoised: a streamed delta changes only the last turn's messages, so
 * every other turn keeps its props and is not rendered again.
 */
const TurnRow = memo(function TurnRow({
  threadId,
  turn,
  turnKey,
  rowRef,
  isLastTurn,
  joined = false,
  replyActive,
  syncing,
  isStreaming,
  showPlanning,
  showAwaitingReply,
  lastTurnNotice,
  liveStartedAt,
  sentAt,
  settledMs,
  copyActive,
  editingPromptId,
  setEditingPromptId,
  markCopied,
  isMounted,
  showCopyToolbar,
  enableImagePreview,
  userMessageClassName,
  CustomUserMessage,
  CustomToolRenderer,
  toolRenderers,
  suppressQuestionTool,
  cardedSubagents,
  cardedThreads,
  subagentCards,
  subagentCardIds,
  spawningCardIds,
  directReviews,
  openFolds,
  onToggleWork,
}: TurnRowProps) {
  countRender("TurnRow");
  const turnActionsForEdit = useTurnActions();
  const foldingIn = useFoldingIn(replyActive && isLastTurn);
  // The latest reply text with words on screen. Paced, the text being written may have none yet (`PacedText`).
  const [wordsShown, setWordsShown] = useState<string>();
  const tailTextRef = useRef<string | undefined>(undefined);
  const opening = useRef(true);
  useEffect(() => {
    opening.current = false;
  }, []);
  const replyTurn = useMemo(() => ({ opening, onFirstWords: () => setWordsShown(tailTextRef.current) }), []);
  // A steered message's actions: a prompt's, less Edit and Undo (a steer has no checkpoint of its own). Kept while
  // its inputs are, so the memoised Steer block re-renders only when they change.
  const renderSteerActions = useCallback((steered: UIMessage) => {
    if (isSentCopy(steered)) return <SendingClock message={steered} />;
    const text = getTextFromParts(steered.parts ?? [], "");
    const key = `user-${steered.id}`;
    const createdAt = (steered as { createdAt?: Date | string }).createdAt;
    return (
      <MessageToolbar
        text={showCopyToolbar ? text : ""}
        timestamp={isMounted ? formatMessageTime(createdAt) : undefined}
        heightClass="h-[28px]"
        hoverClass="group-hover/user-message:opacity-100 group-hover/user-message:pointer-events-auto"
        isVisible={copyActive === key}
        alignClass="justify-end"
        onCopied={() => markCopied(key)}
        speechKey={key}
        // Like a prompt: an agent's or a bot's steer is not the person's to repeat.
        repeatText={agentOriginOfMessage(steered) !== undefined ? undefined : text}
        replyTarget={text.trim() ? { messageId: steered.id, text: sentMessageWords(text) } : undefined}
      />
    );
  }, [showCopyToolbar, isMounted, copyActive, markCopied]);
  return (
    <div
      ref={rowRef}
      data-turn-key={turnKey}
      className="relative space-y-2"
      style={joined ? JOINED_ROW_STYLE : undefined}
    >
      {turn.userMsg &&
        (() => {
          // Subagent results delivered to this thread (a wake turn or a steer).
          const notice = readSubagentNotice(turn.userMsg);
          if (notice) {
            return (
              <div data-notice-id={turn.userMsg.id}>
                <SubagentNotice items={notice} />
              </div>
            );
          }
          const background = readBackgroundNotice(turn.userMsg);
          if (background) {
            return (
              <div data-notice-id={turn.userMsg.id}>
                <BackgroundNotice items={background} />
              </div>
            );
          }
          // What Mousse told the agent about work it asked to hear about (`notify`).
          const settled = readSettleNoticeMeta(turn.userMsg);
          if (settled) {
            return (
              <div data-notice-id={turn.userMsg.id}>
                <SettleNotice items={settled} />
              </div>
            );
          }
          const text = getTextFromParts(
            turn.userMsg!.parts ?? [],
            "",
          );
          const hasParts = (turn.userMsg!.parts ?? []).length > 0;
          if (!text && !hasParts) return null;
          const userCreatedAt = (
            turn.userMsg as { createdAt?: Date | string }
          )?.createdAt;
          const userCopyKey = `user-${turn.userMsg.id}`;
          const userCopyVisible = copyActive === userCopyKey;
          const userTimestamp =
            isMounted ? formatMessageTime(userCreatedAt) : undefined;
          // Keep unavailable Undo visible with an explanation for this prompt.
          const showUserToolbar = true;
          // Edit and versions act on the prompt's turn; a fork's copies of its source name none.
          const promptTurnId = (turn.userMsg as { turnId?: string }).turnId;
          // An agent's or a bot's message is not the person's to edit or repeat: it offers Copy of its words.
          const fromAgent = agentOriginOfMessage(turn.userMsg) !== undefined;
          const editPrompt = fromAgent ? undefined : turnActionsForEdit?.editPrompt;
          return (
            <div
              className={cn("group/user-message relative", joined && "joined-message", fromAgent && "agent-message-item")}
              data-prompt-id={turn.userMsg.id}
            >
              {isSentCopy(turn.userMsg) && editingPromptId !== turn.userMsg.id && <SendingClock message={turn.userMsg} />}
              {editingPromptId === turn.userMsg.id && promptTurnId && editPrompt ? (
                <PromptEditor
                  initial={text}
                  onCancel={() => setEditingPromptId(null)}
                  onSend={async (edited) => {
                    await editPrompt(turn.userMsg!.id, promptTurnId, edited);
                    setEditingPromptId(null);
                  }}
                />
              ) : (
              <CustomUserMessage
                message={turn.userMsg}
                className={userMessageClassName}
                enableImagePreview={enableImagePreview}
              />
              )}
              {/* An edited prompt says so, with its versions, whether or not the pointer is over it. */}
              {promptTurnId && editingPromptId !== turn.userMsg.id && (
                <PromptVersionSwitcher turnId={promptTurnId} />
              )}
              {showUserToolbar && editingPromptId !== turn.userMsg.id && (
                <MessageToolbar
                  text={showCopyToolbar ? copiedLinkText(text) : ""}
                  timestamp={userTimestamp}
                  heightClass="h-[28px]"
                  hoverClass="group-hover/user-message:opacity-100 group-hover/user-message:pointer-events-auto"
                  isVisible={userCopyVisible}
                  alignClass="justify-end"
                  onCopied={() => markCopied(userCopyKey)}
                  undoMessageId={turn.userMsg.id}
                  promptTurnId={promptTurnId}
                  onEdit={promptTurnId && editPrompt ? () => setEditingPromptId(turn.userMsg!.id) : undefined}
                  speechKey={userCopyKey}
                  repeatText={fromAgent ? undefined : text}
                  replyTarget={text.trim() ? { messageId: turn.userMsg.id, text: sentMessageWords(text) } : undefined}
                />
              )}
            </div>
          );
        })()}

      {turn.userMsg && lastTurnNotice}

      {(() => {
          // Sent, with no output yet: the live row alone, under Working. It is laid out like the turn's answer below,
          // the same elements in the same places, so when the first output arrives the live row stays the same
          // element and only rows above it are added.
          const liveBeforeOutput = isLastTurn && (showAwaitingReply || showPlanning);
          // What the turn runs on comes before its work: above the Working line from the start, not a row under it.
          const modelSwitch = turn.assistantMsgs.find(isModelSwitch);
          const switchMarker = modelSwitch && (
            <div className="turn-model-switch">
              <ContextHandoffMarker handoff={(modelSwitch.metadata as { contextHandoff: HandoffMarker }).contextHandoff} text="" />
            </div>
          );
          // Steer bubbles belong to the reply even before the model writes anything.
          const replyMessages = isLastTurn && showPlanning
            ? turn.assistantMsgs.filter(readSteerGroup)
            : turn.assistantMsgs;
          if (replyMessages.length === 0) {
            if (!liveBeforeOutput) return null;
            return (
              <div className="group/assistant-turn">
                {switchMarker}
                <TurnWorkStatus
                  active
                  startedAt={liveStartedAt ?? sentAt}
                  durationMs={null}
                />
                <div data-mousse="assistant-message" className="turn-answer flex flex-col gap-3">
                  <TurnIdContext.Provider value={(turn.userMsg as { turnId?: string } | undefined)?.turnId}>
                    {null}
                  </TurnIdContext.Provider>
                  <TurnProgressRow messages={turn.assistantMsgs} standalone />
                </div>
              </div>
            );
          }
          const assistantText = replyTextFromParts(turn.assistantMsgs.flatMap((msg) => msg.parts ?? []));
          const isTurnStreaming = replyActive && isLastTurn;
          // When the turn's work ended (after any folded steps), shown in its toolbar.
          const replyEndAt = isTurnStreaming ? null : savedWorkEndedAt(turn.assistantMsgs);
          const replyEndTime = isMounted && replyEndAt != null ? formatMessageTime(new Date(replyEndAt)) : undefined;
          // A turn can span several assistant rows (text + tool
          // results); surface the latest completed-response
          // metadata so the popup reflects the visible reply.
          const turnMetadata = (() => {
            for (let m = turn.assistantMsgs.length - 1; m >= 0; m -= 1) {
              const meta = getResponseMetadata(turn.assistantMsgs[m]!);
              if (meta) return meta;
            }
            return undefined;
          })();
          // Only reserve toolbar height when there's actually
          // something to show in it. With showCopyToolbar=false the
          // toolbar would otherwise render as a 48px-tall empty box,
          // creating large gaps between assistant turns.
          const showToolbar =
            !isTurnStreaming &&
            finishedTurnHasToolbar(turn.assistantMsgs, showCopyToolbar);
          const copyKey = `assistant-${turnKey}-all`;
          const toolbarText = showCopyToolbar ? assistantText : "";
          // Read aloud reads the answer, not the notes the agent wrote while it worked; Reply quotes it, once written.
          const answer = turnAnswer(turn.assistantMsgs);
          const speechText = answer?.text ?? "";
          const speechAttachments = collectTurnAttachments(turn.assistantMsgs);
          const replyTarget = answer && !isTurnStreaming ? { messageId: answer.id, text: answer.text } : undefined;
          // A finished turn of this thread can be forked from; a fork's copies of its source name no turn.
          const forkTurnId = isTurnStreaming ? undefined : (turn.userMsg as { turnId?: string } | undefined)?.turnId;

          const liveStart = liveStartedAt ?? sentAt;
          // When the turn waited on the person: its time does not count them.
          const waits = turnWaitSpans(turn.assistantMsgs);

          // Subagent results whose subagents have a card in the thread show there, as the card's state: the
          // results add no line of their own. A thought with anything after it in the turn is done (the
          // provider closes it only later). Identical monitor and command rows collapse into one with a count.
          const collapsedNotices = collapseMonitorRepeats(replyMessages.map((msg) => readSubagentNotice(msg)));
          const collapsedBackground = collapseBackgroundRepeats(replyMessages.map((msg) =>
            readBackgroundNotice(msg)?.filter((item) => !cardedSubagents.has(item.taskId)) ?? null,
          ));
          // A subagent or watched thread that reported several times in the turn shows once: its latest report, with a count.
          const keptNotices = collapseThreadRepeats(collapsedNotices.map((notice) => notice && notice.filter((item) =>
            item.event === "note" || item.event === "monitor" || item.event === "wake" ? true
              : item.delegationId ? !cardedSubagents.has(item.delegationId) : !cardedThreads.has(item.childThreadId),
          )), noticeItemThread, (item) => noticeOutcome(item).verb);
          const keptSettled = collapseThreadRepeats<ShownSettleItem>(replyMessages.map((msg) => readSettleNoticeMeta(msg)), (item) => item.threadId, (item) => settleNoticeOutcome(item).verb);
          const turnMsgs = settleEarlierThoughts(replyMessages.flatMap((msg, msgIndex) => {
            const background = collapsedBackground[msgIndex];
            if (background) {
              if (background.length === 0) return [];
              return [{ ...msg, metadata: { ...(msg.metadata as object | undefined), backgroundNotice: background } }];
            }
            const notice = keptNotices[msgIndex];
            if (notice) {
              if (notice.length === 0) return [];
              return [{ ...msg, metadata: { ...(msg.metadata as object | undefined), subagentNotice: notice } }];
            }
            const settled = keptSettled[msgIndex];
            if (!settled) return [msg];
            if (settled.length === 0) return [];
            return [{ ...msg, metadata: { ...(msg.metadata as object | undefined), settleNotice: settled } }];
          }));
          const turnAnalyses = turnMsgs.map((msg) =>
            analyzeAssistantMessage(
              msg.parts ?? [],
              suppressQuestionTool,
              subagentCardIds,
            ),
          );
          const turnFailures = isTurnStreaming ? pendingFailures(turnMsgs) : NO_FAILURES;
          const sectionById = new Map(turnSections(replyMessages, messageTurnId(turn.userMsg)).map((section, index) => [replyMessages[index]!.id, section]));
          const sectionIn = turnMsgs.map((msg) => sectionById.get(msg.id) ?? 0);
          // The run of the prompt and of each message: one saved without its run is of the one before it.
          let run: string | undefined;
          const runs = [turn.userMsg, ...turnMsgs].map((msg) => (run = messageTurnId(msg) ?? run));
          const runSections = [sectionIn[0] ?? 0, ...sectionIn];
          // What was cut off: the sections such a run is in, as a wake-up can go on after it, and the runs, each with
          // when a Stop ended it. A run that no message names labels the last section: the messages there are of it when
          // they were saved without their run, and else it wrote nothing and the run they name had finished.
          const cutSections = new Map<number, TurnEndMark>();
          const cutRuns = new Map<string | undefined, number | undefined>();
          for (const end of turn.ends ?? []) {
            const last = end.runId ? runs.lastIndexOf(end.runId) : runs.length - 1;
            cutSections.set(runSections.at(last)!, end);
            if (last !== -1 || !messageTurnId(turnMsgs.at(-1))) cutRuns.set(runs.at(last), end.endedAt);
          }
          // Each section of a finished turn ends on its answer: the work that led to it comes above it. A cut-off run
          // keeps the order it ran in when work followed its last text.
          const order = isTurnStreaming
            ? turnMsgs.map((_, index) => index)
            : settleFinishedTurn(turnMsgs, turnAnalyses, sectionIn, runs.slice(1).map((of) => cutRuns.has(of)));
          const answerMsgs = order.map((index) => turnMsgs[index]!);
          const analyses = order.map((index) => turnAnalyses[index]!);
          // Consecutive calls and thoughts become one line that says what they did; narration between them
          // splits them. While the turn runs, every run with a call is such a line, even a run of one: a row never turns
          // into a group (or back). The run at the very end is the live row's, below, until text closes it, so a group
          // line is only drawn for a run that cannot grow, and keeps its title.
          const sections = order.map((index) => sectionIn[index]!);
          const segments = partitionTurnSegments(
            analyses.map((a) => a.toolsOnly),
            analyses.map((a) => a.cardsOnly),
            analyses.map((a) => a.toolItems.length),
            isTurnStreaming
              ? (run) => run.some((msgIndex) => analyses[msgIndex]!.toolItems.some((item) => item.part.type !== "tool-Thinking"))
              : undefined,
            // Subagents started in quick succession share one card: only thinking between them, and each started
            // within a short gap of the one before.
            {
              quiet: (msgIndex) => {
                const items = analyses[msgIndex]!.toolItems;
                return items.length > 0 && items.every((item) => item.part.type === "tool-Thinking");
              },
              join: (last, next) => {
                const before = readCreatedAt(answerMsgs[last]);
                const after = readCreatedAt(answerMsgs[next]);
                return before == null || after == null || Math.abs(after - before) <= SUBAGENT_BURST_GAP_MS;
              },
            },
            sections,
          );
          const sectionOf = (segment: TurnSegment) => sections[segment.kind === "message" ? segment.msgIndex : segment.msgIndices[0]!]!;
          const chatStreamingStatus = isLastTurn && isStreaming ? "streaming" : undefined;
          const renderTool = (part: ToolPartBase, nestedTools: ToolPartBase[] | undefined, key: string) => (
            <CustomToolRenderer
              key={key}
              part={part}
              nestedTools={nestedTools}
              chatStatus={chatStreamingStatus}
              toolRenderers={toolRenderers}
            />
          );
          // Only failures the agent did not get past are named on a group line; while the turn runs, a failure nothing
          // has followed yet counts too, as it will if the turn ends there.
          const failedNow = (item: AssistantToolItem) =>
            isUnrecoveredFailure(item.part) || (isTurnStreaming && Boolean(item.part.toolCallId && turnFailures.has(item.part.toolCallId)));
          // The turn's current run of work: its last segment while it streams, looking past any trailing unread
          // steers so sending a steer never collapses the active thought/tool run or drops a duplicate row below it.
          // With no such run a steer is already where it stays once read, so the live row is below it from the start;
          // only one held back for a reason waits under the live row.
          const liveTurn = isLastTurn && isStreaming;
          const runEndingAt = (end: number): number[] => {
            const last = segments[end - 1];
            if (!liveTurn || !last || last.kind === "cards") return [];
            return last.kind === "tools" ? last.msgIndices : [last.msgIndex];
          };
          const itemsOf = (msgIndices: number[]) => msgIndices.flatMap((msgIndex) => analyses[msgIndex]!.toolItems);
          let liveTailEnd = segments.length;
          if (isTurnStreaming || liveBeforeOutput) {
            const before = (test: (group: UIMessage[]) => boolean) => {
              let end = segments.length;
              while (end > 0 && isSteerSegment(segments[end - 1]!, answerMsgs, test)) end -= 1;
              return end;
            };
            const unread = before((group) => group.every(isPendingSteer));
            liveTailEnd = itemsOf(runEndingAt(unread)).length > 0 ? unread : before((group) => isHeldSteer(group[0]!));
          }
          // Text being written with no words on screen yet: the run before it stays the live row's until it has some.
          const tail = segments[liveTailEnd - 1];
          const tailText = liveTurn && tail?.kind === "message" && foldRowOf(answerMsgs[tail.msgIndex]!, false, suppressQuestionTool).text ? answerMsgs[tail.msgIndex]!.id : undefined;
          const textPending = tailText !== undefined && tailText !== wordsShown;
          tailTextRef.current = tailText;
          const liveRunEnd = textPending ? liveTailEnd - 1 : liveTailEnd;
          const liveRunMsgs = runEndingAt(liveRunEnd);
          const liveRunItems = itemsOf(liveRunMsgs);
          const liveRunIndex = liveRunItems.length > 0 ? liveRunEnd - 1 : -1;
          // The latest thought of the current run, for the live row's first line.
          const runThought = liveRunItems.filter((item) => item.part.type === "tool-Thinking").at(-1)?.part;
          const runKeyOf = (firstId: string) => (item: AssistantToolItem, k: number) => item.part.toolCallId ?? `${firstId}-tool-${k}`;
          const liveRun: LiveRun | undefined = (() => {
            if (liveRunIndex < 0) return undefined;
            const firstId = answerMsgs[liveRunMsgs[0]!]!.id;
            const keyOf = runKeyOf(firstId);
            return {
              openKey: `${firstId}-toolcalls`,
              count: liveRunItems.length,
              failed: liveRunItems.filter(failedNow).length,
              rows: liveRunItems.map((item, k) => renderTool(item.part, item.nestedTools, keyOf(item, k))),
            };
          })();
          const groupableNotices = segments.map((segment): { kind: NoticeGroupKind; id: string; items: ShownNoticeItem[] } | null => {
            if (segment.kind !== "message") return null;
            const message = answerMsgs[segment.msgIndex]!;
            const items = readSubagentNotice(message) as ShownNoticeItem[] | null;
            if (!items) return null;
            if (items.every((item) => item.event === "wake")) return { kind: "wake", id: message.id, items };
            if (isNoteOnlyNotice(items)) return { kind: "note", id: message.id, items };
            if (isMonitorOnlyNotice(items)) return { kind: "monitor", id: message.id, items };
            return null;
          });
          // Precompute fold metadata so folded replies in "replies" mode know to hide any inline tool calls/thoughts.
          const foldRows = segments.map((segment): FoldRow => {
            if (segment.kind === "cards") {
              const cardParts = segment.msgIndices
                .flatMap((msgIndex) => analyses[msgIndex]!.cardParts)
                .filter((part) => !spawningCardIds.has(part.toolCallId!));
              if (cardParts.length === 0) return { kind: "cards" };
              return { kind: "cards", keep: cardParts.some((part) => cardStaysOut(subagentCards.get(part.toolCallId!))) };
            }
            if (segment.kind === "message") {
              return foldRowOf(answerMsgs[segment.msgIndex]!, analyses[segment.msgIndex]!.toolsOnly, suppressQuestionTool);
            }
            const unrecovered = segment.msgIndices
              .flatMap((msgIndex) => analyses[msgIndex]!.toolItems)
              .filter(failedNow).length;
            return { kind: "tools", keep: unrecovered > 0 };
          }).map((row, index) => ({ ...row, section: sectionOf(segments[index]!) }));
          // A finished turn folds its work behind its line, one line per part: "Worked for" under the prompt, then
          // "Continued for" under each steered message and for each answer a wake-up brought. Each line opens its part's work in place; its reply count
          // opens only its hidden text replies.
          const parts = turnFoldParts(foldRows);
          const folded = isTurnStreaming ? segments.map(() => false) : foldTurnWork(foldRows);
          const openModes = parseOpenFolds(openFolds);
          const rows = segments.map((segment, segmentIndex): { node: React.ReactNode; fold: FoldRow; subagentIds?: string[] } => {
            const fold = foldRows[segmentIndex]!;
            if (segment.kind === "cards") {
              // A card still starting is not drawn: the progress line says "Starting subagent…".
              const cardParts = segment.msgIndices.flatMap(
                (msgIndex) => analyses[msgIndex]!.cardParts,
              ).filter((part) => !spawningCardIds.has(part.toolCallId!));
              if (cardParts.length === 0) return { node: null, fold };
              const models = cardParts.map((part) => subagentCards.get(part.toolCallId!));
              const subagentIds = models.filter((card): card is SubagentCardModel => card !== undefined).map(subagentIdentity);
              const cardNested = new Map(
                segment.msgIndices.flatMap((msgIndex) => [
                  ...(analyses[msgIndex]!.cardNestedTools ?? new Map()),
                ]),
              );
              return {
                fold,
                subagentIds,
                node: (
                  <SubagentCardGroup
                    key={`${answerMsgs[segment.msgIndices[0]!]!.id}-subagents`}
                    toolCallIds={cardParts.map((part) => part.toolCallId!)}
                  >
                    {cardParts.map((part) => renderTool(part, cardNested.get(part.toolCallId!), part.toolCallId!))}
                  </SubagentCardGroup>
                ),
              };
            }
            if (segment.kind === "message") {
              const msg = answerMsgs[segment.msgIndex]!;
              if (msg.id === modelSwitch?.id) return { fold, node: null };
              const steeredGroup = readSteerGroup(msg);
              if (steeredGroup) {
                return {
                  fold,
                  node: (
                    <SteerGroup
                      key={msg.id}
                      messages={steeredGroup}
                      UserMessageComponent={CustomUserMessage}
                      className={userMessageClassName}
                      enableImagePreview={enableImagePreview}
                      renderActions={renderSteerActions}
                    />
                  ),
                };
              }
              const notice = readSubagentNotice(msg);
              if (notice) {
                return {
                  fold,
                  node: (
                    <div key={msg.id} data-notice-id={msg.id}>
                      <SubagentNotice items={notice} />
                    </div>
                  ),
                };
              }
              const background = readBackgroundNotice(msg);
              if (background) {
                return {
                  fold,
                  node: (
                    <div key={msg.id} data-notice-id={msg.id}>
                      <BackgroundNotice items={background} />
                    </div>
                  ),
                };
              }
              const settled = readSettleNoticeMeta(msg);
              if (settled) {
                return {
                  fold,
                  node: (
                    <div key={msg.id} data-notice-id={msg.id}>
                      <SettleNotice items={settled} />
                    </div>
                  ),
                };
              }
              const isLastMsg = isLastTurn && segment.msgIndex === answerMsgs.length - 1;
              // Thoughts alone at the end of a running turn are its current run: the live row shows them.
              if (segmentIndex === liveRunIndex) return { fold, node: null };
              const repliesOnly =
                !isTurnStreaming &&
                !foldingIn &&
                folded[segmentIndex] &&
                Boolean(fold.text) &&
                openModes.get(fold.section!) === "replies";
              return {
                fold,
                node: (
                  <ReplyTurnContext.Provider key={msg.id} value={msg.id === tailText ? replyTurn : undefined}>
                    <AssistantParts
                      msg={msg}
                      isLast={isLastMsg}
                      isStreaming={isLastMsg && isStreaming}
                      retryPromptId={isLastTurn && !isStreaming ? turn.userMsg?.id : undefined}
                      readAloudKey={answer?.id === msg.id ? copyKey : undefined}
                      textOnly={repliesOnly || undefined}
                      suppressQuestionTool={suppressQuestionTool}
                      ToolRendererComponent={CustomToolRenderer}
                      toolRenderers={toolRenderers}
                    />
                  </ReplyTurnContext.Provider>
                ),
              };
            }
            const grouped = segment.msgIndices.flatMap((msgIndex) => analyses[msgIndex]!.toolItems);
            const unrecovered = grouped.filter(failedNow).length;
            // The current run is the live row, not a group line.
            if (segmentIndex === liveRunIndex) return { fold, node: null };
            const firstId = answerMsgs[segment.msgIndices[0]!]!.id;
            const itemKey = runKeyOf(firstId);
            const iconType = workGroupIconType(grouped);
            // A group titled by a thought shows the thinking icon: the line is the agent's words, not a tool's.
            const heading = workGroupHeading(grouped);
            const calls = grouped.filter((item) => item.part.type !== "tool-Thinking");
            // A run of one call says what that call does, as its own row would.
            const title = !heading.thought && calls.length === 1 && isV5ToolPart(calls[0]!.part)
              ? callTitle(calls[0]!.part, failedNow(calls[0]!))
              : heading.title;
            // Keyed by the run's first message, so the line stays one element while the run grows.
            const group = grouped.length === 0 ? null : (
              <ToolCallsGroup
                key={`${firstId}-toolcalls`}
                openKey={`${firstId}-toolcalls`}
                // Also the lines of the runs it takes in: when a turn ends, its narration moves below the work and a run
                // the person opened live joins the thought before it, under that thought's key. It stays open.
                rowKeys={[
                  ...grouped.map((item, k) => itemKey(item, k)),
                  ...segment.msgIndices.slice(1).map((msgIndex) => `${answerMsgs[msgIndex]!.id}-toolcalls`),
                ]}
                count={grouped.length}
                icon={
                  heading.thought || iconType === "tool-Thinking" ? (
                    <ThinkingIcon size={18} />
                  ) : iconType ? (
                    <ToolIcon type={iconType} state="done" />
                  ) : (
                    <RowTools size={18} />
                  )
                }
                title={title}
                summary={heading.summary}
                failed={unrecovered}
                live={isLastTurn && isStreaming}
              >
                {grouped.map((item, k) => renderTool(item.part, item.nestedTools, itemKey(item, k)))}
              </ToolCallsGroup>
            );
            return { fold, node: group };
          });
          // Wake-ups with nothing in view between them draw as one collapsed row: in a finished turn the work each
          // one started folds away, so they stay one row until that fold (or a reply between them) is opened.
          const rowShown = (index: number) => {
            if (!folded[index] || foldingIn) return true;
            const mode = openModes.get(foldRows[index]!.section!);
            return mode === "all" || (mode === "replies" && Boolean(rows[index]!.fold.text));
          };
          const hiddenRows = rows.map((row, index) => row.node == null || !rowShown(index));
          for (const kind of ["wake", "note", "monitor"] as const) {
            for (const run of noticeRuns(groupableNotices.map((entry) => entry?.kind === kind), hiddenRows)) {
              const group = run.map((index) => groupableNotices[index]!);
              if (group.length === 1 && group[0]!.items.length === 1) continue;
              rows[run[0]!]!.node = <NoticeGroup key={`${kind}-${group[0]!.id}`} kind={kind} notices={group} />;
              for (const index of run.slice(1)) rows[index]!.node = null;
            }
          }
          // Notices with nothing in view between them draw as one block, so their rows keep the notice's own tight
          // spacing instead of the gap between turn rows. A part's start and a change of fold end the block.
          const partStarts = new Set(parts.map(({ from }) => from));
          // Rows a notice group took in draw nothing now, so they part no blocks.
          const unseenRows = rows.map((row, index) => hiddenRows[index]! || row.node == null);
          const noticeRows = segments.map((segment, index) => segment.kind === "message" && rows[index]!.node != null && isResultNotice(answerMsgs[segment.msgIndex]!));
          const rowMsgId = (index: number) => { const segment = segments[index]!; return segment.kind === "message" ? answerMsgs[segment.msgIndex]!.id : ""; };
          for (const run of noticeRuns(noticeRows, unseenRows)) {
            let block: number[] = [];
            const close = () => {
              // A single notice is wrapped too, so the block keeps its first row's element as more notices join it.
              if (block.length > 0) {
                rows[block[0]!]!.node = (
                  <div key={`notices-${rowMsgId(block[0]!)}`} className="subagent-notice-run">
                    {block.map((index) => rows[index]!.node)}
                  </div>
                );
                for (const index of block.slice(1)) rows[index]!.node = null;
              }
              block = [];
            };
            for (const index of run) {
              if (unseenRows[index]) continue;
              if (block.length > 0 && (partStarts.has(index) || folded[index] !== folded[block[0]!])) close();
              block.push(index);
            }
            close();
          }
          const partFolds = parts.map(({ from, to }) => {
            let has = false;
            let replies = 0;
            const subagents = new Set<string>();
            for (let index = from; index < to; index += 1) {
              if (!folded[index] || rows[index]!.node == null) continue;
              has = true;
              // Replies the fold hides, narration as well as answers that closed an earlier run, so none is missed.
              if (rows[index]!.fold.text) replies += 1;
              for (const id of rows[index]!.subagentIds ?? []) subagents.add(id);
            }
            return { has, replies, subagents: subagents.size };
          });
          // Each part's own time: from its prompt or steered message to where its last message ended.
          const partTimes = (() => {
            if (isTurnStreaming) return parts.map(() => null);
            const start = sentAt;
            // A compaction started after the turn (Compact now, hours later) is no part of its work.
            const isWork = (message: UIMessage) => !isThreadNotice(message) && !isCompactionRow(message);
            const bounds = parts.map(({ id }, k) => {
              const messages = turnMsgs.filter((_, index) => sectionIn[index] === id);
              // The turn's end: as this view measured it, else what was saved (a Stop line runs to the Stop).
              const ends = k === parts.length - 1 && settledMs != null && start != null ? [start + settledMs] : messages.filter(isWork).map(readEndedAt);
              const stops = runs.filter((_, index) => runSections[index] === id).map((of) => cutRuns.get(of));
              const known = [...ends, ...stops].filter((at) => at != null);
              // A later part starts at its steered message, or the first message of the run that was woken.
              const first = messages[0];
              return {
                startedAt: k === 0 ? start : readCreatedAt((first && readSteerGroup(first)?.[0]) ?? first),
                endedAt: known.length > 0 ? Math.max(...known) : null,
              };
            });
            // A stopped run worked until the Stop, after its last message.
            const idle = betweenRuns([turn.userMsg, ...turnMsgs].flatMap((msg, index) =>
              msg && isWork(msg) ? [{ run: runs[index], startedAt: readCreatedAt(msg), endedAt: cutRuns.get(runs[index]) ?? readEndedAt(msg) }] : []));
            const times = partWorkTimes(bounds, [...waits, ...idle]);
            if (times.length === 1 && times[0] == null && settledMs != null) times[0] = settledMs;
            return times;
          })();
          // The open keys of the runs a closed part hides, under every key the live row could have had for each (a
          // message of the run: the run can join the thought before it once the turn settles).
          const hiddenRunsOf = (k: number) => {
            if (openModes.get(parts[k]!.id) === "all") return undefined;
            const keys: string[] = [];
            for (let index = parts[k]!.from; index < parts[k]!.to; index += 1) {
              const segment = segments[index]!;
              if (!folded[index] || segment.kind === "cards") continue;
              for (const msgIndex of segment.kind === "message" ? [segment.msgIndex] : segment.msgIndices) {
                keys.push(`${answerMsgs[msgIndex]!.id}-toolcalls`);
              }
            }
            return keys;
          };
          const foldOf = (k: number) =>
            partFolds[k]!.has
              ? {
                  open: openModes.get(parts[k]!.id) === "all",
                  repliesOpen: openModes.get(parts[k]!.id) === "replies",
                  onToggle: () => onToggleWork(turnKey, parts[k]!.id, "all"),
                  onToggleReplies: () => onToggleWork(turnKey, parts[k]!.id, "replies"),
                  hiddenRuns: hiddenRunsOf(k),
                }
              : undefined;
          // The rows in order, a part's line under its steered message, and each run of folded rows in one fold that
          // closes as motion (a turn that just ended draws its work open first: `foldingIn`). Folded reply rows get
          // their own Collapse so "· 💬 N" can open just the hidden replies while tools and thoughts stay closed.
          const segmentKey = (index: number) => {
            const segment = segments[index]!;
            return segment.kind === "message" ? answerMsgs[segment.msgIndex]!.id : `${answerMsgs[segment.msgIndices[0]!]!.id}-${segment.kind}`;
          };
          const drawn: React.ReactNode[] = [];
          const trailingSteers: React.ReactNode[] = [];
          parts.forEach(({ id: part, from, to }, k) => {
            const mode = openModes.get(part);
            let run: React.ReactNode[] = [];
            let runKey = "";
            let runIsReply = false;
            const flush = () => {
              if (run.length === 0) return;
              const isOpen = foldingIn || mode === "all" || (runIsReply && mode === "replies");
              drawn.push(
                <Collapse
                  key={`fold-${runIsReply ? "replies" : "work"}-${runKey}`}
                  open={isOpen}
                  className="flex flex-col gap-3"
                >
                  {run}
                </Collapse>,
              );
              run = [];
            };
            // Under what started the part, when that is in view: the steered message, or the notice that woke the thread.
            // A turn can have no row at all: a subagent's result that only its card shows.
            const under = rows[from]?.node != null && !folded[from] && (foldRows[from]!.steer || noticeRows[from]);
            const drawLine = () => {
              if (k === 0 || isTurnStreaming) return;
              drawn.push(
                <TurnWorkStatus
                  key={`part-${segmentKey(from)}`}
                  active={false}
                  continued
                  durationMs={partTimes[k] ?? null}
                  end={cutSections.get(part)}
                  endYieldsToNotice={isLastTurn && Boolean(turn.userMsg)}
                  fold={foldOf(k)}
                  foldedReplies={partFolds[k]!.replies}
                  foldedSubagents={partFolds[k]!.subagents}
                />,
              );
            };
            // Twice the gap between rows above what a wake-up started: it is its own answer, not more of the one before.
            if (k > 0 && !isTurnStreaming && !foldRows[from]!.steer) drawn.push(<div key={`gap-${segmentKey(from)}`} aria-hidden="true" />);
            if (!under) drawLine();
            for (let index = from; index < to; index += 1) {
              const node = rows[index]!.node;
              if (index >= liveTailEnd) {
                flush();
                if (node != null) trailingSteers.push(node);
                continue;
              }
              if (node != null && folded[index]) {
                const isReply = Boolean(rows[index]!.fold.text);
                if (run.length > 0 && runIsReply !== isReply) flush();
                if (run.length === 0) {
                  runKey = segmentKey(index);
                  runIsReply = isReply;
                }
                const segment = segments[index]!;
                if (isReply && !foldingIn && !mode && segment.kind === "message") {
                  const id = answerMsgs[segment.msgIndex]!.id;
                  drawn.push(<span key={`folded-quote-${id}`} hidden data-folded-quote-id={id} data-folded-quote-part={part} />);
                }
                run.push(node);
                continue;
              }
              flush();
              if (node != null) drawn.push(node);
              if (under && index === from) drawLine();
            }
            flush();
          });

          return (
            <div className="group/assistant-turn">
              {switchMarker}
              <TurnWorkStatus
                active={isTurnStreaming}
                startedAt={isTurnStreaming ? liveStart : null}
                durationMs={partTimes[0] ?? null}
                waits={isTurnStreaming ? waits : undefined}
                waitingLabel={
                  isTurnStreaming &&
                  turn.assistantMsgs.some(isWaitingPermissionRequest)
                    ? "Waiting for approval"
                    : isTurnStreaming && turn.assistantMsgs.some(isWaitingSecretRequest)
                      ? "Waiting for a secret"
                      : undefined
                }
                end={cutSections.get(parts[0]!.id)}
                endYieldsToNotice={isLastTurn && Boolean(turn.userMsg)}
                fold={foldOf(0)}
                foldedReplies={partFolds[0]!.replies}
                foldedSubagents={partFolds[0]!.subagents}
              />
              <div data-mousse="assistant-message" data-live={isTurnStreaming || liveBeforeOutput || undefined} className="turn-answer flex flex-col gap-3">
                <TurnIdContext.Provider value={(turn.userMsg as { turnId?: string } | undefined)?.turnId}>
                  {drawn}
                </TurnIdContext.Provider>
                {(isTurnStreaming || liveBeforeOutput || syncing) && (
                  <TurnProgressRow
                    syncing={syncing}
                    quiet={!isTurnStreaming && !liveBeforeOutput}
                    messages={turn.assistantMsgs}
                    awaitingSubagents={isTurnStreaming && !isStreaming}
                    textPending={textPending}
                    standalone={liveBeforeOutput || !isTurnStreaming}
                    thought={isTurnStreaming || liveBeforeOutput ? runThought : undefined}
                    run={isTurnStreaming || liveBeforeOutput ? liveRun : undefined}
                  />
                )}
                {trailingSteers}
              </div>
              {!isTurnStreaming && (
                <TurnEditSummary threadId={threadId} messages={turn.assistantMsgs} turnId={(turn.userMsg as { turnId?: string } | undefined)?.turnId} />
              )}
              {showToolbar ? (
                <MessageToolbar
                  text={toolbarText}
                  heightClass={isLastTurn ? LAST_TURN_TOOLBAR_CLASS : TURN_TOOLBAR_CLASS}
                  hoverClass="group-hover/assistant-turn:opacity-100 group-hover/assistant-turn:pointer-events-auto"
                  isVisible={copyActive === copyKey}
                  alignClass="justify-start"
                  onCopied={() => markCopied(copyKey)}
                  metadata={turnMetadata}
                  timestamp={replyEndTime}
                  speechKey={copyKey}
                  speechText={speechText}
                  speechAttachments={speechAttachments}
                  forkTurnId={forkTurnId}
                  replyTarget={replyTarget}
                  reviewTarget={replyTarget}
                />
              ) : copyActive === copyKey ? (
                <MessageToolbar
                  text={toolbarText}
                  heightClass={isLastTurn ? LAST_TURN_TOOLBAR_CLASS : TURN_TOOLBAR_CLASS}
                  hoverClass="group-hover/assistant-turn:opacity-100 group-hover/assistant-turn:pointer-events-auto"
                  isVisible={true}
                  alignClass="justify-start"
                  onCopied={() => markCopied(copyKey)}
                  metadata={turnMetadata}
                  timestamp={replyEndTime}
                  speechKey={copyKey}
                  speechText={speechText}
                  speechAttachments={speechAttachments}
                  forkTurnId={forkTurnId}
                  replyTarget={replyTarget}
                  reviewTarget={replyTarget}
                />
              ) : null}
            </div>
          );
        })()}

      {directReviews.length > 0 && (
        <div className="subagent-cards" data-direct-reviews>
          {directReviews.map((review) => <DirectReviewCard key={review.childThreadId} subagent={review} />)}
        </div>
      )}
    </div>
  );
});

type HandoffSelection = { provider: string; model: string; effort?: string };
type HandoffMarker = {
  from: HandoffSelection;
  to: HandoffSelection;
  strategy?: string;
  transfer?: "fork" | "merge_back";
};

/**
 * What a handoff marker says happened: a thread transfer names its source ("Forked from Draft"),
 * any model switch is "Model changed".
 */
function handoffStatus(handoff: HandoffMarker, text: string): string {
  if (handoff.transfer) return text || (handoff.transfer === "fork" ? "Forked" : "Merged back");
  return "Model changed";
}

/**
 * The marker's tooltip when Mousse sent the conversation to the new model itself, because the
 * model could not pick up its own session: only what it missed (`delta`), or the chat so far.
 */
function handoffDetail(handoff: HandoffMarker): string | undefined {
  if (handoff.transfer || !handoff.strategy || handoff.strategy === "native_resume") return undefined;
  return handoff.strategy === "delta" ? "Sent the new model the messages it missed" : "Sent the new model the chat so far";
}

/** Where `/clear` started the model context again: a quiet rule across the thread with its label. */
function ContextClearedDivider({ text }: { text: string }) {
  return <div role="separator" aria-label={text} className="context-cleared">
    <span aria-hidden="true" className="context-cleared-rule" />
    <span>{text}</span>
    <span aria-hidden="true" className="context-cleared-rule" />
  </div>;
}

/**
 * "Model changed / Claude Opus 4.5 · High → GPT-5": a model switch in the transcript, by the names
 * the instances list, under a line saying what happened. A turn that changed only the reasoning
 * level of its model says that on one line ("Reasoning: Medium → High"); a model change names each
 * side's level in its label, so both changing at once is still one marker.
 */
function ContextHandoffMarker({ handoff, text }: { handoff: HandoffMarker; text: string }) {
  // Names come from the provider snapshots: show them once those arrive.
  useProviderSnapshotsStore((state) => state.scopes);
  const reasoning = handoff.transfer ? undefined : reasoningChange(handoff.from, handoff.to);
  if (reasoning) {
    return <div role="status" aria-label={`Reasoning changed: ${reasoning.from} to ${reasoning.to}`}
      className="flex w-full items-center justify-center gap-2 py-1.5 text-xs text-muted-foreground">
      <span className="text-[11px] opacity-70">Reasoning:</span>
      <span>{reasoning.from}</span>
      <span aria-hidden="true">→</span>
      <span>{reasoning.to}</span>
    </div>;
  }
  // Each side shows its provider's logo, whatever model it ran (Claude on Antigravity shows Antigravity's).
  const iconId = (selection: HandoffSelection) => {
    if (selection.provider) return selection.provider;
    const brand = inferModelBrand(selection.model).brandId;
    return brand === 'anthropic' ? 'claude' : brand;
  };
  const status = handoffStatus(handoff, text);
  const from = modelLabel(resolveModelChoice(handoff.from));
  const to = modelLabel(resolveModelChoice(handoff.to));
  // A transfer that kept the model names it once.
  const sameModel = handoff.from.provider === handoff.to.provider && handoff.from.model === handoff.to.model;
  return <div role="status" aria-label={sameModel ? `${status}: ${to}` : `${status}: ${from} to ${to}`}
    title={handoffDetail(handoff)} className="flex w-full flex-col items-center gap-1 py-1.5 text-xs text-muted-foreground">
    <span className="text-[11px] opacity-70">{status}</span>
    <span className="flex items-center gap-2">
      {!sameModel && <>
        <span className="inline-flex items-center gap-1.5" title={handoff.from.model}><ProviderIcon providerId={iconId(handoff.from)} size={14} />{from}</span>
        <span aria-hidden="true">→</span>
      </>}
      <span className="inline-flex items-center gap-1.5" title={handoff.to.model}><ProviderIcon providerId={iconId(handoff.to)} size={14} />{to}</span>
    </span>
  </div>;
}

type CompactionMetadata = { compaction?: boolean; compacting?: boolean; compactionManual?: boolean; compactionKept?: "stopped" | "failed" | "interrupted" };

/**
 * A compaction in the transcript: a spinner while it runs (with Stop when a person started it), then what it
 * did ("Context compacted · 182K → 9K"), or that it ended with the full history kept.
 */
function CompactionRow({ text, metadata }: { text: string; metadata: CompactionMetadata }) {
  const actions = useTurnActions();
  const compacting = metadata.compacting === true;
  const stop = compacting && metadata.compactionManual ? actions?.stopCompaction : undefined;
  return <div role="status"><ToolRowBase
    icon={compacting ? <SpiralLoader size={12} /> : metadata.compactionKept ? <History size={14} /> : <ArrowShrink size={14} />}
    shimmerLabel="Compacting context…"
    completeLabel={text || "Context compacted"}
    isAnimating={compacting}
    trailingContent={stop ? (
      <button type="button" className="an-compaction-stop" title="Stop compacting" aria-label="Stop compacting" onClick={stop}>
        <Square size={10} strokeWidth={2} fill="currentColor" />
      </button>
    ) : undefined}
  /></div>;
}

/**
 * A turn's retries of a failed provider request: a spinner and the count while they run (what failed in its tooltip),
 * then that the provider recovered, or that a Stop ended them. When they run out the row becomes the turn's error.
 * Its label stays still while it runs: only the count changes, once per retry.
 */
function ProviderRetryRow({ text, state }: { text: string; state: ProviderRetryState }) {
  const retrying = state.status === "retrying";
  const label = text || providerRetryText(state);
  return <div role="status" title={state.cause ? `Last failure: ${state.cause}` : undefined}><ToolRowBase
    icon={retrying ? <SpiralLoader size={12} /> : state.status === "recovered" ? <CircleCheck size={14} /> : <RefreshCw size={14} />}
    shimmerLabel={label}
    completeLabel={label}
    isAnimating={retrying}
    shimmer={false}
  /></div>;
}

const AssistantParts = memo(function AssistantParts({
  msg,
  isLast,
  isStreaming,
  retryPromptId,
  readAloudKey,
  textOnly = false,
  suppressQuestionTool,
  ToolRendererComponent,
  toolRenderers,
}: {
  msg: UIMessage;
  isLast: boolean;
  isStreaming: boolean;
  /** The last turn's prompt, offered for Retry beside an error. Absent on earlier turns. */
  retryPromptId?: string;
  /** Primary Read Aloud key when this message is the turn's spoken answer. */
  readAloudKey?: string;
  /** True when a folded reply is shown via the replies-only toggle: omits inline tool and thought parts. */
  textOnly?: boolean;
  suppressQuestionTool: boolean;
  ToolRendererComponent: React.ComponentType<ToolRendererProps>;
  toolRenderers?: Record<string, React.ComponentType<CustomToolRendererProps>>;
}) {
  countRender("AssistantParts");
  const parts = useMemo(
    () => normalizeAssistantToolParts(msg.parts ?? []) as unknown[],
    [msg.parts],
  );
  const turnActions = useTurnActions();
  const retryTitle =
    (retryPromptId && turnActions?.retryTitle?.(retryPromptId)) || null;
  const retry = retryPromptId ? turnActions?.retry : undefined;
  // Rolling back to the version before the last update: on the last turn's error only, like Retry.
  const rollback = retryPromptId ? turnActions?.rollback : undefined;

  const shownPictures = (msg.metadata as { shownPictures?: unknown } | undefined)?.shownPictures;
  const writing = isLast && isStreaming;
  const pictures = useMemo(() => ({ shown: shownPicturesOf(shownPictures), writing }), [shownPictures, writing]);

  const { elements } = useMemo(() => {
    const elems: React.ReactNode[] = [];
    const taskPartIds = new Set(
      parts
        .filter(
          (p): p is ToolPartBase =>
            isV5ToolPart(p) &&
            (p.type === "tool-Task" || p.type === "tool-Agent") &&
            typeof p.toolCallId === "string",
        )
        .map((p) => p.toolCallId!),
    );
    const nestedToolsMap = new Map<string, ToolPartBase[]>();
    const nestedToolIds = new Set<string>();

    for (const part of parts) {
      if (!isV5ToolPart(part)) continue;
      if (part.type === "tool-TaskOutput") continue;
      if (!part.toolCallId || !part.toolCallId.includes(":")) continue;
      const parentId = part.toolCallId.split(":")[0];
      if (!taskPartIds.has(parentId)) continue;
      if (!nestedToolsMap.has(parentId)) {
        nestedToolsMap.set(parentId, []);
      }
      nestedToolsMap.get(parentId)!.push(part);
      nestedToolIds.add(part.toolCallId);
    }

    let i = 0;
    while (i < parts.length) {
      const part = parts[i]!;

      if (isV5ToolPart(part) && part.type === "tool-TaskOutput") {
        i++;
        continue;
      }

      if (isRecord(part) && part.type === "data-applet-pending") {
        elems.push(<section className="mousse-applet mousse-applet-pending" key={`${msg.id}-applet-pending-${i}`} role="status" aria-label="Generating applet"><span className="mousse-applet-name">Generating applet…</span></section>);
        i++;
        continue;
      }
      if (isAppletPart(part)) {
        elems.push(<AppletCard key={`${msg.id}-applet-${part.data.revisionId}`} reference={part.data} />);
        i++;
        continue;
      }
      if (isHandedFilesPart(part)) {
        elems.push(<HandedFileChips key={`${msg.id}-handed-files`} files={part.data} messageId={part.id ?? msg.id} />);
        i++;
        continue;
      }
      if (isPermissionRequestPart(part)) {
        elems.push(<PermissionRequestRow key={`${msg.id}-permission`} data={part.data} />);
        i++;
        continue;
      }
      if (isSecretRequestPart(part)) {
        elems.push(<SecretRequestInline key={`${msg.id}-secret`} request={part.data} />);
        i++;
        continue;
      }

      if (isTextPart(part)) {
        const text = part.text;
        if (text) {
          elems.push(
            <div
              key={`${msg.id}-text-${i}`}
              className="group/assistant-text text-[16px]"
              data-find-text
              data-message-id={msg.id}
              data-part-index={i}
              data-read-aloud-key={readAloudKey}
              data-read-aloud-alias={`message:${msg.id}`}
            >
              <ReplyImageMessage.Provider value={msg.id}>
              <ReplyPictures.Provider value={pictures}>
                <LiveMarkdown
                  messageId={msg.id}
                  images={THREAD_IMAGES}
                  content={text}
                  className="leading-relaxed [&_p]:leading-relaxed"
                  streaming={isLast && isStreaming}
                  // Text followed by a tool call or more text is finished: it shows whole.
                  paced={isLast && isStreaming && !parts.slice(i + 1).some((later) => isTextPart(later) || isV5ToolPart(later))}
                />
              </ReplyPictures.Provider>
              </ReplyImageMessage.Provider>
            </div>,
          );
        }
        i++;
        continue;
      }

      if (isErrorPart(part)) {
        elems.push(
          <ErrorMessage
            key={`${msg.id}-error-${i}`}
            title={part.title}
            message={part.message}
            action={errorAction(part.code)}
            rollback={rollback && offersRollback(part.code) ? rollback : undefined}
            onRetry={
              retry && retryPromptId && retryTitle !== null
                ? () => retry(retryPromptId)
                : undefined
            }
            retryTitle={retryTitle ?? undefined}
          />,
        );
        i++;
        continue;
      }

      if (isV5ToolPart(part)) {
        if (textOnly) {
          i++;
          continue;
        }
        if (suppressQuestionTool && part.type === "tool-Question") {
          i++;
          continue;
        }
        if (part.toolCallId && nestedToolIds.has(part.toolCallId)) {
          i++;
          continue;
        }

        const chatStreamingStatus =
          isLast && isStreaming ? "streaming" : undefined;
        const toolCallId = part.toolCallId;
        const nestedTools =
          (part.type === "tool-Task" || part.type === "tool-Agent") &&
          toolCallId
            ? nestedToolsMap.get(toolCallId) || []
            : undefined;
        elems.push(
          <ToolRendererComponent
            key={part.toolCallId ?? `${msg.id}-tool-${i}`}
            part={part}
            nestedTools={nestedTools}
            chatStatus={chatStreamingStatus}
            toolRenderers={toolRenderers}
          />,
        );
        i++;
        continue;
      }

      i++;
    }

    return { elements: elems };
  }, [
    parts,
    msg.id,
    pictures,
    isLast,
    isStreaming,
    retryPromptId,
    readAloudKey,
    textOnly,
    retry,
    retryTitle,
    rollback,
    suppressQuestionTool,
    ToolRendererComponent,
    toolRenderers,
  ]);

  if (isThreadNotice(msg)) {
    const share = (msg.metadata as { secretShare?: { shareId: string; names: string[] } } | undefined)?.secretShare;
    if (share) return <SecretShareChip shareId={share.shareId} names={share.names} />;
    return <ThreadNotice text={parts.filter(isTextPart).map((part) => part.text).join('')} />;
  }
  const handoff = (msg.metadata as { contextHandoff?: HandoffMarker } | undefined)?.contextHandoff;
  if (handoff) return <ContextHandoffMarker handoff={handoff} text={parts.filter(isTextPart).map((part) => part.text).join('')} />;
  if ((msg.metadata as { contextCleared?: boolean } | undefined)?.contextCleared)
    return <ContextClearedDivider text={parts.filter(isTextPart).map((part) => part.text).join('') || 'Context cleared'} />;
  const providerRetry = (msg.metadata as { providerRetry?: ProviderRetryState } | undefined)?.providerRetry;
  if (providerRetry) return <ProviderRetryRow text={parts.filter(isTextPart).map((part) => part.text).join('')} state={providerRetry} />;
  const compactionMetadata = msg.metadata as CompactionMetadata | undefined;
  if (compactionMetadata?.compaction) {
    const text = parts.filter(isTextPart).map((part) => part.text).join('');
    return <CompactionRow text={text} metadata={compactionMetadata} />;
  }
  // A scheduled job's result appended here links to the thread where its turn ran.
  const scheduledRun = (msg.metadata as { scheduledRun?: { threadId?: unknown } } | undefined)?.scheduledRun;
  if (typeof scheduledRun?.threadId === "string") {
    const runThreadId = scheduledRun.threadId;
    return (
      <div className="group/assistant-turn flex flex-col gap-3">
        {elements}
        <button
          type="button"
          className="an-md-link self-start text-sm hover:underline underline-offset-2 text-an-primary-color"
          onClick={() => void openThread(runThreadId)}
        >
          Open the scheduled run
        </button>
      </div>
    );
  }
  if (elements.length > 1) {
    return (
      <div className="group/assistant-turn flex flex-col gap-3">{elements}</div>
    );
  }

  return <div className="group/assistant-turn">{elements}</div>;
});
