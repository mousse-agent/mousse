/**
 * The clipboard module's own reads on Electron 44 (src/main/clipboard/systemClipboard.ts), against a fake of
 * Electron 44's clipboard (tests/fixtures/fakeElectronClipboard.ts). What a dictation paste keeps, and a pasted
 * picture's original, come from one clipboard: a list of types that changes between the first read and the last is
 * refused. The rule for what can be kept is checked against the type lists the CI spikes recorded on each system.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { board, contents, osType as os, resetBoard } from './fixtures/fakeElectronClipboard'

const createFromBuffer = vi.hoisted(() => vi.fn((bytes: Buffer) => ({ isEmpty: () => bytes.includes(0xee) })))
vi.mock('electron', async () => {
  const fake = await import('./fixtures/fakeElectronClipboard')
  return { clipboard: fake.fakeClipboard, ClipboardItem: fake.FakeClipboardItem, nativeImage: { createFromBuffer } }
})

import { restorableTypes, systemClipboard } from '../src/main/clipboard/systemClipboard'

const platform = process.platform
const platformIs = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value })
const BOOKMARK = 'electron application/bookmark'
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9])
const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8, 9])
const blob = (bytes: Uint8Array, type: string) => new Blob([new Uint8Array(bytes)], { type })
let directory = ''

beforeEach(() => resetBoard())
afterEach(() => {
  platformIs(platform)
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = ''
})

const macBookmarkCompanions = ['Apple URL pasteboard type', 'CorePasteboardFlavorType 0x75726C20', 'CorePasteboardFlavorType 0x75726C6E',
  'NSStringPboardType', 'WebURLsWithTitlesPboardType', 'dyn.ah62d4rv4gu8yc6durvwwaznwmuuha2pxsvw0e55bsmwca7d3sbwu',
  'dyn.ah62d4rv4gu8zs3pcnzme2641rf4guzdmsv0gn64uqm10c6xenv61a3k', 'public.url', 'public.url-name'].map(os)
const gtkText = ['STRING', 'TEXT', 'UTF8_STRING', 'text/plain;charset=utf-8'].map(os)
const dotNet = ['DataObject', 'Ole Private Data'].map(os)
const markers = ['ExcludeClipboardContentFromMonitorProcessing', 'CanIncludeInClipboardHistory', 'CanUploadToCloudClipboard']
const refused = undefined

// The type lists Electron 44.12.2's read() gave on CI runners (spike 4), and what a snapshot keeps of each.
const spikeLists: Array<[string, string[], string[] | undefined]> = [
  ['Windows writeText', ['text/plain'], ['text/plain']],
  ['macOS writeText', ['text/plain', os('NSStringPboardType')], ['text/plain']],
  ['Linux writeText', ['text/plain', ...gtkText], ['text/plain']],
  ['Windows text from a .NET app', ['text/plain', ...dotNet], ['text/plain']],
  ['macOS HTML only', ['text/html', os('Apple HTML pasteboard type')], ['text/html']],
  ['Linux HTML and text', ['text/plain', 'text/html', ...gtkText], ['text/plain', 'text/html']],
  ['macOS RTF', ['text/plain', 'text/html', 'text/rtf', os('CorePasteboardFlavorType 0x75743136'), os('NSStringPboardType'),
    os('NeXT Rich Text Format v1.0 pasteboard type'), os('public.utf16-external-plain-text')], ['text/plain', 'text/html', 'text/rtf']],
  ['Windows RTF', ['text/rtf'], ['text/rtf']],
  ['macOS PNG', ['image/png', os('Apple PNG pasteboard type'), os('NeXT TIFF v4.0 pasteboard type')], ['image/png']],
  ['Windows bookmark', [os('UniformResourceLocatorW'), BOOKMARK], [BOOKMARK]],
  ['macOS bookmark', ['text/plain', ...macBookmarkCompanions, BOOKMARK], ['text/plain', BOOKMARK]],
  ['Linux bookmark (no bookmark type there)', [os('text/x-moz-url')], refused],
  ['Windows copied file', ['text/uri-list', os('FileName'), ...dotNet, os('Shell IDList Array'), os('FileContents'),
    os('FileGroupDescriptorW'), os('ZoneIdentifier')], refused],
  ['macOS copied file', ['text/plain', 'text/uri-list', os('Apple URL pasteboard type'), os('NSFilenamesPboardType'), os('com.apple.icns')], refused],
  ['Linux copied file', ['text/plain', 'text/uri-list', os('COMPOUND_TEXT'), os('TARGETS'), os('x-special/gnome-copied-files')], refused],
  ['Linux file copied by xclip', [os('TARGETS'), os('x-special/gnome-copied-files')], refused],
  ['Windows photo from a viewer', ['image/png', 'text/uri-list', os('FileName'), ...dotNet, os('JFIF'), os('System.Drawing.Bitmap')], refused],
  ['macOS photo from a viewer', ['text/uri-list', os('NSFilenamesPboardType'), os('NeXT TIFF v4.0 pasteboard type'), os('public.jpeg')], refused],
  ['Linux GTK picture', ['image/png', os('SAVE_TARGETS'), os('TARGETS'), os('TIMESTAMP'), os('image/jpeg'), os('image/tiff'), os('image/bmp')], ['image/png']],
  ['Windows JPEG only', [...dotNet, os('JFIF')], refused],
  ['macOS JPEG only', ['image/png', os('CorePasteboardFlavorType 0x4A504547'), os('NeXT TIFF v4.0 pasteboard type'), os('public.jpeg')], ['image/png']],
  ['Linux JPEG only', [os('TARGETS'), os('image/jpeg')], refused],
  ['Windows privacy markers', ['text/plain', ...dotNet, ...markers.map(os)], refused],
  ...markers.map((marker): [string, string[], undefined] => [`Windows text with only ${marker}`, ['text/plain', os(marker)], refused]),
  ['a privacy marker whose case differs', ['text/plain', os('excludeclipboardcontentfrommonitorprocessing')], refused],
  ['an app\'s own standard type', ['text/plain', 'application/x-other-app'], refused],
  ['plain image/jpeg (never listed, and not restorable)', ['image/jpeg'], refused],
  ['an empty clipboard', [], []],
]

describe('what a dictation snapshot can keep', () => {
  it.each(spikeLists)('%s', (_case, types, kept) => {
    expect(restorableTypes(types)).toEqual(kept)
  })
})

describe('the dictation snapshot', () => {
  it('keeps text, HTML, RTF, a picture and a bookmark, ignores the OS companions, and puts them back in one write', async () => {
    const kept = {
      'text/plain': 'https://example.test/',
      'text/html': '<a href="https://example.test/">Link</a>',
      'text/rtf': '{\\rtf1 Link}',
      'image/png': blob(pngBytes, 'image/png'),
      [BOOKMARK]: { title: 'Link', url: 'https://example.test/' },
    }
    resetBoard({ ...kept, ...Object.fromEntries(macBookmarkCompanions.map((type) => [type, 'companion'])) })
    const snapshot = await systemClipboard().snapshot()
    expect(snapshot).toBeDefined()
    await systemClipboard().writeText('dictated')
    await systemClipboard().restore(snapshot!)
    expect(board.writes).toBe(2)
    expect(await contents()).toEqual(await contents(kept))
  })

  it('clears the clipboard to put back an empty one', async () => {
    const snapshot = await systemClipboard().snapshot()
    await systemClipboard().writeText('dictated')
    await systemClipboard().restore(snapshot!)
    expect(board.data).toEqual({})
    expect(board.clears).toBe(1)
  })

  it('keeps a clipboard listed again in another order', async () => {
    resetBoard({ 'text/plain': 'a', 'text/html': '<b>a</b>' })
    board.beforeRead = (count) => { if (count === 2) board.data = { 'text/html': '<b>a</b>', 'text/plain': 'a' } }
    expect(await systemClipboard().snapshot()).toBeDefined()
  })

  it.each([
    ['gains a type', { 'text/plain': 'a', 'text/html': '<b>a</b>', 'text/rtf': '{\\rtf1 a}' }],
    ['loses a type', { 'text/plain': 'a' }],
    ['gains only an OS companion', { 'text/plain': 'a', 'text/html': '<b>a</b>', [os('DataObject')]: 'x' }],
    ['now holds something else', { 'image/png': blob(pngBytes, 'image/png') }],
    ['holds another copy of the same types', { 'text/plain': 'b', 'text/html': '<b>b</b>' }],
  ])('is refused when the clipboard %s while it is read', async (_what, after) => {
    resetBoard({ 'text/plain': 'a', 'text/html': '<b>a</b>' })
    board.beforeRead = (count) => { if (count === 2) board.data = after }
    expect(await systemClipboard().snapshot()).toBeUndefined()
  })

  it('is refused when another picture of the same types is copied while it is read', async () => {
    resetBoard({ 'image/png': blob(pngBytes, 'image/png') })
    board.beforeRead = (count) => { if (count === 2) board.data = { 'image/png': blob(new Uint8Array([...pngBytes, 1]), 'image/png') } }
    expect(await systemClipboard().snapshot()).toBeUndefined()
  })

  it.each(markers)('is refused, without reading the text, when the clipboard has the private %s marker', async (marker) => {
    resetBoard({ 'text/plain': 'a password', [os(marker)]: blob(new Uint8Array(4), '') })
    expect(await systemClipboard().snapshot()).toBeUndefined()
    expect(board.readTypes).toEqual([])
  })

  it('is refused for a standard type Mousse cannot put back', async () => {
    resetBoard({ 'text/plain': 'a', 'text/uri-list': 'file:///a.txt' })
    expect(await systemClipboard().snapshot()).toBeUndefined()
  })

  it('is refused, not thrown, when a listed type cannot be read', async () => {
    resetBoard({ 'text/plain': 'a', 'text/html': '<b>a</b>' })
    board.failing.add('text/html')
    await expect(systemClipboard().snapshot()).resolves.toBeUndefined()
  })

  it.each([
    ['a picture of no bytes', { 'image/png': blob(new Uint8Array(), 'image/png') }],
    ['a bookmark with no address', { [BOOKMARK]: { title: 'Link', url: '' } }],
    ['a bookmark whose text is another address', { 'text/plain': 'https://other.test/', [BOOKMARK]: { title: 'Link', url: 'https://example.test/' } }],
  ])('is refused for %s', async (_what, data) => {
    resetBoard(data)
    expect(await systemClipboard().snapshot()).toBeUndefined()
  })
})

describe('still our text', () => {
  it.each(['win32', 'darwin', 'linux'] as const)('is true for the text Mousse wrote on %s, with its OS companions', async (system) => {
    platformIs(system)
    await systemClipboard().writeText('dictated\nline two')
    expect(await systemClipboard().stillOurText('dictated\nline two')).toBe(true)
  })

  it('folds CRLF on Windows', async () => {
    platformIs('win32')
    resetBoard({ 'text/plain': 'dictated\r\nline two' })
    expect(await systemClipboard().stillOurText('dictated\nline two')).toBe(true)
  })

  it.each([
    ['other text', { 'text/plain': 'their copy' }],
    ['the same text with HTML', { 'text/plain': 'dictated', 'text/html': '<p>dictated</p>' }],
    ['the same text marked private', { 'text/plain': 'dictated', [os('CanUploadToCloudClipboard')]: 'x' }],
    ['the same text beside a file list', { 'text/plain': 'dictated', 'text/uri-list': 'file:///a.txt' }],
    ['nothing', {}],
  ])('is false for %s', async (_what, data) => {
    resetBoard(data)
    expect(await systemClipboard().stillOurText('dictated')).toBe(false)
  })

  it.each([
    ['the same text with HTML', { 'text/plain': 'dictated', 'text/html': '<p>dictated</p>' }],
    ['the same text marked private', { 'text/plain': 'dictated', [os('ExcludeClipboardContentFromMonitorProcessing')]: 'x' }],
  ])('is false when %s is copied between the list and the text', async (_what, data) => {
    resetBoard({ 'text/plain': 'dictated' })
    board.beforeReadText = () => { board.data = data }
    expect(await systemClipboard().stillOurText('dictated')).toBe(false)
  })
})

describe('a pasted picture\'s original', () => {
  it.each([
    ['Windows', 'JFIF'],
    ['macOS', 'public.jpeg'],
    ['Linux', 'image/jpeg'],
  ])('is the JPEG bytes on %s, byte for byte, from the raw %s format', async (_system, format) => {
    resetBoard({ 'image/png': blob(pngBytes, 'image/png'), [os(format)]: blob(jpeg, '') })
    const found = await systemClipboard().readOriginalImage()
    expect(found).toMatchObject({ name: '', type: 'image/jpeg' })
    expect([...found!.data]).toEqual([...jpeg])
  })

  it('is not the plain image/jpeg type, which Chromium makes from the bitmap', async () => {
    resetBoard({ 'image/png': blob(pngBytes, 'image/png'), 'image/jpeg': blob(jpeg, 'image/jpeg') })
    expect(await systemClipboard().readOriginalImage()).toBeNull()
    expect(board.readTypes).toEqual([])
  })

  it.each([
    ['the standard file list', 'text/uri-list', (url: string) => `${url}\r\n`],
    ['the GNOME file list', os('x-special/gnome-copied-files'), (url: string) => `copy\n${url}`],
  ])('is the one copied file named by %s, byte for byte', async (_what, type, body) => {
    directory = mkdtempSync(join(tmpdir(), 'mousse-clip-'))
    const path = join(directory, 'IMG 2041.jpg')
    writeFileSync(path, jpeg)
    resetBoard({ [type]: blob(new TextEncoder().encode(body(pathToFileURL(path).href)), '') })
    const found = await systemClipboard().readOriginalImage()
    expect(found).toMatchObject({ name: 'IMG 2041.jpg', type: 'image/jpeg' })
    expect([...found!.data]).toEqual([...jpeg])
  })

  it('is none when several files are copied, even with JPEG bytes beside them', async () => {
    directory = mkdtempSync(join(tmpdir(), 'mousse-clip-'))
    const paths = ['a.jpg', 'b.jpg'].map((name) => join(directory, name))
    for (const path of paths) writeFileSync(path, jpeg)
    resetBoard({ 'text/uri-list': paths.map((path) => pathToFileURL(path).href).join('\r\n'), [os('JFIF')]: blob(jpeg, '') })
    expect(await systemClipboard().readOriginalImage()).toBeNull()
  })

  it('still finds the JPEG bytes when the file list cannot be read', async () => {
    resetBoard({ 'text/uri-list': 'file:///a.jpg', [os('JFIF')]: blob(jpeg, '') })
    board.failing.add('text/uri-list')
    expect(await systemClipboard().readOriginalImage()).toMatchObject({ type: 'image/jpeg' })
  })

  it('is none when the clipboard changed while it was read, so the window keeps its PNG', async () => {
    resetBoard({ 'image/png': blob(pngBytes, 'image/png'), [os('JFIF')]: blob(jpeg, '') })
    board.beforeRead = (count) => { if (count === 2) board.data = { 'text/plain': 'a later copy' } }
    expect(await systemClipboard().readOriginalImage()).toBeNull()
  })

  it('is none when another photo of the same types was copied while it was read', async () => {
    resetBoard({ 'image/png': blob(pngBytes, 'image/png'), [os('JFIF')]: blob(jpeg, '') })
    board.beforeRead = (count) => { if (count === 2) board.data = { 'image/png': blob(pngBytes, 'image/png'), [os('JFIF')]: blob(new Uint8Array([...jpeg, 0]), '') } }
    expect(await systemClipboard().readOriginalImage()).toBeNull()
  })
})

describe('a clipboard listing more than one item', () => {
  it('is not kept, not taken for our text, and gives no original', async () => {
    resetBoard({ 'text/plain': 'dictated', [os('JFIF')]: blob(jpeg, '') })
    board.secondItem = { 'text/html': '<b>another item</b>' }
    expect(await systemClipboard().snapshot()).toBeUndefined()
    expect(await systemClipboard().stillOurText('dictated')).toBe(false)
    expect(await systemClipboard().readOriginalImage()).toBeNull()
  })
})

describe('copying a picture', () => {
  it('writes the PNG bytes as one image/png item', async () => {
    const view = new Uint8Array([1, 2, ...pngBytes, 3]).subarray(2, 2 + pngBytes.length)
    expect(await systemClipboard().writePng(view)).toBe(true)
    expect(await contents()).toEqual({ 'image/png': { blob: 'image/png', bytes: [...pngBytes] } })
  })

  it('leaves the clipboard alone for bytes the system cannot read as a picture', async () => {
    resetBoard({ 'text/plain': 'kept' })
    expect(await systemClipboard().writePng(new Uint8Array([...pngBytes, 0xee]))).toBe(false)
    expect(board.data).toEqual({ 'text/plain': 'kept' })
  })
})
