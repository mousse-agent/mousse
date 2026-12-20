import { isBotActionRefusalCode } from '../../../shared/bots/personal/actionRefusal'
import { isBotFileAccessRefusalReason } from '../../../shared/bots/personal/fileAccess'
import { isBotSettingRefusalReason } from '../../../shared/bots/personal/localServers'
import { createHash, timingSafeEqual } from 'node:crypto'
import type {
  BlobId,
  EventId,
  NodeDelegation,
  Roster,
  RpcArtifactRef,
  RpcId,
  Signed,
  SpaceId,
  SpaceDiscoveryGetMessage,
  SpaceIdentityGetMessage,
  SpaceStreamDiscoveryProof,
  SnapshotReason,
  StoredRecord,
  StreamDescriptor,
  StreamHead,
  StreamId,
  TunnelMessage,
  UserId,
  WireError,
  WireMessage
} from '../../../shared/net'
import { isBlobId, isId } from '../../../shared/net/ids'
import { isTransportError } from '../link/secureChannel'
import {
  NetError,
  NET_ERRORS,
  forbiddenReason,
  isForbiddenReason,
  type NetErrorCode
} from '../../../shared/net/errors'
import { laneFor } from '../../../shared/net/wire'
import { SESSION_CAPABILITIES, type SessionCapability } from '../../../shared/net/capabilities'
import {
  BLOB_CHUNK_BYTES,
  DEFAULT_MAX_BLOB_BYTES,
  NET_PROTO_MAJOR,
  NET_PROTO_MINOR,
  PREAUTH_DEADLINE_MS,
  PREAUTH_MAX_BYTES,
  SESSION_MAX_BLOB_TRANSFERS,
  SESSION_MAX_INFLIGHT_RPCS,
  SESSION_MAX_LIVE_QUEUE_BYTES,
  SESSION_MAX_LIVE_QUEUE_RECORDS,
  SESSION_MAX_SUBSCRIPTIONS,
  SESSION_PING_INTERVAL_MS,
  SNAPSHOT_FINISH_DEADLINE_MS,
  SESSION_MAX_SPACE_PROOFS,
  SPACE_PROOF_DEADLINE_MS
} from '../../../shared/net/limits'
import { validateSignedDocument } from '../../../shared/net/schemas'
import type {
  BlobStore,
  BlobUpload,
  Clock,
  IdentityService,
  Mux,
  MuxMessage,
  MuxSendOptions,
  QualifiedClockEstimate,
  SecureChannel,
  SessionState,
  SessionTunnelPort,
  SnapshotReader,
  StreamAuthority,
  StreamStore,
  SubscriptionHandlers,
  SyncSession,
  TunnelLink
} from '../contracts'
import { createMux } from '../link/mux'
import { systemClock } from '../clock'
import { decodeEnvelope, encodeMessage, parseProtocolJson } from './codec'
import { SubscriptionReceiver } from './subscription'

/** The durable RPC executor owns request aliases, idempotency and effect recovery. */
export interface SessionRpcPort {
  request(
    message: Extract<WireMessage, { t: 'rpc.request' }>,
    peer: SyncSession['peer'],
    signal: AbortSignal,
    progress: (data: unknown) => void | Promise<void>,
    session?: { carrier?: string; connection?: AbortSignal }
  ): Promise<unknown>
  result(id: RpcId, peer: SyncSession['peer']): Promise<unknown>
  cancel(id: RpcId, peer: SyncSession['peer']): Promise<void>
}
export interface SessionDiscoveryPort {
  get(request: SpaceDiscoveryGetMessage, peer: SyncSession['peer']): SpaceStreamDiscoveryProof
  revalidate(
    request: SpaceDiscoveryGetMessage,
    proof: SpaceStreamDiscoveryProof,
    peer: SyncSession['peer']
  ): void
  /** Original recipient leases needed by independently verified controls; retained as history only. */
  evidence?(
    request: SpaceDiscoveryGetMessage,
    proof: SpaceStreamDiscoveryProof,
    peer: SyncSession['peer']
  ): readonly Signed[]
  /** Original recipient proof for incremental/snapshot controls, never CURRENT authority. */
  recordEvidence?(
    stream: StreamId,
    records: readonly StoredRecord[],
    peer: SyncSession['peer']
  ): readonly Signed[]
}
export interface SessionIdentityPort {
  get(request: SpaceIdentityGetMessage, peer: SyncSession['peer']): Signed
  revalidate(request: SpaceIdentityGetMessage, roster: Signed, peer: SyncSession['peer']): void
}

export interface SyncSessionOptions {
  channel: SecureChannel
  /** Omit to construct the production mux with exact preauth byte accounting. */
  mux?: Mux
  /** Gateway-owned mux already accounts accepted application DATA bytes. */
  muxHasPreauthObserver?: boolean
  initialHello?: MuxMessage
  initialPreauthBytes?: number
  preauthDeadlineMs?: number
  identity: IdentityService
  store: StreamStore
  authority?: StreamAuthority
  blobs?: BlobStore
  rpc?: SessionRpcPort
  /** Receives the `tunnel.*` messages. Without it `tunnel.v1` is not offered and the lane is never used. */
  tunnels?: SessionTunnelPort
  discovery?: SessionDiscoveryPort
  spaceIdentity?: SessionIdentityPort
  clock?: Clock
  capabilities?: SessionCapability[]
  /** Already trusted stream scope. Space membership/projection guards must be supplied. */
  canReceive?: (descriptor: StreamDescriptor, peer: SyncSession['peer']) => boolean
  verifyRecord?: (record: StoredRecord, descriptor: StreamDescriptor, snapshot: boolean) => void
  /** End-to-end current delegation, signature and persistent counter validation. */
  verifyPresence?: (
    message: Extract<WireMessage, { t: 'presence' }>,
    peer: SyncSession['peer']
  ) => boolean
  localRoutes?: () => Signed
  onPeerRoutes?: (routes: Signed, peer: SyncSession['peer']) => void
  /**
   * The port of this computer's automatic LAN listener, told to a peer of the same user once the session is open
   * (`lan.port.v1`). Without it the capability is not offered.
   */
  lanPort?: () => number | undefined
  /** A peer of the same user told its LAN listener port; at most once per session. */
  onPeerLanPort?: (port: number, peer: SyncSession['peer']) => void
  /** Bounded retained evidence for a prepared Space snapshot; never grants a pin. */
  retainRosterEvidence?: (roster: Signed, peer: SyncSession['peer']) => void
  onAuthenticated?: () => void
  /**
   * Whether this computer opens a session with the peer at all, asked once the peer is authenticated and its routes
   * are kept, before this side acknowledges its hello. Throwing refuses it: the peer is sent a `goAway` carrying the
   * error (and its refusal reason), and the session ends.
   */
  admitPeer?: (peer: SyncSession['peer']) => void
  /** The inbound carrier this session arrived on, passed to RPC handlers. */
  carrier?: string
  signal?: AbortSignal
  /** Trusted local archive fence, inherited by every new session. */
  isStreamQuiesced?: (stream: StreamId) => boolean
  isSpaceQuiesced?: (space: SpaceId) => boolean
  /**
   * The owner of this computer blocked the peer for this stream. The peer is told `forbidden` for
   * that stream alone, and the connection stays up, unlike an authorization failure, which ends it.
   */
  isStreamBlocked?: (stream: StreamId, peer: SyncSession['peer']) => boolean
  /** The latest delta of each reply in progress on a stream, sent right after its `caughtUp`. */
  latestDeltas?: (stream: StreamId) => Array<{ data: unknown; key: string }>
}

type Pending = {
  resolve(value: unknown): void
  reject(error: unknown): void
  cancel(): void
  progress?: (value: unknown) => void
  request?: WireMessage
}
type Upload = { upload: BlobUpload; stream: StreamId; size: number; sealed: boolean }
type Download = { stream: StreamId; chunks: Buffer[]; bytes: number }
type JobScope = { stream?: StreamId; space?: SpaceId; rpc?: boolean }
type SessionJob = JobScope & { controller?: AbortController }
type LiveQueue = { tail: Promise<void>; records: number; bytes: number; overflowed: boolean }
/** How long an RPC answer waits before trying again when the control queue is full. */
const RPC_RESULT_RETRY_MS = 50
const equalKey = (a: string, b: string): boolean => {
  const x = Buffer.from(a, 'base64url'),
    y = Buffer.from(b, 'base64url')
  return x.length === y.length && timingSafeEqual(x, y)
}
/** Why a routed call was refused; the only detail of a refusal that crosses the wire. */
const FORBIDDEN_REASON_PREFIX = 'forbidden.'
const APPLICATION_REASON_PREFIX = 'application.'
/**
 * A bot create refused for its model before anything was made (`BotCreateModelRefused`). An older peer reads this
 * reason as a plain `conflict`, a refusal all the same.
 */
const isBotCreateRefusalReason = (reason: unknown): boolean => reason === 'model_unavailable'
/** An error as it crosses the wire (exported for the round-trip tests). */
export function wireError(error: unknown): WireError {
  // `unknown_computer` is this computer's own answer to its caller and newer than the wire: an older peer, whose schema
  // lists every code, would drop the frame, so it crosses as the malformed request it is to that peer.
  const code = error instanceof NetError ? (error.code === 'unknown_computer' ? 'bad_request' : error.code) : 'internal'
  // Do not serialize arbitrary provider/OS messages, credentials or payloads. A refusal of a routed
  // call says which kind it was (a fixed word), in the cause slot older peers already accept.
  const reason =
    error instanceof NetError && code === 'forbidden' ? forbiddenReason(error.details) : undefined
  // Like forbidden reasons: only a known application code crosses, never names or error text.
  const applicationReason = code === 'conflict' && error instanceof NetError
    ? (error.details as { reason?: unknown } | undefined)?.reason : undefined
  if (isBotActionRefusalCode(applicationReason) || isBotFileAccessRefusalReason(applicationReason) || isBotSettingRefusalReason(applicationReason) || isBotCreateRefusalReason(applicationReason)) return {
    code, message: NET_ERRORS[code].message, retryable: NET_ERRORS[code].retryable,
    cause: [{ code: APPLICATION_REASON_PREFIX + applicationReason, message: NET_ERRORS[code].message }]
  }
  return {
    code,
    message: NET_ERRORS[code].message,
    retryable: NET_ERRORS[code].retryable,
    ...(reason
      ? {
          cause: [{ code: FORBIDDEN_REASON_PREFIX + reason, message: NET_ERRORS.forbidden.message }]
        }
      : {})
  }
}
/** A refusal as it comes off the wire (exported for the round-trip tests). */
export const remoteError = (error: WireError): NetError => {
  const applicationReason = error.code === 'conflict'
    ? error.cause?.find(entry => entry.code?.startsWith(APPLICATION_REASON_PREFIX))?.code?.slice(APPLICATION_REASON_PREFIX.length)
    : undefined
  if (isBotActionRefusalCode(applicationReason) || isBotFileAccessRefusalReason(applicationReason) || isBotSettingRefusalReason(applicationReason) || isBotCreateRefusalReason(applicationReason))
    return new NetError('conflict', undefined, { details: { reason: applicationReason } })
  const reason =
    error.code === 'forbidden'
      ? error.cause
          ?.find((entry) => entry.code?.startsWith(FORBIDDEN_REASON_PREFIX))
          ?.code?.slice(FORBIDDEN_REASON_PREFIX.length)
      : undefined
  return reason && isForbiddenReason(reason)
    ? new NetError(error.code, undefined, { details: { reason } })
    : new NetError(error.code)
}

