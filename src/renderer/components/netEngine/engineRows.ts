import {
  GRANT_WAYS,
  LOCAL_NETWORK_DENIED_DETAIL,
  LOCAL_NETWORK_DENIED_SUMMARY,
  type GrantWay,
  type LanAccessState,
  type NetEngineDevice,
  type NetEngineDirectMiss,
  type NetEngineRelayKind,
  type NetEngineStatus,
  type NetEngineTransport
} from '../../../shared/netEngine/local'
import type { RouteClass } from '../../../shared/netEngine/routes'
import { classifyIp, parseRoute, relayDestination, relayLabel, relayName, relayText, routeClass, routeText, QUIC_ROUTE, storedRoutes } from '../../../shared/netEngine/routes'
import { WAY_LABEL } from './ways'

/**
 * What a device's row offers (design §5.2): Access opens the preset control under it; Check again dials a device cut
 * off for its version at once.
 */
export type EngineRowAction = 'access' | 'address' | 'retry' | 'check' | 'remove'

export interface EngineRowView {
  /** The state, one short line. */
  line: string
  /** The fix or the reason, as the line's tooltip. */
  detail?: string
  /** The line is a problem. */
  warn?: boolean
  actions: EngineRowAction[]
}

/** A route's class as Settings names it, in plain words. */
export const ROUTE_WORDS: Readonly<Record<RouteClass, string>> = Object.freeze({
  lan: 'Same network',
  tailnet: 'Tailscale',
  public: 'Internet',
  tunnel: 'Internet',
  ssh: 'SSH'
})

/** How a device is connected now, for its row ("same network", "via Tailscale"). */
const HOW: Readonly<Record<RouteClass, string>> = Object.freeze({
  lan: 'same network',
  tailnet: 'via Tailscale',
  public: 'over the internet',
  tunnel: 'over the internet',
  ssh: 'over SSH'
})

/** The clock case (a certificate outside its window): it cannot tell a wrong clock from an old pairing. */
export const clockMessage = (name: string): string =>
  `The clock on this computer or ${name} looks wrong. Check the date and time.`

/** The notice when another profile under this OS account has the new networking on too. */
export const SHARED_ACCOUNT_LINE = "Profiles in this account can read each other's files and keys."
export const SHARED_ACCOUNT_DETAIL =
  'Each profile keeps its own pairings and removals, but any app running as this account can read both profiles’ files and keys. Use separate accounts on this computer to keep them private.'

/** A device whose relay info (its signed manifest, Phase 3 §B.11) expired. */
export const RELAY_STALE_LINE = 'Relay info out of date'
export const RELAY_STALE_DETAIL = (name: string): string =>
  `The relay addresses ${name} sent have expired. They're tried last until it sends new ones.`

/**
 * A device past this computer's relay limit (§B.5): its caller key is not listed with the relay. The limit is the
 * one the helper names (`callers_max`).
 */
export const relayLimitLine = (callersMax?: number): string =>
  callersMax === undefined
    ? 'Not reachable through the relay (over its limit)'
    : `Not reachable through the relay (limit ${callersMax})`
export const relayLimitDetail = (callersMax?: number): string =>
  `Your relays list the first ${callersMax ?? 'few hundred'} paired devices. LAN and other addresses still work.`

/**
 * The one line a device's row shows for a relay route waiting for the owner's Allow (§B.11), naming the relay by
 * whose it is (`kind`); its address goes in the tooltip. Any other relay is one the owner has never trusted here,
 * and the line says what allowing it means.
 */
export const relayOfferLine = (name: string, kind?: NetEngineRelayKind): string =>
  kind === 'own' || kind === 'mousse'
    ? `${name} can also be reached through ${relayName(kind)}. Allow?`
    : `${name} can also be reached through a relay you haven't used before. Mousse traffic stays encrypted end to end. Allow?`

/** The menu item that takes an allowed relay back, by whose it is; the address goes in its tooltip. */
export const stopRelayLabel = (kind?: NetEngineRelayKind): string =>
  kind === 'own' || kind === 'mousse' ? `Stop using ${relayName(kind)}` : 'Stop using this relay'

