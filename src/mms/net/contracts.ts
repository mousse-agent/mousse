/**
 * Service interfaces for Mousse Net. These are the frozen seams between
 * workstreams: implement against them, do not widen them locally. Semantics
 * that matter for correctness (atomicity, idempotency, ordering) are stated on
 * each member and specified in docs/net/state-machines.md.
 */
import type { Duplex } from 'node:stream'
import { NetError } from '../../shared/net/errors'
import type {
  Base64Url,
  BlobId,
  BotAudiencePolicy,
  BotDelegation,
  BotId,
  BotProfile,
  Cursor,
  Envelope,
  EventId,
  ExecutionId,
  KeystoreState,
  Lane,
  NetErrorCode,
  NodeCapability,
  NodeDelegation,
  NodeId,
  NodePublicKeys,
  PermissionBinding,
  Roster,
  RosterState,
  Route,
  RoutesRecord,
  RpcId,
  Signed,
  SnapshotReason,
  SpaceDescriptor,
  SpaceId,
  SpaceRole,
  SpaceStreamDiscoveryProof,
  StoredRecord,
  StreamDescriptor,
  StreamHead,
  StreamId,
  TransportId,
  TunnelMessage,
  UserId,
  WireMessage
} from '../../shared/net'

// ---------------------------------------------------------------- time

export interface Clock {
  /** Wall clock, ms. */
  now(): number
  /** Monotonic, ms. Use for timeouts and intervals. */
  monotonic(): number
  setTimeout(callback: () => void, ms: number): { cancel(): void }
}

// ---------------------------------------------------------------- identity

export interface TlsCredentials {
  /** PEM. Self-signed certificate for the node transport key. */
  cert: string
  /** PEM, PKCS#8. */
  key: string
}

/**
 * Holds private keys. Private key material never leaves this interface; callers
 * ask it to sign, unwrap or produce TLS credentials.
 */
export interface KeyStore {
  state(): KeystoreState
  unlock(passphrase: string): Promise<void>
  /**
   * Create node keys (and, when `asAuthority`, the user root key). Fails if keys exist. A
   * `passphrase` protects them instead of the OS vault.
   */
  initialize(options: {
    asAuthority: boolean
    passphrase?: string
  }): Promise<{ node: NodePublicKeys; rootKey?: Base64Url }>
  /** True once the OS vault refused to protect keys in this process; a passphrase is the only way left. */
  vaultUnavailable?(): boolean
  nodeKeys(): NodePublicKeys
  /** Present only on the authority node. */
  rootKey(): Base64Url | undefined
  signAsNode(bytes: Uint8Array): Uint8Array
  /** Throws `forbidden` when this node is not the authority. */
  signAsRoot(bytes: Uint8Array): Uint8Array
  createBotKey(bot: BotId): Base64Url
  /** Trusted local registration recovery; returns the same actual stored public
   * key on retry and never replaces an existing bot key. */
  ensureBotKey(bot: BotId): Base64Url
  signAsBot(bot: BotId, bytes: Uint8Array): Uint8Array
  /** X25519 with the node agreement key. */
  agree(peerEphemeral: Uint8Array): Uint8Array
  tlsCredentials(): TlsCredentials
  /** Symmetric secrets (invite proof keys, private-stream keys), encrypted at rest. */
  putSecret(name: string, value: Uint8Array): void
  getSecret(name: string): Uint8Array | undefined
  deleteSecret(name: string): void
  exportRecovery(passphrase: string): Promise<Uint8Array>
  /** Installs the root key on this node. Does not by itself change any roster. */
  importRecovery(file: Uint8Array, passphrase: string): Promise<void>
  /** Removes the root key from this node (after an authority transfer). */
  dropRootKey(): void
}

export type VerifiedAuthor =
  | {
      kind: 'node'
      user: UserId
      node: NodeId
      delegation: NodeDelegation
      verifyOnly: boolean
      revoked: boolean
    }
  | {
      kind: 'bot'
      user: UserId
      bot: BotId
      node: NodeId
      delegation: BotDelegation
      verifyOnly: boolean
      revoked: boolean
    }

export interface IdentityService {
  self(): { user: UserId; node: NodeId; isAuthority: boolean } | undefined
  rosterState(user: UserId): RosterState
  /** Latest adopted roster for a user; defaults to this node's own user. */
  roster(user?: UserId): Signed | undefined
  /**
   * Verify and adopt a roster for a pinned user. Higher `(recoveryEpoch, version)`
   * wins. Two different rosters at one position, or two lineages at one recovery
   * epoch, set `conflict` and adopt neither. Returns whether state changed.
   */
  acceptRoster(signed: Signed, pinnedRootKey: Base64Url): { changed: boolean; state: RosterState }
  /** Pin a user's root key (trust on first use). Throws `conflict` on a different key. */
  pinUser(user: UserId, rootKey: Base64Url): void
  pinnedRootKey(user: UserId): Base64Url | undefined
  /**
   * Check a detached signature over `bytes` for the claimed author at `keyEpoch`.
   * Throws `bad_signature`, `bad_delegation` or `revoked`. `verifyOnly` is true
   * when the epoch is valid for history but may not author new work. History
   * verification reports revoked/expired keys without admitting new work; newWork
   * rejects them. Historical signature validity alone proves no current authority.
   */
  verifyAuthor(
    author: Envelope['author'],
    bytes: Uint8Array,
    sig: Uint8Array,
    at: number,
    purpose: 'newWork' | 'history'
  ): VerifiedAuthor
  /** One retained root-signed roster covering the author's original delegation/time/placement.
   * Supply through existing rosterUpdate before historical replay; lower rosters archive without rollback.
   * Undefined when no such verified evidence is retained. Never grants current authority. */
  historicalRosterFor(author: Envelope['author'], at: number): Signed | undefined
  /** Highest key epoch of a node delegation valid at `at` in the retained roster history,
   * independent of the live roster (which drops revoked and superseded delegations). */
  historicalNodeEpoch(user: UserId, node: NodeId, at: number): number | undefined
  verifySigned<T>(signed: Signed, publicKey: Base64Url): T
  signAsNode<T>(document: T): Signed
  // Authority-only operations. Each bumps the roster version atomically.
  issueNodeDelegation(input: {
    node: NodeId
    keys: NodePublicKeys
    name: string
    caps: NodeCapability[]
  }): Signed
  issueBotDelegation(input: { bot: BotId; key: Base64Url; name: string; hostNode: NodeId }): Signed
  revoke(subject: NodeId | BotId): Signed
  renewExpiring(): Signed | undefined
  transferAuthority(to: NodeId): Signed
  becomeAuthorityFromRecovery(): Signed
  onRosterChanged(listener: (user: UserId) => void): () => void
}

