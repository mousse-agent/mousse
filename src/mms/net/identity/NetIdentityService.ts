import { createHash, createPublicKey, randomBytes } from 'node:crypto'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type {
  BotDelegation,
  BotId,
  Delegation,
  EnvelopeAuthor,
  NodeCapability,
  NodeDelegation,
  NodeId,
  NodePublicKeys,
  Roster,
  RosterState,
  Signed,
  UserId
} from '../../../shared/net'
import { isId, newId } from '../../../shared/net/ids'
import { NetError } from '../../../shared/net/errors'
import {
  NODE_CAPABILITIES,
  COMPUTER_NODE_CAPABILITIES,
  SESSION_CAPABILITIES
} from '../../../shared/net/capabilities'
import {
  NODE_DELEGATION_TTL_MS,
  RENEW_LAPSED_MAX_MS,
  PREAUTH_MAX_BYTES,
  NET_PROTO_MAJOR,
  NET_PROTO_MINOR
} from '../../../shared/net/limits'
import { canonicalJson, parseProtocolJson, encodeMessage } from '../sync/codec'
import type { Clock, IdentityService, KeyStore, VerifiedAuthor } from '../contracts'
import {
  BoundedResults,
  copyProtocolValue,
  decodeBase64,
  deepFreeze,
  signedDocument,
  verifiedDocument,
  verifyBytesOnce,
  verifyDocument
} from './crypto'
import { validateSignedDocument } from '../../../shared/net/schemas'

type WriterState = 'follower' | 'authority' | 'retired' | 'transferring'
interface UserState {
  root: string
  current?: Signed
  history: Signed[]
  conflicts: Signed[]
  state: RosterState
  /** Revocation evidence is never forgotten by a recovered/lower roster. */
  revocations: Record<string, { throughKeyEpoch: number; revokedAt: number }>
}
export interface IdentityTransactionCoordinator {
  transaction<T>(work: () => T): T
  afterCommit(callback: () => void): void
}
export interface AuthorityTransferOffer {
  v: 1
  kind: 'authorityTransferOffer'
  transfer: string
  user: UserId
  from: NodeId
  to: NodeId
  sourceRosterHash: string
  successorHash: string
  issuedAt: number
  expiresAt: number
  blobHash?: string
}
export interface AuthorityTransferExport {
  offer: Signed
  successor: Signed
  recovery: Uint8Array
}
interface TransferProof {
  v: 1
  kind: 'authorityTransferAck' | 'authorityTransferRetirement'
  transfer: string
  user: UserId
  from: NodeId
  to: NodeId
  offerHash: string
  blobHash: string
  successorHash: string
  at: number
}
interface TransferJournal {
  phase: 'prepared' | 'exported' | 'acked' | 'finalized' | 'received' | 'activated'
  source: Signed
  successor: Signed
  offer: Signed
  ack?: Signed
  retirement?: Signed
  /** Encrypted recovery export only; no plaintext root enters net.db. */
  recovery?: string
}
export interface AuthorityTransferState {
  phase: TransferJournal['phase']
  offer: Signed
  successor: Signed
  ack?: Signed
  retirement?: Signed
}
interface IdentityState {
  v: 1
  self?: { user: UserId; node: NodeId }
  writer: WriterState
  transfer?: TransferJournal
  users: Record<string, UserState>
}
/** What one user's accepted rosters delegate, read from one shared snapshot; see historyIndex. */
interface HistoryIndex {
  /** Every delegation of every roster in the user's history, by subject, in history order. */
  subjects: Map<string, { row: Delegation; index: number }[]>
  /** Bot subjects any roster in the user's history names. */
  bots: Set<string>
}
/** The newest delegation per subject of one roster, by key epoch and then issue time; see newest. */
interface NewestRows {
  any: Map<string, Delegation>
  node: Map<string, NodeDelegation>
}
export interface NetIdentityServiceOptions {
  database: DatabaseSync
  keys: KeyStore
  clock: Clock
  /** Configured after node enrollment; constructor never guesses IDs from keys/paths. */
  self?: { user: UserId; node: NodeId }
  coordinator?: IdentityTransactionCoordinator
}

const empty = (): IdentityState => ({ v: 1, writer: 'follower', users: {} })
const payloadEqual = (a: Signed, b: Signed): boolean => a.payload === b.payload
const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('base64url')
const signedHash = (document: Signed): string => digest(canonicalJson(document))
const position = (a: Roster, b: Roster): number =>
  a.recoveryEpoch - b.recoveryEpoch || a.version - b.version
/**
 * Identity checkpoints written through each connection. SQLite's `data_version` reports commits made by other
 * connections only, so writes through the same connection (another service on a shared profile database) are
 * counted here. Only this service writes `net_identity_state` on a live profile database.
 */
const identityWrites = new WeakMap<DatabaseSync, number>()

/** Durable, profile-scoped identity state using the shared profile net.db connection. */
export class NetIdentityService implements IdentityService {
  private readonly database: DatabaseSync
  private readonly keys: KeyStore
  private readonly clock: Clock
  private readonly coordinator?: IdentityTransactionCoordinator
  private readonly listeners = new Set<(user: UserId) => void>()
  /** Exact roster inputs whose delegation checks passed, with the checked roster; see rosterView. */
  private readonly checkedRosters = new BoundedResults<Roster>(64, 2 * 1024 * 1024)
  /** Checked rosters of the frozen documents in shared snapshots; see rosterView. */
  private readonly viewed = new WeakMap<Signed, { root: string; roster: Roster }>()
  /** Verified delegations of checked rosters; see delegations. */
  private readonly rosterRows = new WeakMap<Roster, readonly Delegation[]>()
  private readonly newestRows = new WeakMap<Roster, NewestRows>()
  private readonly keyEncodings = new WeakMap<Delegation, string>()
  /** Per shared snapshot, each user's history index; a new snapshot starts empty. */
  private readonly historyIndexes = new WeakMap<IdentityState, Map<string, HistoryIndex>>()
  /**
   * Last parsed state, deeply frozen and shared by every read, with the exact stored text it came from and what
   * proves that text is still stored; see load. `revision` changes only when the stored text does.
   */
  private loaded?: {
    raw: string
    state: IdentityState
    revision: number
    writes: number
    /** `PRAGMA data_version` when read outside a transaction; unset when that read cannot be trusted later. */
    version?: number
  }
  private revisions = 0
  private statements?: { state: StatementSync; version: StatementSync }

  constructor(options: NetIdentityServiceOptions) {
    this.database = options.database
    this.keys = options.keys
    this.clock = options.clock
    this.coordinator = options.coordinator
    this.database.exec(
      'CREATE TABLE IF NOT EXISTS net_identity_state (singleton INTEGER PRIMARY KEY CHECK(singleton=1), value TEXT NOT NULL)'
    )
    this.transaction((state) => {
      if (options.self) {
        this.ids(options.self)
        if (
          state.self &&
          (state.self.user !== options.self.user || state.self.node !== options.self.node)
        )
          throw new NetError('conflict', 'Profile already has a different local identity.')
        state.self = options.self
      }
    })
    if (this.load().transfer?.phase === 'finalized' && this.keys.state() === 'unlocked')
      this.deleteRetiredRoot()
  }

  /**
   * Explicit initialization seam; KeyStore initialization can safely precede its first roster. A
   * `passphrase` protects newly created keys instead of the OS vault.
   */
  async bootstrapAuthority(name: string, passphrase?: string): Promise<Signed> {
    if (this.load().self) throw new NetError('conflict', 'Local identity already exists.')
    if (this.keys.state() === 'missing') await this.keys.initialize({ asAuthority: true, passphrase })
    const root = this.keys.rootKey()
    if (!root) throw new NetError('forbidden', 'Initialization requires an authority root key.')
    const self = { user: newId('user'), node: newId('node') }
    const now = this.clock.now()
    const node = this.nodeDelegation(
      { node: self.node, keys: this.keys.nodeKeys(), name, caps: [...COMPUTER_NODE_CAPABILITIES] },
      self.user,
      1,
      now
    )
    const roster: Roster = {
      v: 1,
      owner: self.user,
      rootKey: root,
      recoveryEpoch: 0,
      lineage: randomBytes(16).toString('base64url'),
      version: 1,
      authorityNode: self.node,
      nodes: [node],
      bots: [],
      revoked: [],
      issuedAt: now
    }
    const signed = signedDocument(roster, (bytes) => this.keys.signAsRoot(bytes))
    this.representableRoster(roster, signed)
    this.transaction((state) => {
      if (state.self) throw new NetError('conflict')
      state.self = self
      state.writer = 'authority'
      state.users[self.user] = {
        root,
        current: signed,
        history: [signed],
        conflicts: [],
        state: 'ok',
        revocations: {}
      }
    })
    this.changed(self.user)
    return signed
  }

