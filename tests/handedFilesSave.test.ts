/**
 * Save as… of a file a reply of another computer's thread hands over (`saveHandedFileCopy`): the copy is of the version
 * the person saw, or nothing is saved and they are told it changed. Inputs: the same version, another size, another
 * write time, and no version shown (a file whose preview never loaded).
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const picked = vi.hoisted(() => ({ path: '', asked: 0 }))
vi.mock('electron', () => ({
  dialog: { showSaveDialog: async () => { picked.asked += 1; return { canceled: !picked.path, filePath: picked.path } } }
}))

const { HANDED_FILE_SAVE_PIECE_BYTES, saveHandedFileCopy, saveHandedFileInPages } = await import('../src/main/ipc/handedFiles')

const folder = mkdtempSync(join(tmpdir(), 'handed-file-save-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))
beforeEach(() => {
  picked.path = join(folder, `copy-${Math.random()}.txt`)
  picked.asked = 0
})

const now = { data: new TextEncoder().encode('version two'), mimeType: 'text/plain', size: 11, mtimeMs: 2000 }
const save = (shown?: unknown) => saveHandedFileCopy(async () => now, 'notes.txt', null, folder, shown)

describe('saving a copy of a handed file', () => {
  it('saves the version the person saw', async () => {
    expect(await save({ size: 11, mtimeMs: 2000 })).toBe(picked.path)
    expect(readFileSync(picked.path, 'utf8')).toBe('version two')
  })

  it.each([
    ['another size', { size: 9, mtimeMs: 2000 }],
    ['another write time', { size: 11, mtimeMs: 1000 }]
  ])('refuses, before asking where, when the file has %s than what was shown', async (_label, shown) => {
    await expect(save(shown)).rejects.toThrow('notes.txt changed since you opened it')
    expect(picked.asked).toBe(0)
  })

  it('saves what is there when no version was shown', async () => {
    expect(await save()).toBe(picked.path)
  })
})

/**
 * Save as… of a handed file read from its computer a piece at a time (`saveHandedFileInPages`), for a file of any size.
 * Inputs: a file of several pieces; one of exactly a piece; an empty one; one that is another version than was shown;
 * one rewritten between two pieces; the dialog closed; the same size and write time with other bytes than a preview
 * showed; a copy an earlier save left when the app closed.
 */
describe('saving a handed file a piece at a time', () => {
  const PIECE = HANDED_FILE_SAVE_PIECE_BYTES
  /** A file on the thread's computer, read as `thread.handedFile` answers each piece; `rewrite` changes it after the first. */
  const remote = (bytes: Buffer, rewrite = false) => {
    let mtimeMs = 2000
    const asked: number[] = []
    const request = vi.fn(async (offset: number, length: number) => {
      asked.push(offset)
      const piece = { mimeType: 'application/octet-stream', size: bytes.length, mtimeMs, offset, data: bytes.subarray(offset, offset + length).toString('base64') }
      if (rewrite) mtimeMs += 1
      return piece
    })
    return { request, asked }
  }
  const leftovers = () => readdirSync(folder).filter((name) => name.endsWith('.part'))

  it.each([
    ['several pieces', PIECE * 2 + 3],
    ['exactly one piece', PIECE],
    ['nothing', 0]
  ])('writes a file of %s whole, one piece asked at a time', async (_label, size) => {
    const bytes = Buffer.alloc(size)
    for (let i = 0; i < size; i += 4096) bytes[i] = i % 251
    const { request, asked } = remote(bytes)
    const progress: number[] = []
    expect(await saveHandedFileInPages(request, 'big.bin', null, folder, { size, mtimeMs: 2000 }, (saved, total) => { expect(total).toBe(size); progress.push(saved) })).toBe(picked.path)
    expect(readFileSync(picked.path).equals(bytes)).toBe(true)
    expect(asked).toEqual(Array.from({ length: Math.max(1, Math.ceil(size / PIECE)) }, (_, index) => index * PIECE))
    // The bytes written so far, after each piece, ending at the whole file.
    expect(progress).toEqual(Array.from({ length: Math.max(1, Math.ceil(size / PIECE)) }, (_, index) => Math.min(size, (index + 1) * PIECE)))
    expect(leftovers()).toEqual([])
  })

  it('refuses, before asking where, a file that is another version than was shown', async () => {
    const { request, asked } = remote(Buffer.from('version two'))
    await expect(saveHandedFileInPages(request, 'notes.txt', null, folder, { size: 11, mtimeMs: 1000 })).rejects.toThrow('notes.txt changed since you opened it')
    expect(picked.asked).toBe(0)
    expect(asked).toEqual([0])
  })

  it('leaves nothing when the file is rewritten while it is saved', async () => {
    const { request } = remote(Buffer.alloc(PIECE + 1), true)
    await expect(saveHandedFileInPages(request, 'big.bin', null, folder)).rejects.toThrow('big.bin changed while it was being saved')
    expect(existsSync(picked.path)).toBe(false)
    expect(leftovers()).toEqual([])
  })

  it('writes nothing and reads no further when the dialog is closed', async () => {
    const { request, asked } = remote(Buffer.alloc(PIECE + 1))
    picked.path = ''
    expect(await saveHandedFileInPages(request, 'big.bin', null, folder)).toBeNull()
    expect(asked).toEqual([0])
    expect(leftovers()).toEqual([])
  })

  it('saves only the bytes a preview showed: the same size and write time with other bytes is refused, and leaves nothing', async () => {
    const bytes = Buffer.alloc(PIECE + 9, 3)
    const { request } = remote(bytes)
    const hash = createHash('sha256').update(bytes).digest('hex')
    expect(await saveHandedFileInPages(request, 'big.bin', null, folder, { size: bytes.length, mtimeMs: 2000, hash })).toBe(picked.path)
    picked.path = join(folder, 'other-bytes.bin')
    await expect(saveHandedFileInPages(request, 'big.bin', null, folder, { size: bytes.length, mtimeMs: 2000, hash: '0'.repeat(64) }))
      .rejects.toThrow('big.bin changed since you opened it')
    expect(existsSync(picked.path)).toBe(false)
    expect(leftovers()).toEqual([])
  })

  it('removes a copy an earlier save of the same name left when the app closed, not one still being written', async () => {
    picked.path = join(folder, 'report.bin')
    const stale = join(folder, '.report.bin.mousse-save-00000000-0000-4000-8000-000000000000.part')
    const fresh = join(folder, '.report.bin.mousse-save-11111111-1111-4111-8111-111111111111.part')
    const otherName = join(folder, '.notes.bin.mousse-save-22222222-2222-4222-8222-222222222222.part')
    for (const at of [stale, fresh, otherName]) writeFileSync(at, 'left')
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000)
    utimesSync(stale, hourAgo, hourAgo)
    utimesSync(otherName, hourAgo, hourAgo)
    expect(await saveHandedFileInPages(remote(Buffer.from('new')).request, 'report.bin', null, folder)).toBe(picked.path)
    expect([existsSync(stale), existsSync(fresh), existsSync(otherName)]).toEqual([false, true, true])
    for (const at of [fresh, otherName]) rmSync(at)
  })
})