/** Sealing for `space.private` streams. Keys are per stream and per key epoch. */
export interface PrivateStreamKeys {
  /** Create a new content key epoch wrapped to the given nodes. */
  rotate(
    stream: StreamId,
    recipients: Array<{ node: NodeId; agree: Base64Url }>,
    context: { controller: UserId; participants: Array<UserId | BotId>; visibilityEpoch: number }
  ): Envelope<'participants.changed'>['body']
  /**
   * Called only after the signed participant control passed projection checks.
   * Verify wrap AAD/recipient agreement key and nonce namespaces before adopting.
   * No-op if not addressed to us. Rewrap must preserve participant/visibility state.
   */
  accept(stream: StreamId, body: NonNullable<Envelope<'participants.changed'>['body']>): void
  /** Re-wrap an existing epoch for another node of the same participant. */
  rewrap(
    stream: StreamId,
    keyEpoch: number,
    recipient: { node: NodeId; agree: Base64Url }
  ): NonNullable<Envelope<'participants.changed'>['body']>['wrapped'][number]
  seal(stream: StreamId, plaintext: Uint8Array, aad: Uint8Array): NonNullable<Envelope['sealed']>
  /** Throws `forbidden` when this node holds no key for that epoch. */
  open(stream: StreamId, sealed: NonNullable<Envelope['sealed']>, aad: Uint8Array): Uint8Array
  sealBlob(stream: StreamId, plaintext: Uint8Array): { keyEpoch: number; bytes: Uint8Array }
  openBlob(stream: StreamId, keyEpoch: number, bytes: Uint8Array): Uint8Array
}

// ---------------------------------------------------------------- storage

export interface AppendInput {
  id: EventId
  envelope: Uint8Array
  sig: Uint8Array
  recvTs: number
}

export type AppendOutcome =
  | { kind: 'stored'; epoch: number; seq: number; recvTs: number }
  /** Same id and same bytes seen before: the original position. */
  | { kind: 'duplicate'; epoch: number; seq: number; recvTs: number }

export interface ReplayPage {
  records: StoredRecord[]
  /** True when the page reaches `through`. */
  done: boolean
}

/** Pins a stable authority generation/head; pages retain original record epochs. */
export interface SnapshotReader {
  readonly target: StreamHead
  next(budgetBytes: number, maxRows?: number): ReplayPage
  close(): void
}

/** Invisible generation staging; each append is bounded, activation is one pointer swap. */
export interface SnapshotStage {
  append(records: StoredRecord[]): void
  /** Validate complete history/projection/descriptor chain, then activate + cursor atomically. */
  commit(): Cursor
  /** Discard incomplete staging; current data/cursor are untouched. */
  abort(): void
}

/**
 * One step of dropping records: at most `rows` of them, and records only until they reach `bytes` (at least one),
 * since freeing a record costs in proportion to its size.
 */
