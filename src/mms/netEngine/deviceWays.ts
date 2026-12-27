import type { NodeId } from '../../shared/net'
import { NetError } from '../../shared/net/errors'
import type { BridgeReach } from '../../shared/net/local'
import { DEVICE_WAYS, GRANT_WAYS, grantWays, type DeviceWay, type GrantWay } from '../../shared/netEngine/local'
import { QUIC_ROUTE, parseRoute, relayDestination, routeClass, storedRoute, storedRoutes } from '../../shared/netEngine/routes'
import type { EngineGrantWays } from './grantWays'
import { helperCode } from './helper/appChannel'
import type { EngineHelper } from './helper/connections'
import { engineLimits } from './limits'
import type { RelayView } from './relays'
import { automatic, loopbackClass } from './routes'
import { directionOf, isServingState, type EnginePeerRow, type EnginePeerStore, type EngineWayOff } from './store'

export interface DeviceWaysPort {
  peers(): EnginePeerStore | undefined
  helper(): EngineHelper | undefined
  grants: EngineGrantWays
  relays(): RelayView | null | undefined
  /** The way the connection with the device runs over now. */
  live(node: NodeId): DeviceWay | undefined
  /** The ways this computer can be reached by now, whoever comes. */
  ready(): Promise<ReadonlySet<GrantWay>>
  setAddresses(row: EnginePeerRow, addresses: string[]): Promise<void>
  dial(row: EnginePeerRow): void
  changed(): void
}

/** The ways of a grant that one way of a device covers: Direct QUIC is punched through a relay, so it goes with it. */
const covered = (way: DeviceWay): GrantWay[] => (way === 'relay' ? ['relay', 'quic'] : [way])

/**
 * What a grant keeps when its last way is turned off: the helper takes no empty list, and Direct QUIC lets nothing in
 * without a relay.
 */
const CLOSED: GrantWay[] = ['quic']

/** A grant's ways that let its device in: Direct QUIC does nothing without a relay. */
export const openWays = (ways: readonly GrantWay[]): GrantWay[] =>
  ways.includes('relay') ? [...ways] : ways.filter((way) => way !== 'quic')

/**
 * The ways a device let in here may come over: every one, less those its owner turned off. The only thing kept is what
 * is off, so a device never stays on just the way it was paired over. What this computer listens on is the outer limit.
 */
export const allowedWays = (off: EnginePeerRow['waysOff']): GrantWay[] =>
  GRANT_WAYS.filter((way) => !DEVICE_WAYS.some((item) => off?.[item] && covered(item).includes(way)))

/** The way a route belongs to; undefined for one that can't be dialled. */
export function wayOfRoute(route: string): DeviceWay | undefined {
  if (storedRoute(route) === QUIC_ROUTE || relayDestination(route)) return 'relay'
  const parsed = parseRoute(route)
  if (!parsed) return undefined
  const cls = automatic(route) ? 'lan' : (loopbackClass(route) ?? routeClass(parsed))
  return cls === 'forbidden' ? undefined : cls
}

/** A route as the helper names it: a tunnel's default port is written out. */
const named = (route: string): string => parseRoute(route)?.canonical ?? storedRoute(route)

const refused = (reason: string, text: string): NetError => new NetError('bad_request', text, { details: { reason } })

/** What this computer holds of one device now, for each way: its grant's ways, and the routes it dials it on. */
interface Held {
  grant: GrantWay[]
  routes: Map<DeviceWay, EngineWayOff>
}

/**
 * One whole way to a device on or off, in both directions at once (`netEngine.way.set`). A way turned off is kept on
 * the row with all that was taken away (`waysOff`), before the helper is asked: a start finishes what is left, and
 * nothing that is offered, paired or shared later brings it back until the owner turns it on.
 */
export class DeviceWays {
  private readonly turns = new Map<NodeId, Promise<unknown>>()
  /** Where a device said it can be reached before its pairing was done. */
  private readonly said = new Map<NodeId, BridgeReach>()
  private timer?: ReturnType<typeof setTimeout>

  constructor(private readonly port: DeviceWaysPort) {}

  /**
   * The ways turned off for `row`'s device. One still being turned off is not off yet. Nor is the same network for a
   * device this computer uses: the helper searches it by itself.
   */
  off(row: EnginePeerRow): DeviceWay[] {
    return DEVICE_WAYS.filter((way) => {
      const off = row.waysOff?.[way]
      return !!off && off.pending !== 'off' && !(way === 'lan' && uses(row))
    })
  }

