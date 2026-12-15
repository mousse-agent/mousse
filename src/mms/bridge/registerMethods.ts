import { AppError } from '../../shared/errors'
import { NET_ERRORS, NetError, isId, isNetErrorCode, type NetErrorCode, type NodeId } from '../../shared/net'
import { computerFailureKind } from '../../shared/bridge/computerErrors'
import { NET_LOCAL_CAPABILITY } from '../../shared/net/local'
import { BRIDGE_ACTIVITY_METHODS, BRIDGE_HUB_LOCAL_METHODS, BRIDGE_HUB_THREAD_EVENT } from '../../shared/bridge'
import { validateActivityParams } from './deviceActivity'
import { BRIDGE_LISTS_METHODS, type BridgeListsMethod } from '../../shared/bridge/computerProjects'
import { DomainHandlerRegistry, DomainRpcError } from '../protocol/domainRegistry'
import type { DomainConnectionContext, TrustedProfileBinding } from '../protocol/domainRegistry'
import type { BridgeProfileService } from './BridgeProfileService'
import { BridgeDisplayEmitter, executeBridgeHubLocal, validateBridgeHubLocal } from './hub'
import { isWordedRefusal } from './hub/engine'
import { KEYS } from '../../shared/bridge/refDeclarations'

interface Owner {
  profile: string
  epoch: number
  service: BridgeProfileService
  emitter: BridgeDisplayEmitter
  unwatch(): void
}
/** The longest refusal of another computer a window is shown in its words. */
const WORDED_REFUSAL_MAX = 1000
/**
 * What a window is told: the code and its fixed message, never this computer's own error text. A refusal the
 * other computer worded for a person keeps its words, which are all that says why (a folder it will not open).
 */
function publicError(error: unknown): AppError | DomainRpcError {
  // A request another computer's status refused, or that failed on its way there, is told as any call to another
  // computer is: its kind's code, the computer in the details, and fixed words naming it.
  if (error instanceof DomainRpcError && computerFailureKind(error)) return error
  const code =
      error instanceof NetError || (error instanceof DomainRpcError && isNetErrorCode(error.code))
        ? (error.code as NetErrorCode)
        : 'internal',
    entry = NET_ERRORS[code]
  return new AppError({
    code,
    message: isWordedRefusal(error) ? error.message.slice(0, WORDED_REFUSAL_MAX) : entry.message,
    errorInfo: { category: entry.category, retryable: entry.retryable }
  })
}

