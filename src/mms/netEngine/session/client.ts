import { ROUTED_PAGES_CALLER_BYTES } from '../../../shared/bridge/routed'
import type { LiveSubject } from '../../../shared/bridge/live'
import { REMOTE_BOT_LARGE_FILE_BYTES } from '../../../shared/bots/personal/remoteFiles'
import { NetError } from '../../../shared/net/errors'
import { busyError, logBusy } from '../../../shared/net/busy'
import type {
  BlobId,
  EventId,
  RpcId,
  StoredRecord,
  StreamHead,
  StreamId
} from '../../../shared/net'
import type { EphemeralMessage } from '../../../shared/net/wire'
import type {
  SessionState,
  StreamStore,
  SubscriptionHandlers,
  SyncSession
} from '../../net/contracts'
import { SubscriptionReceiver } from '../../net/sync/subscription'
import { engineLimits } from '../limits'
import type { HelloAbout } from './about'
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
  fromWireError,
  GRANT_ROLE,
  isBotLabel,
  isControlLabel,
  REFUSED_HERE,
  SESSION_FEATURES,
  type EngineConnection,
  type EngineLabel
} from './transport'
import { ClientView, type ViewHandlers } from './view'

/** The part of a session that RoutedClient and the Hub use; the peer directory hands one out per node. */
export type BridgeClient = Pick<
  SyncSession,
  | 'rpc'
  | 'rpcResult'
  | 'rpcCancel'
  | 'subscribe'
  | 'getBlob'
  | 'append'
  | 'putBlob'
  | 'state'
  | 'onClosed'
  | 'onEphemeral'
> & {
  /** The bulk write of a value sent with a message; only an engine session has it (`EngineClient.putStaged`). */
  putStaged?(stage: string, offset: number, bytes: Uint8Array | StagedBytes, options?: { signal?: AbortSignal; onHeld?: (received: number) => void }): Promise<number>
  /** Follows a live view of that computer (`EngineClient.view`); only an engine session has it. */
  view?(subject: LiveSubject, handlers: ViewHandlers): { close(): void }
  /** A paged routed reply read whole on the bulk lane; only an engine session has it (`EngineClient.getHeldReply`). */
  getHeldReply?(
    id: string,
    bytes: number,
    options?: { signal?: AbortSignal; deadlineMs?: number; idle?: boolean }
  ): Promise<Uint8Array>
}

/**
 * The bytes of a value from an offset to its end, read a bounded range at a time as the bulk lane takes them (a large
 * file), so only one range is in memory. `byteLength` is how many bytes `chunks` yields in all.
 */
export interface StagedBytes {
  byteLength: number
  chunks(): AsyncIterable<Uint8Array>
}

export interface EngineClientPort {
  store: StreamStore
  /**
   * The engine `verify` callback (§3.4): a record of `stream` is taken only while the stream is bound to this
   * client's pairing and the client is live. No signature or v1 author check: the pinned channel is the proof.
   */
  verify(stream: StreamId, record: StoredRecord, snapshot: boolean, client: EngineClient): void
  /** The session features said in `hello` (`SESSION_FEATURES` without it). */
  features?(): readonly string[]
  /** What this app says of itself in `hello`: its Mousse version and platform. Absent: nothing is said. */
  about?(): HelloAbout
  /**
   * The computer proof of the hello (`computerProof.ts`). Without it, or without a key, this side says a plain hello,
   * as a build before proofs.
   */
  proof?: HelloProofPort
}

/** The label a call rides on: a bot's on the bot label (its own places and credit), every other on the thread one. */
const rpcLabel = (method: string | undefined): EngineLabel =>
  method !== undefined && isBotNetMethod(method) ? 'mousse.botrpc' : 'mousse.rpc'

const recordsOf = (message: EngineMessage): StoredRecord[] => {
  const rows = message.header.records
  if (!Array.isArray(rows) || message.parts.length !== rows.length * 2)
    throw new NetError('bad_request')
  return rows.map((row: { epoch: number; seq: number; recvTs: number }, index) => ({
    epoch: row.epoch,
    seq: row.seq,
    recvTs: row.recvTs,
    envelope: message.parts[index * 2]!,
    sig: message.parts[index * 2 + 1]!
  }))
}

/**
 * This computer's side of one outbound engine connection: the calls, subscriptions, blob reads and staged
 * writes it makes to the pairing `connection.peer`. A path switch (`switchTo`) moves it to a renewed connection
 * of the same pairing: what holds it (the Hub, a routed call) keeps it, and the old connection stays only for
 * the calls still running on it.
 */
export class EngineClient implements BridgeClient {
  private readonly closedListeners = new Set<(error?: Error) => void>()
  private readonly ephemeralListeners = new Set<(message: EphemeralMessage) => void>()
  private readonly subscriptions = new Set<LiveSubscription | ClientView>()
  /**
   * Exchanges still waiting for their answer, by the connection they were sent on (each one's way to fail, given the
   * helper's word for why the connection closed).
   */
  private readonly running = new Map<EngineConnection, Set<(reason: string) => void>>()
  private readonly settledListeners = new Set<() => void>()
  /** Old connections of path switches, kept until their calls are done. */
  private readonly previous = new Set<EngineConnection>()
  private current: EngineConnection
  private closed = false
  constructor(
    connection: EngineConnection,
    readonly port: EngineClientPort
  ) {
    this.current = connection
    this.watch(connection)
  }

