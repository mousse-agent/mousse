import { useEffect, useState } from 'react'
import type { ExtensionPreviewScreenshot } from '../../../shared/extensions/types'
import { ChevronLeft, ChevronRight } from '../../lib/icons'
import { extensionMediaKey, useExtensionsStore } from '../../stores/extensionsStore'
import { Modal } from '../ui/Modal'

const MAX_ROW_THUMBS = 3

/**
 * Compact preview thumbnail strip shown below a Marketplace listing row when the listing advertises screenshots.
 * Loads validated raster `data:` URLs lazily through `extensions.media` so listing RPCs stay small.
 */
export function ExtensionScreenshotStrip({ extensionId, registryId, name, expectedCount, flush = false }: {
  extensionId: string
  registryId?: string
  name: string
  expectedCount: number
  /** Flush with the page left edge (used in Detail views outside a SettingsRow). */
  flush?: boolean
}) {
  const key = extensionMediaKey(extensionId, registryId)
  const media = useExtensionsStore((s) => s.media[key])
  const loadMedia = useExtensionsStore((s) => s.loadMedia)
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)

  useEffect(() => {
    if (expectedCount > 0 && !media) void loadMedia({ extensionId, ...(registryId ? { registryId } : {}) })
  }, [expectedCount, extensionId, registryId, media, loadMedia])

  const screenshots = media?.screenshots ?? []
  if (screenshots.length === 0) return null

  const visible = screenshots.slice(0, MAX_ROW_THUMBS)
  const overflow = screenshots.length - visible.length
  return <>
    <div className={`extension-thumbs${flush ? ' is-flush' : ''}`} data-extension-previews={extensionId}>
      {visible.map((shot, index) => (
        <button
          key={index}
          type="button"
          className="extension-thumb"
          aria-label={shot.alt ? `Preview ${name}: ${shot.alt}` : `Preview ${name} screenshot ${index + 1}`}
          onClick={() => setLightboxIndex(index)}
        >
          <img src={shot.dataUrl} alt={shot.alt ?? `${name} preview ${index + 1}`} draggable={false} />
          {index === visible.length - 1 && overflow > 0 && <span className="extension-thumb-more">+{overflow}</span>}
        </button>
      ))}
    </div>
    {lightboxIndex !== null && (
      <ScreenshotLightbox
        name={name}
        screenshots={screenshots}
        index={lightboxIndex}
        onChange={setLightboxIndex}
        onClose={() => setLightboxIndex(null)}
      />
    )}
  </>
}

/**
 * Full preview gallery for a Marketplace listing detail or Installed extension detail page:
 * one active 16:10 preview frame, selectable thumbnails when there are multiple, and click-to-zoom lightbox.
 */
export function ExtensionScreenshotGallery({ extensionId, registryId, name, expectedCount }: {
  extensionId: string
  registryId?: string
  name: string
  expectedCount: number
}) {
  const key = extensionMediaKey(extensionId, registryId)
  const media = useExtensionsStore((s) => s.media[key])
  const loadMedia = useExtensionsStore((s) => s.loadMedia)
  const [activeIndex, setActiveIndex] = useState(0)
  const [lightboxOpen, setLightboxOpen] = useState(false)

  useEffect(() => {
    setActiveIndex(0)
    if (expectedCount > 0 && !media) void loadMedia({ extensionId, ...(registryId ? { registryId } : {}) })
  }, [expectedCount, extensionId, registryId, media, loadMedia])

  const screenshots = media?.screenshots ?? []
  if (screenshots.length === 0) return null

  const clamped = Math.min(activeIndex, screenshots.length - 1)
  const active = screenshots[clamped]!
  return <>
    <div className="extension-gallery" data-extension-gallery={extensionId}>
      <button
        type="button"
        className="extension-gallery-hero"
        aria-label={active.alt ? `Open full-size preview: ${active.alt}` : `Open full-size preview of ${name}`}
        onClick={() => setLightboxOpen(true)}
      >
        <img src={active.dataUrl} alt={active.alt ?? `${name} preview ${clamped + 1}`} draggable={false} />
      </button>
      {active.alt && <p className="extension-gallery-caption">{active.alt}</p>}
      {screenshots.length > 1 && (
        <div className="extension-gallery-rail" role="tablist" aria-label="Preview screenshots">
          {screenshots.map((shot, index) => (
            <button
              key={index}
              type="button"
              role="tab"
              aria-selected={index === clamped}
              aria-label={shot.alt ?? `Screenshot ${index + 1}`}
              className={`extension-gallery-thumb${index === clamped ? ' on' : ''}`}
              onClick={() => setActiveIndex(index)}
            >
              <img src={shot.dataUrl} alt="" draggable={false} />
            </button>
          ))}
        </div>
      )}
    </div>
    {lightboxOpen && (
      <ScreenshotLightbox
        name={name}
        screenshots={screenshots}
        index={clamped}
        onChange={setActiveIndex}
        onClose={() => setLightboxOpen(false)}
      />
    )}
  </>
}

function ScreenshotLightbox({ name, screenshots, index, onChange, onClose }: {
  name: string
  screenshots: ExtensionPreviewScreenshot[]
  index: number
  onChange: (next: number) => void
  onClose: () => void
}) {
  const clamped = Math.min(Math.max(index, 0), screenshots.length - 1)
  const current = screenshots[clamped]!
  const hasMultiple = screenshots.length > 1
  const prev = () => onChange((clamped - 1 + screenshots.length) % screenshots.length)
  const next = () => onChange((clamped + 1) % screenshots.length)

  useEffect(() => {
    if (!hasMultiple) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'ArrowLeft') prev()
      else if (event.key === 'ArrowRight') next()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  return (
    <Modal open title={`${name} preview`} hideTitle onClose={onClose} className="extension-lightbox-modal">
      <div className="extension-lightbox">
        <img src={current.dataUrl} alt={current.alt ?? `${name} preview ${clamped + 1}`} className="extension-lightbox-img" draggable={false} />
        {(current.alt || hasMultiple) && (
          <div className="extension-lightbox-bar">
            <span className="extension-lightbox-caption">{current.alt ?? `${clamped + 1} / ${screenshots.length}`}</span>
            {hasMultiple && (
              <div className="extension-lightbox-nav">
                <button type="button" className="settings-icon-btn" aria-label="Previous screenshot" onClick={prev}><ChevronLeft size={14} /></button>
                <span className="extension-lightbox-count">{clamped + 1} / {screenshots.length}</span>
                <button type="button" className="settings-icon-btn" aria-label="Next screenshot" onClick={next}><ChevronRight size={14} /></button>
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  )
}
