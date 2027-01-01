import { CHAT_CAPABILITY } from '../../../shared/chats'
import type { GroupAccessCalls } from '../../../shared/groupAccess'
import { DomainRpcError, type DomainHandlerRegistry } from '../../protocol/domainRegistry'
import type { ChannelReads } from './ChannelReads'

type Service = Pick<ChannelReads, 'list' | 'revoke' | 'reading'>
type Fields = Record<string, (value: unknown) => boolean>

const id = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
const account = (value: unknown) => typeof value === 'string' && /^[a-z0-9]{1,64}$/.test(value)
const inputs: Record<keyof GroupAccessCalls, Fields> = {
  'groups.access.list': { groupId: id },
  'groups.access.revoke': { groupId: id, account, botId: id, channelId: id }
}
const valid = (value: unknown, fields: Fields) =>
  !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join() === Object.keys(fields).sort().join() &&
  Object.entries(value).every(([key, given]) => fields[key]!(given))

/** Only a local window sees and takes away what bots may read. Nothing here gives a bot anything: only a setup's card does. */
export function registerAccess(domains: DomainHandlerRegistry, resolve: (profileId: string) => Promise<Service>) {
  function register<M extends keyof GroupAccessCalls>(method: M, call: (service: Service, params: GroupAccessCalls[M][0]) => GroupAccessCalls[M][1] | Promise<GroupAccessCalls[M][1]>) {
    domains.register<GroupAccessCalls[M][0]>({
      method,
      scope: 'profile',
      capability: CHAT_CAPABILITY,
      requiredCapabilities: [CHAT_CAPABILITY],
      refs: 'none',
      validate(params) {
        if (!valid(params, inputs[method])) throw new DomainRpcError('invalid_params', 'Invalid channel access request.')
        return structuredClone(params) as GroupAccessCalls[M][0]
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
        return call(service, params)
      }
    })
  }
  register('groups.access.list', async (service, { groupId }) => {
    const reading = await service.reading(groupId)
    return { ...service.list(groupId), ...(reading ? { reading } : {}) }
  })
  register('groups.access.revoke', (service, params) => service.revoke(params))
}
