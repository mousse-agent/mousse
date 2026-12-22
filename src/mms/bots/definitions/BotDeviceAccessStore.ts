import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isId } from '../../../shared/net/ids'
import {
  DEFAULT_BOT_DEVICE_ACCESS,
  MAX_BOT_DEVICES,
  UNREADABLE_BOT_DEVICE_ACCESS,
  accessWithDevice,
  botDeviceAccessProblem,
  botDeviceAllowed,
  copyOfAccess,
  devicesNamed,
  unknownAccessMode,
  withDevicesNamed,
  type BotDeviceAccess,
  type StoredBotDeviceAccess
} from '../../../shared/bots/personal/deviceAccess'
import { atomicWriteJsonSync, fsyncDirectorySync } from '../../data/AtomicFs'

/**
 * Which devices reach each personal bot (`BotDeviceAccess`), kept on the bot's home computer in
 * `<profile>/bots/device-access.json`, beside the bot definitions and apart from `bots.db`, so no database version moves:
 *
 *     { "version": 2, "bots": { "<botId>": { "mode": "chosen", "nodes": ["cmp_…"] } } }
 *
 * - Version 2: each choice is explicit. A bot without an entry reaches this computer alone, so a new bot starts there. A
 *   device linked later reaches only the bots on every device (`every_device`), but the ones whose `except` names it.
 * - Devices are kept by their stable id (`cmp_…`) where they have one: it covers every pairing with that device.
 * - No file, or version 1 (an earlier build's, where "All my devices" and a bot without an entry meant every device):
 *   such a bot reaches this computer alone until the one-time snapshot (`snapshot`), which writes version 2 with every
 *   such bot's list set to the devices linked at that moment, so nobody loses a bot they reached. It runs once: when the
 *   bots open on a profile with no networking set up (with no devices), else as soon as the account's devices can be
 *   read; a file at version 2 is never snapshotted again.
 * - A file or an entry that can't be read (not JSON, a version this build does not know, a value it does not know): this
 *   computer alone for the bots it covers. A file that can't be read at all covers every bot, and the first change after
 *   it (the snapshot too) keeps it beside (`device-access.json.corrupt-<time>`) and writes version 2 over it, so
 *   the other bots stay there until the owner picks for them. It stays in place until then: a write that fails, or a stop
 *   before it, leaves a file that can't be read, never no file. No file beside such a copy counts as one too.
 *
 * Only this computer's own window and its command line change it, through `bots.devices.set` (one bot) and
 * `bots.forDevice.set` (one device), or a device at Full bot access through its own row; a new bot's choice
 * (New bot, or the device that made it) is saved before the bot is published, so no device outside it ever lists the
 * bot. Mousse's own data is closed to a bot's file tools.
 */
export const BOT_DEVICE_ACCESS_FILE = 'device-access.json'

interface StoredFile {
  version: 1 | 2
  bots: Record<string, StoredBotDeviceAccess>
  /** Version 1 only: what a bot without an entry means; absent, every device. Written only after a file that could not be read. */
  missing?: 'this_computer'
}

interface State {
  /** The stat the state was read at, so a file changed by hand is read again. */
  key: string
  /** The file could not be read: every bot is this computer alone. */
  broken: boolean
  /** 1 (or no file): the snapshot has not run yet. 2: every list is explicit. */
  version: 1 | 2
  bots: Map<string, { access: StoredBotDeviceAccess; unreadable: boolean }>
  missing: StoredBotDeviceAccess
}

const stableKey = (key: unknown): key is string => typeof key === 'string' && /^cmp_[0-9abcdefghjkmnpqrstvwxyz]{26}$/.test(key)
const storedProblem = (value: unknown): string | undefined =>
  botDeviceAccessProblem(value, (key) => stableKey(key) || isId('node', key))

const EVERY_DEVICE: StoredBotDeviceAccess = Object.freeze({ mode: 'all' }) as StoredBotDeviceAccess

const plain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** A copy of a stored choice. */
const copyOf = (access: StoredBotDeviceAccess): StoredBotDeviceAccess => (access.mode === 'all' ? { mode: 'all' } : copyOfAccess(access))

