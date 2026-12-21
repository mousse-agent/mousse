import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { RUN_MIGRATIONS } from '../../src/mms/run/db/migrations'
import { END_CAUSE_FILE } from '../../src/mms/run/DaemonEpoch'
import { RunFsck } from '../../src/mms/run/fsck/RunFsck'

describe('run.db startup quick_check gating and background WAL checkpoints', () => {
  const dirs: string[] = []
  const dbs: ProfileDatabase[] = []

  afterEach(() => {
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

  it('skips quick_check on clean reopen and runs it after unclean shutdown, handled crash, or corruption marker', () => {
    const home = makeHome()
    const first = new ProfileDatabase({ profileHome: home })
    dbs.push(first)
    first.migrate(RUN_MIGRATIONS)
    // Durability must remain FULL (2).
    expect((first.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous).toBe(2)
    // Main-thread autocheckpoints must be disabled (0).
    expect((first.database.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number }).wal_autocheckpoint).toBe(0)
    first.close()

    const clean = new ProfileDatabase({ profileHome: home })
    dbs.push(clean)
    expect(clean.ranQuickCheck).toBe(false)
    // Simulate crash: do NOT call clean.close() cleanly (marker was unlinked on open).
    clean.database.close()

    const afterCrash = new ProfileDatabase({ profileHome: home })
    dbs.push(afterCrash)
    expect(afterCrash.ranQuickCheck).toBe(true)
    afterCrash.close()

    // daemon-end-cause = live forces quick_check even if clean-shutdown marker exists.
    writeFileSync(join(home, 'run', END_CAUSE_FILE), '1 live'.padEnd(64, ' '), 'utf8')
    const afterLiveCause = new ProfileDatabase({ profileHome: home })
    dbs.push(afterLiveCause)
    expect(afterLiveCause.ranQuickCheck).toBe(true)
    afterLiveCause.close()

    // R5: A handled crash that recorded `crash` and drained cleanly must still run quick_check.
    writeFileSync(join(home, 'run', END_CAUSE_FILE), '2 crash'.padEnd(64, ' '), 'utf8')
    const afterHandledCrash = new ProfileDatabase({ profileHome: home })
    dbs.push(afterHandledCrash)
    expect(afterHandledCrash.ranQuickCheck).toBe(true)
    afterHandledCrash.close()

    // needs-quick-check marker forces quick_check and is cleared once it passes.
    writeFileSync(join(home, 'run', 'run.needs-quick-check'), '1\n', 'utf8')
    const afterError = new ProfileDatabase({ profileHome: home })
    dbs.push(afterError)
    expect(afterError.ranQuickCheck).toBe(true)
    expect(existsSync(join(home, 'run', 'run.needs-quick-check'))).toBe(false)
    afterError.close()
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

  it('falls back and warns when background checkpoint workers repeatedly fail or WAL exceeds the hard cap', async () => {
    const home = makeHome()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const db = new ProfileDatabase({ profileHome: home, checkpointIntervalMs: 0 })
    dbs.push(db)
    try {
      db.migrate(RUN_MIGRATIONS)
      // Write enough bytes to create a real WAL file.
      db.transaction(() => {
        const ins = db.database.prepare(
          `INSERT INTO runs(run_id, thread_id, ordinal, status, epoch, source, requested_at)
           VALUES(?, 't1', ?, 'completed', 0, 'gui', '2026-12-21T00:00:00.000Z')`
        )
        for (let i = 0; i < 50; i++) ins.run(`r:${i}`, i + 1)
      })
      const policy = db as unknown as {
        escalateWalCheckpoint?: (walBytes: number) => { escalated: boolean; mode?: string }
      }
      expect(typeof policy.escalateWalCheckpoint).toBe('function')
      const res = policy.escalateWalCheckpoint!(40 * 1024 * 1024)
      expect(res.escalated).toBe(true)
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})
