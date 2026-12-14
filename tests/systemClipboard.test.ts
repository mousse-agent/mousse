/**
 * The clipboard module's own reads on Electron 43 (src/main/clipboard/systemClipboard.ts): what it keeps for a
 * dictation paste, and a pasted picture's original, come from one clipboard. A clipboard that changes between the
 * first list of formats and the last is refused. Electron's clipboard is a fake whose format list a test can change
 * part way through.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  formats: [] as string[][],
  raw: {} as Record<string, Buffer>,
  text: '',
}))

vi.mock('electron', () => ({
  clipboard: {
    // Each call takes the next list; the last one repeats.
    availableFormats: () => (electron.formats.length > 1 ? electron.formats.shift()! : electron.formats[0]!),
    has: () => false,
    readText: () => electron.text,
    readHTML: () => '<b>kept</b>',
    readBuffer: (format: string) => electron.raw[format] ?? Buffer.alloc(0),
    write: vi.fn(),
    clear: vi.fn(),
  },
  nativeImage: {},
}))

import { systemClipboard } from '../src/main/clipboard/systemClipboard'

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9])

beforeEach(() => {
  electron.formats = []
  electron.raw = {}
  electron.text = 'kept text'
})

describe('the dictation snapshot', () => {
  it('keeps a clipboard whose formats stayed the same while it was read', async () => {
    electron.formats = [['text/plain', 'text/html']]
    expect(await systemClipboard().snapshot()).toEqual({ text: 'kept text', html: '<b>kept</b>' })
  })

  it.each([
    ['gains a format', ['text/plain', 'text/html', 'text/rtf']],
    ['loses a format', ['text/plain']],
    ['now holds something else', ['image/png']],
  ])('is refused when the clipboard %s while it is read', async (_what, after) => {
    electron.formats = [['text/plain', 'text/html'], after]
    expect(await systemClipboard().snapshot()).toBeUndefined()
  })
})

describe('a pasted picture\'s original', () => {
  it('is the JPEG bytes when the formats stayed the same while they were read', async () => {
    electron.formats = [['image/png', 'image/jpeg']]
    electron.raw = { 'image/jpeg': jpeg }
    const found = await systemClipboard().readOriginalImage()
    expect(found).toMatchObject({ name: '', type: 'image/jpeg' })
    expect([...found!.data]).toEqual([...jpeg])
  })

  it('is none when the clipboard changed while it was read, so the window keeps its PNG', async () => {
    electron.formats = [['image/png', 'image/jpeg'], ['text/plain']]
    electron.raw = { 'image/jpeg': jpeg }
    expect(await systemClipboard().readOriginalImage()).toBeNull()
  })
})
