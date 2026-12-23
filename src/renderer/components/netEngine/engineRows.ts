import type { GrantWay, NetEngineDevice, NetEngineStatus } from '../../../shared/netEngine/local'
import type { RouteClass } from '../../../shared/netEngine/routes'
import { classifyIp, parseRoute, relayDestination, relayName, routeClass, routeText } from '../../../shared/netEngine/routes'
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
 * this computer can't reach it.
 */
export function unreachableDetail(device: NetEngineDevice, way: 'in' | 'out'): string {
  const name = device.name
  const added = device.routes?.find(({ from }) => from === 'owner')
  const cls = device.route ?? (added && added.way !== 'relay' ? added.way : device.source === 'ssh' || device.ssh ? 'ssh' : 'lan')
  if (cls === 'tailnet') return 'Keep Tailscale on and online on both computers, then try again.'
  if (cls === 'ssh') return `Check you can sign in to ${name} over SSH, then try again.`
  if (cls !== 'lan')
    return way === 'in'
      ? 'Check the address this computer shares, then try again.'
      : `Check the address ${name} shares, then try again.`
  return way === 'in'
    ? `${name} can't reach this computer. Let Mousse through this computer's firewall, then try again.`
    : `This computer can't reach ${name}. Let Mousse through the firewall on ${name}, then try again.`
}

/** The row of a device cut off for its version (pair-with-IP design §5). */
export const NEEDS_UPDATE_LINE = 'Needs update'

type UpdateWho = NonNullable<NetEngineDevice['needsUpdate']>['who']

/** Which computer to update, in one line: the device (`there`), this computer (`here`), or whichever is behind. */
export const needsUpdateHint = (name: string, who: UpdateWho): string =>
  who === 'here'
    ? `Update Mousse here to use ${name}.`
    : who === 'there'
      ? `Update Mousse on ${name} to use it from here.`
      : `Update Mousse here and on ${name} to use it.`

/** The one notice the first time a device is found cut off. */
export const needsUpdateNotice = (name: string, who: UpdateWho): string =>
  who === 'here'
    ? `Update Mousse here to use ${name}. It stays disabled until then.`
    : who === 'there'
      ? `${name} needs a Mousse update. It stays disabled here until it's updated.`
      : `Update Mousse here and on ${name}. It stays disabled until both fit together.`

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

/** A route by its canonical form (scheme, host, port and, for a tunnel, its path), so one address is one route. */
const routeIdentity = (address: string): string => relayDestination(address) ?? parseRoute(address)?.canonical ?? address.trim()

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
  /** What `netEngine.route.choose` calls it. */
  key: string
  /** `quic`: the direct path the two punch through a relayed session. */
  cls: RouteClass | 'relay' | 'quic'
  /** `available`: it answered; `failed`: its last try didn't work; `idle`: nothing says either. */
  state: 'in use' | 'available' | 'checking' | 'idle' | 'failed'
  /** The owner typed it here. */
  typed?: true
  /** Why its last try failed (the helper's code; never shown as it is). */
  failed?: string
}

/** The same network, where the helper looks for the device without an address. */
export const LAN_KEY = 'lan'

/**
 * Every route this computer dials a device on, cheapest first, as its helper keeps them. The route in use is matched
 * by identity only: a relay's destination, or the exact address the helper names. One that matches nothing listed (the
 * device dialled this computer) stands for itself.
 */
export function deviceRoutes(device: NetEngineDevice): DeviceRoute[] {
  const routes: DeviceRoute[] = (device.routes ?? [])
    .filter(({ status }) => status === 'active')
    .map((route) => ({
      key: route.key,
      cls: route.way,
      state: route.failed ? 'failed' : route.ms !== undefined ? 'available' : route.checking ? 'checking' : 'idle',
      ...(route.from === 'owner' ? { typed: true as const } : {}),
      ...(route.failed ? { failed: route.failed } : {})
    }))
  // The same network is looked at whether or not an address on it is known.
  if (device.direction !== 'in' && !routes.some(({ cls }) => cls === 'lan')) routes.push({ key: LAN_KEY, cls: 'lan', state: 'idle' })
  if (device.route && (device.online || device.dialledThere)) {
    const used = device.dialledThere ? undefined : routeInUse(routes, device)
    if (used) {
      used.state = 'in use'
      delete used.failed
    } else routes.unshift({ key: `in-use-${device.route}`, cls: device.route, state: 'in use' })
  }
  return routes.sort((a, b) => ROUTE_COST[a.cls] - ROUTE_COST[b.cls])
}

/** The listed route this computer's own dial runs over. */
function routeInUse(routes: DeviceRoute[], device: NetEngineDevice): DeviceRoute | undefined {
  const same = routes.filter(({ cls }) => cls === device.route)
  const named = device.route === 'relay' ? device.viaDestination : device.routeAddress
  const exact = named ? same.find(({ key }) => routeIdentity(key) === routeIdentity(named)) : undefined
  // One SSH sign-in, one Direct QUIC path, or the same network with no address known: the only one there is.
  return exact ?? (device.route === 'ssh' || device.route === 'quic' ? same[0] : same.find(({ key }) => key === LAN_KEY))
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
