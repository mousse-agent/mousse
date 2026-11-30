import { unified } from 'unified'
import remarkParse from 'remark-parse'
import type { Nodes, Root } from 'mdast'
import { webImageAddress } from '../../shared/replyImages'

/**
 * Whether a reply shows a picture from the web, read the way the chat draws it: the same Markdown parser (`remark-parse`,
 * as Streamdown parses a reply), so a picture in code, an escaped `\![…](…)`, an HTML comment or a plain link is no
 * picture, and a reference-style picture or an address with entities or parentheses is. The only way a service agrees to
 * fetch a picture from the web: a window, or another computer, asks for a picture a stored reply shows, never for an
 * address of its own choosing.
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

/** The web addresses a text shows as pictures, each as one spelling (`webImageAddress`). */
function shownAddresses(text: string): Set<string> {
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
  const shown = new Set<string>()
  for (const image of images) {
    const address = webImageAddress(image)
    if (address) shown.add(address)
  }
  return shown
}

/** Replies read lately, by their text: a picture is read in pieces, and each piece asks again. */
const recent = new Map<string, Set<string>>()
const RECENT = 64

/** The web address `src` names when `text` shows that address as a picture; null otherwise. */
export function replyWebImage(text: string, src: string): string | null {
  const address = webImageAddress(src)
  if (!address || !/https:/i.test(text)) return null
  let shown = recent.get(text)
  if (!shown) {
    shown = shownAddresses(text)
    recent.set(text, shown)
    if (recent.size > RECENT) recent.delete(recent.keys().next().value!)
  }
  return shown.has(address) ? address : null
}
