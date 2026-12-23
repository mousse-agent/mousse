import { DEVICE_WAYS, type DeviceWay, type GrantWay, type NetEngineRelayKind } from '../../shared/netEngine/local'
import type { EngineHelper } from './helper/connections'
import { engineLimits } from './limits'
import { readVersionRefusal, type VersionRefusal } from './versionRefusals'

/**
 * What the helper says of every device: `peers.list` (its routes, ways, connections and why it can't be reached) and
 * `grants.list` (what lets it in here), joined into one entry per device. The helper owns all of it: nothing here is
 * saved, and nothing else in the app keeps a copy.
 */

export type HelperRouteSource = 'owner' | 'ticket' | 'pairback_offered' | 'device' | 'found'

export interface HelperRoute {
  /** As the helper names it: `tcp://…`, `wss://…`, `ssh://mousse-<id>`, `quic`, `relay://…` or `mousse-relay:<id>`. */
  destination: string
  way: GrantWay
  source?: HelperRouteSource
  /** `active`: dialled; `offered`: waits for the owner; `disabled`: kept, not dialled. */
  status: 'active' | 'disabled' | 'offered'
  /** Its last round trip, ms. */
  ms?: number
  error?: { code: string; reason: string; at?: number }
  ssh?: { routeId: string; selector?: string; shell?: string }
  relayKind?: NetEngineRelayKind
}

/** How this computer's own connection to a device stands. */
export interface HelperDial {
  state: 'connected' | 'dialing' | 'waiting' | 'parked'
  why?: string
  reason?: string
  /** Since when it is refused, ms since 1970. */
  since?: number
  missing: string[]
}

export interface HelperPath {
  conn: number
  way?: GrantWay
  address?: string
  ms?: number
  relayKind?: NetEngineRelayKind
  /** The device opened it, and this computer calls back over it. */
  reversed?: true
}

export interface HelperGrant {
  grant: string
  source: 'local' | 'account'
  role: string
  revision: number
  /** The invitation or request it was made for. */
  receipt?: string
  /** Its entry at this computer's relays: `listed`, `limit`, `way_off` or `no_key`. */
  relay?: string
}

/** A device's record in `peers.list`. */
export interface HelperPeer {
  paired: boolean
  /** The Mousse ID links it, paired by hand as well or not. */
  account: boolean
  blocked: boolean
  /** On for both directions. */
  ways: GrantWay[]
  /** Unset when this computer doesn't dial it. */
  dial?: HelperDial
  out?: HelperPath
  in?: HelperPath
  /** The route the owner chose: `lan`, or a destination. */
  preferred?: string
  routes: HelperRoute[]
  peerGen: number
  routeGen: number
  policyGen: number
  /** The relays it named ran out, ms since 1970. */
  manifestEnds?: number
}

export interface HelperDevice {
  identity: string
  name: string
  peer?: HelperPeer
  /** The pairing's grant first, then the account's. */
  grants: HelperGrant[]
  refusal?: VersionRefusal
}

const WAYS: ReadonlySet<unknown> = new Set<GrantWay>(['lan', 'tailnet', 'public', 'quic', 'tunnel', 'ssh', 'relay'])
const KINDS: ReadonlySet<unknown> = new Set<NetEngineRelayKind>(['mousse', 'own', 'other'])
const SOURCES: ReadonlySet<unknown> = new Set<HelperRouteSource>(['owner', 'ticket', 'pairback_offered', 'device', 'found'])

type Fields = Record<string, unknown>
const fields = (value: unknown): Fields | undefined => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : undefined)
const items = (value: unknown): Fields[] => (Array.isArray(value) ? value.map(fields).filter((item) => item !== undefined) : [])
const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined)
const number = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
const way = (value: unknown): GrantWay | undefined => (WAYS.has(value) ? (value as GrantWay) : undefined)
const kind = (value: unknown): NetEngineRelayKind | undefined => (KINDS.has(value) ? (value as NetEngineRelayKind) : undefined)
const ms = (secs: unknown): number | undefined => (number(secs) === undefined ? undefined : (secs as number) * 1000)

/** Takes out what is undefined, so an entry holds only what the helper said. */
const said = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T

