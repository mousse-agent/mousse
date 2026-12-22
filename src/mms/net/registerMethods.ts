import { isIP } from 'node:net'
import {
  isAgentReach,
  NET_LOCAL_CAPABILITY,
  NET_LOCAL_METHODS,
  type NetLocalMethod
} from '../../shared/net/local'
import {
  EDITOR_TUNNEL_LOCAL_METHODS,
  type EditorTunnelLocalMethod
} from '../../shared/net/editorProxy'
import { isId, NODE_CAPABILITIES, NET_ERRORS, NetError, type NodeId } from '../../shared/net'
import type { NodePolicyChange } from './store/nodePolicy'
import type { DeviceNicknames } from '../bridge/deviceNicknames'
import { isRunning, letsFinish, type Running } from '../../shared/bridge/workRunning'
import { isJoinVia } from '../../shared/net/via'
import type { BridgeAccessThere } from '../../shared/net/local'
import { validateUpdateThere, type UpdateThereParams } from '../updates/askUpdate'
import { AppError } from '../../shared/errors'
import { isPermissionMode } from '../../shared/permissionMode'
import { DomainHandlerRegistry, DomainRpcError, domainObject } from '../protocol/domainRegistry'
import { KEYS } from '../../shared/bridge/refDeclarations'

export interface NetLocalService {
  request(method: NetLocalMethod, params: Record<string, unknown>): unknown | Promise<unknown>
}

/**
 * Where the profile answers the Bridge methods the engine shares with v1: `bridge.nodes` from the peer directory
 * (v1's rows while v1 is on, then the engine's pairings), and `bridge.policy` from the networking the device is paired
 * over. Without it both go to NetService, as before the engine.
 */
