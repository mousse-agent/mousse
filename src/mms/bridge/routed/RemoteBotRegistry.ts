import { NetError, newId, type NodeId, type StreamDescriptor } from '../../../shared/net'
import { qualifyId } from '../../../shared/threadRef'
import { isBotId } from '../../bots/definitions/BotDefinitionStore'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { BridgeHub } from '../hub'
import type { RoutedClient } from './RoutedClient'
import type { BotFeedRow, BotsFeedSnapshot } from '../remote/BotStreamSources'
import { PRIVATE_BOTS_SUBJECT } from '../remote/privateStreams'
import type { ComputerRef } from './computerErrors'
import { PASSING_END_CODES, RemoteBotChats, askOwner, ownerSaid } from './RemoteBotChats'
import type { SqliteRemoteBots } from './remoteBotStore'
import type { BotMarksStore } from '../../bots/marks/BotMarksStore'
import type { RemoteBotFiles } from './remoteBotFiles'
import type { RemoteBotApplets } from './remoteBotApplets'
import type { RemoteBotTellings } from './RemoteBotTellings'
import { isBotLevel, type BotLevel } from '../../../shared/net/local'
import { computerFailureKindOfCode, isUnreachedCode, type ComputerFailureKind } from '../../../shared/bridge/computerErrors'

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value)

/** How often the computers whose bots are listed are looked at again. */
const RECONCILE_MS = 5_000
/** A model-list revision is a short digest (16 characters); anything longer is not one. */
const MODELS_REVISION_CHARS = 64
const RETRY_MIN_MS = 5_000
const RETRY_MAX_MS = 5 * 60_000
/** A changed feed is written to disk at most this often; a feed that lost a bot is written at once. */
const SAVE_SETTLE_MS = 5_000

const codeOf = (error: unknown): string =>
  error instanceof NetError || error instanceof DomainRpcError ? error.code : error instanceof Error ? error.name : 'internal'

/**
 * Whether a feed that could not open or ended says its computer can't be reached now: a call refused for its status
 * (offline, still connecting, cut off for its version), or a stream that ended as its link went.
 */
const unreached = (code: string): boolean => isUnreachedCode(code) || code === 'peer_offline' || code === 'route_unreachable'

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

/**
 * Where a computer's bots feed stands here, one state at a time (`nextFeed` is every move):
 * - `away`: no session with the computer, or Bridge is off here. Its bots stay listed from the copy, offline.
 * - `opening`: it is reached, and its feed is opening; no snapshot has come in this run yet.
 * - `live`: a snapshot of its feed came: its bots are as it lists them now.
 * - `failing`: it is reached, but its feed could not be opened or ended (`code`); it is opened again later.
 * - `refused`: it said no (its bot level for this computer is Off, it blocked this one): none of its bots is kept; its
 *   feed is asked again later, as the level may be raised.
 */
export type FeedState =
  | { kind: 'away' }
  | { kind: 'opening' }
  | { kind: 'live' }
  | { kind: 'failing'; code: string }
  | { kind: 'refused'; code: string }

/**
 * What moves a feed's state: `reached`, a session with the computer is open (only `away` moves, to `opening`);
 * `unreached`, it is not; `snapshot`, its feed listed its bots, which only a reached computer sends; `failed`, its feed
 * could not be opened or ended while it is reached (a computer away stays away: that is why); `refused`, it said no.
 */
export type FeedEvent =
  | { type: 'reached' }
  | { type: 'unreached' }
  | { type: 'snapshot' }
  | { type: 'failed'; code: string }
  | { type: 'refused'; code: string }

/** The one place a feed's state changes. */
export function nextFeed(state: FeedState, event: FeedEvent): FeedState {
  switch (event.type) {
    case 'reached':
      return state.kind === 'away' ? { kind: 'opening' } : state
    case 'unreached':
      return { kind: 'away' }
    case 'snapshot':
      return { kind: 'live' }
    case 'failed':
      return state.kind === 'away' ? state : { kind: 'failing', code: event.code }
    case 'refused':
      return { kind: 'refused', code: event.code }
  }
}

/** Why this computer's bot level on another computer could not be read there (`ComputerFailureKind`, or none it names). */
export type GrantProblem = ComputerFailureKind | 'unknown'

