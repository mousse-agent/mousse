import { useSyncExternalStore } from "react";
import { fileRemovedText, isThreadAttachmentPath } from "../../../../shared/bridge/threadFiles";
import { computerFailureKind, computerFailureLine } from "../../../../shared/bridge/computerErrors";
import { parseQualifiedId } from "../../../../shared/threadRef";
import { ipcErrorLine } from "../../../lib/errorText";
import { UNKNOWN_COMPUTER_NAME, useComputersStore } from "../../../lib/computers";

/**
 * Files kept in the attachment folder of another computer's thread (pasted into its composer there, or sent with a
 * message from another device). That computer's Files reads only its project folder, so these are copied whole to
 * this computer (`thread.attachedFile`, at most 25 MiB) and played or opened from the copy.
 */

/** Whether `path` in thread `threadId` is a file in that thread's attachment folder on another computer. */
export function isRemoteAttachment(threadId: string | null | undefined, path: string): boolean {
  const ref = parseQualifiedId(threadId);
  return Boolean(ref && isThreadAttachmentPath(ref.id, path));
}

/** The name of the computer thread `threadId` runs on, as this one knows it. */
export function threadComputerName(threadId: string | null | undefined): string {
  const node = parseQualifiedId(threadId)?.node;
  return (node && useComputersStore.getState().byNode[node]?.name) || UNKNOWN_COMPUTER_NAME;
}

/** Whether a file is gone because it was removed on its computer to free space. */
const wasRemoved = (error: unknown): boolean => (error as { details?: { reason?: unknown } } | null)?.details?.reason === "removed";

/** Plain words for a copy that failed: what to do, and on which computer. */
export function attachmentFailureText(error: unknown, filename: string, computer: string): string {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  if (wasRemoved(error)) return fileRemovedText(filename);
  if (code === "file_too_large") return `${filename} is too large to open here. Open it on ${computer}.`;
  if (code === "file_not_found" || code === "file_gone") return `${filename} is no longer on ${computer}.`;
  if (code === "file_refused" || code === "not_attached_file" || code === "path_protected") return `${filename} can’t be opened here. Open it on ${computer}.`;
  if (code === "file_changed") return `${filename} changed on ${computer} while it was being copied. Try again, or open it on ${computer}.`;
  const kind = computerFailureKind(error);
  if (kind) return `${computerFailureLine(kind, computer)}. Try again later, or open ${filename} on ${computer}.`;
  const line = ipcErrorLine(error).replace(/\.$/, "");
  return line ? `${line}. Or open ${filename} on ${computer}.` : `Couldn’t open ${filename}. Open it on ${computer}.`;
}

/**
 * Plain words for a Save as… of a file of another computer's thread that failed. A computer from before Save as… read a
 * file in pieces refuses one over 25 MiB.
 */
export function saveFailureText(error: unknown, filename: string, computer: string): string {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  if (wasRemoved(error)) return fileRemovedText(filename);
  if (code === "file_too_large") return `${filename} is too large to save from ${computer} until Mousse is updated there. Or save it on ${computer}.`;
  if (code === "file_not_found" || code === "file_gone") return `${filename} is no longer on ${computer}.`;
  const kind = computerFailureKind(error);
  if (kind) return `${computerFailureLine(kind, computer)}. Try again later, or save ${filename} on ${computer}.`;
  return ipcErrorLine(error) || `Couldn’t save ${filename}.`;
}

/** Plain words for a copy here that the player couldn't play. */
export function attachmentPlaybackText(filename: string, computer: string): string {
  return `${filename} couldn’t be played here. Open it on ${computer}.`;
}

let copies = 0;
const listeners = new Set<() => void>();

/** A file was just copied here: thumbnails waiting for a copy look again. */
export function noteAttachmentCopied(): void {
  copies += 1;
  for (const listener of listeners) listener();
}

/** Changes each time a file is copied here (`noteAttachmentCopied`). */
export function useAttachmentCopies(): number {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => copies,
  );
}
