import { NetError } from '../../shared/net/errors'
import type { NodeDelegation, NodeId, Roster } from '../../shared/net'
import type { BridgeNodePolicy } from '../../shared/net/local'
import type { ComputerStatus } from '../../shared/netEngine/computerStatus'
import type { SelfUpdateReport } from '../../shared/updates'
import type { ComputerId } from '../../shared/ref'
import type { NetService } from '../net/NetService'
import type { EngineComputers } from '../netEngine/computers'
import type { BridgeClient } from '../netEngine/session/client'
import type { EngineStream } from '../netEngine/session/transport'
import { accountDevices } from './remote/botReach'
import type { ComputerRef, PairingGone } from './routed/computerErrors'
import type { DeviceNicknames } from './deviceNicknames'
import { SELF_NICKNAME } from './deviceNicknames'
import { deviceNameOf } from './routed/deviceName'
import { isListedComputer } from './routed/listRows'

export type { BridgeClient }

/** One `bridge.nodes` row. v1 rows come from `NetService.nodesView()`; engine rows carry `source: 'engine'`. */
export interface PeerRow {
  alternateRoute?: true
  node: NodeId
  name?: string
  caps: string[]
  kind: string
  policy: BridgeNodePolicy
  self: boolean
  keeper: boolean
  connection: string
  routeHeld: boolean
  revoked: boolean
  state: string
  source?: 'engine'
  /** Its name on the roster or pairing, when a nickname given on this computer shows in `name` instead. */
  realName?: string
  /** What the computer last said of itself; absent until it did, and from one too old to say. */
  version?: string
  platform?: string
  arch?: string
  update?: SelfUpdateReport
  lastSeenAt?: number
  /** Its version is older or newer than this computer's; false when either is unknown. */
  olderThanThis?: boolean
  newerThanThis?: boolean
  /** It follows another update channel (nightly or stable), so neither is simply behind. */
  otherChannel?: boolean
  /** An engine pairing's one status (`docs/plans/online-status.md`); `state` and `lastSeenAt` follow from it. */
  computerStatus?: ComputerStatus
}

/** The engine half of the directory (`NetEngineService`). */
export interface EngineDirectoryPort {
  on(): boolean
  /** The engine's switch is off, or it has started: what it lists is known. */
  settled(): boolean
  rows(): PeerRow[]
  /** Every pairing that serves, as stored: with the engine off too. Undefined when that can't be read. Absent: `rows`. */
  paired?(): NodeId[] | undefined
  alternateRoutes?(eligible: ReadonlySet<NodeId>): ReadonlySet<NodeId>
  /** The join of pairings and the ids their computers proved (`EngineComputers`), the same id on every pairing with one. */
  computers?(): Pick<EngineComputers, 'computerOf' | 'pairingOf'> | undefined
  /** Whether `node` is one of this profile's engine pairings (in any state). */
  isEngine(node: NodeId): boolean
  serving(node: NodeId): boolean
  /** Why the pairing `node` can never serve again; undefined while it may. */
  gone?(node: NodeId): PairingGone | undefined
  /**
   * False while the other computer no longer accepts this one (it removed the pairing, revoked the grant or refused
   * this device), until it connects again.
   */
  accepted?(node: NodeId): boolean
  /**
   * Its last connection was refused for version (pair-with-IP design §5): `there`, it runs the older Mousse;
   * `here`, this computer does. While it is, nothing of it is used: no client, no threads. Undefined otherwise.
   */
  cutOff?(node: NodeId): 'there' | 'here' | undefined
  name(node: NodeId): string | undefined
  client(node: NodeId): BridgeClient
  /** Its one status (`docs/plans/online-status.md`); undefined for no serving pairing. */
  computerStatus?(node: NodeId): ComputerStatus | undefined
  /** Hears each computer whose status changed, or went with its pairing. */
  onComputerStatus?(listener: (node: NodeId) => void): () => void
  /** Hears each computer to which something that stays open waits for a place (`EngineConnection.onFull`). */
  onFull?(listener: (node: NodeId) => void): () => void
  /** Opens one live view of a thread's or bot's browser there (a bulk stream); `peer_offline` when not connected. */
  openBrowserView?(node: NodeId, whose: 'thread' | 'bot'): EngineStream
  online(node: NodeId): boolean
}

/**
 * The other computers Bridge can reach, from v1 (while its networking is on) and from engine pairings, behind one
 * port: who they are, and a client for each.
 */
