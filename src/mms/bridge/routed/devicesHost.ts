import type { NodeId } from '../../../shared/net'
import { accessPreset, type AccessPresetFields, type AccessPresetId } from '../../../shared/net/accessPresets'
import { NetError } from '../../../shared/net/errors'
import { isAgentReach, type BridgeNodePolicy } from '../../../shared/net/local'
import { covers, narrower } from '../../../shared/netEngine/deviceAccess'
import { deviceLinks } from '../../../shared/netEngine/deviceState'
import type { NetEngineDevice, NetEngineStatus } from '../../../shared/netEngine/local'
import { pairWays, triedOver, type PairWay, type RemoteWay } from '../../../shared/netEngine/pairWays'
import { isPermissionMode } from '../../../shared/permissionMode'
import {
  cutsCaller,
  devicesAccess,
  DEVICES_CHANGED_THERE,
  DEVICES_NEEDS_CONFIRM,
  deviceBotsRevision,
  FULL_LINK_FIELDS,
  LINK_FIELDS,
  policyRevision,
  REMOTE_POLICY_FIELDS,
  shortRevision,
  workOnThreadsRevision,
  type RemoteDevice,
  type RemoteDevicePolicyChange,
  type RemoteDevicesLevel,
  type RemoteDevicesOperation,
  type RemoteDevicesReceipt,
  type RemoteDevicesView,
  type RemoteLink
} from '../../../shared/bridge/remoteDevices'
import { isRunning, letsFinish, type Running } from '../../../shared/bridge/workRunning'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { mousseVersion } from '../../appVersion'
import { botsForDeviceSource, botsForDeviceView, isBotIdList, setBotsForDevice, type BotsForDeviceSource } from '../../bots/deviceMethods'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { NodePolicy, NodePolicyChange, SqliteNodePolicy } from '../../net/store/nodePolicy'
import type { PeerRow } from '../peers'
import { pairingsOf, removeDevice, setDevicePolicy } from './deviceRuns'
import { withRealName } from '../deviceNicknames'

/** What the host reads and changes: the same owner functions this computer's own Devices page calls. */
export interface DevicesHostPorts {
  /** Each device's settings as they are kept, a blocked one's too (`SqliteNodePolicy.saved`): the page shows and changes these. */
  policy: { get(node: NodeId): NodePolicy | BridgeNodePolicy; list(): Array<NodePolicy | BridgeNodePolicy> }
  /** "Let my other devices work here" on this computer. */
  workOnThreads(): boolean
  /** The `bridge.nodes` rows: both networkings' devices. */
  rows(): Promise<PeerRow[]>
  /** The engine as its Devices page reads it, each device under its own name; none while off. */
  engine(): NetEngineStatus | undefined
  /** The Mousse this computer runs, and its system. */
  about(): RemoteDevicesView['about']
  /** Whether `node` is one of this computer's paired computers in its own records (never a phone, never unknown). */
  isComputer(node: NodeId): boolean
  /**
   * `bridge.policy` for one device. `check` runs in the owner operation itself, after any wait for the helper or for
   * an earlier change, right before the save: throwing refuses the change there. `running`: what becomes of the turns
   * the device runs here (`Running`).
   */
  setPolicy(device: NodeId, change: NodePolicyChange, check: () => void, running?: Running): Promise<unknown>
  /** Lets in a device this computer only used until now, at `access`; `check` as above. One already in is refused. */
  letIn(device: NodeId, access: AccessPresetFields, check: () => void): Promise<void>
  /** Every pairing with the device `node` is one of, which a change of its access is made for. */
  pairings(node: NodeId): NodeId[]
  /**
   * Removes the device (the whole pairing); `running` as above. `finished: false`: the removal started and is not done
   * yet.
   */
  remove(device: NodeId, running?: Running): Promise<{ finished: boolean }>
  setWorkOnThreads(on: boolean): void
  /** This computer's bots and which device can use them, as its own page reads and sets them; none while they can't be. */
  bots(): BotsForDeviceSource | undefined
  /** Tells this computer's own windows a change from another computer was applied, so its Devices page reads again. */
  changed(): void
}

const refused = (code: string, message: string, details?: unknown): DomainRpcError =>
  new DomainRpcError(code, message, details)

