import { NetError, type NodeId } from '../../../shared/net'
import { qualifyId } from '../../../shared/threadRef'
import type { LiveBatch } from '../../../shared/bridge/live'
import type { LiveReader, LiveState } from '../../../shared/bridge/liveReader'
import { isBotId } from '../../bots/definitions/BotDefinitionStore'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { RoutedClient } from './RoutedClient'
import type { BotFeedRow, BotsFeedSnapshot } from '../live/bots'
import { isOwnersNo, type ComputerRef } from './computerErrors'
import { RemoteBotChats } from './RemoteBotChats'
import type { SqliteRemoteBots } from './remoteBotStore'
import type { BotMarksStore } from '../../bots/marks/BotMarksStore'
import type { RemoteBotFiles } from './remoteBotFiles'
import type { RemoteBotApplets } from './remoteBotApplets'
import type { RemoteBotTellings } from './RemoteBotTellings'
import { isBotLevel, type BotLevel } from '../../../shared/net/local'

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value)

/** How often the computers whose bots are listed are looked at again. */
const RECONCILE_MS = 5_000
/** How often a computer that said no is asked again: nothing says when it raises this one's bot level. */
const ASK_AGAIN_MS = 60_000
/** A model-list revision is a short digest (16 characters); anything longer is not one. */
const MODELS_REVISION_CHARS = 64
/** A changed feed is written to disk at most this often; a feed that lost a bot is written at once. */
const SAVE_SETTLE_MS = 5_000

const codeOf = (error: unknown): string =>
  error instanceof NetError || error instanceof DomainRpcError ? error.code : error instanceof Error ? error.name : 'internal'

/** A bot of another computer as this one lists it. */
export type RemoteBotRow = Omit<BotFeedRow, 'id'> & {
  /** `<node>:<botId>`: how this computer names the bot. */
  id: string
  /** Its id on its own computer. */
  botId: string
  /** The computer it lives on, and the name it goes by. */
  node: NodeId
  computerName: string
  /** Its computer can't be reached now: the row is the last copy, and its chat opens read-only. */
  offline?: true
}

/** The user's other computers whose bots are listed, as `RemoteBotRegistryOptions.computers` gives them. */
export interface RemoteBotComputers {
  computers: ComputerRef[]
  /**
   * A computer that is not listed but can't be told gone now (a v1 device while the v1 roster can't be read): what is
   * kept of its bots stays as it is.
   */
  unsure?(node: NodeId): boolean
}

interface Computer {
  node: NodeId
  name: string
  /** Its bots as its feed last listed them, by their ids there, in the feed's order. */
  bots: Map<string, BotFeedRow>
  /** Its bots feed as this computer follows it; none before the first look, and while Bridge is off here. */
  reader?: LiveReader
  /** When a feed it refused is asked for again. */
  askAgainAt: number
  /** The feed as last received, to be written to disk; undefined once written. */
  unsaved?: string
  saveTimer?: ReturnType<typeof setTimeout>
  /** What the gate there lets this computer do with its bots, as its feed last said; undefined until it did. */
  level?: BotLevel
  /** Its model-list revision, as its feed last carried it (only at Full). */
  models?: string
}

/** What is still to be dropped of a computer's bots, after a drop that did not go through. Never listed while pending. */
interface PendingDrop {
  /** Everything of the computer: its feed and its chats. */
  all: boolean
  lost: Set<string>
}

export interface RemoteBotRegistryOptions {
  /** Follows the bots feed and the chats of another computer (`RoutedClient.follow`). */
  client: Pick<RoutedClient, 'follow'>
  store: SqliteRemoteBots
  /** What this computer marks on bots (`bot-marks.json`): a bot dropped here takes its marks with it. */
  marks?: Pick<BotMarksStore, 'dropBots' | 'dropComputer' | 'keepComputers'>
  /** The copies of those bots' files the chats here showed (`RemoteBotFiles`): a bot dropped here takes them with it. */
  files?: Pick<RemoteBotFiles, 'dropBots' | 'dropComputer' | 'keepComputers'>
  /** The copies of those bots' applets the windows here opened (`RemoteBotApplets`): a bot dropped here takes them with it. */
  applets?: Pick<RemoteBotApplets, 'dropBots' | 'dropComputer' | 'keepComputers'>
  /** The notifications of those bots (`RemoteBotTellings`): each feed as it comes, and each bot lost here. */
  tellings?: Pick<RemoteBotTellings, 'feed' | 'lose'>
  /**
   * The other computers of the user whose bots are listed (`PeerDirectory.botComputers`): those away included, a
   * pairing that no longer accepts this one left out. `undefined` when they can't be known now (the engine is still
   * starting, the roster can't be read): nothing is forgotten on a bad moment.
   */
  computers(): RemoteBotComputers | undefined
  alternateRoutes?(eligible: ReadonlySet<NodeId>): ReadonlySet<NodeId>
  /**
   * Whether Bridge is on here. While it is off nothing is followed, the rows stay listed as offline, and the copy is
   * not opened unless it is on disk already.
   */
  enabled(): boolean
  clock?: { now(): number }
  reconcileMs?: number
  saveSettleMs?: number
}

