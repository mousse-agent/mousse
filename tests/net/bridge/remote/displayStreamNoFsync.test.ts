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

  it('commits storeSealed display events with synchronous=NORMAL and restores FULL immediately', async () => {
    const { db, store, emit } = await setup()
    const seenModes: number[] = []
    const origAppend = store.appendAsAuthority.bind(store)
    store.appendAsAuthority = (...args) => {
      const mode = (db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous
      seenModes.push(mode)
      return origAppend(...args)
    }

    emit({ type: 'turn.started', data: {} })
    emit({ snapshot: true, value: { text: 'updated' } })
    expect(seenModes.length).toBeGreaterThanOrEqual(2)
    expect(seenModes.every((mode) => mode === 1)).toBe(true)
    // Connection returns to FULL (2) immediately after storeSealed finishes.
    const afterMode = (db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous
    expect(afterMode).toBe(2)

    // net_executions ledger transactions stay FULL (2).
    let execMode = -1
    db.transaction(() => {
      execMode = (db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous
    })
    expect(execMode).toBe(2)
  })

  it('restores synchronous=FULL even when a display transaction throws', async () => {
    const { db } = await setup()
    const displayTx = (db as unknown as { displayTransaction?: <T>(work: () => T) => T }).displayTransaction
    expect(typeof displayTx).toBe('function')
    expect(() =>
      displayTx!.call(db, () => {
        expect((db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous).toBe(1)
        throw new Error('boom')
      })
    ).toThrow('boom')
    expect((db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous).toBe(2)
  })

  it('runs afterCommit callbacks after restoring synchronous=FULL', async () => {
    const { db } = await setup()
    let modeInAfterCommit = -1
    let modeInBody = -1
    db.displayTransaction(() => {
      modeInBody = (db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous
      db.afterCommit(() => {
        modeInAfterCommit = (db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous
      })
    })
    expect(modeInBody).toBe(1)
    expect(modeInAfterCommit).toBe(2)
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

  // However deep a ledger write sits under a display transaction, the outermost transaction's NORMAL would commit it.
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

  it('never commits an ordinary write at NORMAL after SQLite refused to restore FULL', async () => {
    const probe = commitLevels()
    const { db } = await setup({ fault: probe.fault })
    probe.bind(db)
    db.database.exec('CREATE TABLE ledger_probe(x)')
    // Refused for the restore and its one retry.
    refuse(db, 'PRAGMA synchronous=FULL', 2)
    try {
      db.displayTransaction(() => undefined)
    } catch {
      /* The display write committed; only the restore failed. */
    }
    db.transaction(() => {
      db.database.prepare('INSERT INTO ledger_probe VALUES(1)').run()
    })
    expect(probe.levels).toEqual([1, 2])

    // Still refused: the write is not made at all.
    refuse(db, 'PRAGMA synchronous=FULL', 3)
    db.displayTransaction(() => undefined)
    expect(() =>
      db.transaction(() => {
        db.database.prepare('INSERT INTO ledger_probe VALUES(2)').run()
      })
    ).toThrow('could not restore FULL durability')
    expect(probe.levels).toEqual([1, 2, 1])
    expect(db.database.prepare('SELECT count(*) AS n FROM ledger_probe').get()).toEqual({ n: 1 })
  })

  it('runs no observer at NORMAL after a failed restore, and runs it once FULL is confirmed', async () => {
    const { db } = await setup()
    db.database.exec('CREATE TABLE ledger_probe(x)')
    const seen: number[] = []
    refuse(db, 'PRAGMA synchronous=FULL', 2)
    db.displayTransaction(() => {
      db.afterCommit(() => {
        seen.push((db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous)
        db.database.prepare('INSERT INTO ledger_probe VALUES(1)').run()
      })
    })
    expect(seen).toEqual([])
    expect(db.database.prepare('SELECT count(*) AS n FROM ledger_probe').get()).toEqual({ n: 0 })

    // The next write confirms FULL first; the held observer runs then, at FULL.
    db.transaction(() => undefined)
    expect(seen).toEqual([2])
    expect(db.database.prepare('SELECT count(*) AS n FROM ledger_probe').get()).toEqual({ n: 1 })
  })

  it('trims the WAL to its size limit on the first write after a complete checkpoint', async () => {
    const { db } = await setup()
    db.database.exec('CREATE TABLE filler(data BLOB)')
    const insert = db.database.prepare('INSERT INTO filler VALUES(randomblob(?))')
    for (let i = 0; i < 6; i++) insert.run(1024 * 1024)
    const walPath = `${db.path}-wal`
    expect(statSync(walPath).size).toBeGreaterThan(6 * 1024 * 1024)
    await db.checkpointWal()
    const last = db.walCheckpointStatus().last!
    expect(last).toMatchObject({ where: 'worker', busy: 0 })
    expect(last.checkpointed).toBe(last.log)
    db.transaction(() => {
      db.database.prepare('INSERT INTO filler VALUES(randomblob(16))').run()
    })
    expect(statSync(walPath).size).toBe(WAL_SIZE_LIMIT_BYTES)
  })

  it('commits at FULL and still runs observers when SQLite refused to lower durability', async () => {
    const probe = commitLevels()
    const { db } = await setup({ fault: probe.fault })
    probe.bind(db)
    refuse(db, 'PRAGMA synchronous=NORMAL', 1)
    const seen: string[] = []
    db.displayTransaction(() => {
      db.afterCommit(() => seen.push('display'))
    })
    db.transaction(() => {
      db.afterCommit(() => seen.push('ledger'))
    })
    expect(seen).toEqual(['display', 'ledger'])
    expect(probe.levels).toEqual([2, 2])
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
