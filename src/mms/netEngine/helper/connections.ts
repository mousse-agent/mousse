import { appendFileSync } from 'node:fs'
export const probe = (...what: unknown[]): void => { if (process.env.PROBE_LOG) appendFileSync(process.env.PROBE_LOG, `${new Date().toISOString()} ${what.map((w) => typeof w === 'string' ? w : JSON.stringify(w)).join(' ')}\n`) }
import { NetError } from '../../../shared/net/errors'
import { remoteCallWait } from '../../diagnostics/remoteCallTiming'
import { logBusy } from '../../log/busy'
import type { NodeId } from '../../../shared/net'
import { ROUTED_LARGE_READS, THREAD_VIEW_STREAM_METHOD, routedNetMethod } from '../../../shared/bridge/routed'
import { relayDestination } from '../../../shared/netEngine/routes'
import { engineLimits } from '../limits'
import {
  ENGINE_LABELS,
  GRANT_ROLE,
  isBotLabel,
  isControlLabel,
  REFUSED_HERE,
  type EngineConnection,
  type EngineRoute,
  type EngineLabel,
  type EngineStream
} from '../session/transport'
import { helperCode, type AppChannel, type HandleSink, type StreamClass } from './appChannel'
import { ENGINE_FEATURES, type EngineFeature, type NetEngineDevice, type NetEngineRelayKind } from '../../../shared/netEngine/local'

/**
 * The class a stream travels in (§3.2): bulk for blobs, staged writes, the large reads, a bot's browser pictures (which
 * the helper counts as bulk whatever it is told), a thread's (`THREAD_VIEW_STREAM_METHOD`) and loopback tunnels, else
 * interactive.
 */
export function classOf(label: EngineLabel, method?: string): StreamClass {
  if (label === 'mousse.blob' || label === 'mousse.put' || label === 'mousse.botview') return 'bulk'
  if (label === 'mousse.tunnel' && method === 'loopback') return 'bulk'
  if (label === 'mousse.rpc' && method && (LARGE.has(method) || method === THREAD_VIEW_STREAM_METHOD)) return 'bulk'
  return 'interactive'
}
const LARGE = new Set(ROUTED_LARGE_READS.map(routedNetMethod))

type Event = { kind: 'data'; bytes: Uint8Array } | { kind: 'end'; reason?: string }

/** One stream of a helper connection, by its handle (or before the helper has named one). */
class HelperStream implements EngineStream {
  private handle?: number
  private readonly early: Array<{ bytes: Uint8Array; fin: boolean }> = []
  private readonly dataListeners: Array<(bytes: Uint8Array) => void> = []
  private readonly endListeners: Array<(reason?: string) => void> = []
  private readonly held: Event[] = []
  /** Bytes written before the helper named the stream. */
  private earlyBytes = 0
  /** Producers waiting for the helper to name the stream (or for it to end first). */
  private readonly boundWaiters: Array<() => void> = []
  /** Whether this computer may still write on its half (false after local end/reset, peer reset, fail or drop). */
  private writable = true
  /** Whether the peer's end (FIN or reset) has been delivered to listeners. */
  private ended = false
  /** Whether the peer's half is known to be over (peer FIN/reset, or local reset/fail/drop). */
  private readEnded = false
  /** Whether `stream.open` is currently in flight to the helper. */
  private opening = false
  /** Whether `gone` has already been called for this stream. */
  private released = false
  /**
   * Why this side ended the stream before the helper named it (`conn.down` or a reset): the handle that arrives
   * later is reset at once, so it never holds credit for a stream nobody reads.
   */
  private cancelled?: string
  constructor(
    readonly label: EngineLabel,
    readonly cls: StreamClass,
    private readonly channel: AppChannel,
    private readonly gone: () => void,
    readonly role?: string
  ) {}
  /** A person's answer (`isUserActionMethod`), set when this computer opens it: it may take the answers' places. */
  userAction = false
  /** The other side reset it, with its reason; heard after its reader (`HelperConnection.onRevoked`). */
  onReset?: (code: string) => void

  /** Marks that `stream.open` has been sent to the helper and holds a slot until it settles. */
  markOpening(): void {
    this.opening = true
  }

  /** The sink the channel delivers this stream's bytes to. */
  readonly sink: HandleSink = {
    data: (bytes, fin) => {
      if (bytes.byteLength) this.deliver({ kind: 'data', bytes })
      if (fin) this.deliver({ kind: 'end' })
    },
    reset: (code) => {
      this.writable = false
      this.deliver({ kind: 'end', reason: code })
      this.onReset?.(code)
    }
  }

  /** The helper named the stream: what was written before goes out now. */
  bound(handle: number): void {
    this.opening = false
    this.handle = handle
    this.earlyBytes = 0
    if (this.cancelled !== undefined) {
      this.channel.reset(handle, this.cancelled)
      this.wakeBound()
      this.releaseIfDone()
      return
    }
    for (const write of this.early.splice(0)) this.channel.send(handle, write.bytes, write.fin)
    this.wakeBound()
    this.releaseIfDone()
  }
  /** The stream never opened. */
  failed(reason: string): void {
    this.opening = false
    this.writable = false
    this.readEnded = true
    this.early.length = 0
    this.wakeBound()
    this.deliver({ kind: 'end', reason })
    this.releaseIfDone()
  }
  /**
   * The helper ended the stream with its connection (`conn.down`): its handle is released here (its credit, its
   * queue, its producers' waits) and its reader sees the end.
   */
  dropped(reason: string): void {
    this.opening = false
    this.writable = false
    this.readEnded = true
    this.early.length = 0
    if (this.handle !== undefined) this.channel.release(this.handle)
    else this.cancelled = reason
    this.wakeBound()
    this.deliver({ kind: 'end', reason })
    this.releaseIfDone()
  }

