import type { RequestSource } from '../requests'
import { fail } from '../approvals/ownerStream'
import type { OwnerRuntime } from './owner'

/** Trusted local endpoint only. It authenticates and decrypts the reader's projection
 * before returning it, and checks epoch, authority and predecessor atomically on writes.
 * Its lifetime ends on any loss of access, even if the same person later rejoins. */
export interface OwnerSession {
  profileId: string
  ownerId: string
  groupId?: string
  actor?: RequestSource['actor']
  epoch: string
  lifetime: AbortSignal
  now(): number
  call(method: string, input: unknown, signal: AbortSignal): Promise<unknown>
}

export async function verified(runtime: OwnerRuntime, profileId: string, groupId?: string, signal?: AbortSignal) {
  if (!profileId || groupId === '' || signal?.aborted) return
  const session = await runtime.verify(profileId, groupId, signal).catch(() => undefined)
  if (!session || signal?.aborted || !session.lifetime || session.lifetime.aborted || !session.epoch || !session.ownerId ||
      (session.actor && (!session.actor.stay || !session.actor.memberId)) ||
      session.profileId !== profileId || session.groupId !== groupId) return
  return {
    profileId, groupId, ownerId: session.ownerId, lifetime: session.lifetime, epoch: session.epoch,
    actor: structuredClone(session.actor), call: session.call.bind(session), now: session.now.bind(session)
  }
}

export function sameReader(pinned: OwnerSession, live: OwnerSession) {
  return !pinned.lifetime.aborted && !live.lifetime.aborted &&
    pinned.profileId === live.profileId && pinned.groupId === live.groupId &&
    pinned.ownerId === live.ownerId && pinned.epoch === live.epoch &&
    pinned.actor?.stay === live.actor?.stay && pinned.actor?.memberId === live.actor?.memberId
}

/** Pin the login and membership stay across every await, including the final
 * delivery to the window. A new login never inherits a pending operation. */
export function reader(runtime: OwnerRuntime, session: OwnerSession, signal?: AbortSignal, profile?: OwnerSession) {
  const { profileId, groupId } = session
  const lifetime = signal ? AbortSignal.any([session.lifetime, signal]) : session.lifetime
  async function check() {
    const [live, login] = await Promise.all([
      verified(runtime, profileId, groupId, lifetime),
      profile && verified(runtime, profileId, undefined, lifetime)
    ])
    if (!live || !sameReader(session, live) || (profile && (!login || !sameReader(profile, login)))) fail()
  }
  async function call<T>(method: string, input: unknown, abort?: AbortSignal, beforeDispatch?: () => void): Promise<T> {
    const active = abort ? AbortSignal.any([lifetime, abort]) : lifetime
    await check()
    if (active.aborted) fail()
    beforeDispatch?.()
    const result = await session.call('groups.owner.' + method, input, active).catch(() => fail())
    await check()
    if (active.aborted) fail()
    return result as T
  }
  return { check, call, lifetime }
}