/** Authenticated normal session. Enrollment-only composition is implemented in P2. */
export class NetSyncSession implements SyncSession, TunnelLink {
  private readonly clock: Clock
  private readonly mux: Mux
  private currentState: SessionState = 'connecting'
  private authenticatedPeer?: SyncSession['peer']
  /**
   * The last identity check `revalidateIdentity` passed: at which identity revision, whether it covered the
   * authenticated peer, and the window in which every delegation it read is current. See there.
   */
  private identityChecked?: {
    revision: number
    peer: boolean
    from: number
    until: number
    own: NodeDelegation
  }
  /** `identity.self()`'s ids at one identity revision; see selfIds. */
  private selfAt?: {
    revision: number
    self: { user: SyncSession['peer']['user']; node: SyncSession['peer']['node'] } | undefined
  }
  private helloReceived = false
  private refusingHello = false
  private ackReceived = false
  private ackSent = false
  private preauthMessageBytes = 0
  private localCaps: SessionCapability[]
  private negotiatedCaps: SessionCapability[] = []
  private negotiatedMinor = NET_PROTO_MINOR
  private lanPortTold = false
  private preauthBytes = 0
  private handshakeTimer: { cancel(): void }
  private pingTimer?: { cancel(): void }
  private expiryTimer?: { cancel(): void }
  private revocationTimer?: { cancel(): void }
  private revocationFence?: unknown
  private pingNumber = 0
  private unanswered = 0
  private probes = new Map<number, { wall: number; mono: number }>()
  private estimate?: QualifiedClockEstimate
  private subscriptions = new Map<StreamId, SubscriptionReceiver>()
  private serving = new Map<StreamId, { cancelled: boolean; live: boolean }>()
  /** Unsent display deltas by stream and key; at most one delta per session is being written. */
  private deltas = new Map<string, { stream: StreamId; key: string; data: unknown }>()
  private deltaSending = false
  /** Live publications queued per stream; each starts after the previous one settles. */
  private livePublishing = new Map<StreamId, LiveQueue>()
  private snapshotJobs = new Map<
    StreamId,
    { controller: AbortController; reader: SnapshotReader; sending?: Promise<void> }
  >()
  /**
   * A snapshot chunk still being written after its transfer was stopped, per stream. A new subscription
   * of the stream is answered only once it has gone out, so the reader never takes it for the start of
   * the new transfer.
   */
  private finishing = new Map<StreamId, Promise<void>>()
  /** The one request per stream that waits for that stream's finishing chunk (see `holdRequest`). */
  private held = new Map<StreamId, { ready: Promise<void>; release(): void }>()
  /** Per stream with a held request: when the finishing chunk is given up and the connection cut. */
  private finishDeadlines = new Map<StreamId, { cancel(): void }>()
  /** How long a held request waits for a finishing chunk before the connection closes, retryably. */
  private finishDeadlineMs = SNAPSHOT_FINISH_DEADLINE_MS
  private sendingUploads = new Map<BlobId, { stream: StreamId; controller: AbortController }>()
  private blobJobs = new Map<BlobId, { stream: StreamId; controller: AbortController }>()
  private snapshotWaiting = new Set<StreamId>()
  private snapshotReceiving = new Set<StreamId>()
  private pending = new Map<string, Pending>()
  private uploads = new Map<BlobId, Upload>()
  private downloads = new Map<BlobId, Download>()
  private readonly lifetime = new AbortController()
  private rpcControllers = new Map<RpcId, AbortController>()
  private spaceProofJobs = new Map<number, { space: SpaceId; controller: AbortController }>()
  private readonly archiveFences = new Map<SpaceId, Set<StreamId>>()
  private readonly jobs = new Map<Promise<unknown>, SessionJob>()
  private spaceProofTimes: number[] = []
  private ephemerals = new Set<
    (message: Extract<WireMessage, { t: 'presence' | 'ephemeral' }>) => void
  >()
  private closedListeners = new Set<(error?: Error) => void>()
  private cleanup: Array<() => void> = []
  private openResolve!: () => void
  private openReject!: (error: unknown) => void
  readonly opened: Promise<void>

  constructor(private readonly options: SyncSessionOptions) {
    this.clock = options.clock ?? systemClock
    const deadline = options.preauthDeadlineMs ?? PREAUTH_DEADLINE_MS
    const received = options.initialPreauthBytes ?? 0
    if (
      !Number.isSafeInteger(deadline) ||
      deadline <= 0 ||
      deadline > PREAUTH_DEADLINE_MS ||
      !Number.isSafeInteger(received) ||
      received < 0 ||
      received > PREAUTH_MAX_BYTES ||
      (options.initialHello && options.initialHello.header.t !== 'hello')
    )
      throw new NetError('bad_request')
    this.preauthBytes = received
    this.mux =
      options.mux ??
      createMux(options.channel.stream, {
        clock: this.clock,
        onBytesReceived: (count) => this.recordPreauthBytes(count)
      })
    const caps: SessionCapability[] = options.capabilities ?? [
      'streams.v1' as const,
      ...(options.blobs ? ['blobs.v1' as const] : []),
      ...(options.rpc ? ['rpc.v1' as const] : []),
      ...(options.tunnels ? ['tunnel.v1' as const] : []),
      ...(options.discovery || options.spaceIdentity ? ['space.discovery.v1' as const] : [])
    ]
    // Added before duplicates are removed: a caller that lists it too still offers it once. `lan.port.v1` is offered
    // only by a session that can tell a port.
    this.localCaps = [
      ...new Set<SessionCapability>([
        ...caps,
        ...(caps.includes('streams.v1') ? ['snapshot.stale.v1' as const] : []),
        ...(options.lanPort ? ['lan.port.v1' as const] : [])
      ])
    ].filter(
      (cap) =>
        (cap !== 'presence.v1' || !!options.verifyPresence) &&
        (cap !== 'lan.port.v1' || !!options.lanPort)
    )
    this.opened = new Promise((resolve, reject) => {
      this.openResolve = resolve
      this.openReject = reject
    })
    // Callers may attach their open handler after constructing the other endpoint.
    void this.opened.catch(() => {})
    this.handshakeTimer = this.clock.setTimeout(
      () => this.fail(new NetError('deadline_exceeded')),
      deadline
    )
    const count = (bytes: Buffer): void => {
      if (this.currentState === 'connecting') {
        this.preauthBytes += bytes.length
        if (this.preauthBytes > PREAUTH_MAX_BYTES) this.fail(new NetError('too_large'))
      }
    }
    if (options.mux && !options.muxHasPreauthObserver) {
      // Externally supplied muxes get a conservative raw byte guard, including frame overhead.
      options.channel.stream.on('data', count)
      this.cleanup.push(() => options.channel.stream.off('data', count))
    }
    this.cleanup.push(
      this.mux.onMessage((lane, message) => {
        if (this.currentState === 'closed' || this.currentState === 'closing') return
        if (this.revocationFence) return
        try {
          if (lane !== laneFor(message.header)) throw new NetError('bad_request')
          void this.dispatch(message).catch((error) => this.fail(error))
        } catch (error) {
          this.fail(error)
        }
      })
    )
    this.cleanup.push(
      this.mux.onClose((error) => this.fail(error ?? new NetError('peer_offline'), true))
    )
    this.cleanup.push(
      options.identity.onRosterChanged((user) => {
        if (user === this.authenticatedPeer?.user || user === options.identity.self()?.user) {
          try {
            if (this.currentState === 'open') {
              this.revalidateIdentity()
              this.refreshExpiry()
              if (user === options.identity.self()?.user) {
                const roster = options.identity.roster()
                if (roster)
                  void this.send({ t: 'rosterUpdate', roster }).catch((error) => this.fail(error))
              }
            }
          } catch (error) {
            const roster =
              user === options.identity.self()?.user ? options.identity.roster() : undefined
            if (
              this.currentState === 'open' &&
              roster &&
              error instanceof NetError &&
              error.code === 'revoked' &&
              !this.revocationFence
            ) {
              // Fence work immediately, but flush signed revocation before teardown.
              this.revocationFence = error
              for (const controller of this.rpcControllers.values()) controller.abort()
              this.revocationTimer = this.clock.setTimeout(() => this.fail(error, true), 1000)
              void this.mux
                .send('control', { header: { t: 'rosterUpdate', roster }, parts: [] })
                .then(
                  () => this.fail(error, true),
                  () => this.fail(error, true)
                )
            } else this.fail(error)
          }
        }
      })
    )
    if (options.signal) {
      const abort = (): void => this.fail(new NetError('cancelled'))
      options.signal.addEventListener('abort', abort, { once: true })
      this.cleanup.push(() => options.signal?.removeEventListener('abort', abort))
      if (options.signal.aborted) abort()
    }
    if (this.currentState !== 'closed') {
      try {
        const self = options.identity.self()
        if (!self) throw new NetError('not_enrolled')
        const roster = options.identity.roster()
        if (!roster) throw new NetError('not_enrolled')
        // A delegation that lapsed while this computer was away still introduces it: the peer may
        // hold a newer roster that renews it, which it then sends back in its own hello.
        const delegation = this.currentDelegation(self.user, self.node, true)
        void this.send({
          t: 'hello',
          protoMajor: NET_PROTO_MAJOR,
          protoMinor: NET_PROTO_MINOR,
          caps: this.localCaps,
          node: self.node,
          roster,
          delegation: delegation.signed,
          ...(options.localRoutes ? { routes: options.localRoutes() } : {}),
          now: this.clock.now()
        }).catch((error) => this.fail(error))
      } catch (error) {
        this.fail(error)
      }
    }
    if (options.initialHello && this.currentState !== 'closed')
      void this.dispatch(options.initialHello).catch((error) => this.fail(error))
  }

  /** Mux byte observer: includes unknown/unfinished messages before dispatch. */
  recordPreauthBytes(count: number): void {
    if (this.currentState !== 'connecting') return
    this.preauthBytes += count
    if (this.preauthBytes > PREAUTH_MAX_BYTES) throw new NetError('too_large')
  }

  get peer(): SyncSession['peer'] {
    if (!this.authenticatedPeer) throw new NetError('not_enrolled')
    return this.authenticatedPeer
  }
  state(): SessionState {
    return this.currentState
  }
  clockOffsetMs(): number {
    return this.estimate?.offsetMs ?? 0
  }
  clockEstimate(): QualifiedClockEstimate | undefined {
    if (!this.estimate) return undefined
    return {
      ...this.estimate,
      wallDeltaMs:
        this.clock.now() -
        (this.sampleWall ?? 0) -
        (this.clock.monotonic() - this.estimate.measuredAtMonotonic)
    }
  }
  discoverSpaceStream(
    space: SpaceId,
    stream: StreamId,
    metaHead: StreamHead,
    options?: { signal?: AbortSignal }
  ): Promise<SpaceStreamDiscoveryProof> {
    this.requireCap('space.discovery.v1')
    this.assertSpaceActive(space)
    this.spaceProofCapacity()
    const n = this.nextNumber()
    return this.request(
      `discovery:${n}`,
      { t: 'space.discovery.get', n, space, stream, metaHead },
      [],
      SPACE_PROOF_DEADLINE_MS,
      options?.signal
    ) as Promise<SpaceStreamDiscoveryProof>
  }
  spaceIdentity(
    space: SpaceId,
    user: UserId,
    metaHead: StreamHead,
    options?: { signal?: AbortSignal }
  ): Promise<Signed> {
    this.requireCap('space.discovery.v1')
    this.assertSpaceActive(space)
    this.spaceProofCapacity()
    const n = this.nextNumber()
    return this.request(
      `identity:${n}`,
      { t: 'space.identity.get', n, space, user, metaHead },
      [],
      SPACE_PROOF_DEADLINE_MS,
      options?.signal
    ) as Promise<Signed>
  }
  private sampleWall?: number

  subscribe(stream: StreamId, handlers: SubscriptionHandlers): { close(): void } {
    this.requireCap('streams.v1')
    this.readScope(stream)
    if (this.subscriptions.has(stream)) throw new NetError('conflict')
    if (this.subscriptions.size >= SESSION_MAX_SUBSCRIPTIONS) throw new NetError('rate_limited')
    const receiver = new SubscriptionReceiver(
      stream,
      this.options.store,
      handlers,
      (record, snapshot) => this.verifyRecord(stream, record, snapshot),
      (snapshot) => {
        if (snapshot) {
          this.snapshotWaiting.add(stream)
          this.pumpSnapshots()
        } else {
          this.snapshotReceiving.delete(stream)
          this.snapshotWaiting.delete(stream)
          this.pumpSnapshots()
          void this.send({ t: 'subscribe', stream, after: this.cursorHead(stream) }).catch(
            (error) => this.fail(error)
          )
        }
      }
    )
    this.subscriptions.set(stream, receiver)
    void this.send({ t: 'subscribe', stream, after: this.cursorHead(stream) }).catch((error) =>
      this.fail(error)
    )
    return {
      close: () => {
        if (this.subscriptions.get(stream) !== receiver) return
        receiver.close()
        this.subscriptions.delete(stream)
        this.snapshotWaiting.delete(stream)
        this.snapshotReceiving.delete(stream)
        this.pumpSnapshots()
        if (this.currentState === 'open')
          void this.send({ t: 'unsubscribe', stream }).catch((error) => this.fail(error))
      }
    }
  }

