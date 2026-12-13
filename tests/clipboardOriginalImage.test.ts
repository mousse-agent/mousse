import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { pathsOf, readClipboardOriginalImage } from '../src/main/clipboardOriginalImage'

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9])
let directory = ''
afterEach(() => { if (directory) rmSync(directory, { recursive: true, force: true }) })

/** A clipboard holding `formats`; any other format reads empty. */
const clipboard = (formats: Record<string, Buffer>) => ({ readBuffer: (format: string) => formats[format] ?? Buffer.alloc(0) })

describe('the original of a pasted picture', () => {
  it('is the one image file the clipboard names, read byte for byte', async () => {
    directory = mkdtempSync(join(tmpdir(), 'mousse-clip-'))
    const path = join(directory, 'IMG_2041.jpg')
    writeFileSync(path, jpeg)
    const found = await readClipboardOriginalImage(clipboard({ 'FileNameW': Buffer.from(`${path}\0`, 'utf16le') }))
    expect(found).toMatchObject({ name: 'IMG_2041.jpg', type: 'image/jpeg' })
    expect([...found!.data]).toEqual([...jpeg])
  })

  it('is the JPEG bytes beside the bitmap when no file is named', async () => {
    const found = await readClipboardOriginalImage(clipboard({ JFIF: Buffer.from(jpeg) }))
    expect(found).toMatchObject({ name: '', type: 'image/jpeg' })
    expect([...found!.data]).toEqual([...jpeg])
  })

  it('is none for a bitmap alone, a file that is not a picture, a missing file, or several files', async () => {
    directory = mkdtempSync(join(tmpdir(), 'mousse-clip-'))
    const text = join(directory, 'notes.txt')
    writeFileSync(text, 'hello')
    const uri = (...paths: string[]) => Buffer.from(paths.map((path) => pathToFileURL(path).href).join('\r\n'))
    expect(await readClipboardOriginalImage(clipboard({}))).toBeNull()
    expect(await readClipboardOriginalImage(clipboard({ 'text/uri-list': uri(text) }))).toBeNull()
    expect(await readClipboardOriginalImage(clipboard({ 'text/uri-list': uri(join(directory, 'gone.jpg')) }))).toBeNull()
    const photo = join(directory, 'a.jpg')
    writeFileSync(photo, jpeg)
    expect(await readClipboardOriginalImage(clipboard({ 'text/uri-list': uri(photo, photo) }))).toBeNull()
    expect(await readClipboardOriginalImage(clipboard({ 'image/jpeg': Buffer.from('not a jpeg') }))).toBeNull()
  })

  it('reads file URLs one per line and a UTF-16 path', () => {
    const photo = join(tmpdir(), 'a b.jpg')
    expect(pathsOf('text/uri-list', Buffer.from(`# comment\r\n${pathToFileURL(photo).href}\r\nhttps://x.test/c.jpg\n`))).toEqual([photo])
    expect(pathsOf('FileNameW', Buffer.from('C:\\p\\photo.jpg\0\0', 'utf16le'))).toEqual(['C:\\p\\photo.jpg'])
  })
})