const changedThere = (): DomainRpcError => refused(DEVICES_CHANGED_THERE, 'This was changed there in the meantime.')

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

/** The refusal of a caller that is not one of this computer's paired computers (a phone, an unknown device). */
export const notAComputer = (): NetError =>
  new NetError('forbidden', undefined, { details: { reason: 'not_a_computer' } })

/**
 * Settings → Devices of this computer, for another of the user's computers (`devices.*` rows). It decides in one place
 * (`level`), from this computer's own records for the caller, on every read and every write, again after any wait,
 * and once more inside the owner operation right before the save: only a paired computer, Full control changes, any
 * other row views, a blocked caller or "Let my other devices work here" off gets nothing. A write is one owner
 * operation, compared against the row revision the caller saw, and answered with what is stored now. A write that ends
 * the caller's own Full control here needs `confirmed`.
 */
export class DevicesHost {
  private chain: Promise<unknown> = Promise.resolve()
  /** What the last try of each way that stands by found (`ways`). */
  private settled = new Map<string, PairWay>()

  constructor(private readonly ports: DevicesHostPorts) {}

  level(caller: NodeId): RemoteDevicesLevel {
    if (!this.ports.isComputer(caller)) return 'none'
    return devicesAccess(policyOf(this.ports.policy.get(caller)), this.ports.workOnThreads())
  }

  /** Refuses a caller that is not one of this computer's paired computers, before anything is admitted or looked up. */
  admit(caller: NodeId): void {
    if (!this.ports.isComputer(caller)) throw notAComputer()
  }

  private require(caller: NodeId, wanted: 'read' | 'full'): void {
    this.admit(caller)
    const level = this.level(caller)
    if (level === 'none')
      throw refused('forbidden', 'This computer no longer shares its devices with yours.', { reason: 'blocked' })
    if (wanted === 'full' && level !== 'full')
      throw refused('forbidden', 'Changing devices here needs Full control.', { reason: 'full_control_needed' })
  }

  async read(caller: NodeId): Promise<RemoteDevicesView> {
    this.require(caller, 'read')
    const devices = await this.devices(caller)
    // Checked again after the wait: a block or a lowered level in between answers nothing.
    this.require(caller, 'read')
    const on = this.ports.workOnThreads()
    const level = this.level(caller) as 'full' | 'read'
    const bots = level === 'full' ? this.botsHere(caller) : undefined
    return {
      v: 2,
      level,
      now: Date.now(),
      about: this.ports.about(),
      devices,
      ...(bots ? { bots } : {}),
      workOnThreads: { on, revision: workOnThreadsRevision(on) }
    }
  }

  /** This computer's bots now, as `caller` may know them: only the ones it reaches. Without a caller, all of them. */
  private botsFor(caller: NodeId | undefined): BotsForDeviceSource | undefined {
    const source = this.ports.bots()
    const reach = source?.reach()
    if (!source || !reach?.deviceReaches) return undefined
    const bots = source.bots().filter((bot) => caller === undefined || reach.deviceReaches!(bot.id, caller))
    return { ...source, bots: () => bots }
  }

  /** Those bots, whoever can use them. */
  private botsHere(caller: NodeId | undefined): RemoteDevicesView['bots'] {
    const source = this.botsFor(caller)
    return source?.bots().map(({ id, name, look }) => ({
      botId: id,
      name,
      look,
      ...(source.access.get(id).access.mode === 'every_device' ? { every: true as const } : {})
    }))
  }