  /** The connection new calls and subscriptions use. */
  get connection(): EngineConnection {
    return this.current
  }

  private watch(connection: EngineConnection): void {
    connection.onClose((reason) => {
      this.previous.delete(connection)
      for (const fail of [...(this.running.get(connection) ?? [])]) fail(reason)
      this.wake()
      // An old path of a switch closing ends nothing here: only the current one does.
      if (this.closed || connection !== this.current) return
      this.closed = true
      for (const listener of [...this.closedListeners]) {
        try {
          listener(new NetError('peer_offline'))
        } catch {
          /* Independent listeners. */
        }
      }
    })
  }

  /** This computer's local id for the pairing. */
  get node(): EngineConnection['peer'] {
    return this.connection.peer
  }

  state(): SessionState {
    return !this.closed && this.connection.isOpen() ? 'open' : 'closed'
  }

  /** The `mousse.hello` exchange; the connection is handoff-ready once it answers. */
  async hello(
    name: string,
    deadlineMs = engineLimits().helloDeadlineMs
  ): Promise<{ name: string; features: string[]; role?: string }> {
    const startedAt = Date.now()
    const port = this.port.proof
    const peer = this.connection.peer
    const row = port?.row(peer)
    const self = port?.self()
    const me = port?.endpoint()
    const them = this.connection.endpoint
    const proving = port && row && self && me && them ? { port, row, self, me, them, challenge: newChallenge() } : undefined
    let channel: Channel | undefined
    const reply = await this.exchange(
      'mousse.hello',
      {
        t: 'hello',
        proto: 1,
        name,
        features: [...(this.port.features?.() ?? SESSION_FEATURES)],
        ...this.port.about?.(),
        ...(proving ? helloProofFields(proving.self, proving.challenge, proving.row.ownEnrollment) : {})
      },
      [],
      {
        deadlineMs,
        until: 'hello',
        keepOpen: true,
        after: (opened) => {
          channel = opened
        }
      }
    )
    const answer = readHelloProof(reply.header)
    const refuse = (reason: ProofRefusal, computer?: ComputerId): never => {
      try {
        port?.refused(peer, reason, computer)
      } catch {
        /* Marking the row is best effort. */
      }
      this.close(`proof_refused:${reason}`)
      throw new NetError('peer_key_mismatch', 'The other computer did not prove its computer id.', { details: { reason } })
    }
    if (answer === 'malformed') return refuse('malformed')
    if (proving && answer) {
      const transcript: ProofTranscript = {
        initiatorEndpoint: proving.me,
        responderEndpoint: proving.them,
        initiatorComputer: proving.self.computer,
        responderComputer: answer.computer,
        initiatorChallenge: proving.challenge,
        responderChallenge: answer.challenge,
        initiatorEnrollment: Buffer.from(proving.row.ownEnrollment, 'base64url'),
        responderEnrollment: answer.mine,
        initiatorYours: null,
        responderYours: answer.yours
      }
      const proof = readProof(reply.header.proof)
      if (!proof) return refuse('malformed')
      const checked = checkProof({
        transcript,
        signer: 'responder',
        computerKey: answer.computerKey,
        proof,
        self: proving.self.computer,
        ...(proving.row.pinned ? { pinned: proving.row.pinned } : {})
      })
      if (!checked.ok) refuse(checked.reason)
      else {
        const name = typeof reply.header.name === 'string' ? reply.header.name.slice(0, 200) : ''
        const refusal = proving.port.proven(peer, checked.computer, name)
        if (refusal) refuse(refusal, checked.computer)
      }
      await this.confirmProof(channel!, proving.self.sign(proofTranscript(transcript, 'initiator')), Math.max(1, deadlineMs - (Date.now() - startedAt)))
      // This computer started as a new one while the hello was proving: what it proved is the old id, so this connection
      // is not used, and the next one says hello with the new id.
      if (port?.self()?.computer !== proving.self.computer) {
        this.close('identity_reset')
        throw new NetError('peer_offline', 'This computer started as a new one during the hello.')
      }
    }
    // A plain answer: the row as it is now, since another connection may have pinned it while this hello was out.
    else {
      const current = port?.row(peer)
      if (current?.pinned || current?.required) refuse('proof_required')
    }
    const features = Array.isArray(reply.header.features)
      ? reply.header.features.filter((feature): feature is string => typeof feature === 'string')
      : []
    // This computer's role there (§8.4), from an app that says it.
    const role = typeof reply.header.role === 'string' && GRANT_ROLE.test(reply.header.role) ? reply.header.role : undefined
    return { name: String(reply.header.name ?? ''), features, ...(role ? { role } : {}) }
  }

