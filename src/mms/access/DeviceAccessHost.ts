import { createHash } from 'node:crypto'
import {
  isGivenAccess,
  isLevel,
  isProjectScope,
  LEVELS,
  NEEDS_CONFIRM,
  type Access,
  type AccessChange,
  type AccessEnds,
  type AccessMethod,
  type AccessRow,
  type AccessView,
  type BotDeviceSharing,
  type DeviceBotSummary,
  type GivenAccess
} from '../../shared/access'
import { isId, NetError, type NodeId } from '../../shared/net/index'
import { clearDeviceRules, deviceActivityOf } from '../bridge/deviceActivity'
import { withRealName } from '../bridge/deviceNicknames'
import type { PeerRow } from '../bridge/peers'
import { pairingsOf, removeDevice } from '../bridge/routed/deviceRuns'
import type { MmsProfileServices } from '../MmsProfileServices'
import type { SqliteDeviceAccess } from '../net/store/deviceAccess'
import { DomainRpcError } from '../protocol/domainRegistry'
import { AccessRefused } from './AccessGate'
import { endsOf } from './revokeDevice'

/** The refusal of a caller that is not one of this computer's paired computers (a phone, an unknown device). */
export const notAComputer = (): NetError => new NetError('forbidden', undefined, { details: { reason: 'not_a_computer' } })

const bad = (message: string): DomainRpcError => new DomainRpcError('bad_request', message)
/** A device as it is listed, without what it may do. */
type Listed = Omit<AccessRow, keyof Access | 'fresh'>

function deviceIn({ device, ...rest }: Record<string, unknown>): NodeId {
  if (!isId('node', device) || Object.keys(rest).length) throw bad('device is one of the listed devices.')
  return device
}
/** One rule, by its thread and its id together; undefined for all of them. */
function ruleIn(threadId: unknown, ruleId: unknown): { threadId: string; ruleId: string } | undefined {
  if (threadId === undefined && ruleId === undefined) return undefined
  if (typeof threadId !== 'string' || !threadId || typeof ruleId !== 'string' || !ruleId) throw bad('A rule is named by its thread and its id.')
  return { threadId, ruleId }
}

/** What a call asks to change, checked field by field: nothing else in it. */
function parseChange(value: unknown): AccessChange {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad('A change of access is an object.')
  const { device, remove, level, projects, ...rest } = value as Record<string, unknown>
  if (Object.keys(rest).length) throw bad(`${Object.keys(rest)[0]} is no part of a change of access.`)
  if (typeof device !== 'string' || !device || device.length > 256) throw bad('device is one of the listed devices.')
  if (level !== undefined && !isLevel(level)) throw bad('level is off, read or full.')
  if (projects !== undefined && !isProjectScope(projects)) throw bad('projects is a list of projects, or null for all.')
  if (remove === true && level === undefined && projects === undefined) return { device, remove }
  if (remove !== undefined || (level === undefined && projects === undefined)) throw bad('Choose something to change.')
  return { device, ...(level === undefined ? {} : { level }), ...(projects === undefined ? {} : { projects }) }
}

const parseIdList = (value: unknown, label: string): string[] => {
  if (!Array.isArray(value) || value.length > 500 || !value.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 256))
    throw bad(`${label} is a list of ids.`)
  return [...new Set(value)]
}

const parseBotSharing = (value: unknown): BotDeviceSharing => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad('choice is an object.')
  const raw = value as Record<string, unknown>
  if (raw.mode === 'all') {
    if (Object.keys(raw).some((k) => k !== 'mode' && k !== 'except')) throw bad('choice has unexpected fields.')
    if (raw.except === undefined) return { mode: 'all' }
    const except = parseIdList(raw.except, 'except')
    return except.length ? { mode: 'all', except } : { mode: 'all' }
  }
  if (raw.mode === 'chosen') {
    if (Object.keys(raw).some((k) => k !== 'mode' && k !== 'nodes')) throw bad('choice has unexpected fields.')
    return { mode: 'chosen', nodes: parseIdList(raw.nodes, 'nodes') }
  }
  throw bad('choice.mode is all or chosen.')
}

/**
 * The devices paired with this computer and what each may do here (`deviceAccess.*`), for its own windows and
 * `mousse-cli`, and for another computer. The gate asks Full of that one (`AccessGate`); it is asked again here after any
 * wait and right before a save. Only a computer asks, never a phone.
 */