  self(): { user: UserId; node: NodeId; isAuthority: boolean } | undefined {
    const state = this.load(),
      self = state.self
    if (!self) return undefined
    const user = state.users[self.user]
    const current = user?.current ? this.rosterView(user.current, user.root) : undefined
    return {
      ...self,
      isAuthority:
        state.writer === 'authority' &&
        user?.state === 'ok' &&
        current?.authorityNode === self.node &&
        this.keys.state() === 'unlocked' &&
        this.keys.rootKey() === user.root &&
        this.localNodeMatches(current, self.node)
    }
  }
  /**
   * This computer was removed from its user's devices: the roster it holds revokes it through its
   * newest key epoch, so it can never reconnect with these keys. A delegation that only lapsed is
   * not a removal, and the authority (which cannot be revoked) is never removed.
   */
  selfRemoved(): boolean {
    const state = this.load(),
      self = state.self
    if (!self || state.writer === 'authority') return false
    const user = state.users[self.user]
    if (!user?.current || user.state !== 'ok') return false
    let roster: Roster
    try {
      roster = this.rosterView(user.current, user.root)
    } catch (cause) {
      if (cause instanceof NetError) return false
      throw cause
    }
    if (roster.authorityNode === self.node) return false
    const through = roster.revoked.find((row) => row.subject === self.node)?.throughKeyEpoch
    if (through === undefined) return false
    // Revoking prunes the delegation; one that is still listed counts only from a newer key epoch.
    return !this.delegations(roster).some(
      (row) => row.kind === 'node' && row.subject === self.node && row.keyEpoch > through
    )
  }
  /**
   * Whether this computer may leave its devices for a new identity, and why. `removed`: see
   * `selfRemoved`. `alone`: no other device holds an unexpired pass in the list this computer
   * holds. `lapsed`: its own pass lapsed longer ago than the keeper can renew. Otherwise `live`
   * names the devices that still rely on this list, and whether this computer keeps it.
   */
  startOver():
    | { allowed: 'removed' | 'alone' | 'lapsed'; keeper: boolean }
    | { allowed?: undefined; keeper: boolean; live: string[] }
    | undefined {
    const state = this.load(),
      self = state.self
    if (!self) return undefined
    const keeper = state.writer === 'authority'
    if (this.selfRemoved()) return { allowed: 'removed', keeper }
    const user = state.users[self.user]
    if (!user?.current) return { allowed: 'alone', keeper }
    const now = this.clock.now(),
      latest = new Map<NodeId, NodeDelegation>()
    for (const row of this.delegations(this.rosterView(user.current, user.root)))
      if (row.kind === 'node') {
        const held = latest.get(row.subject)
        if (!held || row.keyEpoch > held.keyEpoch || (row.keyEpoch === held.keyEpoch && row.issuedAt > held.issuedAt))
          latest.set(row.subject, row)
      }
    const own = latest.get(self.node)
    if (!keeper && (!own || now - own.expiresAt >= RENEW_LAPSED_MAX_MS)) return { allowed: 'lapsed', keeper }
    const live = [...latest.values()]
      .filter((row) => row.subject !== self.node && now < row.expiresAt)
      .map((row) => row.name)
    return live.length ? { keeper, live } : { allowed: 'alone', keeper }
  }
  /** Whether this computer's own list holds any bots. */
  listsBots(): boolean {
    const state = this.load(),
      user = state.self ? state.users[state.self.user] : undefined
    if (!user?.current) return false
    return this.rosterView(user.current, user.root).bots.length > 0
  }
  rosterState(user: UserId): RosterState {
    return this.load().users[user]?.state ?? 'ok'
  }
  roster(user?: UserId): Signed | undefined {
    const state = this.load()
    const id = user ?? state.self?.user
    return id ? structuredClone(state.users[id]?.current) : undefined
  }
  pinnedRootKey(user: UserId): string | undefined {
    return this.load().users[user]?.root
  }
  pinUser(user: UserId, rootKey: string): void {
    this.pinUsers([{ user, rootKey }])
  }
  /** One bounded checkpoint when a validated meta snapshot publishes its roots. */
  pinUsers(entries: readonly { user: UserId; rootKey: string }[]): void {
    if (entries.length > 256)
      throw new NetError('too_large', 'Snapshot activation exceeds the local root batch limit.')
    const roots = new Map<UserId, string>()
    for (const { user, rootKey } of entries) {
      if (!isId('user', user)) throw new NetError('bad_request')
      decodeBase64(rootKey, 32)
      if (roots.has(user) && roots.get(user) !== rootKey)
        throw new NetError('conflict', 'A user has conflicting roots in one batch.')
      roots.set(user, rootKey)
    }
    this.transaction((state) => {
      for (const [user, root] of roots) {
        if (state.users[user] && state.users[user].root !== root)
          throw new NetError('conflict', 'Pinned user root cannot be replaced.')
      }
      for (const [user, root] of roots) {
        if (!state.users[user])
          state.users[user] = { root, history: [], conflicts: [], state: 'ok', revocations: {} }
      }
    })
  }

  acceptRoster(signed: Signed, pinnedRootKey: string): { changed: boolean; state: RosterState } {
    const incoming = this.rosterView(signed, pinnedRootKey)
    // Every hello and roster update offers a roster, nearly always one already held: answer those without a write.
    const settled = this.settledRoster(this.load(), incoming, signed, pinnedRootKey)
    if (settled) return settled
    let changed = false,
      resulting: RosterState = 'ok'
    this.transaction((state) => {
      const user = state.users[incoming.owner]
      if (!user || user.root !== pinnedRootKey)
        throw new NetError('not_enrolled', 'Pin the user root before adopting a roster.')
      const documents = [...user.history, ...user.conflicts].map((entry) => ({
        signed: entry,
        roster: this.rosterView(entry, user.root)
      }))
      const held = user.current ? this.rosterView(user.current, user.root) : undefined
      const equivocation = documents.some(
        ({ signed: prior, roster }) =>
          roster.recoveryEpoch === incoming.recoveryEpoch &&
          (roster.lineage !== incoming.lineage ||
            (roster.version === incoming.version && !payloadEqual(prior, signed)))
      )
      if (equivocation) {
        if (!user.conflicts.some((entry) => payloadEqual(entry, signed)))
          user.conflicts.push(signed)
        if (held && incoming.recoveryEpoch < held.recoveryEpoch) {
          resulting = user.state
          return
        }
        changed = user.state !== 'conflict'
        user.state = 'conflict'
        resulting = 'conflict'
        return
      }
      if (user.state === 'conflict') {
        const highest = Math.max(
          ...documents.map((entry) => entry.roster.recoveryEpoch),
          held?.recoveryEpoch ?? 0
        )
        if (incoming.recoveryEpoch <= highest) {
          resulting = 'conflict'
          return
        }
      }
      if (held && position(incoming, held) <= 0) {
        this.keyContinuity(user, incoming, false)
        if (!user.history.some((entry) => payloadEqual(entry, signed))) user.history.push(signed)
        resulting = user.state
        return
      }
      for (const [subject, prior] of Object.entries(user.revocations)) {
        const next = incoming.revoked.find((row) => row.subject === subject)
        if (
          !next ||
          next.throughKeyEpoch < prior.throughKeyEpoch ||
          next.revokedAt > prior.revokedAt
        )
          throw new NetError('bad_delegation', 'Roster drops prior revocation evidence.')
      }
      this.keyContinuity(user, incoming)
      if (state.self?.user === incoming.owner) {
        const local = this.delegations(incoming)
          .filter(
            (entry): entry is NodeDelegation =>
              entry.kind === 'node' && entry.subject === state.self!.node
          )
          .sort((a, b) => b.keyEpoch - a.keyEpoch || b.issuedAt - a.issuedAt)[0]
        if (
          local &&
          this.keys.state() === 'unlocked' &&
          Buffer.from(canonicalJson(local.keys)).toString() !==
            Buffer.from(canonicalJson(this.keys.nodeKeys())).toString()
        )
          throw new NetError(
            'bad_delegation',
            'Local node delegation does not bind this key store.'
          )
      }
      user.current = signed
      user.state = 'ok'
      if (!user.history.some((entry) => payloadEqual(entry, signed))) user.history.push(signed)
      for (const revocation of incoming.revoked) {
        const prior = user.revocations[revocation.subject]
        user.revocations[revocation.subject] = {
          throughKeyEpoch: Math.max(prior?.throughKeyEpoch ?? 0, revocation.throughKeyEpoch),
          revokedAt: Math.min(prior?.revokedAt ?? Infinity, revocation.revokedAt)
        }
      }
      if (
        state.self?.user === incoming.owner &&
        incoming.authorityNode !== state.self.node &&
        state.writer === 'authority'
      )
        state.writer = 'retired'
      changed = true
    })
    if (changed) this.changed(incoming.owner)
    return { changed, state: resulting }
  }

