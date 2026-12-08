import { lookup as dnsLookup } from 'node:dns/promises'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect, createServer as createNetServer, isIP, type Server as NetServer, type Socket } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'

/**
 * Mousse's own small HTTP proxy for a bot's sandboxed commands with the public web: on Claude Code, and on Mousse's
 * runner on Linux, whose commands reach it through Mousse's relay and its Unix socket (`BotConnectProxy.socket`)
 * (docs/plans/bot-sandbox-setting.md). Claude Code's sandbox sends every command's traffic through a proxy; its own
 * proxy takes only listed hosts, and the pinned CLI refuses a bare `*`, so Mousse runs this one and names its port in
 * the sandbox settings (`network.httpProxyPort`). It listens on the loopback address only, tunnels `CONNECT` without
 * reading what goes through (TLS stays end to end, so Go tools such as `gh` verify certificates as usual), and forwards
 * plain `http://` requests. `allows` decides each host: every host for now, a list of sites later.
 *
 * It reaches ordinary public unicast addresses only (`refusedAddress`), whatever name leads there. It refuses every
 * block of IANA's IPv4 and IPv6 special-purpose address registries (`REFUSED`: loopback, the owner's private network,
 * carrier-grade NAT, link-local addresses such as cloud metadata, documentation, benchmarking, reserved and anycast
 * service ranges), multicast, IPv6 outside global unicast, and any address of this computer's own interfaces (read at
 * each check). A sandboxed command can't use it to reach Mousse, another program on this computer, or another device on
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
  /**
   * The Unix socket it also listens on (Linux and macOS), in a folder only this user can open: Mousse's runner binds it
   * into a sandbox whose network namespace can't reach this computer's loopback, where Mousse's relay
   * (`native/sandbox-helpers`) takes the commands' connections to it. The same proxy answers there, with the same rules.
   */
  socket?: string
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

/** An IP address as a number: 32 bits for IPv4, 128 for IPv6. */
interface Ip {
  v6: boolean
  value: bigint
}

/** An IPv4 address as a number, or undefined. */
function ipv4(address: string): bigint | undefined {
  const parts = address.split('.')
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return undefined
  return parts.reduce((value, part) => value * 256n + BigInt(part), 0n)
}

/** The eight groups of a valid IPv6 address, an IPv4 part at its end read as two groups. */
function ipv6Groups(address: string): number[] {
  let text = address
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (dotted) {
    const value = Number(ipv4(dotted[1]!) ?? 0n)
    text = `${text.slice(0, dotted.index)}${Math.floor(value / 65_536).toString(16)}:${(value % 65_536).toString(16)}`
  }
  const [head, tail] = text.includes('::') ? (text.split('::') as [string, string]) : [text, undefined]
  const part = (piece: string | undefined) => (piece ? piece.split(':').filter(Boolean).map((group) => parseInt(group, 16)) : [])
  const first = part(head)
  const last = part(tail)
  return tail === undefined ? first : [...first, ...new Array<number>(Math.max(0, 8 - first.length - last.length)).fill(0), ...last]
}

/** An IP address (IPv6 may come in brackets or with a zone, `%eth0`) as a number, or undefined. */
function parseIp(address: string): Ip | undefined {
  const text = address.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '')
  const family = isIP(text)
  if (family === 4) return { v6: false, value: ipv4(text)! }
  if (family !== 6) return undefined
  const groups = ipv6Groups(text)
  if (groups.length !== 8) return undefined
  return { v6: true, value: groups.reduce((value, group) => (value << 16n) | BigInt(group), 0n) }
}

/** A range of addresses: its first address and prefix length. */
interface Cidr extends Ip {
  bits: number
}

function cidr(text: string): Cidr {
  const [address, bits] = text.split('/') as [string, string]
  return { ...parseIp(address)!, bits: Number(bits) }
}

