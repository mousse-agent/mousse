import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { BotDeviceSharing } from '../../../shared/access'
import { atomicWriteJsonSync } from '../../data/AtomicFs'

/**
 * One switch for each bot of this computer, in a file of its own in `<profile>/bots`, apart from `bots.db`:
 *
 *     { "version": 1, "others": "open", "bots": { "<botId>": "closed" } }
 *
 * - With no file every bot is open. A file that can't be read (not JSON, another version, a value it does not know)
 *   closes every bot. The next change keeps a copy beside it (`<file>.corrupt-<time>`) and writes that one bot's choice
 *   with every other bot still closed (`others: closed`), so nothing that was closed opens by itself.
 * - `offers.json`: which bots take offered messages (issue #2490): a message a bot of another computer offered while the
 *   owner chatted with it from here, which the owner sends to a bot of this computer they pick (`BotRouter.offerSend`).
 *   Make private closes it too. Changed on this computer alone (`bots.offers.set`).
 * - `private.json`: `BotPrivacyStore`.
 */
export const BOT_OFFERS_FILE = 'offers.json'
export const BOT_PRIVATE_FILE = 'private.json'

type Choice = 'open' | 'closed'

interface StoredFile {
  version: 1
  /** What a bot without its own choice has. */
  others: Choice
  bots: Record<string, Choice>
}

interface State {
  /** The stat the state was read at, so a file changed by hand is read again. */
  key: string
  /** The file could not be read: every bot is closed. */
  broken: boolean
  others: Choice
  bots: Map<string, Choice>
}

const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const isChoice = (value: unknown): value is Choice => value === 'open' || value === 'closed'

export class BotSwitchStore {
  private state?: State
  readonly path: string
  private readonly closedListeners = new Set<(botId: string) => void>()
  private readonly changeListeners = new Set<() => void>()

  /** Hears each bot closed here (`set(bot, false)`), after it is written: a chat grant naming it ends (issue #2490). */
  onClosed(listener: (botId: string) => void): () => void {
    this.closedListeners.add(listener)
    return () => this.closedListeners.delete(listener)
  }