  /** `ask` is called after any wait, right before the first change, and can refuse. */
  set(node: NodeId, way: DeviceWay, on: boolean, force = false, ask?: () => void): Promise<void> {
    return this.turn(node, async () => {
      const row = this.row(node)
      if (!row) throw new NetError('bad_request', 'Unknown device.')
      if (row.state !== 'connected' && row.state !== 'ssh_granted')
        throw refused('not_paired', `Finish pairing with ${row.name} first.`)
      if (!this.port.helper()) throw new NetError('peer_offline', 'Turn networking on first.')
      if (!on) return this.turnOff(row, way, force, ask)
      await this.turnOn(row, way, ask)
    })
  }

  /** An owner's route of a way that is off: the way is turned on first, both directions of it. */
  refuseOff(row: EnginePeerRow, route: string): void {
    const way = wayOfRoute(route)
    if (way && row.waysOff?.[way]) throw refused('way_off', `That way is turned off for ${row.name}. Turn it on first.`)
  }

  /**
   * Takes in where a device says it can be reached now, whenever it says so: this computer dials it there, with nobody
   * asked, and drops an address it no longer has. An address the owner typed stays, and a way that is off stays off.
   */
  learn(node: NodeId, said: BridgeReach): Promise<void> {
    return this.turn(node, async () => {
      const row = this.row(node)
      // Its pairing still runs: taken in once that is done (`settle`).
      if (row && row.state !== 'connected') return void this.said.set(node, said)
      this.said.delete(node)
      if (!row || !uses(row) || !this.port.helper()) return
      const reach = { addresses: said.addresses.filter((route) => reaches(wayOfRoute(route))), off: said.off }
      const near = said.addresses.filter((route) => wayOfRoute(route) === 'lan')
      // The account's link to a computer has no record of its own to add an address to.
      if (!row.computerBinding) {
        const typed = (row.addresses ?? []).filter((route) => row.typed?.includes(route) || ![row.reach, reach].some((known) => known?.addresses.includes(route)))
        const room = Math.max(0, engineLimits().maxManualAddresses - typed.length)
        const said = reach.addresses.filter((route) => !typed.includes(route) && !row.waysOff?.[wayOfRoute(route)!])
        const addresses = [...typed, ...said.slice(0, room)]
        if (!same(addresses, row.addresses ?? [])) await this.port.setAddresses(row, addresses)
        await this.takeNear(row, near)
      }
      if (row.reach && same(row.reach.addresses, reach.addresses) && same(row.reach.off, reach.off)) return
      this.port.peers()!.update(node, { reach })
      this.port.changed()
    })
  }

  /**
   * Its addresses on the same network, for a helper that holds none: a pairing made both ways hands them over, and one
   * that let this computer use it later did not. Without them this computer finds it only where that network passes the
   * helper's search on, and has no way of its own once the other computer stops calling. One removed here stays removed.
   */
  private async takeNear(row: EnginePeerRow, near: string[]): Promise<void> {
    const helper = this.port.helper()
    if (!helper || !near.length || row.waysOff?.lan) return
    const { peers } = await helper.request('peers.list')
    const held = (Array.isArray(peers) ? (peers as Array<Record<string, unknown>>) : []).find(
      (peer) => String(peer?.identity).toLowerCase() === row.endpoint.toLowerCase()
    )
    if (!held || !Array.isArray(held.routes) || held.routes.length) return
    await helper.request('peer.add', {
      identity: row.endpoint,
      name: row.name,
      ...(typeof held.role === 'string' ? { role: held.role } : {}),
      routes: near
    })
  }

  /** Takes in what a device said while its pairing still ran, once that is done. */
  settle(): void {
    for (const [node, said] of this.said) {
      const row = this.row(node)
      if (row && row.state !== 'connected') continue
      this.said.delete(node)
      if (row) void this.learn(node, said).catch(() => undefined)
    }
  }

  /**
   * `node` took a grant: every way that is on opens at once, not after the helper's next list. Opening one makes the
   * helper end what it serves the device just then, so it goes before the device's first calls.
   */
  granted(node: NodeId): Promise<void> {
    return this.turn(node, async () => {
      const row = this.row(node)
      if (!row || !this.port.helper() || !this.widens(row)) return
      await this.port.grants.set(row.grant, allowedWays(row.waysOff))
    }).catch(() => this.retryLater())
  }

