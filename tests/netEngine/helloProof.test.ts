/**
 * The computer proof in `mousse.hello` between two in-process computers (`docs/plans/computer-ids.md`, "Proving an id:
 * the hello"). Each has its own profile: a computer key, a `net.db` with its row for the other, and the real proof port.
 * The caller dials the owner over a fake link that reports both endpoints, as the helper does.
 */
import { cpSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { engineLimits } from '../../src/mms/netEngine/limits'
import { HELD_BYTES, HELD_STREAM_BYTES, HELD_STREAMS } from '../../src/mms/netEngine/session/helloGate'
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
function computer(options: { own: string; other: string; upgraded?: boolean; copyOf?: string; automatic?: boolean }): Computer {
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
    row = peers.add({ ...(options.automatic ? { source: 'account' as const, computerBinding: 'a'.repeat(64) } : {}), endpoint: options.other, fingerprint: 'f', grant: '1', name: 'other', state: 'connected', pairedAt: 1 }).localId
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
  /** What each hello the owner took said the caller is (`calledBy`): `phone` or `computer`. */
  const heard: string[] = []
  /** Each upload the owner opened a writer for (`stagedWrite`), by its stage, and the bytes each took. */
  const writes: Array<{ stage: string; bytes: number }> = []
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
    calledBy: (_caller: unknown, _name: string, _features: string[], deviceKind?: string) => void heard.push(deviceKind ?? 'computer'),
    stagedWrite: (_caller: unknown, request: { stage: string }) => {
      const write = { stage: request.stage, bytes: 0 }
      writes.push(write)
      return { write: (bytes: Uint8Array) => void (write.bytes += bytes.byteLength), commit: async () => write.bytes, abort: () => undefined }
    },
    ...(proof ? { proof } : {})
  } as never)
  return { host, dispatched, heard, writes }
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

