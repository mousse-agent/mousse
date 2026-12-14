import { createContext, useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ArrowUp, FileText, Paperclip, Play } from '../../lib/icons'
import { formatBytes } from '../../../shared/storage'
import { FileExtIcon } from '../../chat/components/agent-elements/icons/file-ext-icon'
import { useNearViewport } from '../../lib/nearViewport'
import { fileLocation, isAbsolutePath } from '../../utils/filesBrowse'
import { readRemoteFile } from '../../stores/botsStore'
import { knownRemoteCopy, onRemoteFileCopied, remoteFileToOpen } from '../../stores/remoteBotFiles'
import { reason, useBotFiles } from './botFilesHost'
import { useBotFileMenu, type BotFileMenuTarget } from './botFileMenu'
import { botFileKey, botFileKind, changedSince, shownFileKind, type FirstPreview, LARGE_PREVIEW_BYTES, PDF_READ_MAX_BYTES, type BotFileKind, type BotShownFile } from './botFileKinds'
import { drawPdfPreview, drawVideoPreview, filePreview, keptPreview, PREVIEW_WIDTH, type DrawnPreview, type FileStamp } from './filePreviewCache'
import '../../styles/bots.css'

/**
 * A bot chat's files that are not pictures, in place in their message: a video plays in the bubble (its first frame
 * until Play), a sound in a small player, a PDF is a card with its first page and page count that opens in the Files
 * pane, and any other file is a chip with its type's icon and size. Everything waits until it is near the chat's view.
 * A large file shows its chip with Load preview. A file of a bot of another computer shows its chip with Load preview
 * until a copy of it is here. Every preview and chip has the chat's one file menu (`useBotFileMenu`). HTML is never
 * previewed in place; it is a chip like any other file.
 */

/**
 * Where each previewed file first shows among the chat's loaded messages (`firstPreviews`), and how the chat takes the
 * reader to that message. A later message showing the same file says "Same file as above" instead.
 */
export type BotSameFiles = { first: ReadonlyMap<string, FirstPreview>; show(messageId: string, key: string): void }
export const BotSameFilesContext = createContext<BotSameFiles | null>(null)

/** A PDF this large or smaller has its first page drawn on its own; a larger one when asked. */
const PDF_AUTO_BYTES = 30 * 1024 * 1024

/** The file's size and write time once read; `failed` when it could not be (gone, or not a file here). */
type Stamp = FileStamp | 'failed' | undefined

/** The size and write time of a file of this computer, read once it is `near`. */
export function useFileStamp(path: string, near: boolean): Stamp {
  const [stamp, setStamp] = useState<{ path: string; value: Stamp }>()
  useEffect(() => {
    if (!near || !path || !isAbsolutePath(path)) return
    const read = window.mousse?.localFiles?.stamp
    if (!read) return
    let live = true
    read(path).then((value) => { if (live) setStamp({ path, value }) }, () => { if (live) setStamp({ path, value: 'failed' }) })
    return () => { live = false }
  }, [path, near])
  return stamp?.path === path ? stamp.value : undefined
}

