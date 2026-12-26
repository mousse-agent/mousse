import { createHash } from 'node:crypto'
import { ME, type Person, type PersonId } from '../../shared/accessByPerson'
import { NetError, type NodeId } from '../../shared/net/index'
import {
  isLevel,
  isPersonId,
  isPersonName,
  isProjectScope,
  isWhose,
  NEEDS_CONFIRM,
  REFUSAL_WORDS,
  type Level,
  type PeopleChange,
  type PeopleMethod,
  type PeopleView,
  type PersonDevice,
  type PersonEnds,
  type PersonRow
} from '../../shared/people'
import { withRealName } from '../bridge/deviceNicknames'
import { clearDeviceRules, deviceActivityOf } from '../bridge/deviceActivity'
import type { PeerRow } from '../bridge/peers'
import { pairingsOf, removeDevice } from '../bridge/routed/deviceRuns'
import type { MmsProfileServices } from '../MmsProfileServices'
import { changesHands, isUnplaced, type SqlitePeople } from '../net/store/people'
import { DomainRpcError } from '../protocol/domainRegistry'
import { endsOf } from './revokePerson'

/** The refusal of a caller that is not one of this computer's paired computers (a phone, an unknown device). */
export const notAComputer = (): NetError => new NetError('forbidden', undefined, { details: { reason: 'not_a_computer' } })

const NOBODY: PeopleView = { people: [], unplaced: [], tickable: [], mayChange: false }
const bad = (message: string): DomainRpcError => new DomainRpcError('bad_request', message)

/** What a call asks to change, checked field by field: nothing else in it. */
function parseChange(value: unknown): PeopleChange {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad('A change of people is an object.')
  const { device, person, whose, remove, name, level, projects, ...rest } = value as Record<string, unknown>
  if (Object.keys(rest).length) throw bad(`${Object.keys(rest)[0]} is no part of a change of people.`)
  if (device !== undefined) {
    if (typeof device !== 'string' || !device || device.length > 256) throw bad('device is one of the listed devices.')
    if (person !== undefined || name !== undefined || level !== undefined || projects !== undefined) throw bad('A device has no name or level of its own here.')
    if (remove === true && whose === undefined) return { device, remove }
    if (remove !== undefined || !isWhose(whose)) throw bad('whose is a person, or a new one.')
    return { device, whose }
  }
  if (!isPersonId(person)) throw bad('person is one of the listed people.')
  if (whose !== undefined || remove !== undefined) throw bad('A person is not moved or removed: their devices are.')
  if (name !== undefined && !isPersonName(name)) throw bad('name is not valid.')
  if (level !== undefined && !isLevel(level)) throw bad('level is off, read or full.')
  if (projects !== undefined && !isProjectScope(projects)) throw bad('projects is a list of projects, or null for all.')
  if (name === undefined && level === undefined && projects === undefined) throw bad('Choose something to change.')
  return {
    person,
    ...(name === undefined ? {} : { name: name as string }),
    ...(level === undefined ? {} : { level: level as Level }),
    ...(projects === undefined ? {} : { projects })
  }
}

function personIn({ person, ...rest }: Record<string, unknown>): PersonId {
  if (!isPersonId(person) || Object.keys(rest).length) throw bad('person is one of the listed people.')
  return person
}
/** One rule, by its thread and its id together; undefined for all of them. */
function ruleIn(threadId: unknown, ruleId: unknown): { threadId: string; ruleId: string } | undefined {
  if (threadId === undefined && ruleId === undefined) return undefined
  if (typeof threadId !== 'string' || !threadId || typeof ruleId !== 'string' || !ruleId) throw bad('A rule is named by its thread and its id.')
  return { threadId, ruleId }
}

/**
 * The people this computer knows and their devices (`people.*`), for its own windows and `mousse-cli`, and for another
 * computer. Who may ask is the gate's (`PersonAccess`: Full to read, the owner's own to change); it is asked again here
 * after any wait and right before a save. Only a computer asks, never a phone.
 */
