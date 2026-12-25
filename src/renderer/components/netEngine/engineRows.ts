import type { NetEngineDevice } from '../../../shared/netEngine/local'
import type { RouteClass } from '../../../shared/netEngine/routes'
import { parseRoute, relayName, routeClass } from '../../../shared/netEngine/routes'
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
