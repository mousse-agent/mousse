import { createContext, useContext, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ArrowUp, Pause, Play } from '../../lib/icons'
import type { FileStart } from '../../../shared/fileStart'
import { formatBytes } from '../../../shared/storage'
import { FileExtIcon } from '../../chat/components/agent-elements/icons/file-ext-icon'
import { useNearViewport } from '../../lib/nearViewport'
import { fileLocation, isAbsolutePath } from '../../utils/filesBrowse'
import { readRemoteFile, readRemoteFileInfo } from '../../stores/botsStore'
import { knownRemoteCopy, onRemoteFileCopied, remoteFileToOpen } from '../../stores/remoteBotFiles'
import { PictureCarousel } from '../ui/PictureCarousel'
import { reason, useBotFiles } from './botFilesHost'
import { useBotFileMenu, type BotFileMenuTarget } from './botFileMenu'
import { botFileKey, changedSince, drawnUpTo, shownFileKind, type BotFileKind, type BotShownFile, type FirstPreview } from './botFileKinds'
import { drawPdfPreview, drawVideoPreview, filePreview, keptPreview, type DrawnPreview, type FileStamp } from './filePreviewCache'

/**
 * A bot chat's files that are not pictures, in their message: each is the same small card, with how the file starts (its
 * first words, a PDF's first page, a video's frame, a sound's player) over its name and size, in a row that scrolls
 * sideways when they don't all fit. A video alone plays in the bubble at a good size. Everything waits until it is near
 * the chat's view. A file of a bot of another computer shows its words from there; only a small PDF or video is copied
 * here to draw it, anything else when it is opened or played. Every card has the chat's one file menu
 * (`useBotFileMenu`).
 */

/**
 * Where each video first shows among the chat's loaded messages (`firstPreviews`), and how the chat takes the reader to
 * that message. A later message showing the same one alone says "Same file as above" instead.
 */
export type BotSameFiles = { first: ReadonlyMap<string, FirstPreview>; show(messageId: string, key: string): void }
export const BotSameFilesContext = createContext<BotSameFiles | null>(null)

/** A file's size and write time once read, and how it starts when asked; `failed` when it could not be (gone, or not a file here). */
type Stamp = (FileStamp & { start?: FileStart }) | 'failed' | undefined

/** The size and write time of a file of this computer, read once it is `near`; with `start`, also how it starts. */
export function useFileStamp(path: string, near: boolean, start = false): Stamp {
  const [stamp, setStamp] = useState<{ path: string; value: Stamp }>()
  useEffect(() => {
    if (!near || !path || !isAbsolutePath(path)) return
    const read = window.mousse?.localFiles?.stamp
    if (!read) return
    let live = true
    read(path, start).then((value) => { if (live) setStamp({ path, value }) }, () => { if (live) setStamp({ path, value: 'failed' }) })
    return () => { live = false }
  }, [path, near, start])
  return stamp?.path === path ? stamp.value : undefined
}

