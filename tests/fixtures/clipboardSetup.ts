/**
 * The real-clipboard fixtures' own setup and checks: putting back the runner's clipboard, writing what another app
 * would, and reading what the clipboard holds. The code under test goes through src/main/clipboard/systemClipboard.ts;
 * only this file touches Electron's clipboard directly (Electron 44: `read()` lists one item's types, `getType` reads
 * each, `write()` puts one item's types at once).
 */
import { clipboard, ClipboardItem, nativeImage, type ClipboardBookmark, type NativeImage } from 'electron'
import { osType, restorableTypes } from '../../src/main/clipboard/systemClipboard'

const BOOKMARK = 'electron application/bookmark'

async function currentItem(): Promise<ClipboardItem | undefined> {
  return (await clipboard.read())[0]
}

/** A listed type's value, or undefined when it is not listed or can't be read. */
async function valueOf(item: ClipboardItem | undefined, type: string): Promise<Blob | ClipboardBookmark | undefined> {
  if (!item?.types.includes(type)) return undefined
  try {
    return await item.getType(type)
  } catch {
    return undefined
  }
}

async function textOf(item: ClipboardItem | undefined, type: string): Promise<string> {
  const value = await valueOf(item, type)
  return value instanceof Blob ? value.text() : ''
}

async function pngOf(item: ClipboardItem | undefined): Promise<Buffer | undefined> {
  const value = await valueOf(item, 'image/png')
  return value instanceof Blob ? Buffer.from(await value.arrayBuffer()) : undefined
}

/** The runner's clipboard before the test (text, HTML, RTF, a picture), to put back after it. */
export async function keepClipboard(): Promise<() => Promise<void>> {
  const item = await currentItem()
  const data: Record<string, string | Blob> = {}
  for (const type of ['text/plain', 'text/html', 'text/rtf']) {
    const text = await textOf(item, type)
    if (text) data[type] = text
  }
  const png = await pngOf(item)
  if (png?.length) data['image/png'] = new Blob([new Uint8Array(png)], { type: 'image/png' })
  return async () => {
    clipboard.clear()
    if (Object.keys(data).length) await clipboard.write([new ClipboardItem(data)])
  }
}

export function clearClipboard(): void {
  clipboard.clear()
}

/** Puts types on the clipboard in one write, as another app would: standard types by name, OS formats as `raw`. */
export async function writeTypes(types: Record<string, string | Buffer>, raw: Record<string, Buffer> = {}): Promise<void> {
  const data: Record<string, string | Blob> = {}
  for (const [type, value] of Object.entries(types)) data[type] = typeof value === 'string' ? value : new Blob([new Uint8Array(value)], { type })
  for (const [format, bytes] of Object.entries(raw)) data[osType(format)] = new Blob([new Uint8Array(bytes)])
  clipboard.clear()
  await clipboard.write([new ClipboardItem(data)])
}

/** Puts a bitmap alone on the clipboard. */
export async function writeBitmap(image: NativeImage): Promise<void> {
  await writeTypes({ 'image/png': image.toPNG() })
}

/** Puts several formats on the clipboard at once, as another app would; `raw` adds OS formats to the same write. */
export async function writeFormats(data: { text?: string; html?: string; rtf?: string; image?: NativeImage; bookmark?: string; raw?: Record<string, Buffer> }): Promise<void> {
  const item: Record<string, string | Blob | ClipboardBookmark> = {}
  if (data.text !== undefined) item['text/plain'] = data.text
  if (data.html !== undefined) item['text/html'] = data.html
  if (data.rtf !== undefined) item['text/rtf'] = data.rtf
  if (data.image) item['image/png'] = new Blob([new Uint8Array(data.image.toPNG())], { type: 'image/png' })
  if (data.bookmark !== undefined) item[BOOKMARK] = { title: data.bookmark, url: data.text ?? '' }
  for (const [format, bytes] of Object.entries(data.raw ?? {})) item[osType(format)] = new Blob([new Uint8Array(bytes)])
  clipboard.clear()
  await clipboard.write([new ClipboardItem(item)])
}

/** The picture on the clipboard (empty when there is none). */
export async function readImage(): Promise<NativeImage> {
  const png = await pngOf(await currentItem())
  return png?.length ? nativeImage.createFromBuffer(png) : nativeImage.createEmpty()
}

/** Every type the clipboard lists now, OS formats included, sorted. */
export async function listedTypes(): Promise<string[]> {
  return [...((await currentItem())?.types ?? [])].sort()
}

/** What the clipboard holds, for comparing before and after: every listed type, the ones a snapshot keeps, and their values. */
export async function readFormats(): Promise<{ types: string[]; restorable: string[] | null; text: string; html: string; rtf: string; png: string; bookmark: ClipboardBookmark | null }> {
  const item = await currentItem()
  const types = [...(item?.types ?? [])].sort()
  const png = await pngOf(item)
  const image = png?.length ? nativeImage.createFromBuffer(png) : undefined
  const bookmark = await valueOf(item, BOOKMARK)
  return {
    types,
    restorable: restorableTypes(types) ?? null,
    text: await textOf(item, 'text/plain'),
    // macOS adds a charset tag in front of HTML on every read, so one read and write back adds one more.
    // Today's restore does the same; compare without it.
    html: (await textOf(item, 'text/html')).replace(/^(<meta charset='utf-8'>)+/, ''),
    rtf: await textOf(item, 'text/rtf'),
    png: image && !image.isEmpty() ? image.toPNG().toString('base64') : '',
    bookmark: bookmark && !(bookmark instanceof Blob) && bookmark.url ? { title: bookmark.title, url: bookmark.url } : null,
  }
}
