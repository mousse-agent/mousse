import makeMulticastDns from 'multicast-dns'
import { isIP } from 'node:net'
import { readFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { engineLimits } from '../limits'
import { advertisedAddresses, FOUND_MAX, type FrontMdns } from './front'

/**
 * The LAN front's mDNS (the record the helper's own mDNS used to advertise, mousse-net `discovery.rs`): service
 * `_mousse._tcp.local`, a random instance and host name the helper rotates, TXT `v=1` only, and this computer's
 * addresses. Nothing in it names the device or its identity; TLS with the stored pin tells hosts apart.
 */
export const SERVICE = '_mousse._tcp.local'
const TTL = 120
const HOST_TTL = 120
const CACHE_MAX = FOUND_MAX * 2

type CachedSrv = { port: number; target: string; expiresAt: number }
type MdnsCache = { srv: Map<string, CachedSrv>; hosts: Map<string, Map<string, number>> }

function recordTtlMs(record: Record<string, any>): number {
  const ttl = typeof record.ttl === 'number' && Number.isFinite(record.ttl) ? record.ttl : TTL
  return Math.max(0, Math.min(ttl, TTL)) * 1_000
}

function pruneCache(cache: MdnsCache, now: number): void {
  for (const [name, entry] of cache.srv) if (entry.expiresAt <= now) cache.srv.delete(name)
  for (const [host, ips] of cache.hosts) {
    for (const [ip, expiresAt] of ips) if (expiresAt <= now) ips.delete(ip)
    if (ips.size === 0) cache.hosts.delete(host)
  }
}

function capMap<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function cachePacket(packet: Packet, cache: MdnsCache, now: number): void {
  const service = SERVICE.toLowerCase()
  const list = [...(packet.answers ?? []), ...(packet.additionals ?? [])]
  if (list.length === 0) return
  pruneCache(cache, now)
  for (const record of list) {
    const name = typeof record.name === 'string' ? record.name.toLowerCase().replace(/\.$/u, '') : ''
    const ttlMs = recordTtlMs(record)
    if (record.type === 'PTR' && name === service && ttlMs === 0 && typeof record.data === 'string') {
      const instance = record.data.toLowerCase().replace(/\.$/u, '')
      cache.srv.delete(instance)
    } else if (record.type === 'SRV' && name.endsWith(`.${service}`)) {
      if (ttlMs === 0) {
        cache.srv.delete(name)
        continue
      }
      const data = record.data as { port?: unknown; target?: unknown } | undefined
      if (typeof data?.port === 'number' && typeof data.target === 'string') {
        cache.srv.set(name, {
          port: data.port,
          target: data.target.toLowerCase().replace(/\.$/u, ''),
          expiresAt: now + ttlMs
        })
        capMap(cache.srv, CACHE_MAX)
      }
    } else if ((record.type === 'A' || record.type === 'AAAA') && name.endsWith('.local') && typeof record.data === 'string') {
      const ip = record.data
      if (!isIP(ip) || (record.type === 'AAAA' && /^fe80:/iu.test(ip))) continue
      if (ttlMs === 0) {
        const ips = cache.hosts.get(name)
        if (ips) {
          ips.delete(ip)
          if (ips.size === 0) cache.hosts.delete(name)
        }
        continue
      }
      const ips = cache.hosts.get(name) ?? new Map<string, number>()
      ips.set(ip, now + ttlMs)
      capMap(ips, FOUND_MAX)
      cache.hosts.set(name, ips)
      capMap(cache.hosts, CACHE_MAX)
    }
  }
}

function cacheSnapshot(cache: MdnsCache, now: number): Parameters<typeof gather>[1] {
  pruneCache(cache, now)
  const srv = new Map<string, { port: number; target: string }>()
  for (const [name, entry] of cache.srv) srv.set(name, { port: entry.port, target: entry.target })
  const hosts = new Map<string, Set<string>>()
  for (const [host, ips] of cache.hosts) hosts.set(host, new Set(ips.keys()))
  return { srv, hosts }
}

type Packet = {
  questions?: Array<{ name: string; type: string }>
  answers?: Array<Record<string, any>>
  additionals?: Array<Record<string, any>>
}

interface Mdns {
  on(event: 'query' | 'response', listener: (packet: Packet, rinfo: unknown) => void): void
  on(event: 'error' | 'warning', listener: (error: Error) => void): void
  query(query: { questions: Array<{ name: string; type: string }> }, cb?: (error?: Error) => void): void
  respond(
    response: { answers: unknown[]; additionals?: unknown[] },
    cb?: (error?: Error) => void
  ): void
  destroy(cb?: () => void): void
}

/** The records of instance `name` on `port`, with `ttl` (0: goodbye). */
export function records(
  name: string,
  port: number,
  ttl = TTL,
  addresses = advertisedAddresses()
): { answers: Array<Record<string, unknown>>; additionals: Array<Record<string, unknown>> } {
  const instance = `${name}.${SERVICE}`
  const host = `${name}.local`
  return {
    answers: [{ name: SERVICE, type: 'PTR', ttl, data: instance }],
    additionals: [
      {
        name: instance,
        type: 'SRV',
        ttl,
        flush: true,
        data: { port, target: host, priority: 0, weight: 0 }
      },
      { name: instance, type: 'TXT', ttl, flush: true, data: ['v=1'] },
      ...addresses.v4.map((ip) => ({
        name: host,
        type: 'A',
        ttl: ttl && HOST_TTL,
        flush: true,
        data: ip
      })),
      ...addresses.v6.map((ip) => ({
        name: host,
        type: 'AAAA',
        ttl: ttl && HOST_TTL,
        flush: true,
        data: ip
      }))
    ]
  }
}

/** Whether a question asks for this instance's records. */
function asks(question: { name: string; type: string }, name: string): boolean {
  const q = question.name.toLowerCase().replace(/\.$/u, '')
  const instance = `${name}.${SERVICE}`.toLowerCase()
  const host = `${name}.local`.toLowerCase()
  if (q === SERVICE.toLowerCase()) return question.type === 'PTR' || question.type === 'ANY'
  if (q === instance) return ['SRV', 'TXT', 'ANY'].includes(question.type)
  if (q === host) return ['A', 'AAAA', 'ANY'].includes(question.type)
  return false
}

/** What one response says about Mousse hosts, gathered into `seen`. */
export function gather(
  packet: Packet,
  seen: {
    srv: Map<string, { port: number; target: string }>
    hosts: Map<string, Set<string>>
  }
): void {
  for (const record of [...(packet.answers ?? []), ...(packet.additionals ?? [])]) {
    const name =
      typeof record.name === 'string' ? record.name.toLowerCase().replace(/\.$/u, '') : ''
    if (record.type === 'SRV' && name.endsWith(`.${SERVICE.toLowerCase()}`)) {
      const data = record.data as { port?: unknown; target?: unknown } | undefined
      if (typeof data?.port === 'number' && typeof data.target === 'string')
        seen.srv.set(name, {
          port: data.port,
          target: data.target.toLowerCase().replace(/\.$/u, '')
        })
    } else if ((record.type === 'A' || record.type === 'AAAA') && typeof record.data === 'string') {
      const ip = record.data
      if (!isIP(ip) || (record.type === 'AAAA' && /^fe80:/iu.test(ip))) continue
      const list = seen.hosts.get(name) ?? new Set<string>()
      list.add(ip)
      seen.hosts.set(name, list)
    }
  }
}

/** The addresses `seen` resolves to: `ip:port` (`[ip]:port` for IPv6), at most `FOUND_MAX`, sorted. */
export function resolved(seen: Parameters<typeof gather>[1]): string[] {
  const out = new Set<string>()
  for (const srv of seen.srv.values()) {
    if (!(srv.port > 0 && srv.port <= 65_535)) continue
    for (const ip of seen.hosts.get(srv.target) ?? [])
      out.add(isIP(ip) === 6 ? `[${ip}]:${srv.port}` : `${ip}:${srv.port}`)
  }
  return [...out].sort().slice(0, FOUND_MAX)
}

/** One network this computer is on, as mDNS sees it: its first IPv4 address and what a record there lists. */
export interface Link {
  /** The interface's name (`Ethernet`, `en0`). */
  name: string
  /** The IPv4 address its multicast goes out of. */
  v4: string
  netmask: string
  /** The addresses a record sent on this link lists: this interface's own. */
  addresses: { v4: string[]; v6: string[] }
}

const TUNNEL_INTERFACE = /^(?:utun|ppp|tun|tap|wg|ipsec|gif|stf|awdl|llw)/iu
export const IFF_POINTOPOINT = 0x10
export const IFF_NOARP = 0x80

/** Reads Linux interface flags from `/sys/class/net/<name>/flags`, or undefined off Linux / when unreadable. */
function defaultInterfaceFlags(name: string): number | undefined {
  if (process.platform !== 'linux') return undefined
  if (!/^[A-Za-z0-9_.:-]+$/u.test(name)) return undefined
  try {
    const raw = readFileSync(`/sys/class/net/${name}/flags`, 'utf8').trim()
    const parsed = Number.parseInt(raw, 16)
    return Number.isFinite(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** True for a real LAN IPv4 interface: not a tunnel/VPN/point-to-point link and not CGNAT/Tailnet `100.64.0.0/10`. */
function isLanMdnsLink(name: string, v4: string, netmask: string, flags?: number): boolean {
  if (TUNNEL_INTERFACE.test(name)) return false
  if (netmask === '255.255.255.255') return false
  if (flags !== undefined && (flags & (IFF_POINTOPOINT | IFF_NOARP)) !== 0) return false
  const num = v4Number(v4)
  if (num === undefined) return false
  return ((num & 0xffc00000) >>> 0) !== 0x64400000
}

/** The networks mDNS runs on: real LAN interfaces off loopback with a non-Tailnet, non-point-to-point IPv4 address. */
export function eligibleLinks(
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
  flagsFor: (name: string) => number | undefined = defaultInterfaceFlags
): Link[] {
  const links: Link[] = []
  for (const [name, list] of Object.entries(interfaces)) {
    const flags = flagsFor(name)
    const v4 = (list ?? []).filter(
      (one) => !one.internal && one.family === 'IPv4' && isLanMdnsLink(name, one.address, one.netmask, flags)
    )
    if (v4.length === 0) continue
    const v6 = (list ?? [])
      .filter((one) => !one.internal && one.family === 'IPv6' && !/^fe80:/iu.test(one.address))
      .map((one) => one.address)
    links.push({
      name,
      v4: v4[0]!.address,
      netmask: v4[0]!.netmask,
      addresses: { v4: v4.map((one) => one.address), v6 }
    })
  }
  return links
}

function v4Number(ip: string): number | undefined {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
    return undefined
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0
}

/** Whether `from` (where a query came from) is on `link`'s IPv4 network. */
export function onLink(from: string | undefined, link: Pick<Link, 'v4' | 'netmask'>): boolean {
  const ip = from ? v4Number(from.replace(/^::ffff:/iu, '')) : undefined
  const own = v4Number(link.v4)
  const mask = v4Number(link.netmask)
  if (ip === undefined || own === undefined || mask === undefined) return false
  return ((ip & mask) >>> 0) === ((own & mask) >>> 0)
}

export interface MdnsSendStatus {
  link: string
  ok: boolean
  code?: string
}

/**
 * mDNS over `multicast-dns`, one socket per network (`eligibleLinks`): each sends its queries and answers out of its
 * own interface, answers only queries from its own network, and lists that interface's addresses, as the helper's own
 * mDNS did. The networks are read again every `frontMdnsRefreshMs`; one that appears is announced on at once. Opened
 * when made, closed by `close`.
 */
export function makeFrontMdns(
  log: (line: string) => void,
  make: (link: Link) => Mdns = defaultMdns,
  links: () => Link[] = eligibleLinks,
  onSendStatus?: (status: MdnsSendStatus) => void
): FrontMdns {
  let record: { name: string; port: number } | undefined
  let closed = false
  const cache: MdnsCache = { srv: new Map(), hosts: new Map() }
  /** One open socket per network, with the send error codes it already logged: once each while it stays open. */
  type Held = { link: Link; mdns: Mdns; failed: Set<string> }
  const open = new Map<string, Held>()
  const key = (link: Link) => `${link.name} ${link.v4}`
  /**
   * The callback of one send on `link`. A refused send (for example `EHOSTUNREACH` where macOS has not given this app
   * local network access) would otherwise leave no trace: other devices then never find this computer, and its log
   * says nothing. Reports structured status on every send outcome, and logs each code once per socket with the
   * network's name and code only, no address. A late callback of a closed socket is dropped.
   */
  const sent =
    (held: Held) =>
    (error?: Error): void => {
      if (closed || open.get(key(held.link)) !== held) return
      if (!error) {
        if (held.failed.size > 0) {
          held.failed.clear()
          onSendStatus?.({ link: held.link.name, ok: true })
        }
        return
      }
      const code = (error as NodeJS.ErrnoException).code ?? 'error'
      onSendStatus?.({ link: held.link.name, ok: false, code })
      if (held.failed.has(code)) return
      held.failed.add(code)
      log(`LAN front: mDNS on ${held.link.name} could not send (${code}); other devices may not find this computer there`)
    }

  const openLink = (link: Link) => {
    let mdns: Mdns
    try {
      mdns = make(link)
    } catch (error) {
      log(`LAN front: mDNS on ${link.name}: ${(error as Error).message}`)
      return
    }
    const held: Held = { link, mdns, failed: new Set() }
    open.set(key(link), held)
    mdns.on('error', (error) => log(`LAN front: mDNS on ${link.name}: ${error.message}`))
    mdns.on('warning', () => undefined)
    mdns.on('query', (packet, rinfo) => {
      if (closed || !record) return
      const current = record
      if (!onLink((rinfo as { address?: string } | undefined)?.address, held.link)) return
      if (!(packet.questions ?? []).some((question) => asks(question, current.name))) return
      mdns.respond(records(current.name, current.port, TTL, held.link.addresses), sent(held))
    })
    mdns.on('response', (packet) => {
      if (closed) return
      cachePacket(packet, cache, Date.now())
    })
    if (record) mdns.respond(records(record.name, record.port, TTL, link.addresses), sent(held))
  }

  const closeLink = (held: Held) => {
    open.delete(key(held.link))
    if (held.failed.size > 0) onSendStatus?.({ link: held.link.name, ok: true })
    // The goodbye goes out before the socket closes.
    if (record) held.mdns.respond(records(record.name, record.port, 0, held.link.addresses), () => undefined)
    setTimeout(() => held.mdns.destroy(), 50).unref?.()
  }

  /** Opens mDNS on each network that appeared and closes it on each that went. */
  const refresh = () => {
    if (closed) return
    let now: Link[]
    try {
      now = links()
    } catch {
      return
    }
    const keep = new Set(now.map(key))
    for (const held of [...open.values()]) if (!keep.has(key(held.link))) closeLink(held)
    for (const link of now) {
      const held = open.get(key(link))
      if (held) held.link = link
      else openLink(link)
    }
  }

  refresh()
  const timer = setInterval(refresh, engineLimits().frontMdnsRefreshMs)
  timer.unref?.()

  const announce = (next: { name: string; port: number } | undefined) => {
    for (const held of open.values()) {
      const { link, mdns } = held
      if (record && (!next || next.name !== record.name || next.port !== record.port))
        mdns.respond(records(record.name, record.port, 0, link.addresses), sent(held))
      if (next) mdns.respond(records(next.name, next.port, TTL, link.addresses), sent(held))
    }
    record = next
  }
  return {
    advertise: (next) => {
      if (!closed) announce(next)
    },
    browse: (waitMs) =>
      new Promise<string[]>((resolve) => {
        if (closed) return resolve([])
        for (const held of open.values())
          held.mdns.query({ questions: [{ name: SERVICE, type: 'PTR' }] }, sent(held))
        const wait = setTimeout(() => {
          resolve(closed ? [] : resolved(cacheSnapshot(cache, Date.now())))
        }, waitMs)
        wait.unref?.()
      }),
    close: () => {
      if (closed) return
      clearInterval(timer)
      for (const held of [...open.values()]) closeLink(held)
      record = undefined
      closed = true
      cache.srv.clear()
      cache.hosts.clear()
    }
  }
}

/** One network's socket: any address on port 5353, its multicast group joined and sent to on that interface only. */
function defaultMdns(link: Link): Mdns {
  return makeMulticastDns({
    reuseAddr: true,
    loopback: true,
    interface: link.v4,
    bind: '0.0.0.0'
  }) as unknown as Mdns
}
