import { createContext, memo, useContext, useState, type ReactNode } from 'react'
import type { Image, InlineCode, Parent, Root, RootContent, Text } from 'mdast'
import { parseFragment, type DefaultTreeAdapterMap } from 'parse5'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { inlineImageUrl, remarkLink, safeWebUrl, type RemarkLink, type RemarkPage } from './pullRequestPanelLogic'

/** Opens a web address in the user's own browser, never inside the app. */
export function openExternalUrl(url: string): void {
  const safe = safeWebUrl(url)
  if (safe) window.open(safe, '_blank', 'noopener,noreferrer')
}

/** The page the remarks shown are on, and what a click on one of their links does; without it links go to the person's browser. */
export interface RemarkLinks extends RemarkPage {
  onOpen: (link: RemarkLink) => void
}

export const RemarkLinksContext = createContext<RemarkLinks | null>(null)

function ExternalLink({ href, children }: { href?: string; children?: ReactNode }) {
  const links = useContext(RemarkLinksContext)
  const link = remarkLink(href, links)
  // Anything that leads to no page and no file (a script, a mail link) is only text.
  if (!link) return <span>{children}</span>
  return (
    <a
      href={link.url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(event) => {
        event.preventDefault()
        if (links && !event.ctrlKey && !event.metaKey) links.onOpen(link)
        else openExternalUrl(link.url)
      }}
    >
      {children}
    </a>
  )
}

/** The size of each image shown so far, so a panel that comes back leaves room for it before it has loaded and keeps its place. */
const imageSizes = new Map<string, { width: number; height: number }>()
const MAX_IMAGE_SIZES = 500

function rememberImageSize(url: string, image: HTMLImageElement): void {
  if (!image.naturalWidth || imageSizes.has(url)) return
  if (imageSizes.size >= MAX_IMAGE_SIZES) imageSizes.delete(imageSizes.keys().next().value!)
  imageSizes.set(url, { width: image.naturalWidth, height: image.naturalHeight })
}

/**
 * An image from GitHub's own hosts is drawn inline and opens full size in the browser; one that fails to load (a
 * private attachment needs a signed-in browser) or comes from anywhere else is a link, so nothing else is fetched.
 */
function CommentImage({ src, alt }: { src?: string | Blob; alt?: string }) {
  const [failed, setFailed] = useState(false)
  const url = typeof src === 'string' ? safeWebUrl(src) : null
  const proxies = useContext(ImageProxyContext)
  const inline = typeof src === 'string' ? inlineImageUrl(src, proxies) : null
  const label = alt ? `Image: ${alt}` : 'Image'
  if (!url) return <span className="pr-panel-image-omitted">{label} (not shown)</span>
  if (!inline || failed) {
    return <span>{label} · {failed ? 'Preview unavailable' : 'External image not loaded'} · <ExternalLink href={url}>Open image in browser</ExternalLink></span>
  }
  return (
    <a
      className="pr-panel-image"
      href={url}
      title={alt || undefined}
      onClick={(event) => {
        event.preventDefault()
        openExternalUrl(url)
      }}
    >
      <img
        src={inline}
        alt={alt ?? ''}
        {...imageSizes.get(inline)}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onLoad={(event) => rememberImageSize(inline, event.currentTarget)}
        onError={() => setFailed(true)}
      />
    </a>
  )
}

/** GitHub's proxy address for each outside image of the pull request shown (`PullRequestDetail.imageProxies`). */
export const ImageProxyContext = createContext<Readonly<Record<string, string>> | undefined>(undefined)

const components: Components = {
  a: ({ href, children }) => <ExternalLink href={href}>{children}</ExternalLink>,
  img: ({ src, alt }) => <CommentImage src={src} alt={alt} />
}

const HTML_BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'caption', 'dd', 'details', 'dialog', 'div', 'dl', 'dt', 'fieldset',
  'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'li',
  'main', 'menu', 'nav', 'ol', 'p', 'pre', 'search', 'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul'
])
const HTML_TEXT_SEPARATOR: Text = { type: 'text', value: '\n' }