function pair(options: { upgraded?: boolean; automatic?: boolean } = {}) {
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
  it.each([false, true])('accepts the other route after a signed hello, automatic first %s', async (automatic) => {
    const { caller, owner } = pair({ automatic })
    const first = connect(caller, owner)
    const dial = (connection: EngineConnection) =>
      new EngineClient(connection, { store: {} as never, verify: () => undefined, proof: caller.proof })
    const original = dial(first.link.outbound)
    await original.hello('Caller')
    const add = (side: Computer, endpoint: string) => side.peers.add({
      ...(!automatic ? { source: 'account' as const, computerBinding: 'c'.repeat(64) } : {}),
      endpoint, fingerprint: 'f', grant: '2', name: 'other', state: 'connected', pairedAt: 2
    }).localId
    const callerRoute = add(caller, OWNER_ENDPOINT)
    const ownerRoute = add(owner, CALLER_ENDPOINT)
    const link = fakeLink({ ownerOnCaller: callerRoute, callerOnOwner: ownerRoute, grant: '2',
      endpoint: CALLER_ENDPOINT, ownerEndpoint: OWNER_ENDPOINT })
    serve({ ...owner, row: ownerRoute }, link.inbound, owner.proof)
    const second = dial(link.outbound)
    await second.hello('Caller')
    await expect(call(second)).resolves.toEqual({ ok: 'pullRequests.list' })
    await expect(call(original)).resolves.toEqual({ ok: 'pullRequests.list' })
    expect(caller.proof.row(callerRoute)?.pinned).toBe(owner.identity.id())
    expect(owner.computers.pairingOf(caller.identity.id()!)).toBe(owner.row)
    expect(owner.peers.serving(ownerRoute)?.grant).toBe('2')
  })

  it('proves both computers to each other, pins both rows and records the aliases', async () => {
    const { caller, owner } = pair()
    const { link, dispatched } = connect(caller, owner)
    const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof })
    await expect(client.hello('Caller')).resolves.toMatchObject({ name: 'Owner' })
    expect(caller.computers.computerOf(caller.row)).toBe(owner.identity.id())
    expect(owner.computers.computerOf(owner.row)).toBe(caller.identity.id())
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
    // The connection serves nothing more: a call on it is refused, never run.
    const after = raw(second.link.outbound, 'mousse.rpc', { t: 'call', id: `rpc_${'3'.repeat(26)}`, method: 'pullRequests.list', params: null, deadline: 5_000 })
    expect((await after.answer).header).toMatchObject({ t: 'error', error: { code: 'forbidden' } })
    expect(second.dispatched).toEqual([])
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

  it.each([true, false])('requires proof on first automatic hello or after a manual pin (automatic %s)', async (automatic) => {
    const { caller, owner } = pair({ automatic })
    if (!automatic) {
      const first = connect(caller, owner)
      await new EngineClient(first.link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof }).hello('Caller')
      first.link.cut()
    }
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

describe('the gate’s lifecycle', () => {
  const rpcCall = (n: number) => ({ t: 'call', id: `rpc_${String(n).padStart(26, '0')}`, method: 'pullRequests.list', params: null, deadline: 5_000 })

  it('records what a hello says of the caller only once its proof passed (R1)', async () => {
    const { caller, owner } = pair()
    const failing = connect(caller, owner)
    const hello = provingHello(caller)
    const handshake = raw(failing.link.outbound, 'mousse.hello', { ...hello.header, deviceKind: 'phone' })
    const reply = (await handshake.answer).header!
    const refused = new Promise<EngineMessage['header']>((resolve) => handshake.channel.onMessage((message) => resolve(message.header)))
    handshake.channel.send({ t: 'hello.proof', proof: signedProof(caller, hello, reply, { caller: CALLER_ENDPOINT, owner: 'c'.repeat(64) }) })
    await refused
    expect(failing.heard).toEqual([])
    // A proof that passes records it.
    const passing = connect(caller, owner)
    const good = provingHello(caller)
    const second = raw(passing.link.outbound, 'mousse.hello', { ...good.header, deviceKind: 'phone' })
    const answer = (await second.answer).header!
    const ok = new Promise<EngineMessage['header']>((resolve) => second.channel.onMessage((message) => resolve(message.header)))
    second.channel.send({ t: 'hello.proof', proof: signedProof(caller, good, answer) })
    expect(await ok).toEqual({ t: 'hello.ok' })
    expect(passing.heard).toEqual(['phone'])
  })

  it('refuses what waited when no hello comes in time, and holds only so many streams (R2)', async () => {
    const limits = engineLimits()
    const before = limits.helloDeadlineMs
    limits.helloDeadlineMs = 50
    cleanup.push(() => void (limits.helloDeadlineMs = before))
    const { caller, owner } = pair()
    const { link, dispatched } = connect(caller, owner)
    const waiting = raw(link.outbound, 'mousse.rpc', rpcCall(1))
    expect((await waiting.answer).header).toMatchObject({ t: 'error', error: { code: 'forbidden' } })
    expect(dispatched).toEqual([])
    // A connection with no hello yet holds at most HELD_STREAMS streams; the next is refused at once.
    const busy = connect(caller, owner)
    limits.helloDeadlineMs = before
    const held = Array.from({ length: HELD_STREAMS }, (_, n) => raw(busy.link.outbound, 'mousse.rpc', rpcCall(100 + n)))
    const over = raw(busy.link.outbound, 'mousse.rpc', rpcCall(999))
    expect((await over.answer).header).toMatchObject({ t: 'error', error: { code: 'rate_limited' } })
    expect(held).toHaveLength(HELD_STREAMS)
  })

  it('takes a fresh hello after the caller reset the one it gave up on (R3)', async () => {
    const { caller, owner } = pair()
    const { link } = connect(caller, owner)
    const first = raw(link.outbound, 'mousse.hello', provingHello(caller).header)
    await first.answer
    // Its hello timed out on its side: it resets that stream and says hello again on the same connection.
    first.channel.reset('cancelled')
    await new Promise((resolve) => setTimeout(resolve, 20))
    const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof })
    await expect(client.hello('Caller')).resolves.toMatchObject({ name: 'Owner' })
    await expect(call(client)).resolves.toEqual({ ok: 'pullRequests.list' })
  })

  it('never runs a call the caller reset while it waited for the proof (R4)', async () => {
    const { caller, owner } = pair()
    const { link, dispatched } = connect(caller, owner)
    const hello = provingHello(caller)
    const handshake = raw(link.outbound, 'mousse.hello', hello.header)
    const reply = (await handshake.answer).header!
    const gaveUp = raw(link.outbound, 'mousse.rpc', rpcCall(7))
    await new Promise((resolve) => setTimeout(resolve, 20))
    gaveUp.channel.reset('deadline_exceeded')
    await new Promise((resolve) => setTimeout(resolve, 20))
    const ok = new Promise<EngineMessage['header']>((resolve) => handshake.channel.onMessage((message) => resolve(message.header)))
    handshake.channel.send({ t: 'hello.proof', proof: signedProof(caller, hello, reply) })
    expect(await ok).toEqual({ t: 'hello.ok' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(dispatched).toEqual([])
  })

  it('a caller whose row was pinned while its plain hello was out does not go on unproven (R5)', async () => {
    const { caller, owner } = pair()
    const { link } = connect(caller, owner, { ownerProof: null })
    const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof })
    const hello = client.hello('Caller')
    // Another connection to the same computer proves it meanwhile.
    expect(caller.computers.pin(caller.row, owner.identity.id()!)).toBe('pinned')
    await expect(hello).rejects.toMatchObject({ code: 'peer_key_mismatch', details: { reason: 'proof_required' } })
  })

  it('proves again to a client attached again on a connection already open (R6)', async () => {
    const { caller, owner } = pair()
    const { link } = connect(caller, owner)
    await new EngineClient(link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof }).hello('Caller')
    // The helper attached the same transport again: a new client says its proven hello there.
    const again = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof })
    await expect(again.hello('Caller')).resolves.toMatchObject({ name: 'Owner' })
    await expect(call(again)).resolves.toEqual({ ok: 'pullRequests.list' })
  })

  it.each([true, false])('gives its control place back on both computers once it is answered (proven %s)', async (proven) => {
    const { caller, owner } = pair()
    const { link } = connect(caller, owner)
    const dial = () => new EngineClient(link.outbound, { store: {} as never, verify: () => undefined, ...(proven ? { proof: caller.proof } : {}) })
    // Each side of a connection both ways says hello and keeps an access exchange, and a path switch says hello again:
    // hellos that stayed open would leave no place for what is said later (pairing back, a removal).
    await dial().hello('Caller')
    const again = dial()
    await again.hello('Caller')
    const access = again.openAccess()
    await vi.waitFor(() => expect(link.held('mousse.hello')).toEqual({ caller: 1, owner: 1 }))
    expect(access.isOpen()).toBe(true)
    await expect(again.pairback({ routes: [] })).resolves.toBeUndefined()
    await expect(call(again)).resolves.toEqual({ ok: 'pullRequests.list' })
  })

  it('a store that fails while pinning a good proof closes that connection alone (R8)', async () => {
    const { caller, owner } = pair()
    const failing: HelloProofPort = {
      ...owner.proof,
      proven: () => {
        throw new Error('disk I/O error')
      }
    }
    const { link, dispatched } = connect(caller, owner, { ownerProof: failing })
    const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof })
    await expect(client.hello('Caller')).rejects.toBeDefined()
    const after = raw(link.outbound, 'mousse.rpc', rpcCall(8))
    expect((await after.answer).header).toMatchObject({ t: 'error', error: { code: 'forbidden' } })
    expect(dispatched).toEqual([])
    // Another connection is untouched.
    const other = connect(caller, owner)
    const fine = new EngineClient(other.link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof })
    await expect(fine.hello('Caller')).resolves.toMatchObject({ name: 'Owner' })
  })
})

