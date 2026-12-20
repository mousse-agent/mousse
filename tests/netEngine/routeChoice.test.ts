import { expect, it } from 'vitest'
import { eventually, Fabric, REAL_HELPER } from './checks/harness'

it.skipIf(REAL_HELPER)('measures approved paths, distinguishes busy and rejects arbitrary activation keys', async () => {
  const fabric = new Fabric()
  const tunnel = 'wss://studio.example.com:443/mousse-net/1'
  fabric.network.minor = 2
  fabric.network.features = ['grant-roles', 'path-choice']
  try {
    for (const [name, last] of [['desk', 1], ['book', 2]] as const) {
      const identity = Buffer.from(`endpoint-${name}`).toString('hex')
      fabric.network.routes.set(identity, [`tcp://192.168.64.${last}:47100`])
      fabric.network.ports.set(identity, 47100)
    }
    const desk = await fabric.computer('desk')
    const book = await fabric.computer('book')
    const { callerOnOwner: node } = await fabric.pair(desk, book)
    await desk.dispatch('netEngine.address.add', { node, address: tunnel }, true)
    const view = () => desk.mms.netEngine.status().devices.find(row => row.node === node)?.routeChoice
    await eventually(() => expect(view()?.checks).toEqual(expect.arrayContaining([
      { key: 'local', ms: 4 }, { key: tunnel, busy: true }
    ])))
    const choose = (key: string) => desk.dispatch('netEngine.route.choose', { node, key }, true)
    const attempts = () => desk.fake!.requests.filter(r => r.op === 'path.try' && r.activate)
    await expect(choose('tcp://192.168.64.99:47100')).rejects.toThrow()
    expect(attempts()).toHaveLength(0)
    await expect(choose(tunnel)).rejects.toThrow()
    expect(attempts()).toEqual([expect.objectContaining({
      identity: book.endpoint, way: 'direct', address: tunnel, activate: true
    })])
    await choose('automatic')
    expect(desk.fake!.requests).toContainEqual(expect.objectContaining({
      op: 'path.preference', identity: book.endpoint, preference: null
    }))
  } finally {
    await fabric.close()
  }
}, 120_000)