export interface DropStep {
  rows: number
  bytes: number
}
export interface StreamStore {
  /** Local staging budget including the concrete meta validator's projection writes. */
  snapshotBatchLimit?(stream: StreamId): number
  createStream(descriptor: StreamDescriptor, epoch: number): void
  getStream(id: StreamId): StreamDescriptor | undefined
  listStreams(filter?: { space?: SpaceId; kind?: StreamDescriptor['kind'] }): StreamDescriptor[]
  head(stream: StreamId): StreamHead
  /**
   * Authority side. Assigns the next dense sequence in the current epoch, in one
   * transaction. Idempotent on `(stream, id)`; the same id with different bytes
   * throws `conflict`. Throws `too_large`, `storage_full`.
   */
  appendAsAuthority(stream: StreamId, input: AppendInput): AppendOutcome
  /**
   * Subscriber side. Stores records received from the authority and advances the
   * contiguous cursor in the same transaction. Records ahead of `cursor.seq + 1`
   * are not accepted here (the caller buffers them); returns the new cursor.
   */
  applyFromAuthority(stream: StreamId, records: StoredRecord[]): Cursor
  cursor(stream: StreamId): Cursor
  /**
   * Records with `after < seq <= through`, at most `budgetBytes` (always at
   * least one). Throws `snapshot_required` when the range is not fully retained
   * or the epoch differs.
   */
  read(stream: StreamId, after: StreamHead, through: number, budgetBytes: number): ReplayPage
  /** Why a subscriber at `after` cannot be served by replay, if so. */
  snapshotReason(stream: StreamId, after: StreamHead): SnapshotReason | undefined
  /**
   * Stream full meta history (all original epochs) or non-executable content projection. `from` starts a content
   * stream's reader at that record (the start of the newest display snapshot), when the pinned generation still
   * holds that very record there; otherwise it reads from the start.
   */
  openSnapshot(
    stream: StreamId,
    options?: { from?: { epoch: number; seq: number; id: EventId } }
  ): SnapshotReader
  /**
   * The newest record of the current epoch whose envelope type is `type`, at or before `throughSeq` (the head when
   * absent). Its cost is what lies after that record.
   */
  lastOfType?(stream: StreamId, type: string, throughSeq?: number): StoredRecord | undefined
  /**
   * A copy of another computer's thread display stream: drops records before `keep` (the first record of a state
   * the caller has checked, such as a complete display snapshot) in one transaction of at most `step.rows` records
   * and about `step.bytes` of them, with the tombstones before it. Nothing is dropped unless the active generation,
   * at the current epoch, still holds `keep`, and no snapshot of the stream is being staged. Returns how many rows
   * went; 0 when nothing is left to drop or nothing may go now.
   */
  dropBefore?(
    stream: StreamId,
    keep: { epoch: number; seq: number; id: EventId },
    step: DropStep
  ): number
  /**
   * Drops thread display records that nothing reads (an archived generation a newer snapshot replaced, earlier
   * epochs of a thread that restarted) in one transaction of at most `step`, and the archived generations left
   * empty. Returns how many rows went; 0 when nothing is left.
   */
  retireUnread?(step: DropStep): number
  /**
   * Empties a copy of another computer's thread display stream in one transaction, for it to be read afresh: a new
   * empty active generation from position 0, and every earlier one archived (its records go later, by
   * `retireUnread` or the caller). A copy dropped part-way is then never read as whole.
   */
  resetCopy?(stream: StreamId): void
  /** Begin invisible bounded staging for a fixed target; incomplete work is discarded on crash. */
  beginSnapshot(stream: StreamId, target: StreamHead): SnapshotStage
  /** Bounded convenience wrapper only (<=500 rows/1 MiB); larger inputs throw too_large. */
  installSnapshot(
    stream: StreamId,
    epoch: number,
    throughSeq: number,
    records: StoredRecord[]
  ): Cursor
  /** Start a new authority epoch for all streams of a space (restore or move). */
  beginEpoch(space: SpaceId, epoch: number): void
  /**
   * Drop records up to `throughSeq`. Never allowed on `space.meta`. The ids of dropped records
   * stay as tombstones that reject a replay with different bytes; `forgetIds` is only for a
   * stream the caller alone authors, where no peer can append and the tombstones guard nothing.
   */
  truncate(stream: StreamId, throughSeq: number, options?: { forgetIds?: boolean }): void
  getById(stream: StreamId, id: EventId): StoredRecord | undefined
}

export interface BlobStore {
  /** Streaming upload into a pending slot; becomes visible only on `commit`. */
  begin(blob: BlobId, expectedBytes: number, sealed: boolean): BlobUpload
  has(blob: BlobId): boolean
  size(blob: BlobId): number | undefined
  read(blob: BlobId, offset: number, length: number): Uint8Array
  addRef(blob: BlobId, stream: StreamId, event: EventId): void
  isReferenced(blob: BlobId, stream: StreamId): boolean
  /** Remove expired pending uploads and unreferenced blobs past the grace period. */
  collectGarbage(now: number): { removed: number; bytes: number }
}

export interface BlobUpload {
  write(offset: number, chunk: Uint8Array): void
  /** Verifies length and SHA-256 against the id; throws `conflict` on mismatch. */
  commit(): void
  abort(): void
}

export type OutboxState = 'pending' | 'unknown' | 'sent' | 'failed'

export interface OutboxEntry {
  id: EventId
  stream: StreamId
  envelope: Uint8Array
  sig: Uint8Array
  state: OutboxState
  attempts: number
  createdAt: number
  error?: NetErrorCode
  position?: { epoch: number; seq: number }
}

/** Journal first, then send. Entries are resent under the same event id. */
export interface Outbox {
  enqueue(entry: Pick<OutboxEntry, 'id' | 'stream' | 'envelope' | 'sig'>): void
  /** Entries to (re)send for a stream, oldest first. */
  due(stream: StreamId): OutboxEntry[]
  markAttempt(id: EventId): void
  markSent(id: EventId, position: { epoch: number; seq: number }): void
  markFailed(id: EventId, error: NetErrorCode): void
  get(id: EventId): OutboxEntry | undefined
  list(stream: StreamId): OutboxEntry[]
  onChanged(listener: (entry: OutboxEntry) => void): () => void
}

export type ExecutionState =
  | 'accepted'
  | 'running'
  | 'waitingApproval'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'uncertain'
  | 'expired'

export interface ExecutionKey {
  /** Space for bot runs; the calling node for Bridge RPC and dispatch. */
  scope: SpaceId | NodeId
  /** Bot for bot runs; the method for RPC. */
  target: BotId | string
  /** Triggering event id, or the RPC idempotency key. */
  trigger: string
}

export interface ExecutionRecord extends ExecutionKey {
  id: ExecutionId
  payloadHash: string
  state: ExecutionState
  startedAt: number
  updatedAt: number
  result?: unknown
  error?: { code: string; message: string; reason?: string }
  binding?: BotExecutionBinding
}

export type AdmitOutcome =
  { kind: 'admitted'; record: ExecutionRecord } | { kind: 'duplicate'; record: ExecutionRecord }