/** A relay's address for a tooltip: "Relay 203.0.113.9:8443". None for a Mousse relay, which comes with no address. */
export const relayTooltip = (destination: string, kind?: NetEngineRelayKind): string | undefined =>
  kind === 'mousse' ? undefined : `Relay ${relayText(destination)}`

/**
 * What to do when one direction to a device does not come up, by the route it uses: the one its connection runs
 * over now, else the first address added for it, else the local network. `in`: it can't reach this computer; `out`:
 * this computer can't reach it.
 */
export function unreachableDetail(device: NetEngineDevice, way: 'in' | 'out', lanAccess?: LanAccessState): string {
  const name = device.name
  const added = device.addresses?.map((address) => parseRoute(address)).find(Boolean)
  const cls = device.route ?? (added ? routeClass(added) : device.source === 'ssh' || device.ssh ? 'ssh' : 'lan')
  if (cls === 'tailnet') return 'Keep Tailscale on and online on both computers, then Retry.'
  if (cls === 'ssh') return `Check you can sign in to ${name} over SSH, then Retry.`
  if (cls !== 'lan')
    return way === 'in'
      ? 'Check the address this computer shares, then Retry.'
      : `Check the address ${name} shares, then Retry.`
  if (lanAccess?.state === 'blocked' && lanAccess.reason === 'local_network_denied')
    return `${LOCAL_NETWORK_DENIED_SUMMARY}. ${LOCAL_NETWORK_DENIED_DETAIL}`
  return way === 'in'
    ? `${name} can't reach this computer. Let Mousse through this computer's firewall, then Retry.`
    : `This computer can't reach ${name}. Let Mousse through the firewall on ${name}, then Retry.`
}

/** The row of a device cut off for its version (pair-with-IP design §5). */
export const NEEDS_UPDATE_LINE = 'Needs update'

/** Which computer to update, in one line: the device (`there`) or this computer (`here`). */
export const needsUpdateHint = (name: string, who: 'there' | 'here'): string =>
  who === 'here' ? `Update Mousse here to use ${name}.` : `Update Mousse on ${name} to use it from here.`

/** Why it is disabled, for the row's tooltip. */
export const needsUpdateDetail = (name: string, who: 'there' | 'here'): string =>
  who === 'here'
    ? `${name} runs a newer Mousse that this one can't connect to. It stays disabled here until this computer is updated.`
    : `${name} runs an older Mousse that can't connect to this one. It stays disabled here until it's updated.`

/** The one notice the first time a device is found cut off. */
export const needsUpdateNotice = (name: string, who: 'there' | 'here'): string =>
  who === 'here'
    ? `Update Mousse here to use ${name}. It stays disabled until then.`
    : `${name} needs a Mousse update. It stays disabled here until it's updated.`

/**
 * A device cut off for its version is disabled: Remove, and Check again where this computer dials it (one that only
 * uses this computer dials it itself once updated).
 */
const cutOffActions = (device: NetEngineDevice, side?: EngineSide): EngineRowAction[] =>
  device.direction === 'in' || side === 'in' ? ['remove'] : ['check', 'remove']

