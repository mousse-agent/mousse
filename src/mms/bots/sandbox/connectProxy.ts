import { lookup as dnsLookup } from 'node:dns/promises'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect, isIP, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'

/**
 * Mousse's own small HTTP proxy for a bot's sandboxed commands on Claude Code with the network allowed
 * (docs/plans/bot-sandbox-setting.md). Claude Code's sandbox sends every command's traffic through a proxy; its own
 * proxy takes only listed hosts, and the pinned CLI refuses a bare `*`, so Mousse runs this one and names its port in
 * the sandbox settings (`network.httpProxyPort`). It listens on the loopback address only, tunnels `CONNECT` without
 * reading what goes through (TLS stays end to end, so Go tools such as `gh` verify certificates as usual), and forwards
 * plain `http://` requests. `allows` decides each host: every host for now, a list of sites later. It never reaches
 * this computer's own loopback, unspecified or link-local addresses (`localAddress`), whatever name leads there: a
 * sandboxed command can't use it to reach Mousse or another program listening only on this computer, or a cloud
 * metadata address. Each name is looked up once, and the connection goes to the address checked. One proxy serves
 * every bot of the profile; it starts on first use and stops with the service.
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

/** Whether an IPv4 address (as a number) is loopback, unspecified or link-local. */
function localIpv4(value: number): boolean {
  const top = Math.floor(value / 2 ** 24)
  return top === 127 || top === 0 || Math.floor(value / 2 ** 16) === 169 * 256 + 254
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

/**
 * Whether `address` (an IP address) is this computer's own or its link's: loopback (`127.0.0.0/8`, `::1`), unspecified
 * (`0.0.0.0/8`, `::`), or link-local (`169.254.0.0/16`, where cloud metadata lives, and `fe80::/10`), with IPv4 inside
 * IPv6 (`::ffff:127.0.0.1`, `::ffff:7f00:1`, `::127.0.0.1`) read as IPv4. Anything that is not an IP address counts as
 * local. The owner's private network (`10.0.0.0/8`, `192.168.0.0/16`, …) is not local here.
 */
export function localAddress(address: string): boolean {
  const text = address.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '')
  const family = isIP(text)
  if (family === 4) return localIpv4(ipv4(text)!)
  if (family !== 6) return true
  const groups = ipv6Groups(text)
  if (groups.length !== 8) return true
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) addresses, ::1 and :: among the latter.
  if (groups.slice(0, 5).every((group) => group === 0) && (groups[5] === 0xffff || groups[5] === 0)) {
    if (groups[5] === 0 && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) return true
    return localIpv4(groups[6]! * 65_536 + groups[7]!)
  }
  return (groups[0]! & 0xffc0) === 0xfe80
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
 * Starts the proxy on 127.0.0.1, on a port the system picks. `refuses`: the addresses it never reaches (`localAddress`;
 * a test of the proxy itself passes its own); `lookup`: how a name is looked up.
 */
export async function startBotConnectProxy(options: { allows?: (host: string, port: number) => boolean; refuses?: (address: string) => boolean; lookup?: ProxyLookup } = {}): Promise<BotConnectProxy> {
  const allows = options.allows ?? (() => true)
  const refuses = options.refuses ?? localAddress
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
