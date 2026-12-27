import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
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
 * Which bots are private: seen on this computer alone. Any other bot is seen by the devices with Full here
 * (`docs/bots.md`, A private bot). A new bot isn't private.
 */
export class BotPrivacyStore {
  private readonly switches: BotSwitchStore
  readonly path: string

  constructor(private readonly folder: string, now?: () => number) {
    // An earlier build's lists are still to be converted: until then every bot is private.
    this.switches = new BotSwitchStore(folder, BOT_PRIVATE_FILE, now, () => (this.deviceLists() ? 'closed' : 'open'))
    this.path = this.switches.path
  }

  /** Whether the bot is private; also while that can't be read. */
  private(botId: string): boolean {
    return !this.switches.open(botId)
  }

  set(botId: string, on: boolean): void {
    if (on !== this.private(botId)) this.switches.set(botId, !on)
  }

  /** Whether no bot is private, so nothing needs looking at. */
  none(): boolean {
    const [others, ...closed] = this.switches.standing()
    return others === 'open' && !closed.length
  }

  /** What `private` answers for every bot: the same words while nothing changed. */
  standing(): readonly string[] {
    return this.switches.standing()
  }

  dropBots(known: (botId: string) => boolean): boolean {
    return this.switches.dropBots(known)
  }

  onChange(listener: () => void): () => void {
    return this.switches.onChange(listener)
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
      this.switches.start([...botIds].filter(keptFromSome(old, full)))
    }
    rmSync(old, { force: true })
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
