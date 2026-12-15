/**
 * `resolve(ref)` and `known_computers` (`docs/plans/computer-ids.md`, "Honest failures", rule 9, flows 2, 7 and 12),
 * across three in-process computers that prove themselves to each other with real hellos: a reference written on A,
 * stored on B as text, opened on C.
 */
import { cpSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ComputerIdentity } from '../../src/mms/identity/computer'
import { NetDatabase } from '../../src/mms/net/store/database'
import { EngineComputers } from '../../src/mms/netEngine/computers'
import { helloProofPort } from '../../src/mms/netEngine/helloProof'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { EngineHost } from '../../src/mms/netEngine/session/host'
import { EnginePeerStore } from '../../src/mms/netEngine/store'
import type { NodeId } from '../../src/shared/net'
import { formatRef, parseRef, type ComputerId } from '../../src/shared/ref'
import { fakeLink } from '../netEngine/fakeLink'

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

interface Computer {
  name: string
  endpoint: string
  dir: string
  db: NetDatabase
  identity: ComputerIdentity
  peers: EnginePeerStore
  computers: EngineComputers
  /** This computer's row for each other one, by its name. */
  rows: Map<string, NodeId>
  id: ComputerId
}

function computer(name: string, endpoint: string, options: { copyOf?: Computer } = {}): Computer {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `resolve-${name}-`)))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  // A copied profile is the same computer: its key comes along.
  if (options.copyOf) cpSync(join(options.copyOf.dir, 'computer-identity'), join(dir, 'computer-identity'), { recursive: true })
  const db = new NetDatabase({ profileDir: dir })
  cleanup.push(() => db.close())
  const peers = new EnginePeerStore(db)
  const identity = new ComputerIdentity({ profileDir: dir })
  return { name, endpoint, dir, db, identity, peers, computers: new EngineComputers(peers), rows: new Map(), id: identity.id()! }
}

/** Pairs two computers: each gets a connected row for the other (as a ceremony leaves them), unproven yet. */
function pairRows(a: Computer, b: Computer): void {
  a.rows.set(b.name, a.peers.add({ endpoint: b.endpoint, fingerprint: 'f', grant: `g-${b.name}`, name: `${b.name} row`, state: 'connected', pairedAt: Date.now() }).localId)
  b.rows.set(a.name, b.peers.add({ endpoint: a.endpoint, fingerprint: 'f', grant: `g-${a.name}`, name: `${a.name} row`, state: 'connected', pairedAt: Date.now() }).localId)
}

/** The caller dials the owner and says its proven hello, as `EngineSessions.attach` does; both sides pin and remember. */
async function hello(caller: Computer, owner: Computer, ownerRow = owner.rows.get(caller.name)!): Promise<void> {
  const link = fakeLink({
    ownerOnCaller: caller.rows.get(owner.name)!,
    callerOnOwner: ownerRow,
    grant: '1',
    endpoint: caller.endpoint,
    ownerEndpoint: owner.endpoint
  })
  new EngineHost(link.inbound, {
    caller: () => ({ source: 'engine', node: ownerRow, grant: '1' }) as never,
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => `${owner.name} desk`,
    proof: helloProofPort({ identity: owner.identity, peers: owner.peers, endpoint: () => owner.endpoint })
  } as never)
  const client = new EngineClient(link.outbound, {
    store: {} as never,
    verify: () => undefined,
    proof: helloProofPort({ identity: caller.identity, peers: caller.peers, endpoint: () => caller.endpoint })
  })
  try {
    await client.hello(`${caller.name} desk`)
  } finally {
    link.cut()
  }
}

/** A, B and C, all proven to each other but C to B: C has never been paired with B. */
async function three() {
  const a = computer('A', 'a'.repeat(64)),
    b = computer('B', 'b'.repeat(64)),
    c = computer('C', 'c'.repeat(64))
  pairRows(a, b)
  pairRows(a, c)
  await hello(b, a)
  await hello(c, a)
  return { a, b, c }
}

const online = () => true

