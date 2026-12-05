import { randomBytes } from 'node:crypto'
import { connect as tcpConnect, type Socket } from 'node:net'
import { duplexPair, type Duplex } from 'node:stream'
import { NetError } from '../../shared/net/errors'
import type { NodeId } from '../../shared/net/ids'
import {
  LOOPBACK_CLIENT_TUNNELS_PER_NODE,
  LOOPBACK_OPENS_PER_MINUTE,
  LOOPBACK_TUNNEL_HOSTS,
  LOOPBACK_TUNNELS_MAX,
  LOOPBACK_TUNNELS_PER_NODE,
  TUNNEL_OPEN_TIMEOUT_MS,
  type LoopbackTunnelHost,
  type TunnelFailure,
  type TunnelReason
} from '../../shared/net/tunnel'
import type { TunnelMessage, TunnelOpenMessage } from '../../shared/net/wire'
import type { Clock, SessionTunnelPort, TunnelLink } from '../net/contracts'
import { TunnelError, TunnelPipe, type PipeIo } from '../net/editor/tunnel'
import type { SqliteBridgeAudit } from '../net/store/audit'

/**
 * Loopback tunnels: the browser connections of a tab that shows a thread of another computer.
 *
 * A person opens a browser tab in a thread that runs on another computer (the owner). The page is drawn here, but every
 * connection it makes to `localhost` (http, WebSocket, any port) is meant for the owner's own servers: the dev server the
 * thread's agent started there. Each such connection is one tunnel: one `mousse.tunnel` stream, opened by this computer,
 * whose far end is the owner's loopback at the port the open names.
 *
 * **The far end is loopback only.** `tunnel.open {kind: 'loopback'}` names a port and at most `127.0.0.1` or `::1`: the
 * wire schema has no field for any other host, and the owner checks both again before it connects. A tunnel therefore
 * reaches a server the owner's own programs could reach on its loopback, never its network.
 *
 * **It is terminal access.** A terminal there could reach the same servers (`curl localhost:5173`), so a tunnel follows
 * the rule of a terminal: the device must be paired, connected, not blocked, hold the pairing's live grant, the owner's
 * "Work on threads" switch must be on, and the device must be allowed to work on threads and open terminals there. The
 * same check runs again on every change for every live tunnel (`reconcile`), so a tunnel never outlives the right.
 *
 * **Never this computer's own loopback.** The caller's side opens nothing on its own computer: a refused, failed or
 * unsupported open rejects with a `TunnelError`, and the caller says so to the browser. A computer whose hello does not
 * say `loopback-tunnel` is never sent the open at all (an older one would end the stream as a protocol error).
 */

const FAR_END_CONNECT_MS = 3_000
const OPEN_WINDOW_MS = 60_000
/** A kind of refusal is written to the audit at most once in this long for a device. */
const REFUSAL_ROW_WINDOW_MS = 60_000
/** A device's use of one port is written to the audit at most once in this long: a page opens many connections. */
const OPEN_ROW_WINDOW_MS = 10 * 60_000
const SEND_RETRY_MS = 25
const SEND_PATIENCE_TRIES = 80

/** Where a loopback tunnel ends on the other computer: a port, and at most which loopback address. */
export interface LoopbackTarget {
  port: number
  host?: LoopbackTunnelHost
}

/** A tunnel link that may say whether the computer at its other end answers `loopback` tunnels. */
export interface LoopbackLink extends TunnelLink {
  /** Its hello said `loopback-tunnel`. A link that cannot say is treated as one that does not. */
  supportsLoopback?(): boolean
}

/** A loopback tunnel this computer opened: a byte stream to a port of the other computer's loopback. */
export interface LoopbackClientTunnel {
  stream: Duplex
  /** Resolves with why it ended (`closed` for an ordinary end, `offline`, or the other computer's reason). */
  closed: Promise<TunnelFailure>
  close(): void
}

export interface LoopbackTunnelOptions {
  clock: Clock
  audit: Pick<SqliteBridgeAudit, 'record'>
  /** Why `link`'s device may not have a loopback tunnel here now, or undefined. Read for every open and every change. */
  refusal(link: TunnelLink): TunnelReason | undefined
  perNode?: number
  total?: number
  opensPerMinute?: number
  /** Tunnels this computer keeps open to one other computer at once; more wait. */
  clientPerNode?: number
}

type Role = 'host' | 'client'
type EndReason = TunnelReason | 'session_closed' | 'timeout' | 'cancelled' | 'offline' | 'unsupported'

