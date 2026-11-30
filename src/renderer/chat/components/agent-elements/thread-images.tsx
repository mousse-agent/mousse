import { createContext, useContext, useState } from "react";
import { botFileImageUrl, useFileImage } from "../../../components/bots/BotImages";
import { botImageSource, fileNameOf } from "../../../components/bots/imageSources";
import { safeMarkdownUrl } from "../../../utils/chatLinks";
import { isQualifiedId, parseQualifiedId } from "../../../../shared/threadRef";
import { UNKNOWN_COMPUTER_NAME, useComputer } from "../../../lib/computers";
import { pictureFailureLine, webPictureFailureLine } from "../../../lib/pictureLoad";
import { useWebPicture, webPictureLink, webPictureUrl } from "../../../lib/webPictures";
import { PictureLoading, PictureNotShown, WebPictureNotShown } from "./picture-not-shown";
import { useNearViewport } from "../../../lib/nearViewport";
import type { MarkdownImages } from "./markdown";
import { MessageImage } from "./message-image";
import { replyImageUrl, useReplyImage } from "./remote-reply-images";

/** The thread a transcript shows, for the pictures its replies name by path. */
export const ReplyImageThread = createContext<string | null>(null);
/** The reply a text belongs to: a thread of another computer hands over a picture by the reply that shows it. */
export const ReplyImageMessage = createContext<string | null>(null);

/**
 * Images in a thread's reply. An image file written as a full path or a `file:` URL shows from wherever it is: in a
 * thread of this computer it is read through the Files panel's preview path (`fs.readAsset`); in a thread of another
 * computer that computer reads it, for the reply that shows it (`thread.replyImage`). Only PNG, JPEG, GIF and WebP
 * become a picture, never SVG. A `data:` image of those types shows as it is. A picture from the web (`https:`) is
 * fetched and kept by the thread's computer, for the reply that shows it (`thread.replyImage` again), never by the
 * window; an `http:` one shows as a link. Anything else shows its alt text, marked as not shown.
 */
export function ThreadMarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const threadId = useContext(ReplyImageThread);
  const messageId = useContext(ReplyImageMessage);
  const source = botImageSource(src);
  if (source.kind === "file") {
    if (!isQualifiedId(threadId)) return <ThreadFileImage path={source.path} alt={alt} />;
    if (src && messageId) return <RemoteReplyImage threadId={threadId} messageId={messageId} src={src} path={source.path} alt={alt} />;
    return <PictureNotShown label={alt?.trim() || fileNameOf(source.path)} title={source.path} />;
  }
  if (source.kind === "data") return <MessageImage src={source.url} alt={alt} />;
  if (source.kind === "web" && threadId && messageId) return <ThreadWebImage threadId={threadId} messageId={messageId} src={source.url} alt={alt} />;
  if (source.kind === "web" || source.kind === "link") {
    const url = safeMarkdownUrl(source.url);
    if (url) return <WebPictureNotShown label={alt} href={url} />;
  }
  return <PictureNotShown label={alt} />;
}

/** A picture from the web a reply shows: read from the thread's computer, which fetched and kept it, once near the view. */
function ThreadWebImage({ threadId, messageId, src, alt }: { threadId: string; messageId: string; src: string; alt?: string }) {
  const [box, setBox] = useState<HTMLElement | null>(null);
  const near = useNearViewport(box);
  const image = useWebPicture({ kind: "thread", id: threadId }, messageId, src, () => window.mousse.threads.replyImage(threadId, messageId, src), near);
  const node = isQualifiedId(threadId) ? parseQualifiedId(threadId)?.node : undefined;
  const computer = useComputer(node)?.name ?? UNKNOWN_COMPUTER_NAME;
  const link = webPictureLink(src);
  // Bytes that turned out not to draw say so beside the link, as a picture that could not be read does.
  const [brokenUrl, setBrokenUrl] = useState<string>();
  if (image.step === "ready" && brokenUrl === image.url && link) return <WebPictureNotShown label={alt} href={link} why={webPictureFailureLine("not_picture", computer)} />;
  if (image.step === "ready") return <MessageImage src={image.url} alt={alt} title={src} onError={() => setBrokenUrl(image.url)} />;
  if (image.step === "failed") {
    const why = webPictureFailureLine(image.reason, computer);
    return link ? <WebPictureNotShown label={alt} href={link} why={why} /> : <PictureNotShown label={alt} why={why} />;
  }
  return <PictureLoading label={alt} boxRef={setBox} />;
}

/** An image file of this computer a reply shows: read once near the view; a quiet box says it is coming until then. */
function ThreadFileImage({ path, alt }: { path: string; alt?: string }) {
  const [box, setBox] = useState<HTMLElement | null>(null);
  const near = useNearViewport(box);
  const image = useFileImage(path, near);
  const label = alt?.trim() || fileNameOf(path);
  if (image?.url) return <MessageImage src={image.url} alt={label} title={path} />;
  if (image?.failed) return <PictureNotShown label={label} title={path} />;
  return <PictureLoading label={label} boxRef={setBox} />;
}

/** An image file of another computer's thread a reply shows: read from there once near the view. */
function RemoteReplyImage({ threadId, messageId, src, path, alt }: { threadId: string; messageId: string; src: string; path: string; alt?: string }) {
  const [box, setBox] = useState<HTMLElement | null>(null);
  const near = useNearViewport(box);
  const image = useReplyImage(threadId, messageId, src, near);
  const computer = useComputer(parseQualifiedId(threadId)?.node)?.name ?? UNKNOWN_COMPUTER_NAME;
  const label = alt?.trim() || fileNameOf(path);
  if (image.step === "ready") return <MessageImage src={image.url} alt={label} title={path} />;
  if (image.step === "failed") return <PictureNotShown label={label} title={path} why={pictureFailureLine(image.reason, computer)} />;
  return <PictureLoading label={label} boxRef={setBox} />;
}

/** A thread's image rule (`MarkdownImages`), kept at module scope so its parsed blocks stay cached. */
export const THREAD_IMAGES: MarkdownImages = { Image: ThreadMarkdownImage };

/**
 * What an image's `src` in a reply opens as in the thread's preview: a file's picture once read, else the URL. A
 * picture of another computer's thread is found by the reply that shows it.
 */
export function threadImageUrl(src: string, messageId?: string, threadId?: string | null): string | null | undefined {
  const source = botImageSource(src);
  if (source.kind === "file") {
    if (!isQualifiedId(threadId)) return botFileImageUrl(source.path);
    return messageId ? replyImageUrl(threadId, messageId, src) : undefined;
  }
  if (source.kind === "data") return source.url;
  // A picture from the web opens as the bytes its thread's computer handed over, once they are here.
  if (source.kind === "web") return messageId && threadId ? webPictureUrl({ kind: "thread", id: threadId }, messageId, src) : undefined;
  return null;
}
