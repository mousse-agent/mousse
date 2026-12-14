import { clipboard, ClipboardItem, nativeImage, type ClipboardBookmark } from 'electron'
import {
  ORIGINAL_IMAGE_FORMATS,
  originalImageOf,
  type ClipboardOriginalImage,
} from '../clipboardOriginalImage'

/**
 * The only main-process code that touches Electron's clipboard (Electron 44: `read()` lists one item's types, each
 * read on demand with `getType`; `write()` puts every type at once). docs/plans/electron-44.md has the design.
 */

declare const snapshotBrand: unique symbol
/** The person's clipboard as it was, to put back. Opaque: only `restore` reads it. */
export type ClipboardSnapshot = { readonly [snapshotBrand]: true }

export interface SystemClipboard {
  writeText(text: string): Promise<void>
  /** The clipboard read whole, or undefined when it can't be put back as it was (private, or a format Mousse can't restore). */
  snapshot(): Promise<ClipboardSnapshot | undefined>
  /** Puts a snapshot back; an empty one clears the clipboard. */
  restore(snapshot: ClipboardSnapshot): Promise<void>
  /** The clipboard holds only `text` as plain text, as Mousse wrote it. */
  stillOurText(text: string): Promise<boolean>
  /** A copied picture's own file or JPEG bytes; null when there is none or the clipboard changed while reading. */
  readOriginalImage(): Promise<ClipboardOriginalImage | null>
  /** Puts PNG bytes on the clipboard as a picture; false, and the clipboard untouched, for anything else. */
  writePng(png: unknown): Promise<boolean>
  clear(): Promise<void>
}

const BOOKMARK = 'electron application/bookmark'
const OS_FORMAT_PREFIX = 'electron application/osclipboard;format='

/** The clipboard type Electron lists for one raw OS format. */
export function osType(format: string): string {
  return `${OS_FORMAT_PREFIX}"${format}"`
}

/** The raw OS format a type names (`os:` types), or undefined for a standard type. */
function osFormatOf(type: string): string | undefined {
  if (!type.toLowerCase().startsWith(OS_FORMAT_PREFIX)) return undefined
  return type.slice(OS_FORMAT_PREFIX.length).replace(/^"(.*)"$/, '$1')
}

/** The standard types a dictation paste can read and put back as they were. */
const RESTORABLE_TYPES = new Set(['text/plain', 'text/html', 'text/rtf', 'image/png', BOOKMARK])
/** Windows apps (password managers) add these so clipboard readers leave the copy alone. */
const PRIVACY_FORMATS = new Set([
  'ExcludeClipboardContentFromMonitorProcessing',
  'CanIncludeInClipboardHistory',
  'CanUploadToCloudClipboard',
].map((format) => format.toLowerCase()))

/**
 * The types of a clipboard that a snapshot keeps, or undefined when it can't be kept: it is private, or holds a
 * standard type Mousse can't put back (a file list, an app's own type). Raw OS formats are the companions the OS and
 * the copying app add beside the standard types, so they are ignored, as Electron 43's list of formats never had
 * them; only a privacy marker among them refuses.
 */
export function restorableTypes(types: readonly string[]): string[] | undefined {
  const kept: string[] = []
  for (const type of types) {
    const format = osFormatOf(type)
    if (format !== undefined) {
      if (PRIVACY_FORMATS.has(format.toLowerCase())) return undefined
      continue
    }
    if (!RESTORABLE_TYPES.has(type)) return undefined
    kept.push(type)
  }
  // Raw OS formats alone (a JPEG an app copied, Linux's GNOME file list) are not an empty clipboard: putting back
  // nothing would clear them.
  if (kept.length === 0 && types.length > 0) return undefined
  return kept
}

type KeptValue = string | Blob | ClipboardBookmark
type Kept = Record<string, KeptValue>

/** The clipboard's one item, or none when it is empty. Two or more items are not something Mousse writes or keeps. */
async function readItem(): Promise<ClipboardItem | undefined | 'several'> {
  const items = await clipboard.read()
  if (items.length > 1) return 'several'
  return items[0]
}

const typesOf = (item: ClipboardItem | undefined): readonly string[] => item?.types ?? []

/** Two type lists name the same types, in any order. */
function sameTypes(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a)
  const right = new Set(b)
  return left.size === right.size && [...left].every((type) => right.has(type))
}

async function textOf(value: unknown): Promise<string> {
  if (typeof value === 'string') return value
  if (value instanceof Blob) return value.text()
  throw new Error('The clipboard gave something other than text')
}

async function bytesOf(value: unknown): Promise<Buffer> {
  if (typeof value === 'string') return Buffer.from(value)
  if (value instanceof Blob) return Buffer.from(await value.arrayBuffer())
  throw new Error('The clipboard gave something other than bytes')
}

/** Each kept type's value, as text, a bookmark or PNG bytes; undefined when one can't be put back. */
async function readKept(item: ClipboardItem | undefined, kept: readonly string[]): Promise<Map<string, string | Buffer | ClipboardBookmark> | undefined> {
  const values = new Map<string, string | Buffer | ClipboardBookmark>()
  for (const type of kept) {
    if (type === BOOKMARK) {
      const { title, url } = await item!.getType(BOOKMARK)
      if (!url) return undefined
      values.set(BOOKMARK, { title: title ?? '', url })
    } else if (type === 'image/png') {
      const png = await bytesOf(await item!.getType(type))
      if (png.length === 0) return undefined
      values.set(type, png)
    } else {
      values.set(type, await textOf(await item!.getType(type)))
    }
  }
  return values
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Buffer.isBuffer(a) || Buffer.isBuffer(b)) return Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.equals(b)
  if (typeof a === 'object' && a && typeof b === 'object' && b) {
    const [left, right] = [a as ClipboardBookmark, b as ClipboardBookmark]
    return left.title === right.title && left.url === right.url
  }
  return a === b
}

