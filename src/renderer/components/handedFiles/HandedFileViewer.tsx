import { useEffect, useMemo, useState } from 'react'
import type { HandedFile } from '../../../shared/handedFiles'
import { ipcErrorLine } from '../../lib/errorText'
import { isDocumentView, viewKindForPath } from '../../utils/fileEditor'
import { DocumentViewer } from '../documents/DocumentViewer'
import { DelayedLoader } from '../ui/DelayedLoader'
import { Modal } from '../ui/Modal'
import { showToast } from '../ui/Toast'

/**
 * A file a reply of another computer's thread hands the person, opened read-only here: read from that computer by the
 * reply and the file's id (`thread.handedFile`), never by its path. A picture shows as a picture, a PDF or Office file in
 * the document viewer, text as text; anything else only offers Save as….
 */

/** What the viewer reads of a long text file. */
const MAX_TEXT = 200_000
const PICTURE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

type Read =
  | { state: 'loading' }
  | { state: 'failed'; message: string }
  | { state: 'ready'; data: Uint8Array; mimeType: string; changed: boolean; size: number; mtimeMs?: number }

function Body({ file, read }: { file: HandedFile; read: Extract<Read, { state: 'ready' }> }) {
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
  const [read, setRead] = useState<Read>({ state: 'loading' })
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let live = true
    setRead({ state: 'loading' })
    window.mousse.threads.handedFile(threadId, messageId, file.id).then(
      (asset) => {
        if (!live) return
        const data = asset.data instanceof Uint8Array ? asset.data : Uint8Array.from(asset.data as ArrayLike<number>)
        setRead({ state: 'ready', data, mimeType: asset.mimeType, changed: asset.changed, size: asset.size, ...(typeof asset.mtimeMs === 'number' ? { mtimeMs: asset.mtimeMs } : {}) })
      },
      (error: unknown) => { if (live) setRead({ state: 'failed', message: ipcErrorLine(error) || `Couldn’t open ${file.name}.` }) }
    )
    return () => { live = false }
  }, [threadId, messageId, file.id, file.name])
  const save = () => {
    setSaving(true)
    // The version shown goes with it: a file that changed since is not saved as if it were what the person saw.
    const shown = read.state === 'ready' ? { size: read.size, ...(read.mtimeMs !== undefined ? { mtimeMs: read.mtimeMs } : {}) } : undefined
    window.mousse.threads.saveHandedFile(threadId, messageId, file.id, file.name, shown).then(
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
