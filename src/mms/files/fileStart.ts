import type { FileHandle } from 'node:fs/promises'
import { strFromU8, unzipSync } from 'fflate'
import { FILE_START_LINE_LENGTH, FILE_START_LINES, type FileStart } from '../../shared/fileStart'

/**
 * How a file starts (`FileStart`), read from the file itself: the first lines of any text, Markdown and web pages as the
 * words they show, tables as rows of cells, and the words of a Word, Excel or PowerPoint file. Only its first bytes are
 * read, except an Office file, a ZIP whose list of parts is at its end. Undefined for a file with no words to show.
 */

/** How much of a text file is read. */
const HEAD_BYTES = 64 * 1024
/** The largest Office file opened for its words, and the largest part unpacked of one. */
const OFFICE_BYTES = 10 * 1024 * 1024
const PART_BYTES = 4 * 1024 * 1024
/** The columns a card has room for. */
const COLUMNS = 6

/** Text only to a program: what a reader sees of these is not their bytes. */
const UNREAD = new Set(['pdf', 'rtf', 'svg', 'ps', 'eps'])
/** Text written as words; any other text with a type is code, or data written like it. */
const WORDS = new Set(['', 'txt', 'text'])

/** Bytes as text: UTF-8, or UTF-16 by its byte-order mark or by the zero bytes of its first character. */
export function bytesAsText(bytes: Buffer): string {
  const swapped = (from: Buffer): Buffer => {
    const copy = Buffer.from(from.subarray(0, from.length - (from.length % 2)))
    return copy.swap16()
  }
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.subarray(3).toString('utf8')
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le')
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return swapped(bytes.subarray(2)).toString('utf16le')
  if (bytes.length >= 2 && bytes[0] !== 0 && bytes[1] === 0) return bytes.toString('utf16le')
  if (bytes.length >= 2 && bytes[0] === 0 && bytes[1] !== 0) return swapped(bytes).toString('utf16le')
  return bytes.toString('utf8')
}

/** The lines a card shows: the first ones with something in them, a heading that opens them apart. */
function startOf(lines: Iterable<string>, options: { title?: string; code?: boolean } = {}): FileStart | undefined {
  const shown: string[] = []
  for (const line of lines) {
    if (!line.trim() || (!shown.length && line.trim() === options.title)) continue
    shown.push(line.trimEnd().slice(0, FILE_START_LINE_LENGTH))
    if (shown.length === FILE_START_LINES) break
  }
  const title = options.title?.slice(0, FILE_START_LINE_LENGTH)
  return title || shown.length ? { ...(title ? { title } : {}), text: shown.join('\n'), ...(options.code ? { code: true } : {}) } : undefined
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', bull: '•', middot: '·', copy: '©' }

/** Marked-up words as they read. */
const unescaped = (text: string): string => text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w{2,8}));/gi, (whole, hex: string | undefined, decimal: string | undefined, name: string | undefined) => {
  if (name) return ENTITIES[name.toLowerCase()] ?? whole
  const code = hex ? parseInt(hex, 16) : Number(decimal)
  return code <= 0x10ffff ? String.fromCodePoint(code) : whole
})

/** Markdown's own marks inside a line, gone. */
const unmarked = (line: string): string => line
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/\*\*|__|~~|`/g, '')
  .replace(/(^|[^\w*])[*_]([^\s*_][^*_]*)[*_](?![\w*])/g, '$1$2')

function markdownStart(text: string): FileStart | undefined {
  const lines: string[] = []
  let title: string | undefined
  for (const line of text.replace(/^---\r?\n[\s\S]*?\n---\r?\n/, '').split(/\r?\n/)) {
    // A code fence, a rule, the line under a table's head, or nothing.
    if (/^\s*(?:```|~~~)|^[\s|:*_-]*$/.test(line)) continue
    const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(line)?.[1]
    if (heading && !title && !lines.length) title = unmarked(heading)
    else {
      lines.push(unmarked(heading ?? line
        .replace(/^(\s*)[-*+]\s+\[([ x])\]\s+/i, (_, indent: string, tick: string) => `${indent}${tick === ' ' ? '☐' : '☑'} `)
        .replace(/^(\s*)[-*+]\s+/, '$1• ')
        .replace(/^\s*>\s?/, '')
        .replace(/^\s*\|(.*)\|\s*$/, (_, row: string) => row.split('|').map((cell) => cell.trim()).join(' · '))))
    }
    if (lines.length === FILE_START_LINES) break
  }
  return startOf(lines, { ...(title ? { title } : {}) })
}