/**
 * This computer's bot level on another computer, as the gate there lets it through, one state at a time (`nextGrant`
 * is every move). What the window shows (`shownGrant`) is its level, or why it can't be read; never a guess.
 * - `unknown`: not read since the computer was last reached (or it refused the feed).
 * - `fed`: its feed carries it (`grant`) and sends it again as the gate there changes. Nothing is asked.
 * - `asking`: a computer whose feed does not carry it was asked (`bridge.access.mine`, request `id`) for its feed's
 *   level `trigger`, or after a refusal; `shown` is the level shown until it answers, `known` the level a refusal there
 *   said, which stands if the ask fails.
 * - `asked`: such a computer answered `level` (or its feed said Use, which needs no ask) for `trigger`.
 * - `unreadable`: such a computer could not be asked, and `problem` says why.
 * `trigger` is undefined once the feed (re)opened: its next snapshot asks again, as grants may have changed meanwhile.
 */
export type GrantState =
  | { kind: 'unknown' }
  | { kind: 'fed'; level: BotLevel }
  | { kind: 'asking'; id: string; trigger?: string; shown?: BotLevel; known?: BotLevel }
  | { kind: 'asked'; level: BotLevel; trigger?: string }
  | { kind: 'unreadable'; problem: GrantProblem; trigger?: string }

/**
 * What moves it: `fed`, a feed snapshot that carries the level; `older`, one that does not, with the level it carries
 * as `trigger` (`unknown` from a feed that carries neither); `answered` and `unanswered`, the ask `id` came back;
 * `refusedFull`, a Full call was refused there for the bot level; `reopened`, the feed is (re)opening; `forgotten`, the
 * computer is not reached, or refused the feed. An event that may start an ask carries the new ask's id (`ask`).
 */
export type GrantEvent =
  | { type: 'fed'; level: BotLevel }
  | { type: 'older'; trigger: string; ask: string }
  | { type: 'answered'; id: string; level: BotLevel }
  | { type: 'unanswered'; id: string; problem: GrantProblem }
  | { type: 'refusedFull'; ask: string }
  | { type: 'reopened' }
  | { type: 'forgotten' }

/** The level the window shows for a grant state, or why it can't be read. */
export function shownGrant(state: GrantState): { level?: BotLevel; problem?: GrantProblem } {
  switch (state.kind) {
    case 'fed':
    case 'asked':
      return { level: state.level }
    case 'asking':
      return state.shown ? { level: state.shown } : {}
    case 'unreadable':
      return { problem: state.problem }
    case 'unknown':
      return {}
  }
}

/** The one place a grant state changes. An answer to an ask that is no longer the one waiting changes nothing. */
export function nextGrant(state: GrantState, event: GrantEvent): GrantState {
  const trigger = (state: { trigger?: string }) => (state.trigger !== undefined ? { trigger: state.trigger } : {})
  switch (event.type) {
    case 'fed':
      return { kind: 'fed', level: event.level }
    case 'older': {
      // Asked for this level already, and not since the feed reopened: nothing new to ask.
      if (state.kind !== 'unknown' && state.kind !== 'fed' && state.trigger === event.trigger) return state
      // Lowered to Use: shown at once, with nothing to ask.
      if (event.trigger === 'use') return { kind: 'asked', level: 'use', trigger: event.trigger }
      const shown = shownGrant(state).level
      return { kind: 'asking', id: event.ask, trigger: event.trigger, ...(shown ? { shown } : {}) }
    }
    case 'answered':
      return state.kind === 'asking' && state.id === event.id ? { kind: 'asked', level: event.level, ...trigger(state) } : state
    case 'unanswered':
      if (state.kind !== 'asking' || state.id !== event.id) return state
      // A refusal there said Use: it stands.
      if (state.known) return { kind: 'asked', level: state.known, ...trigger(state) }
      return { kind: 'unreadable', problem: event.problem, ...trigger(state) }
    case 'refusedFull':
      // The feed sends the level again as the gate there changes: Use until its next snapshot, nothing asked.
      if (state.kind === 'fed') return { kind: 'fed', level: 'use' }
      return { kind: 'asking', id: event.ask, trigger: `refused:${event.ask}`, shown: 'use', known: 'use' }
    case 'reopened': {
      if (state.kind === 'unknown' || state.kind === 'fed') return state
      const { trigger: _trigger, ...rest } = state
      return rest
    }
    case 'forgotten':
      return { kind: 'unknown' }
  }
}

