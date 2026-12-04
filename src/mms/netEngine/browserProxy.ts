import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  Agent,
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type RequestOptions,
  type Server,
  type ServerResponse
} from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { TUNNEL_REASON_TEXT, type LoopbackTunnelHost, type TunnelFailure } from '../../shared/net/tunnel'
import type { LoopbackClientTunnel, LoopbackTarget } from './loopback'

/**
 * The browser proxy of one other computer: a tab here that shows a thread of that computer uses it for every loopback
 * address (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`), and only for those (the window sets the tab's session to
 * proxy with `<-loopback>`, so loopback is not bypassed, and bypasses everything else). Each connection the page makes
 * is carried in a loopback tunnel to that computer, which connects to the same port on its own loopback.
 *
 * It listens on `127.0.0.1` at a port of the system's choosing and serves only this app: every request must carry the
 * Basic proxy credentials made for this listener at start (32 random bytes, never written anywhere), which the window
 * gives Chromium when it asks (`app.on('login')`, `authInfo.isProxy`). Any other program on this computer is refused.
 *
 * A target that is not loopback is refused, and a tunnel that fails is an error: nothing here ever connects to this
 * computer's own servers or to the network. A plain `http://` request (which Chromium sends to a proxy whole, not as
 * CONNECT) is forwarded over a tunnel kept for a few more requests to the same port; CONNECT (`https://`, and every
 * WebSocket, which Chromium always tunnels) is one tunnel per connection.
 */

const REALM = 'Mousse'
/** Plain-HTTP tunnels kept per port, in use or idle. A page loads many small files: these carry them in turn. */
const AGENT_SOCKETS = 6
const AGENT_FREE_SOCKETS = 2
/** The longest a kept plain-HTTP tunnel waits for its next request (Node's servers end idle ones after 5 s). */
const AGENT_IDLE_MS = 4_000
/** Connections the listener takes at once (Chromium opens at most 32 to one proxy). */
const MAX_CONNECTIONS = 256

/** What the window gives Chromium for this proxy. */
export interface BrowserProxyAccess {
  port: number
  username: string
  password: string
}

export interface BrowserProxyOptions {
  /** Opens a loopback tunnel to the other computer. Rejects with a `TunnelError` that says why. */
  open(target: LoopbackTarget, signal: AbortSignal): Promise<LoopbackClientTunnel>
  /** The other computer's name, for the words of an error page. */
  computerName(): string
  /** The port to listen on; by default one the system chooses. Tests restart a proxy on the port it had. */
  port?: number
}

/** A request's target, parsed: a loopback name or address of the other computer, and a port. */
export interface ProxyTarget extends LoopbackTarget {
  /** As the page named it (`localhost:5173`), for the words of an error page. */
  label: string
}

/**
 * The loopback target `host` and `port` name, or undefined for any other host: `localhost` and its subdomains (either
 * address, as the far end's own resolver would try), `127.0.0.1`, and `::1`. Nothing is looked up.
 */
export function loopbackTarget(hostname: string, port: number): ProxyTarget | undefined {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined
  const host = hostname.toLowerCase().replace(/\.$/u, '')
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  let address: LoopbackTunnelHost | undefined
  if (bare === 'localhost' || bare.endsWith('.localhost')) address = undefined
  else if (bare === '127.0.0.1') address = '127.0.0.1'
  else if (bare === '::1' || bare === '0:0:0:0:0:0:0:1') address = '::1'
  else return undefined
  const label = `${bare.includes(':') ? `[${bare}]` : bare}:${port}`
  return { port, ...(address ? { host: address } : {}), label }
}

/** The target of a CONNECT (`host:port`, `[::1]:port`). */
export function connectTarget(authority: string | undefined): ProxyTarget | undefined {
  const match = /^(\[[0-9a-fA-F:.]+\]|[^:[\]/\s]+):(\d{1,5})$/u.exec(authority ?? '')
  if (!match) return undefined
  return loopbackTarget(match[1]!, Number(match[2]))
}

