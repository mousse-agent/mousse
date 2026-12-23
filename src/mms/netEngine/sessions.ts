import { NetError } from '../../shared/net/errors'
import { routePriority } from '../../shared/netEngine/verifiedRoutes'
import type { NodeId, StreamId } from '../../shared/net'
import { engineLimits } from './limits'
import { sayRemoved } from './farewell'
import { EngineClient, type EngineClientPort } from './session/client'
import { EngineHost, type EngineHostPort } from './session/host'
import type { EngineConnection, EngineRoute } from './session/transport'

/** Prefer a working LAN path, then a direct address, then a relay. */
export function pathPriority(route?: EngineRoute): number {
  if (route?.kind === 'relay' || route?.class === 'relay_bulk') return routePriority('relay')
  return routePriority(route?.class ?? (route?.kind === 'quic' ? 'quic' : undefined))
}

/** A relay connection's bulk companion: the caller's helper dials it for large streams, and its app never hears of it. */
const isCompanion = (connection: EngineConnection): boolean => connection.route?.class === 'relay_bulk'

/** Whether `companion` is a bulk companion made by the endpoint, and under the grant, `main` was made by and under. */
const belongsTo = (companion: EngineConnection, main: EngineConnection): boolean =>
  isCompanion(companion) &&
  !isCompanion(main) &&
  companion.endpoint !== undefined &&
  companion.endpoint === main.endpoint &&
  companion.grant === main.grant &&
  companion.peer === main.peer

export interface EngineSessionHooks {
  /** Each pairing owns its access exchange even when several share one transport. */
  onPairingPathReady?(connection: EngineConnection): void
  /** A client of this pairing answered `hello` and is the newest one: new calls use it. */
  onClientReady(node: NodeId): void
  /** The last open client of this pairing closed. */
  onClientClosed(node: NodeId): void
  /**
   * An outbound connection is the one in use and nothing waits on an older one any more: the helper is told
   * (`path.reopened`), which makes it current there and closes the older one with `PATH_REPLACED`.
   */
  onPathInUse?(connection: EngineConnection): void
  /** An inbound connection of this pairing came up or closed (whether it can reach this computer). */
  onServingChanged?(node: NodeId): void
  /** An outbound connection of this pairing came up (its hello pending) or a client of it closed: `outbound(node)` may differ. */
  onOutboundChanged?(node: NodeId): void
}

/**
 * The open engine connections of one profile. Serving exists only on inbound connections and calling only on
 * outbound ones (§3.6). `client(node)` is the newest outbound connection that is open and handoff-ready; a
 * closing one clears the slot only while the slot still holds it.
 */
export class EngineSessions {
  private readonly ready = new Map<NodeId, EngineClient>()
  private readonly clients = new Map<NodeId, Set<EngineClient>>()
  private readonly hosts = new Set<EngineHost>()
  /**
   * Inbound connections whose hello failed (or never came): they serve nothing and count as no way in, but their
   * wrappers are still closed with their pairing's (`teardown`, `closeHosts`, `closeAll`), so a pairing that replaces
   * that one can attach the transport again.
   */
  private readonly refusedHosts = new Set<EngineHost>()
  /** What each pairing's app said it understands, in the last hello a client of it heard. */
  private readonly said = new Map<NodeId, string[]>()
  /** Each client's generation: the order its connection came up in, so the newest wins the slot. */
  private readonly generations = new WeakMap<EngineClient, number>()
  private generation = 0
  constructor(
    private readonly options: {
      host: EngineHostPort
      client: EngineClientPort
      name(): string
      hooks: EngineSessionHooks
    }
  ) {}