describe('a reference written on A, stored on B, opened on C', () => {
  it('opens on A itself, and through each computer’s own pairing with A elsewhere', async () => {
    const { a, b, c } = await three()
    // Written on A: a thread there, as an absolute reference.
    const written = formatRef({ computer: a.id, id: 'thread-1' })
    // Stored on B as text (a message), and read back on C as the same bytes.
    const stored: string = `See ${written}`
    const opened = parseRef(stored.slice(4))!
    expect(opened).toEqual({ computer: a.id, id: 'thread-1' })
    expect(a.computers.resolve(opened, { self: a.id, online })).toEqual({ outcome: 'here' })
    expect(b.computers.resolve(opened, { self: b.id, online })).toEqual({ outcome: 'pairing', pairing: b.rows.get('A') })
    expect(c.computers.resolve(opened, { self: c.id, online })).toEqual({ outcome: 'pairing', pairing: c.rows.get('A') })
  })

  it('a reference to B opened on C, which was never paired with B: "not connected" comes from the pairing join', async () => {
    const { b, c } = await three()
    expect(c.computers.resolve({ computer: b.id, id: 'thread-2' }, { self: c.id, online })).toEqual({
      outcome: 'failed',
      reason: 'unknown_computer',
      sentence: "This is on a computer this device isn't connected to."
    })
  })
})

describe('every outcome’s sentence', () => {
  it('names the computer as its proven hello did', async () => {
    const { a, c } = await three()
    const ref = { computer: a.id, id: 'thread-1' }
    expect(c.computers.known(a.id)?.name).toBe('A desk')
    expect(a.computers.known(c.id)?.name).toBe('C desk')

    // Deleted here: a thread of this computer's own that is gone.
    expect(a.computers.resolve(ref, { self: a.id, online, deletedHere: () => true })).toEqual({
      outcome: 'failed',
      reason: 'deleted_here',
      sentence: 'This thread was deleted.'
    })
    // Offline: the pairing is there and cannot be called now.
    expect(c.computers.resolve(ref, { self: c.id, online: () => false })).toEqual({
      outcome: 'failed',
      reason: 'offline',
      sentence: 'A desk is offline.'
    })
    // The owner answered not_found: absent, private and no access all answer the same.
    expect(c.computers.notFound(a.id)).toEqual({
      outcome: 'failed',
      reason: 'not_found',
      sentence: "Deleted, or A desk doesn't share it with this device."
    })
    // Needs pairing: this computer's key was replaced, so the pairing never serves again.
    await new Promise((resolve) => setTimeout(resolve, 5))
    c.peers.retireForNewKey(Date.now())
    expect(c.computers.resolve(ref, { self: c.id, online })).toEqual({
      outcome: 'failed',
      reason: 'needs_pairing',
      sentence: 'A desk needs to be paired again.'
    })
  })

  it('removed: the pairing is pruned and swept, and the known name stays (flow 7)', async () => {
    const { a, c } = await three()
    const ref = { computer: a.id, id: 'thread-1' }
    c.peers.prune(c.rows.get('A')!)
    c.peers.sweep()
    expect(c.peers.get(c.rows.get('A')!)).toBeUndefined()
    expect(c.computers.resolve(ref, { self: c.id, online })).toEqual({
      outcome: 'failed',
      reason: 'removed',
      sentence: 'A desk was removed from this device.'
    })
    // The name survives a restart too, for display; it never routes.
    const reopened = new EngineComputers(new EnginePeerStore(c.db))
    expect(reopened.known(a.id)?.name).toBe('A desk')
    expect(reopened.pairingOf(a.id)).toBeUndefined()
    // A new pairing proves the same id: the reference opens again through it. (A's side retires its old row for C, as
    // slice 5's re-pair does, so the new row may prove C.)
    a.peers.prune(a.rows.get('C')!)
    pairRows(a, c)
    await hello(c, a)
    expect(c.computers.resolve(ref, { self: c.id, online })).toEqual({ outcome: 'pairing', pairing: c.rows.get('A') })
  })
})

