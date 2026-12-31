import type { GroupPermissionEvent } from '../../../shared/groupPermissions'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { digest } from '../abilities/inputs'
import { validPermissionInput } from '../validation'
import { publicationMethods } from './nativePublication'
import { approvalDispatchInput } from './nativeApprovals'

// Neither the channel audience nor the owner's draft stream is a private conversation operation.
const operations = [
  'groups.private.channels', 'groups.private.status', 'groups.private.preview', 'groups.private.list',
  'groups.private.open', 'groups.private.history', 'groups.private.start', 'groups.private.send', 'groups.private.people'
] as const
type Operation = typeof operations[number]
export const requestOps = ['groups.requests.list', 'groups.requests.cancel', 'groups.requests.confirm', 'groups.requests.mine'] as const
export const approvalOps = ['groups.approvals.list', 'groups.approvals.decide', 'groups.approvals.revise', 'groups.approvals.end'] as const
type FilteredOp = typeof requestOps[number] | typeof approvalOps[number]
export type PrivateOp = Operation | 'groups.features' | FilteredOp
export type PublicationOp = typeof publicationMethods[number]
type PublicationDispatch = (op: PublicationOp | 'groups.features', input: unknown, signal: AbortSignal) => Promise<unknown>
export type Dispatch = (op: PrivateOp, input: unknown, signal: AbortSignal) => Promise<Record<string, unknown> | null>
type Listener = (event: GroupPermissionEvent) => void
type Reader = { controller: AbortController; verified: boolean }

export function privateCapabilities(caps: readonly string[]): boolean {
  return ['groups.features', ...operations].every(key => caps.includes(key))
}

/** Native proof that a Group offers complete private operations on this watch. */
export function verifiedPrivateOffer(groupId: string, offer: Record<string, unknown> | null | undefined): boolean {
  const methods = offer?.methods
  return offer?.private === true && offer.partial === undefined && offer.next === undefined &&
    (offer.groupId === undefined || offer.groupId === groupId) &&
    Array.isArray(methods) && methods.every(key => typeof key === 'string') &&
    new Set(methods).size === methods.length &&
    operations.every(key => methods.includes(key))
}

export function publicationCapabilities(caps: readonly string[]): boolean {
  return privateCapabilities(caps) && publicationMethods.every(key => caps.includes(key))
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function hex(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

// nativePublication pins the signed fence and validates message contents. The pipe
// also checks the Group and derived operation before queueing any private bytes.
function publicationInput(op: PublicationOp, input: unknown, groupId: string) {
  if (!object(input)) return false
  if (op === 'groups.owner.publication.commit') {
    const { fence, message } = input
    if (!object(fence) || fence.group !== groupId || !object(message) ||
        typeof fence.requestId !== 'string' || !fence.requestId ||
        typeof fence.step !== 'string' || !fence.step ||
        !object(fence.route) || fence.route.do !== 'go' ||
        typeof message.kind !== 'string' || !['answer', 'pass', 'result'].includes(message.kind)) return false
    const key = (kind: string) => digest(['group-ability', groupId, fence.requestId, fence.step, kind])
    return input.opId === key(message.kind) && input.commitment === digest({ fence, message }) &&
      (message.kind === 'pass' ? Object.keys(input).length === 4 :
        input.legacyOpId === key('reply') && Object.keys(input).length === 5)
  }
  if (input.groupId !== groupId) return false
  if (op === 'groups.owner.publication.lookup') return hex(input.opId) && Object.keys(input).length === 2
  if (!hex(input.id)) return false
  if (op === 'groups.owner.journal.read') return Object.keys(input).length === 2
  const { expected, next } = input
  if (!object(next) || !hex(next.digest) || typeof next.attempt !== 'string' || !next.attempt.trim()) return false
  if (!Object.hasOwn(input, 'expected')) return Object.keys(input).length === 3 && Object.keys(next).length === 2
  return Object.keys(input).length === 4 && object(expected) && Object.keys(expected).length === 2 &&
    expected.digest === next.digest && expected.attempt === next.attempt &&
    Object.keys(next).length === 3 && typeof next.eventId === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(next.eventId)
}

function refuse(code = 'cannot_check'): never {
  throw new DomainRpcError(code, 'Private Group unavailable')
}

function allowed(op: Operation, input: unknown, groupId: string) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.getOwnPropertyDescriptor(input, 'groupId')?.value !== groupId) return false
  if (op === 'groups.private.channels') return Reflect.ownKeys(input).length === 1
  if (op === 'groups.private.status') {
    const id = Object.getOwnPropertyDescriptor(input, 'opId')?.value
    return Reflect.ownKeys(input).length === 2 && typeof id === 'string' && /^[a-zA-Z0-9_:.-]{1,128}$/.test(id)
  }
  return validPermissionInput(op, input)
}