  write(bytes: Uint8Array): void {
    if (!this.writable) throw new NetError('peer_offline')
    try {
      if (this.handle !== undefined) return this.channel.send(this.handle, bytes)
      if (this.earlyBytes + bytes.byteLength > engineLimits().appStreamQueueMaxBytes)
        throw new NetError('too_large', 'The stream has too much waiting for the helper.')
      this.earlyBytes += bytes.byteLength
      this.early.push({ bytes: Uint8Array.from(bytes), fin: false })
    } catch (error) {
      if (error instanceof NetError && error.code === 'too_large') this.reset('too_large')
      throw error
    }
  }
  /** Settles once a producer may write more: the stream's queue has room, or the stream is gone. */
  async ready(): Promise<void> {
    if (this.handle === undefined && this.writable)
      await new Promise<void>((resolve) => this.boundWaiters.push(resolve))
    if (this.handle !== undefined && this.writable) await this.channel.whenRoom(this.handle)
  }
  private wakeBound(): void {
    for (const wake of this.boundWaiters.splice(0)) wake()
  }
  /** Its reader takes no more for now: the helper gets no more credit for it until `resume`. */
  pause(): void {
    if (this.handle !== undefined) this.channel.pauseReceiving(this.handle)
  }
  resume(): void {
    if (this.handle !== undefined) this.channel.resumeReceiving(this.handle)
  }
  end(): void {
    if (!this.writable) return
    this.writable = false
    if (this.handle === undefined) this.early.push({ bytes: new Uint8Array(0), fin: true })
    else this.channel.send(this.handle, new Uint8Array(0), true)
    this.releaseIfDone()
  }
  reset(reason = 'reset'): void {
    const wasOpen = this.writable || !this.readEnded
    this.writable = false
    this.readEnded = true
    if (this.handle === undefined) this.cancelled = reason
    else if (wasOpen && this.cancelled === undefined) {
      this.cancelled = reason
      this.channel.reset(this.handle, reason)
    }
    this.early.length = 0
    this.wakeBound()
    this.deliver({ kind: 'end', reason })
    this.releaseIfDone()
  }
  onData(listener: (bytes: Uint8Array) => void): void {
    this.dataListeners.push(listener)
    this.flush()
  }
  onEnd(listener: (reason?: string) => void): void {
    this.endListeners.push(listener)
    this.flush()
  }

  private deliver(event: Event): void {
    if (this.ended) return
    this.held.push(event)
    this.flush()
  }
  private flush(): void {
    if (!this.dataListeners.length && !this.endListeners.length) return
    while (this.held.length && !this.ended) {
      const event = this.held.shift()!
      if (event.kind === 'data') for (const listener of this.dataListeners) listener(event.bytes)
      else {
        this.ended = true
        this.readEnded = true
        // A peer reset ends both halves; a clean peer FIN leaves our write half open so we can send our FIN.
        if (event.reason !== undefined) this.writable = false
        for (const listener of this.endListeners) listener(event.reason)
        this.releaseIfDone()
      }
    }
  }
  private releaseIfDone(): void {
    if (this.released || this.opening || this.writable || !this.readEnded) return
    this.released = true
    this.gone()
  }
}

/**
 * Streams that stay open as long as they are read: a live view (a thread, a terminal, the lists, a bot's chat), a
 * browser's picture or a tunnel. On their own they could take every place of a connection and leave none for a call, so
 * they never take the last `appCallReserve` places (`SlotPool.hasRoom`).
 */
const LONG_LIVED: ReadonlySet<EngineLabel> = new Set(['mousse.sub', 'mousse.tunnel', 'mousse.botsub', 'mousse.botview'])

/**
 * A person's answer to an approval or a question, or its dismissal, sent to the computer that asked: places of their
 * own (`appUserActionReserve`) and the front of the line, so a click never waits behind reads and subscriptions.
 */
const USER_ACTION_METHODS: ReadonlySet<string> = new Set(
  ['orchestrator.answerQuestions', 'orchestrator.dismissQuestions'].map(routedNetMethod)
)
export const isUserActionMethod = (method: string | undefined): boolean => method !== undefined && USER_ACTION_METHODS.has(method)

/** The places of one pool of a connection: the thread labels', the bot labels' (`isBotLabel`) or the control labels' (`isControlLabel`). */
class SlotPool {
  live = 0
  /** Of `live`, the long-lived streams (`LONG_LIVED`). */
  lasting = 0
  readonly started = new Set<HelperStream>()
  readonly waiting: Array<{ stream: HelperStream; start: () => void }> = []
  constructor(
    private readonly cap: () => number,
    /** Places only calls may take: long-lived streams stop short of them. At most a quarter of the places. */
    private readonly reserve: () => number = () => 0,
    /** Places only a person's answer may take (`isUserActionMethod`): every other stream stops short of them. */
    private readonly userReserve: () => number = () => 0
  ) {}
  /**
   * Whether `stream` may take a place now. `incoming`: the other computer opened it, and decided itself which of its
   * calls may use the places kept for answers, so only the long-lived share is held back from it.
   */
  hasRoom(stream: { label: EngineLabel; userAction: boolean }, incoming = false): boolean {
    if (this.live >= this.cap()) return false
    if (!stream.userAction && !incoming && this.live >= this.callCap()) return false
    return !LONG_LIVED.has(stream.label) || this.lasting < this.lastingCap()
  }
  /** The places streams other than a person's answers may take: all but the answers' reserve, at most an eighth. */
  callCap(): number {
    const cap = this.cap()
    return cap - Math.min(this.userReserve(), Math.floor(cap / 8))
  }
  /** The places long-lived streams may take: all but the reserve, which a connection with few places keeps small. */
  lastingCap(): number {
    const cap = this.cap()
    return Math.min(this.callCap(), cap - Math.min(this.reserve(), Math.floor(cap / 4)))
  }
  /** Joins the line: a person's answer goes ahead of everything but the answers already waiting. */
  enqueue(stream: HelperStream, start: () => void): void {
    const at = stream.userAction ? this.waiting.findIndex((entry) => !entry.stream.userAction) : -1
    this.waiting.splice(at < 0 ? this.waiting.length : at, 0, { stream, start })
  }
}

/**
 * Shared stream-slot accounting for one physical helper connection (`STREAMS_PER_CONNECTION` counts both directions
 * together, so a both-ways connection and its reverse view share one slot pool). The bot labels have places of their
 * own (`botStreamsPerConnection`), as the helper keeps them: a bot open never waits behind thread opens, and a thread
 * stream never takes a bot place. So does `mousse.hello` (`controlStreamsPerConnection`): its access
 * exchange stays open as long as the connection, and never holds one of the places calls need.
 */
class ConnectionSlots {
  private readonly app = new SlotPool(
    () => engineLimits().appStreamsPerConnection,
    () => engineLimits().appCallReserve,
    () => engineLimits().appUserActionReserve
  )
  private readonly bot = new SlotPool(
    () => engineLimits().botStreamsPerConnection,
    () => engineLimits().appCallReserve
  )
  private readonly control = new SlotPool(() => engineLimits().controlStreamsPerConnection)
  private pool(label: EngineLabel): SlotPool {
    return isBotLabel(label) ? this.bot : isControlLabel(label) ? this.control : this.app
  }

