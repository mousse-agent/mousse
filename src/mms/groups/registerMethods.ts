import type { MethodRefs } from '../../shared/bridge/refDeclarations'
import { CHAT_CAPABILITY } from '../../shared/chats'
import type { GroupCalls, GroupMethod, HostedGroupMethod } from '../../shared/groups'
import { DomainHandlerRegistry, DomainRpcError } from '../protocol/domainRegistry'
import { connectionIsLocal } from '../protocol/threadVisibility'
import type { GroupService } from './GroupService'
import type { HostedGroups } from './hosted/HostedGroups'
import { hostedCall, hostedListMerge, ownsHosted } from './hosted/methods'
import { hostedMethods, validHostedInput, methods, validInput } from './validation'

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
  resolve: (profileId: string) => Promise<GroupService>,
  resolveHosted?: (profileId: string) => Promise<HostedGroups>
) {
  const hostedOf = async (profileId: string) => {
    try {
      return await resolveHosted?.(profileId)
    } catch {
      return undefined
    }
  }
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
        const hosted = await hostedOf(binding.profileId)
        let result: unknown
        if (hosted && ownsHosted(hosted, method, params)) result = await hostedCall(hosted, method, params)
        else if (hosted && method === 'groups.list')
          result = await hostedListMerge(hosted, params as GroupCalls['groups.list'][0], () =>
            groups.call('groups.list', params as GroupCalls['groups.list'][0], lifetime, connection?.clientType === 'gui'),
            () => groups.clientInstalled()
          )
        else result = await groups.call(method, params, lifetime, connection?.clientType === 'gui')
        if (lifetime?.aborted) throw new DomainRpcError('unavailable', 'Connection closed')
        return result
      }
    })
}

const hostedRefs: Record<HostedGroupMethod, MethodRefs> = {
  'groups.hosted.state': 'none',
  'groups.hosted.prepare': 'none',
  'groups.hosted.create': { params: { text: ['name', 'displayName'] } },
  'groups.hosted.status': 'none',
  'groups.hosted.cancel': 'none'
}

/** The hosted creation adapter's profile methods (issue #3287). Only a local window may call them. */
export function registerHostedGroupMethods(
  domains: DomainHandlerRegistry,
  resolve: (profileId: string) => Promise<HostedGroups>
) {
  for (const method of hostedMethods)
    domains.register<unknown>({
      method,
      refs: hostedRefs[method],
      scope: 'profile',
      validate(params) {
        if (!validHostedInput(method, params))
          throw new DomainRpcError('invalid_params', 'Invalid Group request')
        return structuredClone(params)
      },
      async handle(context, params, binding) {
        const connection = context.connection
        if (!binding || !connectionIsLocal(connection) || connection?.bridgeCaller || context.routedAgent)
          throw new DomainRpcError('access_denied', 'A local connection is required')
        let hosted: HostedGroups
        try {
          hosted = await resolve(binding.profileId)
        } catch {
          throw new DomainRpcError('unavailable', 'Group profile unavailable')
        }
        return hostedCall(hosted, method, params)
      }
    })
}