  /** Sends this side's `hello.proof` on the hello's channel and waits for `hello.ok`. */
  private confirmProof(channel: Channel, proof: Uint8Array, deadlineMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = (error?: NetError): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error)
        else resolve()
      }
      const timer = setTimeout(() => finish(new NetError('deadline_exceeded')), deadlineMs)
      channel.onMessage((message) => {
        if (message.header.t === 'hello.ok') finish()
        else if (message.header.t === 'error') finish(fromWireError(message.header.error))
      })
      channel.onEnd(() => finish(new NetError('peer_offline')))
      try {
        channel.send({ t: 'hello.proof', proof: Buffer.from(proof).toString('base64url') })
      } catch {
        finish(new NetError('peer_offline'))
      }
    })
  }

  /**
   * Opens the one long-lived `access.*` exchange with the other computer (it said `access-ask` in its hello): a
   * `mousse.hello` stream that starts with `access.open` and that both sides then write on. It ends with the
   * connection it was opened on.
   */
  openAccess(): Channel {
    if (this.state() !== 'open') throw new NetError('peer_offline')
    const channel = new Channel(this.current.open('mousse.hello'))
    channel.send({ t: 'access.open' })
    return channel
  }

  /**
   * Asks the other computer to pair back (§5.1 step 4): it records `routes` (this computer's addresses), connects
   * here and answers `pairback.done` once its own hello was answered.
   */
  async pairback(
    request: { routes: string[]; receipt?: string },
    deadlineMs = engineLimits().pairbackDeadlineMs
  ): Promise<void> {
    await this.exchange(
      'mousse.hello',
      {
        t: 'pairback',
        routes: request.routes,
        ...(request.receipt ? { receipt: request.receipt } : {})
      },
      [],
      { deadlineMs, until: 'pairback.done' }
    )
  }

  rpc(
    method: string,
    params: unknown,
    options: {
      id: RpcId
      idem?: string
      deadlineMs: number
      signal?: AbortSignal
      onProgress?: (data: unknown) => void
    }
  ): Promise<unknown> {
    return this.exchange(
      rpcLabel(method),
      {
        t: 'call',
        id: options.id,
        ...(options.idem === undefined ? {} : { idem: options.idem }),
        method,
        params: params ?? null,
        deadline: options.deadlineMs
      },
      [],
      options
    ).then((reply) => reply.header.result)
  }

  /** `method`: the call's, so a bot call's result is asked for on the bot label, where it was made. */
  rpcResult(id: RpcId, options: { deadlineMs: number; signal?: AbortSignal; method?: string }): Promise<unknown> {
    return this.exchange(
      rpcLabel(options.method),
      { t: 'result.get', id, deadline: options.deadlineMs },
      [],
      options
    ).then((reply) => reply.header.result)
  }

  async rpcCancel(id: RpcId, method?: string): Promise<void> {
    const deadlineMs = engineLimits().cancelDeadlineMs
    await this.exchange(rpcLabel(method), { t: 'cancel', id, deadline: deadlineMs }, [], { deadlineMs })
  }

  async getBlob(
    stream: StreamId,
    blob: BlobId,
    options?: { signal?: AbortSignal }
  ): Promise<Uint8Array> {
    const chunks: Uint8Array[] = []
    let size = -1
    await this.exchange('mousse.blob', { t: 'get', stream, blob }, [], {
      deadlineMs: engineLimits().blobDeadlineMs,
      signal: options?.signal,
      until: 'done',
      onMessage: (message) => {
        if (message.header.t === 'blob') size = Number(message.header.bytes)
        else if (message.header.t === 'bytes' && message.parts[0]) chunks.push(message.parts[0])
      }
    })
    const bytes = Buffer.concat(chunks)
    if (bytes.length !== size) throw new NetError('bad_request')
    return bytes
  }

  /**
   * A paged routed reply read whole (`mousse.blob` `{ t: 'reply', id }`): one stream for the bytes `routed.page` would
   * carry a page per call. `bytes` is the paged reply's length: a stream that says another, or carries more, is refused
   * as it comes, before more is kept. The caller checks the bytes against the paged reply's hash.
   */
  async getHeldReply(
    id: string,
    bytes: number,
    options?: { signal?: AbortSignal; deadlineMs?: number; idle?: boolean }
  ): Promise<Uint8Array> {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > ROUTED_PAGES_CALLER_BYTES) throw new NetError('bad_request')
    const chunks: Uint8Array[] = []
    let size = -1,
      received = 0
    await this.exchange('mousse.blob', { t: 'reply', id }, [], {
      // Callers that pass a call deadline bound the whole read; streaming callers default to the idle blob timeout.
      deadlineMs: options?.deadlineMs ?? engineLimits().blobDeadlineMs,
      idle: options?.idle ?? true,
      signal: options?.signal,
      until: 'done',
      onMessage: (message) => {
        if (message.header.t === 'blob') {
          size = Number(message.header.bytes)
          if (size !== bytes) throw new NetError('bad_request')
        } else if (message.header.t === 'bytes' && message.parts[0]) {
          received += message.parts[0].byteLength
          if (size !== bytes || received > bytes) throw new NetError('bad_request')
          chunks.push(message.parts[0])
        }
      }
    })
    const whole = Buffer.concat(chunks)
    if (whole.length !== bytes) throw new NetError('bad_request')
    return whole
  }

  /**
   * A bot's file read whole (`mousse.blob` `{ t: 'botFile', botId, path }`): its raw bytes in one stream, where
   * `bots.chat.file` carries 40 KiB of base64 per call. A stream larger than a bot's file may be, or that carries more
   * than it said, is refused as it comes. It gives up only when nothing has come for `blobDeadlineMs`.
   */
  async getBotFile(botId: string, path: string, options?: { signal?: AbortSignal }): Promise<{ bytes: Uint8Array; mime: string; name: string }> {
    const chunks: Uint8Array[] = []
    let size = -1,
      received = 0,
      mime = 'application/octet-stream',
      name = ''
    await this.exchange('mousse.blob', { t: 'botFile', botId, path }, [], {
      // From the last chunk that came: a file of up to 50 MiB on a slow link that keeps moving gets there.
      deadlineMs: engineLimits().blobDeadlineMs,
      idle: true,
      signal: options?.signal,
      until: 'done',
      onMessage: (message) => {
        if (message.header.t === 'blob') {
          size = Number(message.header.bytes)
          if (!Number.isSafeInteger(size) || size < 0 || size > REMOTE_BOT_LARGE_FILE_BYTES) throw new NetError('bad_request')
          if (typeof message.header.mime === 'string') mime = message.header.mime
          if (typeof message.header.name === 'string') name = message.header.name
        } else if (message.header.t === 'bytes' && message.parts[0]) {
          received += message.parts[0].byteLength
          if (size < 0 || received > size) throw new NetError('bad_request')
          chunks.push(message.parts[0])
        }
      }
    })
    const whole = Buffer.concat(chunks)
    if (whole.length !== size) throw new NetError('bad_request')
    return { bytes: whole, mime, name }
  }

  async append(
    stream: StreamId,
    id: EventId,
    envelope: Uint8Array,
    sig: Uint8Array
  ): Promise<{ epoch: number; seq: number; recvTs: number }> {
    const reply = await this.exchange('mousse.put', { t: 'append', stream, id }, [envelope, sig], {
      deadlineMs: engineLimits().appendDeadlineMs,
      until: 'appended'
    })
    return {
      epoch: Number(reply.header.epoch),
      seq: Number(reply.header.seq),
      recvTs: Number(reply.header.recvTs)
    }
  }

  async putBlob(stream: StreamId, blob: BlobId, bytes: Uint8Array, sealed: boolean): Promise<void> {
    if (sealed) throw new NetError('forbidden')
    await this.exchange(
      'mousse.put',
      { t: 'blob.put', stream, blob, bytes: bytes.byteLength, sealed: false },
      [],
      {
        deadlineMs: engineLimits().blobDeadlineMs,
        until: 'stored',
        after: async (channel) => {
          const chunk = engineLimits().blobChunkBytes
          for (let at = 0; at < bytes.byteLength; at += chunk) {
            channel.send({ t: 'bytes' }, [bytes.subarray(at, at + chunk)])
            // A slow host holds the next chunk back here, not in memory.
            await channel.drained()
            if (!channel.isOpen()) return
          }
          channel.send({ t: 'commit' })
        }
      }
    )
  }

  /**
   * Sends the bytes of a value the other computer holds for a message (`routed.send.open`) on the bulk lane, from
   * `offset`, which must be what it holds: `bytes` is the rest of the value. It saves as it goes and says how much it
   * holds (`onHeld`); the wait ends only when it has said nothing for `uploadIdleMs`, so a slow link that keeps moving
   * gets there. Answers what it holds at the end: the whole value.
   */
  async putStaged(
    stage: string,
    offset: number,
    bytes: Uint8Array | StagedBytes,
    options: { signal?: AbortSignal; onHeld?: (received: number) => void } = {}
  ): Promise<number> {
    const reply = await this.exchange(
      'mousse.put',
      { t: 'stage.put', stage, offset, bytes: bytes.byteLength },
      [],
      {
        deadlineMs: engineLimits().uploadIdleMs,
        idle: true,
        signal: options.signal,
        until: 'stored',
        onMessage: (message) => {
          if (message.header.t === 'held') options.onHeld?.(Number(message.header.received))
        },
        after: async (channel) => {
          const chunk = engineLimits().blobChunkBytes
          let sent = 0
          // Bytes in memory go as they are; bytes read a range at a time are read only as the link takes them.
          // A stream refused while a read was pending is no longer this put's: a newer one sends instead.
          for await (const read of bytes instanceof Uint8Array ? [bytes] : bytes.chunks()) {
            if (!channel.isOpen()) return
            for (let at = 0; at < read.byteLength; at += chunk) {
              const part = read.subarray(at, at + chunk)
              sent += part.byteLength
              if (sent > bytes.byteLength) throw new NetError('bad_request')
              channel.send({ t: 'bytes' }, [part])
              // A slow link holds the next chunk back here, not in memory.
              await channel.drained()
              if (!channel.isOpen()) return
            }
          }
          if (!channel.isOpen()) return
          if (sent !== bytes.byteLength) throw new NetError('bad_request')
          channel.send({ t: 'commit' })
        }
      }
    )
    const received = Number(reply.header.received)
    if (!Number.isSafeInteger(received)) throw new NetError('bad_request')
    return received
  }

  /** Follows `subject` on the other computer until closed, across path switches (`docs/plans/live-views.md`). */
  view(subject: LiveSubject, handlers: ViewHandlers): { close(): void } {
    if (this.state() !== 'open') throw new NetError('peer_offline')
    const offClosed = this.onClosed(() => view.fail(new NetError('peer_offline')))
    const view: ClientView = new ClientView(subject, handlers, () => {
      offClosed()
      this.subscriptions.delete(view)
    })
    this.subscriptions.add(view)
    try {
      view.start(this.connection)
    } catch (error) {
      view.close()
      throw error
    }
    return { close: () => view.close() }
  }

  subscribe(stream: StreamId, handlers: SubscriptionHandlers): { close(): void } {
    if (this.state() !== 'open') throw new NetError('peer_offline')
    const subscription = new LiveSubscription(this, stream, handlers, () =>
      this.subscriptions.delete(subscription)
    )
    this.subscriptions.add(subscription)
    subscription.start()
    return { close: () => subscription.close() }
  }

  /**
   * The path switch (§3.6) onto `next`, a renewed connection of this pairing that answered hello: every live
   * subscription subscribes again there from this computer's cursor, and once each has its head they all move
   * over and new calls use `next`; one subscribed meanwhile moves with them. If any fails first, nothing moves and
   * the old path stays (it rejects). Calls
   * already running stay on the old connection; `drained` waits for them.
   */
  async switchTo(next: EngineConnection, deadlineMs: number): Promise<EngineConnection> {
    if (this.state() !== 'open' || !next.isOpen()) throw new NetError('peer_offline')
    const old = this.current
    const prepared: Prepared[] = []
    const moving = new Set<LiveSubscription | ClientView>()
    // Once one prepare failed, the others still under way end their streams on `next` as soon as they are ready:
    // nothing moves, and none may stay open there holding a place.
    let failed = false
    try {
      // A subscription opened while these prepare (it starts on the old path) is prepared too, until none is
      // left: from the last check to the move nothing waits, so none can open in between.
      for (;;) {
        const fresh = [...this.subscriptions].filter((subscription) => !moving.has(subscription))
        if (!fresh.length) break
        for (const subscription of fresh) moving.add(subscription)
        await Promise.all(
          fresh.map(async (subscription) => {
            const ready = await subscription.prepare(next, deadlineMs)
            if (ready && failed) ready.abort()
            else if (ready) prepared.push(ready)
          })
        )
        if (this.state() !== 'open' || !next.isOpen()) throw new NetError('peer_offline')
      }
    } catch (error) {
      failed = true
      for (const ready of prepared.splice(0)) ready.abort()
      throw error
    }
    this.current = next
    this.previous.add(old)
    this.watch(next)
    for (const ready of prepared) ready.commit()
    return old
  }

  /**
   * Resolves once nothing sent on `old` waits for its answer, or after `ms` (the calls left are cut off when
   * `old` closes and asked for again on the current connection), or when `old` closes.
   */
  drained(old: EngineConnection, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const check = (): void => {
        if (this.running.get(old)?.size && old.isOpen() && !this.closed) return
        clearTimeout(timer)
        this.settledListeners.delete(check)
        resolve()
      }
      const timer = setTimeout(() => {
        this.settledListeners.delete(check)
        resolve()
      }, ms)
      this.settledListeners.add(check)
      check()
    })
  }

  /** Ends this computer's use of every connection it holds (the current one and old ones still draining). */
  close(reason: string): void {
    for (const connection of [...this.previous]) connection.close(reason)
    this.current.close(reason)
  }

  private wake(): void {
    for (const listener of [...this.settledListeners]) listener()
  }

  /** @internal A delta a subscription received. */
  emit(stream: StreamId, data: unknown): void {
    this.emitDelta(stream, data)
  }

  onEphemeral(listener: (message: EphemeralMessage) => void): () => void {
    this.ephemeralListeners.add(listener)
    return () => this.ephemeralListeners.delete(listener)
  }

  onClosed(listener: (error?: Error) => void): () => void {
    this.closedListeners.add(listener)
    return () => this.closedListeners.delete(listener)
  }

  private emitDelta(stream: StreamId, data: unknown): void {
    const message: EphemeralMessage = { t: 'ephemeral', stream, kind: 'delta', data }
    for (const listener of [...this.ephemeralListeners]) {
      try {
        listener(message)
      } catch {
        /* Independent listeners. */
      }
    }
  }

  /**
   * Opens a stream, sends one request and waits for its answer (`result`, or the message named in `until`).
   * A lost connection is `peer_offline` (`linkLost`), the deadline `deadline_exceeded`, the signal `cancelled`.
   */
  private exchange(
    label: EngineLabel,
    header: EngineMessage['header'],
    parts: Uint8Array[],
    options: {
      deadlineMs: number
      signal?: AbortSignal
      onProgress?: (data: unknown) => void
      onMessage?: (message: EngineMessage) => void
      until?: string
      keepOpen?: boolean
      after?: (channel: Channel) => void | Promise<void>
      /** The deadline counts from the last message the other computer sent, not from the start. */
      idle?: boolean
    }
  ): Promise<EngineMessage> {
    if (this.state() !== 'open') return Promise.reject(new NetError('peer_offline'))
    if (options.signal?.aborted) return Promise.reject(new NetError('cancelled'))
    return new Promise<EngineMessage>((resolve, reject) => {
      const method = typeof header.method === 'string' ? header.method : undefined
      const on = this.current
      const startedAt = Date.now()
      let channel: Channel | undefined
      // How many times the other computer refused the stream unread, and whether the exchange waits to open it again.
      let refusals = 0
      let firstRefusal: number | undefined
      let waitingToReopen = false
      // Who refused the last open: this computer had no place for it (`REFUSED_HERE`), or the other one refused it.
      let refusedHere = false
      let reopen: ReturnType<typeof setTimeout> | undefined
      const lost = (reason: string): void => finish(linkLost(reason))
      const running = this.running.get(on) ?? new Set<(reason: string) => void>()
      running.add(lost)
      this.running.set(on, running)
      let settled = false
      const finish = (error: NetError | undefined, message?: EngineMessage): void => {
        if (settled) return
        settled = true
        running.delete(lost)
        if (!running.size && this.running.get(on) === running) this.running.delete(on)
        this.wake()
        clearTimeout(timer)
        clearTimeout(reopen)
        options.signal?.removeEventListener('abort', abort)
        if (error) {
          channel?.reset(error.code)
          reject(error)
        } else {
          if (!options.keepOpen) channel?.end()
          resolve(message!)
        }
      }
      const abort = (): void => finish(new NetError('cancelled'))
      // Still refused when its time is up: busy, not offline, and nothing ran there. It names which computer refused
      // and the limit, and the service log says so (`logBusy`).
      const busy = (): NetError => {
        const limits = engineLimits()
        const waitedMs = firstRefusal === undefined ? 0 : Date.now() - firstRefusal
        // This computer's places for the label's streams (bot and control streams have places of their own).
        const here = isBotLabel(label)
          ? ('botStreamsPerConnection' as const)
          : isControlLabel(label)
            ? ('controlStreamsPerConnection' as const)
            : ('appStreamsPerConnection' as const)
        const details = refusedHere
          ? { limit: here, value: limits[here], side: 'this_computer' as const }
          : // Its app's places for calls or its helper's (`STREAMS_PER_CONNECTION`): a stream reset says only that it was refused.
            { limit: 'streamsPerConnection', side: 'other_computer' as const }
        logBusy(
          `exchange:${on.peer}:${details.side}`,
          `${method ?? label} to ${on.peer} refused as busy by ${details.side === 'this_computer' ? 'this computer' : 'the other computer'} (${details.limit}${refusedHere ? ` ${limits[here]}` : ''}) after ${refusals} tries in ${waitedMs} ms`
        )
        return busyError({ ...details, label, refusals, waitedMs })
      }
      const expire = (): void => finish(waitingToReopen ? busy() : new NetError('deadline_exceeded'))
      let timer = setTimeout(expire, options.deadlineMs)
      options.signal?.addEventListener('abort', abort, { once: true })
      const failed = (error: unknown): void =>
        finish(error instanceof NetError ? error : new NetError('internal'))
      const open = (): void => {
        waitingToReopen = false
        const openedAt = Date.now()
        const opened = new Channel(on.open(label, method))
        channel = opened
        let answered = false
        opened.onEnd((reason) => {
          if (settled || opened !== channel) return
          // Refused before it was read (no room for another stream there yet, or here: it waited for a place on this
          // side as long as it may): the connection is fine and nothing ran, so the same request opens again after a
          // short wait that grows, quietly, for at most `busyRetryMs` from the first try. Still refused then: busy.
          // The last try must also end, refused or not, before the deadline (a try may wait `refusedStreamWaitMs` for a
          // place here), so a short call says busy instead of "did not answer" for a request that never left.
          if (!answered && REFUSED_STREAM.has(reason ?? '') && on.isOpen()) {
            const limits = engineLimits()
            const now = Date.now()
            firstRefusal ??= openedAt
            refusedHere = reason === REFUSED_HERE
            const left =
              Math.min(firstRefusal + limits.busyRetryMs, startedAt + options.deadlineMs - limits.refusedStreamWaitMs) - now
            if (left <= 0) return finish(busy())
            waitingToReopen = true
            const backoff = Math.min(limits.refusedStreamRetryMaxMs, limits.refusedStreamRetryFirstMs * 2 ** refusals++)
            reopen = setTimeout(() => {
              if (settled) return
              try {
                open()
              } catch (error) {
                failed(error)
              }
            }, Math.min(backoff, left))
            return
          }
          // Ended with its connection, which may say the other computer stopped answering (`linkLost`).
          finish(linkLost(reason ?? ''))
        })
        opened.onMessage((message) => {
          answered = true
          if (options.idle && !settled) {
            clearTimeout(timer)
            timer = setTimeout(expire, options.deadlineMs)
          }
          const t = message.header.t
          if (t === 'error') return finish(fromWireError(message.header.error))
          if (t === 'progress') {
            try {
              options.onProgress?.(message.header.data)
            } catch {
              /* A progress listener does not end the call. */
            }
            return
          }
          if (t === (options.until ?? 'result')) return finish(undefined, message)
          try {
            options.onMessage?.(message)
          } catch (error) {
            finish(error instanceof NetError ? error : new NetError('internal'))
          }
        })
        opened.send(header, parts)
        // What follows on a stream since refused (waiting to open again, or opened again) or ended no longer decides the exchange.
        void Promise.resolve(options.after?.(opened)).catch((error: unknown) => {
          if (opened === channel && opened.isOpen()) failed(error)
        })
      }
      try {
        open()
      } catch (error) {
        failed(error)
      }
    })
  }
}

