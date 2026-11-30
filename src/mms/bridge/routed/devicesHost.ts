import type { NodeId } from '../../../shared/net'
import { NetError } from '../../../shared/net/errors'
import { isAgentReach, isBotLevel, type BridgeNodePolicy } from '../../../shared/net/local'
import type { NetEngineDevice } from '../../../shared/netEngine/local'
import { isPermissionMode } from '../../../shared/permissionMode'
import {
  cutsCaller,
  devicesAccess,
  DEVICES_CHANGED_THERE,
  DEVICES_NEEDS_CONFIRM,
  policyRevision,
  REMOTE_POLICY_FIELDS,
  shortRevision,
  workOnThreadsRevision,
  type RemoteDevice,
  type RemoteDevicePolicyChange,
  type RemoteDevicesLevel,
  type RemoteDevicesOperation,
  type RemoteDevicesReceipt,
  type RemoteDevicesView
} from '../../../shared/bridge/remoteDevices'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { NodePolicy, NodePolicyChange } from '../../net/store/nodePolicy'
import type { PeerRow } from '../peers'

/** What the host reads and changes: the same owner functions this computer's own Devices page calls. */
export interface DevicesHostPorts {
  policy: { get(node: NodeId): NodePolicy | BridgeNodePolicy; list(): Array<NodePolicy | BridgeNodePolicy> }
  /** "Let my other devices work here" on this computer. */
  workOnThreads(): boolean
  /** The `bridge.nodes` rows: both networkings' devices. */
  rows(): Promise<PeerRow[]>
  /** The same rows, without waiting: the engine's pairings only (for the revision the lists carry). */
  engineRows(): PeerRow[]
  /** The engine's pairings as its Devices page reads them (which way, the class of route); none while it is off. */
  engineDevices(): NetEngineDevice[]
  /** `bridge.policy` for one device. `applied: false`: saved, but networking has not applied it yet. */
  setPolicy(device: NodeId, change: NodePolicyChange): Promise<{ applied: boolean }>
  /** Removes the device (the whole pairing). */
  remove(device: NodeId): Promise<void>
  setWorkOnThreads(on: boolean): Promise<void>
  /** Tells this computer's own windows a change from another computer was applied, so its Devices page reads again. */
  changed(): void
}

const refused = (code: string, message: string, details?: unknown): DomainRpcError =>
  new DomainRpcError(code, message, details)

/** Reads a NetError of an owner function as the refusal it is: it changed nothing. */
function asRefusal(error: unknown): unknown {
  if (error instanceof NetError)
    return refused(error.code, error.message || 'That computer refused the change.', error.details)
  return error
}

const policyOf = (policy: NodePolicy | BridgeNodePolicy): BridgeNodePolicy => ({
  blocked: policy.blocked,
  maxPermissionMode: policy.maxPermissionMode,
  terminal: policy.terminal,
  editor: policy.editor,
  ...(policy.bots === undefined ? {} : { bots: policy.bots }),
  ...(policy.agentReach === undefined ? {} : { agentReach: policy.agentReach }),
  ...(policy.work === undefined ? {} : { work: policy.work })
})

/**
 * Settings → Devices of this computer, for another of the user's computers (`devices.*` rows). It decides in one place
 * (`level`), from this computer's own row for the caller, on every read and every write and again after any wait:
 * Full control changes, any other row views, a blocked caller or "Let my other devices work here" off gets nothing.
 * A write is one owner operation, compared against the row revision the caller saw, applied in turn with the other
 * writes, and answered with what is stored now. A write that ends the caller's own Full control here needs `confirmed`.
 */
export class DevicesHost {
  private chain: Promise<unknown> = Promise.resolve()

  constructor(private readonly ports: DevicesHostPorts) {}

  level(caller: NodeId): RemoteDevicesLevel {
    return devicesAccess(policyOf(this.ports.policy.get(caller)), this.ports.workOnThreads())
  }

