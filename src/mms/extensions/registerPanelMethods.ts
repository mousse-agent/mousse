/**
 * `extensions.panel.*` daemon methods (design §5.4, §5.5): what a Mousse window's main process calls to list, open and
 * close panels, mount a view under a single-use lease, and serve the guest (package files, media pieces, view state,
 * tool calls). Every method answers only a Mousse window (`clientType: 'gui'`) of the bound profile; every lease-bound
 * call must come from the connection that holds the lease, at the binding it was minted under.
 *
 * The method names and payloads match `src/main/extensions/registerExtensionIpc.ts`.
 */
import { EXTENSION_ID_PATTERN } from '../../shared/extensions/manifest'
import {
  EXTENSION_PANEL_SNAPSHOT_MAX_BYTES,
  EXTENSION_PANEL_SUMMON_PAYLOAD_MAX_BYTES,
  type ExtensionPanelCloseRequest,
  type ExtensionPanelCloseResponse,
  type ExtensionPanelListRequest,
  type ExtensionPanelListResponse,
  type ExtensionPanelOpenRequest,
  type ExtensionPanelOpenResponse,
  type ExtensionPanelOwnerKind
} from '../../shared/extensions/types'
import { DomainRpcError, domainObject, type DomainHandlerRegistry } from '../protocol/domainRegistry'
import type { HandlerContext } from '../protocol/handlers'
import { EXTENSIONS_CAPABILITY } from './registerMethods'
import { ExtensionMediaLeaseError, type ExtensionMediaLeaseStore } from './ExtensionMediaLeaseStore'
import { ExtensionPanelError, jsonBytes, type ExtensionPanelGuiConnection, type ExtensionPanelSessionService } from './ExtensionPanelSessionService'
import { KEYS, type MethodRefs } from '../../shared/bridge/refDeclarations'

/** What the panel methods need from one profile. */
export interface ExtensionPanelDomainServices {
  panels: ExtensionPanelSessionService
  media: ExtensionMediaLeaseStore
}

export const EXTENSION_PANEL_METHODS = [
  'extensions.panel.listSessions',
  'extensions.panel.open',
  'extensions.panel.close',
  'extensions.panel.attach',
  'extensions.panel.detach',
  'extensions.panel.readPackageAsset',
  'extensions.panel.readMediaPiece',
  'extensions.panel.registerMediaFiles',
  'extensions.panel.saveState',
  'extensions.panel.invokeTool'
] as const

const MAX_ID = 512
const MAX_MEDIA_PATHS = 64

function text(value: unknown, key: string, max = MAX_ID): string {
  if (typeof value !== 'string' || !value || value.length > max) throw new DomainRpcError('invalid_params', `${key} must be text`)
  return value
}

function extensionId(value: unknown): string {
  const id = text(value, 'extensionId', 256)
  if (!EXTENSION_ID_PATTERN.test(id)) throw new DomainRpcError('invalid_params', 'extensionId is not a valid extension id')
  return id
}

function ownerKind(value: unknown): ExtensionPanelOwnerKind {
  if (value !== 'thread' && value !== 'bot') throw new DomainRpcError('invalid_params', 'ownerKind must be thread or bot')
  return value
}

/** The fields of a call the window makes itself, as `T` names them: neither side can add or drop one alone. */
const fieldsOf = <T>(fields: Record<keyof T, true>): string[] => ['profileId', ...Object.keys(fields)]

function whole(value: unknown, key: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new DomainRpcError('invalid_params', `${key} must be a whole number`)
  return value
}

function refusal(error: unknown): never {
  if (error instanceof DomainRpcError) throw error
  if (error instanceof ExtensionPanelError || error instanceof ExtensionMediaLeaseError) throw new DomainRpcError(error.code, error.message)
  throw new DomainRpcError('extension_failed', error instanceof Error ? error.message : 'The panel action failed.')
}

/** The calling window's connection, as the session service delivers to it. */
function guiConnection(context: HandlerContext): ExtensionPanelGuiConnection {
  const connection = context.connection
  if (connection?.clientType !== 'gui' || !connection.emitConnectionEvent) {
    throw new DomainRpcError('forbidden', 'Extension panels open only in a Mousse window on this computer.')
  }
  const emit = connection.emitConnectionEvent
  return { id: connection.id, emit: (type, data) => emit(type, data, connection.lifetime), lifetime: connection.lifetime }
}

/** What a lease-bound call is checked against: the holding connection and its current binding. */
function leaseCheck(context: HandlerContext): { connectionId: string; bindingEpoch?: number } {
  return { connectionId: context.connection!.id, ...(context.connection?.binding ? { bindingEpoch: context.connection.binding.epoch } : {}) }
}