/** Whether `ip` lies in `range`. */
function within(ip: Ip, range: Cidr): boolean {
  if (ip.v6 !== range.v6) return false
  const shift = BigInt((ip.v6 ? 128 : 32) - range.bits)
  return ip.value >> shift === range.value >> shift
}

/**
 * Every block of IANA's special-purpose address registries (RFC 6890), IPv4 and IPv6, both as updated 2025-10-09,
 * row by row: the proxy refuses them all. The rows the registry marks not globally reachable (False or N/A) are refused
 * as it says. The few it marks globally reachable are refused too: anycast addresses answered by the nearest server,
 * which can be the owner's own router or network (PCP, TURN, DNS-SD registration), DNS and multicast infrastructure
 * (AS112, AMT), and identifiers that are not routed as addresses (ORCHIDv2, drone DETs). A command has nothing to
 * reach there through this proxy. Three rows carry an IPv4 address and are judged by it instead (`readAddress`):
 * IPv4-mapped `::ffff:0:0/96`, NAT64 `64:ff9b::/96` and 6to4 `2002::/16`. Outside the registries the proxy also
 * refuses IPv4 multicast and, for IPv6, everything outside global unicast `2000::/3` (multicast `ff00::/8` included).
 */
const REFUSED: readonly Cidr[] = [
  // IPv4 special-purpose registry.
  '0.0.0.0/8', // "This network", RFC 791
  '0.0.0.0/32', // "This host on this network", RFC 1122
  '10.0.0.0/8', // Private-Use, RFC 1918
  '100.64.0.0/10', // Shared Address Space (carrier-grade NAT), RFC 6598
  '127.0.0.0/8', // Loopback, RFC 1122
  '169.254.0.0/16', // Link Local (cloud metadata), RFC 3927
  '172.16.0.0/12', // Private-Use, RFC 1918
  '192.0.0.0/24', // IETF Protocol Assignments, RFC 6890
  '192.0.0.0/29', // IPv4 Service Continuity Prefix, RFC 7335
  '192.0.0.8/32', // IPv4 dummy address, RFC 7600
  '192.0.0.9/32', // Port Control Protocol Anycast, RFC 7723 (globally reachable)
  '192.0.0.10/32', // Traversal Using Relays around NAT Anycast, RFC 8155 (globally reachable)
  '192.0.0.170/32', // NAT64/DNS64 Discovery, RFC 8880, RFC 7050
  '192.0.0.171/32', // NAT64/DNS64 Discovery, RFC 8880, RFC 7050
  '192.0.2.0/24', // Documentation (TEST-NET-1), RFC 5737
  '192.31.196.0/24', // AS112-v4, RFC 7535 (globally reachable)
  '192.52.193.0/24', // AMT, RFC 7450 (globally reachable)
  '192.88.99.0/24', // Deprecated (6to4 Relay Anycast), RFC 7526
  '192.88.99.2/32', // 6a44-relay anycast address, RFC 6751
  '192.168.0.0/16', // Private-Use, RFC 1918
  '192.175.48.0/24', // Direct Delegation AS112 Service, RFC 7534 (globally reachable)
  '198.18.0.0/15', // Benchmarking, RFC 2544
  '198.51.100.0/24', // Documentation (TEST-NET-2), RFC 5737
  '203.0.113.0/24', // Documentation (TEST-NET-3), RFC 5737
  '240.0.0.0/4', // Reserved, RFC 1112
  '255.255.255.255/32', // Limited Broadcast, RFC 8190, RFC 919
  // IPv4 multicast, outside the special-purpose registry.
  '224.0.0.0/4', // Multicast, RFC 5771
  // IPv6 special-purpose registry.
  '::1/128', // Loopback Address, RFC 4291
  '::/128', // Unspecified Address, RFC 4291
  '::ffff:0:0/96', // IPv4-mapped Address, RFC 4291 (judged by its IPv4 address)
  '64:ff9b::/96', // IPv4-IPv6 Translation, RFC 6052 (globally reachable; judged by its IPv4 address)
  '64:ff9b:1::/48', // IPv4-IPv6 Translation (local use), RFC 8215
  '100::/64', // Discard-Only Address Block, RFC 6666
  '100:0:0:1::/64', // Dummy IPv6 Prefix, RFC 9780
  '2001::/23', // IETF Protocol Assignments, RFC 2928
  '2001::/32', // TEREDO, RFC 4380, RFC 8190
  '2001:1::1/128', // Port Control Protocol Anycast, RFC 7723 (globally reachable)
  '2001:1::2/128', // Traversal Using Relays around NAT Anycast, RFC 8155 (globally reachable)
  '2001:1::3/128', // DNS-SD Service Registration Protocol Anycast, RFC 9665 (globally reachable)
  '2001:2::/48', // Benchmarking, RFC 5180
  '2001:3::/32', // AMT, RFC 7450 (globally reachable)
  '2001:4:112::/48', // AS112-v6, RFC 7535 (globally reachable)
  '2001:10::/28', // Deprecated (previously ORCHID), RFC 4843
  '2001:20::/28', // ORCHIDv2, RFC 7343 (globally reachable)
  '2001:30::/28', // Drone Remote ID Protocol Entity Tags (DETs), RFC 9374 (globally reachable)
  '2001:db8::/32', // Documentation, RFC 3849
  '2002::/16', // 6to4, RFC 3056 (judged by its IPv4 address)
  '2620:4f:8000::/48', // Direct Delegation AS112 Service, RFC 7534 (globally reachable)
  '3fff::/20', // Documentation, RFC 9637
  '5f00::/16', // Segment Routing (SRv6) SIDs, RFC 9602
  'fc00::/7', // Unique-Local, RFC 4193, RFC 8190
  'fe80::/10' // Link-Local Unicast, RFC 4291
].map(cidr)