/**
 * The bots of the user's other computers, as the viewing computer lists them: for each computer, its bots feed (a live
 * view, `docs/plans/live-views.md`) gives the bots it lets this one reach, kept here under qualified ids
 * (`<node>:<botId>`) with a copy on disk, so they stay listed while that computer is out of reach and after a restart,
 * marked offline.
 *
 * Offline is not a no. When the bot's computer refuses the feed (this one's bot level there is Off, it blocked this
 * one), when its feed drops a bot, when the computer leaves the user's computers or its pairing no longer accepts this
 * one, those bots go at once: their rows and their chat copies (`RemoteBotChats`). A drop that fails is tried again on
 * each pass, and what it holds is never listed meanwhile. A feed that only ended loses nothing: it is asked for again.
 *
 * Nothing here runs on a thread's or a turn's start, and a start never waits for it: the copy is read from disk on
 * first use or on the first look at the computers, which runs in the background.
 */
export class RemoteBotRegistry {
  readonly chats: RemoteBotChats
  private readonly computersByNode = new Map<NodeId, Computer>()
  private readonly listeners = new Set<() => void>()
  private readonly failing = new Set<string>()
  private readonly pendingDrops = new Map<NodeId, PendingDrop>()
  private loaded = false
  /** The computers the copy on disk was last cut to; undefined until it was. */
  private presentKey?: string
  private timer?: ReturnType<typeof setInterval>
  private firstLook?: ReturnType<typeof setTimeout>
  private closed = false

  constructor(private readonly options: RemoteBotRegistryOptions) {
    this.chats = new RemoteBotChats({
      client: options.client,
      store: options.store,
      listed: (node, botId) => this.options.enabled() && !!this.computersByNode.get(node)?.bots.has(botId),
      safely: (what, work) => this.safely(what, work)
    })
  }

  private now(): number {
    return (this.options.clock ?? Date).now()
  }

  // ------------------------------------------------------------------ lifecycle