/** A file's drawn preview (a PDF's first page, a video's first frame) once `wanted`; `failed` when it can't be drawn. */
export function useDrawnPreview(kind: 'pdf' | 'video', path: string, stamp: Stamp, wanted: boolean): DrawnPreview | 'failed' | undefined {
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
export function useMediaStream(path: string | null, attempt = 0): string | null | undefined {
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

/**
 * The frame around a card or a video: the file's menu on right-click and the menu key, wherever in it they happen (a
 * player's controls included), and its key for "Same file as above" to find it.
 */
function Framed({ target, fileKey, className, style, boxRef, children }: { target: BotFileMenuTarget; fileKey: string; className: string; style?: CSSProperties; boxRef?: (element: HTMLElement | null) => void; children: ReactNode }) {
  const { bind, menu } = useBotFileMenu(target)
  return <div ref={boxRef} className={className} style={style} data-file-preview={fileKey} {...bind}>
    {children}
    {menu}
  </div>
}

/** The box a video or its first frame takes: its own shape, at most 360 wide and 320 tall; 16:9 until its frame is known. */
function videoBox(preview: DrawnPreview | 'failed' | undefined): CSSProperties {
  const shape = typeof preview === 'object' ? preview : { width: 16, height: 9 }
  const width = Math.round(Math.min(360, (320 * shape.width) / shape.height))
  return { width, aspectRatio: `${shape.width} / ${shape.height}` }
}

/** A file as it shows: its place here (empty for one of another computer until a copy is here), what is known of it, and how it opens. */
type Shown = { path: string; size?: number; start?: FileStart; stamp: Stamp; /** Read, or not to be: what the card has is all there is. */ known: boolean; open?: () => void; /** Copies it here, to play it; whether it is here then. */ copy?: () => Promise<boolean> }

/** A PDF or video of another computer's bot this small is copied here on its own, to draw it. */
const COPIED_UP_TO = 10 * 1024 * 1024

/**
 * `file` of the message `messageId`, read once it is `near`. A file of a bot of another computer says its size and how it
 * starts from there (`bots.remote.fileInfo`), and opens by reading it again for this message: a copy here may be of the
 * file as an earlier message had it.
 */
function useShownFile(file: BotShownFile, kind: BotFileKind, near: boolean, messageId?: string): Shown {
  const host = useBotFiles()
  const botId = host?.botId
  const ref = host ? file.remote : undefined
  const [copied, setCopied] = useState(() => (botId && ref ? knownRemoteCopy(botId, ref) : undefined))
  const [info, setInfo] = useState<{ size: number; start?: FileStart } | 'failed'>()
  useEffect(() => {
    if (!botId || !ref) return
    setCopied(knownRemoteCopy(botId, ref))
    return onRemoteFileCopied((changed) => { if (changed === botId) setCopied(knownRemoteCopy(botId, ref)) })
  }, [botId, ref])
  const path = ref ? (kind === 'other' ? '' : copied ?? '') : file.path
  const stamp = useFileStamp(path, near, kind === 'other')
  const read = () => remoteFileToOpen(botId!, ref!, readRemoteFile, messageId, (at) => window.mousse.localFiles.open(at))
  const failed = (error: unknown) => host?.failed?.(reason(error))
  const asks = near && !!botId && !!ref && !path
  useEffect(() => {
    if (!asks) return
    let live = true
    readRemoteFileInfo(botId!, ref!).then((value) => {
      if (!live) return
      setInfo(value)
      // Drawn from a copy here, which every card of the file then shows.
      if ((kind === 'pdf' || kind === 'video') && value.size <= COPIED_UP_TO) void read().catch(() => undefined)
    }, () => { if (live) setInfo('failed') })
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asks, botId, ref, kind, messageId])
  if (!host || (!ref && !file.path)) return { path: '', stamp: undefined, known: true }
  const here = typeof stamp === 'object' ? stamp : undefined
  const there = typeof info === 'object' ? info : undefined
  const about = here ?? there
  return {
    path,
    stamp,
    known: !!stamp || !!info,
    ...(about ? { size: about.size } : {}),
    ...(about?.start ? { start: about.start } : {}),
    open: ref ? () => { void read().then(host.open, failed) } : () => host.open(file.path),
    ...(ref ? { copy: () => read().then(() => true, (error: unknown) => { failed(error); return false }) } : {})
  }
}

const targetOf = (file: BotShownFile, kind: BotFileKind, shown: Shown, video?: () => HTMLVideoElement | null): BotFileMenuTarget => ({
  kind, name: file.name, ...(shown.path ? { path: shown.path } : {}), ...(file.remote ? { remote: file.remote } : {}), ...(shown.open ? { onOpen: shown.open } : {}), ...(video ? { video } : {})
})

/** A name cut in its middle when it is too long, so what it starts with and its type both show. */
function FileName({ name }: { name: string }) {
  const end = name.lastIndexOf('.')
  const at = end > 0 && name.length - end <= 6 ? Math.max(1, end - 3) : name.length
  return <span className="bot-file-card-name"><span>{name.slice(0, at)}</span>{name.slice(at)}</span>
}

/** How a file starts, in small type: a table's first rows, else its heading and first lines. */
function StartWords({ id, start }: { id: string; start: FileStart }) {
  const lines = start.text.split('\n')
  if (start.text.includes('\t')) return <span id={id} className="bot-file-card-words is-table">{lines.map((line, row) => <span key={row}>{line.split('\t').map((cell, column) => <span key={column}>{cell}</span>)}</span>)}</span>
  return <span id={id} className={`bot-file-card-words${start.code ? ' is-code' : ''}`}>
    {start.title && <strong>{start.title}</strong>}
    {lines.map((line, at) => <span key={at}>{line}</span>)}
  </span>
}

/** One file as a small card; a click opens it in the Files pane. */
function FileCard({ file, messageId }: { file: BotShownFile; messageId?: string }) {
  const kind = shownFileKind(file)
  const words = useId()
  const [box, setBox] = useState<HTMLElement | null>(null)
  const near = useNearViewport(box)
  const shown = useShownFile(file, kind, near, messageId)
  const draws = kind === 'pdf' || kind === 'video' ? kind : undefined
  const preview = useDrawnPreview(draws ?? 'pdf', shown.path, shown.stamp, near && !!draws && (shown.size ?? 0) <= drawnUpTo(draws))
  const drawn = draws && typeof preview === 'object' ? preview : undefined
  const waits = !shown.known || (!!draws && !!shown.path && shown.stamp !== 'failed' && preview === undefined && (shown.size ?? 0) <= drawnUpTo(draws))
  const pages = drawn?.pages
  const details = [pages ? `${pages} ${pages === 1 ? 'page' : 'pages'}` : undefined, shown.size === undefined ? undefined : formatBytes(shown.size)].filter(Boolean).join(' · ')
  return <Framed target={targetOf(file, kind, shown)} fileKey={botFileKey(file)} className="bot-file-card" boxRef={setBox}>
    <button type="button" className="bot-file-card-open" aria-label={`Open ${file.name}`} aria-describedby={!drawn && shown.start ? words : undefined} title={file.remote ?? (file.path || undefined)} onClick={shown.open} disabled={!shown.open}>
      <span className="bot-file-card-face">
        {drawn ? <img src={drawn.url} alt="" draggable={false} />
          : shown.start ? <StartWords id={words} start={shown.start} />
          : !waits && kind !== 'audio' && kind !== 'video' && <FileExtIcon filename={file.name} className="bot-file-card-type" />}
        {kind === 'video' && <span className="bot-file-video-play" aria-hidden><Play size={16} /></span>}
      </span>
      <span className="bot-file-card-foot">
        <FileExtIcon filename={file.name} className="bot-file-card-icon" />
        <span className="bot-file-card-text"><FileName name={file.name} /><span className="bot-file-card-size">{details}</span></span>
      </span>
    </button>
    {kind === 'audio' && shown.open && <SoundPlayer name={file.name} path={shown.path} copy={shown.copy} />}
  </Framed>
}

/** A length of sound as m:ss. */
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`

/** A sound's player over its card's face: Play, then Pause with how far it is, which also moves it. */
function SoundPlayer({ name, path, copy }: { name: string; path: string; copy?: () => Promise<boolean> }) {
  const sound = useRef<HTMLAudioElement>(null)
  // Each press of Play after one that failed opens the stream again.
  const [asked, setAsked] = useState(0)
  const [failed, setFailed] = useState(0)
  const [now, setNow] = useState({ at: 0, length: 0, playing: false })
  const url = useMediaStream(asked && path ? path : null, asked)
  const broken = !!asked && (url === null || failed === asked)
  const note = () => {
    const player = sound.current
    if (player) setNow({ at: player.currentTime, length: Number.isFinite(player.duration) ? player.duration : 0, playing: !player.paused })
  }
  const press = () => {
    if (!asked || broken) {
      setAsked(asked + 1)
      // Not copied: the chat says why, and Play asks again.
      if (!path) void copy?.().then((here) => { if (!here) setAsked(0) })
    } else if (now.playing) sound.current?.pause()
    else void sound.current?.play().catch(() => undefined)
  }
  return <span className="bot-file-card-sound">
    {url && !broken && <audio ref={sound} src={url} autoPlay preload="metadata" onPlay={note} onPause={note} onTimeUpdate={note} onDurationChange={note} onError={() => setFailed(asked)} />}
    <button type="button" className="bot-file-video-play" aria-label={`${now.playing && !broken ? 'Pause' : 'Play'} ${name}`} aria-busy={(!!asked && !url && !broken) || undefined} onClick={press}>{now.playing && !broken ? <Pause size={16} aria-hidden /> : <Play size={16} aria-hidden />}</button>
    {broken ? <span className="bot-file-card-note" role="status">Can't be played here</span>
      : now.length > 0 && <>
        <input type="range" className="bot-file-card-seek" aria-label={`Place in ${name}`} aria-valuetext={`${clock(now.at)} of ${clock(now.length)}`} min={0} max={now.length} step="any" value={now.at} style={{ '--played': `${(now.at / now.length) * 100}%` } as CSSProperties} onChange={(event) => { if (sound.current) { sound.current.currentTime = Number(event.target.value); note() } }} />
        <span className="bot-file-card-note" aria-hidden>{clock(now.at)} / {clock(now.length)}</span>
      </>}
  </span>
}

/**
 * A video alone in its message: its first frame and a Play button until played, then the player's own controls (play and
 * pause, seek, volume, full screen). Nothing plays on its own; the stream is opened at Play and let go when the message
 * leaves.
 */
function VideoInline({ file, messageId }: { file: BotShownFile; messageId?: string }) {
  const [box, setBox] = useState<HTMLElement | null>(null)
  const near = useNearViewport(box)
  const shown = useShownFile(file, 'video', near, messageId)
  const [playing, setPlaying] = useState(false)
  const [failed, setFailed] = useState(false)
  const player = useRef<HTMLVideoElement>(null)
  const preview = useDrawnPreview('video', shown.path, shown.stamp, near && (shown.size ?? 0) <= drawnUpTo('video'))
  const url = useMediaStream(playing && shown.path ? shown.path : null)
  // Gone, or not sent yet: its card, as any other file's.
  if (shown.stamp === 'failed' || !shown.open) return <FileCard file={file} messageId={messageId} />
  const frame = typeof preview === 'object' ? preview.url : undefined
  return <Framed target={targetOf(file, 'video', shown, () => player.current)} fileKey={botFileKey(file)} className="bot-file-video" style={videoBox(preview)} boxRef={setBox}>
    {playing && (failed || url === null)
      ? <p className="bot-file-video-failed" role="status">This video can't be played here.</p>
      : playing && url
      ? <video ref={player} src={url} poster={frame} crossOrigin="anonymous" controls autoPlay playsInline preload="metadata" aria-label={file.name} onError={() => setFailed(true)} />
      : <button type="button" className="bot-file-video-poster" aria-label={`Play ${file.name}`} aria-busy={playing || undefined} onClick={() => { setPlaying(true); if (!shown.path) void shown.copy?.().then((here) => { if (!here) setPlaying(false) }) }}>
        {frame && <img src={frame} alt="" draggable={false} />}
        <span className="bot-file-video-play" aria-hidden><Play size={18} /></span>
      </button>}
    {!playing && <span className="bot-file-video-caption" aria-hidden>{file.name}{shown.size === undefined ? '' : ` · ${formatBytes(shown.size)}`}</span>}
  </Framed>
}

/**
 * "Same file as above": a small link that takes the reader to the message that already shows this video. A file of this
 * computer written after that message was sent is not the one it showed: it shows here instead.
 */
function SameVideo({ file, first, same, messageId }: { file: BotShownFile; first: FirstPreview; same: BotSameFiles; messageId?: string }) {
  const stamp = useFileStamp(file.path, true)
  if (file.path && typeof stamp === 'object' && changedSince(first, stamp.mtimeMs)) return <VideoInline file={file} messageId={messageId} />
  return <button type="button" className="bot-file-same" title={file.name} aria-label={`Same file as above: ${file.name}`} onClick={() => same.show(first.id, botFileKey(file))}>
    <ArrowUp size={12} aria-hidden /><span>Same file as above</span><span className="bot-file-same-name">{file.name}</span>
  </button>
}

/** A message's files that are not pictures (`previewFiles`). `messageId`: the message they belong to. */
export function BotFilePreviews({ files, messageId }: { files: readonly BotShownFile[]; messageId?: string }) {
  const same = useContext(BotSameFilesContext)
  const [file] = files
  if (!file) return null
  if (files.length > 1) return <div className="bot-file-previews"><PictureCarousel count={files.length} label={`${files.length} files`} noun="file">
    {files.map((each, index) => <FileCard key={`${index}:${botFileKey(each)}`} file={each} messageId={messageId} />)}
  </PictureCarousel></div>
  const first = messageId ? same?.first.get(botFileKey(file)) : undefined
  return <div className="bot-file-previews">{
    shownFileKind(file) !== 'video' ? <FileCard key={botFileKey(file)} file={file} messageId={messageId} />
      : first && first.id !== messageId && same ? <SameVideo key={botFileKey(file)} file={file} first={first} same={same} messageId={messageId} />
      : <VideoInline key={botFileKey(file)} file={file} messageId={messageId} />
  }</div>
}
