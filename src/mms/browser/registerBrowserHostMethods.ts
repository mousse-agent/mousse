import {
  BROWSER_HOST_CAPABILITY,
  BROWSER_HOST_CONNECTION_EVENT,
  BROWSER_HOST_MAX_ERROR_MESSAGE_LENGTH,
  BROWSER_HOST_MAX_FRAME_RESPONSE_BYTES,
  BROWSER_HOST_MAX_RESPONSE_BYTES,
  isValidBrowserHostErrorCode,
  isValidBrowserHostRequestId,
  isValidHostSessionId,
  parseBrowserHostControlParams,
  parseBrowserHostResult,
  type BrowserHostDetachParams,
  type BrowserHostRespondParams
} from '../../shared/browserHostTransport'
import { KEYS } from '../../shared/bridge/refDeclarations'
import { PROFILES_V1_CAPABILITY } from '../../shared/profiles/types'
import {
  DomainHandlerRegistry,
  DomainRpcError,
  domainObject,
  type TrustedProfileBinding
} from '../protocol/domainRegistry'
import type { HandlerContext } from '../protocol/handlers'
import type { BrowserHostTransport } from './BrowserHostTransport'

function requireLocalGuiMain(context: HandlerContext, binding?: TrustedProfileBinding) {
  const connection = context.connection
  if (
    !connection ||
    connection.clientType !== 'gui' ||
    connection.bridgeCaller ||
    !binding ||
    !connection.emitConnectionEvent ||
    !connection.lifetime
  ) {
    throw new DomainRpcError('forbidden', 'Only the local Mousse desktop app may host browser tabs')
  }
  return {
    connection,
    binding,
    emit: connection.emitConnectionEvent,
    lifetime: connection.lifetime
  }
}

function validateRespondParams(raw: unknown): BrowserHostRespondParams {
  const params = domainObject(raw, ['profileId', 'hostSessionId', 'requestId', 'ok', 'result', 'error'])
  let encoded: string
  try {
    encoded = JSON.stringify(params)
  } catch {
    throw new DomainRpcError('invalid_params', 'Browser host response must be JSON')
  }
  const bytes = Buffer.byteLength(encoded, 'utf8')
  if (bytes > BROWSER_HOST_MAX_FRAME_RESPONSE_BYTES) {
    throw new DomainRpcError('invalid_params', 'Browser host response is too large')
  }
  if (!isValidHostSessionId(params.hostSessionId)) {
    throw new DomainRpcError('invalid_params', 'A valid hostSessionId is required')
  }
  if (!isValidBrowserHostRequestId(params.requestId)) {
    throw new DomainRpcError('invalid_params', 'A valid requestId is required')
  }
  if (typeof params.ok !== 'boolean') {
    throw new DomainRpcError('invalid_params', 'ok must be a boolean')
  }

  if (params.ok) {
    if (params.error !== undefined) {
      throw new DomainRpcError('invalid_params', 'Successful response must not include error')
    }
    const parsed = parseBrowserHostResult(params.result)
    if (!parsed) {
      throw new DomainRpcError('invalid_params', 'Invalid browser host response result')
    }
    if (bytes > parsed.maxResponseBytes) {
      throw new DomainRpcError('invalid_params', 'Browser host response is too large')
    }
    return {
      hostSessionId: params.hostSessionId,
      requestId: params.requestId,
      ok: true,
      result: parsed.result
    }
  }

  if (bytes > BROWSER_HOST_MAX_RESPONSE_BYTES) {
    throw new DomainRpcError('invalid_params', 'Browser host response is too large')
  }
  if (params.result !== undefined) {
    throw new DomainRpcError('invalid_params', 'Error response must not include result')
  }
  const error = domainObject(params.error, ['code', 'message'])
  if (!isValidBrowserHostErrorCode(error.code)) {
    throw new DomainRpcError('invalid_params', 'Unknown browser host error code')
  }
  if (typeof error.message !== 'string' || error.message.length === 0 || error.message.length > BROWSER_HOST_MAX_ERROR_MESSAGE_LENGTH) {
    throw new DomainRpcError('invalid_params', 'A bounded error message is required')
  }
  return {
    hostSessionId: params.hostSessionId,
    requestId: params.requestId,
    ok: false,
    error: { code: error.code, message: error.message }
  }
}

