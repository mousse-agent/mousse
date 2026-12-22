import { connect, createServer, isIP, type AddressInfo, type Server, type Socket } from 'node:net'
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
  /**
   * Whether `listenPort` was set by hand (Settings → Reach). A kept port another program holds is replaced by a free
   * one, which `front.bound` reports back; a fixed one never is.
   */
  fixed: boolean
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
  return {
    port: front,
    token: raw.token,
    listenPort,
    fixed: raw.fixed === true,
    addrs,
    ...(mdns ? { mdns } : {})
  }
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

export interface LanHealthLink {
  link: string
  code: string
}

interface Listening {
  server: Server
  sockets: Set<Socket>
}

/** Most front events kept while the hello is read; the hello's own plan comes first, these after it, in order. */
export const EARLY_MAX = 64

/** An address a plan could not listen on, and why (`EADDRINUSE`: another program holds the port). */
interface Unbound {
  addr: string
  code?: string
}

/**
 * The front of one helper run. `watch` follows its events from before its hello is read; `attach` reads the hello,
 * listens on its plan, reports what bound and applies the events that came meanwhile; `close` closes every socket it
 * opened, and every connection it passed on.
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
  /** What the helper asked to advertise. Advertised only while a front socket listens on its port. */
  private record?: { name: string; port: number }
  private advertised = false
  /** Events that came before `attach`. */
  private early: Record<string, unknown>[] = []
  private closed = false
  private readonly blockedLinks = new Map<string, string>()
  /** Plans apply one at a time, in order. */
  private planning: Promise<void> = Promise.resolve()

  constructor(
    private readonly options: {
      log: (line: string) => void
      /** Made on the first advertise or browse only: LAN off never opens a multicast socket. */
      makeMdns: (onSendStatus?: (status: { link: string; ok: boolean; code?: string }) => void) => FrontMdns
      /** Routes, unbound and port, as `front.bound` answered. */
      onBound?: (answer: Record<string, unknown>) => void
      /** Called whenever the set of links failing with EHOSTUNREACH changes. */
      onLanHealth?: (blockedLinks: LanHealthLink[]) => void
      helperAlive?: () => Promise<boolean>
      /** This computer's own addresses (tests); `ownAddresses` by default. */
      ownAddresses?: () => Set<string>
    }
  ) {}

  /**
   * Follows `helper`'s events before its hello is read: a plan that changes while the hello is on its way (the hello
   * and the event in one read) waits for `attach` instead of being lost.
   */
  watch(helper: FrontHelper): void {
    if (this.helper || this.closed) return
    this.helper = helper
    this.unsubscribe = helper.onEvent((event) => {
      if (this.closed) return
      if (this.info) this.event(event)
      else if (this.early.length < EARLY_MAX) this.early.push(event)
    })
  }

  /** Starts serving `helper` as its hello `front` says. Resolves once the first plan was reported. */
  async attach(helper: FrontHelper, info: FrontInfo): Promise<void> {
    this.watch(helper)
    if (this.closed) return
    this.info = info
    this.record = info.mdns
    const first = this.plan(info.addrs, info.listenPort, info.fixed)
    const early = this.early
    this.early = []
    for (const event of early) this.event(event)
    await first
  }

  /** The addresses listening now (tests and the status). */
  bound(): string[] {
    return [...this.listening.keys()]
  }

  /** The port the front sockets listen on now. */
  listenPort(): number | undefined {
    return this.info?.listenPort
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.early = []
    this.unsubscribe?.()
    for (const addr of [...this.listening.keys()]) this.stop(addr)
    this.mdns?.close()
    this.mdns = undefined
    if (this.blockedLinks.size > 0) {
      this.blockedLinks.clear()
      this.options.onLanHealth?.([])
    }
  }

  private ensureMdns(): FrontMdns {
    this.mdns ??= this.options.makeMdns((status) => {
      if (this.closed) return
      const prev = this.blockedLinks.get(status.link)
      if (!status.ok && status.code === 'EHOSTUNREACH') {
        if (prev === status.code) return
        this.blockedLinks.set(status.link, status.code)
      } else if (prev !== undefined) {
        this.blockedLinks.delete(status.link)
      } else {
        return
      }
      this.options.onLanHealth?.(
        [...this.blockedLinks.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([link, code]) => ({ link, code }))
      )
    })
    return this.mdns
  }

  private event(event: Record<string, unknown>): void {
    if (this.closed) return
    switch (event.ev) {
      case 'front.plan': {
        const addrs = readAddrs(event.addrs)
        const at = port(event.listen_port)
        if (addrs && at) void this.plan(addrs, at, event.fixed === true)
        return
      }
      case 'front.mdns': {
        this.record = readMdns(event)
        this.advertise()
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

  /**
   * Advertises the helper's record while a front socket listens on its port, and takes it back otherwise: mDNS never
   * names a port nothing here listens on.
   */
  private advertise(): void {
    const live =
      this.record &&
      this.info &&
      this.listening.size > 0 &&
      this.record.port === this.info.listenPort
        ? this.record
        : undefined
    if (!live && !this.advertised) return
    try {
      this.ensureMdns().advertise(live)
      this.advertised = Boolean(live)
    } catch (error) {
      this.options.log(`LAN front: mDNS could not start: ${(error as Error).message}`)
    }
  }

  private async browse(id: number, waitMs: number): Promise<void> {
    let addrs: string[] = []
    try {
      // Answered a little before the helper stops waiting.
      const found = await this.ensureMdns().browse(Math.max(100, waitMs - 100))
      const port = this.info?.listenPort
      // This computer's own record is in what the browse heard: a dial to it only fails the pin check. Another
      // profile here listens on another port, so it stays.
      const own = port ? (this.options.ownAddresses ?? ownAddresses)() : undefined
      addrs = (own ? found.filter((addr) => !isOwn(addr, port!, own)) : found).slice(0, FOUND_MAX)
    } catch (error) {
      this.options.log(`LAN front: mDNS browse failed: ${(error as Error).message}`)
    }
    if (this.closed || !this.helper) return
    await this.helper.request('front.found', { browse: id, addrs }).catch(() => undefined)
  }

  private plan(addrs: string[], listenPort: number, fixed: boolean): Promise<void> {
    const next = this.planning.then(() => this.applyPlan(addrs, listenPort, fixed))
    this.planning = next.catch(() => undefined)
    return next
  }

  private async applyPlan(addrs: string[], listenPort: number, fixed: boolean): Promise<void> {
    if (this.closed || !this.info) return
    if (listenPort !== this.info.listenPort) {
      // Another port: every socket opens again on it.
      for (const addr of [...this.listening.keys()]) this.stop(addr)
    }
    this.info = { ...this.info, listenPort, fixed }
    this.addrs = addrs
    for (const addr of [...this.listening.keys()]) if (!addrs.includes(addr)) this.stop(addr)
    let unbound = await this.listenAll(addrs, listenPort)
    let moved: number | undefined
    if (!fixed && unbound.some((one) => one.code === 'EADDRINUSE')) {
      // Another program holds the kept port on an address the helper's loopback check cannot see. Every front socket
      // moves to one free port, which the helper keeps from then on; a port set by hand never moves.
      moved = await this.movePort(addrs)
      if (moved !== undefined) {
        this.info = { ...this.info, listenPort: moved }
        this.options.log(`LAN front: port ${listenPort} is taken; listening on ${moved} instead`)
      }
      unbound = await this.listenAll(addrs, this.info.listenPort)
    }
    if (this.closed || !this.helper) return
    this.advertise()
    try {
      const answer = await this.helper.request('front.bound', {
        bound: this.bound(),
        unbound: unbound.map((one) => one.addr),
        ...(moved === undefined ? {} : { port: moved })
      })
      this.options.onBound?.(answer)
    } catch (error) {
      this.options.log(`LAN front: front.bound failed: ${(error as Error).message}`)
    }
  }

  /** Listens on each of `addrs` not listening yet, on `at`; says which could not. */
  private async listenAll(addrs: string[], at: number): Promise<Unbound[]> {
    const unbound: Unbound[] = []
    for (const addr of addrs) {
      if (this.listening.has(addr) || this.closed) continue
      try {
        await this.listen(addr, at)
        this.options.log(`LAN front: listening on ${socketAddr(addr, at) ?? addr}`)
      } catch (error) {
        this.options.log(`LAN front: could not listen on ${addr}:${at}: ${(error as Error).message}`)
        unbound.push({ addr, code: (error as NodeJS.ErrnoException).code })
      }
    }
    return unbound
  }

  /** One free port every one of `addrs` listens on, a few tries over; undefined when none was found. */
  private async movePort(addrs: string[]): Promise<number | undefined> {
    for (let attempt = 0; attempt < 3 && addrs.length > 0 && !this.closed; attempt++) {
      for (const addr of [...this.listening.keys()]) this.stop(addr)
      let free: number
      try {
        free = await this.listen(addrs[0]!, 0)
      } catch {
        return undefined
      }
      const unbound = await this.listenAll(addrs, free)
      if (!unbound.some((one) => one.code === 'EADDRINUSE')) return free
    }
    for (const addr of [...this.listening.keys()]) this.stop(addr)
    return undefined
  }

  /** Listens on `addr`, port `listenPort` (0: any free one); resolves with the port it got. */
  private listen(addr: string, listenPort: number): Promise<number> {
    const sockets = new Set<Socket>()
    // Half-open both ways, so an end from either side reaches the other as it would on one socket.
    const server = createServer(
      { pauseOnConnect: true, noDelay: true, allowHalfOpen: true },
      (inbound) => this.pass(addr, inbound, sockets)
    )
    return new Promise<number>((resolve, reject) => {
      const failed = (error: Error) => reject(error)
      server.once('error', failed)
      server.listen({ host: addr, port: listenPort }, () => {
        server.off('error', failed)
        // A socket that fails later stops listening and is tried again at once; the helper hears what bound.
        server.on('error', (error) => {
          this.options.log(`LAN front: ${addr}:${listenPort}: ${error.message}`)
          if (this.listening.get(addr)?.server !== server) return
          this.stop(addr)
          if (this.info) void this.plan(this.addrs, this.info.listenPort, this.info.fixed)
        })
        if (this.closed) {
          server.close()
          reject(new Error('closed'))
          return
        }
        this.listening.set(addr, { server, sockets })
        resolve((server.address() as AddressInfo).port)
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
    let connected = false
    let open = 2
    let done = false
    let linger: ReturnType<typeof setTimeout> | undefined
    // An error, the deadline, or both sides closed: both sockets go, at once.
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(deadline)
      if (linger) clearTimeout(linger)
      this.connections--
      sockets.delete(inbound)
      sockets.delete(upstream)
      inbound.destroy()
      upstream.destroy()
    }
    // One side closed cleanly (read to its end, and wrote all it had): the other still writes what it holds, as one
    // socket would, then closes. `pipe` has ended it already; the linger only bounds a side that never closes.
    const closed = (other: Socket) => (hadError: boolean) => {
      open--
      if (hadError || !connected || open === 0) return finish()
      other.end()
      linger ??= setTimeout(finish, limits.frontLingerMs)
      linger.unref?.()
    }
    const deadline = setTimeout(finish, limits.frontConnectDeadlineMs)
    deadline.unref?.()
    inbound.on('error', finish)
    upstream.on('error', finish)
    inbound.on('close', closed(upstream))
    upstream.on('close', closed(inbound))
    const forward = async () => {
      // The helper can exit while the daemon is blocked and another listener can take its port. Check
      // after connecting and before sending the header, which contains the helper's front token.
      if (this.options.helperAlive && !(await this.options.helperAlive())) return finish()
      if (done) return
      connected = true
      clearTimeout(deadline)
      upstream.write(frontHeader(info.token, planIp, peer, local))
      inbound.pipe(upstream)
      upstream.pipe(inbound)
      inbound.resume()
    }
    upstream.once('connect', () => { void forward().catch(finish) })
  }
}

/** Every address of this computer, loopback included, each as `canonicalIp` spells it. */
export function ownAddresses(
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()
): Set<string> {
  const out = new Set<string>()
  for (const list of Object.values(interfaces))
    for (const one of list ?? []) out.add(canonicalIp(one.address))
  return out
}

/** One spelling per address: IPv6 without its zone and compressed one way (`2001::1:0:0:0:7` and `2001:0:0:1::7` differ). */
function canonicalIp(ip: string): string {
  const bare = ip.replace(/%.*$/u, '').toLowerCase()
  if (isIP(bare) !== 6) return bare
  try {
    return new URL(`http://[${bare}]/`).hostname.slice(1, -1)
  } catch {
    return bare
  }
}

/** Whether `addr` (`ip:port`, `[ip]:port`) is this computer listening on `port`: on loopback or one of `own`. */
export function isOwn(addr: string, port: number, own: Set<string>): boolean {
  const match = /^\[([^\]]+)\]:(\d+)$/u.exec(addr) ?? /^([^:]+):(\d+)$/u.exec(addr)
  if (!match || Number(match[2]) !== port) return false
  const ip = canonicalIp(match[1]!)
  return own.has(ip) || ip === '::1' || (isIP(ip) === 4 && ip.startsWith('127.'))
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
