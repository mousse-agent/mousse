import { mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomBytes } from 'node:crypto'
import { atomicWriteFileSync } from '../../data/AtomicFs'
import type {
  ChannelInfo,
  CreationResult,
  GroupCreateRequest,
  GroupInfo,
  GroupPage,
  GroupSummary,
  HostedGroupsState,
  Prepared
} from '../../../shared/groups'
import { decodeCbor, encodeCbor, type CborMap, type CborValue } from './cbor'
import { HOST_RECORD_TTL_MS, loadDeviceKey, newDeviceKey, signedHostRequest, type HostAction } from './record'

export type SpacesRoute = 'group' | 'status' | 'list' | 'reserve' | 'resolve' | 'issuers'
export type SpacesReply = { status: number; body: Uint8Array }

/** A failure before Plus answered, by the helper's fixed code (`not_linked`, `unavailable`, ...). */
export class SpacesTransportError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

/** What the hosted client needs from the networking engine; the Plus bearer stays in the helper. */
export interface SpacesTransport {
  /** The running helper serves `plus.spaces`. */
  available(): Promise<boolean>
  linked(): boolean
  /** A stable, non-secret name for the signed-in account, when known. */
  account(): string | undefined
  post(route: SpacesRoute, body: Uint8Array): Promise<SpacesReply>
  /** The running helper's hello features (`plus-spaces-resolve`, ...). */
  features?(): readonly string[]
}

/** Where the device keys live: the profile's encrypted vault (PKCS#8 DER, base64). */
export interface KeyVault {
  get(name: string): string | undefined
  set(name: string, value: string | undefined): void
}

/** The fixed codes a hosted creation can fail with. Upstream text never passes through. */
const PLUS_CODES: Record<string, string> = {
  quota: 'limit',
  not_plus: 'not_plus',
  no_capacity: 'no_capacity',
  rate_limited: 'rate_limited',
  unauthorized: 'unauthorized',
  conflict: 'id_conflict',
  invalid: 'invalid_request',
  too_large: 'invalid_request',
  version: 'unsupported',
  not_found: 'unsupported',
  internal: 'unavailable',
  unavailable: 'unavailable'
}
const TRANSPORT_CODES: Record<string, string> = {
  not_linked: 'unauthorized',
  invalid: 'invalid_request',
  too_large: 'invalid_request',
  unknown_op: 'unsupported',
  unavailable: 'unavailable',
  unreachable: 'unavailable',
  plus_off: 'unsupported'
}
/** Failures that end an opId for good; every other failure leaves it open for the same request again. */
const TERMINAL_CODES = new Set(['limit', 'not_plus', 'id_conflict', 'invalid_request', 'unsupported'])
export const plusErrorCode = (code: unknown): string =>
  (typeof code === 'string' && PLUS_CODES[code]) || 'failed'
/** Helper refusals that prove the request never left this computer. */
const REFUSED_BEFORE_SEND = new Set(['not_linked', 'plus_off', 'invalid', 'too_large', 'unknown_op'])
export const transportErrorCode = (code: string): string => TRANSPORT_CODES[code] ?? 'unavailable'

type OperationState = 'sending' | 'created' | 'failed' | 'cancelled'
/** One create, saved before it is sent: the same request ID and key are reused on every retry. */
type Operation = {
  requestId: string
  name: string
  displayName: string
  state: OperationState
  errorCode?: string
  group?: { groupId: string; channelId: string; memberId: string; name: string; epoch: string }
}
type Journal = { v: 1; operations: Record<string, Operation> }

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const id16 = (value: CborValue | undefined) =>
  value instanceof Uint8Array && value.length === 16 ? hex(value) : undefined
const uint = (value: CborValue | undefined) =>
  typeof value === 'number' || typeof value === 'bigint' ? String(value) : undefined
const asMap = (value: CborValue): CborMap | undefined => (value instanceof Map ? value : undefined)

