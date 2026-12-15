import { createHash } from 'node:crypto'
import { isUnreachedCode } from '../../../shared/bridge/computerErrors'
import { qualifyRoutedEvent, qualifyRoutedResult } from '../../../shared/bridge/routedIds'
import { NetError, type NodeId, type StreamDescriptor } from '../../../shared/net'
import { parseQualifiedId, qualifyId } from '../../../shared/threadRef'
import { isSubagentThread } from '../../../shared/threadLineage'
import { projectGroupIds } from '../../../shared/projectGroups'
import {
  projectListOf,
  sameProjectList,
  type ComputerProjectList,
  type ProjectListFacts,
  type ProjectListState
} from '../../../shared/bridge/computerProjects'
import type {
  Project,
  Thread,
  ThreadActivitySnapshot,
  ThreadActivityState,
  ThreadSearchResult,
  ThreadSearchSkipped
} from '../../../shared/types'
import type { MmsProfileServices } from '../../MmsProfileServices'
import {
  REMOTE_LISTS_CACHE_MAX_BYTES,
  REMOTE_THREAD_OPENED_KEEP_MS,
  type SqliteRemoteLists
} from '../../net/store/remoteLists'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { RemoteListsPort } from '../../protocol/remoteListsPort'
import { originFingerprint, refreshProjectOrigins, withProjectOrigin } from '../../sourceControl/projectOrigin'
import type { BridgeHub } from '../hub'
import type { ListsSnapshot } from '../remote/MmsListsSource'
import { PRIVATE_LISTS_SUBJECT } from '../remote/privateStreams'
import { marksOf, type ListsMarks } from '../remote/turnMarks'
import { repositoryIdentitiesFor, type RepositoryIdentity } from '../remote/repositoryIdentity'
import type { ComputerRef } from './computerErrors'
import {
  activityOfStatus,
  fitSnapshot,
  frontOrder,
  interleave,
  movedToFront,
  placeNewRows,
  projectRow,
  sameRow,
  threadRow,
  type Placed
} from './listRows'
import type { RoutedClient } from './RoutedClient'
import type { ProtocolEventType } from '../../protocol/types'

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** How often the computers to read the lists of are looked at again. */
const RECONCILE_MS = 5_000
/** A search waits this long for a computer before it names it as not searched. */
const FAN_OUT_DEADLINE_MS = 2_000
/** Rows kept for one computer, whatever it sends. */
const MAX_THREAD_ROWS = 5_000
const MAX_PROJECT_ROWS = 500
/** Projects of other computers follow this computer's own in the sidebar. */
const REMOTE_PROJECT_ORDER_BASE = 1_000_000
/** How long the answer of "which of your projects is this repository" is reused. */
const SAME_AS_TTL_MS = 10 * 60_000
/** A computer that cannot stream its lists (an older one) is read again this often. */
const READ_POLL_MS = 30_000
const RETRY_MIN_MS = 5_000
const RETRY_MAX_MS = 5 * 60_000
/**
 * How long a lists stream stays up after catching up before a failure counts as a new run of failures: until then
 * the backoff keeps growing and the copy on disk is not dropped again.
 */
const STEADY_MS = 60_000
/** The copy of a computer's lists is written at most this often, and only when it changed. */
const CACHE_SETTLE_MS = 30_000
/** After a failed match the other computer is asked again no sooner than this. */
const MATCH_RETRY_MS = 60_000
/**
 * Errors of the copy this computer keeps of a computer's lists, rather than of the computer: it holds another stream
 * than the one the computer now offers (`conflict`, also a stream read through another pairing), it lost its place
 * (`snapshot_required`, `stream_unknown`), or a record in it does not check (`bad_signature`, `forbidden`). The copy is
 * only a cache: it is dropped, and the lists are read fresh.
 */
const COPY_ERRORS: ReadonlySet<string> = new Set([
  'conflict',
  'snapshot_required',
  'stream_unknown',
  'bad_signature',
  'forbidden'
])
/** The code of an error, for the log and the computer's status. */
const codeOf = (error: unknown): string =>
  error instanceof NetError || error instanceof DomainRpcError
    ? error.code
    : error instanceof Error
      ? error.name
      : 'internal'

interface Computer {
  node: NodeId
  name: string
  threads: Map<string, Thread>
  projects: Map<string, Project>
  activity: Map<string, ThreadActivityState>
  /** Where each of its threads sits here, by the thread's id on that computer. */
  positions: Map<string, number>
  positionsLoaded: boolean
  /** The order the computer itself gave each thread, to see when it moves one to its front. */
  ownerOrders: Map<string, number>
  /** Its rows are hidden: it is cut off for its version (`MergedListsOptions.cutOff`). */
  hidden?: boolean
  /** The newest snapshot, as the computer wrote it, for the offline cache. */
  snapshot?: unknown
  /**
   * The live snapshot its rows, places and statuses were last made from, and this computer's id then, while nothing
   * else has changed them since (a thread's own update, a move, a status cleared, a project match). The same snapshot
   * again then changes nothing and is not made into rows again: an older computer read now and then sends the same
   * lists most times.
   */
  settled?: { snapshot: unknown; self: NodeId | undefined }
  /** A digest of what was last written to disk, so an unchanged copy is not written again (and not held: up to 2 MiB). */
  cachedDigest?: string
  /** The computer blocked this one or turned sharing off: the stream was refused or ended with `forbidden`. */
  refused: boolean
  /** Threads placed on first sight and not moved by a person since: they are placed again once their project's match is known. */
  seeded: Set<string>
  /**
   * When the computer is next asked which of its projects match: a minute after a match that did not finish (a call
   * failed, or a repository here could not be read), once the answers held are stale after one that did.
   */
  matchAgainAt: number
  /** A snapshot of the current stream has arrived: what follows are changes, not a first look. */
  live: boolean
  /** `stream`: its private lists stream; `read`: an older computer, asked now and then; `none`: not reachable for lists. */
  mode: 'stream' | 'read' | 'none'
  attached?: { close(): void }
  attaching?: Promise<void>
  retryAt: number
  failures: number
  /** Why its lists cannot be read now (an error code), until they are again. */
  error?: string
  /** Its copy on disk was dropped in this run of failures: it is not dropped again until the stream is steady. */
  copyDropped?: boolean
  /** When its lists stream last caught up; a failure `STEADY_MS` after that starts a new run of failures. */
  caughtUpAt?: number
  /** A project of the computer (qualified id) and the project of this computer with the same Git history. */
  sameAs: Map<string, string>
  /** The weaker matches: see `Project.similarTo`. */
  similar: Map<string, string>
  matches: Map<string, { remote: string | null; weak: boolean; at: number }>
  membership: number
  matching?: Promise<void>
  matchAgain?: boolean
  cacheTimer?: ReturnType<typeof setTimeout>
  lastRead?: number
  /** A list of it is held: read in this run, or kept on disk from an earlier one. */
  listed: boolean
  /** Its projects were matched with this computer's once since they were listed (or the matches kept with them came back). */
  matched: boolean
  /** Where this computer is with its project list (`projectListOf`), as the windows were last told. */
  list?: ProjectListState
  /** The revision of `list`: moved on by each change of it, of the computer's project rows or of `models`. */
  listRevision: number
  /** Its model-list revision, as its lists last carried it live (`ListsSnapshot.models`); none from an older computer. */
  models?: string
  /** The revision of its Devices page, as its lists last carried it live (`ListsSnapshot.devices`). */
  devices?: string
}

export interface MergedListsOptions {
  services: MmsProfileServices
  hub: Pick<BridgeHub, 'attach' | 'threads' | 'projects' | 'dropCopy'>
  client: Pick<RoutedClient, 'openStream' | 'closeStream' | 'call'>
  store: SqliteRemoteLists
  /** This computer's node. */
  self(): NodeId | undefined
  /**
   * The other computers of the user, with the names they go by: no phones, no device of unknown kind without
   * "Works on threads", no device this computer blocked. `undefined` when the roster cannot be read now, so
   * nothing is forgotten on a bad moment.
   */
  computers(): ComputerRef[] | undefined
  /** Whether a session with the computer is open. */
  online(node: NodeId): boolean
  /**
   * Whether the computer is cut off for its version (pair-with-IP design §5): its rows are not listed while it is,
   * and its copy stays, so they come back once a connection agrees a version.
   */
  cutOff?(node: NodeId): boolean
  /** Whether routing is on for this profile. */
  enabled(): boolean
  clock?: { now(): number }
  reconcileMs?: number
  readPollMs?: number
  fanOutDeadlineMs?: number
  /** How long the copy of a computer's lists waits to be written (default 30 s). */
  cacheSettleMs?: number
  /**
   * The bot that `threadId`, a thread of this computer, belongs to: a row of another computer that a bot's thread here
   * started (`startedFrom.agent`) names that bot (`Thread.startedByBot`), as a thread the bot started here does.
   */
  botOf?(threadId: string): { botId: string; name: string } | undefined
  /**
   * Rows a bot started (`botOf`) changed status, or their status is no longer known (the computer went offline, its
   * rows were dropped): called with the bot's threads here that started them, so the bot reads its threads again.
   */
  botRowsChanged?(launcherThreadIds: readonly string[]): void
}

