import { unified } from 'unified'
import remarkParse from 'remark-parse'
import type { Nodes, Root } from 'mdast'
import { showChatOnly } from '../../shared/chatOnly'
import { isImageFile, localImagePath, webImageAddress } from '../../shared/replyImages'

/**
 * Whether a reply shows a picture, from the web or by a file's path, read the way the chat draws it: the same Markdown
 * parser (`remark-parse`, as Streamdown parses a reply), so a picture in code, an escaped `\![…](…)`, an HTML comment or
 * a plain link is no picture, and an HTML picture (`<img src="…">`), a reference-style picture or an address with
 * entities or parentheses is. A `chat-only` block is drawn as the reply's own Markdown, so its pictures count.
 * The only way a service agrees to fetch a picture from the web, or hands another computer
 * a picture file: a window, or another computer, asks for a picture a stored reply shows, never for an address or a path
 * of its own choosing.
 */

/** An HTML comment, anywhere in an HTML node; one left open runs to the node's end. Nothing in it is drawn. */
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g
/** The start of an `<img>` tag. */
const IMG_TAG = /<img(?=[\s/>])/gi
/** One attribute of a tag, from where the last one ended: its name and its value, double-, single- or unquoted. */
const ATTRIBUTE = /(?:\s|\/(?!>))*([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y

/**
 * The address each `<img>` tag of an HTML node shows: its own `src` attribute (the first one, as a browser reads a
 * repeated attribute), read attribute by attribute, so `src=` or `>` inside another attribute's value is no address.
 * Tags inside HTML comments are left out.
 */
function htmlImageSources(html: string): string[] {
  const text = html.replace(HTML_COMMENT, '')
  const sources: string[] = []
  IMG_TAG.lastIndex = 0
  for (let tag = IMG_TAG.exec(text); tag; tag = IMG_TAG.exec(text)) {
    let at = tag.index + tag[0].length
    let src: string | undefined
    for (;;) {
      ATTRIBUTE.lastIndex = at
      const attribute = ATTRIBUTE.exec(text)
      if (!attribute) break
      at = ATTRIBUTE.lastIndex
      if (src === undefined && attribute[1]!.toLowerCase() === 'src') src = attribute[2] ?? attribute[3] ?? attribute[4] ?? ''
    }
    IMG_TAG.lastIndex = at
    if (src !== undefined) sources.push(decodeEntities(src))
  }
  return sources
}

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
  const tree = unified().use(remarkParse).parse(showChatOnly(text)) as Root
  const definitions = new Map<string, string>()
  const images: string[] = []
  const references: string[] = []
  const walk = (node: Nodes): void => {
    // The first definition of a label is the one a reference uses (CommonMark): a later one with the same label is ignored.
    if (node.type === 'definition') {
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url)
    } else if (node.type === 'image') images.push(node.url)
    else if (node.type === 'imageReference') references.push(node.identifier)
    else if (node.type === 'html') images.push(...htmlImageSources(node.value))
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

/** The sources `text` shows as pictures, as written (`shownSources`). */
export function shownSourcesOf(text: string): string[] {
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
  return shownSourcesOf(text).some((image) => webImageAddress(image) === address) ? address : null
}

/**
 * The picture file `src` names when `text` shows that file as a picture, outside code; null otherwise. `src` may be
 * spelled as the text writes it or as a renderer hands it on (`C:%5Cshots%5Cpage.png`): both name the same file once
 * decoded (`localImagePath`). Read only as the chat draws the reply: a picture in an HTML comment or in code is none.
 */
export function replyFileImage(text: string, src: string): string | null {
  const path = localImagePath(src)
  if (!path) return null
  return shownSourcesOf(text).some((image) => localImagePath(image) === path) ? path : null
}

/**
 * Whether `text` shows the picture file at `path` (a full path, as `localImagePath` reads a source), outside code and
 * read as the chat draws it. `path` is compared as it is, never decoded again: a window names the path it drew.
 */
export function replyShowsFile(text: string, path: string): boolean {
  return isImageFile(path) && shownSourcesOf(text).some((image) => localImagePath(image) === path)
}

/** The picture files `text` shows by their path, each once, read as the chat draws it. */
export function replyPictureFiles(text: string): string[] {
  if (!/!\[|<img/i.test(text)) return []
  return [...new Set(shownSourcesOf(text).flatMap((image) => localImagePath(image) ?? []))]
}
