import { useEffect, useRef, useState, type ReactNode } from 'react'
import { HANDED_FILE_PREVIEW_BYTES, type HandedFile } from '../../../shared/handedFiles'
import { REPLY_IMAGE_MAX_BYTES, SHOWN_IMAGE_TYPES } from '../../../shared/replyImages'
import { MessageImage } from '../../chat/components/agent-elements/message-image'
import { threadComputerName } from '../../chat/components/agent-elements/remote-attachments'
import { PictureFrame, ThreadFileImage, usePictureFrame } from '../../chat/components/agent-elements/thread-images'
import { viewKindForPath } from '../../utils/fileEditor'
import { useFileImage } from '../bots/BotImages'
import { LoadPreview, PDF_AUTO_BYTES, ShownFile } from '../bots/BotFilePreviews'
import { useBotFileMenu, type BotFileMenuTarget } from '../bots/botFileMenu'
import { botFileKind, LARGE_PREVIEW_BYTES, PDF_READ_MAX_BYTES } from '../bots/botFileKinds'
import { drawPdfData } from '../bots/filePreviewCache'
import { showToast } from '../ui/Toast'
import { announceHandedFileRead } from './handedFileReads'
import { handedFailureText } from './HandedFileViewer'
import './handedFilePreviews.css'

/**
 * A file a thread's reply hands the person, shown in place under the reply: a video and a sound play there, a picture
 * shows there, and a PDF is a card with its first page that opens in Files. A file of this computer shows as a bot's
 * chat shows one (`ShownFile`), read once near the view; a large one waits for Load preview. A file of another
 * computer's thread always waits for Load preview, since showing it copies it here whole, and one over what such a copy
 * may be keeps its chip. Whatever can't be shown keeps its chip too, which opens it in Files.
 */

export type HandedPreviewKind = 'image' | 'video' | 'audio' | 'pdf'

/** How a handed file shows in place; null for one that is only a chip. A picture or a PDF is one by its bytes. */
export function handedPreviewKind(file: Pick<HandedFile, 'type' | 'path'>): HandedPreviewKind | null {
  if (file.type === 'image') return 'image'
  if (viewKindForPath(file.path) === 'video') return 'video'
  const kind = botFileKind(file.path)
  if (kind === 'audio') return 'audio'
  return kind === 'pdf' && file.type === 'pdf' ? 'pdf' : null
}

/** The largest file of this computer whose preview is read without asking, and the largest one read at all. */
const LOCAL_LIMITS: Record<HandedPreviewKind, { auto: number; most: number }> = {
  image: { auto: REPLY_IMAGE_MAX_BYTES, most: PDF_READ_MAX_BYTES },
  video: { auto: LARGE_PREVIEW_BYTES, most: Infinity },
  audio: { auto: Infinity, most: Infinity },
  pdf: { auto: PDF_AUTO_BYTES, most: PDF_READ_MAX_BYTES }
}

const AUDIO_TYPES: Record<string, string> = { mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg' }

/** The files whose preview was asked for in this window: scrolled away and back, they show again without asking. */
const askedFor = new Set<string>()

export function HandedFilePreview({ file, kind, remote, threadId, messageId, onOpen, chip }: {
  file: HandedFile
  kind: HandedPreviewKind
  /** The file is on another computer: read from there by the reply and the file's id, never by its path. */
  remote: boolean
  threadId: string | null
  messageId?: string
  onOpen(): void
  /** The file's chip, for when it isn't shown in place. */
  chip: ReactNode
}) {
  const key = `${threadId}\n${messageId}\n${file.id}`
  const [asked, setAsked] = useState(() => askedFor.has(key))
  // Load preview was pressed just now: only then is a failure said, not when a preview is read again on its own.
  const pressed = useRef(false)
  const limits = LOCAL_LIMITS[kind]
  const shows = remote ? Boolean(threadId && messageId) && file.size <= HANDED_FILE_PREVIEW_BYTES : file.size <= limits.most
  if (!shows) return <>{chip}</>
  if (!asked && (remote || file.size > limits.auto)) {
    return <div className="handed-file-waiting">
      {chip}
      <LoadPreview name={file.name} onLoad={() => { pressed.current = true; askedFor.add(key); setAsked(true) }} />
    </div>
  }
  if (remote) {
    return <RemotePreview key={key} file={file} kind={kind} threadId={threadId!} messageId={messageId!} onOpen={onOpen} chip={chip}
      onFailed={(message) => {
        askedFor.delete(key)
        setAsked(false)
        if (pressed.current) showToast({ key: 'handed-file-preview', tone: 'error', message })
        pressed.current = false
      }} />
  }
  if (kind === 'image') return <LocalPicture file={file} onOpen={onOpen} chip={chip} />
  return <ShownFile file={{ name: file.name, path: file.path }} kind={kind} onOpen={onOpen} loadLarge={asked} />
}

/** A picture of this computer: a click opens it large, a right-click has the file menu. */
function LocalPicture({ file, onOpen, chip }: { file: HandedFile; onOpen(): void; chip: ReactNode }) {
  const image = useFileImage(file.path, false)
  const { bind, menu } = useBotFileMenu(image?.url ? { kind: 'image', name: file.name, path: file.path, onOpen, imageUrl: image.url } : null)
  return <div className="handed-file-picture" {...bind}>
    <ThreadFileImage path={file.path} alt={file.caption || file.name} fallback={chip} />
    {menu}
  </div>
}

type Loaded = { url: string; width?: number; height?: number; pages?: number }

/** What a file of another computer's thread shows as, from a copy made here; `release` lets it go. */
async function loadRemote(file: HandedFile, kind: HandedPreviewKind, threadId: string, messageId: string): Promise<{ loaded: Loaded; release(): void }> {
  if (kind === 'video') {
    const media = await window.mousse.threads.handedFileMedia(threadId, messageId, file.id, file.path)
    if (!media) throw new Error(`${file.name} can’t be played here`)
    return { loaded: { url: media.url }, release: () => { void window.mousse.fs.releaseMediaUrl(media.url).catch(() => undefined) } }
  }
  const asset = await window.mousse.threads.handedFile(threadId, messageId, file.id)
  const data = asset.data instanceof Uint8Array ? asset.data : Uint8Array.from(asset.data as ArrayLike<number>)
  const held = (bytes: Uint8Array, type: string, more: Omit<Loaded, 'url'> = {}) => {
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }))
    return { loaded: { url, ...more }, release: () => URL.revokeObjectURL(url) }
  }
  if (kind === 'pdf') {
    const page = await drawPdfData(data)
    return held(page.data, page.mimeType, { width: page.width, height: page.height, ...(page.pages ? { pages: page.pages } : {}) })
  }
  if (kind === 'audio') return held(data, AUDIO_TYPES[/\.([a-z0-9]+)$/i.exec(file.path)?.[1]?.toLowerCase() ?? ''] ?? asset.mimeType)
  if (!SHOWN_IMAGE_TYPES.has(asset.mimeType)) throw new Error(`${file.name} is not a picture`)
  return held(data, asset.mimeType)
}