type Active = NonNullable<Operation['group']> & { head: string }
/** A `create`, `initialize` or `open` answer for an active Group; undefined for anything else. */
function activeGroup(map: CborMap | undefined): Active | undefined {
  if (!map || map.get(2) !== 'active' || map.get(7) !== 'general') return undefined
  const groupId = id16(map.get(1)),
    memberId = id16(map.get(5)),
    channelId = id16(map.get(6)),
    epoch = uint(map.get(3)),
    head = uint(map.get(8)),
    name = map.get(4)
  if (!groupId || !memberId || !channelId || !epoch || !head || typeof name !== 'string') return undefined
  return { groupId, memberId, channelId, epoch, head, name }
}

/**
 * Groups this profile created on Mousse Plus (issue #3287, slice A1). Each create is journaled under its opId with
 * a fresh request ID and its own P-256 device key before it is sent; a retry resends that same intent with a fresh
 * expiry. One opId creates at most one Group.
 */
export class HostedGroups {
  private journal?: Journal
  private readonly inflight = new Map<string, Promise<CreationResult>>()

  constructor(
    private readonly profileId: string,
    private readonly path: string,
    private readonly vault: KeyVault,
    private readonly transport: SpacesTransport,
    private readonly displayName: () => string = () => 'Owner',
    private readonly now: () => number = Date.now
  ) {}