/** The devices a stored choice names. */
const namedIn = (access: StoredBotDeviceAccess): readonly string[] => (access.mode === 'all' ? [] : devicesNamed(access))

/** A choice as it is read: an earlier build's every device, not snapshotted yet, is this computer alone. */
const closed = (access: StoredBotDeviceAccess): BotDeviceAccess => (access.mode === 'all' ? { mode: 'this_computer' } : copyOfAccess(access))

/** The owner's devices as the store keeps them, from the pairings here. */
export interface BotAccessDevices {
  /** The stable id of the device `node` is a pairing of; `node` itself without one. */
  key(node: string): string
  /** Every pairing with that device now, a blocked one too. */
  pairings(key: string): ReadonlyArray<{ node: string; blocked: boolean }>
}

/** A version 1 entry: what version 2 knows, or every device. */
function legacyProblem(value: unknown): string | undefined {
  if (plain(value) && value.mode === 'all' && Object.keys(value).length === 1) return undefined
  return storedProblem(value)
}

export class BotDeviceAccessStore {
  private state?: State
  private readonly listeners = new Set<() => void>()
  readonly path: string

  constructor(
    /** `<profile>/bots`. */
    private readonly folder: string,
    private readonly now: () => number = () => Date.now(),
    private readonly devices?: BotAccessDevices
  ) {
    this.path = join(folder, BOT_DEVICE_ACCESS_FILE)
  }

  /**
   * A stored choice with its devices as the pairings that are them now. A device left out of every device is left out on
   * every pairing with it, a blocked one too, so none of them lets it in; one picked is let in on those not blocked.
   */
  private toNodes(access: BotDeviceAccess): BotDeviceAccess {
    switch (access.mode) {
      case 'this_computer': return access
      case 'every_device': return withDevicesNamed(access, (except) => this.nodesOf(except, true))
      case 'chosen': return withDevicesNamed(access, (nodes) => this.nodesOf(nodes, false))
      default: return unknownAccessMode(access)
    }
  }

  /** The pairings that are these stored devices now; a device kept by a pairing's own id is that one. */
  private nodesOf(keys: readonly string[], blockedToo: boolean): string[] {
    return keys.flatMap((key) => stableKey(key)
      ? (this.devices?.pairings(key) ?? []).filter((pairing) => blockedToo || !pairing.blocked).map((pairing) => pairing.node)
      : key)
  }

  private toKeys(access: BotDeviceAccess): BotDeviceAccess {
    return withDevicesNamed(access, (nodes) => [...new Set(nodes.map((node) => this.devices?.key(node) ?? node))])
  }

  /** `toKeys` for a stored choice: an earlier build's every device names none. */
  private storedKeys(access: StoredBotDeviceAccess): StoredBotDeviceAccess {
    return access.mode === 'all' ? { mode: 'all' } : this.toKeys(access)
  }

  /** Writes older pairing IDs as stable device IDs once the registry is open. */
  migrateDeviceKeys(): void {
    const state = this.read()
    if (state.broken) return
    const bots: Record<string, StoredBotDeviceAccess> = {}
    let changed = false
    for (const [id, entry] of state.bots) {
      const previous = namedIn(entry.access)
      const access = this.storedKeys(entry.access)
      const keys = namedIn(access)
      if (keys.length !== previous.length || keys.some((key, i) => key !== previous[i])) changed = true
      bots[id] = access
    }
    if (changed) this.write(this.fileLike(state, bots))
  }

  /**
   * Forgets a device the owner removed, including its older pairing IDs: no bot is picked for it, and none leaves it
   * out, so paired again it starts as any new device does. Nothing else forgets a device: not blocking it, nor a pairing
   * of it that ends or is replaced.
   */
  forgetDevice(node: string): void {
    const key = this.devices?.key(node) ?? node
    this.dropDeviceKeys((stored) => stored !== key && (this.devices?.key(stored) ?? stored) !== key)
  }

