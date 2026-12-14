import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { originalImageOf, pathsOf } from '../src/main/clipboardOriginalImage'

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9])
let directory = ''
afterEach(() => { if (directory) rmSync(directory, { recursive: true, force: true }) })

/** One read of a clipboard holding `formats`. */
const clipboard = (formats: Record<string, Buffer>) => new Map(Object.entries(formats))

describe('the original of a pasted picture', () => {
  it('is the one image file the clipboard names, read byte for byte', async () => {
    directory = mkdtempSync(join(tmpdir(), 'mousse-clip-'))
    const path = join(directory, 'IMG_2041.jpg')
    writeFileSync(path, jpeg)
    const found = await originalImageOf(clipboard({ 'text/uri-list': Buffer.from(`${pathToFileURL(path).href}\r\n`) }))
    expect(found).toMatchObject({ name: 'IMG_2041.jpg', type: 'image/jpeg' })
    expect([...found!.data]).toEqual([...jpeg])
  })

  it('is the JPEG bytes beside the bitmap when no file is named', async () => {
    const found = await originalImageOf(clipboard({ JFIF: Buffer.from(jpeg) }))
    expect(found).toMatchObject({ name: '', type: 'image/jpeg' })
    expect([...found!.data]).toEqual([...jpeg])
  })

  it('is none for a bitmap alone, a file that is not a picture, a missing file, or several files beside JPEG bytes', async () => {
    directory = mkdtempSync(join(tmpdir(), 'mousse-clip-'))
    const text = join(directory, 'notes.txt')
    writeFileSync(text, 'hello')
    const uri = (...paths: string[]) => Buffer.from(paths.map((path) => pathToFileURL(path).href).join('\r\n'))
    expect(await originalImageOf(clipboard({}))).toBeNull()
    expect(await originalImageOf(clipboard({ 'text/uri-list': uri(text) }))).toBeNull()
    expect(await originalImageOf(clipboard({ 'text/uri-list': uri(join(directory, 'gone.jpg')) }))).toBeNull()
    const photo = join(directory, 'a.jpg')
    writeFileSync(photo, jpeg)
    expect(await originalImageOf(clipboard({ 'text/uri-list': uri(photo, photo), JFIF: Buffer.from(jpeg) }))).toBeNull()
    expect(await originalImageOf(clipboard({ 'x-special/gnome-copied-files': Buffer.from(`copy\n${uri(photo, text)}`), 'text/uri-list': uri(photo) }))).toBeNull()
    expect(await originalImageOf(clipboard({ 'image/jpeg': Buffer.from('not a jpeg') }))).toBeNull()
  })

  it('reads local file URLs one per line', () => {
    const photo = join(tmpdir(), 'a b.jpg')
    expect(pathsOf(Buffer.from(`# comment\r\n${pathToFileURL(photo).href}\r\nhttps://x.test/c.jpg\n`))).toEqual([photo])
    expect(pathsOf(Buffer.from(`copy\n${pathToFileURL(photo).href}`))).toEqual([photo])
  })
})