  /**
   * The devices of this computer's own Devices page: each pairing's device once, then the ones of the old networking.
   * How much of each link the caller is told is decided after the wait, in one go with what is told. Without a caller,
   * all of it.
   */
  private async devices(caller: NodeId | undefined): Promise<RemoteDevice[]> {
    const rows = await this.ports.rows()
    const level = caller === undefined ? 'full' : this.level(caller)
    const status = this.ports.engine()
    const paired = status?.devices ?? []
    const known = new Set(paired.map((device) => device.node))
    // This computer keeps the old networking's list, so it can take a device off it.
    const keeps = rows.some((row) => row.self && row.keeper)
    const settled = new Map<string, PairWay>()
    const bots = level === 'full' ? this.botsFor(caller) : undefined
    const devices = [
      ...deviceLinks(paired).map(({ device, others }): RemoteDevice => ({
        ...this.row(device.node as NodeId, device.name, device.deviceKind === 'phone', device.online, rows.find((row) => row.node === device.node)),
        others: others.map((other) => other.node),
        ...([device, ...others].some(({ node }) => node === caller) ? { caller: true as const } : {}),
        link: linkOf(device, level),
        ...(level === 'full'
          ? {
              // The Mousse ID brought it: it is unlinked from that.
              ...(device.fromAccount || device.automaticComputer ? {} : { removable: true as const }),
              ways: this.ways(device, status!, settled).map(({ address: _address, own: _own, key: _key, ...way }): RemoteWay => way),
              tried: triedOver(device),
              ...(bots ? { bots: botsOn(bots, device.node as NodeId) } : {})
            }
          : {})
      })),
      ...rows
        .filter((row) => row.source !== 'engine' && !known.has(row.node) && !row.self && !row.revoked && row.connection !== 'held')
        .map((row): RemoteDevice => ({
          ...this.row(row.node, row.name, row.kind === 'phone', row.state === 'open' && row.connection !== 'disconnected', row),
          others: [],
          ...(bots ? { bots: botsOn(bots, row.node) } : {}),
          ...(row.node === caller ? { caller: true as const } : {}),
          ...(level === 'full' && keeps ? { removable: true as const } : {})
        }))
    ]
    if (level === 'full') this.settled = settled
    return devices
  }

  /** What is told of any device: its name, version and access as it is stored now. */
  private row(node: NodeId, name: string | undefined, phone: boolean, online: boolean, row: PeerRow | undefined): Omit<RemoteDevice, 'others'> {
    const policy = policyOf(this.ports.policy.get(node))
    return {
      device: node,
      name: name || 'Another device',
      kind: phone ? 'phone' : 'computer',
      online,
      ...(row?.version ? { version: row.version } : {}),
      ...(row?.platform ? { platform: row.platform } : {}),
      ...(row?.olderThanThis ? { olderThanThis: true } : {}),
      ...(row?.newerThanThis ? { newerThanThis: true } : {}),
      ...(row?.otherChannel ? { otherChannel: true } : {}),
      ...(row?.update ? { update: { channel: row.update.channel, self: row.update.self } } : {}),
      ...(row?.lastSeenAt === undefined ? {} : { lastSeenAt: row.lastSeenAt }),
      policy,
      revision: policyRevision(policy)
    }
  }

  /**
   * The ways to a device, as its page here lists them. Every way that stands by is tried again each minute: it says what
   * the last try found until the new one ends, or everyone who follows this page would read it again twice a minute.
   */
  private ways(device: NetEngineDevice, status: NetEngineStatus, settled: Map<string, PairWay>): PairWay[] {
    return pairWays(device, status).map((way) => {
      const id = `${device.node} ${way.way}`
      const shown = way.state === 'checking' ? (this.settled.get(id) ?? way) : way
      if (shown.state !== 'live' && shown.state !== 'checking') settled.set(id, shown)
      return shown
    })
  }

  /** One `devices.*` write, in turn with the others. */
  write(caller: NodeId, method: string, params: Record<string, unknown>): Promise<RemoteDevicesReceipt> {
    const run = this.chain.then(() => this.writeNow(caller, method, params))
    this.chain = run.catch(() => undefined)
    return run
  }

  /**
   * `bridge.access.lower`: a computer takes away some of what it may do here itself, in turn with the other changes. Held
   * to less than it has in every setting, right before the save: one that would give it anything changes nothing, and
   * only this computer's owner raises it again.
   */
  lower(caller: NodeId, level: 'none' | AccessPresetId, running?: Running): Promise<void> {
    const wanted = level === 'none' ? undefined : accessPreset(level).fields
    const check = (): void => {
      this.admit(caller)
      const less = this.ports.pairings(caller).every((node) => {
        const policy = this.ports.policy.get(node)
        const has = policy as AccessPresetFields
        return node === caller ? !policy.blocked && (!wanted || narrower(has, wanted)) : !wanted || covers(has, wanted)
      })
      if (!less) throw refused('bad_request', "That isn't less than it may do there now.", { reason: 'not_lower' })
    }
    const run = this.chain.then(async () => {
      check()
      await this.ports.setPolicy(caller, wanted ?? { blocked: true }, check, running).catch((error) => { throw asRefusal(error) })
      this.ports.changed()
    })
    this.chain = run.catch(() => undefined)
    return run
  }