  /**
   * The bot's choice; `unreadable` when it stands at this computer alone because what is stored can't be read. Before
   * the snapshot, an older file's every device reads as this computer alone: only the snapshot turns it into devices.
   */
  get(botId: string): { access: BotDeviceAccess; unreadable: boolean } {
    const state = this.read()
    const entry = state.bots.get(botId)
    if (entry) return { access: this.toNodes(closed(entry.access)), unreadable: entry.unreadable }
    return { access: closed(state.missing), unreadable: state.broken }
  }

  /**
   * Whether the bot has a choice of its own stored (one that can't be read counts): a choice made on New bot, in About,
   * or for the device that made it. A bot without one has what every such bot has.
   */
  saved(botId: string): boolean {
    return this.read().bots.has(botId)
  }

  /** Every stored choice, and what a bot without one has: enough to tell quickly that no bot is held from anyone. */
  choices(): { others: BotDeviceAccess; bots: BotDeviceAccess[] } {
    const state = this.read()
    return { others: closed(state.missing), bots: [...state.bots.values()].map((entry) => this.toNodes(closed(entry.access))) }
  }

  /** Whether the one-time snapshot is still to run: no file yet, or an earlier build's (version 1). */
  needsSnapshot(): boolean {
    const state = this.read()
    return state.broken || state.version === 1
  }

  /** Whether one device's list can be set: the snapshot has run, or the file can't be read and is started over. */
  settled(): boolean {
    const state = this.read()
    return state.broken || state.version === 2
  }

  /**
   * The one-time move to explicit lists, on the first start after an update. Each bot of `bots` (every bot this profile
   * has made) whose choice is every device ("All my devices", or none stored) gets the list of `devices`, the owner's
   * other devices linked now; one with no devices gets this computer alone. Every other choice is kept as it is, and one
   * that can't be read stays at this computer alone. A file that can't be read is replaced and every bot stays at this
   * computer alone. Written at version 2, so it never runs again: true when it ran now.
   */
  snapshot(bots: Iterable<string>, devices: readonly string[]): boolean {
    const state = this.read()
    if (!state.broken && state.version === 2) return false
    const linked = [...new Set(devices)].filter((node) => isId('node', node)).slice(0, MAX_BOT_DEVICES)
    const every: BotDeviceAccess = linked.length ? { mode: 'chosen', nodes: linked } : { mode: 'this_computer' }
    const out: Record<string, BotDeviceAccess> = {}
    if (!state.broken) {
      const resolve = (access: StoredBotDeviceAccess, unreadable: boolean): BotDeviceAccess =>
        unreadable ? { mode: 'this_computer' } : access.mode === 'all' ? copyOfAccess(every) : copyOfAccess(access)
      for (const [id, entry] of state.bots) out[id] = resolve(entry.access, entry.unreadable)
      for (const id of bots) if (!(id in out)) out[id] = resolve(state.missing, false)
    }
    const file: StoredFile = { version: 2, bots: Object.fromEntries(Object.entries(out).map(([id, access]) => [id, this.toKeys(access)])) }
    if (state.broken) this.replaceBroken(file)
    else this.write(file)
    return true
  }

  /**
   * Saves the bot's choice (validated), over what is stored; every other bot keeps its own. `listed`: the devices whoever
   * picked it was shown; without it, all of them. A device the stored choice names that was not among them keeps its word
   * in a choice of the same kind (left out of every device, or picked): one that does not name it says nothing of it.
   */
  set(botId: string, access: BotDeviceAccess, listed?: ReadonlySet<string>): void {
    const problem = botDeviceAccessProblem(access)
    if (problem) throw new Error(problem)
    const state = this.read()
    if (state.broken) {
      // Nothing of what was stored can be trusted: every other bot stays at this computer alone.
      this.replaceBroken({ version: 2, bots: { [botId]: this.toKeys(access) } })
      return
    }
    const bots: Record<string, StoredBotDeviceAccess> = {}
    for (const [id, entry] of state.bots) bots[id] = copyOf(entry.access)
    const before = state.bots.get(botId)?.access
    const unseen = listed && before?.mode === access.mode
      ? namedIn(before).filter((key) => !this.nodesOf([key], true).some((node) => listed.has(node)))
      : []
    const next = withDevicesNamed(this.toKeys(access), (keys) => [...new Set([...keys, ...unseen])])
    const tooMany = storedProblem(next)
    if (tooMany) throw new Error(tooMany)
    bots[botId] = next
    this.write(this.fileLike(state, bots))
  }