export class PeerDirectory {
  private readonly listeners = new Set<() => void>()
  constructor(
    private readonly options: {
      net: Pick<
        NetService,
        | 'v1On'
        | 'nodesView'
        | 'runtime'
        | 'session'
      >
      engine(): EngineDirectoryPort | undefined
      /** The names given devices on this computer only; shown in place of their real names everywhere here. */
      nicknames?: Pick<DeviceNicknames, 'get'>
    }
  ) {}

  /** The nickname this computer gave `node` (or itself, for `self`), if any. */
  nicknameOf(node: NodeId | typeof SELF_NICKNAME): string | undefined {
    try {
      return this.options.nicknames?.get(this.nicknameKey(node))
    } catch {
      return undefined
    }
  }
  /** Where `node`'s nickname is kept: this computer's own id is `self`. */
  nicknameKey(node: NodeId | typeof SELF_NICKNAME): NodeId | typeof SELF_NICKNAME {
    if (node === SELF_NICKNAME) return node
    try {
      return this.options.net.runtime().identity.self()?.node === node ? SELF_NICKNAME : node
    } catch {
      return node
    }
  }
  /** A row with its nickname as its name; a `bridge.nodes` row keeps its real name beside it. */
  private named<T extends { node: NodeId; name?: string; self?: boolean }>(row: T): T {
    const nickname = this.nicknameOf(row.self ? SELF_NICKNAME : row.node)
    if (!nickname || nickname === row.name) return row
    return { ...row, name: nickname, ...('caps' in row ? { realName: row.name || 'Another computer' } : {}) }
  }

  /** The engine is on for this profile. */
  engineOn(): boolean {
    return !!this.engine()
  }
  private engine(): EngineDirectoryPort | undefined {
    const engine = this.options.engine()
    return engine?.on() ? engine : undefined
  }

  /** Called when an engine pairing comes online, goes offline or is released. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  changed(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // One listener's failure does not keep the others from hearing.
      }
    }
  }

  /**
   * The owner's other devices: v1's roster (not revoked, not this one) and the engine pairings that are serving, or
   * would be with the engine on. Undefined unless both are known: a device missing from it is gone, never only unread.
   */
  accountDevices(): NodeId[] | undefined {
    const { devices, complete } = this.membership()
    return complete ? devices : undefined
  }

  /**
   * The owner's other devices that can be read now. `complete`: all of them; otherwise (the engine still starting, its
   * pairings or v1's roster unreadable) one that is missing may be one of the owner's all the same.
   */
  membership(): { devices: NodeId[]; complete: boolean } {
    const engine = this.options.engine()
    let v1: NodeId[] | undefined
    try {
      v1 = accountDevices(this.options.net.runtime().identity)
    } catch {
      v1 = undefined
    }
    // Read after v1's, which opens the storage both are kept in.
    const paired = !engine ? [] : engine.paired ? engine.paired() : engine.rows().map((row) => row.node)
    return { devices: [...(v1 ?? []), ...(paired ?? [])], complete: engine?.settled() !== false && v1 !== undefined && paired !== undefined }
  }

  /**
   * Where the computer saved as `node` is now. Pairing again gives a computer a new id here, so one that is not a device
   * any more is looked up by the id it proved: `device` as it was saved, else as its old pairing still tells. `now` is
   * null when it is surely gone, and absent while that can't be known (`membership`).
   */
  whereNow(node: NodeId, device?: string): { now?: NodeId | null; device?: string } {
    const { devices, complete } = this.membership()
    const computers = this.options.engine()?.computers?.()
    const known = computers?.computerOf(node) ?? device
    const now = devices.includes(node) ? node : (known && computers?.pairingOf(known as ComputerId)) || (complete ? null : undefined)
    return { ...(now === undefined ? {} : { now }), ...(known ? { device: known } : {}) }
  }

  /** Whether `node` is connected here: v1's connection table, or an open, ready engine client. */
  connected(node: NodeId): boolean {
    const engine = this.engine()
    if (engine?.isEngine(node)) return engine.online(node)
    try {
      return this.options.net.runtime().connections.connected(node)
    } catch {
      return false
    }
  }

  /** Display only. An alternate route still owns its policy and cached data. */
  alternateRoutes(eligible: ReadonlySet<NodeId>): ReadonlySet<NodeId> {
    return this.engine()?.alternateRoutes?.(eligible) ?? new Set()
  }