/** A file's drawn preview (a PDF's first page, a video's first frame) once `wanted`; `failed` when it can't be drawn. */
function useDrawnPreview(kind: 'pdf' | 'video', path: string, stamp: Stamp, wanted: boolean): DrawnPreview | 'failed' | undefined {
  const host = useBotFiles()
  const folder = host?.filesFolder
  const ready = typeof stamp === 'object' ? stamp : undefined
  const [drawn, setDrawn] = useState<{ key: string; value: DrawnPreview | 'failed' }>()
  const key = ready ? `${path}\n${ready.size}\n${ready.mtimeMs}` : ''
  useEffect(() => {
    if (!wanted || !ready) return
    let live = true
    filePreview(kind, path, ready, folder, () => (kind === 'pdf' ? drawPdfPreview(path) : drawVideoPreview(path)))
      .then((value) => { if (live) setDrawn({ key, value }) }, () => { if (live) setDrawn({ key, value: 'failed' }) })
    return () => { live = false }
    // `key` stands for the stamp: the same size and write time is the same file.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, path, key, wanted, folder])
  // Kept already: shown at once, with no frame of waiting.
  return drawn?.key === key ? drawn.value : keptPreview(kind, path, ready)
}

/**
 * A streaming address of the file (`mousse-media://`) while `path` is set: undefined while it opens, null when it can't.
 * A new `attempt` opens it again (Play pressed after it could not).
 */
function useMediaStream(path: string | null, attempt = 0): string | null | undefined {
  const [opened, setOpened] = useState<{ path: string; attempt: number; url: string | null }>()
  useEffect(() => {
    if (!path) return
    const fs = window.mousse.fs
    let live = true
    let url: string | undefined
    const at = fileLocation(path)
    fs.openMediaUrl(at.path, undefined, null, at.root).then((media) => {
      if (!live) { void fs.releaseMediaUrl(media.url).catch(() => undefined); return }
      url = media.url
      setOpened({ path, attempt, url: media.url })
    }, () => { if (live) setOpened({ path, attempt, url: null }) })
    return () => {
      live = false
      if (url) void fs.releaseMediaUrl(url).catch(() => undefined)
    }
  }, [path, attempt])
  return path && opened?.path === path && opened.attempt === attempt ? opened.url : undefined
}

/** The name and size line under a preview, or in a chip. */
const sizeOf = (stamp: Stamp) => (typeof stamp === 'object' ? formatBytes(stamp.size) : undefined)

/**
 * Opens a file in the chat's Files pane; `onOpen`, when given, instead (a file of a bot of another computer, read
 * again for its message first).
 */
function useOpen(path: string, onOpen?: () => void): (() => void) | undefined {
  const host = useBotFiles()
  if (onOpen) return onOpen
  return host && path ? () => host.open(path) : undefined
}

/**
 * The frame around a preview or chip: the file's menu on right-click and the menu key, wherever in it they happen (a
 * player's controls included), and its key for "Same file as above" to find it.
 */
function Framed({ target, fileKey, className, style, boxRef, children }: { target: BotFileMenuTarget; fileKey: string; className: string; style?: CSSProperties; boxRef?: (element: HTMLElement | null) => void; children: ReactNode }) {
  const { bind, menu } = useBotFileMenu(target)
  return <div ref={boxRef} className={className} style={style} data-file-preview={fileKey} {...bind}>
    {children}
    {menu}
  </div>
}

/** A chip: the file's type icon, its name and size; a click opens it. `extra`: Load preview, beside it. */
function FileChip({ file, kind, stamp, onOpen, extra, video }: { file: BotShownFile; kind: BotFileKind; stamp?: Stamp; onOpen?: () => void; extra?: ReactNode; video?: () => HTMLVideoElement | null }) {
  const size = sizeOf(stamp)
  const target: BotFileMenuTarget = { kind, name: file.name, ...(file.path ? { path: file.path } : {}), ...(file.remote ? { remote: file.remote } : {}), ...(onOpen ? { onOpen } : {}), ...(video ? { video } : {}) }
  const label = <><FileExtIcon filename={file.name} className="bot-file-pill-icon" /><span className="bot-file-pill-name">{file.name}</span>{size && <span className="bot-file-pill-size">{size}</span>}</>
  return <Framed target={target} fileKey={botFileKey(file)} className="bot-file-chip">
    {onOpen
      ? <button type="button" className="bot-file-pill" title={file.remote ?? file.path} aria-label={`Open ${file.name}`} onClick={onOpen}>{label}</button>
      : <span className="bot-file-pill" title={file.path || undefined} tabIndex={0}>{label}</span>}
    {extra}
  </Framed>
}

/** A file of this computer with a chip, read for its size once near. */
function LocalChip({ file, onOpen }: { file: BotShownFile; onOpen?: () => void }) {
  const [box, setBox] = useState<HTMLElement | null>(null)
  const near = useNearViewport(box)
  const stamp = useFileStamp(file.path, near)
  const open = useOpen(file.path, onOpen)
  return <span ref={setBox} className="bot-file-chip-slot"><FileChip file={file} kind="other" stamp={stamp} {...(open ? { onOpen: open } : {})} /></span>
}

/** "Load preview": draws a large file's preview only when asked. */
const LoadPreview = ({ name, onLoad, busy = false }: { name: string; onLoad(): void; busy?: boolean }) =>
  <button type="button" className="bot-file-load" aria-label={`Load preview of ${name}`} disabled={busy} aria-busy={busy || undefined} onClick={onLoad}>Load preview</button>

/** The box a video or its first frame takes: its own shape, at most 360 wide and 320 tall; 16:9 until its frame is known. */
function videoBox(preview: DrawnPreview | 'failed' | undefined): CSSProperties {
  const shape = typeof preview === 'object' ? preview : { width: 16, height: 9 }
  const width = Math.round(Math.min(360, (320 * shape.width) / shape.height))
  return { width, aspectRatio: `${shape.width} / ${shape.height}` }
}

/**
 * A video in place: its first frame and a Play button until played, then the player's own controls (play and pause,
 * seek, volume, full screen). Nothing plays on its own; the stream is opened at Play and let go when the message leaves.
 */
function VideoInline({ file, onOpen }: { file: BotShownFile; onOpen?: () => void }) {
  const [box, setBox] = useState<HTMLElement | null>(null)
  const near = useNearViewport(box)
  const stamp = useFileStamp(file.path, near)
  const [asked, setAsked] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [failed, setFailed] = useState(false)
  const player = useRef<HTMLVideoElement>(null)
  const open = useOpen(file.path, onOpen)
  const large = typeof stamp === 'object' && stamp.size > LARGE_PREVIEW_BYTES
  const preview = useDrawnPreview('video', file.path, stamp, near && (!large || asked))
  const url = useMediaStream(playing ? file.path : null)
  if (stamp === 'failed' || (large && !asked && !playing)) {
    return <span ref={setBox} className="bot-file-chip-slot"><FileChip file={file} kind="video" stamp={stamp} {...(open ? { onOpen: open } : {})}
      extra={stamp !== 'failed' && <LoadPreview name={file.name} onLoad={() => setAsked(true)} />} /></span>
  }
  const frame = typeof preview === 'object' ? preview.url : undefined
  const target: BotFileMenuTarget = { kind: 'video', name: file.name, path: file.path, ...(open ? { onOpen: open } : {}), video: () => player.current }
  const size = sizeOf(stamp)
  return <Framed target={target} fileKey={botFileKey(file)} className="bot-file-video" style={videoBox(preview)} boxRef={setBox}>
    {playing && (failed || url === null)
      ? <p className="bot-file-video-failed" role="status">This video can't be played here.</p>
      : playing && url
      ? <video ref={player} src={url} poster={frame} crossOrigin="anonymous" controls autoPlay playsInline preload="metadata" aria-label={file.name} onError={() => setFailed(true)} />
      : <button type="button" className="bot-file-video-poster" aria-label={`Play ${file.name}`} aria-busy={playing || undefined} onClick={() => setPlaying(true)}>
        {frame && <img src={frame} alt="" draggable={false} />}
        <span className="bot-file-video-play" aria-hidden><Play size={18} /></span>
      </button>}
    {!playing && <span className="bot-file-video-caption" aria-hidden>{file.name}{size ? ` · ${size}` : ''}</span>}
  </Framed>
}

/** A sound in place: Play, its name and size, then the player's own controls once played. */
function AudioInline({ file, onOpen }: { file: BotShownFile; onOpen?: () => void }) {
  const [box, setBox] = useState<HTMLElement | null>(null)
  const near = useNearViewport(box)
  const stamp = useFileStamp(file.path, near)
  const [playing, setPlaying] = useState(false)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const open = useOpen(file.path, onOpen)
  const url = useMediaStream(playing ? file.path : null, attempt)
  const target: BotFileMenuTarget = { kind: 'audio', name: file.name, path: file.path, ...(open ? { onOpen: open } : {}) }
  const size = sizeOf(stamp)
  return <Framed target={target} fileKey={botFileKey(file)} className="bot-file-audio" boxRef={setBox}>
    {playing && url && !failed
      ? <audio src={url} controls autoPlay preload="metadata" aria-label={file.name} onError={() => setFailed(true)} />
      : <button type="button" className="bot-file-audio-play" aria-label={`Play ${file.name}`} aria-busy={(playing && url === undefined) || undefined} onClick={() => { setFailed(false); if (playing) setAttempt((n) => n + 1); setPlaying(true) }}><Play size={14} aria-hidden /></button>}
    <span className="bot-file-audio-text">
      <span className="bot-file-audio-name" title={file.path}>{file.name}</span>
      {(failed || url === null) && playing ? <span className="bot-file-audio-size">This sound can't be played here.</span> : size && <span className="bot-file-audio-size">{size}</span>}
    </span>
  </Framed>
}

/** A PDF as a card: its first page (drawn once, kept) and page count; a click opens it in the Files pane. */
function PdfCard({ file, onOpen }: { file: BotShownFile; onOpen?: () => void }) {
  const [box, setBox] = useState<HTMLElement | null>(null)
  const near = useNearViewport(box)
  const stamp = useFileStamp(file.path, near)
  const [asked, setAsked] = useState(false)
  const open = useOpen(file.path, onOpen)
  const bytes = typeof stamp === 'object' ? stamp.size : 0
  const readable = bytes <= PDF_READ_MAX_BYTES
  const waits = bytes > PDF_AUTO_BYTES && readable && !asked
  const preview = useDrawnPreview('pdf', file.path, stamp, near && readable && !waits)
  const target: BotFileMenuTarget = { kind: 'pdf', name: file.name, path: file.path, ...(open ? { onOpen: open } : {}) }
  const drawn = typeof preview === 'object' ? preview : undefined
  const pages = drawn?.pages
  const details = [pages ? `${pages} ${pages === 1 ? 'page' : 'pages'}` : 'PDF', sizeOf(stamp)].filter(Boolean).join(' · ')
  return <Framed target={target} fileKey={botFileKey(file)} className="bot-file-pdf" boxRef={setBox}>
    <button type="button" className="bot-file-pdf-open" aria-label={`Open ${file.name}`} title={file.path} onClick={open} disabled={!open}>
      <span className="bot-file-pdf-page" style={drawn ? { aspectRatio: `${drawn.width} / ${drawn.height}` } : undefined}>
        {drawn ? <img src={drawn.url} alt="" draggable={false} width={PREVIEW_WIDTH} /> : <FileText size={22} aria-hidden />}
      </span>
      <span className="bot-file-pdf-text">
        <span className="bot-file-pdf-name">{file.name}</span>
        <span className="bot-file-pdf-details">{details}</span>
      </span>
    </button>
    {waits && <LoadPreview name={file.name} onLoad={() => setAsked(true)} />}
  </Framed>
}

/**
 * A video, sound or PDF of a bot of another computer: its chip until a copy is here, with Load preview, which reads
 * the copy from there; then the same preview as a file of this computer.
 */
function RemotePreview({ file, kind, messageId }: { file: BotShownFile; kind: BotFileKind; messageId?: string }) {
  const host = useBotFiles()
  const botId = host?.botId
  const ref = file.remote
  const [copy, setCopy] = useState(() => (botId && ref ? knownRemoteCopy(botId, ref) : undefined))
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!botId || !ref) return
    setCopy(knownRemoteCopy(botId, ref))
    return onRemoteFileCopied((copied) => { if (copied === botId) setCopy(knownRemoteCopy(botId, ref)) })
  }, [botId, ref])
  const read = () => {
    if (!botId || !file.remote) return Promise.reject(new Error('Nothing to read.'))
    return remoteFileToOpen(botId, file.remote, readRemoteFile, messageId, (path) => window.mousse.localFiles.open(path))
  }
  // Open reads it again for this message first: the copy here may be of the file as an earlier message had it.
  const openHere = host ? () => { void read().then((path) => host.open(path), (error: unknown) => host.failed?.(reason(error))) } : undefined
  if (copy) return <ShownFile file={{ ...file, path: copy }} kind={kind} {...(openHere ? { onOpen: openHere } : {})} />
  const load = () => {
    setBusy(true)
    void read().then((path) => setCopy(path), (error: unknown) => host?.failed?.(reason(error))).finally(() => setBusy(false))
  }
  return <FileChip file={file} kind={kind} {...(openHere ? { onOpen: openHere } : {})} extra={<LoadPreview name={file.name} onLoad={load} busy={busy} />} />
}