  hasRoom(stream: { label: EngineLabel; userAction: boolean }, incoming = false): boolean {
    return this.pool(stream.label).hasRoom(stream, incoming)
  }
  /** The limit a label's places are counted against, its value and how many are held and waiting now, for a log line. */
  describe(label: EngineLabel): string {
    const pool = this.pool(label)
    const limit = isBotLabel(label)
      ? 'botStreamsPerConnection'
      : isControlLabel(label)
        ? 'controlStreamsPerConnection'
        : 'appStreamsPerConnection'
    const value = engineLimits()[limit]
    const lasting = LONG_LIVED.has(label) ? `, ${pool.lasting} of ${pool.lastingCap()} long-lived (appCallReserve)` : ''
    const calls = pool.callCap() < value ? `, ${pool.callCap()} for calls (appUserActionReserve)` : ''
    return `${limit} ${value}: ${pool.live} held${lasting}${calls}, ${pool.waiting.length} waiting`
  }
  admit(stream: HelperStream): void {
    const pool = this.pool(stream.label)
    pool.started.add(stream)
    pool.live += 1
    if (LONG_LIVED.has(stream.label)) pool.lasting += 1
  }
  enqueue(stream: HelperStream, start: () => void): void {
    this.pool(stream.label).enqueue(stream, start)
  }
  /** Takes a stream that still waits for a place out of the line; false when it has a place already or is gone. */
  withdraw(stream: HelperStream): boolean {
    const waiting = this.pool(stream.label).waiting
    const at = waiting.findIndex((entry) => entry.stream === stream)
    if (at < 0) return false
    waiting.splice(at, 1)
    return true
  }
  release(stream: HelperStream): void {
    const pool = this.pool(stream.label)
    if (!pool.started.delete(stream)) {
      const at = pool.waiting.findIndex((entry) => entry.stream === stream)
      if (at >= 0) pool.waiting.splice(at, 1)
      return
    }
    pool.live = Math.max(0, pool.live - 1)
    if (LONG_LIVED.has(stream.label)) pool.lasting = Math.max(0, pool.lasting - 1)
    // The first one waiting that the freed place may take: a call may take any, a long-lived stream not a reserved one,
    // and only a person's answer one of the answers' places. Answers wait at the front.
    const at = pool.waiting.findIndex((entry) => pool.hasRoom(entry.stream))
    if (at >= 0) pool.waiting.splice(at, 1)[0]!.start()
  }
  clearWaitingFor(streams: Set<HelperStream>): void {
    for (const pool of [this.app, this.bot, this.control])
      for (let i = pool.waiting.length - 1; i >= 0; i -= 1) {
        if (streams.has(pool.waiting[i]!.stream)) pool.waiting.splice(i, 1)
      }
  }
}

/** One connection the helper reported up (`conn.up`), as the engine session uses it. */
export class HelperConnection implements EngineConnection {
  selectedPath = false
  private readonly streamListeners: Array<(stream: EngineStream) => void> = []
  private readonly closeListeners: Array<(reason: string) => void> = []
  private readonly early: EngineStream[] = []
  /** Every stream of this connection not ended yet, to release when the connection goes down. */
  private readonly streams = new Set<HelperStream>()
  private open_ = true
  readonly id: string
  /** Shared with the reverse direction on a both-ways connection (`conn.up {both}`). */
  readonly slots: ConnectionSlots
  /** A stream opened here ended because the grant it was served under is gone (`EngineHelper.grantGone`). */
  onRevoked?: () => void
  constructor(
    private readonly channel: AppChannel,
    /** The helper's number for the connection: per spawn, never reused. */
    readonly conn: number,
    readonly peer: NodeId,
    readonly direction: 'inbound' | 'outbound',
    readonly grant?: string,
    readonly endpoint?: string,
    /** The authenticated grant role in this direction, as the helper reports it. */
    readonly role?: string,
    /** The route it runs over (`conn.up.route`, protocol 1.1). */
    readonly route?: EngineRoute,
    /** The other way of a both-ways connection (`EngineConnection.reversed`). */
    readonly reversed?: boolean,
    slots?: ConnectionSlots
  ) {
    this.id = String(conn)
    this.slots = slots ?? new ConnectionSlots()
  }

  open(label: EngineLabel, method?: string): EngineStream {
    probe('open', 'conn', this.conn, this.direction, 'to', String(this.endpoint).slice(0, 8), label, method ?? '')
    if (!this.open_) throw new NetError('peer_offline')
    // The wait for a place on this side, if there is one: it ends with the place, a refusal or the stream itself.
    let placed: (() => void) | undefined
    const stream: HelperStream = new HelperStream(label, classOf(label, method), this.channel, () => {
      placed?.()
      this.released(stream)
    })
    stream.userAction = isUserActionMethod(method)
    stream.onReset = (code) => {
      if (code === 'grant_revoked') this.onRevoked?.()
    }
    this.streams.add(stream)
    const start = (): void => {
      if (!this.open_) return stream.failed('peer_offline')
      this.slots.admit(stream)
      stream.markOpening()
      this.channel
        .openStream(this.conn, label, stream.cls, stream.sink)
        .then((handle) => {
          stream.bound(handle)
          if (!this.open_) stream.reset('peer_offline')
        })
        // The helper has no place for it while the connection is fine: as with no place here, it is tried again, then busy.
        .catch((error) => stream.failed(helperCode(error) === 'stream_limit' ? REFUSED_HERE : error instanceof NetError ? error.code : 'peer_offline'))
    }
    if (this.slots.hasRoom(stream)) start()
    else {
      // No place on this side: it waits for one only as long as an open the other side refuses waits for room there
      // (`refusedStreamWaitMs`), then ends refused, as that one does. A place only a stream of the same caller holds
      // (a thread's subscription, while the snapshot it serves makes its call) may never come free.
      const timer = setTimeout(() => {
        if (!this.slots.withdraw(stream)) return
        logBusy(
          `here:${this.peer}:${label}`,
          `no stream place on this computer for ${label}${method ? ` ${method}` : ''} to ${this.peer} after ${engineLimits().refusedStreamWaitMs} ms (${this.slots.describe(label)})`
        )
        stream.failed(REFUSED_HERE)
      }, engineLimits().refusedStreamWaitMs)
      timer.unref?.()
      placed = remoteCallWait('placeHere')
      this.slots.enqueue(stream, () => {
        clearTimeout(timer)
        placed?.()
        start()
      })
    }
    return stream
  }