interface Entry {
  id: string
  role: Role
  link: TunnelLink
  node: NodeId
  port: number
  openedAt: number
  local?: Duplex
  user?: Duplex
  pipe?: TunnelPipe
  opening?: {
    resolve(tunnel: LoopbackClientTunnel): void
    reject(error: TunnelError): void
    timer: ReturnType<typeof setTimeout>
  }
  settle?: (end: TunnelFailure) => void
  release: Array<() => void>
  done: boolean
}

const isLoopbackHost = (value: unknown): value is LoopbackTunnelHost =>
  (LOOPBACK_TUNNEL_HOSTS as readonly unknown[]).includes(value)
const isPort = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65_535

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })

/** Connects to `port` on this computer's loopback, at `host` or else `127.0.0.1` then `::1`. Nothing else is tried. */
function connectLoopback(target: LoopbackTarget, timeoutMs: number): Promise<Socket> {
  const hosts: readonly LoopbackTunnelHost[] = target.host ? [target.host] : LOOPBACK_TUNNEL_HOSTS
  const attempt = (host: LoopbackTunnelHost): Promise<Socket> =>
    new Promise((resolve, reject) => {
      // The address is one of the two loopback literals, checked again here: no name is ever looked up.
      if (!isLoopbackHost(host)) return reject(new Error('not loopback'))
      const socket = tcpConnect({ host, port: target.port })
      const timer = setTimeout(() => fail(new Error('timeout')), timeoutMs)
      timer.unref?.()
      const fail = (error: Error): void => {
        clearTimeout(timer)
        socket.destroy()
        reject(error)
      }
      socket.once('error', fail)
      socket.once('connect', () => {
        clearTimeout(timer)
        socket.removeListener('error', fail)
        socket.on('error', () => {})
        socket.setNoDelay(true)
        resolve(socket)
      })
    })
  return hosts.reduce<Promise<Socket>>(
    (previous, host) => previous.catch(() => attempt(host)),
    Promise.reject(new Error('no far end'))
  )
}

/** Both ends of every loopback tunnel of one profile: those other computers opened here, and those opened from here. */
export class LoopbackTunnels implements SessionTunnelPort {
  private readonly tunnels = new Map<string, Entry>()
  /** Host opens in progress, by id and by device: they count against the limits before anything is awaited. */
  private readonly reserved = new Map<string, NodeId>()
  /** Host opens in progress that their opener closed meanwhile: they open nothing. */
  private readonly cancelled = new Set<string>()
  /** Places to a device granted to opens from here that have not made their tunnel yet. */
  private readonly granted = new Map<NodeId, number>()
  private readonly opens = new Map<NodeId, number[]>()
  private readonly rows = new Map<string, number>()
  /** Opens from here that wait for one of the device's tunnels to end. */
  private readonly waiting = new Map<NodeId, Array<() => void>>()
  private readonly perNode: number
  private readonly total: number
  private readonly opensPerMinute: number
  private readonly clientPerNode: number

  constructor(private readonly options: LoopbackTunnelOptions) {
    this.perNode = options.perNode ?? LOOPBACK_TUNNELS_PER_NODE
    this.total = options.total ?? LOOPBACK_TUNNELS_MAX
    this.opensPerMinute = options.opensPerMinute ?? LOOPBACK_OPENS_PER_MINUTE
    this.clientPerNode = options.clientPerNode ?? LOOPBACK_CLIENT_TUNNELS_PER_NODE
  }

  /** Whether `id` is one of these tunnels (the engine link hands every other message to the editor's). */
  has(id: string): boolean {
    return this.tunnels.has(id) || this.reserved.has(id)
  }

  /** The tunnels that are open, for tests and the audit. */
  list(node?: NodeId): Array<{ id: string; node: NodeId; role: Role; port: number; bytesIn: number; bytesOut: number }> {
    return [...this.tunnels.values()]
      .filter((entry) => !entry.opening && (node === undefined || entry.node === node))
      .map((entry) => ({
        id: entry.id,
        node: entry.node,
        role: entry.role,
        port: entry.port,
        bytesIn: entry.pipe?.received ?? 0,
        bytesOut: entry.pipe?.sent ?? 0
      }))
  }

  // ---------------------------------------------------------------- messages from the peer

