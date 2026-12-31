import { mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync, writeSync, closeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { END_CAUSE_FILE } from '../../src/mms/run/DaemonEpoch'
import { ProfileDatabase, type Migration } from '../../src/mms/run/db/ProfileDatabase'
import { RUN_MIGRATIONS } from '../../src/mms/run/db/migrations'
import { openRunStore } from '../../src/mms/run/RunStore'

/** Bytes the code under test read from a file itself (SQLite's own reads do not pass here), by path. */
const reads = vi.hoisted(() => ({ files: new Map<number, string>(), bytes: new Map<string, number>() }))

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const file = fs.openSync(...args)
      reads.files.set(file, String(args[0]))
      return file
    },
    readSync: (...args: Parameters<typeof fs.readSync>) => {
      const count = fs.readSync(...args)
      const path = reads.files.get(args[0]) ?? ''
      reads.bytes.set(path, (reads.bytes.get(path) ?? 0) + count)
      return count
    }
  }
})

describe('the integrity check of run.db', () => {
  let home: string
  let path: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-rundb-reads-'))
    path = join(home, 'run', 'run.db')
    const db = new ProfileDatabase({ profileHome: home, name: 'run', checkpointIntervalMs: 0 })
    db.migrate(RUN_MIGRATIONS)
    db.close()
    reads.bytes.clear()
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const unclean = (): void => rmSync(join(home, 'run', 'run.clean-shutdown'))
  const readBy = (options: Partial<ConstructorParameters<typeof ProfileDatabase>[0]>): number => {
    const size = statSync(path).size
    const db = new ProfileDatabase({ profileHome: home, checkpointIntervalMs: 0, ...options })
    db.database.close()
    return (reads.bytes.get(path) ?? 0) / size
  }

  it('reads the file in order first, once, when the last stop was not clean', () => {
    unclean()
    expect(readBy({})).toBe(1)
  })

  it('never opens the file beside SQLite for an inspection, which may share its process with the owner', () => {
    unclean()
    expect(readBy({ owner: false })).toBe(0)
  })

  it('reads the file first when a due migration reads a big table, and not for the others', () => {
    const last = RUN_MIGRATIONS.at(-1)!.version
    const next = (readsAll: boolean) => [...RUN_MIGRATIONS, { version: last + 1, sql: '', readsAll }]
    writeFileSync(join(home, 'run', END_CAUSE_FILE), '1 update'.padEnd(64, ' '))
    const size = statSync(path).size
    const read = (migrations: readonly Migration[]): number => {
      const db = new ProfileDatabase({ profileHome: home, checkpointIntervalMs: 0, migrations })
      expect(db.ranQuickCheck).toBe(false)
      db.close()
      return (reads.bytes.get(path) ?? 0) / size
    }
    expect(read(RUN_MIGRATIONS)).toBe(0)
    expect(read(next(false))).toBe(0)
    expect(read(next(true))).toBe(1)
  })

  it('reads nothing extra when no check is due', () => {
    const db = new ProfileDatabase({ profileHome: home, name: 'automations', checkpointIntervalMs: 0 })
    db.close()
    const again = new ProfileDatabase({ profileHome: home, name: 'automations', checkpointIntervalMs: 0 })
    again.close()
    expect(again.ranQuickCheck).toBe(false)
    expect(reads.bytes.size).toBe(0)
  })

  it('still refuses a damaged file after an unclean stop', () => {
    const file = openSync(path, 'r+')
    const page = Buffer.alloc(4096)
    readSync(file, page, 0, page.length, 4096 * 3)
    writeSync(file, Buffer.alloc(4096, 0xa5), 0, 4096, 4096 * 3)
    closeSync(file)
    unclean()
    expect(() => openRunStore(home)).toThrow(/could not open .*run\.db/)
  })
})
