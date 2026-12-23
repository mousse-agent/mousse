import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computerIdOf } from '../../src/mms/identity/computer'
import { EngineComputers } from '../../src/mms/netEngine/computers'
import { helloProofPort } from '../../src/mms/netEngine/helloProof'
import { EnginePeerStore, type EnginePeerRow } from '../../src/mms/netEngine/store'
import { verifiedRoutes } from '../../src/shared/netEngine/verifiedRoutes'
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

  it('an upgraded phone is still a phone, and only one whose bots the owner had answered about has them picked', () => {
    const dir = profile()
    const old = database(dir)
    old.database.exec(OLD_TABLE)
    const rows = [['nod_00000000000000000000000001', 'saved'], ['nod_00000000000000000000000002', 'pending'], ['nod_00000000000000000000000003', null]] as const
    for (const [id, phone] of rows)
      old.database
        .prepare("INSERT INTO net_engine_peers(local_id,endpoint,fingerprint,grant,name,state,paired_at,phone_bots) VALUES(?,?,?,?,?,'connected',1,?)")
        .run(id, `endpoint-${id}`, 'f', `grant-${id}`, 'old', phone)
    old.close()
    const read = () => {
      const peers = new EnginePeerStore(database(dir))
      return rows.map(([id]) => peers.get(id as NodeId)).map((row) => [row?.deviceKind, row?.botsPicked])
    }
    const expected = [['phone', true], ['phone', undefined], [undefined, undefined]]
    expect(read()).toEqual(expected)
    expect(read()).toEqual(expected)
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

  it('does not pin a row that is no longer serving', () => {
    const peers = new EnginePeerStore(database(profile()))
    const computers = new EngineComputers(peers)
    const a = peers.add(row('a'.repeat(64)))
    peers.prune(a.localId)
    expect(computers.pin(a.localId as NodeId, computer(1))).toBe('not_serving')
    expect(computers.computerOf(a.localId)).toBeUndefined()
  })
})

describe('replace in one write', () => {
  it('writes no new row when the older pairing it fences no longer serves (removed, or replaced meanwhile)', () => {
    const peers = new EnginePeerStore(database(profile()))
    const removed = peers.add(row('a'.repeat(64)))
    peers.update(removed.localId, { state: 'removed' })
    expect(() => peers.replaceWith(removed.localId, row('a'.repeat(64)))).toThrow()
    const older = peers.add(row('b'.repeat(64)))
    const first = peers.replaceWith(older.localId, row('b'.repeat(64)))
    // A late completion for the same older row: it was replaced already, so a second successor is refused.
    expect(() => peers.replaceWith(older.localId, row('b'.repeat(64)))).toThrow()
    expect(peers.all().filter((item) => item.endpoint === 'b'.repeat(64) && item.state === 'connected').map((item) => item.localId)).toEqual([
      first.localId
    ])
    expect(peers.all().filter((item) => item.endpoint === 'a'.repeat(64)).map((item) => item.state)).toEqual(['removed'])
  })

  it('a hello that proves a computer an older row holds retires that row and pins the new one together', () => {
    const peers = new EnginePeerStore(database(profile()))
    const computers = new EngineComputers(peers)
    const holder = peers.add(row('a'.repeat(64)))
    computers.pin(holder.localId, computer(1))
    const fresh = peers.add(row('b'.repeat(64)))
    const retired: string[] = []
    const port = helloProofPort({
      identity: {} as never,
      peers,
      endpoint: () => undefined,
      holder: {
        mayRetire: () => true,
        retired: (old) => {
          // Only after the write: the holder is fenced and the new row holds the computer.
          expect(peers.get(old.localId)?.state).toBe('replaced')
          expect(computers.computerOf(fresh.localId)).toBe(computer(1))
          retired.push(old.localId)
        }
      }
    })
    // The pin fails inside its write: the holder was not fenced, and nothing follows.
    const transaction = peers.computerTransaction.bind(peers)
    const failing = vi
      .spyOn(peers, 'computerTransaction')
      .mockImplementationOnce((work) =>
        transaction((tx) =>
          work({
            ...tx,
            set: () => {
              throw new Error('disk full')
            }
          })
        )
      )
    expect(() => port.proven(fresh.localId, computer(1))).toThrow('disk full')
    failing.mockRestore()
    expect(peers.get(holder.localId)?.state).toBe('connected')
    expect(computers.pairingOf(computer(1))).toBe(holder.localId)
    expect(retired).toEqual([])

    expect(port.proven(fresh.localId, computer(1))).toBeUndefined()
    expect(retired).toEqual([holder.localId])
    expect(computers.pairingOf(computer(1))).toBe(fresh.localId)
  })

  it('projects saved account and direct grants for a proven endpoint together without retiring either', () => {
    const peers = new EnginePeerStore(database(profile()))
    const computers = new EngineComputers(peers)
    const endpoint = 'a'.repeat(64)
    const direct = peers.add(row(endpoint))
    const account = peers.add({ ...row(endpoint), source: 'account', computerBinding: 'c'.repeat(64), grant: 'account' })
    const port = helloProofPort({ identity: {} as never, peers, endpoint: () => undefined })
    expect(port.proven(direct.localId, computer(1))).toBeUndefined()
    expect(port.proven(account.localId, computer(1))).toBeUndefined()
    expect(peers.connectionPeer(endpoint, account.grant)?.localId).toBe(account.localId)
    expect(peers.connectionPeer(endpoint, direct.grant)?.localId).toBe(direct.localId)
    expect(peers.connectionPeer(endpoint, 'missing')).toBeUndefined()
    expect(peers.connectionPeer(endpoint)?.localId).toBe(direct.localId)
    const rows = peers.all().map(r => ({ node: r.localId, deviceId: peers.deviceKey(r.localId) }))
    const groups = verifiedRoutes(rows, computers.conflicts(), r => r.node === direct.localId)
    expect(groups.size).toBe(1)
    expect(groups.get(direct.localId)?.map(r => r.node)).toEqual([direct.localId, account.localId])
    expect(peers.serving(account.localId)?.grant).toBe('account')
    expect(peers.serving(direct.localId)?.grant).toBe(direct.grant)
  })

  it('a connected holder keeps the computer: the newer hello is refused and nothing is fenced', () => {
    const peers = new EnginePeerStore(database(profile()))
    const computers = new EngineComputers(peers)
    const holder = peers.add(row('a'.repeat(64)))
    computers.pin(holder.localId, computer(1))
    const fresh = peers.add(row('b'.repeat(64)))
    const port = helloProofPort({
      identity: {} as never,
      peers,
      endpoint: () => undefined,
      holder: { mayRetire: () => false, retired: () => expect.unreachable() }
    })
    expect(port.proven(fresh.localId, computer(1))).toBe('computer_taken')
    expect(peers.get(holder.localId)?.state).toBe('connected')
  })
})