export interface ExecutionLedger {
  /**
   * Insert a new execution or report the existing one. The same key with a
   * different `payloadHash` throws `conflict`. `sideEffects` runs in the same
   * transaction (budget/capacity/rate reservations, immutable compartment/thread
   * binding and acceptance outbox record). A duplicate never calls sideEffects.
   * Nested participating services must use this same database transaction.
   * Any exception rolls back all reservations, the execution and the receipt.
   * plannedId is trusted local preparation only: it lets sealed receipts bind the
   * exact ID before SQL admission. A duplicate retains the original ID and never
   * stages prepared bytes for a different ID; rejected preparation may burn nonces.
   */
  admit(
    key: ExecutionKey,
    payloadHash: string,
    now: number,
    sideEffects?: (record: ExecutionRecord) => void,
    plannedId?: ExecutionId
  ): AdmitOutcome
  /** Atomic expired tombstone plus marker; duplicate never runs sideEffects. */
  expire(
    key: ExecutionKey,
    payloadHash: string,
    now: number,
    sideEffects?: (record: ExecutionRecord) => void,
    plannedId?: ExecutionId
  ): { kind: 'expired' | 'duplicate'; record: ExecutionRecord }
  /** Immutable, persisted inside admit's transaction before publishing acceptance. */
  bindRun(id: ExecutionId, binding: BotExecutionBinding): void
  /**
   * Transition + settlement/capacity release + terminal outbox callback commit
   * together. Identical terminal replay is a no-op (callback not invoked);
   * conflicting terminal outcome is conflict, never another settlement/receipt.
   */
  transition(
    id: ExecutionId,
    to: ExecutionState,
    now: number,
    patch?: Pick<ExecutionRecord, 'result' | 'error'>,
    sideEffects?: (record: ExecutionRecord) => void
  ): ExecutionRecord
  get(id: ExecutionId): ExecutionRecord | undefined
  find(key: ExecutionKey): ExecutionRecord | undefined
  /**
   * After a process restart: `accepted` becomes `failed`, `running` and
   * `waitingApproval` become `uncertain`. Per-record callback atomically commits
   * terminal receipt/accounting with each state change; restart safely resumes
   * bounded batches. Returns the changed records.
   */
  recoverAfterRestart(
    now: number,
    sideEffects?: (record: ExecutionRecord) => void
  ): ExecutionRecord[]
  /**
   * Deletes up to `limit` settled (`completed`, `failed`, `expired`, `uncertain`, `cancelled`) node-scoped request rows last
   * updated before `olderThan`, keeping rows a budget reservation references. `beforeDelete` runs
   * in the same transaction with the ids about to go. Returns the number deleted.
   */
  prune(olderThan: number, limit?: number, beforeDelete?: (ids: ExecutionId[]) => void): number
  /** Dedup state for a bot placement move. */
  exportFor(target: BotId): ExecutionRecord[]
  importFor(target: BotId, rows: ReturnType<ExecutionLedger['exportFor']>): void
}

/** Quiesced bot transfer; accounting never resets on placement or restart. */
export interface BotBudgetTransfer {
  bot: BotId
  /** UTC day index, floor(milliseconds / 86400000). */
  daily: Array<{ space: SpaceId; day: number; budgetUnits: number; spentUnits: number }>
  reservations: Array<{
    execution: ExecutionId
    space: SpaceId
    day: number
    ceilingUnits: number
    settledUnits?: number
    calls: Array<{ id: string; maximumUnits: number; spentUnits?: number }>
  }>
}

export interface BudgetLedger {
  setDailyBudget(bot: BotId, space: SpaceId, units: number): void
  /** Atomically reserve `units` for an execution; throws `budget_exhausted`. */
  reserve(bot: BotId, space: SpaceId, execution: ExecutionId, units: number, now: number): void
  /** Replace the reservation with actual spend. Idempotent per execution. */
  settle(execution: ExecutionId, spentUnits: number): void
  remaining(bot: BotId, space: SpaceId, now: number): number
  /** Reserve a provider call's verified worst-case charge before starting it. */
  authorizeCall(execution: ExecutionId, callId: string, maximumUnits: number): void
  /** Idempotent reconciliation. Unknown usage remains reserved, never released. */
  settleCall(execution: ExecutionId, callId: string, spentUnits: number): void
  exportFor(bot: BotId): BotBudgetTransfer
  /** Idempotent exact-state merge; conflicting/missing coverage fails closed. */
  importFor(bot: BotId, state: BotBudgetTransfer): void
}

// ---------------------------------------------------------------- space meta

export interface MetaState {
  space: SpaceId
  owner: UserId
  descriptor: SpaceDescriptor
  frozen: boolean
  settings: Envelope<'space.created'>['body'] extends infer B
    ? B extends { settings: infer S }
      ? S
      : never
    : never
  members: Map<UserId, { rootKey: Base64Url; role: SpaceRole; displayName: string }>
  bots: Map<
    BotId,
    {
      owner: UserId
      delegation: BotDelegation
      profile: BotProfile
      policy: BotAudiencePolicy
      displayName: string
    }
  >
  channels: Map<StreamId, { name: string; archived: boolean }>
  /** Position this state reflects. */
  applied: StreamHead
  /** Unknown critical event: execution/writes stop; hosts also stop reads/fan-out. */
  upgradeRequired: boolean
}

export type MetaDecision = { ok: true } | { ok: false; code: NetErrorCode; reason: string }

/** Deterministic replay of `space.meta`. The same events give the same state everywhere. */
export interface MetaProjection {
  state(space: SpaceId): MetaState | undefined
  /**
   * live requires current unrevoked author identity; history checks original
   * signed credentials and pre-event roles without retroactive invalidation.
   * Runtime profile qualification is executor-local, never a projection input.
   */
  check(
    space: SpaceId,
    envelope: Envelope,
    author: VerifiedAuthor,
    purpose: 'live' | 'history'
  ): MetaDecision
  /** Apply the next stored meta record. Invalid events are ignored and reported. */
  apply(space: SpaceId, record: StoredRecord): { applied: boolean; violation?: string }
  canRead(space: SpaceId, stream: StreamDescriptor, user: UserId): boolean
  canWrite(
    space: SpaceId,
    stream: StreamDescriptor,
    envelope: Envelope,
    author: VerifiedAuthor
  ): MetaDecision
  canSteer(space: SpaceId, bot: BotId, user: UserId): boolean
}

