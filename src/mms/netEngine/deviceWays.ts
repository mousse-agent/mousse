import { randomUUID } from 'node:crypto'
import type { NodeId } from '../../shared/net'
import { NetError } from '../../shared/net/errors'
import type { BridgeReach } from '../../shared/net/local'
import type { DeviceWay, GrantWay } from '../../shared/netEngine/local'
import { helperText } from '../../shared/netEngine/helperText'
import { QUIC_ROUTE, parseRoute, relayDestination, routeClass, storedRoute } from '../../shared/netEngine/routes'
import { canSaveOffline, helperCode } from './helper/appChannel'
import type { EngineHelper } from './helper/connections'
import { waysWith, type HelperDevice, type HelperDevices, type HelperPeer } from './helperDevices'
import { engineLimits } from './limits'
import { automatic, loopbackClass } from './routes'
import { directionOf, isServingState, type EnginePeerRow, type EnginePeerStore } from './store'

export interface DeviceWaysPort {
  peers(): EnginePeerStore | undefined
  helper(): EngineHelper | undefined
  devices: HelperDevices
  /** The way the connection with the device runs over now. */
  live(node: NodeId): DeviceWay | undefined
  /** The ways this computer can be reached by now, whoever comes. */
  ready(): Promise<ReadonlySet<GrantWay>>
  /** Calls the device unless it is connected. */
  dial(row: EnginePeerRow): void
  changed(): void
}

/** What a route is added from: its text (Direct QUIC is `quic`), or an SSH sign-in and the profile there. */
export type RouteTarget = string | { route_id: string; selector: string; shell: string }

/** The way a route belongs to; undefined for one that can't be dialled. */
export function wayOfRoute(route: string): DeviceWay | undefined {
  if (storedRoute(route) === QUIC_ROUTE || relayDestination(route)) return 'relay'
  const parsed = parseRoute(route)
  if (!parsed) return undefined
  const cls = automatic(route) ? 'lan' : (loopbackClass(route) ?? routeClass(parsed))
  return cls === 'forbidden' ? undefined : cls
}

/** The ways a device names an address for. The same network and a relay find each other without one. */
export const reaches = (way: DeviceWay | undefined): boolean => way === 'tailnet' || way === 'public' || way === 'tunnel'

/** Direct QUIC is punched through a relay, so it goes with it. */
const named = (way: GrantWay): DeviceWay => (way === 'quic' ? 'relay' : way)
/** Whether this computer dials the device. */
const uses = (row: EnginePeerRow): boolean => directionOf(row) !== 'in'
const refused = (reason: string, text: string, more: Record<string, unknown> = {}): NetError =>
  new NetError('bad_request', text, { details: { reason, ...more } })

/**
 * A device's routes and ways, changed at the helper, which keeps them: one route added, tried and removed, one way on
 * or off for both directions. Nothing of it is stored here. The only thing remembered, for this run, is what the
 * device says of its own side.
 */
export class DeviceWays {
  private readonly turns = new Map<NodeId, Promise<unknown>>()
  /** How each device last said it can be reached: its addresses, and the ways it turned off on its side. */
  private readonly said = new Map<NodeId, BridgeReach>()

  constructor(private readonly port: DeviceWaysPort) {}

  /** The ways the device turned off on its own side, as it last said. */
  offThere(node: NodeId): DeviceWay[] {
    return this.said.get(node)?.off ?? []
  }

  /** One whole way to a device on or off (`netEngine.way.set`). */
  set(node: NodeId, way: DeviceWay, on: boolean, force = false): Promise<void> {
    return this.turn(node, async () => {
      const row = this.paired(node)
      const change = async (again: boolean): Promise<void> => {
        const device = await this.fresh(row)
        if (!on && !force) await this.askLastWay(row, device, way)
        try {
          await this.helper().request('peer.set_ways', {
            identity: row.endpoint,
            ways: waysWith(device.peer, way, on),
            policy_gen: device.peer.policyGen
          })
        } catch (error) {
          if (again && helperCode(error) === 'stale_route') return change(false)
          throw error
        }
      }
      await change(true)
      await this.port.devices.read()
      if (on) this.port.dial(row)
    })
  }

  /**
   * Adds a route: the helper tries it first, and keeps it only if the device answered there. `offline`: one that
   * didn't answer now is kept all the same (a refusal that says so has `details.canSave`). `replaces`: a route this
   * one takes the place of.
   */
  add(node: NodeId, target: RouteTarget, options: { offline?: boolean; replaces?: string } = {}): Promise<void> {
    return this.turn(node, async () => {
      const row = this.row(node)
      const op_id = randomUUID()
      const add = async (again: boolean): Promise<Record<string, unknown>> => {
        const { peer } = await this.fresh(row)
        try {
          return await this.helper().request(
            'peer.route.add',
            {
              identity: row.endpoint,
              target,
              op_id,
              peer_gen: peer.peerGen,
              route_gen: peer.routeGen,
              ...(options.offline ? { allow_offline: true } : {})
            },
            engineLimits().routeTryDeadlineMs
          )
        } catch (error) {
          // Its other routes changed meanwhile (one was found): the same add, once more.
          if (again && helperCode(error) === 'stale_route') return add(false)
          throw this.routeError(row, error)
        }
      }
      const { destination } = await add(true)
      if (options.replaces && options.replaces !== destination) await this.drop(row, options.replaces)
      await this.port.devices.read()
      this.port.dial(row)
    })
  }