  /** A stream the other side opened (`stream.incoming`), accepted, with the role of the grant it is served under. */
  incoming(handle: number, label: EngineLabel, cls: StreamClass, role?: string): void {
    if (!this.open_ || !this.slots.hasRoom({ label, userAction: false }, true)) {
      if (this.open_)
        logBusy(
          `there:${this.peer}:${label}`,
          `refused a ${label} stream from ${this.peer}: no stream place on this computer (${this.slots.describe(label)})`
        )
      this.channel.reset(handle, 'refused')
      return
    }
    const stream: HelperStream = new HelperStream(label, cls, this.channel, () => this.released(stream), role)
    this.slots.admit(stream)
    this.streams.add(stream)
    this.channel.bind(handle, cls, stream.sink)
    stream.bound(handle)
    void this.channel
      .request('stream.accept', { handle })
      // Refused here (the control queue is full) or by the helper: the handle and its credit go, both ways.
      .catch((error) => stream.reset(error instanceof NetError ? error.code : 'peer_offline'))
    if (this.streamListeners.length) for (const listener of this.streamListeners) listener(stream)
    else this.early.push(stream)
  }

  onStream(listener: (stream: EngineStream) => void): void {
    this.streamListeners.push(listener)
    for (const stream of this.early.splice(0)) listener(stream)
  }
  onClose(listener: (reason: string) => void): void {
    if (!this.open_) listener('closed')
    else this.closeListeners.push(listener)
  }
  /** Ends this side's use of the connection: its streams reset. The helper closes the connection itself. */
  close(reason: string): void {
    if (!this.open_) return
    this.open_ = false
    this.slots.clearWaitingFor(this.streams)
    for (const listener of this.closeListeners.splice(0)) listener(reason)
  }
  /**
   * The helper closed the connection (`conn.down`), and every stream on it with it: each is released here and its
   * reader sees the end.
   */
  down(reason: string): void {
    this.close(reason)
    for (const stream of [...this.streams]) stream.dropped(reason)
    this.streams.clear()
  }
  /** This side stops using the connection's streams while the helper keeps it up (it is attached again). */
  resetStreams(reason: string): void {
    for (const stream of [...this.streams]) stream.reset(reason)
    this.streams.clear()
  }
  isOpen(): boolean {
    return this.open_ && this.channel.isOpen()
  }

  private released(stream: HelperStream): void {
    this.streams.delete(stream)
    this.slots.release(stream)
  }
}

/** The pairing a helper identity belongs to, and the grant it holds on this computer. */
export interface HelperPeers {
  hasAlternates?(identity: string): boolean
  /** `uses`: this computer uses that one (false for a pairing that only lets it in here); unset reads as true. */
  byIdentity(
    identity: string, grant?: string, requested?: NodeId
  ): { node: NodeId; grant: string; endpoint: string; uses?: boolean } | undefined
}

/**
 * The app's view of its helper: the connections it reports up and down, the streams on them, dials, pairing
 * requests and whether networking is paused. Every connection that comes up for a known pairing goes to `attach`;
 * one for an identity not recorded yet (the connection a `join` brings up comes before its reply) waits until
 * `claim`. When the helper exits, every connection closes.
 */
export class EngineHelper {
  private readonly connections = new Map<number, HelperConnection>()
  /**
   * The other way of each connection that carries calls both ways (`conn.up {both}`, wire minor 3), by the helper's
   * number: on a connection this computer dialled, the other computer's calls, served under this computer's grant
   * for it (`stream.incoming {grant}`); on one it was dialled on, this computer's calls to the dialler.
   */
  private readonly reverse = new Map<number, HelperConnection>()
  /** The `conn.up` of each connection the helper holds up, by its number, until its `conn.down`. */
  private readonly ups = new Map<number, Record<string, unknown>>()
  /** The call back being tried on each inbound connection (`served`), by its number: whether it went through. */
  private readonly trying = new Map<number, Promise<boolean>>()
  /** Connections up for an identity with no pairing here yet, by the helper's number. */
  private readonly pendingStreams = new Map<number, Record<string, unknown>[]>()
  private readonly unclaimed = new Map<number, Record<string, unknown>>()
  /** A dial reply and conn.up may arrive in either order. Only the connection number binds them. */
  private readonly dialing = new Map<string, number>()
  private readonly requested = new Map<number, { identity: string; node: NodeId; selected?: boolean }>()
  private readonly awaitingDial = new Set<number>()
  /** Outbound sessions on a reused transport share stream credit, never grant state. */
  private readonly sharedClients = new Map<number, Map<NodeId, HelperConnection>>()
  /** Live outbound connections whose app-level attach failed while the helper still holds them up. */
  private readonly attachRetries = new Map<number, { timer: ReturnType<typeof setTimeout>; failures: number }>()
  private readonly pausedListeners: Array<(reason: string | undefined) => void> = []
  /** Why networking is paused (a removal not saved yet), while it is. */
  paused?: string
  /** What the helper said of itself in `hello` (`identity`, `device`, `port`, `routes`, `build`). */
  info: Record<string, any> = {}
  constructor(
    readonly channel: AppChannel,
    private readonly options: {
      peers: HelperPeers
      attach(connection: EngineConnection): Promise<void>
      name(): string
      /** The profile the endpoint belongs to: a helper started on another profile's endpoint refuses `hello`. */
      profile?(): string
    }
  ) {
    channel.onEvent((event) => this.event(event))
    channel.onClose((reason) => {
      for (const connection of [...this.connections.values(), ...this.reverse.values()])
        connection.close(reason)
      this.connections.clear()
      for (const clients of this.sharedClients.values()) for (const client of clients.values()) client.down(reason)
      this.sharedClients.clear()
      this.reverse.clear()
      this.unclaimed.clear()
      this.pendingStreams.clear()
      this.ups.clear()
      this.awaitingDial.clear()
      this.requested.clear()
      this.dialing.clear()
      this.trying.clear()
      for (const entry of this.attachRetries.values()) clearTimeout(entry.timer)
      this.attachRetries.clear()
    })
  }

  /**
   * The helper's `hello` with this computer's name and profile; answers what it said of itself. Protocol 1.2 (pairing
   * flow §1): the helper refuses a lower one, and lists in `features` only what depends on how it runs. The app says it
   * takes streams of grants whose role is not `owner` (`grant-roles`): a helper hands those only to an app that said
   * so (§8.4). The helper connects as soon as it starts, also before it answers. Its events wait for the answer:
   * greeting the computer at the other end needs this one's identity, and a greeting without it is refused for as long
   * as that connection lasts.
   */
  async hello(): Promise<Record<string, unknown>> {
    const profile = this.options.profile?.()
    const release = this.channel.holdEvents()
    return this.channel.request(
      'hello',
      {
        proto: [1, 2],
        features: ['grant-roles'],
        name: this.options.name(),
        ...(profile ? { profile } : {})
      },
      undefined,
      (answer) => {
        this.info = answer
        this.setPaused(typeof answer.paused === 'string' ? answer.paused : undefined)
        release()
      }
    )
  }