/**
 * Registers local-only `browser.host.*` domain methods on MMS.
 *
 * Restricted to authenticated local `clientType: 'gui'` connections bound to an active profile
 * that explicitly requested `BROWSER_HOST_CAPABILITY`. Never routed over Bridge/Net and never
 * exposed to renderer window sessions.
 */
export function registerBrowserHostMethods(
  registry: DomainHandlerRegistry,
  forProfile: (profileId: string) => BrowserHostTransport | Promise<BrowserHostTransport>
): () => void {
  const transports = new Map<string, BrowserHostTransport>()

  const resolveTransport = async (profileId: string): Promise<BrowserHostTransport> => {
    const transport = await forProfile(profileId)
    transports.set(profileId, transport)
    return transport
  }

  const unsubClose = registry.onConnectionClosed((connectionId) => {
    for (const transport of transports.values()) {
      transport.connectionClosed(connectionId)
    }
  })
  const unsubDispose = registry.onProfileDisposed((profileId) => {
    const transport = transports.get(profileId)
    if (!transport) return
    transports.delete(profileId)
    transport.shutdown()
  })

  registry.register({
    method: 'browser.host.attach',
    refs: 'none',
    scope: 'profile',
    capability: BROWSER_HOST_CAPABILITY,
    requiredCapabilities: [PROFILES_V1_CAPABILITY, BROWSER_HOST_CAPABILITY],
    validate: (value) => domainObject(value ?? {}, ['profileId']),
    handle: async (context, _params, binding) => {
      const gui = requireLocalGuiMain(context, binding)
      const transport = await resolveTransport(gui.binding.profileId)
      return transport.attach({
        connectionId: gui.connection.id,
        profileId: gui.binding.profileId,
        profileEpoch: gui.binding.epoch,
        lifetime: gui.lifetime,
        emit: (message, signal) => gui.emit(BROWSER_HOST_CONNECTION_EVENT, message, signal)
      })
    }
  })

  registry.register({
    method: 'browser.host.detach',
    refs: 'none',
    scope: 'profile',
    capability: BROWSER_HOST_CAPABILITY,
    requiredCapabilities: [PROFILES_V1_CAPABILITY, BROWSER_HOST_CAPABILITY],
    validate: (value): BrowserHostDetachParams => {
      const params = domainObject(value ?? {}, ['profileId', 'hostSessionId'])
      if (params.hostSessionId !== undefined && !isValidHostSessionId(params.hostSessionId)) {
        throw new DomainRpcError('invalid_params', 'Invalid hostSessionId')
      }
      return params.hostSessionId !== undefined ? { hostSessionId: params.hostSessionId } : {}
    },
    handle: async (context, params, binding) => {
      const gui = requireLocalGuiMain(context, binding)
      const transport = await resolveTransport(gui.binding.profileId)
      return { detached: transport.detach(gui.connection.id, params.hostSessionId) }
    }
  })

  registry.register({
    method: 'browser.host.respond',
    refs: KEYS,
    scope: 'profile',
    capability: BROWSER_HOST_CAPABILITY,
    requiredCapabilities: [PROFILES_V1_CAPABILITY, BROWSER_HOST_CAPABILITY],
    validate: validateRespondParams,
    handle: async (context, params, binding) => {
      const gui = requireLocalGuiMain(context, binding)
      const transport = await resolveTransport(gui.binding.profileId)
      return transport.respond(gui.connection.id, gui.binding.profileId, gui.binding.epoch, params)
    }
  })

  registry.register({
    method: 'browser.host.control',
    refs: 'none',
    scope: 'profile',
    capability: BROWSER_HOST_CAPABILITY,
    requiredCapabilities: [PROFILES_V1_CAPABILITY, BROWSER_HOST_CAPABILITY],
    validate: (value) => {
      const params = parseBrowserHostControlParams(value)
      if (!params) throw new DomainRpcError('invalid_params', 'Invalid browser control request')
      return params
    },
    handle: async (context, params, binding) => {
      const gui = requireLocalGuiMain(context, binding)
      const transport = await resolveTransport(gui.binding.profileId)
      return transport.desktopControl(gui.connection.id, gui.binding.profileId, gui.binding.epoch, params)
    }
  })

  return () => {
    unsubClose()
    unsubDispose()
  }
}
