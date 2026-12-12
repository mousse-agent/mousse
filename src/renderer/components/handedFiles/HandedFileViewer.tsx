import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import type { HandedFile } from '../../../shared/handedFiles'
import type { FileAsset } from '../../../shared/types'
import { VideoPlayerModal } from '../../chat/components/agent-elements/message-video'
import { attachmentFailureText, attachmentPlaybackText, saveFailureText, threadComputerName } from '../../chat/components/agent-elements/remote-attachments'
import { ipcErrorLine } from '../../lib/errorText'
import { Download, Loader2 } from '../../lib/icons'
import { isDocumentView, viewKindForPath } from '../../utils/fileEditor'
import { DocumentViewer } from '../documents/DocumentViewer'
import { FullScreenButton, useFileViewRegion } from '../fileViewer/FileViewRegion'
import { ImageViewer } from '../fileViewer/ImageViewer'
import { DelayedLoader } from '../ui/DelayedLoader'
import { Modal } from '../ui/Modal'
import { showToast } from '../ui/Toast'

/**
 * A file of another computer's thread opened read-only here, from a copy made whole on this computer (at most 25 MiB):
 * one a reply hands the person, read from that computer by the reply and the file's id (`thread.handedFile`), never by
 * its path; or one kept in the thread's attachment folder there (`thread.attachedFile`). A picture shows as a picture,
 * a PDF or Office file in the document viewer, Markdown rendered and other text as code, as the Files panel shows them;
 * a handed video plays in the chat's video player. Anything else only offers Save as….
 */

/** What the viewer shows of a long text file, as the Files panel reads at most of one. */
const MAX_TEXT_BYTES = 512 * 1024
const PICTURE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

const ThreadFileText = lazy(() => import('./ThreadFileText'))
const CHANGED_NOTICE = 'Changed since it was handed over.'

type Read =
  | { state: 'loading' }
  | { state: 'failed'; message: string; saveable: boolean }
  | { state: 'ready'; data: Uint8Array; mimeType: string; changed: boolean; size: number; mtimeMs?: number; hash?: string }

/** What the viewer shows a file by: its name, its path on its computer (for its kind) and, for a handed file, its type. */
type ShownFile = Pick<HandedFile, 'name' | 'path'> & { type?: HandedFile['type'] }
/** A read of the whole file: its bytes, and whether it changed since it was handed. */
type ReadFile = () => Promise<FileAsset & { changed?: boolean; hash?: string }>
/** The version of the file a preview showed: Save as… is refused once the file is no longer it. */
type Shown = { size: number; mtimeMs?: number; hash?: string }
/** Saves a copy where the person picks, refused when the file is no longer the version shown; `onProgress` hears the bytes written so far. */
type SaveFile = (shown?: Shown, onProgress?: (saved: number, size: number) => void) => Promise<string | null>

function Body({ file, read }: { file: ShownFile; read: Extract<Read, { state: 'ready' }> }) {
  // By the file's own path: its name may be a label the model gave, with no extension.
  const kind = viewKindForPath(file.path)
  const picture = useMemo(
    () => (PICTURE_TYPES.has(read.mimeType) ? URL.createObjectURL(new Blob([read.data as BlobPart], { type: read.mimeType })) : null),
    [read]
  )
  useEffect(() => () => { if (picture) URL.revokeObjectURL(picture) }, [picture])
  if (picture) return <div className="handed-file-viewer-frame"><ImageViewer src={picture} alt={file.name} compact /></div>
  if (isDocumentView(kind)) return <div className="handed-file-viewer-frame"><DocumentViewer kind={kind} path={file.path} data={read.data} compact /></div>
  if (file.type === 'text' || kind === 'text' || kind === 'markdown' || kind === 'html') {
    const text = new TextDecoder().decode(read.data.subarray(0, MAX_TEXT_BYTES))
    if (!text.includes('\0')) {
      return <>
        <Suspense fallback={<DelayedLoader label="Opening" />}>
          <ThreadFileText path={file.path} name={file.name} text={text} />
        </Suspense>
        {read.data.byteLength > MAX_TEXT_BYTES && <p className="pasted-text-preview-cut">Showing the start of this file.</p>}
      </>
    }
  }
  return <p className="handed-file-viewer-state">No preview for this file here. Save a copy to open it.</p>
}

/** A ring that fills with the share saved so far, in place of the spinner once there is a number. */
function ProgressRing({ value, label }: { value: number; label: string }) {
  const r = 5.5
  const length = 2 * Math.PI * r
  return (
    <svg className="handed-file-save-ring" width={14} height={14} viewBox="0 0 14 14" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value * 100)}>
      <circle cx={7} cy={7} r={r} fill="none" stroke="currentColor" strokeOpacity={0.25} strokeWidth={2} />
      <circle cx={7} cy={7} r={r} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeDasharray={length} strokeDashoffset={length * (1 - value)} transform="rotate(-90 7 7)" />
    </svg>
  )
}

