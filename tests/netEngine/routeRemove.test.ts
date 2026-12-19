/**
 * Remove on a pairing's own route (a hint approved at Connect): the helper is asked to remove it, and the pairing no
 * longer lists it among its approved routes, so the row does not come back as Available.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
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

  it('drops a removed Direct QUIC route by the helper’s name for it', async () => {
    const hOnG = g.mms.netEngine.status().devices[0]!.node
    const device = () => g.mms.netEngine.status().devices.find((row) => row.node === hOnG)
    await g.dispatch('netEngine.address.add', { node: hOnG, address: 'quic' }, true)
    expect(device()?.addresses).toContain('quic://direct')
    // The helper removed it; this profile stopped before writing that down.
    const known = fabric.network.knownFor(g.endpoint, h.endpoint)
    known.owner = known.owner.filter((route) => route !== 'quic://direct')
    known.approved.delete('quic://direct')
    known.removed.add('quic://direct')
    await fabric.restartEngine(g)
    await eventually(() => expect(device()?.addresses ?? []).not.toContain('quic://direct'))
  }, 120_000)
})
