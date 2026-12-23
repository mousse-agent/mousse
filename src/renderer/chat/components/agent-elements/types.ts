import type React from "react";
import type { UIMessage, ChatStatus } from "ai";
import type {
  QuestionAnswer,
  QuestionConfig,
} from "./question/question-prompt";
import type { SuggestionItem } from "./input/suggestions";

export type InputSuggestions =
  | SuggestionItem[]
  | {
      items: SuggestionItem[];
      className?: string;
      itemClassName?: string;
    };

/** Per-element CSS class overrides */
export type ChatClassNames = {
  root: string;
  userMessage: string;
  inputBar: string;
};

/** Props passed to custom tool renderer components */
export type CustomToolRendererProps = {
  name: string;
  input: Record<string, unknown>;
  output: unknown | undefined;
  status: "pending" | "streaming" | "success" | "error";
};

/** Component slot overrides */
export type ChatSlots = {
  InputBar: React.ComponentType<{
    onSend: (message: { role: "user"; content: string }) => void;
    status: ChatStatus;
    onStop: () => void;
    [key: string]: unknown;
  }>;
  UserMessage: React.ComponentType<{
    message: UIMessage;
    className?: string;
  }>;
  ToolRenderer: React.ComponentType<{
    part: {
      type: string;
      toolCallId?: string;
      state?: string;
      input?: unknown;
      output?: unknown;
      result?: unknown;
    };
    nestedTools?: {
      type: string;
      toolCallId?: string;
      state?: string;
      input?: unknown;
      output?: unknown;
      result?: unknown;
    }[];
    chatStatus?: string;
    toolRenderers?: Record<
      string,
      React.ComponentType<CustomToolRendererProps>
    >;
  }>;
};

/**
 * A run whose prompt opens a new turn in the transcript (`TurnState.opensTurn`), while its user message
 * is still being set up and saved.
 */
export type OpeningTurn = {
  runId: string;
  startedAt?: string;
};

/** Props for the <AgentChat> drop-in component */
export type AgentChatProps = {
  messages: UIMessage[];
  onSend: (message: { role: "user"; content: string }) => void;
  status: ChatStatus;
  onStop: () => void;
  error?: Error;
  /** Active run opening a new transcript turn whose prompt may not be saved yet. */
  openingTurn?: OpeningTurn | null;
  /** When an optimistically starting empty thread began, before the daemon reports a turn state. */
  startingSince?: string;
  /** The queued message the daemon took for the turn now starting, until its saved prompt shows (`MessageList`). */
  openingPrompt?: UIMessage | null;

  classNames?: Partial<ChatClassNames>;
  /** The composer comes from the host: `InputBar` is required. */
  slots: Pick<ChatSlots, "InputBar"> & Partial<ChatSlots>;
  toolRenderers?: Record<string, React.ComponentType<CustomToolRendererProps>>;

  /** Attachment configuration */
  attachments?: {
    onAttach?: () => void;
    images?: { id: string; filename: string; url: string; size?: number }[];
    files?: { id: string; filename: string; size?: number }[];
    onRemoveImage?: (id: string) => void;
    onRemoveFile?: (id: string) => void;
    onPaste?: (e: React.ClipboardEvent) => void;
    isDragOver?: boolean;
  };

  /** Show copy toolbar on text turns */
  lastTurnNotice?: React.ReactNode;
  /** Drawn after the last turn (the thread's queued messages). */
  afterTurns?: React.ReactNode;
  /** Drawn above the first turn, once the transcript has one (a side chat's fork line). */
  beforeTurns?: React.ReactNode;
  showCopyToolbar?: boolean;

  /**
   * Where to position the scroll container on initial mount.
   * - "bottom" (default): classic chat behavior, pinned to the latest message.
   * - "top": start from the top of the conversation — useful for static demos
   *   or read-only transcripts where the user should read top-to-bottom.
   */
  initialScrollBehavior?: "bottom" | "top";

  /**
   * When true (default) clicking an attached image opens a fullscreen
   * lightbox preview. Set to false to render images as plain thumbnails
   * (no click handler, no portal). Applies to both staged input attachments
   * and images inside user messages.
   */
  enableImagePreview?: boolean;

  /**
   * When true, Ctrl/Cmd+F opens a find bar over the transcript. Off by
   * default so a chat embedded somewhere else does not take the shortcut.
   */
  enableFind?: boolean;

  /** The thread shown: what the person opens in its transcript is kept for it while the app runs. */
  threadId?: string | null;

  suggestions?: InputSuggestions;

  emptyStatePosition?: "default" | "center";
  emptySuggestionsPlacement?: "input" | "empty" | "both";
  emptySuggestionsPosition?: "top" | "bottom";

  questionTool?: {
    submitLabel?: string;
    skipLabel?: string;
    allowSkip?: boolean;
    onAnswer?: (payload: {
      toolCallId?: string;
      question: QuestionConfig;
      answer: QuestionAnswer;
    }) => void;
  };

  className?: string;
  style?: React.CSSProperties;
};
