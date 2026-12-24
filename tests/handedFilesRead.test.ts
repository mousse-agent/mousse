/**
 * Reading a handed file by its record (`handedFiles/read.ts`), for what the routed tests can't stage: a file written to
 * while a piece of it is read, and a record from before `realPath` was kept, read here and from another computer. None
 * of them has a copy in the thread's folder.
 */
import { appendFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { checkHandedFiles } from '../src/mms/handedFiles/attach'
import { readHandedFilePiece } from '../src/mms/handedFiles/read'
import { lexicalGuard } from '../src/mms/files/pathGuard'

/** The file that grows right after its piece is read (the second read of an open handle: the first reads its head). */
const grows = vi.hoisted(() => ({ path: '' }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  const open = (async (...args: Parameters<typeof real.open>) => {
    const handle = await real.open(...args)
    if (String(args[0]) !== grows.path) return handle
    let reads = 0
    return new Proxy(handle, {
      get(target, key) {
        const value = Reflect.get(target, key, target)
        if (key !== 'read') return typeof value === 'function' ? value.bind(target) : value
        return async (...read: unknown[]) => {
          const answer = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, read)
          if (++reads === 2) appendFileSync(grows.path, ' and more written meanwhile')
          return answer
        }
      }
    })
  }) as typeof real.open
  return { ...real, open, default: { ...real, open } }
})

const folder = mkdtempSync(join(tmpdir(), 'handed-file-read-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

const hand = async (name: string, text: string) => {
  const path = join(folder, name)
  writeFileSync(path, text)
  return (await checkHandedFiles({ files: [{ path }] }, { held: [] })).files[0]!
}

describe('a piece of a handed file', () => {
  it('is refused when the file is written to while it is read, so no piece carries one version’s bytes under another’s size', async () => {
    const file = await hand('growing.txt', 'first words')
    grows.path = realpathSync(file.path)
    try {
      await expect(readHandedFilePiece(file, folder, 0, 1024)).rejects.toMatchObject({ code: 'file_changed' })
    } finally {
      grows.path = ''
    }
    // Read again once it is still: it has no copy, so what it is now.
    const piece = await readHandedFilePiece(file, folder, 0, 1024)
    expect(Buffer.from(piece.data, 'base64').toString()).toBe('first words and more written meanwhile')
    expect(piece).toMatchObject({ size: 'first words and more written meanwhile'.length })
  })

  it('of a record from before its real path was kept, reads on its own computer and is refused to another', async () => {
    const { realPath: _kept, ...legacy } = await hand('legacy.txt', 'old record')
    expect(Buffer.from((await readHandedFilePiece(legacy, folder, 0, 1024)).data, 'base64').toString()).toBe('old record')
    await expect(readHandedFilePiece(legacy, folder, 0, 1024, lexicalGuard)).rejects.toMatchObject({ code: 'file_refused' })
  })
})
