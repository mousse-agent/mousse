import { useEffect, useMemo, useState } from 'react'
import type { HandedFile } from '../../../shared/handedFiles'
import type { FileAsset } from '../../../shared/types'
import { attachmentFailureText, threadComputerName } from '../../chat/components/agent-elements/remote-attachments'
import { ipcErrorLine } from '../../lib/errorText'
import { isDocumentView, viewKindForPath } from '../../utils/fileEditor'
import { DocumentViewer } from '../documents/DocumentViewer'
import { DelayedLoader } from '../ui/DelayedLoader'
import { Modal } from '../ui/Modal'
import { showToast } from '../ui/Toast'

/**
 * A file of another computer's thread opened read-only here: one a reply hands the person, read from that computer by
 * the reply and the file's id (`thread.handedFile`), never by its path; or one kept in the thread's attachment folder
 * there, copied here whole (`thread.attachedFile`). A picture shows as a picture, a PDF or Office file in the document
 * viewer, text as text; anything else only offers Save as….
 */

/** What the viewer reads of a long text file. */
const MAX_TEXT = 200_000
const PICTURE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

type Read =
  | { state: 'loading' }
  | { state: 'failed'; message: string }
  | { state: 'ready'; data: Uint8Array; mimeType: string; changed: boolean; size: number; mtimeMs?: number; hash?: string }

/** What the viewer shows a file by: its name, its path on its computer (for its kind) and, for a handed file, its type. */
type ShownFile = Pick<HandedFile, 'name' | 'path'> & { type?: HandedFile['type'] }
/** A read of the whole file: its bytes, and whether it changed since it was handed. */
type ReadFile = () => Promise<FileAsset & { changed?: boolean; hash?: string }>
/** Saves a copy where the person picks, refused when the file is no longer the version shown. */
type SaveFile = (shown?: { size: number; mtimeMs?: number; hash?: string }) => Promise<string | null>

function Body({ file, read }: { file: ShownFile; read: Extract<Read, { state: 'ready' }> }) {
  // By the file's own path: its name may be a label the model gave, with no extension.
  const kind = viewKindForPath(file.path)
  const picture = useMemo(
    () => (PICTURE_TYPES.has(read.mimeType) ? URL.createObjectURL(new Blob([read.data as BlobPart], { type: read.mimeType })) : null),
    [read]
  )
  useEffect(() => () => { if (picture) URL.revokeObjectURL(picture) }, [picture])
  if (picture) return <img className="handed-file-viewer-image" src={picture} alt={file.name} draggable={false} />
  if (isDocumentView(kind)) return <DocumentViewer kind={kind} path={file.path} data={read.data} compact />
  if (file.type === 'text' || kind === 'text' || kind === 'markdown' || kind === 'html') {
    const text = new TextDecoder().decode(read.data.subarray(0, MAX_TEXT * 4))
    if (!text.includes('\0')) {
      const cut = text.length > MAX_TEXT || read.data.byteLength > MAX_TEXT * 4
      return <>
        <pre className="pasted-text-preview-body" tabIndex={0}>{text.slice(0, MAX_TEXT)}</pre>
        {cut && <p className="pasted-text-preview-cut">Showing the start of this file.</p>}
      </>
    }
  }
  return <p className="handed-file-viewer-state">No preview for this file here. Save a copy to open it.</p>
}

export function HandedFileViewer({ threadId, messageId, file, onClose }: { threadId: string; messageId: string; file: HandedFile; onClose(): void }) {
  return (
    <ThreadFileViewer
      file={file}
      read={() => window.mousse.threads.handedFile(threadId, messageId, file.id)}
      save={(shown) => window.mousse.threads.saveHandedFile(threadId, messageId, file.id, file.name, shown)}
      readKey={JSON.stringify([threadId, messageId, file.id])}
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

function ThreadFileViewer({ file, read: readFile, save: saveFile, readKey, failureText, onClose }: {
  file: ShownFile
  read: ReadFile
  save: SaveFile
  /** Changes when the viewer shows another file: it is read again. */
  readKey: string
  failureText?: (error: unknown) => string
  onClose(): void
}) {
  const [read, setRead] = useState<Read>({ state: 'loading' })
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let live = true
    setRead({ state: 'loading' })
    readFile().then(
      (asset) => {
        if (!live) return
        const data = asset.data instanceof Uint8Array ? asset.data : Uint8Array.from(asset.data as ArrayLike<number>)
        setRead({ state: 'ready', data, mimeType: asset.mimeType, changed: asset.changed === true, size: asset.size, ...(typeof asset.mtimeMs === 'number' ? { mtimeMs: asset.mtimeMs } : {}), ...(typeof asset.hash === 'string' ? { hash: asset.hash } : {}) })
      },
      (error: unknown) => { if (live) setRead({ state: 'failed', message: failureText?.(error) || ipcErrorLine(error) || `Couldn’t open ${file.name}.` }) }
    )
    return () => { live = false }
    // Read once per file shown, not on each render's new callbacks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readKey, file.name])
  const save = () => {
    setSaving(true)
    // The version shown goes with it: a file that changed since is not saved as if it were what the person saw.
    const shown = read.state === 'ready'
      ? { size: read.size, ...(read.mtimeMs !== undefined ? { mtimeMs: read.mtimeMs } : {}), ...(read.hash !== undefined ? { hash: read.hash } : {}) }
      : undefined
    saveFile(shown).then(
      (path) => { if (path) showToast({ key: 'handed-file-saved', message: `Saved ${file.name}` }) },
      (error: unknown) => showToast({ key: 'handed-file-saved', tone: 'error', message: ipcErrorLine(error) || `Couldn’t save ${file.name}.` })
    ).finally(() => setSaving(false))
  }
  return (
    <Modal
      open
      className="pasted-text-preview handed-file-viewer"
      title={file.name}
      onClose={onClose}
      footer={read.state === 'failed' ? undefined : (
        <button type="button" className="settings-btn" disabled={saving} onClick={save}>Save as…</button>
      )}
    >
      {read.state === 'ready' && read.changed && <p className="handed-file-viewer-state">Changed since it was handed over.</p>}
      {read.state === 'loading' ? <DelayedLoader label="Opening" />
        : read.state === 'failed' ? <p className="handed-file-viewer-state" role="alert">{read.message}</p>
        : <Body file={file} read={read} />}
    </Modal>
  )
}
