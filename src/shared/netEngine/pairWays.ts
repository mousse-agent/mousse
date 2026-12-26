import {
  DEVICE_WAYS,
  lanInUse,
  plusLinked,
  type DeviceWay,
  type GrantWay,
  type NetEngineDevice,
  type NetEngineDirectMiss,
  type NetEngineStatus,
  type NetEngineWay
} from './local'
import { classifyIp, parseRoute, relayDestination, routeClass, routeText, QUIC_ROUTE, storedRoutes, type RouteClass } from './routes'

/**
 * A route's identity: its canonical form (scheme, host, port and, for a tunnel, its path), never the shortened label
 * a row shows, which two tunnels on one host and port share.
 */
const routeIdentity = (address: string): string => parseRoute(address)?.canonical ?? address.trim()

/** A relay's identity: its destination, `relay://<lower-case host>:<port>`. */
const relayIdentity = (destination: string): string => relayDestination(destination) ?? destination.trim()

/**
 * The row of the exact address `address`, by identity: an address row, the device's SSH row when it is the address
 * the helper dials that route by (or the route as typed), else none.
 */
function rowOfAddress(routes: DeviceRoute[], device: NetEngineDevice, address: string): DeviceRoute | undefined {
  const identity = routeIdentity(address)
  // The SSH row, or the listed address that is the same route (it stands for the SSH row then).
  const typed = device.ssh ? routeIdentity(`ssh://${device.ssh}`) : undefined
  const ssh =
    routes.find((route) => route.key === 'ssh') ??
    (typed ? routes.find((route) => route.cls === 'ssh' && routeIdentity(route.key) === typed) : undefined)
  if (
    ssh &&
    ((device.sshRoute && routeIdentity(device.sshRoute) === identity) ||
      typed === identity)
  )
    return ssh
  return routes.find((route) => route.cls !== 'relay' && route.key !== 'local' && route.key !== 'ssh' && routeIdentity(route.key) === identity)
}

/** The row a direct result is about: the one of the exact address that came up, else none. */
function pinnedRoute(routes: DeviceRoute[], device: NetEngineDevice, miss: NetEngineDirectMiss): DeviceRoute | undefined {
  const address = miss.routeAddress
  if (miss.kind !== 'direct' || !address) return undefined
  return (
    rowOfAddress(routes, device, address) ??
    // A same-network address it found itself is the automatic row; a slower one never is (that one takes over).
    (miss.routeClass === 'lan' ? routes.find((route) => route.key === 'local') : undefined)
  )
}

/** The class of a stored route (`tcp://`, `wss://`, `ssh://`), or undefined for one that doesn't read. */
export function classOf(route: string): RouteClass | undefined {
  const parsed = parseRoute(route)
  if (!parsed) return undefined
  const cls = routeClass(parsed)
  return cls === 'forbidden' ? undefined : cls
}

/** One route a device has: an address, its SSH sign-in, a relay, or the same network it is looked for on. */
export interface DeviceRoute {
  /** What `netEngine.route.choose` and the helper's checks call it. */
  key: string
  /** `quic`: the direct path the two punch through a relayed session. */
  cls: RouteClass | 'relay' | 'quic'
  /** `available`: a check of it answered; `failed`: a try of it is known to have failed; `not confirmed`: neither. */
  state: 'in use' | 'available' | 'not confirmed' | 'failed'
}

/**
 * Every route this computer has to a device, cheapest first. What a route is doing comes from the helper: the
 * connection in use, its checks (`routeChoice`), and the direct tries it made from a relay (`directMisses`). Nothing
 * is called available from discovery alone.
 */
