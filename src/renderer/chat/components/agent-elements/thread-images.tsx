import { createContext, useContext, useState, type ReactNode, type SyntheticEvent } from "react";
import { botImageSource, fileNameOf } from "../../../components/bots/imageSources";
import { safeMarkdownUrl } from "../../../utils/chatLinks";
import { isQualifiedId, parseQualifiedId } from "../../../../shared/threadRef";
import { UNKNOWN_COMPUTER_NAME, useComputer } from "../../../lib/computers";
import { pictureFailureLine, webPictureFailureLine, type PictureFailure } from "../../../lib/pictureLoad";
import { REPLY_IMAGE_MAX_BYTES } from "../../../../shared/replyImages";
import { useWebPicture, webPictureLink, webPictureUrl } from "../../../lib/webPictures";
import { PictureNotShown, WebPictureNotShown } from "./picture-not-shown";
import { IN_LINE_PICTURE_HEIGHT, LIKELY_IN_LINE, pictureFrame, type PictureFrame as Frame } from "../../../lib/pictureFrame";
import { useNearViewport } from "../../../lib/nearViewport";
import { useOwnLine } from "../../../lib/pictureRow";
import type { MarkdownImages } from "./markdown";
import type { ShownPicture } from "../../../../shared/handedFiles";
import type { PictureInfo } from "../../../../shared/pictureInfo";
import { MessageImage } from "./message-image";
import { replyImageUrl, useReplyImage } from "./remote-reply-images";

/** The thread a transcript shows, for files its messages name by path. */
export const TranscriptThread = createContext<string | null>(null);
/** The reply a text belongs to: a thread of another computer hands over a picture by the reply that shows it. */
export const ReplyImageMessage = createContext<string | null>(null);
/** The pictures of the reply a text belongs to, as its computer kept them, and whether the reply is still being written. */
export const ReplyPictures = createContext<{ shown: readonly ShownPicture[]; writing: boolean }>({ shown: [], writing: false });

/**
 * Images in a thread's reply. An image file written as a full path or a `file:` URL shows from wherever it is: the
 * thread's computer, this one or another, reads it for the reply that shows it (`thread.replyImage`), from the copy it
 * kept with the thread, else where the file is. Only PNG, JPEG, GIF and WebP
 * become a picture, never SVG. A `data:` image of those types shows as it is. A picture from the web (`https:`) is
 * fetched and kept by the thread's computer, for the reply that shows it (`thread.replyImage` again), never by the
 * window; an `http:` one shows as a link. Anything else shows its alt text, marked as not shown.
 */
export function ThreadMarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const threadId = useContext(TranscriptThread);
  const messageId = useContext(ReplyImageMessage);
  const source = botImageSource(src);
  if (source.kind === "file") {
    if (src && threadId && messageId) return <ReplyFileImage threadId={threadId} messageId={messageId} src={src} path={source.path} alt={alt} />;
    return <PictureNotShown label={alt?.trim() || fileNameOf(source.path)} title={source.path} />;
  }
  if (source.kind === "data") return <DataImage key={source.url} src={source.url} alt={alt} />;
  if (source.kind === "web" && threadId && messageId) return <ThreadWebImage threadId={threadId} messageId={messageId} src={source.url} alt={alt} />;
  if (source.kind === "web" || source.kind === "link") {
    const url = safeMarkdownUrl(source.url);
    if (url) return <WebPictureNotShown label={alt} href={url} />;
  }
  return <PictureNotShown label={alt} />;
}

/** The most a picture in a reply takes. */
const THREAD_PICTURE_BOUNDS = { maxWidth: 480, maxHeight: 360 };
/** Sizes of pictures shown in replies, kept for this window; past it, the oldest go. */
const KEPT_SIZES = 500;
const shownSizes = new Map<string, PictureSize>();

type PictureSize = Pick<PictureInfo, "width" | "height">;
const sizeOf = (picture?: ShownPicture): PictureSize | undefined => (picture?.width && picture.height ? { width: picture.width, height: picture.height } : undefined);

/** Notes the size a picture drew at, for the next time its reply is drawn (`usePictureFrame`). */
function rememberSize(key: string, size: PictureSize): void {
  shownSizes.delete(key);
  shownSizes.set(key, size);
  if (shownSizes.size > KEPT_SIZES) shownSizes.delete(shownSizes.keys().next().value!);
}

/**
 * One box for a picture of a reply, from the moment it is named: the same while it is read, once it is shown, and if it
 * can't be, so the words around it never move. Its shape is the one its reply says it has (`ReplyPictures`, by `path`),
 * or the one it had when last shown here. One neither knows (a reply from before sizes were kept, a picture from the web)
 * keeps the fixed box once drawn, unless it is tiny or its reply was still being written. `src`, for one from the web: a
 * likely badge waits in its line, and takes a line of its own only if it turns out large.
 */
function usePictureFrame(key: string, { src = "", path }: { src?: string; path?: string } = {}): Frame & { onLoad(event: SyntheticEvent<HTMLImageElement>): void } {
  const reply = useContext(ReplyPictures);
  const [writing] = useState(reply.writing);
  // Chosen for good once the picture is drawn: null is the fixed box.
  const [chosen, setChosen] = useState<PictureSize | null | undefined>(() => shownSizes.get(key));
  const size = chosen === undefined ? sizeOf(reply.shown.find((picture) => picture.path === path)) : chosen ?? undefined;
  const inLine = !size && LIKELY_IN_LINE.test(src);
  return {
    ...pictureFrame(inLine ? "an-md-picture is-in-line" : "an-md-picture", size, THREAD_PICTURE_BOUNDS),
    onLoad({ currentTarget: { naturalWidth: width, naturalHeight: height } }) {
      if (!width || !height) return;
      rememberSize(key, { width, height });
      if (chosen === undefined) setChosen(size ?? (inLine || writing || height <= IN_LINE_PICTURE_HEIGHT ? { width, height } : null));
    },
  };
}

