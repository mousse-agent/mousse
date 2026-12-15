import type { MethodRefs } from '../../shared/bridge/refDeclarations'
import { CHAT_CAPABILITY } from '../../shared/chats'
import type { GroupCalls, GroupMethod } from '../../shared/groups'
import { DomainHandlerRegistry, DomainRpcError } from '../protocol/domainRegistry'
import { connectionIsLocal } from '../protocol/threadVisibility'
import type { GroupService } from './GroupService'
import { methods, validInput } from './validation'

const refs: Record<GroupMethod, MethodRefs> = {
  'groups.list': 'none',
  'groups.info': { result: { bots: ['bots[].botId'] } },
  'groups.channels.info': { result: { bots: ['botIds[]'] } },
  'groups.open': { result: { text: ['messages[].text'] } },
  'groups.send': { params: { text: ['text'] } }
}

// These are local chat commands. Only the profile process negotiates Groups
// operations. Registering this subset does not advertise a full Groups UI.
export function registerGroupMethods(
  domains: DomainHandlerRegistry,
  resolve: (profileId: string) => Promise<GroupService>
) {
  for (const method of methods)
    domains.register<GroupCalls[GroupMethod][0]>({
      method,
      refs: refs[method],
      scope: 'profile',
      capability: CHAT_CAPABILITY,
      requiredCapabilities: [CHAT_CAPABILITY],
      validate(params) {
        if (!validInput(method, params))
          throw new DomainRpcError('invalid_params', 'Invalid Group request')
        return structuredClone(params)
      },
      async handle(context, params, binding) {
        const connection = context.connection
        if (
          !binding ||
          !connectionIsLocal(connection) ||
          connection?.bridgeCaller ||
          context.routedAgent
        )
          throw new DomainRpcError('access_denied', 'A local connection is required')
        const lifetime = connection?.lifetime
        if (lifetime?.aborted) throw new DomainRpcError('unavailable', 'Connection closed')
        let groups: GroupService
        try {
          groups = await resolve(binding.profileId)
        } catch {
          throw new DomainRpcError('unavailable', 'Group profile unavailable')
        }
        if (groups.profileId !== binding.profileId)
          throw new DomainRpcError('profile_mismatch', 'Group profile changed')
        const result = await groups.call(method, params, lifetime, connection?.clientType === 'gui')
        if (lifetime?.aborted) throw new DomainRpcError('unavailable', 'Connection closed')
        return result
      }
    })
}
