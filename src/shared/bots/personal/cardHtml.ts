import { appletWebPictures, withPicturesInside } from '../../appletPictures'
import { viewportSized } from '../../applets'

/**
 * What an `html` card's source says, read as text: the pictures it shows, what it can't be sized by, and its words for
 * everywhere cards aren't drawn. The app draws it in `BotHtmlCard.tsx`. Browser-safe.
 */

/** The pictures from the web it shows, by the rule an applet's follow (`appletWebPictures`). */
export const cardWebPictures = (html: string): string[] => appletWebPictures({ html, css: '', js: '' })

/** The source with each of those pictures by the address `urlOf` gives it; one it gives none stays as written. */
export const cardWithPictures = (html: string, urlOf: (address: string) => string | undefined): string => withPicturesInside({ html, css: '', js: '' }, urlOf).html

/** What in it takes its size from the frame, which itself takes its height from what is in it. */
export const cardSizedByFrame = (html: string): string[] => viewportSized({ html, css: '' })

/** A comment, or a tag's name and the rest of it, where a quote opens a value only after `=`. One left open runs to the end. */
const TAG = /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][^\s/>]*)((?:=\s*"[^"]*"?|=\s*'[^']*'?|[^>])*)(?:>|$)/gi
const ALT = /\salt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/i
/** Tags that begin and end on a line of their own. */
const LINES = new Set(['address', 'article', 'aside', 'blockquote', 'br', 'caption', 'center', 'dd', 'div', 'dl', 'dt', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'ol', 'p', 'pre', 'section', 'svg', 'table', 'text', 'title', 'tr', 'ul'])
const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', bull: '•', ndash: '–', mdash: '—', hellip: '…', deg: '°', times: '×', rarr: '→', larr: '←', euro: '€', pound: '£', copy: '©' }

const decoded = (text: string): string => text.replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|([a-z]+));/gi, (written, hex?: string, number?: string, name?: string) => {
  if (name) return ENTITIES[name.toLowerCase()] ?? written
  const code = hex ? Number.parseInt(hex, 16) : Number(number)
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : written
})

/** Its words, line by line; a table's cells side by side, and a picture by its `alt`. */
export function cardHtmlText(html: string): string {
  let out = ''
  let at = 0
  const tags = new RegExp(TAG)
  for (let match = tags.exec(html); match; match = tags.exec(html)) {
    out += html.slice(at, match.index)
    at = tags.lastIndex
    const tag = match[2]?.toLowerCase()
    if (!tag) continue
    if (LINES.has(tag)) out += '\n'
    else if (match[1] && (tag === 'td' || tag === 'th')) out += '  '
    else if (tag === 'img') {
      const alt = ALT.exec(match[3]!)
      out += ` ${alt?.[1] ?? alt?.[2] ?? alt?.[3] ?? ''} `
    } else if (!match[1] && (tag === 'style' || tag === 'script')) {
      const close = new RegExp(`</${tag}[^>]*(?:>|$)`, 'gi')
      close.lastIndex = at
      at = tags.lastIndex = close.exec(html) ? close.lastIndex : html.length
    }
  }
  return decoded(out + html.slice(at)).split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n')
}