/** The shape every snapshot is checked against before any row is made from it. */
function listsSnapshot(value: unknown): ListsSnapshot | undefined {
  if (!isRecord(value) || value.kind !== 'mousse.lists') return undefined
  if (!Array.isArray(value.threads) || !Array.isArray(value.projects)) return undefined
  const rows = (items: unknown[], max: number): Json[] =>
    items
      .filter(
        (item): item is Json => isRecord(item) && typeof item.id === 'string' && item.id !== ''
      )
      .slice(0, max)
  return {
    ...(value as unknown as ListsSnapshot),
    threads: rows(value.threads, MAX_THREAD_ROWS) as unknown as ListsSnapshot['threads'],
    projects: rows(value.projects, MAX_PROJECT_ROWS) as unknown as ListsSnapshot['projects'],
    status: isRecord(value.status) ? (value.status as ListsSnapshot['status']) : {},
    chats: []
  }
}

/** A thread's status change on another computer, with the marks that computer announces it with (none from an older one). */
interface Transition {
  id: string
  state: ThreadActivityState
  marks?: ListsMarks
}

/** Why a computer was not asked or did not answer, as a search names it. */
function skipReason(error: unknown): ThreadSearchSkipped['reason'] {
  if (error instanceof DomainRpcError) {
    if (isUnreachedCode(error.code)) return 'offline'
    if (error.code === 'deadline_exceeded') return 'slow'
    if (error.code === 'computer_forbidden') return 'refused'
    return 'unavailable'
  }
  if (error instanceof NetError && ['peer_offline', 'route_unreachable'].includes(error.code))
    return 'offline'
  return 'unavailable'
}

/**
 * The threads, projects and statuses of the user's other computers as one list with this computer's.
 *
 * - Each online computer's private lists stream is read; what it last sent is kept on disk (at most 2 MiB
 *   for a computer), so its threads stay listed, marked offline, while it cannot be reached.
 * - A row keeps its place. A thread of another computer enters at the position its `updatedAt` gives among
 *   the rows of its group and stays there unless a person drags it, a person sends in it from this
 *   computer, or its computer moves it to its own front. The place is kept here (`remote_thread_order`).
 * - A new snapshot is compared row by row with the last one: a row that says the same keeps its object.
 * - A status change of a thread that this computer started, sent in, or opened in the last seven days (or
 *   any thread, if the person asked for all) reaches the window as an `activity` event, which is what
 *   notifies. A thread's first status on a link, and everything after a reconnect, arrives only as part of
 *   `activity.snapshot`, which never notifies.
 *
 * The merged rows are given to handlers (`threads.list` and every result that carries the whole list) and
 * to the event stream (`threads.updated`, `projects.updated`, `activity.snapshot`) for windows only.
 */
export class MergedLists implements RemoteListsPort {
  private readonly computersByNode = new Map<NodeId, Computer>()
  private readonly opened = new Map<string, number>()
  /** The calls of each kind a window has running, by `<kind>:<connection>`: a newer search ends the older search, nothing else. */
  private readonly running = new Map<string, AbortController>()
  private cleared = false
  private presentKey = ''
  private timer?: ReturnType<typeof setInterval>
  private closed = false
  private offProjects?: () => void
  private refreshingOrigins?: Promise<void>
  private placedGroups = new Map<string, string>()
  private localMembership = 0
  private localInventory = new Map<string, Pick<Project, 'path' | 'repositoryOrigin'>>()
  /**
   * The last revision given to a computer's project list. It starts at the clock, so a restarted service never gives a
   * revision lower than one a window already holds.
   */
  private revision: number

  constructor(private readonly options: MergedListsOptions) {
    this.revision = this.now()
    try {
      for (const [key, at] of options.store.opened()) this.opened.set(key, at)
    } catch {
      // Without the record of openings only a thread this computer started or sent in notifies.
    }
  }

  private now(): number {
    return (this.options.clock ?? Date).now()
  }

  // ------------------------------------------------------------------ lifecycle

  start(): void {
    const reconcile = (): void => void this.reconcile()
    this.timer = setInterval(reconcile, this.options.reconcileMs ?? RECONCILE_MS)
    this.timer.unref?.()
    const onProjects = (): void => this.localProjectsChanged()
    this.options.services.events.on('projects:updated', onProjects)
    this.offProjects = () => this.options.services.events.off('projects:updated', onProjects)
    void this.reconcile()
  }

  close(): void {
    this.closed = true
    if (this.timer) clearInterval(this.timer)
    this.offProjects?.()
    for (const controller of this.running.values()) controller.abort()
    this.running.clear()
    for (const c of this.computersByNode.values()) this.detach(c)
  }

  /** The computers that are listed, for tests and the device screens. */
  state(): Array<{
    node: NodeId
    online: boolean
    live: boolean
    mode: string
    threads: number
    error?: string
  }> {
    return [...this.computersByNode.values()].map((c) => ({
      node: c.node,
      // Whether it can be reached is its status (`options.online`), never a copy kept here.
      online: this.options.online(c.node),
      live: c.live,
      mode: c.mode,
      threads: c.threads.size,
      ...(c.error ? { error: c.error } : {})
    }))
  }

  /** The name a listed computer goes by. */
  computerName(node: string): string | undefined {
    return this.computersByNode.get(node as NodeId)?.name
  }

  /**
   * Where this computer is with each listed computer's project list (`projectListOf`); none while routing is off. The
   * windows get the same with every `projects.updated` (`projectEventFor`).
   */
  projectLists(): ComputerProjectList[] {
    if (this.closed || !this.options.enabled()) return []
    return [...this.computersByNode.values()].map((c) => this.listOf(c))
  }

  /**
   * Reads the lists of `node` again now (a person pressed Retry): its wait between tries is dropped and, while it is
   * online, the stream is opened (or an older computer read). Returns its state after that; a snapshot that follows
   * comes as a push.
   */
  async retry(node: NodeId): Promise<ComputerProjectList | undefined> {
    const c = this.computersByNode.get(node)
    if (!c || this.closed || !this.options.enabled()) return undefined
    c.retryAt = 0
    c.failures = 0
    if (this.options.online(node)) {
      if (c.mode === 'read') await this.readOlder(c)
      else if (!c.attached) await this.attach(c)
      if (c.listed && !c.matched) this.matchProjects(c)
    }
    this.noteLists()
    return this.listOf(c)
  }

  /** The state of `c` as the windows get it. */
  private listOf(c: Computer): ComputerProjectList {
    const list = c.list ?? projectListOf(this.factsOf(c))
    return { node: c.node, revision: c.listRevision, ...list, ...(c.models ? { models: c.models } : {}), ...(c.devices ? { devices: c.devices } : {}) }
  }

  private factsOf(c: Computer): ProjectListFacts {
    return {
      hidden: this.hidden(c),
      refused: c.refused,
      listed: c.listed,
      matched: c.matched,
      live: c.live,
      reading: Boolean(c.attached),
      ...(c.error ? { error: c.error } : {})
    }
  }

  /** Takes each computer's state from its facts now; true when one changed (its revision moves on). */
  private syncLists(): boolean {
    if (this.closed) return false
    let changed = false
    for (const c of this.computersByNode.values()) {
      const next = projectListOf(this.factsOf(c))
      if (sameProjectList(c.list, next)) continue
      c.list = next
      c.listRevision = ++this.revision
      changed = true
    }
    return changed
  }

  /** Tells the windows when a computer's project list state changed while its rows did not. */
  private noteLists(): void {
    if (this.syncLists()) this.pushLists(false, true, false)
  }

  /** Why the lists of `node` cannot be read now (an error code), while they cannot. */
  lastError(node: NodeId): string | undefined {
    return this.computersByNode.get(node)?.error
  }

  private computerOf(ref: ComputerRef): Computer {
    let c = this.computersByNode.get(ref.node)
    if (!c) {
      c = {
        node: ref.node,
        name: ref.name,
        threads: new Map(),
        projects: new Map(),
        activity: new Map(),
        positions: new Map(),
        positionsLoaded: false,
        ownerOrders: new Map(),
        live: false,
        mode: 'none',
        retryAt: 0,
        failures: 0,
        sameAs: new Map(),
        similar: new Map(),
        matches: new Map(),
        membership: 0,
        refused: false,
        seeded: new Set(),
        matchAgainAt: 0,
        listed: false,
        matched: false,
        listRevision: 0
      }
      this.computersByNode.set(ref.node, c)
      this.loadCache(c)
    }
    c.name = ref.name
    return c
  }

  /** What the computer last sent, from disk, so its threads are listed before (and while) it is out of reach. */
  private loadCache(c: Computer): void {
    try {
      const cached = this.options.store.snapshots().find((entry) => entry.node === c.node)
      if (cached) {
        const parsed = JSON.parse(cached.snapshot) as unknown
        // Which projects were the same repository as this computer's, so a group does not come apart while the
        // other computer is out of reach. They are asked again when it is back.
        this.restoreMatches(c, isRecord(parsed) ? parsed.matches : undefined)
        // The matches kept with it come back with it: once it is listed, it is ready.
        c.matched = true
        this.ingest(c, parsed, false)
      }
    } catch {
      // An unreadable cache is a computer with no rows yet.
    }
  }

