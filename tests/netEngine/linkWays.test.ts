/**
 * One way to a device on or off (`netEngine.way.set`): off carries nothing in either direction and keeps its routes, on
 * brings them back, the last one goes only when forced, and nothing but the owner brings a way back. Every way that is
 * not off is open to the device, whichever one it was paired over. And where a device says it can be reached.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import { GRANT_WAYS, type GrantWay } from '../../src/shared/netEngine/local'
import { eventually as waitFor, type Computer } from './checks/harness'
import { computer, device, fabricOf, sleep, stored } from './linkStateKit'

vi.hoisted(() => {
  Object.assign(process.env, {
    MOUSSE_NET_ENGINE_PAIRING_RETRY_MS: '150',
    MOUSSE_NET_ENGINE_RELAY_READ_DEBOUNCE_MS: '20'
  })
})

const eventually = (check: () => void) => waitFor(check, 10_000)
const TAILNET = 'tcp://100.101.7.9:47100'
const TUNNEL = 'wss://studio.example.com:443/mousse-net/1'
const RELAY = 'relay://relay.example.net:443'
/** Every way a device may come in by, less `off`. */
const allBut = (...off: GrantWay[]) => GRANT_WAYS.filter((way) => !off.includes(way))

describe('one way to a device', () => {
  const fabric = fabricOf()
  afterAll(() => fabric.close(), 60_000)

  const way = (on: Computer, node: NodeId, which: string, state: boolean, force?: boolean) =>
    on.dispatch('netEngine.way.set', { node, way: which, on: state, ...(force === undefined ? {} : { force }) }, true)
  /** Kept though nothing answers there now, as "Save anyway" does. */
  const add = (on: Computer, node: NodeId, address: string) => on.dispatch('netEngine.address.add', { node, address, offline: true }, true)
  /** The ways that are on between `on` and `to`, as `on`'s helper keeps them. */
  const letIn = (on: Computer, to: Computer): string[] => fabric.network.record(on.endpoint, to.endpoint).ways
  /** What `on`'s helper holds of `to`, less the same network. */
  const routes = (on: Computer, to: Computer, status = 'active') =>
    fabric.network.record(on.endpoint, to.endpoint).routes.filter((route) => route.status === status && route.way !== 'lan').map((route) => route.destination)
  /** The routes the page shows, less the same network. */
  const shown = (on: Computer, node: NodeId) => (device(on, node)?.routes ?? []).filter((route) => route.way !== 'lan').map((route) => route.key)

  async function pair(name: string): Promise<{ a: Computer; b: Computer; bOnA: NodeId; aOnB: NodeId }> {
    const b = await computer(fabric, `${name}-b`),
      a = await computer(fabric, `${name}-a`)
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(b, a)
    await eventually(() => expect(device(a, ownerOnCaller)?.state).toBe('connected'))
    await eventually(() => {
      expect(letIn(a, b)).toEqual(allBut())
      expect(letIn(b, a)).toEqual(allBut())
    })
    return { a, b, bOnA: ownerOnCaller, aOnB: callerOnOwner }
  }
  it('turns Tailscale off in both directions, and on again as it was', async () => {
    const { a, b, bOnA } = await pair('tail')
    await add(a, bOnA, TAILNET)
    await add(a, bOnA, TUNNEL)
    const seen = await way(a, bOnA, 'tailnet', false)
    expect(seen.devices.find((row: { node: string }) => row.node === bOnA).waysOff).toEqual(['tailnet'])
    expect(letIn(a, b)).toEqual(allBut('tailnet'))
    expect(device(a, bOnA)?.inbound?.ways).toEqual(allBut('tailnet'))
    // Its route is kept for when the way is on again, and not dialled until then.
    expect(shown(a, bOnA)).toEqual([TAILNET, TUNNEL])
    expect(fabric.network.candidates(a.endpoint, b.endpoint)).not.toContain(TAILNET)
    await way(a, bOnA, 'tailnet', true)
    expect(letIn(a, b)).toEqual(allBut())
    expect(fabric.network.candidates(a.endpoint, b.endpoint)).toContain(TAILNET)
    expect(device(a, bOnA)?.waysOff).toBeUndefined()
    expect(shown(a, bOnA)).toEqual([TAILNET, TUNNEL])
  }, 60_000)

  it('carries nothing over a way that is off, whichever computer calls, until it is on again', async () => {
    const { a, b, bOnA, aOnB } = await pair('nothing')
    await way(a, bOnA, 'lan', false, true)
    await eventually(() => {
      expect(a.mms.netEngine.online(bOnA)).toBe(false)
      expect(b.mms.netEngine.online(aOnB)).toBe(false)
    })
    await expect(b.mms.netEngine.dial(aOnB)).rejects.toBeTruthy()
    await expect(a.mms.netEngine.dial(bOnA)).rejects.toBeTruthy()
    await fabric.restartHelper(a)
    await expect(b.mms.netEngine.dial(aOnB)).rejects.toBeTruthy()
    expect(a.mms.netEngine.online(bOnA)).toBe(false)
    await way(a, bOnA, 'lan', true)
    await fabric.connect(b, aOnB)
    await fabric.connect(a, bOnA)
  }, 60_000)

  it('turns Direct QUIC off and on with the relay it goes through', async () => {
    const { a, b, bOnA } = await pair('relay')
    // The other computer names a relay it is reached through: it is used, and nobody is asked.
    fabric.network.relays.set(a.endpoint, {
      available: true,
      relays: [],
      peers: new Map([[b.endpoint, { routes: [{ destination: RELAY, relay_kind: 'other' }], manifest: null }]]),
      grants: new Map()
    })
    a.fake!.emit({ ev: 'peer.routes.changed', identity: b.endpoint })
    await eventually(() => expect(shown(a, bOnA)).toEqual([RELAY, 'quic://direct']))
    const used = async () => {
      const { peers } = (await a.engine.request('peers.list')) as { peers: Array<{ identity: string; ways: string[]; routes: Array<{ way: string; status: string }> }> }
      const peer = peers.find((one) => one.identity === b.endpoint)!
      return peer.routes.filter((route) => route.status === 'active' && peer.ways.includes(route.way)).map((route) => route.way)
    }
    expect(await used()).toEqual(['lan', 'relay', 'quic'])
    await way(a, bOnA, 'relay', false)
    expect(letIn(a, b)).toEqual(allBut('relay', 'quic'))
    expect(await used()).toEqual(['lan'])
    await expect(add(a, bOnA, 'quic')).rejects.toMatchObject({ details: { reason: 'way_off' } })
    await way(a, bOnA, 'relay', true)
    expect(letIn(a, b)).toEqual(allBut())
    expect(await used()).toEqual(['lan', 'relay', 'quic'])
    expect(device(a, bOnA)?.waysOff).toBeUndefined()
  }, 60_000)

  it('turns the SSH route off and on', async () => {
    const b = await computer(fabric, 'ssh-b'),
      a = await computer(fabric, 'ssh-a')
    await fabric.sshServer('ssh-b.test', b)
    const { routeId } = await a.dispatch('netEngine.ssh.resolve', { target: 'me@ssh-b.test' }, true)
    const { sha256 } = await a.dispatch('netEngine.ssh.probe', { routeId, host: 'ssh-b.test' }, true)
    await a.dispatch('netEngine.ssh.trust', { routeId, sha256, host: 'ssh-b.test' }, true)
    await a.dispatch('netEngine.ssh.profiles', { routeId, host: 'ssh-b.test', user: 'me' }, true)
    const selector = b.mms.sshRemote()!.selectorOf(b.mms.netEngine.profileDir)
    const choice = { routeId, target: 'me@ssh-b.test', host: 'ssh-b.test', user: 'me', selector }
    const { node } = await a.dispatch('netEngine.ssh.connect', choice, true)
    await eventually(() => expect(device(a, node)?.state).toBe('connected'))
    await expect(way(a, node, 'ssh', false)).rejects.toMatchObject({ details: { reason: 'last_way' } })
    await add(a, node, TUNNEL)
    await way(a, node, 'ssh', false)
    expect(device(a, node)).toMatchObject({ waysOff: ['ssh'] })
    const ssh = `ssh://mousse-${routeId}`
    expect(fabric.network.records.dialled(a.endpoint, b.endpoint).map((route) => route.destination)).not.toContain(ssh)
    // Another route changes: the SSH one stays off.
    await add(a, node, TAILNET)
    expect(device(a, node)).toMatchObject({ waysOff: ['ssh'] })
    await way(a, node, 'ssh', true)
    expect(shown(a, node)).toEqual([ssh, TUNNEL, TAILNET])
    await eventually(() => expect(device(a, node)?.state).toBe('connected'))
  }, 60_000)

  it('turns off the last way only when forced, and lets nothing in then', async () => {
    const b = await computer(fabric, 'last-b'),
      a = await computer(fabric, 'last-a')
    const { callerOnOwner } = await fabric.pair(a, b, { back: false })
    await eventually(() => expect(letIn(a, b)).toEqual(allBut()))
    // `a` is set up for the same network alone, so that is the last one, whatever else `b` may use.
    await expect(way(a, callerOnOwner, 'lan', false)).rejects.toMatchObject({ details: { reason: 'last_way' } })
    expect(letIn(a, b)).toEqual(allBut())
    expect(device(a, callerOnOwner)?.waysOff).toBeUndefined()
    // Forced, it goes; the others stay open to it, for when this computer is set up for one.
    await way(a, callerOnOwner, 'lan', false, true)
    expect(letIn(a, b)).toEqual(allBut('lan'))
    for (const item of ['tailnet', 'public', 'tunnel', 'ssh', 'relay']) await way(a, callerOnOwner, item, false, true)
    expect(letIn(a, b)).toEqual([])
    expect(device(a, callerOnOwner)?.inbound?.ways).toEqual([])
    await way(a, callerOnOwner, 'lan', true)
    expect(letIn(a, b)).toEqual(['lan'])
  }, 60_000)

  it('changes nothing when the helper can’t save it, and says so', async () => {
    const { a, b, bOnA } = await pair('cut')
    a.fake!.refuse('peer.set_ways', 'store_failed')
    await expect(way(a, bOnA, 'tailnet', false)).rejects.toBeTruthy()
    expect(device(a, bOnA)?.waysOff).toBeUndefined()
    expect(letIn(a, b)).toEqual(allBut())
    await way(a, bOnA, 'tailnet', false)
    expect(device(a, bOnA)?.waysOff).toEqual(['tailnet'])
  }, 60_000)

  it('shows what the helper kept when a save failed after it was in place', async () => {
    const { a, b, bOnA } = await pair('late')
    // The list is in the file, though the helper couldn't make sure of it.
    fabric.network.records.setWays(fabric.network.record(a.endpoint, b.endpoint), allBut('tailnet'))
    a.fake!.refuse('peer.set_ways', 'store_failed')
    await expect(way(a, bOnA, 'tunnel', false)).rejects.toBeTruthy()
    expect(device(a, bOnA)?.waysOff).toEqual(['tailnet'])
  }, 60_000)

  it('decides on the ways as they are now, though they changed since the page read them', async () => {
    const { a, b, bOnA } = await pair('stale')
    const release = a.fake!.hold('peer.set_ways')
    const off = way(a, bOnA, 'tailnet', false)
    await eventually(() => expect(a.fake!.held('peer.set_ways')).toBe(1))
    fabric.network.records.setWays(fabric.network.record(a.endpoint, b.endpoint), allBut('tunnel'))
    release()
    await off
    expect(letIn(a, b)).toEqual(allBut('tailnet', 'tunnel'))
  }, 60_000)

  it('keeps a way off through a restart, and when the device names an address of it', async () => {
    const { a, b, bOnA } = await pair('again')
    await way(a, bOnA, 'tailnet', false)
    reachable(b, TAILNET)
    await fabric.restartEngine(a)
    await eventually(() => expect(shown(a, bOnA)).toEqual([TAILNET]))
    expect(letIn(a, b)).toEqual(allBut('tailnet'))
    expect(device(a, bOnA)?.waysOff).toEqual(['tailnet'])
    expect(fabric.network.candidates(a.endpoint, b.endpoint)).not.toContain(TAILNET)
    await expect(add(a, bOnA, 'tcp://100.101.7.20:47100')).rejects.toMatchObject({ details: { reason: 'way_off' } })
  }, 60_000)

  /** What `on` can be reached at, as its helper says. */
  const reachable = (on: Computer, tailnet?: string, tunnel?: string) =>
    fabric.network.ways.set(on.endpoint, [
      { way: 'lan', state: 'ready', routes: ['tcp://192.168.64.200:47100'] },
      { way: 'public', state: 'off', reason: 'not_configured', routes: ['tcp://93.184.216.34:47100'] },
      { way: 'tailnet', state: tailnet ? 'ready' : 'off', routes: tailnet ? [tailnet] : [] },
      { way: 'tunnel', state: tunnel ? 'ready' : 'off', routes: tunnel ? [tunnel] : [] }
    ])

  it('dials a device where it says it can be reached, with nobody asked, as long as it says so', async () => {
    const b = await computer(fabric, 'learn-b'),
      a = await computer(fabric, 'learn-a')
    reachable(b, TAILNET, TUNNEL)
    const { ownerOnCaller: bOnA } = await fabric.pair(b, a)
    const holds = (...addresses: string[]) =>
      eventually(() => {
        expect(shown(a, bOnA)).toEqual(addresses)
        expect(routes(a, b)).toEqual(addresses)
      })
    await holds(TAILNET, TUNNEL)
    // Its Tailscale address changed, and its tunnel is gone; what the owner typed here stays.
    await add(a, bOnA, 'tcp://93.184.216.35:47100')
    const next = 'tcp://100.101.7.10:47100'
    reachable(b, next)
    await fabric.restartEngine(a)
    await holds('tcp://93.184.216.35:47100', next)
  }, 60_000)

  it('keeps an address the owner typed, also once the device said it and says it no more', async () => {
    const b = await computer(fabric, 'typed-b'),
      a = await computer(fabric, 'typed-a')
    reachable(b)
    const { ownerOnCaller: bOnA } = await fabric.pair(b, a)
    await add(a, bOnA, TAILNET)
    const says = async (...addresses: string[]) => {
      const heard = () => a.fake!.requests.filter((sent) => sent.op === 'peer.routes.device').length
      reachable(b, addresses[0])
      await fabric.restartEngine(a)
      await eventually(() => expect(heard()).toBeGreaterThan(0))
      await eventually(() => expect(a.fake!.requests.findLast((sent) => sent.op === 'peer.routes.device')?.routes).toEqual(addresses))
    }
    await says(TAILNET)
    // Turned off and on meanwhile, it is still the owner's.
    await way(a, bOnA, 'tailnet', false)
    await way(a, bOnA, 'tailnet', true)
    await says()
    expect(shown(a, bOnA)).toEqual([TAILNET])
    expect(device(a, bOnA)?.routes?.find((route) => route.key === TAILNET)?.from).toBe('owner')
    // Removed by its owner it is gone for good: said again, it does not come back.
    await a.dispatch('netEngine.route.remove', { node: bOnA, destination: TAILNET }, true)
    expect(shown(a, bOnA)).toEqual([])
    await says(TAILNET)
    expect(shown(a, bOnA)).toEqual([])
    expect(fabric.network.candidates(a.endpoint, b.endpoint)).not.toContain(TAILNET)
    // Until the owner adds it again.
    await add(a, bOnA, TAILNET)
    expect(shown(a, bOnA)).toEqual([TAILNET])
  }, 60_000)

  it('puts a new address in the place of an old one, or keeps the old one when it can’t', async () => {
    const { a, b, bOnA } = await pair('moved')
    const old = 'tcp://93.184.216.35:47100',
      next = 'tcp://93.184.216.36:47100'
    const change = (address: string, replaces: string, offline = false) =>
      a.dispatch('netEngine.address.add', { node: bOnA, address, replaces, offline }, true)
    await add(a, bOnA, old)
    await expect(change('nowhere', old)).rejects.toMatchObject({ details: { reason: 'bad_address' } })
    // Nothing answers at the new one: it is refused, with the choice to save it all the same.
    await expect(change(next, old)).rejects.toMatchObject({ code: 'route_unreachable', details: { canSave: true } })
    expect(routes(a, b)).toEqual([old])
    await change(next, old, true)
    expect(routes(a, b)).toEqual([next])
    expect(shown(a, bOnA)).toEqual([next])
    // The same one again is no change. One that answers needs no word more.
    await change(next, next, true)
    expect(shown(a, bOnA)).toEqual([next])
    fabric.network.listening.set(b.endpoint, [old])
    await change(old, next)
    expect(shown(a, bOnA)).toEqual([old])
  }, 60_000)

  it('takes no address of a way that is being turned off', async () => {
    const { a, bOnA } = await pair('meanwhile')
    const release = a.fake!.hold('peer.set_ways')
    const off = way(a, bOnA, 'tailnet', false)
    await eventually(() => expect(a.fake!.held('peer.set_ways')).toBe(1))
    const added = add(a, bOnA, 'tcp://100.101.7.12:47100').catch((error: unknown) => error)
    await sleep(100)
    release()
    await off
    expect(await added).toMatchObject({ details: { reason: 'way_off' } })
    expect(shown(a, bOnA)).toEqual([])
  }, 60_000)

  it('says on the other computer that a way is off here, and takes in where that one moved meanwhile', async () => {
    const b = await computer(fabric, 'told-b'),
      a = await computer(fabric, 'told-a')
    reachable(b, TAILNET)
    reachable(a, 'tcp://100.101.7.8:47100')
    const { callerOnOwner: aOnB, ownerOnCaller: bOnA } = await fabric.pair(b, a)
    const both = (onA: string[], onB: string[]) =>
      eventually(() => {
        expect(shown(a, bOnA)).toEqual(onA)
        expect(shown(b, aOnB)).toEqual(onB)
      })
    await both([TAILNET], ['tcp://100.101.7.8:47100'])
    await way(a, bOnA, 'tailnet', false)
    await eventually(() => expect(device(b, aOnB)?.offThere).toEqual(['tailnet']))
    await both([TAILNET], [])
    // It moved while the way was off here: the new address is the one used after.
    const moved = 'tcp://100.101.7.11:47100'
    reachable(b, moved)
    await a.mms.netEngine.accessThere(bOnA)
    await both([moved], [])
    await way(a, bOnA, 'tailnet', true)
    await both([moved], ['tcp://100.101.7.8:47100'])
    expect(device(b, aOnB)?.offThere).toBeUndefined()
  }, 60_000)

  it('tells a computer that only uses this one of each change', async () => {
    const b = await computer(fabric, 'only-b'),
      a = await computer(fabric, 'only-a')
    reachable(b, TAILNET)
    const { callerOnOwner: aOnB, ownerOnCaller: bOnA } = await fabric.pair(b, a, { back: false })
    const hears = (off: string[]) =>
      eventually(() => {
        expect(device(a, bOnA)?.offThere ?? []).toEqual(off)
        expect(shown(a, bOnA)).toEqual(off.length ? [] : [TAILNET])
      })
    await hears([])
    for (const on of [false, true, false, true]) {
      await way(b, aOnB, 'tailnet', on)
      await hears(on ? [] : ['tailnet'])
    }
  }, 60_000)

  it('takes only a known way, on or off', async () => {
    const { a, bOnA } = await pair('fields')
    for (const fields of [{ way: 'quic', on: false }, { way: 'lan' }, { way: 'lan', on: 'no' }, { way: 'tailnet', on: false, force: 1 }, {}])
      await expect(a.dispatch('netEngine.way.set', { node: bOnA, ...fields }, true)).rejects.toMatchObject({ code: 'bad_request' })
    await expect(way(a, 'nobody' as NodeId, 'tailnet', false)).rejects.toMatchObject({ code: 'bad_request' })
  }, 60_000)
})