  /** Whether a write ends the caller's own Full control: a change of any pairing with a device is one of them all. */
  private cuts(operation: RemoteDevicesOperation, caller: NodeId): boolean {
    const own = 'device' in operation && this.ports.pairings(caller).includes(operation.device as NodeId)
    return cutsCaller(own ? { ...operation, device: caller } : operation, caller, policyOf(this.ports.policy.get(caller)))
  }

  /** The revision of what a write changes, as `caller` reads it now. */
  private revisionOf(operation: RemoteDevicesOperation, caller: NodeId): string | undefined {
    if (operation.kind === 'workOnThreads') return workOnThreadsRevision(this.ports.workOnThreads())
    const device = operation.device as NodeId
    if (operation.kind !== 'bots') return policyRevision(policyOf(this.ports.policy.get(device)))
    const source = this.botsFor(caller)
    return source && botsOn(source, device).revision
  }

  private async writeNow(caller: NodeId, method: string, params: Record<string, unknown>): Promise<RemoteDevicesReceipt> {
    const operation = parseOperation(method, params)
    const revision = params.revision
    const confirmed = params.confirmed === true
    const running = runningOf(params, operation)
    // Every rule for this write, read from this computer's records now: run before anything else and again inside the
    // owner operation, at the save.
    const check = (): void => {
      this.require(caller, 'full')
      // Not the caller's own: a bot it took from itself is no longer listed for it, so it could not take that back.
      if (operation.kind === 'bots' && this.ports.pairings(caller).includes(operation.device as NodeId))
        throw refused('bad_request', 'Which bots a device can use is not set from that device.')
      // The caller reads the page again: a refusal's details carry no values.
      if (revision !== this.revisionOf(operation, caller)) throw changedThere()
      if (!confirmed && this.cuts(operation, caller))
        throw refused(DEVICES_NEEDS_CONFIRM, 'This ends your Full control there. Confirm it first.')
    }
    check()
    const cut = this.cuts(operation, caller) ? { cut: true as const } : {}
    if (operation.kind === 'workOnThreads') {
      if (this.ports.workOnThreads() !== operation.enabled) {
        this.ports.setWorkOnThreads(operation.enabled)
        this.ports.changed()
      }
      const now = this.ports.workOnThreads()
      return { applied: true, workOnThreads: { on: now, revision: workOnThreadsRevision(now) }, ...cut }
    }
    const rows = await this.devices(caller)
    // After the wait, the rules again: a block, a lowered level or a local change in between refuses the write.
    check()
    const row = rows.find((entry) => entry.device === operation.device || entry.others.includes(operation.device))
    if (!row) throw refused('not_found', 'That device is no longer on this computer.')
    const device = row.device as NodeId
    const stored = async (): Promise<Pick<RemoteDevicesReceipt, 'device'>> => {
      const now = (await this.devices(caller)).find((entry) => entry.device === device)
      return now ? { device: now } : {}
    }
    if (operation.kind === 'remove') {
      const { finished } = await this.ports.remove(device, running).catch((error) => { throw asRefusal(error) })
      this.ports.changed()
      if (finished) return { applied: true, removed: true, ...cut }
      return { applied: false, removing: true, ...(await stored()), ...cut }
    }
    // A pairing being removed takes no other change.
    if (row.link?.state === 'removing') throw refused('removing', 'That device is being removed. Remove it again to finish.')
    if (operation.kind === 'bots') {
      // Nothing waits since the check. Only the bots the caller reaches are given, so the others stay as they are; but none
      // at all means none, also of the ones it can't see.
      setBotsForDevice(this.botsFor(operation.botIds.length ? caller : undefined)!, device, operation.botIds)
    } else {
      const saved =
        operation.kind === 'let'
          ? this.ports.letIn(device, operation.access, check)
          : this.ports.setPolicy(device, operation.kind === 'block' ? { blocked: operation.blocked } : operation.change, check, running)
      await saved.catch((error) => { throw asRefusal(error) })
    }
    this.ports.changed()
    return { applied: true, ...(await stored()), ...cut }
  }

