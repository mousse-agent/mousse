/**
 * The device records of a fake helper: one per device, as the real helper keeps them (`docs/device-record.md` there):
 * its routes with their state, one list of ways for both directions, what the owner chose, and the numbers a change is
 * decided against. They outlive a restart of the helper that owns them.
 */
import {
  automaticRoute,
  isLoopbackIp,
  isMousseRelayKey,
  parseRoute,
  relayDestination,
  routeClass,
  type RouteClass
} from '../../src/shared/netEngine/routes'

/** Every way, in the helper's order. */
export const FAKE_WAYS = ['lan', 'tailnet', 'public', 'quic', 'tunnel', 'ssh', 'relay'] as const

export interface FakeRoute {
  destination: string
  way: string
  source: 'owner' | 'ticket' | 'pairback_offered' | 'device' | 'found'
  status: 'active' | 'disabled' | 'offered' | 'removed'
  ms: number | null
  last_error: { code: string; reason: string; at: number } | null
  ssh?: Record<string, unknown>
  relay_kind?: string
}

export interface FakeRecord {
  name: string
  routes: FakeRoute[]
  ways: string[]
  blocked: boolean
  preferred: string | null
  peerGen: number
  routeGen: number
  policyGen: number
  /** The device refused this computer, until it takes it again or the two pair again. */
  refused?: { code: string; reason: string; at: number }
  /** Their pairing ended here, so the device hears that when it calls. */
  over: boolean
  /** The adds done, by `op_id`: repeating one answers the same. */
  ops: Map<string, string>
}

export const nowSecs = (): number => Math.floor(Date.now() / 1000)

/** An error of the helper: a code, and more fields for its answer. */
export const refusal = (code: string, reason: string, more: Record<string, unknown> = {}): Error =>
  Object.assign(new Error(reason), { code, more })

