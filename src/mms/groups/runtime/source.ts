import type { GroupPermissionMethod } from '../../../shared/groupPermissions'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { GroupService } from '../GroupService'
import type { GroupPermissionSource, ReadRenewal, ResolvedPermissions } from '../registerPermissions'
import { privateMethods, privateRuntime } from './private'
import { createRoleHandlers, type RoleRuntime } from './roles'
import { privateCapabilities } from './session'
import { approvalMethods, approvalHandlers } from './nativeApprovals'
import { requestMethods, nativeRequestHandlers } from './nativeRequests'
import { calendarMethods } from './calendarSettings'
import { personalManagement, personalMethods } from './personalManagement'
import { reviewMethods } from './phoneReviews'
import { nativeRecords, recordMethods } from './nativeRecords'

const roleMethods = ['groups.roles.list', 'groups.roles.save', 'groups.roles.remove', 'groups.rights.read', 'groups.rights.save'] as const
const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)

export function groupPermissionSource(profile: (id: string) => Promise<GroupService>): GroupPermissionSource {
  async function service(id: string, signal?: AbortSignal) {
    const groups = await profile(id)
    if (groups.profileId !== id || signal?.aborted) throw new DomainRpcError('unavailable', 'Group profile changed')
    return groups
  }
  return {
    methods: [...roleMethods, ...privateMethods, ...approvalMethods, ...requestMethods, ...calendarMethods, ...personalMethods, ...reviewMethods, ...recordMethods],
    subscribe(id, tell) {
      // The window can close before its profile has finished opening.
      let closed = false
      let unsubscribe: (() => void) | undefined
      void service(id).then(groups => {
        if (closed) return
        const stop = groups.subscribePrivate(({ groupId, reason, what, channelId, conversationId }) => {
          if (closed || groups.profileId !== id || reason !== 'permissions' || !validId(groupId)) return
          if (what === 'rights' || what === 'roles' || what === 'requests' || what === 'approvals' || what === 'phone') {
            tell({ groupId, reason, what })
            return
          }
          if (what !== 'private') return
          // Only the reader's verified event carries a location. Never fill one
          // in from an earlier event when the service invalidates a session.
          const located = validId(channelId) && (conversationId === undefined || validId(conversationId))
          tell({
            groupId, reason, what,
            ...(located ? { channelId } : {}),
            ...(located && conversationId ? { conversationId } : {})
          })
        })
        if (closed) stop()
        else unsubscribe = stop
      }).catch(() => {
        // A closed or replaced profile cannot supply notifications.
      })
      return () => {
        if (closed) return
        closed = true
        unsubscribe?.()
      }
    },
    async available(id, signal) {
      const groups = await service(id, signal)
      const caps = await groups.listed()
      if (signal?.aborted) return []
      const approvals = approvalMethods.filter(key => caps.includes(key))
      if (!caps.includes('groups.features')) return approvals
      const roles = caps.includes('groups.roles') && caps.includes('groups.roles.list')
      const rights = caps.includes('groups.rights.answer') && caps.includes('groups.bots.reply.checked') && caps.includes('groups.rights.read')
      const offered = [
        ...approvals,
        ...(groups.phoneReviews?.active() ? reviewMethods : []),
        ...(rights && caps.includes('groups.owner.tools.observe') && groups.hasCalendarOwner() ? calendarMethods : []),
        ...requestMethods.filter(key => caps.includes(key)),
        ...roleMethods.filter(key => caps.includes(key) && (key.startsWith('groups.roles.') ? roles : rights))
      ]
      if (!privateCapabilities(caps)) return offered
      // private-v0 stores drafts on this device. Only an owner stream can offer sync.
      return [...offered, ...privateMethods, ...(rights ? [...personalMethods, ...recordMethods].filter(key => caps.includes(key)) : [])]
    },
    async resolve(id, groupId, signal) {
      return resolveWith(id, groupId, signal, { allowRenew: true })
    }
  }

  type Session = NonNullable<Awaited<ReturnType<GroupService['permissionSession']>>>
  async function resolveWith(
    id: string,
    groupId: string | undefined,
    signal: AbortSignal | undefined,
    opts: { allowRenew: boolean; watch?: object; ownerKey?: string; deadline?: number; nextSession?: Session }
  ): Promise<ResolvedPermissions> {
    const { allowRenew } = opts
    let renewDeadline = opts.deadline
    const groups = await service(id, signal)
    if (!groupId) {
      const owner = await groups.approvalSession(signal)
      return { ...groups.phoneReviews?.handlers, ...(owner && !owner.lifetime.aborted ? approvalHandlers(owner, () => groups.anyApprovalsUncapped()) : {}) }
    }
    const makeReadRenewal = (
      watch: object,
      ended: (method: GroupPermissionMethod) => boolean,
      requireOwnerKey?: string,
      error?: DomainRpcError
    ): ReadRenewal => ({
      ended,
      ...(error ? { error } : {}),
      async renew(method, abort) {
        if (abort?.aborted) return undefined
        renewDeadline ??= Date.now() + 10_000
        const remaining = renewDeadline - Date.now()
        if (remaining <= 0) return undefined
        if (!await groups.watchReady(groupId, watch, abort, remaining)) return undefined
        if (abort?.aborted || groups.profileId !== id) return undefined
        const next = await groups.permissionSession(groupId, abort).catch(() => undefined)
        if (!next?.watch || next.watch !== watch || !next.still()) return undefined
        if (method === 'groups.private.list' && next.privateVerified !== true) return undefined
        if (requireOwnerKey !== undefined && (!next.rights || next.privateVerified !== true)) return undefined
        if (method === 'groups.rights.read' && (!next.rights || !next.methods.includes(method))) return undefined
        if (method === 'groups.personal.list' && !next.personal.includes(method)) return undefined
        if (method === 'groups.roles.list' && !next.methods.includes(method)) return undefined
        return resolveWith(id, groupId, abort, { allowRenew: false, watch, ownerKey: requireOwnerKey, deadline: renewDeadline, nextSession: next })
      }
    })
    const beforeWatch = allowRenew && !opts.nextSession ? groups.activeWatch(groupId) : undefined
    let session: Session | undefined
    try {
      session = opts.nextSession ?? await groups.permissionSession(groupId, signal)
    } catch (error) {
      // Only treat permissionSession's unavailable throw as renewal evidence while the
      // same watch object is actively renewing or replacing on the active session.
      if (!signal?.aborted && allowRenew && beforeWatch &&
          error instanceof DomainRpcError && error.code === 'unavailable' &&
          groups.isWatchRenewing(groupId, beforeWatch)) {
        return { readRenewal: makeReadRenewal(beforeWatch, () => true, undefined, error) }
      }
      throw error
    }
    if (!session?.still()) {
      if (!allowRenew) throw new DomainRpcError('cannot_check', 'Group permissions could not be confirmed.')
      return !signal?.aborted && session?.watch
        ? { readRenewal: makeReadRenewal(session.watch, () => true, undefined, new DomainRpcError('cannot_check', 'Group permissions could not be confirmed.')) }
        : {}
    }
    if (opts.watch && session.watch !== opts.watch)
      throw new DomainRpcError('cannot_check', 'Group permissions could not be confirmed.')
    // The profile offer alone never authorizes a private call. Bind each
    // resolution to this Group's live proof, including reads after a wake.
    // Any change of the Group ends one that is being opened, though this session holds. Taken for none, private
    // conversations would be gone from the window until its access changes. One change is told in more than one event.
    const { still } = session
    const opened = async <T>(open: () => Promise<T | undefined>) => {
      for (let left = 4; left && !signal?.aborted && still(); left--) {
        const answer = await open().catch(() => 'ended' as const)
        if (answer !== 'ended') return answer
      }
      return undefined
    }
    const [sealed, requests] = await Promise.all([
      opened(() => groups.privateSession(groupId, signal)),
      opened(() => groups.requestSession(groupId, signal))
    ])
    if (signal?.aborted || !session.still()) {
      if (!allowRenew) throw new DomainRpcError('cannot_check', 'Group permissions could not be confirmed.')
      return !signal?.aborted && session.watch
        ? { readRenewal: makeReadRenewal(session.watch, () => true, undefined, new DomainRpcError('cannot_check', 'Group permissions could not be confirmed.')) }
        : {}
    }
    const bound = (session: Session): RoleRuntime => ({
      groupId, ...session,
      async renew(abort) {
        // One change is told in more than one event, and the next can come while this asks.
        for (let left = 4; session.watch && left && !abort?.aborted; left--) {
          const next = await groups.permissionSession(groupId, abort).catch(() => undefined)
          if (!next) continue
          if (next.watch !== session.watch) return undefined
          if (next.still()) return bound(next)
        }
        return undefined
      },
      async current(abort) {
        if (!session.still()) throw new DomainRpcError('unavailable', 'Group session ended')
        const info = await groups.call('groups.info', { groupId }, abort, true)
        const latest = await groups.permissionSession(groupId, abort).catch(() => undefined)
        if (!session.still() || !latest?.still() || info.groupId !== groupId ||
            (session.watchRevision !== undefined && BigInt(info.revision) < BigInt(session.watchRevision)) ||
            session.methods.some(method => !latest.methods.includes(method)))
          throw new DomainRpcError('cannot_check', 'Group permissions changed')
        return { revision: info.revision, role: info.role, botIds: info.bots.filter(bot => !bot.inactive).map(bot => bot.botId) }
      }
    })
    const roles = createRoleHandlers(bound(session))
    let scoped = requests && !requests.lifetime.aborted
      ? { ...roles, ...nativeRequestHandlers(groupId, requests) }
      : roles
    const registered = session.rights && sealed && !sealed.lifetime.aborted ? groups.personalOwner(groupId) : undefined
    const owner = !registered && session.rights && sealed && !sealed.lifetime.aborted && session.personal.length
      ? await groups.liveOwner?.(groupId, session, sealed.lifetime) : undefined
    if (opts.ownerKey !== undefined && (!owner || owner.ownerKey !== opts.ownerKey))
      throw new DomainRpcError('cannot_check', 'Group permissions could not be confirmed.')
    const personal = registered ?? owner?.port
    const watch = session.watch
    if (personal) {
      let renewDeadline: number | undefined
      scoped = personalManagement(id, groupId, personal, scoped, owner && watch ? {
        watch, ownerKey: owner.ownerKey, still: session.still,
        async renew(abort) {
          // Wait for the original watch to finish renewing before capturing the next epoch.
          renewDeadline ??= Date.now() + 10_000
          if (!await groups.watchReady(groupId, watch, abort, renewDeadline - Date.now())) return
          const next = await groups.permissionSession(groupId, abort)
          // A revocation this answer shows ends it, even if the session has ended meanwhile too.
          if (!next?.watch || next.watch !== watch || !next.rights || next.privateVerified !== true ||
              session.personal.some(key => !next.personal.includes(key)) ||
              session.methods.some(key => !next.methods.includes(key))) return
          if (!next.still()) {
            if (abort.aborted) return
            throw new DomainRpcError('withdrawn', 'Group permissions changed')
          }
          // Do not borrow the shared PrivateSessions reader lifetime here: a concurrent
          // groups.private.list invalidation aborts it while next.still() stays true, and
          // adds an extra groups.features round-trip per retry.
          let renewed
          try {
            renewed = await groups.liveOwner(groupId, next, abort)
          } catch (error) {
            if (!abort.aborted && !next.still() &&
                error instanceof DomainRpcError && error.code === 'cannot_check')
              throw new DomainRpcError('withdrawn', 'Group permissions changed')
            throw error
          }
          // Another owner ends it, also when the session ended meanwhile.
          if (renewed && renewed.ownerKey !== owner.ownerKey) return
          if (!next.still()) {
            if (abort.aborted) return
            throw new DomainRpcError('withdrawn', 'Group permissions changed')
          }
          if (!renewed) return
          return { watch: next.watch, ownerKey: renewed.ownerKey, port: renewed.port, still: next.still }
        }
      } : undefined, () => groups.uncappedFor(groupId)?.botText === true)
      for (const key of personalMethods) if (!session.personal.includes(key)) delete scoped[key]
      for (const key of ['groups.rights.read', 'groups.rights.save'] as const)
        if (!session.methods.includes(key)) delete scoped[key]
      // A bot must remain manageable after admission.
      if (!scoped['groups.personal.list'] || !scoped['groups.rights.read'] || !scoped['groups.rights.save'] ||
          !personal.methods.includes('groups.rights.read') || !personal.methods.includes('groups.rights.save'))
        delete scoped['groups.personal.add']
    } else if (session.personal.length && scoped['groups.rights.save']) {
      // Without an owner stream, only an explicitly ordinary bot may use
      // the ordinary writer. Its reader rejects personal or unknown kinds.
      const save = scoped['groups.rights.save']
      const read = scoped['groups.rights.read']
      if (!read) delete scoped['groups.rights.save']
      else scoped['groups.rights.save'] = async (input, abort) => {
        const edit = structuredClone(input)
        const proof = await read({ groupId, botId: edit.botId }, abort)
        if (proof.personal !== false || !proof.canEdit || !session.still() || abort?.aborted)
          throw new DomainRpcError('cannot_check', 'Bot permissions could not be confirmed.')
        return save(edit, abort)
      }
    }
    // Require renewal evidence independent of the read's own failure: only when the
    // permission session, watch or epoch ended — never merely an aborted/missing sealed reader.
    const readRenewal = watch
      ? makeReadRenewal(watch, () => !session.still(), opts.ownerKey ?? owner?.ownerKey)
      : undefined
    if (!sealed || sealed.lifetime.aborted) {
      return {
        ...scoped,
        still: session.still,
        ...(session.privateEnabled === undefined ? {} : { privateEnabled: session.privateEnabled }),
        ...(readRenewal ? { readRenewal } : {})
      }
    }
    const lifetime = signal ? AbortSignal.any([signal, sealed.lifetime]) : sealed.lifetime
    const handlers = privateRuntime(groupId, lifetime, sealed.call)
    if (personal && scoped['groups.personal.add'] && groups.phoneReviews?.active(groupId))
      Object.assign(scoped, groups.phoneReviews.handlers)
    const calendar = session.ownerTools && session.rights ? groups.calendarOwner(groupId) : undefined
    const records = nativeRecords(groupId, session, lifetime, personal ? scoped['groups.rights.read'] : undefined)
    return { ...scoped, ...handlers, ...calendar, ...records, still: session.still, ...(readRenewal ? { readRenewal } : {}) }
  }
}
