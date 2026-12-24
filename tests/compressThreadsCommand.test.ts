import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runEngine } from '../src/cli/commands/engine'
import { parseArgs } from '../src/cli/parseArgs'
import { ThreadDbEngine } from '../src/mms/data/threadDb/threadDbEngine'
import { createInstallationPaths } from '../src/mms/profiles/paths'
import { ProfileManager } from '../src/mms/profiles/ProfileManager'
import { acquireMmsOwnerLease } from '../src/mms/ownership/MmsOwnerLease'

let home: string
let folders: string[]
const payload = JSON.stringify({ id: 'a', role: 'user', content: 'the same words again '.repeat(5000) })

const formats = (): number[] => folders.map((folder) => {
  const db = new DatabaseSync(join(folder, 'thread.db'))
  try { return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version } finally { db.close() }
})
async function run(command: string, ...flags: string[]): Promise<{ threads: number; converted: number; bytesBefore: number; bytesAfter: number; failed: Array<{ folder: string }> }> {
  let out = ''
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { out += String(chunk); return true })
  try { await runEngine(parseArgs(['--json', '--home', home, ...flags, 'engine', command])) } finally { write.mockRestore() }
  return JSON.parse(out)
}

/** What a person sees: the text of a command run on `home`, with more flags. */
async function text(command: string, ...flags: string[]): Promise<string> {
  let out = ''
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { out += String(chunk); return true })
  try { await runEngine(parseArgs(['--home', home, ...flags, 'engine', command])) } finally { write.mockRestore() }
  return out
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-compress-cli-')))
  folders = [join(home, 'thread-data', 'standalone', 't1'), join(home, 'thread-data', 'repositories', 'p', 't2'), join(home, 'trash', 'threads', 't3')]
  const engine = new ThreadDbEngine({ idleCloseMs: 0 })
  for (const folder of folders) {
    mkdirSync(folder, { recursive: true })
    const { seq } = engine.create(folder)
    engine.save(folder, { baseSeq: seq, epochBump: false, inserts: [{ tmp: 0, coll: 'm', ord: 1024, payload }], updates: [], deletes: [], state: [] })
  }
  engine.closeAll()
})
afterEach(() => {
  process.exitCode = undefined
  rmSync(home, { recursive: true, force: true })
})

describe('engine compress-threads', () => {
  it('compresses every thread of the profile, in the trash too, and restore-threads undoes it', async () => {
    const packed = await run('compress-threads')
    expect(packed).toMatchObject({ threads: 3, converted: 3, failed: [] })
    expect(packed.bytesAfter).toBeLessThan(packed.bytesBefore)
    expect(formats()).toEqual([4, 4, 4])
    expect(await run('restore-threads')).toMatchObject({ threads: 3, converted: 3, failed: [] })
    expect(formats()).toEqual([2, 2, 2])
    const engine = new ThreadDbEngine({ idleCloseMs: 0 })
    for (const folder of folders) expect(engine.messageById(folder, 'a')).toBe(payload)
    engine.closeAll()
  })

  it('names a thread it cannot read, converts the others and exits 1', async () => {
    writeFileSync(join(folders[0]!, 'thread.db'), 'not a database, but long enough to be read as one'.repeat(100))
    const result = await run('compress-threads')
    expect(result).toMatchObject({ threads: 3, converted: 2 })
    expect(result.failed.map((entry) => entry.folder)).toEqual([folders[0]])
    expect(process.exitCode).toBe(1)
  })

  it('names a compressed thread it cannot restore, so nobody goes back to an older version yet', async () => {
    await run('compress-threads')
    const db = new DatabaseSync(join(folders[1]!, 'thread.db'))
    db.exec("UPDATE items SET payload = CAST(substr(payload, 1, length(payload) - 4) || x'00000000' AS BLOB)")
    db.close()
    const result = await run('restore-threads')
    expect(result.failed.map((entry) => entry.folder)).toEqual([folders[1]])
    expect(process.exitCode).toBe(1)
    expect(formats()).toEqual([2, 4, 2])
  })

  it('names a linked folder it does not follow, and leaves what it points to', async () => {
    const outside = join(home, 'elsewhere')
    renameSync(folders[1]!, outside)
    symlinkSync(outside, folders[1]!, 'junction')
    const result = await run('compress-threads')
    expect(result).toMatchObject({ threads: 2, converted: 2 })
    expect(result.failed.map((entry) => entry.folder)).toEqual([folders[1]])
    expect(process.exitCode).toBe(1)
    expect(formats()).toEqual([4, 2, 4])
  })

  it('names a database file that is a link, and leaves what it points to', async (context) => {
    const outside = join(home, 'elsewhere')
    mkdirSync(outside)
    renameSync(join(folders[0]!, 'thread.db'), join(outside, 'thread.db'))
    // Windows lets only some accounts make a link to a file.
    try { symlinkSync(join(outside, 'thread.db'), join(folders[0]!, 'thread.db'), 'file') } catch { return context.skip() }
    const result = await run('compress-threads')
    expect(result).toMatchObject({ threads: 2, converted: 2 })
    expect(result.failed.map((entry) => entry.folder)).toEqual([join(folders[0]!, 'thread.db')])
    folders[0] = outside
    expect(formats()).toEqual([2, 4, 4])
  })

  it('finds a database whose name has other letter case, where the drive ignores case', async () => {
    renameSync(join(folders[0]!, 'thread.db'), join(folders[0]!, 'THREAD.DB'))
    const opens = existsSync(join(folders[0]!, 'thread.db'))
    expect((await run('compress-threads')).threads).toBe(opens ? 3 : 2)
  })

  it('says after compressing, and after a failed restore, what it means for going back to an older version', async () => {
    expect(await text('compress-threads')).toContain('Older versions of Mousse cannot open compressed threads')
    const whole = await text('restore-threads')
    expect(whole).toContain('3 of 3 threads converted')
    expect(whole).toContain('restore every profile you compressed')
    writeFileSync(join(folders[0]!, 'thread.db'), 'not a database, but long enough to be read as one'.repeat(100))
    expect(await text('restore-threads')).toContain('Do not go back to an older version yet')
  })

  it('names the command that restores the profile it compressed, and that command does', async () => {
    const profiles = ProfileManager.open(createInstallationPaths(home))
    profiles.initializeFresh()
    profiles.create({ displayName: 'Second', slug: 'second' })
    const folder = join(profiles.getPaths('second').root, 'thread-data', 'standalone', 't1')
    mkdirSync(folder, { recursive: true })
    copyFileSync(join(folders[0]!, 'thread.db'), join(folder, 'thread.db'))
    folders = [folder]
    const said = await text('compress-threads', '--profile', 'second')
    expect(formats()).toEqual([4])
    expect(said).toContain('run: mousse-cli --profile second engine restore-threads (with the same --home as now)')
    // No shell gets to read the path.
    expect(said).not.toContain(home)
    await run('restore-threads', '--profile', 'second')
    expect(formats()).toEqual([2])
  })

  it('refuses a home without threads instead of reporting nothing to do, and makes no folder there', async () => {
    const typo = join(home, 'typo')
    await expect(runEngine(parseArgs(['--json', '--home', typo, 'engine', 'restore-threads']))).rejects.toThrow('holds no Mousse threads')
    expect(existsSync(typo)).toBe(false)
  })

  it('refuses while a service holds the home, and converts nothing', async () => {
    const lease = await acquireMmsOwnerLease(home, { kind: 'test' })
    try {
      await expect(run('compress-threads')).rejects.toThrow('already runs this home folder')
    } finally {
      lease.release()
    }
    expect(formats()).toEqual([2, 2, 2])
  })
})