// Check the envelope and its binding here. The request and card adapters validate
// all nested fields before projecting anything to a window.
function filteredReply(op: FilteredOp, input: Record<string, unknown>, result: Record<string, unknown> | null) {
  if (!result) return false
  const keys = Object.keys(result)
  if (op === 'groups.requests.list') {
    const rows = result.requests
    return keys.length === 1 && Array.isArray(rows) && rows.every(row =>
      row && row.groupId === input.groupId && row.channelId === input.channelId &&
      row.conversationId === input.conversationId && typeof row.requestId === 'string') &&
      new Set(rows.map(row => row.requestId)).size === rows.length
  }
  if (op.startsWith('groups.requests.')) return keys.length === 0
  if (op === 'groups.approvals.list')
    return keys.length === 2 && Array.isArray(result.cards) && Array.isArray(result.agreements)
  return typeof result.approvalId === 'string' && !!result.approvalId &&
    (op === 'groups.approvals.revise' || result.approvalId === input.approvalId) &&
    keys.every(key => [
      'groupId', 'channelId', 'approvalId', 'conversationId', 'botId', 'botName', 'messageId', 'askerId',
      'askerName', 'question', 'state', 'nothing', 'text', 'files', 'audience', 'digest', 'changed',
      'expires', 'sentAs', 'until', 'canToday'
    ].includes(key))
}

function filteredSession(methods: readonly FilteredOp[], lifetime: AbortSignal, dispatch: Dispatch,
  revoke: () => void, groupId?: string, approvalsUncapped?: () => boolean) {
  const granted = Object.freeze([...methods])
  return {
    lifetime, methods: granted,
    async call(method: string, input: unknown, signal: AbortSignal) {
      const op = granted.find(key => key === method)
      const uncapped = op === 'groups.approvals.revise' ? { approvals: approvalsUncapped?.() === true } : undefined
      if (!op || !validPermissionInput(op, input, uncapped) ||
          (groupId !== undefined && (!('groupId' in input) || input.groupId !== groupId))) refuse('access_denied')
      const live = AbortSignal.any([lifetime, signal])
      if (live.aborted) refuse()
      const copy = structuredClone(input)
      try {
        const result = await dispatch(op, approvalDispatchInput(op, copy), live)
        if (live.aborted || !filteredReply(op, copy, result)) refuse()
        return result
      } catch (error) {
        if (!live.aborted && !(error instanceof DomainRpcError && ['busy', 'id_conflict', 'invalid_request', 'approval_void', 'expired', 'limit'].includes(error.code)))
          revoke()
        throw error
      }
    }
  }
}

/** One instance per profile. GroupService owns the native watch and checks its identity.
 * A fresh per-Group offer is required even when another window already holds the watch. */
export class PrivateSessions {
  constructor(private readonly revokeOwner?: (groupId?: string) => void) {}
  private readonly readers = new Map<string, Reader>()
  private readonly publishers = new Map<string, AbortController>()
  private readonly requests = new Map<string, { controller: AbortController; methods?: readonly (typeof requestOps[number])[] }>()
  private approvals?: AbortController
  private approvalReader = false
  private readonly listeners = new Set<Listener>()

  subscribe(tell: Listener) {
    this.listeners.add(tell)
    return () => { this.listeners.delete(tell) }
  }

  invalidate(groupId: string, reason?: DomainRpcError) {
    this.invalidatePublication(groupId)
    this.revokeOwner?.(groupId)
    this.invalidateRequests(groupId)
    // A Group revision invalidates any in-flight profile snapshot, but the signed-in
    // profile still receives future card wakes without an open Group.
    this.invalidateApprovals(true)
    const reader = this.readers.get(groupId)
    if (!reader) return
    this.readers.delete(groupId)
    reader.controller.abort(reason)
    if (reader.verified) {
      this.notify(groupId)
      this.notify(groupId, undefined, undefined, 'rights')
    }
  }

