import { createContext, useContext, useState, type CSSProperties, type ReactNode, type SyntheticEvent } from "react";
import { botFileImageUrl, useFileImage } from "../../../components/bots/BotImages";
import { botImageSource, fileNameOf } from "../../../components/bots/imageSources";
import { safeMarkdownUrl } from "../../../utils/chatLinks";
import { isQualifiedId, parseQualifiedId } from "../../../../shared/threadRef";
import { UNKNOWN_COMPUTER_NAME, useComputer } from "../../../lib/computers";
import { pictureFailureLine, webPictureFailureLine, type PictureFailure } from "../../../lib/pictureLoad";
import { REPLY_IMAGE_MAX_BYTES } from "../../../../shared/replyImages";
import { useWebPicture, webPictureLink, webPictureUrl } from "../../../lib/webPictures";
import { PictureNotShown, WebPictureNotShown } from "./picture-not-shown";
import { pictureBox } from "../../../../shared/pictureInfo";
import { useNearViewport } from "../../../lib/nearViewport";
import type { MarkdownImages } from "./markdown";
import { MessageImage } from "./message-image";
import { replyImageUrl, useReplyImage } from "./remote-reply-images";

/** The thread a transcript shows, for files its messages name by path. */
export const TranscriptThread = createContext<string | null>(null);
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
  const threadId = useContext(TranscriptThread);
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

/**
 * The most a picture in a reply takes. A thread's message says nothing of its pictures' sizes, so one not shown before
 * keeps a fixed box (`.an-md-picture`) it is fitted into; one shown before in this window keeps the shape it had.
 */
const THREAD_PICTURE_BOUNDS = { maxWidth: 480, maxHeight: 360 };
/** Sizes of pictures shown in replies, kept for this window; past it, the oldest go. */
const KEPT_SIZES = 500;
const shownSizes = new Map<string, { width: number; height: number }>();

/** Notes the size a picture drew at, for the next time its reply is drawn (`usePictureFrame`). */
function rememberSize(key: string, event: SyntheticEvent<HTMLImageElement>): void {
  const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
  if (!width || !height) return;
  shownSizes.delete(key);
  shownSizes.set(key, { width, height });
  if (shownSizes.size > KEPT_SIZES) shownSizes.delete(shownSizes.keys().next().value!);
}

/**
 * One box for a picture of a reply, from the moment it is named: the same while it is read, once it is shown, and if it
 * can't be, so the words around it never move. Its shape is the one the picture had when last shown here, chosen once
 * when the box first draws; a picture that arrives meanwhile is fitted into it.
 */
function usePictureFrame(key: string): { style?: CSSProperties; onLoad(event: SyntheticEvent<HTMLImageElement>): void } {
  const [style] = useState<CSSProperties | undefined>(() => {
    const known = shownSizes.get(key);
    if (!known) return undefined;
    const box = pictureBox(known, THREAD_PICTURE_BOUNDS);
    return { width: box.width, aspectRatio: `${box.width} / ${box.height}` };
  });
  return { style, onLoad: (event) => rememberSize(key, event) };
}

function PictureFrame({ state, style, label, boxRef, children }: { state: "loading" | "shown" | "failed"; style?: CSSProperties; label: string; boxRef?: (element: HTMLElement | null) => void; children?: ReactNode }) {
  const loading = state === "loading";
  return (
    <span
      ref={boxRef}
      className={`an-md-picture is-${state}${style ? " is-sized" : ""}`}
      style={style}
      {...(loading ? { role: "img", "aria-busy": true, "aria-label": `${label} (loading)`, title: label } : {})}
    >
      {children}
    </span>
  );
}