export class DeviceAccessHost {
  private chain: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly services: MmsProfileServices,
    private readonly store: () => SqliteDeviceAccess | undefined = () => services.net.openedRuntime()?.devices
  ) {}

  /** `caller`: another computer; without it, this computer's own window or command line. */
  async handle(caller: NodeId | undefined, method: AccessMethod, params: Record<string, unknown>): Promise<unknown> {
    if (method === 'deviceAccess.list') return this.list(caller)
    if (method === 'deviceAccess.ends') return this.ends(caller, parseChange(params))
    if (method === 'deviceAccess.activity') return deviceActivityOf(this.records(caller), deviceIn(params))
    if (method === 'deviceAccess.clearRules') {
      const { threadId, ruleId, ...device } = params
      return clearDeviceRules(this.records(caller), deviceIn(device), ruleIn(threadId, ruleId))
    }
    if (method === 'deviceAccess.setBots') {
      const run = this.chain.then(() => this.setBots(caller, params))
      this.chain = run.catch(() => undefined)
      return run
    }
    if (method === 'deviceAccess.setBot') {
      const run = this.chain.then(() => this.setBot(caller, params))
      this.chain = run.catch(() => undefined)
      return run
    }
    const { confirmed, ...asked } = params
    if (confirmed !== undefined && confirmed !== true) throw bad('confirmed is true, or left out.')
    const change = parseChange(method === 'deviceAccess.remove' ? { ...asked, remove: true } : asked)
    if (method === 'deviceAccess.set' && 'remove' in change) throw bad('Remove a device with deviceAccess.remove.')
    const run = this.chain.then(() => this.change(caller, change, confirmed === true))
    this.chain = run.catch(() => undefined)
    return run
  }

  /** Refuses a caller that is not one of this computer's paired computers, before anything is looked up. */
  admit(caller: NodeId): void {
    if (!this.isComputer(caller)) throw notAComputer()
  }

  /** Whether `caller` may read and change this page now: a computer with Full, and none that is being removed here. */
  mayChange(caller: NodeId | undefined): boolean {
    return caller === undefined || (this.isFull(caller) && !this.isLeaving(caller))
  }
  private isFull(caller: NodeId): boolean {
    return this.isComputer(caller) && this.store()?.of(caller).level === 'full'
  }
  /** Its removal waits for the Mousse ID: it may stay, so it is told to ask again, as the gate does. */
  private isLeaving(caller: NodeId): boolean {
    return this.services.net.openedRuntime()?.access.held(caller) === true
  }
  /** Asked before a read, and again right before each change. */
  requireFull(caller: NodeId | undefined): SqliteDeviceAccess {
    if (caller !== undefined && !this.isFull(caller)) throw new AccessRefused('read_only')
    if (!this.mayChange(caller)) throw asRefusal(new NetError('rate_limited'))
    const store = this.store()
    if (!store) throw new DomainRpcError('disabled', 'Turn networking on first.')
    return store
  }

  /** What was done here is read from, for `caller`. */
  private records(caller: NodeId | undefined): Parameters<typeof deviceActivityOf>[0] {
    this.requireFull(caller)
    return { services: this.services, audit: this.services.net.runtime().audit, afar: caller !== undefined }
  }

  /** What a device may do: the most any of its pairings may, though a change is written to them all. */
  private accessOf(nodes: readonly NodeId[]): Access & Pick<AccessRow, 'fresh' | 'ticked'> {
    const store = this.store()
    const chosen = nodes.filter((node) => store?.has(node)).map((node) => store!.of(node))
    const [most] = chosen.sort((a, b) => LEVELS.indexOf(b.level) - LEVELS.indexOf(a.level))
    if (!most) return { level: 'off', projects: null, fresh: true }
    const ticked = most.level === 'read' ? undefined : nodes.map((node) => store!.ticked(node)).find((projects) => projects !== undefined)
    return { ...most, ...(ticked ? { ticked } : {}) }
  }

  async list(caller?: NodeId): Promise<AccessView> {
    const devices = await this.devices(caller)
    // Looked up after the wait: a device that lost Full in between reads nothing.
    if (!this.mayChange(caller)) return { devices: [], tickable: [] }
    const visibleBots = this.botsFor(caller)
    const bots: DeviceBotSummary[] | undefined = visibleBots.length
      ? visibleBots.map((bot) => {
          const rule = this.services.botPrivacy.deviceChoice(bot.id)
          const named = (rule.mode === 'all' ? rule.except : rule.nodes) ?? []
          const listed = devices.map(({ device }) => device.device).filter((node) => named.includes(this.keyOf(node)))
          const choice: BotDeviceSharing = rule.mode === 'chosen' ? { mode: 'chosen', nodes: listed } : listed.length ? { mode: 'all', except: listed } : { mode: 'all' }
          return { botId: bot.id, name: bot.name, look: bot.look, choice }
        })
      : undefined
    return {
      devices: devices.map(({ device, nodes }) => {
        const access = this.accessOf(nodes)
        const on = access.level === 'full' && bots
          ? visibleBots.filter((bot) => this.reaches(bot.id, device.device as NodeId)).map((bot) => bot.id)
          : undefined
        return { ...device, ...access, ...(on ? { bots: { on } } : {}) }
      }),
      tickable: this.services.projects.listProjects().map(({ id, name }) => ({ id, name })),
      ...(bots ? { bots } : {})
    }
  }

  private async setBots(caller: NodeId | undefined, params: Record<string, unknown>): Promise<AccessView> {
    this.requireFull(caller)
    const { device, botIds, scope, ...rest } = params
    if (Object.keys(rest).length) throw bad(`${Object.keys(rest)[0]} is no part of setting bots.`)
    if (typeof device !== 'string' || !device || device.length > 256) throw bad('device is one of the listed devices.')
    const wanted = parseIdList(botIds, 'botIds')
    const parsedScope = parseIdList(scope, 'scope')
    const known = (await this.devices(caller)).find(({ nodes }) => nodes.includes(device as NodeId))
    // Asked again after the wait: a computer that lost Full in between changes nothing.
    this.requireFull(caller)
    if (!known) throw new DomainRpcError('not_found', 'That device is no longer on this computer.')
    if (known.device.caller) throw bad('A computer can’t change which of these bots it can reach itself.')
    if (this.accessOf(known.nodes).level !== 'full') throw bad('Bots are shared with Full devices only.')
    // A bot the caller doesn't reach stays as it is.
    const reached = new Set(this.botsFor(caller).map((bot) => bot.id))
    const changed = parsedScope.filter((id) => reached.has(id))
    this.share(changed, () => this.services.botPrivacy.setForDevice(wanted, this.keyOf(known.device.device), changed))
    return this.list(caller)
  }

  private async setBot(caller: NodeId | undefined, params: Record<string, unknown>): Promise<AccessView> {
    this.requireFull(caller)
    const { botId, choice, ...rest } = params
    if (Object.keys(rest).length) throw bad(`${Object.keys(rest)[0]} is no part of setting a bot.`)
    if (typeof botId !== 'string' || !botId || botId.length > 128) throw bad('botId is one of the bots here.')
    const asked = parseBotSharing(choice)
    const devices = await this.devices(caller)
    this.requireFull(caller)
    if (!this.botsFor(caller).some((bot) => bot.id === botId)) throw new DomainRpcError('not_found', 'That bot is no longer on this computer.')
    const listed = devices.map(({ device }) => this.keyOf(device.device))
    // A page read before a device paired again names its old id, which has the same key. Any other id is refused, never dropped.
    const keys = (ids: readonly string[] = []) => ids.map((id) => {
      const key = this.keyOf(id)
      if (!listed.includes(key)) throw new DomainRpcError('not_found', 'That device is no longer on this computer.')
      return key
    })
    // A device left out and since removed isn't listed, so whoever asks can't name it: it stays left out.
    const now = this.services.botPrivacy.deviceChoice(botId)
    const gone = now.mode === 'all' ? (now.except ?? []).filter((key) => !listed.includes(key)) : []
    const next: BotDeviceSharing = asked.mode === 'all' ? { mode: 'all', except: [...keys(asked.except), ...gone] } : { mode: 'chosen', nodes: keys(asked.nodes) }
    if (caller !== undefined && (next.mode === 'all' ? next.except!.includes(this.keyOf(caller)) : !next.nodes.includes(this.keyOf(caller))))
      throw bad('A computer can’t remove its own access to this bot.')
    this.share([botId], () => this.services.botPrivacy.setDeviceChoice(botId, next))
    return this.list(caller)
  }

  /** The bots here that `caller` reaches: all of them for this computer itself. */
  private botsFor(caller: NodeId | undefined) {
    const bots = this.services.personalBots?.service.list().bots ?? []
    return caller === undefined ? bots : bots.filter((bot) => this.reaches(bot.id, caller))
  }
  private reaches(botId: string, node: NodeId): boolean {
    return this.services.botPrivacy.allows(botId, this.keyOf(node))
  }
  /** What a bot's rule names the device by. It is the same after the device pairs again, which its pairing's id is not. */
  private keyOf(node: string): string {
    return this.services.netEngine.deviceKey(node as NodeId)
  }
  /**
   * Saves with `save`. Of `botIds`, one that no other device reaches from now on takes no offered messages either, as with
   * Make private; one whose rule stays as it was keeps what its owner chose for them.
   */
  private share(botIds: readonly string[], save: () => void): void {
    const { botPrivacy, botOfferAccess, personalBots } = this.services
    const rule = (botId: string) => JSON.stringify(botPrivacy.deviceChoice(botId))
    const before = botIds.map(rule)
    save()
    for (const botId of botIds.filter((id, index) => rule(id) !== before[index])) {
      if (botPrivacy.private(botId)) botOfferAccess?.set(botId, false)
      personalBots?.privacyChanged(botId)
    }
  }

  /** What `change` would end here: the work of a device that has Full now and would not after it. */
  ends(caller: NodeId | undefined, change: AccessChange): AccessEnds {
    const store = this.requireFull(caller)
    const keeps = 'level' in change && (change.level === undefined || change.level === 'full')
    const nodes = keeps ? [] : pairingsOf(this.services, change.device as NodeId)
    return endsOf(this.services, nodes.filter((node) => store.of(node).level === 'full'))
  }

  private async change(caller: NodeId | undefined, change: AccessChange, confirmed: boolean): Promise<AccessView> {
    this.requireFull(caller)
    const known = (await this.devices(caller)).find(({ nodes }) => nodes.includes(change.device as NodeId))
    if (!known) throw new DomainRpcError('not_found', 'That device is no longer on this computer.')
    // The caller itself, which can't take it back.
    if (known.device.caller && !confirmed && ('remove' in change || (change.level ?? 'full') !== 'full'))
      throw new DomainRpcError(NEEDS_CONFIRM, 'This ends what this computer itself may do there. Confirm it first.')
    if ('remove' in change) await this.remove(caller, known.nodes[0]!, known.device.removing === true)
    else if (known.device.removing) throw new DomainRpcError('removing', 'That device is being removed. Remove it again to finish.')
    else {
      const access: GivenAccess = { level: change.level ?? this.accessOf(known.nodes).level, projects: change.projects ?? null }
      if (!isGivenAccess(access)) throw bad('Projects are picked for a Read-only device.')
      // One this computer only uses so far is let in first. Off needs no letting in.
      if (access.level !== 'off') await this.services.netEngine.letIn(known.nodes, access, () => void this.requireFull(caller))
      this.requireFull(caller).set(known.nodes, access)
    }
    return this.list(caller)
  }

  private async remove(caller: NodeId | undefined, node: NodeId, again: boolean): Promise<void> {
    const { netEngine } = this.services
    try {
      await removeDevice(this.services, {
        node,
        // From here it is the Devices page's own Remove, which takes it off the Mousse ID too; another computer may not.
        remove: (ask) => (caller === undefined ? netEngine.removeOwn(node, ask) : netEngine.removeDevice(node, () => (this.requireFull(caller), ask())))
      })
    } catch (error) {
      // Started, then stopped (the helper is away): the row says so, and Remove again finishes it.
      if (again || !this.engineRows().some((row) => row.node === node && row.state === 'removing')) throw asRefusal(error)
    }
  }

  /**
   * The digest of all this computer's Devices page shows, which the private lists carry, so another computer that shows
   * it reads it again.
   */
  async digest(): Promise<string> {
    return createHash('sha256').update(JSON.stringify(await this.list())).digest('hex').slice(0, 16)
  }

  /** Both networkings' devices, one entry for each however many pairings there are with it. */
  private async devices(caller: NodeId | undefined): Promise<Array<{ device: Listed; nodes: NodeId[] }>> {
    // Another computer reads these: each device under its own name, never a nickname given on this computer.
    const named = <T extends { name?: string; realName?: string }>(row: T): T => (caller === undefined ? row : withRealName(row))
    const rows = await this.services.peers.nodes().then(({ nodes }) => nodes.filter((row) => !row.self && !row.revoked), () => [] as PeerRow[])
    const engine = new Map(this.engineRows().map((row) => [row.node as NodeId, row]))
    const stored = this.services.netEngine.storedDevices()
    const onAccount = new Set(stored.filter((row) => row.onAccount).map((row) => row.node))
    const found: Array<{ device: Listed; nodes: NodeId[] }> = []
    const seen = new Set<NodeId>()
    const add = (node: NodeId, about: Omit<Listed, 'device' | 'onAccount' | 'caller'>): void => {
      if (seen.has(node)) return
      const nodes = pairingsOf(this.services, node)
      for (const each of nodes) seen.add(each)
      const device: Listed = {
        device: node,
        ...about,
        ...(nodes.some((each) => onAccount.has(each)) ? { onAccount: true } : {}),
        ...(caller !== undefined && nodes.includes(caller) ? { caller: true } : {})
      }
      found.push({ device, nodes })
    }
    for (const each of rows) {
      const row = named(each)
      const paired = engine.get(row.node)
      const phone = row.kind === 'phone' || paired?.deviceKind === 'phone'
      add(row.node, {
        name: row.name || paired?.name || 'Another device',
        kind: phone ? 'phone' : 'computer',
        direction: paired ? (paired.direction ?? (paired.state === 'finishing' || paired.unfinished ? 'out' : 'both')) : phone ? 'in' : 'both',
        online: paired ? paired.online : row.state === 'open' && row.connection !== 'disconnected',
        ...(row.version ? { version: row.version } : {}),
        ...(row.platform ? { platform: row.platform } : {}),
        ...(paired?.state === 'removing' ? { removing: true } : {})
      })
    }
    // One whose removal has not finished, and all of them while networking is off.
    for (const row of stored)
      add(row.node, {
        name: named(engine.get(row.node) ?? row).name || 'Another device',
        kind: row.kind,
        direction: row.direction,
        online: engine.get(row.node)?.online ?? false,
        ...(row.removing ? { removing: true } : {})
      })
    return found
  }

  private engineRows() {
    const { netEngine } = this.services
    try {
      return netEngine.on() ? netEngine.status().devices : []
    } catch {
      return []
    }
  }

  /** Whether `node` is one of this computer's paired computers in its own records (never a phone, never unknown). */
  private isComputer(node: NodeId): boolean {
    const { net, netEngine } = this.services
    try {
      if (netEngine.isEngine(node)) return netEngine.rows().find((row) => row.node === node)?.kind === 'computer'
      return net.runtime().enrollment.nodeKind(node) === 'computer'
    } catch {
      return false
    }
  }
}