  /** Starts looking at the computers, in the background: the first look runs after the current work, not in it. */
  start(): void {
    const reconcile = (): void => this.reconcile()
    this.timer = setInterval(reconcile, this.options.reconcileMs ?? RECONCILE_MS)
    this.timer.unref?.()
    this.firstLook = setTimeout(reconcile, 0)
    this.firstLook.unref?.()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.timer) clearInterval(this.timer)
    if (this.firstLook) clearTimeout(this.firstLook)
    for (const c of this.computersByNode.values()) this.unfollow(c)
    this.chats.close()
    this.options.store.close()
  }

  /** Hears when the rows change: a feed arrived, a computer went out of reach or came back, bots were lost. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // One listener's failure does not keep the others from hearing.
      }
    }
  }

  // ------------------------------------------------------------------ reads

  /** All qualified references remain usable for explicit sends and outbox delivery. */
  rows(): RemoteBotRow[] {
    this.load()
    const out: RemoteBotRow[] = []
    for (const c of this.computersByNode.values()) {
      for (const bot of c.bots.values()) out.push(this.rowOf(c, bot))
    }
    return out
  }

  displayRows(): RemoteBotRow[] {
    const rows = this.rows()
    const hidden = this.options.alternateRoutes?.(new Set(this.computersByNode.keys()))
    return hidden?.size ? rows.filter(row => !hidden.has(row.node)) : rows
  }

  /** One bot by its qualified id. */
  row(node: NodeId, botId: string): RemoteBotRow | undefined {
    this.load()
    const c = this.computersByNode.get(node)
    const bot = c?.bots.get(botId)
    return c && bot ? this.rowOf(c, bot) : undefined
  }

  /** The file the copy is kept in. */
  get copyPath(): string {
    return this.options.store.path
  }

  /**
   * Where the bots of each other computer stand for the bots of this one (`bot_list`): its name, how its feed stands
   * (with the `code` of a refusal), and how many of its bots this computer may message. Read from what is kept here; it
   * never waits on a computer.
   */
  reach(): Array<{ node: NodeId; name: string; state: LiveState; code?: string; bots: number }> {
    this.load()
    return [...this.computersByNode.values()].map((c) => {
      const state = stateOf(c)
      return { node: c.node, name: c.name, state, ...(state === 'refused' ? { code: codeOf(c.reader?.error) } : {}), bots: c.bots.size }
    })
  }

  /**
   * The other computers this one reaches bots on, with this computer's bot level there when known (`full` lets it set
   * bots up there and make new ones, New bot's "Lives on").
   */
  computers(): Array<{ node: NodeId; name: string; level?: BotLevel; offline?: true; models?: string }> {
    this.load()
    const hidden = this.options.alternateRoutes?.(new Set(this.computersByNode.keys()))
    return [...this.computersByNode.values()].filter(c => !hidden?.has(c.node)).map((c) => ({
      node: c.node,
      name: c.name,
      ...(c.level ? { level: c.level } : {}),
      ...(c.level === 'full' && c.models ? { models: c.models } : {}),
      ...(stateOf(c) === 'offline' ? { offline: true as const } : {})
    }))
  }

  /** This computer's bot level on `node`, when known. */
  levelOn(node: NodeId): BotLevel | undefined {
    return this.computersByNode.get(node)?.level
  }

  /**
   * A call this computer took for Full was refused there for its bot level (`bots_full_needed`): setup greys at once.
   * Its feed says the level again as the gate there changes.
   */
  levelRefused(node: NodeId): void {
    const c = this.computersByNode.get(node)
    if (!c || c.level === 'use') return
    c.level = 'use'
    this.changed()
  }

  /** The computers with a drop still to go through, for the tests. */
  pendingDropNodes(): NodeId[] {
    return [...this.pendingDrops.keys()]
  }

  private rowOf(c: Computer, bot: BotFeedRow): RemoteBotRow {
    return { ...bot, id: qualifyId(c.node, bot.id), botId: bot.id, node: c.node, computerName: c.name, ...(stateOf(c) === 'offline' ? { offline: true as const } : {}) }
  }

  // ------------------------------------------------------------------ the copy on disk

  /**
   * Reads the copy on disk once it can be read: every computer it holds is listed, offline, until its feed says
   * otherwise; what a drop still to go through holds is left out. While Bridge is off a copy not on disk yet is not
   * made.
   */
  private load(): void {
    if (this.loaded || this.closed) return
    if (!this.options.enabled() && !this.options.store.exists()) return
    const cached = this.safely('read the copy of other computers’ bots', () => this.options.store.feeds())
    if (!cached) return
    this.loaded = true
    if (!cached.length) return
    const names = new Map((this.safelyListed()?.computers ?? []).map((ref) => [ref.node, ref.name]))
    for (const entry of cached) {
      if (this.computersByNode.has(entry.node)) continue
      const pending = this.pendingDrops.get(entry.node)
      if (pending?.all) continue
      let feed: BotsFeedSnapshot | undefined
      try {
        feed = this.feedOf(JSON.parse(entry.snapshot))
      } catch {
        feed = undefined
      }
      if (!feed) continue
      const c = this.computerOf({ node: entry.node, name: names.get(entry.node) ?? 'the other computer' })
      c.bots = new Map(feed.bots.filter((bot) => !pending?.lost.has(bot.id)).map((bot) => [bot.id, bot]))
    }
  }

  private safelyListed(): RemoteBotComputers | undefined {
    try {
      return this.options.computers()
    } catch {
      return undefined
    }
  }

  private save(c: Computer, now: boolean): void {
    if (c.unsaved === undefined) return
    if (!now) {
      if (c.saveTimer) return
      c.saveTimer = setTimeout(() => {
        c.saveTimer = undefined
        this.save(c, true)
      }, this.options.saveSettleMs ?? SAVE_SETTLE_MS)
      c.saveTimer.unref?.()
      return
    }
    if (c.saveTimer) clearTimeout(c.saveTimer)
    c.saveTimer = undefined
    const snapshot = c.unsaved
    c.unsaved = undefined
    if (this.computersByNode.get(c.node) !== c) return
    this.safely('keep the copy of a computer’s bots', () => this.options.store.saveFeed(c.node, snapshot, new Set(c.bots.keys())))
  }

  /** A failed write or read is said once, until one works again; what is in memory stays as it is. */
  private safely<T>(what: string, work: () => T): T | undefined {
    try {
      const out = work()
      this.failing.delete(what)
      return out
    } catch (error) {
      this.failedOnce(what, error)
      return undefined
    }
  }

  private failedOnce(what: string, error: unknown): void {
    if (this.failing.has(what)) return
    this.failing.add(what)
    console.warn(`[bots] could not ${what}`, { code: codeOf(error) })
  }

  // ------------------------------------------------------------------ drops

  /** Drops what is kept of `node`'s bots: everything (`all`), or the bots `lost`. What fails is tried again on each pass. */
  private drop(node: NodeId, what: { all?: boolean; lost: Iterable<string> }): void {
    const pending = this.pendingDrops.get(node) ?? { all: false, lost: new Set() }
    this.pendingDrops.set(node, pending)
    if (what.all) pending.all = true
    for (const bot of what.lost) pending.lost.add(bot)
    this.runDrop(node, pending)
  }

  private runDrop(node: NodeId, { all, lost }: PendingDrop): void {
    this.safely('drop the copy of a computer’s bots', () => {
      if (all) this.options.store.dropComputer(node)
      for (const bot of lost) this.options.store.dropChat(node, bot)
      // What this computer marked on them goes too (pin, hide, mute, marked unread), and the copies of their files and
      // applets that windows here showed.
      for (const kept of [this.options.marks, this.options.files, this.options.applets]) {
        if (all) kept?.dropComputer(node)
        else if (lost.size) kept?.dropBots(node, [...lost])
      }
      this.pendingDrops.delete(node)
    })
  }

  /** The computer's feed lists bots again: what it lists is no longer to be dropped. */
  private relisted(c: Computer): void {
    const pending = this.pendingDrops.get(c.node)
    if (!pending) return
    pending.all = false
    for (const bot of c.bots.keys()) pending.lost.delete(bot)
    if (!pending.lost.size) this.pendingDrops.delete(c.node)
  }

  // ------------------------------------------------------------------ computers

  private computerOf(ref: ComputerRef): Computer {
    let c = this.computersByNode.get(ref.node)
    if (!c) {
      c = { node: ref.node, name: ref.name, bots: new Map(), askAgainAt: 0 }
      this.computersByNode.set(ref.node, c)
    }
    c.name = ref.name
    return c
  }

  /** Looks at which computers there are: follows the feed of each, and forgets the ones gone. */
  reconcile(): void {
    if (this.closed) return
    this.load()
    for (const [node, pending] of this.pendingDrops) this.runDrop(node, pending)
    if (!this.options.enabled()) {
      this.pause()
      return
    }
    const listed = this.safelyListed()
    // Computers that can't be known now change nothing: a bad moment must not forget one.
    if (!listed) return
    const present = new Map(listed.computers.map((ref) => [ref.node, ref]))
    const kept = (node: NodeId): boolean => present.has(node) || listed.unsure?.(node) === true
    for (const node of [...this.computersByNode.keys()]) if (!kept(node)) this.forget(node)
    // Marks follow the computers themselves, not the copy on disk: a computer this one never kept bots of, or one
    // removed before that copy was first written, still takes its bots' marks with it.
    this.safely('drop the marks of other computers’ bots', () => this.options.marks?.keepComputers((node) => kept(node as NodeId)))
    this.safely('drop the files of other computers’ bots', () => this.options.files?.keepComputers((node) => kept(node as NodeId)))
    this.safely('drop the applets of other computers’ bots', () => this.options.applets?.keepComputers((node) => kept(node as NodeId)))
    // What is kept on disk for a computer no longer listed (it left the user's computers, was blocked, or its pairing
    // no longer accepts this one) goes too, also when it left while this computer was not running.
    const key = `${[...present.keys()].sort().join(',')}${listed.unsure ? ' unsure' : ''}`
    if (key !== this.presentKey && this.options.store.exists()) {
      const dropped = this.safely('drop the copy of other computers’ bots', () => this.options.store.dropOthers(kept))
      if (dropped) {
        this.presentKey = key
        for (const node of dropped) if (!this.pendingDrops.has(node)) this.drop(node, { all: true, lost: [] })
      }
    }
    for (const ref of present.values()) {
      const c = this.computerOf(ref)
      if (!c.reader) this.follow(c)
      else if (c.reader.state === 'refused' && this.now() >= c.askAgainAt) c.reader.retry()
    }
  }

  /** Bridge went off here: nothing is followed, and the rows stay listed as offline. It is not a no. */
  private pause(): void {
    for (const c of this.computersByNode.values()) {
      if (!c.reader) continue
      this.unfollow(c)
      this.chats.stop(c.node, 'offline')
      this.changed()
    }
  }

  /** The computer left the user's computers (or was blocked here): everything of its bots goes. */
  private forget(node: NodeId): void {
    const c = this.computersByNode.get(node)
    if (!c) return
    this.unfollow(c)
    this.computersByNode.delete(node)
    this.dropEverything(c)
    this.changed()
  }

  /**
   * The computer said no to this one's feed: its bot level here is Off, or it blocked this one. Every bot of it goes,
   * with its copies on disk.
   */
  private refused(c: Computer): void {
    c.level = undefined
    c.models = undefined
    this.dropEverything(c)
  }

  private dropEverything(c: Computer): void {
    if (c.saveTimer) clearTimeout(c.saveTimer)
    c.saveTimer = undefined
    c.unsaved = undefined
    const lost = [...c.bots.keys()]
    c.bots = new Map()
    this.chats.stop(c.node, 'refused')
    this.drop(c.node, { all: true, lost })
    this.toTellings((tellings) => tellings.lose(c.node))
  }

  /** The notifications hear of a feed or a loss; their failure never stops the feed. */
  private toTellings(work: (tellings: NonNullable<RemoteBotRegistryOptions['tellings']>) => void): void {
    const tellings = this.options.tellings
    if (!tellings) return
    try {
      work(tellings)
    } catch (error) {
      this.failedOnce('follow the notifications of other computers’ bots', error)
    }
  }

  // ------------------------------------------------------------------ the feed

  private follow(c: Computer): void {
    c.reader = this.options.client.follow(c.node, { kind: 'bots' }, {
      apply: (batch, live) => this.take(c, batch, live),
      changed: (state) => this.moved(c, state)
    })
  }

  private unfollow(c: Computer): void {
    this.save(c, true)
    c.reader?.close()
    c.reader = undefined
  }

  private moved(c: Computer, state: LiveState): void {
    const reading = `read the bots of ${c.node}`
    // What it last sent is written now, so a restart while it is away lists it.
    if (state === 'offline') this.save(c, true)
    else if (state === 'live') this.failing.delete(reading)
    else if (state === 'refused') {
      c.askAgainAt = this.now() + ASK_AGAIN_MS
      this.failedOnce(reading, c.reader?.error)
      if (isOwnersNo(codeOf(c.reader?.error))) this.refused(c)
    }
    this.changed()
  }

  /** The shape every feed is checked against before a row is made from it; rows past `feedRows` are cut. */
  private feedOf(value: unknown): BotsFeedSnapshot | undefined {
    if (!isRecord(value) || !Array.isArray(value.bots)) return undefined
    const seen = new Set<string>()
    const bots = value.bots
      .filter((bot): bot is BotFeedRow => {
        if (!isRecord(bot) || !isBotId(bot.id) || seen.has(bot.id)) return false
        seen.add(bot.id)
        return true
      })
      .slice(0, this.options.store.limits.feedRows)
    const grant = isBotLevel(value.grant) ? value.grant : undefined
    const models = typeof value.models === 'string' && value.models && value.models.length <= MODELS_REVISION_CHARS ? value.models : undefined
    return { bots, ...(grant ? { grant } : {}), ...(models ? { models } : {}) }
  }

  /** The computer's bots now, whole each time. A bot it no longer lists is lost here, row and copy. */
  private take(c: Computer, batch: LiveBatch, live: boolean): void {
    // Nothing changed while this computer was not looking.
    if ('changes' in batch && !batch.changes.length) return
    const feed = this.feedOf('full' in batch ? batch.full : batch.changes.at(-1)!.data)
    if (!feed) throw new NetError('internal', 'The other computer sent an unreadable list of bots.')
    const gone = new Set(c.bots.keys())
    for (const bot of feed.bots) gone.delete(bot.id)
    c.bots = new Map(feed.bots.map((bot) => [bot.id, bot]))
    // Without it the gate there could not be asked just now: what it said last stands.
    c.level = feed.grant ?? c.level
    c.models = feed.models
    this.relisted(c)
    c.unsaved = JSON.stringify(feed)
    // Written at once: a restart must not bring a lost bot back.
    this.save(c, gone.size > 0)
    if (gone.size) {
      this.chats.stop(c.node, 'refused', gone)
      this.drop(c.node, { lost: gone })
    }
    this.chats.listed(c.node)
    // A bot the feed no longer lists takes its notifications with it; a new message that wants the owner is told.
    this.toTellings((tellings) => tellings.feed(c.node, feed.bots, live))
    // A feed that only now is live says so itself (`moved`).
    if (live) this.changed()
  }
}

/** How the feed of `c` stands: offline while it is not followed. */
const stateOf = (c: Computer): LiveState => c.reader?.state ?? 'offline'