  /**
   * One device's whole list: of `botIds` (every bot here), exactly those in `on` are let in for it, in one write. Every
   * other device keeps what it has. Refused, with nothing written, when a list would hold too many devices.
   */
  setForDevice(node: string, botIds: readonly string[], on: ReadonlySet<string>): void {
    const state = this.read()
    // Nothing of a file that can't be read can be trusted: every bot not turned on here stays at this computer alone.
    if (state.broken && !on.size) return
    const key = this.devices?.key(node) ?? node
    const bots: Record<string, StoredBotDeviceAccess> = {}
    for (const [id, entry] of state.bots) bots[id] = copyOf(entry.access)
    let changed = false
    for (const id of botIds) {
      const entry = state.bots.get(id)
      const before = closed(entry?.access ?? state.missing)
      if (botDeviceAllowed(before, key) === on.has(id)) continue
      const next = accessWithDevice(before, key, on.has(id))
      const problem = storedProblem(next)
      if (problem) throw new Error(problem)
      bots[id] = next
      changed = true
    }
    if (!changed) return
    if (state.broken) this.replaceBroken({ version: 2, bots })
    else this.write(this.fileLike(state, bots))
  }

  /** Takes a device out of every bot's choice (`setForDevice` with none on). */
  leaveOut(node: string): void {
    this.setForDevice(node, [...this.read().bots.keys()], new Set())
  }

  /**
   * Takes devices that are no longer on the account out of every bot's choice (`present` says which are). A device removed
   * from the account and added again starts as a new one. Nothing is written when nothing changes, nor
   * while the file can't be read.
   */
  dropDevices(present: (node: string) => boolean): boolean {
    // Engine devices are explicitly forgotten by their registry. An absent session or a replacement
    // in progress must leave the stable preference intact.
    return this.dropDeviceKeys((key) => stableKey(key) || present(key))
  }

  private dropDeviceKeys(present: (key: string) => boolean): boolean {
    const state = this.read()
    if (state.broken) return false
    let changed = false
    const bots: Record<string, StoredBotDeviceAccess> = {}
    for (const [id, entry] of state.bots) {
      const access = entry.access
      if (access.mode === 'all') { bots[id] = copyOf(access); continue }
      const kept = withDevicesNamed(access, (keys) => keys.filter(present))
      if (devicesNamed(kept).length !== devicesNamed(access).length) changed = true
      bots[id] = kept
    }
    if (!changed) return false
    this.write(this.fileLike(state, bots))
    return true
  }

  /**
   * Takes the choices of bots that were never made off the file (`known` says which bots exist, deleted ones too): a
   * new bot's choice is saved before the bot itself, so a crash between the two leaves one behind. Nothing is written when
   * nothing changes, nor while the file can't be read.
   */
  dropBots(known: (botId: string) => boolean): boolean {
    const state = this.read()
    if (state.broken) return false
    const bots: Record<string, StoredBotDeviceAccess> = {}
    for (const [id, entry] of state.bots) if (known(id)) bots[id] = copyOf(entry.access)
    if (Object.keys(bots).length === state.bots.size) return false
    this.write(this.fileLike(state, bots))
    return true
  }

  /** Takes one bot's choice off the file: a new bot whose choice was saved but which could not be made. */
  forget(botId: string): void {
    const state = this.read()
    if (state.broken || !state.bots.has(botId)) return
    const bots: Record<string, StoredBotDeviceAccess> = {}
    for (const [id, entry] of state.bots) if (id !== botId) bots[id] = copyOf(entry.access)
    this.write(this.fileLike(state, bots))
  }

  /** Called after every change this store makes. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** The file as it is, with these choices: before the snapshot, still version 1 with its default. */
  private fileLike(state: State, bots: Record<string, StoredBotDeviceAccess>): StoredFile {
    if (state.version === 2) return { version: 2, bots }
    return { version: 1, bots, ...(state.missing.mode !== 'all' ? { missing: 'this_computer' as const } : {}) }
  }