/** A file of this computer as its kind shows it. */
function ShownFile({ file, kind, onOpen }: { file: BotShownFile; kind: BotFileKind; onOpen?: () => void }) {
  const opens = onOpen ? { onOpen } : {}
  if (kind === 'video') return <VideoInline file={file} {...opens} />
  if (kind === 'audio') return <AudioInline file={file} {...opens} />
  if (kind === 'pdf') return <PdfCard file={file} {...opens} />
  return <LocalChip file={file} {...opens} />
}

/**
 * "Same file as above": a small link that takes the reader to the message that already shows this file. A file of this
 * computer written after that message was sent is not the file it showed: it shows in full here instead.
 */
function SameFileLink({ file, kind, first, same, messageId }: { file: BotShownFile; kind: BotFileKind; first: FirstPreview; same: BotSameFiles; messageId?: string }) {
  const key = botFileKey(file)
  const firstId = first.id
  const stamp = useFileStamp(file.path, true)
  if (file.path && typeof stamp === 'object' && changedSince(first, stamp.mtimeMs)) return file.remote ? <RemotePreview file={file} kind={kind} messageId={messageId} /> : <ShownFile file={file} kind={kind} />
  return <button type="button" className="bot-file-same" title={file.name} aria-label={`Same file as above: ${file.name}`} onClick={() => same.show(firstId, key)}>
    <ArrowUp size={12} aria-hidden /><span>Same file as above</span><span className="bot-file-same-name">{file.name}</span>
  </button>
}