  /** Takes a connection the helper (or a test link) reports up. Resolves once an outbound one is ready. */
  async attach(connection: EngineConnection): Promise<void> {
    if (connection.direction === 'inbound') {
      // A connection whose hello failed (or never came) serves nothing more: it no longer counts as one the other
      // computer can reach this one on. Its transport stays the helper's; every stream on it is refused.
      const host: EngineHost = new EngineHost(connection, this.options.host, {
        opened: () => {
          if (isCompanion(connection)) return
          for (const other of [...this.hosts]) if (belongsTo(other.connection, connection)) other.follow()
        },
        closed: (reason) => {
          if (!this.hosts.delete(host)) return
          console.warn(`[net] ${connection.peer}: its ${connection.route?.class ?? 'unnamed'} connection serves nothing more (${reason})`)
          this.refusedHosts.add(host)
          this.options.hooks.onServingChanged?.(connection.peer)
        }
      })
      this.hosts.add(host)
      connection.onClose(() => {
        this.hosts.delete(host)
        this.refusedHosts.delete(host)
        this.options.hooks.onServingChanged?.(connection.peer)
      })
      if ([...this.hosts].some((other) => other.ready() && other.connection.isOpen() && belongsTo(connection, other.connection)))
        host.follow()
      this.options.hooks.onServingChanged?.(connection.peer)
      return
    }
    const node = connection.peer
    const client = new EngineClient(connection, this.options.client)
    this.generations.set(client, ++this.generation)
    this.track(client)
    this.options.hooks.onOutboundChanged?.(node)
    const said = await client.hello(this.options.name())
    if (client.state() !== 'open') throw new NetError('peer_offline')
    this.handoffReady.set(client, said)
    // Preparing subscription heads is asynchronous. Re-evaluate preference after the
    // previous handoff commits, so a late completion cannot overwrite a better path.
    const pending = this.handoffs.get(node) ?? Promise.resolve()
    const handoff = pending.catch(() => undefined).then(() => this.select(client))
    this.handoffs.set(node, handoff)
    try {
      await handoff
    } finally {
      if (this.handoffs.get(node) === handoff) this.handoffs.delete(node)
    }
  }

  /** Tells the removed device `connection` goes to that it was removed, over that connection only: whether it heard. */
  sayRemoved(connection: EngineConnection, still: () => boolean, hurry: AbortSignal): Promise<boolean> {
    return sayRemoved(connection, this.options.client, this.options.name(), still, hurry)
  }

  private readonly handoffs = new Map<NodeId, Promise<void>>()
  /** path.reopened retires a physical transport, including every pairing using it.
   * A client enters this map only after its subscriptions have moved and calls drained. */
  private readonly pendingPaths = new Map<NodeId, EngineConnection>()
  private readonly drainedPaths = new WeakSet<EngineConnection>()

  private pathReady(connection: EngineConnection): void {
    this.drainedPaths.add(connection)
    this.pendingPaths.set(connection.peer, connection)
    this.flushPaths()
  }

  private flushPaths(): void {
    for (const [node, path] of this.pendingPaths) {
      if (!path.isOpen() || this.ready.get(node)?.connection !== path) {
        this.pendingPaths.delete(node)
        continue
      }
      const owners = [...this.ready.values()].map(client => client.connection).filter(other =>
        other === path || (path.endpoint && !path.reversed && !other.reversed &&
          other.endpoint === path.endpoint && other.isOpen()))
      if (owners.some(other => other.id !== path.id || !this.drainedPaths.has(other))) continue
      for (const owner of owners) this.pendingPaths.delete(owner.peer)
      this.options.hooks.onPathInUse?.(path)
    }
  }

  private track(client: EngineClient): void {
    const node = client.node
    const held = this.clients.get(node) ?? new Set<EngineClient>()
    held.add(client)
    this.clients.set(node, held)
    // The client's current connection closing (not an old path of a switch) ends it.
    client.onClosed(() => {
      held.delete(client)
      if (this.ready.get(node) !== client) return void this.options.hooks.onOutboundChanged?.(node)
      // A standby only becomes eligible after its hello has succeeded.
      const next = [...held]
        .filter((other) => other.state() === 'open' && this.handoffReady.has(other))
        .sort((a, b) => this.comparePaths(a, b))[0]
      if (next) {
        this.ready.set(node, next)
        this.publishHello(next)
        this.pathReady(next.connection)
      } else {
        this.ready.delete(node)
        this.options.hooks.onClientClosed(node)
        this.flushPaths()
      }
      this.options.hooks.onOutboundChanged?.(node)
    })
  }

