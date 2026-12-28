import { DomainRpcError } from '../../protocol/domainRegistry'
import type { GroupService } from '../GroupService'
import type { GroupPermissionSource } from '../registerPermissions'
import { privateMethods, privateRuntime } from './private'
import { createRoleHandlers } from './roles'
import { privateCapabilities } from './session'

const roleMethods = ['groups.roles.list', 'groups.roles.save', 'groups.roles.remove', 'groups.rights.read', 'groups.rights.save'] as const
const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)

export function groupPermissionSource(profile: (id: string) => Promise<GroupService>): GroupPermissionSource {
  async function service(id: string, signal?: AbortSignal) {
    const groups = await profile(id)
    if (groups.profileId !== id || signal?.aborted) throw new DomainRpcError('unavailable', 'Group profile changed')
    return groups
  }
  return {
    methods: [...roleMethods, ...privateMethods],
    subscribe(id, tell) {
      // The window can close before its profile has finished opening.
      let closed = false
      let unsubscribe: (() => void) | undefined
      void service(id).then(groups => {
        if (closed) return
        const stop = groups.subscribePrivate(({ groupId, reason, what, channelId, conversationId }) => {
          if (closed || groups.profileId !== id || reason !== 'permissions' || !validId(groupId)) return
          if (what === 'rights' || what === 'roles') {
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
      const caps = await (await service(id, signal)).listed()
      if (signal?.aborted || !caps.includes('groups.features')) return []
      const roles = caps.includes('groups.roles') && caps.includes('groups.roles.list')
      const rights = caps.includes('groups.rights.answer') && caps.includes('groups.bots.reply.checked') && caps.includes('groups.rights.read')
      const offered = roleMethods.filter(key => caps.includes(key) && (key.startsWith('groups.roles.') ? roles : rights))
      if (!privateCapabilities(caps)) return offered
      // private-v0 stores drafts on this device. Only an owner stream can offer sync.
      return [...offered, ...privateMethods]
    },
    async resolve(id, groupId, signal) {
      if (!groupId) return {}
      const groups = await service(id, signal)
      const session = await groups.permissionSession(groupId, signal)
      if (!session?.still()) return {}
      // The profile offer alone never authorizes a private call. Bind each
      // resolution to this Group's live proof, including reads after a wake.
      const sealed = await groups.privateSession(groupId, signal).catch(() => undefined)
      if (signal?.aborted || !session.still()) return {}
      const roles = createRoleHandlers({
        groupId, ...session,
        async current(abort) {
          if (!session.still()) throw new DomainRpcError('unavailable', 'Group session ended')
          const info = await groups.call('groups.info', { groupId }, abort, true)
          const latest = await groups.permissionSession(groupId, abort)
          if (!session.still() || !latest?.still() || info.groupId !== groupId ||
              session.methods.some(method => !latest.methods.includes(method)))
            throw new DomainRpcError('cannot_check', 'Group permissions changed')
          return { revision: info.revision, botIds: info.bots.filter(bot => !bot.inactive).map(bot => bot.botId) }
        }
      })
      if (!sealed || sealed.lifetime.aborted) {
        return session.privateEnabled === undefined ? roles : { ...roles, privateEnabled: session.privateEnabled }
      }
      const lifetime = signal ? AbortSignal.any([signal, sealed.lifetime]) : sealed.lifetime
      const handlers = privateRuntime(groupId, lifetime, sealed.call)
      return { ...roles, ...handlers }
    }
  }
}
