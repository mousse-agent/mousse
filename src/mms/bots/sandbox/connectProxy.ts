import { lookup as dnsLookup } from 'node:dns/promises'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect, isIP, type Socket } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { Duplex } from 'node:stream'

/**
 * Mousse's own small HTTP proxy for a bot's sandboxed commands on Claude Code with the network allowed
 * (docs/plans/bot-sandbox-setting.md). Claude Code's sandbox sends every command's traffic through a proxy; its own
 * proxy takes only listed hosts, and the pinned CLI refuses a bare `*`, so Mousse runs this one and names its port in
 * the sandbox settings (`network.httpProxyPort`). It listens on the loopback address only, tunnels `CONNECT` without
 * reading what goes through (TLS stays end to end, so Go tools such as `gh` verify certificates as usual), and forwards
 * plain `http://` requests. `allows` decides each host: every host for now, a list of sites later.
 *
 * It reaches public internet addresses only (`refusedAddress`), whatever name leads there: never this computer's
 * loopback, any address of its own interfaces (read at each check), the owner's private network (`10/8`, `172.16/12`,
 * `192.168/16`, `fc00::/7`), carrier-grade NAT, link-local addresses such as cloud metadata, multicast or reserved
 * ranges. A sandboxed command can't use it to reach Mousse, another program on this computer, or another device on
 * the owner's network. Each name is looked up once, every address it leads to is checked, and the connection goes to
 * the address checked, so a name that changes its answer between the check and the connection gains nothing.
 *
 * Who may use it: any program on this computer that can connect to its loopback port, not only the bot's sandbox.
 * Claude Code (2.1.291) takes an external proxy as a port number alone (`network.httpProxyPort`): it then makes no
 * proxy password of its own, and its sandbox's commands reach the port through its own local bridge, so the proxy
 * can't tell them from any other local program and nothing in the sandbox's settings could carry a secret to it. It
 * doesn't need one: it only ever reaches public addresses, which any local program can reach directly, so using it
 * gives that program nothing it doesn't already have. One proxy serves every bot of the profile; it starts on first
 * use and stops with the service.
 */
export interface BotConnectProxy {
  /** The port it listens on, on 127.0.0.1. */
  port: number
  close(): Promise<void>
}

/** How long a tunnel may stay silent before it is closed. */
const IDLE_MS = 10 * 60_000

/** `host:port` of a CONNECT request's target, or undefined when it is not one. */
export function connectTarget(target: string | undefined): { host: string; port: number } | undefined {
  if (!target) return undefined
  const match = /^(\[[0-9a-fA-F:.]+\]|[^:\s/]+):(\d{1,5})$/.exec(target)
  if (!match) return undefined
  const port = Number(match[2])
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined
  return { host: match[1]!.replace(/^\[|\]$/g, ''), port }
}

/** An IPv4 address as a number, or undefined. */
function ipv4(address: string): number | undefined {
  const parts = address.split('.')
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return undefined
  return parts.reduce((value, part) => value * 256 + Number(part), 0)
}

/** IPv4 ranges that are not the public internet: `[first address, prefix length]`. */
const NOT_PUBLIC_IPV4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // this network, unspecified
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4] // reserved, broadcast
]

/** Whether an IPv4 address (as a number) is outside the public internet (`NOT_PUBLIC_IPV4`). */
function notPublicIpv4(value: number): boolean {
  return NOT_PUBLIC_IPV4.some(([first, bits]) => Math.floor(value / 2 ** (32 - bits)) === Math.floor(ipv4(first)! / 2 ** (32 - bits)))
}

/** The eight groups of a valid IPv6 address, an IPv4 part at its end read as two groups. */
function ipv6Groups(address: string): number[] {
  let text = address
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (dotted) {
    const value = ipv4(dotted[1]!) ?? 0
    text = `${text.slice(0, dotted.index)}${Math.floor(value / 65_536).toString(16)}:${(value % 65_536).toString(16)}`
  }
  const [head, tail] = text.includes('::') ? (text.split('::') as [string, string]) : [text, undefined]
  const part = (piece: string | undefined) => (piece ? piece.split(':').filter(Boolean).map((group) => parseInt(group, 16)) : [])
  const first = part(head)
  const last = part(tail)
  return tail === undefined ? first : [...first, ...new Array<number>(Math.max(0, 8 - first.length - last.length)).fill(0), ...last]
}

