import type { GroupPermissionEvent } from '../../../shared/groupPermissions'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { validPermissionInput } from '../validation'

// Neither the channel audience nor the owner's draft stream is a private conversation operation.
const operations = [
  'groups.private.channels', 'groups.private.status', 'groups.private.preview', 'groups.private.list',
  'groups.private.open', 'groups.private.history', 'groups.private.start', 'groups.private.send', 'groups.private.people'
] as const
type Operation = typeof operations[number]
export type PrivateOp = Operation | 'groups.features' | 'groups.private.watch'
type Dispatch = (op: PrivateOp, input: unknown, signal: AbortSignal) => Promise<Record<string, unknown> | null>
type Listener = (event: GroupPermissionEvent) => void
type Reader = { controller: AbortController; watchId?: string; starting?: Promise<void> }

export function privateCapabilities(caps: readonly string[]): boolean {
  return ['groups.features', 'groups.private.verified', 'groups.private.watch', ...operations].every(key => caps.includes(key))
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

/** One instance per profile. Keep only a cancellation handle and a native watch identity.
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
    if (!reader.watchId) return
    for (const tell of this.listeners) {
      try {
        tell({ groupId, reason: 'permissions', what: 'private' })
      } catch {
        // A closing window cannot prevent another reader's invalidation.
      }
    }
  }

  clear() {
    for (const id of [...this.readers.keys()]) this.invalidate(id)
  }

  pushed(event: Record<string, unknown>) {
    if (event.ev !== 'groups.private.changed') return false
    const { groupId, watchId } = event
    if (typeof groupId !== 'string' || typeof watchId !== 'string' ||
        (event.reason !== 'changed' && event.reason !== 'ended')) {
      this.clear()
      return true
    }
    const reader = this.readers.get(groupId)
    // A change in the same pipe batch as the acknowledgement precedes its promise continuation.
    if (reader && (!reader.watchId || reader.watchId === watchId)) this.invalidate(groupId)
    return true
  }

  async open(groupId: string, signal: AbortSignal | undefined, dispatch: Dispatch) {
    const reader: Reader = this.readers.get(groupId) ?? { controller: new AbortController() }
    this.readers.set(groupId, reader)
    const lifetime = signal ? AbortSignal.any([signal, reader.controller.signal]) : reader.controller.signal
    const revoke = () => {
      if (this.readers.get(groupId) === reader) this.invalidate(groupId)
    }
    try {
      const offer = await dispatch('groups.features', { groupId }, lifetime)
      if (lifetime.aborted) refuse()
      const methods = offer?.methods
      if (!Array.isArray(methods) || !methods.every(key => typeof key === 'string') ||
          ![...operations, 'groups.private.watch'].every(key => methods.includes(key))) {
        revoke()
        return undefined
      }
      if (!reader.watchId) {
        reader.starting ??= dispatch('groups.private.watch', { groupId }, lifetime).then(ack => {
          if (lifetime.aborted || ack?.groupId !== groupId || ack.verified !== true ||
              typeof ack.watchId !== 'string' || !/^[A-Za-z0-9_:.-]{1,128}$/.test(ack.watchId)) refuse()
          reader.watchId = ack.watchId
        })
        await reader.starting
        reader.starting = undefined
      }
      if (lifetime.aborted) refuse()
    } catch (error) {
      if (!signal?.aborted || !reader.watchId) revoke()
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
