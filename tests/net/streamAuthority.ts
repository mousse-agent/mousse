import {
  newId,
  NetError,
  type BlobId,
  type EventId,
  type NodeDelegation,
  type NodeId,
  type Roster,
  type StreamDescriptor,
  type StreamId,
  type UserId
} from '../../src/shared/net'
import type {
  AppendOutcome,
  BlobStore,
  Clock,
  IdentityService,
  StreamAuthority,
  StreamStore,
  SyncSession
} from '../../src/mms/net/contracts'
import { systemClock } from '../../src/mms/net/clock'
import type { NetDomainComposition, NetRuntime } from '../../src/mms/net/NetService'
import { decodeEnvelope } from '../../src/mms/net/sync/codec'
import type { SyncSessionOptions } from '../../src/mms/net/sync/session'

/** The answer for streams a composition does not serve itself: no peer reads or writes one. */
export const REFUSES_STREAMS: StreamAuthority = {
  canRead: () => false,
  canFetchBlob: () => false,
  append: () => {
    throw new NetError('forbidden')
  },
  acceptBlob: () => {
    throw new NetError('forbidden')
  }
}

/** A stream `authority` writes for `caller`, another device of the same user, as an artifact answer is. */
export const ownStream = (authority: NodeId, user: UserId, caller: NodeId): StreamDescriptor => ({
  id: newId('stream'),
  kind: 'node.artifact',
  authority,
  artifact: { user, caller, rpc: newId('rpc'), method: 'thread.snapshot', capability: 'read' },
  createdAt: systemClock.now()
})

/** Serves `ownStream`s to the user's devices that may read, by the newest roster. Only this computer writes them. */
export class OwnStreamAuthority implements StreamAuthority {
  constructor(
    private readonly identity: IdentityService,
    private readonly store: StreamStore,
    private readonly blobs: BlobStore,
    private readonly clock: Clock = systemClock
  ) {}

  canRead(stream: StreamId, peer: SyncSession['peer']): boolean {
    const descriptor = this.store.getStream(stream)
    const self = this.identity.self()
    if (!descriptor || descriptor.authority !== self?.node || peer.user !== self.user) return false
    try {
      return this.current(peer).caps.includes('read')
    } catch {
      return false
    }
  }
  append(
    stream: StreamId,
    id: EventId,
    bytes: Uint8Array,
    sig: Uint8Array,
    peer: SyncSession['peer']
  ): AppendOutcome {
    const self = this.identity.self()
    if (!this.store.getStream(stream) || !self) throw new NetError('stream_unknown')
    const { envelope } = decodeEnvelope(bytes)
    this.current(peer)
    if (peer.node !== self.node || peer.user !== self.user) throw new NetError('forbidden')
    if (envelope.id !== id || envelope.stream !== stream || envelope.author.node !== peer.node)
      throw new NetError('bad_request')
    this.identity.verifyAuthor(envelope.author, bytes, sig, this.clock.now(), 'newWork')
    return this.store.appendAsAuthority(stream, { id, envelope: bytes, sig, recvTs: this.clock.now() })
  }
  canFetchBlob(stream: StreamId, blob: BlobId, peer: SyncSession['peer']): boolean {
    return this.canRead(stream, peer) && this.blobs.isReferenced(blob, stream)
  }
  acceptBlob(): void {
    throw new NetError('forbidden')
  }
  private current(peer: SyncSession['peer']): NodeDelegation {
    const root = this.identity.pinnedRootKey(peer.user)
    const signed = this.identity.roster(peer.user)
    if (!root || !signed || this.identity.rosterState(peer.user) !== 'ok') throw new NetError('roster_conflict')
    const roster = this.identity.verifySigned<Roster>(signed, root)
    const [node] = roster.nodes
      .map((row) => this.identity.verifySigned<NodeDelegation>(row, root))
      .filter((row) => row.subject === peer.node)
      .sort((a, b) => b.keyEpoch - a.keyEpoch || b.issuedAt - a.issuedAt)
    if (roster.revoked.some((row) => row.subject === peer.node && (!node || row.throughKeyEpoch >= node.keyEpoch)))
      throw new NetError('revoked')
    const now = this.clock.now()
    if (!node || node.keyEpoch !== peer.delegation.keyEpoch || node.expiresAt <= now || node.issuedAt > now)
      throw new NetError('bad_delegation')
    return node
  }
}

/** The reading side of `ownStream`s: what a computer takes from another device of its user. */
export const readsOwnStreams = (
  identity: IdentityService
): Pick<SyncSessionOptions, 'canReceive' | 'verifyRecord'> => ({
  canReceive: (descriptor, peer) => {
    const self = identity.self()
    return descriptor.kind === 'node.artifact' && descriptor.authority === peer.node && peer.user === self?.user
  },
  verifyRecord: (record, descriptor) => {
    const { author } = decodeEnvelope(record.envelope).envelope
    if (author.node !== descriptor.authority || author.user !== identity.self()?.user) throw new NetError('forbidden')
  }
})

/** A `NetService` composition whose computers serve and read `ownStream`s, and nothing else. */
export const carriesOwnStreams = (rt: NetRuntime): NetDomainComposition => ({
  authority: new OwnStreamAuthority(rt.identity, rt.streams, rt.blobs),
  session: readsOwnStreams(rt.identity)
})
