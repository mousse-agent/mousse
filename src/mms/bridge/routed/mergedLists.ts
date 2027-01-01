import { isUnreachedCode } from '../../../shared/bridge/computerErrors'
import { qualifyRoutedEvent, qualifyRoutedResult, type QualifyContext } from '../../../shared/bridge/routedIds'
import type { LiveBatch } from '../../../shared/bridge/live'
import { applyLists, type ListsMarks, type ListsProject, type ListsState, type ListsThread, type WaitingMessage } from '../../../shared/bridge/liveLists'
import type { LiveReader } from '../../../shared/bridge/liveReader'
import { NetError, type NodeId } from '../../../shared/net'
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
  REMOTE_COPY_MAX_BYTES,
  REMOTE_THREAD_OPENED_KEEP_MS,
  type SqliteRemoteLists
} from '../../net/store/remoteLists'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { RemoteListsPort } from '../../protocol/remoteListsPort'
import { placeOfComputer } from '../../refs/threadRefs'
import { originFingerprint, refreshProjectOrigins, withProjectOrigin } from '../../sourceControl/projectOrigin'
import { repositoryIdentitiesFor, type RepositoryIdentity } from '../remote/repositoryIdentity'
import { mayKeep } from './attachedThreads'
import type { ComputerRef } from './computerErrors'
import {
  activityOfStatus,
  fitLists,
  frontOrder,
  interleave,
  movedToFront,
  placeNewRows,
  projectRow,
  runsOnRow,
  sameRow,
  threadRow,
  type Placed,
  type RowContext
} from './listRows'
import type { RoutedClient } from './RoutedClient'
import type { ProtocolEventType } from '../../protocol/types'

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** How often the computers to read the lists of are looked at again. */
const RECONCILE_MS = 5_000
/** More changed rows than this at once go to the windows as the whole list. */
const ROWS_MAX = 50
/** A search waits this long for a computer before it names it as not searched. */
const FAN_OUT_DEADLINE_MS = 2_000
/** Rows kept for one computer, whatever it sends. */
const MAX_THREAD_ROWS = 5_000
const MAX_PROJECT_ROWS = 500
/** Projects of other computers follow this computer's own in the sidebar. */
const REMOTE_PROJECT_ORDER_BASE = 1_000_000
/** How long the answer of "which of your projects is this repository" is reused. */
const SAME_AS_TTL_MS = 10 * 60_000
/** While a computer stays connected, the copy of its lists is written at most this often, and only when they changed. */
const SAVE_MS = 60 * 60_000
/** After a failed match the other computer is asked again no sooner than this. */
const MATCH_RETRY_MS = 60_000
/** Codes a computer answers when it blocked this one or turned sharing off. */
const DENIED: ReadonlySet<string> = new Set(['forbidden', 'computer_forbidden', 'revoked'])

interface Computer {
  node: NodeId
  name: string
  threads: Map<string, Thread>
  projects: Map<string, Project>
  activity: Map<string, ThreadActivityState>
  /** Where each of its threads sits here, by the thread's id on that computer. */
  positions: Map<string, number>
  positionsLoaded: boolean
  /** Its rows are hidden: it is cut off for its version (`MergedListsOptions.cutOff`). */
  hidden?: boolean
  /** What it last sent, in its own ids: from its view, or from the copy on disk until that has arrived. */
  held?: ListsState
  /** Its lists, followed live. */
  reader?: LiveReader
  /** Why its lists could not be read, as the log last said it. */
  logged?: string
  /** Threads placed on first sight and not moved by a person since: they are placed again once their project's match is known. */
  seeded: Set<string>
  /**
   * When the computer is next asked which of its projects match: a minute after a match that did not finish (a call
   * failed, or a repository here could not be read), once the answers held are stale after one that did.
   */
  matchAgainAt: number
  /** A project of the computer (qualified id) and the project of this computer with the same Git history. */
  sameAs: Map<string, string>
  /** The weaker matches: see `Project.similarTo`. */
  similar: Map<string, string>
  matches: Map<string, { remote: string | null; weak: boolean; at: number }>
  membership: number
  matching?: Promise<void>
  matchAgain?: boolean
  /** Runs while its lists changed since they were last written to disk. */
  saveTimer?: ReturnType<typeof setTimeout>
  /** A list of it is held: read in this run, or kept on disk from an earlier one. */
  listed: boolean
  /** Its projects were matched with this computer's once since they were listed (or the matches kept with them came back). */
  matched: boolean
  /** Where this computer is with its project list (`projectListOf`), as the windows were last told. */
  list?: ProjectListState
  /** The revision of `list`: moved on by each change of it, of the computer's project rows or of `models`. */
  listRevision: number
  /** Its model-list revision, as its lists last carried it live (`ListsState.models`). */
  models?: string
  /** The revision of its Devices page, as its lists last carried it live (`ListsState.devices`). */
  devices?: string
  /** What it last said live of its Groups (`ListsState.groups`), and what of that was heard (`groupsMoved`). */
  groupsSaid?: string
  groups?: string
}

