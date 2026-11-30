import { connect, createServer, isIP, type Server, type Socket } from 'node:net'
import { networkInterfaces } from 'node:os'
import { engineLimits } from '../limits'

/**
 * The LAN front: this service, not the helper, owns every socket that faces the LAN, so the OS names Mousse in its
 * firewall and local-network prompts and keeps one rule for Mousse's own executable across updates. The helper
 * (`serve --app --front`) listens on loopback only; for each address it would have listened on beyond loopback (LAN
 * on, a tailnet address, the port-forward address) this service listens on the helper's port and passes every
 * connection to the helper's loopback front listener, after one line naming the real peer. mDNS runs here too: the
 * helper says what to advertise and asks for browses, and never opens a multicast socket.
 *
 * Nothing here listens beyond loopback, or opens mDNS, unless the helper's plan asks for it: with LAN, tailnet and
 * port forwarding off (the default) this service opens no LAN-facing socket, so no first-run prompt appears.
 */

/** What the helper's hello says about the front (`hello.front`). */
export interface FrontInfo {
  /** The helper's loopback front listener. */
  port: number
  /** 64 hex digits, made per helper run: the first word of every connection passed to it. */
  token: string
  /** The port every front address listens on (the helper's kept or fixed port). */
  listenPort: number
  /** The addresses to listen on (`0.0.0.0` when LAN is on, else tailnet or forward addresses). */
  addrs: string[]
  /** What to advertise over mDNS, when anything. */
  mdns?: { name: string; port: number }
}

const TOKEN = /^[0-9a-f]{64}$/
const MDNS_NAME = /^mousse-[a-z2-7]{12}$/
/** Most addresses one `front.found` carries (the helper keeps no more). */
export const FOUND_MAX = 64

const port = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65_535
    ? value
    : undefined

/** An address the front may listen on: an IP literal (the helper sends only what it would not bind itself). */
function frontAddress(value: unknown): string | undefined {
  return typeof value === 'string' && isIP(value) ? value : undefined
}

function readMdns(value: unknown): { name: string; port: number } | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { name, port: at } = value as Record<string, unknown>
  const p = port(at)
  return typeof name === 'string' && MDNS_NAME.test(name) && p ? { name, port: p } : undefined
}

/** `hello.front`, checked; undefined when it is missing or malformed. */
export function readFront(value: unknown): FrontInfo | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  const front = port(raw.port)
  const listenPort = port(raw.listen_port)
  if (!front || !listenPort || typeof raw.token !== 'string' || !TOKEN.test(raw.token))
    return undefined
  const addrs = readAddrs(raw.addrs)
  if (!addrs) return undefined
  const mdns = readMdns(raw.mdns)
  return { port: front, token: raw.token, listenPort, addrs, ...(mdns ? { mdns } : {}) }
}

function readAddrs(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > 32) return undefined
  const out: string[] = []
  for (const item of value) {
    const addr = frontAddress(item)
    if (addr && !out.includes(addr)) out.push(addr)
  }
  return out
}

/** A socket address as the helper parses it: `1.2.3.4:5`, `[::1]:5`; IPv4-mapped IPv6 as IPv4, no zone. */
export function socketAddr(
  address: string | undefined,
  at: number | undefined
): string | undefined {
  if (!address || !port(at)) return undefined
  let ip = address.replace(/%.*$/u, '')
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/iu.exec(ip)
  if (mapped) ip = mapped[1]!
  const family = isIP(ip)
  if (family === 4) return `${ip}:${at}`
  if (family === 6) return `[${ip}]:${at}`
  return undefined
}

/** The line that opens a connection passed to the helper (`MOUSSE-FRONT/1`). */
export function frontHeader(token: string, planIp: string, peer: string, local: string): string {
  return `MOUSSE-FRONT/1 ${token} ${planIp} ${peer} ${local}\n`
}

/** What the front needs of the helper running now. */
export interface FrontHelper {
  request(
    op: string,
    fields?: Record<string, unknown>,
    deadlineMs?: number
  ): Promise<Record<string, unknown>>
  onEvent(listener: (event: Record<string, unknown>) => void): () => void
}