/**
 * The error of an exchange whose connection closed under it: `peer_offline`, with `details.reason: 'unresponsive'` when
 * the helper closed it because the other computer stopped answering (`isUnresponsive`). It is a link loss either way.
 */
function linkLost(reason: string): NetError {
  return reason === 'unresponsive'
    ? new NetError('peer_offline', 'The other computer stopped answering.', { details: { reason } })
    : new NetError('peer_offline')
}

/**
 * The reset words of a stream the other computer refused before reading anything (`HelperConnection.incoming` with no
 * room on the connection yet): `refused` as the app says it, `refused_stream` as it crosses the wire. An open that
 * found no place on this side for `refusedStreamWaitMs` (`HelperConnection.open`) ends `REFUSED_HERE`.
 */
const REFUSED_STREAM: ReadonlySet<string> = new Set(['refused', 'refused_stream', REFUSED_HERE])

/** A subscription subscribed again on a renewed connection, waiting to move there. */
interface Prepared {
  commit(): void
  abort(): void
}

type ErrorCode = import('../../../shared/net/errors').NetErrorCode

/**
 * One subscription of a client. Its channel is on the client's current connection; a path switch subscribes it
 * again on the renewed one (`prepare`) and moves it there (`commit`), so whoever holds it sees no change.
 */