export function deviceRoutes(device: NetEngineDevice): DeviceRoute[] {
  const routes: DeviceRoute[] = []
  const addresses = [...new Set([...storedRoutes(device.addresses ?? []), ...(device.approvedAddresses ?? [])])]
  // A same-network address it has already is the same route as looking for it there: one entry, not two.
  if (device.direction !== 'in' && !addresses.some((address) => classOf(address) === 'lan'))
    routes.push({ key: 'local', cls: 'lan', state: 'not confirmed' })
  for (const address of addresses)
    routes.push(
      address === QUIC_ROUTE
        ? { key: 'quic', cls: 'quic', state: 'not confirmed' }
        : { key: address, cls: classOf(address) ?? 'public', state: 'not confirmed' }
    )
  // One SSH route: an SSH address already listed as the same route is that one.
  const sshListed =
    !!device.ssh && routes.some((route) => route.cls === 'ssh' && routeIdentity(route.key) === routeIdentity(`ssh://${device.ssh}`))
  if ((device.ssh || device.source === 'ssh') && !sshListed) routes.push({ key: 'ssh', cls: 'ssh', state: 'not confirmed' })
  for (const destination of device.relay?.allowed ?? []) routes.push({ key: destination, cls: 'relay', state: 'not confirmed' })

  // The route in use is matched by identity only: a relay's exact destination, the exact address the helper names.
  // One that matches nothing listed (the other computer's own dial, an older helper) stands for itself.
  if (device.route && (device.online || device.dialledThere)) {
    const used = device.dialledThere ? undefined : routeInUse(routes, device)
    if (used) used.state = 'in use'
    else routes.unshift({ key: `in-use-${device.route}`, cls: device.route, state: 'in use' })
  }

  // On a relay this computer dialled: the direct tries that did not take over. A search where no one address is named
  // says nothing about any of them, and busy is not an answer either way.
  if (device.route === 'relay' && device.online && !device.dialledThere)
    for (const miss of device.directMisses ?? []) {
      if (miss.why === 'busy' || miss.why === 'no_candidates') continue
      const route = miss.kind === 'quic' ? routes.find(({ cls }) => cls === 'quic') : pinnedRoute(routes, device, miss)
      if (route && route.state !== 'in use') route.state = 'failed'
    }

  for (const check of device.routeChoice?.checks ?? []) {
    const route = routes.find(({ key }) => key === check.key)
    if (check.standby || !route || route.state === 'in use') continue
    if (device.dialledThere && device.route === 'lan' && route.key === 'local') continue
    route.state = check.failed ? 'failed' : check.ms === undefined ? 'not confirmed' : 'available'
  }
  return routes.sort((a, b) => ROUTE_COST[a.cls] - ROUTE_COST[b.cls])
}

/** The listed route this computer's own dial runs over. */
function routeInUse(routes: DeviceRoute[], device: NetEngineDevice): DeviceRoute | undefined {
  if (device.route === 'relay') {
    const destination = device.viaDestination
    if (!destination) return undefined
    return routes.find((route) => route.cls === 'relay' && relayIdentity(route.key) === relayIdentity(destination))
  }
  const local = () => (device.route === 'lan' ? routes.find((route) => route.key === 'local') : undefined)
  if (device.routeAddress) return rowOfAddress(routes, device, device.routeAddress) ?? local()
  // No address named (an older helper): only the one route of its kind there can be.
  if (device.route === 'ssh' && !routes.some((route) => route.cls === 'ssh' && route.key !== 'ssh'))
    return routes.find((route) => route.key === 'ssh')
  return local()
}

/** Each kind's cost in the route selector's ranked list (mousse-net `route_select`), in tenths. */
const ROUTE_COST: Readonly<Record<DeviceRoute['cls'], number>> = Object.freeze({
  lan: 10,
  tailnet: 15,
  public: 20,
  quic: 20,
  tunnel: 25,
  ssh: 25,
  relay: 30
})

/** Addresses longer than this are shortened, with the whole one in the tooltip. */
const ADDRESS_SHOWN = 32

const shown = (text: string): { address: string; full?: string } =>
  text.length > ADDRESS_SHOWN ? { address: `${text.slice(0, ADDRESS_SHOWN - 1)}…`, full: text } : { address: text }

/** This computer's own side of one way a device may come in over: its address there, or that nothing is set up. */
export interface WayHere {
  /** The address as a row shows it. */
  text?: string
  /** The whole address, for the tooltip, when `text` was shortened. */
  full?: string
  /** Reach this computer has nothing on for this way, so allowing it lets nothing in yet. */
  missing?: true
}

/**
 * For each way a device may come in over, this computer's own side of it as Reach this computer has it: the
 * same-network and Tailscale addresses it advertises, its port forward, its tunnel or Cloudflare Tunnel. Relay and SSH
 * are left out, as what this computer knows of them here is not enough to say. Nothing before its helper runs.
 */