/** A device's row as Settings → Devices shows it (design §5.2, with the clock case of §8). */
export function engineRow(device: NetEngineDevice): EngineRowView {
  const name = device.name
  if (device.state === 'removing') return { line: 'Removing…', actions: [] }
  // Paired with this computer's old key: nothing on it works again until it is paired anew.
  if (device.keyReplaced)
    return {
      line: 'Pair again',
      detail: `This computer has a new network key, so ${name} can't connect with the old pairing. Remove it, then pair again.`,
      warn: true,
      actions: ['remove']
    }
  if (device.needsUpdate)
    return {
      line: NEEDS_UPDATE_LINE,
      detail: needsUpdateDetail(name, device.needsUpdate.who),
      warn: true,
      actions: cutOffActions(device)
    }
  // A Send link it consented to that did not finish (design 1b §5.4).
  if (device.unfinished)
    return device.linkValid
      ? {
          line: "Pairing didn't finish",
          detail: 'Retry asks for the code again. Or ask for a new link.',
          warn: true,
          actions: ['retry', 'remove']
        }
      : {
          line: "Pairing didn't finish",
          detail: 'The link has expired. Remove this, then ask for a new link.',
          warn: true,
          actions: ['remove']
        }
  if (device.notAccepted)
    return {
      line: `${name} no longer accepts this computer`,
      detail: `${name} removed this computer. Remove it here, then pair again to use it.`,
      warn: true,
      actions: ['remove']
    }
  // An SSH login only the owner can fix: nothing signs in again until Retry (1b §1.4).
  if (device.sshParked === 'auth_denied')
    return {
      line: `SSH sign-in to ${name} was refused`,
      detail: 'Mousse uses your SSH keys or agent, never a password. Fix the key, then Retry.',
      warn: true,
      actions: ['retry', 'remove']
    }
  if (device.sshParked === 'host_key_changed')
    return {
      line: `${name}'s SSH key changed`,
      detail: `Check the new key with Add over SSH, then Retry. Mousse won't sign in until then.`,
      warn: true,
      actions: ['retry', 'remove']
    }
  if (device.sshParked === 'host_key_unknown')
    return {
      line: `Check ${name}'s SSH key`,
      detail: `Check and trust its key with Add over SSH, then Retry.`,
      warn: true,
      actions: ['retry', 'remove']
    }
  if (device.certificateWindow)
    return {
      line: clockMessage(name),
      detail: `Set both clocks to the right time, then Retry.`,
      warn: true,
      actions: ['retry', 'remove']
    }
  if (device.state === 'finishing')
    return device.stuck
      ? {
          line: 'Finishing pairing…',
          detail: unreachableDetail(device, 'in'),
          warn: true,
          actions: ['retry', 'remove']
        }
      : { line: 'Finishing pairing…', actions: [] }
  if (device.unreachable === 'in')
    return {
      line: `${name} can't reach this computer`,
      detail: unreachableDetail(device, 'in'),
      warn: true,
      actions: ['retry', 'remove']
    }
  if (device.unreachable === 'out')
    return {
      line: `This computer can't reach ${name}`,
      detail: unreachableDetail(device, 'out'),
      warn: true,
      actions: ['retry', 'remove']
    }
  if (device.state === 'connecting')
    return {
      line: 'Connecting…',
      detail: `One direction to ${name} is up; the other is still connecting.`,
      actions: ['access', 'address', 'retry', 'remove']
    }
  if (device.state === 'offline')
    return {
      line: `Can't reach it · open Mousse on ${name}`,
      detail: `Mousse is closed on ${name}, or it is on another network.`,
      actions: ['access', 'address', 'retry', 'remove']
    }
  // Added over SSH: one way only (1b §3.6).
  if (device.direction === 'out')
    return { line: 'Uses ' + name, detail: 'Added over SSH', actions: ['address', 'remove'] }
  if (device.direction === 'in')
    return {
      line: name + ' uses this computer',
      detail: 'Added over SSH from ' + name,
      actions: ['access', 'remove']
    }
  return { line: 'Connected', actions: ['access', 'address', 'remove'] }
}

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

/** Which way a pairing works, as the devices list says it: `both`, `out` (this computer uses it), `in` (it uses this one). */
export type EngineDirection = 'both' | EngineSide

export const directionOf = (sides: readonly EngineSide[]): EngineDirection =>
  sides.includes('out') && sides.includes('in') ? 'both' : sides.includes('in') ? 'in' : 'out'

/** The direction's words in the list, and its tooltip. */
export const DIRECTION_WORDS: Readonly<Record<EngineDirection, { label: string; detail: string }>> = Object.freeze({
  both: { label: 'Both ways', detail: 'You use it, and it uses this computer' },
  out: { label: 'I use it', detail: 'This computer uses it; it can’t use this one' },
  in: { label: 'Uses this computer', detail: 'It uses this computer; this one doesn’t use it' }
})

/**
 * One direction's row: the pairing's own problem where it belongs to this direction, else that direction's state.
 * Access belongs to `in`, routes and Retry to `out`; Remove on either ends only that direction.
 */
