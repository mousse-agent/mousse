import { useEffect } from "react";
import { localImagePath } from "../../../../shared/replyImages";
import { checkPicture, lookAgain, pictureUrl, resetRemotePictures, usePicture, type PictureStamp } from "../../../lib/remotePictures";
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
 * or write time differs. A picture from the web is never checked again.
 */
const check = (threadId: string, messageId: string, src: string) => (known: PictureStamp) =>
  window.mousse.threads.replyImage(threadId, messageId, src, known);

/** The picture of `src` in the reply `messageId` of the thread, once read. */
export function replyImageUrl(threadId: string, messageId: string, src: string): string | undefined {
  return pictureUrl(keyOf(threadId, messageId, src));
}

/**
 * The picture of `src` in a reply of another computer's thread, read once it is `near` the view, and checked again
 * (`checkPicture`) each time it comes `inView` once shown: its thread opened again, or scrolled back to.
 */
export function useReplyImage(threadId: string, messageId: string, src: string, near = true, inView = near): PictureLoad {
  const key = keyOf(threadId, messageId, src);
  const state = usePicture(key, reader(threadId, messageId, src), near);
  useEffect(() => { lookAgain(key); }, [key]);
  useEffect(() => {
    // A picture not shown yet is being read, or waits for `near`: nothing to check.
    if (inView) checkPicture(key, check(threadId, messageId, src));
    // The check is the key's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, inView]);
  return state;
}

/** Forgets the pictures read so far. Tests start clean. */
export function resetReplyImages(): void {
  resetRemotePictures();
}