  /** Hears every change written here. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener)
    return () => this.changeListeners.delete(listener)
  }

  private tell(listeners: ReadonlySet<(botId: string) => void>, botId = ''): void {
    for (const listener of [...listeners]) {
      try {
        listener(botId)
      } catch {
        // One listener's failure does not keep the others from hearing.
      }
    }
  }

  constructor(
    /** `<profile>/bots`. */
    private readonly folder: string,
    file: string,
    private readonly now: () => number = () => Date.now(),
    /** What every bot is while there is no file. */
    private readonly withoutFile: () => Choice = () => 'open'
  ) {
    this.path = join(folder, file)
  }

  /** What a bot without its own choice is, then every bot that is closed: enough to tell that none is, or that one changed. */
  standing(): [others: Choice, ...closed: string[]] {
    const { others, bots } = this.read()
    return [others, ...[...bots].filter(([, choice]) => choice === 'closed').map(([id]) => id).sort()]
  }

  /** Whether the bot's switch is open now. */
  open(botId: string): boolean {
    const state = this.read()
    if (state.broken) return false
    return (state.bots.get(botId) ?? state.others) === 'open'
  }

  /** Opens or closes one bot; every other bot keeps what it has. */
  set(botId: string, open: boolean): void {
    const state = this.read()
    const choice: Choice = open ? 'open' : 'closed'
    if (state.broken) {
      // Nothing of what was stored can be trusted: every other bot stays closed until the owner opens it.
      this.putAside()
      this.write({ version: 1, others: 'closed', bots: { [botId]: choice } })
    } else if ((state.bots.get(botId) ?? state.others) !== choice) {
      const bots: Record<string, Choice> = Object.fromEntries(state.bots)
      if (choice === state.others) delete bots[botId]
      else bots[botId] = choice
      this.write({ version: 1, others: state.others, bots })
    }
    // Told whether or not it was closed before: a grant that still names it ends either way.
    if (!open) this.tell(this.closedListeners, botId)
  }

  /** The first file, with these bots closed and every other one open. */
  start(closed: readonly string[]): void {
    this.write({ version: 1, others: 'open', bots: Object.fromEntries(closed.map((id) => [id, 'closed' as const])) })
  }

  /** Takes bots that are no longer there off the file (`known` says which exist). Nothing is written when nothing changes. */
  dropBots(known: (botId: string) => boolean): boolean {
    const state = this.read()
    if (state.broken) return false
    const bots = Object.fromEntries([...state.bots].filter(([id]) => known(id)))
    if (Object.keys(bots).length === state.bots.size) return false
    this.write({ version: 1, others: state.others, bots })
    return true
  }

  private write(file: StoredFile): void {
    mkdirSync(this.folder, { recursive: true })
    atomicWriteJsonSync(this.path, file)
    this.state = undefined
    this.tell(this.changeListeners)
  }

  /** A copy, so the file that can't be read stays in its place, closing every bot, until the new one takes it. */
  private putAside(): void {
    if (existsSync(this.path)) copyFileSync(this.path, `${this.path}.corrupt-${this.now()}`)
  }

  private read(): State {
    let key: string
    try {
      const stat = statSync(this.path)
      key = `${stat.mtimeMs}:${stat.size}:${stat.ino}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        if (this.state?.key !== 'none') this.state = { key: 'none', broken: false, others: this.withoutFile(), bots: new Map() }
        return this.state!
      }
      return { key: 'error', broken: true, others: 'closed', bots: new Map() }
    }
    if (this.state?.key === key) return this.state
    this.state = this.parse(key)
    return this.state
  }

  private parse(key: string): State {
    const broken: State = { key, broken: true, others: 'closed', bots: new Map() }
    let value: unknown
    try {
      value = JSON.parse(readFileSync(this.path, 'utf8'))
    } catch {
      return broken
    }
    if (!plain(value) || value.version !== 1 || !isChoice(value.others) || !plain(value.bots)) return broken
    if (Object.keys(value).some((name) => name !== 'version' && name !== 'others' && name !== 'bots')) return broken
    const bots = new Map<string, Choice>()
    for (const [id, choice] of Object.entries(value.bots)) {
      if (!id || !isChoice(choice)) return broken
      bots.set(id, choice)
    }
    return { key, broken: false, others: value.others, bots }
  }
}

/** Where an earlier build kept which devices reach each bot. */
const DEVICE_LISTS_FILE = 'device-access.json'

/**
 * Which bots are private or shared only with chosen devices. Any other bot is seen by every device with Full here
 * (`docs/bots.md`, Which devices see a bot). A new bot isn't private.
 *
 * Reads v1 (`{ version: 1, others, bots }`) and v2 (`{ version: 2, others, bots, devices }`).
 * Writes v2 when any per-bot device override exists, else v1 so older readers stay happy.
 */
interface PrivacyState {
  key: string
  broken: boolean
  others: Choice
  bots: Map<string, Choice>
  devices: Map<string, BotDeviceSharing>
}

const isNodeList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((id) => typeof id === 'string' && id.length > 0)

function parseSharing(value: unknown): BotDeviceSharing | undefined {
  if (!plain(value)) return undefined
  if (value.mode === 'all') {
    if (value.except === undefined) return { mode: 'all' }
    if (!isNodeList(value.except)) return undefined
    const keys = Object.keys(value)
    if (keys.some((k) => k !== 'mode' && k !== 'except')) return undefined
    return value.except.length ? { mode: 'all', except: [...new Set(value.except)].sort() } : { mode: 'all' }
  }
  if (value.mode === 'chosen') {
    if (!isNodeList(value.nodes)) return undefined
    if (Object.keys(value).some((k) => k !== 'mode' && k !== 'nodes')) return undefined
    return { mode: 'chosen', nodes: [...new Set(value.nodes)].sort() }
  }
  return undefined
}

/** What a change is made on and written from. */
type Rules = Pick<PrivacyState, 'others' | 'bots' | 'devices'>

/** Which devices with Full reach the bot. */
const ruleOf = (state: Rules, botId: string): BotDeviceSharing =>
  (state.bots.get(botId) ?? state.others) === 'closed' ? { mode: 'chosen', nodes: [] } : (state.devices.get(botId) ?? { mode: 'all' })

function putRule(state: Rules, botId: string, rule: BotDeviceSharing): void {
  const ids = [...new Set((rule.mode === 'all' ? rule.except : rule.nodes) ?? [])].sort()
  const choice: Choice = rule.mode === 'chosen' && !ids.length ? 'closed' : 'open'
  if (choice === state.others) state.bots.delete(botId)
  else state.bots.set(botId, choice)
  if (ids.length) state.devices.set(botId, rule.mode === 'all' ? { mode: 'all', except: ids } : { mode: 'chosen', nodes: ids })
  else state.devices.delete(botId)
}

export class BotPrivacyStore {
  readonly path: string
  private state?: PrivacyState
  private readonly listeners = new Set<() => void>()

  constructor(private readonly folder: string, private readonly now: () => number = () => Date.now()) {
    this.path = join(folder, BOT_PRIVATE_FILE)
  }

  /** Whether the bot is private (reaches no other device); also while that can't be read. */
  private(botId: string): boolean {
    const choice = this.deviceChoice(botId)
    return choice.mode === 'chosen' && !choice.nodes.length
  }

  /**
   * Whether `node`, which has Full, may reach `botId`. `pairings`: every pairing with its device, asked for only when the
   * bot has a rule. The rule is about the device, so one that is left out stays out when it pairs again.
   */
  allows(botId: string, node: string, pairings: (node: string) => readonly string[] = (one) => [one]): boolean {
    const choice = this.deviceChoice(botId)
    if (choice.mode === 'all') return !choice.except?.length || !pairings(node).some((each) => choice.except!.includes(each))
    return choice.nodes.length > 0 && pairings(node).some((each) => choice.nodes.includes(each))
  }

  /** The bot's current per-device sharing rule. */
  deviceChoice(botId: string): BotDeviceSharing {
    return ruleOf(this.read(), botId)
  }

  /** True when the bot is shared with every device that has Full (no exceptions). */
  every(botId: string): boolean {
    const choice = this.deviceChoice(botId)
    return choice.mode === 'all' && !choice.except?.length
  }

  /** Shortcut (`bots.private.set`): true closes all devices; false opens all Full devices. */
  set(botId: string, on: boolean): void {
    const state = this.read()
    if (!state.broken && (on ? this.private(botId) : this.every(botId))) return
    const next = this.mutableBase(state)
    putRule(next, botId, on ? { mode: 'chosen', nodes: [] } : { mode: 'all' })
    this.write(next)
  }

  /** Sets one bot's per-device sharing rule. */
  setDeviceChoice(botId: string, raw: BotDeviceSharing): void {
    const choice = parseSharing(raw)
    if (!choice) throw new Error('Invalid bot device sharing rule.')
    const next = this.mutableBase(this.read())
    putRule(next, botId, choice)
    this.write(next)
  }

  /** Of the bots in `scope`, the device whose pairings are `nodes` reaches those in `botIds` from now on. No other bot changes. */
  setForDevice(botIds: readonly string[], nodes: readonly string[], scope: readonly string[]): void {
    const next = this.mutableBase(this.read())
    const listing = (ids: readonly string[] | undefined, listed: boolean): string[] => [...(ids ?? []).filter((id) => !nodes.includes(id)), ...(listed ? nodes : [])]
    for (const botId of scope) {
      const now = ruleOf(next, botId)
      const on = botIds.includes(botId)
      putRule(next, botId, now.mode === 'all' ? { mode: 'all', except: listing(now.except, !on) } : { mode: 'chosen', nodes: listing(now.nodes, on) })
    }
    this.write(next)
  }

  /** Whether no bot is private or restricted for any device, so nothing needs looking at. */
  none(): boolean {
    const state = this.read()
    if (state.broken || state.others !== 'open' || state.devices.size > 0) return false
    return ![...state.bots.values()].some((choice) => choice === 'closed')
  }

  /** What `allows` answers for every bot and device: the same words while nothing changed. */
  standing(): readonly string[] {
    const state = this.read()
    const closed = [...state.bots].filter(([, choice]) => choice === 'closed').map(([id]) => id).sort()
    const devices = [...state.devices].sort(([a], [b]) => a.localeCompare(b)).map(([id, rule]) => `${id}:${JSON.stringify(rule)}`)
    return [state.broken ? 'broken' : state.others, ...closed, ...devices]
  }

  dropBots(known: (botId: string) => boolean): boolean {
    const state = this.read()
    if (state.broken) return false
    const bots = new Map([...state.bots].filter(([id]) => known(id)))
    const devices = new Map([...state.devices].filter(([id]) => known(id)))
    if (bots.size === state.bots.size && devices.size === state.devices.size) return false
    this.write({ others: state.others, bots, devices })
    return true
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * Once, at the update that ended the lists of devices: of `botIds` (every bot of this profile), one that every device
   * with Full here was let in to stays shown. One kept to this computer, or from any of those devices, is private: they
   * would all see it now. `full` gives each of those devices by the ids the lists know it by. Where the old file or the
   * devices can't be read, every bot is private.
   */
  convert(botIds: Iterable<string>, full: () => readonly string[][]): void {
    const old = join(this.folder, DEVICE_LISTS_FILE)
    if (!existsSync(this.path)) {
      if (!this.deviceLists()) return
      const closed = [...botIds].filter(keptFromSome(old, full))
      this.write({ others: 'open', bots: new Map(closed.map((id) => [id, 'closed' as const])), devices: new Map() })
    }
    rmSync(old, { force: true })
  }

  private mutableBase(state: PrivacyState): Rules {
    if (state.broken) {
      if (existsSync(this.path)) copyFileSync(this.path, `${this.path}.corrupt-${this.now()}`)
      return { others: 'closed', bots: new Map(), devices: new Map() }
    }
    return { others: state.others, bots: new Map(state.bots), devices: new Map(state.devices) }
  }

  private write(next: Rules): void {
    mkdirSync(this.folder, { recursive: true })
    const bots = Object.fromEntries(next.bots)
    if (next.devices.size > 0) {
      atomicWriteJsonSync(this.path, { version: 2, others: next.others, bots, devices: Object.fromEntries(next.devices) })
    } else {
      atomicWriteJsonSync(this.path, { version: 1, others: next.others, bots })
    }
    this.state = undefined
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // One listener's failure does not keep the others from hearing.
      }
    }
  }

  private read(): PrivacyState {
    let key: string
    try {
      const stat = statSync(this.path)
      key = `${stat.mtimeMs}:${stat.size}:${stat.ino}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        const others: Choice = this.deviceLists() ? 'closed' : 'open'
        if (this.state?.key !== `none:${others}`) this.state = { key: `none:${others}`, broken: false, others, bots: new Map(), devices: new Map() }
        return this.state!
      }
      return { key: 'error', broken: true, others: 'closed', bots: new Map(), devices: new Map() }
    }
    if (this.state?.key === key) return this.state
    this.state = this.parse(key)
    return this.state
  }

  private parse(key: string): PrivacyState {
    const broken: PrivacyState = { key, broken: true, others: 'closed', bots: new Map(), devices: new Map() }
    let value: unknown
    try {
      value = JSON.parse(readFileSync(this.path, 'utf8'))
    } catch {
      return broken
    }
    if (!plain(value) || (value.version !== 1 && value.version !== 2) || !isChoice(value.others) || !plain(value.bots)) return broken
    const allowedKeys = value.version === 2 ? ['version', 'others', 'bots', 'devices'] : ['version', 'others', 'bots']
    if (Object.keys(value).some((name) => !allowedKeys.includes(name))) return broken
    const bots = new Map<string, Choice>()
    for (const [id, choice] of Object.entries(value.bots)) {
      if (!id || !isChoice(choice)) return broken
      bots.set(id, choice)
    }
    const devices = new Map<string, BotDeviceSharing>()
    if (value.version === 2 && value.devices !== undefined) {
      if (!plain(value.devices)) return broken
      for (const [id, raw] of Object.entries(value.devices)) {
        const parsed = parseSharing(raw)
        if (!id || !parsed) return broken
        devices.set(id, parsed)
      }
    }
    return { key, broken: false, others: value.others, bots, devices }
  }

  /** Whether an earlier build's file is there, or one it had put aside because it could not be read. */
  private deviceLists(): boolean {
    try {
      return readdirSync(this.folder).some((name) => name.startsWith(DEVICE_LISTS_FILE))
    } catch (error) {
      return (error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT'
    }
  }
}