class LiveSubscription {
  private channel?: Channel
  private stopped = false
  private snapshotHead?: StreamHead
  private readonly offClosed: () => void
  private readonly receiver: SubscriptionReceiver
  private readonly lane?: 'bot'
  constructor(
    private readonly client: EngineClient,
    readonly stream: StreamId,
    handlers: SubscriptionHandlers,
    private readonly gone: () => void
  ) {
    if (handlers.lane === 'bot') this.lane = 'bot'
    const { port } = client
    this.offClosed = client.onClosed(() => this.fail('peer_offline'))
    this.receiver = new SubscriptionReceiver(
      stream,
      port.store,
      handlers,
      (record, snapshot) => port.verify(stream, record, snapshot, client),
      (snapshot) => this.send(snapshot ? { t: 'snapshot.get' } : this.subscribeHeader())
    )
  }

  /** A bot stream (the bots feed, a bot's chat) rides on the bot label; every other on the thread one. */
  private get label(): EngineLabel {
    return this.lane === 'bot' ? 'mousse.botsub' : 'mousse.sub'
  }

  start(): void {
    const channel = new Channel(this.client.connection.open(this.label))
    this.channel = channel
    channel.onEnd((reason) => this.ended(channel, reason))
    channel.onMessage((message) => {
      if (this.channel === channel) this.handle(message)
    })
    this.send(this.subscribeHeader())
  }

