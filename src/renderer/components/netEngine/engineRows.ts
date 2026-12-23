import type { GrantWay, NetEngineDevice, NetEngineDirectMiss, NetEngineStatus } from '../../../shared/netEngine/local'
import type { RouteClass } from '../../../shared/netEngine/routes'
import { classifyIp, parseRoute, relayDestination, relayName, routeClass, routeText, QUIC_ROUTE, storedRoutes } from '../../../shared/netEngine/routes'
import { WAY_LABEL } from './ways'

/** A route's class as Settings names it, in plain words. */
export const ROUTE_WORDS: Readonly<Record<RouteClass, string>> = Object.freeze({
  lan: 'Same network',
  tailnet: 'Tailscale',
  public: 'Internet',
  tunnel: 'Internet',
  ssh: 'SSH'
})

/** The clock case (a certificate outside its window): it cannot tell a wrong clock from an old pairing. */
export const clockMessage = (name: string): string =>
  `The clock on this computer or ${name} looks wrong. Check the date and time.`

/** The notice when another profile under this OS account has the new networking on too. */
export const SHARED_ACCOUNT_LINE = "Profiles in this account can read each other's files and keys."
export const SHARED_ACCOUNT_DETAIL =
  'Each profile keeps its own pairings and removals, but any app running as this account can read both profiles’ files and keys. Use separate accounts on this computer to keep them private.'

/**
 * What to do when one direction to a device does not come up, by the route it uses: the one its connection runs
 * over now, else the first address added for it, else the local network. `in`: it can't reach this computer; `out`:
 * this computer can't reach it. This computer dials the device, so `out` was tried and failed; whether the device ever
 * tried to dial this one, nothing here knows.
 */
export function unreachableDetail(device: NetEngineDevice, way: 'in' | 'out'): string {
  const name = device.name
  const added = device.addresses?.map((address) => parseRoute(address)).find(Boolean)
  const cls = device.route ?? (added ? routeClass(added) : device.source === 'ssh' || device.ssh ? 'ssh' : 'lan')
  if (cls === 'tailnet') return 'Keep Tailscale on and online on both computers, then try again.'
  if (cls === 'ssh') return `Check you can sign in to ${name} over SSH, then try again.`
  if (cls !== 'lan')
    return way === 'in'
      ? 'Check the address this computer shares, then try again.'
      : `Check the address ${name} shares, then try again.`
  return way === 'in'
    ? `Keep Mousse open on ${name}, and check in its Devices that it uses this computer.`
    : `This computer can't reach ${name}. Let Mousse through the firewall on ${name}, then try again.`
}

/** The row of a device cut off for its version (pair-with-IP design §5). */
export const NEEDS_UPDATE_LINE = 'Needs update'

/** Which computer to update, in one line: the device (`there`) or this computer (`here`). */
export const needsUpdateHint = (name: string, who: 'there' | 'here'): string =>
  who === 'here' ? `Update Mousse here to use ${name}.` : `Update Mousse on ${name} to use it from here.`

/** The one notice the first time a device is found cut off. */
export const needsUpdateNotice = (name: string, who: 'there' | 'here'): string =>
  who === 'here'
    ? `Update Mousse here to use ${name}. It stays disabled until then.`
    : `${name} needs a Mousse update. It stays disabled here until it's updated.`

/** One direction of a pairing: `out`, this computer uses it; `in`, it uses this computer. */
export type EngineSide = 'out' | 'in'

/**
 * The directions a pairing works in: one way, or both. A pairing still being made counts as this computer using it,
 * where it was started.
 */
export function engineSides(device: NetEngineDevice): EngineSide[] {
  if (device.direction) return [device.direction]
  if (device.state === 'finishing' || device.unfinished) return ['out']
  return ['out', 'in']
}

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

/**
 * The way a device's live connection runs, by the name the way picker gives it, for "Connects over <way>, already
 * in use." (as "Connects over Same network" reads when using a computer).
 */
export function engineWay(device: NetEngineDevice): string {
  const route = device.route ?? 'lan'
  if (route === 'relay') return relayName(device.viaKind)
  if (route === 'quic') return 'Direct QUIC'
  return route === 'ssh' ? ROUTE_WORDS.ssh : WAY_LABEL[route]
}

/**
 * Reads a scanned or pasted pairing link: the ticket after `#`, and the host's name from `?n=` when the link has
 * one. Answers undefined for text that is not a pairing link or a bare ticket.
 */
export function readPairingLink(text: string): { ticket: string; host?: string } | undefined {
  const value = text.trim()
  const hash = value.lastIndexOf('#')
  const ticket = hash >= 0 ? value.slice(hash + 1) : value
  if (!/^[A-Za-z0-9_-]{16,}$/.test(ticket)) return undefined
  if (hash >= 0 && !/^mousse:\/\/pair\b/i.test(value)) return undefined
  let host: string | undefined
  const query = hash >= 0 ? value.slice(0, hash).indexOf('?') : -1
  if (query >= 0)
    try {
      host =
        new URLSearchParams(value.slice(query + 1, hash)).get('n')?.trim().slice(0, 80) || undefined
    } catch {
      host = undefined
    }
  return { ticket: value, ...(host ? { host } : {}) }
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