/** A file of another computer's thread, asked for: its chip while it is copied here, then its preview. */
function RemotePreview({ file, kind, threadId, messageId, onOpen, onFailed, chip }: {
  file: HandedFile
  kind: HandedPreviewKind
  threadId: string
  messageId: string
  onOpen(): void
  onFailed(message: string): void
  chip: ReactNode
}) {
  const [loaded, setLoaded] = useState<Loaded>()
  const [shape, setShape] = useState<{ width: number; height: number }>()
  const video = useRef<HTMLVideoElement>(null)
  const failed = useRef(onFailed)
  failed.current = onFailed
  const frame = usePictureFrame(`${threadId}\n${messageId}\n${file.id}`)
  useEffect(() => {
    let live = true
    let release: (() => void) | undefined
    loadRemote(file, kind, threadId, messageId).then((read) => {
      if (!live) return read.release()
      release = read.release
      setLoaded(read.loaded)
    }, (error: unknown) => {
      if (live) failed.current(handedFailureText(error, file.name, threadComputerName(threadId)))
    }).finally(() => announceHandedFileRead(threadId, messageId))
    return () => {
      live = false
      release?.()
    }
    // Read once per file: a message drawn again gives a new record of the same file.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, messageId, file.id, kind])
  const target: BotFileMenuTarget = {
    kind, name: file.name, remote: file.path, onOpen,
    ...(kind === 'image' && loaded ? { imageUrl: loaded.url } : {}),
    ...(kind === 'video' ? { video: () => video.current } : {})
  }
  const { bind, menu } = useBotFileMenu(loaded ? target : null)
  if (!loaded) {
    return <div className="handed-file-waiting">
      {chip}
      <LoadPreview name={file.name} busy onLoad={() => undefined} />
    </div>
  }
  const broken = () => onFailed(handedFailureText(new Error(`${file.name} can’t be shown here`), file.name, threadComputerName(threadId)))
  if (kind === 'image') {
    return <div className="handed-file-picture" {...bind}>
      <PictureFrame state="shown" style={frame.style} label={file.name}>
        <MessageImage framed src={loaded.url} alt={file.caption || file.name} onLoad={frame.onLoad} onError={broken} />
      </PictureFrame>
      {menu}
    </div>
  }
  if (kind === 'audio') {
    return <div className="bot-file-audio" {...bind}>
      <audio src={loaded.url} controls preload="metadata" aria-label={file.name} onError={broken} />
      {menu}
    </div>
  }
  if (kind === 'pdf') {
    return <div className="bot-file-pdf" {...bind}>
      <button type="button" className="bot-file-pdf-open" aria-label={`Open ${file.name}`} title={file.path} onClick={onOpen}>
        <span className="bot-file-pdf-page" style={{ aspectRatio: `${loaded.width} / ${loaded.height}` }}><img src={loaded.url} alt="" draggable={false} /></span>
        <span className="bot-file-pdf-text">
          <span className="bot-file-pdf-name">{file.name}</span>
          <span className="bot-file-pdf-details">{loaded.pages === 1 ? '1 page' : `${loaded.pages} pages`}</span>
        </span>
      </button>
      {menu}
    </div>
  }
  const box = shape ?? { width: 16, height: 9 }
  return <div className="bot-file-video" style={{ width: Math.round(Math.min(360, (320 * box.width) / box.height)), aspectRatio: `${box.width} / ${box.height}` }} {...bind}>
    <video ref={video} src={loaded.url} crossOrigin="anonymous" controls playsInline preload="metadata" aria-label={file.name} onError={broken}
      onLoadedMetadata={({ currentTarget }) => { if (currentTarget.videoWidth && currentTarget.videoHeight) setShape({ width: currentTarget.videoWidth, height: currentTarget.videoHeight }) }} />
    {menu}
  </div>
}