  /** The `bridge.nodes` view: v1's rows while v1 is on, then the engine's pairings. */
  async nodes(): Promise<{ nodes: PeerRow[] }> {
    const engine = this.engine()
    if (!this.options.net.v1On() && !engine) throw new NetError('disabled')
    const v1 = this.options.net.v1On()
      ? ((await this.options.net.nodesView()) as { nodes: PeerRow[] }).nodes
      : []
    const rows = engine?.rows() ?? []
    const hidden = this.alternateRoutes(new Set(rows.map(row => row.node)))
    return { nodes: [...v1, ...rows.map(row => hidden.has(row.node) ? { ...row, alternateRoute: true as const } : row)].map((row) => this.named(row)) }
  }

  /**
   * The other computers whose threads are listed: v1 devices of the roster that are not this one, not revoked,
   * connected here and not phones; then the engine pairings that serve and are used from here (a pairing made one way
   * the other way round is `not_used`: nothing of it can be used from this computer). What each may do on this
   * computer (`blocked` included) says nothing about what this one may do there, so it is not read here.
   * `notUsed` keeps those too, for an agent that names one to be told why. `undefined` when v1 is the only source and
   * its roster cannot be read.
   */
  computers(options: { notUsed?: boolean } = {}): ComputerRef[] | undefined {
    const engine = this.engine()
    const v1 = this.options.net.v1On() ? v1Computers(this.options.net) : []
    if (!v1 && !engine) return undefined
    const paired = (engine?.rows() ?? [])
      .filter((row) => row.kind !== 'phone' && (options.notUsed || !this.notUsed(row.node)))
      .map((row) => ({ node: row.node, name: row.name || 'the other computer' }))
    return [...(v1 ?? []), ...paired].map((row) => this.named(row))
  }

  /**
   * The other computers whose bots are listed. Like `computers`, but a roster device that is away stays (its bots are
   * listed offline from their copy), and an engine pairing that no longer accepts this one, or that this one does not
   * use, is left out, so its bots go.
   * `v1Unknown` when v1 is on and its roster can't be read while the engine's pairings are known: the v1 devices are
   * then neither listed nor forgotten. `undefined` when nothing can be known now (the engine still starting, or v1 the
   * only source and its roster unreadable).
   */
  botComputers(): { computers: ComputerRef[]; v1Unknown: boolean } | undefined {
    if (this.options.engine()?.settled() === false) return undefined
    const engine = this.engine()
    const v1 = this.options.net.v1On() ? v1Computers(this.options.net, { away: true }) : []
    if (!v1 && !engine) return undefined
    const paired = (engine?.rows() ?? [])
      .filter((row) => row.kind !== 'phone' && engine!.accepted?.(row.node) !== false && !this.notUsed(row.node))
      .map((row) => ({ node: row.node, name: row.name || 'the other computer' }))
    return { computers: [...(v1 ?? []), ...paired].map((row) => this.named(row)), v1Unknown: !v1 }
  }

  /** Paired one way the other way round: it uses this computer, and this one never calls it (its status `not_used`). */
  private notUsed(node: NodeId): boolean {
    return this.options.engine()?.computerStatus?.(node)?.kind === 'not_used'
  }

  /**
   * What `node` last said it runs (its Mousse version and platform), for agents and bots; undefined when it never said
   * (a device from before it was said, or one of the older networking).
   */
  about(node: NodeId): { version?: string; platform?: string } | undefined {
    const row = this.engine()?.rows().find((each) => each.node === node)
    if (!row?.version) return undefined
    return { version: row.version, ...(row.platform ? { platform: row.platform } : {}) }
  }

  /** The name a person here knows `node` by: its nickname on this computer, else its roster or pairing name. */
  name(node: NodeId, fallback = 'the other computer'): string {
    return this.nicknameOf(node) ?? this.realName(node, fallback)
  }
  /** Its name on the roster or pairing, never the nickname given here. */
  realName(node: NodeId, fallback = 'the other computer'): string {
    const engine = this.options.engine()
    if (engine?.isEngine(node)) return engine.name(node) || fallback
    try {
      return deviceNameOf(this.options.net.runtime().identity, node, fallback)
    } catch {
      return fallback
    }
  }

  has(node: NodeId): boolean {
    return !!this.computers()?.some((row) => row.node === node)
  }

  /** Whether `node` is an engine pairing; the Hub's engine branch and `bridge.hub.*` read it. */
  isEngine(node: NodeId): boolean {
    return !!this.options.engine()?.isEngine(node)
  }

  /** Which computer needs a Mousse update while `node` is cut off for its version; undefined while it is not. */
  cutOff(node: NodeId): 'there' | 'here' | undefined {
    const engine = this.options.engine()
    return engine?.isEngine(node) ? engine.cutOff?.(node) : undefined
  }

