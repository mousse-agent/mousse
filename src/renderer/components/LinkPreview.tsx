import { useMemo, type ReactNode } from 'react'
import { LINK_PREVIEW_DOMAINS, previewLength, previewLinkIn, previewShape, textBesidePreview, type LinkPreview, type PreviewLink } from '../../shared/linkPreview'
import { SiteMarkIcon } from '../chat/components/agent-elements/site-icons'
import { siteMarkForUrl } from '../chat/components/agent-elements/link-label'
import { useLinkClick } from '../hooks/useLinkClick'
import { X } from '../lib/icons'
import { useLinkPreview } from '../lib/linkPreviews'
import { useSiteFavicon } from '../lib/siteFavicons'
import '../styles/link-preview.css'

function PlayMark() {
  return (
    <span className="link-preview-play" aria-hidden="true">
      <svg viewBox="0 0 24 24"><path d="M8 5.2v13.6a.8.8 0 0 0 1.22.68l10.9-6.8a.8.8 0 0 0 0-1.36L9.22 4.52A.8.8 0 0 0 8 5.2z" fill="currentColor" /></svg>
    </span>
  )
}

const imageUrl = ({ mime, data }: NonNullable<LinkPreview['image']>): string => `data:${mime};base64,${data}`

function Site({ link }: { link: PreviewLink }) {
  // A short `fb.watch` link shows Facebook's own icon.
  const address = link.site === 'facebook' ? 'https://www.facebook.com/' : link.address
  const favicon = useSiteFavicon(address)
  return (
    <span className="link-preview-site">
      {favicon.url ? <img src={favicon.url} width={14} height={14} alt="" draggable={false} /> : <SiteMarkIcon mark={siteMarkForUrl(address) ?? 'web'} className="link-preview-site-mark" />}
      {LINK_PREVIEW_DOMAINS[link.site]}
    </span>
  )
}

/** A sent link's preview, in its message's bubble: a click opens the link as it was sent. `undefined`: still being read. */
function LinkPreviewCard({ link, preview }: { link: PreviewLink; preview: LinkPreview | undefined }) {
  const follow = useLinkClick()
  const image = preview?.image
  // On the picture, or beside the author when there is none.
  const length = preview?.seconds === undefined ? undefined : previewLength(preview.seconds)
  const byline = [preview?.author, image ? undefined : length].filter(Boolean).join(' · ')
  return (
    <a
      className="link-preview"
      href={link.url}
      title={link.url}
      aria-label={preview ? `${preview.title}, ${LINK_PREVIEW_DOMAINS[link.site]}` : link.url}
      aria-busy={!preview || undefined}
      data-tall={link.tall || undefined}
      onClick={(event) => follow(link.url, event)}
    >
      {(image || !preview) && (
        <span className="link-preview-picture" style={{ aspectRatio: previewShape(link, image) }}>
          {image && <img src={imageUrl(image)} alt="" draggable={false} />}
          {image && preview.video && <PlayMark />}
          {image && length && <span className="link-preview-length">{length}</span>}
        </span>
      )}
      <span className="link-preview-words">
        {preview && <span className="link-preview-title">{preview.title}</span>}
        {byline && <span className="link-preview-author">{byline}</span>}
        <Site link={link} />
      </span>
    </a>
  )
}

/**
 * What a message a person sent shows for its linked video, reel or post: the preview (`card`), and the `words` beside
 * it, without an address that stands apart from them. The message keeps its text. A link without a preview stays in the
 * words as a link. `on: false` looks nothing up.
 */
export function useLinkCard(text: string, on = true): { card?: ReactNode; words: string } {
  const link = useMemo(() => (on ? previewLinkIn(text) : null), [on, text])
  const preview = useLinkPreview(link)
  if (!link || preview === null) return { words: text }
  return { card: <LinkPreviewCard link={link} preview={preview} />, words: textBesidePreview(text, link) }
}

/** The preview the message being written will show, above its text, with × to send it without one. */
export function ComposerLinkPreview({ link, preview, onDismiss }: { link: PreviewLink; preview: LinkPreview; onDismiss(): void }) {
  const domain = LINK_PREVIEW_DOMAINS[link.site]
  return (
    <div className="composer-link-preview" role="group" aria-label={`Link preview: ${preview.title}`}>
      {preview.image && (
        <span className="link-preview-picture">
          <img src={imageUrl(preview.image)} alt="" draggable={false} />
          {preview.video && <PlayMark />}
        </span>
      )}
      <span className="link-preview-words">
        <span className="link-preview-title">{preview.title}</span>
        <span className="link-preview-author">{preview.author ? `${preview.author} · ${domain}` : domain}</span>
      </span>
      <button type="button" className="link-preview-dismiss" aria-label="Remove preview" title="Remove preview" onClick={onDismiss}><X size={14} strokeWidth={2} aria-hidden /></button>
    </div>
  )
}
