/**
 * net.db gives the space a big delete frees back to the file system by a rewrite. Real SQLite files on disk; sizes are
 * what the file system reports.
 */
import { rmSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { NetDatabase } from '../../../src/mms/net/store/database'
import { profile } from './helpers'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean()
})

function database(): NetDatabase {
  const dir = profile()
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const db = new NetDatabase({ profileDir: dir })
  cleanups.push(() => db.close())
  db.database.exec('CREATE TABLE filler(n INTEGER PRIMARY KEY, data BLOB NOT NULL)')
  return db
}
const pragma = (db: NetDatabase, name: string): number =>
  Number(Object.values(db.database.prepare(`PRAGMA ${name}`).get()!)[0])
/** Writes `mib` MiB of rows, then deletes all but the first. */
function fillAndFree(db: NetDatabase, mib: number): void {
  const insert = db.database.prepare('INSERT INTO filler(data) VALUES(?)')
  db.database.exec('BEGIN')
  for (let n = 0; n < mib * 16; n++) insert.run(Buffer.alloc(64 * 1024, n % 251))
  db.database.exec('COMMIT')
  db.database.exec('DELETE FROM filler WHERE n>1')
  db.database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
}
const rows = (db: NetDatabase): number =>
  Number(db.database.prepare('SELECT count(*) AS n FROM filler').get()!.n)

it('a rewrite while a copy is being read does not wait on the reader, and leaves its view and writes intact', () => {
  const db = database()
  fillAndFree(db, 2)
  const full = statSync(db.path).size
  // A snapshot reader holds the file open mid-read, as a copy being displayed does.
  const reader = new DatabaseSync(db.path, { readOnly: true })
  cleanups.push(() => reader.close())
  reader.exec('BEGIN')
  const seen = () => Number(reader.prepare('SELECT count(*) AS n FROM filler').get()!.n)
  expect(seen()).toBe(1)
  const started = Date.now()
  expect(db.rewrite()).toBe(true)
  // Not the five seconds a write waits for a lock.
  expect(Date.now() - started).toBeLessThan(2_500)
  expect(seen()).toBe(1)
  reader.exec('COMMIT')
  expect(db.rewrite()).toBe(true)
  expect(statSync(db.path).size).toBeLessThan(full / 4)
  db.transaction(() => db.database.exec("INSERT INTO filler(data) VALUES(x'00')"))
  expect(rows(db)).toBe(2)
})

it('a rewrite that runs out of room is rolled back: the database keeps what it holds and takes writes', () => {
  const db = database()
  // 10 MiB in use and no page free.
  const insert = db.database.prepare('INSERT INTO filler(data) VALUES(randomblob(65536))')
  db.database.exec('BEGIN')
  for (let n = 0; n < 160; n++) insert.run()
  db.database.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE)')
  expect(pragma(db, 'freelist_count')).toBe(0)
  // The file may not grow past its size, and the rewrite needs a few pages more for this setting: SQLite then fails the
  // write as it fails one to a full disk.
  db.database.exec('PRAGMA auto_vacuum=INCREMENTAL')
  db.database.exec(`PRAGMA max_page_count=${pragma(db, 'page_count')}`)
  expect(() => db.rewrite()).toThrow(expect.objectContaining({ code: 'storage_full' }))
  expect(rows(db)).toBe(160)
  expect(db.database.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
  // The same connection writes on: a rewrite that failed does not suspend writes.
  db.transaction(() => db.database.exec("INSERT INTO filler(data) VALUES(x'00')"))
  expect(rows(db)).toBe(161)
  // Tried again with room, it goes through.
  db.database.exec('PRAGMA max_page_count=4294967294')
  expect(db.rewrite()).toBe(true)
  expect(rows(db)).toBe(161)
})