  private write(file: StoredFile, put: () => void = () => atomicWriteJsonSync(this.path, file)): void {
    mkdirSync(this.folder, { recursive: true })
    put()
    this.state = undefined
    this.read()
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // One listener failing does not keep the others from hearing of the change.
      }
    }
  }

  /**
   * Writes `file` over one that can't be read, which stays beside it under a second name. The new one is on the disk
   * before the old one leaves its place, and takes it in one step, so a failure or a stop at any point leaves one of
   * them there: never no file, which would read as a profile from before the lists and share every bot.
   */
  private replaceBroken(file: StoredFile): void {
    const aside = `${this.path}.corrupt-${this.now()}`
    try {
      linkSync(this.path, aside)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT') return this.write(file)
      if (code === 'EEXIST') throw error
      // A disk without second names, or a file of another account: it can only be moved.
      return this.write(file, () => this.swapBroken(file, aside))
    }
    try {
      this.write(file)
    } catch (error) {
      // Still in its place: kept beside when it is tried again.
      rmSync(aside, { force: true })
      throw error
    }
  }

  /** `replaceBroken` by two moves, with the new file written first; a stop between them reads as unreadable too (`read`). */
  private swapBroken(file: StoredFile, aside: string): void {
    const next = `${this.path}.next`
    atomicWriteJsonSync(next, file)
    try {
      renameSync(this.path, aside)
      try {
        renameSync(next, this.path)
      } catch (error) {
        renameSync(aside, this.path)
        throw error
      }
    } catch (error) {
      rmSync(next, { force: true })
      throw error
    }
    fsyncDirectorySync(this.folder)
  }

  /** Whether a file that could not be read was put aside here; also when that can't be told. */
  private hasAside(): boolean {
    try {
      return readdirSync(this.folder).some((name) => name.startsWith(`${BOT_DEVICE_ACCESS_FILE}.corrupt-`))
    } catch (error) {
      return (error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT'
    }
  }

  private read(): State {
    let key: string
    try {
      const stat = statSync(this.path)
      key = `${stat.mtimeMs}:${stat.size}:${stat.ino}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        // Never written: an earlier build's every device, until the snapshot. Unless one was put aside: its replacement
        // was never written, and what it said is not known.
        if (this.state?.key !== 'none')
          this.state = this.hasAside()
            ? { key: 'none', broken: true, version: 2, bots: new Map(), missing: UNREADABLE_BOT_DEVICE_ACCESS }
            : { key: 'none', broken: false, version: 1, bots: new Map(), missing: EVERY_DEVICE }
        return this.state!
      }
      return { key: 'error', broken: true, version: 2, bots: new Map(), missing: UNREADABLE_BOT_DEVICE_ACCESS }
    }
    if (this.state?.key === key) return this.state
    this.state = this.parse(key)
    return this.state
  }

  private parse(key: string): State {
    const broken: State = { key, broken: true, version: 2, bots: new Map(), missing: UNREADABLE_BOT_DEVICE_ACCESS }
    let value: unknown
    try {
      value = JSON.parse(readFileSync(this.path, 'utf8'))
    } catch {
      return broken
    }
    if (!plain(value) || !plain(value.bots)) return broken
    const version = value.version
    if (version === 2 ? value.missing !== undefined : version !== 1 || (value.missing !== undefined && value.missing !== 'this_computer'))
      return broken
    const problem = version === 2 ? storedProblem : legacyProblem
    const bots = new Map<string, { access: StoredBotDeviceAccess; unreadable: boolean }>()
    for (const [botId, access] of Object.entries(value.bots))
      bots.set(
        botId,
        problem(access)
          ? { access: UNREADABLE_BOT_DEVICE_ACCESS, unreadable: true }
          : { access: copyOf(access as StoredBotDeviceAccess), unreadable: false }
      )
    const missing = version === 2 || value.missing === 'this_computer' ? DEFAULT_BOT_DEVICE_ACCESS : EVERY_DEVICE
    return { key, broken: false, version: version === 2 ? 2 : 1, bots, missing }
  }
}
