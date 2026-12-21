import { expect, it, vi } from 'vitest'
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

it.skipIf(REAL_HELPER)('does not re-probe an in-use LAN route after 60 s and keeps its RTT fresh from conn.rtt', async () => {
  const realNow = Date.now
  let offset = 0
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
  const fabric = new Fabric()
  const tunnel = 'wss://studio.example.com:443/mousse-net/1'
  fabric.network.minor = 2
  fabric.network.features = ['grant-roles', 'path-choice', 'direct-status']
  try {
    for (const [name, last] of [['desk', 1], ['book', 2]] as const) {
      const identity = Buffer.from(`endpoint-${name}`).toString('hex')
      fabric.network.routes.set(identity, [`tcp://192.168.64.${last}:47100`])
      fabric.network.ports.set(identity, 47100)
    }
    const desk = await fabric.computer('desk')
    const book = await fabric.computer('book')
    desk.fake!.rttMs = 2
    const { callerOnOwner: node } = await fabric.pair(desk, book)
    await desk.dispatch('netEngine.address.add', { node, address: tunnel }, true)
    // The add tried the tunnel once; the checks from here on find the helper busy.
    desk.fake!.busyProbes = true
    const device = () => desk.mms.netEngine.status().devices.find(row => row.node === node)
    const probes = () => desk.fake!.requests.filter(r => r.op === 'path.try' && !r.activate).slice(1)

    await eventually(() => {
      expect(device()?.rttMs).toBe(2)
      expect(device()?.routeChoice?.checks).toEqual(expect.arrayContaining([
        { key: 'local', ms: 2 }, { key: tunnel, busy: true }
      ]))
      expect(probes().filter(r => r.address === tunnel)).toHaveLength(1)
    })
    expect(probes().filter(r => r.way === 'lan')).toHaveLength(0)

    desk.fake!.rttMs = 9
    offset = 61_000
    await eventually(() => {
      expect(device()?.rttMs).toBe(9)
      expect(device()?.routeChoice?.checks).toEqual(expect.arrayContaining([
        { key: 'local', ms: 9 }, { key: tunnel, busy: true }
      ]))
      expect(probes().filter(r => r.address === tunnel)).toHaveLength(2)
    })
    expect(probes().filter(r => r.way === 'lan')).toHaveLength(0)
  } finally {
    vi.restoreAllMocks()
    await fabric.close()
  }
}, 120_000)

