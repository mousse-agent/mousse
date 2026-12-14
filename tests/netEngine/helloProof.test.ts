/**
 * The computer proof in `mousse.hello` between two in-process computers (`docs/plans/computer-ids.md`, "Proving an id:
 * the hello"). Each has its own profile: a computer key, a `net.db` with its row for the other, and the real proof port.
 * The caller dials the owner over a fake link that reports both endpoints, as the helper does.
 */
import { cpSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ComputerIdentity } from '../../src/mms/identity/computer'
import { NetDatabase } from '../../src/mms/net/store/database'
import { EngineComputers } from '../../src/mms/netEngine/computers'
import { newChallenge, proofTranscript, type HelloProofPort } from '../../src/mms/netEngine/computerProof'
import { helloProofPort } from '../../src/mms/netEngine/helloProof'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { EngineHost } from '../../src/mms/netEngine/session/host'
import type { EngineMessage } from '../../src/mms/netEngine/session/frame'
import { Channel, type EngineConnection } from '../../src/mms/netEngine/session/transport'
import { EnginePeerStore } from '../../src/mms/netEngine/store'
import type { NodeId } from '../../src/shared/net'
import { fakeLink, type CrossedMessage } from './fakeLink'

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

const CALLER_ENDPOINT = 'a'.repeat(64)
const OWNER_ENDPOINT = 'b'.repeat(64)

/** The table as the build before enrollments made it. */
const OLD_TABLE =
  'CREATE TABLE net_engine_peers(local_id TEXT PRIMARY KEY,endpoint TEXT NOT NULL,fingerprint TEXT NOT NULL,grant TEXT NOT NULL,name TEXT NOT NULL,state TEXT NOT NULL,receipt TEXT,paired_at INTEGER NOT NULL,invitation TEXT,ticket TEXT,arrival TEXT,confirmed TEXT,addresses TEXT,source TEXT,approved TEXT,share TEXT,offered TEXT,ssh TEXT,link TEXT,ways TEXT,one_way TEXT,revoking TEXT,stopped_using TEXT,retired TEXT,phone_bots TEXT) STRICT'

interface Computer {
  dir: string
  identity: ComputerIdentity
  peers: EnginePeerStore
  computers: EngineComputers
  proof: HelloProofPort
  /** This computer's row for the other one. */
  row: NodeId
}

/** One computer: its profile, key, store with a connected row for the other computer, and the proof port. */
function computer(options: { own: string; other: string; upgraded?: boolean; copyOf?: string }): Computer {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hello-proof-')))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  // A copied profile is the same computer: its key comes along.
  if (options.copyOf) cpSync(join(options.copyOf, 'computer-identity'), join(dir, 'computer-identity'), { recursive: true })
  const db = new NetDatabase({ profileDir: dir })
  cleanup.push(() => db.close())
  let row: NodeId
  if (options.upgraded) {
    // A pairing made by a build from before enrollments and proofs.
    row = 'nod_0000000000000000000000000a' as NodeId
    db.database.exec(OLD_TABLE)
    db.database
      .prepare("INSERT INTO net_engine_peers(local_id,endpoint,fingerprint,grant,name,state,paired_at) VALUES(?,?,'f','1','other','connected',1)")
      .run(row, options.other)
  }
  const peers = new EnginePeerStore(db)
  if (!options.upgraded)
    row = peers.add({ endpoint: options.other, fingerprint: 'f', grant: '1', name: 'other', state: 'connected', pairedAt: 1 }).localId
  const identity = new ComputerIdentity({ profileDir: dir })
  return {
    dir,
    identity,
    peers,
    computers: new EngineComputers(peers),
    proof: helloProofPort({ identity, peers, endpoint: () => options.own }),
    row: row!
  }
}

/** The owner serving its connection from the caller: a call answers `{ ok }` once it gets past the gate. */
function serve(owner: Computer, inbound: EngineConnection, proof: HelloProofPort | null) {
  const dispatched: string[] = []
  const host = new EngineHost(inbound, {
    caller: () => ({ source: 'engine', node: owner.row, grant: '1' }) as never,
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Owner',
    assertReadable: () => undefined,
    store: {} as never,
    rpc: {
      dispatch: async (method: string) => {
        dispatched.push(method)
        return { ok: method }
      },
      result: async () => null,
      cancel: async () => undefined
    } as never,
    access: { open: () => undefined, message: () => undefined },
    pairback: async () => undefined,
    ...(proof ? { proof } : {})
  } as never)
  return { host, dispatched }
}