/** Save as… under a viewer: says where it went, or why it couldn't. */
function SaveAs({ name, save, shown, failureText }: { name: string; save: SaveFile; shown?: Shown; failureText?: (error: unknown) => string }) {
  const [saving, setSaving] = useState(false)
  // The share written so far (0 to 1), once the person picked where; none while the dialog is open.
  const [progress, setProgress] = useState<number>()
  const run = () => {
    setSaving(true)
    setProgress(undefined)
    // The version shown goes with it: a file that changed since is not saved as if it were what the person saw.
    save(shown, (saved, size) => setProgress(size > 0 ? Math.min(1, saved / size) : 1)).then(
      (path) => { if (path) showToast({ key: 'handed-file-saved', message: `Saved ${name}` }) },
      (error: unknown) => showToast({ key: 'handed-file-saved', tone: 'error', message: failureText?.(error) || ipcErrorLine(error) || `Couldn’t save ${name}.` })
    ).finally(() => { setSaving(false); setProgress(undefined) })
  }
  // Screen readers hear the progress in quarter steps; a progressbar's value changes are not announced by themselves.
  const spoken = progress === undefined ? '' : `Saving ${name}, ${Math.floor(progress * 4) * 25}%`
  return (
    <>
      <button type="button" className="settings-btn handed-file-save" disabled={saving} aria-busy={saving} onClick={run}>
        {!saving ? <Download size={14} aria-hidden />
          : progress === undefined ? <Loader2 size={14} className="spin" aria-hidden />
          : <ProgressRing value={progress} label={`Saving ${name}`} />}
        Save as…
      </button>
      <span className="sr-only" role="status" aria-live="polite">{spoken}</span>
    </>
  )
}

const codeOf = (error: unknown): unknown => (error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined)

/**
 * Why a handed file can't be opened here, in plain words. One too large to preview here can still be saved: Save as…
 * reads it a piece at a time.
 */
function handedFailureText(error: unknown, name: string, computer: string): string {
  return codeOf(error) === 'file_too_large'
    ? `${name} is too large to open here. Save a copy, or open it on ${computer}.`
    : attachmentFailureText(error, name, computer)
}

export function HandedFileViewer({ threadId, messageId, file, onClose }: { threadId: string; messageId: string; file: HandedFile; onClose(): void }) {
  const computer = threadComputerName(threadId)
  const save: SaveFile = (shown, onProgress) => window.mousse.threads.saveHandedFile(threadId, messageId, file.id, file.name, shown, onProgress)
  const saveFailure = (error: unknown) => saveFailureText(error, file.name, computer)
  // A video plays in the chat's player, from its copy here.
  if (viewKindForPath(file.path) === 'video') {
    return <HandedVideoViewer threadId={threadId} messageId={messageId} file={file} save={save} saveFailure={saveFailure} onClose={onClose} />
  }
  return (
    <ThreadFileViewer
      file={file}
      read={() => window.mousse.threads.handedFile(threadId, messageId, file.id)}
      save={save}
      readKey={JSON.stringify([threadId, messageId, file.id])}
      failureText={(error) => handedFailureText(error, file.name, computer)}
      saveableFailure={(error) => codeOf(error) === 'file_too_large'}
      saveFailureText={saveFailure}
      onClose={onClose}
    />
  )
}

type Media = { url: string | null; size?: number; mtimeMs?: number; changed?: boolean; failure?: string; saveable?: boolean }

function HandedVideoViewer({ threadId, messageId, file, save, saveFailure, onClose }: {
  threadId: string
  messageId: string
  file: HandedFile
  save: SaveFile
  saveFailure(error: unknown): string
  onClose(): void
}) {
  const [media, setMedia] = useState<Media>()
  const computer = threadComputerName(threadId)
  useEffect(() => {
    let live = true
    let url: string | undefined
    const release = (handle: string) => { void window.mousse.fs.releaseMediaUrl(handle).catch(() => undefined) }
    setMedia(undefined)
    window.mousse.threads.handedFileMedia(threadId, messageId, file.id, file.path).then(
      (opened) => {
        if (!live) {
          if (opened) release(opened.url)
          return
        }
        url = opened?.url
        setMedia(opened ? { url: opened.url, size: opened.size, changed: opened.changed === true, ...(opened.mtimeMs !== undefined ? { mtimeMs: opened.mtimeMs } : {}) } : { url: null })
      },
      (error: unknown) => { if (live) setMedia({ url: null, failure: handedFailureText(error, file.name, computer), saveable: codeOf(error) === 'file_too_large' }) }
    )
    return () => {
      live = false
      if (url) release(url)
    }
  }, [threadId, messageId, file.id, file.path, file.name, computer])
  const shown = media?.url && media.size !== undefined ? { size: media.size, ...(media.mtimeMs !== undefined ? { mtimeMs: media.mtimeMs } : {}) } : undefined
  return (
    <VideoPlayerModal
      filename={file.name}
      url={media === undefined ? undefined : media.url}
      failure={media?.failure ?? attachmentPlaybackText(file.name, computer)}
      {...(media?.url && media.changed ? { notice: CHANGED_NOTICE } : {})}
      footer={media?.failure && !media.saveable ? undefined : <SaveAs name={file.name} save={save} shown={shown} failureText={saveFailure} />}
      onClose={onClose}
    />
  )
}

