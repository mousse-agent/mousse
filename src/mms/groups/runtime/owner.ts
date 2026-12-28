import type { GroupPermissionEvent } from '../../../shared/groupPermissions'
import { GroupApprovals, type ApprovalPorts, type DraftContext, type OwnerRecord } from '../approvals'
import { fail, type Selection } from '../approvals/ownerStream'
import { receiptHandlers, type ReceiptAccess, type VerifiedOwnerReceipt } from '../receipts'
import type { GroupPermissionHandlers, GroupPermissionSource } from '../registerPermissions'
import { requestHandlers, type RequestSource, type RequestWrite } from '../requests'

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

export interface OwnerRuntime {
  /** Return nothing unless the sealed stream, isolation and all prerequisite
   * privacy gates are verified for this profile and the requested Group. */
  verify(profileId: string, groupId?: string, signal?: AbortSignal): Promise<OwnerSession | undefined>
  subscribe(profileId: string, wake: (event: GroupPermissionEvent) => void): () => void
  isolatedDraft(context: DraftContext, selection: Selection, signal: AbortSignal): ReturnType<ApprovalPorts['isolatedDraft']>
}

const methods = [
  'groups.approvals.list', 'groups.approvals.decide', 'groups.approvals.revise', 'groups.approvals.end',
  'groups.requests.list', 'groups.requests.confirm', 'groups.requests.cancel', 'groups.requests.mine',
  'groups.receipts.list'
] as const

async function verified(runtime: OwnerRuntime, profileId: string, groupId?: string, signal?: AbortSignal) {
  if (!profileId || groupId === '' || signal?.aborted) return
  const session = await runtime.verify(profileId, groupId, signal).catch(() => undefined)
  if (!session || signal?.aborted || session.lifetime.aborted || !session.epoch || !session.ownerId ||
      session.profileId !== profileId || session.groupId !== groupId) return
  return {
    profileId, groupId, ownerId: session.ownerId, lifetime: session.lifetime, epoch: session.epoch,
    actor: structuredClone(session.actor), call: session.call.bind(session), now: session.now.bind(session)
  }
}

/** Pin the login and membership stay across every await, including the final
 * delivery to the window. A new login never inherits a pending operation. */
function reader(runtime: OwnerRuntime, session: OwnerSession, signal?: AbortSignal) {
  const { profileId, groupId, ownerId, epoch, actor } = session
  const lifetime = signal ? AbortSignal.any([session.lifetime, signal]) : session.lifetime
  async function check() {
    const live = await verified(runtime, profileId, groupId, lifetime)
    if (!live || live.ownerId !== ownerId || live.epoch !== epoch ||
        live.actor?.stay !== actor?.stay || live.actor?.memberId !== actor?.memberId) fail()
  }
  async function call<T>(method: string, input: unknown, abort?: AbortSignal): Promise<T> {
    const active = abort ? AbortSignal.any([lifetime, abort]) : lifetime
    await check()
    if (active.aborted) fail()
    const result = await session.call('groups.owner.' + method, input, active).catch(() => fail())
    await check()
    if (active.aborted) fail()
    return result as T
  }
  return { check, call, lifetime }
}

function groupHandlers(runtime: OwnerRuntime, session: OwnerSession, signal?: AbortSignal): GroupPermissionHandlers {
  const { call, lifetime } = reader(runtime, session, signal)
  const { profileId, groupId, actor } = session
  const receipts = receiptHandlers(profileId, {
    current(query, abort) {
      if (query.groupId !== groupId) fail()
      return call<ReceiptAccess>('access', query, abort)
    },
    records(query, epoch, abort) {
      if (query.groupId !== groupId) fail()
      return call<VerifiedOwnerReceipt[]>('receipts', { ...query, epoch }, abort)
    }
  })
  if (!actor?.stay || !actor.memberId) return receipts
  const requests = requestHandlers({
    actor,
    now: () => session.now(),
    async current(query, abort) {
      if (query.groupId !== groupId) fail()
      type Snapshot = NonNullable<Awaited<ReturnType<RequestSource['current']>>>
      const snapshot = await call<Omit<Snapshot, 'lifetime'>>('requests', query, abort)
      return { ...snapshot, lifetime }
    },
    commit(write, abort) {
      return call<RequestWrite | undefined>('commit', write, abort)
    }
  })
  return { ...receipts, ...requests }
}

