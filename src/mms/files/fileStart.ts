import type { FileHandle } from 'node:fs/promises'
import { FILE_START_LINE_LENGTH, FILE_START_LINES, type FileStart } from '../../shared/fileStart'
import { zipParts } from './zipParts'

/**
 * How a file starts (`FileStart`), read from the file itself: the first lines of any text, Markdown and web pages as the
 * words they show, tables as rows of cells, and the words of a Word, Excel or PowerPoint file. Only its first bytes are
 * read, or those of an Office file's parts. It runs for files anyone may have made: every pattern here goes over the
 * text once. Undefined for a file with no words to show.
 */

/** How much of a text file is read. */
const HEAD_BYTES = 64 * 1024
/** How much of a part of an Office file is read. */
const PART_BYTES = 1024 * 1024
/** How much of a line of Markdown is looked at for its marks. */
const MARKED_LENGTH = 4 * FILE_START_LINE_LENGTH
/** The columns a card has room for. */
const COLUMNS = 6

/** What a reader sees of these is not their bytes as text, whatever those are. */
const UNREAD = new Set(['pdf', 'rtf', 'svg', 'ps', 'eps', 'png', 'jpg', 'jpeg', 'gif', 'webp'])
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
  for (const whole of text.replace(/^---\r?\n[\s\S]*?\n---\r?\n/, '').split(/\r?\n/)) {
    const line = whole.slice(0, MARKED_LENGTH)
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
  const title = line(/<title[^<>]*>([^<]*)/i.exec(text)?.[1] ?? '')
  const body = text
    .replace(/<(head|script|style|svg|template)\b[\s\S]*?(?:<\/\1\s*>|$)|<!--[\s\S]*?(?:-->|$)/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/<\/?(?:p|div|h[1-6]|li|ul|ol|tr|br|hr|section|article|header|footer|main|nav|table|button)\b[^<>]*>/gi, '\n')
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

/** The `tag` elements of some XML, each as its attributes and what is in it. At one that never ends, as in a part cut off, it stops. */
function* elements(xml: string, tag: string): Generator<[about: string, inside: string]> {
  const opening = new RegExp(`<${tag}(\\s[^<>]*)?>`, 'g')
  for (let found = opening.exec(xml); found; found = opening.exec(xml)) {
    const about = found[1] ?? ''
    if (about.endsWith('/')) {
      yield [about, '']
      continue
    }
    const end = xml.indexOf(`</${tag}>`, opening.lastIndex)
    if (end < 0) return
    yield [about, xml.slice(opening.lastIndex, end)]
    opening.lastIndex = end + tag.length + 3
  }
}

const attribute = (about: string, name: string): string | undefined => new RegExp(`\\s${name}="([^"]*)"`).exec(about)?.[1]

/** The words in the `tag` elements of some XML, put together, without any mark or comment between them. */
const wordsIn = (xml: string, tag: string): string => unescaped(Array.from(elements(xml, tag), ([, words]) => words).join('').replace(/<[^>]*(?:>|$)/g, ''))

type Parts = Partial<Record<string, string>>

/** The first paragraphs of a Word file: its heading, its list items with a bullet. */
function wordStart(parts: Parts): FileStart | undefined {
  const lines: string[] = []
  let title: string | undefined
  for (const [, paragraph] of elements(parts['word/document.xml'] ?? '', 'w:p')) {
    const words = wordsIn(paragraph.replace(/<w:(?:tab|br)\/>/g, '<w:t> </w:t>'), 'w:t').trim()
    if (!words) continue
    const style = /<w:pStyle w:val="([^"]*)"/.exec(paragraph)?.[1] ?? ''
    if (!title && !lines.length && /^(?:title|heading)/i.test(style)) title = words
    else lines.push(/<w:numPr>/.test(paragraph) || /^list/i.test(style) ? `• ${words}` : words)
    if (lines.length === FILE_START_LINES) break
  }
  return startOf(lines, { ...(title ? { title } : {}) })
}

