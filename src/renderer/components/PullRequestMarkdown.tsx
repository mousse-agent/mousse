import { createContext, memo, useContext, useState, type ReactNode } from 'react'
import type { Image, Parent, Root, RootContent, Text } from 'mdast'
import { parseFragment, type DefaultTreeAdapterMap } from 'parse5'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { inlineImageUrl, safeWebUrl } from './pullRequestPanelLogic'

/** Opens a web address in the user's own browser, never inside the app. */
export function openExternalUrl(url: string): void {
  const safe = safeWebUrl(url)
  if (safe) window.open(safe, '_blank', 'noopener,noreferrer')
}

function ExternalLink({ href, children }: { href?: string; children?: ReactNode }) {
  const url = safeWebUrl(href)
  // Anything but a web address (a script, a relative path, a mail link) is only text.
  if (!url) return <span>{children}</span>
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(event) => {
        event.preventDefault()
        openExternalUrl(url)
      }}
    >
      {children}
    </a>
  )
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
      <img src={inline} alt={alt ?? ''} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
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

const remarkPlugins = [remarkGfm, () => (tree: Root) => replaceHtmlImages(tree)]

export const PullRequestMarkdown = memo(function PullRequestMarkdown({ text }: { text: string }) {
  return (
    <div className="pr-panel-markdown">
      <ReactMarkdown skipHtml remarkPlugins={remarkPlugins} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
})