  private load(): Journal {
    if (this.journal) return this.journal
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Journal
      if (parsed?.v === 1 && parsed.operations && typeof parsed.operations === 'object')
        return (this.journal = parsed)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new SpacesTransportError('storage_unavailable')
    }
    return (this.journal = { v: 1, operations: {} })
  }

  private save(opId: string, operation: Operation) {
    const journal = this.load()
    const next: Journal = { v: 1, operations: { ...journal.operations, [opId]: operation } }
    mkdirSync(dirname(this.path), { recursive: true })
    atomicWriteFileSync(this.path, JSON.stringify(next))
    this.journal = next
  }

  private managed?: {
    on(): Promise<boolean>
    owns(opId: string): boolean
    hostsGroup?(groupId: string): boolean
    create(request: GroupCreateRequest): Promise<CreationResult>
    status(opId: string): Promise<CreationResult>
  }
  /**
   * Hosted Groups through the chat Group client over WSS (issue #3287 D3). While it is on, new creations go there;
   * this HTTPS client stays as the fallback for a helper without `plus-spaces-resolve`, and for its own journal.
   */
  useManaged(managed: HostedGroups['managed']) {
    this.managed = managed
  }

  private keyName = (opId: string) => `${this.profileId}:${opId}`

  async state(): Promise<HostedGroupsState> {
    const available = await this.transport.available().catch(() => false)
    const linked = available && this.transport.linked()
    const account = linked ? (this.transport.account() ?? 'linked') : 'signed-out'
    const scope = `${this.profileId}:${account}`
    const name = this.displayName().trim().slice(0, 120) || 'Owner'
    return { available, linked, recoveryScope: Buffer.from(scope).toString('base64url'), displayName: name }
  }

  async prepare(): Promise<Prepared> {
    if (!(await this.transport.available().catch(() => false))) return { state: 'failed', errorCode: 'unsupported' }
    return this.transport.linked() ? { state: 'ready' } : { state: 'sign_in' }
  }

  create(request: GroupCreateRequest): Promise<CreationResult> {
    if (request.target !== 'hosted') return Promise.resolve({ state: 'failed', errorCode: 'unsupported' })
    // One request per opId at a time: a second click joins the first.
    const running = this.inflight.get(request.opId)
    if (running) return running
    const done = this.route(request).finally(() => this.inflight.delete(request.opId))
    this.inflight.set(request.opId, done)
    return done
  }

  private async route(request: GroupCreateRequest): Promise<CreationResult> {
    // An opId already sent over HTTPS stays there; a new one goes to the child when it can.
    const managed = this.managed
    if (managed && !this.load().operations[request.opId] && (managed.owns(request.opId) || (await managed.on())))
      return managed.create(request)
    return this.createOnce(request)
  }

  private async createOnce(request: GroupCreateRequest): Promise<CreationResult> {
    if (!this.transport.linked()) return { state: 'failed', errorCode: 'unauthorized' }
    let operation = this.load().operations[request.opId]
    if (operation) {
      // The saved display name stands: the owner's name may have changed since the first attempt.
      if (operation.name !== request.name) return { state: 'failed', errorCode: 'id_conflict' }
      const settled = this.settled(operation)
      if (settled) return settled
    } else {
      // Rule 1 and 2: the key and request ID are saved before the first request. Project and agent choices stay here.
      this.vault.set(this.keyName(request.opId), newDeviceKey().toString('base64'))
      operation = {
        requestId: randomBytes(16).toString('hex'),
        name: request.name,
        displayName: request.displayName,
        state: 'sending'
      }
      this.save(request.opId, operation)
    }
    let reply: SpacesReply
    try {
      reply = await this.send(request.opId, operation, {
        action: 'create',
        name: operation.name,
        display: operation.displayName
      })
    } catch (error) {
      if (this.lostKey(request.opId, operation, error)) return { state: 'failed', errorCode: 'storage_unavailable' }
      // The helper refused before posting (signed out, Plus off, a bad body): nothing reached Plus. None of these is
      // saved, so the same draft can go again once the cause is fixed.
      if (error instanceof SpacesTransportError && REFUSED_BEFORE_SEND.has(error.code))
        return { state: 'failed', errorCode: transportErrorCode(error.code) }
      // The request may have reached Plus: only status can tell.
      return { state: 'pending' }
    }
    return this.answer(request.opId, operation, reply)
  }

  /**
   * The device key is gone (the vault was set aside after a keychain change): this opId can never sign again, so it
   * ends here instead of cycling between create, status and retry.
   */
  private lostKey(opId: string, operation: Operation, error: unknown): boolean {
    if (!(error instanceof SpacesTransportError) || error.code !== 'storage_unavailable' || operation.state === 'created')
      return false
    this.save(opId, { ...operation, state: 'failed', errorCode: 'storage_unavailable' })
    return true
  }

  private settled(operation: Operation): CreationResult | undefined {
    if (operation.state === 'created' && operation.group)
      return { state: 'created', groupId: operation.group.groupId, channelId: operation.group.channelId }
    if (operation.state === 'failed') return { state: 'failed', errorCode: operation.errorCode ?? 'failed' }
    if (operation.state === 'cancelled') return { state: 'failed', errorCode: 'cancelled' }
    return undefined
  }

  private async send(opId: string, operation: Operation, intent: HostAction): Promise<SpacesReply> {
    const stored = this.vault.get(this.keyName(opId))
    if (!stored) throw new SpacesTransportError('storage_unavailable')
    const key = loadDeviceKey(Buffer.from(stored, 'base64'))
    const body = signedHostRequest(
      key,
      Buffer.from(operation.requestId, 'hex'),
      intent,
      this.now() + HOST_RECORD_TTL_MS
    )
    return this.transport.post('group', body)
  }

  private answer(opId: string, operation: Operation, reply: SpacesReply): CreationResult {
    let body: CborMap | undefined
    try {
      body = asMap(decodeCbor(reply.body))
    } catch {
      return { state: 'pending' }
    }
    if (reply.status === 200) {
      const group = activeGroup(body)
      if (group) {
        const { head: _head, ...saved } = group
        this.save(opId, { ...operation, state: 'created', group: saved })
        return { state: 'created', groupId: group.groupId, channelId: group.channelId }
      }
      // A reserved receipt: another job ran first. Create again with the same intent.
      if (body?.get(2) === 'reserved') return { state: 'retry' }
      return { state: 'pending' }
    }
    const code = body?.get(1)
    // Plus refused before committing anything: a retry is safe.
    if (code === 'rate_limited') return { state: 'retry' }
    if (code === 'internal') return { state: 'pending' }
    const errorCode = plusErrorCode(code)
    // Only a refusal that a resend cannot change ends the opId; anything else (an expired sign-in, no capacity)
    // leaves the draft to be submitted again with the same request ID.
    if (TERMINAL_CODES.has(errorCode)) this.save(opId, { ...operation, state: 'failed', errorCode })
    return { state: 'failed', errorCode }
  }

  /** Reconciles a create whose answer was lost; never sends the create itself. */
  async status(operationId: string): Promise<CreationResult> {
    if (this.managed?.owns(operationId)) return this.managed.status(operationId)
    const operation = this.load().operations[operationId]
    if (!operation) return { state: 'failed', errorCode: 'not_found' }
    const settled = this.settled(operation)
    if (settled) return settled
    let reply: SpacesReply
    try {
      reply = await this.transport.post(
        'status',
        encodeCbor(new Map([[1, Buffer.from(operation.requestId, 'hex')]]))
      )
    } catch {
      return { state: 'pending' }
    }
    let body: CborMap | undefined
    try {
      body = asMap(decodeCbor(reply.body))
    } catch {
      return { state: 'pending' }
    }
    // Nothing was recorded under this request ID, or only a slot is held: create again with the same intent.
    if (reply.status === 404 && body?.get(1) === 'not_found') return { state: 'retry' }
    if (reply.status !== 200) return { state: 'pending' }
    if (body?.get(2) === 'reserved') return { state: 'retry' }
    if (body?.get(2) !== 'active') return { state: 'pending' }
    // Active: read the Group's details with `open`.
    try {
      const opened = await this.send(operationId, operation, { action: 'open' })
      if (opened.status !== 200) return { state: 'pending' }
      return this.answer(operationId, operation, opened)
    } catch (error) {
      if (this.lostKey(operationId, operation, error)) return { state: 'failed', errorCode: 'storage_unavailable' }
      return { state: 'pending' }
    }
  }

  cancel(operationId: string): { state: 'cancelled' } {
    const operation = this.load().operations[operationId]
    // Only a draft that never left this computer is dropped; anything sent stays for status.
    if (!operation) this.vault.set(this.keyName(operationId), undefined)
    return { state: 'cancelled' }
  }

  private groups() {
    return Object.entries(this.load().operations).flatMap(([opId, op]) =>
      op.state === 'created' && op.group ? [{ opId, op, group: op.group }] : []
    )
  }

  owns(groupId: string): boolean {
    return this.groups().some((entry) => entry.group.groupId === groupId)
  }

  /** Whether a Group is hosted: by this client, or by the chat Group client for Plus. Throws when it can't tell. */
  hostedGroup(groupId: string): boolean {
    return this.owns(groupId) || !!this.managed?.hostsGroup?.(groupId)
  }

  list(): GroupSummary[] {
    return this.groups().map(({ group }) => this.summary(group))
  }

  private summary(group: NonNullable<Operation['group']>): GroupSummary {
    return {
      groupId: group.groupId,
      name: group.name,
      revision: group.epoch,
      myMemberId: group.memberId,
      role: 'owner',
      membersCanAddChannels: false,
      membersCanInvite: false,
      channels: [{ channelId: group.channelId, name: 'general', isGeneral: true, unread: 0 }]
    }
  }

  private find(groupId: string) {
    const entry = this.groups().find((item) => item.group.groupId === groupId)
    if (!entry) throw new SpacesTransportError('not_found')
    return entry
  }

  info(groupId: string): GroupInfo {
    const { op, group } = this.find(groupId)
    return {
      ...this.summary(group),
      retentionDays: 0,
      members: [{ memberId: group.memberId, name: op.displayName, role: 'owner' }],
      bots: []
    }
  }

  channelInfo(groupId: string, channelId: string): ChannelInfo {
    const { group } = this.find(groupId)
    if (group.channelId !== channelId) throw new SpacesTransportError('not_found')
    return {
      channelId,
      name: 'general',
      isGeneral: true,
      unread: 0,
      groupId,
      revision: group.epoch,
      memberIds: [group.memberId],
      botIds: [],
      canManage: false,
      adminsOnly: false,
      muted: false
    }
  }

  /**
   * The newest page of `#general`. Reading message text needs the signed Spaces message format, which arrives with
   * sending (slice A2); until then the page carries the head and no messages.
   */
  async open(groupId: string, channelId: string): Promise<GroupPage> {
    const { opId, op, group } = this.find(groupId)
    if (group.channelId !== channelId) throw new SpacesTransportError('not_found')
    const reply = await this.send(opId, op, { action: 'open' })
    let body: CborMap | undefined
    try {
      body = asMap(decodeCbor(reply.body))
    } catch {
      throw new SpacesTransportError('unavailable')
    }
    if (reply.status !== 200) throw new SpacesTransportError(plusErrorCode(body?.get(1)))
    const active = activeGroup(body)
    if (!active || active.groupId !== groupId) throw new SpacesTransportError('unavailable')
    return { groupId, channelId, head: active.head, messages: [] }
  }
}