  append(
    stream: StreamId,
    id: EventId,
    envelope: Uint8Array,
    sig: Uint8Array
  ): Promise<{ epoch: number; seq: number; recvTs: number }> {
    this.requireCap('streams.v1')
    this.assertStreamActive(stream)
    const decoded = decodeEnvelope(envelope).envelope
    if (decoded.id !== id || decoded.stream !== stream) throw new NetError('bad_request')
    return this.request(
      `append:${id}`,
      { t: 'append', stream, id, parts: [envelope.length, sig.length] },
      [envelope, sig],
      10_000
    ) as Promise<{ epoch: number; seq: number; recvTs: number }>
  }
  metaHead(stream: StreamId): Promise<StreamHead> {
    this.requireCap('streams.v1')
    this.readScope(stream)
    if (this.options.store.getStream(stream)?.kind !== 'space.meta')
      throw new NetError('bad_request')
    // Keep the authenticated clock reply ahead of the meta reply on the control
    // lane, so immediate receipt replay can qualify its original Host timestamp.
    this.probeClock()
    const n = this.nextNumber()
    return this.request(
      `meta:${n}`,
      { t: 'metaHead.get', stream, n },
      [],
      10_000
    ) as Promise<StreamHead>
  }
  async putBlob(stream: StreamId, blob: BlobId, bytes: Uint8Array, sealed: boolean): Promise<void> {
    this.requireCap('blobs.v1')
    this.assertStreamActive(stream)
    const controller = new AbortController()
    return this.startJob(() => this.sendBlob(stream, blob, bytes, sealed, controller), {
      stream,
      controller
    })
  }
  private async sendBlob(
    stream: StreamId,
    blob: BlobId,
    bytes: Uint8Array,
    sealed: boolean,
    controller: AbortController
  ): Promise<void> {
    this.requireCap('blobs.v1')
    this.assertStreamActive(stream)
    if (controller.signal.aborted) throw new NetError('cancelled')
    if (bytes.length > DEFAULT_MAX_BLOB_BYTES || hashBlob(bytes) !== blob)
      throw new NetError('conflict')
    if (
      this.sendingUploads.has(blob) ||
      this.blobJobs.has(blob) ||
      this.uploads.has(blob) ||
      this.downloads.has(blob) ||
      this.sendingUploads.size + this.blobJobs.size + this.uploads.size + this.downloads.size >=
        SESSION_MAX_BLOB_TRANSFERS
    )
      throw new NetError('rate_limited')
    const key = `blobput:${blob}`
    const result = this.makePending(key, 30_000)
    this.sendingUploads.set(blob, { stream, controller })
    void result.catch(() => {})
    try {
      await this.send(
        { t: 'blob.put.begin', stream, blob, bytes: bytes.length, sealed },
        [],
        controller.signal
      )
      for (let offset = 0; offset < bytes.length; offset += BLOB_CHUNK_BYTES) {
        const chunk = bytes.subarray(offset, offset + BLOB_CHUNK_BYTES)
        await this.send(
          { t: 'blob.chunk', blob, offset, parts: [chunk.length] },
          [chunk],
          controller.signal
        )
      }
      await this.send({ t: 'blob.put.end', blob }, [], controller.signal)
    } catch (error) {
      this.finish(key, undefined, error)
    }
    try {
      await result
    } finally {
      this.sendingUploads.delete(blob)
    }
  }
  getBlob(stream: StreamId, blob: BlobId, options?: { signal?: AbortSignal }): Promise<Uint8Array> {
    if (options?.signal?.aborted) return Promise.reject(new NetError('cancelled'))
    this.requireCap('blobs.v1')
    this.readScope(stream)
    if (
      this.downloads.has(blob) ||
      this.blobJobs.has(blob) ||
      this.sendingUploads.has(blob) ||
      this.downloads.size + this.uploads.size + this.blobJobs.size + this.sendingUploads.size >=
        SESSION_MAX_BLOB_TRANSFERS
    )
      throw new NetError('rate_limited')
    this.downloads.set(blob, { stream, chunks: [], bytes: 0 })
    // There is no blob-cancel wire operation. Close the link to release both
    // transfer slots rather than retaining an unbounded abandoned transfer.
    const abort = (): void => this.close('cancelled')
    options?.signal?.addEventListener('abort', abort, { once: true })
    try {
      return (
        this.request(
          `blobget:${blob}`,
          { t: 'blob.get', stream, blob, offset: 0 },
          [],
          30_000,
          options?.signal
        ) as Promise<Uint8Array>
      ).finally(() => {
        this.downloads.delete(blob)
        options?.signal?.removeEventListener('abort', abort)
      })
    } catch (error) {
      this.downloads.delete(blob)
      options?.signal?.removeEventListener('abort', abort)
      throw error
    }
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
    this.requireCap('rpc.v1')
    this.sameUser()
    return this.request(
      `rpc:${options.id}`,
      {
        t: 'rpc.request',
        id: options.id,
        method,
        params,
        ...(options.idem === undefined ? {} : { idem: options.idem }),
        deadlineMs: options.deadlineMs
      },
      [],
      options.deadlineMs,
      options.signal,
      options.onProgress
    )
  }
  rpcResult(id: RpcId, options: { deadlineMs: number; signal?: AbortSignal }): Promise<unknown> {
    this.requireCap('rpc.v1')
    this.sameUser()
    return this.request(
      `rpc:${id}`,
      { t: 'rpc.result.get', id },
      [],
      options.deadlineMs,
      options.signal
    )
  }
  rpcCancel(id: RpcId): Promise<void> {
    this.requireCap('rpc.v1')
    this.sameUser()
    return this.send({ t: 'rpc.cancel', id })
  }
  supportsTunnels(): boolean {
    return this.currentState === 'open' && this.negotiatedCaps.includes('tunnel.v1')
  }
  /**
   * One `tunnel.*` message. The bytes of a tunnel go on their own lane; a full lane queue rejects with
   * `rate_limited`, which is not a failure of the session (the tunnel layer waits and sends again).
   */
  sendTunnel(message: TunnelMessage, bytes?: Uint8Array): Promise<void> {
    // A session that is closing or revoked answers with a rejection, never with a throw: a tunnel ends as
    // part of that, and must reach its audit row.
    try {
      this.requireCap('tunnel.v1')
      this.sameUser()
    } catch (error) {
      return Promise.reject(error)
    }
    return this.send(message, bytes ? [bytes] : [])
  }
  sendEphemeral(message: Extract<WireMessage, { t: 'presence' | 'ephemeral' }>): void {
    this.requireCap('presence.v1')
    this.ephemeralScope(message.stream)
    void this.send(message).catch((error) => this.fail(error))
  }
  /** True while the peer holds a subscription to the stream on this session. */
  serves(stream: StreamId): boolean {
    return this.serving.has(stream)
  }
  /**
   * Display-only delta for a stream this session is live-serving. Peers that did not negotiate
   * presence.v1 or are not subscribed get nothing; deltas are never stored or replayed.
   */
  publishDelta(stream: StreamId, data: unknown, key = ''): void {
    if (
      this.currentState !== 'open' ||
      !this.negotiatedCaps.includes('presence.v1') ||
      !this.serving.get(stream)?.live
    )
      return
    try {
      this.authorizedRead(stream)
    } catch (error) {
      if (!this.readLost(error)) throw error
      void this.endForbidden(stream)
      return
    }
    // One delta per session is written at a time, so deltas never hold more than one message in
    // the control lane; newer ones replace older unsent ones with the same key. A slow link then
    // sees fewer deltas instead of a full mux queue that would refuse pings and snapshot requests.
    // Replacing a waiting delta keeps its place in line, so a thread that updates faster than the
    // writer drains still gets its turn; a key that was just selected re-enters at the tail.
    this.deltas.set(`${stream}\u0000${key}`, { stream, key, data })
    if (!this.deltaSending) this.sendDeltas()
  }
  /**
   * Drops unsent deltas a durable record supersedes. Called before that record is published, so a
   * stale streaming update never reaches the phone after the settled one.
   */
  discardDeltas(stream: StreamId, matches: (key: string) => boolean): void {
    for (const [id, delta] of this.deltas)
      if (delta.stream === stream && matches(delta.key)) this.deltas.delete(id)
  }
  private sendDeltas(): void {
    for (const [id, next] of this.deltas) {
      this.deltas.delete(id)
      if (this.currentState !== 'open' || !this.serving.get(next.stream)?.live) continue
      try {
        // The read right may have gone while the delta waited; it is dropped, and the stream ends.
        this.authorizedRead(next.stream)
      } catch (error) {
        if (this.readLost(error)) void this.endForbidden(next.stream)
        continue
      }
      this.deltaSending = true
      void this.send({ t: 'ephemeral', stream: next.stream, kind: 'delta', data: next.data })
        .catch((error) => {
          // Deltas are best effort: a busy or cancelled send never ends the session.
          if (error instanceof NetError && ['rate_limited', 'cancelled'].includes(error.code))
            return
          this.fail(error)
        })
        .finally(() => {
          this.deltaSending = false
          this.sendDeltas()
        })
      return
    }
  }
  onEphemeral(
    listener: (message: Extract<WireMessage, { t: 'presence' | 'ephemeral' }>) => void
  ): () => void {
    this.ephemerals.add(listener)
    return () => this.ephemerals.delete(listener)
  }
  onClosed(listener: (error?: Error) => void): () => void {
    this.closedListeners.add(listener)
    return () => this.closedListeners.delete(listener)
  }
  close(code: NetErrorCode = 'cancelled'): void {
    this.fail(new NetError(code), true)
  }
  /** Ends the session and tells the peer why: a `goAway` carrying `error` (and its refusal reason), then the close. */
  async goAway(error: NetError): Promise<void> {
    if (this.currentState === 'closed' || this.currentState === 'closing') return
    await this.send({ t: 'goAway', error: wireError(error) }).catch(() => {})
    this.fail(error, true)
  }

  /** After a local authority transaction commits; all serving sessions recheck ACLs. */
  publishRecord(stream: StreamId, record: StoredRecord): Promise<void> {
    // Only a live stream sends records. While a snapshot is pulled the subscriber reads the store
    // instead (opening it refreshes the display snapshot, a burst that must not queue here).
    const attempt = this.serving.get(stream)
    if (!attempt?.live || this.currentState !== 'open') return Promise.resolve()
    const size = record.envelope.length + record.sig.length
    let queue = this.livePublishing.get(stream)
    // A subscriber too slow to drain the backlog is sent back to a snapshot instead of holding
    // unbounded memory: the queued records are dropped and it resyncs from the current head.
    if (
      queue &&
      (queue.records + 1 > SESSION_MAX_LIVE_QUEUE_RECORDS ||
        queue.bytes + size > SESSION_MAX_LIVE_QUEUE_BYTES)
    ) {
      queue.overflowed = true
      this.livePublishing.delete(stream)
      attempt.live = false
      // An in-flight replay must stop too: its caughtUp after snapshotRequired is a protocol error.
      attempt.cancelled = true
      // A resync request refused by a full carrier is a carrier failure, so a supervised peer
      // reconnects; other errors keep their code.
      return this.resyncLagging(stream).catch((error) => this.failCarrier(error))
    }
    const controller = new AbortController()
    // One live record per stream at a time: a burst (a refreshed display snapshot is dozens of
    // ~44 KiB records) would otherwise overflow the mux waiting queue and drop records.
    const current: LiveQueue = (queue ??= {
      tail: Promise.resolve(),
      records: 0,
      bytes: 0,
      overflowed: false
    })
    const previous = current.tail
    current.records++
    current.bytes += size
    const job = this.startJob(
      async () => {
        await previous
        if (current.overflowed) return
        return this.publishRecordJob(stream, record, controller.signal)
      },
      { stream, controller }
    )
    const settled = job.then(
      () => undefined,
      () => undefined
    )
    current.tail = settled
    this.livePublishing.set(stream, current)
    void settled.then(() => {
      current.records--
      current.bytes -= size
      if (this.livePublishing.get(stream) === current && current.tail === settled)
        this.livePublishing.delete(stream)
    })
    return job
  }
  private async publishRecordJob(
    stream: StreamId,
    record: StoredRecord,
    signal: AbortSignal
  ): Promise<void> {
    if (!this.serving.get(stream)?.live || this.currentState !== 'open') return
    try {
      this.authorizedRead(stream)
      await this.sendRecords(stream, [record], false, undefined, signal)
    } catch (error) {
      if (!this.readLost(error)) throw error
      // A caught-up reader that lost the right to read the stream (its `read` capability removed, removed
      // from the space) is told on that stream alone. Without this it stays live on both sides and
      // nothing more arrives. None of the record is sent.
      await this.endForbidden(stream)
    }
  }

  /** Ask the subscriber to resync from a snapshot at the current head; it keeps its subscription and gets no error. */
  private async requireSnapshot(
    stream: StreamId,
    reason: SnapshotReason = 'cursorTooOld',
    signal?: AbortSignal
  ): Promise<void> {
    const head = this.options.store.head(stream)
    await this.send({ t: 'snapshotRequired', stream, reason, head }, [], signal)
  }

  /**
   * A per-stream answer (a resync request, a `forbidden`) refused by a full carrier is a carrier failure,
   * so a supervised peer reconnects; other errors keep their code.
   */
  private failCarrier(error: unknown): void {
    this.fail(
      error instanceof NetError && error.code === 'rate_limited'
        ? new NetError('route_unreachable', 'Stream answer rejected.', { cause: error })
        : error
    )
  }
  /**
   * Sends a lagging live subscriber back to a snapshot, if it may still read the stream. One that lost
   * the right ends with `forbidden` instead, and never learns the head.
   */
  private async resyncLagging(stream: StreamId): Promise<void> {
    try {
      this.authorizedRead(stream)
    } catch (error) {
      // A stream fenced or a session closing sends nothing; its own teardown ends the subscription.
      if (this.readLost(error)) await this.endForbidden(stream)
      return
    }
    await this.requireSnapshot(stream)
  }

