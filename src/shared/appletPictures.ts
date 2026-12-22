import type { AppletSource } from './appletDocument'
import { isImageFile, webImageAddress } from './replyImages'

/**
 * The pictures from the web an applet shows: the `https:` addresses its stored source writes out where a picture goes.
 * An applet's page never reaches the web. Mousse reads these pictures through its service, all of them as the page
 * starts, and hands the page their bytes. So the web sees the same requests whatever is typed into the applet, saved in
 * it or done with it, and an address a script puts together loads nothing.
 *
 * Only a place a picture goes counts, never a plain link: reading a link by itself can do what it is for (unsubscribe,
 * confirm). In markup and styles that is a picture's own attribute or `url(…)`. In JavaScript and data it is a whole
 * string that is an address, when the address or the name it is kept under says it is a picture.
 */

/** The most pictures from the web one applet loads, and the bytes they may take together. */
export const APPLET_WEB_PICTURES = 64
export const APPLET_WEB_PICTURE_BYTES = 64 * 1024 * 1024

/** An address in a source part: where it is written, and the one spelling it is read by. */
interface Found { start: number; end: number; address: string }

const ADDRESS = /https:\/\/[^\s"'`<>\\]+/gi
/** What comes before an address in a CSS `url(…)`; its quote, if any, may be escaped inside a string. */
const IN_CSS_URL = /url\(\s*(\\?["'])?$/i
/** What comes before an address in an attribute that shows a picture. */
const IN_PICTURE_ATTRIBUTE = /<(?:img|source|image|video)\b(?:"[^"]*"|'[^']*'|[^<>"'])*?\s(?:src|srcset|href|xlink:href|poster)\s*=\s*\\?["']?[^"'<>]*$/i
/** How far back an address's place is read: past any tag or declaration written by hand. */
const BEFORE = 4000

/** Addresses in markup and styles, wherever a part holds them (JavaScript and data may hold either in a string). */
function inMarkup(text: string): Found[] {
  const found: Found[] = []
  for (const match of text.matchAll(ADDRESS)) {
    const start = match.index
    const before = text.slice(Math.max(0, start - BEFORE), start)
    const css = IN_CSS_URL.exec(before)
    let written = match[0]
    if (css) {
      // A style sheet or a font is no picture.
      const statement = before.slice(Math.max(before.lastIndexOf(';'), before.lastIndexOf('{'), before.lastIndexOf('}')) + 1)
      if (/@import\b/i.test(statement) || /^\s*src\s*:/i.test(statement)) continue
      if (!css[1]) written = written.split(')')[0]!
    } else if (IN_PICTURE_ATTRIBUTE.test(before)) written = written.replace(/,+$/, '')
    else continue
    const address = webImageAddress(css ? written : written.replace(/&amp;/gi, '&'))
    if (address) found.push({ start, end: start + written.length, address })
  }
  return found
}

/** One piece of JavaScript or JSON: a comment, a string, a regular expression, a name, or a mark that shapes it. */
const TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`|(?<=[(,=:[!&|?{};]\s*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n])+\/|[A-Za-z_$][\w$]*|[[\](){}:=,;]/g

const PICTURE_WORDS = new Set(['img', 'image', 'pic', 'picture', 'photo', 'poster', 'cover', 'thumb', 'thumbnail', 'avatar', 'portrait', 'headshot', 'logo', 'icon', 'src', 'banner', 'background', 'bg', 'backdrop', 'artwork', 'art', 'illustration', 'screenshot', 'wallpaper'])
const LINK_WORDS = new Set(['href', 'link', 'page', 'site', 'website', 'homepage', 'permalink', 'article'])
/** Whether a name (`coverUrl`, `photos`, `img_src`) has one of `words` in it. */
const names = (name: string | undefined, words: ReadonlySet<string>): boolean =>
  name !== undefined && name.replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).some((word) => words.has(word) || words.has(word.replace(/s$/, '')))

/** Whether an address kept under `own`, in the lists and calls named `around`, is a picture's. */
function isPicture(address: string, own: string | undefined, around: ReadonlyArray<string | undefined>): boolean {
  if (names(own, PICTURE_WORDS)) return true
  if (names(own, LINK_WORDS)) return false
  const url = new URL(address)
  return isImageFile(url.pathname) || /[?&](?:format|fm|ext)=(?:png|jpe?g|gif|webp)\b/i.test(url.search) || names(url.hostname, PICTURE_WORDS) || around.some((name) => names(name, PICTURE_WORDS))
}

/** Whole strings of JavaScript or JSON that are a picture's address, by the names they are kept under. */
function inCode(text: string): Found[] {
  const found: Found[] = []
  const around: Array<string | undefined> = []
  let last: string | undefined
  let name: string | undefined
  for (const match of text.matchAll(TOKEN)) {
    const token = match[0]
    const first = token[0]!
    if (token.startsWith('//') || token.startsWith('/*')) continue
    if (first === '"' || first === "'" || first === '`') {
      last = token.slice(1, -1)
      const address = last.includes('${') ? null : webImageAddress(last)
      if (address && isPicture(address, name, around)) found.push({ start: match.index + 1, end: match.index + token.length - 1, address })
    } else if (/[\w$]/.test(first)) last = token
    else if (first === ':' || first === '=') name = last
    else if (first === ',' || first === ';') last = name = undefined
    else if (first === '[' || first === '{' || first === '(') {
      around.push(name ?? (first === '(' ? last : undefined))
      last = name = undefined
    } else if (first === ']' || first === '}' || first === ')') {
      around.pop()
      last = name = undefined
    }
  }
  return found
}

/** A part's picture addresses in the order they are written, each place once. */
function picturesIn(text: string, code: boolean): Found[] {
  if (!/https:\/\//i.test(text)) return []
  const all = code ? [...inMarkup(text), ...inCode(text)] : inMarkup(text)
  return all.sort((a, b) => a.start - b.start).filter((found, index, sorted) => index === 0 || found.start >= sorted[index - 1]!.end)
}

const dataText = (source: AppletSource): string => (source.data === undefined ? '' : JSON.stringify(source.data) ?? '')

/** The addresses of the pictures from the web `source` shows, each once, at most `APPLET_WEB_PICTURES`. */
export function appletWebPictures(source: AppletSource): string[] {
  const parts = [picturesIn(source.html, false), picturesIn(source.css, false), picturesIn(source.js, true), picturesIn(dataText(source), true)]
  return [...new Set(parts.flat().map((found) => found.address))].slice(0, APPLET_WEB_PICTURES)
}

/** `source` with its web pictures written into it (`dataUrl`), for a file that opens without Mousse. One it has no bytes for stays as it is. */
export function withPicturesInside(source: AppletSource, dataUrl: (address: string) => string | undefined): AppletSource {
  const inside = (text: string, code: boolean): string => {
    let out = ''
    let at = 0
    for (const found of picturesIn(text, code)) {
      const url = dataUrl(found.address)
      if (!url) continue
      out += text.slice(at, found.start) + url
      at = found.end
    }
    return out + text.slice(at)
  }
  return {
    html: inside(source.html, false),
    css: inside(source.css, false),
    js: inside(source.js, true),
    ...(source.data === undefined ? {} : { data: JSON.parse(inside(dataText(source), true)) as unknown })
  }
}

/** A picture's bytes and what they are. */
export interface AppletPicture { mimeType: string; data: Uint8Array }

/** Pictures read at once for one applet. */
const READS = 4

/**
 * Reads every picture in `addresses` with `read`, in that order and a few at once, until they pass
 * `APPLET_WEB_PICTURE_BYTES` together. Each settles by itself: its bytes, or undefined when it can't be shown. A page
 * that ends stops nothing here, so what a page does never changes what is asked for.
 */
export function readAppletPictures(addresses: readonly string[], read: (address: string) => Promise<AppletPicture>): Map<string, Promise<AppletPicture | undefined>> {
  const pictures = new Map<string, Promise<AppletPicture | undefined>>()
  const waiting = addresses.map((address) => {
    let settle!: (picture: AppletPicture | undefined) => void
    pictures.set(address, new Promise((resolve) => { settle = resolve }))
    return { address, settle }
  })
  let left = APPLET_WEB_PICTURE_BYTES
  const work = async (): Promise<void> => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const picture = left > 0 ? await read(next.address).catch(() => undefined) : undefined
      left -= picture?.data.length ?? 0
      next.settle(left < 0 ? undefined : picture)
    }
  }
  for (let index = 0; index < READS; index++) void work()
  return pictures
}
