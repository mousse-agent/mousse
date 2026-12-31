import type { Level } from '../../../shared/access'
import { isBotLiveKind, readPosition, readSubject, type LivePosition, type LiveSubject } from '../../../shared/bridge/live'
import { BOT_BROWSER_WATCH, VIEW_NAMES } from '../../access/reachable'
import { NetError } from '../../../shared/net/errors'
import type { BlobId, EventId, RpcId, StreamId } from '../../../shared/net'
import { THREAD_VIEW_STREAM_METHOD } from '../../../shared/bridge/routed'
import type { AppendOutcome, BlobStore, EngineCaller } from '../../net/contracts'
import type { DurableRpcDispatcher } from '../../net/sync/rpcDispatcher'
import { engineLimits } from '../limits'
import { helloAbout, type HelloAbout } from './about'
import type { HelloProofPort } from '../computerProof'
import { HelloGate, type HeldStream, notGreeted } from './helloGate'
import { isBotNetMethod } from '../../../shared/bots/personal/methodTable'
import type { EngineMessage } from './frame'
import {
  Channel,
  SESSION_FEATURES,
  toWireError,
  type EngineConnection,
  type EngineStream
} from './transport'

/** What a message waiting for the hello weighs against the gate's byte bound. */
const sizeOf = (message: EngineMessage): number =>
  JSON.stringify(message.header).length + message.parts.reduce((sum, part) => sum + part.byteLength, 0)

/** One read of a held reply (`EngineHostPort.heldReply`), released when its stream ends. */
export interface HeldReplyRead {
  bytes: Uint8Array
  /** Throws once the caller may no longer read it: blocked meanwhile, or the result let go. */
  check(): void
  release(): void
}

/**
 * One read of a bot's file whole (`EngineHostPort.botFile`): the file opened once, read a chunk at a time from disk,
 * closed when its stream ends.
 */
export interface BotFileRead {
  bytes: number
  mime: string
  name: string
  /** Exactly `length` bytes from `at`; throws when the file was cut short meanwhile. */
  read(at: number, length: number): Promise<Uint8Array>
  /** Throws once the caller may no longer read it (`bots.chat.file`'s checks, made again). */
  check(): void | Promise<void>
  release(): void | Promise<void>
}

