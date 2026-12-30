import { useEffect, useState } from 'react'
import type { ExtensionPreviewScreenshot } from '../../../shared/extensions/types'
import { ImageLightbox } from '../../chat/components/agent-elements/image-lightbox'
import { extensionMediaKey } from '../../stores/extensionsStore'
import { useComputerExtensions } from './extensionComputers'

const MAX_ROW_THUMBS = 3

interface ScreenshotsProps {
  extensionId: string
  /** The catalog a listing is in; without it, the installed copy's pictures. */
  registryId?: string
  name: string
  expectedCount: number
}

/**
 * An extension's pictures, read through `extensions.media` once they are on screen so the lists stay small. `null` while
 * they load; the ones shown stay while a newer catalog's are read.
 */
function useScreenshots({ extensionId, registryId, expectedCount }: ScreenshotsProps): ExtensionPreviewScreenshot[] | null {
  const media = useComputerExtensions((s) => s.media[extensionMediaKey(extensionId, registryId)])
  const loadMedia = useComputerExtensions((s) => s.loadMedia)
  const [shown, setShown] = useState<ExtensionPreviewScreenshot[] | null>(media?.screenshots ?? null)
  useEffect(() => {
    if (expectedCount === 0) return
    let live = true
    void loadMedia({ extensionId, ...(registryId ? { registryId } : {}) }).then((result) => { if (live) setShown(result.screenshots) })
    return () => { live = false }
  }, [expectedCount, extensionId, registryId, media, loadMedia])
  return expectedCount === 0 ? [] : shown
}

const labelOf = (name: string, shot: ExtensionPreviewScreenshot, index: number) => shot.alt ?? `${name} picture ${index + 1}`

function ScreenshotViewer({ name, screenshots, index, onClose }: { name: string; screenshots: ExtensionPreviewScreenshot[]; index: number | null; onClose: () => void }) {
  return <ImageLightbox open={index !== null} onClose={onClose} initialIndex={index ?? 0} thumbnails
    images={screenshots.map((shot, at) => ({ id: String(at), url: shot.dataUrl, filename: labelOf(name, shot, at) }))} />
}

/** Small pictures under a Marketplace row. */
export function ExtensionScreenshotStrip(props: ScreenshotsProps) {
  const { extensionId, name } = props
  const screenshots = useScreenshots(props)
  const [open, setOpen] = useState<number | null>(null)
  if (!screenshots?.length) return null
  const more = screenshots.length - MAX_ROW_THUMBS
  return <div className="extension-thumbs" data-extension-previews={extensionId}>
    {screenshots.slice(0, MAX_ROW_THUMBS).map((shot, index) => <button key={index} type="button" className="extension-picture extension-thumb"
      aria-label={`Open picture: ${labelOf(name, shot, index)}`} onClick={() => setOpen(index)}><img src={shot.dataUrl} alt="" draggable={false} /></button>)}
    {more > 0 && <button type="button" className="extension-quiet-btn" aria-label={`Open ${more} more pictures of ${name}`} onClick={() => setOpen(MAX_ROW_THUMBS)}>+{more}</button>}
    <ScreenshotViewer name={name} screenshots={screenshots} index={open} onClose={() => setOpen(null)} />
  </div>
}

/** The pictures on an extension's page: one row that scrolls sideways to the pane's edge. */
export function ExtensionScreenshotGallery(props: ScreenshotsProps) {
  const { extensionId, name, expectedCount } = props
  const screenshots = useScreenshots(props)
  const [open, setOpen] = useState<number | null>(null)
  if (screenshots?.length === 0) return null
  return <div className="extension-gallery" data-extension-gallery={extensionId}>
    {screenshots
      ? screenshots.map((shot, index) => <button key={index} type="button" className="extension-picture" aria-label={`Open picture: ${labelOf(name, shot, index)}`} onClick={() => setOpen(index)}>
        <img src={shot.dataUrl} alt="" draggable={false} />
      </button>)
      : Array.from({ length: expectedCount }, (_, index) => <span key={index} className="extension-picture" aria-hidden="true" />)}
    <ScreenshotViewer name={name} screenshots={screenshots ?? []} index={open} onClose={() => setOpen(null)} />
  </div>
}
