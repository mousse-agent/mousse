import type { ModelOverride } from '../../shared/providerInstances'
import { upgradeSelection } from '../../shared/modelSelection'
import type { PermissionMode } from '../../shared/permissionMode'
import { createErrorProvider } from '../../shared/errors'
import type { AgentAccessLevel } from '../../shared/settings'
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'fs'
import { basename, join } from 'path'
import { cacheSignature } from './FileSignature'
import { EventEmitter } from 'events'
import { v4 as uuidv4, v5 as uuidv5, validate as uuidValidate, version as uuidVersion } from 'uuid'
import type {
  Agent,
  ChatMessage,
  MousseAgentSessionSnapshot,
  NativeLlmContext,
  Project,
  QueuedMessage,
  SubagentWorkspaceBinding,
  Task,
  Thread,
  ThreadSetupFailure,
  ThreadData,
  ThreadLineage,
  ThreadListVersion,
  ThreadRunsOn,
  ThreadNativeHelper,
  ThreadSentFrom,
  ThreadStartedFrom
} from '../../shared/types'
import type { ThreadArchiveKept } from '../../shared/archiveBlockers'
import { isDefaultThreadName } from '../../shared/threadTitle'
import { visibleThreads } from '../../shared/threadLineage'
import { sweepOrphanQueueImages } from '../queue/queueImageFiles'
import type { ConsumedWrite, MessageQueue } from '../run/MessageQueue'
import { holdThreadDataMutationLock, withThreadDataMutationLock } from '../queue/ThreadExecutionLease'
import { backgroundSaveAt, finishAllBackgroundSaves, finishBackgroundSaveAt, registerBackgroundSave, unregisterBackgroundSave } from './backgroundSaves'
import type { ProjectManager } from './ProjectManager'
import { getMousseHomeDir } from './paths'
import { atomicWriteJsonSync, fsyncDirectorySync } from './AtomicFs'
import { ThreadGenerationStore } from './ThreadGenerationStore'
import { ThreadRecoveryService } from './ThreadRecoveryService'
import { ThreadStorageLayout } from './ThreadStorageLayout'
import { ThreadStorageMigration } from './ThreadStorageMigration'
import { ThreadTrashService, type LegacyTrashDiagnostic } from './ThreadTrashService'
import { ResourceLifecycleStore } from '../lifecycle/ResourceLifecycleStore'
import { currentLifecycleOperation, type TaskLifecycleRecord } from '../../shared/resourceLifecycle'
import { pullRequestSummaryFields, summaryOfLink, threadPullRequestsOf, withThreadPullRequest, type GitPullRequestInfo, type ThreadPullRequestLink } from '../../shared/pullRequests'
import type { ThreadGoal } from '../../shared/threadGoal'
import { registerThreadLifecycleGate, withThreadLifecyclePath, withThreadLifecyclePaths } from '../queue/ThreadLifecycleAdmission'
import { FileLockBusyError, withFileLock } from '../scheduled/fileLock'
import { DomainRpcError } from '../protocol/domainRegistry'
import { pathsEqual } from '../profiles/pathSafety'
import {
  legacyFingerprint,
  readJsonFile,
  readLegacyThreadData,
  sameFingerprint,
  hasUnsettledGenerations,
  settleLegacyGenerations,
  ThreadDataCorruptionError,
  validateArray,
  type FileStamp
} from './legacyThreadData'
import { sharedThreadDbClient, WORKER_BACKOFF_CODE } from './threadDb/threadDbClient'
import { INDEX_FILE } from './threadDb/threadIndex'
import type { MessageEstimate } from '../orchestrator/contextEstimate'
import { ThreadDbStore, type CacheRevision, type SaveStats, type ThreadDataChange } from './threadDb/threadDbStore'
import { THREAD_DB_FILE } from './threadDb/threadDbEngine'
import { stampOf as threadDbStampOf } from './threadDb/threadIndex'
import { publishStagedBlobs } from './threadDb/threadBlobs'
import { forEachYielding } from '../startup/startupTiming'
import { withArchivedAt } from '../../shared/archivedAt'

export { ThreadDataCorruptionError } from './legacyThreadData'

interface ThreadMeta {
  id: string
  name: string
  projectId?: string
  createdAt: string
  updatedAt: string
  modelOverride?: ModelOverride
  permissionMode?: PermissionMode
  /** `Thread.settingsRevision`. */
  settingsRevision?: number
  /** `Thread.firstSendPending`. */
  firstSendPending?: true
  lineage?: ThreadLineage
  /** The thread whose agent launched this one with `thread_create`; not a subagent relation. */
  createdByThreadId?: string
  /** See `Thread.startedByBot`. */
  startedByBot?: { botId: string; name: string; node?: string }
  answeredAs?: Thread['answeredAs']
  answeredAsJournaled?: true
  /** See `Thread.hidden`. */
  hidden?: true
  startedFrom?: ThreadStartedFrom
  /** See `Thread.sentFrom`. */
  sentFrom?: ThreadSentFrom
  /** See `Thread.runsOn`. */
  runsOn?: ThreadRunsOn
  /** See `Thread.native`: a native helper's mirror. */
  native?: ThreadNativeHelper
  /** See `Thread.localOnly`. Written only with the first `meta.json`. */
  localOnly?: true
  /** See `Thread.incognito`. Written only with the first `meta.json`, always with `localOnly`. */
  incognito?: true
  /** See `Thread.botOwned`. */
  botOwned?: true
  /** See `Thread.automationManager`. */
  automationManager?: true
  /** See `Thread.expiresAt`. */
  expiresAt?: string
  expiryStopsRun?: true
  /** See `Thread.accessCeiling`. */
  accessCeiling?: AgentAccessLevel
  workspaceBinding?: SubagentWorkspaceBinding
  scheduledJobId?: string
  /** Opt-in isolated git worktree. OFF by default; undefined treated as false. */
  worktreeEnabled?: boolean
  /** See `Thread.worktreeStartSha`. */
  worktreeStartSha?: string
  worktreeBaseBranch?: string
  pullRequest?: ThreadPullRequestLink
  /** See `Thread.goal`. */
  goal?: ThreadGoal
  order: number
  pinnedAt?: string
  archivedAt?: string
  /** Set once the user commits the first message (send/enqueue). */
  startedAt?: string
}

interface ActiveThreadState {
  id: string
}

const threadErrors = createErrorProvider({
  thread_worktree_locked: { category: 'conflict', retryable: false, message: 'Worktree mode can only be changed before the first message.' }
})

export interface ThreadSearchResult {
  threadId: string
  threadName: string
  projectId?: string
  projectName?: string
  matchType: 'thread' | 'project' | 'message'
  snippet?: string
  messageId?: string
  /** The thread is archived. */
  archived?: true
}

type ScoredSearchResult = ThreadSearchResult & { score: number }

interface SearchPlan {
  normalized: string
  projectNameById: Map<string, string>
  titles: ScoredSearchResult[]
  /** Threads that may match, in the order transcripts are read. */
  candidates: Thread[]
  /** The candidates whose transcripts a bounded scan reads. */
  scan: Thread[]
}

export interface MessagePageResult {
  messages: ChatMessage[]
  earlier?: { before: string; count: number }
  later?: { after: string; count: number }
  seq: number
  epoch: number
}

export type ThreadImportOutcome =
  | { status: 'imported'; messages: number }
  | { status: 'already' }
  | { status: 'failed'; reason: string }

export interface ThreadDataPatch {
  messages?: ChatMessage[]
  agents?: Agent[]
  tasks?: Task[]
  /** undefined preserves; null explicitly clears the durable context. */
  llmContext?: NativeLlmContext | null
  /** undefined preserves; null explicitly clears durable subagent sessions. */
  mousseAgentSessions?: MousseAgentSessionSnapshot[] | null
}

/** What `readSessionSnapshot` read for a session, and where: `isSessionSnapshotCurrent` says whether it still holds. */
export interface SessionSnapshot {
  threadId: string
  threadDir: string
  /** The thread's lifecycle record when it was read (generation, state, place); moving, archiving or deleting changes it. */
  lifecycle: string | undefined
  databaseStamp: string
  revision: CacheRevision
  data: ThreadData
  /** A fresh copy of its agents and tasks, for the thread's runtime. */
  work: { agents: Agent[]; tasks: Task[] }
}

function lifecycleIdentity(record: TaskLifecycleRecord | undefined): string | undefined {
  return record && JSON.stringify([record.generation, record.state, record.location])
}

/** How often a thread in `thread.db` rewrites `meta.json` just to move `updatedAt` (`touchAfterSave`). */
const META_TOUCH_INTERVAL_MS = 30_000
/** How long a project's list lock held by another process is waited for (`withProjectListLock`). */
const LIST_LOCK_WAIT_MS = 5_000

/**
 * Orders for rows in a new sequence that keep as many rows' orders as they can: the longest run of rows whose orders
 * already rise in the new sequence keeps them, and every other row gets an order between its kept neighbours, so moving
 * one thread changes one row. When a gap is too small to split, every row is numbered again from 0.
 */
export function ordersKeeping(orders: readonly number[]): number[] {
  const n = orders.length
  // The longest strictly rising run (patience sorting): `tails[k]` ends the best run of length k + 1.
  const tails: number[] = []
  const previous = new Array<number>(n).fill(-1)
  for (let index = 0; index < n; index += 1) {
    const order = orders[index]!
    if (!Number.isFinite(order)) continue
    let low = 0
    let high = tails.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (orders[tails[middle]!]! < order) low = middle + 1
      else high = middle
    }
    previous[index] = low > 0 ? tails[low - 1]! : -1
    tails[low] = index
  }
  const kept = new Array<boolean>(n).fill(false)
  for (let index = tails.length ? tails[tails.length - 1]! : -1; index >= 0; index = previous[index]!) kept[index] = true
  const renumbered = (): number[] => orders.map((_order, index) => index)
  if (!kept.some(Boolean)) return renumbered()
  const result = [...orders]
  let start = 0
  while (start < n) {
    if (kept[start]) { start += 1; continue }
    let end = start
    while (end < n && !kept[end]) end += 1
    // Rows start..end-1 move; they go between the kept rows around them.
    const below = start > 0 ? result[start - 1] : undefined
    const above = end < n ? result[end] : undefined
    const count = end - start
    for (let offset = 0; offset < count; offset += 1) {
      const value = below === undefined ? above! - count + offset
        : above === undefined ? below + 1 + offset
          : below + ((above - below) * (offset + 1)) / (count + 1)
      const floor = offset > 0 ? result[start + offset - 1]! : below
      if (!(floor === undefined || value > floor) || !(above === undefined || value < above)) return renumbered()
      result[start + offset] = value
    }
    start = end
  }
  return result
}

/** Runs `write`, and once more if the project's list lock was busy; a second busy list is thrown. */
function retryOnceWhenListBusy<T>(write: () => T): T {
  try {
    return write()
  } catch (error) {
    if (!(error instanceof ThreadListBusyError)) throw error
    return write()
  }
}

/**
 * Writes to a thread list's files (a project's list revision, the standalone index) made by any store of this process.
 * A store reuses what it checked of its lists in this stretch of work only while no other store wrote (`groupStale`).
 */
let processListWrites = 0

/**
 * The current synchronous stretch of work: the same object until the microtasks queued during it have run. List
 * caches are checked against the disk at most once in it, however many lookups it makes.
 */
let currentStretch: object | undefined
function workStretch(): object {
  if (!currentStretch) {
    const stretch = {}
    currentStretch = stretch
    queueMicrotask(() => {
      if (currentStretch === stretch) currentStretch = undefined
    })
  }
  return currentStretch
}

/** How long a changed standalone index entry may wait in memory before the file is written. */
const STANDALONE_INDEX_WRITE_MS = 1_000
/** Ids `getThread` found nowhere, kept while the lists are as they were; dropped whole past this many. */
const MISSING_THREADS_MAX = 1_000
/** `freshGroups` key of the standalone index file itself (group keys are '' and project ids). */
const STANDALONE_INDEX_KEY = ':index'
/** How often the search index is reconciled with every listed thread (also once after startup). */
const SEARCH_INDEX_RECONCILE_MS = 60 * 60 * 1000

/** What the host said about a pull request a link is made for. */
type PullRequestInfo = Partial<Pick<GitPullRequestInfo, 'title' | 'state' | 'isDraft'>>

/**
 * The thread's pull request list after its link is written: a new link joins it (or updates its entry), an unlink takes
 * the unlinked pull request out. A thread linked before the list was kept starts it from its old link.
 */
function linkedPullRequests(base: Thread, link: ThreadPullRequestLink | undefined, info: PullRequestInfo | undefined): Pick<Thread, 'pullRequests'> {
  const list = threadPullRequestsOf(base)
  if (link) return { pullRequests: withThreadPullRequest(list, { ...summaryOfLink(link), ...pullRequestSummaryFields(info ?? {}) }) }
  const unlinked = base.pullRequest?.url.toLowerCase()
  const kept = unlinked ? list.filter((entry) => entry.url.toLowerCase() !== unlinked) : list
  return { pullRequests: kept.length ? kept : undefined }
}

/** Refuses a conditional change of a thread's model or mode when its settings revision is no longer `ifRevision`. */
function refuseChangedRevision(thread: Thread, ifRevision: number): void {
  const revision = thread.settingsRevision ?? 0
  if (revision === ifRevision) return
  throw new DomainRpcError('thread_settings_changed', "This thread's model or permissions changed since it was read.", {
    threadId: thread.id,
    revision,
    ...(thread.modelOverride ? { modelOverride: thread.modelOverride } : {}),
    ...(thread.permissionMode ? { permissionMode: thread.permissionMode } : {})
  })
}

/** A project's list lock was not had in time (`LIST_LOCK_WAIT_MS`). Nothing was changed: the caller can try again. */
export class ThreadListBusyError extends Error {
  readonly code = 'thread_list_busy'
  constructor() {
    super('Thread list busy, try again.')
    this.name = 'ThreadListBusyError'
  }
}

/** Blocks for `ms`: the waits here are a few milliseconds, inside synchronous writes that cannot await. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Marks a thread exported back to JSON (`exportThreadToJson`); it is not imported again by itself. */
const EXPORTED_MARKER = 'thread-db-exported.json'

/** Import and create files a crashed process left behind; an hour old, so none belongs to an import still running. */
function removeAbandonedImports(threadDir: string): void {
  const cutoff = Date.now() - 60 * 60_000
  for (const name of readdirSync(threadDir)) {
    if (!/^thread\.db\.(import|create)-/.test(name)) continue
    try {
      if (statSync(join(threadDir, name)).mtimeMs < cutoff) rmSync(join(threadDir, name), { recursive: true, force: true })
    } catch {
      // Gone already.
    }
  }
}

export function executionThreadId(executionKey: string): string {
  if (!executionKey || executionKey.length > 1024) throw new Error('Invalid execution thread key')
  return uuidv5('mousse-execution-thread:' + executionKey, uuidv5.URL)
}

/** What `searchThreads` is asked to do for a caller that may see only part of the profile. */
export interface ThreadSearchOptions {
  /** Subagent threads fold under their parent (see `visibleThreads`). */
  hideSubagents?: boolean
  /** Only threads this accepts are searched, applied before the limit. */
  allow?: (thread: Thread) => boolean
  /** Match titles and project names only; no transcript is read. */
  titlesOnly?: boolean
  /** Read transcripts of at most this many threads (the most recently updated first). */
  maxMessageThreads?: number
  /** Archived threads are searched too; without it they are left out. */
  includeArchived?: boolean
  /**
   * One message match per thread (its first), so a word that many messages of one thread hold does not use up the
   * limit: for a caller that asks which threads match, not where (`searchThreadsAsync` only).
   */
  perThread?: boolean
}

/**
 * A thread's `meta.json`, with a reasoning level packed into its model (written before #490) moved into its own field,
 * and an archive time written as `settledAt` (before archived threads were called archived) read as `archivedAt`.
 */
function readThreadMeta<T extends { modelOverride?: ModelOverride; settingsRevision?: number }>(path: string): T {
  const meta = withArchivedAt(JSON.parse(readFileSync(path, 'utf-8')) as T)
  if (!meta || typeof meta !== 'object') return meta
  // A thread saved before the settings revision existed is at 0: said, so no reader has to guess it.
  const revised = typeof meta.settingsRevision === 'number' ? meta : { ...meta, settingsRevision: 0 }
  return revised.modelOverride ? { ...revised, modelOverride: upgradeSelection(revised.modelOverride) } : revised
}

export class ThreadDataStore extends EventEmitter {
  /**
   * The order of the first row of the user's other computers in a group (a project, or none), when there are
   * any. Set by the Bridge service while threads of other computers are merged into the lists. A thread of this
   * computer moved to the front of its group (or created in it) goes in front of those rows too.
   */
  remoteFloor?: (projectId: string | undefined) => number | undefined
  /**
   * Warm list cache. Invalidated on mutations; also keyed by project set so
   * opening/removing a project forces a rescan without an explicit invalidate call.
   */
  private listCache: Thread[] | null = null
  private listCacheProjectsKey: string | null = null
  private standaloneListCache: Thread[] | null = null
  private projectListCache = new Map<string, Thread[]>()
  private readonly storageLayout: ThreadStorageLayout
  private readonly storageMigration: ThreadStorageMigration
  readonly lifecycleStore: ResourceLifecycleStore
  private lifecycleMigrationDiagnostics: LegacyTrashDiagnostic[] = []

  constructor(private projectManager: ProjectManager, private readonly homeDir = getMousseHomeDir(), options: { allowLegacyProjectData?: boolean; profileId?: string } = {}) {
    super()
    this.storageLayout = new ThreadStorageLayout(homeDir, options.allowLegacyProjectData ?? true)
    this.storageMigration = new ThreadStorageMigration(this.storageLayout)
    this.lifecycleStore = new ResourceLifecycleStore({ profileId: options.profileId ?? 'default', profileHome: homeDir })
    registerThreadLifecycleGate(homeDir, this.lifecycleStore)
    this.refreshLegacyTrash()
  }

  refreshLegacyTrash(): LegacyTrashDiagnostic[] {
    const legacy = new ThreadTrashService(this.homeDir, { strictOwnedRoot: true }).inspectLegacy()
    const diagnostics = [...legacy.diagnostics]
    for (const record of legacy.records) {
      try {
        const managed = this.lifecycleStore.get(record.threadId)
        // A registered lifecycle record supersedes the immutable legacy index, including after restore or purge.
        if (managed?.locations.some((location) => pathsEqual(location, record.trashPath)) && pathsEqual(managed.originalLocation, record.originalPath)) continue
        this.lifecycleStore.adoptTrashedTask({ taskId: record.threadId, originalLocation: record.originalPath, location: record.trashPath })
      } catch (error) { diagnostics.push({ threadId: record.threadId, reason: (error as Error).message }) }
    }
    this.lifecycleMigrationDiagnostics = diagnostics
    return diagnostics.map((entry) => ({ ...entry }))
  }

  assertLifecycleMutationAvailable(): void {
    const diagnostics = this.refreshLegacyTrash()
    if (diagnostics.length) throw new Error(`Lifecycle migration is blocked: ${diagnostics.map((entry) => entry.reason).join('; ')}`)
  }

  /**
   * Threads kept in `thread.db` (`docs/thread-storage.md`). When on, new threads start in a database and older
   * threads are imported from their JSON files when they are first read. A thread that has a database always uses
   * it, whatever this says.
   */
  setSqliteStoreEnabled(enabled: boolean): void {
    this.sqliteOverride = enabled
  }

  sqliteStoreEnabled(): boolean {
    if (this.sqliteOverride !== undefined) return this.sqliteOverride
    const value = process.env.MOUSSE_SQLITE_THREAD_STORE
    return value === '1' || value === 'true'
  }

  private sqliteOverride?: boolean
  private threadDbStore?: ThreadDbStore

  /** Thread folders loaded whole, by the thread that owns them, for `setThreadsInUse`. */
  private readonly loadedDirs = new Map<string, string>()
  private threadsInUse?: (threadId: string) => boolean
  private threadDataClock?: () => number