  private async select(client: EngineClient): Promise<void> {
    if (client.state() !== 'open') throw new NetError('peer_offline')
    const node = client.node
    const current = this.ready.get(node)
    if (current === client) return
    if (current && current !== client && current.state() === 'open') {
      if (this.comparePaths(current, client) < 0) return
      try {
        await this.switchPath(node, current, client)
      } catch (error) {
        // The old client can close while preparing subscriptions. Its close listener
        // may already have promoted this authenticated candidate. Keep it alive.
        if (this.ready.get(node) === client && client.state() === 'open') return
        this.clients.get(node)?.delete(client)
        throw error
      }
      return
    }
    this.ready.set(node, client)
    this.publishHello(client)
    this.options.hooks.onClientReady(node)
    this.pathReady(client.connection)
  }

  /**
   * The path switch (§3.6) onto a newer outbound connection of a pairing (a renewed path, or one a dial opened
   * while another was up; the helper keeps either waiting until the app says it moved): the client in use moves
   * there once every live subscription has its head on it, and the newer connection's own client is set aside, so
   * whoever holds the client in use keeps it. The old connection stays until the calls running on it are done
   * (or the drain bound passed); then the helper is told the new one is in use and closes the old one with
   * `PATH_REPLACED`. If the newer connection fails before the move, it is dropped and the old one stays.
   */
  private async switchPath(
    node: NodeId,
    current: EngineClient,
    candidate: EngineClient
  ): Promise<void> {
    const limits = engineLimits()
    const old = await current.switchTo(candidate.connection, limits.pathSwitchDeadlineMs)
    // A preference change can cancel the replacement before the helper accepts
    // our acknowledgement. Keep the authenticated fallback until track sees it close.
    const fallback = new EngineClient(old, this.options.client)
    this.generations.set(fallback, this.generationOf(current))
    this.handoffReady.set(fallback, this.handoffReady.get(current)!)
    this.track(fallback)
    this.clients.get(node)?.delete(candidate)
    this.generations.set(current, this.generationOf(candidate))
    this.handoffReady.set(current, this.handoffReady.get(candidate)!)
    this.publishHello(current)
    const next = candidate.connection
    void current.drained(old, limits.pathDrainMs).then(() => {
      if (next.isOpen() && current.connection === next) this.pathReady(next)
    })
  }

  private readonly handoffReady = new WeakMap<EngineClient, Awaited<ReturnType<EngineClient['hello']>>>()
  private publishHello(client: EngineClient): void {
    const said = this.handoffReady.get(client)!
    this.said.set(client.node, said.features)
    this.options.hooks.onPairingPathReady?.(client.connection)
  }
  private comparePaths(a: EngineClient, b: EngineClient): number {
    if (a.connection.selectedPath || b.connection.selectedPath) {
      if (!!a.connection.selectedPath !== !!b.connection.selectedPath) return a.connection.selectedPath ? -1 : 1
      return this.generationOf(b) - this.generationOf(a)
    }
    return pathPriority(a.connection.route) - pathPriority(b.connection.route) ||
      this.generationOf(b) - this.generationOf(a)
  }
  private generationOf(client: EngineClient): number {
    return this.generations.get(client) ?? 0
  }

  client(node: NodeId): EngineClient {
    const client = this.ready.get(node)
    if (!client || client.state() !== 'open') throw new NetError('peer_offline')
    return client
  }

  online(node: NodeId): boolean {
    return this.ready.get(node)?.state() === 'open'
  }

  /** This computer's own connection to `node`: ready for calls, open and saying hello, or none. */
  outbound(node: NodeId): 'ready' | 'opening' | 'down' {
    if (this.online(node)) return 'ready'
    for (const client of this.clients.get(node) ?? []) if (client.state() === 'open') return 'opening'
    return 'down'
  }

  /**
   * Whether the other computer's app said `feature` in the last `hello` this computer's client heard; undefined
   * before any hello answered in this run.
   */
  says(node: NodeId, feature: string): boolean | undefined {
    return this.said.get(node)?.includes(feature)
  }

  /**
   * The route a pairing's connection came up on (`conn.up.route`): this computer's open client first, else the
   * other computer's open connection here. Undefined from a 1.0 helper or with nothing open.
   */
  route(node: NodeId): EngineRoute | undefined {
    return this.inUse(node)?.route
  }