/** As the helper reads a route: private ranges only (RFC 1918, link-local, ULA). */
export const fakePrivate = (route: string): boolean =>
  /^tcp:\/\/(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[f[cd])/i.test(route)

const QUIC = 'quic://direct'

export class FakeRecords {
  private readonly held = new Map<string, Map<string, FakeRecord>>()

  /** `classMap`: the classes the checks map routes to. */
  constructor(private readonly classMap: () => Record<string, RouteClass> | undefined) {}

  of(self: string, peer: string): FakeRecord {
    let mine = this.held.get(self)
    if (!mine) this.held.set(self, (mine = new Map()))
    let record = mine.get(peer)
    if (!record)
      mine.set(peer, (record = {
        name: '', routes: [], ways: [...FAKE_WAYS], blocked: false, preferred: null,
        peerGen: 0, routeGen: 0, policyGen: 0, over: false, ops: new Map()
      }))
    return record
  }

  startWithNone(self: string): void {
    this.held.delete(self)
  }

  /** Whether a route is dialled without the owner's word: private literals, and loopback unless a class map is set. */
  automatic(route: string): boolean {
    return automaticRoute(route, !this.classMap())
  }

  /** The class `conn.up.route` reports for `route`. */
  classOf(route: string): RouteClass {
    const mapped = this.classMap()?.[route]
    if (mapped) return mapped
    const parsed = parseRoute(route)
    if (!parsed) return 'public'
    if (parsed.literal && isLoopbackIp(parsed.host)) return 'lan'
    const cls = routeClass(parsed)
    return cls === 'forbidden' ? 'public' : cls
  }

  wayOf(destination: string): string {
    if (destination === QUIC) return 'quic'
    if (relayDestination(destination) || isMousseRelayKey(destination)) return 'relay'
    return destination.startsWith('ssh://') ? 'ssh' : this.classOf(destination)
  }

  /** What `self` may dial `peer` on now, the owner's choice first. */
  dialled(self: string, peer: string): FakeRoute[] {
    const { routes, ways, preferred } = this.of(self, peer)
    return routes
      .filter((route) => route.status === 'active' && ways.includes(route.way))
      .sort((a, b) => Number(b.destination === preferred) - Number(a.destination === preferred))
  }

  /** Names a route. One the owner removed stays removed, and one in use stays in use. */
  name(record: FakeRecord, destination: string, source: FakeRoute['source'], status: 'active' | 'offered', more: Partial<FakeRoute> = {}): void {
    const held = record.routes.find((route) => route.destination === destination)
    if (!held) record.routes.push({ destination, way: this.wayOf(destination), source, status, ms: null, last_error: null, ...more })
    else if (held.status === 'offered' && status === 'active') held.status = 'active'
    else return
    record.routeGen += 1
  }

  /**
   * A new pairing: the hints of the one before go and what the owner added stays. `back`: made with `peer.add`, a part
   * of the pairing it answers, so the owner's ways stay. `over`: the route it went over is in use, removed before or not.
   */
  paired(self: string, peer: string, options: { back?: boolean; over?: string } = {}): FakeRecord {
    const record = this.of(self, peer)
    if (!options.back) this.everyWay(record)
    record.routes = record.routes.filter((route) => route.destination !== options.over || route.status !== 'removed')
    record.routes = record.routes.filter((route) => route.status === 'removed' || route.source === 'owner' || route.source === 'found')
    record.blocked = false
    record.over = false
    record.refused = undefined
    record.peerGen += 1
    return record
  }

  everyWay(record: FakeRecord): void {
    if (record.ways.length === FAKE_WAYS.length) return
    record.ways = [...FAKE_WAYS]
    record.policyGen += 1
  }

  /** The pairing is over: what is left are the numbers and the routes the owner removed. */
  ended(self: string, peer: string, block: boolean): void {
    const record = this.of(self, peer)
    record.routes = record.routes.filter((route) => route.status === 'removed')
    record.preferred = null
    record.refused = undefined
    record.blocked = block
    record.over = !block
  }

  /** `peer.route.add`, once the route answered (or was kept without). */
  add(record: FakeRecord, destination: string, opId: string, more: Partial<FakeRoute>): void {
    const held = record.routes.find((route) => route.destination === destination)
    if (held) Object.assign(held, { status: 'active', source: 'owner', last_error: null }, more)
    else
      record.routes.push({ destination, way: this.wayOf(destination), source: 'owner', status: 'active', ms: null, last_error: null, ...more })
    record.routeGen += 1
    record.ops.set(opId, destination)
  }

  /** `peer.route.remove`: gone, and gone for good whatever names it again. False when it was already. */
  remove(record: FakeRecord, destination: string): boolean {
    const held = record.routes.find((route) => route.destination === destination)
    if (held?.status === 'removed') return false
    if (held) held.status = 'removed'
    else
      record.routes.push({ destination, way: this.wayOf(destination), source: 'owner', status: 'removed', ms: null, last_error: null })
    if (record.preferred === destination) record.preferred = null
    record.routeGen += 1
    return true
  }

  /** `peer.routes.device`: the whole set of addresses the device says it has. */
  said(record: FakeRecord, routes: string[]): boolean {
    const before = JSON.stringify(record.routes)
    record.routes = record.routes.filter((route) => route.source !== 'device' || route.status === 'removed' || routes.includes(route.destination))
    for (const destination of routes) {
      const held = record.routes.find((route) => route.destination === destination)
      if (!held) record.routes.push({ destination, way: this.wayOf(destination), source: 'device', status: 'active', ms: null, last_error: null })
      else if (held.status !== 'removed' && held.source !== 'owner') {
        held.source = 'device'
        if (held.status === 'offered') held.status = 'active'
      }
    }
    const changed = JSON.stringify(record.routes) !== before
    if (changed) record.routeGen += 1
    return changed
  }

  /** `peer.set_ways`: one list for both directions. */
  setWays(record: FakeRecord, ways: string[]): boolean {
    const next = FAKE_WAYS.filter((way) => ways.includes(way))
    if (next.join() === record.ways.join()) return false
    record.ways = next
    record.policyGen += 1
    const chosen = record.preferred && (record.preferred === 'lan' ? 'lan' : this.wayOf(record.preferred))
    if (chosen && !next.includes(chosen as (typeof FAKE_WAYS)[number])) record.preferred = null
    return true
  }
}