  /** Takes the matches kept with a cached snapshot, for the projects this computer still has. */
  private restoreMatches(c: Computer, raw: unknown): void {
    if (!isRecord(raw)) return
    const own = new Set(this.options.services.projects.listProjects().map((project) => project.id))
    const pairs = (value: unknown): Map<string, string> => {
      const out = new Map<string, string>()
      if (!Array.isArray(value)) return out
      for (const pair of value.slice(0, MAX_PROJECT_ROWS))
        if (
          Array.isArray(pair) &&
          typeof pair[0] === 'string' &&
          typeof pair[1] === 'string' &&
          own.has(pair[1])
        )
          out.set(pair[0], pair[1])
      return out
    }
    c.sameAs = pairs(raw.sameAs)
    c.similar = pairs(raw.similar)
  }

  /** Looks at which computers there are and which are reachable: attaches, marks offline, forgets removed ones. */
  async reconcile(): Promise<void> {
    if (this.closed) return
    if (!this.options.enabled()) {
      this.clear()
      this.localProjectsChanged()
      return
    }
    this.cleared = false
    this.localProjectsChanged()
    const listed = this.options.computers()
    // A roster that cannot be read now changes nothing: a bad moment must not forget a computer.
    if (!listed) return
    const present = new Map(listed.map((ref) => [ref.node, ref]))
    for (const node of [...this.computersByNode.keys()]) if (!present.has(node)) this.forget(node)
    // What is kept on disk for a computer that is no longer listed (it left the roster, or was blocked) goes too.
    const key = [...present.keys()].sort().join(',')
    if (key !== this.presentKey) {
      this.presentKey = key
      this.safely(() => this.options.store.dropOthers([...present.keys()]))
    }
    for (const ref of present.values()) {
      const c = this.computerOf(ref)
      this.syncHidden(c)
      if (!this.options.online(c.node)) {
        // Its rows are marked once; marking rows already marked changes and tells nothing.
        this.markOffline(c)
        continue
      }
      if (c.mode === 'read') {
        if (this.now() - (c.lastRead ?? 0) >= (this.options.readPollMs ?? READ_POLL_MS))
          await this.readOlder(c)
      } else if (!c.attached && !c.attaching && this.now() >= c.retryAt) await this.attach(c)
    }
    this.noteLists()
  }

  /** Routing went off: nothing is merged, and nothing stays attached. */
  private clear(): void {
    let any = false
    // The copies on disk go with it: nothing of another computer's threads is kept while the flag is off.
    if (!this.cleared) {
      this.cleared = true
      this.safely(() => this.options.store.dropCaches())
    }
    const launchers = new Set<string>()
    for (const c of this.computersByNode.values()) {
      this.detach(c, false)
      c.snapshot = undefined
      c.settled = undefined
      c.cachedDigest = undefined
      if (c.threads.size || c.projects.size) any = true
      this.botLaunchers(c, c.threads.keys(), launchers)
      c.threads = new Map()
      c.projects = new Map()
      c.activity = new Map()
      c.live = false
      c.mode = 'none'
      c.listed = false
      c.matched = false
    }
    if (any) this.pushLists(true, true, true)
    this.noteBotRows(launchers)
  }

  private forget(node: NodeId): void {
    const c = this.computersByNode.get(node)
    if (!c) return
    this.detach(c, false)
    this.computersByNode.delete(node)
    try {
      this.options.store.dropComputer(node)
    } catch {
      // The rows are gone from the list either way.
    }
    this.pushLists(c.threads.size > 0, c.projects.size > 0, c.activity.size > 0)
    this.noteBotRows(this.botLaunchers(c, c.threads.keys()))
  }

  private detach(c: Computer, keepCache = true): void {
    // What it last sent is written now, not left to the timer, so the next start has it.
    if (c.cacheTimer) {
      clearTimeout(c.cacheTimer)
      c.cacheTimer = undefined
      if (keepCache) this.writeCache(c)
    }
    const held = c.attached
    c.attached = undefined
    c.live = false
    if (held) {
      held.close()
      void this.options.client.closeStream(c.node, { kind: 'lists' })
    }
  }

  /**
   * `node` still answers after this computer woke, but its lists stream may have missed rows meanwhile: the stream is
   * attached again (its rows stay shown until the new one brings them) and the lists are read again.
   */
  catchUp(node: NodeId): void {
    const c = this.computersByNode.get(node)
    if (c?.attached) this.detach(c)
    this.nodeOnline(node)
  }

  /** A session with `node` opened: its lists are read again now. */
  nodeOnline(node: NodeId): void {
    const c = this.computersByNode.get(node)
    if (c) {
      c.retryAt = 0
      c.failures = 0
      // It may have been upgraded since it was read through the older API: try the stream again.
      if (c.mode === 'read') c.mode = 'none'
    }
    void this.reconcile()
  }

  /** Whether `c`'s rows are hidden now (cut off for its version); the windows hear when that changes. */
  private hidden(c: Computer): boolean {
    return this.options.cutOff?.(c.node) === true
  }
  private syncHidden(c: Computer): void {
    const hidden = this.hidden(c)
    if (hidden === (c.hidden === true)) return
    c.hidden = hidden
    this.pushLists(c.threads.size > 0, c.projects.size > 0, c.activity.size > 0)
  }
  /** The computers whose rows are listed. */
  private shown(): Computer[] {
    return [...this.computersByNode.values()].filter((c) => !this.hidden(c))
  }

  /** A session with `node` ended; if it was the last, its rows stay, marked offline. */
  nodeOffline(node: NodeId): void {
    const c = this.computersByNode.get(node)
    if (c) this.syncHidden(c)
    if (!c || this.options.online(node)) return
    this.markOffline(c)
  }

  /** What the threads of `c` do is not known now: their statuses go, and the windows are told. */
  private clearActivity(c: Computer): void {
    if (!c.activity.size) return
    const launchers = this.botLaunchers(c, c.activity.keys())
    c.activity = new Map()
    c.settled = undefined
    this.pushLists(false, false, true)
    this.noteBotRows(launchers)
  }

  /**
   * The rows stay, marked `offline` (the computer cannot be reached) or `notShared` (it refused this one:
   * it blocked it or turned sharing off). Statuses are dropped: what the threads do is not known.
   */
  private markOffline(
    c: Computer,
    why: 'offline' | 'refused' = c.refused ? 'refused' : 'offline'
  ): void {
    c.live = false
    // What its threads were doing is not known while it is out of reach.
    const hadActivity = c.activity.size > 0
    this.noteBotRows(this.botLaunchers(c, c.activity.keys()))
    c.activity = new Map()
    if (!c.threads.size && !c.projects.size) {
      if (hadActivity) this.pushLists(false, false, true)
      else this.noteLists()
      return
    }
    let threads = false
    let projects = false
    const flag = (row: { offline?: true; notShared?: true }): boolean =>
      why === 'refused'
        ? row.notShared !== true || row.offline === true
        : row.offline !== true || row.notShared === true
    const marked = <T extends { offline?: true; notShared?: true }>(row: T): T => {
      const { offline: _a, notShared: _b, ...rest } = row
      return { ...rest, ...(why === 'refused' ? { notShared: true } : { offline: true }) } as T
    }
    for (const [id, row] of c.threads)
      if (flag(row)) {
        c.threads.set(id, marked(row))
        threads = true
      }
    for (const [id, row] of c.projects)
      if (flag(row)) {
        c.projects.set(id, marked(row))
        projects = true
      }
    if (projects) c.listRevision = ++this.revision
    this.pushLists(threads, projects, hadActivity)
  }

  /** How the lists stream of `c` is attached: its own room, opened by asking the computer. */
  private listsStream(c: Computer) {
    return {
      room: 'lists' as const,
      open: async () => {
        const opened = await this.options.client.openStream(c.node, { kind: 'lists' })
        return { descriptor: opened.descriptor as StreamDescriptor, head: opened.head }
      }
    }
  }

