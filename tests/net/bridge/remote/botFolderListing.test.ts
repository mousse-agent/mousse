/**
 * Listing a folder of a bot's files folder for another device (`bots.files.list`), on the system it runs on: Linux,
 * macOS and Windows each read the folder bound to the one checked (`openBoundFolder`), never to whatever its name leads to
 * by the time it is read. Kept free of the app (only the file system, in a temporary folder) so the macOS and Windows
 * checks in CI run it as it is.
 */
import { linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { listBotFolder, openBoundFolder } from '../../../../src/mms/bridge/remote/botFiles'

const windows = process.platform === 'win32'
/** A link to a folder: a junction on Windows, which needs no right to make links. */
const folderLink = (target: string, at: string) => symlinkSync(target, at, windows ? 'junction' : 'dir')
const refusal = async (run: Promise<unknown>): Promise<{ code?: string; reason?: string }> => {
  try {
    await run
  } catch (error) {
    const failure = error as { code?: string; details?: { reason?: string } }
    return { code: failure.code, reason: failure.details?.reason }
  }
  throw new Error('It was not refused.')
}

let dir: string
let folder: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'bot-folder-listing-')))
  folder = join(dir, 'files', 'bot-0123456789ab')
  mkdirSync(join(folder, 'reports', 'old'), { recursive: true })
  writeFileSync(join(folder, 'notes.md'), '# Notes')
  writeFileSync(join(folder, 'reports', 'week.md'), 'week')
  mkdirSync(join(dir, 'elsewhere'), { recursive: true })
  writeFileSync(join(dir, 'elsewhere', 'other.txt'), 'other')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe(`listing a bot's folder on ${process.platform}`, () => {
  it('names its plain files and folders, folders first, with their sizes', async () => {
    const listed = await listBotFolder(folder, '')
    expect(listed.entries).toEqual([{ name: 'reports', kind: 'directory' }, { name: 'notes.md', kind: 'file', size: 7 }])
    expect((await listBotFolder(folder, 'reports')).entries.map((entry) => entry.name)).toEqual(['old', 'week.md'])
  })

  it('never names a link, and refuses a place reached through one', async () => {
    folderLink(join(dir, 'elsewhere'), join(folder, 'away'))
    if (!windows) symlinkSync(join(dir, 'elsewhere', 'other.txt'), join(folder, 'other.txt'))
    expect((await listBotFolder(folder, '')).entries.map((entry) => entry.name)).toEqual(['reports', 'notes.md'])
    expect(await refusal(listBotFolder(folder, 'away'))).toMatchObject({ code: 'stream_unknown' })
  })

  it('leaves out a file with other names (a hard link, which may be a file outside)', async () => {
    linkSync(join(dir, 'elsewhere', 'other.txt'), join(folder, 'reports', 'same.txt'))
    expect((await listBotFolder(folder, 'reports')).entries.map((entry) => entry.name)).toEqual(['old', 'week.md'])
  })

  it('reads the folder it checked: one put at its place after it was opened is never what is named', async () => {
    const root = realpathSync(folder)
    const bound = await openBoundFolder(root, 'reports')
    try {
      if (windows) {
        // Held: neither it nor a folder above it moves while it is read.
        expect(() => renameSync(join(folder, 'reports'), join(folder, 'reports-moved'))).toThrow()
        expect(() => renameSync(folder, `${folder}-moved`)).toThrow()
        expect((await bound.read()).map((entry) => entry.name).sort()).toEqual(['old', 'week.md'])
        return
      }
      renameSync(join(folder, 'reports'), join(folder, 'reports-moved'))
      mkdirSync(join(folder, 'reports'))
      writeFileSync(join(folder, 'reports', 'replacement.txt'), 'new')
      // The folder at the place is no longer the one opened: nothing is read.
      expect(await refusal(bound.read())).toMatchObject({ code: 'stream_unknown' })
    } finally {
      await bound.close()
    }
    // Read again, the folder now at the place is the one named.
    expect((await listBotFolder(folder, 'reports')).entries.map((entry) => entry.name)).toEqual(['replacement.txt'])
  })

  it.skipIf(windows)('reads the same with the macOS way of reading, on any system that has it', async () => {
    linkSync(join(dir, 'elsewhere', 'other.txt'), join(folder, 'reports', 'same.txt'))
    folderLink(join(dir, 'elsewhere'), join(folder, 'away'))
    expect(await listBotFolder(folder, '', 'darwin')).toEqual(await listBotFolder(folder, ''))
    expect((await listBotFolder(folder, 'reports', 'darwin')).entries.map((entry) => entry.name)).toEqual(['old', 'week.md'])
    expect(await refusal(listBotFolder(folder, 'away', 'darwin'))).toMatchObject({ code: 'stream_unknown' })
    const bound = await openBoundFolder(realpathSync(folder), 'reports', 'darwin')
    try {
      renameSync(join(folder, 'reports'), join(folder, 'reports-moved'))
      mkdirSync(join(folder, 'reports'))
      expect(await refusal(bound.read())).toMatchObject({ code: 'stream_unknown' })
    } finally {
      await bound.close()
    }
  })

  it.skipIf(windows)('sees a folder moved away and back as changed (its ctime), as the macOS read relies on', async () => {
    const at = (path: string) => lstatSync(path, { bigint: true })
    const place = join(folder, 'reports')
    const before = at(place)
    const parentBefore = at(folder)
    await new Promise((resolve) => setTimeout(resolve, 20))
    renameSync(place, `${place}-away`)
    renameSync(`${place}-away`, place)
    const after = at(place)
    expect(after.ino).toBe(before.ino)
    expect(after.ctimeNs).not.toBe(before.ctimeNs)
    // A folder above it moved away and back too.
    renameSync(folder, `${folder}-away`)
    renameSync(`${folder}-away`, folder)
    expect(at(folder).ctimeNs).not.toBe(parentBefore.ctimeNs)
  })

  it('refuses, with why, on a system where the folder can’t be read bound', async () => {
    expect(await refusal(listBotFolder(folder, '', 'freebsd'))).toMatchObject({ code: 'conflict', reason: 'folder_unsafe' })
  })
})