  /**
   * `acceptRoster`'s answer when it would leave the stored state exactly as it is, read from the shared snapshot
   * by the same rules in the same order; undefined when it would change anything or refuse, so the full path runs.
   * Throws what the full path would throw for a roster that breaks key continuity.
   */
  private settledRoster(
    state: IdentityState,
    incoming: Roster,
    signed: Signed,
    root: string
  ): { changed: false; state: RosterState } | undefined {
    const user = state.users[incoming.owner]
    if (!user || user.root !== root) return undefined
    const held = user.current ? this.rosterView(user.current, user.root) : undefined
    const equivocation = [...user.history, ...user.conflicts].some((prior) => {
      const roster = this.rosterView(prior, user.root)
      return (
        roster.recoveryEpoch === incoming.recoveryEpoch &&
        (roster.lineage !== incoming.lineage ||
          (roster.version === incoming.version && !payloadEqual(prior, signed)))
      )
    })
    if (equivocation) {
      if (!user.conflicts.some((entry) => payloadEqual(entry, signed))) return undefined
      if (held && incoming.recoveryEpoch < held.recoveryEpoch)
        return { changed: false, state: user.state }
      return user.state === 'conflict' ? { changed: false, state: 'conflict' } : undefined
    }
    if (user.state === 'conflict') {
      const highest = Math.max(
        ...[...user.history, ...user.conflicts].map(
          (entry) => this.rosterView(entry, user.root).recoveryEpoch
        ),
        held?.recoveryEpoch ?? 0
      )
      if (incoming.recoveryEpoch <= highest) return { changed: false, state: 'conflict' }
    }
    if (held && position(incoming, held) <= 0) {
      if (!user.history.some((entry) => payloadEqual(entry, signed))) return undefined
      this.keyContinuity(user, incoming, false)
      return { changed: false, state: user.state }
    }
    return undefined
  }
  verifyAuthor(
    author: EnvelopeAuthor,
    bytes: Uint8Array,
    signature: Uint8Array,
    at: number,
    purpose: 'newWork' | 'history'
  ): VerifiedAuthor {
    if (purpose !== 'newWork' && purpose !== 'history') throw new NetError('bad_request')
    if (
      !Number.isSafeInteger(at) ||
      at < 0 ||
      !Number.isSafeInteger(author.keyEpoch) ||
      author.keyEpoch < 1 ||
      !isId('node', author.node) ||
      !!author.user === !!author.bot
    )
      throw new NetError('bad_delegation')
    const state = this.load()
    const botOwners = author.bot
      ? Object.entries(state.users)
          .filter(([id, user]) => this.historyIndex(state, id, user).bots.has(author.bot!))
          .map(([id]) => id as UserId)
      : []
    if (botOwners.length > 1)
      throw new NetError('conflict', 'Bot identifier has conflicting pinned owners.')
    const userId = author.user ?? botOwners[0]
    if (!userId) throw new NetError('bad_delegation', 'No pinned author identity.')
    const user = state.users[userId]
    if (!user?.current) throw new NetError('bad_delegation')
    if (purpose === 'newWork' && user.state === 'conflict') throw new NetError('roster_conflict')
    const current = this.rosterView(user.current, user.root)
    const subject = author.bot ?? author.node
    // The newest-issued history delegation of this key epoch whose window holds `at`; the first one on a tie.
    let delegated: Delegation | undefined
    for (const { row } of this.historyIndex(state, userId, user).subjects.get(subject) ?? [])
      if (
        row.keyEpoch === author.keyEpoch &&
        row.issuedAt <= at &&
        at < row.expiresAt &&
        (!delegated || row.issuedAt > delegated.issuedAt)
      )
        delegated = row
    if (
      !delegated ||
      delegated.owner !== userId ||
      (delegated.kind === 'bot' && delegated.hostNode !== author.node)
    )
      throw new NetError('bad_delegation')
    if (delegated.kind === 'node' && delegated.subject !== author.node)
      throw new NetError('bad_delegation')
    const latest = this.newest(current).any.get(subject)
    const latestEpoch = latest?.keyEpoch ?? 0,
      now = this.clock.now()
    const live =
      latest &&
      latest.keyEpoch === author.keyEpoch &&
      latest.issuedAt <= now &&
      now < latest.expiresAt &&
      (latest.kind === 'node' || latest.hostNode === author.node)
        ? latest
        : undefined
    const revoked = (user.revocations[subject]?.throughKeyEpoch ?? 0) >= author.keyEpoch
    const verifyOnly = author.keyEpoch !== latestEpoch || !live || revoked
    if (purpose === 'newWork') {
      if (delegated.kind === 'bot') {
        const placement = this.newest(current).node.get(author.node)
        const nodeEpoch = placement?.keyEpoch ?? 0
        if ((user.revocations[author.node]?.throughKeyEpoch ?? 0) >= nodeEpoch)
          throw new NetError('revoked', 'Bot placement node is revoked.')
        if (!placement || placement.issuedAt > now || now >= placement.expiresAt)
          throw new NetError('bad_delegation', 'Bot placement node has no current delegation.')
      }
      if (revoked) throw new NetError('revoked')
      if (verifyOnly)
        throw new NetError('bad_delegation', 'Old, expired or displaced author is verify-only.')
    }
    verifyBytesOnce(bytes, signature, delegated.keys.sign)
    const authorized = purpose === 'newWork' ? live! : delegated
    return authorized.kind === 'node'
      ? {
          kind: 'node',
          user: userId,
          node: author.node,
          delegation: structuredClone(authorized),
          verifyOnly,
          revoked
        }
      : {
          kind: 'bot',
          user: userId,
          node: author.node,
          bot: authorized.subject,
          delegation: structuredClone(authorized),
          verifyOnly,
          revoked
        }
  }
  historicalRosterFor(author: EnvelopeAuthor, at: number): Signed | undefined {
    if (
      !Number.isSafeInteger(at) ||
      at < 0 ||
      !Number.isSafeInteger(author.keyEpoch) ||
      author.keyEpoch < 1 ||
      !isId('node', author.node) ||
      !!author.user === !!author.bot
    )
      throw new NetError('bad_request')
    const state = this.load(),
      subject = author.bot ?? author.node
    const owners = author.user ? [author.user] : (Object.keys(state.users) as UserId[])
    let found: Signed | undefined, foundOwner: UserId | undefined
    for (const owner of owners) {
      const user = state.users[owner]
      if (!user) continue
      // Rows are in history order, so the first match names the earliest roster that delegated the author.
      const match = this.historyIndex(state, owner, user)
        .subjects.get(subject)
        ?.find(
          ({ row }) =>
            row.owner === owner &&
            row.keyEpoch === author.keyEpoch &&
            row.issuedAt <= at &&
            at < row.expiresAt &&
            (author.bot ? row.kind === 'bot' && row.hostNode === author.node : row.kind === 'node')
        )
      if (!match) continue
      if (foundOwner && foundOwner !== owner)
        throw new NetError('conflict', 'Historical bot evidence has conflicting pinned owners.')
      foundOwner = owner
      found ??= user.history[match.index]
    }
    return found ? structuredClone(found) : undefined
  }
  historicalNodeEpoch(user: UserId, node: NodeId, at: number): number | undefined {
    if (!Number.isSafeInteger(at) || at < 0 || !isId('node', node))
      throw new NetError('bad_request')
    const state = this.load(),
      entry = state.users[user]
    if (!entry) return undefined
    let epoch: number | undefined
    for (const { row } of this.historyIndex(state, user, entry).subjects.get(node) ?? [])
      if (
        row.kind === 'node' &&
        row.owner === user &&
        row.issuedAt <= at &&
        at < row.expiresAt &&
        row.keyEpoch > (epoch ?? 0)
      )
        epoch = row.keyEpoch
    return epoch
  }

  verifySigned<T>(signed: Signed, publicKey: string): T {
    return verifyDocument<T>(signed, publicKey)
  }
  signAsNode<T>(document: T): Signed {
    return signedDocument(document, (bytes) => this.keys.signAsNode(bytes))
  }

