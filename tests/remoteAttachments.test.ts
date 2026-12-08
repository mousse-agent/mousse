import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RemoteAttachments, readCopyPiece, type AttachedFilePage } from '../src/main/ipc/remoteAttachments'
import { REMOTE_BOT_FILE_BYTES } from '../src/shared/bots/personal/remoteFiles'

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
 * | said to be larger than 25 MiB (not believed)            | refused, one page asked   |
 * | a first page shorter than a page (not believed)         | refused, one page asked   |
 *
 * And what the size limit and a newer copy may remove: never a copy a player still reads, never the copy of a file
 * being copied again, and always what a copy cut short by a closed app left. A use or a new copy that starts while a
 * prune runs waits for it, so the prune never removes what was just taken up.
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
    const copies = new RemoteAttachments({ pageBytes: PAGE, folder: folder(), read })
    const copy = await copies.fetch('profile', THREAD, PATH)
    expect(readFileSync(copy.path, 'utf8')).toBe('a short video, ten pages long....')
    expect(copy).toMatchObject({ name: 'clip.mp4', size: 33, mtimeMs: 1 })
    const piece = await readCopyPiece(copy, 'video/mp4', 2, 5)
    expect(Buffer.from(piece.data, 'base64').toString()).toBe('short')
    expect(piece).toMatchObject({ mimeType: 'video/mp4', size: 33, mtimeMs: 1 })
  })

  it('reuses the copy while the file there is the same version, asking only its first page', async () => {
    const { read } = remoteFile(Buffer.from('twelve bytes'))
    const copies = new RemoteAttachments({ pageBytes: PAGE, folder: folder(), read })
    const first = await copies.fetch('profile', THREAD, PATH)
    read.mockClear()
    const again = await copies.fetch('profile', THREAD, PATH)
    expect(again.path).toBe(first.path)
    expect(read).toHaveBeenCalledExactlyOnceWith(THREAD, PATH, 0)
  })

  it('reads a rewritten file again, even with the same size and first page', async () => {
    const { file, read } = remoteFile(Buffer.from('same start, old end'))
    const copies = new RemoteAttachments({ pageBytes: PAGE, folder: folder(), read })
    await copies.fetch('profile', THREAD, PATH)
    file.bytes = Buffer.from('same start, new end')
    file.mtimeMs = 2
    const copy = await copies.fetch('profile', THREAD, PATH)
    expect(readFileSync(copy.path, 'utf8')).toBe('same start, new end')
    expect(copy.mtimeMs).toBe(2)
  })

  it('reads the file again on every open when the thread’s computer does not say when it was written', async () => {
    const { file, read } = remoteFile(Buffer.from('same start, old end'), 'not said')
    const copies = new RemoteAttachments({ pageBytes: PAGE, folder: folder(), read })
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
    const copies = new RemoteAttachments({ pageBytes: PAGE, folder: at, read, pagesAtOnce: 1 })
    await expect(copies.fetch('profile', THREAD, PATH)).rejects.toMatchObject({ code: 'file_changed' })
    expect(await copies.cached('profile', THREAD, PATH)).toBeUndefined()
    for (const place of readdirSync(at)) expect(readdirSync(join(at, place))).toEqual([])
  })

  it('asks again for a page refused as busy, and copies the whole file', async () => {
    const { read: real } = remoteFile(Buffer.from('sixteen bytes!!!'))
    // The first ask for each page is refused as busy, the next one answered.
    const refused = new Set<number>()
    const read = vi.fn(async (threadId: string, path: string, offset: number) => {
      if (refused.has(offset)) return real(threadId, path, offset)
      refused.add(offset)
      throw Object.assign(new Error('The computer is busy.'), { code: 'rate_limited', details: { node: 'n' } })
    })
    const copies = new RemoteAttachments({ pageBytes: PAGE, folder: folder(), read, busyWaitsMs: [0, 0] })
    const copy = await copies.fetch('profile', THREAD, PATH)
    expect(readFileSync(copy.path, 'utf8')).toBe('sixteen bytes!!!')
    expect(refused.size).toBeGreaterThan(1)
  })

  it('fails as busy once every wait for a busy page is used up', async () => {
    const read = vi.fn().mockRejectedValue(Object.assign(new Error('The computer is busy.'), { code: 'rate_limited' }))
    const copies = new RemoteAttachments({ pageBytes: PAGE, folder: folder(), read, busyWaitsMs: [0, 0] })
    await expect(copies.fetch('profile', THREAD, PATH)).rejects.toMatchObject({ code: 'rate_limited' })
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('passes on the thread’s computer’s refusal and keeps nothing', async () => {
    const at = folder()
    const read = vi.fn().mockRejectedValue(Object.assign(new Error('clip.mp4 is too large to open here.'), { code: 'file_too_large' }))
    const copies = new RemoteAttachments({ pageBytes: PAGE, folder: at, read })
    await expect(copies.fetch('profile', THREAD, PATH)).rejects.toMatchObject({ code: 'file_too_large' })
    expect(readdirSync(at)).toEqual([])
  })

  it('answers a thumbnail from a copy already here without asking, and from none before', async () => {
    const { read } = remoteFile(Buffer.from('twelve bytes'))
    const copies = new RemoteAttachments({ pageBytes: PAGE, folder: folder(), read })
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
    const copies = new RemoteAttachments({ pageBytes: PAGE, folder: folder(), read, maxBytes: 30 })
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

  it('refuses a file said to be larger than the limit, without asking for more or writing anything', async () => {
    const at = folder()
    const read = vi.fn(async (): Promise<AttachedFilePage> => ({ name: 'clip.mp4', mime: 'video/mp4', size: REMOTE_BOT_FILE_BYTES + 1, offset: 0, dataB64: 'AA==' }))
    const copies = new RemoteAttachments({ pageBytes: PAGE, folder: at, read })
    await expect(copies.fetch('profile', THREAD, PATH)).rejects.toMatchObject({ code: 'file_too_large' })
    expect(read).toHaveBeenCalledOnce()
    expect(readdirSync(at)).toEqual([])
  })

  it('keeps a copy a player still reads when a newer one replaces it, and removes it once the player lets go', async () => {
    const { file, read } = remoteFile(Buffer.from('first version'))
    const copies = new RemoteAttachments({ pageBytes: PAGE, folder: folder(), read })
    const { copy: playing, release: letGo } = (await copies.use('profile', THREAD, PATH))!
    file.bytes = Buffer.from('second versio')
    file.mtimeMs = 2
    const newer = await copies.fetch('profile', THREAD, PATH)
    expect(readFileSync(playing.path, 'utf8')).toBe('first version')
    letGo()
    // The next copy's prune takes it.
    await copies.fetch('profile', THREAD, PATH.replace('clip', 'other'))
    expect(existsSync(playing.path)).toBe(false)
    expect(readFileSync(newer.path, 'utf8')).toBe('second versio')
  })

  it('keeps a copy a player still reads past the size limit', async () => {
    const { read } = remoteFile(Buffer.from('twelve bytes'))
    const copies = new RemoteAttachments({ pageBytes: PAGE, folder: folder(), read, maxBytes: 12 })
    await copies.use('profile', THREAD, PATH)
    await new Promise((resolve) => setTimeout(resolve, 20))
    await copies.fetch('profile', THREAD, PATH.replace('clip', 'other'))
    expect(await copies.cached('profile', THREAD, PATH)).toBeDefined()
  })

  it('does not let the size limit take the copy of a file being copied again', async () => {
    const { file, read } = remoteFile(Buffer.from('twelve bytes'))
    const copies = new RemoteAttachments({ pageBytes: PAGE, folder: folder(), read, maxBytes: 12 })
    await copies.fetch('profile', THREAD, PATH)
    await new Promise((resolve) => setTimeout(resolve, 20))
    // The file there changed: its copy is read again, and the read waits on its second page.
    file.mtimeMs = 2
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const plain = read.getMockImplementation()!
    read.mockImplementation(async (threadId, path, offset) => {
      if (path === PATH && offset > 0) await held
      return plain(threadId, path, offset)
    })
    const again = copies.fetch('profile', THREAD, PATH)
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith(THREAD, PATH, PAGE))
    // Another file's copy goes past the limit meanwhile.
    await copies.fetch('profile', THREAD, PATH.replace('clip', 'other'))
    expect(await copies.cached('profile', THREAD, PATH)).toBeDefined()
    release()
    expect(readFileSync((await again).path, 'utf8')).toBe('twelve bytes')
  })

  it('removes what a copy cut short by a closed app left', async () => {
    const at = folder()
    const left = join(at, 'f'.repeat(32))
    mkdirSync(left)
    writeFileSync(join(left, 'data-0000'), 'half a fi')
    const { read } = remoteFile(Buffer.from('twelve bytes'))
    await new RemoteAttachments({ pageBytes: PAGE, folder: at, read }).fetch('profile', THREAD, PATH)
    expect(existsSync(left)).toBe(false)
  })

  it('refuses a first page shorter than a page, without asking for the rest', async () => {
    const at = folder()
    const read = vi.fn(async (): Promise<AttachedFilePage> => ({ name: 'clip.mp4', mime: 'video/mp4', size: REMOTE_BOT_FILE_BYTES, offset: 0, dataB64: 'AA==' }))
    const copies = new RemoteAttachments({ folder: at, read })
    await expect(copies.fetch('profile', THREAD, PATH)).rejects.toMatchObject({ code: 'bad_reply' })
    expect(read).toHaveBeenCalledOnce()
    expect(readdirSync(at)).toEqual([])
  })

  it('never hands over a copy a prune that was already running removes', async () => {
    const { read } = remoteFile(Buffer.from('twelve bytes'))
    const copies = new RemoteAttachments({ pageBytes: PAGE, folder: folder(), read, maxBytes: 30 })
    await copies.fetch('profile', THREAD, PATH)
    await new Promise((resolve) => setTimeout(resolve, 20))
    await copies.fetch('profile', THREAD, PATH.replace('clip', 'other'))
    // Over the limit from here: the oldest copy goes at the next prune.
    copies['options'].maxBytes = 12
    const pruning = copies.prune()
    const using = copies.use('profile', THREAD, PATH, true)
    await pruning
    const held = await using
    if (held) expect(readFileSync(held.copy.path, 'utf8')).toBe('twelve bytes')
    else expect(await copies.cached('profile', THREAD, PATH)).toBeUndefined()
  })

  it('lets a copy started while a prune runs finish whole', async () => {
    const { file, read } = remoteFile(Buffer.from('twelve bytes'))
    const copies = new RemoteAttachments({ pageBytes: PAGE, folder: folder(), read, maxBytes: 12 })
    await copies.fetch('profile', THREAD, PATH)
    await new Promise((resolve) => setTimeout(resolve, 20))
    await copies.fetch('profile', THREAD, PATH.replace('clip', 'other'))
    file.bytes = Buffer.from('twelve newer')
    file.mtimeMs = 2
    const pruning = copies.prune()
    const again = copies.use('profile', THREAD, PATH)
    await pruning
    const held = (await again)!
    expect(readFileSync(held.copy.path, 'utf8')).toBe('twelve newer')
    held.release()
  })
})