export function engineSideRow(device: NetEngineDevice, side: EngineSide): EngineRowView {
  const whole = engineRow(device)
  const name = device.name
  // Paired with the old key, or cut off for its version: neither direction connects.
  if (device.keyReplaced) return whole
  if (device.needsUpdate && device.state !== 'removing') return { ...whole, actions: cutOffActions(device, side) }
  // A problem of the other direction leaves this one working.
  if (device.unreachable && device.unreachable !== side) return sideActions({ line: 'Connected', actions: [] }, side)
  if (device.unreachable || device.state === 'removing' || device.state === 'finishing') return whole
  if (side === 'out' && (device.unfinished || device.notAccepted || device.sshParked || device.certificateWindow))
    return whole
  if (side === 'in' && device.certificateWindow) return whole
  // A level the helper has not applied to its grant yet: a narrower one may still list and remove this computer's
  // devices there.
  if (side === 'in' && device.accessPending)
    return sideActions(
      {
        line: 'Access change not applied yet',
        detail: "Networking hasn't taken the new level. Retrying.",
        warn: true,
        actions: []
      },
      side
    )
  if (device.state === 'connecting')
    return sideActions(
      device.direction
        ? { line: 'Connecting…', actions: [] }
        : { line: 'Connecting…', detail: `One direction to ${name} is up; the other is still connecting.`, actions: [] },
      side
    )
  if (device.state === 'offline')
    return sideActions(
      side === 'out'
        ? {
            line: `Can't reach it · open Mousse on ${name}`,
            detail: `Mousse is closed on ${name}, or it is on another network.`,
            actions: []
          }
        : { line: 'Not connected now', detail: `It connects when Mousse is open on ${name}.`, actions: [] },
      side
    )
  return sideActions(
    {
      line: 'Connected',
      ...(device.source === 'ssh'
        ? { detail: side === 'out' ? 'Added over SSH' : `Added over SSH from ${name}` }
        : {}),
      actions: []
    },
    side
  )
}

function sideActions(view: EngineRowView, side: EngineSide): EngineRowView {
  const live = view.line === 'Connected'
  return {
    ...view,
    actions:
      side === 'in' ? ['access', 'remove'] : live ? ['address', 'remove'] : ['address', 'retry', 'remove']
  }
}

/**
 * How a device is connected, in plain words: the class of the route it is connected on (1b §7 `conn.up.route`),
 * "through your relay" (or "the Mousse relay", "a relay") on a relay (Phase 3), else "same network". The addresses go
 * in the tooltip.
 */
export function engineWhere(device: NetEngineDevice): string {
  if (device.route === 'relay') return `through ${relayName(device.viaKind)}`
  if (device.route === 'quic') return 'over Direct QUIC'
  return device.route ? HOW[device.route] : HOW.lan
}

/** How a connection carries its bytes, in plain words. A relay is reached over a WebSocket on TCP. */
export const TRANSPORT_WORDS: Readonly<Record<NetEngineTransport, string>> = Object.freeze({
  tcp: 'TCP',
  ws: 'WebSocket',
  ssh: 'SSH tunnel',
  relay: 'TCP/WebSocket via relay',
  quic: 'QUIC'
})

/** A round trip as a row shows it. */
export const msText = (ms: number): string => (ms < 1 ? 'under 1 ms' : `${Math.round(ms)} ms`)

/** The connection in use as a short label: how it carries its bytes and its round trip ("QUIC · 4 ms"). */
export function engineLink(device: NetEngineDevice): string | undefined {
  if (!device.transport) return undefined
  const words = TRANSPORT_WORDS[device.transport]
  return device.rttMs === undefined ? words : `${words} · ${msText(device.rttMs)}`
}

/** How a device is connected with the transport in use: "through your relay · TCP/WebSocket via relay". */
export function engineWhereWithLink(device: NetEngineDevice): string {
  const link = engineLink(device)
  return link ? `${engineWhere(device)} · ${link}` : engineWhere(device)
}

const MISS_WORDS: Readonly<Record<string, string>> = Object.freeze({
  timeout: 'no answer in time',
  unreachable: "the address didn't answer",
  connection_dropped: 'the connection dropped',
  unresponsive: 'it stopped answering',
  pin_mismatch: 'another device answered there',
  peer_certificate: 'its identity was refused',
  tls: 'the secure connection failed',
  forbidden_address: "the address isn't allowed",
  // Only when pings were sent and none was answered; a deadline with no ping sent is quic_timeout.
  no_answer: 'no UDP reply (UDP may be blocked)',
  quic_timeout: 'the QUIC connection timed out',
  no_path: 'no address to try',
  refused: 'it said no',
  // Its grant on that computer leaves this way out.
  route_not_allowed: 'it doesn’t allow this way',
  busy: 'it was busy'
})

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

