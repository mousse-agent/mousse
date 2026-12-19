import { localImagePath } from "../../../../shared/replyImages";
import { pictureUrl, resetRemotePictures, usePicture, type PictureStamp } from "../../../lib/remotePictures";
import type { PictureLoad } from "../../../lib/pictureLoad";

/**
 * Pictures a reply of another computer's thread shows by a file's path. That computer reads the file
 * (`thread.replyImage`) and hands it over only when the reply names it; each picture's state is kept for the window
 * (`remotePictures.ts`), with why it can't be shown when it can't.
 */

/**
 * A picture is kept by the file it names, not by how `src` spells it: the Markdown renderer hands over
 * `C:%5Cshots%5Cpage.png` where the reply's text (and so the thread's preview) has `C:\shots\page.png`.
 */
const keyOf = (threadId: string, messageId: string, src: string) => `thread\n${threadId}\n${messageId}\n${localImagePath(src) ?? src}`;

const reader = (threadId: string, messageId: string, src: string) => () => window.mousse.threads.replyImage(threadId, messageId, src);

/**
 * Whether a picture shown before changed on that computer: one byte asked for, the file read again only when its size
 * or write time differs (or that computer gives no write time). A picture from the web is never checked again.
 */
const check = (threadId: string, messageId: string, src: string) => (known?: PictureStamp) =>
  window.mousse.threads.replyImage(threadId, messageId, src, known);

/** The picture of `src` in the reply `messageId` of the thread, once read. */
export function replyImageUrl(threadId: string, messageId: string, src: string): string | undefined {
  return pictureUrl(keyOf(threadId, messageId, src));
}

/**
 * The picture of `src` in a reply of another computer's thread, read once it is `near` the view, and checked again
 * when it comes near a view drawn after it was shown (its thread opened again, or scrolled back to).
 */
export function useReplyImage(threadId: string, messageId: string, src: string, near = true): PictureLoad {
  return usePicture(keyOf(threadId, messageId, src), reader(threadId, messageId, src), near, check(threadId, messageId, src));
}

/** Forgets the pictures read so far. Tests start clean. */
export function resetReplyImages(): void {
  resetRemotePictures();
}