  private require(caller: NodeId, wanted: 'read' | 'full'): void {
    const level = this.level(caller)
    if (level === 'none')
      throw refused('forbidden', 'This computer no longer shares its devices with yours.', { reason: 'blocked' })
    if (wanted === 'full' && level !== 'full')
      throw refused('forbidden', 'Changing devices here needs Full control.', { reason: 'full_control_needed' })
  }

  async read(caller: NodeId): Promise<RemoteDevicesView> {
    this.require(caller, 'read')
    const rows = await this.ports.rows()
    // Checked again after the wait: a block or a lowered level in between answers nothing.
    this.require(caller, 'read')
    const engine = new Map(this.ports.engineDevices().map((device) => [device.node, device]))
    const on = this.ports.workOnThreads()
    return {
      v: 1,
      level: this.level(caller) as 'full' | 'read',
      devices: rows.filter(listed).map((row) => this.project(row, caller, engine.get(row.node))),
      workOnThreads: { on, revision: workOnThreadsRevision(on) }
    }
  }

  /** One row as the caller sees it, with the policy as it is stored now. */
  private project(row: PeerRow, caller: NodeId, engine: NetEngineDevice | undefined): RemoteDevice {
    const policy = policyOf(this.ports.policy.get(row.node))
    const phone = row.kind === 'phone' || engine?.deviceKind === 'phone'
    const online = engine ? engine.online : row.state === 'open' && row.connection !== 'disconnected'
    const direction: RemoteDevice['direction'] = engine
      ? (engine.direction ?? (engine.state === 'finishing' || engine.unfinished ? 'out' : 'both'))
      : phone
        ? 'in'
        : 'both'
    return {
      device: row.node,
      name: row.name || engine?.name || 'Another device',
      kind: phone ? 'phone' : 'computer',
      direction,
      online,
      // Only the class of the route: never its address, nor a relay's.
      ...(online && engine?.route ? { route: engine.route } : {}),
      ...(row.version ? { version: row.version } : {}),
      ...(row.platform ? { platform: row.platform } : {}),
      policy,
      revision: policyRevision(policy),
      ...(row.node === caller ? { caller: true as const } : {})
    }
  }

  /** One `devices.*` write, in turn with the others. */
  write(caller: NodeId, method: string, params: Record<string, unknown>): Promise<RemoteDevicesReceipt> {
    const run = this.chain.then(() => this.writeNow(caller, method, params))
    this.chain = run.catch(() => undefined)
    return run
  }

  private async writeNow(caller: NodeId, method: string, params: Record<string, unknown>): Promise<RemoteDevicesReceipt> {
    const operation = parseOperation(method, params)
    this.require(caller, 'full')
    const revision = params.revision
    const confirmed = params.confirmed === true
    if (operation.kind === 'workOnThreads') {
      const on = this.ports.workOnThreads()
      // The caller reads the page again: a refusal's details carry no values.
      if (revision !== workOnThreadsRevision(on)) throw refused(DEVICES_CHANGED_THERE, 'This was changed there in the meantime.')
      this.cuts(operation, caller, confirmed)
      if (on !== operation.enabled) {
        await this.ports.setWorkOnThreads(operation.enabled).catch((error) => { throw asRefusal(error) })
        this.ports.changed()
      }
      const now = this.ports.workOnThreads()
      return { applied: true, workOnThreads: { on: now, revision: workOnThreadsRevision(now) } }
    }
    const rows = await this.ports.rows()
    // After the wait, the rule again: a block or a lowered level in between refuses the change.
    this.require(caller, 'full')
    const row = rows.filter(listed).find((entry) => entry.node === operation.device)
    if (!row) throw refused('not_found', 'That device is no longer on this computer.')
    const engine = () => this.ports.engineDevices().find((device) => device.node === row.node)
    const current = policyOf(this.ports.policy.get(row.node))
    if (revision !== policyRevision(current)) throw refused(DEVICES_CHANGED_THERE, 'This was changed there in the meantime.')
    this.cuts(operation, caller, confirmed)
    const device = row.node as NodeId
    if (operation.kind === 'remove') {
      await this.ports.remove(device).catch((error) => { throw asRefusal(error) })
      this.ports.changed()
      return { applied: true, removed: true }
    }
    const change: NodePolicyChange = operation.kind === 'block' ? { blocked: operation.blocked } : operation.change
    const { applied } = await this.ports.setPolicy(device, change).catch((error) => { throw asRefusal(error) })
    this.ports.changed()
    return { applied, device: this.project(row, caller, engine()) }
  }