export function waysHere(
  status: Pick<NetEngineStatus, 'on' | 'reach' | 'routes' | 'cloudflare'> | undefined
): Partial<Record<GrantWay, WayHere>> {
  const reach = status?.on ? status.reach : undefined
  if (!reach) return {}
  const at = (route: string | undefined): WayHere => {
    if (!route) return {}
    const { address, full } = shown(routeText(route))
    return { text: address, ...(full ? { full } : {}) }
  }
  const advertised = (cls: 'lan' | 'tailnet') =>
    (status?.routes ?? []).find((route) => {
      const parsed = parseRoute(route)
      return parsed?.kind === 'tcp' && parsed.literal && classifyIp(parsed.host) === cls
    })
  const cloudflare = status?.cloudflare && status.cloudflare.state !== 'off' ? status.cloudflare : undefined
  return {
    lan: reach.lan ? at(advertised('lan')) : { missing: true },
    tailnet: reach.tailnet ? at(advertised('tailnet')) : { missing: true },
    public: reach.public.length ? at(reach.public[0]) : { missing: true },
    tunnel: reach.tunnels.length
      ? at(reach.tunnels[0])
      : cloudflare
        ? cloudflare.hostname ? { text: cloudflare.hostname } : {}
        : { missing: true },
    quic: { text: 'Through a relay' }
  }
}

/** A stored tunnel route as its owner typed it: `wss://x:443/mousse-net/1` reads `https://x`. */
export function tunnelUrl(route: string): string {
  const match = /^wss:\/\/([^/]+?)(?::443)?(\/.*)?$/.exec(route)
  if (!match) return route
  const path = (match[2] ?? '').replace(/\/mousse-net\/1$/, '')
  return `https://${match[1]}${path}`
}

/**
 * How one way between this computer and a device is doing. `live`: the connection runs over it now; `ready`: it
 * answers and stands by; `checking`: being tried; `idle`: allowed, and nothing says it works or fails right now;
 * `failed`: it was tried and didn't work.
 */
export type PairWayState = 'live' | 'ready' | 'checking' | 'idle' | 'failed'

/** One way between this computer and a device, both directions in one line. */
export interface PairWay {
  way: DeviceWay
  name: string
  /** A relay that isn't Mousse's: the owner's own, or another one they allowed. */
  ownRelay?: true
  state: PairWayState
  /** Why it isn't working, or what it waits for, in a few words. */
  why?: string
  /** The whole address, to show and copy. A relay and a way only the device dials have none here. */
  address?: string
  /** Its address as the service names it, where the owner may change it: the device doesn't give this one itself. */
  own?: string
  /** What `netEngine.route.choose` takes to use this way first; absent where this computer doesn't pick. */
  key?: string
  /** The owner picked this way by hand. */
  chosen?: true
  /** The round trip over it, while it is in use or stands by, once one was measured. */
  ms?: number
  /** Relay: the two talk directly now, over a path the relay set up. */
  straight?: true
  /** This computer finds the device this way by itself, so it can't be turned off (the service refuses it). */
  always?: true
}

/** A way as another computer hears of it (`devices.read`): how it does, and nothing that says where. */
export type RemoteWay = Omit<PairWay, 'address' | 'own' | 'key'> & {
  /** That computer can be told to use it first: it has a `key` there. */
  pick?: true
}

/** Each way by name. */
export const WAY_NAME: Readonly<Record<DeviceWay, string>> = Object.freeze({
  lan: 'Same network',
  tailnet: 'Tailscale',
  public: 'Internet',
  tunnel: 'Tunnel',
  ssh: 'SSH',
  relay: 'Mousse relay'
})

const BEST: Readonly<Record<PairWayState, number>> = Object.freeze({ live: 0, ready: 1, checking: 2, idle: 3, failed: 4 })

/** Whether anything is connected, in either direction: until then no way is called failed for not connecting. */
const isUp = (device: NetEngineDevice): boolean =>
  device.online || device.state === 'connected' || (device.state === 'connecting' && !!device.route)

type RouteCheck = NonNullable<NetEngineDevice['routeChoice']>['checks'][number]

