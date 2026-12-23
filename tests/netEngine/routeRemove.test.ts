/**
 * Remove on a route of a device: the helper takes it off for good. No pairing, address the device says or restart
 * brings it back, and nothing of it is kept in this app.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eventually, Fabric, type Computer } from './checks/harness'

const identity = (name: string) => Buffer.from(`endpoint-${name}`).toString('hex')
const TUNNEL = 'wss://studio.example.com/mousse-net/1'
const RELAY = 'relay://relay.example.net:443'

describe('removing a route', () => {
  const fabric = new Fabric()
  let h: Computer, g: Computer
  let hOnG = ''
  const device = () => g.mms.netEngine.status().devices.find((row) => row.node === hOnG)
  const keys = () => device()?.routes?.map((route) => route.key) ?? []
  const removed = () => g.fake!.requests.filter((request) => request.op === 'peer.route.remove').map((request) => request.destination)
  beforeAll(async () => {
    fabric.network.routes.set(identity('h'), ['tcp://192.168.64.1:47100', TUNNEL])
    fabric.network.routes.set(identity('g'), ['tcp://192.168.64.2:47100'])
    for (const name of ['h', 'g']) fabric.network.ports.set(identity(name), 47100)
    fabric.network.relays.set(identity('g'), { available: true, relays: [], peers: new Map(), grants: new Map() })
    h = await fabric.computer('h')
    g = await fabric.computer('g')
    ;({ ownerOnCaller: hOnG } = await fabric.pair(h, g))
  }, 120_000)
  afterAll(() => fabric.close(), 120_000)

  it('drops the one the pairing came with, also after a restart', async () => {
    await eventually(() => expect(keys()).toContain(TUNNEL))
    await g.dispatch('netEngine.route.remove', { node: hOnG, destination: TUNNEL }, true)
    expect(removed()).toEqual([TUNNEL])
    expect(keys()).not.toContain(TUNNEL)
    await fabric.restartEngine(g)
    await eventually(() => expect(device()?.state).toBe('connected'))
    expect(keys()).not.toContain(TUNNEL)
  }, 120_000)

  it('shows a route gone that the helper removed though its answer never came', async () => {
    const other = 'wss://other.example.com:443/mousse-net/1'
    await g.dispatch('netEngine.address.add', { node: hOnG, address: other, offline: true }, true)
    expect(keys()).toContain(other)
    fabric.network.records.remove(fabric.network.record(g.endpoint, h.endpoint), other)
    await fabric.restartEngine(g)
    await eventually(() => expect(device()?.state).toBe('connected'))
    expect(keys()).not.toContain(other)
  }, 120_000)

  it('takes Direct QUIC only beside a relay, and removes it by its name', async () => {
    await expect(g.dispatch('netEngine.address.add', { node: hOnG, address: 'quic' }, true)).rejects.toThrow(/needs a relay/)
    expect(keys()).not.toContain('quic://direct')
    fabric.network.relays.get(g.endpoint)!.peers.set(h.endpoint, { routes: [{ destination: RELAY, relay_kind: 'other' }], manifest: null })
    g.fake!.emit({ ev: 'peer.routes.changed', identity: h.endpoint })
    await eventually(() => expect(keys()).toEqual(expect.arrayContaining([RELAY, 'quic://direct'])))
    await g.dispatch('netEngine.route.remove', { node: hOnG, destination: 'quic://direct' }, true)
    expect(removed().at(-1)).toBe('quic://direct')
    expect(keys()).toContain(RELAY)
    expect(keys()).not.toContain('quic://direct')
  }, 120_000)
})