export interface MergedListsOptions {
  services: MmsProfileServices
  client: Pick<RoutedClient, 'follow' | 'call'>
  store: SqliteRemoteLists
  /** This computer's node. */
  self(): NodeId | undefined
  /**
   * The other computers of the user, with the names they go by: no phones, no device of unknown kind without
   * "Works on threads", no device this computer blocked. `undefined` when the roster cannot be read now, so
   * nothing is forgotten on a bad moment.
   */
  alternateRoutes?(eligible: ReadonlySet<NodeId>): ReadonlySet<NodeId>
  computers(): ComputerRef[] | undefined
  /** Whether a call to the computer goes out now. */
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
  fanOutDeadlineMs?: number
  /** How often the copy of a connected computer's lists is written (default an hour). */
  saveMs?: number
  /**
   * The bot that `threadId`, a thread of this computer, belongs to: a row of another computer that a bot's thread here
   * started (`startedFrom.agent`) names that bot (`Thread.startedByBot`), as a thread the bot started here does.
   */
  botOf?(threadId: string): { botId: string; name: string } | undefined
  /**
   * The bot that launched thread `threadId` (its own id there) on computer `node`, from this computer's record of the
   * launch (`RemoteLaunchRecord.senderBot`): a row whose launcher no longer names a bot (`botOf`, its chat was reset)
   * still names the bot that started it.
   */
  launchedBotOf?(node: string, threadId: string): { botId: string; name: string } | undefined
  /**
   * Rows a bot started (`botOf`) changed status, or their status is no longer known (the computer went offline, its
   * rows were dropped): called with the bot's threads here that started them and the bot each row names, so the bot
   * reads its threads again.
   */
  botRowsChanged?(rows: ReadonlyArray<{ launcherThreadId: string; botId: string }>): void
  /**
   * Groups were made, joined, left or deleted on `node` since it last said, maybe while it was out of reach. False while
   * it is not known to be on this Mousse ID: it is asked again, as the pairing may only just be learning that.
   */
  groupsMoved?(node: NodeId): boolean
  /** The messages `node` keeps for threads of this computer now (`ListsState.waiting`): each time they change, and whole after it was not live. */
  waiting?(node: NodeId, messages: readonly WaitingMessage[]): void
}

/** The shape the whole lists of a computer are checked against before any row is made from them. */
function listsState(value: unknown): ListsState | undefined {
  if (!isRecord(value) || !Array.isArray(value.threads) || !Array.isArray(value.projects)) return undefined
  const rows = <T>(items: unknown[], max: number): T[] =>
    items.filter((item) => isRecord(item) && typeof item.id === 'string' && item.id !== '').slice(0, max) as T[]
  const text = (field: unknown): string | undefined => (typeof field === 'string' && field ? field : undefined)
  return {
    threads: rows<ListsThread>(value.threads, MAX_THREAD_ROWS),
    projects: rows<ListsProject>(value.projects, MAX_PROJECT_ROWS),
    // The bots of other computers are listed elsewhere (`RemoteBotRegistry`).
    bots: [],
    models: text(value.models),
    devices: text(value.devices),
    groups: text(value.groups),
    waiting: Array.isArray(value.waiting) ? value.waiting : []
  }
}