/** The front's mDNS: advertise one record, browse for others. */
export interface FrontMdns {
  advertise(record: { name: string; port: number } | undefined): void
  browse(waitMs: number): Promise<string[]>
  close(): void
}

interface Listening {
  server: Server
  sockets: Set<Socket>
}

/**
 * The front of one helper run. `attach` reads its hello, listens on its plan, reports what bound and follows its
 * events; `close` closes every socket it opened, and every connection it passed on.
 */
export class LanFront {
  private info?: FrontInfo
  private helper?: FrontHelper
  private readonly listening = new Map<string, Listening>()
  private connections = 0
  /** The front addresses of the plan in effect. */
  private addrs: string[] = []
  private unsubscribe?: () => void
  private mdns?: FrontMdns
  private closed = false
  /** Plans apply one at a time, in order. */
  private planning: Promise<void> = Promise.resolve()

  constructor(
    private readonly options: {
      log: (line: string) => void
      /** Made on the first advertise or browse only: LAN off never opens a multicast socket. */
      makeMdns: () => FrontMdns
      /** Routes, unbound and port, as `front.bound` answered. */
      onBound?: (answer: Record<string, unknown>) => void
    }
  ) {}

  /** Starts serving `helper` as its hello `front` says. Resolves once the first plan was reported. */
  async attach(helper: FrontHelper, info: FrontInfo): Promise<void> {
    this.helper = helper
    this.info = info
    this.unsubscribe = helper.onEvent((event) => this.event(event))
    if (info.mdns) this.advertise(info.mdns)
    await this.plan(info.addrs, info.listenPort)
  }

  /** The addresses listening now (tests and the status). */
  bound(): string[] {
    return [...this.listening.keys()]
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.unsubscribe?.()
    for (const addr of [...this.listening.keys()]) this.stop(addr)
    this.mdns?.close()
    this.mdns = undefined
  }