  /**
   * Subscribes again on `next` from this computer's cursor and resolves once the owner answered with its head.
   * What comes after waits until `commit`. Nothing to move (stopped) resolves undefined.
   */
  prepare(next: EngineConnection, deadlineMs: number): Promise<Prepared | undefined> {
    if (this.stopped) return Promise.resolve(undefined)
    return new Promise<Prepared | undefined>((resolve, reject) => {
      const channel = new Channel(next.open(this.label))
      const early: EngineMessage[] = []
      let phase: 'waiting' | 'ready' | 'moved' | 'dropped' = 'waiting'
      let endedWith: { reason?: string } | undefined
      const drop = (): void => {
        if (phase === 'moved' || phase === 'dropped') return
        phase = 'dropped'
        clearTimeout(timer)
        this.closeChannel(channel)
      }
      const refuse = (error: NetError): void => {
        if (phase !== 'waiting') return
        drop()
        reject(error)
      }
      const timer = setTimeout(() => refuse(new NetError('deadline_exceeded')), deadlineMs)
      channel.onEnd((reason) => {
        if (phase === 'waiting') return refuse(new NetError('peer_offline'))
        if (phase === 'ready') endedWith = { ...(reason === undefined ? {} : { reason }) }
        else if (phase === 'moved') this.ended(channel, reason)
      })
      channel.onMessage((message) => {
        if (phase === 'moved') {
          if (this.channel === channel) this.handle(message)
          return
        }
        if (phase === 'dropped') return
        const t = message.header.t
        if (phase === 'waiting' && (t === 'end' || t === 'error'))
          return refuse(fromWireError(message.header.error))
        // Deltas are display notes the old channel carries until the move; this one's are not shown twice.
        if (t !== 'delta') early.push(message)
        if (phase === 'waiting' && t === 'subscribed') {
          phase = 'ready'
          clearTimeout(timer)
          resolve({ commit, abort: drop })
        }
      })
      const commit = (): void => {
        if (phase !== 'ready') return
        // Closed or failed while it was being prepared: its stream on the new path goes too. Moved first, it would
        // stay open there, holding a stream place on both computers for as long as that connection lasts.
        if (this.stopped) return drop()
        phase = 'moved'
        const old = this.channel
        this.channel = channel
        this.closeChannel(old)
        // From the head the owner gave here: what the old channel already stored is skipped as a repeat.
        this.receiver.close()
        for (const message of early.splice(0)) {
          if (this.stopped || this.channel !== channel) return
          this.handle(message.header.t === 'subscribed' ? this.caughtUpTo(message) : message)
        }
        if (endedWith) this.ended(channel, endedWith.reason)
      }
      try {
        channel.send(this.subscribeHeader())
      } catch {
        refuse(new NetError('peer_offline'))
      }
    })
  }

