import { CHAT_CAPABILITY } from '../../../shared/chats'
import type { GroupSetupCalls } from '../../../shared/groupSetup'
import { DomainRpcError, type DomainHandlerRegistry } from '../../protocol/domainRegistry'
import type { LargeReplies } from '../largeReplies'
import type { GroupSetups } from './GroupSetups'

type Service = Pick<GroupSetups, 'list' | 'approve' | 'end'>
const setupId = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
const rules: { [M in keyof GroupSetupCalls]: Record<string, (value: unknown) => boolean> } = {
  'groups.setup.list': { mousseBotId: (value) => typeof value === 'string' && /^[A-Za-z0-9_:.-]{1,128}$/.test(value) },
  'groups.setup.approve': { setupId, digest: (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) },
  'groups.setup.end': { setupId }
}

/**
 * Only a local window sees a setup and answers it. A yes also needs the person's own press and the system's check, which
 * the app asks for before it sends one (`GROUP_CONSENT_METHODS`).
 */
export function registerSetups(domains: DomainHandlerRegistry, resolve: (profileId: string) => Promise<Service | undefined>, large: LargeReplies) {
  function register<M extends keyof GroupSetupCalls>(method: M, call: (service: Service, params: GroupSetupCalls[M][0]) => GroupSetupCalls[M][1] | Promise<GroupSetupCalls[M][1]>) {
    domains.register<GroupSetupCalls[M][0]>({
      method,
      scope: 'profile',
      capability: CHAT_CAPABILITY,
      requiredCapabilities: [CHAT_CAPABILITY],
      refs: 'none',
      validate(params) {
        const row = params as Record<string, unknown> | null
        const rule = rules[method]
        if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== Object.keys(rule).length ||
            !Object.entries(rule).every(([key, valid]) => valid(row[key])))
          throw new DomainRpcError('invalid_params', 'Invalid Group setup request.')
        return structuredClone(params) as GroupSetupCalls[M][0]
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
        if (!service) throw new DomainRpcError('not_available', 'Group request unavailable')
        const result = await call(service, params)
        check()
        return large.answer(c, result)
      }
    })
  }
  register('groups.setup.list', async (service, { mousseBotId }) => {
    await service.look()
    return { setups: service.list(mousseBotId) }
  })
  register('groups.setup.approve', (service, params) => service.approve(params))
  register('groups.setup.end', (service, params) => service.end(params.setupId))
}