  receive(link: TunnelLink, message: TunnelMessage, bytes: Uint8Array | undefined): void {
    try {
      switch (message.t) {
        case 'tunnel.open':
          void this.hostOpen(link, message).catch(() => {
            // Not answered: the caller times out.
          })
          return
        case 'tunnel.opened': {
          const entry = this.tunnels.get(message.tunnel)
          if (entry?.role !== 'client' || entry.link !== link || !entry.opening) return
          // A loopback answer vouches for nothing: one that carries host keys is not this tunnel's.
          if (message.hostKeys !== undefined) this.finish(entry, 'protocol', true)
          else this.activate(entry)
          return
        }
        case 'tunnel.data': {
          const entry = this.tunnels.get(message.tunnel)
          if (entry?.link === link && entry.pipe) entry.pipe.accept(bytes ?? new Uint8Array(0), message.end === true)
          return
        }
        case 'tunnel.credit': {
          const entry = this.tunnels.get(message.tunnel)
          if (entry?.link === link && entry.pipe) entry.pipe.grantReceived(message.bytes)
          return
        }
        case 'tunnel.close': {
          const entry = this.tunnels.get(message.tunnel)
          if (entry?.link === link) this.finish(entry, entry.role === 'host' ? 'closed' : message.reason, false)
          // Closed while its far end is being reached: it opens nothing when the connection comes.
          else if (!entry && this.reserved.get(message.tunnel) === link.peer.node) this.cancelled.add(message.tunnel)
          return
        }
      }
    } catch {
      // Dropped; it never ends the session.
    }
  }

  // ---------------------------------------------------------------- the computer that carries the far end

  private allowOpen(node: NodeId): boolean {
    // Intervals on the monotonic clock: a wall clock set back never stretches a device's minute.
    const now = this.options.clock.monotonic()
    const recent = (this.opens.get(node) ?? []).filter((at) => now - at < OPEN_WINDOW_MS)
    const allowed = recent.length < this.opensPerMinute
    if (allowed) recent.push(now)
    this.opens.set(node, recent)
    return allowed
  }

  private hostCount(node?: NodeId): number {
    let count = 0
    for (const entry of this.tunnels.values())
      if (entry.role === 'host' && (node === undefined || entry.node === node)) count++
    for (const owner of this.reserved.values()) if (node === undefined || owner === node) count++
    return count
  }

  private async hostOpen(link: TunnelLink, message: TunnelOpenMessage): Promise<void> {
    const node = link.peer.node
    const id = message.tunnel
    if (this.tunnels.has(id) || this.reserved.has(id)) return
    const refuse = (reason: TunnelReason): void => {
      if (reason === 'terminal_off' || reason === 'limit')
        this.recordLimited(`refused ${node} ${reason}`, REFUSAL_ROW_WINDOW_MS, { node, method: 'browser.open', outcome: reason, kind: 'refused' })
      this.tell(link, { t: 'tunnel.close', tunnel: id, reason })
    }
    // Checked again past the wire schema: a port, and a loopback address or none. Anything else is not a loopback open.
    if (message.kind !== 'loopback' || !isPort(message.port) || (message.host !== undefined && !isLoopbackHost(message.host)))
      return refuse('protocol')
    const target: LoopbackTarget = { port: message.port, ...(message.host ? { host: message.host } : {}) }
    if (!this.allowOpen(node)) return refuse('rate_limited')
    const gate = this.safeRefusal(link)
    if (gate) return refuse(gate)
    if (this.hostCount(node) >= this.perNode || this.hostCount() >= this.total) return refuse('limit')
    this.reserved.set(id, node)
    let socket: Socket | undefined
    try {
      try {
        socket = await connectLoopback(target, FAR_END_CONNECT_MS)
      } catch {
        return refuse('no_server')
      }
      // The opener closed it meanwhile (the stream is gone): the socket is let go below, and no slot is kept.
      if (this.cancelled.has(id) || link.state() !== 'open') return
      const again = this.safeRefusal(link)
      if (again) return refuse(again)
      const entry: Entry = {
        id,
        role: 'host',
        link,
        node,
        port: target.port,
        openedAt: this.options.clock.now(),
        local: socket,
        release: [],
        done: false
      }
      entry.pipe = this.pipeFor(entry, socket)
      this.reserved.delete(id)
      this.tunnels.set(id, entry)
      socket = undefined
      entry.release.push(link.onClosed(() => this.finish(entry, 'session_closed', false)))
      this.recordLimited(`open ${node} ${target.port}`, OPEN_ROW_WINDOW_MS, {
        node,
        method: 'browser.open',
        outcome: `port ${target.port}`,
        kind: 'change'
      })
      try {
        await link.sendTunnel({ t: 'tunnel.opened', tunnel: id })
      } catch {
        this.finish(entry, 'closed', false)
        return
      }
      if (!entry.done) entry.pipe.start()
    } finally {
      this.reserved.delete(id)
      this.cancelled.delete(id)
      socket?.destroy()
    }
  }

