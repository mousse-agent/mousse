import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NetService } from '../../../src/mms/net/NetService'
import type { NodeInviteInput } from '../../../src/mms/net/enrollment/service'
import { FileKeyStore, NetIdentityService } from '../../../src/mms/net/identity'
import { NetDatabase } from '../../../src/mms/net/store/database'
import { SqliteNodePolicy } from '../../../src/mms/net/store/nodePolicy'
import { encodeEnvelope, parseProtocolJson } from '../../../src/mms/net/sync/codec'
import { systemClock } from '../../../src/mms/net/clock'
import type { Clock, StreamAuthority } from '../../../src/mms/net/contracts'
import { type BlobId, newId, type NodeCapability, type NodeDelegation, type NodeId, type Roster, type Signed, type StoredRecord } from '../../../src/shared/net'
import type { BridgeNodePolicy } from '../../../src/shared/net/local'
import type { Device } from '../../../src/renderer/lib/netDevices'
import { carriesOwnStreams, ownStream } from '../streamAuthority'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function directory(prefix: string): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}
function service(options: Partial<ConstructorParameters<typeof NetService>[0]> = {}): NetService {
  const net = new NetService({ profileDir: directory('net-policy-'), composeRuntime: carriesOwnStreams, ...options })
  cleanups.push(() => net.shutdown())
  return net
}
const body = (value: unknown) => (value ?? {}) as Record<string, unknown>

/** An authority that listens, and the helpers to enroll devices into its set. */
async function authority(options: Partial<ConstructorParameters<typeof NetService>[0]> = {}) {
  const a = service(options)
  await a.request('net.init', { name: 'authority', listen: true, port: 0 })
  await a.request('net.protect', { passphrase: 'test-authority-protection' })
  const self = a.runtime().identity.self()!
  const join = async (invite: string, name: string) => {
    const device = service()
    const joined = (await device.request('bridge.join', { invite, name })) as { node: NodeId }
    await vi.waitFor(
      () => expect(a.status().peers).toContainEqual({ node: joined.node, state: 'open' }),
      { timeout: 10_000 }
    )
    await vi.waitFor(
      () => expect(device.status().peers).toContainEqual({ node: self.node, state: 'open' }),
      { timeout: 10_000 }
    )
    return { net: device, node: joined.node }
  }
  const nodes = async () => ((await a.request('bridge.nodes', {})) as { nodes: Device[] }).nodes
  const device = async (node: NodeId) => (await nodes()).find((row) => row.node === node)!
  return { a, self, join, nodes, device }
}
const inviteText = async (a: NetService, params: Record<string, unknown> = {}) =>
  ((await a.request('bridge.invite', params)) as { invite: string }).invite