  issueNodeDelegation(input: {
    node: NodeId
    keys: NodePublicKeys
    name: string
    caps: NodeCapability[]
  }): Signed {
    let result!: Signed
    this.authorityUpdate((roster, self) => {
      if (!isId('node', input.node)) throw new NetError('bad_request')
      const epoch = this.nextEpoch(roster, input.node)
      result = this.nodeDelegation(input, self.user, epoch, this.clock.now())
      roster.nodes.push(result)
    })
    return result
  }
  issueBotDelegation(input: { bot: BotId; key: string; name: string; hostNode: NodeId }): Signed {
    let result!: Signed
    this.authorityUpdate((roster, self) => {
      if (!isId('bot', input.bot) || !isId('node', input.hostNode))
        throw new NetError('bad_request')
      decodeBase64(input.key, 32)
      const node = this.delegations(roster)
        .filter(
          (entry): entry is NodeDelegation =>
            entry.kind === 'node' && entry.subject === input.hostNode
        )
        .sort((a, b) => b.keyEpoch - a.keyEpoch || b.issuedAt - a.issuedAt)[0]
      if (
        !node ||
        node.expiresAt <= this.clock.now() ||
        (roster.revoked.find((row) => row.subject === node.subject)?.throughKeyEpoch ?? 0) >=
          node.keyEpoch
      )
        throw new NetError('bad_delegation', 'Bot placement node is not currently authorized.')
      const existing = this.delegations(roster)
        .filter(
          (entry): entry is BotDelegation => entry.kind === 'bot' && entry.subject === input.bot
        )
        .sort((a, b) => b.keyEpoch - a.keyEpoch)[0]
      if (existing && existing.hostNode !== input.hostNode && existing.expiresAt > this.clock.now())
        throw new NetError(
          'forbidden',
          'Active bot movement requires acknowledged stop and ledger handoff in P2/P6.'
        )
      const now = this.clock.now()
      const delegation: BotDelegation = {
        v: 1,
        kind: 'bot',
        subject: input.bot,
        keys: { sign: input.key },
        owner: self.user,
        name: input.name,
        hostNode: input.hostNode,
        keyEpoch: this.nextEpoch(roster, input.bot),
        issuedAt: now,
        expiresAt: now + NODE_DELEGATION_TTL_MS
      }
      this.validDelegation(delegation)
      result = signedDocument(delegation, (bytes) => this.keys.signAsRoot(bytes))
      roster.bots.push(result)
    })
    return result
  }
  /** Enrollment cannot rebind an already published node identifier, including removed historical nodes. */
  isKnownNode(node: NodeId): boolean {
    if (!isId('node', node)) throw new NetError('bad_request')
    const state = this.load(),
      user = state.self && state.users[state.self.user]
    return (
      !!user &&
      [...user.history, ...user.conflicts].some((signed) =>
        this.delegations(this.rosterView(signed, user.root)).some(
          (row) => row.kind === 'node' && row.subject === node
        )
      )
    )
  }
  renameNode(node: NodeId, name: string): Signed {
    return this.authorityUpdate((roster) => {
      const entries = this.delegations(roster)
        .filter((row): row is NodeDelegation => row.kind === 'node' && row.subject === node)
        .sort((a, b) => b.keyEpoch - a.keyEpoch || b.issuedAt - a.issuedAt)
      const held = entries[0]
      // Revocation prunes the delegation, so a revoked node has no row left to rename.
      if (!held)
        throw new NetError(
          roster.revoked.some((row) => row.subject === node) ? 'revoked' : 'bad_request'
        )
      if (
        (roster.revoked.find((row) => row.subject === node)?.throughKeyEpoch ?? 0) >= held.keyEpoch
      )
        throw new NetError('revoked')
      // A label update does not resurrect an expired lease or change its authorization lifetime.
      const renamed = { ...held, name }
      this.validDelegation(renamed)
      roster.nodes = roster.nodes.filter((signed) => {
        const row = verifyDocument<NodeDelegation>(signed, roster.rootKey, 'nodeDelegation')
        return row.subject !== node || row.keyEpoch !== held.keyEpoch
      })
      roster.nodes.push(signedDocument(renamed, (bytes) => this.keys.signAsRoot(bytes)))
    })
  }
  /**
   * Re-signs a node's current delegation with another capability set: same key epoch, same lease,
   * so nothing about the device's keys or expiry changes. The new `issuedAt` is the previous row's
   * plus one, never `now`: an authority whose clock runs ahead would otherwise date the row in
   * the future, and every peer would refuse the device until its own clock caught up.
   */
  setNodeCaps(node: NodeId, caps: readonly NodeCapability[]): Signed {
    if (!isId('node', node)) throw new NetError('bad_request')
    if (
      !Array.isArray(caps) ||
      !caps.length ||
      new Set(caps).size !== caps.length ||
      caps.some((cap) => !NODE_CAPABILITIES.includes(cap))
    )
      throw new NetError('bad_request', 'Invalid node capabilities.')
    // The same order every time, so equal sets sign equal documents.
    const next = NODE_CAPABILITIES.filter((cap) => caps.includes(cap))
    const self = this.self(),
      current = this.roster()
    if (self?.isAuthority && current) {
      const held = this.latestNode(
        this.rosterView(current, this.pinnedRootKey(self.user)!),
        node
      )
      // A repeated request leaves the roster, and with it every peer's copy, as it is.
      if (held && held.caps.length === next.length && held.caps.every((cap) => next.includes(cap)))
        return current
    }
    return this.authorityUpdate((roster) => {
      const held = this.latestNode(roster, node)
      // Revocation prunes the delegation, so a revoked node has no row left to change.
      if (!held)
        throw new NetError(
          roster.revoked.some((row) => row.subject === node) ? 'revoked' : 'bad_request'
        )
      if (
        (roster.revoked.find((row) => row.subject === node)?.throughKeyEpoch ?? 0) >= held.keyEpoch
      )
        throw new NetError('revoked')
      const changed: NodeDelegation = { ...held, caps: next, issuedAt: held.issuedAt + 1 }
      this.validDelegation(changed)
      roster.nodes = roster.nodes.filter((signed) => {
        const row = verifyDocument<NodeDelegation>(signed, roster.rootKey, 'nodeDelegation')
        return row.subject !== node || row.keyEpoch !== held.keyEpoch
      })
      roster.nodes.push(signedDocument(changed, (bytes) => this.keys.signAsRoot(bytes)))
    })
  }
  /**
   * The authority is a computer, so its own delegation holds `settings`. An authority created
   * before that grant existed adds it here, once, so the main computer of a current user is not
   * refused by their other computers. Returns the new roster, or nothing when no change was due.
   */
  grantAuthoritySettings(): Signed | undefined {
    const self = this.self(),
      current = this.roster()
    if (!self?.isAuthority || !current) return undefined
    const held = this.latestNode(
      this.rosterView(current, this.pinnedRootKey(self.user)!),
      self.node
    )
    if (!held || held.caps.includes('settings') || held.expiresAt <= this.clock.now())
      return undefined
    return this.setNodeCaps(self.node, [...held.caps, 'settings'])
  }
  private latestNode(roster: Roster, node: NodeId): NodeDelegation | undefined {
    return this.newest(roster).node.get(node)
  }
  /**
   * The newest delegation per subject: highest key epoch, then latest issue; the first listed on a full tie.
   * Kept with a checked (frozen) roster.
   */
  private newest(roster: Roster): NewestRows {
    const kept = this.newestRows.get(roster)
    if (kept) return kept
    const rows: NewestRows = { any: new Map(), node: new Map() }
    const newer = (row: Delegation, held: Delegation | undefined): boolean =>
      !held ||
      row.keyEpoch > held.keyEpoch ||
      (row.keyEpoch === held.keyEpoch && row.issuedAt > held.issuedAt)
    for (const row of this.delegations(roster)) {
      if (newer(row, rows.any.get(row.subject))) rows.any.set(row.subject, row)
      if (row.kind === 'node' && newer(row, rows.node.get(row.subject))) rows.node.set(row.subject, row)
    }
    if (Object.isFrozen(roster)) this.newestRows.set(roster, rows)
    return rows
  }
  /**
   * Every delegation in one user's history, by subject, built once per shared snapshot: a record check looks up
   * its author instead of re-reading every roster the user ever had.
   */
  private historyIndex(state: IdentityState, id: string, user: UserState): HistoryIndex {
    const frozen = Object.isFrozen(state)
    let users = frozen ? this.historyIndexes.get(state) : undefined
    const kept = users?.get(id)
    if (kept) return kept
    const built: HistoryIndex = { subjects: new Map(), bots: new Set() }
    user.history.forEach((signed, index) => {
      for (const row of this.delegations(this.rosterView(signed, user.root))) {
        const rows = built.subjects.get(row.subject)
        if (rows) rows.push({ row, index })
        else built.subjects.set(row.subject, [{ row, index }])
        if (row.kind === 'bot') built.bots.add(row.subject)
      }
    })
    if (frozen) {
      if (!users) this.historyIndexes.set(state, (users = new Map()))
      users.set(id, built)
    }
    return built
  }
  revoke(subject: NodeId | BotId): Signed {
    // Revocation prunes the delegation; revoking again (another admin device, a retried
    // request) leaves the roster as it is.
    const self = this.self(),
      current = this.roster()
    if (self?.isAuthority && current) {
      const held = this.rosterView(current, this.pinnedRootKey(self.user)!)
      if (
        !this.delegations(held).some((entry) => entry.subject === subject) &&
        held.revoked.some((row) => row.subject === subject)
      )
        return current
    }
    return this.authorityUpdate((roster) => {
      const rows = this.delegations(roster).filter((entry) => entry.subject === subject)
      if (!rows.length) throw new NetError('bad_request', 'Unknown delegation subject.')
      if (subject === roster.authorityNode)
        throw new NetError('forbidden', 'Transfer or recover authority before revoking it.')
      const epoch = Math.max(...rows.map((entry) => entry.keyEpoch)),
        old = roster.revoked.find((row) => row.subject === subject)
      if (old) old.throughKeyEpoch = Math.max(old.throughKeyEpoch, epoch)
      else roster.revoked.push({ subject, throughKeyEpoch: epoch, revokedAt: this.clock.now() })
    })
  }
  /**
   * Whether this profile keeps its own network: it holds the root and node keys of its current roster, however
   * long its own delegation has lapsed. A profile that joined another computer's network does not.
   */
  /**
   * Whether this profile joined another computer's network (it holds a place in a list another computer keeps).
   * Read without the keys, so a locked keyring does not hide it.
   */
  joinedAnother(): boolean {
    const state = this.load()
    return !!state.self && state.writer === 'follower'
  }
  isKeeper(): boolean {
    const self = this.load().self
    return !!self && this.authorityKeysHeld(self, 'any')
  }
  /**
   * Re-issues this profile's own delegation when it is due within `dueWithinMs`, however long it has lapsed: the
   * profile is its own authority, so no other device has to vouch for it. Used by the engine service, which
   * signs host records with this delegation while v1 networking (and its renewal) is off. Refused on a profile
   * that is not its network's keeper. Answers the window of the own delegation in force afterwards.
   *
   * A delegation that starts more than `skewMs` from now (the clock went back after a renewal) is re-issued from
   * now too, so the profile is never left with one that has not started.
   */
  renewSelf(dueWithinMs: number, skewMs = 0): { renewed?: Signed; issuedAt: number; expiresAt: number } {
    const now = this.clock.now()
    if (!Number.isSafeInteger(now) || now < 0)
      throw new NetError('bad_request', 'Renewal must use the authority clock.')
    const current = this.roster()
    if (!current) throw new NetError('not_enrolled')
    const self = this.load().self
    if (!self || !this.authorityKeysHeld(self, 'any')) throw new NetError('forbidden')
    const roster = this.rosterView(current, this.pinnedRootKey(self.user)!)
    const own = this.delegations(roster)
      .filter((row): row is NodeDelegation => row.kind === 'node' && row.subject === self.node)
      .sort((a, b) => b.keyEpoch - a.keyEpoch || b.issuedAt - a.issuedAt)[0]
    if (!own) throw new NetError('bad_delegation')
    if (own.expiresAt - now > dueWithinMs && own.issuedAt <= now + skewMs)
      return { issuedAt: own.issuedAt, expiresAt: own.expiresAt }
    const renewed = this.authorityUpdate((next) => {
      next.nodes = next.nodes.filter((row) => {
        const prior = verifyDocument<NodeDelegation>(row, next.rootKey, 'nodeDelegation')
        return prior.subject !== own.subject || prior.keyEpoch !== own.keyEpoch
      })
      next.nodes.push(
        signedDocument({ ...own, issuedAt: now, expiresAt: now + NODE_DELEGATION_TTL_MS }, (bytes) =>
          this.keys.signAsRoot(bytes)
        )
      )
    }, 'any')
    return { renewed, issuedAt: now, expiresAt: now + NODE_DELEGATION_TTL_MS }
  }
  renewExpiring(): Signed | undefined {
    const now = this.clock.now()
    if (!Number.isSafeInteger(now) || now < 0)
      throw new NetError('bad_request', 'Renewal must use the authority clock.')
    const current = this.roster()
    if (!current) throw new NetError('not_enrolled')
    const self = this.load().self
    // The authority's own delegation may have lapsed too (the computer was off for a week), so
    // this checks the authority's keys without requiring that delegation to be current.
    if (!self || !this.authorityKeysHeld(self)) throw new NetError('forbidden')
    const root = this.pinnedRootKey(self.user)!
    const roster = this.rosterView(current, root)
    const latest = new Map<string, Delegation>()
    for (const delegation of this.delegations(roster)) {
      const held = latest.get(delegation.subject)
      if (
        !held ||
        delegation.keyEpoch > held.keyEpoch ||
        (delegation.keyEpoch === held.keyEpoch && delegation.issuedAt > held.issuedAt)
      )
        latest.set(delegation.subject, delegation)
    }
    const due = [...latest.values()].filter(
      (entry) =>
        entry.expiresAt - now <= 86400000 &&
        // A delegation that lapsed while the authority was offline is renewed too, unless the
        // device has been gone so long that it should be added again.
        now - entry.expiresAt < RENEW_LAPSED_MAX_MS &&
        (roster.revoked.find((row) => row.subject === entry.subject)?.throughKeyEpoch ?? 0) <
          entry.keyEpoch
    )
    if (!due.length) return undefined
    return this.authorityUpdate((next) => {
      for (const entry of due) {
        const renewed = { ...entry, issuedAt: now, expiresAt: now + NODE_DELEGATION_TTL_MS }
        const signed = signedDocument(renewed, (bytes) => this.keys.signAsRoot(bytes))
        // Prior signed rosters remain in local history. The live roster carries one renewal per epoch.
        if (entry.kind === 'node') {
          next.nodes = next.nodes.filter((row) => {
            const prior = verifyDocument<NodeDelegation>(row, next.rootKey, 'nodeDelegation')
            return prior.subject !== entry.subject || prior.keyEpoch !== entry.keyEpoch
          })
          next.nodes.push(signed)
        } else {
          next.bots = next.bots.filter((row) => {
            const prior = verifyDocument<BotDelegation>(row, next.rootKey, 'botDelegation')
            return prior.subject !== entry.subject || prior.keyEpoch !== entry.keyEpoch
          })
          next.bots.push(signed)
        }
      }
    }, true)
  }