/** Reads a NetError of an owner function as the refusal it is: it changed nothing. */
export function asRefusal(error: unknown): unknown {
  return error instanceof NetError ? new DomainRpcError(error.code, error.message || 'That was not changed.', error.details) : error
}

/** What moves the Devices revision on this computer. */
export interface DevicesRevisionSources {
  access: { onChange(listener: () => void): () => void }
  events: { on(channel: 'net:updated' | 'protocol:event', handler: (data: unknown) => void): void; off(channel: 'net:updated' | 'protocol:event', handler: (data: unknown) => void): void }
}

/** The windows' notices that say the engine's pairings or a computer's status changed. */
const DEVICE_NOTICES = new Set(['net-engine', 'computer-status'])

/**
 * The revision of this computer's Devices page that its private lists carry (as the model-list revision does). It is
 * computed from what the page projects when someone starts following it and after each change of access, the roster, networking or a
 * pairing, one computation at a time; its followers hear only when it really moved, so a change of no
 * consequence sends no lists record.
 */
export class DevicesRevision {
  private cached: string | undefined
  private readonly listeners = new Set<() => void>()
  private off: (() => void) | undefined
  private computing: Promise<void> | undefined
  private again = false

  constructor(
    private readonly host: Pick<DeviceAccessHost, 'digest'>,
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
    const offAccess = this.sources.access.onChange(changed)
    this.sources.events.on('net:updated', changed)
    this.sources.events.on('protocol:event', notice)
    this.off = () => {
      offAccess()
      this.sources.events.off('net:updated', changed)
      this.sources.events.off('protocol:event', notice)
    }
    this.refresh()
  }
}
