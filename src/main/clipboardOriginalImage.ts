import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAX_STAGED_FILE_BYTES } from '../shared/attachedFilesMarker'

/**
 * A picture copied as an image (from a photo viewer, an image editor, a browser) sits on the clipboard as a bitmap,
 * which the window's paste hands over as a PNG it encodes itself: a 3 MB photo arrives as a 12 MB PNG. Many apps put
 * the picture's own file, or its JPEG bytes, on the clipboard beside the bitmap. This finds that original, so a paste
 * sends the photo byte for byte. When the clipboard holds only the bitmap, there is no original and the PNG stays.
 */

/** The original of a pasted picture: its file's name (empty for bytes that had none) and its bytes as they are. */
export interface ClipboardOriginalImage {
  name: string
  type: string
  data: Uint8Array
}

/**
 * Formats that name a copied file: the standard file list (Windows, macOS, and Linux apps that offer it), and the
 * GNOME list Linux file managers add. Windows' `FileNameW` and macOS' `public.file-url` arrive folded into the
 * standard list.
 */
const FILE_FORMATS = ['text/uri-list', 'x-special/gnome-copied-files'] as const
/** Formats that carry a picture's JPEG bytes: Windows apps register `JFIF`; macOS and Linux use the type's name. */
const JPEG_FORMATS = ['JFIF', 'public.jpeg', 'image/jpeg'] as const

/** The image type of `bytes` from their first bytes; null for anything else. */
export function sniffImageType(bytes: Uint8Array): string | null {
  const at = (offset: number, signature: number[]) => signature.every((byte, index) => bytes[offset + index] === byte)
  if (at(0, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (at(0, [0x47, 0x49, 0x46, 0x38])) return 'image/gif'
  if (at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50])) return 'image/webp'
  if (at(0, [0x42, 0x4d])) return 'image/bmp'
  return null
}

/** The local paths a file format's bytes name: `file://` URLs one per line (other lines are skipped). */
export function pathsOf(raw: Buffer): string[] {
  const paths: string[] = []
  for (const line of raw.toString('utf8').split(/\r?\n/)) {
    const entry = line.replace(/\0/g, '').trim()
    if (!entry.startsWith('file://')) continue
    try {
      paths.push(fileURLToPath(entry))
    } catch {
      // Not a local file.
    }
  }
  return paths
}

/**
 * The copied picture's own file, when the clipboard names exactly one image file; 'several' when any format names more
 * than one file, so a picture among them is not taken for the copy.
 */
async function fromFile(formats: ReadonlyMap<string, Buffer>): Promise<ClipboardOriginalImage | null | 'several'> {
  const named = FILE_FORMATS.map((format) => pathsOf(formats.get(format) ?? Buffer.alloc(0)))
  if (named.some((paths) => paths.length > 1)) return 'several'
  for (const paths of named) {
    if (paths.length !== 1) continue
    const path = paths[0]!
    try {
      const info = await stat(path)
      if (!info.isFile() || info.size === 0 || info.size > MAX_STAGED_FILE_BYTES) continue
      const data = await readFile(path)
      const type = sniffImageType(data)
      if (type) return { name: basename(path), type, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) }
    } catch {
      // Gone or unreadable: look further.
    }
  }
  return null
}

/** The picture's JPEG bytes, when an app put them beside the bitmap. */
function fromJpeg(formats: ReadonlyMap<string, Buffer>): ClipboardOriginalImage | null {
  for (const format of JPEG_FORMATS) {
    const data = formats.get(format) ?? Buffer.alloc(0)
    if (data.length === 0 || data.length > MAX_STAGED_FILE_BYTES || sniffImageType(data) !== 'image/jpeg') continue
    return { name: '', type: 'image/jpeg', data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) }
  }
  return null
}

/**
 * Every format the original can come from, by its OS name; src/main/clipboard/systemClipboard.ts reads them all at
 * once (`text/uri-list` as the standard type, the others as raw OS formats).
 */
export const ORIGINAL_IMAGE_FORMATS: readonly string[] = [...FILE_FORMATS, ...JPEG_FORMATS]

/**
 * The original of the picture in `formats` (each format's raw bytes from one read of the clipboard, empty when it
 * lacks it): its file, else its JPEG bytes; null when only a bitmap is there or several files are named.
 */
export async function originalImageOf(formats: ReadonlyMap<string, Buffer>): Promise<ClipboardOriginalImage | null> {
  const file = await fromFile(formats)
  if (file === 'several') return null
  return file ?? fromJpeg(formats)
}