/** A result that says nothing about any route: there was nothing to try (no stored route, nothing found nearby). */
const triedNothing = (miss: NetEngineDirectMiss): boolean => miss.why === 'no_candidates'

/**
 * Why a relayed computer this computer dialled is not on a direct path, once for the device: the newest result of
 * its own routes that no row shows (a search where nothing came up, or an address it has no row for).
 */
export function deviceDirectNote(device: NetEngineDevice): { why: string; reason?: string } | undefined {
  if (device.route !== 'relay' || !device.online || device.dialledThere) return undefined
  const routes = deviceRoutes(device)
  // Only a try that was made: with nothing to try, nothing failed, and nothing is said.
  const miss = (device.directMisses ?? []).find(
    (item) => item.kind === 'direct' && !triedNothing(item) && !pinnedRoute(routes, device, item)
  )
  return miss ? { why: directMissWords(miss, device.name), ...(miss.reason ? { reason: miss.reason } : {}) } : undefined
}

/** Why a relayed connection did not move to a direct path, in plain words. */
export function directMissWords(miss: NetEngineDirectMiss, name: string): string {
  if (miss.why === 'busy') return `${name} was busy; trying again later`
  switch (miss.why) {
    case 'needs_relay':
      return miss.reason ?? 'Direct QUIC needs a relay route'
    case 'off':
      return 'Direct QUIC is off on this computer'
    case 'host_off':
      return `Direct QUIC is off on ${name}`
    case 'unsupported':
      return `${name} needs a newer Mousse for direct QUIC`
    default: {
      const words = MISS_WORDS[miss.why]
      return words ? `Couldn't reach directly: ${words}` : "Couldn't reach directly"
    }
  }
}

/**
 * The way a device's live connection runs, by the name the way picker gives it, for "Connects over <way>, already
 * in use." (as "Connects over Same Wi-Fi" reads when using a computer).
 */
export function engineWay(device: NetEngineDevice): string {
  const route = device.route ?? 'lan'
  if (route === 'relay') return relayName(device.viaKind)
  if (route === 'quic') return ROUTE_KIND.quic
  return route === 'ssh' ? ROUTE_WORDS.ssh : WAY_LABEL[route]
}

/**
 * The menu item for the missing direction of a pairing made one way, for the direction it holds: "Use <name> from
 * here…" for a computer that uses this one (it asks), "Let <name> use this computer…" for one this computer uses
 * (this owner decides). Disabled, with why, while it can't be done; absent where the pairing can't.
 */
export function otherWayItem(
  device: NetEngineDevice,
  side: EngineSide
): { label: string; disabled?: boolean; title?: string; detail?: string } | undefined {
  const other = device.other
  if (!other || device.state === 'removing') return undefined
  // Unavailable: the reason is the item's second line.
  const blocked = (why: string) => ({ disabled: true, detail: why })
  if (other.offer === 'ask' && side === 'in')
    return {
      label: `Use ${device.name} from here…`,
      ...(other.blocked
        ? blocked(other.blocked)
        : other.asked === 'waiting'
          ? blocked('Waiting for an answer.')
          : { title: `Asks ${device.name} to let this computer in.` })
    }
  if (other.offer === 'let' && side === 'out')
    return {
      label: `Let ${device.name} use this computer…`,
      ...(other.blocked ? blocked(other.blocked) : { title: 'You pick what it may do here.' })
    }
  return undefined
}

/** What a row says under it after this computer asked for the other direction. */
export function askedLine(device: NetEngineDevice): { line: string; detail?: string; waiting?: boolean } | undefined {
  switch (device.other?.asked) {
    case 'waiting':
      return { line: `Waiting for ${device.name} to allow this…`, waiting: true }
    case 'declined':
      return { line: `${device.name} said Not now`, detail: 'Nothing changed. You can ask again from its menu.' }
    case 'expired':
      return { line: `No answer from ${device.name}`, detail: 'The request expired. You can ask again from its menu.' }
    default:
      return undefined
  }
}

/** Every address kept for a device, for the tooltip on how it is connected. */
export const engineAddresses = (device: NetEngineDevice): string | undefined =>
  device.addresses?.map(routeText).join(', ') || undefined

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

