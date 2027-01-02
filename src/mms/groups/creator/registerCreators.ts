import { CHAT_CAPABILITY } from '../../../shared/chats'
import type { GroupCreatorCalls } from '../../../shared/groupCreator'
import { DomainRpcError, type DomainHandlerRegistry } from '../../protocol/domainRegistry'
import type { GroupCreators } from './GroupCreators'

type Service = Pick<GroupCreators, 'shown' | 'end' | 'reading' | 'working'>
type Fields = Record<string, unknown>

const only = (value: unknown, keys: string[]): value is Fields =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key))
const ID = /^[a-f0-9]{32}$/
const group = (value: unknown): value is string => typeof value === 'string' && ID.test(value)

/** Only a local window sees which bot made a Group for its owner, or ends that. No agent, bot or other computer does. */
export function registerCreators(domains: DomainHandlerRegistry, resolve: (profileId: string) => Promise<Service>) {
  function register<M extends keyof GroupCreatorCalls>(
    method: M,
    valid: (params: unknown) => params is GroupCreatorCalls[M][0],
    call: (service: Service, params: GroupCreatorCalls[M][0]) => GroupCreatorCalls[M][1] | Promise<GroupCreatorCalls[M][1]>
  ) {
    domains.register<GroupCreatorCalls[M][0]>({
      method,
      scope: 'profile',
      capability: CHAT_CAPABILITY,
      requiredCapabilities: [CHAT_CAPABILITY],
      refs: 'none',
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
  register('groups.creator.read',
    (params): params is GroupCreatorCalls['groups.creator.read'][0] => only(params, ['groupId']) && group(params.groupId),
    async (service, { groupId }) => {
      const reading = await service.reading(groupId)
      return { ...service.shown(groupId), ...(reading ? { reading } : {}), ...(service.working ? { working: true as const } : {}) }
    })
  register('groups.creator.end',
    (params): params is GroupCreatorCalls['groups.creator.end'][0] =>
      only(params, ['groupId', 'account', 'botId']) && group(params.groupId) && typeof params.account === 'string' &&
      (!Object.hasOwn(params, 'botId') || group(params.botId)),
    (service, params) => {
      service.end(params)
      return {}
    })
}
