import { CHAT_CAPABILITY } from '../../../shared/chats'
import type { ResponderCalls, ResponderComputerCalls } from '../../../shared/groupResponders'
import { DomainRpcError, type DomainHandlerRegistry } from '../../protocol/domainRegistry'
import { validResponderInput } from '../validation'
import { LargeReplies } from '../largeReplies'

type Calls = Omit<ResponderCalls, 'groups.responders.save' | 'groups.responders.pause'> & ResponderComputerCalls
type Methods = {
  [M in keyof Calls]: (params: Calls[M][0]) => Promise<Calls[M][1]>
}
type ResponderService = {
  list: Methods['groups.responders.list']
  save: Methods['groups.responders.save']
  pause: Methods['groups.responders.pause']
  choices: Methods['groups.responders.choices']
  /** Left out while no other computer can run one. */
  computers?: Methods['groups.responders.computers']
  find?: Methods['groups.responders.find']
}

/** The local window can configure a bot. It cannot read the feed or author a reply. */
export function registerResponders(
  domains: DomainHandlerRegistry,
  resolve: (profileId: string) => Promise<ResponderService>,
  large = new LargeReplies()
) {
  function register<M extends keyof Calls>(
    method: M,
    call: (service: ResponderService, params: Calls[M][0]) => Promise<Calls[M][1]>
  ) {
    domains.register<Calls[M][0]>({
      method,
      scope: 'profile',
      capability: CHAT_CAPABILITY,
      requiredCapabilities: [CHAT_CAPABILITY],
      refs: method === 'groups.responders.save'
        ? { params: { text: ['name', 'instructions'] } }
        : method === 'groups.responders.list'
          ? { result: { text: ['bots[].name', 'bots[].instructions'] } }
          : method === 'groups.responders.find'
            ? { result: { text: ['bot.name', 'bot.instructions'] } }
            : 'none',
      validate(params) {
        if (!validResponderInput(method, params))
          throw new DomainRpcError('invalid_params', 'Invalid Group bot settings.')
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
        return large.answer(c, result)
      }
    })
  }
  register('groups.responders.list', (service, params) => (console.warn('[groups] diag: the list is read'), service.list(params)))
  register('groups.responders.save', (service, params) => service.save(params))
  register('groups.responders.pause', (service, params) => service.pause(params))
  register('groups.responders.choices', (service, params) => service.choices(params))
  register('groups.responders.computers', async (service, params) => (await service.computers?.(params)) ?? { computers: [] })
  register('groups.responders.find', async (service, params) => (await service.find?.(params)) ?? {})
}