describe('streams waiting for the hello (the CodeRabbit cases)', () => {
  const stage = (n: number) => `stg_${String(n).repeat(32).slice(0, 32)}`
  // As large as one message may carry; enough of them pass what a waiting stream may hold.
  const chunk = new Uint8Array(engineLimits().blobChunkBytes)
  const pastStream = Math.ceil(HELD_STREAM_BYTES / chunk.byteLength) + 2

  it('a caller that withholds its hello and keeps sending is paused at the stream bound, and what is held stays within the bound', async () => {
    const { caller, owner } = pair()
    const link = fakeLink({ ownerOnCaller: caller.row, callerOnOwner: owner.row, grant: '1', endpoint: CALLER_ENDPOINT, ownerEndpoint: OWNER_ENDPOINT })
    // The owner's streams as the helper's are: they can be paused and resumed.
    // What each put stream was told, in the order it opened: 0 is the upload, 1 the flood.
    const told: string[][] = []
    const inbound: EngineConnection = Object.create(link.inbound)
    inbound.onStream = (listener) =>
      link.inbound.onStream((stream) => {
        if (stream.label !== 'mousse.put') return listener(stream)
        const mine: string[] = []
        told.push(mine)
        listener(Object.assign(stream, { pause: () => void mine.push('pause'), resume: () => void mine.push('resume') }))
      })
    const paused = { get length() { return told[0]?.length ?? 0 } }
    const { host, writes } = serve(owner, inbound, owner.proof)
    // A valid grant, no hello, and an upload whose bytes keep coming: far past what one waiting stream may hold.
    const upload = new Channel(link.outbound.open('mousse.put'))
    upload.onMessage(() => undefined)
    upload.send({ t: 'stage.put', stage: stage(1), offset: 0, bytes: 2 * pastStream * chunk.byteLength })
    let most = 0
    let sent = 0
    // It sends as long as it is given room, as the helper's credit allows: the pause stops it.
    while (!paused.length && sent < 2 * pastStream) {
      upload.send({ t: 'bytes' }, [chunk])
      sent++
      await new Promise((resolve) => setImmediate(resolve))
      most = Math.max(most, host.heldBytes())
    }
    expect(told[0]).toEqual(['pause'])
    expect(most).toBeGreaterThanOrEqual(HELD_STREAM_BYTES)
    expect(most).toBeLessThanOrEqual(HELD_STREAM_BYTES + chunk.byteLength + 1024)
    // A sender that ignores the pause is refused at the connection's bound, which what is held never passes.
    const flood = new Channel(link.outbound.open('mousse.put'))
    const refused = new Promise<EngineMessage['header']>((resolve) => flood.onMessage((message) => resolve(message.header)))
    flood.send({ t: 'stage.put', stage: stage(2), offset: 0, bytes: 1 << 30 })
    const pastConnection = Math.ceil(HELD_BYTES / chunk.byteLength) + 2
    for (let n = 0; n < pastConnection; n++) {
      flood.send({ t: 'bytes' }, [chunk])
      await new Promise((resolve) => setImmediate(resolve))
      most = Math.max(most, host.heldBytes())
    }
    expect(await refused).toMatchObject({ t: 'error', error: { code: 'rate_limited' } })
    expect(most).toBeLessThanOrEqual(HELD_BYTES)
    // Once the hello is done the first upload is resumed and runs with what it sent.
    const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof })
    await client.hello('Caller')
    await vi.waitFor(() => expect(writes.find((write) => write.stage === stage(1))?.bytes).toBe(sent * chunk.byteLength))
    expect(told[0]).toEqual(['pause', 'resume'])
    expect(writes.map((write) => write.stage)).toEqual([stage(1)])
    expect(host.heldBytes()).toBe(0)
  })

  it('an upload reset while it waited opens no writer; one still live runs once the hello is done', async () => {
    const { caller, owner } = pair()
    const { link, writes } = connect(caller, owner)
    const dead = new Channel(link.outbound.open('mousse.put'))
    dead.onMessage(() => undefined)
    dead.send({ t: 'stage.put', stage: stage(3), offset: 0, bytes: 2 * chunk.byteLength })
    dead.send({ t: 'bytes' }, [chunk])
    const live = new Channel(link.outbound.open('mousse.put'))
    live.onMessage(() => undefined)
    live.send({ t: 'stage.put', stage: stage(4), offset: 0, bytes: chunk.byteLength })
    live.send({ t: 'bytes' }, [chunk])
    await new Promise((resolve) => setTimeout(resolve, 20))
    dead.reset('cancelled')
    await new Promise((resolve) => setTimeout(resolve, 20))
    const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof })
    await client.hello('Caller')
    await vi.waitFor(() => expect(writes.find((write) => write.stage === stage(4))?.bytes).toBe(chunk.byteLength))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(writes.map((write) => write.stage)).toEqual([stage(4)])
  })
})