function connect(caller: Computer, owner: Computer, options: { ownerEndpoint?: string; ownerProof?: HelloProofPort | null } = {}) {
  const crossed: CrossedMessage[] = []
  const link = fakeLink({
    ownerOnCaller: caller.row,
    callerOnOwner: owner.row,
    grant: '1',
    endpoint: CALLER_ENDPOINT,
    ownerEndpoint: options.ownerEndpoint ?? OWNER_ENDPOINT,
    crossed
  })
  const served = serve(owner, link.inbound, options.ownerProof === null ? null : (options.ownerProof ?? owner.proof))
  return { link, crossed, ...served }
}

function pair(options: { upgraded?: boolean } = {}) {
  const caller = computer({ own: CALLER_ENDPOINT, other: OWNER_ENDPOINT, ...options })
  const owner = computer({ own: OWNER_ENDPOINT, other: CALLER_ENDPOINT, ...options })
  return { caller, owner }
}

const call = (client: EngineClient) => client.rpc('pullRequests.list', {}, { id: `rpc_${'0'.repeat(26)}` as never, deadlineMs: 5_000 })

/** Opens a raw stream from the caller with one message, and answers the first thing that comes back. */
function raw(connection: EngineConnection, label: 'mousse.hello' | 'mousse.rpc', header: EngineMessage['header']) {
  const channel = new Channel(connection.open(label))
  const answer = new Promise<{ header?: EngineMessage['header']; ended?: string }>((resolve) => {
    channel.onMessage((message) => resolve({ header: message.header }))
    channel.onEnd((reason) => resolve({ ended: reason ?? 'fin' }))
  })
  channel.send(header)
  return { channel, answer }
}

/** A caller's hello with its proof fields, made by hand, so a test can change what it signs. */
function provingHello(caller: Computer, overrides: { computerKey?: Buffer } = {}) {
  const challenge = newChallenge()
  const ownEnrollment = caller.peers.get(caller.row)!.ownEnrollment
  return {
    challenge,
    ownEnrollment,
    header: {
      t: 'hello',
      proto: 1,
      name: 'Caller',
      features: [],
      computer: caller.identity.id(),
      computerKey: (overrides.computerKey ?? caller.identity.publicKey()!).toString('base64url'),
      challenge: challenge.toString('base64url'),
      enrollment: { mine: ownEnrollment, yours: null }
    }
  }
}

/** The caller's `hello.proof` over T as the caller sees the exchange, with `endpoints` as it believes they are. */
function signedProof(
  caller: Computer,
  hello: ReturnType<typeof provingHello>,
  reply: EngineMessage['header'],
  endpoints = { caller: CALLER_ENDPOINT, owner: OWNER_ENDPOINT }
): string {
  const transcript = proofTranscript(
    {
      initiatorEndpoint: endpoints.caller,
      responderEndpoint: endpoints.owner,
      initiatorComputer: caller.identity.id()!,
      responderComputer: reply.computer as never,
      initiatorChallenge: hello.challenge,
      responderChallenge: Buffer.from(String(reply.challenge), 'base64url'),
      initiatorEnrollment: Buffer.from(hello.ownEnrollment, 'base64url'),
      responderEnrollment: Buffer.from(String((reply.enrollment as { mine: string }).mine), 'base64url'),
      initiatorYours: null,
      responderYours: null
    },
    'initiator'
  )
  return caller.identity.sign(transcript).toString('base64url')
}

describe('a proven hello', () => {
  it('proves both computers to each other, pins both rows and records the aliases', async () => {
    const { caller, owner } = pair()
    const { link, dispatched } = connect(caller, owner)
    const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof })
    await expect(client.hello('Caller')).resolves.toMatchObject({ name: 'Owner' })
    expect(caller.computers.computerOf(caller.row)).toBe(owner.identity.id())
    expect(owner.computers.computerOf(owner.row)).toBe(caller.identity.id())
    expect(owner.computers.aliasOf(owner.row)).toBe(caller.identity.id())
    expect(owner.computers.aliasOf(CALLER_ENDPOINT)).toBe(caller.identity.id())
    await expect(call(client)).resolves.toEqual({ ok: 'pullRequests.list' })
    expect(dispatched).toEqual(['pullRequests.list'])
  })

  it('an existing pairing from before enrollments gets one at upgrade and proves', async () => {
    const { caller, owner } = pair({ upgraded: true })
    expect(Buffer.from(caller.peers.get(caller.row)!.ownEnrollment, 'base64url').byteLength).toBe(32)
    const { link } = connect(caller, owner)
    const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof })
    await client.hello('Caller')
    expect(caller.computers.computerOf(caller.row)).toBe(owner.identity.id())
    expect(owner.computers.computerOf(owner.row)).toBe(caller.identity.id())
    await expect(call(client)).resolves.toEqual({ ok: 'pullRequests.list' })
  })
})

