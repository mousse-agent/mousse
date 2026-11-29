import { createContext, useContext } from "react";

/**
 * Next steps offered on the last turn: Retry after an error, Continue after a
 * stopped run. Both send through the composer's normal send path.
 */
export type TurnActions = {
  /** Tooltip for Retry of the prompt with this message id; null when it cannot be sent again. */
  retryTitle: (promptId: string) => string | null;
  /** Sends the prompt with this message id again. */
  retry: (promptId: string) => void;
  /**
   * Sends `CONTINUE_INTERRUPTED_TEXT` to the thread after a stopped run. `failed` is called with the reason when the
   * message did not go out (refused, or it never arrived), so the notice can say why and offer Continue again.
   */
  continueRun: (failed: (reason: string) => void) => void;
  /**
   * Continues a run a restart left `uncertain` (SPEC §16.4), acknowledging the tools that may have run: the send names
   * the run (`continuationOfRunId`) with `acknowledgeUncertain`. Called only after the person confirmed. `failed` as
   * for `continueRun`.
   */
  continueUncertain?: (runId: string, failed: (reason: string) => void) => void;
  /** Stops the thread's running compaction; the full history stays. */
  stopCompaction?: () => void;
  /** Forks the thread after the finished turn with this `turnId` and opens the fork. */
  forkFrom?: (turnId: string) => void;
  /**
   * Sends an edited version of the prompt with this message id (turn `turnId`): the conversation continues from
   * before that turn on a new branch, and the original stays a version to switch back to.
   */
  editPrompt?: (promptId: string, turnId: string, text: string) => Promise<void>;
};

export const TurnActionsContext = createContext<TurnActions | null>(null);

export function useTurnActions(): TurnActions | null {
  return useContext(TurnActionsContext);
}

type RetryImage = { data?: string };

/**
 * What Continue sends after a stopped run: it says the run was cut off, so the agent finishes that work instead of
 * reading a bare "Continue" as a new request. The provider's own session carries on where it can (a stopped turn
 * leaves it resumable); otherwise the turn starts with the thread's history.
 */
export const CONTINUE_INTERRUPTED_TEXT = "Your last run was interrupted before it finished. Continue that work from where it stopped.";

/**
 * Retry and Continue over a thread's prompts. `prompt` reads a user message by
 * id when asked (not ahead of time, so a streamed token rebuilds nothing);
 * `send` is the composer's send.
 */
export function createTurnActions<Image extends RetryImage>({
  prompt,
  send,
  sendContinuation,
  forkFrom,
  editPrompt,
  continueRunOf,
}: {
  prompt: (promptId: string) => { content: string; images?: Image[] } | undefined;
  send: (content: string, images?: Image[]) => void;
  /** Sends Continue's message; `failed` as for `TurnActions.continueRun`. Without it, Continue goes through `send`. */
  sendContinuation?: (content: string, failed: (reason: string) => void) => void;
  /** Sends the continuation of run `runId`, acknowledged (`TurnActions.continueUncertain`). */
  continueRunOf?: (runId: string, failed: (reason: string) => void) => void;
  forkFrom?: (turnId: string) => void;
  editPrompt?: TurnActions["editPrompt"];
}): TurnActions {
  return {
    ...(forkFrom ? { forkFrom } : {}),
    ...(editPrompt ? { editPrompt } : {}),
    ...(continueRunOf ? { continueUncertain: continueRunOf } : {}),
    retryTitle: (promptId) => {
      const message = prompt(promptId);
      if (!message || !(message.content || message.images?.length)) return null;
      // An image of another computer's thread may be known by name only; it cannot go out again.
      return message.images?.some((image) => !image.data)
        ? "Retry (images not resent)"
        : "Retry";
    },
    retry: (promptId) => {
      const message = prompt(promptId);
      if (!message) return;
      const images = message.images?.filter((image) => image.data);
      send(message.content, images?.length ? images : undefined);
    },
    continueRun: (failed) => (sendContinuation ? sendContinuation(CONTINUE_INTERRUPTED_TEXT, failed) : send(CONTINUE_INTERRUPTED_TEXT)),
  };
}
