import { useState, type DragEventHandler } from "react";
import { formatBytes } from "../../../../shared/storage";
import { Play } from "../../../lib/icons";
import { useNearViewport } from "../../../lib/nearViewport";
import { FileExtIcon } from "./icons/file-ext-icon";
import { botFileKind } from "../../../components/bots/botFileKinds";
import { useDrawnPreview, useFileStamp, useMediaStream } from "../../../components/bots/BotFilePreviews";
import { useBotFileMenu, type BotFileMenuTarget } from "../../../components/bots/botFileMenu";
import { cn } from "./utils/cn";
import "./message-video.css";

/**
 * A file sent with a thread's message, as a tile in the message's row of videos and files: the same size as a video's
 * tile (`MessageVideoTile`), its preview on top with its size on a corner, and its name below. A PDF shows its first page, a sound a Play
 * button that plays it in the tile, any other file its type's icon. A click opens the file (a sound: plays it). Only a
 * file of this computer (`local`) is read, for its size and preview, and has the file menu (right-click); a file of
 * another computer's thread shows its icon and name and opens as `onOpen` routes it.
 */

/** A PDF this large or smaller has its first page drawn on its own; a larger one shows its icon. */
const PDF_PREVIEW_MAX_BYTES = 30 * 1024 * 1024;

/** What is said of a file on its tile, in red over its preview; the tile is in a `relative` box. */
export const FileTileMark = ({ label, title }: { label: string; title: string }) => (
  <span className="composer-attachment-status-overlay composer-video-status-overlay">
    <span className="composer-attachment-status" data-tone="error" title={title}>{label}</span>
  </span>
);

export function MessageFileTile({ name, path, local, size: knownSize, title, onOpen, onDragStart }: {
  name: string;
  path?: string;
  /** Whether the file is on this computer: only then is it read. */
  local: boolean;
  /** The file's size where it is known without reading it. */
  size?: number;
  /** The tooltip, in place of the path. */
  title?: string;
  onOpen?: () => void;
  onDragStart?: DragEventHandler<HTMLElement>;
}) {
  const [box, setBox] = useState<HTMLElement | null>(null);
  const near = useNearViewport(box);
  const readable = local && path ? path : "";
  const kind = botFileKind(path || name);
  const stamp = useFileStamp(readable, near && Boolean(readable));
  const size = typeof stamp === "object" ? stamp.size : knownSize;
  const drawPdf = kind === "pdf" && typeof stamp === "object" && size !== undefined && size <= PDF_PREVIEW_MAX_BYTES;
  const preview = useDrawnPreview("pdf", readable, stamp, near && drawPdf);
  const page = typeof preview === "object" ? preview : undefined;
  const [playing, setPlaying] = useState(false);
  const sound = kind === "audio" && Boolean(readable);
  const stream = useMediaStream(sound && playing ? readable : null);
  const target: BotFileMenuTarget | null = readable
    ? { kind, name, path: readable, ...(onOpen ? { onOpen } : {}) }
    : null;
  const { bind, menu } = useBotFileMenu(target);
  const details = [page?.pages ? `${page.pages} ${page.pages === 1 ? "page" : "pages"}` : undefined, size !== undefined ? formatBytes(size) : undefined]
    .filter(Boolean)
    .join(" · ");

  const badge = details ? <span className="chat-file-details">{details}</span> : null;
  const frame = (
    <span className={cn("chat-video-frame chat-file-frame rounded-an-message-inner", page && "has-page")} aria-hidden="true">
      {page ? (
        <img src={page.url} alt="" draggable={false} />
      ) : sound ? (
        <span className="chat-video-play"><Play size={18} /></span>
      ) : (
        <FileExtIcon filename={name} className="chat-file-icon" />
      )}
      {badge}
    </span>
  );
  // The name has the caption to itself; the page count and size sit on the preview's corner.
  const caption = <span className="chat-video-filename">{name}</span>;

  // A sound that plays: the player's own controls in the tile, which stays put.
  if (sound && playing) {
    return (
      <div ref={setBox} className="chat-video-tile chat-file-tile rounded-an-message" title={title ?? name} {...bind}>
        <span className="chat-video-frame chat-file-frame rounded-an-message-inner">
          {stream === null
            ? <span className="chat-file-failed" role="status">Can’t play this here.</span>
            : stream && <audio src={stream} controls autoPlay preload="metadata" aria-label={name} />}
        </span>
        {caption}
        {menu}
      </div>
    );
  }

  return (
    <>
      <button
        ref={setBox}
        type="button"
        className="chat-video-tile chat-file-tile rounded-an-message"
        aria-label={sound ? `Play ${name}` : `Open ${name}`}
        title={title ?? path ?? name}
        onClick={sound ? () => setPlaying(true) : onOpen}
        disabled={!sound && !onOpen}
        draggable={Boolean(onDragStart)}
        onDragStart={onDragStart}
        {...bind}
      >
        {frame}
        {caption}
      </button>
      {menu}
    </>
  );
}
