import { useEffect, useRef, useState, type DragEventHandler, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { isQualifiedId } from "../../../../shared/threadRef";
import { fileNameOf } from "../../../components/bots/imageSources";
import { Modal } from "../../../components/ui/Modal";
import { Play } from "../../../lib/icons";
import { useNearViewport } from "../../../lib/nearViewport";
import { classifyLink, openFileInPanel } from "../../../utils/chatLinks";
import { fileLocation, isAbsolutePath } from "../../../utils/filesBrowse";
import { viewKindForPath } from "../../../utils/fileEditor";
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

/** Keeps a streaming handle only while its thumbnail or player needs it. */
function useVideoStream(path: string | null, threadId: string | null, thumbnailScope?: VideoThumbnailScope) {
  const [result, setResult] = useState<{ path: string; threadId: string | null; thumbnailScope?: VideoThumbnailScope; url: string | null }>();
  useEffect(() => {
    if (!path) return;
    const fs = window.mousse?.fs;
    if (!fs?.openMediaUrl) return;
    // Pasted paths can only request an automatic thumbnail inside the thread's folder.
    // Opening a local video can also read from its own folder.
    const target = isQualifiedId(threadId) || thumbnailScope === "workspace" ? { path } : fileLocation(path);
    let cancelled = false;
    let url: string | undefined;
    const release = (handle: string) => { void fs.releaseMediaUrl(handle).catch(() => {}); };
    void fs.openMediaUrl(target.path, undefined, threadId, target.root, false, Boolean(thumbnailScope)).then((media) => {
      if (cancelled) release(media.url);
      else {
        url = media.url;
        setResult({ path, threadId, thumbnailScope, url });
      }
    }, () => {
      if (!cancelled) setResult({ path, threadId, thumbnailScope, url: null });
    });
    return () => {
      cancelled = true;
      if (url) {
        release(url);
        setResult((current) => current?.url === url ? undefined : current);
      }
    };
  }, [path, threadId, thumbnailScope]);
  if (!path || typeof window === "undefined" || !window.mousse?.fs?.openMediaUrl) return null;
  return result && result.path === path && result.threadId === threadId && result.thumbnailScope === thumbnailScope
    ? result.url
    : undefined;
}

export function MessageVideoTile({ video, threadId = null, thumbnailScope, onOpen, onDragStart }: {
  video: MessageVideoSource | { filename: string; url: string };
  threadId?: string | null;
  thumbnailScope?: VideoThumbnailScope;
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
  const url = "url" in video ? (near && !finished ? video.url : null) : stream;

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
      title={video.filename}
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
  const url = useVideoStream(video.path, threadId);
  return (
    <VideoPlayerModal
      filename={video.filename}
      url={url}
      onClose={onClose}
      onOpenInFiles={() => {
        onClose();
        openFileInPanel({ path: video.path, threadId: threadId ?? undefined });
      }}
    />
  );
}

export function VideoPlayerModal({ filename, url, onClose, onOpenInFiles }: {
  filename: string;
  url: string | null | undefined;
  onClose: () => void;
  onOpenInFiles?: () => void;
}) {
  const [failed, setFailed] = useState(false);
  return createPortal(
    <Modal open title={filename} className="chat-video-modal" onClose={onClose}>
      {failed || url === null ? (
        <div className="chat-video-status">
          <p role="status">This video couldn’t be played.</p>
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