it.skipIf(REAL_HELPER)('measures approved paths, distinguishes busy and rejects arbitrary activation keys', async () => {
  const fabric = new Fabric()
  const tunnel = 'wss://studio.example.com:443/mousse-net/1'
  fabric.network.minor = 2
  fabric.network.features = ['grant-roles', 'path-choice', 'direct-status']
  try {
    for (const [name, last] of [['desk', 1], ['book', 2]] as const) {
      const identity = Buffer.from(`endpoint-${name}`).toString('hex')
      fabric.network.routes.set(identity, [`tcp://192.168.64.${last}:47100`])
      fabric.network.ports.set(identity, 47100)
    }
    const relay = 'relay://relay.example.net:443'
    const mousseRelay = `mousse-relay:${'22'.repeat(32)}`
    const relays: import('./fakeHelper').FakeRelays = { available: true, relays: [], peers: new Map(), grants: new Map() }
    fabric.network.relays.set(Buffer.from('endpoint-desk').toString('hex'), relays)
    const desk = await fabric.computer('desk')
    const book = await fabric.computer('book')
    desk.fake!.rttMs = 2
    desk.fake!.delayNextPreferenceRead = true
    const { callerOnOwner: node } = await fabric.pair(desk, book)
    // Do not request status here. The daemon must retry without the panel polling.
    await eventually(() => expect(desk.fake!.requests.filter(r => r.op === 'path.preference')).toHaveLength(2))
    await desk.dispatch('netEngine.address.add', { node, address: tunnel }, true)
    desk.fake!.busyProbes = true
    const view = () => desk.mms.netEngine.status().devices.find(row => row.node === node)?.routeChoice
    await eventually(() => expect(view()?.checks).toEqual(expect.arrayContaining([
      { key: 'local', ms: 2 }, { key: tunnel, busy: true }
    ])))
    relays.peers.set(book.endpoint, { routes: [
      { destination: relay, relay: '00'.repeat(32), from: 'manifest', approved: true, source: 'manifest' },
      { destination: mousseRelay, relay: '22'.repeat(32), relay_kind: 'mousse', from: 'manifest', approved: true, source: null }
    ], manifest: null, keys: true, caller: null })
    desk.fake!.emit({ ev: 'peer.relay.offered', identity: book.endpoint, destination: relay })
    await eventually(() => expect(view()?.checks).toEqual(expect.arrayContaining([
      { key: relay, standby: true }, { key: mousseRelay, standby: true }, { key: 'local', ms: 2 }
    ])))
    expect(desk.fake!.requests.some(r => r.op === 'path.try' && !r.activate && r.way === 'lan')).toBe(false)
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

it.skipIf(REAL_HELPER)('marks a route the other computer turned off later as refused, not just failed', async () => {
  const realNow = Date.now
  let offset = 0
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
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
    await desk.dispatch('netEngine.address.add', { node, address: tunnel }, true)
    const view = () => desk.mms.netEngine.status().devices.find(row => row.node === node)?.routeChoice
    await eventually(() => expect(view()?.checks).toContainEqual({ key: tunnel, ms: 7 }))
    // Book's grant for desk leaves the tunnel out from now on; the next check, a minute later, hears so.
    desk.fake!.refusedWays.add('tunnel')
    offset = 61_000
    await eventually(() => expect(view()?.checks).toContainEqual({ key: tunnel, failed: true, refused: true }))
  } finally {
    vi.restoreAllMocks()
    await fabric.close()
  }
}, 120_000)

it.skipIf(REAL_HELPER)('adds a tunnel by its https link, trying it at the address the helper dials', async () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  try {
    for (const [name, last] of [['link-desk', 1], ['link-book', 2]] as const) {
      const identity = Buffer.from(`endpoint-${name}`).toString('hex')
      fabric.network.routes.set(identity, [`tcp://192.168.66.${last}:47100`])
      fabric.network.ports.set(identity, 47100)
    }
    const desk = await fabric.computer('link-desk')
    const book = await fabric.computer('link-book')
    const { callerOnOwner: node } = await fabric.pair(desk, book)
    await desk.dispatch('netEngine.address.add', { node, address: 'https://studio.example.com' }, true)
    const device = () => desk.mms.netEngine.status().devices.find(row => row.node === node)
    expect(device()?.addresses).toContain('wss://studio.example.com/mousse-net/1')
    const tries = desk.fake!.requests.filter(r => r.op === 'path.try' && !r.activate && r.way === 'direct')
    expect(tries[0]).toMatchObject({ identity: book.endpoint, address: 'wss://studio.example.com:443/mousse-net/1' })
    await eventually(() => expect(device()?.routeChoice?.checks).toContainEqual({ key: 'wss://studio.example.com/mousse-net/1', ms: 7 }))
  } finally {
    await fabric.close()
  }
}, 120_000)

// A route the other computer won't take is never saved: Add address tries it first, and says why.
it.skipIf(REAL_HELPER).each([
  ['the other computer doesn’t allow its way', (fake: import('./fakeHelper').FakeHelper, route: string) => fake.refusedWays.add('tunnel') && route,
    /^refused-book computer doesn’t allow Tunnel from this computer\. To turn it on, open Settings → Devices on refused-book computer, pick refused-desk computer, then Allow a way in\.$/],
  ['nothing answers at the address', (fake: import('./fakeHelper').FakeHelper, route: string) => fake.unreachable.add(route) && route,
    /^Couldn’t reach refused-book computer at this address\. Check the address, and that refused-book computer is on\.$/]
] as const)('refuses an address, saving nothing, when %s', async (_case, refuse, words) => {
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
    refuse(desk.fake!, tunnel)
    await expect(desk.dispatch('netEngine.address.add', { node, address: tunnel }, true)).rejects.toThrow(words)
    const device = desk.mms.netEngine.status().devices.find(row => row.node === node)
    expect(device?.addresses ?? []).not.toContain(tunnel)
    expect(device?.routeChoice?.checks.map(check => check.key)).not.toContain(tunnel)
    // The helper was given it to try, then its list back without it.
    const sets = desk.fake!.requests.filter(r => r.op === 'peer.addresses.set' && r.identity === book.endpoint)
    expect(sets.at(-2)?.routes).toContain(tunnel)
    expect(sets.at(-1)?.routes).not.toContain(tunnel)
  } finally {
    await fabric.close()
  }
}, 120_000)

it.skipIf(REAL_HELPER)('does not re-probe an in-use LAN route after 60 s and keeps its RTT fresh from conn.rtt', async () => {
  const realNow = Date.now
  let offset = 0
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
  const fabric = new Fabric()
  const tunnel = 'wss://studio.example.com:443/mousse-net/1'
  fabric.network.minor = 2
  fabric.network.features = ['grant-roles', 'path-choice', 'direct-status']
  try {
    for (const [name, last] of [['desk', 1], ['book', 2]] as const) {
      const identity = Buffer.from(`endpoint-${name}`).toString('hex')
      fabric.network.routes.set(identity, [`tcp://192.168.64.${last}:47100`])
      fabric.network.ports.set(identity, 47100)
    }
    const desk = await fabric.computer('desk')
    const book = await fabric.computer('book')
    desk.fake!.rttMs = 2
    const { callerOnOwner: node } = await fabric.pair(desk, book)
    await desk.dispatch('netEngine.address.add', { node, address: tunnel }, true)
    // The add tried the tunnel once; the checks from here on find the helper busy.
    desk.fake!.busyProbes = true
    const device = () => desk.mms.netEngine.status().devices.find(row => row.node === node)
    const probes = () => desk.fake!.requests.filter(r => r.op === 'path.try' && !r.activate).slice(1)

    await eventually(() => {
      expect(device()?.rttMs).toBe(2)
      expect(device()?.routeChoice?.checks).toEqual(expect.arrayContaining([
        { key: 'local', ms: 2 }, { key: tunnel, busy: true }
      ]))
      expect(probes().filter(r => r.address === tunnel)).toHaveLength(1)
    })
    expect(probes().filter(r => r.way === 'lan')).toHaveLength(0)

    desk.fake!.rttMs = 9
    offset = 61_000
    await eventually(() => {
      expect(device()?.rttMs).toBe(9)
      expect(device()?.routeChoice?.checks).toEqual(expect.arrayContaining([
        { key: 'local', ms: 9 }, { key: tunnel, busy: true }
      ]))
      expect(probes().filter(r => r.address === tunnel)).toHaveLength(2)
    })
    expect(probes().filter(r => r.way === 'lan')).toHaveLength(0)
  } finally {
    vi.restoreAllMocks()
    await fabric.close()
  }
}, 120_000)