describe('one computer id proven from two endpoints', () => {
  it('the newer binding is not used, and Devices is told', async () => {
    const { a, c } = await three()
    // A copy of A's profile on another endpoint, paired with C as a new device.
    const copy = computer('A2', 'd'.repeat(64), { copyOf: a })
    expect(copy.id).toBe(a.id)
    pairRows(copy, c)
    await expect(hello(copy, c)).rejects.toMatchObject({ code: 'peer_key_mismatch', details: { reason: 'computer_taken' } })
    // C keeps using its first pairing for A; the copy's row is not bound to A.
    expect(c.computers.pairingOf(a.id)).toBe(c.rows.get('A'))
    expect(c.computers.computerOf(c.rows.get('A2')!)).toBeUndefined()
    expect(c.computers.resolve({ computer: a.id, id: 'thread-1' }, { self: c.id, online })).toEqual({
      outcome: 'pairing',
      pairing: c.rows.get('A')
    })
    expect(c.computers.conflicts()).toEqual([
      { computer: a.id, name: 'A desk', holder: c.rows.get('A'), refused: c.rows.get('A2'), at: expect.any(Number) }
    ])
  })
})

describe('rows of one computer across a key replacement and a re-pair (review findings)', () => {
  it('a copy refused before this computer’s key was replaced is no conflict once only the original pairs again (R1)', async () => {
    const { a, c } = await three()
    const copy = computer('A2', 'd'.repeat(64), { copyOf: a })
    pairRows(copy, c)
    await expect(hello(copy, c)).rejects.toMatchObject({ details: { reason: 'computer_taken' } })
    expect(c.computers.conflicts()).toHaveLength(1)
    // C's network key is replaced: every pairing it had is retired. Only the original A pairs with it again.
    c.peers.retireForNewKey(Date.now() - 1000)
    a.peers.prune(a.rows.get('C')!)
    pairRows(a, c)
    await hello(c, a)
    expect(c.computers.pairingOf(a.id)).toBe(c.rows.get('A'))
    expect(c.computers.conflicts()).toEqual([])
  })

  it('a computer proven before known_computers existed and removed before its next hello keeps its name (R2)', async () => {
    const a = computer('A', 'a'.repeat(64)),
      c = computer('C', 'c'.repeat(64))
    pairRows(a, c)
    // As a store from before the table left it: the pairing is pinned, and nothing is known of the computer.
    c.computers.pin(c.rows.get('A')!, a.id)
    c.db.database.exec('DELETE FROM known_computers')
    // The upgrade opens the store again; then the computer is removed while offline, and swept at the next start.
    const upgraded = new EnginePeerStore(c.db)
    upgraded.prune(c.rows.get('A')!)
    upgraded.sweep()
    expect(new EngineComputers(upgraded).resolve({ computer: a.id, id: 'thread-1' }, { self: c.id, online })).toEqual({
      outcome: 'failed',
      reason: 'removed',
      sentence: 'A row was removed from this device.'
    })
  })

  it('a pairing made again after a key replacement, proven and then removed, is removed, not needing pairing (R3)', async () => {
    const { a, c } = await three()
    const ref = { computer: a.id, id: 'thread-1' }
    // The key is replaced after the last proof, as it is: the retirement is the newest thing known of the pairing.
    await new Promise((resolve) => setTimeout(resolve, 5))
    c.peers.retireForNewKey(Date.now())
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(c.computers.resolve(ref, { self: c.id, online })).toMatchObject({ reason: 'needs_pairing' })
    a.peers.prune(a.rows.get('C')!)
    pairRows(a, c)
    await hello(c, a)
    c.peers.prune(c.rows.get('A')!)
    expect(c.computers.resolve(ref, { self: c.id, online })).toMatchObject({ reason: 'removed', sentence: 'A desk was removed from this device.' })
    // Still so once the startup sweep has taken the newer row.
    c.peers.sweep()
    expect(c.computers.resolve(ref, { self: c.id, online })).toMatchObject({ reason: 'removed' })
  })
})

describe('a conflict its holder resolves (review of the Devices UI)', () => {
  it('the computer that held the id starts as a new one: its old pin claims the old id no more (R3)', async () => {
    const { a, c } = await three()
    const copy = computer('A2', 'd'.repeat(64), { copyOf: a })
    pairRows(copy, c)
    await expect(hello(copy, c)).rejects.toMatchObject({ details: { reason: 'computer_taken' } })
    expect(c.computers.conflicts()).toHaveLength(1)
    // As the row advises, the original starts as a new computer, and says hello to C with its new id.
    a.identity.reset()
    await expect(hello(a, c)).rejects.toMatchObject({ details: { reason: 'computer_changed' } })
    expect(c.computers.conflicts()).toEqual([])
  })
})
