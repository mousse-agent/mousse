import { createContext, useContext } from "react";
import { botFileImageUrl, useFileImage } from "../../../components/bots/BotImages";
import { botImageSource, fileNameOf } from "../../../components/bots/imageSources";
import { safeMarkdownUrl } from "../../../utils/chatLinks";
import { isQualifiedId, parseQualifiedId } from "../../../../shared/threadRef";
import { UNKNOWN_COMPUTER_NAME, useComputer } from "../../../lib/computers";
import { pictureFailureLine } from "../../../lib/pictureLoad";
import { PictureNotShown } from "./picture-not-shown";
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
 * become a picture, never SVG. A `data:` image of those types shows as it is, and a web image as it did before.
 * Anything else shows its alt text, marked as not shown.
 */
export function ThreadMarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const threadId = useContext(ReplyImageThread);
  const messageId = useContext(ReplyImageMessage);
  const source = botImageSource(src);
  if (source.kind === "file") {
    if (!isQualifiedId(threadId)) return <ThreadFileImage path={source.path} alt={alt} />;
    if (src && messageId) return <RemoteReplyImage threadId={threadId} messageId={messageId} src={src} path={source.path} alt={alt} />;
    return <NotShown label={alt?.trim() || fileNameOf(source.path)} title={source.path} />;
  }
  if (source.kind === "data") return <MessageImage src={source.url} alt={alt} />;
  if (source.kind === "link") {
    const url = safeMarkdownUrl(source.url);
    if (url) return <MessageImage src={url} alt={alt} />;
  }
  return <NotShown label={alt} />;
}

function ThreadFileImage({ path, alt }: { path: string; alt?: string }) {
  const image = useFileImage(path);
  const label = alt?.trim() || fileNameOf(path);
  if (image?.url) return <MessageImage src={image.url} alt={label} title={path} />;
  if (image?.failed) return <NotShown label={label} title={path} />;
  return null;
}

function RemoteReplyImage({ threadId, messageId, src, path, alt }: { threadId: string; messageId: string; src: string; path: string; alt?: string }) {
  const image = useReplyImage(threadId, messageId, src);
  const computer = useComputer(parseQualifiedId(threadId)?.node)?.name ?? UNKNOWN_COMPUTER_NAME;
  const label = alt?.trim() || fileNameOf(path);
  if (image.step === "ready") return <MessageImage src={image.url} alt={label} title={path} />;
  if (image.step === "failed") return <NotShown label={label} title={path} why={pictureFailureLine(image.reason, computer)} />;
  return null;
}

const NotShown = PictureNotShown;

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
  return safeMarkdownUrl(src) || null;
}