  /** Local operation journal. Actual protected delivery and passphrase exchange belong to P2. */
  authorityTransferState(): AuthorityTransferState | undefined {
    if (this.database.isTransaction)
      throw new NetError(
        'forbidden',
        'Transfer evidence is unavailable until the enclosing transaction commits.'
      )
    const transfer = this.load().transfer
    if (!transfer) return undefined
    const { phase, offer, successor, ack, retirement } = transfer
    return structuredClone({
      phase,
      offer,
      successor,
      ...(ack ? { ack } : {}),
      ...(retirement ? { retirement } : {})
    })
  }

  prepareTransfer(to: NodeId): Signed {
    let offer!: Signed
    this.transaction((state) => {
      const self = state.self,
        user = self && state.users[self.user]
      if (state.writer === 'transferring' && state.transfer) {
        const body = this.transferOffer(state.transfer.offer, state.transfer.source)
        this.transferCurrent(state, state.transfer, body)
        if (body.to !== to)
          throw new NetError('conflict', 'A different authority handoff is already prepared.')
        offer = state.transfer.offer
        return
      }
      if (
        !self ||
        !user?.current ||
        state.writer !== 'authority' ||
        user.state !== 'ok' ||
        this.keys.rootKey() !== user.root
      )
        throw new NetError('forbidden')
      const source = this.rosterCopy(user.current, user.root)
      if (!this.localNodeMatches(source, self.node))
        throw new NetError(
          'bad_delegation',
          'Local authority delegation does not bind this unlocked key store.'
        )
      if (source.authorityNode !== self.node || to === self.node) throw new NetError('bad_request')
      const now = this.clock.now(),
        sourceNode = this.liveNode(source, self.node),
        target = this.liveNode(source, to)
      const successor: Roster = {
        ...source,
        authorityNode: to,
        version: source.version + 1,
        issuedAt: now
      }
      if (!Number.isSafeInteger(successor.version)) throw new NetError('conflict')
      const signed = signedDocument(successor, (bytes) => this.keys.signAsRoot(bytes))
      this.rosterView(signed, user.root)
      this.representableRoster(successor, signed)
      const body: AuthorityTransferOffer = {
        v: 1,
        kind: 'authorityTransferOffer',
        transfer: randomBytes(32).toString('base64url'),
        user: self.user,
        from: self.node,
        to,
        sourceRosterHash: signedHash(user.current),
        successorHash: signedHash(signed),
        issuedAt: now,
        expiresAt: Math.min(now + 600000, sourceNode.expiresAt, target.expiresAt)
      }
      offer = this.signAsNode(body)
      state.transfer = { phase: 'prepared', source: user.current, successor: signed, offer }
      state.writer = 'transferring'
    })
    return offer
  }

  /** First export fixes its passphrase and ciphertext; retries return those exact persisted bytes. */
  async exportTransfer(passphrase: string): Promise<AuthorityTransferExport> {
    if (this.database.isTransaction)
      throw new NetError(
        'forbidden',
        'Transfer export requires an independent committed operation.'
      )
    const state = this.load(),
      transfer = state.transfer
    if (
      state.writer !== 'transferring' ||
      !transfer ||
      !['prepared', 'exported', 'acked'].includes(transfer.phase)
    )
      throw new NetError('forbidden')
    const body = this.transferOffer(transfer.offer, transfer.source)
    this.transferCurrent(state, transfer, body)
    if (transfer.recovery) {
      const recovery = decodeBase64(transfer.recovery)
      if (digest(recovery) !== body.blobHash)
        throw new NetError('storage_corrupt', 'Persisted root handoff hash mismatch.')
      return {
        offer: copyProtocolValue(transfer.offer),
        successor: copyProtocolValue(transfer.successor),
        recovery
      }
    }
    const recovery = await this.keys.exportRecovery(passphrase)
    let exported!: AuthorityTransferExport
    this.transaction((next) => {
      const held = next.transfer
      if (!held || signedHash(held.offer) !== signedHash(transfer.offer))
        throw new NetError('conflict', 'Transfer changed during root export.')
      this.transferCurrent(next, held, body)
      held.offer = this.signAsNode({ ...body, blobHash: digest(recovery) })
      held.phase = 'exported'
      held.recovery = Buffer.from(recovery).toString('base64url')
      exported = { offer: held.offer, successor: held.successor, recovery }
    })
    return exported
  }

  /** Importing root material alone never activates authority. Repeated import returns the same durable ack. */
  async importTransfer(exported: AuthorityTransferExport, passphrase: string): Promise<Signed> {
    if (this.database.isTransaction)
      throw new NetError(
        'forbidden',
        'Transfer import requires an independent committed operation.'
      )
    const state = this.load(),
      self = state.self
    if (!self) throw new NetError('not_enrolled')
    const user = state.users[self.user]
    if (
      !user?.current ||
      user.state !== 'ok' ||
      state.writer === 'authority' ||
      state.writer === 'transferring' ||
      state.writer === 'retired'
    )
      throw new NetError('forbidden')
    const source = state.transfer?.source ?? user.current
    const body = this.transferOffer(exported.offer, source)
    if (
      !body.blobHash ||
      digest(exported.recovery) !== body.blobHash ||
      body.user !== self.user ||
      body.to !== self.node
    )
      throw new NetError(
        'bad_delegation',
        'Root handoff is not bound to this recipient and exact encrypted blob.'
      )
    this.validateSuccessor(source, exported.successor, body, user.root)
    if (!this.localNodeMatches(this.rosterView(user.current, user.root), self.node))
      throw new NetError(
        'bad_delegation',
        'Transfer recipient delegation does not bind this key store.'
      )
    if (![body.sourceRosterHash, body.successorHash].includes(signedHash(user.current)))
      throw new NetError('conflict', 'Recipient roster advanced beyond this handoff.')
    if (state.transfer) {
      if (signedHash(state.transfer.offer) !== signedHash(exported.offer) || !state.transfer.ack)
        throw new NetError('conflict', 'Recipient has a different outstanding handoff.')
      return structuredClone(state.transfer.ack)
    }
    await this.keys.importRecovery(exported.recovery, passphrase)
    if (this.keys.rootKey() !== user.root) throw new NetError('bad_delegation')
    let ack!: Signed
    this.transaction((next) => {
      if (
        next.transfer ||
        next.writer !== 'follower' ||
        next.users[self.user]?.state !== 'ok' ||
        signedHash(next.users[self.user].current!) !== body.sourceRosterHash
      )
        throw new NetError('conflict', 'Recipient identity changed during root import.')
      this.transferOffer(exported.offer, user.current!)
      ack = this.signAsNode(this.proof('authorityTransferAck', body, exported.offer))
      next.transfer = {
        phase: 'received',
        source: copyProtocolValue(user.current!),
        successor: exported.successor,
        offer: exported.offer,
        ack
      }
    })
    return ack
  }

  transferAcknowledgment(): Signed {
    if (this.database.isTransaction)
      throw new NetError('forbidden', 'Acknowledgment is unavailable until import commits.')
    const transfer = this.load().transfer
    if (!transfer || !['received', 'activated'].includes(transfer.phase) || !transfer.ack)
      throw new NetError('forbidden')
    return structuredClone(transfer.ack)
  }

  acceptTransferAck(ack: Signed): void {
    this.transaction((state) => {
      const transfer = state.transfer
      if (
        state.writer !== 'transferring' ||
        !transfer ||
        !['exported', 'acked'].includes(transfer.phase)
      )
        throw new NetError('forbidden')
      const body = this.transferOffer(transfer.offer, transfer.source)
      this.transferCurrent(state, transfer, body)
      this.verifyTransferProof(
        ack,
        'authorityTransferAck',
        body,
        transfer.offer,
        transfer.source,
        body.to
      )
      if (transfer.ack && signedHash(transfer.ack) !== signedHash(ack))
        throw new NetError('conflict', 'Transfer acknowledgment differs from the persisted one.')
      transfer.ack = ack
      transfer.phase = 'acked'
    })
  }