describe('which devices work on threads', () => {
  it('refuses the grant to a device with no recorded kind until the owner says it is a computer', async () => {
    const { a, join, device } = await authority()
    const legacy = await join(await inviteText(a, { caps: ['read', 'chat', 'write'] }), 'legacy')
    // A device enrolled before kinds existed, or approved by an earlier authority, has no row.
    a.runtime()
      .db.database.prepare('DELETE FROM net_enrollment_kinds WHERE node=?')
      .run(legacy.node)
    expect((await device(legacy.node)).kind).toBe('unknown')
    // Only the authority's record makes a device a phone: one with no record stays at the computer default.
    expect((await device(legacy.node)).policy?.maxPermissionMode).toBe('accept_edits')
    const grant = { node: legacy.node, caps: ['read', 'chat', 'write', 'settings'] }
    await expect(a.request('bridge.setCaps', grant)).rejects.toMatchObject({ code: 'forbidden' })
    expect((await device(legacy.node)).caps).not.toContain('settings')

    // Only the authority records kinds.
    await expect(
      legacy.net.request('bridge.setKind', { node: legacy.node, kind: 'computer' })
    ).rejects.toMatchObject({ code: 'forbidden' })
    await a.request('bridge.setKind', { node: legacy.node, kind: 'computer' })
    expect((await device(legacy.node)).kind).toBe('computer')
    expect((await device(legacy.node)).policy?.maxPermissionMode).toBe('accept_edits')
    await a.request('bridge.setCaps', grant)
    expect((await device(legacy.node)).caps).toContain('settings')

    // Saying it is a phone takes the grant back, and keeps it from coming back.
    await a.request('bridge.setKind', { node: legacy.node, kind: 'phone' })
    expect(await device(legacy.node)).toMatchObject({ kind: 'phone' })
    // With no saved limit, a device recorded as a phone reads at the phone default.
    expect((await device(legacy.node)).policy?.maxPermissionMode).toBe('full')
    expect((await device(legacy.node)).caps).not.toContain('settings')
    await expect(a.request('bridge.setCaps', grant)).rejects.toMatchObject({ code: 'forbidden' })
    // This computer's own kind is not the owner's to change, and unknown ids are refused.
    await expect(
      a.request('bridge.setKind', { node: a.runtime().identity.self()!.node, kind: 'phone' })
    ).rejects.toMatchObject({ code: 'bad_request' })
    await expect(
      a.request('bridge.setKind', { node: newId('node'), kind: 'computer' })
    ).rejects.toMatchObject({ code: 'bad_request' })
  }, 60_000)

  it('gives an authority created with the old default capabilities the grant on activation', async () => {
    const profileDir = directory('net-legacy-authority-')
    const first = new NetService({ profileDir })
    await first.request('net.init', { name: 'old authority', listen: true, port: 0 })
    const self = first.runtime().identity.self()!.node
    const capsOf = async (net: NetService) =>
      ((await net.request('bridge.nodes', {})) as { nodes: Device[] }).nodes.find(
        (row) => row.node === self
      )!.caps
    // What an authority from before the grant existed holds.
    await first.request('bridge.setCaps', { node: self, caps: ['read', 'chat', 'write'] })
    expect(await capsOf(first)).toEqual(['read', 'chat', 'write'])
    await first.shutdown()

    const upgraded = new NetService({ profileDir })
    cleanups.push(() => upgraded.shutdown())
    await upgraded.start()
    await vi.waitFor(async () => expect(await capsOf(upgraded)).toContain('settings'), {
      timeout: 10_000
    })
  }, 60_000)

  it('keeps settings out of an invite that says it is for a phone, and honours named capabilities', async () => {
    const { a, join, device } = await authority()
    expect(() =>
      a.runtime().enrollment.issueNodeInvite({
        name: 'pocket',
        kind: 'phone',
        caps: ['read', 'chat', 'write', 'settings']
      })
    ).toThrow(expect.objectContaining({ code: 'bad_request' }))
    // An invite that does not say it is for a computer is not trusted with the grant either.
    expect(() =>
      a.runtime().enrollment.issueNodeInvite({ name: 'who', caps: ['read', 'settings'] })
    ).toThrow(expect.objectContaining({ code: 'bad_request' }))
    const named = await join(await inviteText(a, { caps: ['read', 'chat', 'write'] }), 'named')
    expect((await device(named.node)).caps).toEqual(['read', 'chat', 'write'])
  }, 60_000)
})