  /**
   * Asks the helper to connect to a pairing; its `conn.up` attaches the connection. A connection the helper holds
   * up already (`already`) whose use here ended (its hello was refused) is attached again.
   */
  async dial(
    identity: string,
    node?: NodeId,
    target?: { way: 'lan' | 'direct' | 'relay'; address?: string; destination?: string } | 'automatic'
  ): Promise<{ conn?: number; already: boolean }> {
    if (target) {
      const peer = node && this.options.peers.byIdentity(identity, undefined, node)
      if (!peer || peer.node !== node || peer.uses === false) throw new NetError('peer_offline')
    } else if (node && this.options.peers.hasAlternates?.(identity) === false) node = undefined
    // A connection the other computer dialled that carries calls both ways is this computer's way to it: no dial back.
    const both = target ? undefined : this.callBack(identity, node)
    if (both !== undefined) return { conn: both, already: true }
    if (node) this.dialing.set(identity, (this.dialing.get(identity) ?? 0) + 1)
    let answer
    try {
      answer = target && target !== 'automatic'
        ? await this.channel.request('path.try', { ...target, identity, activate: true })
        : await this.channel.request('dial', { identity })
      if (node && typeof answer.conn === 'number') {
        const connection = this.connections.get(answer.conn)
        if (connection?.isOpen()) await this.shareOutbound(connection, identity, node)
        else this.requested.set(answer.conn, { identity, node, selected: !!target && target !== 'automatic' })
      }
    } finally {
      if (node) {
        const remaining = (this.dialing.get(identity) ?? 1) - 1
        if (remaining) this.dialing.set(identity, remaining)
        else this.dialing.delete(identity)
        for (const conn of this.awaitingDial) {
          const event = this.ups.get(conn)
          if (event?.identity !== identity || (remaining && !this.requested.has(conn))) continue
          this.awaitingDial.delete(conn)
          this.claimConn(conn, event, event)
        }
      }
    }
    this.reattach(identity)
    return {
      ...(typeof answer.conn === 'number' ? { conn: answer.conn } : {}),
      already: answer.already === true
    }
  }

  private async shareOutbound(transport: HelperConnection, identity: string, node: NodeId): Promise<void> {
    if (transport.endpoint !== identity || transport.direction !== 'outbound') throw new NetError('peer_offline')
    if (transport.peer === node) return
    const peer = this.options.peers.byIdentity(identity, undefined, node)
    if (!peer || peer.node !== node || peer.uses === false) throw new NetError('peer_offline')
    const clients = this.sharedClients.get(transport.conn) ?? new Map<NodeId, HelperConnection>()
    if (clients.get(node)?.isOpen()) return
    const client = new HelperConnection(this.channel, transport.conn, node, 'outbound', undefined,
      identity, transport.role, transport.route, false, transport.slots)
    client.selectedPath = transport.selectedPath
    clients.set(node, client)
    this.sharedClients.set(transport.conn, clients)
    try {
      await this.options.attach(client)
    } catch (error) {
      client.close('refused')
      client.resetStreams('refused')
      throw error
    }
  }

  /**
   * Attaches again each outbound connection to `identity` the helper still holds up but whose use here ended (a
   * `mousse.hello` the other computer refused before it recorded the pairing). `inbound`: its inbound ones too (a newer
   * ceremony replaced the pairing they were attached to, and they belong to the new row now).
   */
  reattach(identity: string, inbound = false): void {
    for (const [conn, event] of [...this.ups]) {
      if (event.identity !== identity || (!inbound && event.dir !== 'out') || this.unclaimed.has(conn) || this.awaitingDial.has(conn)) continue
      const connection = this.connections.get(conn)
      if (connection?.isOpen()) continue
      connection?.resetStreams('cancelled')
      this.connections.delete(conn)
      this.up(event)
    }
  }

  /**
   * This computer's calls to `identity` over a connection it was dialled on that carries calls both ways: attached
   * (again, when its use ended, as a hello the other computer refused before it granted this computer). Answers that
   * connection's number, or undefined without one. The helper says `both` only once the caller's HELLO agreed it.
   */
  callBack(identity: string, node?: NodeId): number | undefined {
    if (this.options.peers.byIdentity(identity, undefined, node)?.uses === false) return undefined
    for (const [conn, event] of this.ups) {
      if (event.identity !== identity || event.dir !== 'in' || !callsBack(event)) continue
      const inbound = this.connections.get(conn)
      if (!inbound?.isOpen() || (node && inbound.peer !== node)) continue
      if (!this.reverse.get(conn)?.isOpen()) this.attachReverse(conn, event, 'outbound')
      return conn
    }
    return undefined
  }

  /**
   * Calls `identity` back once on a connection it dialled here, whether or not this computer uses it yet: true once
   * that computer served the call (its hello answered, so it holds a live grant for this one), false otherwise.
   */
  async served(identity: string, node?: NodeId): Promise<boolean> {
    for (const [conn, event] of [...this.ups]) {
      if (event.identity !== identity || event.dir !== 'in' || !callsBack(event)) continue
      const incoming = this.connections.get(conn)
      if (!incoming?.isOpen() || (node && incoming.peer !== node)) continue
      if (await this.tryCallBack(conn, event)) return true
    }
    return false
  }

  /** Calls the caller back on inbound connection `conn` once (one try at a time): whether it went through. */
  private tryCallBack(conn: number, event: Record<string, unknown>): Promise<boolean> {
    const running = this.trying.get(conn)
    if (running) return running
    const tried = new Promise<boolean>((resolve) => {
      if (!this.attachReverse(conn, event, 'outbound', undefined, resolve)) resolve(false)
    }).then((through) => {
      this.trying.delete(conn)
      return through
    })
    this.trying.set(conn, tried)
    return tried
  }

  /**
   * The other way of the both-ways connection `conn` (`event` its `conn.up`), attached as a connection of its own;
   * `settled` hears whether the attach went through.
   */
  private attachReverse(
    conn: number,
    event: Record<string, unknown>,
    direction: 'inbound' | 'outbound',
    grant?: string,
    settled?: (through: boolean) => void,
    retryFailures = 0,
    role?: string
  ): HelperConnection | undefined {
    const requested = direction === 'outbound' ? this.connections.get(conn)?.peer : undefined
    const peer = this.options.peers.byIdentity(String(event.identity), grant, requested)
    if (!peer) return undefined
    if (direction === 'outbound') this.clearAttachRetry(conn)
    const previous = this.reverse.get(conn)
    previous?.close('cancelled')
    previous?.resetStreams('cancelled')
    const connection = new HelperConnection(
      this.channel,
      conn,
      peer.node,
      direction,
      grant,
      peer.endpoint,
      role,
      readRoute(event.route),
      true,
      this.connections.get(conn)?.slots
    )
    this.reverse.set(conn, connection)
    if (direction === 'outbound')
      connection.onRevoked = () => {
        if (this.reverse.get(conn) === connection) this.grantGone(String(event.identity))
      }
    void this.options.attach(connection).then(
      () => {
        if (direction === 'outbound') {
          this.clearAttachRetry(conn)
          // Wire support alone doesn't prove that the peer accepts calls back.
          if (connection.isOpen() && this.reverse.get(conn) === connection && isDirectClient(connection)) {
            const signal = (ready: boolean) => {
              if (this.channel.isOpen() && this.ups.has(conn)) void this.channel.request('path.callback', { conn, ready }).catch(() => undefined)
            }
            signal(true)
            connection.onClose(() => signal(false))
          }
        }
        settled?.(true)
      },
      () => {
        connection.close('refused')
        settled?.(false)
        // Also after a single try (`served`): this computer may have started to use the other one while it ran.
        if (direction === 'outbound')
          this.scheduleAttachRetry(conn, String(event.identity), true, retryFailures)
      }
    )
    return connection
  }