  transferAuthority(to: NodeId): Signed {
    let successor!: Signed, owner!: UserId
    this.transaction((state) => {
      const transfer = state.transfer
      if (!transfer)
        throw new NetError(
          'forbidden',
          'Prepare/export handoff and receive the target acknowledgment first.'
        )
      const self = state.self,
        user = self && state.users[self.user]
      if (!self || !user) throw new NetError('not_enrolled')
      const source = this.rosterView(transfer.source, user.root)
      const body = verifyDocument<AuthorityTransferOffer>(
        transfer.offer,
        this.liveNode(source, source.authorityNode, false).keys.sign
      )
      if (body.to !== to) throw new NetError('forbidden')
      if (transfer.phase === 'finalized' && state.writer === 'retired') {
        successor = transfer.successor
        owner = body.user
        return
      }
      if (state.writer !== 'transferring' || transfer.phase !== 'acked' || !transfer.ack)
        throw new NetError('forbidden')
      const verified = this.transferOffer(transfer.offer, transfer.source)
      this.transferCurrent(state, transfer, verified)
      this.verifyTransferProof(
        transfer.ack,
        'authorityTransferAck',
        verified,
        transfer.offer,
        transfer.source,
        to
      )
      this.validateSuccessor(transfer.source, transfer.successor, verified, user.root)
      user.current = transfer.successor
      user.history.push(transfer.successor)
      state.writer = 'retired'
      transfer.phase = 'finalized'
      delete transfer.recovery
      transfer.retirement = this.signAsNode(
        this.proof('authorityTransferRetirement', verified, transfer.offer)
      )
      successor = transfer.successor
      owner = verified.user
    })
    this.changed(owner)
    // A coordinating outer transaction must commit retirement before deleting its root file.
    this.deleteRetiredRoot()
    return successor
  }

  transferRetirement(): Signed {
    if (this.database.isTransaction)
      throw new NetError(
        'forbidden',
        'Retirement proof is unavailable until the enclosing transaction commits.'
      )
    const transfer = this.load().transfer
    if (transfer?.phase !== 'finalized' || !transfer.retirement) throw new NetError('forbidden')
    return structuredClone(transfer.retirement)
  }