  permissionsChanged(groupId: string, what: 'roles' | 'rights') {
    const notified = this.readers.get(groupId)?.verified
    this.invalidate(groupId)
    if (!notified || what === 'roles') this.notify(groupId, undefined, undefined, what)
  }

  private notify(groupId: string, channelId?: string, conversationId?: string, what: GroupPermissionEvent['what'] = 'private') {
    for (const tell of this.listeners) {
      try {
        tell({
          groupId, reason: 'permissions', what,
          ...(channelId && { channelId }), ...(conversationId && { conversationId })
        })
      } catch {
        // A closing window cannot prevent another reader's invalidation.
      }
    }
  }

  clear() {
    this.revokeOwner?.()
    for (const id of [...this.publishers.keys()]) this.invalidatePublication(id)
    this.invalidateApprovals()
    for (const id of [...this.requests.keys()]) this.invalidateRequests(id)
    for (const id of [...this.readers.keys()]) this.invalidate(id)
  }

  invalidatePublication(groupId: string) {
    const controller = this.publishers.get(groupId)
    this.publishers.delete(groupId)
    controller?.abort()
  }

  async publication(groupId: string, signal: AbortSignal | undefined, dispatch: PublicationDispatch) {
    const controller = this.publishers.get(groupId) ?? new AbortController()
    this.publishers.set(groupId, controller)
    const lifetime = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
    const revoke = () => {
      if (this.publishers.get(groupId) === controller) this.invalidatePublication(groupId)
    }
    try {
      const offer = await dispatch('groups.features', { groupId }, lifetime)
      if (lifetime.aborted) return
      if (!object(offer) || Object.keys(offer).some(key => !['methods', 'private', 'groupId', 'ownerTools'].includes(key)) ||
          (offer.ownerTools !== undefined && typeof offer.ownerTools !== 'boolean') ||
          (offer.groupId !== undefined && offer.groupId !== groupId) ||
          (offer.private !== undefined && typeof offer.private !== 'boolean') ||
          !Array.isArray(offer.methods) || !offer.methods.every(key => typeof key === 'string') ||
          new Set(offer.methods).size !== offer.methods.length || !publicationCapabilities(offer.methods)) {
        revoke()
        return
      }
    } catch {
      if (!signal?.aborted) revoke()
      return
    }
    const methods = Object.freeze([...publicationMethods])
    return {
      lifetime, methods,
      async call(method: string, input: unknown, abort: AbortSignal) {
        const op = methods.find(key => key === method)
        const live = AbortSignal.any([lifetime, abort])
        if (live.aborted || !op) refuse()
        const copy = structuredClone(input)
        if (!publicationInput(op, copy, groupId)) refuse('access_denied')
        try {
          const result = await dispatch(op, copy, live)
          if (live.aborted) refuse()
          return result
        } catch (error) {
          // A lost acknowledgement can be looked up under the same live authority.
          if (!live.aborted && !(error instanceof DomainRpcError &&
              ['busy', 'uncertain', 'id_conflict', 'invalid_request'].includes(error.code))) revoke()
          refuse()
        }
      }
    }
  }

  private invalidateRequests(groupId: string) {
    const reader = this.requests.get(groupId)
    if (!reader) return
    this.requests.delete(groupId)
    reader.controller.abort()
    if (reader.methods?.includes('groups.requests.list')) this.notify(groupId, undefined, undefined, 'requests')
  }

  private invalidateApprovals(keepSubscription = false) {
    const controller = this.approvals
    this.approvals = controller && keepSubscription ? new AbortController() : undefined
    if (!keepSubscription) this.approvalReader = false
    controller?.abort()
  }

  filteredChange(groupId: string, what: 'requests' | 'approvals') {
    if (what === 'requests') return this.invalidateRequests(groupId)
    if (!this.approvals) return
    this.invalidateApprovals(true)
    if (this.approvalReader) this.notify(groupId, undefined, undefined, 'approvals')
  }