/** A route's kind as the expanded row names it. */
export const ROUTE_KIND: Readonly<Record<RouteClass | 'relay' | 'quic', string>> = Object.freeze({
  lan: 'Same network',
  tailnet: 'Tailscale',
  public: 'Internet',
  tunnel: 'Tunnel',
  ssh: 'SSH',
  relay: 'Relay',
  quic: 'Direct QUIC'
})

/** One route a device has, as its expanded row lists it. */
export interface DeviceRoute {
  key: string
  /** `quic`: Direct QUIC, added by the owner (or a Plus computer's), punched through a relayed session. */
  cls: RouteClass | 'relay' | 'quic'
  /** The address, shortened when long. */
  address?: string
  /** The whole address, for the tooltip when it was shortened. */
  full?: string
  /**
   * `not confirmed`: a same-network route while the computer is connected some other way and no try of it is known
   * to have failed. Nothing is shown as available on the same network from discovery alone: it is available only
   * while in use (the helper moves to it once it answers as that computer, its key checked), and failed only when a
   * try of it is known to have failed (`path.direct`).
   */
  state: 'in use' | 'available' | 'not confirmed' | 'failed'
  /** Why it failed, or a note on it, in plain words: shown on the row. */
  why?: string
  /** Why it failed, for the tooltip. */
  reason?: string
  /** On the route in use: how it carries its bytes and its round trip ("QUIC · 4 ms"). */
  link?: string
  /** How to remove it, where the owner added it. */
  remove?: {
    method: 'netEngine.route.remove' | 'netEngine.routes.removeTunnel' |
      'netEngine.cloudflare.stop' | 'netEngine.relay.remove'
    params: Record<string, string>
  }
}

/** Addresses longer than this are shortened, with the whole one in the tooltip. */
const ADDRESS_SHOWN = 32

const shown = (text: string): { address: string; full?: string } =>
  text.length > ADDRESS_SHOWN ? { address: `${text.slice(0, ADDRESS_SHOWN - 1)}…`, full: text } : { address: text }

/**
 * Every route a device has, the one in use first (whatever the engine reports: a relay first, a direct route once
 * it takes over), then the ones it can fall back to, then the ones that failed. Failures come from the row's own
 * state (it can't be reached, its SSH sign-in was refused), with the row's reason.
 */
