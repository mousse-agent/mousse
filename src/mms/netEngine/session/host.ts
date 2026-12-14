import { NetError } from '../../../shared/net/errors'
import type {
  BlobId,
  EventId,
  RpcId,
  StoredRecord,
  StreamHead,
  StreamId
} from '../../../shared/net'
import type { AppendOutcome, BlobStore, EngineCaller, StreamStore } from '../../net/contracts'
import type { DurableRpcDispatcher } from '../../net/sync/rpcDispatcher'
import { engineControl, engineLimits } from '../limits'
import { helloAbout, type HelloAbout } from './about'
import {
  checkProof,
  helloProofFields,
  newChallenge,
  proofTranscript,
  readHelloProof,
  readProof,
  type HelloProofPort,
  type ProofRefusal,
  type ProofTranscript
} from '../computerProof'
import type { ComputerId } from '../../../shared/ref'
import { isBotNetMethod } from '../../../shared/bots/personal/methodTable'
import type { EngineMessage } from './frame'
import {
  Channel,
  SESSION_FEATURES,
  toWireError,
  type EngineConnection,
  type EngineStream
} from './transport'

/** The bytes of records one message may carry: the rest of it is the header's. */
const recordsBudget = (): number =>
  engineLimits().maxMessageBytes - engineLimits().headerReserveBytes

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
  rpc: Pick<DurableRpcDispatcher, 'dispatch' | 'result' | 'cancel'>
  store: StreamStore
  blobs: BlobStore
  now(): number
  /** The caller behind an inbound connection now: a serving pairing whose grant matches, or a refusal. */
  caller(connection: EngineConnection): EngineCaller
  /** Aborted when the pairing is revoked or removed (`teardown`); a lost connection does not abort handlers. */
  revoked(caller: EngineCaller): AbortSignal
  /** §4.4: throws `forbidden` unless the caller may read `stream` now. Checked for every batch. */
  assertReadable(stream: StreamId, caller: EngineCaller): void
  /** The latest delta of each reply in progress on a stream, sent right after its `caughtUp`. */
  latestDeltas?(stream: StreamId): Array<{ data: unknown; key: string }>
  canFetchBlob(stream: StreamId, blob: BlobId, caller: EngineCaller): boolean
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
  /** Request artifacts: the only streams a caller writes into (its own input artifacts). */
  artifacts: {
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
  /**
   * The joiner asks for the other direction (§5.1 step 5): this computer records its addresses and connects back.
   * Resolves once its own `hello` there was answered; the reply is `pairback.done`.
   */
  pairback?(caller: EngineCaller, request: { routes: string[]; receipt?: string }): Promise<void>
  /** A `mousse.tunnel` stream from a caller this connection serves: one editor tunnel (Phase 1b §9.2). */
  tunnel?(connection: EngineConnection, stream: EngineStream): void
  /**
   * Whether `stream` is a bot stream (the bots feed, a bot's chat): those are served on `mousse.botsub` alone, and every
   * other on `mousse.sub` alone. Absent: no stream is a bot's.
   */
  botStream?(stream: StreamId): boolean
  /** The method of an earlier call of `caller`'s, by its id, so its result is asked for on the label it rode on. */
  callMethod?(id: RpcId, caller: EngineCaller): string | undefined
  /** A `mousse.botview` stream from a caller this connection serves: one live view of a bot's browser. */
  botview?(connection: EngineConnection, stream: EngineStream): void
  /**
   * A `mousse.rpc` stream whose first message is a `browser.watch`: one live view of a thread agent's browser, on the
   * thread's own lane (`RemoteThreadBrowsers`). Answers the listener for the stream's messages, its first included;
   * the caller is checked for each watch there. Without it the watch is `bad_request`, as from an older app.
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

/**
 * Bytes of a value sent with a message (`stage.put`) that may wait in memory for the disk. Past this the stream is
 * paused until they are written, so a large file never sits in memory however fast the link is.
 */
const STAGED_BACKLOG_BYTES = 4 * 1024 * 1024

/**
 * Serves one inbound engine connection: the calls, subscriptions, blob reads and staged writes of the pairing
 * it belongs to. Nothing is served to a caller whose pairing is not serving or whose grant does not match, and
 * every delivered batch is checked again (§4.4).
 */
export class EngineHost {
  private readonly subscriptions = new Set<HostSubscription>()
  /** The caller's `access.*` exchanges on this connection (opened with `access.open`). */
  private readonly accessChannels = new WeakSet<Channel>()
  private closed = false
  /**
   * The hello gate (`docs/plans/computer-ids.md`, rule 5): until the connection's hello is done (proven, or a plain
   * hello from a pairing never proven), only `hello` and `hello.proof` on one channel are served. Every other stream
   * waits for it, and is refused if the proof fails or the connection closes; `access.open` and pairback are refused.
   */
  private gate: 'waiting' | 'proving' | 'open' | 'failed' = 'waiting'
  private readonly gateWaiters: Array<{ open(): void; fail(): void }> = []
  /** The channel the hello came on: the only one `hello.proof` is taken on. */
  private handshake?: Channel
  /** While proving: what the initiator's `hello.proof` is checked against. */
  private proving?: { transcript: ProofTranscript; computerKey: Uint8Array; self: ComputerId; pinned?: ComputerId }
  constructor(
    readonly connection: EngineConnection,
    private readonly port: EngineHostPort
  ) {
    connection.onStream((stream) => this.accept(stream))
    connection.onClose(() => this.close())
  }

  /** Sends what was added to a stream to each subscription that is caught up on it. */
  notify(stream: StreamId): void {
    for (const sub of this.subscriptions) if (sub.stream === stream) sub.pump()
  }
  publishDelta(stream: StreamId, data: unknown, key?: string): void {
    for (const sub of this.subscriptions) if (sub.stream === stream) sub.delta(data, key)
  }
  fail(stream: StreamId, code: import('../../../shared/net').NetErrorCode): void {
    for (const sub of [...this.subscriptions])
      if (sub.stream === stream) sub.end(new NetError(code))
  }
  serves(stream: StreamId): boolean {
    for (const sub of this.subscriptions) if (sub.stream === stream && sub.live) return true
    return false
  }
  /** Whether a subscription to the stream has not ended, including one still replaying or receiving a snapshot. */
  reads(stream: StreamId): boolean {
    for (const sub of this.subscriptions) if (sub.stream === stream) return true
    return false
  }
  /** Ends every subscription this connection serves (a revocation, or a stream closed for its reader). */
  endSubscriptions(filter?: (stream: StreamId) => boolean): void {
    for (const sub of [...this.subscriptions])
      if (!filter || filter(sub.stream)) sub.end(new NetError('forbidden'))
  }
  close(): void {
    if (this.closed) return
    this.closed = true
    for (const sub of [...this.subscriptions]) sub.drop()
    this.settleGate('failed')
  }

  /** Whether the connection's hello is done, so its other streams are served. */
  ready(): boolean {
    return this.gate === 'open'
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

  private whenOpen(open: () => void, fail: () => void): void {
    if (this.gate === 'open') open()
    else if (this.gate === 'failed' || this.closed) fail()
    else this.gateWaiters.push({ open, fail })
  }

  private settleGate(to: 'open' | 'failed'): void {
    if (this.gate === 'open' || this.gate === 'failed') return
    this.gate = to
    this.proving = undefined
    for (const waiter of this.gateWaiters.splice(0)) {
      try {
        if (to === 'open') waiter.open()
        else waiter.fail()
      } catch {
        /* Independent streams. */
      }
    }
  }

  /** A message on a `mousse.hello` stream before the gate opened: only the handshake is taken. */
  private beforeGate(stream: EngineStream, channel: Channel, message: EngineMessage, refuse: (error: unknown) => void): void {
    const h = message.header
    if (h.t === 'hello' && this.gate === 'waiting' && !this.handshake) {
      this.handshake = channel
      return this.hello(stream, channel, h)
    }
    if (h.t === 'hello.proof' && this.gate === 'proving' && channel === this.handshake) return this.helloProof(channel, h)
    // `access.open`, access messages, pairback, a second hello: nothing but the handshake before the proof.
    refuse(new NetError('forbidden'))
  }

  /** The hello: proven when both sides can (the reply carries this side's proof), else today's plain exchange. */
  private hello(stream: EngineStream, channel: Channel, h: EngineMessage['header']): void {
    let caller: EngineCaller
    try {
      if (this.closed) throw new NetError('peer_offline')
      caller = this.port.caller(this.connection)
    } catch (error) {
      // A refused caller's hello opens nothing: what waited for it is refused.
      this.settleGate('failed')
      try {
        channel.send({ t: 'error', error: toWireError(error) })
        channel.end()
      } catch {
        channel.reset('internal')
      }
      return
    }
    const port = this.port.proof
    const peer = this.connection.peer
    const proof = readHelloProof(h)
    if (proof === 'malformed') return this.refuseProof(channel, 'malformed')
    const row = port?.row(peer)
    const self = port?.self()
    const me = port?.endpoint()
    const them = this.connection.endpoint
    if (proof && port && row && self && me && them) {
      const challenge = newChallenge()
      const transcript: ProofTranscript = {
        initiatorEndpoint: them,
        responderEndpoint: me,
        initiatorComputer: proof.computer,
        responderComputer: self.computer,
        initiatorChallenge: proof.challenge,
        responderChallenge: challenge,
        initiatorEnrollment: proof.mine,
        responderEnrollment: Buffer.from(row.ownEnrollment, 'base64url'),
        initiatorYours: proof.yours,
        responderYours: null
      }
      this.gate = 'proving'
      this.proving = { transcript, computerKey: proof.computerKey, self: self.computer, ...(row.pinned ? { pinned: row.pinned } : {}) }
      this.calledByHello(caller, h)
      channel.send({
        ...this.helloReply(stream.role),
        ...helloProofFields(self, challenge, row.ownEnrollment),
        proof: Buffer.from(self.sign(proofTranscript(transcript, 'responder'))).toString('base64url')
      })
      return
    }
    // A pairing proven before takes only a proven hello: never downgraded.
    if (row?.pinned) {
      if (self) return this.refuseProof(channel, 'proof_required')
      // This computer has no key to prove with: the pairing is not at fault, and its row is left as it is.
      channel.send({ t: 'error', error: toWireError(new NetError('peer_key_mismatch')) })
      this.settleGate('failed')
      setImmediate(() => this.connection.close('identity_missing'))
      return
    }
    // A pairing never proven (a build before proofs, today's phone): its plain hello opens the gate, as before.
    this.calledByHello(caller, h)
    channel.send(this.helloReply(stream.role))
    this.settleGate('open')
  }

  private helloProof(channel: Channel, h: EngineMessage['header']): void {
    const proving = this.proving!
    const proof = readProof(h.proof)
    if (!proof) return this.refuseProof(channel, 'malformed')
    const checked = checkProof({
      transcript: proving.transcript,
      signer: 'initiator',
      computerKey: proving.computerKey,
      proof,
      self: proving.self,
      ...(proving.pinned ? { pinned: proving.pinned } : {})
    })
    if (!checked.ok) return this.refuseProof(channel, checked.reason)
    const refusal = this.port.proof?.proven(this.connection.peer, checked.computer)
    if (refusal) return this.refuseProof(channel, refusal)
    channel.send({ t: 'hello.ok' })
    this.settleGate('open')
  }

  /** A failed check: the row is marked with the reason, the other side is told, and the connection closes. */
  private refuseProof(channel: Channel, reason: ProofRefusal): void {
    this.settleGate('failed')
    try {
      this.port.proof?.refused(this.connection.peer, reason)
    } catch {
      /* Marking the row is best effort; the connection closes regardless. */
    }
    try {
      channel.send({ t: 'error', error: toWireError(new NetError('peer_key_mismatch', undefined, { details: { reason } })) })
    } catch {
      /* Closed already. */
    }
    // After the refusal was written, so it can reach the other side first.
    setImmediate(() => this.connection.close(`proof_refused:${reason}`))
  }

  private calledByHello(caller: EngineCaller, h: EngineMessage['header']): void {
    const features = Array.isArray(h.features)
      ? h.features.filter((feature): feature is string => typeof feature === 'string')
      : []
    const deviceKind = h.deviceKind === 'phone' ? 'phone' : undefined
    this.port.calledBy?.(caller, typeof h.name === 'string' ? h.name : '', features, deviceKind, helloAbout(h))
  }

  /** Today's hello reply. The caller's role here now (§8.4): it records it; this side enforces from its own grant. */
  private helloReply(role: string | undefined): EngineMessage['header'] {
    return {
      t: 'hello',
      proto: 1,
      name: this.port.name(),
      features: [...(this.port.features?.() ?? SESSION_FEATURES)],
      ...(role ? { role } : {})
    }
  }

  private accept(stream: EngineStream): void {
    if ((stream.label === 'mousse.tunnel' || stream.label === 'mousse.botview') && this.gate !== 'open') {
      // A caller refused now (a stale grant, a removed pairing) is refused at once, not held for a hello.
      if (!this.callerNow()) return stream.reset('forbidden')
      return this.whenOpen(
        () => this.accept(stream),
        () => stream.reset('forbidden')
      )
    }
    if (stream.label === 'mousse.tunnel' || stream.label === 'mousse.botview') {
      // The tunnels and the browser views read their own stream; the caller is checked here first, and each one's own
      // refusal as it opens (the editor's; the bot level and the bot's Devices).
      try {
        if (this.closed) throw new NetError('peer_offline')
        this.port.caller(this.connection)
      } catch {
        stream.reset('forbidden')
        return
      }
      const serve = stream.label === 'mousse.tunnel' ? this.port.tunnel : this.port.botview
      if (serve) serve(this.connection, stream)
      else stream.reset('not_supported')
      return
    }
    const channel = new Channel(stream)
    const botLane = stream.label === 'mousse.botrpc' || stream.label === 'mousse.botsub'
    let count = 0
    let sub: HostSubscription | undefined
    /** A thread browser view's stream reads its own messages once its first one named it. */
    let view: ((message: EngineMessage) => void) | undefined
    const refuse = (error: unknown, phone = false): void => {
      // Once this side has answered (an upload refused at its first message, whose chunks were already on the
      // way), what follows is read and dropped: a reset now could discard the answer before it leaves.
      if (!channel.isOpen()) return
      try {
        channel.send({ t: 'error', error: this.wireError(stream.label, error, phone) })
        channel.end()
      } catch {
        channel.reset('internal')
      }
    }
    /** Messages that came before the gate opened, served in order once it does. */
    let held: EngineMessage[] | undefined
    channel.onMessage((message) => {
      if (held) return void held.push(message)
      if (this.gate === 'open') return handle(message)
      if (stream.label === 'mousse.hello') return this.beforeGate(stream, channel, message, (error) => refuse(error))
      // A caller refused now is refused at once, not held for a hello.
      if (!this.callerNow()) return refuse(new NetError('forbidden'))
      held = [message]
      this.whenOpen(
        () => {
          const queued = held ?? []
          held = undefined
          for (const next of queued) handle(next)
        },
        () => {
          held = undefined
          refuse(new NetError('forbidden'))
        }
      )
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
        if (
          first &&
          stream.label === 'mousse.rpc' &&
          message.header.t === 'browser.watch' &&
          this.port.threadview
        ) {
          view = this.port.threadview(caller, channel)
          return view(message)
        }
        if (stream.label === 'mousse.sub' || stream.label === 'mousse.botsub') {
          if (first) {
            if (message.header.t !== 'subscribe') throw new NetError('bad_request')
            // A bot stream only on the bot label, and every other stream only on the thread one.
            const bot = this.port.botStream?.(message.header.stream as StreamId) === true
            if (bot !== (stream.label === 'mousse.botsub')) throw new NetError('forbidden')
            const created = new HostSubscription(
              message.header.stream as StreamId,
              channel,
              caller,
              this.port,
              () => this.subscriptions.delete(created)
            )
            sub = created
            this.subscriptions.add(created)
            channel.onEnd(() => created.drop())
          }
          sub?.request(message.header)
          return
        }
        void this.route(stream.label, channel, message, first, caller, stream.role).catch((error) =>
          refuse(error, phone)
        )
      } catch (error) {
        if (sub) sub.end(error)
        else refuse(error, phone)
      }
    }
  }

  private wireError(label: EngineStream['label'], error: unknown, phone: boolean) {
    const wire = toWireError(error)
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
        if (h.t === 'access.open') {
          if (!first || !this.port.access) throw new NetError('bad_request')
          this.accessChannels.add(channel)
          this.port.access.open(caller, this.connection, channel)
          return
        }
        if (h.t === 'hello') {
          // A hello after the gate opened (another channel): answered as today, with nothing to prove.
          this.calledByHello(caller, h)
          channel.send(this.helloReply(role))
        } else if (h.t === 'pairback') {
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
    const signals = [deadline, this.port.revoked(caller)]
    // The path-switch check's control: the old path closing (PATH_REPLACED) aborts what still runs on it.
    if (engineControl('abort-on-path-replaced')) {
      const replaced = new AbortController()
      this.connection.onClose(() => replaced.abort(new NetError('peer_offline')))
      signals.push(replaced.signal)
    }
    const signal = AbortSignal.any(signals)
    try {
      const result = await this.port.rpc.dispatch(
        h.method,
        h.params,
        typeof h.idem === 'string' ? h.idem : undefined,
        {
          id,
          caller,
          signal,
          deadlineAt: this.port.now() + deadlineMs,
          progress: (data) => {
            if (channel.isOpen()) channel.send({ t: 'progress', data })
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
    if (!this.port.canFetchBlob(stream, blob, caller)) throw new NetError('forbidden')
    const size = this.port.blobs.size(blob)
    const { maxBlobBytes, blobChunkBytes } = engineLimits()
    if (size === undefined || size > maxBlobBytes) throw new NetError('bad_request')
    channel.send({ t: 'blob', bytes: size })
    for (let at = 0; at < size; at += blobChunkBytes) {
      if (!channel.isOpen()) return
      if (!this.port.canFetchBlob(stream, blob, caller)) throw new NetError('forbidden')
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

/**
 * One subscription served to a caller: replay from its cursor, then live records as they are stored, each
 * batch checked again. A cursor the store cannot serve gets `snapshotRequired`, and the caller asks for the
 * snapshot on the same stream.
 */
class HostSubscription {
  live = false
  private cursor?: StreamHead
  private pumping = false
  private ended = false
  /** Counts each `subscribe` and `snapshot.get`: a replay or snapshot that waited for room stops if a newer one began. */
  private run = 0
  constructor(
    readonly stream: StreamId,
    private readonly channel: Channel,
    private readonly caller: EngineCaller,
    private readonly port: EngineHostPort,
    private readonly forget: () => void
  ) {}

  request(h: EngineMessage['header']): void {
    if (this.ended) return
    const run = ++this.run
    const done = (work: Promise<void>): void =>
      void work.catch((error) => {
        if (this.run === run) this.end(error)
      })
    try {
      if (h.t === 'subscribe') done(this.serve(h.after as StreamHead, run))
      else if (h.t === 'snapshot.get') done(this.snapshot(run))
      else if (h.t === 'unsubscribe') this.drop()
      else throw new NetError('bad_request')
    } catch (error) {
      this.end(error)
    }
  }

  /** Waits for room on the stream; answers whether this run still goes on. */
  private async room(run: number): Promise<boolean> {
    await this.channel.drained()
    return this.run === run && !this.ended && this.channel.isOpen()
  }

  private async serve(after: StreamHead, run: number): Promise<void> {
    if (
      !after ||
      !Number.isSafeInteger(after.epoch) ||
      !Number.isSafeInteger(after.seq) ||
      after.epoch < 0 ||
      after.seq < 0
    )
      throw new NetError('bad_request')
    this.live = false
    this.port.assertReadable(this.stream, this.caller)
    const store = this.port.store
    if (store.snapshotReason(this.stream, after)) return this.requireSnapshot()
    const head = store.head(this.stream)
    this.channel.send({ t: 'subscribed', head, replayThrough: head.seq })
    let cursor = { ...after }
    while (cursor.seq < head.seq) {
      const page = this.page(cursor, head.seq)
      if (!page) return this.requireSnapshot()
      cursor = this.send(page)
      if (!(await this.room(run))) return
    }
    this.port.assertReadable(this.stream, this.caller)
    this.channel.send({ t: 'caughtUp' })
    this.cursor = cursor
    this.live = true
    // What was stored while the replay drained goes first: a snapshot stored meanwhile is older than the reply's
    // latest text and would overwrite it if it came after.
    await this.pumpPages()
    // A reply in progress is shown at once, not only with its next update.
    if (this.run === run && this.live && !this.ended)
      for (const delta of this.port.latestDeltas?.(this.stream) ?? [])
        this.delta(delta.data, delta.key)
  }

  /**
   * Sends what was stored after the cursor. Runs on every notification; a batch is checked before it goes, and the
   * next waits for room on the stream (a notification meanwhile finds the pump running, which reads to the head).
   */
  pump(): void {
    void this.pumpPages()
  }
  private async pumpPages(): Promise<void> {
    if (!this.live || this.pumping || this.ended || !this.cursor) return
    this.pumping = true
    const run = this.run
    try {
      for (;;) {
        const head = this.port.store.head(this.stream)
        if (head.epoch !== this.cursor.epoch) {
          this.live = false
          return this.requireSnapshot()
        }
        if (head.seq <= this.cursor.seq) return
        const page = this.page(this.cursor, head.seq)
        if (!page) {
          this.live = false
          return this.requireSnapshot()
        }
        this.cursor = this.send(page)
        if (!(await this.room(run)) || !this.live || !this.cursor) return
      }
    } catch (error) {
      this.end(error)
    } finally {
      this.pumping = false
    }
  }

  delta(data: unknown, key?: string): void {
    if (!this.live || this.ended) return
    try {
      this.port.assertReadable(this.stream, this.caller)
      this.channel.send({ t: 'delta', data, ...(key === undefined ? {} : { key }) })
    } catch (error) {
      this.end(error)
    }
  }

  private async snapshot(run: number): Promise<void> {
    this.live = false
    const reader = this.port.store.openSnapshot(this.stream)
    try {
      let done = false
      while (!done) {
        this.port.assertReadable(this.stream, this.caller)
        const page = reader.next(recordsBudget(), engineLimits().recordsPerMessage)
        done = page.done
        if (!done && !page.records.length) throw new NetError('storage_corrupt')
        this.channel.send(
          { t: 'snapshot', target: reader.target, done, records: page.records.map(meta) },
          parts(page.records)
        )
        if (!done && !(await this.room(run))) return
      }
    } finally {
      reader.close()
    }
  }

  private requireSnapshot(): void {
    this.channel.send({ t: 'snapshotRequired', head: this.port.store.head(this.stream) })
  }

  private page(cursor: StreamHead, through: number): StoredRecord[] | undefined {
    try {
      const page = this.port.store.read(this.stream, cursor, through, recordsBudget())
      if (!page.records.length) throw new NetError('storage_corrupt')
      return page.records
    } catch (error) {
      if (error instanceof NetError && error.code === 'snapshot_required') return undefined
      throw error
    }
  }

  private send(records: StoredRecord[]): StreamHead {
    this.port.assertReadable(this.stream, this.caller)
    this.channel.send({ t: 'records', records: records.map(meta) }, parts(records))
    const last = records.at(-1)!
    return { epoch: last.epoch, seq: last.seq }
  }

  end(error: unknown): void {
    if (this.ended) return
    try {
      if (this.channel.isOpen()) {
        this.channel.send({ t: 'end', error: toWireError(error) })
        this.channel.end()
      }
    } catch {
      this.channel.reset('internal')
    }
    this.drop()
  }

  drop(): void {
    if (this.ended) return
    this.ended = true
    this.live = false
    this.forget()
    // End this computer's half of the stream so neither side's helper keeps a half-closed stream open.
    try {
      this.channel.end()
    } catch {
      this.channel.reset('cancelled')
    }
  }
}

const meta = (record: StoredRecord) => ({
  epoch: record.epoch,
  seq: record.seq,
  recvTs: record.recvTs
})
const parts = (records: StoredRecord[]): Uint8Array[] =>
  records.flatMap((record) => [record.envelope, record.sig])
