/**
 * Remove on a pairing's own route (a hint approved at Connect): the helper is asked to remove it, and the pairing no
 * longer lists it among its approved routes, so the row does not come back as Available.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FakeRelays } from './fakeHelper'
import { eventually, Fabric, type Computer } from './checks/harness'

const identity = (name: string) => Buffer.from(`endpoint-${name}`).toString('hex')
const TUNNEL = 'wss://studio.example.com/mousse-net/1'

describe('removing a pairing’s own route', () => {
  const fabric = new Fabric()
  let h: Computer, g: Computer
  beforeAll(async () => {
    fabric.network.minor = 1
    fabric.network.routes.set(identity('h'), ['tcp://192.168.64.1:47100', TUNNEL])
    fabric.network.routes.set(identity('g'), ['tcp://192.168.64.2:47100'])
    for (const name of ['h', 'g']) fabric.network.ports.set(identity(name), 47100)
    h = await fabric.computer('h')
    g = await fabric.computer('g')
  }, 120_000)
  afterAll(() => fabric.close(), 120_000)

  it('drops it from the pairing’s approved routes', async () => {
    const { ownerOnCaller: hOnG } = await fabric.pair(h, g)
    const device = () => g.mms.netEngine.status().devices.find((row) => row.node === hOnG)
    await eventually(() => expect(device()?.approvedAddresses).toContain(TUNNEL))
    await g.dispatch('netEngine.route.remove', { node: hOnG, destination: TUNNEL }, true)
    expect(g.fake!.requests.filter((request) => request.op === 'peer.route.remove')).toEqual([
      expect.objectContaining({ identity: h.endpoint, destination: TUNNEL })
    ])
    expect(device()?.approvedAddresses ?? []).not.toContain(TUNNEL)
  }, 120_000)

  it('trusts the helper’s tombstone after a removal cut off before this profile saved it', async () => {
    const hOnG = g.mms.netEngine.status().devices[0]!.node
    const device = () => g.mms.netEngine.status().devices.find((row) => row.node === hOnG)
    const before = device()?.addresses ?? []
    await g.dispatch('netEngine.address.add', { node: hOnG, address: 'wss://other.example.com/mousse-net/1' }, true)
    const OTHER = (device()?.addresses ?? []).find((address) => !before.includes(address))!
    expect(OTHER).toMatch(/^wss:\/\/other\.example\.com/)
    // The helper removed it, and this profile stopped before writing that down: its row still lists the route.
    const known = fabric.network.knownFor(g.endpoint, h.endpoint)
    known.owner = known.owner.filter((route) => route !== OTHER)
    known.approved.delete(OTHER)
    known.removed.add(OTHER)
    await fabric.restartEngine(g)
    await eventually(() => expect(device()?.addresses ?? []).not.toContain(OTHER))
    expect(device()?.approvedAddresses ?? []).not.toContain(OTHER)
  }, 120_000)
})

/** Direct QUIC by the helper's name (`quic://direct`), on a pairing of its own with a relay route. */
describe('removing Direct QUIC', () => {
  const fabric = new Fabric()
  let h: Computer, g: Computer
  let hOnG = ''
  const relays: FakeRelays = { available: true, relays: [], peers: new Map(), grants: new Map() }
  const device = () => g.mms.netEngine.status().devices.find((row) => row.node === hOnG)
  beforeAll(async () => {
    fabric.network.minor = 1
    fabric.network.routes.set(identity('h'), ['tcp://192.168.65.1:47100'])
    fabric.network.routes.set(identity('g'), ['tcp://192.168.65.2:47100'])
    for (const name of ['h', 'g']) fabric.network.ports.set(identity(name), 47100)
    fabric.network.relays.set(identity('g'), relays)
    h = await fabric.computer('h')
    g = await fabric.computer('g')
    ;({ ownerOnCaller: hOnG } = await fabric.pair(h, g))
  }, 120_000)
  afterAll(() => fabric.close(), 120_000)

  it('is refused without a relay route, as the helper refuses it', async () => {
    await expect(g.dispatch('netEngine.address.add', { node: hOnG, address: 'quic' }, true)).rejects.toThrow(/through a relay/)
    expect(device()?.addresses ?? []).not.toContain('quic://direct')
  }, 60_000)

  it('drops a removed Direct QUIC route by the helper’s name, saved earlier as quic too', async () => {
    relays.peers.set(h.endpoint, {
      routes: [{ destination: 'relay://relay.example.net:443', relay: '44'.repeat(32), from: 'manifest', approved: true, source: 'manifest' }],
      manifest: { sequence: 1, issued_at: 1, expires_at: Math.floor(Date.now() / 1000) + 3600, stale: false },
      keys: true,
      caller: null
    })
    await g.dispatch('netEngine.address.add', { node: hOnG, address: 'quic' }, true)
    expect(device()?.addresses).toEqual(['quic://direct'])
    // A row saved before the rename lists it as `quic`; the helper removed it, and this profile stopped before
    // writing that down.
    const engine = g.mms.netEngine as unknown as { started: { peers: { setAddresses(node: string, addresses: string[]): unknown } } }
    engine.started.peers.setAddresses(hOnG, ['quic'])
    const known = fabric.network.knownFor(g.endpoint, h.endpoint)
    known.owner = known.owner.filter((route) => route !== 'quic://direct')
    known.approved.delete('quic://direct')
    known.removed.add('quic://direct')
    await fabric.restartEngine(g)
    await eventually(() => expect(device()?.addresses ?? []).toEqual([]))
  }, 120_000)
})
