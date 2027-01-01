import { Fragment, memo, useCallback, useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { UIMessage } from "ai";
import { useFoldLayout, useRevealFoldOnFind, useTallEnoughToFold } from "./message-fold";
import { cn } from "./utils/cn";
import { ImageLightbox } from "./image-lightbox";
import { MessageVideoModal, MessageVideoTile, promptVideos, type MessageVideoSource } from "./message-video";
import { isRemoteAttachment } from "./remote-attachments";
import { AttachedFileViewer } from "../../../components/handedFiles/HandedFileViewer";
import { onHandedFileRead } from "../../../components/handedFiles/handedFileReads";
import { FileTileMark, MessageFileTile } from "./message-file-tile";
import { fileNameOf } from "../../../components/bots/imageSources";
import { TranscriptThread } from "./thread-images";
import { useImageGallery } from "./image-gallery";
import { PictureCarousel } from "../../../components/ui/PictureCarousel";
import { userMessageImages, userMessageImageTiles } from "./image-sources";
import { imageDragItem, startDragOut } from "../../../lib/fileDragOut";
import { GitHubCard } from "../../../components/GitHubQuotes";
import { ChatReferencePill, REFERENCE_ICONS, openChatReference, referenceTitle } from "../../../components/ReferencePill";
import { sentChipName, type SentChip } from "../../../../shared/inlineAttachments";
import { parseChatReference, type ChatReference } from "../../../../shared/chatReferences";
import { openFileInPanel } from "../../../utils/chatLinks";
import { viewKindForPath } from "../../../utils/fileEditor";
import { FILE_REMOVED_LABEL, fileRemovedText, isSentFilePath } from "../../../../shared/bridge/threadFiles";
import { withoutContextTags } from "../../../../shared/mousseContext";
import { parseQualifiedId } from "../../../../shared/threadRef";
import { Markdown } from "./markdown";
import { SentChipContext, type SentChipFound } from "./person-markdown";
import { WithSentQuotes } from "../../../components/QuotePill";
import { File as FileIcon, IconPhoto } from "../../../lib/icons";
import { useAppStore } from "../../../stores/appStore";
import { showToast } from "../../../components/ui/Toast";
import { showQuote } from "../../../stores/chatNavigationStore";
import { isLocalOnlyThread } from "../../../../shared/threadLineage";
import { useLinkCard } from "../../../components/LinkPreview";
import { sentMessageWords } from "../../../lib/composerReply";
import { agentOriginOfMessage } from "../../adapters/agentOrigin";
import type { TurnSenders } from "../../adapters/mousseToUI";
import { AgentMessageRow, AutomationPromptRow } from "./agent-message-row";
import { markdownPreviewText } from "./utils/preview-text";

export type UserMessageProps = {
  message: UIMessage;
  className?: string;
  /**
   * When true (default) clicking an attached image opens a fullscreen
   * lightbox preview. Set to false to render images as plain thumbnails.
   */
  enableImagePreview?: boolean;
};

type MessagePart = UIMessage["parts"][number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isTextPart(part: MessagePart): part is { type: "text"; text: string } {
  return (
    part.type === "text" &&
    typeof (part as { text?: unknown }).text === "string"
  );
}

type FilePart = {
  type: "file";
  filename?: string;
  name?: string;
  fileName?: string;
  size?: number;
  mimeType?: string;
  mediaType?: string;
  url?: string;
  data?: string;
  /** Where a sent file was (`[Attached files: name (path)]`). */
  path?: string;
};

function getFileFromPart(part: unknown) {
  if (!isRecord(part)) return null;
  if (part.type !== "file") return null;
  const filePart = part as FilePart;
  const filename =
    filePart.filename || filePart.name || filePart.fileName || "Attachment";
  const mimeType = filePart.mimeType ?? filePart.mediaType;
  const isImage = mimeType?.startsWith("image/") ?? false;
  // Image parts WITH renderable data/url are shown as thumbnails via
  // getImageUrlFromPart — skip them here to avoid double rendering.
  // Image-named parts WITHOUT data (e.g. legacy messages saved before
  // image payloads persisted) render as image-icon chips so the attachment
  // is visible instead of silently vanishing.
  if (isImage && (filePart.url || filePart.data)) return null;
  return {
    filename,
    size: filePart.size,
    isImage,
    path: typeof filePart.path === "string" && filePart.path ? filePart.path : undefined,
  };
}

/** A long prompt shows this much (px) until "Show full message" is pressed. */
export const PROMPT_FOLD_HEIGHT = 176;

/** What an agent's message with no words says in its row: its file's name, else how many images, files or links it has. */
function attachmentsPreview(images: number, files: string[], references: ChatReference[]): string {
  const count = images + files.length + references.length;
  if (count === 1) return files[0] ?? references[0]?.title ?? "1 image";
  return count === images ? `${count} images` : `${count} attachments`;
}

/** What a chip in the sent text points at: its icon, the tooltip (where it is), and what a click opens. */
type SentChipTarget = { icon: "image" | "file" | ChatReference["kind"]; title: string; open?: () => void };
type SentChipResolver = (chip: SentChip) => SentChipTarget | null;

/**
 * The message's own attachments for the chips in its text (`shared/inlineAttachments.ts`): an image by its place among
 * the images (or its name), a file by its name in the files marker, a reference by its kind and title. A bracket that
 * names none of them stays text.
 */
function sentChipResolver(
  images: Array<{ name?: string }>,
  files: Array<{ filename: string; path?: string }>,
  references: ChatReference[],
  openImage: (index: number) => void,
  openFile: (path: string) => void,
): SentChipResolver {
  const same = (a: string | undefined, b: string) => a !== undefined && sentChipName(a) === b;
  return (chip) => {
    if (chip.kind === "image" || chip.kind === "file") {
      const atPlace = chip.kind === "image" && chip.image ? chip.image - 1 : -1;
      const imageIndex = atPlace >= 0 && atPlace < images.length && (!images[atPlace]!.name || same(images[atPlace]!.name, chip.name))
        ? atPlace
        : images.findIndex((image) => same(image.name, chip.name));
      if (chip.kind === "image" && imageIndex >= 0) return { icon: "image", title: images[imageIndex]!.name ?? chip.name, open: () => openImage(imageIndex) };
      const file = files.find((entry) => same(entry.filename, chip.name));
      if (file) return { icon: "file", title: file.path ?? file.filename, open: file.path ? () => openFile(file.path!) : undefined };
      if (imageIndex >= 0) return { icon: "image", title: images[imageIndex]!.name ?? chip.name, open: () => openImage(imageIndex) };
    }
    const kind = chip.kind === "image" ? null : chip.kind;
    const reference = kind ? references.find((entry) => entry.kind === kind && same(entry.title, chip.name)) : undefined;
    return reference ? { icon: reference.kind, title: referenceTitle(reference), open: () => openChatReference(reference) } : null;
  };
}

/** An attachment's chip in the sent text, where the composer showed it: its icon and name; a click opens it. */
function SentAttachmentChip({ name, target }: { name: string; target: SentChipTarget }) {
  const Icon = target.icon === "image" ? IconPhoto : target.icon === "file" ? FileIcon : REFERENCE_ICONS[target.icon];
  const content = (
    <>
      <Icon size={12} strokeWidth={2} className="thread-chip-icon" aria-hidden />
      {name}
    </>
  );
  return target.open ? (
    <button type="button" className="thread-chip sent-attachment-chip" title={target.title} onClick={target.open}>{content}</button>
  ) : (
    <span className="thread-chip sent-attachment-chip" title={target.title}>{content}</span>
  );
}

/**
 * The prompt's text, drawn as Markdown the way a reply is (`Markdown` with `person`): a thread's link as the thread's
 * chip, a tagged bot as its tag, an attachment's bracket as its chip.
 */
function PromptText({ text, chips }: { text: string; chips: SentChipResolver }) {
  const render = useCallback((chip: SentChipFound) => {
    const target = chips(chip);
    return target ? <SentAttachmentChip name={chip.name} target={target} /> : null;
  }, [chips]);
  return (
    <SentChipContext.Provider value={render}>
      <Markdown content={text} person className="chat-user-markdown" />
    </SentChipContext.Provider>
  );
}

/** The most a picture sent alone is tall, and how far a small one is enlarged to fill its place (`.is-alone`). */
const ALONE_HEIGHT = 200;
const MOST_ENLARGED = 2;

/** One attached picture of a message: a click opens the preview, and dragged out of the window it drops as a file. */
function SentPicture({ url, name, place, alone, onOpen }: { url: string; name?: string; place: number; alone: boolean; onOpen?: () => void }) {
  const [small, setSmall] = useState<CSSProperties>();
  const label = name ?? `Image ${place}`;
  const tile = {
    className: cn("chat-user-image", alone && "is-alone"),
    style: small,
    draggable: true,
    onDragStart: (event: React.DragEvent) => startDragOut(event, { name: label, item: () => imageDragItem(url, name) }),
  };
  const image = (
    <img
      src={url}
      alt={label}
      loading="lazy"
      decoding="async"
      draggable={false}
      onLoad={alone ? ({ currentTarget: { naturalWidth, naturalHeight } }) => {
        const [width, height] = [naturalWidth * MOST_ENLARGED, naturalHeight * MOST_ENLARGED];
        if (height && height < ALONE_HEIGHT) setSmall({ height, maxWidth: width });
      } : undefined}
    />
  );
  return onOpen
    ? <button type="button" {...tile} aria-label={name ? `Open ${name}` : `Open image ${place}`} title={name} onClick={onOpen}>{image}</button>
    : <div {...tile}>{image}</div>;
}

/** Which of `paths`, files of this computer kept with their thread, were removed to free space, and a call that looks at one again. */
function useRemovedFiles(paths: string[]): [ReadonlySet<string>, (path: string) => Promise<boolean>] {
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const look = useCallback(async (path: string) => {
    const gone = await (window.mousse?.localFiles?.removed?.(path) ?? Promise.resolve(false)).catch(() => false);
    if (gone) setRemoved((current) => (current.has(path) ? current : new Set(current).add(path)));
    return gone;
  }, []);
  const key = paths.join("\n");
  useEffect(() => {
    if (!key) return;
    const all = () => { for (const path of key.split("\n")) void look(path); };
    all();
    return onHandedFileRead((threadId) => { if (threadId === undefined) all(); });
  }, [key, look]);
  return [removed, look];
}

export const UserMessage = memo(function UserMessage({
  message,
  className,
  enableImagePreview = true,
}: UserMessageProps) {
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [videoPath, setVideoPath] = useState<string | null>(null);
  const [attachedPath, setAttachedPath] = useState<string | null>(null);
  const transcriptThreadId = useContext(TranscriptThread);
  const threadId = useAppStore((state) => transcriptThreadId ?? state.activeThreadId);
  const gallery = useImageGallery();
  const [expanded, setExpanded] = useState(false);
  const textRef = useRef<HTMLDivElement>(null);
  const textParts = message.parts?.filter(isTextPart) ?? [];
  const agent = agentOriginOfMessage(message);
  const sent = textParts.map((p) => p.text).join("");
  // An agent's message may carry other agents' answers, which Mousse adds between tags meant for the agent alone.
  const text = agent ? withoutContextTags(sent) : sent;
  const byAutomation = Boolean((message.metadata as { automation?: boolean } | undefined)?.automation);
  // No site is asked about the words of a private thread, nor about what an agent or an automation wrote. A side chat is
  // drawn before it is listed here: until its row says otherwise, a thread counts as private.
  const isPrivate = useAppStore((state) => {
    const thread = threadId ? state.threads.find((t) => t.id === threadId) : undefined;
    return !thread || isLocalOnlyThread(thread, state.threads);
  });
  const { card, words } = useLinkCard(text, Boolean(transcriptThreadId) && !agent && !byAutomation && !isPrivate);
  // An agent's message or collapsed automation prompt opens in place (`OpenableRow`), so it has no fold of its own.
  const foldable = useTallEnoughToFold(textRef, words, PROMPT_FOLD_HEIGHT, undefined, agent !== undefined || byAutomation);
  const folded = foldable && !expanded;
  const foldLayout = useFoldLayout();
  // Find landing on a match in the folded part opens the prompt, so the match is not hidden under the fold.
  const revealOnFind = useCallback(() => setExpanded(true), []);
  useRevealFoldOnFind(textRef, folded, revealOnFind);

  const images = userMessageImageTiles(message);
  const files: Array<{ filename: string; size?: number; isImage?: boolean; path?: string }> = [];
  const references: ChatReference[] = [];
  for (const part of message.parts ?? []) {
    if (isRecord(part) && part.type === "data-mousse-reference") {
      const reference = parseChatReference(part.data);
      if (reference) references.push(reference);
    }
    const file = getFileFromPart(part);
    if (file) files.push(file);
  }
  const videos = new Map<string, MessageVideoSource>(promptVideos(text).map((video) => [video.path, video]));
  for (const { path, filename } of files) {
    if (path && viewKindForPath(path) === "video") videos.set(path, { path, filename });
  }
  const otherFiles = files.filter(({ path }) => !path || !videos.has(path));
  const local = !parseQualifiedId(threadId);
  const [removed, lookAgain] = useRemovedFiles(local ? files.flatMap(({ path }) => (path && isSentFilePath(path) ? path : [])) : []);
  const selectedVideo = videoPath ? videos.get(videoPath) : undefined;

  if (!text && images.length === 0 && files.length === 0 && references.length === 0) return null;

  // A turn sent from another of the user's computers says which one.
  const sentFrom = (message.metadata as { sentFrom?: TurnSenders[string] } | undefined)?.sentFrom;

  const lightboxImages = userMessageImages(message);
  // In a conversation its one preview steps through all of the conversation's images; alone, through this prompt's.
  const openImage = (i: number) => (gallery ? gallery.open(lightboxImages[i]!) : setLightboxIndex(i));
  const openUnlessRemoved = async (path: string) => {
    if (local && isSentFilePath(path) && (await lookAgain(path))) {
      showToast({ key: "file-removed", message: fileRemovedText(files.find((file) => file.path === path)?.filename ?? fileNameOf(path)) });
      return;
    }
    if (videos.has(path)) setVideoPath(path);
    // A file in the attachment folder of another computer's thread is outside its Files there: copied here and opened.
    else if (isRemoteAttachment(threadId, path)) setAttachedPath(path);
    else openFileInPanel({ path, threadId: threadId ?? undefined });
  };
  const openFile = (path: string) => void openUnlessRemoved(path);
  const quoted = references.filter(({ kind }) => kind === "github");
  const pills = references.filter(({ kind }) => kind !== "github");
  const chipResolver = sentChipResolver(images, files, references, openImage, openFile);
  // In a thread's transcript a quote pill shows the message its words came from, the nearest before this one.
  const showQuoteOf = transcriptThreadId
    ? (quote: string) => showQuote({ threadId: transcriptThreadId, text: quote, before: message.id })
    : undefined;
  const dragFile = (event: React.DragEvent, path: string, name: string) => {
    const started = startDragOut(event, { name, threadId, item: { kind: "attachment", path, name } });
    // A thread on another computer: the chip has nothing to drag.
    if (!started) event.preventDefault();
  };

  /** A file's tile, which says so when the file was removed to free space. */
  const marked = (key: string, path: string | undefined, name: string, tile: ReactNode) => (path && removed.has(path)
    ? <div key={key} className="relative shrink-0">{tile}<FileTileMark label={FILE_REMOVED_LABEL} title={fileRemovedText(name)} /></div>
    : <Fragment key={key}>{tile}</Fragment>);

  const pictures = images.map(({ url, name }, i) => (
    <SentPicture key={i} url={url} name={name} place={i + 1} alone={images.length === 1} onOpen={enableImagePreview ? () => openImage(i) : undefined} />
  ));
  // What was sent with the words stands above their bubble, never in it.
  const media = (
    <>
      {images.length === 1 && pictures}
      {images.length > 1 && (
        <div className={cn("chat-user-pictures", images.length === 2 && "is-pair", images.length > 3 && "is-scrolling")}>
          <PictureCarousel count={images.length} label="Attached images">{pictures}</PictureCarousel>
        </div>
      )}
      {enableImagePreview && !gallery && lightboxImages.length > 0 && (
        <ImageLightbox
          open={lightboxIndex !== null}
          onClose={() => setLightboxIndex(null)}
          images={lightboxImages}
          initialIndex={lightboxIndex ?? 0}
        />
      )}
      {(videos.size > 0 || otherFiles.length > 0) && (
        <div className="chat-user-files">
          <PictureCarousel count={videos.size + otherFiles.length} label="Attached files">
            {[...videos.values()].map((video) => {
              const attached = files.some(({ path }) => path === video.path);
              const opened = selectedVideo?.path === video.path;
              const thumbnailScope = opened ? "file" : agent ? undefined : "workspace";
              return marked(JSON.stringify([threadId, video.path]), video.path, video.filename, (
                <MessageVideoTile
                  video={video}
                  threadId={threadId}
                  thumbnailScope={thumbnailScope}
                  onOpen={() => openFile(video.path)}
                  onDragStart={attached ? (event) => dragFile(event, video.path, video.filename) : undefined}
                />
              ));
            })}
            {otherFiles.map((file, i) => {
              const path = file.path;
              return marked(`${file.filename}-${i}`, path, file.filename, (
                <MessageFileTile
                  name={file.filename}
                  path={path}
                  // Only a thread of this computer names files here: another computer's paths are read there, never here.
                  local={Boolean(path) && local}
                  onOpen={path ? () => openFile(path) : undefined}
                  onDragStart={path ? (event) => dragFile(event, path, file.filename) : undefined}
                />
              ));
            })}
          </PictureCarousel>
        </div>
      )}
      {selectedVideo && (
        <MessageVideoModal
          key={JSON.stringify([threadId, selectedVideo.path])}
          video={selectedVideo}
          threadId={threadId}
          onClose={() => setVideoPath(null)}
        />
      )}
      {attachedPath && threadId && (
        <AttachedFileViewer
          key={JSON.stringify([threadId, attachedPath])}
          threadId={threadId}
          path={attachedPath}
          name={files.find(({ path }) => path === attachedPath)?.filename ?? fileNameOf(attachedPath)}
          onClose={() => setAttachedPath(null)}
        />
      )}
    </>
  );

  const said = (
    <>
      {pills.length > 0 && (
        <div className="flex flex-wrap justify-end gap-2">
          {pills.map((reference) => <ChatReferencePill key={reference.id} reference={reference} />)}
        </div>
      )}
      {card}
      {words && (
        <div
          ref={textRef}
          className={cn("chat-user-text wrap-break-word", folded && "is-folded")}
          data-find-text
          data-message-id={message.id}
          data-part-index="0"
          data-read-aloud-key={`user-${message.id}`}
        >
          <WithSentQuotes text={words} render={(part) => <PromptText text={part} chips={chipResolver} />} onShowQuote={showQuoteOf} />
        </div>
      )}
      {/* The words name what is below them, as they do for the agent. */}
      {quoted.map((reference) => <GitHubCard key={reference.id} reference={reference} />)}
    </>
  );

  if (agent) {
    const what = markdownPreviewText(sentMessageWords(text)) || attachmentsPreview(images.length, [...videos.values(), ...otherFiles].map(({ filename }) => filename), references);
    return <AgentMessageRow messageId={message.id} origin={agent} preview={what} className={className}>{media}{said}</AgentMessageRow>;
  }

  if (byAutomation) {
    const what = markdownPreviewText(sentMessageWords(text)) || attachmentsPreview(images.length, [...videos.values(), ...otherFiles].map(({ filename }) => filename), references);
    return <AutomationPromptRow messageId={message.id} preview={what} className={className}>{media}{said}</AutomationPromptRow>;
  }

  return (
    <div className={cn("chat-user-message", className)}>
      {media}
      {(words || card || references.length > 0) && <div data-mousse="user-message" className="chat-user-bubble p-3 rounded-an-message bg-an-user-message-bg text-an-user-message-text">
      {said}
      {text && foldable && (
        <button
          type="button"
          className="chat-user-fold"
          aria-expanded={expanded}
          onClick={() => {
            // Show less near the end of a running reply: the view lands on the new end, over no held space.
            if (expanded) foldLayout.closing();
            setExpanded(!expanded);
          }}
        >
          {expanded ? "Show less" : "Show full message"}
        </button>
      )}
      </div>}
      {sentFrom && (
        <span className="chat-user-sent-from">
          from {sentFrom.device}
        </span>
      )}
    </div>
  );
});
