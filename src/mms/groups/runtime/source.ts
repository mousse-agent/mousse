import { DomainRpcError } from '../../protocol/domainRegistry'
import type { GroupService } from '../GroupService'
import type { GroupPermissionSource } from '../registerPermissions'
import { createRoleHandlers } from './roles'

const methods = ['groups.roles.list', 'groups.roles.save', 'groups.roles.remove', 'groups.rights.read', 'groups.rights.save'] as const

export function groupPermissionSource(profile: (id: string) => Promise<GroupService>): GroupPermissionSource {
  async function service(id: string, signal?: AbortSignal) {
    const groups = await profile(id)
    if (groups.profileId !== id || signal?.aborted) throw new DomainRpcError('unavailable', 'Group profile changed')
    return groups
  }
  return {
    methods,
    // Stage 3 changes arrive on the existing Group revision watch.
    subscribe: () => () => {},
    async available(id, signal) {
      const caps = await (await service(id, signal)).listed()
      if (signal?.aborted || !caps.includes('groups.features')) return []
      const roles = caps.includes('groups.roles') && caps.includes('groups.roles.list')
      const rights = caps.includes('groups.rights.answer') && caps.includes('groups.bots.reply.checked') && caps.includes('groups.rights.read')
      return methods.filter(key => caps.includes(key) && (key.startsWith('groups.roles.') ? roles : rights))
    },
    async resolve(id, groupId, signal) {
      if (!groupId) return {}
      const groups = await service(id, signal)
      const session = await groups.permissionSession(groupId, signal)
      if (!session?.still()) return {}
      return createRoleHandlers({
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
    }
  }
}
