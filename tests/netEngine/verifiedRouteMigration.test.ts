/** Fixture only. There is no application entry point, path argument or profile connection. */
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'
import type { NetDatabase } from '../../src/mms/net/store/database'
import { EnginePeerStore } from '../../src/mms/netEngine/store'
import { EngineComputers } from '../../src/mms/netEngine/computers'
import { computerIdOf } from '../../src/mms/identity/computer'
import { commonAccess } from '../../src/shared/netEngine/verifiedRoutes'
import type { BridgeNodePolicy } from '../../src/shared/net/local'

const direct: BridgeNodePolicy = {
  blocked: false, maxPermissionMode: 'ask', bots: 'full', agentReach: 'all', work: true, editor: false, terminal: true
}
const account: BridgeNodePolicy = {
  blocked: false, maxPermissionMode: 'auto', bots: 'off', agentReach: 'none', work: false, editor: true, terminal: false
}

function fixture(options: { copied?: boolean; unverified?: boolean; explicit?: string[]; blocked?: 'direct' | 'account' } = {}) {
  const db = new DatabaseSync(':memory:')
  onTestFinished(() => db.close())
  function transaction<T>(body: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = body()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  // Use the real pairing schema with a private SQLite connection. The production
  // policy table does not establish which fields a person explicitly picked.
  const peers = new EnginePeerStore({ database: db, transaction, charge: () => {} } as unknown as NetDatabase)
  const computers = new EngineComputers(peers)
  const key = computerIdOf(Buffer.alloc(32, 1))
  const row = { endpoint: 'a'.repeat(64), fingerprint: 'a'.repeat(8), name: 'Studio', state: 'connected' as const }
  const first = peers.add({ ...row, pairedAt: 1, grant: 'direct', addresses: ['tcp://192.0.2.1:7000'] })
  const second = peers.add({
    ...row, endpoint: options.copied ? 'b'.repeat(64) : row.endpoint,
    pairedAt: 2, grant: 'account', source: 'account', computerBinding: 'c'.repeat(64)
  })
  computers.pin(first.localId, key)
  if (!options.unverified)
    peers.update(second.localId, { proofRefused: { reason: 'computer_taken', computer: key, at: 3 } })

  db.exec(`
    CREATE TABLE policies (node TEXT PRIMARY KEY, policy TEXT NOT NULL, explicit INTEGER NOT NULL);
    CREATE TABLE backup AS SELECT * FROM net_engine_peers WHERE 0;
    CREATE TABLE policy_backup AS SELECT * FROM policies WHERE 0;
    CREATE TABLE routes (node TEXT PRIMARY KEY, device TEXT NOT NULL, original TEXT NOT NULL);
  `)
  const save = db.prepare('INSERT INTO policies VALUES (?, ?, ?)')
  save.run(first.localId, JSON.stringify({ ...direct, blocked: options.blocked === 'direct' }), Number(options.explicit?.includes('direct') ?? false))
  save.run(second.localId, JSON.stringify({ ...account, blocked: options.blocked === 'account' }), Number(options.explicit?.includes('account') ?? false))

  const snapshot = () => ({
    peers: db.prepare('SELECT * FROM net_engine_peers ORDER BY local_id').all(),
    policies: db.prepare('SELECT * FROM policies ORDER BY node').all()
  })
  function fold() {
    return transaction(() => {
      const conflicts = computers.conflicts()
      if (conflicts.length !== 1) return false
      const { holder, refused } = conflicts[0]!
      const a = peers.serving(holder)
      const b = peers.serving(refused)
      if (!a || !b || a.state !== 'connected' || b.state !== 'connected' ||
          !EnginePeerStore.keyOf(a.endpoint) || a.endpoint !== b.endpoint ||
          !!a.computerBinding === !!b.computerBinding || a.phoneBots || b.phoneBots ||
          !a.grant || !b.grant || a.grant === b.grant) return false
      if (peers.all().filter(r => r.endpoint === a.endpoint).length !== 2) return false
      const saved = db.prepare('SELECT * FROM policies WHERE node IN (?, ?)').all(holder, refused)
      if (saved.length !== 2) return false
      const chosen = saved.filter(r => r.explicit === 1)
      const policies = saved.map(r => JSON.parse(String(r.policy)) as BridgeNodePolicy)
      const policy = chosen.length === 1
        ? JSON.parse(String(chosen[0]!.policy)) as BridgeNodePolicy
        : commonAccess(policies)
      policy.blocked = policies.some(p => p.blocked)
      db.prepare('INSERT INTO backup SELECT * FROM net_engine_peers WHERE local_id IN (?, ?)').run(holder, refused)
      db.prepare('INSERT INTO policy_backup SELECT * FROM policies WHERE node IN (?, ?)').run(holder, refused)
      for (const route of [a, b]) {
        db.prepare('INSERT INTO routes VALUES (?, ?, ?)').run(route.localId, holder, JSON.stringify(route))
      }
      db.prepare('UPDATE policies SET policy=?, explicit=? WHERE node=?').run(JSON.stringify(policy), Number(chosen.length === 1), holder)
      db.prepare('DELETE FROM policies WHERE node=?').run(refused)
      db.prepare('DELETE FROM net_engine_peers WHERE local_id=?').run(refused)
      return true
    })
  }
  const restore = () => transaction(() => {
    db.exec(`
      INSERT OR REPLACE INTO net_engine_peers SELECT * FROM backup;
      INSERT OR REPLACE INTO policies SELECT * FROM policy_backup;
      DELETE FROM routes;
      DELETE FROM backup;
      DELETE FROM policy_backup;
    `)
  })
  return { db, fold, snapshot, restore }
}

it('folds verified route records once, retains both grants and restores every original column', () => {
  const f = fixture()
  const before = f.snapshot()
  expect(f.fold()).toBe(true)
  expect(f.fold()).toBe(false)
  const after = f.snapshot()
  expect(after.peers).toHaveLength(1)
  expect(after.policies).toHaveLength(1)
  expect(JSON.parse(String(after.policies[0]!.policy))).toEqual({
    ...account, maxPermissionMode: 'ask', editor: false
  })
  const routes = f.db.prepare('SELECT * FROM routes').all()
  const originals = routes.map(r => JSON.parse(String(r.original)))
  expect(originals).toHaveLength(2)
  expect(originals).toEqual(expect.arrayContaining([
    expect.objectContaining({ grant: 'direct', addresses: ['tcp://192.0.2.1:7000'] }),
    expect.objectContaining({ grant: 'account', source: 'account', computerBinding: 'c'.repeat(64) })
  ]))
  expect(routes.every(r => r.device === after.peers[0]!.local_id)).toBe(true)
  f.restore()
  expect(f.snapshot()).toEqual(before)
  for (const table of ['backup', 'policy_backup', 'routes'])
    expect(f.db.prepare(`SELECT * FROM ${table}`).all()).toEqual([])
  expect(f.fold()).toBe(true)
})

it.each([
  { explicit: ['direct'], expected: direct },
  { explicit: ['account'], expected: account },
  { explicit: ['direct', 'account'], expected: { ...account, maxPermissionMode: 'ask', editor: false } },
  { explicit: ['direct'], blocked: 'account' as const, expected: { ...direct, blocked: true } },
  { explicit: ['account'], blocked: 'direct' as const, expected: { ...account, blocked: true } }
])('resolves explicit policy choices without clearing a block ($explicit)', options => {
  const f = fixture(options)
  expect(f.fold()).toBe(true)
  expect(JSON.parse(String(f.snapshot().policies[0]!.policy))).toEqual(options.expected)
})

it.each([{ copied: true }, { unverified: true }])('leaves ambiguous records untouched (%o)', options => {
  const f = fixture(options)
  const before = f.snapshot()
  expect(f.fold()).toBe(false)
  expect(f.snapshot()).toEqual(before)
})

it('rolls back backups, routes and access if the final write fails', () => {
  const f = fixture()
  const before = f.snapshot()
  f.db.exec("CREATE TRIGGER fail BEFORE DELETE ON net_engine_peers BEGIN SELECT RAISE(ABORT, 'fixture fault'); END")
  expect(f.fold).toThrow('fixture fault')
  expect(f.snapshot()).toEqual(before)
  for (const table of ['backup', 'policy_backup', 'routes'])
    expect(f.db.prepare(`SELECT * FROM ${table}`).all()).toEqual([])
})