  close(): void {
    if (this.stopped) return
    this.stopped = true
    this.offClosed()
    this.gone()
    this.receiver.close()
    this.closeChannel(this.channel)
  }

  /**
   * Ends a subscription's stream cleanly (`unsubscribe` + FIN) and resets it after a short linger if an older peer
   * leaves its half open, so it never leaks a connection stream slot.
   */
  private closeChannel(channel: Channel | undefined): void {
    if (!channel) return
    const alreadyEnded = !channel.isOpen()
    let peerEnded = alreadyEnded
    const timer = alreadyEnded
      ? undefined
      : setTimeout(() => {
          if (!peerEnded) channel.reset('cancelled')
        }, engineLimits().tunnelCloseLingerMs)
    timer?.unref?.()
    if (!alreadyEnded) {
      channel.onEnd(() => {
        peerEnded = true
        clearTimeout(timer)
      })
    }
    try {
      channel.send({ t: 'unsubscribe' })
      channel.end()
    } catch {
      clearTimeout(timer)
      channel.reset('cancelled')
    }
  }

  /**
   * The new channel's `subscribed`, with its head moved up to the cursor here when the old channel stored more
   * since (same generation): those records come on the new channel too and are skipped as repeats.
   */
  private caughtUpTo(message: EngineMessage): EngineMessage {
    const head = message.header.head as StreamHead | undefined
    const cursor = this.client.port.store.cursor(this.stream)
    if (!head || cursor.epoch !== head.epoch || cursor.seq <= head.seq) return message
    return {
      ...message,
      header: {
        ...message.header,
        head: { epoch: head.epoch, seq: cursor.seq },
        replayThrough: cursor.seq
      }
    }
  }

