import { clipboard, nativeImage, type Data } from 'electron'
import {
  ORIGINAL_IMAGE_FORMATS,
  originalImageOf,
  type ClipboardOriginalImage,
} from '../clipboardOriginalImage'

/**
 * The only main-process code that touches Electron's clipboard. Every method is async, though Electron 43's clipboard
 * is sync, so moving to Electron 44's async clipboard changes only this file (docs/plans/electron-44.md).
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

const restorableFormats = new Set(['text/plain', 'text/html', 'text/rtf', 'image/png'])
const windowsPrivacyFormats = [
  'ExcludeClipboardContentFromMonitorProcessing',
  'CanIncludeInClipboardHistory',
  'CanUploadToCloudClipboard',
]

function hasPrivacyMarker(): boolean {
  // Electron's MIME list can omit the Win32 formats that control history and cloud sync.
  return process.platform === 'win32' && windowsPrivacyFormats.some((format) => clipboard.has(format))
}

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((format, index) => format === b[index])

function readSnapshot(): Data | undefined {
  if (hasPrivacyMarker()) return undefined
  const formats = clipboard.availableFormats()
  const bookmarkFormat = process.platform === 'darwin' ? 'public.url'
    : process.platform === 'win32' ? 'UniformResourceLocatorW' : undefined
  const hasBookmark = bookmarkFormat !== undefined && clipboard.has(bookmarkFormat)
  if (formats.some((format) => !restorableFormats.has(format) && !(hasBookmark && format === 'text/uri-list'))) {
    return undefined
  }

  const data: Data = {}
  if (formats.includes('text/plain')) data.text = clipboard.readText()
  if (hasBookmark) {
    const { title, url } = clipboard.readBookmark()
    if (!url || (data.text !== undefined && data.text !== url)) return undefined
    data.text = url
    data.bookmark = title
  }
  if (formats.includes('text/html')) data.html = clipboard.readHTML()
  if (formats.includes('text/rtf')) data.rtf = clipboard.readRTF()
  if (formats.includes('image/png')) {
    const image = clipboard.readImage()
    if (image.isEmpty()) return undefined
    data.image = image
  }
  if (hasPrivacyMarker()) return undefined
  // A different list now means the clipboard changed while it was read: the parts may not belong together.
  return sameList(formats, clipboard.availableFormats()) ? data : undefined
}

function hasOnlyText(text: string): boolean {
  const formats = clipboard.availableFormats()
  if (formats.length !== 1 || formats[0] !== 'text/plain' || hasPrivacyMarker()) return false
  const actual = clipboard.readText()
  // Windows clipboard consumers can use CRLF in place of LF.
  return process.platform === 'win32'
    ? actual.replace(/\r\n/g, '\n') === text.replace(/\r\n/g, '\n')
    : actual === text
}

function readRaw(format: string): Buffer {
  try {
    return clipboard.readBuffer(format)
  } catch {
    return Buffer.alloc(0)
  }
}

/** The largest picture the window may hand the clipboard: 64 MiB of PNG. */
const MAX_PNG_BYTES = 64 * 1024 * 1024
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

const electronClipboard: SystemClipboard = {
  writeText: async (text) => { clipboard.writeText(text) },
  snapshot: async () => readSnapshot() as ClipboardSnapshot | undefined,
  restore: async (snapshot) => {
    const data = snapshot as unknown as Data
    if (Object.keys(data).length) clipboard.write(data)
    else clipboard.clear()
  },
  stillOurText: async (text) => hasOnlyText(text),
  readOriginalImage: async () => {
    // Every format is read at once, before any file is opened, and the list is read again after: a copy made
    // meanwhile can't mix into the answer, and the window keeps its own PNG.
    const before = clipboard.availableFormats()
    const formats = new Map(ORIGINAL_IMAGE_FORMATS.map((format) => [format, readRaw(format)] as const))
    if (!sameList(before, clipboard.availableFormats())) return null
    return originalImageOf(formats)
  },
  writePng: async (png) => {
    if (!(png instanceof Uint8Array) || png.byteLength === 0 || png.byteLength > MAX_PNG_BYTES ||
      !PNG_SIGNATURE.every((byte, index) => png[index] === byte)) return false
    const image = nativeImage.createFromBuffer(Buffer.from(png.buffer, png.byteOffset, png.byteLength))
    if (image.isEmpty()) return false
    clipboard.writeImage(image)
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
