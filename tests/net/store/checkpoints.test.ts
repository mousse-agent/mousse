/** net.db commits with full syncs and never checkpoints inside a commit: a worker folds the write-ahead log back. */
import { rmSync, statSync } from 'node:fs'
import { afterEach, expect, it } from 'vitest'
import { WAL_SIZE_LIMIT_BYTES } from '../../../src/mms/data/walCheckpointer'
import { NetDatabase, type DatabaseOptions } from '../../../src/mms/net/store/database'
import { profile } from './helpers'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean()
})

function database(options: Omit<DatabaseOptions, 'profileDir'> = {}): NetDatabase {
  const dir = profile()
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const db = new NetDatabase({ profileDir: dir, checkpointIntervalMs: 0, ...options })
  cleanups.push(() => db.close())
  db.database.exec('CREATE TABLE filler(data BLOB)')
  return db
}
const fill = (db: NetDatabase, mib: number): void =>
  db.transaction(() => {
    const insert = db.database.prepare('INSERT INTO filler VALUES(randomblob(?))')
    for (let i = 0; i < mib; i++) insert.run(1024 * 1024)
  })

it('syncs in full and leaves checkpoints to the worker, after which the next commit trims the log', async () => {
  const db = database()
  expect(db.database.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 })
  expect(db.database.prepare('PRAGMA wal_autocheckpoint').get()).toEqual({ wal_autocheckpoint: 0 })
  fill(db, 6)
  const walPath = `${db.path}-wal`
  expect(statSync(walPath).size).toBeGreaterThan(6 * 1024 * 1024)
  await db.checkpointWal()
  const last = db.walCheckpointStatus().last!
  expect(last).toMatchObject({ where: 'worker', busy: 0 })
  expect(last.checkpointed).toBe(last.log)
  db.transaction(() => db.database.prepare('INSERT INTO filler VALUES(randomblob(16))').run())
  expect(statSync(walPath).size).toBe(WAL_SIZE_LIMIT_BYTES)
})

it('survives a checkpoint worker that cannot start and counts the failures for diagnostics', async () => {
  let attempts = 0
  const db = database({
    createCheckpointWorker: () => {
      attempts++
      throw new Error('ERR_WORKER_INIT_FAILED')
    }
  })
  fill(db, 6)
  expect(db.walCheckpointStatus().walBytes).toBeGreaterThan(4 * 1024 * 1024)
  await expect(db.checkpointWal()).resolves.toBeUndefined()
  expect(attempts).toBe(1)
  expect(db.walCheckpointStatus()).toMatchObject({
    workerFailures: 1,
    consecutiveWorkerFailures: 1,
    lastWorkerError: 'ERR_WORKER_INIT_FAILED'
  })
})
