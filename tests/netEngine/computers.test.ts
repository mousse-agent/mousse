import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { computerIdOf } from '../../src/mms/identity/computer'
import { EngineComputers } from '../../src/mms/netEngine/computers'
import { EnginePeerStore, type EnginePeerRow } from '../../src/mms/netEngine/store'
import { NetDatabase } from '../../src/mms/net/store/database'
import type { NodeId } from '../../src/shared/net'

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

function profile(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'engine-computers-')))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function database(dir: string): NetDatabase {
  const db = new NetDatabase({ profileDir: dir })
  cleanup.push(() => db.close())
  return db
}
const computer = (n: number) => computerIdOf(Buffer.alloc(32, n))
const row = (endpoint: string): Omit<EnginePeerRow, 'localId' | 'ownEnrollment'> => ({
  endpoint,
  fingerprint: endpoint.slice(0, 8),
  grant: `grant-${endpoint}`,
  name: endpoint,
  state: 'connected',
  pairedAt: 1
})

/** The table as the build before enrollments made it, with one connected pairing in it. */
const OLD_TABLE =
  'CREATE TABLE net_engine_peers(local_id TEXT PRIMARY KEY,endpoint TEXT NOT NULL,fingerprint TEXT NOT NULL,grant TEXT NOT NULL,name TEXT NOT NULL,state TEXT NOT NULL,receipt TEXT,paired_at INTEGER NOT NULL,invitation TEXT,ticket TEXT,arrival TEXT,confirmed TEXT,addresses TEXT,source TEXT,approved TEXT,share TEXT,offered TEXT,ssh TEXT,link TEXT,ways TEXT,one_way TEXT,revoking TEXT,stopped_using TEXT,retired TEXT,phone_bots TEXT) STRICT'

describe('own enrollments', () => {
  it('rows from before enrollments get one each at upgrade, kept across restarts', () => {
    const dir = profile()
    const old = database(dir)
    old.database.exec(OLD_TABLE)
    for (const id of ['nod_00000000000000000000000001', 'nod_00000000000000000000000002'])
      old.database
        .prepare("INSERT INTO net_engine_peers(local_id,endpoint,fingerprint,grant,name,state,paired_at) VALUES(?,?,?,?,?,'connected',1)")
        .run(id, `endpoint-${id}`, 'f', `grant-${id}`, 'old')
    old.close()
    const first = new EnginePeerStore(database(dir)).all().map((r) => r.ownEnrollment)
    expect(first).toHaveLength(2)
    for (const enrollment of first) expect(Buffer.from(enrollment, 'base64url').byteLength).toBe(32)
    expect(new Set(first).size).toBe(2)
    expect(new EnginePeerStore(database(dir)).all().map((r) => r.ownEnrollment)).toEqual(first)
  })

  it('a new row gets its own, never another row’s', () => {
    const peers = new EnginePeerStore(database(profile()))
    const a = peers.add(row('a'.repeat(64)))
    const b = peers.add(row('b'.repeat(64)))
    expect(Buffer.from(a.ownEnrollment, 'base64url').byteLength).toBe(32)
    expect(a.ownEnrollment).not.toBe(b.ownEnrollment)
    expect(peers.get(a.localId)?.ownEnrollment).toBe(a.ownEnrollment)
  })
})

describe('computers.ts', () => {
  it('joins a proven pairing and its computer both ways', () => {
    const peers = new EnginePeerStore(database(profile()))
    const computers = new EngineComputers(peers)
    const a = peers.add(row('a'.repeat(64)))
    expect(computers.computerOf(a.localId)).toBeUndefined()
    expect(computers.pin(a.localId, computer(1))).toBe('pinned')
    expect(computers.pin(a.localId, computer(1))).toBe('same')
    expect(computers.computerOf(a.localId)).toBe(computer(1))
    expect(computers.pairingOf(computer(1))).toBe(a.localId)
  })

  it('keeps one serving row per computer, and a row to the computer that proved it first', () => {
    const peers = new EnginePeerStore(database(profile()))
    const computers = new EngineComputers(peers)
    const a = peers.add(row('a'.repeat(64)))
    const b = peers.add(row('b'.repeat(64)))
    computers.pin(a.localId, computer(1))
    expect(computers.pin(b.localId, computer(1))).toBe('taken')
    expect(computers.computerOf(b.localId)).toBeUndefined()
    expect(computers.pin(a.localId, computer(2))).toBe('changed')
    expect(computers.computerOf(a.localId)).toBe(computer(1))
    // Once the first row is removed, the computer's new pairing may be proven.
    peers.prune(a.localId)
    expect(computers.pairingOf(computer(1))).toBeUndefined()
    expect(computers.pin(b.localId, computer(1))).toBe('pinned')
    expect(computers.pairingOf(computer(1))).toBe(b.localId)
  })

  it('records the row’s local id and endpoint as aliases at its first proof, and they outlive the row', () => {
    const dir = profile()
    const peers = new EnginePeerStore(database(dir))
    const computers = new EngineComputers(peers)
    const a = peers.add(row('a'.repeat(64)))
    computers.pin(a.localId, computer(1))
    peers.prune(a.localId)
    peers.sweep()
    expect(peers.get(a.localId)).toBeUndefined()
    const reopened = new EngineComputers(new EnginePeerStore(database(dir)))
    expect(reopened.aliasOf(a.localId)).toBe(computer(1))
    expect(reopened.aliasOf('a'.repeat(64))).toBe(computer(1))
  })

  it('keeps the first answer for an old id', () => {
    const peers = new EnginePeerStore(database(profile()))
    const computers = new EngineComputers(peers)
    const a = peers.add(row('a'.repeat(64)))
    computers.pin(a.localId, computer(1))
    peers.prune(a.localId)
    // A new pairing from the same endpoint, proven by another computer, does not rewrite the endpoint's alias.
    const b = peers.add(row('a'.repeat(64)))
    expect(computers.pin(b.localId, computer(2))).toBe('pinned')
    expect(computers.aliasOf('a'.repeat(64))).toBe(computer(1))
    expect(computers.aliasOf(b.localId)).toBe(computer(2))
  })

  it('does not pin a row that is no longer serving', () => {
    const peers = new EnginePeerStore(database(profile()))
    const computers = new EngineComputers(peers)
    const a = peers.add(row('a'.repeat(64)))
    peers.prune(a.localId)
    expect(computers.pin(a.localId as NodeId, computer(1))).toBe('not_serving')
    expect(computers.aliasOf(a.localId)).toBeUndefined()
  })
})