// ---------------------------------------------------------------- link

export interface TransportTraits {
  canListen: boolean
  canDial: boolean
  /** True when an intermediary terminates outer encryption (informational only). */
  readsPlaintext: boolean
  needsAccount: boolean
}

export type TransportState = 'disabled' | 'provisioning' | 'ready' | 'degraded' | 'failed'

export interface TransportStatus {
  state: TransportState
  detail?: string
  /** Preserved cause of the last failure. */
  lastError?: { code: NetErrorCode; message: string; cause?: unknown }
  /** Routes this transport currently offers for the local node. */
  routes: Route[]
}

export interface Listener {
  close(): Promise<void>
}

export interface InboundInfo {
  remoteAddress?: string
  transport: TransportId
  /** Accepted on the automatic LAN listener: `remoteAddress` is the peer's address on the local network. */
  lan?: boolean
}

/** Who a dial is for. Only transports that must check local permission for a peer read it. */
export interface TransportDialContext {
  peer?: NodeId
}

/**
 * A transport yields plain byte streams. It provides no security: TLS with key
 * pinning always runs on top.
 */
export interface Transport {
  readonly id: TransportId
  readonly traits: TransportTraits
  /** Idempotent. May spawn or configure external tools. */
  provision(): Promise<void>
  listen(onConnection: (stream: Duplex, info: InboundInfo) => void): Promise<Listener>
  dial(route: Route, signal: AbortSignal, context?: TransportDialContext): Promise<Duplex>
  status(): TransportStatus
  onStatus(listener: (status: TransportStatus) => void): () => void
  /** Idempotent. */
  teardown(): Promise<void>
  /** True while this transport itself holds a listener on 127.0.0.1:<port>. */
  holdsLoopback?(port: number): boolean
  /** Reads outside state again (for example after an add-on action) and updates the status. */
  refresh?(): Promise<void>
}

export interface TransportManifest {
  id: TransportId
  kind: 'transport'
  displayName: string
  traits: TransportTraits
  /** JSON Schema for this add-on's settings. */
  settingsSchema: Record<string, unknown>
  setupSteps: Array<{ title: string; detail: string; command?: string }>
  /** Changes this add-on can make outside Mousse, listed so the UI can offer them. */
  actions?: Array<{ id: string; title: string }>
}

/** Where the service keeps what each add-on changed outside Mousse. */
export interface AddonRecordStore {
  get(id: string): unknown
  /** Saves the record of an add-on that already has one. */
  remember(id: string, record: unknown): void
  forget(id: string): void
}

export interface TransportAddonContext {
  clock: Clock
  profileDir: string
  /** What the last applied action of this add-on recorded, if anything. */
  record?(): unknown
  /** Saves the record durably. An action calls it before the change and again as the change settles. */
  remember?(record: unknown): void
  /** Drops the record once nothing of Mousse's is left outside Mousse. */
  forget?(): void
  /** Whether this add-on's own transport currently listens on 127.0.0.1:<port>. */
  listening?(port: number): boolean
}

/** What an undo found and did. The record is cleared for every outcome that returns. */
export interface TransportAddonUndo {
  outcome: 'removed' | 'already-removed' | 'left'
  message: string
}

/**
 * A change an add-on can make to the host or network. Each step is shown before it runs
 * (`describe`), and the exact change is recorded so `undo` can reverse only what Mousse made.
 * A refusal is a `NetError`; `details.remedy` carries a command Mousse never runs itself.
 */
export interface TransportAddonAction {
  title: string
  describe(
    settings: unknown,
    context: TransportAddonContext
  ): Promise<{ changes: Array<{ title: string; detail: string; command?: string }> }>
  apply(settings: unknown, context: TransportAddonContext): Promise<{ record: unknown }>
  undo(
    record: unknown,
    settings: unknown,
    context: TransportAddonContext
  ): Promise<TransportAddonUndo>
}

export interface TransportAddon {
  manifest: TransportManifest
  create(settings: unknown, context: TransportAddonContext): Transport
  actions?: Record<string, TransportAddonAction>
}

export type SecureChannelOptions = {
  credentials: TlsCredentials
  deadlineMs: number
  signal?: AbortSignal
} & (
  | { role: 'client'; expectedPeerFingerprint: Base64Url }
  /** Only unpinned inbound connections may enter bounded hello/enrollment quarantine. */
  | { role: 'server'; expectedPeerFingerprint?: Base64Url }
)

export interface SecureChannel {
  /** Encrypted byte stream. */
  readonly stream: Duplex
  /** Peer transport public key, SPKI DER base64url, taken from the peer certificate. */
  readonly peerTransportKey: Base64Url
  /** TLS exporter value for channel binding. */
  exporter(label: string, length: number): Uint8Array
  close(): void
}

/** Runs TLS 1.3 over `raw`. Rejects with `peer_key_mismatch` before any application byte. */
export type OpenSecureChannel = (
  raw: Duplex,
  options: SecureChannelOptions
) => Promise<SecureChannel>

export interface MuxMessage {
  header: WireMessage
  parts: Uint8Array[]
}

export interface MuxSendOptions {
  /**
   * A softer cancel than `signal`. When it aborts, a message not yet started is withdrawn at once, and one
   * whose first bytes are already written is finished, so the connection stays up. The caller checks it
   * afterwards and starts nothing new. `signal` still closes the connection when it aborts a started
   * message, since the peer cannot resynchronize after half a message.
   */
  stop?: AbortSignal
}

