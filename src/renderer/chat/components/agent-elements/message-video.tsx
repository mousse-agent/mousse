import { useEffect, useRef, useState, type DragEventHandler, type ReactNode, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { isQualifiedId } from "../../../../shared/threadRef";
import { fileNameOf } from "../../../components/bots/imageSources";
import { Modal } from "../../../components/ui/Modal";
import { Play } from "../../../lib/icons";
import { useNearViewport } from "../../../lib/nearViewport";
import { classifyLink, openFileInPanel } from "../../../utils/chatLinks";
import { fileLocation, isAbsolutePath } from "../../../utils/filesBrowse";
import { viewKindForPath } from "../../../utils/fileEditor";
import { attachmentFailureText, attachmentPlaybackText, isRemoteAttachment, noteAttachmentCopied, threadComputerName, useAttachmentCopies } from "./remote-attachments";
import "./message-video.css";

export type MessageVideoSource = { path: string; filename: string };

const VIDEO_PATHS = /\[[^\]\n]+\]\(\s*(<[^>\n]+>|[^)\n]+)\)|`([^`\n]+)`|(?:^|[\s(])((?:[a-z]:[\\/]|[/\\]|[.\w-]+[\\/])[^\s"'`<>()]+)/gi;

function videoSource(candidate: string): MessageVideoSource | undefined {
  const link = classifyLink(candidate.trim().replace(/^<|>$/g, "").replace(/[.,!?]+$/, ""));
  if ((link.kind === "file" || link.kind === "relative-file") && viewKindForPath(link.path) === "video") {
    return { path: link.path, filename: fileNameOf(link.path) };
  }
}

/** Videos named as files in a prompt, including a path pasted without an attachment. */
export function promptVideos(text: string): MessageVideoSource[] {
  const paths = new Map<string, MessageVideoSource>();
  for (const line of text.split(/\r?\n/)) {
    const value = line.trim();
    const listed = [...value.matchAll(VIDEO_PATHS)]
      .map(([, markdown, code, bare]) => videoSource(markdown ?? code ?? bare!))
      .filter((video) => video !== undefined);
    // Only treat the line as one path with spaces when it doesn't list several videos.
    const single = listed.length <= 1 && (isAbsolutePath(value) || !/\s/.test(value)) ? videoSource(value) : undefined;
    for (const video of single ? [single] : listed) paths.set(video.path, video);
  }
  return [...paths.values()];
}

type VideoThumbnailScope = "workspace" | "file";

type VideoStream = {
  /** The streaming URL; null when it couldn't be opened (or a thumbnail has no copy here yet), undefined while it opens. */
  url: string | null | undefined;
  /** Why a video of another computer's thread couldn't be opened, in plain words. */
  failure?: string;
};

/**
 * Keeps a streaming handle only while its thumbnail or player needs it. A video in the attachment folder of another
 * computer's thread is copied here whole when its player opens and streamed from the copy; its thumbnail shows only
 * from a copy already here.
 */
function useVideoStream(path: string | null, threadId: string | null, thumbnailScope?: VideoThumbnailScope, filename?: string): VideoStream | null {
  const [result, setResult] = useState<{ path: string; threadId: string | null; thumbnailScope?: VideoThumbnailScope; url: string | null; failure?: string }>();
  const remote = path !== null && isRemoteAttachment(threadId, path);
  const copies = useAttachmentCopies();
  // A thumbnail waiting for a copy looks again once a file is copied here.
  const copied = remote && thumbnailScope ? copies : 0;
  useEffect(() => {
    if (!path) return;
    const fs = window.mousse?.fs;
    if (!fs?.openMediaUrl) return;
    let cancelled = false;
    let url: string | undefined;
    const release = (handle: string) => { void fs.releaseMediaUrl(handle).catch(() => {}); };
    let opened: Promise<{ url: string } | null>;
    if (remote) {
      const attachedFileMedia = window.mousse.threads?.attachedFileMedia;
      if (!attachedFileMedia) return;
      opened = attachedFileMedia(threadId!, path, Boolean(thumbnailScope)).then((media) => {
        if (media && !thumbnailScope) noteAttachmentCopied();
        return media;
      });
    } else {
      // Pasted paths can only request an automatic thumbnail inside the thread's folder.
      // Opening a local video can also read from its own folder.
      const target = isQualifiedId(threadId) || thumbnailScope === "workspace" ? { path } : fileLocation(path);
      opened = fs.openMediaUrl(target.path, undefined, threadId, target.root, false, Boolean(thumbnailScope));
    }
    void opened.then((media) => {
      if (cancelled) {
        if (media) release(media.url);
      } else {
        url = media?.url;
        setResult({ path, threadId, thumbnailScope, url: media?.url ?? null });
      }
    }, (error: unknown) => {
      if (cancelled) return;
      const failure = remote && !thumbnailScope ? attachmentFailureText(error, filename ?? fileNameOf(path), threadComputerName(threadId)) : undefined;
      setResult({ path, threadId, thumbnailScope, url: null, ...(failure ? { failure } : {}) });
    });
    return () => {
      cancelled = true;
      if (url) {
        release(url);
        setResult((current) => current?.url === url ? undefined : current);
      }
    };
  }, [path, threadId, thumbnailScope, remote, copied, filename]);
  if (!path || typeof window === "undefined" || !window.mousse?.fs?.openMediaUrl) return null;
  if (remote && !window.mousse.threads?.attachedFileMedia) return null;
  return result && result.path === path && result.threadId === threadId && result.thumbnailScope === thumbnailScope
    ? { url: result.url, ...(result.failure ? { failure: result.failure } : {}) }
    : { url: undefined };
}

