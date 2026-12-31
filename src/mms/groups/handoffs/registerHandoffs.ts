import { CHAT_CAPABILITY } from '../../../shared/chats'
import type { GroupHandoffCalls } from '../../../shared/groupHandoffs'
import { DomainRpcError, type DomainHandlerRegistry, type DomainMethod } from '../../protocol/domainRegistry'
import type { ChannelHandoffs } from './ChannelHandoffs'

type Service = Pick<ChannelHandoffs, 'shown' | 'answer' | 'remove'>
type Fields = Record<string, unknown>

const ID = /^[0-9a-f]{32}$/
const id = (value: unknown): value is string => typeof value === 'string' && ID.test(value)
const only = (value: unknown, keys: string[]): value is Fields =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key))

/** Only a local window sees what bots give to other channels, says yes to it or takes a route away. No agent, bot or other computer does. */
export function registerHandoffs(domains: DomainHandlerRegistry, resolve: (profileId: string) => Promise<Service>) {
  function register<M extends keyof GroupHandoffCalls>(
    method: M,
    refs: DomainMethod['refs'],
    valid: (params: unknown) => params is GroupHandoffCalls[M][0],
    call: (service: Service, params: GroupHandoffCalls[M][0]) => GroupHandoffCalls[M][1]
  ) {
    domains.register<GroupHandoffCalls[M][0]>({
      method,
      scope: 'profile',
      capability: CHAT_CAPABILITY,
      requiredCapabilities: [CHAT_CAPABILITY],
      refs,
      validate(params) {
        if (!valid(params)) throw new DomainRpcError('invalid_params', 'Invalid Group request')
        return structuredClone(params)
      },
      async handle(context, params, binding) {
        const c = context.connection
        if (!binding || c?.clientType !== 'gui' || c.bridgeCaller || context.routedAgent)
          throw new DomainRpcError('access_denied', 'A local window is required.')
        const service = await resolve(binding.profileId)
        if (c.lifetime?.aborted || c.binding?.profileId !== binding.profileId || c.binding.epoch !== binding.epoch)
          throw new DomainRpcError('unavailable', 'Window changed.')
        return call(service, params)
      }
    })
  }
  register('groups.handoffs.read', { result: { text: ['requests[].text'] } },
    (params): params is GroupHandoffCalls['groups.handoffs.read'][0] => only(params, ['groupId']) && id(params.groupId),
    (service, { groupId }) => service.shown(groupId))
  register('groups.handoffs.answer', 'none',
    (params): params is GroupHandoffCalls['groups.handoffs.answer'][0] =>
      only(params, ['groupId', 'account', 'id', 'digest', 'allow']) && id(params.groupId) && typeof params.account === 'string' &&
      id(params.id) && id(params.digest) && typeof params.allow === 'boolean',
    (service, params) => service.answer(params))
  register('groups.handoffs.remove', 'none',
    (params): params is GroupHandoffCalls['groups.handoffs.remove'][0] =>
      only(params, ['groupId', 'account', 'id']) && id(params.groupId) && typeof params.account === 'string' &&
      (!Object.hasOwn(params, 'id') || id(params.id)),
    (service, params) => service.remove(params))
}