  private threadDb(): ThreadDbStore {
    if (!this.threadDbStore) {
      this.threadDbStore = new ThreadDbStore(sharedThreadDbClient())
      if (this.threadDataClock) this.threadDbStore.now = this.threadDataClock
      this.threadDbStore.pinned = (dir) => {
        const id = this.loadedDirs.get(dir)
        return id !== undefined && Boolean(this.threadsInUse?.(id))
      }
    }
    return this.threadDbStore
  }

  /** The clock uses of cached threads are timed on (the idle sweep's), for `releaseIdleThreadData`. */
  setThreadDataClock(now: () => number): void {
    this.threadDataClock = now
    if (this.threadDbStore) this.threadDbStore.now = now
  }

  /** Says which threads a loaded session holds; the thread database cache keeps them past its byte cap. */
  setThreadsInUse(inUse: (threadId: string) => boolean): void {
    this.threadsInUse = inUse
  }

  /**
   * Whether saving `change` would write anything to a thread kept in thread.db (a dry run; nothing is written). A JSON
   * thread always reports true: it has no comparison to run.
   */
  threadDataUnsaved(id: string, change: ThreadDataChange): boolean {
    const threadDir = this.getThreadDir(id)
    // A timed save on its way is finished first: what it wrote is saved, and its lock is given back.
    finishBackgroundSaveAt(threadDir)
    if (!ThreadDbStore.usesDb(threadDir)) return true
    return this.threadDb().unsaved(threadDir, change)
  }

  /** Whether a thread kept in thread.db stores a model context (a JSON thread reports true). */
  threadDataHasContext(id: string): boolean {
    const threadDir = this.getThreadDir(id)
    if (!ThreadDbStore.usesDb(threadDir)) return true
    return this.threadDb().hasState(threadDir, 'context')
  }

  /** Drops what this process holds in memory of a thread kept in thread.db; the next use reads it again. */
  forgetThreadData(id: string): void {
    const threadDir = this.getThreadDir(id)
    finishBackgroundSaveAt(threadDir)
    this.loadedDirs.delete(threadDir)
    if (ThreadDbStore.usesDb(threadDir)) this.threadDb().forget(threadDir)
  }

  /** True when this process holds a thread kept in thread.db in memory (its next read needs no load). */
  isThreadDataWarm(id: string): boolean {
    const threadDir = this.getThreadDir(id)
    return Boolean(this.threadDbStore?.isWarm(threadDir))
  }

  /** Drops threads kept in thread.db that no session holds and nothing used for `idleMs` before `now`; returns how many. */
  releaseIdleThreadData(idleMs: number, now?: number): number {
    const store = this.threadDbStore
    if (!store) return 0
    const dropped = store.dropIdle(idleMs, now)
    for (const dir of dropped) this.loadedDirs.delete(dir)
    return dropped.length
  }

  /**
   * Each thread the thread database cache holds: its id when this store loaded it, the serialized size of its rows and
   * state (measured), and how long ago it was last used. For the profiler's per-thread breakdown.
   */
  threadDbCacheEntries(now = Date.now()): Array<{ threadId?: string; bytes: number; idleMs: number }> {
    const store = this.threadDbStore
    if (!store) return []
    return store.cacheEntries().map((entry) => {
      const threadId = this.loadedDirs.get(entry.dir)
      return { ...(threadId ? { threadId } : {}), bytes: entry.bytes, idleMs: Math.max(0, now - entry.usedAt) }
    })
  }

  /** Thread database cache size, for diagnostics and tests. */
  threadDbCacheStats(): { threads: number; bytes: number; coldLoads: number; stateReads: number } {
    const store = this.threadDbStore
    return store ? { ...store.cacheStats(), coldLoads: store.coldLoads, stateReads: store.stateReads } : { threads: 0, bytes: 0, coldLoads: 0, stateReads: 0 }
  }

  /** True when the thread keeps its history in `thread.db`. */
  usesThreadDb(id: string): boolean {
    return ThreadDbStore.usesDb(this.getThreadDir(id))
  }

  /**
   * A page of a thread's visible messages, read in the read worker without loading the thread: the newest, or those
   * just before or after a message. `undefined` when the cursor message is not in the thread. `seq`/`epoch` are
   * where `changesSince` continues from.
   */
  async readMessagePage(id: string, request: { before?: string; after?: string; limit: number; maxBytes: number; images?: boolean; imageBudget?: number }): Promise<MessagePageResult | undefined> {
    const page = await this.threadDb().client.call('page', this.getThreadDir(id), request)
    if (page.missing) return undefined
    return {
      messages: page.messages.map((payload) => JSON.parse(payload) as ChatMessage),
      ...(page.earlier ? { earlier: page.earlier } : {}),
      ...(page.later ? { later: page.later } : {}),
      seq: page.info.seq,
      epoch: page.info.epoch
    }
  }

  /**
   * The visible messages that changed since `seq`, oldest first, and the ids of those removed. `reset` means the
   * reader is too far behind (or the thread was renumbered) and starts again from a page.
   */
  async readMessageChanges(id: string, seq: number, epoch?: number): Promise<{ seq: number; epoch: number; reset: boolean; messages: ChatMessage[]; removed: string[] }> {
    const changes = await this.threadDb().client.call('messageChanges', this.getThreadDir(id), seq, epoch)
    return {
      seq: changes.info.seq,
      epoch: changes.info.epoch,
      reset: changes.reset,
      messages: changes.messages.map((row) => JSON.parse(row.payload) as ChatMessage),
      removed: changes.removed
    }
  }

  /** One message whole, images included, read without loading the thread. */
  async readMessage(id: string, messageId: string): Promise<ChatMessage | undefined> {
    const payload = await this.threadDb().client.call('messageById', this.getThreadDir(id), messageId)
    return payload === undefined ? undefined : (JSON.parse(payload) as ChatMessage)
  }

  /**
   * What the context gauge measures, read in the read worker without loading the thread or keeping it: the model
   * context's header with no messages, the estimate of each of its active messages (`estimates`, made in the worker
   * so this loop only sums them), and as `messages` only the newest message that reports the tokens its turn used.
   * Undefined for a JSON thread or one with no model context, which the gauge estimates from the whole transcript
   * instead.
   */
  async readGaugeData(id: string): Promise<{ messages: ChatMessage[]; llmContext: NonNullable<ThreadData['llmContext']>; estimates: MessageEstimate[] } | undefined> {
    const threadDir = this.getThreadDir(id)
    if (!ThreadDbStore.usesDb(threadDir)) return undefined
    const gauge = await this.threadDb().client.call('gauge', threadDir)
    if (gauge.context === undefined) return undefined
    const { $retired: _retired, ...header } = JSON.parse(gauge.context) as Record<string, unknown>
    const llmContext = { ...header, messages: [], activeStartIndex: 0 } as unknown as NonNullable<ThreadData['llmContext']>
    return { messages: gauge.latest === undefined ? [] : [JSON.parse(gauge.latest) as ChatMessage], llmContext, estimates: gauge.estimates }
  }

  /**
   * How many times this process saved the thread's database. Read from memory: a caller that read a page off the event
   * loop compares two counts to learn whether this process changed the thread since, without loading it.
   */
  threadDbSaveCount(id: string): number {
    return this.threadDb().saveCount(this.getThreadDir(id))
  }

  /** The thread database's change sequence and epoch, or undefined for a JSON thread. */
  threadDbPosition(id: string): { seq: number; epoch: number } | undefined {
    const dir = this.getThreadDir(id)
    if (!ThreadDbStore.usesDb(dir)) return undefined
    const info = this.threadDb().info(dir)
    return { seq: info.seq, epoch: info.epoch }
  }

  /** How many transcript messages a thread folder holds, without loading them. */
  private messageCountAt(threadDir: string): number {
    if (ThreadDbStore.usesDb(threadDir)) return this.threadDb().messageCount(threadDir)
    return this.readJsonFile<unknown[]>(join(threadDir, 'messages.json'), []).length
  }

  /**
   * Closes this process's connections to a thread's database (checkpointing it) before its folder is moved or purged,
   * and forgets what it held. Nothing to do for a JSON thread.
   */
  quiesceThreadStorage(location: string): void {
    if (!existsSync(join(location, THREAD_DB_FILE))) return
    this.threadDb().client.quiesce(location)
    this.threadDb().forget(location)
  }

  /** Closes every connection this process holds to thread databases (before folders move or are purged). */
  quiesceAllThreadStorage(): void {
    const store = this.threadDbStore
    if (!store) return
    // What each thread holds in memory stays valid: every use checks the database's identity and sequence first.
    store.client.callSync('closeAll')
  }

  /** Writes back and closes the thread databases at shutdown; the next use opens them again. */
  closeThreadStorage(): void {
    this.stopBackgroundImport()
    this.flushMetaTouches()
    this.flushStandaloneIndex()
    this.stopSearchIndexSweep()
    const store = this.threadDbStore
    if (!store) return
    try { store.client.callSync('closeAll') } catch { /* the workers may be gone */ }
    store.forgetAll()
  }

  /**
   * Closes the search index after `closeThreadStorage`, once the index has the final notices that call sent. Nothing
   * in the profile's folder stays open after this.
   */
  async closeSearchIndex(): Promise<void> {
    await this.threadDbStore?.client.closeIndex()
  }

  private readonly importState = new Map<string, { running?: Promise<ThreadImportOutcome>; failures: number; retryAt: number }>()

  /** Starts an import of a JSON thread in the background, unless one ran or failed recently. */
  private scheduleImport(id: string): void {
    if (!this.sqliteStoreEnabled()) return
    const state = this.importState.get(id)
    // A thread exported for an older version stays on JSON until someone imports it on purpose.
    if (existsSync(join(this.getThreadDir(id), EXPORTED_MARKER))) return
    if (state?.running || (state && Date.now() < state.retryAt)) return
    // Never inside the read that noticed it: that read may hold the thread's lock.
    this.importState.set(id, { failures: state?.failures ?? 0, retryAt: Date.now() + 1_000 })
    setImmediate(() => { void this.importThreadStorage(id).catch(() => undefined) })
  }

  /**
   * Moves a JSON thread into `thread.db`: the read worker builds the database from the files and checks every row
   * against them; then, under the thread's lock, the files are checked unchanged and the database is published
   * (never over an existing one). The JSON files stay as they were, as a frozen backup. A failure leaves the thread
   * on JSON, writes the reason to `thread-db-import-error.json` and is retried later.
   */
  importThreadStorage(id: string): Promise<ThreadImportOutcome> {
    const state = this.importState.get(id) ?? { failures: 0, retryAt: 0 }
    if (state.running) return state.running
    this.importState.set(id, state)
    const running = this.runImport(id).then(
      (outcome) => {
        state.running = undefined
        if (outcome.status === 'failed') {
          state.failures += 1
          state.retryAt = Date.now() + Math.min(60 * 60_000, 60_000 * 2 ** Math.min(state.failures, 6))
        } else {
          state.failures = 0
        }
        return outcome
      },
      (error: unknown) => {
        state.running = undefined
        throw error
      }
    )
    state.running = running
    return running
  }