/**
 * Three lanes (control, bulk, tunnel) with independent credit windows. Control is always scheduled first;
 * bulk and tunnel take turns.
 */
export interface Mux {
  send(
    lane: Lane,
    message: MuxMessage,
    signal?: AbortSignal,
    options?: MuxSendOptions
  ): Promise<void>
  onMessage(listener: (lane: Lane, message: MuxMessage) => void): () => void
  onClose(listener: (error?: Error) => void): () => void
  /** Bytes queued and not yet written, per lane. */
  queued(lane: Lane): number
  close(error?: Error): void
}

export interface PeerRef {
  node: NodeId
  user: UserId
  routes: Route[]
  transportKey: Base64Url
  /**
   * Addresses among `routes` that only this computer remembers, with no signature behind them: another device may hold
   * one now, so a different key there fails that route alone and the race goes on (the pin is still checked).
   */
  remembered?: readonly string[]
}

export type RouteHealth = {
  route: Route
  state: 'unknown' | 'ok' | 'failing'
  lastError?: NetErrorCode
  lastOkAt?: number
}

export interface RouteManager {
  /** Dial by priority with stagger, per-phase deadlines and backoff. */
  connect(peer: PeerRef, signal: AbortSignal): Promise<{ channel: SecureChannel; route: Route }>
  health(peer: NodeId): RouteHealth[]
  localRoutes(): RoutesRecord
}

// ---------------------------------------------------------------- sync

export type SessionState = 'connecting' | 'open' | 'closing' | 'closed'

export interface SubscriptionHandlers {
  /** Called in order, each record exactly once, after it is durably stored. */
  onRecord(record: StoredRecord): void
  onCaughtUp(): void
  onSnapshotInstalled(cursor: Cursor): void
  onError(code: NetErrorCode): void
  /**
   * `bot`: a bot stream (the bots feed, a bot's chat), which an engine session carries on the bot label in places of its
   * own. Absent: any other stream.
   */
  lane?: 'bot'
}

export interface QualifiedClockEstimate {
  offsetMs: number
  measuredAtMonotonic: number
  rttMs: number
  /** Observed wall elapsed minus monotonic elapsed since this sample. */
  wallDeltaMs: number
}

/**
 * What an editor tunnel needs of a session: who is on the other side, whether the session is still up,
 * and a way to send one tunnel message (the bytes of a tunnel go on their own lane).
 */
export interface TunnelLink {
  readonly peer: SyncSession['peer']
  state(): SessionState
  /** Whether both sides negotiated `tunnel.v1`. */
  supportsTunnels(): boolean
  /** Rejects `rate_limited` when the lane's queue is full; the tunnel layer waits and sends again. */
  sendTunnel(message: TunnelMessage, bytes?: Uint8Array): Promise<void>
  onClosed(listener: (error?: Error) => void): () => void
}

/** What a session hands the tunnel layer: each `tunnel.*` message from the peer, in the order it arrived. */
export interface SessionTunnelPort {
  /** Must not throw for a tunnel it does not know: a message that follows an end is ordinary. */
  receive(link: TunnelLink, message: TunnelMessage, bytes: Uint8Array | undefined): void
}

export interface SyncSession {
  readonly peer: { node: NodeId; user: UserId; delegation: NodeDelegation }
  state(): SessionState
  /** Measured `peer clock − local clock`, ms. */
  clockOffsetMs(): number
  /** Absent if no qualified pong estimate exists; admission checks age/RTT/skew. */
  clockEstimate(): QualifiedClockEstimate | undefined
  /** Subscribe from the local contiguous cursor; resumes automatically. */
  subscribe(stream: StreamId, handlers: SubscriptionHandlers): { close(): void }
  /** Resolves with the authority's position. Idempotent on the event id. */
  append(
    stream: StreamId,
    id: EventId,
    envelope: Uint8Array,
    sig: Uint8Array
  ): Promise<{ epoch: number; seq: number; recvTs: number }>
  metaHead(stream: StreamId): Promise<StreamHead>
  /** Optional proof capability. Exact committed parent/history checks belong to the Space consumer. */
  discoverSpaceStream?(
    space: SpaceId,
    stream: StreamId,
    metaHead: StreamHead,
    options?: { signal?: AbortSignal }
  ): Promise<SpaceStreamDiscoveryProof>
  /** Current Space-scoped evidence; never promotes ordinary history/global identity. */
  spaceIdentity?(
    space: SpaceId,
    user: UserId,
    metaHead: StreamHead,
    options?: { signal?: AbortSignal }
  ): Promise<Signed>
  putBlob(stream: StreamId, blob: BlobId, bytes: Uint8Array, sealed: boolean): Promise<void>
  getBlob(stream: StreamId, blob: BlobId, options?: { signal?: AbortSignal }): Promise<Uint8Array>
  /** Caller journals id+idem+payload before send; bindings survive both peer restarts. */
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
  ): Promise<unknown>
  /** Query never executes a missing operation; unknown/running is reported explicitly. */
  /** `method`: the call's, which an engine session uses to ask on the label the call rode on. */
  rpcResult(id: RpcId, options: { deadlineMs: number; signal?: AbortSignal; method?: string }): Promise<unknown>
  /** Idempotent, authenticated for the original caller; cancellation is not rollback. */
  rpcCancel(id: RpcId): Promise<void>
  sendEphemeral(message: Extract<WireMessage, { t: 'presence' | 'ephemeral' }>): void
  /**
   * Sends a display delta only if this session live-serves the stream and negotiated presence.v1.
   * While a delta is being written, a newer one with the same key replaces the unsent older one;
   * deltas without a key share one slot.
   */
  publishDelta(stream: StreamId, data: unknown, key?: string): void
  /** Drops unsent deltas for the stream whose key matches; call before publishing the durable record. */
  discardDeltas(stream: StreamId, matches: (key: string) => boolean): void
  onEphemeral(
    listener: (message: Extract<WireMessage, { t: 'presence' | 'ephemeral' }>) => void
  ): () => void
  onClosed(listener: (error?: Error) => void): () => void
  close(code?: NetErrorCode): void
}