  private cuts(operation: RemoteDevicesOperation, caller: NodeId, confirmed: boolean): void {
    if (!confirmed && cutsCaller(operation, caller, policyOf(this.ports.policy.get(caller))))
      throw refused(DEVICES_NEEDS_CONFIRM, 'This ends your Full control there. Confirm it first.')
  }

  /**
   * The revision of this computer's Devices page the private lists carry: it moves when a device's access, a pairing's
   * name, kind or connection, or "Let my other devices work here" changes. Read without waiting.
   */
  digest(): string {
    return shortRevision([
      this.ports.policy.list().map((policy) => ['node' in policy ? policy.node : '', policyRevision(policyOf(policy))]),
      this.ports.workOnThreads(),
      this.ports.engineRows().map((row) => [row.node, row.name ?? '', row.kind, row.connection, row.version ?? ''])
    ])
  }
}

/** A device this computer's own Devices page lists: not itself, not one removed. */
const listed = (row: PeerRow): boolean => !row.self && !row.revoked

function parseOperation(method: string, params: Record<string, unknown>): RemoteDevicesOperation {
  const bad = (message: string) => refused('bad_request', message)
  if (typeof params.revision !== 'string' || !params.revision) throw bad(`${method} needs the revision it saw.`)
  if (params.confirmed !== undefined && typeof params.confirmed !== 'boolean') throw bad('confirmed is true or false.')
  if (method === 'devices.workOnThreads') {
    if (typeof params.enabled !== 'boolean') throw bad('enabled is true or false.')
    return { kind: 'workOnThreads', enabled: params.enabled }
  }
  const device = params.device
  if (typeof device !== 'string' || !device || device.length > 256) throw bad(`${method} needs a device.`)
  switch (method) {
    case 'devices.remove':
      return { kind: 'remove', device }
    case 'devices.block':
      if (typeof params.blocked !== 'boolean') throw bad('blocked is true or false.')
      return { kind: 'block', device, blocked: params.blocked }
    case 'devices.policy':
      return { kind: 'policy', device, change: parseChange(params.change) }
  }
  throw bad(`${method} is not a change of devices.`)
}

function parseChange(value: unknown): RemoteDevicePolicyChange {
  const bad = (field: string) => refused('bad_request', `change.${field} is not valid.`)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw refused('bad_request', 'change is an object.')
  const fields = value as Record<string, unknown>
  const keys = Object.keys(fields)
  if (!keys.length) throw refused('bad_request', 'Choose something to change.')
  for (const key of keys) if (!(REMOTE_POLICY_FIELDS as readonly string[]).includes(key)) throw bad(key)
  if (fields.maxPermissionMode !== undefined && !isPermissionMode(fields.maxPermissionMode)) throw bad('maxPermissionMode')
  for (const key of ['terminal', 'editor', 'work'] as const)
    if (fields[key] !== undefined && typeof fields[key] !== 'boolean') throw bad(key)
  if (fields.bots !== undefined && !isBotLevel(fields.bots)) throw bad('bots')
  if (fields.agentReach !== undefined && !isAgentReach(fields.agentReach)) throw bad('agentReach')
  return fields as RemoteDevicePolicyChange
}