/** Trusted local profile methods, never a remote method-forwarding endpoint. */
export function registerBridgeMethods(
  registry: DomainHandlerRegistry,
  forProfile: (id: string) => BridgeProfileService | Promise<BridgeProfileService>
): void {
  const owners = new Map<string, Owner>()
  const close = (id: string): Promise<void> => {
    const owner = owners.get(id)
    if (!owner) return Promise.resolve()
    owners.delete(id)
    owner.unwatch()
    owner.emitter.close()
    owner.service.hub.detachOwner(id)
    return owner.service.ownDrain(owner.emitter.drain()).then(
      () => undefined,
      () => undefined
    )
  }
  registry.onConnectionClosed((id) => {
    void close(id)
  })
  registry.onProfileDisposed((profile) => {
    for (const [id, owner] of owners) if (owner.profile === profile) void close(id)
  })
  async function events(
    connection: DomainConnectionContext | undefined,
    binding: TrustedProfileBinding,
    service: BridgeProfileService
  ) {
    if (!connection?.emitConnectionEvent) throw new NetError('forbidden')
    const held = owners.get(connection.id)
    if (
      held &&
      (held.profile !== binding.profileId ||
        held.epoch !== binding.epoch ||
        held.service !== service)
    )
      await close(connection.id)
    let owner = owners.get(connection.id)
    if (!owner) {
      if (owners.size >= 64) throw new NetError('rate_limited')
      const writer = connection.emitConnectionEvent
      const emitter = new BridgeDisplayEmitter({
        emit: (part, signal) => writer(BRIDGE_HUB_THREAD_EVENT, part, signal),
        error: () => {
          if (owners.get(connection.id)?.emitter === emitter) void close(connection.id)
        }
      })
      owner = {
        profile: binding.profileId,
        epoch: binding.epoch,
        service,
        emitter,
        unwatch: service.onClose(() => close(connection.id))
      }
      owners.set(connection.id, owner)
    }
    return {
      owner: connection.id,
      thread: (event: Parameters<BridgeDisplayEmitter['enqueue']>[0]) =>
        owner!.emitter.enqueue(event),
      error: () => {
        if (owners.get(connection.id) === owner) void close(connection.id)
      }
    }
  }
  for (const method of BRIDGE_HUB_LOCAL_METHODS)
    registry.register({
      method, refs: KEYS,
      scope: 'profile',
      capability: NET_LOCAL_CAPABILITY,
      requiredCapabilities: [NET_LOCAL_CAPABILITY],
      validate: (value) => {
        try {
          return validateBridgeHubLocal(method, value ?? {})
        } catch (error) {
          throw publicError(error)
        }
      },
      handle: async (context, params, binding) => {
        try {
          const service = await forProfile(binding!.profileId)
          if (!service.bridgeOn()) throw new NetError('disabled')
          const local =
            method === 'bridge.hub.attach' || method === 'bridge.hub.detach'
              ? await events(context.connection, binding!, service)
              : undefined
          return await executeBridgeHubLocal(service.hub, method, params, local)
        } catch (error) {
          throw publicError(error)
        }
      }
    })
  // What other computers did on this one: read from this computer's own records, never forwarded anywhere.
  for (const method of BRIDGE_ACTIVITY_METHODS)
    registry.register({
      method, refs: KEYS,
      scope: 'profile',
      capability: NET_LOCAL_CAPABILITY,
      requiredCapabilities: [NET_LOCAL_CAPABILITY],
      validate: (value) => {
        try {
          return validateActivityParams(method, value ?? {})
        } catch (error) {
          throw publicError(error)
        }
      },
      handle: async (_context, params, binding) => {
        try {
          const service = await forProfile(binding!.profileId)
          if (!service.bridgeOn()) throw new NetError('disabled')
          return service.activityAbout(method, params)
        } catch (error) {
          throw publicError(error)
        }
      }
    })
  // Where this computer is with each other computer's project list (`MergedLists`), and reading one again now.
  for (const method of BRIDGE_LISTS_METHODS)
    registry.register({
      method, refs: KEYS,
      scope: 'profile',
      capability: NET_LOCAL_CAPABILITY,
      requiredCapabilities: [NET_LOCAL_CAPABILITY],
      validate: (value) => {
        try {
          return validateListsParams(method, value)
        } catch (error) {
          throw publicError(error)
        }
      },
      handle: async (_context, params, binding) => {
        try {
          const service = await forProfile(binding!.profileId)
          if (method === 'bridge.computerProjects') return { computers: service.lists.projectLists() }
          const computer = await service.lists.retry((params as { node: NodeId }).node)
          return computer ? { computer } : {}
        } catch (error) {
          throw publicError(error)
        }
      }
    })
}

/** Exact params: none for the read, one computer's node for the retry. */
export function validateListsParams(method: BridgeListsMethod, value: unknown): { node?: NodeId } {
  const row = value ?? {}
  if (typeof row !== 'object' || Array.isArray(row)) throw new NetError('bad_request')
  const keys = Object.keys(row)
  if (method === 'bridge.computerProjects') {
    if (keys.length) throw new NetError('bad_request')
    return {}
  }
  const node = (row as { node?: unknown }).node
  if (keys.length !== 1 || !isId('node', node)) throw new NetError('bad_request')
  return { node: node as NodeId }
}
