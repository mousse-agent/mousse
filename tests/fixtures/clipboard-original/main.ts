import { app, BrowserWindow, nativeImage } from 'electron'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { systemClipboard } from '../../../src/main/clipboard/systemClipboard'
import { clearClipboard, keepClipboard, writeBitmap, writeRaw } from '../clipboardSetup'

const directory = process.env.MOUSSE_CLIPBOARD_ORIGINAL_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 40000).unref()

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

async function main() {
  await app.whenReady()
  app.dock?.hide()
  // A real JPEG photo-like picture: noise over a gradient, 640 × 480.
  const width = 640
  const height = 480
  const bgra = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const at = (y * width + x) * 4
    const noise = (x * 7919 + y * 104729) % 23
    bgra[at] = (x + noise) & 0xff
    bgra[at + 1] = (y + noise) & 0xff
    bgra[at + 2] = ((x + y) / 2 + noise) & 0xff
    bgra[at + 3] = 255
  }
  const jpeg = new Uint8Array(nativeImage.createFromBitmap(bgra, { width, height }).toJPEG(90))
  const path = join(directory, 'IMG 2041.jpg')
  writeFileSync(path, jpeg)

  const evidence: Record<string, unknown> = { jpeg: sha256(jpeg) }
  const restore = keepClipboard()
  const window = new BrowserWindow({ show: false, webPreferences: { offscreen: true, contextIsolation: true, sandbox: true } })
  try {
    const read = async () => {
      const found = await systemClipboard().readOriginalImage()
      return found ? { name: found.name, type: found.type, sha256: sha256(found.data) } : null
    }
    // A file the clipboard names, as a file manager copies it.
    clearClipboard()
    writeRaw(process.platform === 'win32' ? 'FileNameW' : process.platform === 'darwin' ? 'public.file-url' : 'text/uri-list',
      process.platform === 'win32' ? Buffer.from(`${path}\0`, 'utf16le') : Buffer.from(`${pathToFileURL(path).href}\r\n`))
    evidence.file = await read()
    // The picture's JPEG bytes, as an image app copies them.
    clearClipboard()
    writeRaw(process.platform === 'win32' ? 'JFIF' : process.platform === 'darwin' ? 'public.jpeg' : 'image/jpeg', Buffer.from(jpeg))
    evidence.jpegBytes = await read()
    // Only a bitmap: no original.
    clearClipboard()
    writeBitmap(nativeImage.createFromBuffer(Buffer.from(jpeg)))
    evidence.bitmap = await read()

    // The window writes the bitmap as WebP at quality 1: every pixel kept, in less space than PNG.
    await window.loadURL('data:text/html,<meta charset="utf-8">')
    const png = nativeImage.createFromBuffer(Buffer.from(jpeg)).toPNG()
    evidence.webp = await window.webContents.executeJavaScript(`(async () => {
      const png = new Blob([new Uint8Array(${JSON.stringify([...png])})], { type: 'image/png' })
      const bitmap = await createImageBitmap(png)
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      canvas.getContext('2d').drawImage(bitmap, 0, 0)
      const webp = await canvas.convertToBlob({ type: 'image/webp', quality: 1 })
      const pixels = async (blob) => {
        const image = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
        const c = new OffscreenCanvas(image.width, image.height).getContext('2d')
        c.drawImage(image, 0, 0)
        return c.getImageData(0, 0, image.width, image.height).data
      }
      const a = await pixels(png)
      const b = await pixels(webp)
      let same = a.length === b.length
      for (let i = 0; same && i < a.length; i++) if (a[i] !== b[i]) same = false
      return { type: webp.type, pngBytes: png.size, webpBytes: webp.size, samePixels: same }
    })()`)
  } finally {
    restore()
    window.destroy()
  }
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence))
}
main().then(() => app.exit(0), (error) => { console.error(error); app.exit(1) })