describe('a re-signed delegation and a fast authority clock', () => {
  function clocks() {
    let real = 1_700_000_000_000,
      ahead = 0
    const peer: Clock = {
      now: () => real,
      monotonic: () => real,
      setTimeout: () => ({ cancel() {} })
    }
    const fast: Clock = {
      now: () => real + ahead,
      monotonic: () => real + ahead,
      setTimeout: () => ({ cancel() {} })
    }
    return {
      peer,
      fast,
      pass: (ms: number) => {
        real += ms
      },
      runFast: (ms: number) => {
        ahead = ms
      }
    }
  }

  it('dates the new row from the previous one, never from the authority clock', async () => {
    const time = clocks()
    const dir = directory('net-caps-')
    const keys = new FileKeyStore(dir)
    await keys.initialize({ asAuthority: true })
    const db = new NetDatabase({ profileDir: dir, clock: time.fast })
    cleanups.push(() => db.close())
    const identity = new NetIdentityService({
      database: db.database,
      keys,
      clock: time.fast,
      coordinator: db
    })
    await identity.bootstrapAuthority('authority')
    const followerKeys = new FileKeyStore(directory('net-caps-peer-'))
    await followerKeys.initialize({ asAuthority: false })
    const node = newId('node')
    identity.issueNodeDelegation({
      node,
      keys: followerKeys.nodeKeys(),
      name: 'follower',
      caps: ['read', 'chat', 'write']
    })
    const rowOf = (): NodeDelegation => {
      const root = identity.pinnedRootKey(identity.self()!.user)!
      const roster = identity.verifySigned<Roster>(identity.roster()!, root)
      return roster.nodes
        .map((signed: Signed) => identity.verifySigned<NodeDelegation>(signed, root))
        .find((row) => row.subject === node)!
    }
    const original = rowOf()

    // Time passes, then the authority's clock jumps an hour ahead of every peer's.
    time.pass(5_000)
    time.runFast(3_600_000)
    identity.setNodeCaps(node, ['read', 'chat', 'write', 'settings'])

    const changed = rowOf()
    expect(changed.caps).toEqual(['read', 'chat', 'write', 'settings'])
    expect(changed.keyEpoch).toBe(original.keyEpoch)
    expect(changed.expiresAt).toBe(original.expiresAt)
    expect(changed.issuedAt).toBe(original.issuedAt + 1)
    // A peer on the right time accepts a row only when it is not dated after its own now.
    expect(changed.issuedAt).toBeLessThanOrEqual(time.peer.now())
    expect(changed.issuedAt).toBeLessThan(time.fast.now() - 3_000_000)
  })

  it('adds settings to an authority that lacks it once, and leaves one that has it alone', async () => {
    const dir = directory('net-caps-own-')
    const keys = new FileKeyStore(dir)
    await keys.initialize({ asAuthority: true })
    const db = new NetDatabase({ profileDir: dir })
    cleanups.push(() => db.close())
    const identity = new NetIdentityService({
      database: db.database,
      keys,
      clock: systemClock,
      coordinator: db
    })
    await identity.bootstrapAuthority('authority')
    const self = identity.self()!.node
    expect(identity.grantAuthoritySettings()).toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 5))
    identity.setNodeCaps(self, ['read', 'chat', 'write'])
    const stripped = identity.roster()
    expect(identity.grantAuthoritySettings()).toBeDefined()
    expect(identity.roster()).not.toEqual(stripped)
    const again = identity.roster()
    expect(identity.grantAuthoritySettings()).toBeUndefined()
    expect(identity.roster()).toEqual(again)
  })

  it('refuses an empty, repeated or unknown capability list', async () => {
    const dir = directory('net-caps-bad-')
    const keys = new FileKeyStore(dir)
    await keys.initialize({ asAuthority: true })
    const db = new NetDatabase({ profileDir: dir })
    cleanups.push(() => db.close())
    const identity = new NetIdentityService({
      database: db.database,
      keys,
      clock: systemClock,
      coordinator: db
    })
    await identity.bootstrapAuthority('authority')
    const self = identity.self()!.node
    for (const caps of [[], ['read', 'read'], ['read', 'root']] as unknown as NodeCapability[][])
      expect(() => identity.setNodeCaps(self, caps)).toThrow(
        expect.objectContaining({ code: 'bad_request' })
      )
    expect(() => identity.setNodeCaps(newId('node'), ['read'])).toThrow(
      expect.objectContaining({ code: 'bad_request' })
    )
  })
})

