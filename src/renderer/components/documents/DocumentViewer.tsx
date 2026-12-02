import { Component, lazy, Suspense, type ReactNode } from 'react'
import type { DocumentViewKind } from '../../utils/fileEditor'
import { DelayedLoader } from '../ui/DelayedLoader'
import './documentViewers.css'

/**
 * Shared lazy-loaded document viewer for PDF, Word (.docx), Excel (.xlsx) and PowerPoint (.pptx).
 * Each format loads its own chunk and dedicated worker only when a file of that type is actually opened,
 * keeping startup size and idle memory at zero.
 */

const PdfDocumentViewer = lazy(() => import('./PdfDocumentViewer'))
const DocxDocumentViewer = lazy(() => import('./DocxDocumentViewer'))
const XlsxDocumentViewer = lazy(() => import('./XlsxDocumentViewer'))
const PptxDocumentViewer = lazy(() => import('./PptxDocumentViewer'))

/** Maximum Office archive bytes unpacked in a worker to guard against zip bombs. */
export const MAX_OFFICE_PREVIEW_BYTES = 50 * 1024 * 1024

export interface DocumentViewerProps {
  kind: DocumentViewKind
  path: string
  data: Uint8Array
  compact?: boolean
}

interface BoundaryState {
  error: string | null
}

class ViewerBoundary extends Component<{ resetKey: string; children: ReactNode }, BoundaryState> {
  state: BoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { error: error instanceof Error ? error.message : 'Unable to display this document.' }
  }

  componentDidUpdate(prevProps: { resetKey: string }): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null })
    }
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="doc-viewer-state" role="alert">
          <p>Couldn’t preview this document.</p>
          <p>{this.state.error}</p>
        </div>
      )
    }
    return this.props.children
  }
}

export function DocumentViewer({ kind, path, data, compact = false }: DocumentViewerProps) {
  if (kind !== 'pdf' && data.byteLength > MAX_OFFICE_PREVIEW_BYTES) {
    return (
      <div className={`doc-viewer${compact ? ' is-compact' : ''}`}>
        <div className="doc-viewer-state" role="status">
          <p>Office document preview is limited to files under 50 MB.</p>
        </div>
      </div>
    )
  }

  const label = kind === 'pdf' ? 'PDF' : kind === 'docx' ? 'document' : kind === 'xlsx' ? 'spreadsheet' : 'presentation'

  return (
    <ViewerBoundary resetKey={`${kind}:${path}:${data.byteLength}`}>
      <Suspense fallback={<div className={`doc-viewer${compact ? ' is-compact' : ''}`}><DelayedLoader label={`Opening ${label}`} className="files-editor-loader" /></div>}>
        {kind === 'pdf' ? <PdfDocumentViewer path={path} data={data} compact={compact} />
          : kind === 'docx' ? <DocxDocumentViewer path={path} data={data} compact={compact} />
          : kind === 'xlsx' ? <XlsxDocumentViewer path={path} data={data} compact={compact} />
          : <PptxDocumentViewer path={path} data={data} compact={compact} />}
      </Suspense>
    </ViewerBoundary>
  )
}