/** The target of a plain request in absolute form (`http://localhost:5173/x`); undefined for any other form or host. */
export function requestTarget(url: string | undefined): (ProxyTarget & { path: string }) | undefined {
  if (!url || !/^http:\/\//iu.test(url)) return undefined
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  if (parsed.username || parsed.password) return undefined
  const target = loopbackTarget(parsed.hostname, parsed.port ? Number(parsed.port) : 80)
  return target ? { ...target, path: `${parsed.pathname}${parsed.search}` } : undefined
}

/** Plain words for why a page of the other computer could not be reached, shown on the error page. */
export function failureText(reason: TunnelFailure | 'not_loopback', computer: string, target: string): string {
  switch (reason) {
    case 'unsupported':
      return `${computer} needs a Mousse update before its own servers can be opened here.`
    case 'no_server':
      return `Nothing is listening on ${target} on ${computer}. Start the server there and reload.`
    case 'offline':
      return `${computer} is offline, so ${target} on it can't be reached.`
    case 'timeout':
      return `${computer} did not answer in time.`
    case 'net_off':
      return `Networking is off on ${computer}.`
    case 'blocked':
      return `${computer} blocked this computer.`
    case 'capability':
    case 'access_lost':
      return `This computer is not allowed to work on ${computer}.`
    case 'setting_off':
      return `${computer} is not letting its other computers work on its threads.`
    case 'terminal_off':
      return `${computer} does not let this computer open terminals there, so its servers can't be opened here either.`
    case 'limit':
    case 'rate_limited':
      return `Too many connections to ${computer} at once. Reload in a moment.`
    case 'not_loopback':
      return 'This tab reaches only the servers of the computer the thread runs on.'
    default:
      return `The connection to ${target} on ${computer} failed.`
  }
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/gu, (char) => `&#${char.charCodeAt(0)};`)

function errorPage(title: string, text: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>body{font:15px/1.5 system-ui,sans-serif;max-width:36rem;margin:15vh auto;padding:0 24px;color:#444}h1{font-size:18px;color:#222}</style></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></body></html>`
}

/** Headers that belong to one hop (this proxy's connection), never forwarded either way. */
const HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-authenticate',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
])
function forwardHeaders(raw: readonly string[], keepUpgrade = false): string[] {
  const named = new Set(HOP_HEADERS)
  // Whatever `Connection` lists is hop-by-hop too.
  for (let at = 0; at + 1 < raw.length; at += 2)
    if (raw[at]!.toLowerCase() === 'connection')
      for (const token of raw[at + 1]!.split(',')) named.add(token.trim().toLowerCase())
  if (keepUpgrade) {
    named.delete('upgrade')
    named.delete('connection')
  }
  const out: string[] = []
  for (let at = 0; at + 1 < raw.length; at += 2) {
    if (named.has(raw[at]!.toLowerCase())) continue
    out.push(raw[at]!, raw[at + 1]!)
  }
  return out
}

/** A tunnel's stream, with what Node's HTTP client and agent call on a socket. */
function socketLike(stream: Duplex): Duplex {
  const socket = stream as Duplex & Record<string, unknown>
  for (const name of ['setKeepAlive', 'setNoDelay', 'ref', 'unref'])
    if (typeof socket[name] !== 'function') socket[name] = () => socket
  if (typeof socket.setTimeout === 'function') return socket
  // An idle timer, as a socket has: the agent sets it on a kept tunnel from the server's keep-alive hint, a second
  // short of it, and lets the tunnel go when it fires, before the server closes it under a request.
  let idleMs = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = (): void => {
    if (timer) clearTimeout(timer)
    timer = undefined
    if (idleMs > 0 && !stream.destroyed) {
      timer = setTimeout(() => stream.emit('timeout'), idleMs)
      timer.unref?.()
    }
  }
  const push = stream.push.bind(stream)
  stream.push = (chunk: unknown, encoding?: BufferEncoding) => {
    arm()
    return push(chunk, encoding)
  }
  const write = stream.write.bind(stream) as (...args: unknown[]) => boolean
  socket.write = (...args: unknown[]) => {
    arm()
    return write(...args)
  }
  socket.setTimeout = (ms: number, listener?: () => void) => {
    idleMs = ms
    if (listener) stream.once('timeout', listener)
    arm()
    return socket
  }
  stream.once('close', () => timer && clearTimeout(timer))
  return socket
}

/**
 * Carries plain-HTTP requests to one target over tunnels it keeps for a few requests. A tunnel that the far end's
 * server closes (it ends idle keep-alive connections after a few seconds) is let go.
 */
