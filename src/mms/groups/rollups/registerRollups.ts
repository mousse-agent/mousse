import { CHAT_CAPABILITY } from '../../../shared/chats'
import { ROLLUP_CREATE, type Rollup, type RollupRequest } from '../../../shared/groupRollups'
import { DomainRpcError, type DomainHandlerRegistry } from '../../protocol/domainRegistry'
import { validRollupRequest } from '../validation'

type Rollups = { create(request: RollupRequest, signal: AbortSignal): Promise<Rollup> }

/** A local window asks for a summary for its own person. It is answered there and posted nowhere. */
export function registerRollups(domains: DomainHandlerRegistry, resolve: (profileId: string) => Promise<Rollups>) {
  domains.register<RollupRequest>({
    method: ROLLUP_CREATE,
    scope: 'profile',
    capability: CHAT_CAPABILITY,
    requiredCapabilities: [CHAT_CAPABILITY],
    refs: { result: { text: ['text'] } },
    validate(params) {
      if (!validRollupRequest(params)) throw new DomainRpcError('invalid_params', 'Invalid channel rollup.')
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
      const rollups = await resolve(binding.profileId)
      check()
      const result = await rollups.create(params, c.lifetime ?? new AbortController().signal)
      check()
      return result
    }
  })
}