describe('this computer starts as a new one while a hello is proving (CodeRabbit on #3203)', () => {
  it('the owner fails a hello whose proof it made with the old key, and marks nothing', async () => {
    const { caller, owner } = pair()
    const { link, dispatched } = connect(caller, owner)
    const hello = provingHello(caller)
    const handshake = raw(link.outbound, 'mousse.hello', hello.header)
    const reply = (await handshake.answer).header!
    owner.identity.reset()
    const answer = new Promise<EngineMessage['header']>((resolve) => handshake.channel.onMessage((message) => resolve(message.header)))
    handshake.channel.send({ t: 'hello.proof', proof: signedProof(caller, hello, reply) })
    expect(await answer).toMatchObject({ t: 'error', error: { code: 'peer_offline' } })
    expect(owner.computers.computerOf(owner.row)).toBeUndefined()
    expect(owner.peers.get(owner.row)?.proofRefused).toBeUndefined()
    const after = raw(link.outbound, 'mousse.rpc', { t: 'call', id: `rpc_${'9'.repeat(26)}`, method: 'pullRequests.list', params: null, deadline: 5_000 })
    expect((await after.answer).header).toMatchObject({ t: 'error', error: { code: 'forbidden' } })
    expect(dispatched).toEqual([])
  })

  it('the caller does not use a connection whose hello proved its old id', async () => {
    const { caller, owner } = pair()
    // The caller starts as a new computer just as the owner takes its proof, before hello.ok comes back.
    const resetting: HelloProofPort = {
      ...owner.proof,
      proven: (pairing, computer, name) => {
        caller.identity.reset()
        return owner.proof.proven(pairing, computer, name)
      }
    }
    const { link } = connect(caller, owner, { ownerProof: resetting })
    const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof })
    await expect(client.hello('Caller')).rejects.toMatchObject({ code: 'peer_offline' })
    expect(client.state()).toBe('closed')
  })
})

