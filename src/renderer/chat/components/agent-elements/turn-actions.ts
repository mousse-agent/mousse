import { createContext, useContext } from "react";
import { imagesNotSentLine, withAllImageBytes } from "../../../lib/messageImages";
import type { ReviewPick } from "../../../lib/modelReviewTargets";

/**
 * Next steps offered on the last turn: Retry after an error, Continue after a
 * stopped run. Both send through the composer's normal send path, so neither is
 * there where nothing can be sent.
 */
export type TurnActions = {
  /** Tooltip for Retry of the prompt with this message id; null when it cannot be sent again. */
  retryTitle?: (promptId: string) => string | null;
  /**
   * Sends the prompt with this message id again, with all its images: one known by name only is fetched first, and
   * when one cannot be, nothing is sent and the reason names it.
   */
  retry?: (promptId: string) => void;
  /**
   * Sends `CONTINUE_INTERRUPTED_TEXT` to the thread after a stopped run. `failed` is called with the reason when the
   * message did not go out (refused, or it never arrived), so the notice can say why and offer Continue again.
   */
  continueRun?: (failed: (reason: string) => void) => void;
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
   * Reply: the message with this id (and these words) becomes the composer's reply, in place of any other, and the
   * composer takes focus. Absent where nothing can be sent (a thread only watched).
   */
  reply?: (target: { messageId: string; text: string }) => void;
  /**
   * Review with…: `pick`'s model and account become the composer's review target, anchored at the reply with this id
   * (issue #3456). Absent where the thread offers no direct reviews.
   */
  reviewWith?: (target: { messageId: string; text: string }, pick: ReviewPick) => void;
  /**
   * Loads the page of messages before the loaded ones (a long thread opens at its newest), for a reply's quote whose
   * message is older; resolves false when there is none. Absent where the transcript is always whole.
   */
  loadEarlier?: () => Promise<boolean>;
  /**
   * Sends an edited version of the prompt with this message id (turn `turnId`): the conversation continues from
   * before that turn on a new branch, and the original stays a version to switch back to.
   */
  editPrompt?: (promptId: string, turnId: string, text: string) => Promise<void>;
  /**
   * "Roll back to <version>" beside a failed turn's error: present while the thread's provider offers an earlier
   * version Mousse can roll back to itself.
   */
  rollback?: RollbackAction;
};

/** Rolls back to the version Mousse kept; resolves when that ended, having said how it went. */
export type RollbackAction = {
  /** The button's text, the version in it ("Roll back to v2.1.3"). */
  label: string;
  /** Tooltip and accessible name. */
  title: string;
  run: () => Promise<void>;
};

export const TurnActionsContext = createContext<TurnActions | null>(null);

export function useTurnActions(): TurnActions | null {
  return useContext(TurnActionsContext);
}

type RetryImage = { name?: string; data?: string };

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
  fetchImage,
  retryFailed,
}: {
  prompt: (promptId: string) => { content: string; images?: Image[] } | undefined;
  send: (content: string, images?: Image[]) => void;
  /** Sends Continue's message; `failed` as for `TurnActions.continueRun`. Without it, Continue goes through `send`. */
  sendContinuation?: (content: string, failed: (reason: string) => void) => void;
  /** Sends the continuation of run `runId`, acknowledged (`TurnActions.continueUncertain`). */
  continueRunOf?: (runId: string, failed: (reason: string) => void) => void;
  forkFrom?: (turnId: string) => void;
  editPrompt?: TurnActions["editPrompt"];
  /**
   * Fetches image `index` of the prompt with this message id when it came by name only (an older or large image, a
   * thread of another computer), so Retry sends it again. Without it, such an image cannot go out again.
   */
  fetchImage?: (promptId: string, index: number) => Promise<{ data: string }>;
  /** Says why Retry sent nothing: an image of the prompt could not be fetched. */
  retryFailed?: (reason: string) => void;
}): TurnActions & Required<Pick<TurnActions, "retryTitle" | "retry" | "continueRun">> {
  // Prompts whose images Retry is fetching: a second press meanwhile sends nothing more.
  const retrying = new Set<string>();
  return {
    ...(forkFrom ? { forkFrom } : {}),
    ...(editPrompt ? { editPrompt } : {}),
    ...(continueRunOf ? { continueUncertain: continueRunOf } : {}),
    retryTitle: (promptId) => {
      const message = prompt(promptId);
      if (!message || !(message.content || message.images?.length)) return null;
      return "Retry";
    },
    retry: (promptId) => {
      const message = prompt(promptId);
      if (!message) return;
      const images = message.images ?? [];
      if (images.every((image) => image.data)) {
        send(message.content, images.length ? images : undefined);
        return;
      }
      if (retrying.has(promptId)) return;
      retrying.add(promptId);
      const fetch = (index: number) => (fetchImage ? fetchImage(promptId, index) : Promise.reject(new Error("No way to fetch the image.")));
      void withAllImageBytes(images, fetch)
        .then(({ images: whole, missing }) => {
          if (missing.length) retryFailed?.(imagesNotSentLine(missing));
          else send(message.content, whole);
        })
        .finally(() => retrying.delete(promptId));
    },
    continueRun: (failed) => (sendContinuation ? sendContinuation(CONTINUE_INTERRUPTED_TEXT, failed) : send(CONTINUE_INTERRUPTED_TEXT)),
  };
}