function readRoute(row: Fields): HelperRoute | undefined {
  const destination = text(row.destination)
  const over = way(row.way)
  const status = row.status
  if (!destination || !over || (status !== 'active' && status !== 'offered' && status !== 'disabled')) return undefined
  const error = fields(row.last_error)
  const ssh = fields(row.ssh)
  const routeId = text(ssh?.route_id)
  return said<HelperRoute>({
    destination,
    way: over,
    source: SOURCES.has(row.source) ? (row.source as HelperRouteSource) : undefined,
    status,
    ms: number(row.ms),
    error: error && text(error.code) ? said({ code: String(error.code), reason: text(error.reason) ?? '', at: ms(error.at) }) : undefined,
    ssh: routeId ? said({ routeId, selector: text(ssh?.selector), shell: text(ssh?.shell) }) : undefined,
    relayKind: over === 'relay' ? (kind(row.relay_kind) ?? 'other') : undefined
  })
}

const DIAL: ReadonlySet<unknown> = new Set(['connected', 'dialing', 'waiting', 'parked'])

function readDial(value: unknown): HelperDial | undefined {
  const row = fields(value)
  if (!row || !DIAL.has(row.state)) return undefined
  return said<HelperDial>({
    state: row.state as HelperDial['state'],
    why: text(row.why),
    reason: text(row.reason),
    since: ms(row.since),
    missing: Array.isArray(row.missing) ? row.missing.filter((item): item is string => typeof item === 'string') : []
  })
}

function readPath(value: unknown): HelperPath | undefined {
  const row = fields(value)
  const conn = number(row?.conn)
  if (!row || conn === undefined) return undefined
  return said<HelperPath>({
    conn,
    way: way(row.way),
    address: text(row.address),
    ms: number(row.ms),
    relayKind: kind(row.relay_kind),
    reversed: row.reversed === true ? true : undefined
  })
}

function readPeer(row: Fields): HelperPeer {
  const active = fields(row.active)
  const sources = Array.isArray(row.sources) ? row.sources : []
  return said<HelperPeer>({
    paired: sources.includes('local'),
    account: sources.includes('account'),
    blocked: row.blocked === true,
    ways: Array.isArray(row.ways) ? row.ways.flatMap((item) => way(item) ?? []) : [],
    dial: readDial(row.dial_state),
    out: readPath(active?.out),
    in: readPath(active?.in),
    preferred: text(row.preferred),
    routes: items(row.routes).flatMap((route) => readRoute(route) ?? []),
    peerGen: number(row.peer_gen) ?? 0,
    routeGen: number(row.route_gen) ?? 0,
    policyGen: number(row.policy_gen) ?? 0,
    manifestEnds: ms(fields(fields(row.relay)?.manifest)?.expires_at)
  })
}

/** Both lists as one entry per device, however many links it has. */
export function readDevices(peers: Fields | undefined, grants: Fields | undefined): Map<string, HelperDevice> {
  const out = new Map<string, HelperDevice>()
  const entry = (row: Fields): HelperDevice | undefined => {
    const identity = text(row.identity)?.toLowerCase()
    if (!identity) return undefined
    const held = out.get(identity) ?? { identity, name: text(row.name) ?? '', grants: [] }
    out.set(identity, held)
    const refusal = readVersionRefusal(row.version_refusal)
    if (refusal && (!held.refusal || refusal.since > held.refusal.since)) held.refusal = refusal
    return held
  }
  for (const row of items(peers?.peers)) {
    const held = entry(row)
    if (held) held.peer = readPeer(row)
  }
  for (const row of items(grants?.grants)) {
    if (typeof row.grant !== 'number' && typeof row.grant !== 'string') continue
    entry(row)?.grants.push(
      said<HelperGrant>({
        grant: String(row.grant),
        source: row.source === 'account' ? 'account' : 'local',
        role: text(row.role) ?? 'view',
        revision: number(row.revision) ?? 0,
        receipt: text(row.receipt),
        relay: text(row.relay)
      })
    )
  }
  for (const device of out.values()) device.grants.sort((a, b) => Number(a.source === 'account') - Number(b.source === 'account'))
  return out
}

/** Whether a way is on for a device. Direct QUIC is a relay connection's straight path: it goes with the relay. */
export const wayOn = (peer: HelperPeer, item: DeviceWay): boolean => peer.ways.includes(item)

/** The ways turned off for a device, by the name a person knows. */
export const waysOff = (peer: HelperPeer): DeviceWay[] => DEVICE_WAYS.filter((item) => !wayOn(peer, item))

