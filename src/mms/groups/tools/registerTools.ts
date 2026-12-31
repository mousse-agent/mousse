import { CHAT_CAPABILITY } from '../../../shared/chats'
import type { GroupToolsCalls } from '../../../shared/groupTools'
import { DomainRpcError, type DomainHandlerRegistry } from '../../protocol/domainRegistry'
import { validToolsInput } from '../validation'
import type { ChannelTools } from './ChannelTools'

type Service = Pick<ChannelTools, 'list' | 'save'>

/** Only a local window reads or changes which tools a bot has in a channel. No bot, agent or other computer may. */
export function registerGroupTools(domains: DomainHandlerRegistry, resolve: (profileId: string) => Promise<Service>) {
  function register<M extends keyof GroupToolsCalls>(method: M, call: (service: Service, params: GroupToolsCalls[M][0]) => Promise<GroupToolsCalls[M][1]>) {
    domains.register<GroupToolsCalls[M][0]>({
      method,
      scope: 'profile',
      capability: CHAT_CAPABILITY,
      requiredCapabilities: [CHAT_CAPABILITY],
      refs: 'none',
      validate(params) {
        if (!validToolsInput(method, params)) throw new DomainRpcError('invalid_params', 'Invalid Group bot tools.')
        return structuredClone(params)
      },
      async handle(context, params, binding) {
        const c = context.connection
        if (!binding || c?.clientType !== 'gui' || c.bridgeCaller || context.routedAgent)
          throw new DomainRpcError('access_denied', 'A local window is required.')
        const check = () => {
          if (c.lifetime?.aborted || c.binding?.profileId !== binding.profileId || c.binding.epoch !== binding.epoch)
            throw new DomainRpcError('unavailable', 'Window changed.')
        }
        check()
        const service = await resolve(binding.profileId)
        check()
        const result = await call(service, params)
        check()
        return result
      }
    })
  }
  register('groups.channelTools.list', (service, params) => service.list(params))
  register('groups.channelTools.save', (service, params) => service.save(params))
}
