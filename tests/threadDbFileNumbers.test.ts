import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, type PathLike } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ThreadDbEngine } from '../src/mms/data/threadDb/threadDbEngine'

// File numbers as Windows (NTFS) gives them: a reuse count in the top 16 bits, so past 2^53, where two files made one
// after the other have the same number once it is read as a double.
const numbers = vi.hoisted(() => ({ ofFile: new Map<bigint, bigint>() }))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  const windowsNumber = (ino: bigint): bigint => {
    if (!numbers.ofFile.has(ino)) numbers.ofFile.set(ino, (40n << 48n) + 1000n + BigInt(numbers.ofFile.size))
    return numbers.ofFile.get(ino)!
  }
  const stat = (path: PathLike, options?: { bigint?: boolean; throwIfNoEntry?: boolean }): unknown => {
    const info = fs.statSync(path, { ...options, bigint: true })
    if (!info) return info
    const ino = windowsNumber(info.ino)
    if (options?.bigint) return Object.assign(info, { ino })
    return Object.assign(fs.statSync(path), { ino: Number(ino) })
  }
  return { ...fs, statSync: stat }
})

const root = mkdtempSync(join(tmpdir(), 'mousse-file-numbers-'))
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('a database that replaced the folder is the one opened when their file numbers are neighbours past 2^53', () => {
  const dir = join(root, 'thread')
  const path = join(dir, 'thread.db')
  mkdirSync(dir)
  const engine = new ThreadDbEngine({ idleCloseMs: 60_000 })
  try {
    engine.create(dir)
    engine.info(dir)
    const first = statSync(path, { bigint: true }).ino
    // Moved while the connection stays open, as another process can.
    renameSync(dir, `${dir}-moved`)
    mkdirSync(dir)
    const replacement = new ThreadDbEngine({ idleCloseMs: 0 }).create(dir)
    const second = statSync(path, { bigint: true }).ino
    expect([second - first, Number(second) === Number(first)]).toEqual([1n, true])
    expect(engine.info(dir).dbId).toBe(replacement.dbId)
    expect(engine.checkpoint(dir, first)).toEqual({ skipped: true })
  } finally {
    engine.closeAll()
  }
})
