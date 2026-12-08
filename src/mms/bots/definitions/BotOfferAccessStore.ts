import { mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJsonSync } from '../../data/AtomicFs'

/**
 * Which bots of this computer take offered messages (issue #2490): a message a bot of another computer offered while the
 * owner chatted with it from here, which the owner sends to a bot of this computer they pick (`BotRouter.offerSend`).
 * Kept on this computer in `<profile>/bots/offers.json`, beside the bots' Devices choices and apart from `bots.db`:
 *
 *     { "version": 1, "others": "open", "bots": { "<botId>": "closed" } }
 *
 * - With no file every bot takes them (`others: open`). Make private closes a bot (with its Devices at this computer
 *   alone), and its About opens or closes it again.
 * - A file that can't be read (not JSON, another version, a value it does not know) closes every bot. The next change
 *   puts it aside (`offers.json.corrupt-<time>`) and writes that one bot's choice with every other bot still closed
 *   (`others: closed`), so nothing that was closed opens by itself.
 *
 * Only this computer's own window and its command line change it (`bots.devices.offers`); no other device, bot or agent.
 */
export const BOT_OFFER_ACCESS_FILE = 'offers.json'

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

export class BotOfferAccessStore {
  private state?: State
  readonly path: string
  private readonly closedListeners = new Set<(botId: string) => void>()

  /** Hears each bot closed here (`set(bot, false)`), after it is written: a chat grant naming it ends (issue #2490). */
  onClosed(listener: (botId: string) => void): () => void {
    this.closedListeners.add(listener)
    return () => this.closedListeners.delete(listener)
  }

  private closed(botId: string): void {
    for (const listener of [...this.closedListeners]) {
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
    private readonly now: () => number = () => Date.now()
  ) {
    this.path = join(folder, BOT_OFFER_ACCESS_FILE)
  }

  /** Whether the bot takes offered messages now. */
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
    if (!open) this.closed(botId)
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
  }

  private putAside(): void {
    try {
      renameSync(this.path, `${this.path}.corrupt-${this.now()}`)
    } catch {
      // Nothing to keep (it went away meanwhile): the new file replaces nothing.
    }
  }

  private read(): State {
    let key: string
    try {
      const stat = statSync(this.path)
      key = `${stat.mtimeMs}:${stat.size}:${stat.ino}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        // Never written: every bot takes them.
        if (this.state?.key !== 'none') this.state = { key: 'none', broken: false, others: 'open', bots: new Map() }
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
