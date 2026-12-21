import { expect, it } from 'vitest'
import { newId } from '../../src/shared/net'
import { CHECK_ROUTE, eventually, Fabric, REAL_HELPER } from './checks/harness'

it.skipIf(!REAL_HELPER || !!CHECK_ROUTE)('measures and selects LAN through two disposable local helpers', async () => {
  const fabric = new Fabric()
  try {
    const desk = await fabric.computer('route-desk')
    const book = await fabric.computer('route-book')
    const { ownerOnCaller: node } = await fabric.pair(desk, book)
    const view = () => book.mms.netEngine.status().devices.find(row => row.node === node)
    await eventually(() => expect(view()?.routeChoice?.checks).toContainEqual({ key: 'local', ms: expect.any(Number) }))
    await book.dispatch('netEngine.route.choose', { node, key: 'local' }, true)
    await eventually(() => expect(view()?.routeChoice?.preferred).toBe('local'))
    await fabric.restartHelper(book)
    await eventually(() => {
      expect(view()?.online).toBe(true)
      expect(view()?.routeChoice?.preferred).toBe('local')
    })
    await expect(book.mms.netEngine.client(node).rpc('net.info', {}, {
      id: newId('rpc'), deadlineMs: 10_000
    })).resolves.toBeDefined()
    await book.dispatch('netEngine.route.choose', { node, key: 'automatic' }, true)
    await eventually(() => {
      expect(view()?.routeChoice?.checks.find(c => c.key === 'local')?.ms).toEqual(expect.any(Number))
      expect(view()?.routeChoice?.preferred).toBeUndefined()
      expect(view()?.online).toBe(true)
    })
  } finally {
    await fabric.close()
  }
}, 120_000)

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
    const relay = 'relay://relay.example.net:443'
    const relays: import('./fakeHelper').FakeRelays = { available: true, relays: [], peers: new Map(), grants: new Map() }
    fabric.network.relays.set(Buffer.from('endpoint-desk').toString('hex'), relays)
    const desk = await fabric.computer('desk')
    const book = await fabric.computer('book')
    desk.fake!.delayNextPreferenceRead = true
    const { callerOnOwner: node } = await fabric.pair(desk, book)
    // Do not request status here. The daemon must retry without the panel polling.
    await eventually(() => expect(desk.fake!.requests.filter(r => r.op === 'path.preference')).toHaveLength(2))
    await desk.dispatch('netEngine.address.add', { node, address: tunnel }, true)
    const view = () => desk.mms.netEngine.status().devices.find(row => row.node === node)?.routeChoice
    await eventually(() => expect(view()?.checks).toEqual(expect.arrayContaining([
      { key: 'local', ms: 4 }, { key: tunnel, busy: true }
    ])))
    relays.peers.set(book.endpoint, { routes: [{ destination: relay, relay: '00'.repeat(32), from: 'manifest',
      approved: true, source: 'manifest' }], manifest: null, keys: true, caller: null })
    desk.fake!.emit({ ev: 'peer.relay.offered', identity: book.endpoint, destination: relay })
    await eventually(() => expect(view()?.checks).toEqual(expect.arrayContaining([
      { key: relay, standby: true }, { key: 'local', ms: 4 }
    ])))
    expect(desk.fake!.requests.some(r => r.op === 'path.try' && r.way === 'relay')).toBe(false)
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

it.skipIf(REAL_HELPER)('marks a route the other computer refuses over its way as refused, not just failed', async () => {
  const fabric = new Fabric()
  const tunnel = 'wss://studio.example.com:443/mousse-net/1'
  fabric.network.minor = 2
  try {
    for (const [name, last] of [['refused-desk', 1], ['refused-book', 2]] as const) {
      const identity = Buffer.from(`endpoint-${name}`).toString('hex')
      fabric.network.routes.set(identity, [`tcp://192.168.65.${last}:47100`])
      fabric.network.ports.set(identity, 47100)
    }
    const desk = await fabric.computer('refused-desk')
    const book = await fabric.computer('refused-book')
    const { callerOnOwner: node } = await fabric.pair(desk, book)
    // Book's grant for desk leaves out the way a typed address is tried over.
    desk.fake!.refusedWays.add('direct')
    await desk.dispatch('netEngine.address.add', { node, address: tunnel }, true)
    const view = () => desk.mms.netEngine.status().devices.find(row => row.node === node)?.routeChoice
    await eventually(() => expect(view()?.checks).toContainEqual({ key: tunnel, failed: true, refused: true }))
  } finally {
    await fabric.close()
  }
}, 120_000)