  /**
   * The grant `identity` served this computer's calls under is gone: it paired again, or lets this computer in no more.
   * Its helper then closes the connections this computer dialled. Those it dialled itself stay up for its own calls,
   * so this computer's use of each ends here: the hello said on it was for the pairing that went, and the next use says
   * its own. A computer that lets this one in no more refuses that hello.
   */
  private grantGone(identity: string): void {
    for (const [conn, connection] of [...this.reverse]) {
      const event = this.ups.get(conn)
      if (connection.direction !== 'outbound' || !connection.isOpen() || event?.identity !== identity) continue
      this.attachReverse(conn, event, 'outbound')
    }
  }

  /** Whether the helper has answered `hello`: until then `info` says nothing, and its routes are not known. */
  ready(): boolean {
    return Array.isArray(this.info.proto)
  }

  /** Whether the helper's `hello` lists `feature`: something that depends on how it runs (`front`, account trust's). */
  has(feature: EngineFeature): boolean {
    const features = this.info.features
    return Array.isArray(features) && features.includes(feature)
  }

  /** What the helper's `hello` listed of how it runs. */
  features(): EngineFeature[] {
    const features = this.info.features
    if (!Array.isArray(features)) return []
    return features.filter((item): item is EngineFeature =>
      (ENGINE_FEATURES as readonly unknown[]).includes(item)
    )
  }

  /**
   * Sends one request and says its id at once (`join.probe.cancel` names a probe by the id of its request); the
   * reply comes as `request`'s does.
   */
  requestWithId(
    op: string,
    fields: Record<string, unknown>,
    deadlineMs: number | undefined,
    onId: (id: number) => void
  ): Promise<Record<string, unknown>> {
    return this.channel.request(op, fields, deadlineMs, undefined, onId)
  }

  /**
   * This computer stopped using `identity` while it may still use this one: the calls this computer could make back
   * on that computer's own connections end, and none is attached again (`peers.byIdentity(...).uses` is false).
   */
  dropCallBack(identity: string): void {
    for (const [conn, event] of this.ups) {
      if (event.identity === identity && event.dir === 'in') this.clearAttachRetry(conn)
    }
    for (const [conn, connection] of [...this.reverse]) {
      if (connection.direction !== 'outbound' || this.ups.get(conn)?.identity !== identity) continue
      this.reverse.delete(conn)
      connection.close('cancelled')
    }
  }

  /** The route of the connection the helper holds up as `conn`, when its `conn.up` named one. */
  routeOf(conn: number): EngineRoute | undefined {
    return readRoute(this.ups.get(conn)?.route)
  }

  /** Whether the helper holds a connection up with `identity` in that direction. */
  holds(identity: string, dir: 'in' | 'out'): boolean {
    for (const event of this.ups.values())
      if (event.identity === identity && event.dir === dir) return true
    return false
  }

  /** A pairing request (`invite.create`, `join`, `approval.answer`, `grant.add` and the rest), as the helper answers. */
  request(
    op: string,
    fields: Record<string, unknown> = {},
    deadlineMs?: number
  ): Promise<Record<string, unknown>> {
    return this.channel.request(op, fields, deadlineMs)
  }

  /** The helper's events (`approval`, `enrolled`, `join.progress` and the rest). */
  onEvent(listener: (event: Record<string, unknown>) => void): () => void {
    return this.channel.onEvent(listener)
  }

  onPaused(listener: (reason: string | undefined) => void): void {
    this.pausedListeners.push(listener)
  }

  /** A pairing was recorded for `identity`: its connections that came up before it attach now. */
  claim(identity: string): void {
    for (const [conn, event] of [...this.unclaimed])
      if (event.identity === identity) this.claimConn(conn, event)
  }

  private withStreamGrant(
    event: Record<string, unknown>,
    waiting: Record<string, unknown>[] | undefined
  ): Record<string, unknown> {
    const identity = String(event.identity)
    const named = readGrant(event.grant)
    if (event.dir !== 'in' || (named !== undefined && this.options.peers.byIdentity(identity, named))) return event
    for (const stream of waiting ?? []) {
      const grant = readGrant(stream.grant)
      if (grant === undefined || !this.options.peers.byIdentity(identity, grant)) continue
      const role = typeof stream.role === 'string' && GRANT_ROLE.test(stream.role) ? stream.role : undefined
      return { ...event, grant, ...(role ? { role } : {}) }
    }
    return event
  }

  private claimConn(
    conn: number,
    original: Record<string, unknown>,
    claimed = this.withStreamGrant(original, this.pendingStreams.get(conn))
  ): void {
    const waiting = this.pendingStreams.get(conn)
    this.unclaimed.delete(conn)
    this.up(claimed)
    if (this.unclaimed.has(conn)) {
      this.unclaimed.set(conn, original)
      return
    }
    if (claimed !== original) this.ups.set(conn, claimed)
    this.pendingStreams.delete(conn)
    for (const stream of waiting ?? []) this.event(stream)
  }

  close(): void {
    this.channel.close()
  }

  private setPaused(reason: string | undefined): void {
    if (this.paused === reason) return
    this.paused = reason
    for (const listener of this.pausedListeners) listener(reason)
  }

  private clearAttachRetry(conn: number): void {
    const entry = this.attachRetries.get(conn)
    if (!entry) return
    clearTimeout(entry.timer)
    this.attachRetries.delete(conn)
  }