class TunnelAgent extends Agent {
  constructor(private readonly opener: (target: LoopbackTarget, signal: AbortSignal) => Promise<LoopbackClientTunnel>) {
    // `timeout` is how long a kept tunnel may idle; Node shortens it to a second before the server's own keep-alive
    // hint (it reads the hint only when the agent has a timeout of its own).
    super({ keepAlive: true, maxSockets: AGENT_SOCKETS, maxFreeSockets: AGENT_FREE_SOCKETS, timeout: AGENT_IDLE_MS })
  }
  override createConnection(
    options: { port?: number | string | null; loopback?: LoopbackTarget },
    callback?: (error: Error | null, socket: Duplex) => void
  ): undefined {
    const target = options.loopback!
    const abort = new AbortController()
    this.opener(target, abort.signal).then(
      (tunnel) => callback?.(null, socketLike(tunnel.stream)),
      (error: unknown) => callback?.(error instanceof Error ? error : new Error(String(error)), undefined as never)
    )
    return undefined
  }
}

export class LoopbackBrowserProxy {
  private readonly server: Server
  private readonly username = 'mousse'
  private readonly password = randomBytes(32).toString('hex')
  private readonly expected: Buffer
  private readonly sockets = new Set<Duplex>()
  private readonly agents = new Map<string, TunnelAgent>()
  private closed = false