/** What the host side of an engine session needs from the profile. */
export interface EngineHostPort {
  /** The gate (`AccessGate`), before anything opens: throws unless `caller` may open `name` now, and logs a refusal. */
  gate(caller: EngineCaller, name: string): void
  /** The caller's grant and the gate, asked again of something already open: nothing is logged. */
  check(caller: EngineCaller, name: string): void
  rpc: Pick<DurableRpcDispatcher, 'dispatch' | 'result' | 'cancel'>
  blobs: BlobStore
  now(): number
  /** The caller behind an inbound connection now: a serving pairing whose grant matches, or a refusal. */
  caller(connection: EngineConnection): EngineCaller
  /** Aborted when the pairing is revoked or removed (`teardown`); a lost connection does not abort handlers. */
  revoked(caller: EngineCaller): AbortSignal
  /**
   * Serves a live view (`docs/plans/live-views.md`) on `channel`, or throws. `current` throws once the connection may no
   * longer speak for the caller. Without this port a `view` is `bad_request`.
   */
  view?(
    caller: EngineCaller,
    channel: Channel,
    subject: LiveSubject,
    after: LivePosition | undefined,
    current: () => void
  ): Promise<void>
  /**
   * The whole of a paged routed reply held for `caller` (`ReplyPages.read`), read on `mousse.blob` with
   * `{ t: 'reply', id }`: absent when it is no longer held or is another caller's. Throws when the caller may not read
   * pages now (`routed.page`'s checks) or already has as many such reads under way as it may. Without this port the read
   * is `bad_request`, as from an older computer.
   */
  heldReply?(caller: EngineCaller, id: string): HeldReplyRead | undefined
  /**
   * A bot's file read whole on `mousse.blob` with `{ t: 'botFile', botId, path }`, checked as `bots.chat.file` is (the
   * call it stands in for). Throws when the caller may not read it, or already has as many such reads under way as it
   * may. Without this port the read is `bad_request`, as from an older computer.
   */
  botFile?(caller: EngineCaller, request: { botId: string; path: string }): Promise<BotFileRead>
  /** Request artifacts: the only streams a caller writes into (its own input artifacts) or reads a blob of. */
  artifacts: {
    /** The method the caller's request artifact `stream` belongs to; another's is as one that is not there. */
    methodOf(stream: StreamId, caller: EngineCaller): string | undefined
    acceptBlob(
      stream: StreamId,
      blob: BlobId,
      bytes: number,
      sealed: boolean,
      caller: EngineCaller
    ): void
    blobCommitted(
      stream: StreamId,
      blob: BlobId,
      bytes: number,
      sealed: boolean,
      caller: EngineCaller
    ): void
    append(
      stream: StreamId,
      id: EventId,
      envelope: Uint8Array,
      sig: Uint8Array,
      caller: EngineCaller
    ): AppendOutcome
    /** §4.4: whether the caller may read `blob` of the request artifact `stream` now. */
    canFetchBlob(stream: StreamId, blob: BlobId, caller: EngineCaller): boolean
  }
  name(): string
  /**
   * The bytes of a value the caller sends with a message (`stage.put` on `mousse.put`), written from `offset` through
   * the value's end. Throws when the caller may not write it (not its own, not open, another offset); without this port
   * `stage.put` is refused. `events` hears each save (`held`) and why the write ended early (`failed`).
   */
  stagedWrite?(
    caller: EngineCaller,
    request: { stage: string; offset: number; bytes: number },
    events: { held(received: number): void; failed(error: unknown): void }
  ): StagedWrite
  /** The method that opened the caller's send `stage` belongs to; another's is as one that is not there. */
  stagedBy?(stage: string, caller: EngineCaller): string
  /**
   * The joiner asks for the other direction (§5.1 step 5): this computer records its addresses and connects back.
   * Resolves once its own `hello` there was answered; the reply is `pairback.done`.
   */
  pairback?(caller: EngineCaller, request: { routes: string[]; receipt?: string }): Promise<void>
  /** A `mousse.tunnel` stream from a caller this connection serves: one editor tunnel (Phase 1b §9.2). */
  tunnel?(connection: EngineConnection, stream: EngineStream): void
  /** The method of an earlier call of `caller`'s, by its id, so its result is asked for on the label it rode on. */
  callMethod?(id: RpcId, caller: EngineCaller): string | undefined
  /** A `mousse.botview` stream: one live view of a bot's browser, answered as `threadview`'s is. */
  botview?(caller: EngineCaller, channel: Channel): (message: EngineMessage) => void
  /**
   * A `mousse.rpc` stream whose first message is a `browser.watch`: one live view of a thread's browser, on the thread's
   * own lane (`LegacyThreadBrowsers`). Answers the listener for the stream's messages, its first included; the caller is
   * checked for each watch there. Without it the watch is `bad_request`, as from an older app.
   */
  threadview?(caller: EngineCaller, channel: Channel): (message: EngineMessage) => void
  /**
   * The caller said its name in `hello` (`<computer> (<profile>)`, or empty), its app's session features and, from an
   * app that says them, its Mousse version and platform (`about`).
   */
  calledBy?(
    caller: EngineCaller,
    name: string,
    features: string[],
    deviceKind?: 'phone',
    about?: HelloAbout
  ): void
  isPhone?(caller: EngineCaller): boolean
  /** What the caller may do here now. */
  level(caller: EngineCaller): Level
  /** The session features said in the hello reply (`SESSION_FEATURES` without it). */
  features?(): readonly string[]
  /**
   * The caller opened its `access.*` exchange (`access.open`) on `channel`, and later messages on it. The caller is
   * checked again for each one; without this port `access.open` is `bad_request`.
   */
  access?: {
    open(caller: EngineCaller, connection: EngineConnection, channel: Channel): void
    message(caller: EngineCaller, channel: Channel, header: EngineMessage['header']): void
  }
  /**
   * The computer proof of the hello (`computerProof.ts`). Without it this side never proves or checks one, and a plain
   * hello opens the gate, as from a build before proofs.
   */
  proof?: HelloProofPort
}

/**
 * One `stage.put` under way on the computer taking it (`EngineHostPort.stagedWrite`). Its disk work runs in order off the
 * service's own turn; what it saves is told through the events it was opened with.
 */
export interface StagedWrite {
  /** Takes the next bytes, in order. Throws at once when they are refused (access, size, an earlier failure). */
  write(bytes: Uint8Array): void
  /** Bytes taken and not on disk yet. */
  backlog?(): number
  /** Settles once every byte taken so far is on disk, or the write ended. */
  drained?(): Promise<void>
  /** Every byte was sent: resolves with what is held, the whole value, once it is all written and checked. */
  commit(): Promise<number>
  /** The write ended before its last byte (the stream went): what was saved stays. */
  abort(): void
}

/** A name, or how the first message says it. `null`: a call, whose dispatcher asks the gate with the method's name. */
type Opening = string | null | ((header: EngineMessage['header'], port: EngineHostPort, caller: EngineCaller) => string)
const ofArtifact: Opening = (h, port, caller) => port.artifacts.methodOf(h.stream as StreamId, caller) ?? ''
const ofView: Opening = (h) => VIEW_NAMES[readSubject(h).kind]
const CALLS = { call: null, cancel: null, 'result.get': null }
/**
 * What the first message of a stream opens, by the stream's label, with the name the gate knows it by. A stream that
 * starts with anything else opens nothing. (The hello comes before any access, and each tunnel asks the gate itself.)
 */