/**
 * A message's files that are not pictures (`previewFiles`), each shown once, in place. `messageId`: the message they
 * belong to, for "Same file as above" and for reading a file of a bot of another computer for this message.
 */
export function BotFilePreviews({ files, messageId }: { files: readonly BotShownFile[]; messageId?: string }) {
  const host = useBotFiles()
  const same = useContext(BotSameFilesContext)
  if (!files.length) return null
  const seen = new Set<string>()
  return <div className="bot-you-files bot-file-previews">{files.map((file, index) => {
    const kind = shownFileKind(file)
    // Not sent yet, or nothing here to open: its name only.
    if (!host || (!file.path && !file.remote)) {
      return <span key={`${index}:${file.name}`} className="bot-file-pill" title={file.path || undefined}><Paperclip size={12} aria-hidden />{file.name}</span>
    }
    const key = botFileKey(file)
    // A stored message that lists one file twice shows it once.
    if (seen.has(key)) return null
    seen.add(key)
    const first = kind !== 'other' && messageId ? same?.first.get(key) : undefined
    if (first && first.id !== messageId && same) return <SameFileLink key={key} file={file} kind={kind} first={first} same={same} messageId={messageId} />
    // A file of a bot of another computer opens through its message, even once a copy is here.
    if (file.remote) {
      return kind === 'other'
        ? <RemoteOtherChip key={key} file={file} messageId={messageId} />
        : <RemotePreview key={key} file={file} kind={kind} messageId={messageId} />
    }
    return <ShownFile key={key} file={file} kind={kind} />
  })}</div>
}