/** The only IPv6 addresses the proxy reaches lie in global unicast. */
const GLOBAL_UNICAST_V6 = cidr('2000::/3')
const IPV4_MAPPED = cidr('::ffff:0:0/96')
const NAT64 = cidr('64:ff9b::/96')
const SIX_TO_FOUR = cidr('2002::/16')

/** An IP address read once, with the IPv4 address it carries, if any. */
interface ReadAddress {
  ip: Ip
  carries?: Ip
}

function readAddress(address: string): ReadAddress | undefined {
  const ip = parseIp(address)
  if (!ip) return undefined
  const low = (value: bigint): Ip => ({ v6: false, value: value & 0xffff_ffffn })
  // An IPv4-mapped address (::ffff:a.b.c.d) is that IPv4 address.
  if (within(ip, IPV4_MAPPED)) return { ip: low(ip.value) }
  // NAT64 (64:ff9b::a.b.c.d) and 6to4 (2002:aabb:ccdd::) lead to the IPv4 address they carry.
  if (within(ip, NAT64)) return { ip, carries: low(ip.value) }
  if (within(ip, SIX_TO_FOUR)) return { ip, carries: low(ip.value >> 80n) }
  return { ip }
}

/** Whether a read address is outside the public internet: in `REFUSED`, or IPv6 outside global unicast. An address
 * that carries an IPv4 address is judged by that address. */
function notPublic(read: ReadAddress): boolean {
  const ip = read.carries ?? read.ip
  if (ip.v6 && !within(ip, GLOBAL_UNICAST_V6)) return true
  return REFUSED.some((range) => within(ip, range))
}

/** One key per address, so the same address written two ways compares equal. */
function addressKey(ip: Ip): string {
  return `${ip.v6 ? 6 : 4}:${ip.value}`
}

/** This computer's own addresses, on every interface (`os.networkInterfaces()`). */
export type ProxyInterfaces = () => ReturnType<typeof networkInterfaces>