export interface NetBridgeRoutes {
  peers: { nodes(): Promise<unknown>; nicknameKey?(node: NodeId | 'self'): NodeId | 'self' }
  /** The names given devices on this computer only (`bridge.nickname`, `bridge.nicknames`). */
  nicknames?: Pick<DeviceNicknames, 'set' | 'view'>
  /** `bridge.policy` for a device of either networking, with what becomes of the turns it runs here (`Running`). */
  setPolicy(node: NodeId, change: NodePolicyChange, running?: Running): Promise<unknown>
  /** `bridge.revoke`, the same way. */
  revoke(node: NodeId, running?: Running): Promise<unknown>
  engine: {
    isEngine(node: NodeId): boolean
    updateThere(params: UpdateThereParams): Promise<unknown>
    accessThere(node: NodeId): Promise<BridgeAccessThere>
  }
}
const keys: Record<NetLocalMethod, readonly string[]> = {
  'net.transport.list': [],
  'net.transport.configure': ['id', 'enabled', 'settings'],
  'net.transport.action.describe': ['id', 'action', 'settings'],
  'net.transport.action.apply': ['id', 'action', 'settings'],
  'net.transport.action.undo': ['id', 'action', 'settings'],
  'net.routes': [],
  'net.ssh.check': ['host'],
  'net.ssh.trust': ['host', 'fingerprint', 'acknowledgeChanged'],
  'net.ssh.plan': ['host', 'name', 'port'],
  'net.ssh.list': [],
  'net.ssh.setup.begin': ['host', 'name', 'port'],
  'net.ssh.setup.status': ['id'],
  'net.ssh.setup.cancel': ['id'],
  'net.ssh.setup.retry': ['id'],
  'net.ssh.undo': ['id'],
  'net.ssh.update': ['id'],
  'net.ssh.rename': ['id', 'endpoint'],
  'net.ssh.approve': ['node', 'endpoint'],
  'net.ssh.target': ['node'],
  'net.editor.ssh.status': [],
  'net.editor.ssh.prepare': [],
  'net.editor.ssh.enable': [],
  'net.editor.ssh.disable': [],
  'net.editor.ssh.ack': [],
  'net.editor.alias': [],
  'net.editor.probe': ['node'],
  'net.init': ['name', 'listen', 'host', 'port', 'passphrase'],
  'net.disable': [],
  'net.status': [],
  'net.doctor': [],
  'net.protect': ['passphrase'],
  'net.unlock': ['passphrase'],
  'net.authority.transfer': ['node'],
  'net.authority.status': [],
  'net.recovery.export': ['passphrase'],
  'net.recovery.import': ['file', 'passphrase', 'becomeAuthority'],
  'bridge.invite': ['ttlMs', 'name', 'caps'],
  'bridge.join': ['invite', 'name', 'passphrase', 'via'],
  'net.join.retry': ['passphrase'],
  'net.join.abandon': [],
  'net.startOver.check': [],
  'net.startOver': [],
  'net.computer.reset': [],
  'net.link.make': ['name', 'passphrase'],
  'net.link.check': ['link'],
  'net.link.paste': ['link', 'name', 'passphrase', 'startOver'],
  'bridge.nodes': [],
  'bridge.revoke': ['node', 'running'],
  'bridge.rename': ['node', 'name'],
  'bridge.nickname': ['node', 'name'],
  'bridge.nicknames': [],
  'bridge.setCaps': ['node', 'caps'],
  'bridge.setKind': ['node', 'kind'],
  'bridge.policy': ['node', 'blocked', 'maxPermissionMode', 'terminal', 'editor', 'agentReach', 'work', 'running'],
  'bridge.connect': ['node'],
  'bridge.disconnect': ['node'],
  'bridge.allow': ['node'],
  'bridge.access.there': ['node'],
  'net.update.there': ['node', 'step', 'version', 'rollout', 'job', 'runningTurns'],
  'bridge.workOnThreads': ['enabled'],
  'bridge.editorServer': ['system']
}
const SSH_ID = /^[A-Za-z0-9_-]{1,64}$/u
const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/u
/** Bounded shapes for the remote machine methods; the host and name get their full checks in the bootstrap. */
function validateSsh(method: NetLocalMethod, params: Record<string, unknown>): void {
  const bad = (message: string): never => {
    throw new DomainRpcError('invalid_params', message)
  }
  const text = (value: unknown, limit: number) =>
    typeof value === 'string' && value.length > 0 && value.length <= limit
  if (['net.ssh.check', 'net.ssh.trust', 'net.ssh.plan', 'net.ssh.setup.begin'].includes(method)) {
    if (!text(params.host, 253)) bad('A host is required')
  }
  if (['net.ssh.plan', 'net.ssh.setup.begin'].includes(method)) {
    if (!text(params.name, 256)) bad('A device name is required')
    if (
      params.port !== undefined &&
      (!Number.isInteger(params.port) || Number(params.port) < 1 || Number(params.port) > 65535)
    )
      bad('The daemon port must be 1–65535')
  }
  if (method === 'net.ssh.trust') {
    if (typeof params.fingerprint !== 'string' || !FINGERPRINT.test(params.fingerprint))
      bad('A SHA256 host key fingerprint is required')
    if (params.acknowledgeChanged !== undefined && typeof params.acknowledgeChanged !== 'boolean')
      bad('acknowledgeChanged must be boolean')
  }
  if (
    [
      'net.ssh.setup.status',
      'net.ssh.setup.cancel',
      'net.ssh.setup.retry',
      'net.ssh.undo',
      'net.ssh.update',
      'net.ssh.rename'
    ].includes(method) &&
    (typeof params.id !== 'string' || !SSH_ID.test(params.id))
  )
    bad('A remote machine record id is required')
  if (['net.ssh.rename', 'net.ssh.approve'].includes(method) && !text(params.endpoint, 253))
    bad('An SSH endpoint is required')
  if (['net.ssh.approve', 'net.ssh.target'].includes(method) && !isId('node', params.node))
    bad('A node identity is required')
}

