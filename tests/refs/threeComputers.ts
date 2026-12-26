/**
 * Three in-process computers that prove themselves to each other with real hellos (`docs/plans/computer-ids.md`):
 * A, B and C, each with its own computer key, peer store and `EngineComputers`. Shared by the reference tests.
 */
import { cpSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach } from 'vitest'
import { ComputerIdentity } from '../../src/mms/identity/computer'
import { NetDatabase } from '../../src/mms/net/store/database'
import { EngineComputers } from '../../src/mms/netEngine/computers'
import { helloProofPort } from '../../src/mms/netEngine/helloProof'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { EngineHost } from '../../src/mms/netEngine/session/host'
import { EnginePeerStore } from '../../src/mms/netEngine/store'
import type { NodeId } from '../../src/shared/net'
import type { ComputerId } from '../../src/shared/ref'
import { fakeLink } from '../netEngine/fakeLink'

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

export interface Computer {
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

export function computer(name: string, endpoint: string, options: { copyOf?: Computer } = {}): Computer {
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
export function pairRows(a: Computer, b: Computer): void {
  a.rows.set(b.name, a.peers.add({ endpoint: b.endpoint, fingerprint: 'f', grant: `g-${b.name}`, name: `${b.name} row`, state: 'connected', pairedAt: Date.now() }).localId)
  b.rows.set(a.name, b.peers.add({ endpoint: a.endpoint, fingerprint: 'f', grant: `g-${a.name}`, name: `${a.name} row`, state: 'connected', pairedAt: Date.now() }).localId)
}

/** The caller dials the owner and says its proven hello, as `EngineSessions.attach` does; both sides pin and remember. */
export async function hello(caller: Computer, owner: Computer, ownerRow = owner.rows.get(caller.name)!): Promise<void> {
  const link = fakeLink({
    ownerOnCaller: caller.rows.get(owner.name)!,
    callerOnOwner: ownerRow,
    grant: '1',
    endpoint: caller.endpoint,
    ownerEndpoint: owner.endpoint
  })
  new EngineHost(link.inbound, {
    gate: () => undefined,
    allowed: () => ({ level: 'full', isMe: true }),
    check: () => undefined,
    caller: () => ({ source: 'engine', node: ownerRow, grant: '1' }) as never,
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => `${owner.name} desk`,
    proof: helloProofPort({ identity: owner.identity, peers: owner.peers, endpoint: () => owner.endpoint })
  } as never)
  const client = new EngineClient(link.outbound, {
    proof: helloProofPort({ identity: caller.identity, peers: caller.peers, endpoint: () => caller.endpoint })
  })
  try {
    await client.hello(`${caller.name} desk`)
  } finally {
    link.cut()
  }
}

/** A, B and C, all proven to each other but C to B: C has never been paired with B. */
export async function three() {
  const a = computer('A', 'a'.repeat(64)),
    b = computer('B', 'b'.repeat(64)),
    c = computer('C', 'c'.repeat(64))
  pairRows(a, b)
  pairRows(a, c)
  await hello(b, a)
  await hello(c, a)
  return { a, b, c }
}
