import type {
  GroupUsage,
  CancelCreation,
  CreationResult,
  GroupCreateRequest,
  HostedGroupsState,
  HostedSyncResult,
  Prepared
} from '../../../shared/groups'

/** The helper's `plus.spaces` routes the chat Group client path uses: reserve, status, resolve and issuers. */
export type SpacesRoute = 'list' | 'status' | 'reserve' | 'resolve' | 'issuers'
export type SpacesReply = { status: number; body: Uint8Array }

/** A failure before Plus answered, by the helper's fixed code (`not_linked`, `unavailable`, ...). */
export class SpacesTransportError extends Error {
  constructor(
    readonly code: string,
    /** About this computer or its account, so it holds for every hosted Group: Plus gave no answer, or refused the sign-in. */
    readonly everyGroup = false
  ) {
    super(code)
  }
}

/** What hosted Groups need from the networking engine; the Plus bearer stays in the helper. */
export interface SpacesTransport {
  /** The running helper serves `plus.spaces`. */
  available(): Promise<boolean>
  linked(): boolean
  /** A stable, non-secret name for the signed-in account, when known. */
  account(): string | undefined
  post(route: SpacesRoute, body: Uint8Array): Promise<SpacesReply>
  /** Monotonic link generation from `EnginePlus` to fence stale async discovery/pass results. */
  linkGeneration?(): number
  /** Subscribes to link generation changes (attach, unlink, link/account switch). */
  onLinkChange?(listener: (gen: number, linked: boolean, account?: string) => void): () => void
}

/**
 * Whether hosted Groups can be created through the chat Group client now: `hosted_unsupported` when the helper or
 * the client lacks the operations, `hosted_not_ready` when the client has not acknowledged Plus's issuer keys.
 */
export type HostedAvailability = 'ready' | 'hosted_unsupported' | 'hosted_not_ready'

/** The chat Group client path (`ManagedHosted`): the only way a hosted Group is created. */
export interface HostedCreator {
  cancel(opId: string): Promise<CancelCreation>
  usage(): Promise<GroupUsage | undefined>
  availability(): Promise<HostedAvailability>
  owns(opId: string): boolean
  create(request: GroupCreateRequest): Promise<CreationResult>
  status(opId: string): Promise<CreationResult>
  syncShared?(): Promise<HostedSyncResult>
  requestSync?(): void
  /** Whose Groups the client holds; undefined while that can't be told. */
  groupsOwner?(): string | undefined
}

/**
 * The hosted creation adapter's profile methods (issue #3287). Creating a Group hosted by Mousse Plus goes only through
 * the chat Group client over WSS, with Plus passes (D3); the earlier HTTPS client is retired (D3d). When that path
 * is not available, preparing and creating fail at once with a specific code. Nothing falls back.
 */
export class HostedGroups {
  constructor(
    private readonly profileId: string,
    private readonly transport: Pick<SpacesTransport, 'available' | 'linked' | 'account'>,
    private readonly displayName: () => string = () => 'Owner',
    private readonly creator?: HostedCreator
  ) {}

  async state(includeUsage = false): Promise<HostedGroupsState> {
    const available = await this.transport.available().catch(() => false)
    const linked = available && this.transport.linked()
    const account = linked ? (this.transport.account() ?? 'linked') : 'signed-out'
    const scope = `${this.profileId}:${account}`
    const name = this.displayName().trim().slice(0, 120) || 'Owner'
    const usage = includeUsage && linked ? await this.creator?.usage() : undefined
    return {
      usage,
      available,
      linked,
      ...(this.creator?.groupsOwner ? { groupsOwner: this.creator.groupsOwner() ?? null } : {}),
      recoveryScope: Buffer.from(scope).toString('base64url'),
      displayName: name
    }
  }

  private async availability(): Promise<HostedAvailability> {
    if (!this.creator) return 'hosted_unsupported'
    return this.creator.availability().catch((): HostedAvailability => 'hosted_unsupported')
  }

  async prepare(): Promise<Prepared> {
    if (!(await this.transport.available().catch(() => false)))
      return { state: 'failed', errorCode: 'unsupported' }
    if (!this.transport.linked()) return { state: 'sign_in' }
    const availability = await this.availability()
    return availability === 'ready'
      ? { state: 'ready' }
      : { state: 'failed', errorCode: availability }
  }

  /**
   * Gives a profile signed in to Plus a hosted-only chat profile (Plus's public issuer keys), so it can join a hosted
   * Group before it ever created one. An existing chat profile is never changed. Nothing happens when signed out.
   */
  async provision(): Promise<void> {
    if (!this.transport.linked() || !(await this.transport.available().catch(() => false))) return
    await this.availability()
  }

  async create(request: GroupCreateRequest): Promise<CreationResult> {
    if (request.target !== 'hosted') return { state: 'failed', errorCode: 'unsupported' }
    // An opId the client already holds stays there (Rule 4); a new one needs the path to be available.
    if (this.creator?.owns(request.opId)) return this.creator.create(request)
    if (!this.transport.linked()) return { state: 'failed', errorCode: 'unauthorized' }
    const availability = await this.availability()
    if (availability !== 'ready' || !this.creator)
      return { state: 'failed', errorCode: availability }
    return this.creator.create(request)
  }

  async status(operationId: string): Promise<CreationResult> {
    if (this.creator?.owns(operationId)) return this.creator.status(operationId)
    return { state: 'failed', errorCode: 'not_found' }
  }

  async cancel(operationId: string): Promise<CancelCreation> {
    // Also one it never received: the create can still be on its way, from this window or another.
    return this.creator ? this.creator.cancel(operationId) : { state: 'cancelled' }
  }

  async sync(): Promise<HostedSyncResult> {
    if (!this.creator?.syncShared) return { synced: false, active: 0, pruned: 0 }
    return this.creator.syncShared()
  }

  requestSync(): void {
    this.creator?.requestSync?.()
  }
}