  /** Trusted authority failure: terminate only an already authorized serving subscription. */
  async failServingStream(stream: StreamId, code: NetErrorCode): Promise<void> {
    const attempt = this.serving.get(stream)
    if (!attempt || this.currentState !== 'open') return
    attempt.cancelled = true
    this.serving.delete(stream)
    this.cancelSnapshot(stream)
    await this.send({ t: 'error', re: stream, error: wireError(new NetError(code)) })
  }

  /**
   * Holds a `subscribe` or `snapshot.get` for a stream whose stopped chunk is still being written, so
   * nothing that answers it can overtake that chunk. Undefined when nothing is finishing. One request per
   * stream waits: a newer one replaces it and an `unsubscribe` drops it, unanswered either way, since the
   * reader no longer wants it. If the chunk is not out within `finishDeadlineMs` (a reader that stopped
   * taking bulk data), the connection closes, retryably, which also cuts the chunk. The caller checks
   * `takeHeld` once the hold is released, and starts serving without awaiting anything in between.
   */
  private holdRequest(stream: StreamId): { ready: Promise<void>; release(): void } | undefined {
    if (!this.finishing.has(stream)) return undefined
    this.dropHeld(stream)
    let release!: () => void
    const ready = new Promise<void>((resolve) => (release = resolve))
    const held = { ready, release }
    this.held.set(stream, held)
    if (!this.finishDeadlines.has(stream))
      this.finishDeadlines.set(
        stream,
        this.clock.setTimeout(() => {
          this.finishDeadlines.delete(stream)
          if (this.finishing.has(stream))
            this.fail(
              new NetError('route_unreachable', 'A stopped snapshot chunk did not finish in time.')
            )
        }, this.finishDeadlineMs)
      )
    return held
  }
  /** Whether `held` is still the request to answer for `stream`; it is no longer held afterwards. */
  private takeHeld(stream: StreamId, held: { ready: Promise<void> }): boolean {
    if (this.held.get(stream) !== held || this.currentState !== 'open') return false
    this.held.delete(stream)
    return true
  }
  private dropHeld(stream: StreamId): void {
    const held = this.held.get(stream)
    if (!held) return
    this.held.delete(stream)
    held.release()
  }
  /** Once a stream's finishing chunk is out: its deadline stops and its held request goes ahead. */
  private finished(stream: StreamId): void {
    this.finishDeadlines.get(stream)?.cancel()
    this.finishDeadlines.delete(stream)
    this.held.get(stream)?.release()
  }
  /**
   * Ends the subscription on `stream` with `forbidden`, or with none answers the request alone, the same
   * bytes a block sends. A `forbidden` refused by a full carrier closes the connection, retryably, so the
   * reader is never left subscribed with nothing arriving.
   */
  private endForbidden(stream: StreamId): Promise<void> {
    return (
      this.serving.has(stream)
        ? this.failServingStream(stream, 'forbidden')
        : this.send({ t: 'error', re: stream, error: wireError(new NetError('forbidden')) })
    ).catch((error) => this.failCarrier(error))
  }
  /**
   * Answers a request for a stream the peer may not read with `forbidden` on that stream, the same
   * answer a block gets, and keeps the connection up. A subscription it still holds there ends with it.
   * Undefined, without waiting for anything, when the peer may read it.
   */
  private refuseUnreadable(stream: StreamId): Promise<void> | undefined {
    try {
      this.authorizedRead(stream)
      return undefined
    } catch (error) {
      if (!this.readLost(error)) throw error
    }
    return this.endForbidden(stream)
  }
  /**
   * Answers a request for a stream the peer is blocked from with `forbidden`, on that stream only.
   * Undefined, without waiting for anything, when it is not blocked.
   */
  private refuseBlocked(stream: StreamId): Promise<void> | undefined {
    if (!this.options.isStreamBlocked?.(stream, this.peer)) return undefined
    return this.send({ t: 'error', re: stream, error: wireError(new NetError('forbidden')) })
  }
  /**
   * Ends everything this session serves to its peer, as a block on the peer does: each live
   * subscription gets `code` and each snapshot transfer stops. The connection stays up, so
   * the peer can still be unblocked later without a new handshake. A snapshot chunk already
   * partly written finishes (its records were read and checked before the block); no other
   * chunk starts.
   */
  async endServing(code: NetErrorCode): Promise<void> {
    if (this.currentState !== 'open') return
    const streams = new Set([...this.serving.keys(), ...this.snapshotJobs.keys()])
    await Promise.all(
      [...streams].map(async (stream) => {
        this.cancelSnapshot(stream)
        await this.failServingStream(stream, code)
      })
    )
  }

  private scope(header: WireMessage): JobScope {
    // Releasing a subscription must not look up or reactivate its failed source.
    // It can only remove serving state, including while an archive fence is held.
    if (header.t === 'unsubscribe') return {}
    if ('stream' in header)
      return { stream: header.stream, ...('space' in header ? { space: header.space } : {}) }
    if ('space' in header) return { space: header.space }
    if ('blob' in header && isBlobId(header.blob)) {
      const stream =
        this.uploads.get(header.blob)?.stream ??
        this.downloads.get(header.blob)?.stream ??
        this.blobJobs.get(header.blob)?.stream ??
        this.sendingUploads.get(header.blob)?.stream
      return { stream }
    }
    return { rpc: header.t.startsWith('rpc.') }
  }
  private startJob<T>(work: () => Promise<T>, scope: SessionJob): Promise<T> {
    // Register before invoking any callback: it may synchronously close this
    // carrier and still return work that ignores cancellation.
    const operation = Promise.resolve().then(work)
    this.jobs.set(operation, scope)
    void operation.then(
      () => this.jobs.delete(operation),
      () => this.jobs.delete(operation)
    )
    return operation
  }
  private fenced(scope: JobScope): boolean {
    return !!(
      (scope.stream && this.streamQuiesced(scope.stream)) ||
      (scope.space && this.spaceQuiesced(scope.space))
    )
  }
  private streamQuiesced(stream: StreamId): boolean {
    if (this.options.isStreamQuiesced?.(stream)) return true
    const space = this.options.store.getStream(stream)?.space
    return (
      !!(space && this.archiveFences.has(space)) ||
      [...this.archiveFences.values()].some((streams) => streams.has(stream))
    )
  }
  private spaceQuiesced(space: SpaceId): boolean {
    return this.archiveFences.has(space) || !!this.options.isSpaceQuiesced?.(space)
  }
  private assertStreamActive(stream: StreamId): void {
    if (this.streamQuiesced(stream)) throw new NetError('outcome_uncertain')
  }
  private assertSpaceActive(space: SpaceId): void {
    if (this.spaceQuiesced(space)) throw new NetError('outcome_uncertain')
  }
  private dispatch(message: MuxMessage): Promise<void> {
    const scope = this.scope(message.header),
      controller = new AbortController()
    return this.startJob(
      async () => {
        if (controller.signal.aborted) return
        if (this.currentState === 'open' && this.fenced(scope)) {
          const h = message.header
          if (h.t === 'append')
            return this.send({
              t: 'appendResult',
              stream: h.stream,
              id: h.id,
              error: wireError(new NetError('outcome_uncertain'))
            })
          // Existing selected receivers are closed by the trusted local fence.
          // No selected response may stage records or restart a source afterwards.
          return Promise.resolve()
        }
        try {
          await this.receive(message, controller.signal)
        } catch (error) {
          if (!controller.signal.aborted && !this.fenced(scope)) throw error
        }
      },
      { ...scope, controller }
    )
  }
  /** Deny only: hidden imported IDs never become a read/serving authorization. */
  fenceSpaceArchive(space: SpaceId, streams: readonly StreamId[]): void {
    const selected = this.archiveFences.get(space) ?? new Set<StreamId>()
    for (const stream of streams) selected.add(stream)
    this.archiveFences.set(space, selected)
  }
  resumeSpaceStreams(space: SpaceId): void {
    this.archiveFences.delete(space)
  }
  /** Abort selected work, but keep its actual promises until they settle. */
  cancelSpaceStreams(space: SpaceId, streams: readonly StreamId[]): void {
    this.fenceSpaceArchive(space, streams)
    const selected = (scope: JobScope): boolean =>
      scope.space === space ||
      !!(
        scope.stream &&
        (streams.includes(scope.stream) ||
          this.options.store.getStream(scope.stream)?.space === space)
      )
    for (const job of this.jobs.values()) if (selected(job)) job.controller?.abort()
    for (const [stream, attempt] of this.serving)
      if (selected({ stream })) {
        attempt.cancelled = true
        this.serving.delete(stream)
        this.cancelSnapshot(stream)
      }
    for (const stream of [...this.held.keys()]) if (selected({ stream })) this.dropHeld(stream)
    for (const [stream, receiver] of this.subscriptions)
      if (selected({ stream })) {
        receiver.close()
        this.subscriptions.delete(stream)
        this.snapshotWaiting.delete(stream)
        this.snapshotReceiving.delete(stream)
        if (this.currentState === 'open')
          void this.send({ t: 'unsubscribe', stream }).catch(() => {})
      }
    for (const [blob, upload] of this.uploads)
      if (selected(upload)) {
        upload.upload.abort()
        this.uploads.delete(blob)
      }
    for (const [blob, upload] of this.sendingUploads)
      if (selected(upload)) {
        upload.controller.abort()
        this.finish(`blobput:${blob}`, undefined, new NetError('outcome_uncertain'))
      }
    for (const job of this.blobJobs.values()) if (selected(job)) job.controller.abort()
    for (const job of this.spaceProofJobs.values()) if (selected(job)) job.controller.abort()
    for (const [key, pending] of this.pending)
      if (pending.request && selected(this.scope(pending.request)))
        this.finish(key, undefined, new NetError('outcome_uncertain'))
    // The protocol has no remote blob cancellation; closing releases both ends.
    if ([...this.downloads.values()].some(selected)) this.close('cancelled')
  }
  archiveTasks(space: SpaceId, streams: readonly StreamId[]): Promise<unknown>[] {
    return [...this.jobs]
      .filter(
        ([, scope]) =>
          scope.space === space ||
          !!(
            scope.stream &&
            (streams.includes(scope.stream) ||
              this.options.store.getStream(scope.stream)?.space === space)
          )
      )
      .map(([promise]) => promise)
  }
  hasPendingSpaceMutation(space: SpaceId, streams: readonly StreamId[]): boolean {
    const selected = (stream: StreamId): boolean =>
      streams.includes(stream) || this.options.store.getStream(stream)?.space === space
    return (
      [...this.pending.values()].some(
        (pending) => pending.request?.t === 'append' && selected(pending.request.stream)
      ) || [...this.sendingUploads.values()].some((upload) => selected(upload.stream))
    )
  }
  hasUnscopedArchiveWork(): boolean {
    return (
      [...this.jobs.values()].some((job) => job.rpc) ||
      [...this.pending.values()].some((pending) => pending.request?.t.startsWith('rpc.'))
    )
  }
  activeTasks(): Promise<unknown>[] {
    return [...this.jobs.keys()]
  }

