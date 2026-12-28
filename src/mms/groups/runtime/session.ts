import type { GroupPermissionEvent } from '../../../shared/groupPermissions'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { validPermissionInput } from '../validation'

// Neither the channel audience nor the owner's draft stream is a private conversation operation.
const operations = [
  'groups.private.channels', 'groups.private.status', 'groups.private.preview', 'groups.private.list',
  'groups.private.open', 'groups.private.history', 'groups.private.start', 'groups.private.send', 'groups.private.people'
] as const
type Operation = typeof operations[number]
export type PrivateOp = Operation | 'groups.features'
type Dispatch = (op: PrivateOp, input: unknown, signal: AbortSignal) => Promise<Record<string, unknown> | null>
type Listener = (event: GroupPermissionEvent) => void
type Reader = { controller: AbortController; verified: boolean }

export function privateCapabilities(caps: readonly string[]): boolean {
  return ['groups.features', ...operations].every(key => caps.includes(key))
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

/** One instance per profile. GroupService owns the native watch and checks its identity.
 * A fresh per-Group offer is required even when another window already holds the watch. */
export class PrivateSessions {
  private readonly readers = new Map<string, Reader>()
  private readonly listeners = new Set<Listener>()

  subscribe(tell: Listener) {
    this.listeners.add(tell)
    return () => { this.listeners.delete(tell) }
  }

  invalidate(groupId: string) {
    const reader = this.readers.get(groupId)
    if (!reader) return
    this.readers.delete(groupId)
    reader.controller.abort()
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
    for (const id of [...this.readers.keys()]) this.invalidate(id)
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
    const reader: Reader = this.readers.get(groupId) ?? { controller: new AbortController(), verified: false }
    this.readers.set(groupId, reader)
    const lifetime = signal ? AbortSignal.any([signal, reader.controller.signal]) : reader.controller.signal
    const revoke = () => {
      if (this.readers.get(groupId) === reader) this.invalidate(groupId)
    }
    try {
      const offer = await dispatch('groups.features', { groupId }, lifetime)
      if (lifetime.aborted) refuse()
      const methods = offer?.methods
      // Native offers these only after the private-v0 echo for this Group, behind the
      // sealed client and keeper/witness gates. Every release still requires native confirmation.
      if (!Array.isArray(methods) || !methods.every(key => typeof key === 'string') ||
          !operations.every(key => methods.includes(key))) {
        revoke()
        return undefined
      }
      reader.verified = true
    } catch (error) {
      if (!signal?.aborted || !reader.verified) revoke()
      throw error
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
        if (!live.aborted && error instanceof DomainRpcError &&
            ['cannot_check', 'access_denied', 'stale_revision', 'readers_changed', 'trust_failed',
              'reset_required', 'update_required', 'unsupported', 'pass_required', 'stale_generation'].includes(error.code)) revoke()
        throw error
      }
    }
    return { lifetime, call }
  }
}