/** One `extensions.panel.*` method as `registerPanelMethods` registers it: its references are declared. */
export type ExtensionPanelMethodHandler<P> = {
  method: (typeof EXTENSION_PANEL_METHODS)[number]
  validate: (params: unknown) => P
  handle: (services: ExtensionPanelDomainServices, params: P, context: HandlerContext, connection: ExtensionPanelGuiConnection) => Promise<unknown>
  refs: MethodRefs
}

/**
 * A panel's owner is a thread or a bot of this computer (`ownerKind`, `ownerId`): the key rule finds threads only, so an
 * owner that is a bot is read by its kind (left to the codec that reads `ownerKind`).
 */
const PANEL_REFS: MethodRefs = KEYS

export function registerPanelMethods(domains: DomainHandlerRegistry, domainFor: (profileId: string) => Promise<ExtensionPanelDomainServices | undefined>): void {
  const bound = async (binding: { profileId: string } | undefined): Promise<ExtensionPanelDomainServices> => {
    if (!binding) throw new DomainRpcError('profile_required', 'Extension panels need a profile')
    const services = await domainFor(binding.profileId)
    if (!services) throw new DomainRpcError('extensions_unavailable', 'Extensions are not available in this profile.')
    return services
  }
  type Handler<P> = ExtensionPanelMethodHandler<P>
  const register = <P>(handler: Handler<P>): void => {
    domains.register({
      method: handler.method,
      refs: handler.refs,
      scope: 'profile',
      capability: EXTENSIONS_CAPABILITY,
      validate: handler.validate,
      async handle(context: HandlerContext, params: P, binding: { profileId: string } | undefined) {
        const connection = guiConnection(context)
        try {
          const services = await bound(binding)
          services.panels.noteConnection(connection)
          return await handler.handle(services, params, context, connection)
        } catch (error) {
          refusal(error)
        }
      }
    })
  }

  register({
    method: 'extensions.panel.listSessions',
    refs: PANEL_REFS,
    validate: (params) => {
      const p = domainObject(params ?? {}, fieldsOf<ExtensionPanelListRequest>({ ownerKind: true, ownerId: true }))
      if (p.ownerKind === undefined && p.ownerId === undefined) return {}
      return { owner: { ownerKind: ownerKind(p.ownerKind), ownerId: text(p.ownerId, 'ownerId') } }
    },
    handle: async ({ panels }, params): Promise<ExtensionPanelListResponse> => ({ sessions: await panels.listSessions(params.owner) })
  })
  register({
    method: 'extensions.panel.open',
    refs: PANEL_REFS,
    validate: (params) => {
      const p = domainObject(params, fieldsOf<ExtensionPanelOpenRequest>({ extensionId: true, panelId: true, ownerKind: true, ownerId: true, focus: true, payload: true }))
      if (p.focus !== undefined && typeof p.focus !== 'boolean') throw new DomainRpcError('invalid_params', 'focus must be true or false')
      if (jsonBytes(p.payload) > EXTENSION_PANEL_SUMMON_PAYLOAD_MAX_BYTES) throw new DomainRpcError('too_large', 'The panel payload is too large.')
      return {
        extensionId: extensionId(p.extensionId),
        panelId: text(p.panelId, 'panelId', 128),
        owner: { ownerKind: ownerKind(p.ownerKind), ownerId: text(p.ownerId, 'ownerId') },
        focus: p.focus as boolean | undefined,
        payload: p.payload
      }
    },
    handle: ({ panels }, params): Promise<ExtensionPanelOpenResponse> => panels.openPanel(params.owner, { extensionId: params.extensionId, panelId: params.panelId, focus: params.focus, payload: params.payload })
  })
  register({
    method: 'extensions.panel.close',
    refs: PANEL_REFS,
    validate: (params) => ({ sessionKey: text(domainObject(params, fieldsOf<ExtensionPanelCloseRequest>({ sessionKey: true })).sessionKey, 'sessionKey', 1024) }),
    handle: ({ panels }, params): Promise<ExtensionPanelCloseResponse> => panels.closePanel(params.sessionKey)
  })
  register({
    method: 'extensions.panel.attach',
    refs: PANEL_REFS,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'extensionId', 'panelId', 'ownerKind', 'ownerId', 'windowId', 'bindingEpoch', 'sinceSeq'])
      return {
        extensionId: extensionId(p.extensionId),
        panelId: text(p.panelId, 'panelId', 128),
        ownerKind: ownerKind(p.ownerKind),
        ownerId: text(p.ownerId, 'ownerId'),
        windowId: text(p.windowId, 'windowId', 128),
        bindingEpoch: whole(p.bindingEpoch, 'bindingEpoch'),
        profileId: text(p.profileId, 'profileId', 256),
        ...(p.sinceSeq !== undefined ? { sinceSeq: whole(p.sinceSeq, 'sinceSeq') } : {})
      }
    },
    handle: async ({ panels }, params, context, connection) => {
      // The window names its own binding; it must be the one the daemon admitted it under.
      const binding = context.connection?.binding
      if (binding && (binding.profileId !== params.profileId || binding.epoch !== params.bindingEpoch)) {
        throw new DomainRpcError('profile_mismatch', 'The window is bound to another profile.')
      }
      return panels.attach(params, connection)
    }
  })
  register({
    method: 'extensions.panel.detach',
    refs: PANEL_REFS,
    validate: (params) => ({ leaseId: text(domainObject(params, ['profileId', 'leaseId']).leaseId, 'leaseId', 128) }),
    handle: async ({ panels }, params, context) => {
      panels.detach(params.leaseId, context.connection!.id)
      return { ok: true }
    }
  })
  register({
    method: 'extensions.panel.readPackageAsset',
    refs: PANEL_REFS,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'leaseId', 'path'])
      return { leaseId: text(p.leaseId, 'leaseId', 128), path: text(p.path, 'path', 1024) }
    },
    handle: ({ panels }, params, context) => panels.readPackageAsset(params.leaseId, params.path, leaseCheck(context))
  })
  register({
    method: 'extensions.panel.readMediaPiece',
    refs: PANEL_REFS,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'leaseId', 'assetId', 'offset', 'length'])
      return { leaseId: text(p.leaseId, 'leaseId', 128), assetId: text(p.assetId, 'assetId', 128), offset: whole(p.offset, 'offset'), length: whole(p.length, 'length') }
    },
    handle: ({ panels, media }, params, context) => {
      panels.liveLease(params.leaseId, leaseCheck(context))
      return media.readMediaPiece(params)
    }
  })
  register({
    method: 'extensions.panel.registerMediaFiles',
    refs: PANEL_REFS,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'leaseId', 'paths'])
      if (!Array.isArray(p.paths) || p.paths.length > MAX_MEDIA_PATHS) throw new DomainRpcError('invalid_params', 'paths must be a short list')
      return { leaseId: text(p.leaseId, 'leaseId', 128), paths: p.paths.map((path) => text(path, 'paths', 4096)) }
    },
    handle: async ({ panels, media }, params, context) => {
      const lease = panels.liveLease(params.leaseId, leaseCheck(context))
      const record = panels.activeRecord(lease.extensionId)
      const { capabilities } = panels.panelOf(record, lease.panelId)
      if (!capabilities.media || !record.approvedAuthority.permissions.includes('sidePanel:media')) {
        throw new DomainRpcError('forbidden', 'This panel may not open media files.')
      }
      return media.registerFiles(params.leaseId, params.paths)
    }
  })
  register({
    method: 'extensions.panel.saveState',
    refs: PANEL_REFS,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'leaseId', 'state'])
      if (jsonBytes(p.state) > EXTENSION_PANEL_SNAPSHOT_MAX_BYTES) throw new DomainRpcError('too_large', 'The panel state is too large.')
      return { leaseId: text(p.leaseId, 'leaseId', 128), state: p.state }
    },
    handle: async ({ panels }, params, context) => {
      await panels.saveViewState(params.leaseId, params.state, leaseCheck(context))
      return { ok: true }
    }
  })
  register({
    method: 'extensions.panel.invokeTool',
    refs: PANEL_REFS,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'leaseId', 'serverId', 'toolName', 'args', 'userGesture'])
      const args = p.args ?? {}
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new DomainRpcError('invalid_params', 'args must be an object')
      if (jsonBytes(args) > EXTENSION_PANEL_SNAPSHOT_MAX_BYTES) throw new DomainRpcError('too_large', 'The tool arguments are too large.')
      return {
        leaseId: text(p.leaseId, 'leaseId', 128),
        serverId: text(p.serverId, 'serverId', 128),
        toolName: text(p.toolName, 'toolName', 128),
        args: args as Record<string, unknown>,
        // Main sets it from a gesture it saw in the guest; anything but `true` is no gesture.
        userGesture: p.userGesture === true
      }
    },
    handle: ({ panels }, params, context) => panels.invokeTool(params, leaseCheck(context))
  })
}