  private async runImport(id: string): Promise<ThreadImportOutcome> {
    const threadDir = this.getThreadDir(id)
    const errorPath = join(threadDir, 'thread-db-import-error.json')
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (ThreadDbStore.usesDb(threadDir)) return { status: 'already' }
        const fingerprint: FileStamp[] = withThreadDataMutationLock(threadDir, () => {
          removeAbandonedImports(threadDir)
          this.settleGenerations(threadDir, id)
          return legacyFingerprint(threadDir)
        })
        const tmpName = `${THREAD_DB_FILE}.import-${process.pid}-${uuidv4()}`
        const built = await this.threadDb().client.callImport('build', threadDir, { tmpName, fingerprint })
        if (!built.ok) continue
        const published = withThreadDataMutationLock(threadDir, () => {
          const tmp = join(threadDir, tmpName)
          try {
            if (ThreadDbStore.usesDb(threadDir)) return 'already' as const
            if (!sameFingerprint(legacyFingerprint(threadDir), fingerprint)) return 'stale' as const
            // The import's blobs first, then the database that refers to them.
            publishStagedBlobs(threadDir, `${tmp}.stage`)
            linkSync(tmp, join(threadDir, THREAD_DB_FILE))
            fsyncDirectorySync(threadDir)
            return 'published' as const
          } finally {
            rmSync(tmp, { force: true })
            rmSync(`${tmp}.stage`, { recursive: true, force: true })
          }
        })
        if (published === 'stale') continue
        rmSync(errorPath, { force: true })
        rmSync(join(threadDir, EXPORTED_MARKER), { force: true })
        if (published === 'already') return { status: 'already' }
        this.noteIndexChange(id, threadDir)
        this.emit('thread-storage-imported', { id, messages: built.messages })
        return { status: 'imported', messages: built.messages }
      }
      throw new Error('The thread kept changing while it was imported')
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      try {
        atomicWriteJsonSync(errorPath, { failedAt: new Date().toISOString(), reason })
      } catch {
        // The folder may be gone (trashed meanwhile); the log line below still says why.
      }
      console.warn('thread storage import failed; the thread keeps using its JSON files', { threadId: id, reason })
      this.emit('thread-storage-import-failed', { id, reason })
      return { status: 'failed', reason }
    }
  }

  private readonly settledDirs = new Set<string>()

  /**
   * Ends a thread's use of the transactional store of earlier builds before anything reads or writes its JSON files
   * (`settleLegacyGenerations`), under the thread's lock. One stat when there is nothing to settle.
   */
  private settleGenerations(threadDir: string, id: string): void {
    if (this.settledDirs.has(threadDir)) return
    if (!existsSync(join(threadDir, 'manifest.json')) && (!existsSync(join(threadDir, 'generations')) || !hasUnsettledGenerations(threadDir))) {
      // Settled, or never used the transactional store; the folder is checked again only if a generation appears.
      if (existsSync(join(threadDir, 'generations'))) this.settledDirs.add(threadDir)
      return
    }
    withThreadDataMutationLock(threadDir, () => {
      const outcome = settleLegacyGenerations(threadDir, (data) => this.writeJsonFiles(threadDir, { ...data, messageQueue: [] }))
      if (outcome.kept === 'none') return
      fsyncDirectorySync(threadDir)
      if (outcome.ambiguous) {
        console.warn('thread files and generation differed and their times could not tell which was newer', { threadId: id, kept: outcome.kept, setAside: outcome.backup })
      }
    })
  }

  private backgroundImport?: { stopped: boolean }

  /**
   * Imports every listed thread that is still on JSON files, one at a time in the background, starting after
   * `delayMs`. Each import runs in a worker of its own. A thread whose import failed is tried again when its back-off
   * ends, in a later pass; the passes stop when no thread is waiting for one.
   */
  startBackgroundImport(options: { delayMs?: number; pauseMs?: number; recheckMs?: number } = {}): void {
    if (this.backgroundImport || !this.sqliteStoreEnabled()) return
    const run = { stopped: false }
    this.backgroundImport = run
    const pause = (ms: number) => new Promise<void>((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.() })
    const active = () => !run.stopped && this.sqliteStoreEnabled()
    void (async () => {
      await pause(options.delayMs ?? 10_000)
      while (active()) {
        let nextRetry = Number.POSITIVE_INFINITY
        for (const thread of this.listAllThreads()) {
          if (!active()) break
          let threadDir: string
          try { threadDir = this.listedThreadDir(thread.id) } catch { continue }
          if (ThreadDbStore.usesDb(threadDir) || existsSync(join(threadDir, EXPORTED_MARKER))) continue
          const state = this.importState.get(thread.id)
          if (state?.running) {
            // An import a read started: wait for it, so a failure is still retried by this pass.
            await state.running.catch(() => undefined)
            const after = this.importState.get(thread.id)
            if (after && after.failures > 0 && !ThreadDbStore.usesDb(threadDir)) nextRetry = Math.min(nextRetry, after.retryAt)
            continue
          }
          if (state && Date.now() < state.retryAt) {
            if (state.failures > 0) nextRetry = Math.min(nextRetry, state.retryAt)
            continue
          }
          await this.importThreadStorage(thread.id).catch(() => undefined)
          const after = this.importState.get(thread.id)
          if (after && after.failures > 0) nextRetry = Math.min(nextRetry, after.retryAt)
          await pause(options.pauseMs ?? 50)
        }
        if (!Number.isFinite(nextRetry)) break
        // Woken at least every `recheckMs`, so a back-off cut short is not overslept.
        await pause(Math.min(Math.max(nextRetry - Date.now(), options.pauseMs ?? 50), options.recheckMs ?? 60_000))
      }
      if (this.backgroundImport === run) this.backgroundImport = undefined
    })()
  }

  stopBackgroundImport(): void {
    if (this.backgroundImport) this.backgroundImport.stopped = true
    this.backgroundImport = undefined
  }

  /** How many listed threads use thread.db, are still on JSON, or failed to import (with the reason). */
  threadStorageStatus(): { database: number; json: number; failed: Array<{ threadId: string; reason: string }> } {
    const status = { database: 0, json: 0, failed: [] as Array<{ threadId: string; reason: string }> }
    for (const thread of this.listAllThreads()) {
      let threadDir: string
      try { threadDir = this.listedThreadDir(thread.id) } catch { continue }
      if (ThreadDbStore.usesDb(threadDir)) { status.database += 1; continue }
      status.json += 1
      const error = readJsonFile<{ reason?: string } | undefined>(join(threadDir, 'thread-db-import-error.json'), undefined)
      if (error?.reason) status.failed.push({ threadId: thread.id, reason: error.reason })
    }
    return status
  }

  private readonly downgradeChecked = new Set<string>()

  /**
   * An older build that ran after the import wrote only the JSON files. Those writes are not merged (they could bring
   * back messages removed on purpose): the changed files are kept under `legacy-json/after-downgrade-<time>/` and
   * reported, and the database stays the thread's record.
   */
  private checkForDowngradeWrites(threadDir: string, id: string): void {
    if (this.downgradeChecked.has(threadDir)) return
    this.downgradeChecked.add(threadDir)
    try {
      const recorded = this.threadDb().client.callSync('getInfoValue', threadDir, 'jsonFingerprint')
      if (!recorded) return
      const current = legacyFingerprint(threadDir)
      if (sameFingerprint(current, JSON.parse(recorded) as FileStamp[])) return
      const target = join(threadDir, 'legacy-json', `after-downgrade-${new Date().toISOString().replace(/[:.]/g, '-')}`)
      mkdirSync(target, { recursive: true })
      for (const stamp of current) {
        if (!stamp.exists || stamp.file.includes('/') || stamp.file.includes('\\')) continue
        copyFileSync(join(threadDir, stamp.file), join(target, stamp.file))
      }
      withThreadDataMutationLock(threadDir, () => {
        this.threadDb().save(threadDir, {}, { jsonFingerprint: JSON.stringify(current) })
      })
      console.warn('an older Mousse wrote this thread after it moved to thread.db; those writes are kept, not merged', { threadId: id, keptIn: target })
      this.emit('thread-storage-downgrade-writes', { id, keptIn: target })
    } catch (error) {
      console.warn('could not check a thread for writes by an older Mousse', { threadId: id, error: error instanceof Error ? error.message : String(error) })
    }
  }

  /**
   * Writes a thread in `thread.db` back as the JSON files older builds read, for going back to one: the flat files
   * and `conversation-state.json`, the generation pointer set aside so either store mode reads them, then the
   * database renamed aside last. A crash before that rename leaves the database in charge, and exporting again
   * repeats the export.
   */
  exportThreadToJson(id: string): { exported: boolean; databaseKeptAs?: string } {
    const threadDir = this.getThreadDir(id)
    return withThreadDataMutationLock(threadDir, () => {
      if (!ThreadDbStore.usesDb(threadDir)) return { exported: false }
      const data = this.threadDb().load(threadDir)
      this.writeJsonFiles(threadDir, { ...data, messageQueue: undefined }, { conversationState: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const manifest = join(threadDir, 'manifest.json')
      if (existsSync(manifest)) renameSync(manifest, `${manifest}.before-export-${stamp}`)
      this.quiesceThreadStorage(threadDir)
      if (existsSync(join(threadDir, `${THREAD_DB_FILE}-wal`))) {
        throw new Error('The thread database is still open in another process; try again when it is idle')
      }
      const kept = join(threadDir, `${THREAD_DB_FILE}.exported-${stamp}`)
      atomicWriteJsonSync(join(threadDir, EXPORTED_MARKER), { exportedAt: new Date().toISOString(), database: kept })
      renameSync(join(threadDir, THREAD_DB_FILE), kept)
      fsyncDirectorySync(threadDir)
      this.downgradeChecked.delete(threadDir)
      return { exported: true, databaseKeptAs: kept }
    })
  }

  private projectsCacheKey(): string {
    return this.projectManager
      .listProjects()
      .map((project) => `${project.id}\0${project.path}`)
      .join('\n')
  }

  private invalidateListCache(): void {
    this.groupSignatures.clear()
    this.dirCache.clear()
    this.listCache = null
    this.listCacheProjectsKey = null
    this.standaloneListCache = null
    this.projectListCache.clear()
    this.listedById = undefined
    this.missingThreads.clear()
  }

  /**
   * Every listed thread by id, built from the cached groups when first needed after they changed, so a lookup
   * (`peekThread`, `getThread`) costs the same with ten threads or a thousand.
   */
  private listedById?: Map<string, Thread>

  private listedThread(id: string): Thread | undefined {
    if (!this.listedById) {
      const byId = new Map<string, Thread>()
      for (const threads of this.projectListCache.values()) for (const thread of threads) byId.set(thread.id, thread)
      if (this.standaloneListCache) for (const thread of this.standaloneListCache) byId.set(thread.id, thread)
      this.listedById = byId
    }
    return this.listedById.get(id)
  }

  /** A write this store made to a list's files: what it checked this stretch still holds; other stores re-check. */
  private ownListWrites = 0
  private noteListWrite(): void {
    processListWrites += 1
    this.ownListWrites += 1
  }

  /** Groups found unchanged on disk in this stretch of work, while no other store of the process wrote a list. */
  private readonly freshGroups = new Set<string>()
  private freshFor?: { stretch: object; othersWrites: number }

  /** Whether what was checked in this stretch still holds; starts a new check when not. */
  private checkedThisStretch(): Set<string> {
    const stretch = workStretch()
    const othersWrites = processListWrites - this.ownListWrites
    if (this.freshFor?.stretch !== stretch || this.freshFor.othersWrites !== othersWrites) {
      this.freshGroups.clear()
      this.freshFor = { stretch, othersWrites }
    }
    return this.freshGroups
  }

  /**
   * Adds a thread this store just created to the warm lists of its group, so the listing that follows a
   * create (every client is sent the whole list) is rebuilt from memory instead of reading every thread's
   * `meta.json` and lifecycle record again. A group that is not cached yet is read from disk as before.
   */
  private addToListCaches(thread: Thread): void {
    this.listCache = null
    this.missingThreads.delete(thread.id)
    if (!this.isLifecycleVisible(thread.id)) {
      this.dropGroupCache(thread.projectId)
      return
    }
    const row = { ...thread }
    const withThread = (threads: Thread[]): Thread[] =>
      this.sortThreads([...threads.filter((entry) => entry.id !== thread.id), row])
    // A project's list was kept in step, or dropped, inside its lock by the write that made the thread
    // (`projectListWrite`); a group not cached is read from disk next time.
    if (!thread.projectId) {
      if (this.standaloneListCache) {
        this.standaloneListCache = withThread(this.standaloneListCache)
        this.listedById?.set(row.id, row)
      }
    } else {
      const cached = this.projectListCache.get(thread.projectId)
      if (cached) {
        this.projectListCache.set(thread.projectId, withThread(cached))
        this.listedById?.set(row.id, row)
      }
    }
  }

  /**
   * What a group's files looked like when its list was read. Standalone threads: the index. A project: its thread
   * folder (a thread folder added, moved away or deleted changes it) and the project's list revision, a token every
   * change to the project's thread metadata replaces under the project's list lock (`projectListWrite`), in this
   * process or another. A cached group is reused only while both are unchanged; correctness rests on the lock and the
   * token, the folder is an extra check. A hand edit of one `meta.json` changes neither and shows when the list is
   * next read from disk.
   *
   * A revision is written `pending:<id>` before the metadata write and `done:<id>` after it. A revision that is
   * pending (a writer that stopped between the two) or cannot be read gives no signature, so no process reuses that
   * project's list until a write finishes cleanly; a write that cannot mark its revision pending fails before it
   * changes anything.
   */
  private readonly groupSignatures = new Map<string, string>()
  /** Projects whose list lock this store holds (`projectListWrite`): a nested write is part of the outer one. */
  private readonly heldProjectLocks = new Set<string>()

  private listRevisionPath(projectId: string): string {
    return join(this.homeDir, 'thread-list-revisions', `${basename(this.storageLayout.repositoryRoot(projectId))}.rev`)
  }

  private listLockPath(projectId: string): string {
    return join(this.homeDir, 'thread-list-revisions', `${basename(this.storageLayout.repositoryRoot(projectId))}.lock`)
  }

  /** The project's revision as written: `'-'` when there is none yet, undefined when it cannot be read. */
  private readRevisionToken(projectId: string): string | undefined {
    try {
      return readFileSync(this.listRevisionPath(projectId), 'utf8')
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? '-' : undefined
    }
  }

  /** A file's or folder's `cacheSignature`; `'-'` when it does not exist, undefined when its stats can't be trusted. */
  private stamp(path: string): string | undefined {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false })
    return stat ? cacheSignature(stat) : '-'
  }

  /** Undefined on a file system whose stats cannot be trusted to change (`cacheSignature`): the group is read every time. */
  private groupSignature(projectId?: string): string | undefined {
    if (!projectId) return this.stamp(join(this.homeDir, 'threads-index.json'))
    const folder = this.stamp(this.storageLayout.repositoryRoot(projectId))
    if (folder === undefined) return undefined
    const revision = this.readRevisionToken(projectId)
    if (revision === undefined || (revision !== '-' && !revision.startsWith('done:'))) return undefined
    return `${folder}|${revision}`
  }

  /**
   * Replaces a project's list revision with `<phase>:<id>` and returns it. Throws when it cannot, after a few tries
   * for a reader holding the file open (a Windows sharing violation).
   */
  private publishListRevision(projectId: string, phase: 'pending' | 'done'): string {
    const path = this.listRevisionPath(projectId)
    let lastError: unknown
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        mkdirSync(join(this.homeDir, 'thread-list-revisions'), { recursive: true })
        const content = `${phase}:${uuidv4()}`
        writeFileSync(path, content)
        this.noteListWrite()
        return content
      } catch (error) {
        lastError = error
        const code = (error as NodeJS.ErrnoException)?.code
        if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') break
        sleepSync(20 * (attempt + 1))
      }
    }
    throw new Error(`The thread list revision ${path} could not be written: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
  }

  /**
   * The project's list lock, across processes (`withFileLock`). It is the innermost lock: every lifecycle gate a
   * write under it needs is taken before it (`withLifecycleGates`, `withPathGates`; those gates are re-entrant in a
   * process, so the writes under it only re-enter them), and it is held only for synchronous file writes, never across
   * an await. Nothing under it waits on, or fails for, another lock. Another process holding it is waited for, a few
   * milliseconds at a time, for up to LIST_LOCK_WAIT_MS; then `ThreadListBusyError`, with nothing changed.
   */
  private withProjectListLock<T>(projectId: string, fn: () => T): T {
    const path = this.listLockPath(projectId)
    mkdirSync(join(this.homeDir, 'thread-list-revisions'), { recursive: true })
    const deadline = Date.now() + LIST_LOCK_WAIT_MS
    for (;;) {
      let started = false
      try {
        return withFileLock(path, () => {
          started = true
          return fn()
        })
      } catch (error) {
        if (started || !(error instanceof FileLockBusyError)) throw error
        if (Date.now() >= deadline) throw new ThreadListBusyError()
        sleepSync(5 + Math.floor(Math.random() * 10))
      }
    }
  }

  /** Takes these lifecycle gates by task id (re-entrant in a process), one after another, then runs `fn` under them. */
  private withLifecycleGates<T>(taskIds: readonly string[], fn: () => T): T {
    return this.lifecycleStore.withGates(taskIds, fn)
  }

  /** Takes the lifecycle admission of each path for a write (the gates its own write takes), in one loop, then runs `fn`. */
  private withPathGates<T>(paths: readonly string[], fn: () => T): T {
    return withThreadLifecyclePaths(paths, 'write', fn)
  }

  /** A task and its owners, the outermost owner first, as lifecycle records name them. */
  private lifecycleChain(taskId: string | undefined): string[] {
    const ids: string[] = []
    const seen = new Set<string>()
    for (let id = taskId; id && !seen.has(id); id = this.lifecycleStore.get(id)?.parentTaskId) {
      seen.add(id)
      ids.unshift(id)
    }
    return ids
  }

  /**
   * One change to a project's thread metadata (a create, rename, pin, archive, reorder, trash or restore), under the
   * project's list lock:
   * 1. the revision is read; when it is not the one this store last saw for the project (or the store has no list of
   *    it), the cached list is dropped and `write` is told so (`cacheTrusted` false);
   * 2. the revision is marked pending, `write` runs, and the revision is marked done with a new id;
   * 3. only then is this store's signature for the project moved to the new revision, if its list was trusted
   *    throughout. Another store of this process writing inside the same lock (it is re-entrant per process) shows as a
   *    revision that is no longer this write's pending one, and the list is dropped too. A write that adds or removes
   *    no thread folder (`changesFolder` unset) must also find the project's folder as it was before it: a trash or
   *    restore another process made meanwhile moved a folder outside this lock, and the list is dropped.
   */
  private projectListWrite<T>(
    projectId: string,
    write: (cacheTrusted: boolean) => T,
    options: { repair?: boolean; changesFolder?: boolean } = {}
  ): T {
    if (this.heldProjectLocks.has(projectId)) return write(this.projectListCache.has(projectId))
    return this.withProjectListLock(projectId, () => {
      // Trusted only while nothing changed since this store's list was read: the same revision, and the same folder.
      // Every change to the project's folder (a create's `mkdir`, a discard's removal) is made under this lock.
      const current = this.groupSignature(projectId)
      const recorded = this.groupSignatures.get(projectId)
      let trusted = current !== undefined && recorded !== undefined && this.projectListCache.has(projectId) && current === recorded
      if (!trusted) this.dropGroupCache(projectId)
      let pending: string | undefined
      try {
        pending = this.publishListRevision(projectId, 'pending')
      } catch (error) {
        // A repair made while reading a list goes ahead without it; that read is not reused.
        this.dropGroupCache(projectId)
        if (!options.repair) throw error
        trusted = false
      }
      this.heldProjectLocks.add(projectId)
      let result: T
      try {
        result = write(trusted)
      } finally {
        this.heldProjectLocks.delete(projectId)
      }
      const folderAfterWrite = this.stamp(this.storageLayout.repositoryRoot(projectId))
      if (pending === undefined || this.readRevisionToken(projectId) !== pending) trusted = false
      if (!options.changesFolder && folderAfterWrite !== current?.split('|')[0]) trusted = false
      let done: string
      try {
        done = this.publishListRevision(projectId, 'done')
      } catch {
        // The revision stays pending: no process reuses this project's list until a later write finishes.
        this.dropGroupCache(projectId)
        return result
      }
      // Recorded only if, after publishing, the revision is this write's and the folder is as this write left it.
      const signature = trusted ? this.groupSignature(projectId) : undefined
      if (signature !== undefined && signature === `${folderAfterWrite}|${done}`) this.groupSignatures.set(projectId, signature)
      else this.dropGroupCache(projectId)
      return result
    })
  }

  /**
   * Writes a thread's `meta.json` as `change` makes it from the thread as it is now. A project thread is written under
   * its project's list lock: from `known` while this store's list of the project is trusted, else from its `meta.json`
   * read again under the lock, so a change another process made since `known` was read (a mode, a rename) is kept and
   * the settings revision moves on from the one on disk. A standalone thread is written from `known`, as before.
   */
  private writeThreadMeta<T extends Thread>(known: T, change: (base: T, cacheTrusted: boolean) => T): T {
    const threadDir = this.getThreadDir(known.id)
    const path = join(threadDir, 'meta.json')
    // A save's `updatedAt` that `touchAfterSave` held back from the file is newer than the file's: this write keeps it,
    // so the thread's time never moves back in the file or in the lists patched from the result.
    const keepHeldTime = (updated: T): T => {
      const held = this.pendingMetaTouch.get(threadDir)
      return held && held > updated.updatedAt ? { ...updated, updatedAt: held } : updated
    }
    const projectId = known.projectId
    if (!projectId) {
      const updated = keepHeldTime(change(this.metaOnDisk(path, known), false))
      this.writeJsonAtomic(path, updated)
      return updated
    }
    return this.withPathGates([path], () => this.projectListWrite(projectId, (cacheTrusted) => {
      const updated = keepHeldTime(change(cacheTrusted ? known : this.metaOnDisk(path, known), cacheTrusted))
      atomicWriteJsonSync(path, updated)
      return updated
    }))
  }

  /**
   * Whether the project's folder holds a thread `listed` lacks: one with readable metadata that the lifecycle store
   * shows (or has no record of yet). Read only: no registration, no repair, nothing that would take another lock.
   */
  private unlistedThreadInFolder(projectId: string, listed: ReadonlySet<string>): boolean {
    let entries: string[] = []
    try {
      entries = readdirSync(this.storageLayout.repositoryRoot(projectId), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    } catch {
      return false
    }
    for (const name of entries) {
      try {
        const id = readThreadMeta<Thread>(join(this.storageLayout.repositoryRoot(projectId), name, 'meta.json')).id
        if (!listed.has(id) && this.isLifecycleVisible(id)) return true
      } catch {
        // A folder without readable metadata is no thread of the list.
      }
    }
    return false
  }

  /** A thread's `meta.json` as it is now, or `known` when it cannot be read as that thread. */
  private metaOnDisk<T extends Thread>(path: string, known: T): T {
    try {
      const meta = readThreadMeta<T>(path)
      return meta.id === known.id ? meta : known
    } catch {
      return known
    }
  }

  /**
   * The order for a new thread of a project, under its list lock: below every order of its trusted list, or, when the
   * list is not trusted, below every order on disk (each thread folder's `meta.json`, read directly: no lifecycle
   * lookups, which would take other locks under this one).
   */
  private projectOrderUnderLock(projectId: string, cacheTrusted: boolean): number {
    const floor = this.remoteFloor?.(projectId)
    let orders: number[]
    if (cacheTrusted) {
      orders = (this.projectListCache.get(projectId) ?? []).map((thread) => thread.order)
    } else {
      orders = []
      const root = this.storageLayout.repositoryRoot(projectId)
      let entries: string[] = []
      try {
        entries = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
      } catch {
        // No thread folder yet.
      }
      for (const name of entries) {
        try {
          const order = readThreadMeta<Thread>(join(root, name, 'meta.json')).order
          if (Number.isFinite(order)) orders.push(order)
        } catch {
          // A folder without readable metadata (being made, or damaged) has no order to stay below.
        }
      }
    }
    return orders.reduce((min, order) => Math.min(min, order), Math.min(0, floor ?? 0)) - 1
  }

  private dropGroupCache(projectId?: string): void {
    this.listCache = null
    this.listedById = undefined
    this.missingThreads.clear()
    this.groupSignatures.delete(projectId ?? '')
    if (projectId) this.projectListCache.delete(projectId)
    else this.standaloneListCache = null
  }

  /** Reads a cached group from disk again when its files changed since it was read (see `groupSignatures`). */
  private refreshGroupIfChanged(projectId?: string): void {
    if (this.groupStale(projectId)) this.dropGroupCache(projectId)
  }

  /** A cached group whose files changed since it was read, or whose list was never certified by a signature. */
  private groupStale(projectId?: string): boolean {
    const cached = projectId ? this.projectListCache.has(projectId) : this.standaloneListCache !== null
    if (!cached) return false
    // Checked once per stretch of work: the lookups that follow a change (often dozens) reuse the answer. This
    // store's own writes keep its lists in step; a write by another store of this process starts a new check.
    const fresh = this.checkedThisStretch()
    const key = projectId ?? ''
    if (fresh.has(key)) return false
    const recorded = this.groupSignatures.get(key)
    const stale = recorded === undefined || recorded !== this.groupSignature(projectId)
    if (!stale) fresh.add(key)
    return stale
  }

  /**
   * Reads a group from disk with a signature that held for the whole read: taken before and after, and read again
   * when something changed it meanwhile (another process writing mid-scan). After three tries the list is kept without
   * a signature, so it is read again next time.
   */
  private readGroup(projectId: string | undefined, read: () => Thread[]): Thread[] {
    let threads: Thread[] = []
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = this.groupSignature(projectId)
      threads = read()
      const after = this.groupSignature(projectId)
      if (before !== undefined && before === after) {
        this.groupSignatures.set(projectId ?? '', before)
        return threads
      }
      this.groupSignatures.delete(projectId ?? '')
      // Without a trusted signature at all (an untrusted file system, a pending revision) another read cannot help.
      if (before === undefined || after === undefined) return threads
    }
    return threads
  }

  /** Replace one thread in the warm cache (avoids full rescan after meta updates). */
  private patchListCache(thread: Thread): void {
    if (this.listedById?.has(thread.id)) this.listedById.set(thread.id, thread)
    if (this.listCache) {
      const idx = this.listCache.findIndex((entry) => entry.id === thread.id)
      if (idx >= 0) this.listCache[idx] = thread
      else this.listCache = null
    }
    if (!thread.projectId) {
      if (this.standaloneListCache) {
        const idx = this.standaloneListCache.findIndex((entry) => entry.id === thread.id)
        if (idx >= 0) this.standaloneListCache[idx] = thread
        else this.dropGroupCache()
      }
    } else {
      const cached = this.projectListCache.get(thread.projectId)
      if (cached) {
        const idx = cached.findIndex((entry) => entry.id === thread.id)
        if (idx >= 0) cached[idx] = thread
        else this.dropGroupCache(thread.projectId)
      }
    }
  }

  /**
   * `lineage`, `modelOverride`, `workspaceBinding` and `scheduledJobId` are written with the first
   * `meta.json`, so a subagent or a scheduled per-run thread never exists without them. `ownerThreadId` makes the new thread owned by that thread in
   * the lifecycle store: trashing, restoring or purging the owner takes this thread along.
   */
  createThread(
    name: string,
    projectId?: string,
    projectPath?: string,
    opts?: {
      /**
       * The id the thread gets, for a command that decided it before creating anything and may have to
       * finish creating it after a crash. An id that already names a thread is refused.
       */
      id?: string
      /**
       * The thread counts as started from the first write: it is listed, and the app's "New chat" never reuses it as an
       * empty draft. For a thread something other than a person's first message creates.
       */
      started?: boolean
      /** See `Thread.firstSendPending`: the thread is made for a message a window is about to send. */
      firstSendPending?: boolean
      /** The inherited transcript of a fork still awaiting acceptance by the run store. */
      forkMessages?: ChatMessage[]
      worktreeEnabled?: boolean
      lineage?: ThreadLineage
      modelOverride?: ModelOverride
      permissionMode?: PermissionMode
      workspaceBinding?: SubagentWorkspaceBinding
      ownerThreadId?: string
      /** Never `ownerThreadId`: a launched thread is neither nested under nor deleted with its creator. */
      createdByThreadId?: string
      /** See `Thread.startedFrom`: a thread another computer (or its agent) started, written with the thread. */
      startedFrom?: ThreadStartedFrom
      /** See `Thread.startedByBot`. */
      startedByBot?: { botId: string; name: string }
      answeredAs?: Thread['answeredAs']
      /** See `Thread.hidden`. */
      hidden?: boolean
      scheduledJobId?: string
      /** See `Thread.runsOn`: a remote subagent's stand-in. */
      runsOn?: ThreadRunsOn
      /** See `Thread.native`: a native helper's watch-only mirror. */
      native?: ThreadNativeHelper
      /** See `Thread.localOnly`. */
      localOnly?: boolean
      /** See `Thread.incognito`: also private, and never in a project. */
      incognito?: boolean
      /** See `Thread.expiresAt`; checked by the caller. */
      expiresAt?: string
      expiryStopsRun?: boolean
      /** See `Thread.worktreeStartSha`; resolved by the caller. */
      worktreeStart?: { sha: string; branch: string }
    }
  ): Thread {
    const id = opts?.id ?? uuidv4()
    if (opts?.id && this.getThread(opts.id)) throw new Error(`Thread ${opts.id} already exists`)
    const now = new Date().toISOString()
    const meta: ThreadMeta = {
      id,
      name,
      projectId,
      createdAt: now,
      updatedAt: now,
      // A project thread's order is taken under the project's list lock, with its first write (below).
      order: projectId ? 0 : this.nextThreadOrder()
    }
    if (opts?.started === true || opts?.forkMessages) meta.startedAt = now
    if (opts?.firstSendPending === true) meta.firstSendPending = true
    // `false` is kept: a thread that chose its project's folder never gets a worktree (`WorkspaceResolver`).
    if (typeof opts?.worktreeEnabled === 'boolean') meta.worktreeEnabled = opts.worktreeEnabled
    if (opts?.lineage) meta.lineage = structuredClone(opts.lineage)
    if (opts?.createdByThreadId) meta.createdByThreadId = opts.createdByThreadId
    if (opts?.startedFrom) meta.startedFrom = structuredClone(opts.startedFrom)
    if (opts?.startedByBot) meta.startedByBot = { botId: opts.startedByBot.botId, name: opts.startedByBot.name }
    if (opts?.answeredAs) meta.answeredAs = structuredClone(opts.answeredAs)
    if (opts?.hidden === true) meta.hidden = true
    if (opts?.modelOverride) meta.modelOverride = structuredClone(opts.modelOverride)
    if (opts?.permissionMode) meta.permissionMode = opts.permissionMode
    meta.settingsRevision = 0
    if (opts?.workspaceBinding) meta.workspaceBinding = structuredClone(opts.workspaceBinding)
    if (opts?.scheduledJobId) meta.scheduledJobId = opts.scheduledJobId
    if (opts?.runsOn) meta.runsOn = structuredClone(opts.runsOn)
    if (opts?.native) meta.native = structuredClone(opts.native)
    if (opts?.localOnly === true || opts?.incognito === true) meta.localOnly = true
    if (opts?.incognito === true) {
      // A throwaway chat lives in no project: its delete takes everything it made (`Thread.incognito`).
      if (projectId) throw new Error('An incognito thread has no project')
      meta.incognito = true
    }
    if (opts?.expiresAt) meta.expiresAt = opts.expiresAt
    if (opts?.expiresAt && opts.expiryStopsRun === true) meta.expiryStopsRun = true
    if (opts?.worktreeStart) {
      meta.worktreeStartSha = opts.worktreeStart.sha
      meta.worktreeBaseBranch = opts.worktreeStart.branch
    }

    try {
      const threadDir = this.resolveThreadDir(meta, projectPath)
      // An owner without a lifecycle record yet (an older thread) is registered first; the child's
      // registration requires an active owner.
      if (opts?.ownerThreadId) this.getThreadDir(opts.ownerThreadId)
      const register = (): void => {
        this.lifecycleStore.registerTask({ taskId: id, location: threadDir, parentTaskId: opts?.ownerThreadId, creating: true, ...(opts?.forkMessages ? { pendingFork: true } : {}) })
      }

      if (projectId) {
        // A project's cached list must still match the disk before this create changes its folder.
        this.refreshGroupIfChanged(projectId)
        // The gates the registration and the first writes take (the registry, the owners, the thread), then the
        // project's list lock, and only then any change: a lock not had in time leaves nothing made.
        this.withLifecycleGates(['_registry', ...this.lifecycleChain(opts?.ownerThreadId), id], () => {
          this.projectListWrite(projectId, (cacheTrusted) => {
            register()
            this.ensureThreadDir(threadDir)
            meta.order = this.projectOrderUnderLock(projectId, cacheTrusted)
            atomicWriteJsonSync(join(threadDir, 'meta.json'), meta)
          }, { changesFolder: true })
        })
      } else {
        register()
        this.ensureThreadDir(threadDir)
        this.writeJsonAtomic(join(threadDir, 'meta.json'), meta)
      }
      if (this.sqliteStoreEnabled()) {
        this.threadDb().client.callSync('create', threadDir)
        if (opts?.forkMessages) this.threadDb().save(threadDir, { messages: opts.forkMessages })
      } else {
        this.writeJsonAtomic(join(threadDir, 'messages.json'), opts?.forkMessages ?? [])
        this.writeJsonAtomic(join(threadDir, 'agents.json'), [])
        this.writeJsonAtomic(join(threadDir, 'tasks.json'), [])
      }
      mkdirSync(join(threadDir, 'terminals'), { recursive: true })

      if (!projectId) {
        this.addToStandaloneIndex(meta)
      }
    } catch (error) {
      // A half-made thread may be on disk: the next listing reads it from there.
      this.invalidateListCache()
      throw error
    }
    if (opts?.forkMessages) return meta
    this.addToListCaches(meta)

    // This is the authoritative creation notification for every producer:
    // GUI/CLI protocol calls, remote sends, and scheduled jobs.
    this.emit('created', meta)
    return meta
  }

  /** Make the staged fork visible only after its lineage, transfer and receipt commit. */
  publishPendingFork(id: string): void {
    if (!this.lifecycleStore.get(id)?.pendingFork) return
    this.lifecycleStore.update(id, (record) => {
      this.lifecycleStore.assertTaskIdentity(record.location, id)
      delete record.pendingFork
    })
    this.invalidateListCache()
    const meta = this.getThread(id)
    if (meta) this.emit('created', meta)
  }

  /** Only staged forks can be removed here. Their messages are inherited copies, written before any Send could run. */
  discardPendingFork(id: string): void {
    this.withLifecycleGates(['_registry', id], () => {
      const record = this.lifecycleStore.get(id)
      if (!record?.pendingFork) return
      this.lifecycleStore.assertTaskLocation(record.location)
      if (existsSync(join(record.location, 'meta.json'))) this.lifecycleStore.assertTaskIdentity(record.location, id)
      this.quiesceThreadStorage(record.location)
      this.removeFromStandaloneIndex(id)
      // Keep the durable fence until the files are gone, including when cleanup itself is interrupted.
      rmSync(record.location, { recursive: true, force: true })
      this.lifecycleStore.forgetCreatedTask(id, record.parentTaskId ? { ownedBy: record.parentTaskId } : undefined)
      this.invalidateListCache()
    })
  }

  /**
   * Removes a thread `createThread` made moments ago whose creating command failed before anything
   * used it: its directory, standalone index entry and lifecycle registration. Refuses a thread
   * that already has messages (that is a real thread; trash it through the lifecycle coordinator).
   * An owned subagent is discarded only while its registration still names the owner its lineage
   * says started it, or the owner its maker names (`ownedBy`: an execution thread, which has no
   * lineage until its first run); anything else is refused before a file is touched.
   */
  discardUnusedThread(id: string, opts?: { ownedBy?: string }): void {
    const meta = this.getThread(id)
    if (!meta) return
    const threadDir = this.resolveThreadDir(meta)
    const owner = this.lifecycleStore.get(id)?.parentTaskId
    if (owner && owner !== meta.lineage?.parentThreadId && owner !== opts?.ownedBy)
      throw new Error(`Thread ${id} is owned by ${owner}; only an unused new subagent can be discarded`)
    if (this.messageCountAt(threadDir))
      throw new Error(`Thread ${id} has messages; only an unused new thread can be discarded`)
    this.quiesceThreadStorage(threadDir)
    // The registration goes first: it is the step that can refuse, and a crash after it leaves an
    // unowned empty thread that `discardOrphanedSubagents` removes at the next start, rather than a
    // registration of a missing directory that would stall its owner's trash.
    const forget = (): void => { this.lifecycleStore.forgetCreatedTask(id, owner ? { ownedBy: owner } : undefined) }
    const projectId = meta.projectId
    if (projectId) {
      // The gates forgetting takes, then the project's list lock, and only then any change: a lock not had in time
      // leaves the thread as it was.
      this.withLifecycleGates(['_registry', id], () => {
        this.projectListWrite(projectId, () => {
          forget()
          rmSync(threadDir, { recursive: true, force: true })
        }, { changesFolder: true })
      })
    } else {
      forget()
      this.removeFromStandaloneIndex(id)
      rmSync(threadDir, { recursive: true, force: true })
    }
    this.invalidateListCache()
    // `created` announced it; clients must hear it is gone.
    this.emit('discarded', { id })
  }

  /**
   * Boot repair: a subagent thread whose creating command died before its run-store rows committed
   * has lineage in its metadata but none in the run store. When it is still empty it is discarded.
   * `hasLineageRow` is the run store's answer for a thread id. Returns the discarded ids.
   *
   * `createThread` registers ownership before it writes `meta.json` and the standalone index entry
   * (the writes need the registration), so a death in between leaves an owned lifecycle record no
   * thread listing shows. Those records are found through the lifecycle inventory and discarded too.
   */
  discardOrphanedSubagents(hasLineageRow: (threadId: string) => boolean): string[] {
    const discarded: string[] = []
    for (const thread of this.listAllThreads().filter((entry) => entry.lineage && !hasLineageRow(entry.id))) {
      try {
        this.discardUnusedThread(thread.id)
        discarded.push(thread.id)
      } catch (error) {
        console.warn('orphaned subagent thread kept', { threadId: thread.id, error: error instanceof Error ? error.message : String(error) })
      }
    }
    discarded.push(...this.discardHalfCreatedOwnedThreads(hasLineageRow))
    return discarded
  }

  /**
   * Owned threads whose creation died after registration: no `meta.json`, or (standalone) a
   * `meta.json` that never reached the index. Only an empty one without a run-store row, under an
   * owner chain that is still active, is removed: its registration, directory and index entry.
   */
  private discardHalfCreatedOwnedThreads(hasLineageRow: (threadId: string) => boolean): string[] {
    const discarded: string[] = []
    let indexed: Set<string> | undefined
    for (const record of this.lifecycleStore.list()) {
      if (!record.parentTaskId || record.state !== 'active' || record.pendingFork) continue
      const id = record.taskId
      // Workflow execution threads (v5 ids) are owned too, but their admission retries and keeps them.
      if (!uuidValidate(id) || uuidVersion(id) !== 4) continue
      try {
        if (hasLineageRow(id) || !this.isLifecycleVisible(id)) continue
        const metaPath = join(record.location, 'meta.json')
        const meta = existsSync(metaPath) ? this.readJsonFile<ThreadMeta | null>(metaPath, null) : null
        if (meta) {
          indexed ??= new Set(this.standaloneIndexEntries().map((entry) => entry.id))
          // Project threads are listed by scanning their directories, so only a standalone one can miss.
          if (meta.projectId || indexed.has(id)) continue
        }
        if (this.messageCountAt(record.location)) continue
        this.quiesceThreadStorage(record.location)
        this.lifecycleStore.forgetCreatedTask(id, { ownedBy: record.parentTaskId })
        if (meta && !meta.projectId) this.removeFromStandaloneIndex(id)
        rmSync(record.location, { recursive: true, force: true })
        discarded.push(id)
      } catch (error) {
        console.warn('half-created owned thread kept', { threadId: id, error: error instanceof Error ? error.message : String(error) })
      }
    }
    if (discarded.length) {
      this.invalidateListCache()
      this.emit('list-changed', {})
    }
    return discarded
  }

  /**
   * Daemon-owned execution admission: retry/crash recovery keeps one thread and its data.
   * `botOwned` marks a personal bot's thread (`Thread.botOwned`), also one made before the mark existed.
   */
  ensureExecutionThread(executionKey: string, name: string, projectId?: string, ownership?: { parentTaskId: string; runId?: string }, opts?: { localOnly?: boolean; botOwned?: boolean; automationManager?: boolean }): Thread {
    const project = projectId ? this.projectManager.getProject(projectId) : undefined
    if (projectId && !project) throw new Error('Execution project is unavailable')
    const id = executionThreadId(executionKey)
    if (this.lifecycleMigrationDiagnostics.some((entry) => !entry.threadId || entry.threadId === id)) {
      throw new Error('Execution thread identity has unresolved legacy trash ownership')
    }
    const now = new Date().toISOString()
    const initial: ThreadMeta = { id, name, projectId, createdAt: now, updatedAt: now, startedAt: now, order: this.nextThreadOrder(projectId) }
    if (opts?.localOnly === true) initial.localOnly = true
    if (opts?.botOwned === true) initial.botOwned = true
    if (opts?.automationManager === true) initial.automationManager = true
    const threadDir = this.resolveThreadDir(initial, project?.path)
    this.lifecycleStore.registerTask({ taskId: id, location: threadDir, parentTaskId: ownership?.parentTaskId, creating: true })
    this.ensureThreadDir(threadDir)
    return withThreadLifecyclePath(threadDir, 'write', () => withFileLock(join(threadDir, '.execution-init.lock'), () => {
      const metaPath = join(threadDir, 'meta.json')
      let meta = existsSync(metaPath) ? readThreadMeta<ThreadMeta>(metaPath) : initial
      if (meta.id !== id || meta.projectId !== projectId || meta.archivedAt) throw new Error('Execution thread identity or state changed')
      let markedBot = false
      if (opts?.botOwned === true && !meta.botOwned && meta !== initial) {
        markedBot = true
        meta = { ...meta, botOwned: true }
        this.writeJsonAtomic(metaPath, meta)
        const entry = projectId ? undefined : this.standaloneIndexEntries().find((thread) => thread.id === id)
        if (entry) this.updateStandaloneIndexEntry({ ...entry, botOwned: true })
      }
      // A previous process may have died between these writes. Preserve every
      // file already present, including messages produced after admission.
      if (this.sqliteStoreEnabled() && !existsSync(join(threadDir, 'messages.json'))) {
        if (!ThreadDbStore.usesDb(threadDir)) this.threadDb().client.callSync('create', threadDir)
      } else if (!ThreadDbStore.usesDb(threadDir)) {
        for (const file of ['messages.json', 'agents.json', 'tasks.json']) {
          const path = join(threadDir, file)
          if (!existsSync(path)) this.writeJsonAtomic(path, [])
        }
      }
      if (!existsSync(metaPath)) this.writeJsonAtomic(metaPath, meta)
      const indexed = !projectId && this.standaloneIndexEntries().some((entry) => entry.id === id)
      if (!projectId && !indexed) this.addToStandaloneIndex(meta)
      // Called for every run a bot or a schedule starts: a thread that exists as it was leaves the lists as they are,
      // and one made or marked here is put in them, not every list read again.
      const created = meta === initial || (!projectId && !indexed)
      if (created || markedBot) this.addToListCaches(meta)
      if (created) this.emit('created', meta)
      else if (markedBot) {
        this.emit('updated', meta)
        this.emit('bot-owned', { id })
      }
      return meta
    }))
  }

  /**
   * Marks each of `threadIds` that is still listed as a personal bot's (`Thread.botOwned`), without
   * touching it: a bot's thread made by an earlier build, or by a bot that never runs again, leaves the
   * lists once its bots.db opens. Returns how many it marked.
   *
   * The lists are read once and the ids looked up in them: looking each id up on its own reads the whole
   * standalone index again for every id, which at startup took seconds with a few hundred bot threads.
   */
  markBotOwned(threadIds: Iterable<string>): number {
    const wanted = new Set(threadIds)
    if (!wanted.size) return 0
    let marked = 0
    for (const thread of [...this.listAllThreads()]) {
      if (!wanted.has(thread.id) || thread.botOwned) continue
      const updated = this.writeThreadMeta(thread, (base) => ({ ...base, botOwned: true }))
      if (!updated.projectId) this.updateStandaloneIndexEntry(updated)
      this.patchListCache(updated)
      this.emit('updated', updated)
      // Windows listed it until now: they are told it left (`bot-owned`); a bot's other changes reach no window.
      this.emit('bot-owned', { id: updated.id })
      marked += 1
    }
    return marked
  }

  /** Projects owning grouped threads, in the same order as the desktop sidebar. */
  listProjects(): Project[] {
    return this.projectManager.listProjects()
  }

  listThreads(projectId?: string): Thread[] {
    // A cached group is reused only while its files are as they were when it was read.
    this.refreshGroupIfChanged(projectId)
    if (projectId) {
      const cached = this.projectListCache.get(projectId)
      if (cached) return cached
      const project = this.projectManager.getProject(projectId)
      if (!project) return []
      const threads = this.readGroup(projectId, () => this.scanProjectThreads(project.path))
      this.projectListCache.set(projectId, threads)
      this.listedById = undefined
      return threads
    }
    if (this.standaloneListCache) return this.standaloneListCache
    const standalone = this.readGroup(undefined, () => this.readStandaloneIndex())
    this.standaloneListCache = standalone
    this.listedById = undefined
    return standalone
  }

  /** See `ThreadListVersion`: names each snapshot `listAllThreads` takes. */
  private readonly listEpoch = uuidv4()
  private listSeq = 0

  /** How many secret cards each thread has open (`Thread.openSecretRequests`), set by the profile's services. */
  private openSecretRequestsOf?: (threadId: string) => number

  countOpenSecretRequestsWith(count: (threadId: string) => number): void {
    this.openSecretRequestsOf = count
  }

  /** A listed row with its open secret cards; the row as it is when there are none. Never written to disk. */
  private withOpenSecrets(thread: Thread): Thread {
    const count = this.openSecretRequestsOf?.(thread.id) ?? 0
    return count > 0 ? { ...thread, openSecretRequests: count } : thread
  }

  /** `listAllThreads()` with the version of the snapshot it returns, for what is sent to windows. */
  listAllThreadsVersioned(): { threads: Thread[]; version: ThreadListVersion } {
    const listed = this.listAllThreads()
    const count = this.openSecretRequestsOf
    const threads = count && listed.some((thread) => count(thread.id) > 0) ? listed.map((thread) => this.withOpenSecrets(thread)) : listed
    return { threads, version: { epoch: this.listEpoch, seq: this.listSeq } }
  }

  /**
   * One thread's row as `listAllThreadsVersioned` lists it now, with that snapshot's version; no `thread` when it is
   * not listed. What windows are sent when only that thread changed, instead of the whole list.
   */
  listedThreadVersioned(id: string): { thread?: Thread; version: ThreadListVersion } {
    const { version } = this.listAllThreadsVersioned()
    const thread = this.listedThread(id)
    return { thread: thread ? this.withOpenSecrets(thread) : undefined, version }
  }

  listAllThreads(): Thread[] {
    this.listSeq += 1
    const projectsKey = this.projectsCacheKey()
    // Every group is checked, not only one a create touched: another process may have changed any of them.
    if (this.listCache && this.listCacheProjectsKey === projectsKey) {
      const stale = [undefined, ...this.projectManager.listProjects().map((project) => project.id)].filter((id) => this.groupStale(id))
      if (!stale.length) return this.listCache
      for (const id of stale) this.dropGroupCache(id)
    }
    // Project set/path changed — drop per-project caches so we do not reuse
    // threads scanned from a previous project path for the same id.
    if (this.listCacheProjectsKey !== projectsKey) {
      this.projectListCache.clear()
      this.listedById = undefined
      this.listCache = null
    }
    const standalone = this.listThreads()
    const projectThreads = this.projectManager.listProjects().flatMap((project) =>
      this.listThreads(project.id)
    )
    this.listCache = [...standalone, ...projectThreads]
    this.listCacheProjectsKey = projectsKey
    return this.listCache
  }

  /**
   * `listThreads(projectId)` without the subagent threads that sit under a parent. For clients that
   * show threads as a flat list; the parents are looked up in the complete inventory, so
   * a subagent whose parent is in another project, or gone, is still judged correctly.
   */
  listVisibleThreads(projectId?: string): Thread[] {
    return visibleThreads(this.listThreads(projectId), this.listAllThreads())
  }

  /** `listAllThreads()` without the subagent threads that sit under a parent. */
  listAllVisibleThreads(): Thread[] {
    return visibleThreads(this.listAllThreads())
  }

  private isLifecycleVisible(id: string): boolean {
    const seen = new Set<string>()
    let current: string | undefined = id
    while (current) {
      if (seen.has(current)) throw new Error('Cyclic lifecycle task ownership')
      seen.add(current)
      const record = this.lifecycleStore.get(current)
      if (!record) return true
      if (record.state !== 'active' || record.pendingFork) return false
      current = record.parentTaskId
    }
    return true
  }

  /**
   * A thread from the warm list caches only, or undefined. Nothing is read from disk, scanned, migrated or registered,
   * and its lifecycle state is not checked: a thread in the trash may still be returned until the next listing. For
   * lookups that must have no side effects, such as working out which threads a request or a delete touches.
   */
  peekThread(id: string): Thread | undefined {
    return this.listedThread(id)
  }

  /**
   * A thread's folder (and its metadata, when the list caches have it) for a read-only lookup: from its lifecycle record,
   * else worked out from the listed thread. No project is scanned, and nothing is migrated or registered.
   * Undefined for a thread neither knows, or one in the trash.
   */
  async peekThreadLocation(id: string): Promise<{ directory: string; thread?: Thread } | undefined> {
    const record = await this.lifecycleStore.getAsync(id)
    const seen = new Set([id])
    for (let current = record; current;) {
      if (current.state !== 'active') return undefined
      const parent = current.parentTaskId
      if (!parent) break
      if (seen.has(parent)) throw new Error('Cyclic lifecycle task ownership')
      seen.add(parent)
      current = await this.lifecycleStore.getAsync(parent)
    }
    const thread = this.listedThread(id)
    if (record) return { directory: record.location, ...(thread ? { thread } : {}) }
    if (!thread) return undefined
    return { directory: thread.projectId ? this.storageLayout.repositoryThreadDir(thread.projectId, id) : this.storageLayout.standaloneThreadDir(id), thread }
  }

  /**
   * Ids `getThread` looked for on disk and did not find. Kept only while every group is cached and found unchanged on
   * disk (`missingStillHolds`); cleared whenever a cached group changes, so a thread made since is always found.
   */
  private readonly missingThreads = new Set<string>()

  /** Whether a lookup that missed may be answered from `missingThreads`: every group cached, none changed on disk. */
  private missingStillHolds(): boolean {
    if (!this.standaloneListCache || !this.missingThreads.size) return false
    const projects = this.projectManager.listProjects()
    if (projects.some((project) => !this.projectListCache.has(project.id))) return false
    for (const projectId of [undefined, ...projects.map((project) => project.id)]) {
      if (this.groupStale(projectId)) {
        this.dropGroupCache(projectId)
        return false
      }
    }
    return true
  }

  getThread(id: string): Thread | undefined {
    if (!this.isLifecycleVisible(id)) return undefined
    // Prefer warm list cache (common after list/setModel/pin paths).
    const cached = this.peekThread(id)
    if (cached) return cached
    if (this.missingThreads.has(id) && this.missingStillHolds()) return undefined

    // The standalone index is in memory: only this thread is looked at, not every entry with its lifecycle record.
    const entry = this.standaloneIndexEntries().find((t) => t.id === id)
    if (entry) {
      // A legacy entry without an order is ordered with its whole group, as a listing does.
      if (!Number.isFinite(entry.order)) return this.readStandaloneIndex().find((t) => t.id === id)
      const standalone = { ...entry }
      this.ensureStartedAt(standalone)
      return standalone
    }

    for (const project of this.projectManager.listProjects()) {
      const targetMetaPath = join(this.storageLayout.repositoryThreadDir(project.id, id), 'meta.json')
      const legacyMetaPath = join(this.storageLayout.legacyRepositoryThreadDir(project.path, id), 'meta.json')
      if (existsSync(targetMetaPath) || (this.storageLayout.allowLegacyProjectData && existsSync(legacyMetaPath))) {
        const threadDir = this.storageMigration.migrateRepository(project.path, project.id, id)
        if (!this.lifecycleStore.get(id)) this.lifecycleStore.registerTask({ taskId: id, location: threadDir })
        return readThreadMeta<Thread>(join(threadDir, 'meta.json'))
      }
    }
    if (this.missingThreads.size >= MISSING_THREADS_MAX) this.missingThreads.clear()
    this.missingThreads.add(id)
    return undefined
  }

  /**
   * Runs before any rename: it throws to refuse. A subagent's title is its address among its
   * parent's subagents, so the orchestrator installs a guard that keeps those titles unique.
   */
  setNameGuard(guard: ((thread: Thread, name: string) => void) | null): void {
    this.nameGuard = guard
  }

  private nameGuard: ((thread: Thread, name: string) => void) | null = null

  /** `touch: false` keeps `updatedAt`, for repairs that must not reorder the sidebar. */
  updateThreadMeta(
    id: string,
    partial: Partial<Pick<Thread, 'name' | 'titleSource' | 'modelOverride' | 'permissionMode' | 'worktreeEnabled' | 'lineage' | 'createdByThreadId' | 'startedFrom' | 'sentFrom' | 'runsOn' | 'native' | 'workspaceBinding' | 'pullRequest' | 'goal' | 'expiresAt' | 'expiryStopsRun' | 'answeredAsJournaled'>>,
    opts: { touch?: boolean; ifRevision?: number; pullRequestInfo?: PullRequestInfo } = {}
  ): Thread {
    const thread = this.getThread(id)
    if (!thread) {
      throw new Error(`Thread not found: ${id}`)
    }
    if (partial.name !== undefined && partial.name !== thread.name) this.nameGuard?.(thread, partial.name)

    const now = new Date().toISOString()
    const updated = this.writeThreadMeta(thread, (base) => {
      // A conditional change (`ifRevision`) is compared with the thread as it is written from: on disk under the list
      // lock when this store's list is not trusted, so a change another process made is never written over.
      if (opts.ifRevision !== undefined) refuseChangedRevision(base, opts.ifRevision)
      return {
        ...base,
        ...partial,
        ...('pullRequest' in partial ? linkedPullRequests(base, partial.pullRequest, opts.pullRequestInfo) : {}),
        // Every write of the model or the permission mode, by any route, moves the revision on (`ifRevision`).
        ...('modelOverride' in partial || 'permissionMode' in partial ? { settingsRevision: (base.settingsRevision ?? 0) + 1 } : {}),
        updatedAt: opts.touch === false ? base.updatedAt : now
      }
    })

    if (!updated.projectId) {
      this.updateStandaloneIndexEntry(updated)
    }

    this.patchListCache(updated)
    this.emit('updated', updated)
    return updated
  }

  /**
   * Keeps the preview of the thread's latest reply (`Thread.lastReply`) for its sidebar row. Not activity: `updatedAt`
   * stays. Writes and announces the list only when the preview changed; a missing thread is left alone.
   */
  setThreadLastReply(id: string, lastReply: string | undefined): boolean {
    const thread = this.getThread(id)
    if (!thread || thread.lastReply === lastReply) return false
    const updated = this.writeThreadMeta(thread, (base) => {
      const next: Thread = { ...base }
      if (lastReply) next.lastReply = lastReply
      else delete next.lastReply
      return next
    })
    if (!updated.projectId) this.updateStandaloneIndexEntry(updated)
    this.patchListCache(updated)
    this.emit('list-changed', { id })
    return true
  }

  /**
   * Keeps or clears why the thread's last message could not start (`Thread.setupFailure`). Not activity: `updatedAt`
   * stays. Writes and announces the list only when it changed; a missing thread is left alone.
   */
  setThreadSetupFailure(id: string, failure: ThreadSetupFailure | undefined): boolean {
    const thread = this.getThread(id)
    if (!thread || (!thread.setupFailure && !failure) || JSON.stringify(thread.setupFailure) === JSON.stringify(failure)) return false
    const updated = this.writeThreadMeta(thread, (base) => {
      const next: Thread = { ...base }
      if (failure) next.setupFailure = failure
      else delete next.setupFailure
      return next
    })
    if (!updated.projectId) this.updateStandaloneIndexEntry(updated)
    this.patchListCache(updated)
    this.emit('updated', updated)
    this.emit('list-changed', { id })
    return true
  }

  /**
   * Keeps or clears why the thread its agent asked to archive stayed open (`Thread.archiveKept`). Not activity:
   * `updatedAt` stays. Writes and announces the list only when it changed; a missing thread is left alone.
   */
  setThreadArchiveKept(id: string, kept: ThreadArchiveKept | undefined): boolean {
    const thread = this.getThread(id)
    if (!thread || (!thread.archiveKept && !kept) || JSON.stringify(thread.archiveKept) === JSON.stringify(kept)) return false
    const updated = this.writeThreadMeta(thread, (base) => {
      const next: Thread = { ...base }
      if (kept) next.archiveKept = kept
      else delete next.archiveKept
      return next
    })
    if (!updated.projectId) this.updateStandaloneIndexEntry(updated)
    this.patchListCache(updated)
    this.emit('updated', updated)
    this.emit('list-changed', { id })
    return true
  }

  /**
   * Keeps how the thread's latest run ended (`Thread.lastRun`); undefined clears it. Not activity: `updatedAt` stays.
   * Writes and announces the list only when it changed; a missing thread is left alone.
   */
  setThreadLastRun(id: string, lastRun: Thread['lastRun']): boolean {
    const thread = this.getThread(id)
    if (!thread || thread.lastRun === lastRun) return false
    const updated = this.writeThreadMeta(thread, (base) => {
      const next: Thread = { ...base }
      if (lastRun) next.lastRun = lastRun
      else delete next.lastRun
      return next
    })
    if (!updated.projectId) this.updateStandaloneIndexEntry(updated)
    this.patchListCache(updated)
    this.emit('list-changed', { id })
    return true
  }

  /**
   * What the host just said about pull requests, kept on every thread whose list holds one of them (matched by URL), so
   * the sidebar's count shows their state. Threads whose entries already say so are not written. Returns the threads written.
   */
  notePullRequestStates(infos: ReadonlyArray<Pick<GitPullRequestInfo, 'url' | 'title' | 'state' | 'isDraft'>>): string[] {
    const byUrl = new Map(infos.filter((info) => info.url).map((info) => [info.url.toLowerCase(), info]))
    if (!byUrl.size) return []
    const written: string[] = []
    for (const thread of this.listAllThreads()) {
      const list = threadPullRequestsOf(thread)
      let next = list
      for (const entry of list) {
        const info = byUrl.get(entry.url.toLowerCase())
        if (info) next = withThreadPullRequest(next, { ...summaryOfLink(entry), ...pullRequestSummaryFields(info) })
      }
      if (next === list || JSON.stringify(next) === JSON.stringify(list)) continue
      try {
        const updated = this.writeThreadMeta(thread, (base) => ({ ...base, pullRequests: next }))
        if (!updated.projectId) this.updateStandaloneIndexEntry(updated)
        this.patchListCache(updated)
        written.push(thread.id)
      } catch {
        // A thread that cannot be written now keeps its older state until the next read.
      }
    }
    if (written.length) this.emit('list-changed', written.length === 1 ? { id: written[0] } : {})
    return written
  }

  /**
   * The thread as its `meta.json` has it now, for a check that must not trust this store's cached row (another process
   * may have changed the thread since): a bound send's settings, a conditional change's revision.
   */
  threadOnDisk(id: string): Thread | undefined {
    const thread = this.getThread(id)
    if (!thread) return undefined
    try {
      return this.metaOnDisk(join(this.getThreadDir(id), 'meta.json'), thread)
    } catch {
      return thread
    }
  }

  setThreadWorktreeEnabled(id: string, enabled: boolean): Thread {
    const thread = this.getThread(id)
    if (!thread) {
      throw new Error(`Thread not found: ${id}`)
    }
    // Gate on actual transcript content, not `startedAt`: the latter is
    // backfilled for merely-named threads with zero messages (see
    // ensureStartedAt), which would otherwise lock the toggle on new chats
    // that never ran a turn.
    if (this.messageCountAt(this.getThreadDir(id)) > 0) {
      throw threadErrors.create('thread_worktree_locked')
    }
    const now = new Date().toISOString()
    const updated = this.writeThreadMeta(thread, (base) => ({ ...base, worktreeEnabled: enabled, updatedAt: now }))

    if (!updated.projectId) {
      this.updateStandaloneIndexEntry(updated)
    }

    this.patchListCache(updated)
    this.emit('list-changed', { id })
    return updated
  }

  /**
   * Archives (`archived`) or unarchives a thread; an archived thread is unpinned, and an archive its agent asked for that
   * was kept no longer stands (`Thread.archiveKept`).
   */
  setThreadArchived(id: string, archived: boolean): Thread {
    const thread = this.getThread(id)
    if (!thread) {
      throw new Error(`Thread not found: ${id}`)
    }

    const now = new Date().toISOString()
    const updated = this.writeThreadMeta(thread, (base) => {
      const next: Thread = { ...base, updatedAt: now }
      if (archived) {
        next.archivedAt = now
        delete next.pinnedAt
        delete next.archiveKept
      } else {
        delete next.archivedAt
      }
      return next
    })
    if (!updated.projectId) this.updateStandaloneIndexEntry(updated)
    this.patchListCache(updated)
    this.emit('list-changed', { id })
    return updated
  }

  setThreadPinned(id: string, pinned: boolean): Thread {
    const thread = this.getThread(id)
    if (!thread) {
      throw new Error(`Thread not found: ${id}`)
    }

    const now = new Date().toISOString()
    const updated = this.writeThreadMeta(thread, (base) => {
      const next: Thread = { ...base, updatedAt: now }
      if (pinned) next.pinnedAt = now
      else delete next.pinnedAt
      return next
    })

    if (!updated.projectId) {
      this.updateStandaloneIndexEntry(updated)
    }

    this.patchListCache(updated)
    this.emit('list-changed', { id })
    return updated
  }

  /**
   * Hides the thread from the owner's sidebar or shows it there again (`Thread.hidden`). `updatedAt` is kept: hiding is
   * not activity, so the bot chat's list and the sidebar keep their order. Unchanged when it already is so.
   */
  setThreadHidden(id: string, hidden: boolean): Thread {
    const thread = this.getThread(id)
    if (!thread) {
      throw new Error(`Thread not found: ${id}`)
    }
    if (Boolean(thread.hidden) === hidden) return thread
    const updated = this.writeThreadMeta(thread, (base) => {
      const next: Thread = { ...base }
      if (hidden) next.hidden = true
      else delete next.hidden
      return next
    })
    if (!updated.projectId) this.updateStandaloneIndexEntry(updated)
    this.patchListCache(updated)
    this.emit('list-changed', { id })
    return updated
  }

  /**
   * Records the bot of another computer that started the thread there (`Thread.startedByBot` with `node`), named by its
   * first message. `updatedAt` is kept, as for `setThreadHidden`. A thread that already names a bot keeps it.
   */
  setRemoteStartedByBot(id: string, bot: { botId: string; name: string; node: string }): Thread {
    const thread = this.getThread(id)
    if (!thread) throw new Error(`Thread not found: ${id}`)
    if (thread.startedByBot) return thread
    const updated = this.writeThreadMeta(thread, (base) => ({ ...base, startedByBot: { botId: bot.botId, name: bot.name, node: bot.node } }))
    if (!updated.projectId) this.updateStandaloneIndexEntry(updated)
    this.patchListCache(updated)
    this.emit('list-changed', { id })
    return updated
  }

  reorderThreads(projectId: string | undefined, threadIds: string[]): Thread[] {
    const threads = projectId ? this.listThreads(projectId) : this.readStandaloneIndex()
    if (threadIds.length !== threads.length || new Set(threadIds).size !== threadIds.length) {
      throw new Error('Thread reorder must include every thread in its group exactly once')
    }
    const byId = new Map(threads.map((thread) => [thread.id, thread]))
    if (threadIds.some((id) => !byId.has(id))) {
      throw new Error('Threads may only be reordered within their current group')
    }
    // Only the rows whose order changes are written (moving one thread writes one row), so the list lock and their
    // gates are held for those writes alone.
    const listed = threadIds.map((id) => byId.get(id)!)
    const orders = ordersKeeping(listed.map((thread) => thread.order))
    const reordered = listed.map((thread, index) => (orders[index] === thread.order ? thread : { ...thread, order: orders[index]! }))
    const changed = reordered.filter((thread, index) => thread !== listed[index])
    const paths = changed.map((thread) => join(this.resolveThreadDir(thread), 'meta.json'))
    // All or nothing: every changed row's gates are taken before the list lock and before any write, so a busy one
    // changes nothing; a write that still fails puts the rows already written back as they were.
    const writeChanged = (cacheTrusted: boolean): void => {
      // Orders are kept relative to the rows around them, so they must be the ones on disk: a list another process
      // changed since it was read is refused before anything is written, and the person tries again.
      if (!cacheTrusted && listed.some((thread) => this.metaOnDisk(join(this.resolveThreadDir(thread), 'meta.json'), thread).order !== thread.order))
        throw new ThreadListBusyError()
      // So must the threads: one another process made since could share an order with a moved row.
      if (!cacheTrusted && projectId && this.unlistedThreadInFolder(projectId, new Set(listed.map((thread) => thread.id))))
        throw new ThreadListBusyError()
      let written = 0
      try {
        for (; written < changed.length; written += 1) this.writeJsonAtomic(paths[written]!, changed[written])
      } catch (error) {
        for (let index = 0; index < written; index += 1) {
          try { this.writeJsonAtomic(paths[index]!, byId.get(changed[index]!.id)) } catch { /* the original failure is reported */ }
        }
        throw error
      }
    }
    if (changed.length) this.withPathGates(paths, () => (projectId ? this.projectListWrite(projectId, writeChanged) : writeChanged(true)))
    if (!projectId) this.writeVisibleStandaloneProjection(reordered)
    this.invalidateListCache()
    this.emit('list-changed', {})
    return reordered
  }

  /** Lifecycle mutations require the daemon coordinator and its execution fence. */
  deleteThread(_id: string): never {
    throw new Error('Thread deletion requires the lifecycle coordinator')
  }

  restoreThreadFromTrash(_id: string): never {
    throw new Error('Thread restore requires the lifecycle coordinator')
  }

  purgeThreadFromTrash(_id: string): never {
    throw new Error('Permanent purge is unavailable in lifecycle Phase 1')
  }

  /**
   * Coordinator post-move projection only: the thread's queued messages are cancelled (their rows deleted) after a
   * durable audit of them is written, and their image files go.
   */
  cancelLifecycleQueue(record: TaskLifecycleRecord, operationId: string): void {
    const queue = this.messageQueue?.list(record.taskId) ?? []
    if (queue.length) {
      const auditPath = join(record.location, 'lifecycle-cancelled-queue.json')
      const audit = this.readJsonFile<Array<{ operationId: string; cancelledAt: string; queue: QueuedMessage[] }>>(auditPath, [])
      if (!Array.isArray(audit)) throw new Error('Corrupt lifecycle queue cancellation audit')
      if (!audit.some((entry) => entry.operationId === operationId)) {
        // The audit names the cancelled messages' images; their data goes with the queue's image files.
        const named = queue.map((item) => item.images?.length ? { ...item, images: item.images.map(({ name, mimeType }) => ({ name, mimeType })) } : item)
        audit.push({ operationId, cancelledAt: new Date().toISOString(), queue: named as QueuedMessage[] })
        this.writeJsonAtomic(auditPath, audit)
      }
      this.messageQueue!.deleteThread(record.taskId)
    }
    // Files the rows named, and any a crash left behind, go with them (the folder moved: no writer stages here now).
    sweepOrphanQueueImages(record.location, this.messageQueue?.liveMessageIds(record.taskId) ?? [], Date.now(), 0)
  }

  /** Idempotent index projection; lifecycle location is the durable authority. */
  projectLifecycleIndex(record: TaskLifecycleRecord): void {
    // A thread moved into or out of a project's folder (trash, restore): the project's revision moves under its lock.
    // A purge needs nothing more; the thread had already left the project's folder when it was trashed.
    let projectId: string | undefined
    try {
      projectId = readThreadMeta<ThreadMeta>(join(record.location, 'meta.json')).projectId
    } catch {
      // No metadata where it is now: nothing to tell about a project.
    }
    if (projectId) this.projectListWrite(projectId, () => undefined)
    this.removeFromStandaloneIndex(record.taskId)
    const restoring = record.chatDelete ? currentLifecycleOperation(record)?.kind === 'restore' : record.location === record.originalLocation
    if (restoring) {
      const meta = readThreadMeta<ThreadMeta>(join(record.location, 'meta.json'))
      if (meta.id !== record.taskId) throw new Error('Lifecycle thread identity mismatch')
      if (!meta.projectId) this.addToStandaloneIndex(meta)
    } else if (this.getActiveThreadId() === record.taskId) {
      this.setActiveThreadId(null)
    }
    this.invalidateListCache()
    // A thread in `thread.db` has search rows, kept while this process keeps the index (`startSearchIndexSweep`):
    // dropped while it is in the trash, indexed again when it is back. (A purge needs nothing: its rows went at its
    // trash, or at the next start's reconcile.)
    if (this.firstSweep && ThreadDbStore.usesDb(record.location)) this.noteIndexChange(record.taskId, record.location, { drop: !restoring })
    // The threads it owns leave or come back with it: windows are sent the whole list, not this one row.
    this.emit('list-changed', { id: record.taskId, wholeList: true })
  }

  /** Purge projection uses only stable IDs; it never reads already removed conversation data. */
  async projectPurgedIndex(record: TaskLifecycleRecord): Promise<void> {
    this.indexDirty.delete(record.taskId)
    if (this.threadDbStore || existsSync(join(this.homeDir, INDEX_FILE))) {
      // The durable purge receipt is written only after the index confirms the drop.
      await this.threadDb().client.callIndex('indexUpdate', this.homeDir, [{ threadId: record.taskId, dir: record.location, drop: true }])
    }
    this.removeFromStandaloneIndex(record.taskId)
    if (this.getActiveThreadId() === record.taskId) this.setActiveThreadId(null)
    this.invalidateListCache()
    this.emit('list-changed', { id: record.taskId, wholeList: true })
  }

  loadThreadData(id: string): ThreadData {
    return this.loadThreadDataFromDir(this.getThreadDir(id), id)
  }

  /**
   * A stamp of the files a thread's transcript is read from, without reading them: a different stamp means a write
   * happened since. Undefined when the thread keeps its transcript in JSON files, which have no single stamp.
   */
  transcriptStamp(id: string): string | undefined {
    const threadDir = this.getThreadDir(id)
    return ThreadDbStore.usesDb(threadDir) ? threadDbStampOf(threadDir) : undefined
  }

  /**
   * `loadThreadData` for a caller that can wait: a thread in `thread.db` is read off the event loop first, so the
   * synchronous read that follows finds it in memory.
   */
  async loadThreadDataAsync(id: string): Promise<ThreadData> {
    await this.warmThread(id)
    return this.loadThreadData(id)
  }

  /** Reads a thread in `thread.db` into memory off the event loop; JSON threads need nothing. */
  async warmThread(id: string): Promise<void> {
    const threadDir = this.getThreadDir(id)
    if (ThreadDbStore.usesDb(threadDir)) await this.threadDb().warm(threadDir)
  }

  /**
   * What a session loads from a thread kept in `thread.db` (its transcript, model context, queue, agents and tasks),
   * read on the read worker, so a save of another thread the write worker is still writing does not hold it up. The
   * thread's own saves are waited for first, from when each was made until its lock is given back, and what was
   * committed since the thread was last read is read too.
   *
   * Undefined when the session should load the synchronous way, as before: a thread still on JSON files, one an older
   * Mousse wrote after its import (that load keeps those writes aside, a write), or one whose place, lifecycle or
   * cached copy changed while it was read (a move, an archive, a delete, a save, another load).
   */
  async readSessionSnapshot(id: string): Promise<SessionSnapshot | undefined> {
    const threadDir = this.getThreadDir(id)
    if (!ThreadDbStore.usesDb(threadDir)) return undefined
    const lifecycle = this.lifecycleStore.get(id)
    for (let pending = this.backgroundSaves.get(threadDir); pending; ) {
      await pending
      const next = this.backgroundSaves.get(threadDir)
      pending = next === pending ? undefined : next
    }
    const db = this.threadDb()
    const identity = { threadId: id, threadDir, lifecycle: lifecycleIdentity(lifecycle) }
    let databaseStamp = threadDbStampOf(threadDir, { ignoreEmptyWal: true })
    let revision = await db.refresh(threadDir)
    const afterRead = threadDbStampOf(threadDir, { ignoreEmptyWal: true })
    // Closing a reader can checkpoint the WAL. Recheck on the reader if the files changed during the first read.
    if (revision && afterRead !== databaseStamp) {
      if (!this.isSessionSnapshotCurrent({ ...identity, databaseStamp: afterRead, revision })) return undefined
      databaseStamp = afterRead
      revision = await db.refresh(threadDir)
    }
    if (!revision) return undefined
    const read = { ...identity, databaseStamp, revision }
    if (!this.isSessionSnapshotCurrent(read)) return undefined
    if (!this.downgradeChecked.has(threadDir)) {
      const recorded = await db.client.call('getInfoValue', threadDir, 'jsonFingerprint')
      if (!this.isSessionSnapshotCurrent(read)) return undefined
      // An older build can write these files while the transcript is loading without changing SQLite.
      if (recorded && !sameFingerprint(legacyFingerprint(threadDir), JSON.parse(recorded) as FileStamp[])) return undefined
    }
    const stored = db.loadAt(revision)
    const state = db.stateAt(revision)
    if (!stored || !state) return undefined
    this.downgradeChecked.add(threadDir)
    this.loadedDirs.set(threadDir, id)
    return {
      ...read,
      data: { ...stored, messageQueue: this.queuedMessages(id) },
      work: { agents: state.agents as Agent[], tasks: state.tasks as Task[] }
    }
  }

  /**
   * Whether a snapshot still describes the thread: it is in the same place with the same lifecycle (not moved, archived,
   * deleted or replaced), no save of it was made since, and its cached copy is where the snapshot read it.
   */
  isSessionSnapshotCurrent(snapshot: Pick<SessionSnapshot, 'threadId' | 'threadDir' | 'lifecycle' | 'databaseStamp' | 'revision'>): boolean {
    const { threadId, threadDir } = snapshot
    try {
      if (!this.getThread(threadId) || this.getThreadDir(threadId) !== threadDir) return false
      if (lifecycleIdentity(this.lifecycleStore.get(threadId)) !== snapshot.lifecycle) return false
    } catch {
      return false
    }
    if (backgroundSaveAt(threadDir) || this.backgroundSaves.has(threadDir)) return false
    return ThreadDbStore.usesDb(threadDir) && threadDbStampOf(threadDir, { ignoreEmptyWal: true }) === snapshot.databaseStamp &&
      this.threadDb().isCurrent(snapshot.revision)
  }

  private loadThreadDataFromDir(threadDir: string, id: string): ThreadData {
    if (ThreadDbStore.usesDb(threadDir)) {
      this.checkForDowngradeWrites(threadDir, id)
      this.loadedDirs.set(threadDir, id)
      return { ...this.threadDb().load(threadDir), messageQueue: this.queuedMessages(id) }
    }
    this.settleGenerations(threadDir, id)
    const data = readLegacyThreadData(threadDir)
    this.scheduleImport(id)
    return { ...data, mousseAgentSessions: data.mousseAgentSessions, messageQueue: this.queuedMessages(id) }
  }

  /**
   * Atomic read-modify-write for thread data fields (messages/agents/tasks/llm/mousse).
   * Never writes messageQueue — the queue lives in the run database (`MessageQueue`).
   * Concurrent partial updaters must use this so transcript and agent/task writes cannot clobber.
   */
  mutateThreadData(
    id: string,
    mutator: (current: ThreadData) => ThreadDataPatch
  ): ThreadData {
    const threadDir = this.getThreadDir(id)
    return withThreadDataMutationLock(threadDir, () => {
      if (ThreadDbStore.usesDb(threadDir)) {
        this.checkForDowngradeWrites(threadDir, id)
        const stored = this.threadDb().loadLazy(threadDir)
        const queue = this.queuedMessages(id)
        const current = Object.defineProperty(stored, 'messageQueue', { value: queue, enumerable: true }) as ThreadData
        const patch = mutator(current)
        const change: ThreadDataChange = {}
        if (patch.messages !== undefined) change.messages = patch.messages
        if (patch.agents !== undefined) change.agents = patch.agents
        if (patch.tasks !== undefined) change.tasks = patch.tasks
        if (patch.llmContext !== undefined) change.llmContext = patch.llmContext
        if (patch.mousseAgentSessions !== undefined) change.mousseAgentSessions = patch.mousseAgentSessions
        this.threadDb().save(threadDir, change)
        if (change.messages !== undefined) this.noteIndexChange(id, threadDir)
        this.touchAfterSave(threadDir, patch.messages ? patch.messages.length > 0 : this.threadDb().messageCount(threadDir) > 0, { throttle: true })
        return {
          messages: patch.messages ?? current.messages,
          agents: patch.agents ?? current.agents,
          tasks: patch.tasks ?? current.tasks,
          llmContext: patch.llmContext === null ? undefined : patch.llmContext ?? current.llmContext,
          mousseAgentSessions: patch.mousseAgentSessions === null ? undefined : patch.mousseAgentSessions ?? current.mousseAgentSessions,
          messageQueue: current.messageQueue
        }
      }
      const current = this.loadThreadDataFromDir(threadDir, id)
      const patch = mutator(current)
      const next: ThreadData = {
        messages: patch.messages ?? current.messages,
        agents: patch.agents ?? current.agents,
        tasks: patch.tasks ?? current.tasks,
        llmContext:
          patch.llmContext === null
            ? undefined
            : patch.llmContext !== undefined
              ? patch.llmContext
              : current.llmContext,
        mousseAgentSessions:
          patch.mousseAgentSessions === null
            ? undefined
            : patch.mousseAgentSessions !== undefined
              ? patch.mousseAgentSessions
              : current.mousseAgentSessions,
        // Preserve in-memory view of queue for callers; disk queue is not written here.
        messageQueue: current.messageQueue
      }
      this.saveThreadDataUnlocked(id, next)
      return next
    })
  }

  /** Background saves under way, by thread folder (`mutateThreadDataInBackground`): later ones wait for them. */
  private readonly backgroundSaves = new Map<string, Promise<void>>()

  /**
   * `mutateThreadData` for a save nothing waits on (a streaming thread's timed save). The read worker is asked whether
   * another writer moved the thread; then the thread's data lock is taken, the change worked out from the thread as it
   * is then and sent to the database worker, and the event loop runs on while the worker commits it with the same
   * durability (SQLite `synchronous=FULL`). The lock file stays held until the worker answered and memory took the
   * result. Saves of one thread run in the order they were made.
   *
   * The save is registered from the moment it is made (`backgroundSaves.ts`): anything else in this process that takes
   * a gate or a lock in the thread's folder (a save that waits, a queue change, a journal record, trash, archive and
   * delete, an idle release, shutdown) first finishes it synchronously, so it runs after it exactly as before. A save
   * not started yet is then made there, synchronously, as `mutateThreadData`. `skip`: asked when the save starts,
   * whether it is still owed (a thread deleted or released meanwhile is not). The returned promise settles when the
   * save is done and rejects with the error the synchronous save would have thrown. A thread still on JSON files is
   * saved synchronously.
   */
  mutateThreadDataInBackground(id: string, mutator: (current: ThreadData) => ThreadDataPatch, options: { skip?: () => boolean } = {}): Promise<void> {
    const threadDir = this.getThreadDir(id)
    if (!ThreadDbStore.usesDb(threadDir)) {
      if (!options.skip?.()) this.mutateThreadData(id, mutator)
      return Promise.resolve()
    }
    let resolve!: () => void
    let reject!: (error: Error) => void
    const result = new Promise<void>((res, rej) => { resolve = res; reject = rej })
    // Waiting, then sent (the worker is writing it), then done; or made synchronously by whoever needed it first.
    let stage: 'waiting' | 'own' | 'sent' | 'done' = 'waiting'
    let finishSent: (() => void) | undefined
    const previous = backgroundSaveAt(threadDir)
    const settle = (error?: unknown): void => {
      stage = 'done'
      unregisterBackgroundSave(threadDir, finish)
      if (error === undefined) resolve()
      else reject(error instanceof Error ? error : new Error(String(error)))
    }
    // Returns whether the save is done. A save whose own steps are running (they take gates and the lock in its
    // folder, and find it here) is not; a later save then waits for it rather than going ahead of it.
    const finish = (): boolean => {
      if (stage === 'done') return true
      if (stage === 'own') return false
      if (previous && !previous()) return false
      if (stage === 'sent') {
        finishSent!()
        return true
      }
      stage = 'own'
      try {
        if (!options.skip?.()) this.mutateThreadData(id, mutator)
        settle()
      } catch (error) {
        settle(error)
      }
      return true
    }
    registerBackgroundSave(threadDir, finish)
    void (async () => {
      if (previous) await this.backgroundSaves.get(threadDir)
      // Off the event loop: whether another writer moved the thread, so the save need not ask the busy write worker.
      await this.threadDb().checkInBackground(threadDir).catch(() => undefined)
      if (stage !== 'waiting') return
      previous?.()
      if (options.skip?.()) return settle()
      stage = 'own'
      let sent: Promise<SaveStats>
      let release: () => void = () => undefined
      let messagesSaved = false
      let hasMessages = false
      try {
        withThreadLifecyclePath(threadDir, 'write', () => {
          release = holdThreadDataMutationLock(threadDir)
          this.checkForDowngradeWrites(threadDir, id)
          const stored = this.threadDb().loadLazy(threadDir, { checked: true })
          const queue = this.queuedMessages(id)
          const current = Object.defineProperty(stored, 'messageQueue', { value: queue, enumerable: true }) as ThreadData
          const patch = mutator(current)
          const change: ThreadDataChange = {}
          if (patch.messages !== undefined) change.messages = patch.messages
          if (patch.agents !== undefined) change.agents = patch.agents
          if (patch.tasks !== undefined) change.tasks = patch.tasks
          if (patch.llmContext !== undefined) change.llmContext = patch.llmContext
          if (patch.mousseAgentSessions !== undefined) change.mousseAgentSessions = patch.mousseAgentSessions
          messagesSaved = change.messages !== undefined
          hasMessages = patch.messages ? patch.messages.length > 0 : false
          sent = this.threadDb().saveInBackground(threadDir, change)
        })
      } catch (error) {
        release()
        return settle(error)
      }
      // Takes the worker's answer (waiting for it when it has not come), does what the synchronous save does after
      // writing, then gives the lock back, all before anything that waited on this save runs.
      finishSent = () => {
        if (stage === 'done') return
        // Its own steps below take the gate and find the save here; they go on.
        stage = 'own'
        let saved: SaveStats | Error | undefined
        try {
          saved = this.threadDb().settleBackgroundSave(threadDir)
          if (!(saved instanceof Error)) {
            if (messagesSaved) this.noteIndexChange(id, threadDir)
            // `meta.json` is read and written again: under the thread's lifecycle gate and still under its data lock,
            // as in the synchronous save, so a rename by another process never lands between the read and the write.
            // A thread fenced meanwhile (going to the trash) keeps its metadata as it is; the save is on disk.
            try {
              withThreadLifecyclePath(threadDir, 'write', () => {
                this.touchAfterSave(threadDir, messagesSaved ? hasMessages : this.threadDb().messageCount(threadDir) > 0, { throttle: true })
              })
            } catch { /* see above */ }
          }
        } finally {
          release()
        }
        if (saved instanceof Error) return settle(saved)
        settle()
      }
      stage = 'sent'
      await sent!.catch(() => undefined)
      finishSent()
    })().catch((error: unknown) => { if (stage !== 'done') settle(error) })
    const tracked = result.catch(() => undefined)
    this.backgroundSaves.set(threadDir, tracked)
    void tracked.then(() => { if (this.backgroundSaves.get(threadDir) === tracked) this.backgroundSaves.delete(threadDir) })
    return result
  }

  /** Finishes every background save under way, synchronously: before shutdown, or before the database client closes. */
  finishBackgroundSaves(): void {
    finishAllBackgroundSaves()
  }

  private messageQueue: MessageQueue | undefined

  /**
   * The run database's queue (`MessageQueue`), set by the thread owner once the run engine is attached. Without one
   * (a store opened outside the daemon) threads read as having no queued messages.
   */
  setMessageQueue(queue: MessageQueue | undefined): void {
    this.messageQueue = queue
  }

  /** The thread's queued messages, from the run database. */
  private queuedMessages(id: string): QueuedMessage[] {
    return this.messageQueue?.list(id) ?? []
  }

  /**
   * Writes a consumed queued message's transcript and context rows unless its transcript row (`write.msgId`) is
   * there already: the second half of `MessageQueue.markConsumed`, finished after a crash. Returns whether it wrote.
   * Throws when the thread's data cannot be read or written (the consumed row then stays, and nothing is repeated).
   */
  appendConsumed(id: string, write: ConsumedWrite): boolean {
    const threadDir = this.getThreadDir(id)
    return withThreadDataMutationLock(threadDir, () => {
      if (ThreadDbStore.usesDb(threadDir)) {
        this.checkForDowngradeWrites(threadDir, id)
        const result = this.threadDb().client.callSync('appendConsumed', threadDir, { msgId: write.msgId, transcript: write.transcript, context: write.context })
        if (result.written) {
          this.threadDb().forget(threadDir)
          this.noteIndexChange(id, threadDir)
        }
        return result.written
      }
      const current = this.loadThreadDataFromDir(threadDir, id)
      if (current.messages.some((message) => message.id === write.msgId)) return false
      const llmContext = current.llmContext && write.context.length
        ? { ...current.llmContext, messages: [...current.llmContext.messages, ...(write.context as typeof current.llmContext.messages)] }
        : current.llmContext
      this.saveThreadDataUnlocked(id, { ...current, messages: [...current.messages, ...(write.transcript as ThreadData['messages'])], llmContext })
      return true
    })
  }

  /**
   * Full replacement write under the shared mutation lock.
   * Prefer {@link mutateThreadData} for partial updates (messages/agents/tasks/llm/mousse).
   * Callers must pass a complete ThreadData snapshot built under this lock or from live
   * registries at write time — never loadThreadData() outside the lock then save here.
   */
  saveThreadData(
    id: string,
    data: ThreadData,
    terminalScrollbacks?: Record<string, string>
  ): void {
    const threadDir = this.getThreadDir(id)
    withThreadDataMutationLock(threadDir, () => {
      this.saveThreadDataUnlocked(id, data, terminalScrollbacks)
    })
  }

  /**
   * Write thread data files without acquiring the mutation lock.
   * Caller must hold withThreadDataMutationLock (or be the sole writer).
   */
  private saveThreadDataUnlocked(
    id: string,
    data: ThreadData,
    terminalScrollbacks?: Record<string, string>
  ): void {
    const threadDir = this.getThreadDir(id)
    this.ensureThreadDir(threadDir)
    if (ThreadDbStore.usesDb(threadDir)) {
      this.threadDb().save(threadDir, {
        messages: data.messages,
        agents: data.agents,
        tasks: data.tasks,
        llmContext: data.llmContext ?? null,
        mousseAgentSessions: data.mousseAgentSessions ?? null
      })
      this.noteIndexChange(id, threadDir)
      this.writeTerminalScrollbacks(threadDir, terminalScrollbacks)
      this.touchAfterSave(threadDir, data.messages.length > 0, { throttle: true })
      return
    }
    // A thread still on JSON files (its import failed, or the store is off): only the plain files, written whole.
    this.settleGenerations(threadDir, id)
    this.writeJsonFiles(threadDir, data)
    this.writeTerminalScrollbacks(threadDir, terminalScrollbacks)
    this.touchAfterSave(threadDir, data.messages.length > 0)
  }

  private writeTerminalScrollbacks(threadDir: string, terminalScrollbacks?: Record<string, string>): void {
    if (!terminalScrollbacks) return
    const terminalsDir = join(threadDir, 'terminals')
    mkdirSync(terminalsDir, { recursive: true })
    for (const [ptyId, scrollback] of Object.entries(terminalScrollbacks)) {
      writeFileSync(join(terminalsDir, `${ptyId}.txt`), scrollback, 'utf-8')
    }
  }

  /**
   * A save moves `updatedAt`, and the first message marks the thread started. `meta.json` and the standalone index are
   * rewritten (and fsynced) for that, which costs more than a database save itself; so for a thread in `thread.db`
   * the lists in memory move on every save, while the files are written when the thread starts, when the last write
   * is `META_TOUCH_INTERVAL_MS` old, and at shutdown (`closeThreadStorage`).
   */
  private touchAfterSave(threadDir: string, hasMessages: boolean, options: { throttle?: boolean } = {}): void {
    const metaPath = join(threadDir, 'meta.json')
    if (!existsSync(metaPath)) return
    try {
      const meta = readThreadMeta<ThreadMeta>(metaPath)
      const now = new Date().toISOString()
      const starting = !meta.startedAt && hasMessages
      // Its first message is saved: a later send is no longer this thread's first (`Thread.firstSendPending`).
      const firstSent = meta.firstSendPending === true && hasMessages
      meta.updatedAt = now
      if (starting) meta.startedAt = now
      if (firstSent) delete meta.firstSendPending
      const lastWrite = this.metaTouchedAt.get(threadDir) ?? 0
      if (options.throttle && !starting && !firstSent && Date.now() - lastWrite < META_TOUCH_INTERVAL_MS) {
        this.pendingMetaTouch.set(threadDir, now)
        this.patchListCache(meta)
        this.emitTouched(meta)
        return
      }
      this.writeJsonAtomic(metaPath, meta)
      this.metaTouchedAt.set(threadDir, Date.now())
      this.pendingMetaTouch.delete(threadDir)
      if (!meta.projectId) this.updateStandaloneIndexEntry(meta)
      // Keep warm list cache in sync so startedAt/updatedAt surface without a rescan.
      this.patchListCache(meta)
      // A thread's first message lists it, and ends its first-send mark (`Thread.firstSendPending`), which windows read
      // from the list; a later save changes only its time, which windows hear in a small push.
      if (firstSent) this.emit('updated', meta)
      else if (starting) this.emit('list-changed', { id: meta.id })
      else this.emitTouched(meta)
    } catch {
      // Corrupt meta: do not overwrite with a stale reconstructed fallback.
    }
  }

  /**
   * A save moved a thread's `updatedAt` and nothing else a list shows (`touched`). The protocol server sends these
   * as a small, throttled `threads.touched`, so "Needs me", the recent-threads order and row ages follow saves without
   * the whole list. A personal bot's threads are never listed, so their times are not sent either.
   */
  private emitTouched(meta: ThreadMeta): void {
    if (meta.botOwned) return
    this.emit('touched', { id: meta.id, updatedAt: meta.updatedAt })
  }

  private readonly metaTouchedAt = new Map<string, number>()
  private readonly pendingMetaTouch = new Map<string, string>()

  /** Writes the `updatedAt` saves held back (`touchAfterSave`). */
  private flushMetaTouches(): void {
    for (const [threadDir, updatedAt] of [...this.pendingMetaTouch]) {
      this.pendingMetaTouch.delete(threadDir)
      try {
        const metaPath = join(threadDir, 'meta.json')
        if (!existsSync(metaPath)) continue
        const meta = readThreadMeta<ThreadMeta>(metaPath)
        if (meta.updatedAt >= updatedAt) continue
        meta.updatedAt = updatedAt
        this.writeJsonAtomic(metaPath, meta)
        if (!meta.projectId) this.updateStandaloneIndexEntry(meta)
      } catch {
        // A thread moved or gone since; its own record is what counts.
      }
    }
  }

  /**
   * A thread's data as the JSON files every earlier build read. `conversationState` also writes
   * `conversation-state.json` (the export for going back to an older version); a plain save instead removes a
   * leftover one, which would otherwise hold an older copy of the same messages.
   */
  private writeJsonFiles(threadDir: string, data: ThreadData, options: { conversationState?: boolean } = {}): void {
    this.writeJsonAtomic(join(threadDir, 'messages.json'), data.messages)
    this.writeJsonAtomic(join(threadDir, 'agents.json'), data.agents)
    this.writeJsonAtomic(join(threadDir, 'tasks.json'), data.tasks)
    const llmContextPath = join(threadDir, 'llm-context.json')
    if (data.llmContext === undefined) rmSync(llmContextPath, { force: true })
    else this.writeJsonAtomic(llmContextPath, data.llmContext)
    const sessionsPath = join(threadDir, 'mousse-agent-sessions.json')
    if (data.mousseAgentSessions === undefined) rmSync(sessionsPath, { force: true })
    else this.writeJsonAtomic(sessionsPath, data.mousseAgentSessions)
    const conversationState = join(threadDir, 'conversation-state.json')
    if (options.conversationState) {
      // Written last: older builds prefer it when it is at least as new as messages.json.
      this.writeJsonAtomic(conversationState, { schemaVersion: 1, messages: data.messages, llmContext: data.llmContext })
    } else {
      rmSync(conversationState, { force: true })
    }
  }

  /**
   * A thread's agents and tasks, and how many subagent sessions and queued messages it has, without loading its
   * transcript (for runtime hydration and the restart pass over every thread).
   */
  loadThreadWorkState(id: string): { agents: Agent[]; tasks: Task[]; sessions: number; queued: number } {
    const threadDir = this.getThreadDir(id)
    if (ThreadDbStore.usesDb(threadDir)) {
      const state = this.threadDb().readState(threadDir)
      return { agents: state.agents as Agent[], tasks: state.tasks as Task[], sessions: state.sessions, queued: this.queuedMessages(id).length }
    }
    const data = this.loadThreadData(id)
    return { agents: data.agents, tasks: data.tasks, sessions: data.mousseAgentSessions?.length ?? 0, queued: data.messageQueue?.length ?? 0 }
  }

  /** True once the chat has content (and backfills startedAt for older threads). */
  isThreadStarted(id: string): boolean {
    const thread = this.getThread(id)
    if (!thread) return false
    if (thread.startedAt) return true
    return this.ensureStartedAt(thread)
  }

  /**
   * Mark a draft thread as started so it stays visible in the sidebar.
   * Called when the user commits the first send (before title generation finishes).
   * Idempotent — no-op when `startedAt` is already set.
   */
  markThreadStarted(id: string): { thread: Thread; newlyStarted: boolean } | undefined {
    const thread = this.getThread(id)
    if (!thread) return undefined
    if (thread.startedAt) return { thread, newlyStarted: false }

    const now = new Date().toISOString()
    // Started by another process meanwhile: kept as it is. Tried once more when the list is busy (a run start calls it).
    const updated = retryOnceWhenListBusy(() => this.writeThreadMeta(thread, (base) => (base.startedAt ? base : { ...base, startedAt: now, updatedAt: now })))
    if (!updated.projectId) this.updateStandaloneIndexEntry(updated)
    this.patchListCache(updated)
    this.emit('list-changed', { id })
    return { thread: updated, newlyStarted: updated.startedAt === now }
  }

  /**
   * Move a thread to the top of its sidebar group. User sends only —
   * agent streaming must not change sidebar order.
   */
  bumpThreadToFront(id: string): { thread: Thread; bumped: boolean } | undefined {
    const thread = this.getThread(id)
    if (!thread) return undefined
    if (thread.archivedAt) return { thread, bumped: false }

    // The group's list, read from disk again only when its files changed since.
    const siblings = this.listThreads(thread.projectId)
    // Rows of the user's other computers sort with these (in the same project, or none): the front is theirs too.
    const floor = this.remoteFloor?.(thread.projectId)
    const alreadyFront =
      siblings.every((entry) => entry.id === thread.id || entry.order > thread.order) &&
      (floor === undefined || thread.order < floor)
    if (alreadyFront) return { thread, bumped: false }

    const minOrder = siblings.reduce(
      (min, entry) => Math.min(min, entry.order),
      Math.min(thread.order, floor ?? thread.order)
    )
    // A project thread's order is taken under the project's list lock, below every order on disk when its list is not
    // trusted, as a new thread's is.
    const projectId = thread.projectId
    // Tried once more when the list is busy: a run start calls it.
    const updated = retryOnceWhenListBusy(() => this.writeThreadMeta(thread, (base, cacheTrusted) => ({
      ...base,
      order: projectId ? this.projectOrderUnderLock(projectId, cacheTrusted) : minOrder - 1
    })))
    if (!updated.projectId) this.updateStandaloneIndexEntry(updated)
    // Only this row moved: its group is sorted again, not every list read again.
    this.addToListCaches(updated)
    this.emit('updated', updated)
    return { thread: updated, bumped: true }
  }

  /**
   * Record a user send: reveal the draft if needed and pin it to the top of
   * its group. Agent/internal writes must not call this.
   */
  touchThreadUserActivity(id: string): { thread: Thread; newlyStarted: boolean; bumped: boolean } | undefined {
    const started = this.markThreadStarted(id)
    if (!started) return undefined
    const bump = this.bumpThreadToFront(id)
    return {
      thread: bump?.thread ?? started.thread,
      newlyStarted: started.newlyStarted,
      bumped: bump?.bumped ?? false
    }
  }

  /**
   * For threads created before startedAt existed: mark started when messages exist
   * (or when the thread already has a real title).
   * Returns whether the thread is started after backfill.
   */
  ensureStartedAt(thread: Thread, projectPath?: string): boolean {
    if (thread.startedAt) return true

    let hasMessages = false
    let threadDir: string | null = null
    try {
      threadDir = this.resolveThreadDir(thread, projectPath)
      hasMessages = this.messageCountAt(threadDir) > 0
    } catch {
      // Project path may be unavailable; fall through to title-based detection.
    }

    // Legacy threads often have a generated title but no startedAt field yet.
    if (!hasMessages && isDefaultThreadName(thread.name)) return false
    if (!hasMessages && !thread.name) return false

    const updated: ThreadMeta = {
      ...thread,
      startedAt: thread.updatedAt || new Date().toISOString()
    }
    if (threadDir) {
      try {
        this.writeJsonAtomic(join(threadDir, 'meta.json'), updated)
      } catch {
        // Still expose startedAt in-memory for this listing.
      }
    }
    if (!updated.projectId) this.updateStandaloneIndexEntry(updated)
    thread.startedAt = updated.startedAt
    this.patchListCache({ ...thread, ...updated })
    return true
  }

  loadTerminalScrollbacks(id: string): Record<string, string> {
    const terminalsDir = join(this.getThreadDir(id), 'terminals')
    if (!existsSync(terminalsDir)) return {}

    const scrollbacks: Record<string, string> = {}
    for (const file of readdirSync(terminalsDir)) {
      if (!file.endsWith('.txt')) continue
      const ptyId = file.slice(0, -4)
      scrollbacks[ptyId] = readFileSync(join(terminalsDir, file), 'utf-8')
    }
    return scrollbacks
  }

  getActiveThreadId(): string | null {
    try {
      if (!existsSync(join(this.homeDir, 'active-thread.json'))) return null
      const state = JSON.parse(readFileSync(join(this.homeDir, 'active-thread.json'), 'utf-8')) as ActiveThreadState
      return state.id ?? null
    } catch {
      return null
    }
  }

  setActiveThreadId(id: string | null): void {
    mkdirSync(this.homeDir, { recursive: true })
    if (!id) {
      if (existsSync(join(this.homeDir, 'active-thread.json'))) {
        rmSync(join(this.homeDir, 'active-thread.json'), { force: true })
      }
      return
    }
    this.writeJsonAtomic(join(this.homeDir, 'active-thread.json'), { id })
  }

  assertThreadAdmission(id: string): void {
    if (!this.lifecycleStore.get(id)) this.getThreadDir(id)
    this.lifecycleStore.captureAdmission(id)
  }

  getThreadDir(id: string): string {
    const thread = this.getThread(id)
    if (!thread) {
      throw new Error(`Thread not found: ${id}`)
    }
    const location = this.resolveThreadDir(thread)
    if (!this.lifecycleStore.get(id)) this.lifecycleStore.registerTask({ taskId: id, location })
    return location
  }

  private resolveThreadDir(meta: ThreadMeta, projectPath?: string): string {
    const managed = this.lifecycleStore.get(meta.id)
    if (managed) {
      this.lifecycleStore.assertPathAdmission(managed.location, 'write')
      return managed.location
    }
    if (meta.projectId) {
      const path = projectPath ?? this.projectManager.getProject(meta.projectId)?.path
      if (!path) throw new Error(`Project not found for thread: ${meta.id}`)
      const location = this.storageMigration.migrateRepository(path, meta.projectId, meta.id)
      if (existsSync(join(location, 'meta.json'))) this.lifecycleStore.registerTask({ taskId: meta.id, location })
      return location
    }
    const location = this.storageMigration.migrateStandalone(meta.id)
    if (existsSync(join(location, 'meta.json'))) this.lifecycleStore.registerTask({ taskId: meta.id, location })
    return location
  }

  private ensureThreadDir(threadDir: string): void {
    withThreadLifecyclePath(threadDir, 'write', () => {
      mkdirSync(threadDir, { recursive: true })
      mkdirSync(join(threadDir, 'terminals'), { recursive: true })
    })
  }

  private standaloneIndexPath(): string {
    return join(this.homeDir, 'threads-index.json')
  }

  /**
   * The standalone index as this store has it: the file as last read or written, with the entry changes this store
   * made since (`standaloneIndexPending`), which are written within STANDALONE_INDEX_WRITE_MS. A change to which threads
   * it holds (a create, a trash, a restore) is written at once, so a crash can lose a second of list metadata but never
   * a thread. Another process's write shows as a new stamp on the file, checked at most once per stretch of work; the
   * file is then read again with this store's unwritten changes kept.
   */
  private standaloneIndex: Thread[] | null = null
  private standaloneIndexStamp: string | undefined
  private readonly standaloneIndexPending = new Set<string>()
  private standaloneIndexTimer?: ReturnType<typeof setTimeout>

  /** The index entries, every thread's, visible or not; never to be changed by the caller. `now`: compare with the file now. */
  private standaloneIndexEntries(now = false): Thread[] {
    const path = this.standaloneIndexPath()
    const fresh = this.checkedThisStretch()
    if (this.standaloneIndex) {
      if (!now && fresh.has(STANDALONE_INDEX_KEY)) return this.standaloneIndex
      const stamp = this.stamp(path)
      if (stamp !== undefined && stamp === this.standaloneIndexStamp) {
        fresh.add(STANDALONE_INDEX_KEY)
        return this.standaloneIndex
      }
    }
    const stamp = this.stamp(path)
    let entries = this.readJsonFile<Thread[]>(path, [])
    // An entry written before archived threads were called archived carries its archive time as `settledAt`.
    if (Array.isArray(entries)) entries = entries.map(withArchivedAt)
    const kept = this.standaloneIndex
    if (kept && this.standaloneIndexPending.size && Array.isArray(entries)) {
      const mine = new Map(kept.filter((entry) => this.standaloneIndexPending.has(entry.id)).map((entry) => [entry.id, entry]))
      entries = entries.map((entry) => mine.get(entry.id) ?? entry)
      // An entry another process removed meanwhile stays removed.
      const listed = new Set(entries.map((entry) => entry.id))
      for (const id of [...this.standaloneIndexPending]) if (!listed.has(id)) this.standaloneIndexPending.delete(id)
    }
    this.standaloneIndex = entries
    this.standaloneIndexStamp = stamp
    if (stamp !== undefined) fresh.add(STANDALONE_INDEX_KEY)
    return entries
  }

  private readStandaloneIndex(): Thread[] {
    // Copies: a listing repairs its rows (`ensureStartedAt`, `ensureThreadOrders`) without touching the index in memory.
    const threads = this.standaloneIndexEntries().filter((thread) => this.isLifecycleVisible(thread.id)).map((thread) => ({ ...thread }))
    for (const thread of threads) this.ensureStartedAt(thread)
    return this.ensureThreadOrders(threads, (ordered) => this.writeVisibleStandaloneProjection(ordered))
  }

  /** Visibility changes do not delete retained children or their conversation index entries. */
  private writeVisibleStandaloneProjection(visible: Thread[]): void {
    const replaced = new Set(visible.map((thread) => thread.id))
    this.writeStandaloneIndexNow((entries) => [...visible.map((thread) => ({ ...thread })), ...entries.filter((thread) => !replaced.has(thread.id))])
  }

  /** Writes the index now, as `change` makes it from the file as it is now, with this store's unwritten changes. */
  private writeStandaloneIndexNow(change: (entries: Thread[]) => Thread[]): void {
    if (this.standaloneIndexTimer) clearTimeout(this.standaloneIndexTimer)
    this.standaloneIndexTimer = undefined
    const next = change(this.standaloneIndexEntries(true))
    mkdirSync(this.homeDir, { recursive: true })
    this.writeJsonAtomic(this.standaloneIndexPath(), next)
    this.standaloneIndex = next
    this.standaloneIndexPending.clear()
    this.standaloneIndexStamp = this.stamp(this.standaloneIndexPath())
  }

  private addToStandaloneIndex(meta: ThreadMeta): void {
    this.writeStandaloneIndexNow((entries) => [...entries, { ...meta }])
  }

  /** Changes a thread's entry in memory; the file follows within STANDALONE_INDEX_WRITE_MS (`flushStandaloneIndex`). */
  private updateStandaloneIndexEntry(thread: Thread): void {
    const entries = this.standaloneIndexEntries()
    const idx = entries.findIndex((t) => t.id === thread.id)
    if (idx < 0) return
    entries[idx] = { ...thread }
    this.standaloneIndexPending.add(thread.id)
    if (this.standaloneIndexTimer) return
    this.standaloneIndexTimer = setTimeout(() => {
      this.standaloneIndexTimer = undefined
      this.flushStandaloneIndex()
    }, STANDALONE_INDEX_WRITE_MS)
    this.standaloneIndexTimer.unref?.()
  }

  /** Writes the entry changes still held in memory: when they are STANDALONE_INDEX_WRITE_MS old, and at shutdown. */
  flushStandaloneIndex(): void {
    if (this.standaloneIndexTimer) clearTimeout(this.standaloneIndexTimer)
    this.standaloneIndexTimer = undefined
    if (!this.standaloneIndexPending.size) return
    try {
      this.writeStandaloneIndexNow((entries) => entries)
    } catch (error) {
      // Kept in memory and tried again shortly; every thread's own meta.json already has the change.
      console.warn('thread list index write failed; trying again', { error: error instanceof Error ? error.message : String(error) })
      if (!this.standaloneIndexTimer) {
        this.standaloneIndexTimer = setTimeout(() => this.flushStandaloneIndex(), STANDALONE_INDEX_WRITE_MS)
        this.standaloneIndexTimer.unref?.()
      }
    }
  }

  private removeFromStandaloneIndex(id: string): void {
    if (!this.standaloneIndexEntries(true).some((t) => t.id === id)) return
    this.writeStandaloneIndexNow((entries) => entries.filter((t) => t.id !== id))
  }

  /**
   * A thread whose record names another folder was moved out of this old one already, and may since have been deleted:
   * the copy the move left (one on another drive than the profile stays where it was) is never copied back.
   */
  private movedOutOfLegacy(legacyDir: string, threadId: string): boolean {
    let record: ReturnType<ResourceLifecycleStore['get']>
    try { record = this.lifecycleStore.get(threadId) } catch { return false }
    return Boolean(record && !record.locations.some((location) => pathsEqual(location, legacyDir)))
  }

  private scanProjectThreads(projectPath: string): Thread[] {
    const project = this.projectManager.listProjects().find((entry) => entry.path === projectPath)
    if (!project) return []

    // Discover legacy directories first; each is atomically migrated before the
    // home-scoped directory is scanned. This keeps reads available on failure.
    const legacyRoot = this.storageLayout.legacyRepositoryRoot(projectPath)
    if (this.storageLayout.allowLegacyProjectData && existsSync(legacyRoot)) {
      for (const entry of readdirSync(legacyRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || this.movedOutOfLegacy(join(legacyRoot, entry.name), entry.name)) continue
        this.storageMigration.migrateRepository(projectPath, project.id, entry.name)
      }
    }

    const dataDir = this.storageLayout.repositoryRoot(project.id)
    const threads = this.scanThreadDirectory(dataDir, projectPath)
    return this.ensureThreadOrders(threads, (ordered) => {
      for (const thread of ordered) {
        this.writeJsonAtomic(join(this.resolveThreadDir(thread, projectPath), 'meta.json'), thread, { repair: true })
      }
    })
  }

  private scanThreadDirectory(dataDir: string, projectPath?: string): Thread[] {
    if (!existsSync(dataDir)) return []
    const threads: Thread[] = []
    for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const metaPath = join(dataDir, entry.name, 'meta.json')
      if (!existsSync(metaPath)) continue
      try {
        const thread = readThreadMeta<Thread>(metaPath)
        if (!this.isLifecycleVisible(thread.id)) continue
        if (!this.lifecycleStore.get(thread.id)) this.lifecycleStore.registerTask({ taskId: thread.id, location: join(dataDir, entry.name) })
        this.ensureStartedAt(thread, projectPath)
        threads.push(thread)
      } catch {
        /* skip invalid */
      }
    }
    return threads
  }

  private sortThreads(threads: Thread[]): Thread[] {
    return threads.sort((a, b) => a.order - b.order)
  }

  private nextThreadOrder(projectId?: string): number {
    // The group's warm list, read from disk again when it is not cached or its files changed since, so a thread
    // another process added is listed and the new order is below every order on disk.
    this.refreshGroupIfChanged(projectId)
    const threads = this.listThreads(projectId)
    // A group that also holds rows of other computers starts below their first.
    const floor = this.remoteFloor?.(projectId)
    return threads.reduce((min, thread) => Math.min(min, thread.order), Math.min(0, floor ?? 0)) - 1
  }

  private ensureThreadOrders(threads: Thread[], persist: (threads: Thread[]) => void): Thread[] {
    const missingOrder = threads.some((thread) => !Number.isFinite(thread.order))
    if (missingOrder) {
      const legacyOrder = [...threads].sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      legacyOrder.forEach((thread, order) => { thread.order = order })
      persist(threads)
    }
    return this.sortThreads(threads)
  }

  private readJsonFile<T>(filePath: string, fallback: T): T {
    return readJsonFile(filePath, fallback)
  }

  private validateArray<T>(value: unknown, collection: string, threadDir: string): T[] {
    return validateArray<T>(value, collection, threadDir)
  }

  /** Same-directory durable replacement with file and parent-directory fsync. */
  private writeJsonAtomic(filePath: string, value: unknown, options: { repair?: boolean } = {}): void {
    // A thread's meta.json or the standalone index: a write to a group's list, which moves its signature. When
    // the cached list matched the disk before, it still does (every writer here patches or clears the cache).
    const meta = basename(filePath) === 'meta.json' && value && typeof value === 'object' && typeof (value as Thread).id === 'string'
    const group: { projectId?: string } | undefined = filePath === join(this.homeDir, 'threads-index.json')
      ? {}
      : meta ? { projectId: (value as Thread).projectId } : undefined
    if (!group) {
      atomicWriteJsonSync(filePath, value)
      return
    }
    if (group.projectId) {
      const projectId = group.projectId
      // The write's lifecycle gates first, so the list lock is the innermost lock.
      this.withPathGates([filePath], () => this.projectListWrite(projectId, () => atomicWriteJsonSync(filePath, value), options))
      return
    }
    const recorded = this.groupSignatures.get('')
    const inSync = recorded !== undefined && recorded === this.groupSignature()
    atomicWriteJsonSync(filePath, value)
    this.noteListWrite()
    if (inSync) {
      const signature = this.groupSignature()
      if (signature !== undefined) this.groupSignatures.set('', signature)
      else this.groupSignatures.delete('')
    }
  }

  /**
   * Matches over every thread by default. `hideSubagents` leaves out the threads a thread list would
   * fold under their parent (see `visibleThreads`); it applies before `limit`, so hidden threads
   * never use up result slots.
   *
   * Message matches of threads kept in `thread.db` come from the profile's search index in the read worker
   * (`searchThreadsAsync`); this synchronous form, kept for callers that cannot wait, reads them from each
   * thread's database instead.
   */
  searchThreads(query: string, limit = 50, options: ThreadSearchOptions = {}): ThreadSearchResult[] {
    const plan = this.searchPlan(query, options)
    if (!plan) return []
    const messages: ScoredSearchResult[] = []
    for (const thread of plan.scan) {
      try {
        const threadDir = this.listedThreadDir(thread.id)
        const found = ThreadDbStore.usesDb(threadDir)
          ? this.threadDb().client.callSync('searchTranscript', threadDir, plan.normalized, limit)
          : this.readJsonFile<Array<{ id: string; content: string }>>(join(threadDir, 'messages.json'), [])
        messages.push(...this.messageResults(thread, plan, found))
      } catch {
        /* skip invalid thread data */
      }
    }
    return this.finishSearch([...plan.titles, ...messages], limit)
  }

  /**
   * `searchThreads` off the event loop: threads kept in `thread.db` are matched by the profile's search index
   * (every one of them, with no bound on how many), JSON threads as before. Saves made before the call are
   * indexed before it is answered.
   */
  async searchThreadsAsync(query: string, limit = 50, options: ThreadSearchOptions = {}): Promise<ThreadSearchResult[]> {
    const plan = this.searchPlan(query, options)
    if (!plan) return []
    const messages: ScoredSearchResult[] = []
    const indexed: Array<Thread & { dir: string }> = []
    let budget = options.maxMessageThreads ?? Number.POSITIVE_INFINITY
    if (!options.titlesOnly) {
      for (const thread of plan.candidates) {
        let threadDir: string
        try { threadDir = this.listedThreadDir(thread.id) } catch { continue }
        if (ThreadDbStore.usesDb(threadDir)) {
          indexed.push({ ...thread, dir: threadDir })
          continue
        }
        if (budget <= 0) continue
        budget -= 1
        try {
          const found = this.messageResults(thread, plan, this.readJsonFile<Array<{ id: string; content: string }>>(join(threadDir, 'messages.json'), []))
          messages.push(...(options.perThread ? found.slice(0, 1) : found))
        } catch {
          /* skip invalid thread data */
        }
      }
    }
    if (indexed.length) messages.push(...(await this.indexedMessageResults(indexed, plan, limit, options.perThread === true)))
    return this.finishSearch([...plan.titles, ...messages], limit)
  }

  /**
   * Message matches of threads kept in thread.db, from the search index: in batches until `limit` distinct results
   * are found or the matches run out (a result that repeats another's does not count). If the index cannot answer,
   * each thread's transcript is searched in the read worker instead, so a broken cache never breaks search.
   */
  private async indexedMessageResults(indexed: Array<Thread & { dir: string }>, plan: SearchPlan, limit: number, perThread = false): Promise<ScoredSearchResult[]> {
    const byId = new Map(indexed.map((thread) => [thread.id, thread]))
    const ordered = [...indexed].sort((a, b) => a.name.localeCompare(b.name)).map((thread) => ({ id: thread.id, name: thread.name, dir: thread.dir }))
    const out: ScoredSearchResult[] = []
    const distinct = new Set<string>()
    const keyOf = (result: ScoredSearchResult) => perThread ? result.threadId : `${result.threadId}:${result.messageId}:${result.snippet}`
    try {
      // The index's first sweep is sent first, so the worker answers from a caught-up (or rebuilt) index.
      await this.firstSweep
      this.flushIndexNotices()
      const batch = Math.max(limit, 50)
      for (let offset = 0; distinct.size < limit; offset += batch) {
        const hits = await this.threadDb().client.callIndex('indexSearch', this.homeDir, { query: plan.normalized, threads: ordered, limit: batch, offset, perThread })
        for (const hit of hits) {
          const thread = byId.get(hit.threadId)
          if (!thread) continue
          for (const result of this.messageResults(thread, plan, [{ id: hit.messageId, content: hit.body }])) {
            out.push(result)
            distinct.add(keyOf(result))
          }
        }
        if (hits.length < batch) break
      }
      return out
    } catch (error) {
      console.warn('thread search index could not answer; searching transcripts instead', { error: error instanceof Error ? error.message : String(error) })
      out.length = 0
      distinct.clear()
      // Each thread is read whole (a limit before removing repeats would lose results), and reading stops once
      // enough distinct results are found.
      for (const thread of ordered) {
        if (distinct.size >= limit) break
        try {
          const found = await this.threadDb().client.call('searchTranscript', thread.dir, plan.normalized, perThread ? 1 : Number.MAX_SAFE_INTEGER)
          for (const result of this.messageResults(byId.get(thread.id)!, plan, found)) {
            out.push(result)
            distinct.add(keyOf(result))
          }
        } catch {
          /* skip a thread that cannot be read now */
        }
      }
      return out
    }
  }

  /** Who may be matched (decided before anything is matched), and the title and project matches. */
  private searchPlan(query: string, options: ThreadSearchOptions): SearchPlan | undefined {
    const normalized = query.trim().toLowerCase()
    if (!normalized) return undefined
    const projectNameById = new Map(this.projectManager.listProjects().map((p) => [p.id, p.name]))
    const inventory = this.listAllThreads()
    let threads = options.hideSubagents ? visibleThreads(inventory) : inventory
    // Who may see a thread is decided before anything is matched, so excluded threads never use up
    // result slots or message scans.
    if (options.allow) threads = threads.filter((thread) => options.allow!(thread))
    // Bounded scans read the transcripts of the most recently updated threads only.
    const scanBudget = options.maxMessageThreads ?? Number.POSITIVE_INFINITY
    if (Number.isFinite(scanBudget) && !options.titlesOnly) threads = [...threads].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const titles: ScoredSearchResult[] = []
    const candidates: Thread[] = []
    for (const thread of threads) {
      if (thread.archivedAt && !options.includeArchived) continue
      // Skip pure empty drafts; startedAt may be backfilled above via ensureStartedAt.
      if (!thread.startedAt && isDefaultThreadName(thread.name)) continue
      const projectName = thread.projectId ? projectNameById.get(thread.projectId) : undefined
      const base = { threadId: thread.id, threadName: thread.name, projectId: thread.projectId, projectName, ...(thread.archivedAt ? { archived: true as const } : {}) }
      if (thread.name.toLowerCase().includes(normalized)) titles.push({ ...base, matchType: 'thread', score: 0 })
      if (projectName && projectName.toLowerCase().includes(normalized)) titles.push({ ...base, matchType: 'project', score: 1 })
      candidates.push(thread)
    }
    const scan = options.titlesOnly ? [] : candidates.slice(0, Number.isFinite(scanBudget) ? scanBudget : undefined)
    return { normalized, projectNameById, titles, candidates, scan }
  }

  private messageResults(thread: Thread, plan: SearchPlan, messages: Array<{ id: string; content: string }>): ScoredSearchResult[] {
    const out: ScoredSearchResult[] = []
    const projectName = thread.projectId ? plan.projectNameById.get(thread.projectId) : undefined
    for (const message of messages) {
      const content = message.content ?? ''
      const index = content.toLowerCase().indexOf(plan.normalized)
      if (index === -1) continue
      const start = Math.max(0, index - 40)
      const end = Math.min(content.length, index + plan.normalized.length + 40)
      const snippet =
        (start > 0 ? '…' : '') +
        content.slice(start, end).replace(/\s+/g, ' ').trim() +
        (end < content.length ? '…' : '')
      out.push({ threadId: thread.id, threadName: thread.name, projectId: thread.projectId, projectName, matchType: 'message', snippet, messageId: message.id, score: 2 })
    }
    return out
  }

  private finishSearch(results: ScoredSearchResult[], limit: number): ThreadSearchResult[] {
    const seen = new Set<string>()
    return results
      .sort((a, b) => a.score - b.score || a.threadName.localeCompare(b.threadName))
      .filter((result) => {
        const key = `${result.threadId}:${result.matchType}:${result.messageId ?? ''}:${result.snippet ?? ''}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      .slice(0, limit)
      .map(({ score: _score, ...rest }) => rest)
  }

  /**
   * Folders of listed threads, for reads that visit every thread (search, the index sweep). Resolving a folder
   * reads the thread's lifecycle record, which on hundreds of threads costs more than the search itself. Cleared
   * with the thread lists, so a move or a trash is never served from it.
   */
  private readonly dirCache = new Map<string, string>()

  private listedThreadDir(id: string): string {
    // Lifecycle state is checked every time (another process may have fenced or moved the thread), with one read of
    // the thread's record; only the folder's resolution is cached.
    const record = this.lifecycleStore.get(id)
    if ((record && record.state !== 'active') || (record?.parentTaskId && !this.isLifecycleVisible(record.parentTaskId))) {
      this.dirCache.delete(id)
      throw new Error(`Thread ${id} is not active`)
    }
    let dir = this.dirCache.get(id)
    if (!dir || (record && record.location !== dir)) {
      dir = this.getThreadDir(id)
      this.dirCache.set(id, dir)
    }
    return dir
  }

  private readonly indexDirty = new Map<string, { dir: string; drop?: boolean }>()
  private indexTimer?: ReturnType<typeof setTimeout>
  private sweepTimer?: ReturnType<typeof setInterval>

  /**
   * A thread in `thread.db` was saved: its index rows are brought up to date shortly (or before the next search).
   * `drop`: the thread left the lists (trashed or purged), and its rows go.
   */
  private noteIndexChange(id: string, threadDir: string, options: { drop?: boolean } = {}): void {
    this.indexDirty.set(id, options.drop ? { dir: threadDir, drop: true } : { dir: threadDir })
    if (this.indexTimer) return
    this.indexTimer = setTimeout(() => this.flushIndexNotices(), 1_000)
    this.indexTimer.unref?.()
  }

  /**
   * Sends the pending index notices; the read worker applies them before anything sent later. At shutdown (`final`)
   * drops are left out: the next start's reconcile drops every thread that is not listed, and the index is not opened
   * for them while the profile closes.
   */
  private flushIndexNotices(final = false): void {
    if (this.indexTimer) clearTimeout(this.indexTimer)
    this.indexTimer = undefined
    if (!this.indexDirty.size || !this.threadDbStore) return
    const targets = [...this.indexDirty].map(([threadId, target]) => ({ threadId, ...target })).filter((target) => !final || !target.drop)
    this.indexDirty.clear()
    if (!targets.length) return
    const closes = this.indexCloses
    this.indexUpdate = this.threadDbStore.client.callIndex('indexUpdate', this.homeDir, targets).then(() => undefined, (error: unknown) => {
      // Skipped while the index worker backs off after crashing; the client has logged that once. One sent at or
      // before closing that fails after it (its folder may be gone) is expected: the next start's reconcile catches it up.
      if ((error as NodeJS.ErrnoException | undefined)?.code === WORKER_BACKOFF_CODE || final || this.indexCloses !== closes) return
      console.warn('thread search index update failed; the next sweep catches up', { error: error instanceof Error ? error.message : String(error) })
    })
  }

  /** The last index update sent; it settles after every earlier one, since the worker applies them in order. */
  private indexUpdate?: Promise<void>

  /** Sends the pending index notices now and waits until the index has them (or they failed and were logged). */
  async flushSearchIndex(): Promise<void> {
    this.flushIndexNotices()
    await this.indexUpdate
  }

  /**
   * Threads kept in `thread.db`, with their folders. Read a few at a time, so a sweep over every thread never holds up
   * requests; threads listed while it read are added at the end.
   */
  private async databaseThreads(shouldStop: () => boolean): Promise<Array<{ threadId: string; dir: string }>> {
    const out: Array<{ threadId: string; dir: string }> = []
    const seen = new Set<string>()
    const add = (thread: Thread): void => {
      seen.add(thread.id)
      try {
        const dir = this.listedThreadDir(thread.id)
        if (ThreadDbStore.usesDb(dir)) out.push({ threadId: thread.id, dir })
      } catch {
        // A thread whose folder cannot be resolved now is not indexed now.
      }
    }
    await forEachYielding(this.listAllThreads(), add, shouldStop)
    for (const thread of this.listAllThreads()) if (!seen.has(thread.id)) add(thread)
    return out
  }

  /** The search index's first sweep while it is waited for or runs: a search waits for it (`indexedMessageResults`). */
  private firstSweep?: Promise<void>
  private sweepStopped = false
  /** Counts `stopSearchIndexSweep` calls: index work sent before one is expected to fail if it ends after it. */
  private indexCloses = 0

  /**
   * Reconciles the search index with every listed thread's database: once `after` settles (at once without it), then
   * every `intervalMs` (an hour). Between them the index follows notices: each save (`noteIndexChange`), each trash or
   * purge (the thread's rows are dropped) and each restore. A search also catches up any thread whose database files
   * changed since it was indexed. The reconcile catches what those miss (a write another process made that left the
   * file's stamp as it was, a lost notice) and drops threads no longer listed. A missing or damaged index is rebuilt by
   * the first pass, which a search waits for.
   */
  startSearchIndexSweep(intervalMs = SEARCH_INDEX_RECONCILE_MS, options: { after?: Promise<unknown> } = {}): void {
    if (this.sweepTimer || this.firstSweep) return
    this.sweepStopped = false
    let sweeping = false
    const sweep = async (): Promise<void> => {
      if (sweeping || this.sweepStopped) return
      sweeping = true
      try {
        const live = await this.databaseThreads(() => this.sweepStopped)
        if (this.sweepStopped || (!live.length && !this.threadDbStore)) return
        const closes = this.indexCloses
        this.threadDb().client.callIndex('indexReconcile', this.homeDir, live).catch((error: unknown) => {
          // A reconcile cut off by closing runs again at the next start.
          if ((error as NodeJS.ErrnoException | undefined)?.code === WORKER_BACKOFF_CODE || this.indexCloses !== closes) return
          console.warn('thread search index sweep failed', { error: error instanceof Error ? error.message : String(error) })
        })
      } finally {
        sweeping = false
      }
    }
    this.firstSweep = Promise.resolve(options.after).catch(() => undefined).then(async () => {
      if (this.sweepStopped) return
      await sweep()
      if (this.sweepStopped) return
      this.sweepTimer = setInterval(() => void sweep(), intervalMs)
      this.sweepTimer.unref?.()
    }).catch(() => undefined)
  }

  stopSearchIndexSweep(): void {
    this.indexCloses += 1
    this.sweepStopped = true
    if (this.sweepTimer) clearInterval(this.sweepTimer)
    this.sweepTimer = undefined
    this.firstSweep = undefined
    this.flushIndexNotices(true)
  }
}