export function deviceRoutes(device: NetEngineDevice, lanAccess?: LanAccessState): DeviceRoute[] {
  const routes: DeviceRoute[] = []
  // This computer looks for it on the same network whenever it dials it, one way or both, added over SSH or not.
  // A same-network address it has already is that route: one row, not a second "Looked for automatically".
  const lanListed = [...(device.addresses ?? []), ...(device.approvedAddresses ?? [])].some(
    (address) => classOf(address) === 'lan'
  )
  if (device.direction !== 'in' && !lanListed)
    routes.push({ key: 'local', cls: 'lan', address: 'Looked for automatically', state: 'available' })
  const remove = (destination: string) => ({
    method: 'netEngine.route.remove' as const,
    params: { node: device.node, destination }
  })
  for (const address of storedRoutes(device.addresses ?? [])) {
    routes.push(
      address === QUIC_ROUTE
        ? { key: 'quic', cls: 'quic', state: 'available', remove: remove(QUIC_ROUTE) }
        : {
            key: address,
            cls: classOf(address) ?? 'public',
            ...shown(routeText(address)),
            state: 'available',
            remove: remove(address)
          }
    )
  }
  // The route a pairing completed over (approved at Connect): the owner's, removable like any added route.
  for (const address of device.approvedAddresses ?? [])
    if (!routes.some((route) => route.key === address))
      routes.push({
        key: address,
        cls: classOf(address) ?? 'public',
        ...shown(routeText(address)),
        state: 'available',
        remove: remove(address)
      })
  // One SSH row: an SSH address already listed as the same route is that row.
  const sshListed =
    !!device.ssh && routes.some((route) => route.cls === 'ssh' && routeIdentity(route.key) === routeIdentity(`ssh://${device.ssh}`))
  if ((device.ssh || device.source === 'ssh') && !sshListed)
    routes.push({ key: 'ssh', cls: 'ssh', ...(device.ssh ? shown(device.ssh) : {}), state: 'available' })
  for (const destination of device.relay?.allowed ?? [])
    routes.push({
      key: destination,
      cls: 'relay',
      address: relayLabel(device.relay?.kinds?.[destination]),
      full: relayTooltip(destination, device.relay?.kinds?.[destination]),
      state: 'available',
      remove: remove(destination)
    })

  // The route in use. The other computer's own dial (an inbound connection, or this computer's client riding it)
  // came over none of this computer's routes: it gets a row of its own. This computer's dial is pinned on a row only
  // by identity: a relay's exact destination, the exact address the helper names (the SSH row for the address it
  // dials SSH by). Nothing is guessed from a label or a class: an active route that matches no row gets its own.
  if (device.route && (device.online || device.dialledThere)) {
    const link = engineLink(device)
    const by = device.dialledThere ? `connected from ${device.name}` : undefined
    const note = [link, by].filter(Boolean).join(' · ') || undefined
    const address = device.routeAddress
    let used: DeviceRoute | undefined
    if (device.dialledThere) used = undefined
    else if (device.route === 'relay') {
      const destination = device.viaDestination
      used = destination
        ? routes.find((route) => route.cls === 'relay' && relayIdentity(route.key) === relayIdentity(destination))
        : undefined
    } else if (address)
      used =
        rowOfAddress(routes, device, address) ??
        // A same-network address it found itself (none listed) is the automatic row.
        (device.route === 'lan' ? routes.find((route) => route.key === 'local') : undefined)
    // No address named (an older helper): only a route that is the device's one route of its kind by construction,
    // the automatic same-network row or the SSH route it was added by.
    else if (device.route === 'lan') used = routes.find((route) => route.key === 'local')
    else if (device.route === 'ssh' && !routes.some((route) => route.cls === 'ssh' && route.key !== 'ssh'))
      used = routes.find((route) => route.key === 'ssh')
    if (used) {
      Object.assign(used, {
        state: 'in use',
        ...(used.key === 'local' && address ? shown(routeText(address)) : {}),
        ...(note ? { link: note } : {})
      })
      // A relay in use is named by whose it is, as the helper says of the connection.
      if (used.cls === 'relay' && device.viaKind) {
        used.address = relayLabel(device.viaKind)
        const tip = device.viaDestination ? relayTooltip(device.viaDestination, device.viaKind) : undefined
        if (tip) used.full = tip
        else delete used.full
      }
    }
    else
      routes.unshift({
        key: `in-use-${device.route}`,
        cls: device.route,
        ...(device.route === 'relay'
          ? { address: relayLabel(device.viaKind), ...(device.via ? { full: `Relay ${device.via}` } : {}) }
          : address
            ? shown(routeText(address))
            : {}),
        state: 'in use',
        ...(note ? { link: note } : {})
      })
  }

  // The same network is available only while it is the route in use; otherwise nothing confirmed it. A try known to
  // have failed says so below, and an offline computer's routes fail with the row's reason.
  for (const route of routes)
    if (route.cls === 'lan' && route.state === 'available')
      Object.assign(route, {
        state: 'not confirmed',
        ...(device.dialledThere ? { why: `${device.name} connected to this computer, so it isn't checked from here` } : {})
      })

  // On a relay this computer dialled: why Direct QUIC and its own routes did not take over (`path.direct`). A result
  // is pinned on a row only when it is about that exact route: the QUIC path, or the address that came up. A search
  // where nothing came up is about no one route, and shows once for the device (`deviceDirectNote`).
  if (device.route === 'relay' && device.online && !device.dialledThere)
    for (const miss of device.directMisses ?? []) {
      const why = directMissWords(miss, device.name)
      // Busy is not an answer either way: the next try comes later.
      const state = miss.why === 'busy' ? 'not confirmed' : 'failed'
      const reason = miss.reason ? { reason: miss.reason } : {}
      if (miss.kind === 'quic') {
        // An owner-added Direct QUIC row takes the attempt's result and keeps its Remove.
        const quic = routes.find((route) => route.key === 'quic')
        if (!quic) routes.push({ key: 'quic', cls: 'quic', state, why, ...reason })
        else if (quic.state !== 'in use') Object.assign(quic, { state, why, ...reason })
        continue
      }
      if (triedNothing(miss)) continue
      const route = pinnedRoute(routes, device, miss)
      if (route && route.state !== 'in use') Object.assign(route, { state, why, ...reason })
      // A search that was made and came up with nothing: which address failed is unknown, so none is called failed,
      // and none is called available either.
      if (!route && miss.why !== 'busy')
        for (const other of routes)
          if (other.state === 'available' && other.cls !== 'relay' && other.cls !== 'quic')
            other.state = 'not confirmed'
    }

  // Failures the row knows about.
  const view = engineRow(device)
  const reason = view.detail ?? view.line
  const unreachable =
    device.unreachable === 'out' ||
    device.state === 'offline' ||
    !!device.certificateWindow ||
    (device.state === 'finishing' && !!device.stuck)
  for (const route of routes) {
    if (route.state === 'in use') continue
    if (device.sshParked && route.cls === 'ssh') Object.assign(route, { state: 'failed', reason })
    else if (unreachable) Object.assign(route, { state: 'failed', reason })
  }
  // The cost order the route selector uses: the cheapest healthy route is the one in use.
  for (const check of device.routeChoice?.checks ?? []) {
    const row = routes.find(route => route.key === check.key)
    if (
      check.standby ||
      !row ||
      row.state === 'in use' ||
      (device.dialledThere && device.route === 'lan' && row.key === 'local') ||
      unreachable ||
      (device.sshParked && row.cls === 'ssh')
    )
      continue
    row.state = check.failed ? 'failed' : check.ms === undefined ? 'not confirmed' : 'available'
    row.why = check.busy
      ? 'Check delayed'
      : check.notFound
        ? 'Not found on this network yet'
        : check.refused
          ? `${device.name} doesn’t allow this way`
          : check.failed
            ? 'Couldn’t connect from here'
            : check.ms === undefined
              ? 'Checking…'
              : undefined
    row.link = check.ms === undefined ? undefined : `${check.ms} ms`
    delete row.reason
  }
  if (lanAccess?.state === 'blocked' && lanAccess.reason === 'local_network_denied') {
    for (const row of routes) {
      if (row.cls !== 'lan' || row.state === 'in use') continue
      row.why = LOCAL_NETWORK_DENIED_SUMMARY
      row.reason = LOCAL_NETWORK_DENIED_DETAIL
    }
  }
  return routes.sort((a, b) => ROUTE_COST[a.cls] - ROUTE_COST[b.cls])
}

