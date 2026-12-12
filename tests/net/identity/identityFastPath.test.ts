import { afterEach, describe, expect, it, vi } from 'vitest'

/** Ed25519 checks and public-key parses that reach Node's crypto, so a test can see repeated work skipped. */
const calls = vi.hoisted(() => ({ verify: 0, createPublicKey: 0 }))
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  return {
    ...actual,
    verify: (...args: unknown[]) => {
      calls.verify++
      return (actual.verify as (...rest: unknown[]) => unknown)(...args)
    },
    createPublicKey: (...args: unknown[]) => {
      calls.createPublicKey++
      return (actual.createPublicKey as (...rest: unknown[]) => unknown)(...args)
    }
  }
})
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileKeyStore, NetIdentityService } from '../../../src/mms/net/identity'
import { signedDocument, verifyDocument } from '../../../src/mms/net/identity/crypto'
import { newId } from '../../../src/shared/net/ids'
import type { EnvelopeAuthor, NodeDelegation, Roster, Signed } from '../../../src/shared/net'
import type { Clock } from '../../../src/mms/net/contracts'
import { NODE_DELEGATION_TTL_MS } from '../../../src/shared/net/limits'

/**
 * Identity checks reuse a frozen snapshot, a per-snapshot history index, parsed keys and passed signature checks.
 * These tests hold that the reuse answers exactly what a cold service answers, never skips a state change, and
 * does skip the repeated work it was added for.
 */
const directories: string[] = [],
  databases: DatabaseSync[] = []