  private constructor(private readonly options: BrowserProxyOptions) {
    this.expected = Buffer.from(`Basic ${Buffer.from(`${this.username}:${this.password}`).toString('base64')}`)
    this.server = createServer()
    this.server.maxConnections = MAX_CONNECTIONS
    this.server.on('connection', (socket: Socket) => this.track(socket))
    this.server.on('request', (req, res) => this.onRequest(req, res))
    this.server.on('connect', (req, socket, head) => this.onConnect(req, socket as Socket, head))
    this.server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket as Socket, head))
    this.server.on('clientError', (_error, socket) => socket.destroy())
  }

  /**
   * Starts a proxy on `127.0.0.1` at a port of the system's choosing, with credentials of its own: those of an earlier
   * start, on this port or any other, are refused.
   */
  static async start(options: BrowserProxyOptions): Promise<LoopbackBrowserProxy> {
    const proxy = new LoopbackBrowserProxy(options)
    await new Promise<void>((resolve, reject) => {
      proxy.server.once('error', reject)
      proxy.server.listen({ host: '127.0.0.1', port: options.port ?? 0 }, () => {
        proxy.server.removeListener('error', reject)
        resolve()
      })
    })
    proxy.server.unref()
    return proxy
  }

  access(): BrowserProxyAccess {
    return { port: (this.server.address() as AddressInfo).port, username: this.username, password: this.password }
  }

  /** Stops listening and ends every connection and tunnel it carries. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.server.close()
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    for (const agent of this.agents.values()) agent.destroy()
    this.agents.clear()
  }

  private track(socket: Duplex): void {
    if (this.closed) return void socket.destroy()
    this.sockets.add(socket)
    socket.once('close', () => this.sockets.delete(socket))
  }

  private authorized(req: IncomingMessage): boolean {
    const given = req.headers['proxy-authorization']
    if (typeof given !== 'string') return false
    const bytes = Buffer.from(given)
    return bytes.length === this.expected.length && timingSafeEqual(bytes, this.expected)
  }

  private open(target: LoopbackTarget, signal: AbortSignal): Promise<LoopbackClientTunnel> {
    if (this.closed) return Promise.reject(Object.assign(new Error('The proxy closed.'), { reason: 'cancelled' }))
    return this.options.open({ port: target.port, ...(target.host ? { host: target.host } : {}) }, signal)
  }

  /** Why an open failed: a `TunnelError`'s reason (read by shape, so this module stays apart from the editor's). */
  private failure(error: unknown): TunnelFailure {
    const reason = (error as { reason?: unknown } | null | undefined)?.reason
    return typeof reason === 'string' && Object.hasOwn(TUNNEL_REASON_TEXT, reason)
      ? (reason as TunnelFailure)
      : 'far_end_error'
  }

  /** A raw response on a socket that is not (or no longer) an HTTP exchange of the server: CONNECT and upgrade. */
  private refuseRaw(socket: Duplex, status: string, text: string, extra = ''): void {
    const body = Buffer.from(text)
    socket.end(
      `HTTP/1.1 ${status}\r\n${extra}Content-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${text}`
    )
  }

  private onRequest(req: IncomingMessage, res: ServerResponse): void {
    if (!this.authorized(req)) {
      res.writeHead(407, { 'Proxy-Authenticate': `Basic realm="${REALM}"`, 'Content-Length': 0 })
      res.end()
      return
    }
    const target = requestTarget(req.url)
    const computer = this.options.computerName()
    if (!target) {
      const text = failureText('not_loopback', computer, '')
      res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(errorPage("This address can't be opened here", text))
      return
    }
    const key = `${target.host ?? 'localhost'}:${target.port}`
    let agent = this.agents.get(key)
    if (!agent) {
      agent = new TunnelAgent((loopback, signal) => this.open(loopback, signal))
      this.agents.set(key, agent)
    }
    const headers = forwardHeaders(req.rawHeaders)
    // A request without a body may be sent again: a kept tunnel the far server closed just as it was reused fails
    // without an answer, and a browser sends such a request again on a new connection. One more try, on a new tunnel.
    const bodiless =
      (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') &&
      req.headers['content-length'] === undefined &&
      req.headers['transfer-encoding'] === undefined
    const send = (retry: boolean): void => {
      const upstream = httpRequest({
        agent: agent!,
        method: req.method,
        path: target.path,
        // Node keys its pool by host and port; the tunnel's own target is passed beside them.
        host: target.host ?? 'localhost',
        port: target.port,
        loopback: { port: target.port, ...(target.host ? { host: target.host } : {}) },
        headers,
        setHost: false
      } as RequestOptions)
      upstream.on('response', (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.statusMessage, forwardHeaders(answer.rawHeaders))
        answer.pipe(res)
        answer.on('error', () => res.destroy())
      })
      upstream.on('error', (error) => {
        if (res.headersSent) return void res.destroy()
        if (retry && upstream.reusedSocket && !res.destroyed) return send(false)
        const text = failureText(this.failure(error), computer, target.label)
        res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(errorPage(`Couldn't open ${target.label} on ${computer}`, text))
      })
      res.once('close', () => {
        if (!res.writableFinished) upstream.destroy()
      })
      if (bodiless) upstream.end()
      else req.pipe(upstream)
    }
    if (bodiless) req.resume()
    send(bodiless)
  }

  private onConnect(req: IncomingMessage, socket: Socket, head: Buffer): void {
    socket.on('error', () => {})
    if (!this.authorized(req))
      return this.refuseRaw(socket, '407 Proxy Authentication Required', '', `Proxy-Authenticate: Basic realm="${REALM}"\r\n`)
    const target = connectTarget(req.url)
    const computer = this.options.computerName()
    if (!target) return this.refuseRaw(socket, '403 Forbidden', failureText('not_loopback', computer, ''))
    this.splice(socket, target, head, () => socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'), (error) =>
      this.refuseRaw(socket, '502 Bad Gateway', failureText(this.failure(error), computer, target.label))
    )
  }

  /** An upgrade (a WebSocket) sent whole rather than through CONNECT: its head is written to the tunnel, then spliced. */
  private onUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    socket.on('error', () => {})
    if (!this.authorized(req))
      return this.refuseRaw(socket, '407 Proxy Authentication Required', '', `Proxy-Authenticate: Basic realm="${REALM}"\r\n`)
    const target = requestTarget(req.url)
    const computer = this.options.computerName()
    if (!target) return this.refuseRaw(socket, '403 Forbidden', failureText('not_loopback', computer, ''))
    const headers = forwardHeaders(req.rawHeaders, true)
    let lines = `${req.method} ${target.path} HTTP/${req.httpVersion}\r\n`
    for (let at = 0; at + 1 < headers.length; at += 2) lines += `${headers[at]}: ${headers[at + 1]}\r\n`
    this.splice(socket, target, Buffer.concat([Buffer.from(`${lines}\r\n`), head]), undefined, (error) =>
      this.refuseRaw(socket, '502 Bad Gateway', failureText(this.failure(error), computer, target.label))
    )
  }

  /** Opens a tunnel to `target` and joins it to `socket` both ways; `first` goes to the tunnel before anything else. */
  private splice(
    socket: Socket,
    target: ProxyTarget,
    first: Buffer,
    opened: (() => void) | undefined,
    failed: (error: unknown) => void
  ): void {
    const abort = new AbortController()
    const gone = (): void => abort.abort()
    socket.once('close', gone)
    this.open(target, abort.signal).then(
      (tunnel) => {
        socket.removeListener('close', gone)
        if (socket.destroyed) return tunnel.close()
        const stream = tunnel.stream
        stream.on('error', () => socket.destroy())
        socket.once('close', () => stream.destroy())
        stream.once('close', () => socket.destroy())
        opened?.()
        if (first.length) stream.write(first)
        socket.pipe(stream)
        stream.pipe(socket)
      },
      (error: unknown) => {
        socket.removeListener('close', gone)
        if (!socket.destroyed) failed(error)
      }
    )
  }
}