  private event(event: Record<string, unknown>): void {
    if (this.closed) return
    switch (event.ev) {
      case 'front.plan': {
        const addrs = readAddrs(event.addrs)
        const at = port(event.listen_port)
        if (addrs && at) void this.plan(addrs, at)
        return
      }
      case 'front.mdns': {
        this.advertise(readMdns(event))
        return
      }
      case 'front.browse': {
        const id = event.browse
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) return
        const wait =
          typeof event.wait_ms === 'number' && event.wait_ms > 0
            ? Math.min(event.wait_ms, 30_000)
            : 1_000
        void this.browse(id, wait)
        return
      }
    }
  }

  private advertise(record: { name: string; port: number } | undefined): void {
    if (!record && !this.mdns) return
    try {
      this.mdns ??= this.options.makeMdns()
      this.mdns.advertise(record)
    } catch (error) {
      this.options.log(`LAN front: mDNS could not start: ${(error as Error).message}`)
    }
  }

  private async browse(id: number, waitMs: number): Promise<void> {
    let addrs: string[] = []
    try {
      this.mdns ??= this.options.makeMdns()
      // Answered a little before the helper stops waiting.
      addrs = (await this.mdns.browse(Math.max(100, waitMs - 100))).slice(0, FOUND_MAX)
    } catch (error) {
      this.options.log(`LAN front: mDNS browse failed: ${(error as Error).message}`)
    }
    if (this.closed || !this.helper) return
    await this.helper.request('front.found', { browse: id, addrs }).catch(() => undefined)
  }

  private plan(addrs: string[], listenPort: number): Promise<void> {
    const next = this.planning.then(() => this.applyPlan(addrs, listenPort))
    this.planning = next.catch(() => undefined)
    return next
  }

  private async applyPlan(addrs: string[], listenPort: number): Promise<void> {
    if (this.closed || !this.info) return
    if (listenPort !== this.info.listenPort) {
      // Another port: every socket opens again on it.
      for (const addr of [...this.listening.keys()]) this.stop(addr)
      this.info = { ...this.info, listenPort }
    }
    this.addrs = addrs
    for (const addr of [...this.listening.keys()]) if (!addrs.includes(addr)) this.stop(addr)
    const unbound: string[] = []
    for (const addr of addrs) {
      if (this.listening.has(addr)) continue
      try {
        await this.listen(addr, listenPort)
        this.options.log(`LAN front: listening on ${socketAddr(addr, listenPort) ?? addr}`)
      } catch (error) {
        this.options.log(
          `LAN front: could not listen on ${addr}:${listenPort}: ${(error as Error).message}`
        )
        unbound.push(addr)
      }
    }
    if (this.closed || !this.helper) return
    try {
      const answer = await this.helper.request('front.bound', { bound: this.bound(), unbound })
      this.options.onBound?.(answer)
    } catch (error) {
      this.options.log(`LAN front: front.bound failed: ${(error as Error).message}`)
    }
  }

  private listen(addr: string, listenPort: number): Promise<void> {
    const sockets = new Set<Socket>()
    // Half-open both ways, so an end from either side reaches the other as it would on one socket.
    const server = createServer(
      { pauseOnConnect: true, noDelay: true, allowHalfOpen: true },
      (inbound) => this.pass(addr, inbound, sockets)
    )
    return new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => reject(error)
      server.once('error', failed)
      server.listen({ host: addr, port: listenPort }, () => {
        server.off('error', failed)
        // A socket that fails later stops listening and is tried again at once; the helper hears what bound.
        server.on('error', (error) => {
          this.options.log(`LAN front: ${addr}:${listenPort}: ${error.message}`)
          if (this.listening.get(addr)?.server !== server) return
          this.stop(addr)
          if (this.info) void this.plan(this.addrs, this.info.listenPort)
        })
        if (this.closed) {
          server.close()
          reject(new Error('closed'))
          return
        }
        this.listening.set(addr, { server, sockets })
        resolve()
      })
    })
  }

  private stop(addr: string): void {
    const held = this.listening.get(addr)
    if (!held) return
    this.listening.delete(addr)
    held.server.close()
    // Its connections end with it, as when the helper closed a socket of its own.
    for (const socket of held.sockets) socket.destroy()
    held.sockets.clear()
  }

  /** One connection a front socket took: to the helper's front listener, after the line naming its peer. */
  private pass(planIp: string, inbound: Socket, sockets: Set<Socket>): void {
    const info = this.info
    const limits = engineLimits()
    const peer = socketAddr(inbound.remoteAddress, inbound.remotePort)
    const local = socketAddr(inbound.localAddress, inbound.localPort)
    if (!info || this.closed || !peer || !local || this.connections >= limits.frontConnectionsMax) {
      inbound.destroy()
      return
    }
    this.connections++
    const upstream = connect({
      host: '127.0.0.1',
      port: info.port,
      noDelay: true,
      allowHalfOpen: true
    })
    sockets.add(inbound)
    sockets.add(upstream)
    let done = false
    const end = () => {
      if (done) return
      done = true
      clearTimeout(deadline)
      this.connections--
      sockets.delete(inbound)
      sockets.delete(upstream)
      inbound.destroy()
      upstream.destroy()
    }
    const deadline = setTimeout(end, limits.frontConnectDeadlineMs)
    deadline.unref?.()
    inbound.on('error', end)
    upstream.on('error', end)
    inbound.on('close', end)
    upstream.on('close', end)
    upstream.once('connect', () => {
      clearTimeout(deadline)
      upstream.write(frontHeader(info.token, planIp, peer, local))
      inbound.pipe(upstream)
      upstream.pipe(inbound)
      inbound.resume()
    })
  }
}

/** This computer's addresses an mDNS record lists: every IPv4 and IPv6 one off loopback, not IPv6 link-local. */
export function advertisedAddresses(
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()
): { v4: string[]; v6: string[] } {
  const v4: string[] = []
  const v6: string[] = []
  for (const list of Object.values(interfaces))
    for (const one of list ?? []) {
      if (one.internal) continue
      if (one.family === 'IPv4' && !v4.includes(one.address)) v4.push(one.address)
      else if (one.family === 'IPv6' && !/^fe80:/iu.test(one.address) && !v6.includes(one.address))
        v6.push(one.address)
    }
  return { v4, v6 }
}