function validate(method: NetLocalMethod, value: unknown): Record<string, unknown> {
  const params = domainObject(value ?? {}, ['profileId', ...keys[method]])
  if (
    ['net.unlock', 'net.recovery.export', 'net.recovery.import'].includes(method) &&
    params.passphrase === undefined
  )
    throw new DomainRpcError('invalid_params', 'A passphrase is required')
  if (
    params.passphrase !== undefined &&
    (typeof params.passphrase !== 'string' ||
      !params.passphrase.length ||
      Buffer.byteLength(params.passphrase) > 4096 ||
      Buffer.from(params.passphrase, 'utf8').toString('utf8') !== params.passphrase)
  )
    throw new DomainRpcError('invalid_params', 'Passphrase is outside its bounds')
  // A nickname may be empty or null: that clears it.
  if (
    method !== 'bridge.nickname' &&
    params.name !== undefined &&
    (typeof params.name !== 'string' || !params.name.trim() || Array.from(params.name).length > 256)
  )
    throw new DomainRpcError('invalid_params', 'Name must contain 1–256 characters')
  if (params.listen !== undefined && typeof params.listen !== 'boolean')
    throw new DomainRpcError('invalid_params', 'listen must be boolean')
  if (
    method === 'net.init' &&
    params.host !== undefined &&
    (typeof params.host !== 'string' || !isIP(params.host))
  )
    throw new DomainRpcError('invalid_params', 'Listener host must be an IP address')
  if (
    method === 'net.init' &&
    params.port !== undefined &&
    (!Number.isInteger(params.port) || Number(params.port) < 0 || Number(params.port) > 65535)
  )
    throw new DomainRpcError('invalid_params', 'Listener port must be 0–65535')
  if (
    method === 'net.init' &&
    (params.host !== undefined || params.port !== undefined) &&
    params.listen !== true
  )
    throw new DomainRpcError('invalid_params', 'host and port require listen')
  if (method.startsWith('net.ssh.')) validateSsh(method, params)
  if (params.via !== undefined && (method !== 'bridge.join' || !isJoinVia(params.via)))
    throw new DomainRpcError('invalid_params', 'via must be ws://127.0.0.1:<port>/mousse-net')
  if (
    params.ttlMs !== undefined &&
    (!Number.isSafeInteger(params.ttlMs) ||
      Number(params.ttlMs) < 1 ||
      Number(params.ttlMs) > 7 * 86400_000)
  )
    throw new DomainRpcError('invalid_params', 'Invite lifetime is outside its bounds')
  if (
    params.caps !== undefined &&
    (!Array.isArray(params.caps) ||
      !params.caps.length ||
      params.caps.some((cap) => !(NODE_CAPABILITIES as readonly unknown[]).includes(cap)) ||
      new Set(params.caps).size !== params.caps.length)
  )
    throw new DomainRpcError('invalid_params', 'Invalid node capabilities')
  if (
    [
      'bridge.revoke',
      'bridge.rename',
      'bridge.setCaps',
      'bridge.setKind',
      'bridge.policy',
      'bridge.connect',
      'bridge.disconnect',
      'bridge.allow',
      'bridge.access.there',
      'net.update.there',
      'net.editor.probe',
      'net.authority.transfer'
    ].includes(method) &&
    !isId('node', params.node)
  )
    throw new DomainRpcError('invalid_params', 'A node identity is required')
  if (method === 'bridge.setKind' && params.kind !== 'computer' && params.kind !== 'phone')
    throw new DomainRpcError('invalid_params', 'kind must be computer or phone')
  if (method === 'bridge.setCaps' && params.caps === undefined)
    throw new DomainRpcError('invalid_params', 'A capability list is required')
  if (
    method === 'bridge.workOnThreads' &&
    params.enabled !== undefined &&
    typeof params.enabled !== 'boolean'
  )
    throw new DomainRpcError('invalid_params', 'enabled must be boolean')
  if (
    method === 'bridge.editorServer' &&
    params.system !== undefined &&
    typeof params.system !== 'boolean'
  )
    throw new DomainRpcError('invalid_params', 'system must be boolean')
  if (method === 'bridge.policy') {
    if (
      params.blocked === undefined &&
      params.maxPermissionMode === undefined &&
      params.terminal === undefined &&
      params.editor === undefined &&
      params.agentReach === undefined &&
      params.work === undefined
    )
      throw new DomainRpcError('invalid_params', 'Choose a limit to change')
    if (params.work !== undefined && typeof params.work !== 'boolean')
      throw new DomainRpcError('invalid_params', 'work must be boolean')
    if (params.blocked !== undefined && typeof params.blocked !== 'boolean')
      throw new DomainRpcError('invalid_params', 'blocked must be boolean')
    if (params.terminal !== undefined && typeof params.terminal !== 'boolean')
      throw new DomainRpcError('invalid_params', 'terminal must be boolean')
    if (params.editor !== undefined && typeof params.editor !== 'boolean')
      throw new DomainRpcError('invalid_params', 'editor must be boolean')
    if (params.maxPermissionMode !== undefined && !isPermissionMode(params.maxPermissionMode))
      throw new DomainRpcError('invalid_params', 'Unknown permission mode')
    if (params.agentReach !== undefined && !isAgentReach(params.agentReach))
      throw new DomainRpcError('invalid_params', 'agentReach must be none, launched or all')
    if (letsFinish(params.running as Running | undefined) && params.blocked === true)
      throw new DomainRpcError('invalid_params', 'Blocking a device stops what it runs here')
  }
  if (params.running !== undefined && !isRunning(params.running))
    throw new DomainRpcError('invalid_params', 'running must be ask, or the answer to it')
  if (
    method === 'net.recovery.import' &&
    (params.becomeAuthority !== true ||
      typeof params.file !== 'string' ||
      !/^[A-Za-z0-9_-]+$/.test(params.file) ||
      params.file.length > 22000)
  )
    throw new DomainRpcError(
      'invalid_params',
      'A bounded recovery file and explicit authority selection are required'
    )
  if (
    (method === 'net.link.check' || method === 'net.link.paste') &&
    (typeof params.link !== 'string' ||
      !params.link.trim().startsWith('ml1_') ||
      params.link.length > 4096)
  )
    throw new DomainRpcError('invalid_params', 'A connect link is required')
  if (params.startOver !== undefined && typeof params.startOver !== 'boolean')
    throw new DomainRpcError('invalid_params', 'startOver must be boolean')
  if (
    method === 'bridge.nickname' &&
    ((params.node !== 'self' && !isId('node', params.node)) ||
      (params.name !== undefined && params.name !== null && (typeof params.name !== 'string' || params.name.length > 1024)))
  )
    throw new DomainRpcError('invalid_params', 'A node id (or self) and a name or nothing are required')
  if (method === 'bridge.rename' && params.name === undefined)
    throw new DomainRpcError('invalid_params', 'A node name is required')
  if (
    method === 'bridge.join' &&
    (typeof params.invite !== 'string' ||
      !params.invite.startsWith('mj1_') ||
      params.invite.length > 64 * 1024)
  )
    throw new DomainRpcError('invalid_params', 'A node invite is required')
  if (
    method === 'net.transport.configure' &&
    (typeof params.id !== 'string' ||
      !/^[a-z][a-z0-9.-]{0,63}$/.test(params.id) ||
      typeof params.enabled !== 'boolean' ||
      // Switching a transport off may omit settings: the saved ones are kept.
      (params.settings === undefined
        ? params.enabled !== false
        : !params.settings ||
          typeof params.settings !== 'object' ||
          Array.isArray(params.settings) ||
          Buffer.byteLength(JSON.stringify(params.settings)) > 16 * 1024))
  )
    throw new DomainRpcError('invalid_params', 'A bounded transport configuration is required')
  if (
    method.startsWith('net.transport.action.') &&
    (typeof params.id !== 'string' ||
      !/^[a-z][a-z0-9.-]{0,63}$/.test(params.id) ||
      typeof params.action !== 'string' ||
      !/^[a-z][a-z0-9-]{0,31}$/.test(params.action) ||
      // Undo may leave the settings out and use the stored ones.
      (params.settings === undefined
        ? method !== 'net.transport.action.undo'
        : !params.settings ||
          typeof params.settings !== 'object' ||
          Array.isArray(params.settings) ||
          Buffer.byteLength(JSON.stringify(params.settings)) > 16 * 1024))
  )
    throw new DomainRpcError('invalid_params', 'A bounded add-on action request is required')
  return params
}