function PictureFrame({ state, frame, label, boxRef, children }: { state: "loading" | "shown" | "failed"; frame: Frame; label: string; boxRef?: (element: HTMLElement | null) => void; children?: ReactNode }) {
  const loading = state === "loading";
  useOwnLine(frame.className);
  return (
    <span
      ref={boxRef}
      className={`${frame.className} is-${state}`}
      style={frame.style}
      {...(loading ? { role: "img", "aria-busy": true, "aria-label": `${label} (loading)`, title: label } : {})}
    >
      {children}
    </span>
  );
}

/** A picture whose bytes the reply itself holds. */
function DataImage({ src, alt }: { src: string; alt?: string }) {
  const frame = usePictureFrame(`${src.length}\n${src.slice(-100)}`);
  return <PictureFrame state="shown" frame={frame} label={alt?.trim() || "Picture"}><MessageImage framed src={src} alt={alt} onLoad={frame.onLoad} /></PictureFrame>;
}

/** A picture from the web a reply shows: read from the thread's computer, which fetched and kept it, once near the view. */
function ThreadWebImage({ threadId, messageId, src, alt }: { threadId: string; messageId: string; src: string; alt?: string }) {
  const [box, setBox] = useState<HTMLElement | null>(null);
  const near = useNearViewport(box);
  const frame = usePictureFrame(`${threadId}\n${messageId}\n${src}`, { src });
  const image = useWebPicture({ kind: "thread", id: threadId }, messageId, src, () => window.mousse.threads.replyImage(threadId, messageId, src), near);
  const node = isQualifiedId(threadId) ? parseQualifiedId(threadId)?.node : undefined;
  const computer = useComputer(node)?.name ?? UNKNOWN_COMPUTER_NAME;
  const link = webPictureLink(src);
  const label = alt?.trim() || "Picture";
  // Bytes that turned out not to draw say so beside the link, as a picture that could not be read does.
  const [brokenUrl, setBrokenUrl] = useState<string>();
  if (image.step === "ready" && brokenUrl === image.url && link) {
    return <PictureFrame state="failed" frame={frame} label={label}><WebPictureNotShown label={alt} href={link} why={webPictureFailureLine("not_picture", computer)} /></PictureFrame>;
  }
  if (image.step === "ready") {
    return <PictureFrame state="shown" frame={frame} label={label}><MessageImage framed src={image.url} alt={alt} title={src} onLoad={frame.onLoad} onError={() => setBrokenUrl(image.url)} /></PictureFrame>;
  }
  if (image.step === "failed") {
    const why = webPictureFailureLine(image.reason, computer);
    return <PictureFrame state="failed" frame={frame} label={label}>{link ? <WebPictureNotShown label={alt} href={link} why={why} /> : <PictureNotShown label={alt} why={why} />}</PictureFrame>;
  }
  return <PictureFrame state="loading" frame={frame} label={label} boxRef={setBox} />;
}

/**
 * Why a picture file a reply shows can't be shown, in a few words. One over the most that computer hands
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
 * An image file a reply shows: read from the thread's computer once near the view. Its box is watched in
 * every state, so a shown picture is checked again each time it comes back into view (`useReplyImage`).
 */
function ReplyFileImage({ threadId, messageId, src, path, alt }: { threadId: string; messageId: string; src: string; path: string; alt?: string }) {
  const [box, setBox] = useState<HTMLElement | null>(null);
  const near = useNearViewport(box);
  // In view itself, no margin, leaving and coming back: a picture scrolled just out of view and back is checked again.
  const inView = useNearViewport(box, 0, true);
  const frame = usePictureFrame(`${threadId}\n${messageId}\n${src}`, { path });
  const image = useReplyImage(threadId, messageId, src, near, inView);
  const computer = useComputer(parseQualifiedId(threadId)?.node)?.name ?? UNKNOWN_COMPUTER_NAME;
  const label = alt?.trim() || fileNameOf(path);
  const [brokenUrl, setBrokenUrl] = useState<string>();
  if (image.step === "ready" && brokenUrl !== image.url) {
    return <PictureFrame state="shown" frame={frame} label={label} boxRef={setBox}><MessageImage framed src={image.url} alt={label} title={path} onLoad={frame.onLoad} onError={() => setBrokenUrl(image.url)} /></PictureFrame>;
  }
  if (image.step === "ready" || image.step === "failed") {
    const why = image.step === "failed" ? replyPictureFailureLine(image.reason, computer) : undefined;
    return <PictureFrame state="failed" frame={frame} label={label} boxRef={setBox}><PictureNotShown label={label} title={path} why={why} /></PictureFrame>;
  }
  return <PictureFrame state="loading" frame={frame} label={label} boxRef={setBox} />;
}

/** A thread's image rule (`MarkdownImages`), kept at module scope so its parsed blocks stay cached. */
export const THREAD_IMAGES: MarkdownImages = { Image: ThreadMarkdownImage };

/**
 * What an image's `src` in a reply opens as in the thread's preview: a file's picture once read, else the URL. A file
 * is found by the reply that shows it.
 */
export function threadImageUrl(src: string, messageId?: string, threadId?: string | null): string | null | undefined {
  const source = botImageSource(src);
  if (source.kind === "file") {
    return messageId && threadId ? replyImageUrl(threadId, messageId, src) : undefined;
  }
  if (source.kind === "data") return source.url;
  // A picture from the web opens as the bytes its thread's computer handed over, once they are here.
  if (source.kind === "web") return messageId && threadId ? webPictureUrl({ kind: "thread", id: threadId }, messageId, src) : undefined;
  return null;
}
