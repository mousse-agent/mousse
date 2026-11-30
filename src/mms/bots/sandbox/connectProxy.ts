import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'

/**
 * Mousse's own small HTTP proxy for a bot's sandboxed commands on Claude Code with the network allowed
 * (docs/plans/bot-sandbox-setting.md). Claude Code's sandbox sends every command's traffic through a proxy; its own
 * proxy takes only listed hosts, and the pinned CLI refuses a bare `*`, so Mousse runs this one and names its port in
 * the sandbox settings (`network.httpProxyPort`). It listens on the loopback address only, tunnels `CONNECT` without
 * reading what goes through (TLS stays end to end, so Go tools such as `gh` verify certificates as usual), and forwards
 * plain `http://` requests. `allows` decides each host: every host for now, a list of sites later. One proxy serves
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

function refuse(socket: Duplex, status: string): void {
  try {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  } catch {
    socket.destroy()
  }
}

/** Starts the proxy on 127.0.0.1, on a port the system picks. */
export async function startBotConnectProxy(options: { allows?: (host: string, port: number) => boolean } = {}): Promise<BotConnectProxy> {
  const allows = options.allows ?? (() => true)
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
    if (url.protocol !== 'http:' || !allows(url.hostname, port)) {
      res.writeHead(403).end()
      return
    }
    const headers = { ...req.headers }
    delete headers['proxy-connection']
    delete headers['proxy-authorization']
    const upstream = httpRequest({ host: url.hostname, port, method: req.method, path: `${url.pathname}${url.search}`, headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers)
      answer.pipe(res)
    })
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    req.pipe(upstream)
  })
  server.on('connect', (req: IncomingMessage, client: Duplex, head: Buffer) => {
    track(client)
    const target = connectTarget(req.url)
    if (!target) return refuse(client, '400 Bad Request')
    if (!allows(target.host, target.port)) return refuse(client, '403 Forbidden')
    const upstream: Socket = connect({ host: target.host, port: target.port })
    track(upstream)
    upstream.setTimeout(IDLE_MS, () => upstream.destroy())
    let open = false
    upstream.once('connect', () => {
      open = true
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      upstream.pipe(client)
      client.pipe(upstream)
    })
    upstream.on('error', () => (open ? client.destroy() : refuse(client, '502 Bad Gateway')))
    client.on('error', () => upstream.destroy())
    client.once('close', () => upstream.destroy())
    upstream.once('close', () => client.destroy())
  })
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