describe('before the proof', () => {
  it('refuses access.open and pairback, and holds a call until the proof is done', async () => {
    const { caller, owner } = pair()
    const { link, dispatched } = connect(caller, owner)
    const hello = provingHello(caller)
    const handshake = raw(link.outbound, 'mousse.hello', hello.header)
    const reply = (await handshake.answer).header!
    expect(reply).toMatchObject({ t: 'hello', computer: owner.identity.id() })
    // Proven by neither side yet: only the handshake is served.
    expect((await raw(link.outbound, 'mousse.hello', { t: 'access.open' }).answer).header).toMatchObject({ t: 'error', error: { code: 'forbidden' } })
    expect((await raw(link.outbound, 'mousse.hello', { t: 'pairback', routes: [] }).answer).header).toMatchObject({ t: 'error', error: { code: 'forbidden' } })
    const held = raw(link.outbound, 'mousse.rpc', { t: 'call', id: `rpc_${'1'.repeat(26)}`, method: 'pullRequests.list', params: null, deadline: 5_000 })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(dispatched).toEqual([])
    const ok = new Promise<EngineMessage['header']>((resolve) => handshake.channel.onMessage((message) => resolve(message.header)))
    handshake.channel.send({ t: 'hello.proof', proof: signedProof(caller, hello, reply) })
    expect(await ok).toEqual({ t: 'hello.ok' })
    expect((await held.answer).header).toMatchObject({ t: 'result', result: { ok: 'pullRequests.list' } })
    expect(dispatched).toEqual(['pullRequests.list'])
  })

  it('a call held for a proof that fails is refused, never run', async () => {
    const { caller, owner } = pair()
    const { link, dispatched } = connect(caller, owner)
    const hello = provingHello(caller)
    const handshake = raw(link.outbound, 'mousse.hello', hello.header)
    const reply = (await handshake.answer).header!
    const held = raw(link.outbound, 'mousse.rpc', { t: 'call', id: `rpc_${'2'.repeat(26)}`, method: 'pullRequests.list', params: null, deadline: 5_000 })
    // Signed as if the owner were another endpoint.
    handshake.channel.send({ t: 'hello.proof', proof: signedProof(caller, hello, reply, { caller: CALLER_ENDPOINT, owner: 'c'.repeat(64) }) })
    const answer = await held.answer
    expect(answer.header?.t === 'error' || answer.ended !== undefined).toBe(true)
    expect(dispatched).toEqual([])
  })
})