/**
 * Whether a bot was kept to this computer or from a device of `full`, by the file an earlier build left. In version 1 a
 * bot without a list was on every device.
 */
function keptFromSome(path: string, full: () => readonly string[][]): (botId: string) => boolean {
  let file: unknown
  let devices: readonly string[][]
  try {
    file = JSON.parse(readFileSync(path, 'utf8'))
    devices = full()
  } catch {
    return () => true
  }
  if (!plain(file) || !plain(file.bots) || (file.version !== 1 && file.version !== 2)) return () => true
  const { bots } = file
  const without = file.version === 2 || file.missing !== undefined ? undefined : { mode: 'all' }
  const on = (list: unknown): ((ids: readonly string[]) => boolean) | undefined => {
    if (!plain(list)) return undefined
    const named = (ids: unknown, id: string): boolean => Array.isArray(ids) && ids.includes(id)
    if (list.mode === 'chosen' && Array.isArray(list.nodes) && list.nodes.length) return (ids) => ids.some((id) => named(list.nodes, id))
    if (list.mode === 'every_device' || (list.mode === 'all' && file.version === 1)) return (ids) => ids.length > 0 && !ids.some((id) => named(list.except, id))
    return undefined
  }
  return (botId) => {
    const shown = on(Object.hasOwn(bots, botId) ? bots[botId] : without)
    return !shown || !devices.every(shown)
  }
}