/** Each kind's cost in the route selector's ranked list (mousse-net `route_select`), in tenths. */
export const ROUTE_COST: Readonly<Record<DeviceRoute['cls'], number>> = Object.freeze({
  lan: 10,
  tailnet: 15,
  public: 20,
  quic: 20,
  tunnel: 25,
  ssh: 25,
  relay: 30
})

/** One way a device may be let reach this computer over, as its Routes list it with a switch. */
export interface InboundWayRow {
  way: GrantWay
  on: boolean
  /** Its live connection to this computer came over this way. */
  inUse: boolean
  /** The ways its grant keeps when the switch is flipped. */
  next: GrantWay[]
  /** Why the switch can't be flipped now. */
  blocked?: 'needs-relay' | 'last-way'
}

/**
 * The ways a device that uses this computer may reach it over, each with its switch: on when its grant allows it.
 * Direct QUIC is punched through a relay connection, so it turns on only with Relay on, and goes off with Relay.
 * The last way never turns off (the helper keeps at least one; removing the device ends its use). A phone has no
 * SSH, unless its grant allows it. None before the helper has listed the grant's ways.
 */
export function inboundWayRows(device: NetEngineDevice): InboundWayRow[] {
  const ways = device.inbound?.ways
  if (!ways?.length) return []
  return GRANT_WAYS.filter((way) => device.deviceKind !== 'phone' || way !== 'ssh' || ways.includes(way)).map((way) => {
    const on = ways.includes(way)
    const next = on
      ? ways.filter((kept) => kept !== way && !(way === 'relay' && kept === 'quic'))
      : GRANT_WAYS.filter((kept) => kept === way || ways.includes(kept))
    const blocked = !on && way === 'quic' && !ways.includes('relay') ? 'needs-relay' : on && !next.length ? 'last-way' : undefined
    return { way, on, inUse: device.inbound?.route === way, next, ...(blocked ? { blocked } : {}) }
  })
}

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
