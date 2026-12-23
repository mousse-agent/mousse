/** What thread streams left in net.db goes in small steps, and nothing else does. */
import { rmSync, statSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { NetDatabase } from '../../../src/mms/net/store/database'
import { dropRetired, dropRetiredLater } from '../../../src/mms/net/store/retired'
import { SqliteStreamStore } from '../../../src/mms/net/store/streams'
import { newId, type StreamId } from '../../../src/shared/net'
import { decodeEnvelope } from '../../../src/mms/net/sync/codec'
import { fixture, profile } from './helpers'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean()
})

/** A database as a build with thread streams left it: a thread with `records` records in two generations, and a Space. */
function leftBehind(records: number) {
  const dir = profile()
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const db = new NetDatabase({ profileDir: dir, checkpointIntervalMs: 0 })
  cleanups.push(() => db.close())
  const f = fixture()
  const streams = new SqliteStreamStore(db)
  cleanups.push(() => streams.close())
  streams.createStream(f.descriptor, 1)
  const record = f.record(1)
  streams.appendAsAuthority(f.descriptor.id, { ...record, id: decodeEnvelope(record.envelope).envelope.id })

  const thread = newId('stream')
  const sql = db.database
  sql.exec('BEGIN')
  sql.prepare("INSERT INTO net_streams VALUES(?,'{}',NULL,'node.thread',1,?,0,0,'new')").run(thread, records)
  for (const generation of ['old', 'new']) {
    sql
      .prepare('INSERT INTO net_generations VALUES(?,?,?,1,0,0)')
      .run(generation, thread, generation === 'new' ? 'active' : 'archived')
    const insert = sql.prepare('INSERT INTO net_records(generation,epoch,seq,id,recv_ts,envelope,sig) VALUES(?,1,?,?,1,?,?)')
    for (let seq = 1; seq <= records; seq++) {
      insert.run(generation, seq, `${generation}-${seq}`, Buffer.alloc(2_000, 1), Buffer.alloc(64))
      sql.prepare("INSERT INTO net_event_ids VALUES(?,?,1,?,1,'','')").run(thread, `${generation}-${seq}`, seq)
    }
  }
  sql.prepare("INSERT INTO net_blobs VALUES('blb',1,0,1)").run()
  sql.prepare("INSERT INTO net_blob_refs VALUES('blb',?,'new-1')").run(thread)
  // The result of a call read from another computer, which only that computer's own table names, and one made here.
  const result = newId('stream')
  const own = newId('stream')
  for (const [id, generation] of [[result, 'result'], [own, 'own']]) {
    sql.prepare("INSERT INTO net_streams VALUES(?,'{}',NULL,'node.artifact',1,0,0,0,?)").run(id!, generation!)
    sql.prepare("INSERT INTO net_generations VALUES(?,?,'active',1,0,0)").run(generation!, id!)
  }
  sql.exec('CREATE TABLE net_engine_streams(stream TEXT PRIMARY KEY, peer_local_id TEXT NOT NULL) STRICT')
  sql.prepare("INSERT INTO net_engine_streams VALUES(?,'computer')").run(result)
  for (const table of ['remote_lists_cache', 'bridge_thread_streams', 'net_bridge_hub_threads'])
    sql.exec(`CREATE TABLE IF NOT EXISTS ${table}(a TEXT) STRICT`)
  sql.exec('COMMIT')
  return { db, streams, space: f.descriptor.id as StreamId, own }
}
const count = (db: NetDatabase, sql: string): number => Number(Object.values(db.database.prepare(sql).get()!)[0])

it('takes every record, id, reference and table of thread streams, and leaves a Space as it was', () => {
  const { db, streams, space, own } = leftBehind(1_300)
  let steps = 0
  while (dropRetired(db)) steps++
  // A step touches at most 500 rows, so a message is never held up by a long one.
  expect(steps).toBeGreaterThan(2_600 / 500)
  expect(db.database.prepare('SELECT id FROM net_streams ORDER BY id').all().map((row) => row.id)).toEqual([space, own].sort())
  expect(count(db, 'SELECT count(*) FROM net_generations')).toBe(2)
  expect(count(db, 'SELECT count(*) FROM net_records')).toBe(1)
  for (const table of ['net_event_ids', 'net_blob_refs'])
    expect(count(db, `SELECT count(*) FROM ${table}`), table).toBe(0)
  expect(
    count(
      db,
      "SELECT count(*) FROM sqlite_master WHERE name IN ('remote_lists_cache','bridge_thread_streams','net_bridge_hub_threads','net_engine_streams')"
    )
  ).toBe(0)
  expect(db.database.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  expect(streams.read(space, { epoch: 1, seq: 0 }, 1, 100_000).records).toHaveLength(1)
  expect(dropRetired(db)).toBe(false)
})

it('runs in the background after a start and gives the space back to the disk', async () => {
  const { db } = leftBehind(1_300)
  db.database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const before = statSync(db.path).size
  cleanups.push(dropRetiredLater(db, 0, 0))
  await vi.waitFor(() => expect(statSync(db.path).size).toBeLessThan(before / 4), { timeout: 10_000 })
  expect(count(db, 'SELECT count(*) FROM net_records')).toBe(1)
})
