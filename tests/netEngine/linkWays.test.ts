/**
 * One way to a device on or off (`netEngine.way.set`): off takes it away in both directions, on brings back what that
 * took, the last one goes only when forced, and nothing brings a way back that the owner turned off. Every way that is
 * not off is open to the device, whichever one it was paired over.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import { GRANT_WAYS, type GrantWay } from '../../src/shared/netEngine/local'
import type { EnginePeerChange, EnginePeerStore } from '../../src/mms/netEngine/store'
import type { FakeRelays } from './fakeHelper'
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
const QUIC = 'quic://direct'
/** Every way a device may come in by, less `off`. */
const allBut = (...off: GrantWay[]) => GRANT_WAYS.filter((way) => !off.includes(way))

describe('one way to a device', () => {
  const fabric = fabricOf()
  fabric.network.features = [...fabric.network.features!, 'grant-ways']
  afterAll(() => fabric.close(), 60_000)

  const way = (on: Computer, node: NodeId, which: string, state: boolean, force?: boolean) =>
    on.dispatch('netEngine.way.set', { node, way: which, on: state, ...(force === undefined ? {} : { force }) }, true)
  const add = (on: Computer, node: NodeId, address: string) => on.dispatch('netEngine.address.add', { node, address }, true)
  /** The ways `caller` may reach `host` over, as `host`'s helper keeps them. */
  const letIn = (host: Computer, caller: Computer): string[] => {
    const grant = fabric.network.grantsAt(host.endpoint).find((item) => item.caller === caller.endpoint)
    return grant ? fabric.network.waysOf(grant.grant) : []
  }
  /** What `on`'s helper dials `to` by, and what it was told to leave alone. */
  const routes = (on: Computer, to: Computer) => fabric.network.knownFor(on.endpoint, to.endpoint)
  const change = (on: Computer, node: NodeId, to: EnginePeerChange) =>
    (on.mms.netEngine as unknown as { started: { peers: EnginePeerStore } }).started.peers.update(node, to)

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
  /** A relay `a` reaches `b` through, allowed already, and `a`'s own. */
  function relay(a: Computer, b: Computer): FakeRelays {
    const relays: FakeRelays = { available: true, relays: [], peers: new Map(), grants: new Map() }
    relays.peers.set(b.endpoint, {
      routes: [{ destination: RELAY, relay: '44'.repeat(32), from: 'manifest', approved: true, source: 'manifest' }],
      manifest: { sequence: 1, issued_at: 1, expires_at: Math.floor(Date.now() / 1000) + 3600, stale: false },
      keys: true,
      caller: null
    })
    fabric.network.relays.set(a.endpoint, relays)
    return relays
  }

  it('turns Tailscale off in both directions, and on again as it was', async () => {
    const { a, b, bOnA } = await pair('tail')
    await add(a, bOnA, TAILNET)
    await add(a, bOnA, TUNNEL)
    const seen = await way(a, bOnA, 'tailnet', false)
    expect(seen.devices.find((row: { node: string }) => row.node === bOnA).waysOff).toEqual(['tailnet'])
    expect(letIn(a, b)).toEqual(allBut('tailnet'))
    expect(routes(a, b).owner).toEqual([TUNNEL])
    expect(routes(a, b).removed.has(TAILNET)).toBe(true)
    expect(device(a, bOnA)?.addresses).toEqual([TUNNEL])
    expect(device(a, bOnA)?.inbound?.ways).toEqual(allBut('tailnet'))
    await way(a, bOnA, 'tailnet', true)
    expect(letIn(a, b)).toEqual(allBut())
    expect(routes(a, b).owner.sort()).toEqual([TAILNET, TUNNEL].sort())
    expect(routes(a, b).removed.has(TAILNET)).toBe(false)
    expect(device(a, bOnA)?.waysOff).toBeUndefined()
    expect(device(a, bOnA)?.addresses).toEqual(expect.arrayContaining([TAILNET, TUNNEL]))
  }, 60_000)

  it('takes away a route only the pairing approved, and dials it again after', async () => {
    const { a, b, bOnA } = await pair('hint')
    // The invitation named the tunnel without its default port, which the helper writes out.
    change(a, bOnA, { approved: [TUNNEL.replace(':443', '')] })
    routes(a, b).approved.add(TUNNEL)
    await way(a, bOnA, 'tunnel', false)
    expect(device(a, bOnA)?.approvedAddresses).toBeUndefined()
    expect(routes(a, b).approved.has(TUNNEL)).toBe(false)
    await way(a, bOnA, 'tunnel', true)
    expect(routes(a, b).approved.has(TUNNEL)).toBe(true)
  }, 60_000)

  it('turns Direct QUIC off and on with the relay it goes through', async () => {
    const { a, b, bOnA } = await pair('relay')
    const relays = relay(a, b)
    await fabric.restartEngine(a)
    await eventually(() => expect(device(a, bOnA)?.relay?.allowed).toEqual([RELAY]))
    await add(a, bOnA, 'quic')
    const route = () => (relays.peers.get(b.endpoint) as { routes: Array<{ approved: boolean }> }).routes[0]!
    await way(a, bOnA, 'relay', false)
    expect(letIn(a, b)).toEqual(allBut('relay', 'quic'))
    expect(route().approved).toBe(false)
    expect(routes(a, b).removed.has(QUIC)).toBe(true)
    expect(device(a, bOnA)?.relay).toBeUndefined()
    expect(device(a, bOnA)?.addresses).toBeUndefined()
    // Allowed again behind this computer's back: it is taken away again.
    route().approved = true
    await fabric.restartEngine(a)
    await eventually(() => expect(route().approved).toBe(false))
    await expect(a.dispatch('netEngine.relay.allow', { node: bOnA, destination: RELAY }, true)).rejects.toMatchObject({
      details: { reason: 'way_off' }
    })
    await way(a, bOnA, 'relay', true)
    expect(letIn(a, b)).toEqual(allBut())
    expect(route().approved).toBe(true)
    expect(routes(a, b).owner).toEqual([QUIC])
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
    expect(routes(a, b).removed.has(`ssh://mousse-${routeId}`)).toBe(true)
    expect(device(a, node)).toMatchObject({ waysOff: ['ssh'] })
    expect(device(a, node)?.sshRoute).toBeUndefined()
    // Another route changes: the SSH one stays off.
    await add(a, node, TAILNET)
    expect(routes(a, b).ssh).toEqual([])
    await way(a, node, 'ssh', true)
    expect(routes(a, b).ssh).toEqual([expect.objectContaining({ route_id: routeId })])
    expect(device(a, node)?.sshRoute).toBe(`ssh://mousse-${routeId}`)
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
    // The helper keeps no empty list: Direct QUIC opens nothing without a relay.
    expect(letIn(a, b)).toEqual(['quic'])
    expect(device(a, callerOnOwner)?.inbound?.ways).toEqual([])
    await way(a, callerOnOwner, 'lan', true)
    expect(letIn(a, b)).toEqual(['lan'])
  }, 60_000)

  it('refuses to turn the same network off for a device this computer uses', async () => {
    const { a, b, bOnA } = await pair('auto')
    const before = letIn(a, b)
    await expect(way(a, bOnA, 'lan', false, true)).rejects.toMatchObject({ details: { reason: 'lan_automatic' } })
    expect(letIn(a, b)).toEqual(before)
    expect(device(a, bOnA)?.waysOff).toBeUndefined()
  }, 60_000)

  it('is not off until all of it is, and finishes by itself, also after a restart', async () => {
    const { a, b, bOnA } = await pair('cut')
    await add(a, bOnA, TAILNET)
    a.fake!.refuse('peer.route.remove', 'store_failed')
    await expect(way(a, bOnA, 'tailnet', false)).rejects.toBeTruthy()
    expect(device(a, bOnA)?.waysOff).toBeUndefined()
    const isOff = () =>
      eventually(() => {
        expect(device(a, bOnA)?.waysOff).toEqual(['tailnet'])
        expect(routes(a, b).removed.has(TAILNET)).toBe(true)
        expect(letIn(a, b)).toEqual(allBut('tailnet'))
      })
    await isOff()
    await way(a, bOnA, 'tailnet', true)
    // Cut off after it was written down, before the helper was asked.
    change(a, bOnA, { waysOff: { tailnet: { grant: ['tailnet'], addresses: [TAILNET], pending: 'off' } } })
    await fabric.restartEngine(a)
    await isOff()
    // Cut off while it was turned on again.
    change(a, bOnA, { waysOff: { tailnet: { grant: ['tailnet'], addresses: [TAILNET], pending: 'on' } } })
    await fabric.restartEngine(a)
    await eventually(() => expect(device(a, bOnA)?.waysOff).toBeUndefined())
    expect(letIn(a, b)).toEqual(allBut())
    expect(routes(a, b).owner).toEqual([TAILNET])
  }, 60_000)

  it('stays off when it can’t come back whole', async () => {
    const { a, b, bOnA } = await pair('half')
    await add(a, bOnA, TAILNET)
    await way(a, bOnA, 'tailnet', false)
    a.fake!.refuse('grant.set_ways', 'store_failed')
    await expect(way(a, bOnA, 'tailnet', true)).rejects.toBeTruthy()
    await eventually(() => {
      expect(device(a, bOnA)?.waysOff).toEqual(['tailnet'])
      expect(routes(a, b).removed.has(TAILNET)).toBe(true)
      expect(letIn(a, b)).toEqual(allBut('tailnet'))
    })
  }, 60_000)

  it('shows what the helper holds after a save that failed with the change in place, and puts it right', async () => {
    const { a, b, bOnA } = await pair('unsaved')
    a.fake!.failSave('grant.set_ways')
    await expect(way(a, bOnA, 'tunnel', false)).rejects.toBeTruthy()
    expect(letIn(a, b)).toEqual(allBut('tunnel'))
    expect(device(a, bOnA)?.inbound?.ways).toEqual(allBut('tunnel'))
    // Turning it off failed, so it stays on: the helper is told so again.
    await eventually(() => {
      expect(letIn(a, b)).toEqual(allBut())
      expect(device(a, bOnA)?.inbound?.ways).toEqual(allBut())
    })
    expect(device(a, bOnA)?.waysOff).toBeUndefined()
  }, 60_000)

  it('shows a relay as the helper holds it after a save that failed with the change in place', async () => {
    const { a, b, bOnA } = await pair('unsaved-relay')
    const relays = relay(a, b)
    const route = relays.peers.get(b.endpoint)!.routes[0]! as { approved: boolean }
    await fabric.restartEngine(a)
    await eventually(() => expect(device(a, bOnA)?.relay?.allowed).toEqual([RELAY]))
    a.fake!.failSave('peer.relay.disallow')
    await expect(a.dispatch('netEngine.relay.disallow', { node: bOnA, destination: RELAY }, true)).rejects.toBeTruthy()
    expect(route.approved).toBe(false)
    await eventually(() => expect(device(a, bOnA)?.relay?.allowed).toBeUndefined())
    await a.dispatch('netEngine.relay.allow', { node: bOnA, destination: RELAY }, true)
    await eventually(() => expect(device(a, bOnA)?.relay?.allowed).toEqual([RELAY]))
    a.fake!.failSave('peer.route.remove')
    await expect(a.dispatch('netEngine.route.remove', { node: bOnA, destination: RELAY }, true)).rejects.toBeTruthy()
    expect(route.approved).toBe(false)
    await eventually(() => expect(device(a, bOnA)?.relay?.allowed).toBeUndefined())
  }, 60_000)

  it('keeps a way off that a new grant or an offered address would open', async () => {
    const { a, b, bOnA } = await pair('again')
    await way(a, bOnA, 'tailnet', false)
    const grant = fabric.network.grantsAt(a.endpoint).find((item) => item.caller === b.endpoint)!
    fabric.network.setWays(a.endpoint, Number(grant.grant), grant.revision, allBut())
    change(a, bOnA, { offered: [TAILNET] })
    a.fake!.emit({ ev: 'grant.ways_changed', grant: Number(grant.grant) })
    await eventually(() => {
      expect(letIn(a, b)).toEqual(allBut('tailnet'))
      expect(device(a, bOnA)?.offered).toBeUndefined()
    })
    await expect(add(a, bOnA, TAILNET)).rejects.toMatchObject({ details: { reason: 'way_off' } })
    await way(a, bOnA, 'tailnet', true)
    expect(device(a, bOnA)?.offered).toEqual([TAILNET])
  }, 60_000)

  it('opens every way again to a device whose grant names only one, but none that is off', async () => {
    const { a, b, bOnA } = await pair('narrow')
    await way(a, bOnA, 'tunnel', false)
    // As an earlier version left it: only the way its invitation named.
    const grant = fabric.network.grantsAt(a.endpoint).find((item) => item.caller === b.endpoint)!
    fabric.network.setWays(a.endpoint, Number(grant.grant), grant.revision, ['lan'])
    await fabric.restartEngine(a)
    await eventually(() => expect(letIn(a, b)).toEqual(allBut('tunnel')))
  }, 60_000)

  it('opens every way as the device is let in, before its first calls: a later change ends what it is served', async () => {
    const b = await computer(fabric, 'early-b'),
      a = await computer(fabric, 'early-a')
    // What the helper lists is never read again: nothing else opens the ways.
    for (const on of [a, b])
      vi.spyOn((on.mms.netEngine as unknown as { grantWays: { reread(): void } }).grantWays, 'reread').mockImplementation(() => undefined)
    await fabric.pair(b, a)
    await eventually(() => {
      expect(letIn(a, b)).toEqual(allBut())
      expect(letIn(b, a)).toEqual(allBut())
    })
  }, 60_000)

  it('adds an address of a device its helper holds nothing to reach by', async () => {
    const { a, b, bOnA } = await pair('unknown')
    fabric.network.forget(a.endpoint, b.endpoint)
    await add(a, bOnA, TAILNET)
    expect(routes(a, b).owner).toEqual([TAILNET])
    expect(device(a, bOnA)?.addresses).toEqual([TAILNET])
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
        expect(device(a, bOnA)?.addresses ?? []).toEqual(addresses)
        expect(routes(a, b).owner).toEqual(addresses)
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
      reachable(b, addresses[0])
      await fabric.restartEngine(a)
      await eventually(() => expect(device(a, bOnA)?.reach?.addresses).toEqual(addresses))
    }
    await says(TAILNET)
    // Turned off and on meanwhile, it is still the owner's.
    await way(a, bOnA, 'tailnet', false)
    await way(a, bOnA, 'tailnet', true)
    await says()
    expect(device(a, bOnA)?.addresses).toEqual([TAILNET])
    expect(routes(a, b).owner).toEqual([TAILNET])
    // Removed by its owner it is gone for good: said again and taken back, it is not kept.
    await a.dispatch('netEngine.route.remove', { node: bOnA, destination: TAILNET }, true)
    expect(device(a, bOnA)?.addresses).toBeUndefined()
    fabric.network.knownFor(a.endpoint, b.endpoint).removed.clear()
    await says(TAILNET)
    await says()
    expect(device(a, bOnA)?.addresses).toBeUndefined()
  }, 60_000)

  it('puts a new address in the place of an old one, or keeps the old one when it can’t', async () => {
    const { a, b, bOnA } = await pair('moved')
    const next = 'tcp://93.184.216.36:47100'
    const change = (address: string, replaces: string) => a.dispatch('netEngine.address.add', { node: bOnA, address, replaces }, true)
    await add(a, bOnA, 'tcp://93.184.216.35:47100')
    await expect(change('nowhere', 'tcp://93.184.216.35:47100')).rejects.toMatchObject({ details: { reason: 'bad_address' } })
    expect(routes(a, b).owner).toEqual(['tcp://93.184.216.35:47100'])
    await change(next, 'tcp://93.184.216.35:47100')
    expect(routes(a, b).owner).toEqual([next])
    expect(device(a, bOnA)?.addresses).toEqual([next])
    // The same one again is no change.
    await change(next, next)
    expect(device(a, bOnA)?.addresses).toEqual([next])
    // Also with as many addresses as a device takes.
    const more = Array.from({ length: 7 }, (_, i) => `tcp://93.184.216.${40 + i}:47100`)
    for (const address of more) await add(a, bOnA, address)
    const last = 'tcp://93.184.216.60:47100'
    await expect(add(a, bOnA, last)).rejects.toMatchObject({ details: { reason: 'too_many' } })
    await change(last, next)
    expect(device(a, bOnA)?.addresses).toEqual([...more, last])
    expect(routes(a, b).owner).toEqual([...more, last])
  }, 60_000)

  it('takes no address of a way that is being turned off', async () => {
    const { a, b, bOnA } = await pair('meanwhile')
    await add(a, bOnA, TAILNET)
    const release = a.fake!.hold('approvals.list')
    const off = way(a, bOnA, 'tailnet', false)
    await eventually(() => expect(a.fake!.held('approvals.list')).toBe(1))
    const added = add(a, bOnA, 'tcp://100.101.7.12:47100').catch((error: unknown) => error)
    await sleep(100)
    release()
    await off
    expect(await added).toMatchObject({ details: { reason: 'way_off' } })
    expect(routes(a, b).owner).toEqual([])
    expect(device(a, bOnA)?.addresses).toBeUndefined()
  }, 60_000)

  it('drops a way at once on the other computer too, and brings it back there', async () => {
    const b = await computer(fabric, 'told-b'),
      a = await computer(fabric, 'told-a')
    reachable(b, TAILNET)
    reachable(a, 'tcp://100.101.7.8:47100')
    const { callerOnOwner: aOnB, ownerOnCaller: bOnA } = await fabric.pair(b, a)
    const both = (onA: string[], onB: string[]) =>
      eventually(() => {
        expect(device(a, bOnA)?.addresses ?? []).toEqual(onA)
        expect(device(b, aOnB)?.addresses ?? []).toEqual(onB)
      })
    await both([TAILNET], ['tcp://100.101.7.8:47100'])
    await way(a, bOnA, 'tailnet', false)
    await both([], [])
    await eventually(() => expect(device(b, aOnB)?.reach?.off).toEqual(['tailnet']))
    // It moved while the way was off here: the new address is the one used after.
    const moved = 'tcp://100.101.7.11:47100'
    reachable(b, moved)
    await a.mms.netEngine.accessThere(bOnA)
    await eventually(() => expect(device(a, bOnA)?.reach?.addresses).toEqual([moved]))
    expect(device(a, bOnA)?.addresses).toBeUndefined()
    await way(a, bOnA, 'tailnet', true)
    await both([moved], ['tcp://100.101.7.8:47100'])
  }, 60_000)

  it('tells a computer that only uses this one of each change, though every change ends the calls open between them', async () => {
    const b = await computer(fabric, 'only-b'),
      a = await computer(fabric, 'only-a')
    reachable(b, TAILNET)
    const { callerOnOwner: aOnB, ownerOnCaller: bOnA } = await fabric.pair(b, a, { back: false })
    const hears = (off: string[]) =>
      eventually(() => expect(device(a, bOnA)?.reach).toEqual({ addresses: off.length ? [] : [TAILNET], off }))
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
