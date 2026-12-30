import { CHAT_CAPABILITY } from '../../../shared/chats'
import type { ChannelScheduleCalls } from '../../../shared/groupSchedules'
import { DomainRpcError, type DomainHandlerRegistry } from '../../protocol/domainRegistry'
import { validScheduleInput } from '../validation'
import type { ChannelSchedules } from './ChannelSchedules'

type Service = Pick<ChannelSchedules, 'list' | 'save' | 'pause' | 'remove'>

/** Only a local window manages a channel's schedules: each posts as the person at this computer. No agent or other computer may. */
export function registerSchedules(domains: DomainHandlerRegistry, resolve: (profileId: string) => Promise<Service>) {
  function register<M extends keyof ChannelScheduleCalls>(
    method: M,
    call: (service: Service, params: ChannelScheduleCalls[M][0]) => Promise<ChannelScheduleCalls[M][1]>
  ) {
    domains.register<ChannelScheduleCalls[M][0]>({
      method,
      scope: 'profile',
      capability: CHAT_CAPABILITY,
      requiredCapabilities: [CHAT_CAPABILITY],
      refs: method === 'groups.schedules.save'
        ? { params: { text: ['text'] } }
        : method === 'groups.schedules.list'
          ? { result: { text: ['schedules[].text'] } }
          : 'none',
      validate(params) {
        if (!validScheduleInput(method, params)) throw new DomainRpcError('invalid_params', 'Invalid channel schedule.')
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
  register('groups.schedules.list', (service, params) => service.list(params))
  register('groups.schedules.save', (service, params) => service.save(params))
  register('groups.schedules.pause', (service, params) => service.pause(params))
  register('groups.schedules.remove', (service, params) => service.remove(params))
}