interface Computer {
  node: NodeId
  name: string
  /** Its bots as its feed last listed them, by their ids there, in the feed's order. */
  bots: Map<string, BotFeedRow>
  /** Where its feed stands; changed only through `move`. */
  feed: FeedState
  attached?: { close(): void }
  attaching?: Promise<void>
  retryAt: number
  failures: number
  /** The feed as last received, to be written to disk; undefined once written. */
  unsaved?: string
  saveTimer?: ReturnType<typeof setTimeout>
  /** The Bridge's copy of its feed stream was reset in this run of failures; a feed snapshot ends the run. */
  copyDropped?: boolean
  /** Its feed has caught up with the computer since it was last (re)opened: a snapshot now is a live change. */
  caught?: boolean
  /** This computer's bot level there; changed only through `moveGrant`. */
  grant: GrantState
  /** Its model-list revision, as its last feed snapshot this run carried it (only at Full; none from an older one). */
  models?: string
}

/** What is still to be dropped of a computer's bots, after a drop that did not go through. */
interface PendingDrop {
  /** Everything of the computer: its feed, its chats and the Bridge's copies of their streams. */
  all: boolean
  /** Bots lost: their chat copies and the Bridge's copies of their streams. Never listed while pending. */
  lost: Set<string>
  /** Bots whose chat stream's copy in the Bridge is to be reset; they stay listed. */
  resets: Set<string>
  /** Each new request counts, so a drop that ends after a newer request leaves that one pending. */
  version: number
  running: boolean
}

export interface RemoteBotRegistryOptions {
  hub: Pick<BridgeHub, 'attach' | 'dropCopy'>
  /**
   * Calls to the bots of another computer (`RoutedClient.callBot`): each gated on that computer's one status, so one that
   * can't be reached is refused with its kind (`computer_offline`, `computer_connecting`, `computer_needs_update`,
   * `computer_forbidden`) and nothing is sent.
   */
  client: Pick<RoutedClient, 'callBot'>
  store: SqliteRemoteBots
  /** What this computer marks on bots (`bot-marks.json`): a bot dropped here takes its marks with it. */
  marks?: Pick<BotMarksStore, 'dropBots' | 'dropComputer' | 'keepComputers'>
  /** The copies of those bots' files the chats here showed (`RemoteBotFiles`): a bot dropped here takes them with it. */
  files?: Pick<RemoteBotFiles, 'dropBots' | 'dropComputer' | 'keepComputers'>
  /** The copies of those bots' applets the windows here opened (`RemoteBotApplets`): a bot dropped here takes them with it. */
  applets?: Pick<RemoteBotApplets, 'dropBots' | 'dropComputer' | 'keepComputers'>
  /**
   * The notifications of those bots (`RemoteBotTellings`): each feed snapshot, live or replayed as the feed opens, and
   * each bot lost here.
   */
  tellings?: Pick<RemoteBotTellings, 'feed' | 'reconnecting' | 'caughtUp' | 'lose'>
  /**
   * The other computers of the user whose bots are listed (`PeerDirectory.botComputers`): those away included, a
   * pairing that no longer accepts this one left out. `undefined` when they can't be known now (the engine is still
   * starting, the roster can't be read): nothing is forgotten on a bad moment.
   */
  computers(): RemoteBotComputers | undefined
  alternateRoutes?(eligible: ReadonlySet<NodeId>): ReadonlySet<NodeId>
  /** Whether a session with the computer is open. */
  online(node: NodeId): boolean
  /**
   * Whether Bridge is on here. While it is off nothing is attached, the rows stay listed as offline, and the copy is
   * not opened unless it is on disk already.
   */
  enabled(): boolean
  clock?: { now(): number }
  reconcileMs?: number
  saveSettleMs?: number
}

