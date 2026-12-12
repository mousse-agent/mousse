import { afterEach, describe, expect, it, vi } from 'vitest'

/** Every Ed25519 check that reaches Node's crypto, so a test can see a repeated check skipped. */
const signatureChecks = vi.hoisted(() => ({ count: 0 }))
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  const verify = (...args: unknown[]) => {
    signatureChecks.count++
    return (actual.verify as (...rest: unknown[]) => unknown)(...args)
  }
  return { ...actual, verify }
})
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileKeyStore, NetIdentityService } from '../../../src/mms/net/identity'
import {
  BoundedResults,
  signedDocument,
  verifyDocument
} from '../../../src/mms/net/identity/crypto'
import type { IdentityTransactionCoordinator } from '../../../src/mms/net/identity/NetIdentityService'
import { newId } from '../../../src/shared/net/ids'
import type { NodeDelegation, Roster, Signed } from '../../../src/shared/net'
import type { Clock } from '../../../src/mms/net/contracts'

/**
 * Every message re-checks the stored roster, so identical verifications are reused. These tests hold the security
 * side of that: reuse never answers for different input, never outlives a roster change, and never shares objects.
 */
const directories: string[] = [],
  databases: DatabaseSync[] = []
afterEach(() => {
  for (const db of databases.splice(0)) db.close()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function profile(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-verified-')))
  directories.push(dir)
  return dir
}
function database(dir: string): DatabaseSync {
  const db = new DatabaseSync(join(dir, 'net', 'net.db'))
  db.exec('PRAGMA journal_mode=WAL')
  databases.push(db)
  return db
}
const clock: Clock = {
  now: () => 1700000000000,
  monotonic: () => 1700000000000,
  setTimeout: () => ({ cancel() {} })
}
async function authority(coordinator?: (db: DatabaseSync) => IdentityTransactionCoordinator) {
  const dir = profile(),
    keys = new FileKeyStore(dir)
  await keys.initialize({ asAuthority: true })
  const db = database(dir),
    identity = new NetIdentityService({ database: db, keys, clock, coordinator: coordinator?.(db) })
  const roster = await identity.bootstrapAuthority('Authority')
  return { dir, keys, db, identity, roster, root: keys.rootKey()! }
}
/** A second computer delegated by the authority, which can sign as itself. */
async function peer(a: Awaited<ReturnType<typeof authority>>) {
  const keys = new FileKeyStore(profile()),
    node = newId('node')
  await keys.initialize({ asAuthority: false })
  a.identity.issueNodeDelegation({ node, keys: keys.nodeKeys(), name: 'Peer', caps: ['read'] })
  const bytes = Buffer.from('{"message":"from the peer"}')
  return {
    node,
    keys,
    bytes,
    signature: keys.signAsNode(bytes),
    author: { user: a.identity.self()!.user, node, keyEpoch: 1 }
  }
}
const flipped = (base64: string, index: number): string => {
  const bytes = Buffer.from(base64, 'base64url')
  bytes[index] ^= 1
  return bytes.toString('base64url')
}
const code = (work: () => unknown): string | undefined => {
  try {
    work()
    return undefined
  } catch (error) {
    return (error as { code?: string }).code
  }
}

describe('a document already verified once', () => {
  it('is still refused when any byte, the key or the kind differs', async () => {
    const a = await authority(),
      delegation = verifyDocument<Roster>(a.roster, a.root, 'roster').nodes[0],
      otherKey = a.keys.nodeKeys().sign
    // Each original passes first, so the refusals below are asked after a stored success.
    verifyDocument(a.roster, a.root, 'roster')
    verifyDocument(delegation, a.root, 'nodeDelegation')
    const rows: [string, () => unknown, string][] = [
      [
        'a changed payload byte',
        () =>
          verifyDocument({ ...a.roster, payload: flipped(a.roster.payload, 5) }, a.root, 'roster'),
        'bad_signature'
      ],
      [
        'a changed signature byte',
        () => verifyDocument({ ...a.roster, sig: flipped(a.roster.sig, 5) }, a.root, 'roster'),
        'bad_signature'
      ],
      ['another key', () => verifyDocument(a.roster, otherKey, 'roster'), 'bad_signature'],
      ['another key, no kind', () => verifyDocument(a.roster, otherKey), 'bad_signature'],
      ['another kind', () => verifyDocument(a.roster, a.root, 'nodeDelegation'), 'bad_delegation'],
      [
        'a delegation read as a bot',
        () => verifyDocument(delegation, a.root, 'botDelegation'),
        'bad_delegation'
      ],
      [
        'an extra wrapper field',
        () => verifyDocument({ ...a.roster, extra: 1 } as Signed, a.root, 'roster'),
        'bad_request'
      ]
    ]
    for (const [name, work, expected] of rows) expect([name, code(work)]).toEqual([name, expected])
    expect(code(() => verifyDocument(a.roster, a.root, 'roster'))).toBeUndefined()
  })

  it('does not vouch for another roster signed by the same root', async () => {
    const a = await authority(),
      original = a.identity.verifySigned<Roster>(a.roster, a.root),
      own = a.identity.verifySigned<NodeDelegation>(original.nodes[0], a.root)
    // Correctly signed, but its only computer belongs to another user.
    const foreign = signedDocument({ ...own, owner: newId('user') }, (bytes) =>
        a.keys.signAsRoot(bytes)
      ),
      successor = signedDocument({ ...original, version: 2, nodes: [foreign] }, (bytes) =>
        a.keys.signAsRoot(bytes)
      )
    // The current roster has just passed every check.
    expect(a.identity.acceptRoster(a.roster, a.root).state).toBe('ok')
    expect(code(() => a.identity.acceptRoster(successor, a.root))).toBe('bad_delegation')
    expect(a.identity.roster()).toEqual(a.roster)
  })

  it('comes back as a fresh copy, so changing one result does not change the next', async () => {
    const a = await authority(),
      first = verifyDocument<Roster>(a.roster, a.root, 'roster'),
      pristine = JSON.stringify(first)
    first.version = 99
    // A nested document too: the copy is deep, not a fresh array of the cache's own objects.
    first.nodes[0]!.sig = flipped(first.nodes[0]!.sig, 5)
    first.nodes.push(first.nodes[0]!)
    const second = verifyDocument<Roster>(a.roster, a.root, 'roster')
    expect(JSON.stringify(second)).toBe(pristine)
    second.authorityNode = newId('node')
    expect(JSON.stringify(a.identity.verifySigned<Roster>(a.roster, a.root))).toBe(pristine)
    // Parsed documents keep the parser's null-prototype objects.
    expect(Object.getPrototypeOf(second)).toBeNull()
  })
})

describe('messages from a computer whose roster is unchanged', () => {
  it('check only their own signature, not the roster and its delegations again', async () => {
    const a = await authority(),
      p = await peer(a)
    a.identity.verifyAuthor(p.author, p.bytes, p.signature, clock.now(), 'newWork')
    const before = signatureChecks.count
    for (let i = 0; i < 5; i++) {
      const bytes = Buffer.from(`{"message":${i}}`)
      expect(
        a.identity.verifyAuthor(p.author, bytes, p.keys.signAsNode(bytes), clock.now(), 'newWork')
          .revoked
      ).toBe(false)
    }
    expect(signatureChecks.count - before).toBe(5)
  })

  it('check the same message once, however often it is read', async () => {
    const a = await authority(),
      p = await peer(a)
    a.identity.verifyAuthor(p.author, p.bytes, p.signature, clock.now(), 'newWork')
    const before = signatureChecks.count
    for (let i = 0; i < 5; i++)
      expect(
        a.identity.verifyAuthor(p.author, p.bytes, p.signature, clock.now(), 'history').revoked
      ).toBe(false)
    expect(signatureChecks.count - before).toBe(0)
  })
})

describe('a newer roster', () => {
  it('takes effect at once on a computer that verified the old one many times', async () => {
    const a = await authority(),
      p = await peer(a),
      dir = profile(),
      keys = new FileKeyStore(dir)
    await keys.initialize({ asAuthority: false })
    const member = new NetIdentityService({
      database: database(dir),
      keys,
      clock,
      self: { user: a.identity.self()!.user, node: newId('node') }
    })
    member.pinUser(p.author.user, a.root)
    member.acceptRoster(a.identity.roster()!, a.root)
    const view = () =>
      member.verifySigned<Roster>(member.roster()!, member.pinnedRootKey(p.author.user)!)
    for (let i = 0; i < 3; i++) {
      expect(
        member.verifyAuthor(p.author, p.bytes, p.signature, clock.now(), 'newWork').revoked
      ).toBe(false)
      expect(view().revoked).toEqual([])
    }
    a.identity.revoke(p.node)
    member.acceptRoster(a.identity.roster()!, a.root)
    expect(
      code(() => member.verifyAuthor(p.author, p.bytes, p.signature, clock.now(), 'newWork'))
    ).toBe('revoked')
    expect(view().revoked.map((row) => row.subject)).toEqual([p.node])
    expect(
      view().nodes.map((row) => member.verifySigned<NodeDelegation>(row, a.root).subject)
    ).not.toContain(p.node)
  })

  it('written through another connection to the same profile is seen by the next check', async () => {
    const a = await authority(),
      p = await peer(a),
      other = new NetIdentityService({ database: database(a.dir), keys: a.keys, clock })
    expect(
      a.identity.verifyAuthor(p.author, p.bytes, p.signature, clock.now(), 'newWork').revoked
    ).toBe(false)
    other.revoke(p.node)
    expect(
      code(() => a.identity.verifyAuthor(p.author, p.bytes, p.signature, clock.now(), 'newWork'))
    ).toBe('revoked')
  })

  it('that failed to commit leaves the stored roster in effect', async () => {
    let failCommit = false
    const a = await authority((db) => ({
        transaction(work) {
          db.exec('BEGIN IMMEDIATE')
          try {
            const result = work()
            if (failCommit) throw new Error('Disk full.')
            db.exec('COMMIT')
            return result
          } catch (cause) {
            db.exec('ROLLBACK')
            throw cause
          }
        },
        afterCommit: (callback) => callback()
      })),
      identity = a.identity,
      p = await peer(a),
      before = identity.roster()!
    failCommit = true
    expect(() => identity.revoke(p.node)).toThrow('Disk full.')
    failCommit = false
    expect(identity.roster()).toEqual(before)
    expect(
      identity.verifyAuthor(p.author, p.bytes, p.signature, clock.now(), 'newWork').revoked
    ).toBe(false)
  })
})

describe('BoundedResults', () => {
  it('keeps at most its entry and size limits, dropping the least recently used', () => {
    const results = new BoundedResults<number>(2, 10)
    results.set('a', 1)
    results.set('b', 2)
    results.get('a')
    results.set('c', 3)
    expect(['a', 'b', 'c'].filter((key) => results.has(key))).toEqual(['a', 'c'])
    results.set('d'.repeat(10), 4)
    expect(results.size).toBe(1)
    expect(results.has('d'.repeat(10))).toBe(true)
    results.set('x'.repeat(11), 5)
    expect(results.has('x'.repeat(11))).toBe(false)
  })
})
