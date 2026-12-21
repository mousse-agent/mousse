import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WAL_WORKER_FAILURES_BEFORE_FOREGROUND } from '../../src/mms/data/walCheckpointer'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { RUN_MIGRATIONS } from '../../src/mms/run/db/migrations'
import { END_CAUSE_FILE } from '../../src/mms/run/DaemonEpoch'
import { RunFsck } from '../../src/mms/run/fsck/RunFsck'

describe('run.db startup quick_check gating and background WAL checkpoints', () => {
  const dirs: string[] = []
  const dbs: ProfileDatabase[] = []

  afterEach(() => {
    vi.restoreAllMocks()
    for (const db of dbs.splice(0)) {
      try { db.close() } catch { /* already closed */ }
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const makeHome = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-rundb-maint-'))
    dirs.push(dir)
    return dir
  }

  const endCause = (home: string, text: string | null): void => {
    const file = join(home, 'run', END_CAUSE_FILE)
    if (text === null) rmSync(file, { force: true })
    else writeFileSync(file, text.padEnd(64, ' '), 'utf8')
  }

  it('keeps FULL durability and no main-thread autocheckpoint', () => {
    const db = new ProfileDatabase({ profileHome: makeHome(), checkpointIntervalMs: 0 })
    dbs.push(db)
    expect((db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous).toBe(2)
    expect((db.database.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number }).wal_autocheckpoint).toBe(0)
  })

  // After a clean close (the owner's clean marker is there), only a deliberate end cause skips quick_check.
  it.each([
    { cause: '1 requested', check: false },
    { cause: '1 update', check: false },
    { cause: '1 quit', check: false },
    { cause: '1 live', check: true },
    { cause: '1 crash', check: true },
    { cause: '1 storage_full', check: true },
    { cause: '1 something-new', check: true },
    { cause: '1', check: true },
    { cause: null, check: true }
  ])('after a clean close with end cause $cause, quick_check runs: $check', ({ cause, check }) => {
    const home = makeHome()
    const first = new ProfileDatabase({ profileHome: home, checkpointIntervalMs: 0 })
    first.migrate(RUN_MIGRATIONS)
    first.close()
    expect(existsSync(join(home, 'run', 'run.clean-shutdown'))).toBe(true)
    endCause(home, cause)
    const reopened = new ProfileDatabase({ profileHome: home, checkpointIntervalMs: 0 })
    dbs.push(reopened)
    expect(reopened.ranQuickCheck).toBe(check)
  })

  it('runs quick_check after the owner dies without closing, and after a recorded storage error', () => {
    const home = makeHome()
    const first = new ProfileDatabase({ profileHome: home, checkpointIntervalMs: 0 })
    first.migrate(RUN_MIGRATIONS)
    first.close()
    endCause(home, '1 requested')

    const died = new ProfileDatabase({ profileHome: home, checkpointIntervalMs: 0 })
    expect(died.ranQuickCheck).toBe(false)
    died.database.close() // no close(): the clean marker was taken on open

    const afterCrash = new ProfileDatabase({ profileHome: home, checkpointIntervalMs: 0 })
    dbs.push(afterCrash)
    expect(afterCrash.ranQuickCheck).toBe(true)
    afterCrash.close()

    writeFileSync(join(home, 'run', 'run.needs-quick-check'), '1\n', 'utf8')
    const afterError = new ProfileDatabase({ profileHome: home, checkpointIntervalMs: 0 })
    dbs.push(afterError)
    expect(afterError.ranQuickCheck).toBe(true)
    expect(existsSync(join(home, 'run', 'run.needs-quick-check'))).toBe(false)
  })

  it('does not let RunFsck stamp the owner clean-shutdown marker while the owner is live', () => {
    const home = makeHome()
    const owner = new ProfileDatabase({ profileHome: home })
    dbs.push(owner)
    owner.migrate(RUN_MIGRATIONS)
    owner.close()

    const liveOwner = new ProfileDatabase({ profileHome: home })
    dbs.push(liveOwner)
    // RunFsck inspects the DB while liveOwner is still running.
    new RunFsck({ profileHome: home }).check()
    // Simulate owner recording `requested` then dying via SIGKILL before close().
    writeFileSync(join(home, 'run', END_CAUSE_FILE), '1 requested'.padEnd(64, ' '), 'utf8')
    liveOwner.database.close()

    const reopened = new ProfileDatabase({ profileHome: home })
    dbs.push(reopened)
    expect(reopened.ranQuickCheck).toBe(true)
    reopened.close()
  })

  it('marks needs-quick-check when a direct db.statement() read fails with SQLITE_IOERR or SQLITE_CORRUPT', () => {
    const home = makeHome()
    const db = new ProfileDatabase({ profileHome: home })
    dbs.push(db)
    db.migrate(RUN_MIGRATIONS)
    const origPrepare = db.database.prepare.bind(db.database)
    db.database.prepare = ((sql: string) => {
      const raw = origPrepare(sql)
      raw.get = (() => {
        throw Object.assign(new Error('disk I/O error'), { errcode: 10 })
      }) as typeof raw.get
      return raw
    }) as typeof db.database.prepare
    const stmt = db.statement('SELECT 1 AS ok')
    db.database.prepare = origPrepare
    expect(() => stmt.get()).toThrow()
    expect(existsSync(join(home, 'run', 'run.needs-quick-check'))).toBe(true)
    db.close()

    const reopened = new ProfileDatabase({ profileHome: home })
    dbs.push(reopened)
    expect(reopened.ranQuickCheck).toBe(true)
    reopened.close()
  })

  it('asks for quick_check on the next open when the foreground WAL checkpoint hits an IO error', async () => {
    const home = makeHome()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const db = new ProfileDatabase({
      profileHome: home,
      checkpointIntervalMs: 0,
      createCheckpointWorker: () => {
        throw new Error('ERR_WORKER_INIT_FAILED')
      }
    })
    dbs.push(db)
    db.migrate(RUN_MIGRATIONS)
    db.database.exec('CREATE TABLE filler(data BLOB)')
    const insert = db.database.prepare('INSERT INTO filler VALUES(randomblob(?))')
    for (let i = 0; i < 5; i++) insert.run(1024 * 1024)
    // SQLite reports an IO error on the checkpoint the owner's connection runs once workers keep failing.
    const prepare = db.database.prepare.bind(db.database)
    db.database.prepare = ((sql: string) => {
      const statement = prepare(sql)
      if (sql === 'PRAGMA wal_checkpoint(PASSIVE)')
        statement.get = (() => {
          throw Object.assign(new Error('disk I/O error'), { errcode: 10 })
        }) as typeof statement.get
      return statement
    }) as typeof db.database.prepare
    for (let i = 0; i < WAL_WORKER_FAILURES_BEFORE_FOREGROUND; i++) await db.checkpointWal()
    db.database.prepare = prepare
    expect(db.walCheckpointStatus()).toMatchObject({ workerFailures: 3, foregroundFailures: 1 })
    expect(existsSync(join(home, 'run', 'run.needs-quick-check'))).toBe(true)
    endCause(home, '1 requested')
    db.close()

    const reopened = new ProfileDatabase({ profileHome: home, checkpointIntervalMs: 0 })
    dbs.push(reopened)
    expect(reopened.ranQuickCheck).toBe(true)
  })
})