function sameValues<T>(a: ReadonlyMap<string, T>, b: ReadonlyMap<string, T>): boolean {
  return a.size === b.size && [...a].every(([type, value]) => b.has(type) && sameValue(value, b.get(type)))
}

async function readSnapshot(): Promise<Kept | undefined> {
  const item = await readItem()
  if (item === 'several') return undefined
  const types = typesOf(item)
  const kept = restorableTypes(types)
  if (!kept) return undefined
  const values = await readKept(item, kept)
  if (!values) return undefined
  const bookmark = values.get(BOOKMARK) as ClipboardBookmark | undefined
  const text = values.get('text/plain')
  if (bookmark && text !== undefined && text !== bookmark.url) return undefined

  // Electron reads each type from the live clipboard, and has no count of copies to tell one copy from the next. So
  // the clipboard is read whole a second time: a different list or different values mean it changed while it was
  // read (another copy, or a private one that came and went), and the parts may not belong together.
  const again = await readItem()
  if (again === 'several' || !sameTypes(types, typesOf(again))) return undefined
  const valuesAgain = await readKept(again, kept)
  if (!valuesAgain || !sameValues(values, valuesAgain)) return undefined

  const data: Kept = {}
  for (const [type, value] of values) data[type] = Buffer.isBuffer(value) ? new Blob([new Uint8Array(value)], { type }) : value
  return data
}

/** Any failure to read means the clipboard is not kept. */
async function snapshotOrNothing(): Promise<Kept | undefined> {
  try {
    return await readSnapshot()
  } catch {
    return undefined
  }
}

async function hasOnlyText(text: string): Promise<boolean> {
  const item = await readItem()
  if (item === 'several') return false
  const types = typesOf(item)
  const kept = restorableTypes(types)
  if (kept?.length !== 1 || kept[0] !== 'text/plain') return false
  const actual = await clipboard.readText()
  // A copy made between the two reads could hold the same text beside other types, or a privacy marker.
  const again = await readItem()
  if (again === 'several' || !sameTypes(types, typesOf(again))) return false
  // Windows clipboard consumers can use CRLF in place of LF.
  return process.platform === 'win32'
    ? actual.replace(/\r\n/g, '\n') === text.replace(/\r\n/g, '\n')
    : actual === text
}

/** The clipboard type each of clipboardOriginalImage.ts's formats is listed as. */
const originalImageType = (format: string) => format === 'text/uri-list' ? format : osType(format)

/** The listed original-image formats' bytes; one that can't be read is left out, and the others still count. */
async function readOriginalFormats(item: ClipboardItem): Promise<Map<string, Buffer>> {
  const formats = new Map<string, Buffer>()
  for (const format of ORIGINAL_IMAGE_FORMATS) {
    const type = originalImageType(format)
    if (!item.types.includes(type)) continue
    try {
      formats.set(format, await bytesOf(await item.getType(type)))
    } catch {
      // This format is gone or unreadable.
    }
  }
  return formats
}

async function readOriginalImage(): Promise<ClipboardOriginalImage | null> {
  // Every format is read before any file is opened, and the clipboard is read again after, list and bytes: a copy
  // made meanwhile can't mix into the answer, and the window keeps its own PNG.
  const item = await readItem()
  if (!item || item === 'several') return null
  const formats = await readOriginalFormats(item)
  if (formats.size === 0) return null
  const again = await readItem()
  if (!again || again === 'several' || !sameTypes(item.types, again.types)) return null
  if (!sameValues(formats, await readOriginalFormats(again))) return null
  return originalImageOf(formats)
}

/** The largest picture the window may hand the clipboard: 64 MiB of PNG. */
const MAX_PNG_BYTES = 64 * 1024 * 1024
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

const electronClipboard: SystemClipboard = {
  writeText: async (text) => { await clipboard.writeText(text) },
  snapshot: async () => (await snapshotOrNothing()) as ClipboardSnapshot | undefined,
  restore: async (snapshot) => {
    const data = snapshot as unknown as Kept
    if (Object.keys(data).length) await clipboard.write([new ClipboardItem(data)])
    else clipboard.clear()
  },
  stillOurText: hasOnlyText,
  readOriginalImage,
  writePng: async (png) => {
    if (!(png instanceof Uint8Array) || png.byteLength === 0 || png.byteLength > MAX_PNG_BYTES ||
      !PNG_SIGNATURE.every((byte, index) => png[index] === byte)) return false
    const bytes = new Uint8Array(png)
    const image = nativeImage.createFromBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    if (image.isEmpty()) return false
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) })])
    return true
  },
  clear: async () => { clipboard.clear() },
}

let active: SystemClipboard = electronClipboard

/** The system clipboard; a test's fake while one is set. */
export function systemClipboard(): SystemClipboard {
  return active
}

/** Replaces the system clipboard with `fake` until called again with nothing. Tests only. */
export function setSystemClipboardForTests(fake?: SystemClipboard): void {
  active = fake ?? electronClipboard
}