/** A file in the attachment folder of another computer's thread, copied here whole and opened from the copy. */
export function AttachedFileViewer({ threadId, path, name, onClose }: { threadId: string; path: string; name: string; onClose(): void }) {
  return (
    <ThreadFileViewer
      file={{ name, path }}
      read={() => window.mousse.threads.attachedFile(threadId, path)}
      save={(shown) => window.mousse.threads.saveAttachedFile(threadId, path, name, shown)}
      readKey={JSON.stringify([threadId, path])}
      failureText={(error) => attachmentFailureText(error, name, threadComputerName(threadId))}
      onClose={onClose}
    />
  )
}

function ThreadFileViewer({ file, read: readFile, save, readKey, failureText, saveableFailure, saveFailureText: saveFailure, onClose }: {
  file: ShownFile
  read: ReadFile
  save: SaveFile
  /** Changes when the viewer shows another file: it is read again. */
  readKey: string
  failureText?: (error: unknown) => string
  /** A failed read after which Save as… still works (it reads the file its own way). */
  saveableFailure?: (error: unknown) => boolean
  saveFailureText?: (error: unknown) => string
  onClose(): void
}) {
  const [read, setRead] = useState<Read>({ state: 'loading' })
  useEffect(() => {
    let live = true
    setRead({ state: 'loading' })
    readFile().then(
      (asset) => {
        if (!live) return
        const data = asset.data instanceof Uint8Array ? asset.data : Uint8Array.from(asset.data as ArrayLike<number>)
        setRead({ state: 'ready', data, mimeType: asset.mimeType, changed: asset.changed === true, size: asset.size, ...(typeof asset.mtimeMs === 'number' ? { mtimeMs: asset.mtimeMs } : {}), ...(typeof asset.hash === 'string' ? { hash: asset.hash } : {}) })
      },
      (error: unknown) => {
        if (live) setRead({ state: 'failed', message: failureText?.(error) || ipcErrorLine(error) || `Couldn’t open ${file.name}.`, saveable: saveableFailure?.(error) === true })
      }
    )
    return () => { live = false }
    // Read once per file shown, not on each render's new callbacks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readKey, file.name])
  const shown = read.state === 'ready'
    ? { size: read.size, ...(read.mtimeMs !== undefined ? { mtimeMs: read.mtimeMs } : {}), ...(read.hash !== undefined ? { hash: read.hash } : {}) }
    : undefined
  // Full screen once there is something to show: the file over the whole window, its name and the way back above it.
  const region = useFileViewRegion(read.state === 'ready')
  // On the window, not in the transcript it opened from: the transcript's fade mask and layers would show through it.
  return createPortal(
    <Modal
      open
      className="pasted-text-preview handed-file-viewer"
      title={file.name}
      onClose={onClose}
      footer={read.state === 'failed' && !read.saveable ? undefined : <>
        {read.state === 'ready' && <FullScreenButton region={region} className="settings-icon-btn" />}
        <SaveAs name={file.name} save={save} shown={shown} {...(saveFailure ? { failureText: saveFailure } : {})} />
      </>}
    >
      {read.state === 'ready' && read.changed && <p className="handed-file-viewer-state">{CHANGED_NOTICE}</p>}
      {read.state === 'loading' ? <DelayedLoader label="Opening" />
        : read.state === 'failed' ? <p className="handed-file-viewer-state" role="alert">{read.message}</p>
        : <div ref={region.ref} tabIndex={-1} className={`handed-file-region file-view-region${region.fullScreen ? ' is-file-full-screen' : ''}`} onKeyDown={region.onKeyDown}>
          {region.fullScreen && <div className="handed-file-full-bar">
            <span className="handed-file-full-name" title={file.path}>{file.name}</span>
            <FullScreenButton region={region} className="settings-icon-btn" />
          </div>}
          <region.Provider><Body file={file} read={read} /></region.Provider>
        </div>}
    </Modal>,
    document.body
  )
}
