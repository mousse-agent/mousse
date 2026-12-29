import { CHAT_CAPABILITY } from '../../shared/chats'
import type { GroupComputerCalls } from '../../shared/groupsComputerPersonal'
import { DomainHandlerRegistry, DomainRpcError } from '../protocol/domainRegistry'
import type { HandlerContext } from '../protocol/handlers'
import { connectionIsLocal } from '../protocol/threadVisibility'
import type { ComputerPersonalClient } from './computerPersonalClient'
import { validComputerProposal } from './validation'

const hex32 = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v)
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isNode = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128

/**
 * Registers the asking computer's local-window-only methods for adding personal bots from other computers on the
 * same Mousse ID. Bridge callers and agents are always refused (`access_denied`).
 */
export function registerGroupComputerMethods(
  domains: DomainHandlerRegistry,
  resolve: (profileId: string) => Promise<ComputerPersonalClient>
): void {
  const local = async (context: HandlerContext, profileId?: string): Promise<ComputerPersonalClient> => {
    const connection = context.connection
    if (
      !profileId ||
      !connection ||
      !connectionIsLocal(connection) ||
      connection.clientType !== 'gui' ||
      connection.bridgeCaller ||
      context.routedAgent
    ) {
      throw new DomainRpcError('access_denied', 'A local window is required')
    }
    if (connection.lifetime?.aborted) throw new DomainRpcError('unavailable', 'Connection closed')
    try {
      return await resolve(profileId)
    } catch {
      throw new DomainRpcError('unavailable', 'Group profile unavailable')
    }
  }

  const common = {
    refs: 'none' as const,
    scope: 'profile' as const,
    capability: CHAT_CAPABILITY,
    requiredCapabilities: [CHAT_CAPABILITY]
  }

  domains.register<GroupComputerCalls['groups.computers.list'][0]>({
    ...common,
    method: 'groups.computers.list',
    validate(params) {
      if (!isRecord(params) || Reflect.ownKeys(params).length !== 0) {
        throw new DomainRpcError('invalid_params', 'Invalid Group request')
      }
      return {}
    },
    async handle(context, _params, binding) {
      const client = await local(context, binding?.profileId)
      return client.listComputers()
    }
  })

  domains.register<GroupComputerCalls['groups.computers.bots.list'][0]>({
    ...common,
    method: 'groups.computers.bots.list',
    validate(params) {
      if (
        !isRecord(params) ||
        Object.keys(params).sort().join() !== 'groupId,node,spaceId' ||
        !hex32(params.groupId) ||
        !hex32(params.spaceId) ||
        !isNode(params.node)
      ) {
        throw new DomainRpcError('invalid_params', 'Invalid Group request')
      }
      return { groupId: params.groupId, spaceId: params.spaceId, node: params.node }
    },
    async handle(context, { groupId, spaceId, node }, binding) {
      const client = await local(context, binding?.profileId)
      return client.listBots(groupId, node, spaceId)
    }
  })

  domains.register<GroupComputerCalls['groups.computers.bots.add'][0]>({
    ...common,
    method: 'groups.computers.bots.add',
    validate(params) {
      if (
        !isRecord(params) ||
        Object.keys(params).sort().join() !== 'node,request,spaceId' ||
        !isNode(params.node) ||
        !hex32(params.spaceId) ||
        !isRecord(params.request) ||
        !hex32(params.request.groupId)
      ) {
        throw new DomainRpcError('invalid_params', 'Invalid Group request')
      }
      const { groupId: _localGroupId, ...rest } = params.request
      if (!validComputerProposal('groups.computer.personal.add', { ...rest, spaceId: params.spaceId })) {
        throw new DomainRpcError('invalid_params', 'Invalid Group request')
      }
      return {
        node: params.node,
        spaceId: params.spaceId,
        request: structuredClone(params.request) as GroupComputerCalls['groups.computers.bots.add'][0]['request']
      }
    },
    async handle(context, { node, spaceId, request }, binding) {
      const client = await local(context, binding?.profileId)
      return client.addBot(node, request, spaceId)
    }
  })

  domains.register<GroupComputerCalls['groups.computers.pending.list'][0]>({
    ...common,
    method: 'groups.computers.pending.list',
    validate(params) {
      if (!isRecord(params)) throw new DomainRpcError('invalid_params', 'Invalid Group request')
      const keys = Object.keys(params)
      if (keys.length === 0) return {}
      if (keys.length === 1 && keys[0] === 'groupId' && hex32(params.groupId)) return { groupId: params.groupId }
      throw new DomainRpcError('invalid_params', 'Invalid Group request')
    },
    async handle(context, { groupId }, binding) {
      const client = await local(context, binding?.profileId)
      return client.listPending(groupId)
    }
  })
}