  /**
   * The revision of this computer's Devices page the private lists carry: a digest of every fact the page shows, read
   * with the page's own reads, but not of its times and round trips: those move all the time, and each move would send
   * the lists, and the page, to everyone who follows them.
   */
  async digest(): Promise<string> {
    return shortRevision([await this.devices(undefined), this.botsHere(undefined) ?? null, this.ports.workOnThreads()], TIMES)
  }
}

/** The facts that move by themselves while nothing on the page changes. */
const TIMES: ReadonlySet<string> = new Set(['lastSeenAt', 'rttMs', 'ms', 'at'])

/** Which of the source's bots `device` can use. */
function botsOn(source: BotsForDeviceSource, device: NodeId): NonNullable<RemoteDevice['bots']> {
  const { bots } = botsForDeviceView(source, device)
  const on = bots.filter((bot) => bot.on).map((bot) => bot.botId)
  return { on, revision: deviceBotsRevision(bots.map((bot) => bot.botId), on) }
}

/** A pairing as another computer hears of it: named fields only, so nothing new travels unless it is added here. */
function linkOf(device: NetEngineDevice, level: RemoteDevicesLevel): RemoteLink {
  const { needsUpdate } = device
  const link: RemoteLink = {
    access: device.access,
    ...Object.fromEntries(LINK_FIELDS.flatMap((key) => (device[key] === undefined ? [] : [[key, device[key]]]))),
    state: device.state,
    online: device.online,
    ...(needsUpdate ? { needsUpdate: { who: needsUpdate.who, since: needsUpdate.since } } : {})
  }
  if (level !== 'full') return link
  return {
    ...link,
    ...Object.fromEntries(FULL_LINK_FIELDS.flatMap((key) => (device[key] === undefined ? [] : [[key, device[key]]]))),
    ...(device.shortId ? { shortId: device.shortId } : {}),
    // By kind: which of the two was tried last is no news.
    ...(device.directMisses
      ? { directMisses: device.directMisses.map(({ kind, why, at }) => ({ kind, why, at })).sort((a, b) => a.kind.localeCompare(b.kind)) }
      : {})
  }
}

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
    case 'devices.bots':
      if (!isBotIdList(params.botIds)) throw bad('botIds is a list of distinct bot ids.')
      return { kind: 'bots', device, botIds: params.botIds }
    case 'devices.let':
      return { kind: 'let', device, access: parseAccess(params.access) }
    case 'devices.policy':
      return { kind: 'policy', device, change: parseChange(params.change) }
  }
  throw bad(`${method} is not a change of devices.`)
}

/** What a write says becomes of the device's turns here. A block stops them, so it can't let them finish. */
function runningOf({ running }: Record<string, unknown>, operation: RemoteDevicesOperation): Running | undefined {
  if (running === undefined) return undefined
  const blocks = operation.kind === 'block' && operation.blocked
  if (!isRunning(running) || (letsFinish(running) && blocks)) throw refused('bad_request', 'running is not valid.')
  return running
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
  if (fields.agentReach !== undefined && !isAgentReach(fields.agentReach)) throw bad('agentReach')
  return fields as RemoteDevicePolicyChange
}

/** The access a device is let in at: every field named, so nothing is let in under a default the person did not see. */
function parseAccess(value: unknown): AccessPresetFields {
  const fields = parseChange(value)
  if (REMOTE_POLICY_FIELDS.some((key) => fields[key] === undefined)) throw refused('bad_request', 'access names every field.')
  return fields as AccessPresetFields
}

