import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { RUN_MIGRATIONS } from '../../src/mms/run/db/migrations'
import { RunStoreError } from '../../src/mms/run/db/RunStoreError'

function codeOf(work: () => unknown): string | undefined {
  try {
    work()
  } catch (error) {
    if (error instanceof RunStoreError) return error.code
    throw error
  }
  return undefined
}

describe('ProfileDatabase', () => {
  let profileHome: string | undefined
  let db: ProfileDatabase | undefined

  afterEach(() => {
    db?.close()
    db = undefined
    if (profileHome) rmSync(profileHome, { recursive: true, force: true })
    profileHome = undefined
  })

  const open = (fault?: (point: string) => void): ProfileDatabase => {
    profileHome ??= mkdtempSync(join(tmpdir(), 'mousse-run-db-'))
    db = new ProfileDatabase({ profileHome, fault })
    return db
  }
  const count = (database: ProfileDatabase): number =>
    Number(database.database.prepare('SELECT COUNT(*) AS n FROM receipts').get()!.n)
  const insert = (database: ProfileDatabase, id: string): void => {
    database.database
      .prepare(
        "INSERT INTO receipts VALUES(?, 'thread', 'send', 'accepted', NULL, '2026-10-12T00:00:00.000Z')"
      )
      .run(id)
  }

  it('opens <profileHome>/run/run.db with owner-only permissions and migrates idempotently', () => {
    const database = open()
    expect(database.path).toBe(join(database.directory, 'run.db'))
    // Windows keeps no POSIX modes (chmod there sets only read-only), so only POSIX checks them.
    if (process.platform !== 'win32') {
      expect(statSync(database.directory).mode & 0o777).toBe(0o700)
      expect(statSync(database.path).mode & 0o777).toBe(0o600)
    }
    database.migrate(RUN_MIGRATIONS)
    database.migrate(RUN_MIGRATIONS)
    expect(database.userVersion()).toBe(RUN_MIGRATIONS.at(-1)!.version)
    const applied = database.database.prepare('SELECT version FROM run_schema_migrations').all()
    expect(applied).toEqual(RUN_MIGRATIONS.map(({ version }) => ({ version })))
    const journal = database.database.prepare('PRAGMA journal_mode').get()!
    expect(journal.journal_mode).toBe('wal')
  })

  it('rolls back when work throws', () => {
    const database = open()
    database.migrate(RUN_MIGRATIONS)
    expect(() =>
      database.transaction(() => {
        insert(database, 'a')
        throw new Error('boom')
      })
    ).toThrow('boom')
    expect(count(database)).toBe(0)
    expect(database.inTransaction).toBe(false)
  })

  it('dooms the outer transaction when a nested transaction throws', () => {
    const database = open()
    database.migrate(RUN_MIGRATIONS)
    expect(() =>
      database.transaction(() => {
        insert(database, 'a')
        try {
          database.transaction(() => {
            throw new Error('inner')
          })
        } catch {
          /* swallowed by the caller; the outer transaction must still roll back */
        }
      })
    ).toThrow('inner')
    expect(count(database)).toBe(0)
  })

  it('undoes what went with a transaction elsewhere, the last first, only when it does not commit', () => {
    const database = open()
    const calls: string[] = []
    database.transaction(() => database.onRollback(() => calls.push('committed')))
    expect(() => database.transaction(() => {
      database.onRollback(() => calls.push(`first:${database.inTransaction}`))
      database.transaction(() => database.onRollback(() => calls.push('second')))
      database.onRollback(() => { throw new Error('cannot') })
      throw new Error('late')
    })).toThrow('late')
    expect(() => database.transaction(() => { throw new Error('another') })).toThrow('another')
    expect(calls).toEqual(['second', 'first:false'])
  })

  it('runs afterCommit callbacks only after commit and never on rollback', () => {
    const database = open()
    database.migrate(RUN_MIGRATIONS)
    const calls: string[] = []
    database.transaction(() => {
      database.afterCommit(() => calls.push(`committed:${database.inTransaction}`))
      database.transaction(() => database.afterCommit(() => calls.push('nested')))
      calls.push('work')
    })
    expect(calls).toEqual(['work', 'committed:false', 'nested'])
    calls.length = 0
    expect(() =>
      database.transaction(() => {
        database.afterCommit(() => calls.push('should-not-run'))
        throw new Error('boom')
      })
    ).toThrow('boom')
    expect(calls).toEqual([])
  })

  it('rejects asynchronous work with bad_request and rolls back', () => {
    const database = open()
    database.migrate(RUN_MIGRATIONS)
    expect(
      codeOf(() =>
        database.transaction(() => {
          insert(database, 'a')
          return Promise.resolve()
        })
      )
    ).toBe('bad_request')
    expect(count(database)).toBe(0)
  })

  it('rolls back when the beforeCommit fault hook throws', () => {
    let armed = false
    const points: string[] = []
    const database = open((point) => {
      points.push(point)
      if (armed && point === 'transaction.beforeCommit') throw new Error('injected')
    })
    database.migrate(RUN_MIGRATIONS)
    armed = true
    expect(() => database.transaction(() => insert(database, 'a'))).toThrow('injected')
    expect(count(database)).toBe(0)
    expect(points).toContain('transaction.beforeCommit')
  })

  it('a step whose commit fails leaves the older schema and version, and applies on the next try', () => {
    let armed = false
    const database = open((point) => { if (armed && point === 'migration.beforeCommit') throw new Error('injected') })
    const last = RUN_MIGRATIONS.at(-1)!
    database.migrate(RUN_MIGRATIONS.slice(0, -1))
    const schema = () => database.database.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all()
    const before = schema()
    armed = true
    expect(() => database.migrate(RUN_MIGRATIONS)).toThrow('injected')
    armed = false
    expect(database.userVersion()).toBe(RUN_MIGRATIONS.at(-2)!.version)
    expect(schema()).toEqual(before)
    database.migrate(RUN_MIGRATIONS)
    expect(database.userVersion()).toBe(last.version)
    expect(schema()).not.toEqual(before)
    // A build without the last step refuses the newer database.
    expect(codeOf(() => database.migrate(RUN_MIGRATIONS.slice(0, -1)))).toBe('downgrade_unsupported')
  })

  it('refuses a symlinked run directory', () => {
    profileHome = mkdtempSync(join(tmpdir(), 'mousse-run-db-'))
    const elsewhere = join(profileHome, 'elsewhere')
    mkdirSync(elsewhere)
    // A junction on Windows: any process can make one there, while a symlink needs Developer Mode.
    symlinkSync(elsewhere, join(profileHome, 'run'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(codeOf(() => new ProfileDatabase({ profileHome: profileHome! }))).toBe('bad_request')
  })
})