  /**
   * One live view of a thread's or a bot's browser on `node`: an engine pairing's alone; `peer_offline` when it is not
   * connected, `incompatible_peer` for a pairing of the older transport, which has no such stream.
   */
  openBrowserView(node: NodeId, whose: 'thread' | 'bot'): EngineStream {
    const engine = this.options.engine()
    if (!engine?.isEngine(node) || !engine.openBrowserView) throw new NetError('incompatible_peer')
    if (!engine.on()) throw new NetError('peer_offline')
    return engine.openBrowserView(node, whose)
  }

  /** A client for calls to `node`; `peer_offline` when none is open. */
  client(node: NodeId): BridgeClient {
    const engine = this.options.engine()
    if (engine?.isEngine(node)) {
      if (!engine.on()) throw new NetError('peer_offline')
      return engine.client(node)
    }
    return this.options.net.session(node)
  }

  /** Whether calls to `node` can go now: an engine pairing's status says online; v1's client is open. */
  online(node: NodeId): boolean {
    const engine = this.options.engine()
    if (engine?.isEngine(node)) return engine.on() && engine.online(node)
    try {
      return this.client(node).state() === 'open'
    } catch {
      return false
    }
  }

  /** An engine pairing's one status; undefined for a v1 device, and while networking is off. */
  status(node: NodeId): ComputerStatus | undefined {
    const engine = this.options.engine()
    return engine?.isEngine(node) && engine.on() ? engine.computerStatus?.(node) : undefined
  }

  /** Hears each engine pairing whose status changed. */
  onStatus(listener: (node: NodeId) => void): () => void {
    return this.options.engine()?.onComputerStatus?.(listener) ?? (() => undefined)
  }

  /** Hears each engine pairing to which something that stays open waits for a place. */
  onFull(listener: (node: NodeId) => void): () => void {
    return this.options.engine()?.onFull?.(listener) ?? (() => undefined)
  }

  /**
   * Settles at the next change of whether `node` can be reached: its status (an engine pairing), v1's connection
   * table, or the list of computers. Settles at once when `signal` aborts. A wait for a computer listens here instead
   * of asking again on a timer.
   */
  nextChange(node: NodeId, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve()
      const offs: Array<() => void> = []
      const done = (): void => {
        for (const off of offs.splice(0)) off()
        signal.removeEventListener('abort', done)
        resolve()
      }
      signal.addEventListener('abort', done, { once: true })
      const engine = this.options.engine()
      const offStatus = engine?.onComputerStatus?.((changed) => {
        if (changed === node) done()
      })
      if (offStatus) offs.push(offStatus)
      try {
        offs.push(this.options.net.runtime().connections.onChange(() => done()))
      } catch {
        // v1 is not running: only the engine's changes tell.
      }
      offs.push(this.onChange(done))
    })
  }

  /** Why an engine pairing can never serve again (paired again under a new id, or ended); undefined while it may. */
  gone(node: NodeId): PairingGone | undefined {
    return this.options.engine()?.gone?.(node)
  }

  /** An engine pairing that is serving (not removing or removed). */
  serving(node: NodeId): boolean {
    return !!this.engine()?.serving(node)
  }

}

/** The v1 half of `computers()`, from the signed roster; with `away`, the devices not connected now too. */
function v1Computers(net: Pick<NetService, 'runtime'>, options: { away?: boolean } = {}): ComputerRef[] | undefined {
  try {
    const rt = net.runtime()
    const identity = rt.identity
    const self = identity.self()
    const root = self && identity.pinnedRootKey(self.user)
    const signed = self && identity.roster(self.user)
    if (!self || !root || !signed) return undefined
    const roster = identity.verifySigned<Roster>(signed, root)
    const latest = new Map<string, NodeDelegation>()
    for (const row of roster.nodes) {
      const found = identity.verifySigned<NodeDelegation>(row, root)
      const known = latest.get(found.subject)
      if (
        !known ||
        found.keyEpoch > known.keyEpoch ||
        (found.keyEpoch === known.keyEpoch && found.issuedAt > known.issuedAt)
      )
        latest.set(found.subject, found)
    }
    return [...latest.values()]
      .filter(
        (found) =>
          found.subject !== self.node &&
          !roster.revoked.some(
            (row) => row.subject === found.subject && row.throughKeyEpoch >= found.keyEpoch
          ) &&
          (options.away || rt.connections.connected(found.subject as NodeId)) &&
          isListedComputer(rt.enrollment.nodeKind(found.subject as NodeId), found.caps)
      )
      .map((found) => ({ node: found.subject as NodeId, name: found.name || 'the other computer' }))
  } catch {
    return undefined
  }
}