  private subscribeHeader(): EngineMessage['header'] {
    return {
      t: 'subscribe',
      stream: this.stream,
      after: this.client.port.store.cursor(this.stream)
    }
  }

  private ended(channel: Channel, reason: string | undefined): void {
    if (this.channel !== channel) return
    // Refused before it opened (no place for it, here or there): the connection is fine and the other computer busy.
    this.fail(reason === undefined ? 'cancelled' : REFUSED_STREAM.has(reason) ? 'rate_limited' : 'peer_offline')
  }

  private fail(code: ErrorCode): void {
    if (this.stopped) return
    this.stopped = true
    this.offClosed()
    this.gone()
    this.channel?.reset(code)
    this.receiver.error(code)
  }

  private send(header: EngineMessage['header']): void {
    if (this.stopped) return
    try {
      this.channel!.send(header)
    } catch (error) {
      this.fail(error instanceof NetError ? error.code : 'internal')
    }
  }

  private handle(message: EngineMessage): void {
    if (this.stopped) return
    const h = message.header
    try {
      switch (h.t) {
        case 'subscribed':
          this.snapshotHead = h.head as StreamHead
          return this.receiver.subscribed(h.head as StreamHead, Number(h.replayThrough))
        case 'records':
          return this.receiver.receive(recordsOf(message))
        case 'caughtUp':
          return this.receiver.caughtUp()
        case 'snapshotRequired':
          return this.receiver.snapshotRequired(h.head as StreamHead)
        case 'snapshot':
          return this.receiver.snapshotChunk(
            h.target as StreamHead,
            recordsOf(message),
            h.done === true
          )
        case 'delta':
          return this.client.emit(this.stream, h.data)
        case 'end':
        case 'error':
          return this.fail(fromWireError(h.error).code)
        default:
          throw new NetError('bad_request')
      }
    } catch (error) {
      // The cursor here is ahead of or in another generation than the owner's: take its snapshot.
      if (error instanceof NetError && error.code === 'snapshot_required' && this.snapshotHead)
        return this.receiver.snapshotRequired(this.snapshotHead)
      this.fail(error instanceof NetError ? error.code : 'internal')
    }
  }
}