describe('blocking a device on a computer', () => {
  function sharedStream(a: NetService, b: NetService) {
    const self = a.runtime().identity.self()!
    const descriptor = ownStream(self.node, self.user, b.runtime().identity.self()!.node)
    a.runtime().streams.createStream(descriptor, 1)
    b.runtime().streams.createStream(descriptor, 1)
    const record = (seq: number): StoredRecord => {
      const envelope = encodeEnvelope({
        v: 1,
        minor: 0,
        id: newId('event'),
        stream: descriptor.id,
        type: 'message.posted',
        crit: false,
        author: { user: self.user, node: self.node, keyEpoch: 1 },
        ts: systemClock.now(),
        body: { text: `record ${seq}` }
      })
      return {
        epoch: 1,
        seq,
        recvTs: systemClock.now(),
        envelope,
        sig: a.runtime().keys.signAsNode(envelope)
      }
    }
    const append = async (seq: number) => {
      const row = record(seq)
      a.runtime().streams.appendAsAuthority(descriptor.id, {
        id: (parseProtocolJson(Buffer.from(row.envelope)) as { id: never }).id,
        envelope: row.envelope,
        sig: row.sig,
        recvTs: row.recvTs
      })
      await a.publish(descriptor.id, row)
    }
    return { id: descriptor.id, append }
  }
  const call = (b: NetService, a: NetService, method: string, idem?: string, id = newId('rpc')) =>
    b
      .session(a.runtime().identity.self()!.node)
      .rpc(method, {}, { id, ...(idem ? { idem } : {}), deadlineMs: 5000 })

  it('refuses a blocked device on its next call, its stored results, and the phone API, until unblocked', async () => {
    const { a, join } = await authority()
    const laptop = await join(await inviteText(a), 'laptop')
    const rpc = a.runtime().rpc
    // A routed method is answered only while the owner's switch is on (it is off by default).
    await a.request('bridge.workOnThreads', { enabled: true })
    for (const family of ['bridge', 'routed'] as const)
      rpc.register({
        method: `test.${family}`,
        family,
        capability: 'read',
        mutating: false,
        ephemeral: true,
        handle: async () => ({ family })
      })
    let effects = 0
    rpc.register({
      method: 'test.write',
      family: 'bridge',
      capability: 'write',
      mutating: true,
      handle: async () => ({ effects: ++effects })
    })
    expect(await call(laptop.net, a, 'test.bridge')).toEqual({ family: 'bridge' })
    expect(await call(laptop.net, a, 'test.routed')).toEqual({ family: 'routed' })
    const written = newId('rpc')
    expect(await call(laptop.net, a, 'test.write', 'write-1', written)).toEqual({ effects: 1 })

    const blocked = body(await a.request('bridge.policy', { node: laptop.node, blocked: true }))
    expect((blocked.policy as BridgeNodePolicy).blocked).toBe(true)
    await expect(call(laptop.net, a, 'test.bridge')).rejects.toMatchObject({ code: 'forbidden' })
    await expect(call(laptop.net, a, 'test.routed')).rejects.toMatchObject({ code: 'forbidden' })
    await expect(call(laptop.net, a, 'test.write', 'write-2')).rejects.toMatchObject({
      code: 'forbidden'
    })
    // What it asked for earlier cannot be read back either.
    await expect(
      laptop.net.session(a.runtime().identity.self()!.node).rpcResult(written, { deadlineMs: 5000 })
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(effects).toBe(1)
    // The connection stays: the device list and its version still work, and nothing was revoked.
    expect(
      await laptop.net.session(a.runtime().identity.self()!.node).rpc(
        'net.info',
        {},
        {
          id: newId('rpc'),
          deadlineMs: 5000
        }
      )
    ).toMatchObject({ v: 1 })
    const row = (await a.request('bridge.nodes', {})) as { nodes: Device[] }
    expect(row.nodes.find((entry) => entry.node === laptop.node)).toMatchObject({
      revoked: false,
      policy: { blocked: true }
    })

    await a.request('bridge.policy', { node: laptop.node, blocked: false })
    expect(await call(laptop.net, a, 'test.bridge')).toEqual({ family: 'bridge' })
    expect(
      await laptop.net
        .session(a.runtime().identity.self()!.node)
        .rpcResult(written, { deadlineMs: 5000 })
    ).toEqual({ effects: 1 })
  }, 60_000)

  it('closes the open subscription of a blocked device and refuses a new one, until unblocked', async () => {
    const { a, join } = await authority()
    const laptop = await join(await inviteText(a), 'laptop')
    const stream = sharedStream(a, laptop.net)
    const session = () => laptop.net.session(a.runtime().identity.self()!.node)
    const received = vi.fn(),
      failed = vi.fn()
    const subscription = session().subscribe(stream.id, {
      onRecord: received,
      onCaughtUp: vi.fn(),
      onSnapshotInstalled: vi.fn(),
      onError: failed
    })
    cleanups.push(() => subscription.close())
    await stream.append(1)
    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(1))

    await a.request('bridge.policy', { node: laptop.node, blocked: true })
    await vi.waitFor(() => expect(failed).toHaveBeenCalledWith('forbidden'))
    await stream.append(2)
    expect(received).toHaveBeenCalledTimes(1)

    // Asking again is refused as well.
    const again = vi.fn()
    session().subscribe(stream.id, {
      onRecord: vi.fn(),
      onCaughtUp: vi.fn(),
      onSnapshotInstalled: vi.fn(),
      onError: again
    })
    await vi.waitFor(() => expect(again).toHaveBeenCalledWith('forbidden'))
    // Only that stream was refused: the connection, and what rides on it, stays up.
    expect(session().state()).toBe('open')

    await a.request('bridge.policy', { node: laptop.node, blocked: false })
    const resumed = vi.fn()
    const next = session().subscribe(stream.id, {
      onRecord: resumed,
      onCaughtUp: vi.fn(),
      onSnapshotInstalled: vi.fn(),
      onError: vi.fn()
    })
    cleanups.push(() => next.close())
    // It picks up from where it was: the record it missed while blocked arrives.
    await vi.waitFor(() => expect(resumed).toHaveBeenCalled())
  }, 60_000)

  it('refuses a blocked device appends and blob downloads, and serves them again after Unblock', async () => {
    const authorityStub: StreamAuthority = {
      canRead: () => true,
      append: () => ({ kind: 'stored', epoch: 1, seq: 1, recvTs: Date.now() }),
      canFetchBlob: () => true,
      acceptBlob: () => undefined
    }
    const { a, join } = await authority({ composeRuntime: () => ({ authority: authorityStub }) })
    const laptop = await join(await inviteText(a), 'laptop')
    const stream = sharedStream(a, laptop.net)
    const self = a.runtime().identity.self()!
    const bytes = Buffer.alloc(2_000, 7)
    const blob = `blb_${createHash('sha256').update(bytes).digest('hex')}` as BlobId
    const upload = a.runtime().blobs.begin(blob, bytes.length, false)
    upload.write(0, bytes)
    upload.commit()
    const eventId = newId('event')
    const withBlob = encodeEnvelope({
      v: 1,
      minor: 0,
      id: eventId,
      stream: stream.id,
      type: 'message.posted',
      crit: false,
      author: { user: self.user, node: self.node, keyEpoch: 1 },
      ts: Date.now(),
      body: { text: 'attachment' },
      blobs: [{ id: blob, bytes: bytes.length, mime: 'application/octet-stream', sealed: false }]
    })
    a.runtime().streams.appendAsAuthority(stream.id, {
      id: eventId,
      envelope: withBlob,
      sig: a.runtime().keys.signAsNode(withBlob),
      recvTs: Date.now()
    })
    a.runtime().blobs.addRef(blob, stream.id, eventId)
    const session = () => laptop.net.session(self.node)
    const write = () => {
      const id = newId('event')
      const envelope = encodeEnvelope({
        v: 1,
        minor: 0,
        id,
        stream: stream.id,
        type: 'message.posted',
        crit: false,
        author: { user: self.user, node: laptop.node, keyEpoch: 1 },
        ts: Date.now(),
        body: { text: 'from the laptop' }
      })
      return session().append(
        stream.id,
        id,
        envelope,
        laptop.net.runtime().keys.signAsNode(envelope)
      )
    }
    expect(await write()).toMatchObject({ epoch: 1, seq: 1 })
    expect(Buffer.from(await session().getBlob(stream.id, blob)).equals(bytes)).toBe(true)

    await a.request('bridge.policy', { node: laptop.node, blocked: true })
    await expect(write()).rejects.toMatchObject({ code: 'forbidden' })
    await expect(session().getBlob(stream.id, blob)).rejects.toMatchObject({ code: 'forbidden' })
    expect(session().state()).toBe('open')

    await a.request('bridge.policy', { node: laptop.node, blocked: false })
    expect(await write()).toMatchObject({ epoch: 1, seq: 1 })
    expect(Buffer.from(await session().getBlob(stream.id, blob)).equals(bytes)).toBe(true)
  }, 60_000)
})

