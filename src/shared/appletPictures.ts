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

/*
 * The source is untrusted text of up to half a megabyte, read by the service and by the app's main process. So each
 * pattern below reads a comment, a string or a tag that never closes up to the end of the text instead of giving up and
 * trying again: the time grows with the length of the text and no faster.
 */

/** A comment, or a tag's name and the rest of it. A quote opens a value only after `=`. */
const TAG = /<!--[\s\S]*?(?:-->|$)|<([a-z][^\s/>]*)((?:=\s*"[^"]*"?|=\s*'[^']*'?|[^>])*)/gi
const ATTRIBUTE = /([^\s"'/=][^\s/=]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']\S*)))?/g
/** The attributes that show a picture, each after its tag. */
const PICTURE_ATTRIBUTES = new Set(['img src', 'img srcset', 'source srcset', 'image href', 'image xlink:href', 'video poster', 'input src'])
/** Tags whose content is no markup. */
const TEXT_TAGS = new Set(['style', 'script', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes'])
/** A comment, a `url(…)`, a string, the start of a rule whose address is no picture (a style sheet's, a font's), or the end of any. */
const STYLE = /\/\*[\s\S]*?(?:\*\/|$)|url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s"')]*))|"(?:\\[\s\S]|[^"\\\n])*"?|'(?:\\[\s\S]|[^'\\\n])*'?|(@import\b|(?<![\w-])src\s*:)|[;{}]/gi

/** The address `written` names, when it is written out whole. */
function wholeAddress(written: string): string | null {
  return /\\|\$\{/.test(written) ? null : webImageAddress(written)
}

/** Picture addresses in styles; `at` is where `text` starts in its part. */
function inStyles(text: string, at: number): Found[] {
  const found: Found[] = []
  let other = false
  for (const match of text.matchAll(STYLE)) {
    const written = match[1] ?? match[2] ?? match[3]
    if (match[4]) other = true
    else if (written === undefined) other = other && !/^[;{}]/.test(match[0])
    else if (!other) {
      const end = match.index + match[0].length - (match[3] === undefined ? 1 : 0)
      const start = end - written.trimStart().length
      // An address that runs to the end of the text goes on in whatever is put after it.
      const address = end < text.length ? wholeAddress(written) : null
      if (address) found.push({ start: at + start, end: at + start + written.trim().length, address })
    }
  }
  return found
}

/** Picture addresses in markup: in the attributes that show one, and in its styles. */
function inMarkup(text: string, at: number): Found[] {
  const found: Found[] = []
  const tags = new RegExp(TAG)
  for (let match = tags.exec(text); match; match = tags.exec(text)) {
    if (!match[1]) continue
    const tag = match[1].toLowerCase()
    for (const attribute of match[2]!.matchAll(ATTRIBUTE)) {
      const value = attribute[2] ?? attribute[3] ?? attribute[4]
      if (!value) continue
      const name = attribute[1]!.toLowerCase()
      const end = match.index + 1 + match[1].length + attribute.index + attribute[0].length - (attribute[4] === undefined ? 1 : 0)
      const start = end - value.length
      if (name === 'style') found.push(...inStyles(value, at + start))
      if (end === text.length || !PICTURE_ATTRIBUTES.has(`${tag} ${name}`)) continue
      for (const one of value.matchAll(name === 'srcset' ? /https:\S*[^\s,]/gi : /\S[\s\S]*/g)) {
        const written = one[0].trimEnd()
        const address = wholeAddress(written.replace(/&(?:amp|#0*38|#x0*26);/gi, '&'))
        if (address) found.push({ start: at + start + one.index, end: at + start + one.index + written.length, address })
      }
    }
    if (!TEXT_TAGS.has(tag)) continue
    const close = new RegExp(`</${tag}`, 'gi')
    close.lastIndex = tags.lastIndex
    const end = close.exec(text)?.index ?? text.length
    if (tag === 'style') found.push(...inStyles(text.slice(tags.lastIndex + 1, end), at + tags.lastIndex + 1))
    tags.lastIndex = end
  }
  return found
}

/** One piece of JavaScript or JSON: a comment, a string, a template's start, a regular expression, a name, or a mark that shapes it. */
const TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\n])*"?|'(?:\\[\s\S]|[^'\\\n])*'?|`|\/(?<=[(,=:[!&|?{;]\s*\/)(?:\\.|\[(?:\\.|[^\]\\\n])*\]?|[^/\\\n[])+\/?|[A-Za-z_$][\w$]*|[[\](){}:=,;]/g
/** What makes the string before it a part of something longer. */
const JOINED = /\s*\+/y
/** A template's text up to its end or to code inside it. */
const TEMPLATE = /(?:\\[\s\S]?|\$(?!\{)|[^`\\$])*(?:`|\$\{|$)/y

const PICTURE_WORDS = new Set(['img', 'image', 'pic', 'picture', 'photo', 'poster', 'cover', 'thumb', 'thumbnail', 'avatar', 'portrait', 'headshot', 'logo', 'icon', 'src', 'banner', 'background', 'bg', 'backdrop', 'artwork', 'art', 'illustration', 'screenshot', 'wallpaper'])
const LINK_WORDS = new Set(['href', 'link', 'page', 'site', 'website', 'homepage', 'permalink', 'article'])
/** Whether a name (`coverUrl`, `photos`, `img_src`) has one of `words` in it. A long string is no name. */
const names = (name: string | undefined, words: ReadonlySet<string>): boolean =>
  name !== undefined && name.length <= 64 && name.replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).some((word) => words.has(word) || words.has(word.replace(/s$/, '')))

/** Whether an address kept under `own` is a picture's; `among`: it is in a list or a call named for pictures. */
function isPicture(address: string, own: string | undefined, among: boolean): boolean {
  if (names(own, PICTURE_WORDS)) return true
  if (names(own, LINK_WORDS)) return false
  const url = new URL(address)
  return among || isImageFile(url.pathname) || /[?&](?:format|fm|ext)=(?:png|jpe?g|gif|webp)\b/i.test(url.search) || names(url.hostname, PICTURE_WORDS)
}

/** Picture addresses in JavaScript or JSON: strings that are one, by the names they are kept under, and markup or styles in a string. */
function inCode(text: string): Found[] {
  const found: Found[] = []
  /** The brackets open here: the name they are kept under, whether they are in something named for pictures, and whether they are a template's `${`. */
  const open: Array<{ name?: string; among: boolean; template?: true }> = []
  let last: string | undefined
  let name: string | undefined
  /** Where the outermost template open here starts, and how many are. */
  let outer = 0
  let templates = 0
  /** The last character read, blanks and comments left out, and whether a line ended since. */
  let before = ''
  let line = false
  /** Reads what a string between `start` and `end` holds: one address, or markup or styles. */
  const string = (start: number, end: number): void => {
    const held = text.slice(start, end)
    last = held
    if (!/https:\/\//i.test(held)) return
    const address = wholeAddress(held)
    // One that is added to, or added to another, is no whole address.
    JOINED.lastIndex = end + 1
    if (address && before !== '+' && !JOINED.test(text) && isPicture(address, name, open.at(-1)?.among ?? false)) found.push({ start, end, address })
    if (address) return
    // An escaped quote or line break as it reads once run, in as many characters.
    const read = held.replace(/\\["'`nrt\n]/g, (escape) => (/["'`]/.test(escape) ? ` ${escape[1]}` : '  '))
    found.push(...(/<[a-z!]/i.test(read) ? inMarkup(read, start) : inStyles(read, start)))
  }
  const tokens = new RegExp(TOKEN)
  /** Reads on in a template from `from`; its text before is read once the outermost one ends. */
  const template = (from: number): void => {
    TEMPLATE.lastIndex = from
    const part = TEMPLATE.exec(text)![0]
    const end = tokens.lastIndex = from + part.length
    if (part.endsWith('${')) {
      open.push({ among: open.at(-1)?.among ?? false, template: true })
      last = undefined
      // The attribute it fills in, when it does.
      name = /([\w:-]{1,64})=\s?["']?\$\{$/.exec(part.slice(-80))?.[1]
      return
    }
    templates--
    const closed = part.endsWith('`') ? end - 1 : end
    if (templates === 0) string(outer, closed)
  }
  let read = 0
  for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
    const token = match[0]
    const first = token[0]!
    const between = text.slice(read, match.index)
    const kept = between.trimEnd()
    if (kept) before = kept.at(-1)!
    line = (line && !kept) || between.slice(kept.length).includes('\n')
    read = tokens.lastIndex
    if (/^\/[/*]/.test(token)) continue
    // A line's end ends a statement written without its semicolon.
    if (line && /[\w$]/.test(first) && /[\w$"'`\])}]/.test(before)) last = name = undefined
    if (first === '"' || first === "'") string(match.index + 1, match.index + token.length - (token.length > 1 && token.endsWith(first) ? 1 : 0))
    else if (first === '`') {
      if (templates++ === 0) outer = match.index + 1
      template(match.index + 1)
    } else if (/[\w$]/.test(first)) last = token
    else if (first === '=') name = last
    // The second half of `a ? b : c` is kept under the name the whole is.
    else if (first === ':') name ??= last
    else if (first === ',' || first === ';') last = name = undefined
    else if (first === '[' || first === '{' || first === '(') {
      // A function's body is no list, whatever the function is named.
      const body = first === '{' && /[>)]/.test(before)
      open.push({ name, among: !body && ((open.at(-1)?.among ?? false) || names(name ?? (first === '(' ? last : undefined), PICTURE_WORDS)) })
      last = name = undefined
    } else if (first !== '/') {
      const closed = open.pop()
      last = undefined
      name = closed?.name
      if (closed?.template) template(match.index + 1)
    }
    read = tokens.lastIndex
    before = text[read - 1]!
    line = false
  }
  return found
}

/** A part's picture addresses in the order they are written, each place once. */
function picturesIn(text: string, kind: 'markup' | 'styles' | 'code'): Found[] {
  if (!/https:\/\//i.test(text)) return []
  const all = kind === 'markup' ? inMarkup(text, 0) : kind === 'styles' ? inStyles(text, 0) : inCode(text)
  return all.sort((a, b) => a.start - b.start).filter((found, index, sorted) => index === 0 || found.start >= sorted[index - 1]!.end)
}

const dataText = (source: AppletSource): string => (source.data === undefined ? '' : JSON.stringify(source.data) ?? '')

/** The addresses of the pictures from the web `source` shows, each once, at most `APPLET_WEB_PICTURES`. */
export function appletWebPictures(source: AppletSource): string[] {
  const parts = [picturesIn(source.html, 'markup'), picturesIn(source.css, 'styles'), picturesIn(source.js, 'code'), picturesIn(dataText(source), 'code')]
  return [...new Set(parts.flat().map((found) => found.address))].slice(0, APPLET_WEB_PICTURES)
}

/** `source` with its web pictures written into it (`dataUrl`), for a file that opens without Mousse. One it has no bytes for stays as it is. */
export function withPicturesInside(source: AppletSource, dataUrl: (address: string) => string | undefined): AppletSource {
  const inside = (text: string, kind: 'markup' | 'styles' | 'code'): string => {
    let out = ''
    let at = 0
    for (const found of picturesIn(text, kind)) {
      const url = dataUrl(found.address)
      if (!url) continue
      out += text.slice(at, found.start) + url
      at = found.end
    }
    return out + text.slice(at)
  }
  return {
    html: inside(source.html, 'markup'),
    css: inside(source.css, 'styles'),
    js: inside(source.js, 'code'),
    ...(source.data === undefined ? {} : { data: JSON.parse(inside(dataText(source), 'code')) as unknown })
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