describe('account computer name from hello proof', () => {
  it('replaces the generic platform name on an account row when the peer proves its hostname', async () => {
    const caller = computer({ own: CALLER_ENDPOINT, other: OWNER_ENDPOINT })
    const owner = computer({ own: OWNER_ENDPOINT, other: CALLER_ENDPOINT, automatic: true })
    let notified = 0
    const proof = helloProofPort({ identity: owner.identity, peers: owner.peers, endpoint: () => OWNER_ENDPOINT, changed: () => { notified++ } })
    owner.peers.update(owner.row, { name: 'Linux x64' })
    const { link } = connect(caller, owner, { ownerProof: proof })
    const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof })
    await client.hello('  agibook\n')
    expect(owner.peers.get(owner.row)?.name).toBe('agibook')
    expect(notified).toBe(1)
  })

  it('caps sanitized hello names to 64 bytes and ignores empty names', () => {
    const owner = computer({ own: OWNER_ENDPOINT, other: CALLER_ENDPOINT, automatic: true })
    let notified = 0
    const proof = helloProofPort({ identity: owner.identity, peers: owner.peers, endpoint: () => OWNER_ENDPOINT, changed: () => { notified++ } })
    owner.peers.update(owner.row, { name: 'Linux x64' })
    expect(proof.proven(owner.row, 'cmp_aaaaaaaaaaaaaaaaaaaaaaaaaa', '  \n\t ')).toBeUndefined()
    expect(owner.peers.get(owner.row)?.name).toBe('Linux x64')
    expect(notified).toBe(0)
    expect(proof.proven(owner.row, 'cmp_aaaaaaaaaaaaaaaaaaaaaaaaaa', 'h'.repeat(80))).toBeUndefined()
    expect(owner.peers.get(owner.row)?.name).toBe('h'.repeat(64))
    expect(notified).toBe(1)
  })

  it('keeps an existing row name when a non-account pairing proves its hello', async () => {
    const caller = computer({ own: CALLER_ENDPOINT, other: OWNER_ENDPOINT })
    const owner = computer({ own: OWNER_ENDPOINT, other: CALLER_ENDPOINT })
    owner.peers.update(owner.row, { name: 'Office desktop' })
    const { link } = connect(caller, owner)
    const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined, proof: caller.proof })
    await client.hello('agibook')
    expect(owner.peers.get(owner.row)?.name).toBe('Office desktop')
  })
})