  /** Finishes changes cut short, takes away again what came back of a way that is off, and opens every other way. */
  enforce(): void {
    const peers = this.port.peers()
    if (!peers || !this.port.helper()) return
    for (const row of peers.all()) {
      const { localId, waysOff } = row
      if (this.narrow(row)) void this.turn(localId, () => this.widen(localId)).catch(() => this.retryLater())
      for (const way of DEVICE_WAYS) {
        const off = waysOff?.[way]
        if (!off || !(off.pending || this.back(localId, way))) continue
        void this.turn(localId, async () => {
          const row = this.row(localId)
          const now = row?.waysOff?.[way]
          if (!row || !now) return
          if (now.pending === 'on') await this.turnOn(row, way)
          else if (now.pending || this.back(localId, way)) await this.takeAway(row, way, await this.held(row))
        }).catch(() => this.retryLater())
      }
    }
  }

  /** Whether this computer opens the ways of `row`'s grant: the account keeps those of its own. */
  private widens(row: EnginePeerRow): boolean {
    return isServingState(row.state) && !!row.grant && row.source !== 'account' && allowedWays(row.waysOff).length > 0
  }

  /** Whether the helper lets the device in over fewer ways than it may use: a grant starts with its invitation's one. */
  private narrow(row: EnginePeerRow): boolean {
    if (!this.widens(row)) return false
    const listed = this.port.grants.of(row.grant)
    return !!listed && allowedWays(row.waysOff).some((way) => !listed.includes(way))
  }