/** An IP address read once: IPv4 as a number; IPv6 as its groups, with the IPv4 address it carries, if any. */
type ReadAddress = { v4: number } | { v6: number[]; carries?: number }

function readAddress(address: string): ReadAddress | undefined {
  const text = address.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '')
  const family = isIP(text)
  if (family === 4) return { v4: ipv4(text)! }
  if (family !== 6) return undefined
  const groups = ipv6Groups(text)
  if (groups.length !== 8) return undefined
  const tail = groups[6]! * 65_536 + groups[7]!
  const zeros = (from: number, to: number) => groups.slice(from, to).every((group) => group === 0)
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) addresses are IPv4 (:: and ::1 stay IPv6).
  if (zeros(0, 5) && groups[5] === 0xffff) return { v4: tail }
  if (zeros(0, 6) && tail > 1) return { v4: tail }
  // NAT64 (64:ff9b::a.b.c.d) and 6to4 (2002:aabb:ccdd::) lead to the IPv4 address they carry.
  if (groups[0] === 0x64 && groups[1] === 0xff9b && zeros(2, 6)) return { v6: groups, carries: tail }
  if (groups[0] === 0x2002) return { v6: groups, carries: groups[1]! * 65_536 + groups[2]! }
  return { v6: groups }
}

/** Whether a read IPv6 address is outside the public internet: anything but global unicast (`2000::/3`), less its
 * documentation, benchmarking and Teredo ranges; NAT64 and 6to4 by the IPv4 address they carry. */
function notPublic(read: ReadAddress): boolean {
  if ('v4' in read) return notPublicIpv4(read.v4)
  const [first, second, third] = read.v6 as [number, number, number]
  if (read.carries !== undefined) return notPublicIpv4(read.carries)
  if ((first & 0xe000) !== 0x2000) return true
  return first === 0x2001 && (second === 0 || second === 0x0db8 || (second === 2 && third === 0))
}

/** One key per address, so the same address written two ways compares equal. */
function addressKey(read: ReadAddress): string {
  return 'v4' in read ? `4:${read.v4}` : `6:${read.v6.join(':')}`
}

/** This computer's own addresses, on every interface (`os.networkInterfaces()`). */
export type ProxyInterfaces = () => ReturnType<typeof networkInterfaces>

/**
 * Whether the proxy refuses to reach `address` (an IP address): anything not on the public internet (`notPublic`:
 * loopback, unspecified, private `10/8`, `172.16/12` and `192.168/16`, carrier-grade NAT `100.64/10`, link-local
 * `169.254/16` where cloud metadata lives and `fe80::/10`, unique local `fc00::/7`, multicast, documentation and
 * reserved ranges), and every address of this computer's own interfaces, read at each check, so a public address of
 * this computer is refused as well. IPv4 inside IPv6 (`::ffff:a.b.c.d`, NAT64, 6to4) is read as that IPv4 address.
 * Anything that is not an IP address is refused.
 */
export function refusedAddress(address: string, interfaces: ProxyInterfaces = networkInterfaces): boolean {
  const read = readAddress(address)
  if (!read || notPublic(read)) return true
  const keys = new Set([addressKey(read), ...('carries' in read && read.carries !== undefined ? [addressKey({ v4: read.carries })] : [])])
  let own: ReturnType<typeof networkInterfaces>
  try {
    own = interfaces()
  } catch {
    return true
  }
  for (const entries of Object.values(own))
    for (const entry of entries ?? []) {
      const mine = readAddress(entry.address)
      if (mine && keys.has(addressKey(mine))) return true
    }
  return false
}

/** Every address a name leads to (the address itself for an IP address). */
export type ProxyLookup = (host: string) => Promise<string[]>

const lookupAll: ProxyLookup = async (host) => (isIP(host) ? [host] : (await dnsLookup(host, { all: true, verbatim: true })).map((entry) => entry.address))