export function MessageVideoTile({ video, threadId = null, thumbnailScope, title, onOpen, onDragStart }: {
  video: MessageVideoSource | { filename: string; url: string };
  threadId?: string | null;
  thumbnailScope?: VideoThumbnailScope;
  /** The tooltip, in place of the name. */
  title?: string;
  onOpen: () => void;
  onDragStart?: DragEventHandler<HTMLButtonElement>;
}) {
  const [button, setButton] = useState<HTMLButtonElement | null>(null);
  const near = useNearViewport(button, 0);
  const [frameReady, setFrameReady] = useState(false);
  const [finished, setFinished] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const scope = thumbnailScope && isQualifiedId(threadId) ? "workspace" : thumbnailScope;
  const stream = useVideoStream(near && !finished && scope && "path" in video ? video.path : null, threadId, scope);
  const url = "url" in video ? (near && !finished ? video.url : null) : stream?.url;

  const keepFrame = ({ currentTarget }: SyntheticEvent<HTMLVideoElement>) => {
    const context = canvas.current?.getContext("2d");
    if (context && currentTarget.videoWidth && currentTarget.videoHeight) {
      const scale = Math.min(368 / currentTarget.videoWidth, 240 / currentTarget.videoHeight, 1);
      context.canvas.width = Math.max(1, Math.round(currentTarget.videoWidth * scale));
      context.canvas.height = Math.max(1, Math.round(currentTarget.videoHeight * scale));
      context.drawImage(currentTarget, 0, 0, context.canvas.width, context.canvas.height);
      setFrameReady(true);
    }
    setFinished(true);
  };

  return (
    <button
      ref={setButton}
      type="button"
      className="chat-video-tile rounded-an-message"
      aria-label={`Preview ${video.filename}`}
      title={title ?? video.filename}
      onClick={onOpen}
      draggable={Boolean(onDragStart)}
      onDragStart={onDragStart}
    >
      <span className="chat-video-frame rounded-an-message-inner" aria-hidden="true">
        <canvas ref={canvas} hidden={!frameReady} />
        {url && <video src={url} preload="auto" muted playsInline onLoadedData={keepFrame} onError={() => setFinished(true)} />}
        <span className="chat-video-play"><Play size={18} /></span>
      </span>
      <span className="chat-video-filename">{video.filename}</span>
    </button>
  );
}

export function MessageVideoModal({ video, threadId, onClose }: {
  video: MessageVideoSource;
  threadId: string | null;
  onClose: () => void;
}) {
  const stream = useVideoStream(video.path, threadId, undefined, video.filename);
  // A copy of another computer's attachment has no place in Files there; its failure says what to do instead.
  const remote = isRemoteAttachment(threadId, video.path);
  return (
    <VideoPlayerModal
      filename={video.filename}
      url={stream === null ? null : stream.url}
      failure={stream?.failure ?? (remote ? attachmentPlaybackText(video.filename, threadComputerName(threadId)) : undefined)}
      onClose={onClose}
      onOpenInFiles={remote ? undefined : () => {
        onClose();
        openFileInPanel({ path: video.path, threadId: threadId ?? undefined });
      }}
    />
  );
}

export function VideoPlayerModal({ filename, url, failure, notice, footer, onClose, onOpenInFiles }: {
  filename: string;
  url: string | null | undefined;
  /** What to say when it can't be opened or played, in place of the plain notice. */
  failure?: string;
  /** Actions under the player (Save as… of a file of another computer's thread). */
  /** A line above the player (a handed file that changed since it was handed over). */
  notice?: string;
  footer?: ReactNode;
  onClose: () => void;
  onOpenInFiles?: () => void;
}) {
  const [failed, setFailed] = useState(false);
  return createPortal(
    <Modal open title={filename} className="chat-video-modal" onClose={onClose} footer={footer}>
      {notice && <p className="handed-file-viewer-state">{notice}</p>}
      {failed || url === null ? (
        <div className="chat-video-status">
          <p role="status">{failure || "This video couldn’t be played."}</p>
          {onOpenInFiles && <button type="button" className="settings-btn" onClick={onOpenInFiles}>Open in Files</button>}
        </div>
      ) : url ? (
        <video
          aria-label={filename}
          src={url}
          controls
          playsInline
          preload="metadata"
          tabIndex={0}
          onError={() => setFailed(true)}
        />
      ) : <p className="chat-video-status" role="status">Loading video…</p>}
    </Modal>,
    document.body,
  );
}