  private async widen(node: NodeId): Promise<void> {
    const row = this.row(node)
    if (row && this.narrow(row)) await this.port.grants.set(row.grant, allowedWays(row.waysOff))
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  // ---------------------------------------------------------------- off

  private async turnOff(row: EnginePeerRow, way: DeviceWay, force: boolean, ask?: () => void): Promise<void> {
    if (way === 'lan' && uses(row))
      throw refused(
        'lan_automatic',
        `This computer looks for ${row.name} on the same network by itself, so that can't be turned off yet.`
      )
    const [held, ready] = await Promise.all([this.held(row), this.port.ready()])
    // It may come in by a way this computer isn't set up for, but nothing connects over that one.
    const on = new Set<DeviceWay>(openWays(held.grant).filter((item): item is DeviceWay => item !== 'quic' && ready.has(item)))
    for (const [item, routes] of held.routes) if (dialled(routes)) on.add(item)
    const live = this.port.live(row.localId)
    if (live) on.add(live)
    if (!force && on.has(way) && on.size === 1)
      throw refused('last_way', `That is the only way ${row.name} and this computer reach each other.`)
    ask?.()
    try {
      await this.takeAway(row, way, held)
    } catch (error) {
      this.retryLater()
      throw error
    }
  }

  /** Takes a way away in both directions, its record written first; repeated, it takes only what is there. */
  private async takeAway(row: EnginePeerRow, way: DeviceWay, held: Held): Promise<void> {
    const peers = this.port.peers()!
    const before = row.waysOff
    const routes: EngineWayOff = (way !== 'lan' && held.routes.get(way)) || {}
    const grant = held.grant.filter((item) => covered(way).includes(item) && held.grant.includes(way))
    // What the device says itself is not kept here: it may have changed by the time the way is on again.
    const typed = routes.addresses?.filter((route) => row.typed?.includes(route) || !row.reach?.addresses.includes(route))
    const record = merged(before?.[way], { ...routes, addresses: typed, ...(grant.length ? { grant } : {}) })
    peers.update(row.localId, { waysOff: { ...before, [way]: { ...record, pending: 'off' } } })
    if (row.grant && grant.length) {
      const left = held.grant.filter((item) => !grant.includes(item))
      try {
        await this.port.grants.set(row.grant, left.length ? left : CLOSED)
      } catch (error) {
        // Nothing was taken away yet: the way stays as it was. A grant that is gone lets nothing in either way.
        if (reasonOf(error) !== 'no_grant') {
          if (!before?.[way]) this.record(row.localId, way, undefined)
          throw error
        }
      }
    }
    const helper = this.port.helper()
    if (!helper) throw new NetError('peer_offline', 'Turn networking on first.')
    for (const destination of destinations(routes, row)) {
      try {
        await helper.request('peer.route.remove', { identity: row.endpoint, destination })
      } catch (error) {
        // It holds no such device or relay (any more): there is no route to remove.
        if (!['no_peer', 'bad_request'].includes(helperCode(error) ?? '')) throw error
      }
      const relay = this.port.relays()?.peers.get(row.endpoint.toLowerCase())?.routes.find((item) => item.destination === destination)
      if (relay) {
        relay.approved = false
        delete relay.source
      }
    }
    // Read again: what was added meanwhile is kept.
    const now = this.row(row.localId)
    if (!now) return
    const keeps = (route: string): boolean => way === 'lan' || wayOfRoute(route) !== way
    if (now.addresses?.some((route) => !keeps(route))) peers.setAddresses(row.localId, now.addresses.filter(keeps))
    peers.update(row.localId, {
      ...(now.approved ? { approved: now.approved.filter(keeps) } : {}),
      ...(now.offered ? { offered: now.offered.filter(keeps) } : {})
    })
    this.record(row.localId, way, record)
    this.port.changed()
  }

  // ---------------------------------------------------------------- on

  private async turnOn(row: EnginePeerRow, way: DeviceWay, ask?: () => void): Promise<void> {
    const off = row.waysOff?.[way]
    const { pending: _pending, ...record } = off ?? {}
    const empty = !Object.keys(record).length
    if (!off && !row.grant && !(await this.held(row)).routes.has(way) && way !== 'lan')
      throw refused('no_route', `This computer has no such way to ${row.name}. Add one first.`)
    ask?.()
    if (off) this.record(row.localId, way, { ...record, pending: 'on' })
    try {
      if (uses(row)) await this.bringBack(row, way, record)
      const back = record.grant ?? (empty ? covered(way) : [])
      if (row.grant && back.length) {
        const { grant } = await this.held(row)
        if (back.some((item) => !grant.includes(item))) await this.port.grants.set(row.grant, listed([...openWays(grant), ...back]))
      }
    } catch (error) {
      // Not all of it came back: what did goes again, so the way is off, as its row says.
      if (off) {
        this.record(row.localId, way, { ...record, pending: 'off' })
        this.retryLater()
      }
      throw error
    }
    const now = this.row(row.localId)
    if (!now) return
    this.record(row.localId, way, undefined)
    if (uses(row) && record.offered?.length)
      this.port.peers()!.update(row.localId, { offered: [...new Set([...(now.offered ?? []), ...record.offered])] })
    this.port.changed()
    this.port.dial(now)
  }

  /** The routes a way had, dialled again: its relays first, which Direct QUIC needs. */
  private async bringBack(row: EnginePeerRow, way: DeviceWay, record: EngineWayOff): Promise<void> {
    const helper = this.port.helper()
    if (!helper) throw new NetError('peer_offline', 'Turn networking on first.')
    for (const destination of record.relays ?? []) {
      await helper.request('peer.relay.allow', { identity: row.endpoint, destination })
      const relay = this.port.relays()?.peers.get(row.endpoint.toLowerCase())?.routes.find((item) => item.destination === destination)
      if (relay) Object.assign(relay, { approved: true, source: 'manifest' })
    }
    const said = (row.reach?.addresses ?? []).filter((route) => wayOfRoute(route) === way)
    const routes = [...(record.addresses ?? []), ...(record.approved ?? []), ...said]
    if (!routes.length && !record.ssh) return
    const now = this.row(row.localId)
    if (!now) return
    const { [way]: _on, ...waysOff } = now.waysOff ?? {}
    const target = { ...now, waysOff }
    const addresses = storedRoutes([...(now.addresses ?? []), ...routes])
    try {
      await this.port.setAddresses(target, addresses)
    } catch (error) {
      // Its relay is no longer offered: Direct QUIC has nothing to go through.
      if (helperCode(error) !== 'needs_relay') throw error
      await this.port.setAddresses(target, addresses.filter((route) => route !== QUIC_ROUTE))
    }
  }

  // ---------------------------------------------------------------- what there is

  /** Whether something of a way that is off is there again, as far as this computer knows without asking the helper. */
  private back(node: NodeId, way: DeviceWay): boolean {
    const row = this.row(node)
    if (!row) return false
    if (row.grant && this.port.grants.of(row.grant)?.includes(way)) return true
    if (way === 'lan' || !uses(row)) return false
    return (
      [...(row.addresses ?? []), ...(row.approved ?? []), ...(row.offered ?? [])].some((route) => wayOfRoute(route) === way) ||
      (way === 'relay' && !!this.port.relays()?.peers.get(row.endpoint.toLowerCase())?.routes.some((route) => route.approved))
    )
  }

  private async held(row: EnginePeerRow): Promise<Held> {
    const helper = this.port.helper()
    if (!helper) throw new NetError('peer_offline', 'Turn networking on first.')
    const items = async (op: string, key: string): Promise<Array<Record<string, unknown>>> => {
      const answer = await helper.request(op)
      return Array.isArray(answer[key]) ? (answer[key] as Array<Record<string, unknown>>) : []
    }
    const grant = row.grant
      ? grantWays((await items('grants.list', 'grants')).find((item) => String(item?.grant) === row.grant)?.ways)
      : undefined
    const routes = new Map<DeviceWay, EngineWayOff>()
    if (uses(row)) {
      const add = (key: 'addresses' | 'approved' | 'offered' | 'relays', list: readonly string[] | undefined): void => {
        for (const route of list ?? []) {
          const way = wayOfRoute(route)
          if (!way) continue
          const found = routes.get(way) ?? {}
          const known = [...(found.addresses ?? []), ...(found.approved ?? []), ...(found.relays ?? [])]
          if (!known.some((one) => named(one) === named(route))) routes.set(way, { ...found, [key]: [...(found[key] ?? []), route] })
        }
      }
      add('addresses', row.addresses && storedRoutes(row.addresses))
      add('approved', row.approved?.filter((route) => !relayDestination(route)))
      add('relays', this.port.relays()?.peers.get(row.endpoint.toLowerCase())?.routes.filter((route) => route.approved).map((route) => route.destination))
      // The helper's own list has more: relays a pairing approved, and routes this profile lost track of.
      const identity = row.endpoint.toLowerCase()
      for (const item of await items('approvals.list', 'approvals')) {
        if (String(item?.identity).toLowerCase() !== identity || item.source === 'removed' || typeof item.destination !== 'string') continue
        if (item.destination.startsWith('ssh:')) continue
        add(relayDestination(item.destination) ? 'relays' : 'approved', [item.destination])
      }
      add('offered', row.offered)
      if (row.ssh?.routeId && !row.ssh.removed && !settled(row.waysOff?.ssh)) routes.set('ssh', { ssh: true })
    }
    return { grant: grant ?? [], routes }
  }

  private row(node: NodeId): EnginePeerRow | undefined {
    const row = this.port.peers()?.get(node)
    return row && isServingState(row.state) ? row : undefined
  }

  private record(node: NodeId, way: DeviceWay, off: EngineWayOff | undefined): void {
    const { [way]: _way, ...others } = this.port.peers()?.get(node)?.waysOff ?? {}
    this.port.peers()?.update(node, { waysOff: off ? { ...others, [way]: off } : others })
  }

  /**
   * One change at a time per device. The owner's own change of its addresses takes its turn too: one added while a way
   * is being turned off would be dialled on, and no list would say so.
   */
  turn<T>(node: NodeId, run: () => Promise<T>): Promise<T> {
    const before = this.turns.get(node)
    const now = before ? before.then(run, run) : run()
    const settledTurn = now.then(
      () => undefined,
      () => undefined
    )
    this.turns.set(node, settledTurn)
    void settledTurn.then(() => {
      if (this.turns.get(node) === settledTurn) this.turns.delete(node)
    })
    return now
  }

  private retryLater(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.enforce()
    }, engineLimits().pairingRetryMs)
    this.timer.unref?.()
  }
}