  private recordLimited(
    key: string,
    windowMs: number,
    row: { node: NodeId; method: string; outcome: string; kind: 'refused' | 'change' }
  ): void {
    const now = this.options.clock.monotonic()
    const last = this.rows.get(key)
    if (last !== undefined && now - last < windowMs) return
    if (this.rows.size >= 512) for (const [name, at] of this.rows) if (now - at >= OPEN_ROW_WINDOW_MS) this.rows.delete(name)
    this.rows.set(key, now)
    try {
      this.options.audit.record(row)
    } catch {
      // An audit that cannot be written does not decide the tunnel.
    }
  }

  // ---------------------------------------------------------------- the computer that opens one

  /**
   * Opens a tunnel to `target` on the loopback of the computer at the other end of `link`. Rejects with a `TunnelError`:
   * `unsupported` when that computer's hello did not say `loopback-tunnel` (nothing is sent to it then), `offline`,
   * `timeout`, `cancelled`, or that computer's refusal (`terminal_off`, `no_server`, `blocked`...).
   */
  async open(link: LoopbackLink, target: LoopbackTarget, signal?: AbortSignal): Promise<LoopbackClientTunnel> {
    if (!isPort(target.port) || (target.host !== undefined && !isLoopbackHost(target.host)))
      throw new NetError('bad_request', 'A loopback tunnel names a port and at most a loopback address.')
    if (link.state() !== 'open') throw new TunnelError('offline')
    if (link.supportsLoopback?.() !== true) throw new TunnelError('unsupported')
    if (signal?.aborted) throw new TunnelError('cancelled')
    const node = link.peer.node
    await this.slotFor(node, signal)
    // The place is held from the grant until the tunnel's own entry counts it, or given to the next open.
    const giveBack = (): void => {
      this.release(node)
      this.nextWaiting(node)
    }
    // Aborted while it waited (after the wait let go of its abort listener), or the session went meanwhile.
    if (signal?.aborted) {
      giveBack()
      throw new TunnelError('cancelled')
    }
    if (link.state() !== 'open') {
      giveBack()
      throw new TunnelError('offline')
    }
    const id = randomBytes(16).toString('hex')
    return new Promise<LoopbackClientTunnel>((resolve, reject) => {
      const entry: Entry = {
        id,
        role: 'client',
        link,
        node,
        port: target.port,
        openedAt: this.options.clock.now(),
        release: [],
        done: false
      }
      const timer = setTimeout(() => this.finish(entry, 'timeout', true), TUNNEL_OPEN_TIMEOUT_MS)
      timer.unref?.()
      entry.opening = { resolve, reject, timer }
      this.tunnels.set(id, entry)
      this.release(node)
      if (signal) {
        const abort = (): void => this.finish(entry, 'cancelled', true)
        signal.addEventListener('abort', abort, { once: true })
        entry.release.push(() => signal.removeEventListener('abort', abort))
      }
      entry.release.push(link.onClosed(() => this.finish(entry, 'session_closed', false)))
      const open: TunnelOpenMessage = {
        t: 'tunnel.open',
        tunnel: id,
        kind: 'loopback',
        port: target.port,
        ...(target.host ? { host: target.host } : {})
      }
      this.sendReliably(link, open, () => entry.done).catch((error) =>
        this.finish(entry, error instanceof NetError && error.code === 'rate_limited' ? 'timeout' : 'offline', false)
      )
    })
  }

  private clientCount(node: NodeId): number {
    let count = 0
    for (const entry of this.tunnels.values()) if (entry.role === 'client' && entry.node === node) count++
    return count
  }

  /** Tunnels to `node`, open or being opened, and places granted to opens that have not made theirs yet. */
  private used(node: NodeId): number {
    return this.clientCount(node) + (this.granted.get(node) ?? 0)
  }

  private grant(node: NodeId): void {
    this.granted.set(node, (this.granted.get(node) ?? 0) + 1)
  }

  private release(node: NodeId): void {
    const left = (this.granted.get(node) ?? 1) - 1
    if (left > 0) this.granted.set(node, left)
    else this.granted.delete(node)
  }