  /** Source retirement is a required second leg; an offered root-signed successor is insufficient. */
  activateTransfer(successor: Signed, retirement: Signed): void {
    let owner!: UserId
    this.transaction((state) => {
      const transfer = state.transfer,
        self = state.self
      if (
        !transfer ||
        !self ||
        !['received', 'activated'].includes(transfer.phase) ||
        !transfer.ack ||
        signedHash(successor) !== signedHash(transfer.successor)
      )
        throw new NetError('forbidden')
      const user = state.users[self.user]
      const source = this.rosterView(transfer.source, user.root)
      const body = verifyDocument<AuthorityTransferOffer>(
        transfer.offer,
        this.liveNode(source, source.authorityNode, false).keys.sign
      )
      // A delayed retirement can arrive after the offer expiry. Verify signature at the recorded retirement time.
      this.verifyTransferProof(
        retirement,
        'authorityTransferRetirement',
        body,
        transfer.offer,
        transfer.source,
        body.from,
        false
      )
      this.validateSuccessor(transfer.source, successor, body, user.root)
      if (
        user.state !== 'ok' ||
        !user.current ||
        ![body.sourceRosterHash, body.successorHash].includes(signedHash(user.current)) ||
        self.node !== body.to ||
        this.keys.rootKey() !== user.root
      )
        throw new NetError('conflict', 'A newer recovery/roster prevents activating this transfer.')
      if (!this.localNodeMatches(this.rosterView(successor, user.root), self.node))
        throw new NetError('bad_delegation')
      if (
        transfer.phase === 'activated' &&
        signedHash(transfer.retirement!) !== signedHash(retirement)
      )
        throw new NetError('conflict')
      user.current = successor
      if (!user.history.some((row) => payloadEqual(row, successor))) user.history.push(successor)
      state.writer = 'authority'
      transfer.phase = 'activated'
      transfer.retirement = retirement
      owner = self.user
    })
    this.changed(owner)
  }
  becomeAuthorityFromRecovery(): Signed {
    let result!: Signed, owner!: UserId
    this.transaction((state) => {
      const self = state.self
      if (!self) throw new NetError('not_enrolled')
      const user = state.users[self.user],
        root = this.keys.rootKey()
      if (!user?.current || !root || root !== user.root)
        throw new NetError('forbidden', 'Import this pinned identity recovery root first.')
      const known = [...user.history, ...user.conflicts].map((entry) =>
        this.rosterView(entry, user.root)
      )
      const current = this.rosterCopy(user.current, user.root)
      const recoveryEpoch = Math.max(...known.map((row) => row.recoveryEpoch)) + 1
      if (!Number.isSafeInteger(recoveryEpoch)) throw new NetError('conflict')
      const now = this.clock.now()
      const delegation = this.nodeDelegation(
        {
          node: self.node,
          keys: this.keys.nodeKeys(),
          name: 'Recovered authority',
          caps: [...COMPUTER_NODE_CAPABILITIES]
        },
        self.user,
        this.nextEpoch(current, self.node),
        now
      )
      const roster: Roster = {
        ...current,
        recoveryEpoch,
        lineage: randomBytes(16).toString('base64url'),
        version: 1,
        authorityNode: self.node,
        nodes: [...current.nodes, delegation],
        issuedAt: now
      }
      result = signedDocument(roster, (bytes) => this.keys.signAsRoot(bytes))
      this.rosterView(result, user.root)
      this.representableRoster(roster, result)
      user.current = result
      user.history.push(result)
      user.state = 'ok'
      state.writer = 'authority'
      delete state.transfer
      owner = self.user
    })
    this.changed(owner)
    return result
  }
  onRosterChanged(listener: (user: UserId) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * Whether this profile holds the authority's root and node keys for its current roster, even
   * when its own delegation has lapsed (or, with 'any', has not started). Only renewal uses this:
   * everything else needs a current one.
   */
  private authorityKeysHeld(
    self: { user: UserId; node: NodeId },
    lapsed: true | 'any' = true
  ): boolean {
    const state = this.load(),
      user = state.users[self.user]
    if (
      state.writer !== 'authority' ||
      user?.state !== 'ok' ||
      !user.current ||
      this.keys.state() !== 'unlocked' ||
      this.keys.rootKey() !== user.root
    )
      return false
    const roster = this.rosterView(user.current, user.root)
    return roster.authorityNode === self.node && this.localNodeMatches(roster, self.node, lapsed)
  }
  private localNodeMatches(
    roster: Roster,
    node: NodeId,
    allowLapsed: boolean | 'any' = false
  ): boolean {
    if (this.keys.state() !== 'unlocked') return false
    try {
      // Before every call and every batch of a live view, so the keys are compared as they are, not written out first.
      const listed = Object.entries(this.liveNode(roster, node, true, allowLapsed).keys)
      const held = this.keys.nodeKeys() as unknown as Record<string, unknown>
      return listed.length === Object.keys(held).length && listed.every(([name, key]) => held[name] === key)
    } catch (cause) {
      if (cause instanceof NetError) return false
      throw cause
    }
  }

  private liveNode(
    roster: Roster,
    node: NodeId,
    current = true,
    allowLapsed: boolean | 'any' = false
  ): NodeDelegation {
    if (!isId('node', node)) throw new NetError('bad_request')
    const rows = this.delegations(roster).filter(
      (row): row is NodeDelegation => row.kind === 'node' && row.subject === node
    )
    const epoch = Math.max(0, ...rows.map((row) => row.keyEpoch)),
      at = current ? this.clock.now() : roster.issuedAt
    const found = rows
      .filter(
        (row) =>
          row.keyEpoch === epoch &&
          // 'any' (the keeper renewing itself) also takes one that has not started: the clock went back.
          (row.issuedAt <= at || allowLapsed === 'any') &&
          (at < row.expiresAt ||
            allowLapsed === 'any' ||
            (allowLapsed && at - row.expiresAt < RENEW_LAPSED_MAX_MS))
      )
      .sort((a, b) => b.issuedAt - a.issuedAt)[0]
    if (
      !found ||
      (roster.revoked.find((row) => row.subject === node)?.throughKeyEpoch ?? 0) >= epoch
    )
      throw new NetError('bad_delegation', 'Transfer node is not currently delegated.')
    return found
  }
  private transferOffer(signed: Signed, source: Signed): AuthorityTransferOffer {
    const state = this.load(),
      self = state.self,
      user = self && state.users[self.user]
    if (!user) throw new NetError('not_enrolled')
    const roster = this.rosterView(source, user.root)
    const body = verifyDocument<AuthorityTransferOffer>(
      signed,
      this.liveNode(roster, roster.authorityNode).keys.sign
    )
    const required = [
      'v',
      'kind',
      'transfer',
      'user',
      'from',
      'to',
      'sourceRosterHash',
      'successorHash',
      'issuedAt',
      'expiresAt'
    ]
    if (
      !body ||
      Object.keys(body).some((key) => ![...required, 'blobHash'].includes(key)) ||
      required.some((key) => !Object.hasOwn(body, key)) ||
      body.v !== 1 ||
      body.kind !== 'authorityTransferOffer' ||
      body.user !== roster.owner ||
      body.from !== roster.authorityNode ||
      body.from === body.to ||
      body.sourceRosterHash !== signedHash(source) ||
      !Number.isSafeInteger(body.issuedAt) ||
      !Number.isSafeInteger(body.expiresAt) ||
      body.issuedAt < roster.issuedAt ||
      body.expiresAt <= body.issuedAt ||
      body.expiresAt - body.issuedAt > 600000 ||
      this.clock.now() < body.issuedAt ||
      this.clock.now() >= body.expiresAt
    )
      throw new NetError('bad_delegation', 'Invalid or expired transfer offer.')
    for (const value of [
      body.transfer,
      body.sourceRosterHash,
      body.successorHash,
      ...(body.blobHash ? [body.blobHash] : [])
    ])
      decodeBase64(value, 32)
    this.liveNode(roster, body.to)
    return body
  }
  private transferCurrent(
    state: IdentityState,
    transfer: TransferJournal,
    offer: AuthorityTransferOffer
  ): void {
    const user = state.users[offer.user]
    if (
      state.writer !== 'transferring' ||
      state.self?.node !== offer.from ||
      user?.state !== 'ok' ||
      !user.current ||
      signedHash(user.current) !== offer.sourceRosterHash ||
      signedHash(transfer.successor) !== offer.successorHash ||
      this.keys.rootKey() !== user.root
    )
      throw new NetError('conflict', 'Transfer source authority/roster changed.')
  }
  private validateSuccessor(
    source: Signed,
    signed: Signed,
    offer: AuthorityTransferOffer,
    root: string
  ): void {
    if (signedHash(signed) !== offer.successorHash) throw new NetError('bad_delegation')
    const before = this.rosterCopy(source, root),
      next = this.rosterView(signed, root)
    const expected: Roster = {
      ...before,
      authorityNode: offer.to,
      version: before.version + 1,
      issuedAt: offer.issuedAt
    }
    if (Buffer.compare(canonicalJson(next), canonicalJson(expected)) !== 0)
      throw new NetError(
        'bad_delegation',
        'Transfer changes more than authority and roster version.'
      )
  }
  private proof(
    kind: TransferProof['kind'],
    offer: AuthorityTransferOffer,
    signed: Signed
  ): TransferProof {
    if (!offer.blobHash) throw new NetError('forbidden')
    return {
      v: 1,
      kind,
      transfer: offer.transfer,
      user: offer.user,
      from: offer.from,
      to: offer.to,
      offerHash: signedHash(signed),
      blobHash: offer.blobHash,
      successorHash: offer.successorHash,
      at: this.clock.now()
    }
  }
  private verifyTransferProof(
    signed: Signed,
    kind: TransferProof['kind'],
    offer: AuthorityTransferOffer,
    signedOffer: Signed,
    source: Signed,
    node: NodeId,
    current = true
  ): void {
    const root = this.load().users[offer.user]?.root
    if (!root) throw new NetError('not_enrolled')
    const roster = this.rosterView(source, root)
    const body = verifyDocument<TransferProof>(
      signed,
      this.liveNode(roster, node, current).keys.sign
    )
    const expected = { ...this.proof(kind, offer, signedOffer), at: body.at }
    if (
      Buffer.compare(canonicalJson(body), canonicalJson(expected)) !== 0 ||
      !Number.isSafeInteger(body.at) ||
      body.at < offer.issuedAt ||
      body.at >= offer.expiresAt ||
      body.at > this.clock.now()
    )
      throw new NetError(
        'bad_delegation',
        'Acknowledgment/retirement does not bind the exact handoff.'
      )
    const delegated = this.liveNode(roster, node, false)
    if (body.at < delegated.issuedAt || body.at >= delegated.expiresAt)
      throw new NetError('bad_delegation')
  }
  private deleteRetiredRoot(): void {
    const drop = (): void => {
      const state = this.load()
      if (
        state.writer === 'retired' &&
        state.transfer?.phase === 'finalized' &&
        this.keys.rootKey()
      )
        this.keys.dropRootKey()
    }
    if (this.coordinator) this.coordinator.afterCommit(drop)
    else drop()
  }

  private nodeDelegation(
    input: { node: NodeId; keys: NodePublicKeys; name: string; caps: NodeCapability[] },
    owner: UserId,
    epoch: number,
    now: number
  ): Signed {
    const delegation: NodeDelegation = {
      v: 1,
      kind: 'node',
      subject: input.node,
      keys: input.keys,
      owner,
      name: input.name,
      caps: input.caps,
      keyEpoch: epoch,
      issuedAt: now,
      expiresAt: now + NODE_DELEGATION_TTL_MS
    }
    this.validDelegation(delegation)
    return signedDocument(delegation, (bytes) => this.keys.signAsRoot(bytes))
  }
  private validDelegation(delegation: Delegation): void {
    if (
      !isId('user', delegation.owner) ||
      !delegation.name ||
      [...delegation.name].length > 256 ||
      !Number.isSafeInteger(delegation.keyEpoch) ||
      delegation.keyEpoch < 1 ||
      !Number.isSafeInteger(delegation.issuedAt) ||
      !Number.isSafeInteger(delegation.expiresAt) ||
      delegation.issuedAt < 0 ||
      delegation.expiresAt <= delegation.issuedAt ||
      delegation.expiresAt - delegation.issuedAt > NODE_DELEGATION_TTL_MS
    )
      throw new NetError('bad_delegation')
    decodeBase64(delegation.keys.sign, 32)
    if (delegation.kind === 'node') {
      if (
        !isId('node', delegation.subject) ||
        new Set(delegation.caps).size !== delegation.caps.length ||
        delegation.caps.some((cap) => !NODE_CAPABILITIES.includes(cap))
      )
        throw new NetError('bad_delegation')
      decodeBase64(delegation.keys.agree, 32)
      try {
        const key = createPublicKey({
          key: decodeBase64(delegation.keys.transport),
          format: 'der',
          type: 'spki'
        })
        if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1')
          throw new Error('Wrong curve.')
      } catch (cause) {
        throw new NetError('bad_delegation', 'Invalid transport key.', { cause })
      }
    } else if (!isId('bot', delegation.subject) || !isId('node', delegation.hostNode))
      throw new NetError('bad_delegation')
  }
  /**
   * The verified delegations of a roster. Those of a checked (frozen) roster are kept with it, and are themselves
   * frozen and shared; a roster being edited is read afresh each time.
   */
  private delegations(roster: Roster): readonly Delegation[] {
    const kept = this.rosterRows.get(roster)
    if (kept) return kept
    const rows: Delegation[] = [
      ...roster.nodes.map((row) =>
        verifiedDocument<NodeDelegation>(row, roster.rootKey, 'nodeDelegation')
      ),
      ...roster.bots.map((row) =>
        verifiedDocument<BotDelegation>(row, roster.rootKey, 'botDelegation')
      )
    ]
    if (Object.isFrozen(roster)) this.rosterRows.set(roster, Object.freeze(rows))
    return rows
  }
  /** A roster the caller may change: a copy of `rosterView`. */
  private rosterCopy(signed: Signed, root: string): Roster {
    return copyProtocolValue(this.rosterView(signed, root))
  }
  /**
   * A roster signed by `root` whose delegations pass every check, deeply frozen and shared: read it, never change
   * it (see `rosterCopy`). The checks read only the roster and the root, so exact inputs that passed once pass
   * again; a frozen document from the shared snapshot is looked up by identity before its text.
   */
  private rosterView(signed: Signed, root: string): Roster {
    const seen = this.viewed.get(signed)
    if (seen?.root === root) return seen.roster
    if (!validateSignedDocument('signed', signed))
      throw new NetError('bad_request', 'Malformed signed wrapper.')
    const checked = JSON.stringify([root, signed.sig, signed.payload])
    // `get` marks it used, so a roster checked on every message is the last one dropped.
    let roster = this.checkedRosters.get(checked)
    if (!roster) {
      roster = this.checkRoster(verifiedDocument<Roster>(signed, root, 'roster'), root)
      this.checkedRosters.set(checked, roster)
    }
    if (Object.isFrozen(signed)) this.viewed.set(signed, { root, roster })
    return roster
  }
  private checkRoster(roster: Roster, root: string): Roster {
    if (roster.rootKey !== root)
      throw new NetError('bad_delegation', 'Roster root does not match the pinned signer.')
    const delegations = this.delegations(roster)
    const keys = new Map<string, string>()
    for (const delegation of delegations) {
      this.validDelegation(delegation)
      if (delegation.owner !== roster.owner)
        throw new NetError('bad_delegation', 'Delegation owner differs from roster.')
      const key = delegation.subject + ':' + delegation.keyEpoch,
        encoding = Buffer.from(canonicalJson(delegation.keys)).toString('base64url')
      if (keys.has(key) && keys.get(key) !== encoding)
        throw new NetError('bad_delegation', 'One epoch names different keys.')
      keys.set(key, encoding)
    }
    const authorityNodes = delegations.filter(
      (row): row is NodeDelegation => row.kind === 'node' && row.subject === roster.authorityNode
    )
    const authorityEpoch = Math.max(0, ...authorityNodes.map((row) => row.keyEpoch))
    if (
      !authorityNodes.some(
        (row) =>
          row.keyEpoch === authorityEpoch &&
          row.issuedAt <= roster.issuedAt &&
          roster.issuedAt < row.expiresAt
      ) ||
      (roster.revoked.find((row) => row.subject === roster.authorityNode)?.throughKeyEpoch ?? 0) >=
        authorityEpoch
    )
      throw new NetError('bad_delegation', 'Authority node is not delegated at roster publication.')
    if (
      new Set(roster.revoked.map((row) => row.subject)).size !== roster.revoked.length ||
      roster.revoked.some((row) => row.revokedAt > roster.issuedAt)
    )
      throw new NetError('bad_delegation', 'Invalid revocation evidence.')
    return roster
  }
  /**
   * A roster may not bring back a key epoch older than history holds for a subject (when it advances), nor name
   * other keys for an epoch history already holds. History is read once into maps, so this costs one pass over
   * its delegations rather than one per incoming delegation.
   */
  private keyContinuity(user: UserState, incoming: Roster, advancing = true): void {
    const known = new Map<string, number>(),
      encodings = new Map<string, Set<string>>()
    for (const entry of user.history)
      for (const row of this.delegations(this.rosterView(entry, user.root))) {
        known.set(row.subject, Math.max(known.get(row.subject) ?? 0, row.keyEpoch))
        const key = row.subject + ':' + row.keyEpoch,
          held = encodings.get(key)
        if (held) held.add(this.keyEncoding(row))
        else encodings.set(key, new Set([this.keyEncoding(row)]))
      }
    const incomingDelegations = this.delegations(incoming)
    if (advancing) {
      const offered = new Map<string, number>()
      for (const row of incomingDelegations)
        offered.set(row.subject, Math.max(offered.get(row.subject) ?? 0, row.keyEpoch))
      for (const [subject, epoch] of offered)
        if (epoch < (known.get(subject) ?? 0))
          throw new NetError(
            'bad_delegation',
            'A newer roster cannot restore an obsolete key epoch.'
          )
    }
    for (const next of incomingDelegations) {
      const prior = encodings.get(next.subject + ':' + next.keyEpoch)
      // Any held encoding other than this one is a change of public keys.
      if (prior && (prior.size > 1 || !prior.has(this.keyEncoding(next))))
        throw new NetError('bad_delegation', 'An existing key epoch cannot change public keys.')
    }
  }
  /** The canonical text of a delegation's public keys, kept with a frozen (shared) delegation. */
  private keyEncoding(row: Delegation): string {
    const kept = this.keyEncodings.get(row)
    if (kept !== undefined) return kept
    const encoding = Buffer.from(canonicalJson(row.keys)).toString()
    if (Object.isFrozen(row)) this.keyEncodings.set(row, encoding)
    return encoding
  }
  private representableRoster(roster: Roster, signed: Signed): void {
    const caps = [...SESSION_CAPABILITIES],
      now = this.clock.now()
    const acknowledgment =
      encodeMessage({ t: 'helloAck', protoMinor: NET_PROTO_MINOR, caps, now }).byteLength + 16
    // Both initial mux credit frames and the framed hello/ack must fit quarantine.
    for (const delegation of roster.nodes) {
      const node = verifyDocument<NodeDelegation>(
        delegation,
        roster.rootKey,
        'nodeDelegation'
      ).subject
      const hello =
        encodeMessage({
          t: 'hello',
          protoMajor: NET_PROTO_MAJOR,
          protoMinor: NET_PROTO_MINOR,
          caps,
          node,
          delegation,
          roster: signed,
          now
        }).byteLength + 16
      if (hello + acknowledgment + 32 > PREAUTH_MAX_BYTES)
        throw new NetError('too_large', 'Roster cannot fit the bounded normal hello handshake.')
    }
  }

  /**
   * The live roster carries only delegations that can still authorize something: it drops node
   * delegations that are revoked or superseded by a newer key epoch of the same node. Revocation
   * evidence stays in `revoked` because every holder rejects a roster that drops it. Verifying
   * past records does not need the dropped rows: each holder keeps every roster it accepted in
   * its history, and space replay ships the original roster as evidence. Without this, every
   * revocation and re-key would grow the roster until invites, enrollment and the hello no
   * longer fit their 16 KiB bounds, and the authority could not even revoke any more.
   */
  private prunableNodes(roster: Roster): Set<Signed> {
    const rows = roster.nodes.map((signed) => ({
      signed,
      delegation: verifyDocument<NodeDelegation>(signed, roster.rootKey, 'nodeDelegation')
    }))
    const newest = new Map<string, number>()
    for (const { delegation } of rows)
      newest.set(
        delegation.subject,
        Math.max(newest.get(delegation.subject) ?? 0, delegation.keyEpoch)
      )
    return new Set(
      rows
        .filter(
          ({ delegation }) =>
            delegation.subject !== roster.authorityNode &&
            (delegation.keyEpoch < newest.get(delegation.subject)! ||
              (roster.revoked.find((row) => row.subject === delegation.subject)?.throughKeyEpoch ??
                0) >= delegation.keyEpoch)
        )
        .map((row) => row.signed)
    )
  }
  private pruneNodes(roster: Roster): void {
    const prunable = this.prunableNodes(roster)
    if (prunable.size) roster.nodes = roster.nodes.filter((signed) => !prunable.has(signed))
  }
  /**
   * Republishes the roster without revoked or superseded node delegations when it still holds
   * any (rosters written before pruning existed). Returns the new roster, or undefined when the
   * current one is already compact or this node is not the authority.
   */
  compactRoster(): Signed | undefined {
    const self = this.self()
    if (!self?.isAuthority) return undefined
    const current = this.roster()
    if (!current) return undefined
    if (!this.prunableNodes(this.rosterView(current, this.pinnedRootKey(self.user)!)).size)
      return undefined
    return this.authorityUpdate(() => {})
  }

  private nextEpoch(roster: Roster, subject: NodeId | BotId): number {
    const user = this.load().users[roster.owner]
    const archived = user
      ? [...user.history, ...user.conflicts].flatMap((row) =>
          this.delegations(this.rosterView(row, user.root))
        )
      : []
    const epoch =
      Math.max(
        0,
        ...[...this.delegations(roster), ...archived]
          .filter((entry) => entry.subject === subject)
          .map((entry) => entry.keyEpoch),
        roster.revoked.find((row) => row.subject === subject)?.throughKeyEpoch ?? 0
      ) + 1
    if (!Number.isSafeInteger(epoch)) throw new NetError('conflict')
    return epoch
  }
  private authorityUpdate(
    change: (roster: Roster, self: { user: UserId; node: NodeId }) => void,
    allowLapsed: boolean | 'any' = false
  ): Signed {
    let result!: Signed, owner!: UserId
    this.transaction((state) => {
      const self = state.self,
        user = self && state.users[self.user]
      if (
        !self ||
        !user?.current ||
        state.writer !== 'authority' ||
        this.keys.rootKey() !== user.root
      )
        throw new NetError('forbidden', 'This profile is not the authority.')
      if (user.state === 'conflict') throw new NetError('roster_conflict')
      const roster = this.rosterCopy(user.current, user.root)
      if (
        roster.authorityNode !== self.node ||
        !this.localNodeMatches(roster, self.node, allowLapsed)
      )
        throw new NetError('forbidden')
      change(roster, self)
      this.pruneNodes(roster)
      roster.version++
      roster.issuedAt = this.clock.now()
      if (!Number.isSafeInteger(roster.version)) throw new NetError('conflict')
      result = signedDocument(roster, (bytes) => this.keys.signAsRoot(bytes))
      this.rosterView(result, user.root)
      this.representableRoster(roster, result)
      user.current = result
      user.history.push(result)
      for (const revocation of roster.revoked)
        user.revocations[revocation.subject] = {
          throughKeyEpoch: revocation.throughKeyEpoch,
          revokedAt: revocation.revokedAt
        }
      owner = self.user
    })
    this.changed(owner)
    return result
  }
  /**
   * The stored identity state, deeply frozen and shared: callers only read it, and `transaction` changes a copy.
   * The stored row is read again only when it may have changed: inside a transaction (whose own writes and
   * rollback `data_version` does not show), after a write through this connection, or after a commit through
   * another one. A row that reads back unchanged keeps its parse and its revision.
   */
  private load(): IdentityState {
    const loaded = this.loaded,
      statements = (this.statements ??= {
        state: this.database.prepare('SELECT value FROM net_identity_state WHERE singleton=1'),
        version: this.database.prepare('PRAGMA data_version')
      }),
      writes = identityWrites.get(this.database) ?? 0,
      outside = !this.database.isTransaction
    // Read before the row, so a commit between the two reads makes the next call look again.
    const version = outside
      ? Number((statements.version.get() as { data_version?: number | bigint } | undefined)?.data_version)
      : undefined
    if (loaded && outside && loaded.version === version && loaded.writes === writes)
      return loaded.state
    const row = statements.state.get() as { value: string } | undefined,
      raw = row?.value ?? ''
    if (loaded?.raw === raw) {
      this.loaded = { ...loaded, writes, version }
      return loaded.state
    }
    let state: IdentityState
    if (!row) state = empty()
    else
      try {
        state = parseProtocolJson(Buffer.from(raw)) as IdentityState
        if (
          state.v !== 1 ||
          !state.users ||
          !['follower', 'authority', 'retired', 'transferring'].includes(state.writer)
        )
          throw new Error('Invalid state.')
        if (state.self) this.ids(state.self)
      } catch (cause) {
        throw new NetError('storage_corrupt', 'Identity state failed integrity checks.', { cause })
      }
    this.loaded = { raw, state: deepFreeze(state), revision: ++this.revisions, writes, version }
    return state
  }
  /**
   * Changes whenever the stored identity state does, so a caller may keep anything it derived from this service
   * (a resolved delegation, a checked author) for as long as the revision stays the same and the clock allows.
   */
  revision(): number {
    this.load()
    return this.loaded!.revision
  }
  private transaction(change: (state: IdentityState) => void): void {
    const work = (): void => {
      const state = copyProtocolValue(this.load())
      change(state)
      const serialized = JSON.stringify(state)
      if (Buffer.byteLength(serialized) > 1024 * 1024)
        throw new NetError(
          'too_large',
          'Identity checkpoint exceeds the bounded foundation format.'
        )
      parseProtocolJson(Buffer.from(serialized))
      this.database
        .prepare(
          'INSERT INTO net_identity_state(singleton,value) VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET value=excluded.value'
        )
        .run(serialized)
      identityWrites.set(this.database, (identityWrites.get(this.database) ?? 0) + 1)
    }
    if (this.coordinator) {
      this.coordinator.transaction(work)
      return
    }
    try {
      this.database.exec('BEGIN IMMEDIATE')
      work()
      this.database.exec('COMMIT')
    } catch (cause) {
      try {
        if (this.database.isTransaction) this.database.exec('ROLLBACK')
      } catch {
        /* SQLite may have already rolled back. */
      }
      if (cause instanceof NetError) throw cause
      const error = cause as { errcode?: number }
      throw new NetError(
        error.errcode === 13
          ? 'storage_full'
          : error.errcode === 11 || error.errcode === 26
            ? 'storage_corrupt'
            : 'internal',
        'Identity transaction failed.',
        { cause }
      )
    }
  }
  private ids(self: { user: UserId; node: NodeId }): void {
    if (!isId('user', self.user) || !isId('node', self.node)) throw new NetError('bad_request')
  }
  private changed(user: UserId): void {
    const notify = (): void => {
      for (const listener of this.listeners) {
        try {
          listener(user)
        } catch {
          /* Observers cannot roll back a committed mutation. */
        }
      }
    }
    if (this.coordinator) this.coordinator.afterCommit(notify)
    else notify()
  }
}