describe('net_node_policy', () => {
  it('keeps limits across a restart and tells a listener only after the row is stored', () => {
    const profileDir = directory('net-policy-store-')
    const node = newId('node')
    let db = new NetDatabase({ profileDir })
    let policy = new SqliteNodePolicy(db, systemClock)
    expect(policy.get(node)).toMatchObject({
      blocked: false,
      maxPermissionMode: 'accept_edits',
      terminal: false,
      editor: false
    })
    const seen: boolean[] = []
    policy.onChange((event) => seen.push(policy.isBlocked(event.node)))
    policy.set(node, { blocked: true, terminal: true })
    expect(seen).toEqual([true])
    // A change inside a failing transaction is not reported and not kept.
    expect(() =>
      db.transaction(() => {
        policy.set(node, { blocked: false })
        throw new Error('rolled back')
      })
    ).toThrow('rolled back')
    expect(seen).toEqual([true])
    expect(policy.isBlocked(node)).toBe(true)
    db.close()

    db = new NetDatabase({ profileDir })
    cleanups.push(() => db.close())
    policy = new SqliteNodePolicy(db, systemClock)
    // The settings are kept as they were; what applies while blocked is nothing.
    expect(policy.saved(node)).toMatchObject({ blocked: true, terminal: true })
    expect(policy.get(node)).toMatchObject({
      blocked: true,
      terminal: false,
      editor: false,
      work: false,
      bots: 'off',
      agentReach: 'none',
      maxPermissionMode: 'ask'
    })
    expect(policy.isBlocked(node)).toBe(true)
    // A mode this build does not know reads as the strictest one.
    db.database
      .prepare("UPDATE net_node_policy SET max_permission_mode='root' WHERE node=?")
      .run(node)
    expect(policy.get(node).maxPermissionMode).toBe('ask')
  })
})