afterEach(() => {
  for (const db of databases.splice(0)) db.close()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function profile(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-fastpath-')))
  directories.push(dir)
  return dir
}
function database(dir: string): DatabaseSync {
  const db = new DatabaseSync(join(dir, 'net', 'net.db'))
  db.exec('PRAGMA journal_mode=WAL')
  databases.push(db)
  return db
}
const start = 1700000000000
function clockAt(time: { now: number }): Clock {
  return { now: () => time.now, monotonic: () => time.now, setTimeout: () => ({ cancel() {} }) }
}
async function authority() {
  const dir = profile(),
    keys = new FileKeyStore(dir),
    time = { now: start },
    clock = clockAt(time)
  await keys.initialize({ asAuthority: true })
  const db = database(dir),
    identity = new NetIdentityService({ database: db, keys, clock })
  await identity.bootstrapAuthority('Authority')
  return { dir, keys, db, identity, time, clock, root: keys.rootKey()! }
}
async function peer(a: Awaited<ReturnType<typeof authority>>) {
  const keys = new FileKeyStore(profile()),
    node = newId('node')
  await keys.initialize({ asAuthority: false })
  a.identity.issueNodeDelegation({ node, keys: keys.nodeKeys(), name: 'Peer', caps: ['read'] })
  const author: EnvelopeAuthor = { user: a.identity.self()!.user, node, keyEpoch: 1 }
  const message = (text: string) => {
    const bytes = Buffer.from(JSON.stringify({ text }))
    return { bytes, signature: keys.signAsNode(bytes) }
  }
  return { node, keys, author, message }
}
/** A follower computer of the authority's user that has adopted its current roster. */
async function member(a: Awaited<ReturnType<typeof authority>>) {
  const dir = profile(),
    keys = new FileKeyStore(dir)
  await keys.initialize({ asAuthority: false })
  const db = database(dir),
    identity = new NetIdentityService({
      database: db,
      keys,
      clock: a.clock,
      self: { user: a.identity.self()!.user, node: newId('node') }
    })
  identity.pinUser(a.identity.self()!.user, a.root)
  return { dir, db, identity }
}
const code = (work: () => unknown): string => {
  try {
    const result = work() as {
      revoked?: boolean
      verifyOnly?: boolean
      changed?: boolean
      state?: string
    }
    return 'state' in result
      ? `ok changed=${result.changed} state=${result.state}`
      : `ok revoked=${result.revoked} verifyOnly=${result.verifyOnly}`
  } catch (error) {
    return (error as { code?: string }).code ?? String(error)
  }
}
const flipped = (bytes: Uint8Array, index: number): Uint8Array => {
  const copy = Buffer.from(bytes)
  copy[index] ^= 1
  return copy
}
/** Data versions another connection sees: it changes only when the identity connection commits. */
const commits = (dir: string): (() => number) => {
  const observer = database(dir)
  return () => Number(observer.prepare('PRAGMA data_version').get()!.data_version)
}

describe('identity checks answered from reused state', () => {
  it('give the same decisions as a cold service, through revocation and expiry', async () => {
    const a = await authority(),
      p = await peer(a),
      nodes = verifyDocument<Roster>(a.identity.roster()!, a.root, 'roster').nodes,
      lease = verifyDocument<NodeDelegation>(nodes[nodes.length - 1]!, a.root, 'nodeDelegation'),
      good = p.message('hello'),
      stranger = { ...p.author, node: newId('node') }
    type Row = [name: string, check: (identity: NetIdentityService) => unknown]
    const rows: Row[] = [
      [
        'current author',
        (i) => i.verifyAuthor(p.author, good.bytes, good.signature, start, 'newWork')
      ],
      [
        'changed signature',
        (i) => i.verifyAuthor(p.author, good.bytes, flipped(good.signature, 3), start, 'newWork')
      ],
      [
        'changed bytes',
        (i) => i.verifyAuthor(p.author, flipped(good.bytes, 3), good.signature, start, 'newWork')
      ],
      [
        'unknown key epoch',
        (i) =>
          i.verifyAuthor({ ...p.author, keyEpoch: 2 }, good.bytes, good.signature, start, 'history')
      ],
      [
        'before the lease',
        (i) => i.verifyAuthor(p.author, good.bytes, good.signature, lease.issuedAt - 1, 'history')
      ],
      [
        'at the lease end',
        (i) => i.verifyAuthor(p.author, good.bytes, good.signature, lease.expiresAt, 'history')
      ],
      [
        'unknown node',
        (i) => i.verifyAuthor(stranger, good.bytes, good.signature, start, 'history')
      ],
      [
        'history record',
        (i) => i.verifyAuthor(p.author, good.bytes, good.signature, start, 'history')
      ]
    ]
    const decide = (identity: NetIdentityService) =>
      rows.map(([name, check]) => [name, code(() => check(identity))])
    /** A service that has seen nothing: its own snapshot, indexes and checked rosters. */
    const cold = () =>
      decide(new NetIdentityService({ database: database(a.dir), keys: a.keys, clock: a.clock }))
    const stages: Record<string, string[]> = {}
    const run = (stage: string) => {
      decide(a.identity)
      const warm = decide(a.identity)
      expect(cold()).toEqual(warm)
      stages[stage] = warm.map(([name, answer]) => `${name}: ${answer}`)
    }
    run('live')
    a.identity.revoke(p.node)
    run('revoked')
    a.time.now = lease.expiresAt
    run('expired')
    expect(stages).toEqual({
      live: [
        'current author: ok revoked=false verifyOnly=false',
        'changed signature: bad_signature',
        'changed bytes: bad_signature',
        'unknown key epoch: bad_delegation',
        'before the lease: bad_delegation',
        'at the lease end: bad_delegation',
        'unknown node: bad_delegation',
        'history record: ok revoked=false verifyOnly=false'
      ],
      revoked: [
        'current author: revoked',
        'changed signature: revoked',
        'changed bytes: revoked',
        'unknown key epoch: bad_delegation',
        'before the lease: bad_delegation',
        'at the lease end: bad_delegation',
        'unknown node: bad_delegation',
        'history record: ok revoked=true verifyOnly=true'
      ],
      expired: [
        'current author: revoked',
        'changed signature: revoked',
        'changed bytes: revoked',
        'unknown key epoch: bad_delegation',
        'before the lease: bad_delegation',
        'at the lease end: bad_delegation',
        'unknown node: bad_delegation',
        'history record: ok revoked=true verifyOnly=true'
      ]
    })
  })

  it('refuse new work under an expired lease and take it again once the lease is renewed', async () => {
    const a = await authority(),
      p = await peer(a),
      good = p.message('hello'),
      newWork = () =>
        code(() =>
          a.identity.verifyAuthor(p.author, good.bytes, good.signature, a.time.now, 'newWork')
        )
    expect(newWork()).toBe('ok revoked=false verifyOnly=false')
    a.time.now = start + NODE_DELEGATION_TTL_MS + 1
    expect(newWork()).toBe('bad_delegation')
    a.identity.renewExpiring()
    expect(newWork()).toBe('ok revoked=false verifyOnly=false')
  })

  it('see a change written by another service on the same connection at the next check', async () => {
    const a = await authority(),
      p = await peer(a),
      good = p.message('hello'),
      check = () =>
        code(() => a.identity.verifyAuthor(p.author, good.bytes, good.signature, start, 'newWork'))
    expect(check()).toBe('ok revoked=false verifyOnly=false')
    // Same connection: SQLite's data_version does not change for it.
    new NetIdentityService({ database: a.db, keys: a.keys, clock: a.clock }).revoke(p.node)
    expect(check()).toBe('revoked')
  })
})

describe('a roster offered again', () => {
  it('is answered without writing the identity checkpoint, while a newer one is written', async () => {
    const a = await authority(),
      m = await member(a),
      committed = commits(m.dir),
      held = a.identity.roster()!
    expect(m.identity.acceptRoster(held, a.root)).toEqual({ changed: true, state: 'ok' })
    const before = committed()
    for (let i = 0; i < 3; i++)
      expect(m.identity.acceptRoster(held, a.root)).toEqual({ changed: false, state: 'ok' })
    expect(committed()).toBe(before)
    // Control: a newer roster is adopted and stored.
    const p = await peer(a)
    expect(m.identity.acceptRoster(a.identity.roster()!, a.root)).toEqual({
      changed: true,
      state: 'ok'
    })
    expect(committed()).not.toBe(before)
    // The older roster is still known and still answers the same, again without a write.
    const after = committed()
    expect(m.identity.acceptRoster(held, a.root)).toEqual({ changed: false, state: 'ok' })
    expect(committed()).toBe(after)
    const good = p.message('hello')
    expect(
      code(() => m.identity.verifyAuthor(p.author, good.bytes, good.signature, start, 'newWork'))
    ).toBe('ok revoked=false verifyOnly=false')
  })

  it('keeps refusing a roster that changes an epoch’s keys, cold or warm', async () => {
    const a = await authority(),
      p = await peer(a),
      other = new FileKeyStore(profile())
    await other.initialize({ asAuthority: false })
    const current = verifyDocument<Roster>(a.identity.roster()!, a.root, 'roster'),
      rekeyed = current.nodes.map((row) => {
        const delegation = verifyDocument<NodeDelegation>(row, a.root, 'nodeDelegation')
        return delegation.subject === p.node
          ? signedDocument({ ...delegation, keys: other.nodeKeys() }, (bytes) =>
              a.keys.signAsRoot(bytes)
            )
          : row
      }),
      forged = signedDocument(
        { ...current, version: current.version + 1, nodes: rekeyed },
        (bytes) => a.keys.signAsRoot(bytes)
      )
    const offer = (identity: NetIdentityService) =>
      code(() => identity.acceptRoster(forged, a.root))
    expect(offer(a.identity)).toBe('bad_delegation')
    expect(offer(a.identity)).toBe('bad_delegation')
    expect(
      offer(new NetIdentityService({ database: database(a.dir), keys: a.keys, clock: a.clock }))
    ).toBe('bad_delegation')
  })

  it('that equivocates stays a conflict on every offer, written once', async () => {
    const a = await authority(),
      p = await peer(a),
      m = await member(a),
      committed = commits(m.dir)
    m.identity.acceptRoster(a.identity.roster()!, a.root)
    const current = verifyDocument<Roster>(a.identity.roster()!, a.root, 'roster'),
      rival: Signed = signedDocument(
        { ...current, lineage: Buffer.alloc(16, 7).toString('base64url') },
        (bytes) => a.keys.signAsRoot(bytes)
      )
    expect(m.identity.acceptRoster(rival, a.root)).toEqual({ changed: true, state: 'conflict' })
    // The held roster offered again is recorded as the other side of the conflict: one more write.
    expect(m.identity.acceptRoster(a.identity.roster()!, a.root)).toEqual({
      changed: false,
      state: 'conflict'
    })
    const after = committed()
    for (const offered of [rival, a.identity.roster()!, rival])
      expect(m.identity.acceptRoster(offered, a.root)).toEqual({
        changed: false,
        state: 'conflict'
      })
    expect(committed()).toBe(after)
    const good = p.message('hello')
    expect(
      code(() => m.identity.verifyAuthor(p.author, good.bytes, good.signature, start, 'newWork'))
    ).toBe('roster_conflict')
  })
})

describe('repeated record checks', () => {
  it('parse no keys again and check each distinct message once', async () => {
    const a = await authority(),
      p = await peer(a),
      messages = Array.from({ length: 5 }, (_, i) => p.message(`message ${i}`))
    const first = p.message('warm-up')
    a.identity.verifyAuthor(p.author, first.bytes, first.signature, start, 'history')
    const keys = calls.createPublicKey,
      checks = calls.verify
    for (const { bytes, signature } of messages) {
      a.identity.verifyAuthor(p.author, bytes, signature, start, 'newWork')
      a.identity.historicalRosterFor(p.author, start)
    }
    expect([calls.createPublicKey - keys, calls.verify - checks]).toEqual([0, messages.length])
    // The same records read again (a reader after the session that received them) cost no signature check.
    for (const { bytes, signature } of messages)
      a.identity.verifyAuthor(p.author, bytes, signature, start, 'history')
    expect(calls.verify - checks).toBe(messages.length)
  })
})
