import { useRef } from 'react'
import { ImageZoomControls, ImageZoomView, useImageZoom, type PictureSize } from './imageZoom'

const ROOM = { x: 16, top: 16, bottom: 16 }

/** A picture file with its zoom controls and its own size in a bar above it. */
export function ImageViewer({ src, alt, onSize, compact = false }: {
  src: string
  alt: string
  /** The picture's own size, once it loaded. */
  onSize?(size: PictureSize): void
  compact?: boolean
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  // The file read again (it changed) keeps its zoom.
  const zoom = useImageZoom(rootRef, { id: 'file', room: ROOM })
  return <div ref={rootRef} className={`doc-viewer image-viewer${compact ? ' is-compact' : ''}`} data-doc-kind="image" tabIndex={-1}>
    <div className="doc-viewer-bar" role="toolbar" aria-label="Picture controls">
      <ImageZoomControls zoom={zoom} />
      {zoom.natural && <span className="doc-viewer-meta image-viewer-size">{zoom.natural.width} × {zoom.natural.height}</span>}
    </div>
    <ImageZoomView zoom={zoom} src={src} alt={alt} onSize={onSize} />
  </div>
}
