import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FileKeyStore, NetIdentityService } from '../../../../src/mms/net/identity'
import { NetDatabase, type DatabaseOptions } from '../../../../src/mms/net/store/database'
import { WAL_SIZE_LIMIT_BYTES } from '../../../../src/mms/data/walCheckpointer'
import { SqliteStreamStore } from '../../../../src/mms/net/store/streams'
import { systemClock } from '../../../../src/mms/net/clock'
import { ThreadStreamAdapter, type ThreadSourceEvent } from '../../../../src/mms/bridge/remote/ThreadStreamAdapter'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose()
})

async function setup(options: Omit<DatabaseOptions, 'profileDir'> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-net-display-durability-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const db = new NetDatabase({ profileDir: dir, checkpointIntervalMs: 0, ...options })
  cleanups.push(() => db.close())
  const keys = new FileKeyStore(dir)
  const identity = new NetIdentityService({ database: db.database, keys, clock: systemClock, coordinator: db })
  await identity.bootstrapAuthority('host')
  const store = new SqliteStreamStore(db)
  cleanups.push(() => store.close())
  let emit!: (event: ThreadSourceEvent) => void
  const adapter = new ThreadStreamAdapter({
    db,
    store,
    generations: store,
    identity,
    keys,
    clock: systemClock,
    source: {
      snapshot: () => ({ text: 'initial' }),
      onThread: (_threadId, listener) => {
        emit = listener
        return () => undefined
      }
    }
  })
  cleanups.push(() => adapter.close())
  await adapter.open('thread-1')
  return { db, store, adapter, emit: (event: ThreadSourceEvent) => emit(event) }
}

