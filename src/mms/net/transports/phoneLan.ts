import { isIP } from 'node:net'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'

/** The RPC a phone calls, over a session that came through the LAN listener, to learn the direct paths. */
export const PHONE_ENDPOINTS_METHOD = 'net.direct.endpoints'

// ---------------------------------------------------------------- addresses

/**
 * Where an address may sit for the direct path. Everything else (loopback, link-local,
 * multicast, unspecified, broadcast, IPv4-mapped, documentation and benchmark ranges) has
 * no class and is never used.
 */
export type AddressClass = 'private4' | 'tailscale4' | 'ula' | 'tailscale6' | 'global6' | 'public4'

const HOST_CLASSES: ReadonlySet<AddressClass> = new Set([
  'private4',
  'tailscale4',
  'ula',
  'tailscale6',
  'global6'
])

function ipv4Bytes(address: string): number[] {
  return address.split('.').map(Number)
}

/** The 16 bytes of an IPv6 literal (without a zone), or undefined. */
export function ipv6Bytes(address: string): number[] | undefined {
  if (isIP(address) !== 6 || address.includes('%')) return undefined
  let text = address.toLowerCase()
  const tail: number[] = []
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/)
  if (dotted) {
    tail.push(...ipv4Bytes(dotted[2]))
    text = dotted[1].endsWith('::') ? dotted[1] : dotted[1].slice(0, -1)
  }
  const [head, rest] = text.includes('::') ? text.split('::') : [text, undefined]
  const words = (part: string) => (part ? part.split(':').map((word) => parseInt(word, 16)) : [])
  const left = words(head),
    right = rest === undefined ? [] : words(rest)
  const missing = 8 - tail.length / 2 - left.length - right.length
  if (missing < 0 || (rest === undefined && missing !== 0)) return undefined
  const all = [...left, ...Array<number>(missing).fill(0), ...right]
  return [...all.flatMap((word) => [word >> 8, word & 0xff]), ...tail]
}

function classify4(address: string): AddressClass | undefined {
  const [a, b, c] = ipv4Bytes(address)
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private4'
  // Tailscale (and carrier-grade NAT) addresses.
  if (a === 100 && b >= 64 && b <= 127) return 'tailscale4'
  if (
    a === 0 ||
    a === 127 ||
    a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  )
    return undefined
  return 'public4'
}

function classify6(address: string): AddressClass | undefined {
  const bytes = ipv6Bytes(address)
  if (!bytes) return undefined
  const [a, b, c, d, e, f] = bytes
  if ((a & 0xfe) === 0xfc)
    return a === 0xfd && b === 0x7a && c === 0x11 && d === 0x5c && e === 0xa1 && f === 0xe0
      ? 'tailscale6'
      : 'ula'
  if ((a & 0xe0) !== 0x20) return undefined
  // Documentation (2001:db8::/32, 3fff::/20) and benchmarking (2001:2::/48).
  if (a === 0x20 && b === 0x01 && c === 0x0d && d === 0xb8) return undefined
  if (a === 0x3f && b === 0xff && (c & 0xf0) === 0) return undefined
  if (a === 0x20 && b === 0x01 && c === 0x00 && d === 0x02 && e === 0 && f === 0) return undefined
  return 'global6'
}

/** The class of an IP literal; undefined for host names and every address the path never uses. */
export function classifyAddress(address: string): AddressClass | undefined {
  const family = isIP(address)
  if (family === 4) return classify4(address)
  if (family === 6) return classify6(address)
  return undefined
}

/** Containers' and VMs' virtual bridges: a phone can never reach them. */
const VIRTUAL_INTERFACE = /^(docker|br-|veth|virbr|vboxnet|vmnet|lxc|lxd|cni|flannel|podman)/i

/**
 * This computer's addresses a phone may reach directly: private LAN, Tailscale, unique local
 * and global IPv6 addresses, never loopback, link-local or virtual-bridge addresses.
 */
export function directHostAddresses(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()
): Set<string> {
  const found = new Set<string>()
  for (const [name, rows] of Object.entries(interfaces)) {
    if (!rows || VIRTUAL_INTERFACE.test(name)) continue
    for (const row of rows) {
      if (row.internal) continue
      const kind = classifyAddress(row.address)
      if (kind && HOST_CLASSES.has(kind)) found.add(normalizeAddress(row.address))
    }
  }
  return found
}

/** Every address of this computer, of any kind; a phone candidate may never point at one. */
export function ownAddresses(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()
): Set<string> {
  const found = new Set<string>()
  for (const rows of Object.values(interfaces))
    for (const row of rows ?? []) found.add(normalizeAddress(row.address.split('%')[0]))
  return found
}

/** A canonical spelling, so IPv6 literals compare equal however they are written. */
export function normalizeAddress(address: string): string {
  const bytes = ipv6Bytes(address)
  if (!bytes) return address
  const words: string[] = []
  for (let index = 0; index < 16; index += 2)
    words.push(((bytes[index] << 8) | bytes[index + 1]).toString(16))
  return words.join(':')
}

/** The RPC carrier name of a session that arrived on the automatic LAN listener. */
export const PHONE_LAN_CARRIER = 'lan'
/** At most this many LAN addresses go to a phone. */
export const PHONE_LAN_MAX_ADDRESSES = 8

/**
 * The LAN listener's URLs a phone of this account may dial with no relay: one per private IPv4
 * address of this computer. The listener binds IPv4 only, so unique local IPv6 addresses are not
 * offered; Tailscale, global, loopback and link-local addresses never are.
 */
export function phoneLanAddresses(port: number, hosts: Iterable<string>): string[] {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return []
  return [...hosts]
    .filter((host) => classifyAddress(host) === 'private4')
    .sort()
    .slice(0, PHONE_LAN_MAX_ADDRESSES)
    .map((host) => `ws://${host}:${port}/mousse-net`)
}

// ---------------------------------------------------------------- configuration

