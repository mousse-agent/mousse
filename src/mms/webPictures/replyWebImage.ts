import { unified } from 'unified'
import remarkParse from 'remark-parse'
import type { Nodes, Root } from 'mdast'
import { localImagePath, markdownImages, webImageAddress } from '../../shared/replyImages'

/**
 * Whether a reply shows a picture, from the web or by a file's path, read the way the chat draws it: the same Markdown
 * parser (`remark-parse`, as Streamdown parses a reply), so a picture in code, an escaped `\![…](…)`, an HTML comment or
 * a plain link is no picture, and an HTML picture (`<img src="…">`), a reference-style picture or an address with
 * entities or parentheses is. The only way a service agrees to fetch a picture from the web, or hands another computer
 * a picture file: a window, or another computer, asks for a picture a stored reply shows, never for an address or a path
 * of its own choosing.
 */

/** An HTML picture's address (`<img src="…">`), in an HTML node the parser kept as written. */
const HTML_IMAGE = /<img\b[^>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
const ENTITIES: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' }
const decodeEntities = (value: string): string => value.replace(/&(amp|quot|apos|lt|gt|#\d+|#x[0-9a-f]+);/gi, (whole, name: string) => {
  if (name[0] === '#') {
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  }
  return ENTITIES[name.toLowerCase()] ?? whole
})

/** The sources a text shows as pictures, as written (an entity in HTML decoded): Markdown, reference-style and HTML ones. */
function shownSources(text: string): string[] {
  const tree = unified().use(remarkParse).parse(text) as Root
  const definitions = new Map<string, string>()
  const images: string[] = []
  const references: string[] = []
  const walk = (node: Nodes): void => {
    if (node.type === 'definition') definitions.set(node.identifier, node.url)
    else if (node.type === 'image') images.push(node.url)
    else if (node.type === 'imageReference') references.push(node.identifier)
    else if (node.type === 'html' && !node.value.trimStart().startsWith('<!--')) {
      for (const match of node.value.matchAll(HTML_IMAGE)) images.push(decodeEntities(match[1] ?? match[2] ?? ''))
    }
    if ('children' in node) for (const child of node.children) walk(child as Nodes)
  }
  walk(tree)
  for (const reference of references) {
    const url = definitions.get(reference)
    if (url) images.push(url)
  }
  return images
}

/** Replies read lately, by their text: a picture is read in pieces, and each piece asks again. */
const recent = new Map<string, string[]>()
const RECENT = 64

function sourcesOf(text: string): string[] {
  let shown = recent.get(text)
  if (!shown) {
    shown = shownSources(text)
    recent.set(text, shown)
    if (recent.size > RECENT) recent.delete(recent.keys().next().value!)
  }
  return shown
}

/** The web address `src` names when `text` shows that address as a picture; null otherwise. */
export function replyWebImage(text: string, src: string): string | null {
  const address = webImageAddress(src)
  if (!address || !/https:/i.test(text)) return null
  return sourcesOf(text).some((image) => webImageAddress(image) === address) ? address : null
}

/**
 * The picture file `src` names when `text` shows that file as a picture, outside code; null otherwise. `src` may be
 * spelled as the text writes it or as a renderer hands it on (`C:%5Cshots%5Cpage.png`): both name the same file once
 * decoded (`localImagePath`). A Markdown picture is also found the way older versions found it (`markdownImages`), so a
 * path the Markdown parser reads differently still qualifies.
 */
export function replyFileImage(text: string, src: string): string | null {
  const path = localImagePath(src)
  if (!path) return null
  const names = (image: string) => localImagePath(image) === path
  return markdownImages(text).some((image) => names(image.src)) || sourcesOf(text).some(names) ? path : null
}