export const OPENINGS: Readonly<Partial<Record<EngineStream['label'], Readonly<Record<string, Opening>>>>> = {
  'mousse.hello': { 'access.open': 'access.open', 'access.state': 'access.state', 'access.watch': 'access.watch', pairback: 'pairback' },
  'mousse.rpc': { ...CALLS, 'browser.watch': THREAD_VIEW_STREAM_METHOD },
  'mousse.botrpc': CALLS,
  'mousse.sub': { view: ofView },
  'mousse.botsub': { view: ofView },
  'mousse.botview': { watch: BOT_BROWSER_WATCH },
  'mousse.blob': { get: ofArtifact, reply: 'routed.page', botFile: 'bots.chat.file' },
  'mousse.put': {
    append: ofArtifact,
    'blob.put': ofArtifact,
    'stage.put': (h, port, caller) => port.stagedBy?.(String(h.stage), caller) ?? 'routed.send.open'
  }
}

/**
 * Bytes of a value sent with a message (`stage.put`) that may wait in memory for the disk. Past this the stream is
 * paused until they are written, so a large file never sits in memory however fast the link is.
 */
const STAGED_BACKLOG_BYTES = 4 * 1024 * 1024

/**
 * Serves one inbound engine connection: the calls, live views, blob reads and staged writes of the pairing
 * it belongs to. Nothing is served to a caller whose pairing is not serving or whose grant does not match, and
 * every delivered batch is checked again (§4.4).
 */
export class EngineHost {
  /** The caller's `access.*` exchanges on this connection (opened with `access.open`). */
  private readonly accessChannels = new WeakSet<Channel>()
  private accessWatch?: Channel
  private readonly lifetime = new AbortController()
  private closed = false
  /** The connection's handshake (`HelloGate`): nothing but the hello is served until it opens. */
  private readonly gate: HelloGate
  constructor(
    readonly connection: EngineConnection,
    private readonly port: EngineHostPort,
    /** `closed`: the gate closed for good (a refused proof, no hello in time); the connection serves nothing more. */
    private readonly hooks: { opened?(): void; closed?(reason: string): void } = {}
  ) {
    this.gate = new HelloGate(connection, {
      caller: () => {
        if (this.closed) throw new NetError('peer_offline')
        return this.port.caller(this.connection)
      },
      ...(port.proof ? { proof: port.proof } : {}),
      calledBy: (caller, h) => this.calledByHello(caller, h),
      reply: (role) => this.helloReply(role),
      opened: () => this.hooks.opened?.(),
      closed: (reason) => {
        // The connection itself closing needs no word: its own close listeners hear it.
        if (this.closed) return
        this.hooks.closed?.(reason)
      }
    })
    connection.onStream((stream) => this.accept(stream))
    connection.onClose(() => this.close())
  }