  private scheduleAttachRetry(
    conn: number,
    identity: string,
    reversed: boolean,
    priorFailures = 0
  ): void {
    if (!this.channel.isOpen() || !this.ups.has(conn) || this.attachRetries.has(conn)) return
    const peer = this.options.peers.byIdentity(identity)
    if (!peer || peer.uses === false) return
    const failures = priorFailures + 1
    const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(failures - 1, 5))
    const timer = setTimeout(() => {
      this.attachRetries.delete(conn)
      if (!this.channel.isOpen() || !this.ups.has(conn)) return
      const event = this.ups.get(conn)
      if (!event || event.identity !== identity) return
      const current = this.options.peers.byIdentity(identity)
      if (!current || current.uses === false) return
      if (reversed) {
        if (
          event.dir === 'in' &&
          callsBack(event) &&
          this.connections.get(conn)?.isOpen() &&
          !this.reverse.get(conn)?.isOpen()
        )
          this.attachReverse(conn, event, 'outbound', undefined, undefined, failures)
      } else if (event.dir === 'out' && !this.unclaimed.has(conn)) {
        const existing = this.connections.get(conn)
        if (existing?.isOpen()) return
        existing?.resetStreams('cancelled')
        this.connections.delete(conn)
        this.up(event, failures)
      }
    }, delayMs)
    timer.unref?.()
    this.attachRetries.set(conn, { timer, failures })
  }

  private up(event: Record<string, unknown>, retryFailures = 0): void {
    const conn = event.conn as number,
      identity = event.identity as string
    this.clearAttachRetry(conn)
    const direction = event.dir === 'in' ? 'inbound' : 'outbound'
    // Serving authority exists only on inbound connections, from the grant `conn.up` reports (§3.6),
    // or from the first stream that commits a provisional Pair with IP grant on that connection.
    const grant = direction === 'inbound' ? readGrant(event.grant) : undefined
    if (direction === 'inbound' && grant === undefined) {
      this.unclaimed.set(conn, event)
      return
    }
    // The helper announces a renewal with conn.up before path.reopen identifies
    // its predecessor. Keep an unambiguous existing owner across that boundary.
    let target = direction === 'outbound' ? this.requested.get(conn) : undefined
    if (direction === 'outbound' && !target && this.options.peers.hasAlternates?.(identity)) {
      const previous = [...this.connections.values()].filter(c =>
        c.direction === 'outbound' && c.endpoint === identity && c.isOpen())
      const first = previous[0]
      if (first && previous.every(c => c.peer === first.peer)) target = { identity, node: first.peer }
    }
    const peer = this.options.peers.byIdentity(identity, grant, target?.identity === identity ? target.node : undefined)
    if (!peer) {
      this.unclaimed.set(conn, event)
      return
    }
    const role = typeof event.role === 'string' && GRANT_ROLE.test(event.role) ? event.role : undefined
    const connection = new HelperConnection(
      this.channel,
      conn,
      peer.node,
      direction,
      grant,
      peer.endpoint,
      role,
      readRoute(event.route)
    )
    connection.selectedPath = !!this.requested.get(conn)?.selected || event.selectedPath === true
    this.connections.set(conn, connection)
    // An explicit fresh dial can also replace the current path, without a
    // path.reopen event. Move every existing owner of this endpoint onto it.
    if (direction === 'outbound' && this.requested.has(conn)) {
      for (const old of this.connections.values()) {
        if (old === connection || old.direction !== 'outbound' || old.endpoint !== identity) continue
        this.moveOwners(old, connection)
      }
    }
    void this.options.attach(connection).then(
      () => this.clearAttachRetry(conn),
      () => {
        connection.close('refused')
        if (direction === 'outbound')
          this.scheduleAttachRetry(conn, identity, false, retryFailures)
      }
    )
  }

  private moveOwners(old: HelperConnection, next: HelperConnection): void {
    if (!old.endpoint || old.endpoint !== next.endpoint || old.direction !== 'outbound') return
    for (const previous of [old, ...(this.sharedClients.get(old.conn)?.values() ?? [])]) {
      if (previous.isOpen() && previous.peer !== next.peer)
        void this.shareOutbound(next, old.endpoint, previous.peer).catch(() => {
          // A rejected hello cannot acknowledge a handoff. The previous session stays on its path.
        })
    }
  }

  private event(event: Record<string, unknown>): void {
    if (/^(conn|path|dial|net)\./.test(String(event.ev))) probe('app', String(this.info.identity).slice(0, 8), event)
    if (event.ev === 'path.reopen' && typeof event.from === 'number' && typeof event.conn === 'number') {
      const old = this.connections.get(event.from)
      const next = this.connections.get(event.conn)
      if (old) {
        const up = this.ups.get(event.conn)
        if (up?.identity === old.endpoint && up?.dir === 'out') {
          up.selectedPath = true
          if (next) next.selectedPath = true
          for (const client of this.sharedClients.get(event.conn)?.values() ?? []) client.selectedPath = true
        }
      }
      if (old && next) this.moveOwners(old, next)
      return
    }
    if (event.ev === 'conn.up') {
      if (
        typeof event.conn !== 'number' ||
        typeof event.identity !== 'string' ||
        (event.dir !== 'in' && event.dir !== 'out')
      )
        return
      this.ups.set(event.conn, event)
      if (event.dir === 'out' && this.dialing.has(event.identity) && !this.requested.has(event.conn)) {
        this.awaitingDial.add(event.conn)
        return
      }
      this.up(event)
      return
    }
    if (event.ev === 'conn.down') {
      if (typeof event.conn !== 'number') return
      this.clearAttachRetry(event.conn)
      this.unclaimed.delete(event.conn)
      this.pendingStreams.delete(event.conn)
      // Who dialled it, for those told of its end after this: the helper names that only when it comes up.
      event.dir ??= this.ups.get(event.conn)?.dir
      this.ups.delete(event.conn)
      this.awaitingDial.delete(event.conn)
      this.requested.delete(event.conn)
      this.trying.delete(event.conn)
      const reason = typeof event.reason === 'string' ? event.reason : 'closed'
      if (reason === 'grant_revoked' && event.dir === 'out') this.grantGone(String(event.identity))
      for (const client of this.sharedClients.get(event.conn)?.values() ?? []) client.down(reason)
      this.sharedClients.delete(event.conn)
      const other = this.reverse.get(event.conn)
      this.reverse.delete(event.conn)
      other?.down(reason)
      const connection = this.connections.get(event.conn)
      if (!connection) return
      this.connections.delete(event.conn)
      connection.down(reason)
      return
    }
    if (event.ev === 'net.paused') {
      this.setPaused(typeof event.reason === 'string' && event.reason ? event.reason : 'paused')
      return
    }
    if (event.ev === 'net.resumed') {
      this.setPaused(undefined)
      return
    }
    if (event.ev === 'stream.reset') {
      for (const [conn, waiting] of this.pendingStreams) {
        const remaining = waiting.filter((stream) => stream.handle !== event.handle)
        if (remaining.length === 0) this.pendingStreams.delete(conn)
        else if (remaining.length !== waiting.length) this.pendingStreams.set(conn, remaining)
      }
      return
    }
    if (event.ev === 'stream.incoming') {
      let connection =
        typeof event.conn === 'number' ? this.connections.get(event.conn) : undefined
      const handle = event.handle,
        label = event.label
      if (typeof handle !== 'number') return
      if (typeof event.conn === 'number' && this.awaitingDial.has(event.conn)) {
        const waiting = this.pendingStreams.get(event.conn) ?? []
        if (waiting.length >= 32) this.channel.reset(handle, 'refused')
        else {
          waiting.push(event)
          this.pendingStreams.set(event.conn, waiting)
        }
        return
      }
      const cls = event.class === 'bulk' ? 'bulk' : 'interactive'
      const role = typeof event.role === 'string' && GRANT_ROLE.test(event.role) ? event.role : undefined
      const pending =
        typeof event.conn === 'number' && !connection ? this.unclaimed.get(event.conn) : undefined
      if (pending?.dir === 'in') {
        const conn = event.conn as number
        const streamGrant = readGrant(event.grant)
        // Paired again on this connection, it came up under the grant it held before: the stream names the one it has now.
        if (readGrant(pending.grant) === undefined || (streamGrant !== undefined && streamGrant !== readGrant(pending.grant))) {
          if (
            streamGrant === undefined ||
            typeof label !== 'string' ||
            !(ENGINE_LABELS as readonly string[]).includes(label)
          ) {
            this.channel.reset(handle, 'refused')
            return
          }
          if (this.options.peers.byIdentity(String(pending.identity), streamGrant)) {
            this.claimConn(conn, pending, { ...pending, grant: streamGrant, ...(role ? { role } : {}) })
            connection = this.connections.get(conn)
          }
        }
        if (!connection) {
          const waiting = this.pendingStreams.get(conn) ?? []
          if (waiting.length < 32) {
            waiting.push(event)
            this.pendingStreams.set(conn, waiting)
          } else this.channel.reset(handle, 'refused')
          return
        }
      }
      // Only the engine's labels (the helper resets the rest too).
      if (!connection || typeof label !== 'string' || !(ENGINE_LABELS as readonly string[]).includes(label)) {
        this.channel.reset(handle, 'refused')
        return
      }
      const up = this.ups.get(event.conn as number)
      if (connection.direction === 'outbound') {
        // The other computer calls this one over this computer's own connection (both ways, minor 3), under the
        // grant this computer holds for it, which the helper names.
        const grant =
          typeof event.grant === 'number' || typeof event.grant === 'string' ? String(event.grant) : undefined
        if (!up || up.both !== true || grant === undefined) {
          this.channel.reset(handle, 'refused')
          return
        }
        let served = this.reverse.get(event.conn as number)
        if (!served?.isOpen() || served.grant !== grant)
          served = this.attachReverse(event.conn as number, up, 'inbound', grant, undefined, 0, role)
        if (!served) {
          this.channel.reset(handle, 'refused')
          return
        }
        served.incoming(handle, label as EngineLabel, cls, role)
        return
      }
      connection.incoming(handle, label as EngineLabel, cls, role)
      // The dialler opened a stream: this computer may call it back on the same connection, when it uses that one.
      if (
        up &&
        callsBack(up) &&
        !this.reverse.get(event.conn as number)?.isOpen() &&
        this.options.peers.byIdentity(String(up.identity), undefined, connection.peer)?.uses !== false
      )
        this.attachReverse(event.conn as number, up, 'outbound')
    }
  }
}

