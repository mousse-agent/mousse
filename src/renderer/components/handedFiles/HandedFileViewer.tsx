import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import type { HandedFile } from '../../../shared/handedFiles'
import type { FileAsset } from '../../../shared/types'
import { attachmentFailureText, saveFailureText, threadComputerName } from '../../chat/components/agent-elements/remote-attachments'
import { ipcErrorLine } from '../../lib/errorText'
import { Download, Loader2 } from '../../lib/icons'
import type { HandedFileTarget } from '../../stores/filesStore'
import { isDocumentView, viewKindForPath } from '../../utils/fileEditor'
import { DocumentViewer } from '../documents/DocumentViewer'
import { FullScreenButton, useFileViewRegion } from '../fileViewer/FileViewRegion'
import { ImageViewer } from '../fileViewer/ImageViewer'
import { VideoPlayer } from '../media/VideoPlayer'
import { DelayedLoader } from '../ui/DelayedLoader'
import { Modal } from '../ui/Modal'
import { showToast } from '../ui/Toast'
import { announceHandedFileRead } from './handedFileReads'

/**
 * A file of another computer's thread opened read-only here, from a copy made whole on this computer (at most 25 MiB):
 * one a reply hands the person, read from that computer by the reply and the file's id (`thread.handedFile`), never by
 * its path, in a tab of the Files panel (`HandedFileTab`); or one kept in the thread's attachment folder there
 * (`thread.attachedFile`), in a dialog (`AttachedFileViewer`). A picture shows as a picture, a PDF or Office file in the
 * document viewer, Markdown rendered and other text as code, as the Files panel shows them; a handed video plays from a
 * stream. Anything else only offers Save as….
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

function Body({ file, read, compact = true }: { file: ShownFile; read: Extract<Read, { state: 'ready' }>; compact?: boolean }) {
  // By the file's own path: its name may be a label the model gave, with no extension.
  const kind = viewKindForPath(file.path)
  const picture = useMemo(
    () => (PICTURE_TYPES.has(read.mimeType) ? URL.createObjectURL(new Blob([read.data as BlobPart], { type: read.mimeType })) : null),
    [read]
  )
  useEffect(() => () => { if (picture) URL.revokeObjectURL(picture) }, [picture])
  if (picture) return <div className="handed-file-viewer-frame"><ImageViewer src={picture} alt={file.name} compact={compact} /></div>
  if (isDocumentView(kind)) return <div className="handed-file-viewer-frame"><DocumentViewer kind={kind} path={file.path} data={read.data} compact={compact} /></div>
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
function SaveAs({ name, save, shown, failureText, className = 'settings-btn' }: { name: string; save: SaveFile; shown?: Shown; failureText?: (error: unknown) => string; className?: string }) {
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
      <button type="button" className={`${className} handed-file-save`} disabled={saving} aria-busy={saving} onClick={run}>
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
export function handedFailureText(error: unknown, name: string, computer: string): string {
  return codeOf(error) === 'file_too_large'
    ? `${name} is too large to open here. Save a copy, or open it on ${computer}.`
    : attachmentFailureText(error, name, computer)
}

/** What a handed file's tab has read: the file's bytes, or the stream of a video (null: it can't be streamed here). */
type TabRead =
  | { state: 'loading' }
  | { state: 'failed'; message: string; saveable: boolean }
  | { state: 'ready'; changed: boolean; shown?: Shown; file?: Extract<Read, { state: 'ready' }>; videoUrl?: string | null }

/**
 * A file a reply of another computer's thread handed the person, in its read-only tab of the Files panel. It is read
 * from that computer by the reply and the file's id, wherever the file is, never by its path. A video streams from
 * there; its stream is let go when the tab closes, reads again or goes off screen. The tab says when the file changed
 * since it was handed, offers Save as…, and one too large to show here can still be saved. What a read finds goes to
 * the reply's chips, which ask again whether the file changed or is gone.
 */
export function HandedFileTab({ file }: { file: HandedFileTarget }) {
  const { threadId, messageId, fileId, name, path } = file
  const computer = threadComputerName(threadId)
  const video = viewKindForPath(path) === 'video'
  const [read, setRead] = useState<TabRead>({ state: 'loading' })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    let url: string | undefined
    const release = (handle: string) => { void window.mousse.fs.releaseMediaUrl(handle).catch(() => undefined) }
    const settled = () => announceHandedFileRead(threadId, messageId)
    const failed = (error: unknown) => {
      if (live) setRead({ state: 'failed', message: handedFailureText(error, name, computer), saveable: codeOf(error) === 'file_too_large' })
      settled()
    }
    setRead({ state: 'loading' })
    if (video) {
      window.mousse.threads.handedFileMedia(threadId, messageId, fileId, path).then((opened) => {
        if (!live) {
          if (opened) release(opened.url)
          return
        }
        url = opened?.url
        setRead(opened
          ? {
            state: 'ready', changed: opened.changed === true, videoUrl: opened.url,
            ...(opened.size !== undefined ? { shown: { size: opened.size, ...(opened.mtimeMs !== undefined ? { mtimeMs: opened.mtimeMs } : {}) } } : {})
          }
          : { state: 'ready', changed: false, videoUrl: null })
        settled()
      }, failed)
    } else {
      // Typed as ThreadFileViewer reads it: a handed file's read may name its content's hash.
      const readFile: ReadFile = () => window.mousse.threads.handedFile(threadId, messageId, fileId)
      readFile().then((asset) => {
        if (live) {
          const data = asset.data instanceof Uint8Array ? asset.data : Uint8Array.from(asset.data as ArrayLike<number>)
          const shown: Shown = { size: asset.size, ...(typeof asset.mtimeMs === 'number' ? { mtimeMs: asset.mtimeMs } : {}), ...(typeof asset.hash === 'string' ? { hash: asset.hash } : {}) }
          const changed = asset.changed === true
          setRead({ state: 'ready', changed, shown, file: { state: 'ready', data, mimeType: asset.mimeType, changed, ...shown } })
        }
        settled()
      }, failed)
    }
    return () => {
      live = false
      if (url) release(url)
    }
    // A new target (the file opened again from its reply) reads it again, so Save as… names the version now shown.
  }, [file, threadId, messageId, fileId, path, name, computer, video, attempt])
  const save: SaveFile = (shown, onProgress) => window.mousse.threads.saveHandedFile(threadId, messageId, fileId, name, shown, onProgress)
  const saveAs = <SaveAs name={name} save={save} shown={read.state === 'ready' ? read.shown : undefined} className="btn btn-sm"
    failureText={(error) => saveFailureText(error, name, computer)} />
  if (read.state === 'loading') return <DelayedLoader label={`Opening ${name}`} className="files-editor-loader" />
  if (read.state === 'failed') {
    return (
      <div className="panel-error files-conflict" role="alert">
        <span>{read.message}</span>
        <div className="files-conflict-actions">
          {read.saveable && saveAs}
          <button className="btn btn-sm" type="button" onClick={() => setAttempt((count) => count + 1)}>Retry open</button>
        </div>
      </div>
    )
  }
  return (
    <div className="files-handed">
      <div className="files-handed-bar">
        {read.changed && <span className="files-handed-notice" role="status">{CHANGED_NOTICE}</span>}
        {saveAs}
      </div>
      <div className="files-handed-body">
        {read.file ? <Body file={{ name, path, ...(file.type ? { type: file.type } : {}) }} read={read.file} compact={false} />
          : <div className="files-asset-preview files-video-preview"><VideoPlayer url={read.videoUrl ?? null} label={name} /></div>}
      </div>
    </div>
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