  /** The connection `route` names: this computer's open client's first, else the other computer's open one here. */
  inUse(node: NodeId, direction?: EngineConnection['direction']): EngineConnection | undefined {
    const client = this.ready.get(node)
    if (direction !== 'inbound' && client?.state() === 'open' && client.connection.route) return client.connection
    for (const host of this.hosts)
      if (host.connection.peer === node && host.connection.isOpen() && host.connection.route)
        return host.connection
    return undefined
  }

  /**
   * The routes of every open connection, either way: which relays carry traffic now. `reversed`: the connection rides
   * one dialled the other way (its direction is not the physical one).
   */
  openRoutes(): Array<{ node: NodeId; direction: 'inbound' | 'outbound'; reversed: boolean; route: EngineRoute }> {
    const out: Array<{ node: NodeId; direction: 'inbound' | 'outbound'; reversed: boolean; route: EngineRoute }> = []
    for (const [node, client] of this.ready)
      if (client.state() === 'open' && client.connection.route)
        out.push({
          node,
          direction: client.connection.direction,
          reversed: !!client.connection.reversed,
          route: client.connection.route
        })
    for (const host of this.hosts)
      if (host.connection.isOpen() && host.connection.route)
        out.push({
          node: host.connection.peer,
          direction: host.connection.direction,
          reversed: !!host.connection.reversed,
          route: host.connection.route
        })
    return out
  }

  /**
   * Whether the other computer has a connection open to this one (it can reach this computer); with `grant`, one
   * made with that grant.
   */
  serving(node: NodeId, grant?: string): boolean {
    for (const host of this.hosts)
      if (
        host.connection.peer === node &&
        host.connection.isOpen() &&
        (grant === undefined || host.connection.grant === grant)
      )
        return true
    return false
  }

  /** A record was stored on `stream`: each subscription caught up on it sends it. */
  notify(stream: StreamId): void {
    for (const host of this.hosts) host.notify(stream)
  }
  publishDelta(stream: StreamId, data: unknown, key?: string): void {
    for (const host of this.hosts) host.publishDelta(stream, data, key)
  }
  accessChanged(node?: NodeId): void {
    for (const host of this.hosts)
      if (node === undefined || host.connection.peer === node) host.accessChanged()
  }

  fail(stream: StreamId, code: import('../../shared/net').NetErrorCode): void {
    for (const host of this.hosts) host.fail(stream, code)
  }
  isSubscribed(stream: StreamId, node?: NodeId): boolean {
    for (const host of this.hosts)
      if ((node === undefined || host.connection.peer === node) && host.serves(stream)) return true
    return false
  }
  /** True while a subscription (of `node`, when given) to the stream has not ended, caught up or not. */
  isRead(stream: StreamId, node?: NodeId): boolean {
    for (const host of this.hosts)
      if ((node === undefined || host.connection.peer === node) && host.reads(stream)) return true
    return false
  }
  /** Ends what a pairing's own connections served (its subscriptions here), as a block or a lost right does. */
  endServing(node: NodeId, filter?: (stream: StreamId) => boolean): void {
    for (const host of this.hosts) if (host.connection.peer === node) host.endSubscriptions(filter)
  }

  /** Closes every connection of a pairing (revocation or removal). */
  teardown(node: NodeId, reason: string): void {
    for (const host of [...this.hosts, ...this.refusedHosts])
      if (host.connection.peer === node) {
        host.endSubscriptions()
        host.connection.close(reason)
      }
    for (const client of [...(this.clients.get(node) ?? [])]) client.close(reason)
  }

  /** Closes only what this computer serves to a pairing (one direction removed): its own clients stay. */
  closeHosts(node: NodeId, reason: string): void {
    for (const host of [...this.hosts, ...this.refusedHosts])
      if (host.connection.peer === node) {
        host.endSubscriptions()
        host.connection.close(reason)
      }
  }

  /** Closes only this computer's clients of a pairing (it no longer uses that computer). */
  closeClients(node: NodeId, reason: string): void {
    for (const client of [...(this.clients.get(node) ?? [])]) client.close(reason)
  }

  closeAll(reason: string): void {
    for (const host of [...this.hosts, ...this.refusedHosts]) host.connection.close(reason)
    for (const held of this.clients.values()) for (const client of [...held]) client.close(reason)
  }
}