/**
 * The bots of the user's other computers, as the viewing computer lists them: for each computer, its bots feed
 * (`bridge.bots.open`) gives the bots it lets this one reach, kept here under qualified ids (`<node>:<botId>`) with a
 * copy on disk, so they stay listed while that computer is out of reach and after a restart, marked offline.
 *
 * Offline is not a no. When the bot's computer refuses to open the feed (this one's bot level there is Off, it
 * blocked this one), when its feed drops a bot, when it refuses a bot's chat, when the computer leaves the user's
 * computers or its pairing no longer accepts this one, those bots go at once: their rows, their chat copies
 * (`RemoteBotChats`) and the Bridge's copy of their streams. A drop that fails is tried again on each pass, and what it
 * holds is never listed meanwhile. A stream that ends is opened again: the computer's answer decides, never the bare
 * code of the end, which this computer's own checks raise too.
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
      hub: options.hub,
      client: options.client,
      store: options.store,
      openable: (node, botId) => {
        const c = this.computersByNode.get(node)
        return !!c && c.feed.kind !== 'away' && c.bots.has(botId) && this.options.enabled()
      },
      lost: (node, botId) => this.loseBots(node, [botId]),
      online: (node) => this.options.online(node),
      resetStreamCopies: (node, botIds) => this.drop(node, { resets: botIds }),
      safely: (what, work) => this.safely(what, work)
    })
  }

  private now(): number {
    return (this.options.clock ?? Date).now()
  }

  // ------------------------------------------------------------------ lifecycle

  /** Starts looking at the computers, in the background: the first look runs after the current work, not in it. */
  start(): void {
    const reconcile = (): void => void this.reconcile()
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
    for (const c of this.computersByNode.values()) this.detach(c)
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

  /** The computers whose bots are listed, with where each one's feed stands, for the tests. */
  state(): Array<{ node: NodeId; feed: FeedState; bots: number }> {
    return [...this.computersByNode.values()].map((c) => ({ node: c.node, feed: c.feed, bots: c.bots.size }))
  }

  /**
   * Where the bots of each other computer stand for the bots of this one (`bot_list`): its name, its feed's state, and
   * how many of its bots this computer may message. Read from what is kept here; it never waits on a computer.
   */
  reach(): Array<{ node: NodeId; name: string; feed: FeedState; bots: number }> {
    this.load()
    return this.state().map((row) => ({ ...row, name: this.computersByNode.get(row.node)!.name }))
  }

  /**
   * The other computers this one reaches bots on, with this computer's bot level there when known (`full` lets it set
   * bots up there and make new ones, New bot's "Lives on"). One whose feed has not opened in this run is offline.
   */
  computers(): Array<{ node: NodeId; name: string; level?: BotLevel; offline?: true; models?: string }> {
    this.load()
    const hidden = this.options.alternateRoutes?.(new Set(this.computersByNode.keys()))
    return [...this.computersByNode.values()].filter(c => !hidden?.has(c.node)).map((c) => {
      const level = shownGrant(c.grant).level
      return {
        node: c.node,
        name: c.name,
        ...(level ? { level } : {}),
        ...(level === 'full' && c.models ? { models: c.models } : {}),
        ...(c.feed.kind === 'live' ? {} : { offline: true as const })
      }
    })
  }

  /** This computer's bot level on `node`, when known. */
  levelOn(node: NodeId): BotLevel | undefined {
    const c = this.computersByNode.get(node)
    return c && shownGrant(c.grant).level
  }

  /** Why this computer's bot level on `node` could not be read there, while it can't. */
  levelProblemOn(node: NodeId): GrantProblem | undefined {
    const c = this.computersByNode.get(node)
    return c && shownGrant(c.grant).problem
  }

  /** Where this computer's bot level on `node` stands, for the tests. */
  grantOn(node: NodeId): GrantState | undefined {
    return this.computersByNode.get(node)?.grant
  }

  /** The computers with a drop still to go through, for the tests. */
  pendingDropNodes(): NodeId[] {
    return [...this.pendingDrops.keys()]
  }

  private rowOf(c: Computer, bot: BotFeedRow): RemoteBotRow {
    return { ...bot, id: qualifyId(c.node, bot.id), botId: bot.id, node: c.node, computerName: c.name, ...(c.feed.kind === 'away' ? { offline: true as const } : {}) }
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

  /**
   * Drops what is kept of `node`'s bots: everything (`all`), the bots `lost`, or only the Bridge's copy of some chat
   * streams (`resets`). The disk goes at once; what fails, here or in the Bridge, is tried again on the next pass.
   */
  private drop(node: NodeId, what: { all?: boolean; lost?: Iterable<string>; resets?: Iterable<string> }): void {
    let pending = this.pendingDrops.get(node)
    if (!pending) {
      pending = { all: false, lost: new Set(), resets: new Set(), version: 0, running: false }
      this.pendingDrops.set(node, pending)
    }
    if (what.all) pending.all = true
    for (const bot of what.lost ?? []) pending.lost.add(bot)
    for (const bot of what.resets ?? []) pending.resets.add(bot)
    pending.version += 1
    this.runDrop(node, pending)
  }

  private runDrop(node: NodeId, pending: PendingDrop): void {
    const version = pending.version
    const all = pending.all
    const lost = [...pending.lost]
    // A chat open again since is read fresh already; its copy in the Bridge is not taken from under it.
    const resets = [...pending.resets].filter((bot) => !this.chats.openChats().some((chat) => chat.node === node && chat.botId === bot))
    const wrote =
      this.safely('drop the copy of a computer’s bots', () => {
        if (all) this.options.store.dropComputer(node)
        for (const bot of lost) this.options.store.dropChat(node, bot)
        // What this computer marked on them goes too (pin, hide, mute, marked unread).
        if (all) this.options.marks?.dropComputer(node)
        else if (lost.length) this.options.marks?.dropBots(node, lost)
        // And the copies of their files that the chats here showed.
        if (all) this.options.files?.dropComputer(node)
        else if (lost.length) this.options.files?.dropBots(node, lost)
        // And the copies of their applets that windows here opened.
        if (all) this.options.applets?.dropComputer(node)
        else if (lost.length) this.options.applets?.dropBots(node, lost)
        return true
      }) === true
    // The Bridge's part of a drop still under way is not asked twice; it is tried again once it ends.
    if (pending.running) return
    const copies: Array<Promise<unknown>> = [...new Set([...lost, ...resets])].map((bot) => this.chats.dropStreamCopy(node, bot))
    if (all) copies.push(this.options.hub.dropCopy({ nodeId: node, entityId: PRIVATE_BOTS_SUBJECT }, this.feedStream({ node })))
    pending.running = true
    void Promise.allSettled(copies).then((results) => {
      pending.running = false
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failed) this.failedOnce('drop the Bridge’s copy of a computer’s bots', failed.reason)
      if (!wrote || failed) return
      this.failing.delete('drop the Bridge’s copy of a computer’s bots')
      if (this.pendingDrops.get(node) === pending && pending.version === version) this.pendingDrops.delete(node)
    })
  }

  /** Drops that did not go through are tried again. */
  private retryDrops(): void {
    for (const [node, pending] of this.pendingDrops) this.runDrop(node, pending)
  }

  /** The computer's feed lists bots again: what it lists is no longer to be dropped. */
  private relisted(c: Computer): void {
    const pending = this.pendingDrops.get(c.node)
    if (!pending) return
    pending.all = false
    for (const bot of c.bots.keys()) pending.lost.delete(bot)
    pending.version += 1
    if (!pending.lost.size && !pending.resets.size && !pending.running) this.pendingDrops.delete(c.node)
  }

  // ------------------------------------------------------------------ computers

  private computerOf(ref: ComputerRef): Computer {
    let c = this.computersByNode.get(ref.node)
    if (!c) {
      c = { node: ref.node, name: ref.name, bots: new Map(), feed: { kind: 'away' }, grant: { kind: 'unknown' }, retryAt: 0, failures: 0 }
      this.computersByNode.set(ref.node, c)
    }
    c.name = ref.name
    return c
  }

  /** Looks at which computers there are and which are reachable: attaches, marks offline, forgets removed ones. */
  async reconcile(): Promise<void> {
    if (this.closed) return
    this.load()
    this.retryDrops()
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
        for (const node of dropped) if (!this.pendingDrops.has(node)) this.drop(node, { all: true })
      }
    }
    let moved = false
    for (const ref of present.values()) {
      const c = this.computerOf(ref)
      const online = this.options.online(c.node)
      if (this.move(c, { type: online ? 'reached' : 'unreached' })) {
        moved = true
        // Back, its feed still attached and caught up: what it sends now is live again.
        if (online && c.caught) this.toTellings((tellings) => tellings.caughtUp(c.node))
      }
      if (!online) {
        this.toTellings((tellings) => tellings.reconnecting(c.node))
        continue
      }
      if (!c.attached && !c.attaching && this.now() >= c.retryAt) void this.attach(c)
    }
    if (moved) this.changed()
  }

  /** Bridge went off here: nothing stays attached, and the rows stay listed as offline. It is not a no. */
  private pause(): void {
    let moved = false
    for (const c of this.computersByNode.values()) {
      this.detach(c)
      this.chats.detachComputer(c.node)
      if (this.move(c, { type: 'unreached' })) moved = true
    }
    if (moved) this.changed()
  }

  /** A session with `node` opened: its feed is read again now. */
  nodeOnline(node: NodeId): void {
    const c = this.computersByNode.get(node)
    if (c) {
      c.retryAt = 0
      c.failures = 0
    }
    void this.reconcile()
  }

  /** A session with `node` ended; if it was the last, its bots stay listed from the copy, marked offline. */
  nodeOffline(node: NodeId): void {
    const c = this.computersByNode.get(node)
    if (!c || this.options.online(node)) return
    // What it last sent is written now, so a restart while it is away lists it.
    this.save(c, true)
    // What it sends when it is back first catches this computer up: told as a backlog.
    this.toTellings((tellings) => tellings.reconnecting(c.node))
    if (this.move(c, { type: 'unreached' })) this.changed()
  }

  /**
   * Moves the feed of `c` (`nextFeed`); true when where it stands changed. Says once why a feed can't be read, and
   * when it is read again.
   */
  private move(c: Computer, event: FeedEvent): boolean {
    const was = c.feed
    const next = nextFeed(was, event)
    c.feed = next
    const why = (state: FeedState): string | undefined => (state.kind === 'failing' || state.kind === 'refused' ? state.code : undefined)
    const code = why(next)
    if (code && code !== why(was)) console.warn('[bots] cannot read the bots of a computer', { node: c.node, code, online: this.options.online(c.node) })
    if (next.kind === 'live' && why(was)) console.info('[bots] reading the bots of a computer again', { node: c.node, after: why(was) })
    return next.kind !== was.kind
  }

  /** The computer left the user's computers (or was blocked here): everything of its bots goes. */
  private forget(node: NodeId): void {
    const c = this.computersByNode.get(node)
    if (!c) return
    this.detach(c)
    this.computersByNode.delete(node)
    this.dropEverything(c)
    this.changed()
  }

  /**
   * The computer said no to this one's feed: its bot level here is Off, or it blocked this one. Every bot of it goes,
   * with its copies on disk; the feed is asked again later, as the level may be raised again.
   */
  private refuse(c: Computer, code: string): void {
    this.detach(c)
    this.move(c, { type: 'refused', code })
    this.dropEverything(c)
    c.bots = new Map()
    // Nothing is set up there from here any more: it leaves New bot's Lives on, even with no bot listed.
    this.moveGrant(c, { type: 'forgotten' }, true)
    this.backOff(c)
    this.changed()
  }

  private dropEverything(c: Computer): void {
    if (c.saveTimer) clearTimeout(c.saveTimer)
    c.saveTimer = undefined
    c.unsaved = undefined
    this.chats.lose(c.node, c.bots.keys())
    this.drop(c.node, { all: true, lost: c.bots.keys() })
    this.toTellings((tellings) => tellings.lose(c.node))
  }

  /** Bots this computer no longer reaches on `node`: their rows and chat copies go at once, on disk too. */
  private loseBots(node: NodeId, botIds: readonly string[]): void {
    const c = this.computersByNode.get(node)
    this.chats.lose(node, botIds)
    this.drop(node, { lost: botIds })
    this.toTellings((tellings) => tellings.lose(node, botIds))
    if (!c) return
    const gone = botIds.filter((id) => c.bots.has(id))
    for (const id of gone) c.bots.delete(id)
    if (!gone.length) return
    this.writeNow(c)
    this.changed()
  }

  /** Writes the feed as it is now, dropping on disk what it no longer has. */
  private writeNow(c: Computer): void {
    const feed: BotsFeedSnapshot = { kind: 'mousse.bots', version: 1, bots: [...c.bots.values()] }
    c.unsaved = JSON.stringify(feed)
    this.save(c, true)
  }

  private detach(c: Computer): void {
    this.save(c, true)
    const held = c.attached
    c.attached = undefined
    this.unbase(c)
    held?.close()
  }

  /**
   * The feed of `c` is (re)opening, or let go: until it catches up again, a snapshot is not live. After a start that
   * only sets what is known; after a reconnect what is new in it is told as a backlog.
   */
  private unbase(c: Computer): void {
    c.caught = false
    // The level is asked again with the feed's next snapshot: grants may have changed meanwhile.
    this.moveGrant(c, { type: 'reopened' }, true)
    this.toTellings((tellings) => tellings.reconnecting(c.node))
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

  private backOff(c: Computer): void {
    c.failures += 1
    c.retryAt = this.now() + Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.min(c.failures - 1, 5))
  }

  // ------------------------------------------------------------------ the feed

  /** How a computer's bots feed is attached: in the bots' own room, opened by asking that computer. */
  private feedStream(c: Pick<Computer, 'node'>) {
    return {
      room: 'bots' as const,
      open: async () => {
        const opened = await askOwner(() => this.options.client.callBot(c.node, 'bridge.bots.open', {}, { write: false, deadlineMs: 30_000 }))
        const { descriptor, head } = (isRecord(opened) ? opened : {}) as { descriptor?: StreamDescriptor; head?: { epoch: number; seq: number } }
        return { descriptor: descriptor as StreamDescriptor, head: head as { epoch: number; seq: number } }
      }
    }
  }

  private async attach(c: Computer): Promise<void> {
    if (c.attached || c.attaching) return c.attaching
    c.attaching = (async () => {
      try {
        this.unbase(c)
        const handle = await this.options.hub.attach(
          { nodeId: c.node, entityId: PRIVATE_BOTS_SUBJECT },
          (update) => {
            if (update.kind === 'snapshot') this.ingest(c, update.value)
          },
          (code) => {
            c.attached = undefined
            this.unbase(c)
            this.ended(c, code)
          },
          this.feedStream(c),
          undefined,
          // What the feed replays as it opens (the Bridge's copy, then what came while away) is not live.
          (caught) => {
            if (this.computersByNode.get(c.node) !== c) return
            if (!caught) return this.unbase(c)
            c.caught = true
            this.toTellings((tellings) => tellings.caughtUp(c.node))
          }
        )
        if (this.closed || this.computersByNode.get(c.node) !== c || !this.options.enabled()) {
          handle.close()
          return
        }
        c.attached = handle
        c.failures = 0
      } catch (error) {
        if (this.closed || this.computersByNode.get(c.node) !== c) return
        this.unopened(c, error)
      }
    })().finally(() => {
      c.attaching = undefined
    })
    return c.attaching
  }

  /**
   * The feed of `c` could not be opened. The computer's no (`forbidden`: its bot level for this one is Off, it blocked
   * this one) drops its bots; a computer the call could not reach is away; this computer's own failures keep them, and
   * reset the Bridge's copy of the feed once.
   */
  private unopened(c: Computer, error: unknown): void {
    const code = codeOf(error)
    const said = ownerSaid(error)
    if (said === 'refused') return this.refuse(c, code)
    if (unreached(code)) return this.away(c)
    this.move(c, { type: 'failed', code })
    if (!said && !PASSING_END_CODES.has(code) && !c.copyDropped) return this.reopenFresh(c)
    this.backOff(c)
  }

  /**
   * The feed of `c` ended. Its rows stay: unless its link went, the Bridge's copy of the feed is reset once and the feed
   * opened again at once, and the computer's answer to that open decides (a computer that can't be reached now is
   * refused that open by its status, and is away).
   */
  private ended(c: Computer, code: string): void {
    if (unreached(code)) return this.away(c)
    this.move(c, { type: 'failed', code })
    if (!PASSING_END_CODES.has(code) && !c.copyDropped) return this.reopenFresh(c)
    this.backOff(c)
  }

  private away(c: Computer): void {
    this.backOff(c)
    this.toTellings((tellings) => tellings.reconnecting(c.node))
    const knew = this.moveGrant(c, { type: 'forgotten' }, true)
    if (this.move(c, { type: 'unreached' }) || knew) this.changed()
  }

  /** Resets the Bridge's copy of the feed of `c` and opens it again now. */
  private reopenFresh(c: Computer): void {
    c.copyDropped = true
    void this.options.hub
      .dropCopy({ nodeId: c.node, entityId: PRIVATE_BOTS_SUBJECT }, this.feedStream(c))
      .catch(() => false)
      .then(async () => {
        await c.attaching?.catch(() => undefined)
        if (this.closed || this.computersByNode.get(c.node) !== c || !this.options.enabled()) return
        c.retryAt = 0
        void this.attach(c)
      })
  }

  /** The shape every feed snapshot is checked against before a row is made from it; rows past `feedRows` are cut. */
  private feedOf(value: unknown): BotsFeedSnapshot | undefined {
    if (!isRecord(value) || value.kind !== 'mousse.bots' || !Array.isArray(value.bots)) return undefined
    const seen = new Set<string>()
    const bots = value.bots
      .filter((bot): bot is BotFeedRow => {
        if (!isRecord(bot) || !isBotId(bot.id) || seen.has(bot.id)) return false
        seen.add(bot.id)
        return true
      })
      .slice(0, this.options.store.limits.feedRows)
    const level = value.level === 'use' || value.level === 'full' ? value.level : undefined
    const grant = isBotLevel(value.grant) ? value.grant : undefined
    const models = typeof value.models === 'string' && value.models && value.models.length <= MODELS_REVISION_CHARS ? value.models : undefined
    return { kind: 'mousse.bots', version: 1, bots, ...(level ? { level } : {}), ...(grant ? { grant } : {}), ...(models ? { models } : {}) }
  }

  /**
   * This computer's bot level there, from a feed snapshot. A computer that carries it on its feed (`grant`) sends it
   * again as it changes, so it is taken as it comes and nothing is asked. From an older computer the level its feed
   * carries is only the device setting there, and the gate can let less through (a grant without write is Use): at Full
   * the computer is asked (`bridge.access.mine`), in the background; at Use setup stays greyed. Never asked on a
   * thread's or turn's start. The snapshot tells the windows itself.
   */
  private learnLevel(c: Computer, feed: BotsFeedSnapshot): void {
    if (feed.grant) this.moveGrant(c, { type: 'fed', level: feed.grant }, true)
    else this.moveGrant(c, { type: 'older', trigger: feed.level ?? 'unknown', ask: newId('rpc') }, true)
  }

  /**
   * A call this computer took for Full was refused there for its bot level (`bots_full_needed`): setup greys at once.
   * A feed that carries the level sends it again as the gate there changes, so nothing is asked; from an older computer
   * the level is asked again, as the grant may be what changed, and Use stands if that ask fails.
   */
  levelRefused(node: NodeId): void {
    const c = this.computersByNode.get(node)
    if (c) this.moveGrant(c, { type: 'refusedFull', ask: newId('rpc') })
  }

  /**
   * Moves this computer's level on `c` (`nextGrant`) and starts the ask a move into `asking` needs. Tells the windows
   * when what they show changed, unless `quiet` (the caller tells them). True when what is shown changed.
   */
  private moveGrant(c: Computer, event: GrantEvent, quiet = false): boolean {
    const was = c.grant
    const next = nextGrant(was, event)
    c.grant = next
    if (next.kind === 'asking' && !(was.kind === 'asking' && was.id === next.id)) this.askLevel(c, next.id)
    const before = shownGrant(was)
    const after = shownGrant(next)
    const changed = before.level !== after.level || before.problem !== after.problem
    if (changed && !quiet) this.changed()
    return changed
  }

  /** Asks the computer the level its gate lets through, in the background; its answer moves the ask `id` on. */
  private askLevel(c: Computer, id: string): void {
    void (async () => {
      let event: GrantEvent
      try {
        const mine = await this.options.client.callBot(c.node, 'bridge.access.mine', {}, { write: false, deadlineMs: 15_000 })
        const bots = isRecord(mine) ? mine.bots : undefined
        // An answer without a bot level gives no bot access, as `bridge.access.there` reads it.
        event = { type: 'answered', id, level: isBotLevel(bots) ? bots : 'off' }
      } catch (error) {
        const code = codeOf(error)
        console.warn('[bots] cannot read this computer’s bot access there', { node: c.node, code })
        event = { type: 'unanswered', id, problem: computerFailureKindOfCode(code) ?? 'unknown' }
      }
      if (this.closed || this.computersByNode.get(c.node) !== c) return
      this.moveGrant(c, event)
    })()
  }

  /** A feed snapshot from the computer: its bots now. A bot it no longer lists is lost here, row and copy. */
  private ingest(c: Computer, value: unknown): void {
    const feed = this.feedOf(value)
    if (!feed) return
    if (this.computersByNode.get(c.node) !== c) return
    const gone = [...c.bots.keys()].filter((id) => !feed.bots.some((bot) => bot.id === id))
    c.bots = new Map(feed.bots.map((bot) => [bot.id, bot]))
    this.move(c, { type: 'snapshot' })
    c.copyDropped = false
    c.models = feed.models
    this.learnLevel(c, feed)
    this.relisted(c)
    c.unsaved = JSON.stringify(feed)
    if (gone.length) {
      // Written at once: a restart must not bring a lost bot back.
      this.save(c, true)
      this.chats.lose(c.node, gone)
      this.drop(c.node, { lost: gone })
    } else this.save(c, false)
    // A bot the feed no longer lists takes its notifications with it; a new message that wants the owner is told.
    this.toTellings((tellings) => {
      // A caught-up feed of a computer reached again: what it sends is live, whichever came first.
      if (c.caught && this.options.online(c.node)) tellings.caughtUp(c.node)
      tellings.feed(c.node, feed.bots)
    })
    this.changed()
  }
}
