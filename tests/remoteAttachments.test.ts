import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RemoteAttachments, readCopyPiece, type AttachedFilePage } from '../src/main/ipc/remoteAttachments'

/**
 * Files of another computer's thread attachment folder, copied whole to this computer. What a copy may be reused
 * for, by what the thread's computer says of the file now:
 *
 * | file there                                              | open                      |
 * |---------------------------------------------------------|---------------------------|
 * | same size and write time as the copy                    | the copy, one page asked  |
 * | rewritten: same size, same first page, new write time   | read again                |
 * | from a computer that does not say the write time        | read again, every time    |
 * | rewritten while it is being copied                      | refused, no copy kept     |
 * | not there, too large (the thread's computer refuses)    | its refusal, no copy kept |
 */

const THREAD = 'nod_0123456789abcdefghjkmnpqrs:thread-1'
const PATH = 'C:\\Users\\me\\AppData\\Local\\Temp\\mousse-attachments\\thread-1\\0123abcd-clip.mp4'
const PAGE = 4

const folders: string[] = []
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

function folder(): string {
  const at = mkdtempSync(join(tmpdir(), 'remote-attachments-'))
  folders.push(at)
  return at
}

/** A file on the thread's computer, read a page at a time as `thread.attachedFile` answers. */
function remoteFile(bytes: Buffer, written: number | 'not said' = 1) {
  const file = { bytes, mtimeMs: written === 'not said' ? undefined : written }
  const read = vi.fn(async (_threadId: string, _path: string, offset: number): Promise<AttachedFilePage> => ({
    name: 'clip.mp4',
    mime: 'application/octet-stream',
    size: file.bytes.length,
    offset,
    dataB64: file.bytes.subarray(offset, offset + PAGE).toString('base64'),
    ...(file.mtimeMs !== undefined ? { mtimeMs: file.mtimeMs } : {})
  }))
  return { file, read }
}

describe('a file of another computer’s thread, copied here', () => {
  it('is copied whole, page by page, and opened from the copy', async () => {
    const { read } = remoteFile(Buffer.from('a short video, ten pages long....'))
    const copies = new RemoteAttachments({ folder: folder(), read })
    const copy = await copies.fetch('profile', THREAD, PATH)
    expect(readFileSync(copy.path, 'utf8')).toBe('a short video, ten pages long....')
    expect(copy).toMatchObject({ name: 'clip.mp4', size: 33, mtimeMs: 1 })
    const piece = await readCopyPiece(copy, 'video/mp4', 2, 5)
    expect(Buffer.from(piece.data, 'base64').toString()).toBe('short')
    expect(piece).toMatchObject({ mimeType: 'video/mp4', size: 33, mtimeMs: 1 })
  })

  it('reuses the copy while the file there is the same version, asking only its first page', async () => {
    const { read } = remoteFile(Buffer.from('twelve bytes'))
    const copies = new RemoteAttachments({ folder: folder(), read })
    const first = await copies.fetch('profile', THREAD, PATH)
    read.mockClear()
    const again = await copies.fetch('profile', THREAD, PATH)
    expect(again.path).toBe(first.path)
    expect(read).toHaveBeenCalledExactlyOnceWith(THREAD, PATH, 0)
  })

  it('reads a rewritten file again, even with the same size and first page', async () => {
    const { file, read } = remoteFile(Buffer.from('same start, old end'))
    const copies = new RemoteAttachments({ folder: folder(), read })
    await copies.fetch('profile', THREAD, PATH)
    file.bytes = Buffer.from('same start, new end')
    file.mtimeMs = 2
    const copy = await copies.fetch('profile', THREAD, PATH)
    expect(readFileSync(copy.path, 'utf8')).toBe('same start, new end')
    expect(copy.mtimeMs).toBe(2)
  })

  it('reads the file again on every open when the thread’s computer does not say when it was written', async () => {
    const { file, read } = remoteFile(Buffer.from('same start, old end'), 'not said')
    const copies = new RemoteAttachments({ folder: folder(), read })
    await copies.fetch('profile', THREAD, PATH)
    file.bytes = Buffer.from('same start, new end')
    const copy = await copies.fetch('profile', THREAD, PATH)
    expect(readFileSync(copy.path, 'utf8')).toBe('same start, new end')
  })

  it('keeps nothing when the file is rewritten while it is copied', async () => {
    const at = folder()
    const { file, read } = remoteFile(Buffer.from('sixteen bytes!!!'))
    read.mockImplementationOnce(async (threadId, path, offset) => {
      const page = { name: 'clip.mp4', mime: 'video/mp4', size: 16, offset, dataB64: file.bytes.subarray(0, PAGE).toString('base64'), mtimeMs: 1 }
      file.mtimeMs = 2
      return page
    })
    const copies = new RemoteAttachments({ folder: at, read, pagesAtOnce: 1 })
    await expect(copies.fetch('profile', THREAD, PATH)).rejects.toMatchObject({ code: 'file_changed' })
    expect(await copies.cached('profile', THREAD, PATH)).toBeUndefined()
    for (const place of readdirSync(at)) expect(readdirSync(join(at, place))).toEqual([])
  })

  it('passes on the thread’s computer’s refusal and keeps nothing', async () => {
    const at = folder()
    const read = vi.fn().mockRejectedValue(Object.assign(new Error('clip.mp4 is too large to open here.'), { code: 'file_too_large' }))
    const copies = new RemoteAttachments({ folder: at, read })
    await expect(copies.fetch('profile', THREAD, PATH)).rejects.toMatchObject({ code: 'file_too_large' })
    expect(readdirSync(at)).toEqual([])
  })

  it('answers a thumbnail from a copy already here without asking, and from none before', async () => {
    const { read } = remoteFile(Buffer.from('twelve bytes'))
    const copies = new RemoteAttachments({ folder: folder(), read })
    expect(await copies.cached('profile', THREAD, PATH)).toBeUndefined()
    const copy = await copies.fetch('profile', THREAD, PATH)
    read.mockClear()
    expect((await copies.cached('profile', THREAD, PATH))?.path).toBe(copy.path)
    // Another profile has no copy of its own yet.
    expect(await copies.cached('other', THREAD, PATH)).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
  })

  it('lets the least recently used copies go past the limit', async () => {
    const { read } = remoteFile(Buffer.from('twelve bytes'))
    const copies = new RemoteAttachments({ folder: folder(), read, maxBytes: 30 })
    const paths = ['a', 'b', 'c'].map((name) => PATH.replace('clip', name))
    for (const path of paths) {
      await copies.fetch('profile', THREAD, path)
      // Each later than the one before, as the file system counts time.
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(await copies.cached('profile', THREAD, paths[0]!)).toBeUndefined()
    expect(await copies.cached('profile', THREAD, paths[1]!)).toBeDefined()
    expect(await copies.cached('profile', THREAD, paths[2]!)).toBeDefined()
  })
})