  private async receive(message: MuxMessage, signal?: AbortSignal): Promise<void> {
    const h = message.header
    if (this.currentState === 'connecting') {
      if (this.options.mux) {
        this.preauthMessageBytes += encodeMessage(h, message.parts).length
        if (this.preauthMessageBytes > PREAUTH_MAX_BYTES) throw new NetError('too_large')
      }
      // An in-flight helloAck must not replace the refusal with incompatible_peer while goAway flushes.
      if (this.refusingHello) return
      if (h.t === 'hello') {
        await this.hello(h)
        return
      }
      if (h.t === 'helloAck') {
        this.helloAck(h)
        return
      }
      if (h.t === 'goAway') throw remoteError(h.error)
      throw new NetError('forbidden', 'Domain traffic before authentication.')
    }
    this.requireOpen()
    switch (h.t) {
      case 'hello':
      case 'helloAck':
        throw new NetError('bad_request')
      case 'goAway':
        throw remoteError(h.error)
      case 'error': {
        if (h.re) {
          const sub = this.subscriptions.get(h.re as StreamId)
          if (sub) {
            sub.error(h.error.code)
            this.subscriptions.delete(h.re as StreamId)
            this.snapshotReceiving.delete(h.re as StreamId)
            this.snapshotWaiting.delete(h.re as StreamId)
            this.pumpSnapshots()
          }
          this.finish(h.re, undefined, remoteError(h.error))
        }
        return
      }
      case 'ping':
        await this.send({ t: 'pong', n: h.n, now: this.clock.now() })
        return
      case 'pong':
        this.pong(h.n, h.now)
        return
      case 'rosterUpdate': {
        const doc = parseProtocolJson(Buffer.from(h.roster.payload, 'base64url')) as Roster
        if (!validateSignedDocument('roster', doc)) throw new NetError('bad_delegation')
        const root = this.options.identity.pinnedRootKey(doc.owner)
        // A third user's document is historical proof relayed by this peer.
        // A membership-derived root pin does not make that relay CURRENT.
        if (!root || doc.owner !== this.peer.user) {
          if (!this.options.retainRosterEvidence) throw new NetError('bad_delegation')
          this.options.retainRosterEvidence(h.roster, this.peer)
          return
        }
        this.options.retainRosterEvidence?.(h.roster, this.peer)
        this.options.identity.acceptRoster(h.roster, root)
        this.revalidateIdentity()
        return
      }
      case 'revoked':
        return // Hint only. Independently verified roster controls teardown.
      case 'lan.port':
        this.requireCap('lan.port.v1')
        // A hint between the user's own computers; another user's device is never dialled from it.
        if (this.lanPortTold || this.peer.user !== this.options.identity.self()?.user) return
        this.lanPortTold = true
        this.options.onPeerLanPort?.(h.port, this.peer)
        return
      case 'subscribe':
        this.requireCap('streams.v1')
        {
          const held = this.holdRequest(h.stream)
          if (held) {
            await held.ready
            if (!this.takeHeld(h.stream, held)) return
          }
          // Nothing is awaited from here until serving starts, so an `unsubscribe` behind this request
          // cannot run first and leave the stream served.
          const refused = this.refuseBlocked(h.stream) ?? this.refuseUnreadable(h.stream)
          if (refused) return await refused
          await this.serve(h.stream, h.after, signal)
        }
        return
      case 'unsubscribe':
        this.serving.get(h.stream) && (this.serving.get(h.stream)!.cancelled = true)
        this.serving.delete(h.stream)
        this.dropHeld(h.stream)
        this.cancelSnapshot(h.stream)
        return
      case 'subscribed':
        this.requireCap('streams.v1')
        this.subscriptions.get(h.stream)?.subscribed(h.head, h.replayThrough)
        return
      case 'events':
        this.requireCap('streams.v1')
        if (!this.subscriptions.has(h.stream)) return
        this.readScope(h.stream)
        this.receiver(h.stream).receive(recordsFrom(h.records, message.parts))
        return
      case 'caughtUp':
        this.requireCap('streams.v1')
        this.subscriptions.get(h.stream)?.caughtUp()
        return
      case 'snapshotRequired':
        this.requireCap('streams.v1')
        this.subscriptions.get(h.stream)?.snapshotRequired(h.head)
        return
      case 'snapshot.get':
        this.requireCap('streams.v1')
        {
          const held = this.holdRequest(h.stream)
          if (held) {
            await held.ready
            if (!this.takeHeld(h.stream, held)) return
          }
          // Nothing is awaited from here until serving starts, so an `unsubscribe` behind this request
          // cannot run first and leave the stream served.
          const refused = this.refuseBlocked(h.stream) ?? this.refuseUnreadable(h.stream)
          if (refused) return await refused
          await this.serveSnapshot(h.stream, signal)
        }
        return
      case 'snapshot.chunk':
        this.requireCap('streams.v1')
        if (!this.subscriptions.has(h.stream)) return
        this.readScope(h.stream)
        this.receiver(h.stream).snapshotChunk(
          { epoch: h.epoch, seq: h.throughSeq },
          recordsFrom(h.records, message.parts),
          h.done
        )
        return
      case 'metaHead.get':
        this.requireCap('streams.v1')
        try {
          this.authorizedRead(h.stream)
          if (this.options.store.getStream(h.stream)?.kind !== 'space.meta')
            throw new NetError('bad_request')
          await this.send({
            t: 'metaHead',
            stream: h.stream,
            n: h.n,
            head: this.options.store.head(h.stream),
            now: this.clock.now()
          })
        } catch (error) {
          await this.send({ t: 'error', re: `meta:${h.n}`, error: wireError(error) })
        }
        return
      case 'metaHead': {
        this.requireCap('streams.v1')
        const request = this.pending.get(`meta:${h.n}`)?.request
        if (request?.t === 'metaHead.get' && request.stream !== h.stream)
          throw new NetError('conflict')
        this.finish(`meta:${h.n}`, h.head)
        return
      }
      case 'space.discovery.get':
      case 'space.identity.get':
        this.requireCap('space.discovery.v1')
        await this.serveSpaceProof(h, signal)
        return
      case 'space.proof.cancel':
        this.requireCap('space.discovery.v1')
        this.spaceProofJobs.get(h.n)?.controller.abort()
        return
      case 'space.discovery.result': {
        this.requireCap('space.discovery.v1')
        const key = `discovery:${h.n}`,
          request = this.pending.get(key)?.request
        if (!request) return
        if (
          request.t !== 'space.discovery.get' ||
          request.space !== h.space ||
          request.stream !== h.stream ||
          !sameHead(request.metaHead, h.metaHead)
        )
          throw new NetError('conflict')
        if ('error' in h) {
          this.finish(key, undefined, remoteError(h.error))
          return
        }
        const rows = recordsFrom([h.parent, ...h.controls], message.parts)
        this.finish(key, {
          descriptor: h.descriptor,
          metaHead: h.metaHead,
          head: h.head,
          parentOpenEvent: rows[0],
          controllerEvents: rows.slice(1)
        } satisfies SpaceStreamDiscoveryProof)
        return
      }
      case 'space.identity.result': {
        this.requireCap('space.discovery.v1')
        const key = `identity:${h.n}`,
          request = this.pending.get(key)?.request
        if (!request) return
        if (
          request.t !== 'space.identity.get' ||
          request.space !== h.space ||
          request.user !== h.user ||
          !sameHead(request.metaHead, h.metaHead)
        )
          throw new NetError('conflict')
        this.finish(
          key,
          'error' in h ? undefined : h.roster,
          'error' in h ? remoteError(h.error) : undefined
        )
        return
      }
      case 'append': {
        this.requireCap('streams.v1')
        let result: ReturnType<StreamAuthority['append']>
        try {
          if (!this.options.authority) throw new NetError('forbidden')
          result = this.options.authority.append(
            h.stream,
            h.id,
            message.parts[0],
            message.parts[1],
            this.peer
          )
        } catch (error) {
          await this.send({
            t: 'appendResult',
            stream: h.stream,
            id: h.id,
            error: wireError(error)
          })
          return
        }
        await this.send({
          t: 'appendResult',
          stream: h.stream,
          id: h.id,
          epoch: result.epoch,
          seq: result.seq,
          recvTs: result.recvTs
        })
        if (result.kind === 'stored') {
          const record = this.options.store.getById(h.stream, h.id)
          if (record) await this.publishRecord(h.stream, record)
        }
        return
      }
      case 'appendResult': {
        this.requireCap('streams.v1')
        const request = this.pending.get(`append:${h.id}`)?.request
        if (request?.t === 'append' && request.stream !== h.stream) throw new NetError('conflict')
        this.finish(
          `append:${h.id}`,
          'error' in h ? undefined : { epoch: h.epoch, seq: h.seq, recvTs: h.recvTs },
          'error' in h ? remoteError(h.error) : undefined
        )
        return
      }
      case 'blob.put.begin':
        this.requireCap('blobs.v1')
        this.beginUpload(h)
        return
      case 'blob.chunk':
        this.requireCap('blobs.v1')
        this.blobChunk(h, message.parts[0])
        return
      case 'blob.put.end':
        this.requireCap('blobs.v1')
        await this.endUpload(h.blob)
        return
      case 'blob.put.result':
        this.requireCap('blobs.v1')
        this.finish(`blobput:${h.blob}`, undefined, h.error ? remoteError(h.error) : undefined)
        return
      case 'blob.get':
        this.requireCap('blobs.v1')
        await this.serveBlob(h.stream, h.blob, h.offset, signal)
        return
      case 'blob.end': {
        this.requireCap('blobs.v1')
        const download = this.downloads.get(h.blob)
        if (!download) throw new NetError('bad_request')
        const bytes = Buffer.concat(download.chunks, download.bytes)
        this.finish(
          `blobget:${h.blob}`,
          bytes,
          h.error
            ? remoteError(h.error)
            : hashBlob(bytes) !== h.blob
              ? new NetError('conflict')
              : undefined
        )
        return
      }
      case 'rpc.request':
        this.requireCap('rpc.v1')
        this.sameUser()
        await this.serveRpc(h)
        return
      case 'rpc.result.get':
        this.requireCap('rpc.v1')
        this.sameUser()
        try {
          if (!this.options.rpc) throw new NetError('forbidden')
          await this.send(resultMessage(h.id, await this.options.rpc.result(h.id, this.peer)))
        } catch (error) {
          await this.send({ t: 'rpc.result', id: h.id, error: wireError(error) })
        }
        return
      case 'rpc.cancel':
        this.requireCap('rpc.v1')
        this.sameUser()
        try {
          if (!this.options.rpc) throw new NetError('forbidden')
          await this.options.rpc.cancel(h.id, this.peer)
          this.rpcControllers.get(h.id)?.abort()
        } catch (error) {
          await this.send({ t: 'rpc.result', id: h.id, error: wireError(error) })
        }
        return
      case 'rpc.progress':
        this.requireCap('rpc.v1')
        this.pending.get(`rpc:${h.id}`)?.progress?.(h.data)
        return
      case 'rpc.result': {
        this.requireCap('rpc.v1')
        if (
          !('error' in h) &&
          h.blob &&
          JSON.stringify(resultMessage(h.id, h.result).blob) !== JSON.stringify(h.blob)
        )
          throw new NetError('bad_request')
        this.finish(
          `rpc:${h.id}`,
          'error' in h ? undefined : h.result,
          'error' in h ? remoteError(h.error) : undefined
        )
        return
      }
      case 'tunnel.open':
      case 'tunnel.opened':
      case 'tunnel.data':
      case 'tunnel.credit':
      case 'tunnel.close':
        this.requireCap('tunnel.v1')
        // Between the user's own computers only; the port decides what each computer may do for the other.
        this.sameUser()
        // Called before the first await, so messages reach the port in the order they arrived.
        this.options.tunnels?.receive(this, h, h.t === 'tunnel.data' ? message.parts[0] : undefined)
        return
      case 'presence':
      case 'ephemeral':
        this.requireCap('presence.v1')
        this.ephemeralScope(h.stream)
        if (h.t === 'presence' && !this.options.verifyPresence?.(h, this.peer)) return
        for (const listener of this.ephemerals) listener(h)
        return
      default:
        throw new NetError('forbidden') // Enrollment / space admission are quarantine services, never normal domain RPC.
    }
  }