/** What an authority node plugs into a session to serve streams. */
export interface StreamAuthority {
  canRead(stream: StreamId, peer: SyncSession['peer']): boolean
  /** Validate and store. Throws a NetError to reject. */
  append(
    stream: StreamId,
    id: EventId,
    envelope: Uint8Array,
    sig: Uint8Array,
    peer: SyncSession['peer']
  ): AppendOutcome
  canFetchBlob(stream: StreamId, blob: BlobId, peer: SyncSession['peer']): boolean
  acceptBlob(
    stream: StreamId,
    blob: BlobId,
    bytes: number,
    sealed: boolean,
    peer: SyncSession['peer']
  ): void
  /** Called only after the complete uploaded bytes pass hash verification. */
  blobCommitted?(
    stream: StreamId,
    blob: BlobId,
    bytes: number,
    sealed: boolean,
    peer: SyncSession['peer']
  ): void
}

/** A caller over a v1 session: authenticated by its signed delegation on the roster. */
export type V1Peer = SyncSession['peer']
/**
 * A caller over an engine session (Phase 1a): one of this profile's own pairings, named by the local id this
 * computer minted for it. It acts as the owner from another of their computers, so `user` is this profile's own
 * user id. It carries no delegation: the pinned channel and the grant are the proof.
 */
export interface EngineCaller {
  source: 'engine'
  node: NodeId
  user: UserId
  role: 'owner' | 'work' | 'view'
  grant: string
  endpoint: string
}
/** Who made a request: a v1 peer or an engine pairing. Narrow with {@link isEngineCaller} before reading `delegation`. */
export type RpcCaller = V1Peer | EngineCaller
export function isEngineCaller(caller: RpcCaller): caller is EngineCaller {
  return (caller as Partial<EngineCaller>).source === 'engine'
}
/** The v1 peer behind a call, for methods only v1 callers can reach; an engine caller is refused. */
export function v1Caller(caller: RpcCaller): V1Peer {
  if (isEngineCaller(caller)) throw new NetError('forbidden')
  return caller
}

export interface RpcContext {
  /** Identity and lifetime of the authenticated connection, shared by its calls. Never supplied by the peer. */
  connection?: AbortSignal
  id: RpcId
  /** Executor-minted stable ledger identity, present only after durable admission. */
  execution?: ExecutionId
  caller: RpcCaller
  /** The inbound carrier the calling session arrived on (`relay`, `lan`…), when known. */
  carrier?: string
  signal: AbortSignal
  deadlineAt: number
  /**
   * Sends interim data to the caller. A handler that streams should await the result, so it
   * paces to the link; the promise rejects when the data could not be sent, and the handler
   * should then stop.
   */
  progress(data: unknown): void | Promise<void>
  /** Trusted domain publication/settlement committed with the terminal RPC result. */
  onTerminalCommit?(work: () => void): void
}

export interface RpcMethod {
  method: string
  /**
   * Method family for access policy. `routed` is the thread API for the user's other computers.
   * Both `routed` and `bridge` calls are refused to devices the owner blocked.
   */
  family?: 'bridge' | 'routed' | 'spaces'
  capability: NodeCapability
  /** A scoped gateway can require the registered method's capability instead. */
  capabilityFor?(params: unknown): NodeCapability
  /**
   * Capabilities the caller's current delegation must hold besides `capability`. A routed method
   * requires `settings` ("Works on threads"), so a phone and an older device never reach it.
   */
  requires?: readonly NodeCapability[]
  /** The owner's per-device terminal switch (`net_node_policy.terminal`) must be on for the caller. */
  needsTerminal?: boolean
  mutating: boolean
  /**
   * Runs outside the durable ledger: no request alias, no execution record and no stored
   * result, so a retry runs the handler again. Only for non-mutating methods whose result must
   * never be written to disk.
   */
  ephemeral?: boolean
  /**
   * A numbered change that runs outside the ledger (terminal input). It is `mutating` but keeps no request,
   * alias or result on disk and needs no idempotency key: the call carries a number, and the handler applies
   * each number once, so a caller that never saw the reply simply sends the same number again. For
   * high-rate calls whose retry the caller owns; it never takes uploads, and only a `routed` method may be one.
   */
  sequenced?: boolean
  /**
   * The handler never stops for a cancel (it does not read `signal`), so a result it returns is its whole outcome: it is
   * recorded as done even when the caller left while it ran, and a retry under the same key gets it. Without this, a
   * handler that returns after a cancel is recorded as uncertain, since it may have stopped half way. A predicate
   * can recognize receipts from handlers that allow cancellation before saving their input.
   */
  finishesOnCancel?: boolean | ((result: unknown) => boolean)
  /**
   * An earlier call under the same key ended with no known outcome (this computer stopped while it ran, or its handler
   * failed half way), and none runs now. `recover` finds what that call did, by the request's own id in the params (a
   * chat message saved under its `clientRequestId`), and answers with it; undefined means it never happened, and the
   * handler runs again under the same execution id. A durable result settles that execution. Without it, every
   * retry under that key is told the outcome is unknown, for good.
   */
  recover?(params: unknown, context: RpcContext): Promise<unknown>
  /**
   * The result is the receipt of a change, made by this very call, that ended the caller's own access to the method
   * (a confirmed "lose Full control" in Settings → Devices of another computer): the call that made it, authorized when
   * it started, is answered with it instead of being checked again after its handler. A later lookup of the result by
   * request id (`rpc.result.get`) is still held to the caller's access then.
   */
  answersOwnCut?(result: unknown): boolean
  /**
   * A durable result larger than this is kept in the ledger as its hash and size only; the waiting
   * caller still gets it whole, and a later retry is told the outcome may have happened. Absent,
   * the whole result is kept, as long as it fits an RPC reply.
   */
  ledgerResultMaxBytes?: number
  /**
   * The part of the (validated) params a retry is matched on in the ledger; absent, all of them. A field that only
   * changes how the result is shown stays out, so a retry under the same key after it changed finds the first result.
   */
  ledgerMatch?(params: unknown): unknown
  /** Explicitly registered methods may accept request-scoped input artifacts. */
  uploadEnabled?: boolean
  /** Pure exact DTO validation, before admission or any execution state exists. */
  validate?(params: unknown): unknown
  /** Current caller-dependent checks before any durable admission. */
  authorize?(params: unknown, context: RpcContext): void
  /**
   * Refusals that apply only to a new execution. A retry that resolves to a retained execution
   * skips this and gets its saved result; a refusal fails the admitted execution as a plain error. It may be async (a
   * check that reads what the computer offers now); it is awaited before the call runs.
   */
  authorizeNew?(params: unknown, context: RpcContext): void | Promise<void>
  /**
   * Checked before a saved result is handed back by request id (`rpc.result.get`), where the call's parameters are no
   * longer at hand: a caller that lost its access since the call ran gets nothing. Throwing refuses the result.
   */
  authorizeResult?(execution: ExecutionId, caller: RpcContext['caller'], result?: unknown): void
  handle(params: unknown, context: RpcContext): Promise<unknown>
}

