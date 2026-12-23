import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FileService } from '../src/mms/files/FileService'
import { lexicalGuard } from '../src/mms/files/pathGuard'
import { ownedTemp, type OwnedTemp } from './support/tmp'

/** Runs once the new text is in its own file, before it takes the name of the saved one. */
let beforeRename: ((handle: FileHandle) => Promise<void> | void) | undefined
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  const open: typeof fs.open = async (path, flags, mode) => {
    const handle = await fs.open(path, flags, mode)
    if (flags === 'wx' && beforeRename) {
      const sync = handle.sync.bind(handle)
      handle.sync = async () => { await beforeRename?.(handle); await sync() }
    }
    return handle
  }
  return { ...fs, open, default: { ...fs, open } }
})
const temps: OwnedTemp[] = []
const folder = () => { const temp = ownedTemp('mousse-file-save-'); temps.push(temp); return temp.path }
afterEach(async () => { beforeRename = undefined; for (const temp of temps.splice(0)) await temp.close() })

const posix = process.platform !== 'win32'
const plainUser = posix && process.getuid?.() !== 0

/** What is there before the save, what the editor sends, and what is there after it. `refused` is part of the error. */
interface Case {
  name: string
  when?: boolean
  before?: Buffer
  prepare?: (dir: string, file: string) => void
  during?: (file: string, handle: FileHandle) => Promise<void> | void
  revision?: string
  refused?: string
  after?: Buffer
  /** The same file, not written since. */
  untouched?: boolean
  check?: (dir: string, file: string) => void
}
const OLD = Buffer.from('one\r\ntwo\r\n'), TYPED = 'one\r\ntwo\r\nthree\r\n', NEW = Buffer.from(TYPED)

describe('a save of an opened file', () => {
  it.each<Case>([
    { name: 'keeps the old file when the disk fails part way', refused: 'ENOSPC', after: OLD,
      during: async (_file, handle) => { await handle.truncate(3); throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }) } },
    { name: 'keeps what another program wrote after the look', refused: 'changed on disk', after: Buffer.from('ONE\r\ntwo\r\n'),
      during: (file) => writeFileSync(file, 'ONE\r\ntwo\r\n') },
    { name: 'follows a link and leaves it a link', when: posix, prepare: (dir, file) => { renameSync(file, join(dir, 'real')); symlinkSync('real', file) },
      check: (dir, file) => { expect(lstatSync(file).isSymbolicLink()).toBe(true); expect(readFileSync(join(dir, 'real'))).toEqual(NEW) } },
    { name: 'keeps the mode, also what the umask takes away', when: posix, prepare: (_dir, file) => chmodSync(file, 0o776),
      check: (_dir, file) => expect(statSync(file).mode & 0o7777).toBe(0o776) },
    { name: 'gives a file with a second name its own copy', prepare: (dir, file) => linkSync(file, join(dir, 'twin')),
      check: (dir) => expect(readFileSync(join(dir, 'twin'))).toEqual(OLD) },
    { name: 'says so when the folder takes no new file', when: plainUser, refused: 'may not make files in this folder', after: OLD, prepare: (dir) => chmodSync(dir, 0o555) },
    { name: 'leaves a read-only file alone', when: plainUser, refused: 'EACCES', after: OLD, prepare: (_dir, file) => chmodSync(file, 0o444) },
    { name: 'writes nothing when the file already holds the text, whatever was read', before: NEW, revision: 'of an earlier read', untouched: true },
    { name: 'puts back the mark before the text', before: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), OLD]), after: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), NEW]) }
  ].filter((one) => one.when !== false))('$name', async ({ before = OLD, prepare, during, revision, refused, after = NEW, untouched, check }) => {
    // As long as a name may be.
    const dir = folder(), name = 'a'.repeat(251) + '.txt', file = join(dir, name), files = new FileService()
    writeFileSync(file, before)
    prepare?.(dir, file)
    const names = readdirSync(dir)
    const written = () => { const { ino, mtimeNs, ctimeNs } = statSync(file, { bigint: true }); return { ino, mtimeNs, ctimeNs } }
    const first = written()
    const opened = await files.readFileDetails(dir, name, lexicalGuard)
    expect(opened.content).toBe(before.toString('utf8').replace('\uFEFF', ''))
    if (during) beforeRename = (handle) => during(file, handle)
    const save = files.saveFile(dir, name, TYPED, revision ?? opened.revision)
    if (refused) await expect(save).rejects.toThrow(refused)
    else expect((await save).revision).toBe((await files.readFileDetails(dir, name, lexicalGuard)).revision)
    expect(readFileSync(file)).toEqual(after)
    if (untouched) expect(written()).toEqual(first)
    // No other file stays behind.
    expect(readdirSync(dir)).toEqual(names)
    check?.(dir, file)
    chmodSync(dir, 0o755)
  })

  it('says when a file is not UTF-8, which an edit would damage', async () => {
    const dir = folder()
    mkdirSync(join(dir, 'texts'))
    writeFileSync(join(dir, 'texts', 'windows-1252'), Buffer.from([0x63, 0x61, 0x66, 0xe9]))
    writeFileSync(join(dir, 'texts', 'utf-8'), 'café')
    const read = (name: string) => new FileService().readFileDetails(join(dir, 'texts'), name, lexicalGuard)
    expect(await read('windows-1252')).toMatchObject({ content: 'caf\uFFFD', notUtf8: true })
    expect(await read('utf-8')).toEqual({ content: 'café', revision: expect.any(String) })
  })
})