  private async attach(c: Computer): Promise<void> {
    if (c.attached || c.attaching) return c.attaching
    const { hub, client } = this.options
    c.attaching = (async () => {
      try {
        const handle = await hub.attach(
          { nodeId: c.node, entityId: PRIVATE_LISTS_SUBJECT },
          (update) => {
            if (update.kind === 'snapshot') this.ingest(c, update.value, true)
          },
          (code) => {
            // The stream was ended. `forbidden` is a no: the computer blocked this one or turned sharing off.
            c.attached = undefined
            c.live = false
            this.failed(c, code)
            if (code === 'forbidden') this.refuse(c)
            else if (this.options.online(c.node)) {
              // The session is up: the rows stay as they are while the stream is opened again, but what their
              // threads do is not known until it is.
              this.clearActivity(c)
              if (COPY_ERRORS.has(code) && !c.copyDropped) {
                c.attaching = this.dropCopy(c).finally(() => {
                  c.attaching = undefined
                })
                return
              }
              this.backOff(c)
            } else {
              this.markOffline(c)
              this.backOff(c)
            }
          },
          this.listsStream(c),
          undefined,
          (caught) => {
            if (!caught) {
              // Steady means it stayed caught up, so falling behind starts the clock again.
              c.caughtUpAt = undefined
              return
            }
            c.caughtUpAt = this.now()
            this.worked(c)
          }
        )
        // The computer left the list (or routing went off) while the stream was being opened: let it go again.
        if (this.closed || this.computersByNode.get(c.node) !== c || !this.options.enabled()) {
          handle.close()
          void client.closeStream(c.node, { kind: 'lists' })
          return
        }
        c.attached = handle
        c.mode = 'stream'
      } catch (error) {
        if (this.closed) return
        if (error instanceof DomainRpcError && error.code === 'computer_outdated') {
          // A computer from before the lists stream is read now and then through the API a phone uses.
          c.mode = 'read'
          await this.readOlder(c)
          return
        }
        c.mode = 'none'
        const code = codeOf(error)
        this.failed(c, code)
        if (error instanceof DomainRpcError && error.code === 'computer_forbidden') {
          this.refuse(c)
          return
        }
        // Its status says whether it is offline, not the words of one failed call.
        if (this.options.online(c.node)) {
          // The session is up, so the computer is not offline: its rows stay as they are (their statuses go), and
          // the stream is opened again, once a copy that cannot be read is dropped.
          this.clearActivity(c)
          if (error instanceof NetError && COPY_ERRORS.has(code) && !c.copyDropped)
            await this.dropCopy(c)
          else this.backOff(c)
          return
        }
        this.markOffline(c)
        this.backOff(c)
      }
    })().finally(() => {
      c.attaching = undefined
    })
    return c.attaching
  }

  /**
   * Drops the copy of the computer's lists on disk (the stream and its records; the rows shown and the cache of
   * them stay), so the next attach reads the lists fresh. Once per run of failures.
   */
  private async dropCopy(c: Computer): Promise<void> {
    c.copyDropped = true
    try {
      const dropped = await this.options.hub.dropCopy(
        { nodeId: c.node, entityId: PRIVATE_LISTS_SUBJECT },
        this.listsStream(c)
      )
      if (dropped)
        console.warn('[lists] dropped the copy of the lists of a computer, to read them fresh', {
          node: c.node,
          code: c.error
        })
      this.backOff(c)
    } catch (error) {
      if (this.closed) return
      console.warn('[lists] could not drop the copy of the lists of a computer', {
        node: c.node,
        code: codeOf(error)
      })
      this.backOff(c)
    }
  }

  /** The lists of `c` could not be read: said in the log once per run of failures (and when the reason changes). */
  private failed(c: Computer, code: string): void {
    // A stream that stayed up a while after catching up ends a run of failures: this one starts the next.
    if (c.caughtUpAt !== undefined && this.now() - c.caughtUpAt >= STEADY_MS) {
      c.failures = 0
      c.copyDropped = false
    }
    c.caughtUpAt = undefined
    if (c.error === code) return this.noteLists()
    c.error = code
    this.noteLists()
    console.warn('[lists] cannot read the lists of a computer', {
      node: c.node,
      code,
      online: this.options.online(c.node)
    })
  }

  private worked(c: Computer): void {
    if (!c.error) return this.noteLists()
    console.info('[lists] reading the lists of a computer again', { node: c.node, after: c.error })
    c.error = undefined
    this.noteLists()
  }

  /**
   * The computer said no (it blocked this one, or turned sharing off). Its rows stay, marked `notShared`
   * rather than offline, and the copy of its lists on disk goes: a restart must not bring them back.
   */
  private refuse(c: Computer): void {
    c.refused = true
    // Its Devices page is no longer this computer's to show: a window showing it drops what it held at once.
    c.devices = undefined
    c.attached = undefined
    if (c.cacheTimer) clearTimeout(c.cacheTimer)
    c.cacheTimer = undefined
    c.snapshot = undefined
    c.settled = undefined
    c.cachedDigest = undefined
    this.safely(() => this.options.store.dropCache(c.node))
    this.markOffline(c, 'refused')
    this.backOff(c)
  }

