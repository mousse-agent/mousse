/**
 * The routes on a device's row and the owner's choice among them: the helper keeps, measures and dials them, and the
 * row shows what it says.
 */
import { afterEach, expect, it, vi } from 'vitest'
import { newId } from '../../src/shared/net'
import { CHECK_ROUTE, eventually, Fabric, REAL_HELPER, type Computer } from './checks/harness'

const TUNNEL = 'wss://studio.example.com:443/mousse-net/1'

let fabric: Fabric | undefined
afterEach(async () => {
  vi.restoreAllMocks()
  await fabric?.close()
  fabric = undefined
}, 60_000)

const device = (on: Computer, node: string) => on.mms.netEngine.status().devices.find((row) => row.node === node)
const route = (on: Computer, node: string, key: string) => device(on, node)?.routes?.find((item) => item.key === key)
const add = (on: Computer, node: string, address: string, offline = false) =>
  on.dispatch('netEngine.address.add', { node, address, offline }, true)
const choose = (on: Computer, node: string, key: string) => on.dispatch('netEngine.route.choose', { node, key }, true)

/** Two computers on one same network over the fake helper, paired; `node` is the second one on the first. */
async function pair(name: string): Promise<{ desk: Computer; book: Computer; node: string }> {
  fabric = new Fabric()
  fabric.network.minor = 2
  for (const [who, last] of [['desk', 1], ['book', 2]] as const) {
    const identity = Buffer.from(`endpoint-${name}-${who}`).toString('hex')
    fabric.network.routes.set(identity, [`tcp://192.168.64.${last}:47100`])
    fabric.network.ports.set(identity, 47100)
  }
  const desk = await fabric.computer(`${name}-desk`)
  const book = await fabric.computer(`${name}-book`)
  const { callerOnOwner: node } = await fabric.pair(desk, book)
  await eventually(() => expect(device(desk, node)?.state).toBe('connected'))
  return { desk, book, node }
}

it.skipIf(!REAL_HELPER || !!CHECK_ROUTE)('measures the same network and keeps the choice of it through a restart, with a real helper', async () => {
  fabric = new Fabric()
  const desk = await fabric.computer('route-desk')
  const book = await fabric.computer('route-book')
  const { ownerOnCaller: node } = await fabric.pair(desk, book)
  await eventually(() => expect(device(book, node)?.rttMs).toEqual(expect.any(Number)))
  await choose(book, node, 'lan')
  await eventually(() => expect(device(book, node)?.routeChoice?.preferred).toBe('lan'))
  await fabric.restartHelper(book)
  await eventually(() => {
    expect(device(book, node)?.online).toBe(true)
    expect(device(book, node)?.routeChoice?.preferred).toBe('lan')
  })
  await expect(book.mms.netEngine.client(node).rpc('net.info', {}, { id: newId('rpc'), deadlineMs: 10_000 })).resolves.toBeDefined()
  await choose(book, node, 'automatic')
  await eventually(() => {
    expect(device(book, node)?.routeChoice?.preferred).toBeUndefined()
    expect(device(book, node)?.online).toBe(true)
  })
}, 120_000)

it.skipIf(REAL_HELPER)('keeps the round trip of the route in use fresh, and has the others measured once a minute', async () => {
  const realNow = Date.now
  let offset = 0
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
  const { desk, book, node } = await pair('rtt')
  fabric!.network.listening.set(book.endpoint, [TUNNEL])
  await add(desk, node, TUNNEL)
  const measured = () => desk.fake!.requests.filter((request) => request.op === 'peer.routes.refresh').length
  await eventually(() => expect(measured()).toBe(1))
  await eventually(() => expect(route(desk, node, TUNNEL)?.ms).toEqual(expect.any(Number)))
  desk.fake!.rttMs = 9
  offset = 31_000
  await eventually(() => expect(device(desk, node)?.rttMs).toBe(9))
  expect(measured()).toBe(1)
  offset = 62_000
  await eventually(() => {
    device(desk, node)
    expect(measured()).toBe(2)
  })
}, 120_000)

it.skipIf(REAL_HELPER)('uses the route its owner picks, says why one failed, and refuses one the device doesn’t have', async () => {
  const { desk, book, node } = await pair('pick')
  await add(desk, node, TUNNEL, true)
  const chosen = () => fabric!.network.record(desk.endpoint, book.endpoint).preferred
  // It isn't the device's, or doesn't answer: nothing is chosen, and what is in use stays.
  await expect(choose(desk, node, 'tcp://192.168.64.99:47100')).rejects.toThrow()
  await expect(choose(desk, node, TUNNEL)).rejects.toThrow()
  expect(chosen()).toBeNull()
  expect(device(desk, node)).toMatchObject({ online: true })
  expect(device(desk, node)?.routeChoice?.preferred).toBeUndefined()
  // The helper's reason is on the route's row; the page has the words for it.
  const kept = fabric!.network.record(desk.endpoint, book.endpoint).routes.find((item) => item.destination === TUNNEL)!
  kept.last_error = { code: 'route_not_allowed', reason: 'that computer has it off', at: 1 }
  desk.fake!.emit({ ev: 'peer.routes.changed', identity: book.endpoint })
  await eventually(() => expect(route(desk, node, TUNNEL)?.failed).toBe('route_not_allowed'))

  fabric!.network.listening.set(book.endpoint, [TUNNEL])
  await choose(desk, node, TUNNEL)
  expect(chosen()).toBe(TUNNEL)
  expect(device(desk, node)?.routeChoice?.preferred).toBe(TUNNEL)
  // The choice is the helper's: a restart of the app reads it again.
  await fabric!.restartEngine(desk)
  await eventually(() => expect(device(desk, node)?.routeChoice?.preferred).toBe(TUNNEL))
  await choose(desk, node, 'automatic')
  expect(chosen()).toBeNull()
  expect(device(desk, node)?.routeChoice?.preferred).toBeUndefined()
}, 120_000)

it.skipIf(REAL_HELPER)('takes a tunnel by its https link, as the address the helper dials', async () => {
  const { desk, node } = await pair('link')
  await add(desk, node, 'https://studio.example.com', true)
  expect(route(desk, node, TUNNEL)).toMatchObject({ way: 'tunnel', from: 'owner' })
}, 120_000)