/**
 * Whether this computer may call back on the other one's connection. Never on a relay's bulk companion: the helper that
 * dialled it refuses every stream opened there, a hello too.
 */
const callsBack = (event: Record<string, unknown>): boolean =>
  event.both === true && readRoute(event.route)?.class !== 'relay_bulk'

function readGrant(value: unknown): string | undefined {
  return typeof value === 'number' || typeof value === 'string' ? String(value) : undefined
}

const ROUTE_KINDS = new Set(['tcp', 'ws', 'ssh'])
const ROUTE_CLASSES = new Set(['lan', 'tailnet', 'public', 'tunnel', 'ssh'])
const RELAY_CLASSES = new Set(['relay', 'relay_bulk'])
const RELAY_KINDS = new Set<NetEngineRelayKind>(['mousse', 'own', 'other'])
type PipeRoute = Exclude<EngineRoute, { kind: 'quic' }>

/** `conn.up.route` as the app keeps it; anything else is no route. */
export function readRoute(value: unknown): EngineRoute | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { kind, class: cls, destination, address, relay_kind: relayKind } = value as {
    kind?: unknown
    class?: unknown
    destination?: unknown
    address?: unknown
    relay_kind?: unknown
  }
  // A Direct QUIC path (Phase 7): the dialling side names the class it reached, the answering side none.
  if (kind === 'quic') return cls === 'lan' || cls === 'public' ? { kind, class: cls } : { kind }
  if (typeof kind !== 'string' || typeof cls !== 'string') return undefined
  // A relay connection (Phase 3): its class, the relay it runs through and whose relay that is.
  if (kind === 'relay') {
    if (!RELAY_CLASSES.has(cls)) return undefined
    const shown = typeof destination === 'string' ? relayDestination(destination) : undefined
    return {
      kind,
      class: cls as PipeRoute['class'],
      ...(shown ? { destination: shown } : {}),
      ...(RELAY_KINDS.has(relayKind as NetEngineRelayKind) ? { relayKind: relayKind as NetEngineRelayKind } : {})
    }
  }
  return ROUTE_KINDS.has(kind) && ROUTE_CLASSES.has(cls)
    ? {
        kind: kind as PipeRoute['kind'],
        class: cls as PipeRoute['class'],
        ...(typeof address === 'string' && address && address.length <= 512 ? { address } : {})
      }
    : undefined
}

/** How a device's row names the route its connection runs over: its class, `relay` through one, `quic` when punched. */
export function deviceRoute(route: EngineRoute | undefined): NetEngineDevice['route'] {
  if (!route) return undefined
  if (route.kind === 'relay' || route.kind === 'quic') return route.kind
  return route.class === 'relay_bulk' || route.class === 'relay' ? 'relay' : route.class
}

/** Only a ready client can carry our calls. Match the helper's path.callback classes. */
export function isDirectClient(path?: Pick<EngineConnection, 'direction' | 'route'>): boolean {
  if (path?.direction !== 'outbound') return false
  const route = deviceRoute(path.route)
  return route === 'lan' || route === 'tailnet' || route === 'public' || route === 'quic'
}