/** The service that holds the editor tunnels of one profile's local connections. */
export interface EditorTunnelLocalService {
  editorTunnelRequest(
    method: EditorTunnelLocalMethod,
    params: Record<string, unknown>,
    connection: { id: string; lifetime?: AbortSignal }
  ): unknown | Promise<unknown>
  editorTunnelConnectionClosed(connection: string): void
}
const tunnelKeys: Record<EditorTunnelLocalMethod, readonly string[]> = {
  'net.editor.tunnel.open': ['node'],
  'net.editor.tunnel.read': ['tunnel', 'waitMs'],
  'net.editor.tunnel.write': ['tunnel', 'data'],
  'net.editor.tunnel.end': ['tunnel'],
  'net.editor.tunnel.close': ['tunnel']
}

/**
 * The four methods `mousse-cli net ssh-proxy` uses to carry an editor's SSH over a tunnel. They need the
 * connection (a tunnel belongs to the one that opened it), so they are not part of `registerNetMethods`.
 * A routed call from another computer never gets here: the router only forwards the methods it lists.
 */
export function registerEditorTunnelMethods(
  registry: DomainHandlerRegistry,
  forProfile: (id: string) => EditorTunnelLocalService | Promise<EditorTunnelLocalService>
): void {
  // Weak, so a profile service that was stopped and rebuilt is not kept alive by this list.
  const known = new Set<WeakRef<EditorTunnelLocalService>>()
  registry.onConnectionClosed((id) => {
    for (const ref of [...known]) {
      const service = ref.deref()
      if (service) service.editorTunnelConnectionClosed(id)
      else known.delete(ref)
    }
  })
  // A connection's tunnels also end with its lifetime signal, which aborts when its profile binding changes.
  for (const method of EDITOR_TUNNEL_LOCAL_METHODS)
    registry.register({
      method, refs: KEYS,
      scope: 'profile',
      capability: NET_LOCAL_CAPABILITY,
      requiredCapabilities: [NET_LOCAL_CAPABILITY],
      validate: (params) => {
        try {
          const value = domainObject(params ?? {}, ['profileId', ...tunnelKeys[method]])
          if (method === 'net.editor.tunnel.open' && !isId('node', value.node))
            throw new DomainRpcError('invalid_params', 'A node identity is required')
          if (method !== 'net.editor.tunnel.open' && typeof value.tunnel !== 'string')
            throw new DomainRpcError('invalid_params', 'A tunnel is required')
          if (
            method === 'net.editor.tunnel.write' &&
            (typeof value.data !== 'string' || value.data.length > 64 * 1024)
          )
            throw new DomainRpcError('invalid_params', 'Bytes are required')
          if (
            method === 'net.editor.tunnel.read' &&
            value.waitMs !== undefined &&
            (!Number.isSafeInteger(value.waitMs) || Number(value.waitMs) < 0)
          )
            throw new DomainRpcError('invalid_params', 'waitMs must be a number of milliseconds')
          return value
        } catch (error) {
          if (error instanceof DomainRpcError) throw publicError('bad_request')
          throw error
        }
      },
      async handle(context, params, binding) {
        const connection = context.connection
        // Only a program of this computer, with the owner's token. A routed call carries the other computer.
        if (!connection || connection.bridgeCaller || connection.clientType === 'bridge')
          throw publicError('forbidden')
        try {
          const service = await forProfile(binding!.profileId)
          if (![...known].some((ref) => ref.deref() === service)) known.add(new WeakRef(service))
          return await service.editorTunnelRequest(method, params, {
            id: connection.id,
            ...(connection.lifetime ? { lifetime: connection.lifetime } : {})
          })
        } catch (error) {
          if (error instanceof NetError) throw publicError(error.code, error)
          throw error
        }
      }
    })
}

