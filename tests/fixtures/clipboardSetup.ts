/**
 * The real-clipboard fixtures' own setup and checks: putting back the runner's clipboard, writing raw formats, and
 * reading what the clipboard holds. The code under test goes through src/main/clipboard/systemClipboard.ts; only this
 * file touches Electron's clipboard directly, so moving Electron's clipboard API changes this file alone.
 */
import { clipboard, type NativeImage } from 'electron'

/** The runner's clipboard before the test (text, HTML, RTF, a picture), to put back after it. */
export function keepClipboard(): () => void {
  const data: Electron.Data = {}
  const text = clipboard.readText()
  const html = clipboard.readHTML()
  const rtf = clipboard.readRTF()
  const image = clipboard.readImage()
  if (text) data.text = text
  if (html) data.html = html
  if (rtf) data.rtf = rtf
  if (!image.isEmpty()) data.image = image
  return () => {
    clipboard.clear()
    if (Object.keys(data).length) clipboard.write(data)
  }
}

export function clearClipboard(): void {
  clipboard.clear()
}

/** Puts one OS format's raw bytes on the clipboard, as another app would. */
export function writeRaw(format: string, bytes: Buffer): void {
  clipboard.writeBuffer(format, bytes)
}

/** Puts a bitmap alone on the clipboard. */
export function writeBitmap(image: NativeImage): void {
  clipboard.writeImage(image)
}

/** Puts several formats on the clipboard at once, as another app would. */
export function writeFormats(data: { text?: string; html?: string; rtf?: string; image?: NativeImage; bookmark?: string }): void {
  clipboard.clear()
  clipboard.write(data)
}

/** The picture on the clipboard. */
export function readImage(): NativeImage {
  return clipboard.readImage()
}

/** What the clipboard holds, for comparing before and after. */
export function readFormats(): { formats: string[]; text: string; html: string; rtf: string; png: string; bookmark: { title: string; url: string } | null } {
  const image = clipboard.readImage()
  const bookmark = process.platform === 'linux' ? null : clipboard.readBookmark()
  return {
    formats: clipboard.availableFormats(),
    text: clipboard.readText(),
    // macOS adds a charset tag in front of HTML on every read, so one read and write back adds one more.
    // Today's restore does the same; compare without it.
    html: clipboard.readHTML().replace(/^(<meta charset='utf-8'>)+/, ''),
    rtf: clipboard.readRTF(),
    png: image.isEmpty() ? '' : image.toPNG().toString('base64'),
    bookmark: bookmark && bookmark.url ? bookmark : null,
  }
}