/** A thread's status change on another computer, with the marks that computer announces it with. */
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
 * - Each computer's lists are followed live; a copy is kept on disk (at most 2 MiB for a computer), so its threads stay
 *   listed, marked offline, while it cannot be reached.
 * - A row keeps its place. A thread of another computer enters at the position its `updatedAt` gives among
 *   the rows of its group and stays there unless a person drags it, a person sends in it from this
 *   computer, or its computer moves it to its own front. The place is kept here (`remote_thread_order`).
 * - Only the rows that changed are made again and sent to the windows; any other keeps its object.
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
    this.timer = setInterval(() => this.reconcile(), this.options.reconcileMs ?? RECONCILE_MS)
    this.timer.unref?.()
    const onProjects = (): void => this.localProjectsChanged()
    this.options.services.events.on('projects:updated', onProjects)
    this.offProjects = () => this.options.services.events.off('projects:updated', onProjects)
    this.reconcile()
  }

  close(): void {
    this.closed = true
    if (this.timer) clearInterval(this.timer)
    this.offProjects?.()
    for (const controller of this.running.values()) controller.abort()
    this.running.clear()
    for (const c of this.computersByNode.values()) {
      this.save(c)
      c.reader?.close()
    }
  }

  /** The computers that are listed, for tests and the device screens. */
  state(): Array<{
    node: NodeId
    online: boolean
    live: boolean
    threads: number
    error?: string
  }> {
    return [...this.computersByNode.values()].map((c) => ({
      node: c.node,
      // Whether it can be reached is its status (`options.online`), never a copy kept here.
      online: this.options.online(c.node),
      live: c.reader?.state === 'live',
      threads: c.threads.size,
      ...(errorOf(c) ? { error: errorOf(c) } : {})
    }))
  }

  live(node: string): boolean {
    return this.computersByNode.get(node as NodeId)?.reader?.state === 'live'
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
   * Reads the lists of `node` again now (a person pressed Retry), instead of when the wait between tries is over. Returns
   * its state after that; the lists that follow come as a push.
   */
  retry(node: NodeId): ComputerProjectList | undefined {
    const c = this.computersByNode.get(node)
    if (!c || this.closed || !this.options.enabled()) return undefined
    c.reader?.retry()
    if (c.listed && !c.matched) this.matchProjects(c)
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
      refused: refused(c),
      listed: c.listed,
      matched: c.matched,
      live: c.reader?.state === 'live',
      ...(errorOf(c) ? { error: errorOf(c) } : {})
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
    if (this.syncLists()) this.tell({ projects: true })
  }

  /** Why the lists of `node` cannot be read now (an error code), while they cannot. */
  lastError(node: NodeId): string | undefined {
    const c = this.computersByNode.get(node)
    return c && errorOf(c)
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
        sameAs: new Map(),
        similar: new Map(),
        matches: new Map(),
        membership: 0,
        seeded: new Set(),
        matchAgainAt: 0,
        listed: false,
        matched: false,
        listRevision: 0
      }
      this.computersByNode.set(ref.node, c)
      this.loadCopy(c)
    }
    c.name = ref.name
    return c
  }

  /** What the computer last sent, from disk, so its threads are listed before (and while) it is out of reach. */
  private loadCopy(c: Computer): void {
    try {
      const copy = this.options.store.copy(c.node, 'lists')
      const parsed: unknown = copy && JSON.parse(copy.data)
      const state = listsState(parsed)
      if (!state) return
      // Which projects were the same repository as this computer's, so a group does not come apart while the
      // other computer is out of reach. They are asked again when it is back.
      this.restoreMatches(c, (parsed as Json).matches)
      // The matches kept with it come back with it: once it is listed, it is ready.
      c.matched = true
      this.show(c, state, 'copy')
    } catch {
      // An unreadable copy is a computer with no rows yet.
    }
  }

  /** Takes the matches kept with a copy, for the projects this computer still has. */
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

  /** Looks at which computers there are: follows the lists of each, and forgets the ones that went. */
  reconcile(): void {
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
      this.follow(c)
      this.renameFurther(c)
      this.hearGroups(c)
    }
    this.noteLists()
  }

  /** Routing went off: nothing is merged, and nothing is followed. */
  private clear(): void {
    // The copies on disk go with it: nothing of another computer's threads is kept while the flag is off.
    if (!this.cleared) {
      this.cleared = true
      this.safely(() => this.options.store.dropCopies())
    }
    const gone = [...this.computersByNode.values()]
    if (!gone.length) return
    this.computersByNode.clear()
    const launchers = new Map<string, string>()
    for (const c of gone) this.release(c, launchers)
    this.tell({ threads: 'all', projects: true, activity: true })
    this.noteBotRows(launchers)
  }

  private forget(node: NodeId): void {
    const c = this.computersByNode.get(node)
    if (!c) return
    this.computersByNode.delete(node)
    const launchers = this.release(c)
    this.safely(() => this.options.store.dropComputer(node))
    this.tell({ threads: 'all', projects: true, activity: true })
    this.noteBotRows(launchers)
  }

  /** Stops following `c`, which is no longer listed; the bots' threads here that started its rows are told. */
  private release(c: Computer, launchers = new Map<string, string>()): Map<string, string> {
    if (c.saveTimer) clearTimeout(c.saveTimer)
    c.saveTimer = undefined
    c.reader?.close()
    this.safely(() => this.options.waiting?.(c.node, []))
    return this.botLaunchers(c, c.threads.keys(), launchers)
  }

  /** Follows the lists of `c` until it is forgotten; its rows are what its computer shows while the reader is live. */
  private follow(c: Computer): void {
    if (c.reader) return
    c.reader = this.options.client.follow(
      c.node,
      { kind: 'lists' },
      { apply: (batch, live) => this.take(c, batch, live), changed: () => this.readerChanged(c) }
    )
    this.readerChanged(c)
  }

  /** The reader of `c` moved on: its rows say whether the computer is offline or refused this one, and keep their place. */
  private readerChanged(c: Computer): void {
    if (this.closed || !c.reader || this.computersByNode.get(c.node) !== c) return
    this.logReader(c)
    this.syncHidden(c)
    const denied = refused(c)
    if (denied) {
      // Its Devices page is no longer this computer's to show, and a restart must not bring its threads back.
      c.devices = undefined
      if (c.saveTimer) clearTimeout(c.saveTimer)
      c.saveTimer = undefined
      this.safely(() => this.options.store.dropCopies(c.node))
    }
    const away = denied || c.reader.state === 'offline'
    if (away) this.save(c)
    const flags = rowFlags(c)
    const flagged = <T extends { offline?: true; notShared?: true }>(rows: Map<string, T>): boolean => {
      let changed = false
      for (const [id, row] of rows) {
        if ((row.offline === true) === flags.offline && (row.notShared === true) === flags.notShared) continue
        const { offline: _a, notShared: _b, ...rest } = row
        rows.set(id, { ...rest, ...(flags.offline ? { offline: true } : {}), ...(flags.notShared ? { notShared: true } : {}) } as T)
        changed = true
      }
      return changed
    }
    const threads = flagged(c.threads)
    const projects = flagged(c.projects)
    if (projects) c.listRevision = ++this.revision
    // What its threads are doing is not known while it is out of reach.
    const launchers = away ? this.botLaunchers(c, c.activity.keys()) : undefined
    const activity = away && c.activity.size > 0
    if (activity) c.activity = new Map()
    this.tell({ ...(threads ? { threads: 'all' } : {}), projects, activity })
    if (launchers) this.noteBotRows(launchers)
  }

  /** Says in the log why the lists of `c` cannot be read, once for each reason, and when they can again. */
  private logReader(c: Computer): void {
    const code = errorOf(c)
    if (code === c.logged || (!code && c.reader?.state !== 'live')) return
    if (code) console.warn('[lists] cannot read the lists of a computer', { node: c.node, code })
    else console.info('[lists] reading the lists of a computer again', { node: c.node, after: c.logged })
    c.logged = code
  }

  /** Whether `c`'s rows are hidden now (cut off for its version); the windows hear when that changes. */
  private hidden(c: Computer): boolean {
    return this.options.cutOff?.(c.node) === true
  }
  private syncHidden(c: Computer): void {
    const hidden = this.hidden(c)
    if (hidden === (c.hidden === true)) return
    c.hidden = hidden
    this.tell({ threads: 'all', projects: true, activity: true })
  }
  /** The computers whose rows are listed. */
  private shown(): Computer[] {
    const hidden = this.options.alternateRoutes?.(new Set(this.computersByNode.keys()))
    return [...this.computersByNode.values()].filter((c) => !hidden?.has(c.node) && !this.hidden(c))
  }

  // ------------------------------------------------------------------ rows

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

  /** How what `node` sends is named here. */
  private naming(node: NodeId): QualifyContext {
    return { node, self: this.options.self(), placeOf: (id) => placeOfComputer(this.options.services, id) }
  }

  /** A batch of the view of `c`. Throws when what it holds cannot be shown, and the whole state is asked for. */
  private take(c: Computer, batch: LiveBatch, live: boolean): void {
    // Nothing is made for a computer that left the list, and nothing while routing is off.
    if (this.closed || this.computersByNode.get(c.node) !== c || !this.options.enabled()) return
    const next = 'full' in batch ? listsState(batch.full) : c.held && applyLists(c.held, batch.changes)
    if (!next) throw new NetError('bad_request', 'Unreadable lists.')
    this.show(c, next, live ? 'live' : 'caught_up')
    c.saveTimer ??= setTimeout(() => this.save(c), this.options.saveMs ?? SAVE_MS)
    c.saveTimer.unref?.()
  }

  /**
   * Makes the rows that changed and tells the windows. `copy`: read from disk, which says nothing of what the threads
   * do. `caught_up`: the first batch after the view was not live, so its changes are not news. `live`: what just happened.
   */
  private show(c: Computer, next: ListsState, how: 'copy' | 'caught_up' | 'live'): void {
    const before = c.held
    const context: RowContext = { node: c.node, ...rowFlags(c) }
    this.loadPositions(c)

    // Projects first: a thread's group depends on which project of this computer its project matches.
    const projectsChanged = next.projects !== before?.projects && this.showProjects(c, next.projects, context, how !== 'copy')
    c.listed = true
    if ([...c.projects.values()].every((project) => project.repositoryOrigin !== undefined)) c.matched = true
    // Its model-list and Devices revisions go to the windows with its project list state, so they read its models again.
    // Only a live answer says what they are now; a kept copy says nothing of them.
    const revisionsChanged = how !== 'copy' && (next.models !== c.models || next.devices !== c.devices)
    if (revisionsChanged) {
      c.models = next.models
      c.devices = next.devices
    }
    if (projectsChanged || revisionsChanged) c.listRevision = ++this.revision

    if (how !== 'copy') {
      c.groupsSaid = next.groups
      this.hearGroups(c)
      if (how === 'caught_up' || next.waiting !== before?.waiting) this.safely(() => this.options.waiting?.(c.node, next.waiting ?? []))
    }

    // The rows that changed: an unchanged one is the same object as before (`applyLists`).
    const held = new Map(before?.threads.map((thread) => [thread.id, thread]))
    const changed = next.threads
      .filter((thread) => held.get(thread.id) !== thread)
      .map((thread) => ({ thread, qualified: this.qualify(c, thread) }))
    let groups: ReadonlyMap<string, string> | undefined
    const group = (qualified: Json): string =>
      groupKey((groups ??= this.groupKeys()), typeof qualified.projectId === 'string' ? qualified.projectId : undefined)
    const fresh = new Map<string, Array<{ id: string; updatedAt: string }>>()
    const front: Array<{ id: string; group: string }> = []
    for (const { thread, qualified } of changed) {
      if (thread.lineage) continue
      if (!c.positions.has(thread.id)) {
        const key = group(qualified)
        fresh.set(key, [...(fresh.get(key) ?? []), { id: thread.id, updatedAt: thread.updatedAt ?? '' }])
        continue
      }
      const was = held.get(thread.id)?.order
      const order = thread.order ?? 0
      if (how === 'copy' || was === undefined || order >= was) continue
      const others = next.threads.filter((other) => !other.lineage && other !== thread && other.projectId === thread.projectId)
      if (movedToFront(was, order, others.map((other) => other.order ?? 0))) front.push({ id: thread.id, group: group(qualified) })
    }
    if (fresh.size || front.length) {
      const placed: Array<[string, number]> = []
      const fixed = this.fixedByGroup(
        { node: c.node, ids: new Set([...fresh.values()].flat().map((row) => row.id)) },
        groups
      )
      for (const [id, order] of this.placeGroups(c, fresh, fixed)) {
        placed.push([id, order])
        c.seeded.add(id)
      }
      for (const { id, group } of front) {
        const others = (fixed.get(group) ?? []).filter((other) => other.id !== `${c.node}:${id}`)
        const order = frontOrder(others.map((other) => other.order))
        c.positions.set(id, order)
        placed.push([id, order])
        c.seeded.delete(id)
      }
      this.safely(() => this.options.store.setPositions(c.node, placed))
    }

    const told = new Set<string>()
    const launchers = new Map<string, string>()
    for (const { thread, qualified } of changed) {
      const row = this.withBot(threadRow(qualified, c.positions.get(thread.id) ?? thread.order ?? 0, context))
      const known = c.threads.get(row.id)
      if (known && sameRow(known, row)) continue
      // The bots whose rows came, went or changed here: each reads its threads again, with their statuses below.
      this.botLauncher(known, launchers)
      this.botLauncher(row, launchers)
      c.threads.set(row.id, row)
      told.add(row.id)
    }
    // Archived, or set to expire: no copy of it is kept, open here or not.
    const unkept = how === 'copy' ? [] : changed.filter(({ thread }) => !mayKeep(thread as unknown as Json))
    if (unkept.length)
      this.safely(() => {
        const copied = new Set(this.options.store.copiedThreads(c.node))
        for (const { thread } of unkept) if (copied.has(thread.id)) this.options.store.dropCopy(c.node, { thread: thread.id })
      })
    if (c.threads.size !== next.threads.length || how === 'caught_up') this.dropRows(c, next, how, told, launchers)

    // Statuses: the change of each thread's, and whether the window may be told as an event. What a copy says is the
    // last known state of the rows, not of the threads: no status comes from it.
    const activity = new Map<string, ThreadActivityState>()
    const marks = new Map<string, ListsMarks | undefined>()
    if (how !== 'copy')
      for (const thread of next.threads) {
        const state = activityOfStatus(thread.status)
        if (state) activity.set(qualifyId(c.node, thread.id), state)
        if (thread.marks) marks.set(qualifyId(c.node, thread.id), thread.marks)
      }
    const transitions: Transition[] = []
    for (const id of new Set([...c.activity.keys(), ...activity.keys()])) {
      const now = activity.get(id)
      if (c.activity.get(id) !== now) transitions.push({ id, state: now ?? 'idle', marks: marks.get(id) })
    }
    c.activity = activity
    c.held = next
    if (projectsChanged) this.regroupSeeded(groups)
    this.tell({
      ...(how === 'live' ? { threads: told } : told.size ? { threads: 'all' } : {}),
      projects: projectsChanged || revisionsChanged,
      activity: transitions.length > 0,
      transitions: how === 'live' ? transitions : []
    })
    this.botLaunchers(c, transitions.map((transition) => transition.id), launchers)
    this.noteBotRows(launchers)
    if (projectsChanged || this.now() >= c.matchAgainAt) this.matchProjects(c)
  }

  private hearGroups(c: Computer): void {
    const said = c.groupsSaid
    if (!said || said === c.groups) return
    this.safely(() => {
      if (this.options.groupsMoved?.(c.node)) c.groups = said
    })
  }

  private qualify(c: Computer, thread: ListsThread): Json {
    const event = qualifyRoutedEvent('threads.row', { thread }, this.naming(c.node))
    return (event as { thread: Json }).thread
  }

  /** Names the subagents of `c` on a further computer again: this computer may be paired with that one now, or no more. */
  private renameFurther(c: Computer): void {
    const told = new Set<string>()
    for (const thread of c.held?.threads ?? []) {
      const row = thread.runsOn && c.threads.get(qualifyId(c.node, thread.id))
      if (!row) continue
      const runsOn = runsOnRow(this.qualify(c, thread).runsOn)
      if (!runsOn || sameRow(row.runsOn ?? {}, runsOn)) continue
      c.threads.set(row.id, { ...row, runsOn })
      told.add(row.id)
    }
    if (told.size) this.tell({ threads: told })
  }

  /** Takes out the rows `next` no longer has, with their places and the copies kept of them. */
  private dropRows(
    c: Computer,
    next: ListsState,
    how: 'copy' | 'caught_up' | 'live',
    told: Set<string>,
    launchers: Map<string, string>
  ): void {
    const ids = new Set(next.threads.map((thread) => thread.id))
    const listed = new Set(next.threads.map((thread) => qualifyId(c.node, thread.id)))
    for (const [id, row] of c.threads) {
      if (listed.has(id)) continue
      this.botLauncher(row, launchers)
      c.threads.delete(id)
      told.add(id)
    }
    if (how === 'copy') return
    for (const id of [...c.positions.keys()])
      if (!ids.has(id)) {
        c.positions.delete(id)
        c.seeded.delete(id)
      }
    this.safely(() => {
      this.options.store.forgetPositions(c.node, ids)
      for (const thread of this.options.store.copiedThreads(c.node))
        if (!ids.has(thread)) this.options.store.dropCopy(c.node, { thread })
    })
  }

  /** The project rows of `c`; true when one changed, came or went. An unchanged row keeps its object. */
  private showProjects(c: Computer, rows: readonly ListsProject[], context: RowContext, live: boolean): boolean {
    const qualified = qualifyRoutedEvent('projects.updated', { projects: rows }, this.naming(c.node)) as { projects: Json[] }
    const projects = new Map<string, Project>()
    qualified.projects.forEach((raw, index) => {
      const id = String(raw.id)
      const order = REMOTE_PROJECT_ORDER_BASE + (typeof raw.order === 'number' ? raw.order : index)
      const row = projectRow(raw, order, context, c.sameAs.get(id), c.similar.get(id))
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
    const changed = !sameMap(c.projects, projects)
    c.projects = projects
    return changed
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

  /** Writes the copy of the lists of `c` kept for when it is offline, when they changed since the last one. */
  private save(c: Computer): void {
    if (!c.saveTimer) return
    clearTimeout(c.saveTimer)
    c.saveTimer = undefined
    // Only for a computer that is still listed and shares them, and never while routing is off.
    if (!c.held || refused(c) || this.computersByNode.get(c.node) !== c || !this.options.enabled()) return
    // What the threads do is not kept, nor a thread that goes away by itself: its computer may delete it meanwhile.
    const threads = c.held.threads
      .filter((thread) => !thread.expiresAt)
      .map(({ status: _status, marks: _marks, ...thread }) => thread)
    const projects = c.held.projects.map((project) => ({
      ...project,
      repositoryOrigin: c.projects.get(qualifyId(c.node, project.id))?.repositoryOrigin
    }))
    // The matches with this computer's projects go with it (project ids only), so the grouping survives a restart.
    const json = JSON.stringify({
      ...fitLists({ projects, threads }, REMOTE_COPY_MAX_BYTES),
      matches: { sameAs: [...c.sameAs], similar: [...c.similar] }
    })
    this.safely(() => this.options.store.saveCopy(c.node, 'lists', json))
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
    if (!agent || agent.subagent || !self || row.startedFrom?.node !== self || (!this.options.botOf && !this.options.launchedBotOf)) return row
    try {
      // The launcher's bot now, else the bot this computer recorded launching it (`launchedBotOf`).
      const remoteId = row.node ? parseQualifiedId(row.id)?.id : undefined
      const bot = this.options.botOf?.(agent.thread) ?? (remoteId ? this.options.launchedBotOf?.(row.node!, remoteId) : undefined)
      if (bot) row.startedByBot = { botId: bot.botId, name: bot.name, node: self }
    } catch {
      // Without its bot the row is listed as it came.
    }
    return row
  }

  /** The bot's thread here that started `row`, with the bot it names (`withBot`), added to `into` when a bot started it. */
  private botLauncher(row: Thread | undefined, into: Map<string, string>): void {
    const bot = row?.startedByBot?.node !== undefined ? row.startedByBot.botId : undefined
    const launcher = bot ? row?.startedFrom?.agent?.thread : undefined
    if (launcher && bot) into.set(launcher, bot)
  }

  /** The bots' threads here that started the rows `ids` of `c`, each with its bot. */
  private botLaunchers(c: Computer, ids: Iterable<string>, into = new Map<string, string>()): Map<string, string> {
    for (const id of ids) this.botLauncher(c.threads.get(id), into)
    return into
  }

  private noteBotRows(launchers: ReadonlyMap<string, string>): void {
    if (!launchers.size || !this.options.botRowsChanged) return
    try {
      this.options.botRowsChanged([...launchers].map(([launcherThreadId, botId]) => ({ launcherThreadId, botId })))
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
   * Tells the windows what changed. A row that changed goes as that row (`threads.row`). `all` (its computer came or
   * went, or caught up) goes as this computer's own list, to which each window's projection adds the rows of the other
   * computers (`projectEventFor`), as do the projects and the statuses.
   */
  private tell(what: { threads?: 'all' | ReadonlySet<string>; projects?: boolean; activity?: boolean; transitions?: readonly Transition[] }): void {
    if (this.closed) return
    // A changed project list state goes with the project rows (`projects.updated`), so a window takes both at once.
    const projects = this.syncLists() || what.projects === true
    const { services } = this.options
    if (what.threads === 'all' || (what.threads?.size ?? 0) > ROWS_MAX)
      this.push('threads.updated', { threads: services.threads.listAllThreads() })
    else if (what.threads) {
      for (const id of what.threads) {
        // Each row has a version of its own: a window that took one leaves out what is not newer (`threadRowAction`).
        const { version } = services.threads.listAllThreadsVersioned()
        const thread = this.row(id)
        this.push('threads.row', thread ? { thread, version } : { removed: id, version }, id)
      }
    }
    if (projects) this.push('projects.updated', { projects: services.projects.listProjects() })
    if (!what.activity) return
    // The events first, so a window sees each change as one before the snapshot makes it the state.
    for (const { id, state, marks } of what.transitions ?? [])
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
    if (byNode.size) this.tell({ threads: 'all' })
  }

  private setOrders(
    c: Computer,
    entries: Array<[string, number]>,
    push = true,
    byPerson = true
  ): void {
    for (const [id, order] of entries) {
      c.positions.set(id, order)
      // A row a person moved is never placed again.
      if (byPerson) c.seeded.delete(id)
      const key = `${c.node}:${id}`
      const row = c.threads.get(key)
      if (row) c.threads.set(key, { ...row, order })
    }
    this.safely(() => this.options.store.setPositions(c.node, entries))
    if (push) this.tell({ threads: 'all' })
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
      const row = refused(c) ? undefined : c.threads.get(key)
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
          if (refused(c)) {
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
    }
    this.regroupSeeded()
    if (changed) this.tell({ projects: true })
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
      const found = qualifyRoutedResult('projects.match', raw, this.naming(c.node))
      return {
        remote: isRecord(found) && typeof found.projectId === 'string' ? found.projectId : null,
        weak: isRecord(found) && found.weak === true,
        at: this.now()
      }
    } catch {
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

/** Whether the computer said no: it blocked this one, or turned sharing off. */
function refused(c: Computer): boolean {
  return c.reader?.state === 'refused' && DENIED.has(c.reader.error?.code ?? '')
}

/** Why the lists of `c` cannot be read now. A computer that is offline needs no other reason. */
function errorOf(c: Computer): string | undefined {
  const { state, error } = c.reader ?? {}
  return error && state !== 'live' && state !== 'offline' ? error.code : undefined
}

/** How the rows of `c` are marked: offline while the computer is, not shared once it refused this one. */
function rowFlags(c: Computer): { offline: boolean; notShared: boolean } {
  const notShared = refused(c)
  return { offline: !notShared && (!c.reader || c.reader.state === 'offline'), notShared }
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