/** A web page's title and the words of its body. */
function pageStart(text: string): FileStart | undefined {
  const line = (words: string) => unescaped(words).replace(/\s+/g, ' ').trim()
  const title = line(/<title[^>]*>([^<]*)/i.exec(text)?.[1] ?? '')
  const body = text
    .replace(/<(head|script|style|svg|template)\b[\s\S]*?(?:<\/\1\s*>|$)|<!--[\s\S]*?(?:-->|$)/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/<\/?(?:p|div|h[1-6]|li|ul|ol|tr|br|hr|section|article|header|footer|main|nav|table|button)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*(?:>|$)/g, ' ')
  return startOf(body.split('\n').map(line), { ...(title ? { title } : {}) })
}

/** One line of a CSV as its cells: a cell in quotes may hold the separator, and a quote written twice. */
function cellsOf(line: string, separator: string): string[] {
  const cells = ['']
  let quoted = false
  for (let at = 0; at < line.length; at += 1) {
    const letter = line[at]!
    if (letter === '"') {
      if (quoted && line[at + 1] === '"') { cells[cells.length - 1] += '"'; at += 1 } else quoted = !quoted
    } else if (letter === separator && !quoted) cells.push('')
    else cells[cells.length - 1] += letter
  }
  return cells
}

/** A table's first rows, its cells parted by tabs. */
const tableStart = (rows: Iterable<string[]>): FileStart | undefined => startOf((function* () {
  for (const row of rows) yield row.slice(0, COLUMNS).map((cell) => cell.replace(/\s+/g, ' ').trim()).join('\t')
})())

function csvStart(text: string): FileStart | undefined {
  const lines = text.split(/\r?\n/, FILE_START_LINES * 2)
  const count = (separator: string) => (lines[0] ?? '').split(separator).length
  const separator = [',', ';', '\t'].reduce((best, next) => (count(next) > count(best) ? next : best))
  return tableStart(lines.map((line) => cellsOf(line, separator)))
}

/** The parts of an Office file named, as text. */
function partsOf(file: Uint8Array, names: readonly string[]): Record<string, string | undefined> {
  const parts = unzipSync(file, { filter: (part) => names.includes(part.name) && part.originalSize <= PART_BYTES })
  return Object.fromEntries(Object.entries(parts).map(([name, bytes]) => [name, strFromU8(bytes)]))
}

/** The words in the `tag` elements of some XML, put together. */
const wordsIn = (xml: string, tag: string): string => unescaped([...xml.matchAll(new RegExp(`<${tag}(?: [^>]*)?>([^<]*)</${tag}>`, 'g'))].map((run) => run[1]).join(''))

/** The first paragraphs of a Word file: its heading, its list items with a bullet. */
function wordStart(file: Uint8Array): FileStart | undefined {
  const lines: string[] = []
  let title: string | undefined
  for (const [, paragraph] of (partsOf(file, ['word/document.xml'])['word/document.xml'] ?? '').matchAll(/<w:p[ >]([\s\S]*?)<\/w:p>/g)) {
    const words = wordsIn(paragraph!.replace(/<w:(?:tab|br)\/>/g, '<w:t> </w:t>'), 'w:t').trim()
    if (!words) continue
    const style = /<w:pStyle w:val="([^"]*)"/.exec(paragraph!)?.[1] ?? ''
    if (!title && !lines.length && /^(?:title|heading)/i.test(style)) title = words
    else lines.push(/<w:numPr>/.test(paragraph!) || /^list/i.test(style) ? `• ${words}` : words)
    if (lines.length === FILE_START_LINES) break
  }
  return startOf(lines, { ...(title ? { title } : {}) })
}