/** Any other file of a bot of another computer: its chip, which reads it from there and opens it in the Files pane. */
function RemoteOtherChip({ file, messageId }: { file: BotShownFile; messageId?: string }) {
  const host = useBotFiles()
  const open = host && file.remote ? () => {
    void remoteFileToOpen(host.botId, file.remote!, readRemoteFile, messageId, (path) => window.mousse.localFiles.open(path))
      .then((copy) => host.open(copy), (error: unknown) => host.failed?.(reason(error)))
  } : undefined
  return <FileChip file={file} kind="other" {...(open ? { onOpen: open } : {})} />
}

/** Whether a thread's message shows this file in place (`SentFilePreview`) rather than as a chip: a PDF or a sound. */
export const showsInPlace = (path: string): boolean => isAbsolutePath(path) && ['pdf', 'audio'].includes(botFileKind(path))

/**
 * A file of this computer sent with a thread's message, shown in place as a bot chat shows it: a PDF as a card with its
 * first page and page count, a sound in a small player, with the same file menu. `onOpen` opens it in the Files pane.
 */
export function SentFilePreview({ path, name, onOpen }: { path: string; name: string; onOpen?: () => void }) {
  const file = { name, path }
  const opens = onOpen ? { onOpen } : {}
  return botFileKind(path) === 'audio' ? <AudioInline file={file} {...opens} /> : <PdfCard file={file} {...opens} />
}
