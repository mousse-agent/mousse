/**
 * The check behind `files_attach` (docs/plans/handed-files.md): what becomes a handed file, and what is refused with
 * which reason. Inputs: a full path, a path in the thread's folder, a relative path with no folder, a path whose spaces
 * are part of the name, a blank path, a missing file, a folder, a pipe (also one that took a file's place after it was
 * looked at), an empty file, the same file twice in one call, a file the reply already holds, more files than a reply
 * holds, a name and caption, and the file kinds a chip tells apart by bytes (a picture, a renamed picture, a PDF, an SVG).
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { checkHandedFiles } from '../src/mms/handedFiles/attach'
import { type HandedFile } from '../src/shared/handedFiles'

/** Paths `stat` reports as regular files whatever they are: something else took their place after the look. */
const swapped = vi.hoisted(() => new Set<string>())
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  const stat = ((path: string, ...rest: unknown[]) => swapped.has(String(path))
    ? Promise.resolve({ isDirectory: () => false, isFile: () => true })
    : (real.stat as (...args: unknown[]) => Promise<unknown>)(path, ...rest)) as typeof real.stat
  return { ...real, stat, default: { ...real, stat } }
})

const folder = mkdtempSync(join(tmpdir(), 'mousse-handed-files-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

const at = (name: string, bytes: string | Buffer = 'hello') => {
  const path = join(folder, name)
  writeFileSync(path, bytes)
  return path
}
const report = at('report.md', '# Report\n')
mkdirSync(join(folder, 'out'))
let ids = 0
const check = (files: unknown[], held: HandedFile[] = [], withFolder = true) =>
  checkHandedFiles({ files }, { ...(withFolder ? { folder } : {}), held, newId: () => `hf_${++ids}` })

describe('files_attach checks each file', () => {
  it.skipIf(process.platform === 'win32')('refuses a pipe, and one that took a file\'s place after the look, without waiting for a writer', async () => {
    const pipe = join(folder, 'pipe')
    const late = join(folder, 'late-pipe')
    execFileSync('mkfifo', [pipe, late])
    swapped.add(late)
    const { answer } = await check([{ path: pipe }, { path: late }])
    expect(answer.refused).toEqual([{ path: pipe, reason: 'That is not a regular file.' }, { path: late, reason: 'That is not a regular file.' }])
  }, 5_000)
})