describe('net.db display stream durability and non-blocking checkpoints', () => {
  it('keeps net.db synchronous=FULL at rest and disables main-thread wal_autocheckpoint', async () => {
    const { db } = await setup()
    const sync = (db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous
    const autoCp = (db.database.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number }).wal_autocheckpoint
    expect(sync).toBe(2)
    expect(autoCp).toBe(0)
  })

  const level = (db: NetDatabase): number =>
    (db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous

  it('commits storeSealed display events on the display connection at NORMAL while the ledger connection stays FULL', async () => {
    const { db, store, emit } = await setup()
    const seen: Array<{ level: number; autocheckpoint: number; sizeLimit: number }> = []
    const origAppend = store.appendAsAuthority.bind(store)
    store.appendAsAuthority = (...args) => {
      seen.push({
        level: level(db),
        autocheckpoint: (db.database.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number })
          .wal_autocheckpoint,
        sizeLimit: (db.database.prepare('PRAGMA journal_size_limit').get() as { journal_size_limit: number })
          .journal_size_limit
      })
      return origAppend(...args)
    }
    emit({ type: 'turn.started', data: {} })
    emit({ snapshot: true, value: { text: 'updated' } })
    expect(seen.length).toBeGreaterThanOrEqual(2)
    // No checkpoint inside a display commit either, and the same WAL trim as the ledger connection.
    for (const entry of seen) expect(entry).toEqual({ level: 1, autocheckpoint: 0, sizeLimit: WAL_SIZE_LIMIT_BYTES })
    expect(level(db)).toBe(2)
  })

  it('commits a ledger write at FULL after a display transaction throws', async () => {
    const probe = commitLevels()
    const { db } = await setup({ fault: probe.fault })
    probe.bind(db)
    expect(() =>
      db.displayTransaction(() => {
        expect(level(db)).toBe(1)
        throw new Error('boom')
      })
    ).toThrow('boom')
    db.transaction(() => undefined)
    expect(probe.levels).toEqual([2])
  })

  it('runs a display commit\'s afterCommit observers on the ledger connection at FULL', async () => {
    const { db } = await setup()
    let inObserver = -1
    let inBody = -1
    db.displayTransaction(() => {
      inBody = level(db)
      db.afterCommit(() => {
        inObserver = level(db)
      })
    })
    expect(inBody).toBe(1)
    expect(inObserver).toBe(2)
  })

  /** The `synchronous` level each commit ran at, read just before its COMMIT. */
  function commitLevels(): { levels: number[]; fault: (point: string) => void; bind: (db: NetDatabase) => void } {
    const levels: number[] = []
    let bound: NetDatabase | undefined
    return {
      levels,
      bind: (db) => (bound = db),
      fault: (point) => {
        if (point === 'transaction.beforeCommit' && bound)
          levels.push((bound.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous)
      }
    }
  }
  /** Makes SQLite refuse `sql` the next `times` times it is run on this connection. */
  function refuse(db: NetDatabase, sql: string, times: number): void {
    const exec = db.database.exec.bind(db.database)
    let left = times
    db.database.exec = (text: string) => {
      if (text === sql && left > 0) {
        left--
        throw Object.assign(new Error('Safety level may not be changed inside a transaction'), { errcode: 1 })
      }
      return exec(text)
    }
  }

  // However deep a ledger write sits under a display transaction, it would join the display connection's NORMAL commit.
  it.each([
    { nesting: 'directly', wrap: (_db: NetDatabase, work: () => void) => work() },
    { nesting: 'in a nested display transaction', wrap: (db: NetDatabase, work: () => void) => db.displayTransaction(work) },
    { nesting: 'in a stream transaction', wrap: (db: NetDatabase, work: () => void) => db.streamTransaction(work) }
  ])('refuses a ledger write $nesting inside a display transaction instead of committing it at NORMAL', async ({ wrap }) => {
    const probe = commitLevels()
    const { db } = await setup({ fault: probe.fault })
    probe.bind(db)
    db.database.exec('CREATE TABLE ledger_probe(x)')
    expect(() =>
      db.displayTransaction(() =>
        wrap(db, () =>
          db.transaction(() => {
            db.database.prepare('INSERT INTO ledger_probe VALUES(1)').run()
          })
        )
      )
    ).toThrow('A ledger write cannot join a display transaction')
    expect(db.database.prepare('SELECT count(*) AS n FROM ledger_probe').get()).toEqual({ n: 0 })
    expect(probe.levels).toEqual([])
  })

  it('refuses a display write at once while a service holds a write transaction on the ledger connection', async () => {
    const { db } = await setup()
    db.database.exec('CREATE TABLE ledger_probe(x)')
    db.database.exec('BEGIN IMMEDIATE')
    try {
      db.database.prepare('INSERT INTO ledger_probe VALUES(1)').run()
      // Without the check, the display connection waits out its busy timeout on this thread, then fails as locked.
      expect(() => db.displayTransaction(() => undefined)).toThrow('inside an open ledger transaction')
    } finally {
      db.database.exec('ROLLBACK')
    }
  })

  it('commits ledger writes at FULL from reentrant observers even when SQLite would refuse to set FULL', async () => {
    const probe = commitLevels()
    const { db } = await setup({ fault: probe.fault })
    probe.bind(db)
    db.database.exec('CREATE TABLE ledger_probe(x)')
    // The ledger connection is never switched, so a refusal to set FULL on it can never leave it at NORMAL.
    refuse(db, 'PRAGMA synchronous=FULL', 100)
    db.displayTransaction(() => {
      db.afterCommit(() => {
        db.displayTransaction(() => {
          db.afterCommit(() =>
            db.transaction(() => {
              db.database.prepare('INSERT INTO ledger_probe VALUES(1)').run()
            })
          )
        })
      })
    })
    db.transaction(() => {
      db.database.prepare('INSERT INTO ledger_probe VALUES(2)').run()
    })
    expect(probe.levels).toEqual([1, 1, 2, 2])
    expect(db.database.prepare('SELECT count(*) AS n FROM ledger_probe').get()).toEqual({ n: 2 })
  })

  // One WAL serves both connections: a checkpoint covers display commits, and either connection trims it.
  it.each([
    { through: 'ledger', write: (db: NetDatabase, work: () => void) => db.transaction(work) },
    { through: 'display', write: (db: NetDatabase, work: () => void) => db.displayTransaction(work) }
  ])('trims the WAL to its size limit on the first $through write after a complete checkpoint', async ({ write }) => {
    const { db } = await setup()
    db.database.exec('CREATE TABLE filler(data BLOB)')
    write(db, () => {
      const insert = db.database.prepare('INSERT INTO filler VALUES(randomblob(?))')
      for (let i = 0; i < 6; i++) insert.run(1024 * 1024)
    })
    const walPath = `${db.path}-wal`
    expect(statSync(walPath).size).toBeGreaterThan(6 * 1024 * 1024)
    await db.checkpointWal()
    const last = db.walCheckpointStatus().last!
    expect(last).toMatchObject({ where: 'worker', busy: 0 })
    expect(last.checkpointed).toBe(last.log)
    write(db, () => {
      db.database.prepare('INSERT INTO filler VALUES(randomblob(16))').run()
    })
    expect(statSync(walPath).size).toBe(WAL_SIZE_LIMIT_BYTES)
  })

  it('survives a checkpoint worker that cannot start and counts the failures for diagnostics', async () => {
    let attempts = 0
    const { db, emit } = await setup({
      createCheckpointWorker: () => {
        attempts++
        throw new Error('ERR_WORKER_INIT_FAILED')
      }
    })
    // Real display writes until the WAL passes the checkpoint threshold.
    const big = 'x'.repeat(200_000)
    for (let i = 0; i < 40; i++) emit({ snapshot: true, value: { text: `${big}${i}` } })
    expect(db.walCheckpointStatus().walBytes).toBeGreaterThan(4 * 1024 * 1024)
    await expect(db.checkpointWal()).resolves.toBeUndefined()
    expect(attempts).toBe(1)
    expect(db.walCheckpointStatus()).toMatchObject({
      workerFailures: 1,
      consecutiveWorkerFailures: 1,
      lastWorkerError: 'ERR_WORKER_INIT_FAILED'
    })
  })
})