/** A picture from the web a reply shows: read from the thread's computer, which fetched and kept it, once near the view. */
function ThreadWebImage({ threadId, messageId, src, alt }: { threadId: string; messageId: string; src: string; alt?: string }) {
  const [box, setBox] = useState<HTMLElement | null>(null);
  const near = useNearViewport(box);
  const frame = usePictureFrame(`${threadId}\n${messageId}\n${src}`);
  const image = useWebPicture({ kind: "thread", id: threadId }, messageId, src, () => window.mousse.threads.replyImage(threadId, messageId, src), near);
  const node = isQualifiedId(threadId) ? parseQualifiedId(threadId)?.node : undefined;
  const computer = useComputer(node)?.name ?? UNKNOWN_COMPUTER_NAME;
  const link = webPictureLink(src);
  const label = alt?.trim() || "Picture";
  // Bytes that turned out not to draw say so beside the link, as a picture that could not be read does.
  const [brokenUrl, setBrokenUrl] = useState<string>();
  if (image.step === "ready" && brokenUrl === image.url && link) {
    return <PictureFrame state="failed" style={frame.style} label={label}><WebPictureNotShown label={alt} href={link} why={webPictureFailureLine("not_picture", computer)} /></PictureFrame>;
  }
  if (image.step === "ready") {
    return <PictureFrame state="shown" style={frame.style} label={label}><MessageImage framed src={image.url} alt={alt} title={src} onLoad={frame.onLoad} onError={() => setBrokenUrl(image.url)} /></PictureFrame>;
  }
  if (image.step === "failed") {
    const why = webPictureFailureLine(image.reason, computer);
    return <PictureFrame state="failed" style={frame.style} label={label}>{link ? <WebPictureNotShown label={alt} href={link} why={why} /> : <PictureNotShown label={alt} why={why} />}</PictureFrame>;
  }
  return <PictureFrame state="loading" style={frame.style} label={label} boxRef={setBox} />;
}

/** An image file of this computer a reply shows: read once near the view; its box says it is coming until then. */
function ThreadFileImage({ path, alt }: { path: string; alt?: string }) {
  const [box, setBox] = useState<HTMLElement | null>(null);
  const near = useNearViewport(box);
  const frame = usePictureFrame(`file:${path}`);
  const image = useFileImage(path, near);
  const label = alt?.trim() || fileNameOf(path);
  // Bytes that don't draw say so in the same box.
  const [brokenUrl, setBrokenUrl] = useState<string>();
  if (image?.url && brokenUrl !== image.url) {
    return <PictureFrame state="shown" style={frame.style} label={label}><MessageImage framed src={image.url} alt={label} title={path} onLoad={frame.onLoad} onError={() => setBrokenUrl(image.url)} /></PictureFrame>;
  }
  if (image?.failed || image?.url) return <PictureFrame state="failed" style={frame.style} label={label}><PictureNotShown label={label} title={path} /></PictureFrame>;
  return <PictureFrame state="loading" style={frame.style} label={label} boxRef={setBox} />;
}

/**
 * Why a picture file of another computer's thread can't be shown, in a few words. One over the most that computer hands
 * over says so and where it can be seen. An update says which Mousse is too old: that computer's (it can't hand over a
 * picture the reply shows in HTML, or was cut off for its version), or this one's; "Update needed" when that is not known.
 */
function replyPictureFailureLine(reason: PictureFailure, computer: string): string {
  if (reason === "too_large") return `Over ${Math.round(REPLY_IMAGE_MAX_BYTES / (1024 * 1024))} MB: open it on ${computer}`;
  if (reason === "update_there") return `Update Mousse on ${computer} to show it`;
  if (reason === "update_here") return "Update Mousse here to show it";
  return pictureFailureLine(reason, computer);
}

/**
 * An image file of another computer's thread a reply shows: read from there once near the view. Its box is watched in
 * every state, so a shown picture is checked again each time it comes back into view (`useReplyImage`).
 */
function RemoteReplyImage({ threadId, messageId, src, path, alt }: { threadId: string; messageId: string; src: string; path: string; alt?: string }) {
  const [box, setBox] = useState<HTMLElement | null>(null);
  const near = useNearViewport(box);
  // In view itself, no margin, leaving and coming back: a picture scrolled just out of view and back is checked again.
  const inView = useNearViewport(box, 0, true);
  const frame = usePictureFrame(`${threadId}\n${messageId}\n${src}`);
  const image = useReplyImage(threadId, messageId, src, near, inView);
  const computer = useComputer(parseQualifiedId(threadId)?.node)?.name ?? UNKNOWN_COMPUTER_NAME;
  const label = alt?.trim() || fileNameOf(path);
  const [brokenUrl, setBrokenUrl] = useState<string>();
  if (image.step === "ready" && brokenUrl !== image.url) {
    return <PictureFrame state="shown" style={frame.style} label={label} boxRef={setBox}><MessageImage framed src={image.url} alt={label} title={path} onLoad={frame.onLoad} onError={() => setBrokenUrl(image.url)} /></PictureFrame>;
  }
  if (image.step === "ready" || image.step === "failed") {
    const why = image.step === "failed" ? replyPictureFailureLine(image.reason, computer) : undefined;
    return <PictureFrame state="failed" style={frame.style} label={label} boxRef={setBox}><PictureNotShown label={label} title={path} why={why} /></PictureFrame>;
  }
  return <PictureFrame state="loading" style={frame.style} label={label} boxRef={setBox} />;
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