  /** Removes a route: nothing that names it again brings it back until the owner adds it. */
  remove(node: NodeId, destination: string): Promise<void> {
    return this.turn(node, async () => {
      await this.drop(this.row(node), destination)
      await this.port.devices.read()
    })
  }

  /** Uses the routes the device offered when it paired back, which waited for the owner. */
  useOffered(node: NodeId): Promise<void> {
    return this.turn(node, async () => {
      const row = this.row(node)
      const { peer } = await this.fresh(row)
      for (const { destination } of peer.routes.filter(({ status }) => status === 'offered'))
        await this.helper().request('peer.route.use_offered', { identity: row.endpoint, destination })
      await this.port.devices.read()
      this.port.dial(row)
    })
  }

  /**
   * Takes in where a device says it can be reached, whenever it says so: the helper dials it there, with nobody asked,
   * and drops an address it no longer has.
   */
  learn(node: NodeId, said: BridgeReach): Promise<void> {
    const before = this.said.get(node)
    this.said.set(node, said)
    if (before?.off.join() !== said.off.join()) this.port.changed()
    return this.tell(node)
  }

  /** What devices said while their pairing still ran, or no helper did, goes to the helper now. */
  settle(): void {
    for (const node of this.said.keys()) {
      if (!this.port.peers()?.serving(node)) this.said.delete(node)
      else if (!this.told.has(node)) void this.tell(node).catch(() => undefined)
    }
  }

  /** Another helper runs: it keeps the addresses the last one was told, and hears again what a device says next. */
  reset(): void {
    this.told.clear()
  }

  /** The devices whose addresses, as they last said them, the helper has. */
  private readonly told = new Map<NodeId, BridgeReach>()

  private tell(node: NodeId): Promise<void> {
    return this.turn(node, async () => {
      const said = this.said.get(node)
      const row = this.port.peers()?.serving(node)
      if (!said || this.told.get(node) === said || row?.state !== 'connected' || !uses(row) || !this.port.helper()) return
      await this.helper().request('peer.routes.device', {
        identity: row.endpoint,
        routes: said.addresses.filter((route) => reaches(wayOfRoute(route))).slice(0, DEVICE_ROUTES_MAX)
      })
      this.told.set(node, said)
    })
  }

  private async drop(row: EnginePeerRow, destination: string): Promise<void> {
    await this.helper().request('peer.route.remove', { identity: row.endpoint, destination })
  }

  /** Refused with `last_way` when nothing else connects the two: the owner is asked, and answers with `force`. */
  private async askLastWay(row: EnginePeerRow, { peer, grants }: Listed, way: DeviceWay): Promise<void> {
    const on = new Set<DeviceWay>()
    // It may come in by a way this computer isn't set up for, but nothing connects over that one.
    if (grants.length) {
      const ready = await this.port.ready()
      for (const item of peer.ways) if (item !== 'quic' && ready.has(item)) on.add(item)
    }
    if (uses(row))
      for (const route of peer.routes)
        if (route.status === 'active' && route.way !== 'quic' && peer.ways.includes(route.way)) on.add(named(route.way))
    const live = this.port.live(row.localId)
    if (live) on.add(live)
    if (on.has(way) && on.size === 1)
      throw refused('last_way', `That is the only way ${row.name} and this computer reach each other.`)
  }

  /** The device as the helper lists it now. */
  private async fresh(row: EnginePeerRow): Promise<Listed> {
    this.helper()
    await this.port.devices.read()
    const device = this.port.devices.of(row.endpoint)
    if (!device?.peer) throw refused('no_peer', helperText('no_peer'))
    return { ...device, peer: device.peer }
  }

  private routeError(row: EnginePeerRow, error: unknown): unknown {
    const code = helperCode(error)
    if (code === 'route_not_allowed') return refused('way_off', `That way is turned off for ${row.name}. Turn it on first.`)
    if (code && canSaveOffline(error))
      return new NetError('route_unreachable', `${row.name} didn’t answer there.`, { details: { reason: code, canSave: true } })
    return error
  }

  private helper(): EngineHelper {
    const helper = this.port.helper()
    if (!helper) throw new NetError('peer_offline', 'Turn networking on first.')
    return helper
  }

  private row(node: NodeId): EnginePeerRow {
    const row = this.port.peers()?.get(node)
    if (!row || !isServingState(row.state)) throw new NetError('bad_request', 'Unknown device.')
    return row
  }

  private paired(node: NodeId): EnginePeerRow {
    const row = this.row(node)
    if (row.state !== 'connected' && row.state !== 'ssh_granted') throw refused('not_paired', `Finish pairing with ${row.name} first.`)
    return row
  }

  /** One change at a time per device: each is decided on what the one before it left. */
  private turn<T>(node: NodeId, run: () => Promise<T>): Promise<T> {
    const before = this.turns.get(node)
    const now = before ? before.then(run, run) : run()
    const over = now.then(
      () => undefined,
      () => undefined
    )
    this.turns.set(node, over)
    void over.then(() => {
      if (this.turns.get(node) === over) this.turns.delete(node)
    })
    return now
  }
}

type Listed = HelperDevice & { peer: HelperPeer }

/** The most addresses `peer.routes.device` takes. */
const DEVICE_ROUTES_MAX = 32