/**
 * Whether the proxy refuses to reach `address` (an IP address): every block of IANA's special-purpose address
 * registries and anything else outside public unicast (`notPublic`, `REFUSED`), and every address of this computer's
 * own interfaces, read at each check, so a public address of this computer is refused as well. IPv4 inside IPv6
 * (`::ffff:a.b.c.d`, NAT64, 6to4) is judged as that IPv4 address. Anything that is not an IP address is refused.
 */
export function refusedAddress(address: string, interfaces: ProxyInterfaces = networkInterfaces): boolean {
  const read = readAddress(address)
  if (!read || notPublic(read)) return true
  const keys = new Set([read.ip, ...(read.carries ? [read.carries] : [])].map(addressKey))
  let own: ReturnType<typeof networkInterfaces>
  try {
    own = interfaces()
  } catch {
    return true
  }
  for (const entries of Object.values(own))
    for (const entry of entries ?? []) {
      const mine = readAddress(entry.address)
      if (mine && keys.has(addressKey(mine.ip))) return true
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
 * (`refusedAddress`; a test of the proxy itself passes its own); `lookup`: how a name is looked up; `socket`: whether it
 * also listens on a Unix socket (`BotConnectProxy.socket`; by default everywhere but Windows).
 */
export async function startBotConnectProxy(options: { allows?: (host: string, port: number) => boolean; refuses?: (address: string) => boolean; lookup?: ProxyLookup; socket?: boolean } = {}): Promise<BotConnectProxy> {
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
  // The same proxy on a Unix socket, in a folder of this user's alone: every connection there is handed to the server.
  let folder: string | undefined
  let unix: NetServer | undefined
  if (options.socket ?? process.platform !== 'win32') {
    try {
      folder = mkdtempSync(join(tmpdir(), 'mousse-proxy-'))
      chmodSync(folder, 0o700)
      const path = join(folder, 'proxy.sock')
      unix = createNetServer((socket) => server.emit('connection', socket))
      await new Promise<void>((resolve, reject) => {
        unix!.once('error', reject)
        unix!.listen(path, () => {
          unix!.off('error', reject)
          resolve()
        })
      })
      unix.unref()
    } catch (error) {
      unix?.close()
      if (folder) rmSync(folder, { recursive: true, force: true })
      server.close()
      throw error
    }
  }
  return {
    port: address.port,
    ...(folder ? { socket: join(folder, 'proxy.sock') } : {}),
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy()
      let open = unix ? 2 : 1
      const closed = () => {
        if (--open > 0) return
        if (folder) rmSync(folder, { recursive: true, force: true })
        resolve()
      }
      unix?.close(closed)
      server.close(closed)
    })
  }
}

let shared: Promise<BotConnectProxy> | undefined
/** The shared proxy once it has started, for a launch that can't wait for it. */
let sharedNow: BotConnectProxy | undefined

/**
 * The profile's one proxy, started on first use. A start that fails is not kept, so the next launch tries again; the
 * launch that asked reports the sandbox as unable to start.
 */
export function sharedBotConnectProxy(): Promise<BotConnectProxy> {
  if (!shared) {
    const starting: Promise<BotConnectProxy> = startBotConnectProxy().then((proxy) => {
      if (shared === starting) sharedNow = proxy
      return proxy
    }, (error: unknown) => {
      if (shared === starting) shared = undefined
      throw error
    })
    shared = starting
  }
  return shared
}

/**
 * The shared proxy if it is running now, without starting it: a sandboxed command's start reads its socket here, after
 * the sandbox's probe started it (`BotSandboxResolver.resolve`).
 */
export function runningBotConnectProxy(): BotConnectProxy | undefined {
  return sharedNow
}

/** Stops the shared proxy (the service's stop, a test's end). */
export async function stopSharedBotConnectProxy(): Promise<void> {
  const proxy = shared
  shared = undefined
  sharedNow = undefined
  if (proxy) await proxy.then((started) => started.close(), () => undefined)
}
