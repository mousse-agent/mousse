import type { GroupPermissionEvent } from '../../../shared/groupPermissions'
import { GroupApprovals, type ApprovalPorts, type DraftContext, type OwnerRecord } from '../approvals'
import { checkReaders, fail, type Selection } from '../approvals/ownerStream'
import { receiptHandlers, type ReceiptAccess, type VerifiedOwnerReceipt } from '../receipts'
import type { GroupPermissionHandlers, GroupPermissionSource } from '../registerPermissions'
import { requestHandlers, type RequestSource, type RequestWrite } from '../requests'

import { reader, verified, sameReader, type OwnerSession } from './ownerSession'
export type { OwnerSession } from './ownerSession'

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

function groupHandlers(runtime: OwnerRuntime, session: OwnerSession, profile: OwnerSession, signal: AbortSignal): GroupPermissionHandlers {
  const { call, lifetime } = reader(runtime, session, signal, profile)
  const { profileId, groupId, actor } = session
  const receipts = receiptHandlers(profileId, {
    async current(query, abort) {
      if (query.groupId !== groupId) fail()
      const access = await call<ReceiptAccess>('access', query, abort)
      if (actor && (access?.viewer !== actor.stay ||
          !access.state.members.some(member => member.stay === actor.stay && member.memberId === actor.memberId))) fail()
      return access
    },
    records(query, epoch, abort) {
      if (query.groupId !== groupId) fail()
      return call<VerifiedOwnerReceipt[]>('receipts', { ...query, epoch }, abort)
    }
  })
  if (!actor?.stay || !actor.memberId || actor.memberId !== session.ownerId) return receipts
  const requests = requestHandlers({
    actor,
    now: () => session.now(),
    async current(query, abort) {
      if (query.groupId !== groupId) fail()
      type Snapshot = NonNullable<Awaited<ReturnType<RequestSource['current']>>>
      const snapshot = await call<Omit<Snapshot, 'lifetime'> & { lifetime?: AbortSignal }>('requests', query, abort)
      if (!snapshot) fail()
      const { lifetime: proof, ...projection } = snapshot
      return { ...structuredClone(projection), lifetime: proof ? AbortSignal.any([lifetime, proof]) : lifetime }
    },
    commit(write, abort) {
      return call<RequestWrite | undefined>('commit', write, abort, () => {
        if (write.operation.input.groupId !== groupId || write.actor.memberId !== actor.memberId ||
            write.actor.stay !== actor.stay) fail()
        if (write.decision.kind === 'confirm') {
          const now = session.now()
          if (!Number.isSafeInteger(now) || now < 0 || now >= write.decision.expires) fail()
        }
      })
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
    if (!live || live.ownerId !== ownerId || (prior && !sameReader(prior, live))) fail()
    // Keep the original cancellation signal even if a later verification returns a fresh handle.
    if (!prior) groups.set(groupId, live)
    return prior ?? live
  }
  async function bound(context: DraftContext, loaded?: OwnerSession) {
    checkReaders(context)
    const live = loaded ?? await group(context.groupId)
    const index = context.audience.readers.findIndex(r => r.memberId === ownerId)
    if (context.ownerId !== ownerId || index < 0 || (live.actor &&
        (live.actor.memberId !== ownerId || live.actor.stay !== context.stays[index]))) fail()
    return live
  }
  const service = new GroupApprovals({
    ownerId,
    now: () => session.now(),
    stream: {
      async load() {
        const rows = await call<OwnerRecord[]>('load', {})
        for (const row of rows) await bound(row.context, groups.get(row.context.groupId))
        return rows
      },
      async append(row) {
        const live = await bound(row.context)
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
      if (typeof context !== 'string') await bound(context)
      return context
    },
    async isolatedDraft(context, selection) {
      const live = await bound(context)
      await check()
      const active = AbortSignal.any([lifetime, live.lifetime])
      if (active.aborted) fail()
      return runtime.isolatedDraft(context, selection, active)
    },
    lookup: id => call('lookup', { id }),
    async publish(delivery) {
      const live = await bound(delivery.context)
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
        ...(groupId ? groupHandlers(runtime, session, profile, lifetime) : {}),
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