/** The words of a PowerPoint file's first slide, its first line the title. */
function slidesStart(file: Uint8Array): FileStart | undefined {
  const slide = partsOf(file, ['ppt/slides/slide1.xml'])['ppt/slides/slide1.xml'] ?? ''
  const [title, ...lines] = [...slide.matchAll(/<a:p[ >]([\s\S]*?)<\/a:p>/g)].map(([, paragraph]) => wordsIn(paragraph!, 'a:t').trim()).filter(Boolean)
  return startOf(lines, { ...(title ? { title } : {}) })
}

/** The first rows of an Excel file's first sheet, as the sheet shows them: a date is a number only its style tells. */
function sheetStart(file: Uint8Array): FileStart | undefined {
  const parts = partsOf(file, ['xl/worksheets/sheet1.xml', 'xl/sharedStrings.xml', 'xl/styles.xml'])
  const shared = [...(parts['xl/sharedStrings.xml'] ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map(([, words]) => wordsIn(words!, 't'))
  const styles = parts['xl/styles.xml'] ?? ''
  const written = new Map([...styles.matchAll(/<numFmt\b[^>]*?numFmtId="(\d+)"[^>]*?formatCode="([^"]*)"/g)].map(([, id, code]) => [id!, unescaped(code!).replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')]))
  const dates = [...(/<cellXfs[\s\S]*?<\/cellXfs>/.exec(styles)?.[0] ?? '').matchAll(/<xf\b[^>]*?numFmtId="(\d+)"/g)]
    .map(([, id]) => (Number(id) >= 14 && Number(id) <= 22) || /[yd]/i.test(written.get(id!) ?? ''))
  const shown = (about: string, inside: string): string => {
    const kind = /\bt="(\w+)"/.exec(about)?.[1]
    if (kind === 'inlineStr') return wordsIn(inside, 't')
    const value = unescaped(/<v>([^<]*)<\/v>/.exec(inside)?.[1] ?? '')
    if (kind === 's') return shared[Number(value)] ?? ''
    if ((kind && kind !== 'n') || !value || !Number.isFinite(Number(value))) return value
    if (dates[Number(/\bs="(\d+)"/.exec(about)?.[1] ?? 0)]) return new Date(Date.UTC(1899, 11, 30) + Number(value) * 86_400_000).toISOString().slice(0, 10)
    return String(Math.round(Number(value) * 100) / 100)
  }
  return tableStart((function* () {
    for (const [, row] of (parts['xl/worksheets/sheet1.xml'] ?? '').matchAll(/<row\b[^>]*?[^/]>([\s\S]*?)<\/row>/g)) {
      yield [...row!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map(([, about, inside]) => shown(about!, inside ?? ''))
    }
  })())
}

const OFFICE: Record<string, ((file: Uint8Array) => FileStart | undefined) | undefined> = { docx: wordStart, xlsx: sheetStart, pptx: slidesStart }

/** How the open file `name` of `size` bytes starts. One that can't be read says nothing: the card still names it. */
export async function fileStart(file: FileHandle, name: string, size: number): Promise<FileStart | undefined> {
  const type = /\.([a-z0-9]+)$/i.exec(name.trim())?.[1]?.toLowerCase() ?? ''
  const office = OFFICE[type]
  if (!size || UNREAD.has(type) || (office && size > OFFICE_BYTES)) return undefined
  try {
    const bytes = Buffer.alloc(office ? size : Math.min(size, HEAD_BYTES))
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    const read = bytes.subarray(0, bytesRead)
    if (office) return office(read)
    const unicode = bytesAsText(read)
    // An older program's file, in the letters of Western Europe.
    const text = unicode.slice(0, 2000).includes('\ufffd') ? read.toString('latin1') : unicode
    // Bytes no text has: a picture, a program, an archive.
    if (/[\0-\x08\x0e-\x1a\x1c-\x1f]/.test(text)) return undefined
    if (type === 'md' || type === 'markdown') return markdownStart(text)
    if (type === 'html' || type === 'htm') return pageStart(text)
    if (type === 'csv' || type === 'tsv') return csvStart(text)
    return startOf(text.replace(/\t/g, '  ').split(/\r?\n/), { code: !WORDS.has(type) })
  } catch {
    return undefined
  }
}