/** The address to reach `host` at: undefined when it can't be looked up or any address it leads to is refused. */
async function reachable(host: string, lookup: ProxyLookup, refuses: (address: string) => boolean): Promise<string | undefined> {
  let addresses: string[]
  try {
    addresses = await lookup(host)
  } catch {
    return undefined
  }
  if (!addresses.length || addresses.some(refuses)) return undefined
  return addresses[0]
}

function refuse(socket: Duplex, status: string): void {
  try {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  } catch {
    socket.destroy()
  }
}

/**
 * Starts the proxy on 127.0.0.1, on a port the system picks. `refuses`: the addresses it never reaches
 * (`refusedAddress`; a test of the proxy itself passes its own); `lookup`: how a name is looked up.
 */
export async function startBotConnectProxy(options: { allows?: (host: string, port: number) => boolean; refuses?: (address: string) => boolean; lookup?: ProxyLookup } = {}): Promise<BotConnectProxy> {
  const allows = options.allows ?? (() => true)
  const refuses = options.refuses ?? ((address: string) => refusedAddress(address))
  const lookup = options.lookup ?? lookupAll
  const sockets = new Set<Duplex>()
  const track = (socket: Duplex): void => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  }
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    // A plain http:// request through the proxy names the whole address.
    let url: URL
    try {
      url = new URL(req.url ?? '')
    } catch {
      res.writeHead(400).end()
      return
    }
    const port = url.port ? Number(url.port) : 80
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (url.protocol !== 'http:' || !allows(host, port)) {
      res.writeHead(403).end()
      return
    }
    req.pause()
    void reachable(host, lookup, refuses).then((address) => {
      if (!address) {
        res.writeHead(403).end()
        req.resume()
        return
      }
      const headers = { ...req.headers }
      delete headers['proxy-connection']
      delete headers['proxy-authorization']
      // To the address checked, with the request's own Host header.
      const upstream = httpRequest({ host: address, port, method: req.method, path: `${url.pathname}${url.search}`, headers, setHost: false }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers)
        answer.pipe(res)
      })
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502)
        res.end()
      })
      req.pipe(upstream)
      req.resume()
    })
  })
  server.on('connect', (req: IncomingMessage, client: Duplex, head: Buffer) => {
    track(client)
    client.on('error', () => client.destroy())
    const target = connectTarget(req.url)
    if (!target) return refuse(client, '400 Bad Request')
    if (!allows(target.host, target.port)) return refuse(client, '403 Forbidden')
    client.pause()
    void reachable(target.host, lookup, refuses).then((address) => {
      if (!address) return refuse(client, '403 Forbidden')
      if (!client.destroyed) tunnel(client, address, target.port, head)
    })
  })
  /** Opens the tunnel of an accepted CONNECT to `address`. */
  const tunnel = (client: Duplex, address: string, port: number, head: Buffer): void => {
    const upstream: Socket = connect({ host: address, port })
    track(upstream)
    upstream.setTimeout(IDLE_MS, () => upstream.destroy())
    let open = false
    upstream.once('connect', () => {
      open = true
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      upstream.pipe(client)
      client.pipe(upstream)
      client.resume()
    })
    upstream.on('error', () => (open ? client.destroy() : refuse(client, '502 Bad Gateway')))
    client.on('error', () => upstream.destroy())
    client.once('close', () => upstream.destroy())
    upstream.once('close', () => client.destroy())
  }
  server.on('connection', (socket: Socket) => track(socket))
  server.on('clientError', (_error, socket) => refuse(socket, '400 Bad Request'))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  server.unref()
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('The bot network proxy has no port.')
  return {
    port: address.port,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy()
      server.close(() => resolve())
    })
  }
}

let shared: Promise<BotConnectProxy> | undefined

/**
 * The profile's one proxy, started on first use. A start that fails is not kept, so the next launch tries again; the
 * launch that asked reports the sandbox as unable to start.
 */
export function sharedBotConnectProxy(): Promise<BotConnectProxy> {
  shared ??= startBotConnectProxy().catch((error: unknown) => {
    shared = undefined
    throw error
  })
  return shared
}

/** Stops the shared proxy (the service's stop, a test's end). */
export async function stopSharedBotConnectProxy(): Promise<void> {
  const proxy = shared
  shared = undefined
  if (proxy) await proxy.then((started) => started.close(), () => undefined)
}