function approvals(runtime: OwnerRuntime, session: OwnerSession, signal?: AbortSignal) {
  const { ownerId, profileId } = session
  const { call, check, lifetime } = reader(runtime, session, signal)
  const groups = new Map<string, OwnerSession>()
  async function group(groupId: string) {
    if (!groupId) fail()
    const live = await verified(runtime, profileId, groupId, lifetime)
    const prior = groups.get(groupId)
    if (!live || live.ownerId !== ownerId || prior?.lifetime.aborted || (prior && prior.epoch !== live.epoch)) fail()
    groups.set(groupId, live)
    return live
  }
  const service = new GroupApprovals({
    ownerId,
    now: () => session.now(),
    stream: {
      async load() {
        const rows = await call<OwnerRecord[]>('load', {})
        for (const id of new Set(rows.map(row => row.context.groupId))) await group(id)
        return rows
      },
      async append(row) {
        const live = await group(row.context.groupId)
        return await call('append', row, live.lifetime) === true
      }
    },
    async agreements() {
      const agreements = await call<Awaited<ReturnType<ApprovalPorts['agreements']>>>('agreements', {})
      for (const id of new Set(agreements.map(a => a.groupId))) await group(id)
      return agreements
    },
    async current(requestId, selection, repeat) {
      const context = await call<DraftContext | 'hold' | 'denied'>('current', { requestId, selection, repeat })
      if (typeof context !== 'string') await group(context.groupId)
      return context
    },
    async isolatedDraft(context, selection) {
      const live = await group(context.groupId)
      await check()
      const active = AbortSignal.any([lifetime, live.lifetime])
      if (active.aborted) fail()
      return runtime.isolatedDraft(context, selection, active)
    },
    lookup: id => call('lookup', { id }),
    async publish(delivery) {
      const live = await group(delivery.context.groupId)
      const files = delivery.files.map(({ name, bytes }) => ({ name, base64: Buffer.from(bytes).toString('base64') }))
      return call('publish', { ...delivery, files }, live.lifetime)
    }
  })
  return async <T>(run: (service: GroupApprovals) => Promise<T>) => {
    await check()
    const result = await run(service)
    for (const id of groups.keys()) await group(id)
    await check()
    for (const live of groups.values()) if (live.lifetime.aborted) fail()
    return result
  }
}

export function ownerSource(runtime: OwnerRuntime) {
  async function internal<T>(profileId: string, signal: AbortSignal | undefined, run: (service: GroupApprovals) => Promise<T>) {
    const session = await verified(runtime, profileId, undefined, signal) ?? fail()
    return approvals(runtime, session, signal)(run)
  }

  const source: GroupPermissionSource = {
    methods,
    async available(profileId, signal) {
      return await verified(runtime, profileId, undefined, signal) ? methods : []
    },
    async resolve(profileId, groupId, signal) {
      const session = await verified(runtime, profileId, groupId, signal)
      if (!session) return {}
      // Feature discovery is per Group. Actual card calls always resolve again
      // without a Group and only use the owner's private stream.
      const profile = groupId ? await verified(runtime, profileId, undefined, signal) : session
      if (!profile || profile.ownerId !== session.ownerId || session.lifetime.aborted) return {}
      const signals = [session.lifetime, profile.lifetime]
      if (signal) signals.push(signal)
      const lifetime = AbortSignal.any(signals)
      const run = (abort?: AbortSignal) => approvals(runtime, profile,
        abort ? AbortSignal.any([lifetime, abort]) : lifetime)
      return {
        ...(groupId ? groupHandlers(runtime, session, lifetime) : {}),
        'groups.approvals.list': (_, abort) => run(abort)(service => service.list()),
        'groups.approvals.decide': (input, abort) => run(abort)(service => service.decide(input)),
        'groups.approvals.revise': (input, abort) => run(abort)(service => service.revise(input)),
        'groups.approvals.end': (input, abort) => run(abort)(service => service.end(input))
      }
    },
    subscribe(profileId, tell) {
      const stop = new AbortController()
      const unsubscribe = runtime.subscribe(profileId, ({ groupId, what }) => {
        if (!groupId || (what !== 'approvals' && what !== 'requests')) return
        void Promise.all([
          verified(runtime, profileId, undefined, stop.signal),
          verified(runtime, profileId, groupId, stop.signal)
        ]).then(([profile, session]) => {
          if (session && profile && profile.ownerId === session.ownerId &&
              !profile.lifetime.aborted && !session.lifetime.aborted && !stop.signal.aborted) {
            tell({ groupId, what, reason: 'permissions' })
          }
        })
      })
      return () => {
        stop.abort()
        unsubscribe()
      }
    }
  }
  return {
    ...source,
    propose: (profileId: string, requestId: string, signal?: AbortSignal) =>
      internal(profileId, signal, service => service.propose(requestId)),
    repeat: (profileId: string, approvalId: string, requestId: string, signal?: AbortSignal) =>
      internal(profileId, signal, service => service.repeat(approvalId, requestId)),
    resume: (profileId: string, signal?: AbortSignal) =>
      internal(profileId, signal, service => service.recover())
  }
}