  /**
   * Waits until this computer has fewer than `clientPerNode` tunnels to `node`, counting the places already granted, and
   * grants one: the caller holds it until its tunnel's entry counts, or gives it back.
   */
  private slotFor(node: NodeId, signal?: AbortSignal): Promise<void> {
    if (this.used(node) < this.clientPerNode && !this.waiting.get(node)?.length) {
      this.grant(node)
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const queue = this.waiting.get(node) ?? []
      this.waiting.set(node, queue)
      const done = (error?: TunnelError): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        const at = queue.indexOf(take)
        if (at >= 0) queue.splice(at, 1)
        if (!queue.length && this.waiting.get(node) === queue) this.waiting.delete(node)
        if (error) reject(error)
        else resolve()
      }
      const take = (): void => {
        this.grant(node)
        done()
      }
      const onAbort = (): void => done(new TunnelError('cancelled'))
      const timer = setTimeout(() => done(new TunnelError('limit')), TUNNEL_OPEN_TIMEOUT_MS)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      queue.push(take)
    })
  }

  /** A tunnel to `node` ended: the first open that waits for a place takes it. */
  private nextWaiting(node: NodeId): void {
    if (this.used(node) >= this.clientPerNode) return
    this.waiting.get(node)?.[0]?.()
  }

  private activate(entry: Entry): void {
    const opening = entry.opening!
    clearTimeout(opening.timer)
    entry.opening = undefined
    const [user, local] = duplexPair()
    entry.local = local
    entry.user = user
    entry.pipe = this.pipeFor(entry, local)
    entry.pipe.start()
    user.once('close', () => this.finish(entry, 'closed', true))
    const closed = new Promise<TunnelFailure>((resolve) => {
      entry.settle = resolve
    })
    opening.resolve({ stream: user, closed, close: () => this.finish(entry, 'closed', true) })
  }

  // ---------------------------------------------------------------- ending

  /** Ends every tunnel carried here whose device may no longer have one. Returns how many were ended. */
  reconcile(): number {
    let ended = 0
    for (const entry of [...this.tunnels.values()]) {
      if (entry.role !== 'host') continue
      const why = this.safeRefusal(entry.link)
      if (!why) continue
      this.finish(entry, why === 'capability' ? 'access_lost' : why, true)
      ended++
    }
    return ended
  }

  /** Ends every tunnel, both ways. */
  endAll(reason: TunnelReason): number {
    const open = [...this.tunnels.values()]
    for (const entry of open) this.finish(entry, reason, true)
    return open.length
  }

  private safeRefusal(link: TunnelLink): TunnelReason | undefined {
    try {
      return this.options.refusal(link)
    } catch {
      return 'capability'
    }
  }

  private finish(entry: Entry, reason: EndReason, notify: boolean): void {
    if (entry.done) return
    entry.done = true
    if (this.tunnels.get(entry.id) === entry) this.tunnels.delete(entry.id)
    for (const release of entry.release.splice(0)) release()
    const failure: TunnelFailure = reason === 'session_closed' ? 'offline' : reason
    if (entry.opening) {
      clearTimeout(entry.opening.timer)
      entry.opening.reject(new TunnelError(failure))
      entry.opening = undefined
    }
    entry.pipe?.stop()
    entry.local?.destroy()
    entry.user?.destroy()
    if (
      notify &&
      reason !== 'session_closed' &&
      reason !== 'offline' &&
      reason !== 'unsupported' &&
      entry.link.state() === 'open'
    ) {
      const wire: TunnelReason = reason === 'timeout' || reason === 'cancelled' ? 'closed' : reason
      this.tell(entry.link, { t: 'tunnel.close', tunnel: entry.id, reason: wire })
    }
    entry.settle?.(failure)
    if (entry.role === 'client') this.nextWaiting(entry.node)
  }

  private tell(link: TunnelLink, message: TunnelMessage): void {
    void this.sendReliably(link, message).catch(() => {})
  }

  private async sendReliably(link: TunnelLink, message: TunnelMessage, stop: () => boolean = () => false): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await link.sendTunnel(message)
        return
      } catch (error) {
        if (!(error instanceof NetError) || error.code !== 'rate_limited' || attempt >= SEND_PATIENCE_TRIES) throw error
      }
      await sleep(SEND_RETRY_MS)
      if (stop()) return
    }
  }

  private pipeFor(entry: Entry, local: Duplex): TunnelPipe {
    const io: PipeIo = {
      id: entry.id,
      local,
      send: (message, bytes) => entry.link.sendTunnel(message, bytes),
      abort: (reason, notify) => this.finish(entry, reason, notify),
      finished: () => this.finish(entry, 'closed', false)
    }
    return new TunnelPipe(io)
  }
}