/** Deny by default: a method that is not registered is `forbidden`. */
export interface RpcDispatcher {
  register(method: RpcMethod): void
  methods(): string[]
  dispatch(
    method: string,
    params: unknown,
    idem: string | undefined,
    context: RpcContext
  ): Promise<unknown>
}

// ---------------------------------------------------------------- bots

export interface BotRunRequest {
  execution: ExecutionId
  bot: BotId
  space: SpaceId
  profile: BotProfile
  /** Compartment whose history this run may read and extend. */
  compartment: string
  prompt: string
  /** Project root for `reader`; absent for `chat`. */
  projectRoot?: string
  spendCeilingUnits: number
  outputStream: StreamId
  backingThreadId: string
  workspaceId: string
  definitionRevision: string
  profileDigest: Base64Url
  visibilityEpoch?: number
  participantHash?: Base64Url
  spend: BotSpendPort
  approvals: BotApprovalPort
  signal: AbortSignal
}

/** Integer micro-USD. Unknown model pricing/usage is refused or kept reserved. */
export interface BotSpendPort {
  authorizeCall(maximumUnits: number): Promise<{ id: string }>
  settleCall(id: string, spentUnits: number): Promise<void>
  remainingUnits(): number
}

/** An approval never widens the runtime profile or changes its output binding. */
export interface BotApprovalPort {
  requestAction(input: {
    tool: string
    argumentDigest: Base64Url
    actionHash: Base64Url
  }): Promise<
    | { decision: 'approved'; approval: EventId; expiresAt: number }
    | { decision: 'denied'; request: EventId }
  >
  /** Atomically single-use; called directly before the bound effect. */
  consume(approval: EventId, actionHash: Base64Url): Promise<void>
}

/** Stable audience binding; each mention has its own output/thread binding below. */
export interface CompartmentBinding {
  profileId: string
  space: SpaceId
  bot: BotId
  privateStream?: StreamId
  visibilityEpoch?: number
  participantHash?: Base64Url
}

export interface BotExecutionBinding extends PermissionBinding {
  profileId: string
  space: SpaceId
  bot: BotId
  backingThreadId: string
  workspaceId: string
  definitionRevision: string
  profileDigest: Base64Url
  participantHash?: Base64Url
}

export interface BotRunEvents {
  onProgress(text: string): void
  onToolSummary(tool: string, summary: string): void
  onWaitingApproval(summary: string): void
}

export interface BotRunResult {
  text: string
  spentUnits: number
}

/**
 * Adapter over the existing agent runtime. `supports` must be honest: a profile
 * is offered only when this adapter can enforce it. See docs/net/bot-runtime.md.
 */
export interface BotRuntimeAdapter {
  readonly id: string
  supports(profile: BotProfile): boolean
  run(request: BotRunRequest, events: BotRunEvents): Promise<BotRunResult>
}

/** Per-bot conversation state, separated by audience. See docs/net/compartments.md. */
export interface CompartmentStore {
  /** Public compartment of a bot in a space. */
  publicId(bot: BotId, space: SpaceId): string
  /** Private compartment for one participant set (visibility epoch) of a private stream. */
  privateId(bot: BotId, stream: StreamId, visibilityEpoch: number): string
  /** Persisted with execution admission; rejects a conflicting existing binding. */
  bind(compartment: string, binding: CompartmentBinding): void
  binding(compartment: string): CompartmentBinding | undefined
  /** Unknown/unbound compartments fail closed. */
  appendTurn(
    compartment: string,
    turn: { role: 'user' | 'assistant'; author?: UserId | BotId; text: string; ts: number }
  ): void
  history(
    compartment: string,
    limit: number
  ): Array<{ role: 'user' | 'assistant'; author?: UserId | BotId; text: string; ts: number }>
  drop(compartment: string): void
}