/** A device's list with one way changed. */
export function waysWith(peer: HelperPeer, item: DeviceWay, on: boolean): GrantWay[] {
  const parts: GrantWay[] = item === 'relay' ? ['relay', 'quic'] : [item]
  const rest = peer.ways.filter((name) => !parts.includes(name))
  return on ? [...rest, ...parts] : rest
}

/** The events after which the lists say something else. */
const EVENTS: ReadonlySet<unknown> = new Set([
  'peer.routes.changed', 'peer.ended', 'peer.incompatible', 'peer.manifest', 'peer.keys',
  'conn.up', 'conn.down', 'dial.failed', 'path.reopen', 'path.closed', 'path.renew_failed',
  'enrolled', 'grant.committed', 'grant.closed', 'grant.role_changed', 'enrollment.undone',
  'account', 'account.removed', 'plus.link', 'relay.state', 'net.changed'
])

/**
 * The lists of the helper running now, read again when it says something changed. A burst of events is one read, and
 * what comes while one runs is read by the next.
 */
export class HelperDevices {
  private devices?: Map<string, HelperDevice>
  /** Whether a device is still to be told that its pairing ended: the helper calls it over the routes it had. */
  private telling = false
  private timer?: ReturnType<typeof setTimeout>
  private reading?: { helper: EngineHelper; done: Promise<void> }
  private again = false
  /** When the lists were last read, ms since 1970; 0 before the first read. */
  readAt = 0

  constructor(
    private readonly port: {
      helper(): EngineHelper | undefined
      /** The lists were read, and say something else than before. */
      changed(): void
    }
  ) {}

  /** Undefined until the helper answered, and for a device it doesn't list. */
  of(identity: string | undefined): HelperDevice | undefined {
    return identity ? this.devices?.get(identity.toLowerCase()) : undefined
  }

  all(): HelperDevice[] {
    return [...(this.devices?.values() ?? [])]
  }

  /** Whether the helper running now answered yet. */
  known(): boolean {
    return !!this.devices
  }

  /** The grant that lets a device in: its pairing's, else its account's, as the helper serves it. */
  grantOf(identity: string): HelperGrant | undefined {
    return this.of(identity)?.grants[0]
  }

  /** Whether the helper may still call over an SSH route: a device has it, or a removal is still to be told. */
  needsSsh(routeId: string): boolean {
    return this.telling || this.all().some(({ peer }) => peer?.routes.some(({ ssh }) => ssh?.routeId === routeId))
  }

  /** The helper went away: what it said goes with it. */
  reset(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.devices = undefined
    this.telling = false
    this.reading = undefined
    this.again = false
    this.readAt = 0
  }

  heard(event: Record<string, unknown>): void {
    if (EVENTS.has(event.ev)) this.later()
  }

  /** Read soon, with whatever else changes until then. */
  later(): void {
    if (this.reading) this.again = true
    if (this.timer || this.reading) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.read().catch(() => undefined)
    }, engineLimits().relayReadDebounceMs)
    this.timer.unref?.()
  }

  /**
   * Reads both lists. What it resolves with is never older than the call: a read already running may have asked before
   * the change its caller made, so another follows it.
   */
  async read(): Promise<void> {
    const helper = this.port.helper()
    if (!helper) return
    const running = this.reading
    if (running?.helper === helper) {
      await running.done.catch(() => undefined)
      if (this.reading && this.reading !== running) return this.reading.done
      return this.start(helper)
    }
    return this.start(helper)
  }

  private start(helper: EngineHelper): Promise<void> {
    clearTimeout(this.timer)
    this.timer = undefined
    this.again = false
    const reading = { helper, done: this.lists(helper) }
    this.reading = reading
    void reading.done
      .catch(() => undefined)
      .then(() => {
        if (this.reading !== reading) return
        this.reading = undefined
        if (this.again) this.later()
      })
    return reading.done
  }

  private async lists(helper: EngineHelper): Promise<void> {
    const [peers, grants] = await Promise.all([helper.request('peers.list', {}), helper.request('grants.list', {})])
    if (this.port.helper() !== helper) return
    const next = readDevices(peers, grants)
    const same = !!this.devices && JSON.stringify([...next]) === JSON.stringify([...this.devices])
    this.devices = next
    this.telling = items(peers.ended).length > 0
    this.readAt = Date.now()
    if (!same) this.port.changed()
  }
}