function outboundState(route: DeviceRoute, check: RouteCheck | undefined, up: boolean): PairWayState {
  if (route.state === 'in use') return 'live'
  // While nothing is connected every way "fails": that is the device being away, not a broken way.
  if (!up || check?.notFound) return 'idle'
  if (route.state === 'failed') return 'failed'
  if (route.state === 'available') return 'ready'
  return check && !check.standby ? 'checking' : 'idle'
}

function outboundWay(route: DeviceRoute, device: NetEngineDevice, up: boolean, lanBlocked: boolean): PairWay | undefined {
  const quic = route.cls === 'quic'
  // Direct QUIC is a relay connection's straight path: it belongs to the relay, and says nothing while unused.
  if (quic && route.state !== 'in use') return undefined
  const way: DeviceWay = route.cls === 'quic' ? 'relay' : route.cls
  const check = device.routeChoice?.checks.find((item) => item.key === route.key)
  const live = route.state === 'in use'
  const parked = way === 'ssh' && !live && device.sshParked
  const tried = parked ? 'failed' : outboundState(route, check, up)
  // An address the device gave by itself may be out of reach from here: nobody set it up, so nothing is broken.
  const away = tried === 'failed' && !!device.reach?.addresses.includes(route.key)
  const state = away ? 'idle' : tried
  const why = parked
    ? SSH_WHY[parked]
    : way === 'lan' && lanBlocked && !live
    ? 'macOS may be blocking it'
    : state === 'failed'
      ? check?.refused
        ? `${device.name} doesn’t allow it`
        : 'Couldn’t connect'
      : away
        ? 'Can’t be reached from here now'
        : check?.notFound && !live
        ? 'Not on this network now'
        : undefined
  const address = outboundAddress(route, way, device)
  const ms = live ? (device.rttMs ?? check?.ms) : state === 'ready' ? check?.ms : undefined
  const own = !!address && (way === 'tailnet' || way === 'public' || way === 'tunnel') && route.key.includes('://') && !device.reach?.addresses.includes(route.key)
  return {
    way,
    name: WAY_NAME[way],
    state,
    ...(why ? { why } : {}),
    ...(address ? { address } : {}),
    ...(own ? { own: route.key } : {}),
    ...(check ? { key: route.key } : {}),
    ...(check && device.routeChoice?.preferred === route.key ? { chosen: true as const } : {}),
    ...(ms !== undefined ? { ms: Math.round(ms) } : {}),
    ...(quic ? { straight: true as const } : {})
  }
}

function outboundAddress(route: DeviceRoute, way: DeviceWay, device: NetEngineDevice): string | undefined {
  if (way === 'relay') return undefined
  // A tunnel's as its owner typed it, path and all, so a copy of it works on another computer.
  if (route.key.startsWith('wss://')) return tunnelUrl(route.key)
  if (route.key.includes('://')) return routeText(route.key)
  if (way === 'ssh') return device.ssh
  return route.state === 'in use' && device.routeAddress ? routeText(device.routeAddress) : undefined
}

const SSH_WHY: Readonly<Record<string, string>> = Object.freeze({
  auth_denied: 'SSH key was refused',
  host_key_changed: 'Its SSH key changed',
  host_key_unknown: 'Its SSH key needs a check'
})

/** Whose relay the device is reached through, as its line names it. */
function relayWho(device: NetEngineDevice, status: NetEngineStatus | undefined): Pick<PairWay, 'name' | 'ownRelay'> {
  const kinds = Object.values(device.relay?.kinds ?? {})
  const kind =
    device.viaKind ??
    (kinds.includes('mousse') || (!kinds.length && plusLinked(status?.plus))
      ? 'mousse'
      : (kinds[0] ?? (status?.relays?.list.length ? 'own' : 'mousse')))
  if (kind === 'mousse') return { name: WAY_NAME.relay }
  return { name: kind === 'own' ? 'Your own relay' : 'A relay', ownRelay: true }
}

/** Why a relay nothing runs over carries nothing right now, when this computer can tell. */
function relayDown(device: NetEngineDevice, who: Pick<PairWay, 'ownRelay'>, status: NetEngineStatus | undefined): string | undefined {
  if (device.relay?.limit) return 'The relay is full'
  // Signed in and not at a Mousse relay: none can be reached. A device that is only let in needs this computer to be
  // at its own one; for any other device its relay may work all the same.
  const away = who.ownRelay
    ? device.direction === 'in' && !status?.relays?.list.some((relay) => relay.state === 'registered')
    : plusLinked(status?.plus) && status?.plus?.state !== 'connected'
  return away ? 'Can’t be reached now' : undefined
}