/** Methods whose errors carry a reason (and for a join, the other computer's name) for the screen to word. */
const DETAILED_METHODS: ReadonlySet<NetLocalMethod> = new Set([
  'bridge.join',
  'net.join.retry',
  'net.startOver',
  'net.link.make',
  'net.link.paste'
])
function publicError(code: keyof typeof NET_ERRORS, cause?: unknown, details?: unknown): AppError {
  const entry = NET_ERRORS[code]
  return new AppError(
    {
      code,
      message: entry.message,
      ...(details === undefined ? {} : { details }),
      errorInfo: { category: entry.category, retryable: entry.retryable }
    },
    cause
  )
}

/** Local owner IPC only. Remote peers cannot invoke this registry through Bridge. */
export function registerNetMethods(
  registry: DomainHandlerRegistry,
  forProfile: (id: string) => NetLocalService | Promise<NetLocalService>,
  routes?: (id: string) => NetBridgeRoutes | Promise<NetBridgeRoutes>
): void {
  for (const method of NET_LOCAL_METHODS)
    registry.register({
      method, refs: KEYS,
      scope: 'profile',
      capability: NET_LOCAL_CAPABILITY,
      requiredCapabilities: [NET_LOCAL_CAPABILITY],
      validate: (params) => {
        try {
          if (
            method === 'bridge.join' &&
            params &&
            typeof params === 'object' &&
            typeof (params as Record<string, unknown>).invite === 'string' &&
            ((params as Record<string, unknown>).invite as string).length > 64 * 1024
          )
            throw publicError('too_large')
          return validate(method, params)
        } catch (error) {
          if (error instanceof DomainRpcError) throw publicError('bad_request')
          throw error
        }
      },
      async handle(_context, params, binding) {
        try {
          if (routes && method === 'bridge.nodes') return await (await routes(binding!.profileId)).peers.nodes()
          if (method === 'bridge.nickname' || method === 'bridge.nicknames') {
            const profile = routes && (await routes(binding!.profileId))
            const nicknames = profile?.nicknames
            if (!profile || !nicknames) throw new NetError('disabled')
            if (method === 'bridge.nicknames') return nicknames.view()
            const { node, name } = params as { node: NodeId | 'self'; name?: string | null }
            // This computer's own id is kept as `self`, where every list looks for it.
            return nicknames.set(profile.peers.nicknameKey?.(node) ?? node, name)
          }
          if (routes && method === 'net.update.there') {
            const { engine } = await routes(binding!.profileId)
            const p = validateUpdateThere(params as Record<string, unknown>)
            if (engine.isEngine(p.node as NodeId)) return await engine.updateThere(p)
          }
          if (routes && method === 'bridge.access.there') {
            const { engine } = await routes(binding!.profileId)
            const { node } = params as { node: NodeId }
            if (engine.isEngine(node)) return await engine.accessThere(node)
          }
          if (routes && method === 'bridge.revoke') {
            const { node, running } = params as { node: NodeId; running?: Running }
            return await (await routes(binding!.profileId)).revoke(node, running)
          }
          if (routes && method === 'bridge.policy') {
            const { node, running, ...change } = params as { node: NodeId; running?: Running } & NodePolicyChange
            const profile = await routes(binding!.profileId)
            try {
              return await profile.setPolicy(node, change, running)
            } catch (error) {
              // The networking words its refusals for the window (a device this computer's version can't reach).
              if (!(error instanceof NetError)) throw error
              const entry = NET_ERRORS[error.code]
              throw new AppError(
                {
                  code: error.code,
                  message: error.message || entry.message,
                  ...(error.details === undefined ? {} : { details: error.details }),
                  errorInfo: { category: entry.category, retryable: entry.retryable }
                },
                error
              )
            }
          }
          return await (await forProfile(binding!.profileId)).request(method, params)
        } catch (error) {
          if (error instanceof NetError)
            throw publicError(error.code, error, DETAILED_METHODS.has(method) ? error.details : undefined)
          throw error
        }
      }
    })
}