/** The ports of a profile's own services: the same calls its Devices page makes, for either networking. */
export function devicesHostPorts(
  services: MmsProfileServices,
  saved: Pick<SqliteNodePolicy, 'saved' | 'list'>
): DevicesHostPorts {
  const engineOn = () => {
    try {
      return services.netEngine.on()
    } catch {
      return false
    }
  }
  // Another computer reads these: each device under its own name, never a nickname given on this computer.
  const engine = (): NetEngineStatus | undefined => {
    if (!engineOn()) return undefined
    const status = services.netEngine.status()
    return { ...status, devices: status.devices.map(withRealName) }
  }
  return {
    policy: { get: (node) => saved.saved(node), list: () => saved.list() },
    workOnThreads: () => services.net.nodePolicyConfig().workOnThreads !== false,
    rows: async () => (await services.peers.nodes()).nodes.map(withRealName),
    engine,
    about: () => ({ version: mousseVersion(), platform: process.platform }),
    isComputer: (node) => {
      try {
        if (services.netEngine.isEngine(node)) return services.netEngine.rows().find((row) => row.node === node)?.kind === 'computer'
        return services.net.runtime().enrollment.nodeKind(node) === 'computer'
      } catch {
        return false
      }
    },
    setPolicy: (device, change, check, running) => setDevicePolicy(services, { node: device, change, running, fromComputer: { check } }),
    letIn: async (device, access, check) => {
      services.netEngine.refuseCutOff(device)
      const alreadyIn = async (): Promise<never> => { throw changedThere() }
      await services.netEngine.access().let(device, access, alreadyIn, check)
    },
    pairings: (node) => pairingsOf(services, node),
    remove: async (device, running) => {
      try {
        await removeDevice(services, { node: device, running, fromComputer: true, remove: (ask) => services.netEngine.removeDevice(device, ask) })
        return { finished: true }
      } catch (error) {
        // Started, then stopped (the helper is away): the row stays `removing` and Remove again finishes it.
        if (engine()?.devices.some((row) => row.node === device && row.state === 'removing')) return { finished: false }
        throw error
      }
    },
    // One setting for both networkings (the engine's switch calls the same).
    setWorkOnThreads: (on) => services.net.setWorkOnThreads(on),
    bots: () => botsForDeviceSource(services),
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
  /** This computer's bots, or which device can use them. */
  bots?: { onChange(listener: () => void): () => void }
  events: { on(channel: 'net:updated' | 'protocol:event', handler: (data: unknown) => void): void; off(channel: 'net:updated' | 'protocol:event', handler: (data: unknown) => void): void }
}

/** The windows' notices that say the engine's pairings or a computer's status changed. */
const DEVICE_NOTICES = new Set(['net-engine', 'computer-status'])

/**
 * The revision of this computer's Devices page that its private lists carry (as the model-list revision does). It is
 * computed from what the page projects when someone starts following it and after each policy, roster, networking or
 * pairing change, one computation at a time; its followers hear only when it really moved, so a change of no
 * consequence sends no lists record.
 */
export class DevicesRevision {
  private cached: string | undefined
  private readonly listeners = new Set<() => void>()
  private off: (() => void) | undefined
  private computing: Promise<void> | undefined
  private again = false

  constructor(
    private readonly host: Pick<DevicesHost, 'digest'>,
    private readonly sources: DevicesRevisionSources
  ) {}

  /**
   * While followed, the revision; `new` until the first computation ends, so the lists say at once that this computer
   * has a Devices page another one can read.
   */
  revision(): string | undefined {
    return this.off ? (this.cached ?? 'new') : undefined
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

  /** Computes the revision again (once more after the one under way, when one is), and tells the followers if it moved. */
  private refresh(): void {
    if (this.computing) {
      this.again = true
      return
    }
    this.computing = (async () => {
      do {
        this.again = false
        let next: string | undefined
        try {
          next = await this.host.digest()
        } catch {
          next = undefined
        }
        if (!this.off || next === this.cached) continue
        this.cached = next
        for (const listener of [...this.listeners]) {
          try {
            listener()
          } catch {
            // One follower's failure never keeps the others from hearing.
          }
        }
      } while (this.again && this.off)
    })().finally(() => {
      this.computing = undefined
    })
  }

  private follow(): void {
    const changed = (): void => this.refresh()
    const notice = (data: unknown): void => {
      const event = data as { type?: unknown; data?: { kind?: unknown } } | null
      if (event?.type === 'ui.notify' && typeof event.data?.kind === 'string' && DEVICE_NOTICES.has(event.data.kind)) changed()
    }
    const offPolicy = this.sources.policy.onChange(changed)
    const offBots = this.sources.bots?.onChange(changed)
    this.sources.events.on('net:updated', changed)
    this.sources.events.on('protocol:event', notice)
    this.off = () => {
      offPolicy()
      offBots?.()
      this.sources.events.off('net:updated', changed)
      this.sources.events.off('protocol:event', notice)
    }
    this.refresh()
  }
}