/**
 * The ways this computer and `device` can connect by, each once however many addresses it has and whichever side
 * dials: the routes this computer dials it on, joined with the ways it may come in over that this computer has set
 * up. In the fixed order the page lists them.
 */
export function pairWays(device: NetEngineDevice, status: NetEngineStatus | undefined): PairWay[] {
  const up = isUp(device)
  const best = new Map<DeviceWay, PairWay>()
  const add = (next: PairWay | undefined) => {
    if (!next) return
    const held = best.get(next.way)
    if (!held) return void best.set(next.way, next)
    const [first, second] = BEST[next.state] < BEST[held.state] ? [next, held] : [held, next]
    best.set(next.way, {
      ...first,
      ...(first.address ? {} : second.address ? { address: second.address, ...(second.own ? { own: second.own } : {}) } : {}),
      ...(first.key ? {} : second.key ? { key: second.key } : {}),
      ...(first.ms === undefined && first.state === 'live' && second.state === 'live' && second.ms !== undefined ? { ms: second.ms } : {}),
      ...(second.chosen ? { chosen: true as const } : {})
    })
  }
  const lanBlocked = status?.lanAccess?.state === 'blocked' && !lanInUse(status)
  for (const route of deviceRoutes(device)) add(outboundWay(route, device, up, lanBlocked))
  const here = waysHere(status)
  for (const granted of device.inbound?.ways ?? []) {
    const way: DeviceWay = granted === 'quic' ? 'relay' : granted
    const live = device.inbound?.route === granted
    // A way it may use that this computer has nothing set up for can't carry anything.
    const relays = plusLinked(status?.plus) || !!status?.relays?.list.length
    if (!live && (way === 'relay' ? !relays : way === 'ssh' || !here[way] || here[way]?.missing)) continue
    if (granted === 'quic' && !live) continue
    // Seen from this side only: a way it uses is live, any other may or may not work for it.
    add({
      way,
      name: WAY_NAME[way],
      state: live ? 'live' : 'idle',
      ...(live && device.rttMs !== undefined && (device.dialledThere || device.direction === 'in') ? { ms: Math.round(device.rttMs) } : {}),
      ...(granted === 'quic' ? { straight: true as const } : {})
    })
  }
  const relay = best.get('relay')
  if (relay) {
    const who = relayWho(device, status)
    const why = relay.state === 'live' ? undefined : relayDown(device, who, status)
    best.set('relay', { ...relay, ...who, ...(why ? { state: 'failed' as const, why } : {}) })
  }
  // Off on either side is off for both.
  const off = new Set([...(device.waysOff ?? []), ...(device.reach?.off ?? [])])
  return DEVICE_WAYS.flatMap((way) => {
    const found = best.get(way)
    if (!found || off.has(way)) return []
    return [way === 'lan' && device.direction !== 'in' ? { ...found, always: true as const } : found]
  })
}

/**
 * The kind of route a connection to `device` is made over, for what to check when it fails: the one its connection runs
 * over now, else the first address added for it, else SSH where that is how it was added, else the local network.
 */
export function triedOver(device: NetEngineDevice): NonNullable<NetEngineDevice['route']> {
  const added = device.addresses?.map(classOf).find(Boolean)
  return device.route ?? added ?? (device.source === 'ssh' || device.ssh ? 'ssh' : 'lan')
}

/** Whether the two reach each other away from this network: over a relay, or any far way that answers now. */
export const worksAnywhere = (ways: readonly PairWay[]): boolean =>
  ways.some(({ way, state }) => way !== 'lan' && (state === 'live' || state === 'ready' || (way === 'relay' && state !== 'failed')))

/**
 * Whether a way that goes beyond this network may work, with nothing here to tell: only the device dials it, or it is
 * being tried now.
 */
export const mayWorkAnywhere = (ways: readonly PairWay[]): boolean =>
  ways.some(({ way, state, why }) => way !== 'lan' && !why && (state === 'idle' || state === 'checking'))

