import makeMulticastDns from 'multicast-dns'
import { isIP } from 'node:net'
import { advertisedAddresses, FOUND_MAX, type FrontMdns } from './front'

/**
 * The LAN front's mDNS (the record the helper's own mDNS used to advertise, mousse-net `discovery.rs`): service
 * `_mousse._tcp.local`, a random instance and host name the helper rotates, TXT `v=1` only, and this computer's
 * addresses. Nothing in it names the device or its identity; TLS with the stored pin tells hosts apart.
 */
export const SERVICE = '_mousse._tcp.local'
const TTL = 120
const HOST_TTL = 120

type Packet = {
  questions?: Array<{ name: string; type: string }>
  answers?: Array<Record<string, any>>
  additionals?: Array<Record<string, any>>
}

interface Mdns {
  on(event: 'query' | 'response', listener: (packet: Packet, rinfo: unknown) => void): void
  on(event: 'error' | 'warning', listener: (error: Error) => void): void
  query(query: { questions: Array<{ name: string; type: string }> }): void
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

/** mDNS over `multicast-dns`: one socket, opened when made, closed by `close`. */
export function makeFrontMdns(
  log: (line: string) => void,
  make: () => Mdns = defaultMdns
): FrontMdns {
  const mdns = make()
  let record: { name: string; port: number } | undefined
  let closed = false
  const browses = new Set<(packet: Packet) => void>()
  mdns.on('error', (error) => log(`LAN front: mDNS: ${error.message}`))
  mdns.on('warning', () => undefined)
  mdns.on('query', (packet) => {
    if (closed || !record) return
    const current = record
    if (!(packet.questions ?? []).some((question) => asks(question, current.name))) return
    mdns.respond(records(current.name, current.port), () => undefined)
  })
  mdns.on('response', (packet) => {
    for (const listener of browses) listener(packet)
  })
  const announce = (next: { name: string; port: number } | undefined) => {
    if (record && (!next || next.name !== record.name || next.port !== record.port))
      mdns.respond(records(record.name, record.port, 0), () => undefined)
    record = next
    if (record) mdns.respond(records(record.name, record.port), () => undefined)
  }
  return {
    advertise: (next) => {
      if (!closed) announce(next)
    },
    browse: (waitMs) =>
      new Promise<string[]>((resolve) => {
        if (closed) return resolve([])
        const seen = {
          srv: new Map<string, { port: number; target: string }>(),
          hosts: new Map<string, Set<string>>()
        }
        const listener = (packet: Packet) => gather(packet, seen)
        browses.add(listener)
        mdns.query({ questions: [{ name: SERVICE, type: 'PTR' }] })
        const timer = setTimeout(() => {
          browses.delete(listener)
          resolve(resolved(seen))
        }, waitMs)
        timer.unref?.()
      }),
    close: () => {
      if (closed) return
      if (record) mdns.respond(records(record.name, record.port, 0), () => undefined)
      record = undefined
      closed = true
      browses.clear()
      // The goodbye goes out before the socket closes.
      setTimeout(() => mdns.destroy(), 50).unref?.()
    }
  }
}

function defaultMdns(): Mdns {
  return makeMulticastDns({ reuseAddr: true, loopback: true }) as unknown as Mdns
}