function htmlImageContent(node: DefaultTreeAdapterMap['node'], fragment: { hasImage: boolean }): Array<Image | Text> {
  if ('value' in node) return [{ type: 'text', value: node.value }]
  if ('tagName' in node) {
    if (node.tagName === 'script' || node.tagName === 'style' || node.tagName === 'noscript') return []
    if (node.tagName === 'img') {
      fragment.hasImage = true
      const url = safeWebUrl(node.attrs.find((attribute) => attribute.name === 'src')?.value)
      const alt = node.attrs.find((attribute) => attribute.name === 'alt')?.value ?? ''
      return url ? [{ type: 'image', url, alt }] : []
    }
    if (node.tagName === 'br') return [HTML_TEXT_SEPARATOR]
  }
  const content = 'childNodes' in node ? node.childNodes.flatMap((child) => htmlImageContent(child, fragment)) : []
  return 'tagName' in node && HTML_BLOCK_TAGS.has(node.tagName)
    ? [HTML_TEXT_SEPARATOR, ...content, HTML_TEXT_SEPARATOR]
    : content
}

function replaceHtmlImages(parent: Parent): void {
  parent.children = parent.children.flatMap((child): RootContent[] => {
    if (child.type !== 'html' || !/<img\b/i.test(child.value)) {
      if ('children' in child) replaceHtmlImages(child)
      return [child]
    }
    // Markdown can put the text on the next line in the same HTML block as the image.
    const fragment = { hasImage: false }
    const content = htmlImageContent(parseFragment(child.value), fragment)
    if (!fragment.hasImage) return [child]
    if (!content.some((node) => node.type === 'image' || node.value.trim())) return []
    if (parent.type === 'root' || parent.type === 'blockquote' || parent.type === 'listItem' || parent.type === 'footnoteDefinition') {
      return [{ type: 'paragraph', children: content }]
    }
    return content
  })
}

/** A line break in the source is one on the page, as the host shows comments (Markdown itself would join the lines). */
function breakLines(parent: Parent): void {
  parent.children = parent.children.flatMap((child): RootContent[] => {
    if (child.type === 'html' && /^<br\s*\/?>$/i.test(child.value)) return [{ type: 'break' }]
    if (child.type === 'text' && child.value.includes('\n')) {
      return child.value.split('\n').flatMap((line, index): RootContent[] => {
        const text: RootContent[] = line ? [{ type: 'text', value: line }] : []
        return index > 0 ? [{ type: 'break' }, ...text] : text
      })
    }
    if (child.type === 'inlineCode') keepWordsWhole(child)
    else if ('children' in child) breakLines(child)
    return [child]
  })
}

/** Longest word of inline code that moves to the next line as one; a longer one (a path, a hash) may be cut to fit. */
const WHOLE_WORD_CHARS = 32

/** Inline code wraps between its words only: a browser would also cut `--ozone-platform` at its hyphens. */
function keepWordsWhole(code: InlineCode): void {
  code.data = {
    ...code.data,
    hChildren: code.value.split(/(\s+)/).filter(Boolean).map((word) => /\s/.test(word) || word.length > WHOLE_WORD_CHARS
      ? { type: 'text' as const, value: word }
      : { type: 'element' as const, tagName: 'span', properties: { className: ['pr-panel-word'] }, children: [{ type: 'text' as const, value: word }] })
  }
}

const remarkPlugins = [remarkGfm, () => (tree: Root) => {
  breakLines(tree)
  replaceHtmlImages(tree)
}]

export const PullRequestMarkdown = memo(function PullRequestMarkdown({ text }: { text: string }) {
  return (
    <div className="pr-panel-markdown">
      <ReactMarkdown skipHtml remarkPlugins={remarkPlugins} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
})
