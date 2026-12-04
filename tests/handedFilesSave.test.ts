/**
 * Save as… of a file a reply of another computer's thread hands over (`saveHandedFileCopy`): the copy is of the version
 * the person saw, or nothing is saved and they are told it changed. Inputs: the same version, another size, another
 * write time, and no version shown (a file whose preview never loaded).
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const picked = vi.hoisted(() => ({ path: '', asked: 0 }))
vi.mock('electron', () => ({
  dialog: { showSaveDialog: async () => { picked.asked += 1; return { canceled: false, filePath: picked.path } } }
}))

const { saveHandedFileCopy } = await import('../src/main/ipc/handedFiles')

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
