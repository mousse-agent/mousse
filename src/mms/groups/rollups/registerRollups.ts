import type { MethodRefs } from '../../../shared/bridge/refDeclarations'
import { CHAT_CAPABILITY } from '../../../shared/chats'
import type { RollupCalls } from '../../../shared/groupRollups'
import { DomainRpcError, type DomainHandlerRegistry } from '../../protocol/domainRegistry'
import type { ChannelSchedules } from '../schedules/ChannelSchedules'
import { validRollupRequest, validRollupScheduleInput } from '../validation'
import type { ChannelRollups } from './ChannelRollups'

type Services = {
  rollups: Pick<ChannelRollups, 'create'>
  schedules: Pick<ChannelSchedules, 'listRollups' | 'saveRollup'>
}

/** A local window asks for a summary, which is posted nowhere, or has one posted on a schedule as its own person. */
export function registerRollups(domains: DomainHandlerRegistry, resolve: (profileId: string) => Promise<Services>) {
  function register<M extends keyof RollupCalls>(
    method: M,
    refs: MethodRefs,
    valid: (params: unknown) => params is RollupCalls[M][0],
    call: (services: Services, params: RollupCalls[M][0], signal: AbortSignal) => Promise<RollupCalls[M][1]>
  ) {
    domains.register<RollupCalls[M][0]>({
      method,
      scope: 'profile',
      capability: CHAT_CAPABILITY,
      requiredCapabilities: [CHAT_CAPABILITY],
      refs,
      validate(params) {
        if (!valid(params)) throw new DomainRpcError('invalid_params', 'Invalid channel rollup.')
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
        const services = await resolve(binding.profileId)
        check()
        const result = await call(services, params, c.lifetime ?? new AbortController().signal)
        check()
        return result
      }
    })
  }
  register('groups.rollups.create', { result: { text: ['text'] } }, validRollupRequest, ({ rollups }, params, signal) => rollups.create(params, signal))
  register('groups.rollups.schedules', 'none', (v): v is RollupCalls['groups.rollups.schedules'][0] => validRollupScheduleInput('groups.rollups.schedules', v), ({ schedules }, params) => schedules.listRollups(params))
  register('groups.rollups.schedule', 'none', (v): v is RollupCalls['groups.rollups.schedule'][0] => validRollupScheduleInput('groups.rollups.schedule', v), ({ schedules }, params) => schedules.saveRollup(params))
}