  owner(caps: readonly string[], signal: AbortSignal | undefined, dispatch: Dispatch, approvalsUncapped?: () => boolean) {
    const methods = approvalOps.filter(key => caps.includes(key))
    if (!methods.length) return undefined
    this.approvalReader = methods.includes('groups.approvals.list')
    const controller = this.approvals ??= new AbortController()
    const lifetime = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
    return filteredSession(methods, lifetime, dispatch, () => {
      if (this.approvals === controller) this.invalidateApprovals()
    }, undefined, approvalsUncapped)
  }

  async requested(groupId: string, caps: readonly string[], signal: AbortSignal | undefined, dispatch: Dispatch) {
    const reader = this.requests.get(groupId) ?? { controller: new AbortController(), methods: undefined }
    this.requests.set(groupId, reader)
    const { controller } = reader
    const lifetime = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
    const revoke = () => {
      if (this.requests.get(groupId) === reader) this.invalidateRequests(groupId)
    }
    try {
      const reply = await dispatch('groups.features', { groupId }, lifetime)
      const offered = reply?.methods
      if (lifetime.aborted || !Array.isArray(offered) || !offered.every(key => typeof key === 'string') ||
          reply?.partial !== undefined || reply?.next !== undefined ||
          (reply?.groupId !== undefined && reply.groupId !== groupId)) refuse()
      const methods = requestOps.filter(key => caps.includes(key) && offered.includes(key))
      if (!methods.length || reader.methods?.some(key => !methods.includes(key))) {
        revoke()
        return undefined
      }
      reader.methods = methods
      return filteredSession(methods, lifetime, dispatch, revoke, groupId)
    } catch (error) {
      if (!signal?.aborted) revoke()
      throw error
    }
  }

  /** Only called for the current profile's live watch. Re-fetch after a wake, never forward the frame. */
  pushed(groupId: string, event: Record<string, unknown>) {
    const { channelId, conversationId } = event
    if (!this.readers.get(groupId)?.verified ||
        typeof channelId !== 'string' || !/^[a-f0-9]{32}$/.test(channelId) ||
        (conversationId !== undefined && (typeof conversationId !== 'string' || !/^[a-f0-9]{32}$/.test(conversationId))) ||
        Object.keys(event).some(key => !['ev', 'groupId', 'watchId', 'reason', 'what', 'channelId', 'conversationId'].includes(key)))
      return this.invalidate(groupId)
    this.notify(groupId, channelId, conversationId)
  }

  async open(groupId: string, signal: AbortSignal | undefined, dispatch: Dispatch) {
    if (signal?.aborted || !validPermissionInput('groups.features', { groupId })) return undefined
    const reader: Reader = this.readers.get(groupId) ?? { controller: new AbortController(), verified: false }
    this.readers.set(groupId, reader)
    const lifetime = signal ? AbortSignal.any([signal, reader.controller.signal]) : reader.controller.signal
    const revoke = () => {
      if (this.readers.get(groupId) === reader) this.invalidate(groupId)
    }
    try {
      const offer = await dispatch('groups.features', { groupId }, lifetime)
      if (lifetime.aborted) refuse()
      // The native proof and the complete method set must arrive together on
      // this watch. A handover hint alone cannot authorize a private operation.
      if (!verifiedPrivateOffer(groupId, offer)) {
        revoke()
        return undefined
      }
      reader.verified = true
    } catch {
      if (!signal?.aborted || !reader.verified) revoke()
      refuse()
    }
    const call = async (method: string, input: unknown, abort: AbortSignal) => {
      const op = operations.find(key => key === method)
      if (!op || !allowed(op, input, groupId)) refuse('access_denied')
      const live = AbortSignal.any([lifetime, abort])
      if (live.aborted) refuse()
      try {
        const result = await dispatch(op, structuredClone(input), live)
        if (live.aborted) refuse()
        return result
      } catch (error) {
        // Only the refusal that revoked this reader can survive its own abort.
        if (live.aborted && (abort.aborted || signal?.aborted || !(error instanceof DomainRpcError) || live.reason !== error)) refuse()
        if (error instanceof DomainRpcError &&
            ['cannot_check', 'access_denied', 'stale_revision', 'readers_changed', 'owner_changed', 'trust_failed',
              'reset_required', 'update_required', 'unsupported', 'pass_required', 'stale_generation'].includes(error.code)) revoke()
        throw error
      }
    }
    return { lifetime, call }
  }
}