/** The ways that may carry a connection. With one left, turning it off cuts the device off. */
export const usableWays = (ways: readonly PairWay[]): PairWay[] => ways.filter((way) => way.state !== 'failed')

/**
 * Something a person can do to add one way. `on`: turned off before, or offered by the device: one click; `form`: it
 * needs something typed; `here`: this computer has to turn it on or set it up first; `none`: nothing helps from here.
 */
export interface WayToAdd {
  way: DeviceWay
  name: string
  note: string
  how: 'on' | 'offered' | 'form' | 'here' | 'none'
  ownRelay?: true
  /** The relay it named, for `netEngine.relay.allow`. */
  relay?: string
}

const FORM_NOTE: Partial<Record<DeviceWay, string>> = {
  tailnet: 'Needs its Tailscale address',
  public: 'Needs its public address',
  tunnel: 'Needs its link',
  ssh: 'Needs your login there'
}

/** A way that was turned off: one click brings it back. */
export const turnedOff = (way: DeviceWay): WayToAdd => ({ way, name: WAY_NAME[way], how: 'on', note: 'Turn back on' })

/**
 * The ways that aren't in use with `device` yet, the ones that can be added first, each with what it needs.
 */
export function waysToAdd(device: NetEngineDevice, status: NetEngineStatus | undefined): WayToAdd[] {
  const has = new Set(pairWays(device, status).map((way) => way.way))
  const off = new Set(device.waysOff ?? [])
  const offered = new Set((device.offered ?? []).map(classOf))
  const here = waysHere(status)
  const phone = device.deviceKind === 'phone'
  const dials = device.direction !== 'in'
  const signedIn = plusLinked(status?.plus)
  const ownRelay = !!status?.relays?.list.length
  const found = DEVICE_WAYS.flatMap((way): WayToAdd[] => {
    if (has.has(way)) return []
    const item = (how: WayToAdd['how'], note: string, extra: Partial<WayToAdd> = {}): WayToAdd[] => [
      { way, name: WAY_NAME[way], how, note, ...extra }
    ]
    if (off.has(way)) return [turnedOff(way)]
    if (device.reach?.off.includes(way)) return item('none', `Turned off on ${device.name}`)
    // It dials this computer: what its own relay is, this computer never hears. It may come in over the one this
    // computer is on, once its grant lets it.
    if (way === 'relay' && !dials && (signedIn || ownRelay))
      return device.inbound?.ways ? item('on', 'Off for it on this computer', signedIn ? {} : { ownRelay: true, name: 'Your own relay' }) : []
    if (way === 'relay') {
      // Never asked about: a relay it named is there to add, and says whose it is.
      const [relay] = device.relay?.offered ?? []
      if (relay) {
        const mousse = device.relay?.kinds?.[relay] === 'mousse'
        return item('offered', 'Ready to add', { relay, ...(mousse ? {} : { ownRelay: true as const, name: `${device.name}’s relay` }) })
      }
      if (signedIn || ownRelay)
        return item('none', `${device.name} hasn’t shared a relay`, ownRelay && !signedIn ? { ownRelay: true, name: 'Your own relay' } : {})
      return item('here', 'Add your relay first', { ownRelay: true, name: 'Your own relay' })
    }
    if (phone && way === 'ssh') return item('none', 'Phones can’t use SSH')
    // It dials this computer: what counts is what this computer has set up.
    if (!dials)
      return here[way]?.missing
        ? item('here', way === 'lan' || way === 'tailnet' ? 'Off on this computer' : 'Not set up on this computer')
        : []
    if (offered.has(way)) return item('offered', 'Ready to add')
    // It listens on Tailscale only while that is on there, so typing its address would not help.
    if (device.reach && way === 'tailnet') return item('none', `Off on ${device.name}`)
    if (way === 'lan') return item('here', 'Off on this computer')
    return item('form', FORM_NOTE[way]!)
  })
  const rank = { on: 0, offered: 0, form: 1, here: 2, none: 3 } as const
  return found.sort((a, b) => rank[a.how] - rank[b.how])
}

/** A way a new device comes in by, by name: the relay an invitation names is always this owner's own. */
export const inWayName = (way: NetEngineWay): string => (way === 'relay' ? 'Your own relay' : WAY_NAME[way])
