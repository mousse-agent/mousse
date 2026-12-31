import { CHAT_CAPABILITY } from '../../../shared/chats'
import type { GroupReportingCalls } from '../../../shared/groupReporting'
import { DomainRpcError, type DomainHandlerRegistry } from '../../protocol/domainRegistry'
import type { ReportingLines } from './ReportingLines'
import { ID } from './reportingStore'

type Service = Pick<ReportingLines, 'shown' | 'remove'>
type Fields = Record<string, unknown>

const only = (value: unknown, keys: string[]): value is Fields =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key))
const group = (value: unknown): value is string => typeof value === 'string' && ID.test(value)

/** Only a local window sees the reporting lines or takes them away. No agent, bot or other computer does. */
export function registerReporting(domains: DomainHandlerRegistry, resolve: (profileId: string) => Promise<Service>) {
  function register<M extends keyof GroupReportingCalls>(
    method: M,
    valid: (params: unknown) => params is GroupReportingCalls[M][0],
    call: (service: Service, params: GroupReportingCalls[M][0]) => GroupReportingCalls[M][1]
  ) {
    domains.register<GroupReportingCalls[M][0]>({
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
  register('groups.reporting.read',
    (params): params is GroupReportingCalls['groups.reporting.read'][0] => only(params, ['groupId']) && group(params.groupId),
    (service, { groupId }) => service.shown(groupId))
  register('groups.reporting.remove',
    (params): params is GroupReportingCalls['groups.reporting.remove'][0] =>
      only(params, ['groupId', 'account', 'version']) && group(params.groupId) && typeof params.account === 'string' &&
      (!Object.hasOwn(params, 'version') || Number.isSafeInteger(params.version)),
    (service, params) => service.remove(params))
}