/** The words of a PowerPoint file's first slide, its first line the title. */
function slidesStart(parts: Parts): FileStart | undefined {
  const [title, ...lines] = Array.from(elements(parts['ppt/slides/slide1.xml'] ?? '', 'a:p'), ([, paragraph]) => wordsIn(paragraph, 'a:t').trim()).filter(Boolean)
  return startOf(lines, { ...(title ? { title } : {}) })
}

/** The place of a cell in its row, by its name: 2 for `C7`. */
const columnOf = (cell: string): number => [.../^[A-Z]{1,3}/.exec(cell)?.[0] ?? ''].reduce((column, letter) => column * 26 + letter.charCodeAt(0) - 64, 0) - 1

/** The first rows of an Excel file's first sheet. A date there is a number that only its style tells. */
function sheetStart(parts: Parts): FileStart | undefined {
  const shared = Array.from(elements(parts['xl/sharedStrings.xml'] ?? '', 'si'), ([, words]) => wordsIn(words, 't'))
  const styles = parts['xl/styles.xml'] ?? ''
  const written = new Map(Array.from(elements(styles, 'numFmt'), ([about]) => [attribute(about, 'numFmtId'), unescaped(attribute(about, 'formatCode')?.slice(0, FILE_START_LINE_LENGTH) ?? '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')]))
  const [, formats] = elements(styles, 'cellXfs').next().value ?? []
  const dates = Array.from(elements(formats ?? '', 'xf'), ([about]) => {
    const id = attribute(about, 'numFmtId')
    return (Number(id) >= 14 && Number(id) <= 22) || /[yd]/i.test(written.get(id) ?? '')
  })
  const shown = (about: string, inside: string): string => {
    const kind = attribute(about, 't')
    if (kind === 'inlineStr') return wordsIn(inside, 't')
    const value = wordsIn(inside, 'v')
    if (kind === 's') return shared[Number(value)] ?? ''
    const number = Number(value)
    if ((kind && kind !== 'n') || !value || !Number.isFinite(number)) return value
    if (dates[Number(attribute(about, 's') ?? 0)]) return new Date(Date.UTC(1899, 11, 30) + number * 86_400_000).toISOString().slice(0, 10)
    // The 15 digits Excel itself works with: 0.1 + 0.2 is 0.3.
    return String(Number(number.toPrecision(15)))
  }
  return tableStart((function* () {
    for (const [, row] of elements(parts['xl/worksheets/sheet1.xml'] ?? '', 'row')) {
      const cells: string[] = []
      for (const [about, inside] of elements(row, 'c')) {
        // An empty cell may not be there at all.
        const column = columnOf(attribute(about, 'r') ?? '')
        const at = column < 0 ? cells.length : column
        if (at >= COLUMNS) break
        while (cells.length < at) cells.push('')
        cells[at] = shown(about, inside)
      }
      yield cells
    }
  })())
}

/** How a file of each Office kind starts, and the parts of it that tell. */
const OFFICE = new Map<string, { start(parts: Parts): FileStart | undefined; parts: readonly string[] }>([
  ['docx', { start: wordStart, parts: ['word/document.xml'] }],
  ['xlsx', { start: sheetStart, parts: ['xl/worksheets/sheet1.xml', 'xl/sharedStrings.xml', 'xl/styles.xml'] }],
  ['pptx', { start: slidesStart, parts: ['ppt/slides/slide1.xml'] }]
])

/** How the open file `name` of `size` bytes starts. One that can't be read says nothing: the card still names it. */
export async function fileStart(file: FileHandle, name: string, size: number): Promise<FileStart | undefined> {
  const type = /\.([a-z0-9]+)$/i.exec(name.trim())?.[1]?.toLowerCase() ?? ''
  const office = OFFICE.get(type)
  if (!size || UNREAD.has(type)) return undefined
  try {
    if (office) return office.start(await zipParts(file, size, office.parts, PART_BYTES))
    const bytes = Buffer.alloc(Math.min(size, HEAD_BYTES))
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    const read = bytes.subarray(0, bytesRead)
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
