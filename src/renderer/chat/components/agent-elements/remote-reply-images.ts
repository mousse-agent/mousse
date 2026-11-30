import { useEffect, useState } from "react";
import { SHOWN_IMAGE_TYPES, localImagePath } from "../../../../shared/replyImages";
import { errorText } from '../../../lib/errorText'

/**
 * Pictures a reply of another computer's thread shows by a file's path. That computer reads the file
 * (`thread.replyImage`) and hands it over only when the reply names it; this keeps each picture for the window.
 */

export type ReplyImage = { url?: string; failed?: true };

const images = new Map<string, ReplyImage>();
const loading = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
/** A read that failed for a passing reason (the computer busy or out of reach) is tried again after these waits. */
const RETRY_DELAYS_MS = [1000, 4000];
const retries = new Map<string, { attempt: number; timer?: ReturnType<typeof setTimeout> }>();
/** Answers that will not change on a second try: the reply names no such picture, or that computer can't read it. */
const FINAL = /no such picture|not a picture|too large|Update Mousse|not allowed|refused|view threads only|no such file|outside the thread['’]s folder|That folder holds/i;
/** Reads one computer serves a window at once: the rest wait their turn instead of being refused. */
const AT_ONCE = 2;
let running = 0;
const waiting: Array<() => void> = [];

/**
 * A picture is kept by the file it names, not by how `src` spells it: the Markdown renderer hands over
 * `C:%5Cshots%5Cpage.png` where the reply's text (and so the thread's preview) has `C:\shots\page.png`.
 */
const keyOf = (threadId: string, messageId: string, src: string) => `${threadId}\n${messageId}\n${localImagePath(src) ?? src}`;

/** The picture of `src` in the reply `messageId` of the thread, once read. */
export function replyImageUrl(threadId: string, messageId: string, src: string): string | undefined {
  return images.get(keyOf(threadId, messageId, src))?.url;
}

async function turn<T>(run: () => Promise<T>): Promise<T> {
  if (running >= AT_ONCE) await new Promise<void>((go) => waiting.push(go));
  running += 1;
  try {
    return await run();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

function done(key: string, image: ReplyImage): void {
  images.set(key, image);
  for (const listener of listeners) listener();
}

/** Reads the picture once; a picture already read, or one that can never be read, is not asked for again. */
export function loadReplyImage(threadId: string, messageId: string, src: string): Promise<void> {
  const key = keyOf(threadId, messageId, src);
  const known = images.get(key);
  if (known?.url || (known?.failed && !retries.has(key))) return Promise.resolve();
  const inFlight = loading.get(key);
  if (inFlight) return inFlight;
  const read = turn(() => window.mousse.threads.replyImage(threadId, messageId, src))
    .then((asset) => {
      retries.delete(key);
      if (!SHOWN_IMAGE_TYPES.has(asset.mimeType)) return done(key, { failed: true });
      const bytes = Uint8Array.from(asset.data);
      done(key, { url: URL.createObjectURL(new Blob([bytes.buffer], { type: asset.mimeType })) });
    })
    .catch((error: unknown) => {
      done(key, { failed: true });
      const message = errorText(error);
      if (FINAL.test(message)) retries.delete(key);
      else retryLater(threadId, messageId, src);
    })
    .finally(() => loading.delete(key));
  loading.set(key, read);
  return read;
}

function retryLater(threadId: string, messageId: string, src: string): void {
  const key = keyOf(threadId, messageId, src);
  const retry = retries.get(key) ?? { attempt: 0 };
  if (retry.timer) return;
  if (retry.attempt >= RETRY_DELAYS_MS.length) {
    retries.delete(key);
    return;
  }
  retry.timer = setTimeout(() => {
    retry.timer = undefined;
    retry.attempt += 1;
    void loadReplyImage(threadId, messageId, src);
  }, RETRY_DELAYS_MS[retry.attempt]);
  retries.set(key, retry);
}

/** The picture of `src` in a reply of another computer's thread, read when first shown. */
export function useReplyImage(threadId: string, messageId: string, src: string): ReplyImage | undefined {
  const key = keyOf(threadId, messageId, src);
  const [image, setImage] = useState(() => images.get(key));
  useEffect(() => {
    const update = () => setImage(images.get(key));
    listeners.add(update);
    update();
    void loadReplyImage(threadId, messageId, src);
    return () => {
      listeners.delete(update);
    };
  }, [key, threadId, messageId, src]);
  return image;
}

/** Forgets the pictures read so far. Tests start clean. */
export function resetReplyImages(): void {
  for (const image of images.values()) if (image.url) URL.revokeObjectURL(image.url);
  for (const retry of retries.values()) clearTimeout(retry.timer);
  images.clear();
  loading.clear();
  retries.clear();
  waiting.length = 0;
  running = 0;
}