/** The ports of a profile's own services: the same calls its Devices page makes, for either networking. */
export function devicesHostPorts(
  services: MmsProfileServices,
  policy: DevicesHostPorts['policy']
): DevicesHostPorts {
  const engineOn = () => {
    try {
      return services.netEngine.on()
    } catch {
      return false
    }
  }
  return {
    policy,
    workOnThreads: () => services.net.nodePolicyConfig().workOnThreads !== false,
    rows: async () => (await services.peers.nodes()).nodes,
    engineRows: () => {
      try {
        return services.netEngine.rows()
      } catch {
        return []
      }
    },
    engineDevices: () => (engineOn() ? services.netEngine.status().devices : []),
    setPolicy: async (device, change) => {
      if (!services.netEngine.isEngine(device)) {
        await services.net.request('bridge.policy', { node: device, ...change })
        return { applied: true }
      }
      try {
        await services.netEngine.setPolicy(device, change)
        return { applied: true }
      } catch (error) {
        // Saved, but networking has not applied it yet: a receipt, never a failure (the row says so until it is).
        const reason = (error as { details?: { reason?: unknown } } | undefined)?.details?.reason
        if (error instanceof NetError && (reason === 'role_pending' || reason === 'role_unsupported')) return { applied: false }
        throw error
      }
    },
    remove: async (device) => {
      if (services.netEngine.isEngine(device)) await services.netEngine.pairing().remove(device)
      else await services.net.request('bridge.revoke', { node: device })
    },
    setWorkOnThreads: async (on) => {
      // The engine's own switch while the old networking is off, the old networking's otherwise: one setting either way.
      if (services.net.v1On()) await services.net.request('bridge.workOnThreads', { enabled: on })
      else services.netEngine.setWorkOnThreads(on)
    },
    changed: () => {
      try {
        services.events.emit({
          channel: 'protocol:event',
          data: { type: 'ui.notify', data: { kind: 'net-engine', profileId: services.profileId } }
        })
      } catch {
        // A window that missed it reads again on focus.
      }
    }
  }
}

/** What moves the Devices revision on this computer. */
export interface DevicesRevisionSources {
  policy: { onChange(listener: () => void): () => void }
  events: { on(channel: 'net:updated' | 'protocol:event', handler: (data: unknown) => void): void; off(channel: 'net:updated' | 'protocol:event', handler: (data: unknown) => void): void }
}

/** The windows' notices that say the engine's pairings or a computer's status changed. */
const DEVICE_NOTICES = new Set(['net-engine', 'computer-status'])

/**
 * The revision of this computer's Devices page that its private lists carry (as the model-list revision does): computed
 * again only after a policy, networking or pairing change while someone follows it, and its followers hear only when it
 * really moved, so a status change of no consequence sends no lists record.
 */
export class DevicesRevision {
  private cached: string | undefined
  private readonly listeners = new Set<() => void>()
  private off: (() => void) | undefined

  constructor(
    private readonly host: Pick<DevicesHost, 'digest'>,
    private readonly sources: DevicesRevisionSources
  ) {}

  revision(): string | undefined {
    if (this.off && this.cached !== undefined) return this.cached
    const revision = this.compute()
    if (this.off) this.cached = revision
    return revision
  }

  private compute(): string | undefined {
    try {
      return this.host.digest()
    } catch {
      return undefined
    }
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    if (!this.off) this.follow()
    return () => {
      if (!this.listeners.delete(listener) || this.listeners.size) return
      this.off?.()
      this.off = undefined
      this.cached = undefined
    }
  }

  private follow(): void {
    this.cached = this.compute()
    const changed = (): void => {
      const next = this.compute()
      if (next === this.cached) return
      this.cached = next
      for (const listener of [...this.listeners]) {
        try {
          listener()
        } catch {
          // One follower's failure never keeps the others from hearing.
        }
      }
    }
    const notice = (data: unknown): void => {
      const event = data as { type?: unknown; data?: { kind?: unknown } } | null
      if (event?.type === 'ui.notify' && typeof event.data?.kind === 'string' && DEVICE_NOTICES.has(event.data.kind)) changed()
    }
    const offPolicy = this.sources.policy.onChange(changed)
    this.sources.events.on('net:updated', changed)
    this.sources.events.on('protocol:event', notice)
    this.off = () => {
      offPolicy()
      this.sources.events.off('net:updated', changed)
      this.sources.events.off('protocol:event', notice)
    }
  }
}