  private async hello(h: Extract<WireMessage, { t: 'hello' }>): Promise<void> {
    if (this.helloReceived || h.protoMajor !== NET_PROTO_MAJOR)
      throw new NetError(h.protoMajor !== NET_PROTO_MAJOR ? 'incompatible_peer' : 'bad_request')
    if (!h.roster || !h.delegation) throw new NetError('not_enrolled')
    const claims = parseProtocolJson(
      Buffer.from(h.delegation.payload, 'base64url')
    ) as NodeDelegation
    if (!validateSignedDocument('nodeDelegation', claims)) throw new NetError('bad_delegation')
    const root = this.options.identity.pinnedRootKey(claims.owner)
    if (!root) throw new NetError('bad_delegation')
    const delegation = this.options.identity.verifySigned<NodeDelegation>(h.delegation, root)
    if (
      delegation.subject !== h.node ||
      !equalKey(delegation.keys.transport, this.options.channel.peerTransportKey)
    )
      throw new NetError('peer_key_mismatch')
    // The hello's own delegation may have lapsed while the peer was away. Its roster is still
    // root-signed, so it is merged first; the peer is then admitted only when the merged roster
    // holds a current delegation for the same keys (checked below).
    if (delegation.issuedAt > this.clock.now()) throw new NetError('bad_delegation')
    this.options.identity.acceptRoster(h.roster, root)
    const current = this.currentDelegation(delegation.owner, delegation.subject)
    if (
      current.document.keyEpoch !== delegation.keyEpoch ||
      !equalKey(current.document.keys.sign, delegation.keys.sign) ||
      !equalKey(current.document.keys.agree, delegation.keys.agree) ||
      !equalKey(current.document.keys.transport, delegation.keys.transport)
    )
      throw new NetError('bad_delegation')
    if (h.routes) {
      const routes = this.options.identity.verifySigned<{ node: string }>(
        h.routes,
        delegation.keys.sign
      )
      if (!validateSignedDocument('routes', routes) || routes.node !== h.node)
        throw new NetError('bad_signature')
    }
    // Same-key renewals do not strand disconnected peers; current roster claims
    // determine capabilities even when their hello carries an older valid lease.
    this.authenticatedPeer = {
      node: delegation.subject,
      user: delegation.owner,
      delegation: current.document
    }
    if (h.routes) {
      try {
        this.options.onPeerRoutes?.(h.routes, this.authenticatedPeer)
      } catch (error) {
        if (!(error instanceof NetError) || error.code !== 'clock_skew') throw error
        this.refusingHello = true
        return this.goAway(error)
      }
    }
    if (this.options.admitPeer) {
      try {
        this.options.admitPeer(this.authenticatedPeer)
      } catch (error) {
        // The peer is told why, so it waits instead of giving up or dialling again at once.
        await this.send({ t: 'goAway', error: wireError(error) }).catch(() => {})
        throw error
      }
    }
    this.negotiatedCaps = this.localCaps.filter(
      (cap) => h.caps.includes(cap) && SESSION_CAPABILITIES.includes(cap)
    )
    if (!this.negotiatedCaps.includes('streams.v1')) throw new NetError('incompatible_peer')
    this.negotiatedMinor = Math.min(NET_PROTO_MINOR, h.protoMinor)
    this.helloReceived = true
    await this.send({
      t: 'helloAck',
      protoMinor: this.negotiatedMinor,
      caps: this.negotiatedCaps,
      now: this.clock.now()
    })
    this.ackSent = true
    this.tryOpen()
  }
  private helloAck(h: Extract<WireMessage, { t: 'helloAck' }>): void {
    if (
      !this.helloReceived ||
      this.ackReceived ||
      h.protoMinor !== this.negotiatedMinor ||
      h.caps.length !== this.negotiatedCaps.length ||
      h.caps.some((cap) => !this.negotiatedCaps.includes(cap))
    )
      throw new NetError('incompatible_peer')
    this.ackReceived = true
    this.tryOpen()
  }
  private tryOpen(): void {
    if (
      !this.helloReceived ||
      !this.ackReceived ||
      !this.ackSent ||
      this.currentState !== 'connecting'
    )
      return
    this.revalidateIdentity()
    this.currentState = 'open'
    this.handshakeTimer.cancel()
    this.options.onAuthenticated?.()
    this.openResolve()
    this.schedulePing()
    this.refreshExpiry()
    this.tellLanPort()
  }
  /** Tells a peer of the same user where this computer's LAN listener is, so it can dial back. Best effort. */
  private tellLanPort(): void {
    try {
      if (!this.negotiatedCaps.includes('lan.port.v1')) return
      if (this.peer.user !== this.options.identity.self()?.user) return
      const port = this.options.lanPort?.()
      if (!port || !Number.isInteger(port) || port > 65535) return
      void this.send({ t: 'lan.port', port }).catch(() => {})
    } catch {
      // A hint only: the session works without it.
    }
  }
  private refreshExpiry(): void {
    this.expiryTimer?.cancel()
    const self = this.options.identity.self()!
    const own = this.currentDelegation(self.user, self.node).document
    const expiry = Math.min(this.peer.delegation.expiresAt, own.expiresAt)
    const remaining = Math.max(0, expiry - this.clock.now())
    // Node timers overflow at 2^31 - 1 ms (~24.85 days); re-arm until the actual expiry arrives.
    this.expiryTimer = this.clock.setTimeout(() => {
      if (this.currentState !== 'open') return
      if (this.clock.now() < expiry) {
        this.refreshExpiry()
        return
      }
      this.fail(new NetError('bad_delegation'))
    }, Math.min(remaining, 2 ** 31 - 1))
  }
  private currentDelegation(
    user: SyncSession['peer']['user'],
    node: SyncSession['peer']['node'],
    allowLapsed = false
  ): { signed: Signed; document: NodeDelegation } {
    const root = this.options.identity.pinnedRootKey(user),
      signed = this.options.identity.roster(user)
    if (!root || !signed) throw new NetError('not_enrolled')
    if (this.options.identity.rosterState(user) !== 'ok') throw new NetError('roster_conflict')
    const roster = this.options.identity.verifySigned<Roster>(signed, root)
    if (!validateSignedDocument('roster', roster) || roster.owner !== user)
      throw new NetError('bad_delegation')
    const candidates = roster.nodes
      .map((signed) => ({
        signed,
        document: this.options.identity.verifySigned<NodeDelegation>(signed, root)
      }))
      .filter((entry) => entry.document.subject === node)
    candidates.sort(
      (a, b) =>
        b.document.keyEpoch - a.document.keyEpoch || b.document.issuedAt - a.document.issuedAt
    )
    const current = candidates[0]
    // The live roster drops revoked delegations but keeps their revocation evidence.
    if (!current && roster.revoked.some((row) => row.subject === node))
      throw new NetError('revoked')
    if (
      !current ||
      !validateSignedDocument('nodeDelegation', current.document) ||
      current.document.owner !== user ||
      current.document.issuedAt > this.clock.now() ||
      (!allowLapsed && current.document.expiresAt <= this.clock.now())
    )
      throw new NetError('bad_delegation')
    if (
      roster.revoked.some(
        (row) => row.subject === node && row.throughKeyEpoch >= current.document.keyEpoch
      )
    )
      throw new NetError('revoked')
    return current
  }
  /**
   * Every request and every received record checks both ends' delegations. Those checks read only the stored
   * identity (which changes the identity revision) and the clock, so once they pass they hold at the same
   * revision until the first delegation they read lapses, or while the clock is back before the latest one
   * started. An identity without revisions is checked every time.
   */
  private revalidateIdentity(): void {
    const revision = this.identityRevision(),
      now = this.clock.now(),
      held = this.identityChecked
    if (
      held &&
      revision !== undefined &&
      held.revision === revision &&
      held.peer === !!this.authenticatedPeer &&
      held.from <= now &&
      now < held.until
    )
      return
    this.identityChecked = undefined
    const self = this.options.identity.self()
    if (!self) throw new NetError('not_enrolled')
    const own = this.currentDelegation(self.user, self.node).document
    let from = own.issuedAt,
      until = own.expiresAt
    if (this.authenticatedPeer) {
      const current = this.currentDelegation(this.peer.user, this.peer.node).document
      if (
        current.keyEpoch !== this.peer.delegation.keyEpoch ||
        !equalKey(current.keys.transport, this.options.channel.peerTransportKey)
      )
        throw new NetError('bad_delegation')
      this.authenticatedPeer = { ...this.peer, delegation: current }
      from = Math.max(from, current.issuedAt)
      until = Math.min(until, current.expiresAt)
    }
    if (revision !== undefined)
      this.identityChecked = { revision, peer: !!this.authenticatedPeer, from, until, own }
  }
  /** The identity's revision, when it keeps one (`NetIdentityService` does; test doubles may not). */
  private identityRevision(): number | undefined {
    const identity = this.options.identity as IdentityService & { revision?: () => number }
    return typeof identity.revision === 'function' ? identity.revision() : undefined
  }
  /** This computer's user and node, read again only when the identity revision changes. */
  private selfIds():
    | { user: SyncSession['peer']['user']; node: SyncSession['peer']['node'] }
    | undefined {
    const revision = this.identityRevision()
    if (revision !== undefined && this.selfAt?.revision === revision) return this.selfAt.self
    const found = this.options.identity.self(),
      self = found ? { user: found.user, node: found.node } : undefined
    if (revision !== undefined) this.selfAt = { revision, self }
    return self
  }
  /** This computer's current delegation, from the last passed identity check while it still holds. */
  private ownDelegation(): NodeDelegation {
    const held = this.identityChecked,
      now = this.clock.now()
    if (held && held.revision === this.identityRevision() && held.from <= now && now < held.until)
      return held.own
    const self = this.options.identity.self()
    if (!self) throw new NetError('not_enrolled')
    return this.currentDelegation(self.user, self.node).document
  }
  private requireOpen(): void {
    if (this.revocationFence) throw this.revocationFence
    if (this.currentState !== 'open') throw new NetError('peer_offline')
    this.revalidateIdentity()
  }
  private requireCap(cap: SessionCapability): void {
    this.requireOpen()
    if (!this.negotiatedCaps.includes(cap)) throw new NetError('forbidden')
  }
  private sameUser(): void {
    if (this.peer.user !== this.selfIds()?.user) throw new NetError('forbidden')
  }
  private ephemeralScope(stream: StreamId): void {
    const descriptor = this.options.store.getStream(stream)
    if (descriptor?.authority === this.selfIds()?.node) this.authorizedRead(stream)
    else this.readScope(stream)
  }
  private readScope(stream: StreamId): StreamDescriptor {
    this.requireOpen()
    this.assertStreamActive(stream)
    const descriptor = this.options.store.getStream(stream)
    if (!descriptor) throw new NetError('stream_unknown')
    if (descriptor.authority !== this.peer.node) throw new NetError('forbidden')
    if (this.options.canReceive) {
      if (!this.options.canReceive(descriptor, this.peer)) throw new NetError('forbidden')
    } else if (
      descriptor.kind !== 'node.thread' ||
      this.peer.user !== this.selfIds()?.user ||
      !this.ownDelegation().caps.includes('read')
    )
      throw new NetError('forbidden')
    return descriptor
  }
  private verifyRecord(stream: StreamId, record: StoredRecord, snapshot: boolean): void {
    const descriptor = this.readScope(stream),
      envelope = decodeEnvelope(record.envelope).envelope
    if (descriptor.kind.startsWith('space.')) {
      if (!this.options.verifyRecord) throw new NetError('forbidden')
      // Concrete Space history validators authenticate before staging publishes.
      // Roots proved by preceding staged membership are deliberately not global pins.
      this.options.verifyRecord(record, descriptor, snapshot)
      return
    }
    this.options.identity.verifyAuthor(
      envelope.author,
      record.envelope,
      record.sig,
      envelope.ts,
      'history'
    )
    if (
      descriptor.kind === 'node.thread' &&
      (envelope.author.node !== descriptor.authority || envelope.author.user !== this.peer.user)
    )
      throw new NetError('forbidden')
    this.options.verifyRecord?.(record, descriptor, snapshot)
  }
  private authorizedRead(stream: StreamId): void {
    this.requireOpen()
    this.assertStreamActive(stream)
    if (!this.options.authority?.canRead(stream, this.peer)) throw new NetError('forbidden')
    if (this.options.store.getStream(stream)?.authority !== this.selfIds()?.node)
      throw new NetError('forbidden')
  }
  private cursorHead(stream: StreamId): StreamHead {
    const cursor = this.options.store.cursor(stream)
    return { epoch: cursor.epoch, seq: cursor.seq }
  }
  private receiver(stream: StreamId): SubscriptionReceiver {
    const receiver = this.subscriptions.get(stream)
    if (!receiver) throw new NetError('bad_request')
    return receiver
  }
  private async serve(stream: StreamId, after: StreamHead, signal?: AbortSignal): Promise<void> {
    this.authorizedRead(stream)
    if (!this.serving.has(stream) && this.serving.size >= SESSION_MAX_SUBSCRIPTIONS)
      throw new NetError('rate_limited')
    const old = this.serving.get(stream)
    if (old) old.cancelled = true
    const attempt = { cancelled: false, live: false }
    this.serving.set(stream, attempt)
    const reason = this.options.store.snapshotReason(stream, after)
    if (reason) {
      await this.requireSnapshot(stream, reason, signal)
      return
    }
    const head = this.options.store.head(stream)
    attempt.live = true
    try {
      await this.send({ t: 'subscribed', stream, head, replayThrough: head.seq }, [], signal)
      if (attempt.cancelled) return
      let cursor = { ...after }
      while (!attempt.cancelled && cursor.seq < head.seq) {
        // Lost access wins over a trim: a reader that may no longer read the stream gets `forbidden`, never its head.
        this.authorizedRead(stream)
        const page = this.replayPage(stream, cursor, head.seq)
        if (!page) {
          // The history this replay reads was trimmed or replaced after it started (a display
          // snapshot refresh, a new thread generation). The subscriber resyncs from a snapshot,
          // as a lagging one does, and the connection stays up for everything else it carries.
          attempt.live = false
          attempt.cancelled = true
          await this.requireSnapshot(
            stream,
            this.options.store.snapshotReason(stream, cursor) ?? 'cursorTooOld',
            signal
          )
          return
        }
        if (!page.records.length) throw new NetError('storage_corrupt')
        await this.sendRecords(stream, page.records, true, undefined, signal)
        cursor = { epoch: page.records.at(-1)!.epoch, seq: page.records.at(-1)!.seq }
      }
      if (!attempt.cancelled) {
        this.authorizedRead(stream)
        await this.send({ t: 'caughtUp', stream }, [], signal)
        // A reply in progress is shown at once, not only with its next update.
        if (!attempt.cancelled)
          for (const delta of this.options.latestDeltas?.(stream) ?? []) this.publishDelta(stream, delta.data, delta.key)
      }
    } catch (error) {
      if (!this.readLost(error)) throw error
      if (this.serving.get(stream) === attempt) await this.endForbidden(stream)
      // A newer subscription replaced this one. It may be caught up already, and then nothing checks
      // its read right until a record is published, so it is checked now.
      else await this.endIfReadLost(stream)
    }
  }
  /** Ends the stream served now with `forbidden` if the peer may no longer read it. */
  private async endIfReadLost(stream: StreamId): Promise<void> {
    if (!this.serving.has(stream)) return
    try {
      this.authorizedRead(stream)
    } catch (error) {
      if (this.readLost(error)) await this.endForbidden(stream)
    }
  }
  /** One replay page, or undefined when the store no longer holds the history after `cursor`. */
  private replayPage(stream: StreamId, cursor: StreamHead, through: number) {
    try {
      return this.options.store.read(stream, cursor, through, 512 * 1024)
    } catch (error) {
      if (error instanceof NetError && error.code === 'snapshot_required') return undefined
      throw error
    }
  }
  /**
   * Whether `error` says the peer may no longer read a stream this session was serving it: its reader
   * closed it (a private stream let go of while its records were on their way), or the right to read it
   * was taken away. That stream ends with `forbidden` and the connection stays up for everything else
   * the peer does here.
   */
  private readLost(error: unknown): boolean {
    return error instanceof NetError && error.code === 'forbidden' && this.currentState === 'open'
  }
  private pumpSnapshots(): void {
    while (
      this.currentState === 'open' &&
      this.snapshotReceiving.size < 4 &&
      this.snapshotWaiting.size
    ) {
      const stream = this.snapshotWaiting.values().next().value!
      this.snapshotWaiting.delete(stream)
      this.snapshotReceiving.add(stream)
      void this.send({ t: 'snapshot.get', stream }).catch((error) => this.fail(error))
    }
  }
  private cancelSnapshot(stream: StreamId): void {
    const job = this.snapshotJobs.get(stream)
    if (!job) return
    this.snapshotJobs.delete(stream)
    job.controller.abort()
    job.reader.close()
    if (!job.sending) return
    const settled = job.sending.then(
      () => undefined,
      () => undefined
    )
    this.finishing.set(stream, settled)
    void settled.then(() => {
      if (this.finishing.get(stream) !== settled) return
      this.finishing.delete(stream)
      this.finished(stream)
    })
  }
  private async serveSnapshot(stream: StreamId, signal?: AbortSignal): Promise<void> {
    this.authorizedRead(stream)
    // Duplicate requests coalesce while the original transfer owns the stream.
    if (this.snapshotJobs.has(stream)) return
    if (this.snapshotJobs.size >= 8) throw new NetError('rate_limited')
    const reader = this.options.store.openSnapshot(stream),
      controller = new AbortController()
    const job: { reader: SnapshotReader; controller: AbortController; sending?: Promise<void> } = {
      reader,
      controller
    }
    this.snapshotJobs.set(stream, job)
    // The subscription this transfer is for, if any.
    const attempt = this.serving.get(stream)
    const cancelled = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const finishes = this.negotiatedCaps.includes('snapshot.stale.v1')
    try {
      let done = false
      // Cancellation (an unsubscribe, a block, a lost read right) is checked before each chunk. A chunk
      // still waiting to be written is withdrawn; one partly written finishes, because stopping half way
      // would leave the connection unusable. Its records were read and checked before the cancellation,
      // and a reader that no longer subscribes ignores it.
      while (!done && !cancelled.aborted) {
        this.authorizedRead(stream)
        const page = reader.next(512 * 1024, 499)
        done = page.done
        if (!done && !page.records.length) throw new NetError('storage_corrupt')
        // Only this transfer's own stop lets a started chunk finish, and only for a reader that ignores
        // the chunk once it has let go. An archive or a closing session (`signal`) still stops a chunk
        // part way and closes the connection, and so does any stop for an older reader, which would
        // take the rest of the chunk as the start of its next snapshot.
        job.sending = this.sendRecords(
          stream,
          page.records,
          true,
          { target: reader.target, done },
          finishes ? signal : cancelled,
          finishes ? controller.signal : undefined
        )
        await job.sending
      }
    } catch (error) {
      if (cancelled.aborted) return
      if (!this.readLost(error)) throw error
      // Whatever subscription holds the stream now ends: the one this transfer was for, or a newer one
      // whose own snapshot request joined this transfer and would otherwise wait for chunks forever.
      // With none, the request alone is answered. Either way the reader gets one `forbidden`.
      if (this.serving.has(stream) || !attempt) await this.endForbidden(stream)
    } finally {
      if (this.snapshotJobs.get(stream) === job) {
        this.snapshotJobs.delete(stream)
        reader.close()
      }
    }
  }
  private async sendRecords(
    stream: StreamId,
    records: StoredRecord[],
    replay: boolean,
    snapshot?: { target: StreamHead; done: boolean },
    signal?: AbortSignal,
    stop?: AbortSignal
  ): Promise<void> {
    // A snapshot transfer stopped part way (an unsubscribe, a block, a lost read right) lets the message
    // already being written finish rather than close the connection; `serveSnapshot` starts no other.
    const sending = stop ? { stop } : undefined
    // A fresh subscriber needs the original signed lease before historical events.
    const evidence = new Map<string, Signed>()
    for (const record of records) {
      const envelope = decodeEnvelope(record.envelope).envelope
      const roster = this.options.identity.historicalRosterFor(envelope.author, envelope.ts)
      if (!roster) throw new NetError('bad_delegation')
      evidence.set(roster.sig, roster)
    }
    const recipients = this.options.discovery?.recordEvidence?.(stream, records, this.peer) ?? []
    for (const roster of recipients) evidence.set(roster.sig, roster)
    if (
      recipients.length &&
      (evidence.size > 64 ||
        [...evidence.values()].reduce(
          (n, roster) => n + Buffer.byteLength(JSON.stringify(roster)),
          0
        ) >
          512 * 1024)
    )
      throw new NetError('too_large')
    for (const roster of evidence.values()) {
      this.authorizedRead(stream)
      await this.send({ t: 'rosterUpdate', roster }, [], signal, sending)
    }
    this.authorizedRead(stream)
    const parts = records.flatMap((record) => [record.envelope, record.sig])
    const rows = records.map(({ epoch, seq, recvTs }) => ({ epoch, seq, recvTs }))
    await this.send(
      snapshot
        ? {
            t: 'snapshot.chunk',
            stream,
            epoch: snapshot.target.epoch,
            throughSeq: snapshot.target.seq,
            records: rows,
            done: snapshot.done,
            parts: parts.map((part) => part.length)
          }
        : { t: 'events', stream, records: rows, replay, parts: parts.map((part) => part.length) },
      parts,
      signal,
      sending
    )
  }
  private beginUpload(h: Extract<WireMessage, { t: 'blob.put.begin' }>): void {
    this.assertStreamActive(h.stream)
    if (!this.options.blobs || !this.options.authority || h.bytes > DEFAULT_MAX_BLOB_BYTES)
      throw new NetError('forbidden')
    if (
      this.uploads.has(h.blob) ||
      this.downloads.has(h.blob) ||
      this.blobJobs.has(h.blob) ||
      this.sendingUploads.has(h.blob) ||
      this.uploads.size + this.downloads.size + this.blobJobs.size + this.sendingUploads.size >=
        SESSION_MAX_BLOB_TRANSFERS
    )
      throw new NetError('rate_limited')
    this.options.authority.acceptBlob(h.stream, h.blob, h.bytes, h.sealed, this.peer)
    this.uploads.set(h.blob, {
      upload: this.options.blobs.begin(h.blob, h.bytes, h.sealed),
      stream: h.stream,
      size: h.bytes,
      sealed: h.sealed
    })
  }
  private blobChunk(h: Extract<WireMessage, { t: 'blob.chunk' }>, bytes: Uint8Array): void {
    const upload = this.uploads.get(h.blob),
      download = this.downloads.get(h.blob)
    if (upload && download) throw new NetError('conflict')
    if (upload) {
      if (!this.options.authority) throw new NetError('forbidden')
      this.assertStreamActive(upload.stream)
      this.options.authority.acceptBlob(
        upload.stream,
        h.blob,
        upload.size,
        upload.sealed,
        this.peer
      )
      upload.upload.write(h.offset, bytes)
      return
    }
    if (
      !download ||
      h.offset !== download.bytes ||
      download.bytes + bytes.length > DEFAULT_MAX_BLOB_BYTES
    )
      throw new NetError('bad_request')
    this.readScope(download.stream)
    download.chunks.push(Buffer.from(bytes))
    download.bytes += bytes.length
  }
  private async endUpload(blob: BlobId): Promise<void> {
    const upload = this.uploads.get(blob)
    if (!upload) throw new NetError('bad_request')
    try {
      this.authorizedUpload(upload, blob)
      upload.upload.commit()
      this.options.authority?.blobCommitted?.(
        upload.stream,
        blob,
        upload.size,
        upload.sealed,
        this.peer
      )
      await this.send({ t: 'blob.put.result', blob })
    } catch (error) {
      upload.upload.abort()
      await this.send({ t: 'blob.put.result', blob, error: wireError(error) })
    } finally {
      this.uploads.delete(blob)
    }
  }
  private authorizedUpload(upload: Upload, blob: BlobId): void {
    this.requireOpen()
    this.assertStreamActive(upload.stream)
    if (!this.options.authority) throw new NetError('forbidden')
    this.options.authority.acceptBlob(upload.stream, blob, upload.size, upload.sealed, this.peer)
  }
  private async serveBlob(
    stream: StreamId,
    blob: BlobId,
    offset: number,
    signal?: AbortSignal
  ): Promise<void> {
    this.assertStreamActive(stream)
    if (this.blobJobs.has(blob)) return
    if (this.sendingUploads.has(blob) || this.downloads.has(blob) || this.uploads.has(blob))
      throw new NetError('conflict')
    if (
      this.blobJobs.size + this.uploads.size + this.downloads.size + this.sendingUploads.size >=
      SESSION_MAX_BLOB_TRANSFERS
    )
      throw new NetError('rate_limited')
    const controller = new AbortController()
    this.blobJobs.set(blob, { stream, controller })
    const cancelled = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    try {
      const store = this.options.blobs
      if (cancelled.aborted) return
      if (!store || !this.options.authority?.canFetchBlob(stream, blob, this.peer))
        throw new NetError('forbidden')
      const size = store.size(blob)
      if (size === undefined || offset > size || size > DEFAULT_MAX_BLOB_BYTES)
        throw new NetError('bad_request')
      for (let at = offset; at < size; at += BLOB_CHUNK_BYTES) {
        if (cancelled.aborted) return
        this.requireOpen()
        this.assertStreamActive(stream)
        if (!this.options.authority.canFetchBlob(stream, blob, this.peer))
          throw new NetError('forbidden')
        const bytes = store.read(blob, at, Math.min(BLOB_CHUNK_BYTES, size - at))
        await this.send(
          { t: 'blob.chunk', blob, offset: at, parts: [bytes.length] },
          [bytes],
          cancelled
        )
      }
      if (cancelled.aborted) return
      await this.send({ t: 'blob.end', blob }, [], cancelled)
    } catch (error) {
      if (!cancelled.aborted) await this.send({ t: 'blob.end', blob, error: wireError(error) })
    } finally {
      this.blobJobs.delete(blob)
    }
  }
  private async serveRpc(h: Extract<WireMessage, { t: 'rpc.request' }>): Promise<void> {
    const controller = new AbortController()
    if (this.rpcControllers.has(h.id) || this.rpcControllers.size >= SESSION_MAX_INFLIGHT_RPCS)
      throw new NetError('rate_limited')
    this.rpcControllers.set(h.id, controller)
    const timer = this.clock.setTimeout(() => controller.abort(), h.deadlineMs)
    try {
      if (!this.options.rpc) throw new NetError('forbidden')
      // Progress rides the control lane, whose queue is small: a producer that does not wait for
      // each send is rejected. The handler gets the rejection and stops; the session stays up.
      const result = await this.options.rpc.request(
        h,
        this.peer,
        controller.signal,
        (data) => this.send({ t: 'rpc.progress', id: h.id, data }),
        { carrier: this.options.carrier, connection: this.lifetime.signal }
      )
      await this.sendRpcResult(resultMessage(h.id, result), controller.signal)
    } catch (error) {
      await this.sendRpcResult(
        { t: 'rpc.result', id: h.id, error: wireError(error) },
        controller.signal
      )
    } finally {
      timer.cancel()
      this.rpcControllers.delete(h.id)
    }
  }
  /**
   * The answer to a request. A full control queue is not fatal to the session: the answer waits
   * for room until the request's deadline (or its cancel) ends it.
   */
  private async sendRpcResult(message: WireMessage, signal: AbortSignal): Promise<void> {
    for (;;) {
      try {
        return await this.send(message)
      } catch (error) {
        if (!(error instanceof NetError) || error.code !== 'rate_limited') throw error
      }
      if (signal.aborted) return
      await new Promise<void>((resolve) => {
        const done = () => {
          timer.cancel()
          signal.removeEventListener('abort', done)
          resolve()
        }
        const timer = this.clock.setTimeout(done, RPC_RESULT_RETRY_MS)
        signal.addEventListener('abort', done)
      })
      // A request cancelled or past its deadline while waiting is not answered.
      if (signal.aborted) return
    }
  }
  private spaceProofCapacity(): void {
    if (
      [...this.pending.keys()].filter(
        (key) => key.startsWith('discovery:') || key.startsWith('identity:')
      ).length >= SESSION_MAX_SPACE_PROOFS
    )
      throw new NetError('rate_limited')
  }
  private async serveSpaceProof(
    request: SpaceDiscoveryGetMessage | SpaceIdentityGetMessage,
    signal?: AbortSignal
  ): Promise<void> {
    this.assertSpaceActive(request.space)
    const errorResult = (error: unknown): WireMessage =>
      request.t === 'space.discovery.get'
        ? {
            t: 'space.discovery.result',
            n: request.n,
            space: request.space,
            stream: request.stream,
            metaHead: request.metaHead,
            error: wireError(error)
          }
        : {
            t: 'space.identity.result',
            n: request.n,
            space: request.space,
            user: request.user,
            metaHead: request.metaHead,
            error: wireError(error)
          }
    const now = this.clock.monotonic()
    this.spaceProofTimes = this.spaceProofTimes.filter((at) => now >= at && now - at < 10000)
    if (
      this.spaceProofJobs.has(request.n) ||
      this.spaceProofJobs.size >= SESSION_MAX_SPACE_PROOFS ||
      this.spaceProofTimes.length >= 20
    ) {
      await this.send(errorResult(new NetError('rate_limited')))
      return
    }
    this.spaceProofTimes.push(now)
    const controller = new AbortController()
    this.spaceProofJobs.set(request.n, { space: request.space, controller })
    const cancelled = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const timer = this.clock.setTimeout(() => controller.abort(), SPACE_PROOF_DEADLINE_MS)
    try {
      if (request.t === 'space.identity.get') {
        const port = this.options.spaceIdentity
        if (!port) throw new NetError('forbidden')
        const roster = port.get(request, this.peer),
          response: WireMessage = {
            t: 'space.identity.result',
            n: request.n,
            space: request.space,
            user: request.user,
            metaHead: request.metaHead,
            roster
          }
        encodeMessage(response)
        await Promise.resolve()
        if (cancelled.aborted) return
        this.requireOpen()
        this.assertSpaceActive(request.space)
        port.revalidate(request, roster, this.peer)
        await this.send(response, [], cancelled)
      } else {
        const port = this.options.discovery
        if (!port) throw new NetError('forbidden')
        const proof = port.get(request, this.peer),
          records = [proof.parentOpenEvent, ...proof.controllerEvents],
          parts = records.flatMap((record) => [record.envelope, record.sig]),
          rows = records.map(({ epoch, seq, recvTs }) => ({ epoch, seq, recvTs })),
          response: WireMessage = {
            t: 'space.discovery.result',
            n: request.n,
            space: request.space,
            stream: request.stream,
            metaHead: proof.metaHead,
            descriptor: proof.descriptor,
            head: proof.head,
            parent: rows[0],
            controls: rows.slice(1),
            parts: parts.map((part) => part.length)
          }
        if (!sameHead(proof.metaHead, request.metaHead)) throw new NetError('meta_stale')
        encodeMessage(response, parts)
        const evidence = new Map<string, Signed>()
        for (const record of records) {
          const envelope = decodeEnvelope(record.envelope).envelope,
            roster = this.options.identity.historicalRosterFor(envelope.author, envelope.ts)
          if (!roster) throw new NetError('bad_delegation')
          evidence.set(roster.sig, roster)
        }
        for (const roster of port.evidence?.(request, proof, this.peer) ?? [])
          evidence.set(roster.sig, roster)
        if (
          evidence.size > 64 ||
          [...evidence.values()].reduce(
            (n, roster) => n + Buffer.byteLength(JSON.stringify(roster)),
            0
          ) >
            512 * 1024
        )
          throw new NetError('too_large')
        for (const roster of evidence.values()) {
          if (cancelled.aborted) return
          this.requireOpen()
          this.assertSpaceActive(request.space)
          port.revalidate(request, proof, this.peer)
          await this.send({ t: 'rosterUpdate', roster }, [], cancelled)
        }
        if (cancelled.aborted) return
        this.requireOpen()
        this.assertSpaceActive(request.space)
        port.revalidate(request, proof, this.peer)
        await this.send(response, parts, cancelled)
      }
    } catch (error) {
      if (!cancelled.aborted && this.currentState === 'open') await this.send(errorResult(error))
    } finally {
      timer.cancel()
      if (this.spaceProofJobs.get(request.n)?.controller === controller)
        this.spaceProofJobs.delete(request.n)
    }
  }
  private schedulePing(): void {
    this.pingTimer = this.clock.setTimeout(() => {
      if (this.currentState !== 'open') return
      if (this.unanswered >= 3) {
        this.fail(new NetError('peer_offline'))
        return
      }
      this.unanswered++
      try {
        this.probeClock(true)
      } catch (error) {
        this.fail(error)
        return
      }
      this.schedulePing()
    }, SESSION_PING_INTERVAL_MS)
  }
  private probeClock(periodic = false): void {
    this.requireOpen()
    const wall = this.clock.now(),
      mono = this.clock.monotonic()
    for (const [n, probe] of this.probes) {
      if (mono < probe.mono || mono - probe.mono > 5_000) this.probes.delete(n)
    }
    // Concurrent meta refreshes retain their own correlations, with one slot
    // reserved for the periodic liveness probe.
    if (this.probes.size >= SESSION_MAX_INFLIGHT_RPCS + Number(periodic))
      throw new NetError('rate_limited')
    const n = this.nextNumber()
    this.probes.set(n, { wall, mono })
    void this.send({ t: 'ping', n, now: wall }).catch((error) => this.fail(error))
  }
  private pong(n: number, peerNow: number): void {
    const probe = this.probes.get(n)
    if (!probe) return
    this.probes.delete(n)
    this.unanswered = 0
    const wall = this.clock.now(),
      mono = this.clock.monotonic(),
      rtt = mono - probe.mono
    if (rtt < 0 || rtt > 5_000 || Math.abs(wall - probe.wall - rtt) > 1_000) {
      this.estimate = undefined
      return
    }
    this.sampleWall = wall
    this.estimate = {
      offsetMs: peerNow - (probe.wall + wall) / 2,
      measuredAtMonotonic: mono,
      rttMs: rtt,
      wallDeltaMs: 0
    }
  }
  private nextNumber(): number {
    if (this.pingNumber >= Number.MAX_SAFE_INTEGER) throw new NetError('conflict')
    return ++this.pingNumber
  }
  private makePending(
    key: string,
    deadlineMs: number,
    signal?: AbortSignal,
    progress?: (value: unknown) => void
  ): Promise<unknown> {
    this.requireOpen()
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 86_400_000)
      throw new NetError('bad_request')
    if (this.pending.has(key)) throw new NetError('conflict')
    if (this.pending.size >= SESSION_MAX_INFLIGHT_RPCS) throw new NetError('rate_limited')
    if (signal?.aborted) throw new NetError('cancelled')
    return new Promise((resolve, reject) => {
      const timer = this.clock.setTimeout(() => {
        const request = this.pending.get(key)?.request
        if (
          (request?.t === 'space.discovery.get' || request?.t === 'space.identity.get') &&
          this.currentState === 'open'
        )
          void this.send({ t: 'space.proof.cancel', n: request.n }).catch((error) =>
            this.fail(error)
          )
        this.finish(key, undefined, new NetError('deadline_exceeded'))
      }, deadlineMs)
      const abort = (): void => {
        const request = this.pending.get(key)?.request
        if (request?.t === 'rpc.request' && this.currentState === 'open') {
          void this.send({ t: 'rpc.cancel', id: request.id }).catch((error) => this.fail(error))
        }
        if (
          (request?.t === 'space.discovery.get' || request?.t === 'space.identity.get') &&
          this.currentState === 'open'
        )
          void this.send({ t: 'space.proof.cancel', n: request.n }).catch((error) =>
            this.fail(error)
          )
        this.finish(key, undefined, new NetError('cancelled'))
      }
      signal?.addEventListener('abort', abort, { once: true })
      this.pending.set(key, {
        resolve,
        reject,
        progress,
        cancel: () => {
          timer.cancel()
          signal?.removeEventListener('abort', abort)
        }
      })
    })
  }
  private request(
    key: string,
    header: WireMessage,
    parts: Uint8Array[],
    deadlineMs: number,
    signal?: AbortSignal,
    progress?: (value: unknown) => void
  ): Promise<unknown> {
    const result = this.makePending(key, deadlineMs, signal, progress)
    this.pending.get(key)!.request = header
    void this.send(header, parts, signal).catch((error) => this.finish(key, undefined, error))
    return result
  }
  private finish(key: string, value?: unknown, error?: unknown): void {
    const pending = this.pending.get(key)
    if (!pending) return
    this.pending.delete(key)
    pending.cancel()
    if (error) pending.reject(error)
    else pending.resolve(value)
  }
  private send(
    header: WireMessage,
    parts: Uint8Array[] = [],
    signal?: AbortSignal,
    options?: MuxSendOptions
  ): Promise<void> {
    if (this.revocationFence) return Promise.reject(this.revocationFence)
    if (this.currentState === 'closed' || this.currentState === 'closing')
      return Promise.reject(new NetError('peer_offline'))
    return this.startJob(
      () => this.mux.send(laneFor(header), { header, parts }, signal, options),
      this.scope(header)
    )
  }
  private fail(cause: unknown, teardown = false): void {
    if (this.currentState === 'closed' || this.currentState === 'closing') return
    // Aborted domain jobs cannot destroy the queued revocation. Only its flush,
    // bounded deadline, transport closure or an explicit local close owns teardown.
    if (this.revocationFence && !teardown) return
    const error =
      cause instanceof NetError
        ? cause
        : isTransportError(cause)
          ? new NetError('route_unreachable', undefined, { cause })
          : cause instanceof Error
            ? cause
            : new NetError('internal')
    this.currentState = 'closing'
    this.lifetime.abort()
    this.handshakeTimer.cancel()
    this.pingTimer?.cancel()
    this.expiryTimer?.cancel()
    this.revocationTimer?.cancel()
    for (const callback of this.cleanup.splice(0)) callback()
    for (const receiver of this.subscriptions.values()) {
      try {
        receiver.error(error instanceof NetError ? error.code : 'internal')
      } catch {
        /* Continue connection cleanup after an observer/storage error. */
      }
    }
    this.subscriptions.clear()
    for (const attempt of this.serving.values()) attempt.cancelled = true
    this.serving.clear()
    this.deltas.clear()
    for (const stream of [...this.snapshotJobs.keys()]) this.cancelSnapshot(stream)
    for (const stream of [...this.held.keys()]) this.dropHeld(stream)
    for (const deadline of this.finishDeadlines.values()) deadline.cancel()
    this.finishDeadlines.clear()
    this.snapshotWaiting.clear()
    this.snapshotReceiving.clear()
    for (const job of this.jobs.values()) job.controller?.abort()
    for (const job of this.blobJobs.values()) job.controller.abort()
    for (const job of this.sendingUploads.values()) job.controller.abort()
    for (const job of this.spaceProofJobs.values()) job.controller.abort()
    this.spaceProofJobs.clear()
    this.blobJobs.clear()
    this.sendingUploads.clear()
    for (const upload of this.uploads.values()) {
      try {
        upload.upload.abort()
      } catch {
        /* Incomplete uploads remain invisible for startup cleanup. */
      }
    }
    this.uploads.clear()
    this.downloads.clear()
    for (const controller of this.rpcControllers.values()) controller.abort()
    this.rpcControllers.clear()
    for (const key of [...this.pending.keys()]) this.finish(key, undefined, error)
    this.mux.close(error)
    this.options.channel.close()
    this.currentState = 'closed'
    this.openReject(error)
    for (const listener of this.closedListeners) {
      try {
        listener(error)
      } catch {
        /* One observer cannot retain the connection. */
      }
    }
    this.closedListeners.clear()
    this.ephemerals.clear()
  }
}