/** The ways a device names an address for. The same network and a relay find each other without one. */
export const reaches = (way: DeviceWay | undefined): boolean => way === 'tailnet' || way === 'public' || way === 'tunnel'
const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((item) => b.includes(item))
/** Whether this computer dials the device. */
const uses = (row: EnginePeerRow): boolean => directionOf(row) !== 'in'
const settled = (off: EngineWayOff | undefined): boolean => !!off && !off.pending
const dialled = (routes: EngineWayOff): boolean =>
  !!(routes.addresses?.some((route) => route !== QUIC_ROUTE) || routes.approved?.length || routes.relays?.length || routes.ssh)
const listed = (ways: readonly GrantWay[]): GrantWay[] => grantWays(ways) ?? CLOSED
const reasonOf = (error: unknown): unknown => (error as { details?: { reason?: unknown } } | undefined)?.details?.reason

/** The routes of a way as the helper names them. */
const destinations = (routes: EngineWayOff, row: EnginePeerRow): string[] => [
  ...[...(routes.addresses ?? []), ...(routes.approved ?? []), ...(routes.relays ?? [])].map(named),
  ...(routes.ssh && row.ssh?.routeId ? [`ssh://mousse-${row.ssh.routeId}`] : [])
]

/** What was taken away before, and what is taken away now. */
function merged(before: EngineWayOff | undefined, now: EngineWayOff): EngineWayOff {
  const list = (key: 'addresses' | 'approved' | 'offered' | 'relays') => {
    const all = [...new Set([...(before?.[key] ?? []), ...(now[key] ?? [])])]
    return all.length ? { [key]: all } : {}
  }
  const grant = grantWays([...(before?.grant ?? []), ...(now.grant ?? [])])
  return {
    ...(grant ? { grant } : {}),
    ...list('addresses'),
    ...list('approved'),
    ...list('offered'),
    ...list('relays'),
    ...(before?.ssh || now.ssh ? { ssh: true as const } : {})
  }
}
