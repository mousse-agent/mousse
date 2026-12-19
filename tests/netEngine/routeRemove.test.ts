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
})