describe('a proof is refused, the connection closed and the row marked', () => {
  it('when the caller signed for another owner endpoint than its connection’s', async () => {
    const { caller, owner } = pair()
    // The caller's connection says the owner is another endpoint than the owner's own: T differs on the two sides.
    const { link } = connect(caller, owner, { ownerEndpoint: 'c'.repeat(64) })
    const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof })
    await expect(client.hello('Caller')).rejects.toMatchObject({ code: 'peer_key_mismatch' })
    expect(caller.peers.get(caller.row)?.proofRefused?.reason).toBe('bad_proof')
    expect(caller.computers.computerOf(caller.row)).toBeUndefined()
    await vi.waitFor(() => expect(link.outbound.isOpen()).toBe(false))
  })

  it('when a proof from an earlier hello is replayed', async () => {
    const { caller, owner } = pair()
    // A first exchange, whose proof is recorded and never sent.
    const first = connect(caller, owner)
    const firstHello = provingHello(caller)
    const firstReply = (await raw(first.link.outbound, 'mousse.hello', firstHello.header).answer).header!
    const old = signedProof(caller, firstHello, firstReply)
    first.link.cut()
    // A second connection, with its fresh challenge from the owner, gets the old proof.
    const second = connect(caller, owner)
    const hello = provingHello(caller)
    const handshake = raw(second.link.outbound, 'mousse.hello', hello.header)
    await handshake.answer
    const refused = new Promise<EngineMessage['header']>((resolve) => handshake.channel.onMessage((message) => resolve(message.header)))
    handshake.channel.send({ t: 'hello.proof', proof: old })
    expect(await refused).toMatchObject({ t: 'error', error: { code: 'peer_key_mismatch', reason: 'bad_proof' } })
    expect(owner.peers.get(owner.row)?.proofRefused?.reason).toBe('bad_proof')
    expect(owner.computers.computerOf(owner.row)).toBeUndefined()
    await vi.waitFor(() => expect(second.link.inbound.isOpen()).toBe(false))
  })

  it('when the other computer claims this computer’s own id (a copied profile)', async () => {
    const owner = computer({ own: OWNER_ENDPOINT, other: CALLER_ENDPOINT })
    owner.identity.id()
    const caller = computer({ own: CALLER_ENDPOINT, other: OWNER_ENDPOINT, copyOf: owner.dir })
    expect(caller.identity.id()).toBe(owner.identity.id())
    const { link } = connect(caller, owner)
    const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof })
    await expect(client.hello('Caller')).rejects.toMatchObject({ code: 'peer_key_mismatch' })
    expect(caller.peers.get(caller.row)?.proofRefused?.reason).toBe('own_id')
  })

  it('when the key sent does not hash to the id claimed', async () => {
    const { caller, owner } = pair()
    const other = computer({ own: 'd'.repeat(64), other: OWNER_ENDPOINT })
    const { link } = connect(caller, owner)
    const hello = provingHello(caller, { computerKey: other.identity.publicKey()! })
    const handshake = raw(link.outbound, 'mousse.hello', hello.header)
    const reply = (await handshake.answer).header!
    const refused = new Promise<EngineMessage['header']>((resolve) => handshake.channel.onMessage((message) => resolve(message.header)))
    handshake.channel.send({ t: 'hello.proof', proof: signedProof(caller, hello, reply) })
    expect(await refused).toMatchObject({ t: 'error', error: { reason: 'key_mismatch' } })
    expect(owner.peers.get(owner.row)?.proofRefused?.reason).toBe('key_mismatch')
  })
})

describe('a peer that sends no proof', () => {
  it('an older build or today’s phone: its plain hello opens the gate on a pairing never proven', async () => {
    const { caller, owner } = pair()
    const { link, dispatched } = connect(caller, owner)
    // No proof port: the hello carries no proof, as from a build before proofs.
    const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined })
    await expect(client.hello('Phone')).resolves.toMatchObject({ name: 'Owner' })
    await expect(call(client)).resolves.toEqual({ ok: 'pullRequests.list' })
    expect(dispatched).toEqual(['pullRequests.list'])
    expect(owner.computers.computerOf(owner.row)).toBeUndefined()
    expect(owner.peers.get(owner.row)?.proofRefused).toBeUndefined()
  })

  it('an owner from before proofs: the caller goes on unproven when the reply carries none', async () => {
    const { caller, owner } = pair()
    const { link } = connect(caller, owner, { ownerProof: null })
    const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof })
    await client.hello('Caller')
    await expect(call(client)).resolves.toEqual({ ok: 'pullRequests.list' })
    expect(caller.computers.computerOf(caller.row)).toBeUndefined()
  })

  it('is refused on a pairing proven before: never downgraded', async () => {
    const { caller, owner } = pair()
    const first = connect(caller, owner)
    await new EngineClient(first.link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof }).hello('Caller')
    first.link.cut()
    const second = connect(caller, owner)
    const plain = new EngineClient(second.link.outbound, { store: {} as never, verify: () => undefined })
    await expect(plain.hello('Caller')).rejects.toMatchObject({ code: 'peer_key_mismatch', details: { reason: 'proof_required' } })
    expect(owner.peers.get(owner.row)?.proofRefused?.reason).toBe('proof_required')
    expect(second.dispatched).toEqual([])
    // The caller's side does the same with an owner that stops proving.
    const third = connect(caller, owner, { ownerProof: null })
    const client = new EngineClient(third.link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof })
    await expect(client.hello('Caller')).rejects.toMatchObject({ code: 'peer_key_mismatch', details: { reason: 'proof_required' } })
    expect(caller.peers.get(caller.row)?.proofRefused?.reason).toBe('proof_required')
  })
})