  private backOff(c: Computer): void {
    c.failures += 1
    c.retryAt = this.now() + Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.min(c.failures - 1, 5))
  }

  /** An older computer's lists, as its phone API gives them: no subagents, no statuses, at most a few hundred threads. */
  private async readOlder(c: Computer): Promise<void> {
    c.lastRead = this.now()
    try {
      const [projects, threads] = await Promise.all([
        this.options.hub.projects(c.node),
        this.options.hub.threads(c.node)
      ])
      const snapshot = {
        kind: 'mousse.lists',
        version: 1,
        projects: isRecord(projects) && Array.isArray(projects.projects) ? projects.projects : [],
        threads: isRecord(threads) && Array.isArray(threads.threads) ? threads.threads : [],
        status: {},
        chats: []
      }
      this.ingest(c, snapshot, true)
      this.worked(c)
    } catch (error) {
      this.failed(c, codeOf(error))
      this.markOffline(c)
    }
  }

  // ------------------------------------------------------------------ snapshots

  private localProjects(): Project[] {
    return this.options.services.projects.listProjects().map(withProjectOrigin)
  }

  private groupKeys(): ReadonlyMap<string, string> {
    return projectGroupIds([...this.localProjects(), ...this.projects()])
  }

  private regroupSeeded(groups = this.groupKeys()): void {
    const previous = this.placedGroups
    this.placedGroups = new Map(groups)
    for (const c of this.shown()) {
      const moved = new Set([...c.projects.keys()].filter((id) => groupKey(previous, id) !== groupKey(groups, id)))
      if (moved.size) this.replaceSeeded(c, moved, groups)
    }
  }

  private loadPositions(c: Computer): void {
    if (c.positionsLoaded) return
    c.positionsLoaded = true
    try {
      c.positions = this.options.store.positions(c.node)
    } catch {
      c.positions = new Map()
    }
  }

  /** The place a group's rows are held to: this computer's own threads of the project, and the rows placed so far. */
  private fixedByGroup(
    except?: { node: NodeId; ids: ReadonlySet<string> },
    keys = this.groupKeys()
  ): Map<string, Placed[]> {
    const groups = new Map<string, Placed[]>()
    const add = (key: string, placed: Placed): void => {
      const list = groups.get(key)
      if (list) list.push(placed)
      else groups.set(key, [placed])
    }
    let local: Thread[] = []
    try {
      local = this.options.services.threads.listAllThreads()
    } catch {
      // Placed against the other computers' rows only.
    }
    for (const thread of local)
      if (!isSubagentThread(thread))
        add(groupKey(keys, thread.projectId), {
          id: thread.id,
          order: thread.order,
          updatedAt: thread.updatedAt
        })
    for (const c of this.computersByNode.values())
      for (const row of c.threads.values()) {
        if (isSubagentThread(row)) continue
        const ownerId = parseQualifiedId(row.id)?.id
        if (except && c.node === except.node && ownerId && except.ids.has(ownerId)) continue
        add(groupKey(keys, row.projectId), {
          id: row.id,
          order: row.order,
          updatedAt: row.updatedAt
        })
      }
    return groups
  }

  /**
   * Makes rows of a snapshot and tells the windows what changed. `live` is false for what was read from the
   * cache: its rows are marked offline and it says nothing about what the threads are doing.
   */
  private ingest(c: Computer, raw: unknown, live: boolean): void {
    // Nothing is made for a computer that left the list, and nothing while routing is off.
    if (this.closed || this.computersByNode.get(c.node) !== c) return
    if (live && !this.options.enabled()) return
    const snapshot = listsSnapshot(raw)
    if (!snapshot) return
    const self = this.options.self()
    // The same lists again, on a link that stayed live: nothing to make, place or tell (`Computer.settled`).
    const settled = c.settled
    if (live && c.live && !c.refused && settled && settled.self === self && isRecord(raw) && isRecord(settled.snapshot) && sameRow(settled.snapshot, raw)) {
      if (this.now() >= c.matchAgainAt) this.matchProjects(c)
      return
    }
    if (live) c.refused = false
    const context = { node: c.node, offline: !live, notShared: !live && c.refused, self }
    const qualified = qualifyRoutedResult('lists.snapshot', snapshot, {
      node: c.node,
      self
    }) as ListsSnapshot
    this.loadPositions(c)

    // Projects first: a thread's group depends on which project of this computer its project matches.
    const projects = new Map<string, Project>()
    qualified.projects.forEach((raw, index) => {
      const id = String(raw.id)
      const order =
        REMOTE_PROJECT_ORDER_BASE +
        (typeof (raw as { order?: unknown }).order === 'number'
          ? (raw as { order: number }).order
          : index)
      const row = projectRow(
        raw as unknown as Json,
        order,
        context,
        c.sameAs.get(id),
        c.similar.get(id)
      )
      const known = c.projects.get(id)
      // A daemon still starting up may briefly have no origin to publish for a known checkout.
      if (row.repositoryOrigin === undefined && known?.path === row.path && known.repositoryOrigin !== undefined)
        row.repositoryOrigin = known.repositoryOrigin
      projects.set(id, row)
    })
    const membershipChanged = c.projects.size !== projects.size || [...projects].some(([id, row]) => {
      const before = c.projects.get(id)
      return !before || row.path !== before.path || row.repositoryOrigin !== before.repositoryOrigin
    })
    if (membershipChanged && live) {
      // A previous miss might now have a new checkout to find. A path change also invalidates its previous match.
      c.matches.clear()
      c.membership++
      for (const [id, before] of c.projects) {
        const next = projects.get(id)
        if (next?.path === before.path && (before.repositoryOrigin === undefined || before.repositoryOrigin === next.repositoryOrigin)) continue
        c.sameAs.delete(id)
        c.similar.delete(id)
      }
    }
    this.resolveOriginMatches(c, projects, this.localProjects())
    for (const [id, row] of projects) {
      const known = c.projects.get(id)
      if (known && sameRow(known, row)) projects.set(id, known)
    }
    const projectsChanged = !sameMap(c.projects, projects)
    c.projects = projects
    const groupKeys = this.groupKeys()
    c.listed = true
    if ([...projects.values()].every((project) => project.repositoryOrigin !== undefined)) c.matched = true
    // Its model-list revision goes to the windows with its project list state, so they read its models again. Only a
    // live answer says what its models are now; a kept copy says nothing of them.
    const models = live ? (typeof snapshot.models === 'string' && snapshot.models ? snapshot.models : undefined) : c.models
    const devices = live ? (typeof snapshot.devices === 'string' && snapshot.devices ? snapshot.devices : undefined) : c.devices
    const modelsChanged = models !== c.models || devices !== c.devices
    c.models = models
    c.devices = devices
    if (projectsChanged || modelsChanged) c.listRevision = ++this.revision

    // Where each row sits.
    const owner = snapshot.threads as unknown as Json[]
    const rows = qualified.threads as unknown as Json[]
    const ownerOrder = (thread: Json): number =>
      typeof thread.order === 'number' ? thread.order : 0
    const ownerGroups = new Map<string, Array<{ id: string; order: number }>>()
    owner.forEach((thread) => {
      if (isRecord(thread.lineage)) return
      const key = typeof thread.projectId === 'string' ? thread.projectId : ''
      const list = ownerGroups.get(key) ?? []
      list.push({ id: String(thread.id), order: ownerOrder(thread) })
      ownerGroups.set(key, list)
    })
    const ownerIds = new Set(owner.map((thread) => String(thread.id)))
    const fresh = new Map<string, Array<{ id: string; updatedAt: string }>>()
    const front: Array<{ id: string; group: string }> = []
    owner.forEach((thread, index) => {
      if (isRecord(thread.lineage)) return
      const id = String(thread.id)
      const group = groupKey(
        groupKeys,
        typeof rows[index]!.projectId === 'string' ? (rows[index]!.projectId as string) : undefined
      )
      if (!c.positions.has(id)) {
        const list = fresh.get(group) ?? []
        list.push({ id, updatedAt: String(thread.updatedAt ?? '') })
        fresh.set(group, list)
        return
      }
      const key = typeof thread.projectId === 'string' ? thread.projectId : ''
      const others = (ownerGroups.get(key) ?? [])
        .filter((item) => item.id !== id)
        .map((item) => item.order)
      if (live && movedToFront(c.ownerOrders.get(id), ownerOrder(thread), others))
        front.push({ id, group })
    })
    const changed: Array<[string, number]> = []
    if (fresh.size || front.length) {
      const fixed = this.fixedByGroup(
        { node: c.node, ids: new Set([...fresh.values()].flat().map((row) => row.id)) },
        groupKeys
      )
      for (const [id, order] of this.placeGroups(c, fresh, fixed)) {
        changed.push([id, order])
        c.seeded.add(id)
      }
      for (const { id, group } of front) {
        const others = (fixed.get(group) ?? []).filter((placed) => placed.id !== `${c.node}:${id}`)
        const order = frontOrder(others.map((placed) => placed.order))
        c.positions.set(id, order)
        changed.push([id, order])
        c.seeded.delete(id)
      }
    }
    if (changed.length) this.safely(() => this.options.store.setPositions(c.node, changed))
    if (live) {
      for (const id of [...c.positions.keys()])
        if (!ownerIds.has(id)) {
          c.positions.delete(id)
          c.seeded.delete(id)
        }
      this.safely(() => this.options.store.forgetPositions(c.node, ownerIds))
    }
    c.ownerOrders = new Map(owner.map((thread) => [String(thread.id), ownerOrder(thread)]))

    // The rows: an unchanged row keeps its object.
    const threads = new Map<string, Thread>()
    owner.forEach((thread, index) => {
      const id = String(thread.id)
      const row = this.withBot(threadRow(rows[index]!, c.positions.get(id) ?? ownerOrder(thread), context))
      const known = c.threads.get(row.id)
      threads.set(row.id, known && sameRow(known, row) ? known : row)
    })
    const threadsChanged = !sameMap(c.threads, threads)
    // The bots whose rows came, went or changed here: each reads its threads again, with their statuses below.
    const launchers = new Set<string>()
    if (threadsChanged) {
      this.botLaunchers(c, [...c.threads.keys()].filter((id) => c.threads.get(id) !== threads.get(id)), launchers)
      for (const [id, row] of threads) if (c.threads.get(id) !== row) this.botLauncher(row, launchers)
    }
    c.threads = threads

    // Statuses: the change of each thread's, and whether the window may be told as an event.
    const activity = new Map<string, ThreadActivityState>()
    // What the cache says is the last known state of the rows, not of the threads: no status comes from it.
    if (live)
      for (const [id, status] of Object.entries(qualified.status)) {
        const state = activityOfStatus(status)
        if (state && threads.has(id)) activity.set(id, state)
      }
    // How the computer announces each change (`ListsMarks`), so this one announces it the same way.
    const marks = live ? marksOf(qualified.marks) : new Map<string, ListsMarks>()
    const transitions: Transition[] = []
    for (const id of new Set([...c.activity.keys(), ...activity.keys()])) {
      const before = c.activity.get(id)
      const now = activity.get(id)
      if (before !== now) transitions.push({ id, state: now ?? 'idle', marks: marks.get(id) })
    }
    // An event only for a change seen on a link that was already live: a first look and a reconnect never notify.
    const asEvents = live && c.live
    c.activity = activity
    if (live) c.live = true
    if (live) c.snapshot = raw
    c.settled = live ? { snapshot: raw, self } : undefined
    if (live) this.scheduleCache(c)
    if (projectsChanged) this.regroupSeeded(groupKeys)
    this.pushLists(
      threadsChanged,
      projectsChanged || modelsChanged,
      transitions.length > 0,
      asEvents ? transitions : []
    )
    this.botLaunchers(c, transitions.map((transition) => transition.id), launchers)
    this.noteBotRows(launchers)
    if (projectsChanged || this.now() >= c.matchAgainAt) this.matchProjects(c)
  }

  /**
   * Places the new rows of each group among the rows already placed there (`fixed`, which grows as rows are
   * placed), keeps the places, and returns them.
   */
  private placeGroups(
    c: Computer,
    fresh: ReadonlyMap<string, Array<{ id: string; updatedAt: string }>>,
    fixed: Map<string, Placed[]>
  ): Array<[string, number]> {
    const out: Array<[string, number]> = []
    for (const [group, list] of fresh) {
      const placed = placeNewRows(fixed.get(group) ?? [], list)
      const into = fixed.get(group) ?? []
      for (const [id, order] of placed) {
        c.positions.set(id, order)
        out.push([id, order])
        into.push({
          id: `${c.node}:${id}`,
          order,
          updatedAt: list.find((row) => row.id === id)?.updatedAt ?? ''
        })
      }
      fixed.set(group, into)
    }
    return out
  }

  private scheduleCache(c: Computer): void {
    if (c.cacheTimer) return
    c.cacheTimer = setTimeout(() => {
      c.cacheTimer = undefined
      if (!this.closed) this.writeCache(c)
    }, this.options.cacheSettleMs ?? CACHE_SETTLE_MS)
    c.cacheTimer.unref?.()
  }

  private writeCache(c: Computer): void {
    // Only for a computer that is still listed, and never while routing is off.
    if (c.snapshot === undefined || c.refused || this.computersByNode.get(c.node) !== c) return
    if (!this.options.enabled()) return
    const snapshot = listsSnapshot(c.snapshot)
    if (!snapshot) return
    const projects = snapshot.projects.map((project) => ({
      ...project,
      repositoryOrigin: c.projects.get(qualifyId(c.node, project.id))?.repositoryOrigin
    }))
    // What is kept is at most 2 MiB: the threads archived longest ago (or updated longest ago) are left out first.
    // No statuses are kept (the cached rows say nothing of what the threads do; the turn errors in them are text).
    // The matches with this computer's projects go with it (project ids only), so the grouping survives a restart.
    const json = JSON.stringify({
      ...fitSnapshot({ ...snapshot, projects, status: {} }, REMOTE_LISTS_CACHE_MAX_BYTES),
      matches: { sameAs: [...c.sameAs], similar: [...c.similar] }
    })
    const digest = createHash('sha256').update(json).digest('base64')
    if (digest === c.cachedDigest) return
    this.safely(() => {
      this.options.store.saveSnapshot(c.node, json)
      c.cachedDigest = digest
    })
  }

  private safely(work: () => void): void {
    try {
      work()
    } catch {
      // What is remembered on disk is best effort; the rows in memory are right.
    }
  }

  // ------------------------------------------------------------------ bots

  /**
   * A row a bot's thread here started there (`startedFrom.agent` from this computer, not as a subagent) names that bot,
   * so the bot's "See all", the Bots filter and the thread's "Started by" read it as they read the bot's threads here.
   * It names this computer (`node`): a row of another computer that names no computer names a bot of that computer.
   */
  private withBot(row: Thread): Thread {
    const agent = row.startedFrom?.agent
    const self = this.options.self()
    if (!agent || agent.subagent || !self || row.startedFrom?.node !== self || !this.options.botOf) return row
    try {
      const bot = this.options.botOf(agent.thread)
      if (bot) row.startedByBot = { botId: bot.botId, name: bot.name, node: self }
    } catch {
      // Without its bot the row is listed as it came.
    }
    return row
  }

  /** The bot's thread here that started `row`, added to `into` when a bot started it (`withBot`). */
  private botLauncher(row: Thread | undefined, into: Set<string>): void {
    const launcher = row?.startedByBot ? row.startedFrom?.agent?.thread : undefined
    if (launcher) into.add(launcher)
  }

  /** The bots' threads here that started the rows `ids` of `c`. */
  private botLaunchers(c: Computer, ids: Iterable<string>, into = new Set<string>()): Set<string> {
    for (const id of ids) this.botLauncher(c.threads.get(id), into)
    return into
  }

  private noteBotRows(launchers: ReadonlySet<string>): void {
    if (!launchers.size || !this.options.botRowsChanged) return
    try {
      this.options.botRowsChanged([...launchers])
    } catch {
      // A bot that reads its threads again never fails the lists.
    }
  }

  // ------------------------------------------------------------------ events

  private push(type: ProtocolEventType, data: unknown, threadId?: string): void {
    this.options.services.events.emit({
      channel: 'protocol:event',
      data: { type, data, ...(threadId ? { threadId } : {}) }
    })
  }

  /**
   * Tells the windows what changed. The events carry this computer's own lists; each window's projection
   * of them adds the rows of the other computers (`projectEventFor`).
   */
  private pushLists(
    threads: boolean,
    projects: boolean,
    activity: boolean,
    transitions: readonly Transition[] = []
  ): void {
    if (this.closed) return
    // A changed project list state goes with the project rows (`projects.updated`), so a window takes both at once.
    if (this.syncLists()) projects = true
    const { services } = this.options
    if (threads) this.push('threads.updated', { threads: services.threads.listAllThreads() })
    if (projects) this.push('projects.updated', { projects: services.projects.listProjects() })
    if (!activity) return
    // The events first, so a window sees each change as one before the snapshot makes it the state.
    for (const { id, state, marks } of transitions)
      if (this.notifies(id)) this.push('activity', { threadId: id, state, ...marks }, id)
    this.push('activity.snapshot', { activity: services.threadRuntimes.getActivitySnapshot() })
  }

  /** Whether a status change of this thread may notify: this computer started it, sent in it, opened it lately, or all are asked for. */
  private notifies(id: string): boolean {
    const own = parseQualifiedId(id)
    const c = own && this.computersByNode.get(own.node as NodeId)
    const found = c?.threads.get(id)
    if (!own || !c || !found) return false
    if (this.options.services.settings.get().notifications?.allRemoteThreads === true) return true
    // A subagent counts as the thread it works for: a question it asks notifies when its root would.
    const row = found.lineage
      ? (c.threads.get(found.lineage.rootThreadId) ??
        c.threads.get(found.lineage.parentThreadId) ??
        found)
      : found
    const ref = parseQualifiedId(row.id) ?? own
    const self = this.options.self()
    if (self && (row.startedFrom?.node === self || row.sentFrom?.node === self)) return true
    const opened = this.opened.get(`${ref.node}|${ref.id}`)
    return opened !== undefined && this.now() - opened < REMOTE_THREAD_OPENED_KEEP_MS
  }

  // ------------------------------------------------------------------ what a person does here

  /** A window keeps the thread in view: it notifies from now on, for seven days. */
  noteOpened(qualifiedId: string): void {
    const ref = parseQualifiedId(qualifiedId)
    if (!ref) return
    this.opened.set(`${ref.node}|${ref.id}`, this.now())
    this.safely(() => this.options.store.markOpened(ref.node as NodeId, ref.id))
  }

  /**
   * A thread in view changed its own row on its computer (the stream of that thread says so before the lists do):
   * the row of the merged lists takes it now, keeping its place. A thread not listed yet comes with the lists.
   */
  applyMetadata(node: NodeId, thread: Json): void {
    const c = this.computersByNode.get(node)
    if (!c || !this.options.enabled()) return
    const found = qualifyRoutedEvent(
      'thread.metadata',
      { thread },
      { node, self: this.options.self() }
    )
    const qualified = isRecord(found) && isRecord(found.thread) ? found.thread : undefined
    const known =
      qualified && typeof qualified.id === 'string' ? c.threads.get(qualified.id) : undefined
    if (!qualified || !known) return
    const row = this.withBot(threadRow(qualified, known.order, { node, offline: known.offline === true, self: this.options.self() }))
    if (sameRow(known, row)) return
    c.threads.set(known.id, row)
    c.settled = undefined
    this.pushLists(true, false, false)
    // A bot that started it lists its new title (or its archiving) now, not at its next refresh.
    this.noteBotRows(this.botLaunchers(c, [known.id]))
  }

  /** A person sent in the thread from this computer: it moves to the front of its group and notifies. */
  noteSent(qualifiedId: string): void {
    const ref = parseQualifiedId(qualifiedId)
    const c = ref && this.computersByNode.get(ref.node as NodeId)
    const row = c?.threads.get(qualifiedId)
    if (!ref || !c || !row) return
    this.noteOpened(qualifiedId)
    // Sent in from here: its place is a person's now, even when it was first already.
    c.seeded.delete(ref.id)
    const keys = this.groupKeys()
    const group = groupKey(keys, row.projectId)
    const others = (this.fixedByGroup(undefined, keys).get(group) ?? []).filter((placed) => placed.id !== row.id)
    const order = frontOrder(others.map((placed) => placed.order))
    if (row.order === order) return
    this.setOrders(c, [[ref.id, order]])
  }

  /** A drag: the rows of other computers among `orderedIds` take places that keep the group in that order. */
  reorder(orderedIds: readonly string[]): void {
    const local = new Map(
      this.options.services.threads
        .listAllThreads()
        .map((thread) => [thread.id, thread.order] as const)
    )
    const remote = new Set<string>()
    for (const c of this.computersByNode.values()) for (const id of c.threads.keys()) remote.add(id)
    const sequence = orderedIds
      .filter((id) => remote.has(id) || local.has(id))
      .map((id) => ({ id, ...(remote.has(id) ? {} : { order: local.get(id)! }) }))
    // Kept rows must ascend: a row of this computer that was left out of the drag stays where it was.
    const orders = interleave(sequence)
    const byNode = new Map<NodeId, Array<[string, number]>>()
    for (const [id, order] of orders) {
      const ref = parseQualifiedId(id)
      if (!ref) continue
      const list = byNode.get(ref.node as NodeId) ?? []
      list.push([ref.id, order])
      byNode.set(ref.node as NodeId, list)
    }
    for (const [node, entries] of byNode) {
      const c = this.computersByNode.get(node)
      if (c) this.setOrders(c, entries, false)
    }
    if (byNode.size) this.pushLists(true, false, false)
  }

  private setOrders(
    c: Computer,
    entries: Array<[string, number]>,
    push = true,
    byPerson = true
  ): void {
    c.settled = undefined
    for (const [id, order] of entries) {
      c.positions.set(id, order)
      // A row a person moved is never placed again.
      if (byPerson) c.seeded.delete(id)
      const key = `${c.node}:${id}`
      const row = c.threads.get(key)
      if (row) c.threads.set(key, { ...row, order })
    }
    this.safely(() => this.options.store.setPositions(c.node, entries))
    if (push) this.pushLists(true, false, false)
  }

  /**
   * The order of the row of other computers that is first in a group of this computer (its project, or none), or
   * undefined when there is none. This computer's own threads are moved to the front of their group below it, so
   * a local send or create is first in a group that holds rows of other computers too.
   */
  frontFloor(projectId: string | undefined): number | undefined {
    if (!this.options.enabled()) return undefined
    const keys = this.groupKeys()
    const group = groupKey(keys, projectId)
    let first: number | undefined
    for (const c of this.computersByNode.values())
      for (const row of c.threads.values()) {
        if (isSubagentThread(row) || groupKey(keys, row.projectId) !== group) continue
        if (first === undefined || row.order < first) first = row.order
      }
    return first
  }

  // ------------------------------------------------------------------ the port

  /** The row of another computer's thread (by its qualified id) as the merged lists hold it, or undefined. */
  row(qualifiedId: string): Thread | undefined {
    if (!this.options.enabled()) return undefined
    const ref = parseQualifiedId(qualifiedId)
    const c = ref ? this.computersByNode.get(ref.node as NodeId) : undefined
    return c && !this.hidden(c) ? c.threads.get(qualifiedId) : undefined
  }

  /**
   * The rows another computer lists with its own id `id`: a plain link written there names one of them. A computer that
   * went offline still names its threads from its last list; one that refused this one (`notShared`) does not, so a list
   * it no longer shares neither finds a thread nor makes an id seem to be on two computers.
   */
  locate(id: string): string[] {
    if (!this.options.enabled() || !id || parseQualifiedId(id)) return []
    return this.shown().flatMap((c) => {
      const key = qualifyId(c.node, id)
      const row = c.refused ? undefined : c.threads.get(key)
      return row && row.notShared !== true ? [key] : []
    })
  }

  threads(scope?: { projectId: string | null }): Thread[] {
    if (!this.options.enabled()) return []
    const rows: Thread[] = []
    const keys = scope?.projectId && !parseQualifiedId(scope.projectId) ? this.groupKeys() : undefined
    for (const c of this.shown())
      for (const row of c.threads.values()) {
        if (!scope) rows.push(row)
        else if (scope.projectId === null) {
          if (!row.projectId) rows.push(row)
        } else if (keys && row.projectId && groupKey(keys, row.projectId) === groupKey(keys, scope.projectId))
          rows.push(row)
        else if (row.projectId === scope.projectId) rows.push(row)
      }
    return rows
  }

  projects(): Project[] {
    if (!this.options.enabled()) return []
    return this.shown().flatMap((c) => [...c.projects.values()])
  }

  activity(): ThreadActivitySnapshot {
    if (!this.options.enabled()) return {}
    const out: ThreadActivitySnapshot = {}
    for (const c of this.shown())
      for (const [id, state] of c.activity) out[id] = state
    return out
  }

  // ------------------------------------------------------------------ fan-out

  /**
   * Calls `work` on every computer that is listed, each with its own short deadline. A call of a kind
   * (`search`, the sidebar's `filter`, or the composer's `#` list, `tags`) from a window ends the call of the same kind
   * the window still has running, and nothing else.
   */
  private async fanOut<T>(
    kind: 'search' | 'filter' | 'tags',
    connection: string | undefined,
    work: (c: Computer, signal: AbortSignal) => Promise<T>
  ): Promise<{
    answers: Array<{ c: Computer; value: T }>
    skipped: ThreadSearchSkipped[]
    superseded: boolean
  }> {
    const key = `${kind}:${connection ?? ''}`
    this.running.get(key)?.abort()
    const controller = new AbortController()
    this.running.set(key, controller)
    const skipped: ThreadSearchSkipped[] = []
    const answers: Array<{ c: Computer; value: T }> = []
    try {
      await Promise.all(
        [...this.computersByNode.values()].map(async (c) => {
          if (c.refused) {
            skipped.push({ node: c.node, name: c.name, reason: 'refused' })
            return
          }
          if (!this.options.online(c.node)) {
            skipped.push({ node: c.node, name: c.name, reason: 'offline' })
            return
          }
          const deadline = this.options.fanOutDeadlineMs ?? FAN_OUT_DEADLINE_MS
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(deadline)])
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            // The call itself stops with the signal; the race also covers the steps before it can be stopped.
            const value = await Promise.race([
              work(c, signal),
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                  () =>
                    reject(
                      new DomainRpcError('deadline_exceeded', `${c.name} did not answer in time.`)
                    ),
                  deadline
                )
                timer.unref?.()
              })
            ])
            answers.push({ c, value })
          } catch (error) {
            if (!controller.signal.aborted)
              skipped.push({ node: c.node, name: c.name, reason: skipReason(error) })
          } finally {
            if (timer) clearTimeout(timer)
          }
        })
      )
      return { answers, skipped, superseded: controller.signal.aborted }
    } finally {
      if (this.running.get(key) === controller) this.running.delete(key)
    }
  }

  /** What a call that was replaced (or cut off by the profile closing) says: it covered nobody. */
  private notCovered(): ThreadSearchSkipped[] {
    return sortSkipped(
      [...this.computersByNode.values()].map((c) => ({
        node: c.node,
        name: c.name,
        reason: 'replaced' as const
      }))
    )
  }

  /**
   * Searches the other computers. `perThread` is the sidebar's filter: one message hit per thread, run apart from the
   * window's other search, so neither replaces the other. `titlesOnly` is the composer's `#` list: thread titles only,
   * archived ones too, on a lane of its own; a computer from before it answers with every hit, and only its title
   * matches are kept.
   */
  async search(
    connection: string | undefined,
    query: string,
    limit: number,
    options: { perThread?: boolean; titlesOnly?: boolean } = {}
  ): Promise<{ results: ThreadSearchResult[]; skipped: ThreadSearchSkipped[] }> {
    if (!this.options.enabled()) return { results: [], skipped: [] }
    const perThread = options.perThread === true
    const titlesOnly = options.titlesOnly === true && !perThread
    const { answers, skipped, superseded } = await this.fanOut(
      perThread ? 'filter' : titlesOnly ? 'tags' : 'search',
      connection,
      async (c, signal) => {
        const raw = await this.options.client.call(
          c.node,
          'threads.search',
          { query, limit, ...(perThread ? { perThread } : {}), ...(titlesOnly ? { titlesOnly } : {}) },
          { signal }
        )
        const found = qualifyRoutedResult('threads.search', raw, {
          node: c.node,
          self: this.options.self()
        })
        const results = isRecord(found) && Array.isArray(found.results) ? found.results : []
        return results
          .filter(isRecord)
          .filter((result) => !titlesOnly || result.matchType === 'thread')
          .map((result) => ({ ...result, node: c.node }) as unknown as ThreadSearchResult)
      }
    )
    // A search that a newer one replaced did not cover the other computers, and says so.
    if (superseded) return { results: [], skipped: this.notCovered() }
    return { results: answers.flatMap((answer) => answer.value), skipped: sortSkipped(skipped) }
  }

  // ------------------------------------------------------------------ projects that are the same repository

  private localProjectsChanged(): void {
    if (this.closed) return
    this.updateLocalInventory()
    void this.refreshLocalOrigins()
  }

  private updateLocalInventory(): void {
    const local = this.localProjects()
    const next = new Map(local.map(({ id, path, repositoryOrigin }) => [id, { path, repositoryOrigin }]))
    const before = this.localInventory
    const equal = (id: string): boolean => before.get(id)?.path === next.get(id)?.path &&
      before.get(id)?.repositoryOrigin === next.get(id)?.repositoryOrigin
    if (before.size === next.size && [...next.keys()].every(equal)) return
    this.localInventory = next
    // If a checkout moved or its confirmed origin changed, its old matches no longer describe it.
    const replaced = new Set([...before].filter(([id, old]) => {
      const current = next.get(id)
      return old.path !== current?.path ||
        (old.repositoryOrigin !== undefined && old.repositoryOrigin !== current.repositoryOrigin)
    }).map(([id]) => id))
    for (const c of this.computersByNode.values()) {
      for (const links of [c.sameAs, c.similar]) for (const [id, own] of links) if (replaced.has(own)) links.delete(id)
    }
    this.updateOriginMatches(true)
    const membershipChanged = replaced.size > 0 || before.size !== next.size
    if (membershipChanged) this.localMembership++
    const learnedOrigin = local.some(({ id, repositoryOrigin }) => repositoryOrigin && !before.get(id)?.repositoryOrigin)
    const learnedNoOrigin = local.some(({ id, repositoryOrigin }) => repositoryOrigin === null && before.get(id)?.repositoryOrigin === undefined)
    for (const c of this.computersByNode.values()) {
      // A legacy peer already gets a root-only request while a local origin is still unknown.
      if (membershipChanged || learnedOrigin || (learnedNoOrigin && [...c.projects.values()].every((project) => project.repositoryOrigin)))
        this.matchProjects(c)
    }
  }

  private refreshLocalOrigins(): Promise<void> {
    if (this.refreshingOrigins) return this.refreshingOrigins
    this.refreshingOrigins = refreshProjectOrigins(this.options.services.projects.listProjects())
      .then(() => { if (!this.closed) this.updateLocalInventory() })
      .finally(() => { this.refreshingOrigins = undefined })
    return this.refreshingOrigins
  }

  private updateOriginMatches(localChanged = false): void {
    const local = this.localProjects()
    let changed = localChanged
    for (const c of this.computersByNode.values()) {
      if (!this.resolveOriginMatches(c, c.projects, local)) continue
      changed = true
      if (c.snapshot !== undefined) this.scheduleCache(c)
    }
    this.regroupSeeded()
    if (changed) this.pushLists(false, true, false)
  }

  /** Prefer equal primary remotes. Keep previous matches while an origin read is unavailable. */
  private resolveOriginMatches(c: Computer, projects: Map<string, Project>, local: readonly Project[]): boolean {
    const own = new Map(local.map((project) => [project.id, project]))
    const byOrigin = new Map<string, string>()
    for (const project of local) {
      const origin = project.repositoryOrigin
      if (origin && !byOrigin.has(origin)) byOrigin.set(origin, project.id)
    }
    for (const id of c.sameAs.keys()) if (!projects.has(id)) c.sameAs.delete(id)
    for (const id of c.similar.keys()) if (!projects.has(id)) c.similar.delete(id)
    let changed = false
    for (const [id, row] of projects) {
      const earlier = c.sameAs.get(id)
      const earlierProject = earlier ? own.get(earlier) : undefined
      const origin = row.repositoryOrigin
      const sameOrigin = origin ? byOrigin.get(origin) : undefined
      const keepEarlier = origin === undefined || (origin !== null && earlierProject?.repositoryOrigin === undefined)
      const sameAs = sameOrigin ?? (keepEarlier ? earlierProject?.id : undefined)
      if (sameAs) c.sameAs.set(id, sameAs)
      else c.sameAs.delete(id)
      const weaker = c.similar.get(id)
      const similarTo = sameAs || !weaker || !own.has(weaker) ? undefined : weaker
      if (row.sameAs === sameAs && row.similarTo === similarTo) continue
      const { sameAs: _sameAs, similarTo: _similarTo, ...rest } = row
      projects.set(id, { ...rest, ...(sameAs ? { sameAs } : {}), ...(similarTo ? { similarTo } : {}) })
      changed = true
    }
    if (changed) c.settled = undefined
    return changed
  }

  /** Finds, for each project of this computer that is a Git repository, which project of `c` is the same one. */
  private matchProjects(c: Computer): void {
    if (this.closed || !this.options.enabled()) return
    // Nothing to match: what it lists is all there is to know.
    if (c.listed && !c.projects.size && !c.matched) {
      c.matched = true
      this.noteLists()
    }
    if (!this.options.online(c.node) || !c.projects.size) return
    const allHaveOrigins = [...c.projects.values()].every((project) => project.repositoryOrigin)
    if (allHaveOrigins && !this.localProjects().some((project) => project.repositoryOrigin === null)) return
    if (c.matching) {
      c.matchAgain = true
      return
    }
    c.matching = this.runMatch(c, allHaveOrigins)
      .catch(() => undefined)
      .finally(() => {
        c.matching = undefined
        // A match that did not finish for every repository still placed what it could: the list is shown, and the
        // rest is matched on the next try.
        if (!c.matched && !this.closed) {
          c.matched = true
          this.noteLists()
        }
        if (c.matchAgain) {
          c.matchAgain = false
          this.matchProjects(c)
        }
      })
  }

  private async runMatch(c: Computer, allHaveOrigins: boolean): Promise<void> {
    const { services } = this.options
    const membership = c.membership
    const localMembership = this.localMembership
    const changed = (): boolean => this.closed || !this.options.enabled() || c.membership !== membership ||
      this.localMembership !== localMembership || this.computersByNode.get(c.node) !== c
    const local = this.localProjects().filter((project) => !allHaveOrigins || project.repositoryOrigin === null)
    const identities = repositoryIdentitiesFor(services)
    const byRoot = new Map<string, { id: string; identity: RepositoryIdentity; atTop: boolean }>()
    // Repositories here whose history could not be read now (too slow, say): what was known of them is kept.
    const unread = new Set<string>()
    for (const project of local) {
      const identity = await identities.of(project.path)
      if (!identity) {
        // A folder that is no repository never matches; a repository not read this time is tried again.
        if (await identities.rootOf(project.path)) unread.add(project.id)
        continue
      }
      const atTop = await identities.isTop(project.path, identity.root)
      const known = byRoot.get(identity.root)
      if (!known || (atTop && !known.atTop)) {
        const origin = project.repositoryOrigin
        const remotes = origin ? identity.remotes.filter((remote) => originFingerprint(`ssh://${remote}`) === origin) : []
        byRoot.set(identity.root, { id: project.id, identity: { ...identity, remotes }, atTop })
      }
    }
    const sameAs = new Map([...c.sameAs].filter(([id]) => c.projects.get(id)?.repositoryOrigin))
    const similar = new Map<string, string>()
    // A match that did not finish keeps the answers it did get, and the earlier ones for the rest, so a group does not
    // come apart (here, and in the copy on disk read while the computer is out of reach) and is completed later.
    let failed = false
    const keepEarlier = (id: string): void => {
      for (const [remote, local] of c.sameAs) if (local === id && !sameAs.has(remote)) sameAs.set(remote, id)
      for (const [remote, local] of c.similar) if (local === id && !similar.has(remote)) similar.set(remote, id)
    }
    for (const id of unread) keepEarlier(id)
    for (const { id, identity } of byRoot.values()) {
      if (changed()) return
      const key = `${identity.root}|${identity.roots.join(',')}|${identity.remotes.join(',')}`
      let held = c.matches.get(key)
      // After a failure the rest wait for the next try: the computer is likely out of reach or busy.
      if ((!held || this.now() - held.at > SAME_AS_TTL_MS) && !failed) {
        const asked = await this.askMatch(c, identity)
        if (changed()) return
        if (asked) c.matches.set(key, (held = asked))
        else failed = true
      }
      if (!held) {
        keepEarlier(id)
        continue
      }
      // A project of the computer that several of this one's match goes to the first; the top folder came first.
      const row = held.remote ? c.projects.get(held.remote) : undefined
      if (row && !held.weak && row.repositoryOrigin === undefined && !sameAs.has(row.id)) sameAs.set(row.id, id)
      else if (row && held.weak && !similar.has(row.id)) similar.set(row.id, id)
    }
    if (changed()) return
    c.matchAgainAt = this.now() + (failed || unread.size ? MATCH_RETRY_MS : SAME_AS_TTL_MS)
    if (sameMapValues(c.sameAs, sameAs) && sameMapValues(c.similar, similar)) return
    c.sameAs = sameAs
    c.similar = similar
    this.updateOriginMatches()
  }

  /** Which project of `c` is the repository `identity`, or undefined when the computer could not answer now. */
  private async askMatch(
    c: Computer,
    identity: RepositoryIdentity
  ): Promise<{ remote: string | null; weak: boolean; at: number } | undefined> {
    try {
      const raw = await this.options.client.call(
        c.node,
        'projects.match',
        { roots: identity.roots, remotes: identity.remotes },
        { signal: AbortSignal.timeout(30_000) }
      )
      const found = qualifyRoutedResult('projects.match', raw, { node: c.node, self: this.options.self() })
      return {
        remote: isRecord(found) && typeof found.projectId === 'string' ? found.projectId : null,
        weak: isRecord(found) && found.weak === true,
        at: this.now()
      }
    } catch (error) {
      // A computer that is older has no way to say: no match, asked again when the answer is stale.
      if (error instanceof DomainRpcError && error.code === 'computer_outdated')
        return { remote: null, weak: false, at: this.now() }
      return undefined
    }
  }

  /** Places again the rows of the projects that just matched one of this computer's, if no person has moved them. */
  private replaceSeeded(c: Computer, projectIds: ReadonlySet<string>, keys: ReadonlyMap<string, string>): void {
    const ids = [...c.threads.values()]
      .filter((row) => !isSubagentThread(row) && row.projectId && projectIds.has(row.projectId))
      .map((row) => parseQualifiedId(row.id)?.id)
      .filter((id): id is string => id !== undefined && c.seeded.has(id))
    if (!ids.length) return
    const fixed = this.fixedByGroup({ node: c.node, ids: new Set(ids) }, keys)
    const fresh = new Map<string, Array<{ id: string; updatedAt: string }>>()
    for (const id of ids) {
      const row = c.threads.get(qualifyId(c.node, id))!
      const group = groupKey(keys, row.projectId)
      const list = fresh.get(group) ?? []
      list.push({ id, updatedAt: row.updatedAt })
      fresh.set(group, list)
    }
    const placed = this.placeGroups(c, fresh, fixed)
    if (placed.length) this.setOrders(c, placed, true, false)
  }
}

function groupKey(keys: ReadonlyMap<string, string>, projectId: string | undefined): string {
  return projectId ? keys.get(projectId) ?? projectId : ''
}

function sortSkipped(skipped: ThreadSearchSkipped[]): ThreadSearchSkipped[] {
  return [...skipped].sort((a, b) => a.name.localeCompare(b.name) || a.node.localeCompare(b.node))
}

/** Whether two maps hold the very same row objects: an unchanged row keeps its object, so this is the diff. */
function sameMap<T>(a: ReadonlyMap<string, T>, b: ReadonlyMap<string, T>): boolean {
  if (a.size !== b.size) return false
  for (const [key, value] of b) if (a.get(key) !== value) return false
  return true
}

function sameMapValues(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false
  for (const [key, value] of b) if (a.get(key) !== value) return false
  return true
}