  accessChanged(): void {
    const watch = this.accessWatch
    if (!watch?.isOpen()) return
    try {
      watch.send({ t: 'access.changed', level: this.port.level(this.port.caller(this.connection)) })
    } catch {
      watch.reset('closed')
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.lifetime.abort()
    this.accessWatch?.end()
    this.accessWatch = undefined
    this.gate.close('closed')
  }

  /** Bytes held for streams waiting for the connection's hello. */
  heldBytes(): number {
    return this.gate.heldBytesNow()
  }

  /** Whether the connection's hello is done, so its other streams are served. */
  ready(): boolean {
    return this.gate.state === 'open'
  }

  /** Opens a relay's bulk companion on the hello of the connection it belongs to (`HelloGate.follow`). */
  follow(): void {
    this.gate.follow()
  }

  /** Whether the connection's caller is served now (`EngineHostPort.caller`). */
  private callerNow(): boolean {
    if (this.closed) return false
    try {
      this.port.caller(this.connection)
      return true
    } catch {
      return false
    }
  }

  private calledByHello(caller: EngineCaller, h: EngineMessage['header']): void {
    const features = Array.isArray(h.features)
      ? h.features.filter((feature): feature is string => typeof feature === 'string')
      : []
    const deviceKind = h.deviceKind === 'phone' ? 'phone' : undefined
    this.port.calledBy?.(caller, typeof h.name === 'string' ? h.name : '', features, deviceKind, helloAbout(h))
  }

  /**
   * Today's hello reply. `access`: what the caller may do here; the role of its grant (§8.4) says nothing of that.
   * `computerId`: this computer's public id, said and not proven, so a phone let in by the account alone (its hello is
   * plain) can name this computer in the references it copies and opens.
   */
  private helloReply(role: string | undefined): EngineMessage['header'] {
    // Not `computer`: beside no key and challenge that field reads as a malformed proof (`readHelloProof`).
    const computerId = this.port.proof?.self()?.computer
    return {
      t: 'hello',
      proto: 1,
      name: this.port.name(),
      features: [...(this.port.features?.() ?? SESSION_FEATURES)],
      access: { level: this.port.level(this.port.caller(this.connection)) },
      ...(role ? { role } : {}),
      ...(computerId ? { computerId } : {})
    }
  }

  private accept(stream: EngineStream): void {
    if (stream.label === 'mousse.tunnel' && this.gate.state !== 'open') {
      // A caller refused now (a stale grant, a removed pairing) is refused at once, not held for a hello.
      if (this.gate.state === 'closed' || !this.callerNow()) return stream.reset('forbidden')
      const waiting: HeldStream = { bytes: 0, open: () => this.accept(stream), fail: () => stream.reset('forbidden') }
      if (!this.gate.hold(waiting)) stream.reset('forbidden')
      return
    }
    if (stream.label === 'mousse.tunnel') {
      // The tunnels read their own stream, and ask the gate as each one opens; the caller is checked here first.
      try {
        if (this.closed) throw new NetError('peer_offline')
        this.port.caller(this.connection)
      } catch {
        stream.reset('forbidden')
        return
      }
      if (this.port.tunnel) this.port.tunnel(this.connection, stream)
      else stream.reset('not_supported')
      return
    }
    const channel = new Channel(stream)
    const botLane = stream.label === 'mousse.botrpc' || stream.label === 'mousse.botsub'
    let count = 0
    /** A stream a view took over (a browser's, a live view) reads its own messages. */
    let view: ((message: EngineMessage) => void) | undefined
    const refuse = (error: unknown, phone = false): void => {
      // Once this side has answered (an upload refused at its first message, whose chunks were already on the
      // way), what follows is read and dropped: a reset now could discard the answer before it leaves.
      if (!channel.isOpen()) return
      try {
        // A live view reads why it ended from its `end`.
        channel.send({ t: isViewLabel(stream.label) ? 'end' : 'error', error: this.wireError(stream.label, error, phone) })
        channel.end()
      } catch {
        channel.reset('internal')
      }
    }
    /** Messages that came before the gate opened, served in order once it does, within the gate's bound. */
    let held: { entry: HeldStream; messages: EngineMessage[] } | undefined
    channel.onMessage((message) => {
      const t = message.header.t
      if (stream.label === 'mousse.hello' && (t === 'hello' || t === 'hello.proof'))
        return this.gate.message(channel, stream.role, message, (error) => refuse(error))
      if (held) {
        if (this.gate.grow(held.entry, sizeOf(message))) held.messages.push(message)
        else {
          held = undefined
          refuse(new NetError('rate_limited'))
        }
        return
      }
      if (this.gate.state === 'open') return handle(message)
      // `access.open`, access messages and pairback before the gate opens: refused.
      if (stream.label === 'mousse.hello') return this.gate.message(channel, stream.role, message, (error) => refuse(error))
      // A caller refused now is refused at once, not held for a hello.
      if (this.gate.state === 'closed') return refuse(notGreeted())
      try {
        this.port.caller(this.connection)
      } catch (error) {
        return refuse(error)
      }
      let paused = false
      const entry: HeldStream = {
        bytes: sizeOf(message),
        ...(stream.pause
          ? {
              pause: () => {
                paused = true
                stream.pause!()
              }
            }
          : {}),
        open: () => {
          const queued = held?.messages ?? []
          held = undefined
          // Resumed before the replay: a handler that holds the stream back itself (an upload behind its disk) pauses it again.
          if (paused) stream.resume?.()
          for (const next of queued) handle(next)
        },
        fail: (error) => {
          held = undefined
          refuse(error)
        }
      }
      if (!this.gate.hold(entry)) return refuse(new NetError('rate_limited'))
      held = { entry, messages: [message] }
    })
    // Reset by the caller while it waited (its call gave up): it is never served.
    channel.onEnd(() => {
      if (!held) return
      this.gate.drop(held.entry)
      held = undefined
    })
    const handle = (message: EngineMessage): void => {
      if (view) return view(message)
      const first = count++ === 0
      let phone = false
      try {
        if (this.closed) throw new NetError('peer_offline')
        // Read for every message: a pairing removed or a grant replaced serves nothing more.
        const caller = this.port.caller(this.connection)
        phone = botLane && this.port.isPhone?.(caller) === true
        if (first) this.openThroughGate(stream.label, message.header, caller)
        if (stream.label === 'mousse.botview' || (first && message.header.t === 'browser.watch')) {
          view = (stream.label === 'mousse.botview' ? this.port.botview : this.port.threadview)?.(caller, channel)
          if (!view) throw new NetError('bad_request')
          return view(message)
        }
        if (isViewLabel(stream.label)) {
          view = () => refuse(new NetError('bad_request'))
          void this.serveView(channel, message.header, caller, stream.label).catch((error) => endView(channel, error))
          return
        }
        void this.route(stream.label, channel, message, first, caller, stream.role).catch((error) =>
          refuse(error, phone)
        )
      } catch (error) {
        // A stream whose first message was refused opens nothing later either: what follows is dropped.
        if (first) view = () => undefined
        refuse(error, phone)
      }
    }
  }

  /** Throws unless the first message of a stream opens something, and its caller may open that now. */
  private openThroughGate(label: EngineStream['label'], header: EngineMessage['header'], caller: EngineCaller): void {
    const openings = OPENINGS[label]
    if (!openings || !Object.hasOwn(openings, header.t)) throw new NetError('bad_request')
    const opening = openings[header.t]!
    if (opening !== null) this.port.gate(caller, typeof opening === 'string' ? opening : opening(header, this.port, caller))
  }

  /** A live view, on the label of its kind: a bot's on the bot one, every other on the thread one. */
  private async serveView(
    channel: Channel,
    header: EngineMessage['header'],
    caller: EngineCaller,
    label: EngineStream['label']
  ): Promise<void> {
    if (header.t !== 'view') throw new NetError('bad_request')
    const subject = readSubject(header)
    if (isBotLiveKind(subject.kind) !== (label === 'mousse.botsub')) throw new NetError('forbidden')
    if (!this.port.view) throw new NetError('bad_request')
    await this.port.view(caller, channel, subject, readPosition(header.after), () => {
      if (this.port.caller(this.connection).grant !== caller.grant) throw new NetError('stale_generation')
      this.port.check(caller, VIEW_NAMES[subject.kind])
    })
  }

  private wireError(label: EngineStream['label'], error: unknown, phone: boolean) {
    const wire = toWireError(error)
    // The connection was never set up here, which says nothing of what the caller may read: a live view asks again, and
    // what the caller keeps of it stays.
    if (isViewLabel(label) && wire.reason === 'not_greeted') return toWireError(new NetError('peer_offline'))
    // A refused bot and an unknown bot stay indistinguishable.
    return phone &&
      !wire.reason &&
      (label === 'mousse.botrpc' || label === 'mousse.botsub') &&
      wire.code === 'stream_unknown'
      ? { ...wire, reason: 'bot_unavailable' }
      : wire
  }

  private async route(
    label: EngineStream['label'],
    channel: Channel,
    message: EngineMessage,
    first: boolean,
    caller: EngineCaller,
    /** The role of the grant the stream is served under, when the helper named it. */
    role?: string
  ): Promise<void> {
    const h = message.header
    switch (label) {
      case 'mousse.hello':
        if (this.accessChannels.has(channel)) {
          this.port.access!.message(caller, channel, h)
          return
        }
        if (!first) throw new NetError('bad_request')
        // A phone has no exchange: it says once, on a stream of its own, that it forgot this computer.
        if (h.t === 'access.state' && this.port.access && this.port.isPhone?.(caller)) {
          channel.onEnd(() => channel.end())
          this.port.access.message(caller, channel, h)
          return
        }
        if (h.t === 'access.watch') {
          if (Object.keys(h).length !== 1) throw new NetError('bad_request')
          this.accessWatch?.end()
          this.accessWatch = channel
          channel.onEnd(() => {
            if (this.accessWatch === channel) this.accessWatch = undefined
            channel.end()
          })
          this.accessChanged()
          return
        }
        if (h.t === 'access.open') {
          if (!this.port.access) throw new NetError('bad_request')
          this.accessChannels.add(channel)
          this.port.access.open(caller, this.connection, channel)
          return
        }
        // `hello` and `hello.proof` never get here: the gate takes them on every channel (`HelloGate`).
        if (h.t === 'pairback') {
          if (!this.port.pairback) throw new NetError('bad_request')
          const routes = Array.isArray(h.routes)
            ? h.routes.filter((route): route is string => typeof route === 'string')
            : []
          await this.port.pairback(caller, {
            routes,
            ...(typeof h.receipt === 'string' ? { receipt: h.receipt } : {})
          })
          channel.send({ t: 'pairback.done' })
          channel.end()
        } else throw new NetError('bad_request')
        return
      case 'mousse.rpc':
      case 'mousse.botrpc':
        if (!first) throw new NetError('bad_request')
        return this.rpc(channel, h, caller, label === 'mousse.botrpc')
      case 'mousse.sub':
      case 'mousse.botsub':
      case 'mousse.botview':
        return
      case 'mousse.blob':
        if (first && h.t === 'reply') return this.reply(channel, h.id, caller)
        if (first && h.t === 'botFile') return this.botFile(channel, h.botId, h.path, caller)
        if (!first || h.t !== 'get') throw new NetError('bad_request')
        return this.blob(channel, h.stream as StreamId, h.blob as BlobId, caller)
      case 'mousse.put':
        return this.put(channel, message, caller, first)
      case 'mousse.tunnel':
        return
    }
  }

  /** `bot`: the call came on the bot label, which carries bot calls alone; the thread label carries no bot call. */
  private async rpc(
    channel: Channel,
    h: EngineMessage['header'],
    caller: EngineCaller,
    bot: boolean
  ): Promise<void> {
    const deadlineMs = Number(h.deadline)
    if (
      !Number.isSafeInteger(deadlineMs) ||
      deadlineMs <= 0 ||
      deadlineMs > engineLimits().maxCallDeadlineMs
    )
      throw new NetError('bad_request')
    const id = h.id as RpcId
    if (h.t === 'cancel' || h.t === 'result.get') {
      const method = this.port.callMethod?.(id, caller)
      if (method !== undefined && isBotNetMethod(method) !== bot) throw new NetError('forbidden')
    } else if (h.t === 'call' && typeof h.method === 'string' && isBotNetMethod(h.method) !== bot)
      throw new NetError('forbidden')
    if (h.t === 'cancel') {
      await this.port.rpc.cancel(id, caller)
      channel.send({ t: 'result', result: null })
      channel.end()
      return
    }
    if (h.t === 'result.get') {
      const result = await this.port.rpc.result(id, caller, {
        deadlineAt: this.port.now() + deadlineMs,
        signal: this.port.revoked(caller)
      })
      channel.send({ t: 'result', result })
      channel.end()
      return
    }
    if (h.t !== 'call' || typeof h.method !== 'string') throw new NetError('bad_request')
    // A handler runs to its deadline: a lost connection does not stop it (the caller asks for its result on the
    // next one); only a revocation does.
    const deadline = AbortSignal.timeout(deadlineMs)
    const signal = AbortSignal.any([deadline, this.port.revoked(caller)])
    const left = new AbortController()
    channel.onEnd(() => left.abort())
    if (!channel.isOpen()) left.abort()
    try {
      const result = await this.port.rpc.dispatch(
        h.method,
        h.params,
        typeof h.idem === 'string' ? h.idem : undefined,
        {
          id,
          caller,
          signal,
          left: left.signal,
          connection: this.lifetime.signal,
          deadlineAt: this.port.now() + deadlineMs,
          progress: (data) => {
            if (!channel.isOpen()) return
            channel.send({ t: 'progress', data })
            return channel.drained()
          }
        }
      )
      if (!channel.isOpen()) return
      channel.send({ t: 'result', result })
      channel.end()
    } catch (error) {
      if (!channel.isOpen()) return
      channel.send({
        t: 'error',
        error: this.wireError(
          bot ? 'mousse.botrpc' : 'mousse.rpc',
          error,
          bot && this.port.isPhone?.(caller) === true
        )
      })
      channel.end()
    }
  }

  private async blob(
    channel: Channel,
    stream: StreamId,
    blob: BlobId,
    caller: EngineCaller
  ): Promise<void> {
    if (!this.port.artifacts.canFetchBlob(stream, blob, caller)) throw new NetError('forbidden')
    const size = this.port.blobs.size(blob)
    const { maxBlobBytes, blobChunkBytes } = engineLimits()
    if (size === undefined || size > maxBlobBytes) throw new NetError('bad_request')
    channel.send({ t: 'blob', bytes: size })
    for (let at = 0; at < size; at += blobChunkBytes) {
      if (!channel.isOpen()) return
      if (!this.port.artifacts.canFetchBlob(stream, blob, caller)) throw new NetError('forbidden')
      channel.send({ t: 'bytes' }, [
        this.port.blobs.read(blob, at, Math.min(blobChunkBytes, size - at))
      ])
      // A slow reader holds the next chunk back here, not in memory.
      await channel.drained()
    }
    if (!channel.isOpen()) return
    channel.send({ t: 'done' })
    channel.end()
  }

  /** A paged routed reply read whole: the same messages as a blob read, from the bytes held for this caller. */
  private async reply(channel: Channel, id: unknown, caller: EngineCaller): Promise<void> {
    if (!this.port.heldReply || typeof id !== 'string' || !id.length || id.length > 64)
      throw new NetError('bad_request')
    const read = this.port.heldReply(caller, id)
    if (!read)
      throw new NetError('stream_unknown', 'That result is no longer held. Ask for it again.', {
        details: { reason: 'reply_expired' }
      })
    const { bytes } = read
    await this.sendWhole(channel, {
      bytes: bytes.byteLength,
      chunk: (at, length) => bytes.subarray(at, at + length),
      check: () => read.check(),
      release: () => read.release()
    })
  }

  /** A bot's file read whole: the same messages as a blob read, with its type and name, read from disk as it goes. */
  private async botFile(
    channel: Channel,
    botId: unknown,
    path: unknown,
    caller: EngineCaller
  ): Promise<void> {
    if (
      !this.port.botFile ||
      typeof botId !== 'string' ||
      !botId.length ||
      botId.length > 128 ||
      typeof path !== 'string' ||
      !path.length ||
      path.length > 4096
    )
      throw new NetError('bad_request')
    const read = await this.port.botFile(caller, { botId, path })
    await this.sendWhole(channel, {
      bytes: read.bytes,
      head: { mime: read.mime, name: read.name },
      chunk: (at, length) => read.read(at, length),
      check: () => read.check(),
      release: () => read.release()
    })
  }

  /**
   * Sends `read` whole: `{ t: 'blob', bytes, ...head }`, its bytes in chunks, then `{ t: 'done' }`. The caller is checked
   * before the header and again after each chunk is read, before it goes, so a device blocked meanwhile (during the open
   * or a read) gets nothing more. A reader that takes no chunk for `blobDeadlineMs`, or a chunk whose read does not
   * settle in that time, has the read ended (as does a stream that ends while a chunk is read); a slow link that keeps taking them is never cut off, however large the read.
   * `release` runs however it ends; after a read that did not settle it is not awaited, so the caller's place is freed
   * at once and the file closes once that read settles.
   */
  private async sendWhole(
    channel: Channel,
    read: {
      bytes: number
      head?: Record<string, unknown>
      chunk(at: number, length: number): Uint8Array | Promise<Uint8Array>
      check(): void | Promise<void>
      release(): void | Promise<void>
    }
  ): Promise<void> {
    const { blobChunkBytes, blobDeadlineMs } = engineLimits()
    let late: ReturnType<typeof setTimeout> | undefined
    // Counted from the last chunk the reader took, not from the start.
    const expired = (): Promise<'late'> => {
      clearTimeout(late)
      return new Promise<'late'>(
        (resolve) => (late = setTimeout(() => resolve('late'), blobDeadlineMs))
      )
    }
    let stalled = false
    // A stream that ends while a chunk is being read stops waiting on that read.
    const ended = new Promise<'ended'>((resolve) => channel.onEnd(() => resolve('ended')))
    try {
      await read.check()
      if (!channel.isOpen()) return
      channel.send({ t: 'blob', bytes: read.bytes, ...read.head })
      for (let at = 0; at < read.bytes; at += blobChunkBytes) {
        if (!channel.isOpen()) return
        const reading = Promise.resolve(read.chunk(at, Math.min(blobChunkBytes, read.bytes - at)))
        const chunk = await Promise.race([reading, expired(), ended])
        if (chunk === 'ended') {
          stalled = true
          reading.catch(() => undefined)
          return
        }
        if (chunk === 'late') {
          stalled = true
          reading.catch(() => undefined)
          channel.reset('deadline_exceeded')
          return
        }
        await read.check()
        if (!channel.isOpen()) return
        channel.send({ t: 'bytes' }, [chunk])
        if ((await Promise.race([channel.drained(), expired()])) === 'late') {
          channel.reset('deadline_exceeded')
          return
        }
      }
      if (!channel.isOpen()) return
      channel.send({ t: 'done' })
      channel.end()
    } finally {
      clearTimeout(late)
      if (stalled)
        void Promise.resolve()
          .then(() => read.release())
          .catch(() => undefined)
      else await read.release()
    }
  }

  private readonly stagedWrites = new WeakMap<Channel, StagedWrite>()
  /** Staged writes whose stream is paused until their disk catches up (`STAGED_BACKLOG_BYTES`). */
  private readonly pausedWrites = new WeakSet<Channel>()
  private readonly uploads = new WeakMap<
    Channel,
    {
      stream: StreamId
      blob: BlobId
      bytes: number
      upload: ReturnType<BlobStore['begin']>
      at: number
    }
  >()
  private async put(
    channel: Channel,
    message: EngineMessage,
    caller: EngineCaller,
    first: boolean
  ): Promise<void> {
    const h = message.header
    if (first && h.t === 'append') {
      const [envelope, sig] = message.parts
      if (!envelope || !sig) throw new NetError('bad_request')
      const outcome = this.port.artifacts.append(
        h.stream as StreamId,
        h.id as EventId,
        envelope,
        sig,
        caller
      )
      channel.send({
        t: 'appended',
        epoch: outcome.epoch,
        seq: outcome.seq,
        recvTs: outcome.recvTs
      })
      channel.end()
      return
    }
    if (first && h.t === 'stage.put') {
      const offset = Number(h.offset),
        bytes = Number(h.bytes)
      if (
        !this.port.stagedWrite ||
        typeof h.stage !== 'string' ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(bytes) ||
        bytes < 0
      )
        throw new NetError('bad_request')
      // Ends the exchange with `error`, once, while this write is still the channel's.
      const refuse = (error: unknown): void => {
        if (this.stagedWrites.get(channel) !== write) return
        this.stagedWrites.delete(channel)
        write.abort()
        if (!channel.isOpen()) return
        channel.send({ t: 'error', error: toWireError(error) })
        channel.end()
      }
      const write: StagedWrite = this.port.stagedWrite(
        caller,
        { stage: h.stage, offset, bytes },
        {
          held: (received) => {
            if (channel.isOpen()) channel.send({ t: 'held', received })
          },
          failed: (error) => refuse(error)
        }
      )
      this.stagedWrites.set(channel, write)
      // Ended before its commit, either way (a reset, or a FIN with bytes missing): what was saved stays.
      channel.onEnd(() => {
        if (this.stagedWrites.get(channel) === write) {
          this.stagedWrites.delete(channel)
          write.abort()
        }
      })
      return
    }
    const staged = this.stagedWrites.get(channel)
    if (staged) {
      try {
        if (h.t === 'bytes') {
          const part = message.parts[0]
          if (!part) throw new NetError('bad_request')
          // The write checks the caller again each time, as a blob upload is checked for every message.
          staged.write(part)
          // A disk slower than the link: the sender waits for it, instead of what comes waiting here in memory.
          const { stream } = channel
          if (!this.pausedWrites.has(channel) && stream.pause && staged.drained && (staged.backlog?.() ?? 0) > STAGED_BACKLOG_BYTES) {
            this.pausedWrites.add(channel)
            stream.pause()
            void staged.drained().finally(() => {
              this.pausedWrites.delete(channel)
              stream.resume?.()
            })
          }
          return
        }
        if (h.t !== 'commit') throw new NetError('bad_request')
        const received = await staged.commit()
        if (this.stagedWrites.get(channel) !== staged) return
        this.stagedWrites.delete(channel)
        if (!channel.isOpen()) return
        channel.send({ t: 'stored', received })
        channel.end()
      } catch (error) {
        this.stagedWrites.delete(channel)
        staged.abort()
        throw error
      }
      return
    }
    if (first && h.t === 'blob.put') {
      const stream = h.stream as StreamId,
        blob = h.blob as BlobId,
        bytes = Number(h.bytes)
      if (
        h.sealed !== false ||
        !Number.isSafeInteger(bytes) ||
        bytes < 0 ||
        bytes > engineLimits().maxBlobBytes
      )
        throw new NetError('forbidden')
      this.port.artifacts.acceptBlob(stream, blob, bytes, false, caller)
      this.uploads.set(channel, {
        stream,
        blob,
        bytes,
        upload: this.port.blobs.begin(blob, bytes, false),
        at: 0
      })
      channel.onEnd((reason) => {
        if (reason !== undefined) this.uploads.get(channel)?.upload.abort()
      })
      return
    }
    const upload = this.uploads.get(channel)
    if (!upload) throw new NetError('bad_request')
    try {
      this.port.artifacts.acceptBlob(upload.stream, upload.blob, upload.bytes, false, caller)
      if (h.t === 'bytes') {
        const part = message.parts[0]
        if (!part || upload.at + part.byteLength > upload.bytes) throw new NetError('bad_request')
        upload.upload.write(upload.at, part)
        upload.at += part.byteLength
        return
      }
      if (h.t !== 'commit' || upload.at !== upload.bytes) throw new NetError('bad_request')
      upload.upload.commit()
      this.uploads.delete(channel)
      this.port.artifacts.blobCommitted(upload.stream, upload.blob, upload.bytes, false, caller)
      channel.send({ t: 'stored' })
      channel.end()
    } catch (error) {
      this.uploads.delete(channel)
      upload.upload.abort()
      throw error
    }
  }
}

/** The streams of live views: a bot's, and every other. */
const isViewLabel = (label: EngineStream['label']): boolean => label === 'mousse.sub' || label === 'mousse.botsub'

/** Says why a view is not served, and ends its stream. */
function endView(channel: Channel, error: unknown): void {
  try {
    if (channel.isOpen()) channel.send({ t: 'end', error: toWireError(error) })
    channel.end()
  } catch {
    channel.reset('internal')
  }
}