export class PeopleHost {
  private chain: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly services: MmsProfileServices,
    private readonly store: () => SqlitePeople | undefined = () => services.net.openedRuntime()?.people
  ) {}

  /** `caller`: another computer; without it, this computer's own window or command line. */
  async handle(caller: NodeId | undefined, method: PeopleMethod, params: Record<string, unknown>): Promise<unknown> {
    if (method === 'people.list') return this.list(caller)
    if (method === 'people.ends') return this.ends(caller, parseChange(params.change))
    if (method === 'people.activity') return deviceActivityOf(this.records(caller), personIn(params))
    if (method === 'people.clearRules') {
      const { threadId, ruleId, ...whose } = params
      this.requireMine(caller)
      return clearDeviceRules(this.records(caller), personIn(whose), ruleIn(threadId, ruleId))
    }
    const run = this.chain.then(this.work(caller, method, params))
    this.chain = run.catch(() => undefined)
    return run
  }

  /** One change, read and ready to run in turn with the others. */
  private work(caller: NodeId | undefined, method: PeopleMethod, params: Record<string, unknown>): () => Promise<PeopleView> {
    if (method === 'people.let') {
      const { device, ...rest } = params
      if (typeof device !== 'string' || Object.keys(rest).length) throw bad('device is one of the listed devices.')
      return () => this.letIn(caller, device)
    }
    const { confirmed, ...asked } = params
    const change = parseChange(method === 'people.remove' ? { ...asked, remove: true } : asked)
    if ((method === 'people.change') !== 'person' in change) throw bad(`${method} takes another change.`)
    if (confirmed !== undefined && (confirmed !== true || 'person' in change)) throw bad('confirmed goes with a device, and is true.')
    return () => this.change(caller, change, confirmed === true)
  }

  /** Refuses a caller that is not one of this computer's paired computers, before anything is looked up. */
  admit(caller: NodeId): void {
    if (!this.isComputer(caller)) throw notAComputer()
  }

  /** What the audit and the rules of this computer are read from, for `caller`. */
  private records(caller: NodeId | undefined): Parameters<typeof deviceActivityOf>[0] {
    const { services } = this
    const runtime = services.net.openedRuntime()
    if (!runtime) throw new DomainRpcError('disabled', 'Turn networking on first.')
    const { peers } = services
    // Another computer hears each device's own name, never a nickname given on this computer.
    const name = (node: NodeId): string => (caller === undefined ? peers.name(node, 'another computer') : peers.realName(node, 'another computer'))
    return { services, runtime, now: Date.now(), name, afar: caller !== undefined }
  }

  private isMine(caller: NodeId | undefined): boolean {
    return caller === undefined || (this.isComputer(caller) && this.store()?.personOf(caller).id === ME)
  }
  private requireMine(caller: NodeId | undefined): SqlitePeople {
    if (!this.isMine(caller)) throw new DomainRpcError('forbidden', REFUSAL_WORDS.owner_only, { reason: 'owner_only' })
    const store = this.store()
    if (!store) throw new DomainRpcError('disabled', 'Turn networking on first.')
    return store
  }

  async list(caller?: NodeId): Promise<PeopleView> {
    const devices = await this.devices(caller)
    const store = this.store()
    // Looked up after the wait: whoever lost Full in between reads nothing.
    if (caller !== undefined && store?.personOf(caller).level !== 'full') return NOBODY
    const people = new Map<string, PersonRow>(
      (store?.list() ?? [{ id: ME, name: 'Me', level: 'full', projects: null } as Person]).map((person) => [person.id, { ...person, devices: [] }])
    )
    const unplaced: PeopleView['unplaced'] = []
    for (const { device, nodes } of devices) {
      const seen = new Set<string>()
      for (const node of nodes) {
        const person = store?.personOf(node)
        const row = person && !isUnplaced(person, node) ? people.get(person.id) : undefined
        const of = row?.id ?? ''
        // Pairings of one device that different people hold are shown with each of them.
        if (seen.has(of)) continue
        seen.add(of)
        if (row) row.devices.push({ ...device, device: node })
        else unplaced.push({ ...device, device: node, level: person?.level ?? 'off' })
      }
    }
    return {
      people: [...people.values()],
      unplaced,
      tickable: this.services.projects.listProjects().map(({ id, name }) => ({ id, name })),
      mayChange: this.isMine(caller)
    }
  }

  /** What `change` would end here: the work of each device whose person has Full now, and would not after it or no longer holds it. */
  ends(caller: NodeId | undefined, change: PeopleChange): PersonEnds {
    const store = this.requireMine(caller)
    const after: Level | undefined =
      'remove' in change ? 'off'
      : 'device' in change ? (typeof change.whose === 'string' ? store.person(change.whose)?.level : change.whose.level)
      : change.level
    const nodes = 'person' in change ? store.nodesOf(change.person) : pairingsOf(this.services, change.device as NodeId)
    const whose = 'whose' in change ? change.whose : undefined
    const ends = (node: NodeId): boolean => {
      const person = store.personOf(node)
      if (person.level !== 'full') return false
      return after !== 'full' || (whose !== undefined && changesHands(person, node, typeof whose === 'string' ? whose : undefined))
    }
    const loses = after === undefined ? [] : nodes.filter(ends)
    return endsOf(this.services, loses)
  }

  private async change(caller: NodeId | undefined, change: PeopleChange, confirmed: boolean): Promise<PeopleView> {
    this.requireMine(caller)
    if ('person' in change) {
      const { person, ...what } = change
      this.saved(() => this.requireMine(caller).change(person, what))
      return this.list(caller)
    }
    const known = await this.known(caller, change.device)
    // The caller itself, which can't take it back: only this computer can, or another one of the owner's.
    if (known.device.caller && !confirmed && ('remove' in change || change.whose !== ME))
      throw new DomainRpcError(NEEDS_CONFIRM, 'This ends what your own computer may do there. Confirm it first.')
    if ('remove' in change) await this.remove(caller, known.nodes[0]!, known.device.removing === true)
    else if (known.device.removing) throw new DomainRpcError('removing', 'That device is being removed. Remove it again to finish.')
    else this.saved(() => this.requireMine(caller).place(known.nodes, change.whose))
    return this.list(caller)
  }

  private async known(caller: NodeId | undefined, device: string): Promise<{ device: PersonDevice; nodes: NodeId[] }> {
    const known = (await this.devices(caller)).find(({ nodes }) => nodes.includes(device as NodeId))
    if (!known) throw new DomainRpcError('not_found', 'That device is no longer on this computer.')
    return known
  }

  private async letIn(caller: NodeId | undefined, device: string): Promise<PeopleView> {
    this.requireMine(caller)
    await this.known(caller, device)
    const node = device as NodeId
    const placed = (): void => {
      if (isUnplaced(this.requireMine(caller).personOf(node), node)) throw bad('Say whose it is first.')
    }
    const { netEngine } = this.services
    try {
      placed()
      netEngine.refuseCutOff(node)
      await netEngine.access().let(node, undefined, placed)
    } catch (error) {
      throw asRefusal(error)
    }
    return this.list(caller)
  }

  private async remove(caller: NodeId | undefined, node: NodeId, again: boolean): Promise<void> {
    const { netEngine } = this.services
    try {
      await removeDevice(this.services, {
        node,
        remove: (ask) => netEngine.removeDevice(node, () => (this.requireMine(caller), ask()))
      })
    } catch (error) {
      // Started, then stopped (the helper is away): the row says so, and Remove again finishes it.
      if (again || !this.engineRows().some((row) => row.node === node && row.state === 'removing')) throw asRefusal(error)
    }
  }

  private saved(work: () => void): void {
    try {
      work()
    } catch (error) {
      throw asRefusal(error)
    }
  }

  /**
   * The digest of all this computer's Devices page shows, which the private lists carry, so another computer of the
   * owner's that shows it reads it again.
   */
  async digest(): Promise<string> {
    return createHash('sha256').update(JSON.stringify(await this.list())).digest('hex').slice(0, 16)
  }

  /** Both networkings' devices, one entry for each however many pairings there are with it. */
  private async devices(caller: NodeId | undefined): Promise<Array<{ device: PersonDevice; nodes: NodeId[] }>> {
    // Another computer reads these: each device under its own name, never a nickname given on this computer.
    const named = <T extends { name?: string; realName?: string }>(row: T): T => (caller === undefined ? row : withRealName(row))
    const rows = await this.services.peers.nodes().then(({ nodes }) => nodes.filter((row) => !row.self && !row.revoked), () => [] as PeerRow[])
    const engine = new Map(this.engineRows().map((row) => [row.node as NodeId, row]))
    const found: Array<{ device: PersonDevice; nodes: NodeId[] }> = []
    const seen = new Set<NodeId>()
    const add = (node: NodeId, about: Omit<PersonDevice, 'device' | 'caller'>): void => {
      if (seen.has(node)) return
      const nodes = pairingsOf(this.services, node)
      for (const each of nodes) seen.add(each)
      found.push({ device: { device: node, ...about, ...(caller !== undefined && nodes.includes(caller) ? { caller: true } : {}) }, nodes })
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
    for (const row of this.services.netEngine.storedDevices())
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
  people: { onChange(listener: () => void): () => void }
  events: { on(channel: 'net:updated' | 'protocol:event', handler: (data: unknown) => void): void; off(channel: 'net:updated' | 'protocol:event', handler: (data: unknown) => void): void }
}

/** The windows' notices that say the engine's pairings or a computer's status changed. */
const DEVICE_NOTICES = new Set(['net-engine', 'computer-status'])

/**
 * The revision of this computer's Devices page that its private lists carry (as the model-list revision does). It is
 * computed from what the page projects when someone starts following it and after each change of a person, the roster, networking or a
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
    private readonly host: Pick<PeopleHost, 'digest'>,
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
    const offPeople = this.sources.people.onChange(changed)
    this.sources.events.on('net:updated', changed)
    this.sources.events.on('protocol:event', notice)
    this.off = () => {
      offPeople()
      this.sources.events.off('net:updated', changed)
      this.sources.events.off('protocol:event', notice)
    }
    this.refresh()
  }
}