function recordsFrom(
  rows: Array<{ epoch: number; seq: number; recvTs: number }>,
  parts: Uint8Array[]
): StoredRecord[] {
  return rows.map((row, index) => ({
    ...row,
    envelope: parts[index * 2],
    sig: parts[index * 2 + 1]
  }))
}
function sameHead(a: StreamHead, b: StreamHead): boolean {
  return a.epoch === b.epoch && a.seq === b.seq
}
function hashBlob(bytes: Uint8Array): BlobId {
  return `blb_${createHash('sha256').update(bytes).digest('hex')}` as BlobId
}
function resultMessage(
  id: RpcId,
  result: unknown
): { t: 'rpc.result'; id: RpcId; result: unknown; blob?: RpcArtifactRef } {
  const value = result as {
    kind?: string
    artifact?: RpcArtifactRef
    descriptor?: StreamDescriptor
  } | null
  const ref = value?.artifact
  if (
    value?.kind === 'bridge.artifact.result.v1' &&
    ref &&
    isId('stream', ref.stream) &&
    isId('event', ref.event) &&
    isBlobId(ref.blob) &&
    value.descriptor?.id === ref.stream &&
    value.descriptor.kind === 'node.artifact'
  )
    return { t: 'rpc.result', id, result, blob: ref }
  return { t: 'rpc.result', id, result }
}
