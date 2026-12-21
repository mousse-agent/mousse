/**
 * The daemon's view of the threads that live in `thread.db`: a copy of what each one holds, and the save that writes
 * only what changed.
 *
 * For each thread it keeps, per row, the row's identity (`rid`), its order and a skeleton of what was written
 * (`jsonSkeleton.ts`). A save walks the thread it is given and compares it with those skeletons: unchanged text is the
 * same string instance, so the walk costs a visit per field, not per byte, and catches every change however it was
 * made (an edit in place, a replaced object, a removal, a context change). Only rows that differ are serialized and
 * sent to the write worker.
 *
 * Rows keep their identity through edits: an object this store handed out is known by its `rid`; a replaced object
 * claims a row with its message id (the n-th occurrence of an id claims the n-th row with it); context messages,
 * which have no id, claim the row at their position.
 *
 * A save removes only rows its caller had. Every list this store hands out remembers exactly which rows it held,
 * and every object its row and the rows of the list it first came in (kept by object, so it holds after the
 * thread leaves the cache; a copy of a list, as the orchestrator saves, still knows through its objects). A save
 * may remove, or give to a new message, only rows its lists or objects held (a message with an id still updates
 * the row with that id rather than adding a second one). A save does not widen that: a list is
 * then known to hold just the rows it was saved with, objects that were already known keep what they knew, and
 * only objects new to the store learn the saved list. Data with nothing remembered (fully copied) may remove only rows this process has handed out;
 * after the cache lost a thread, rows newer than anything this process saw of it count as never handed out. Data
 * remembered from another database (one since replaced) removes nothing.
 */
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { compose, decompose, TRANSCRIPT, type StoredThreadData } from './collections'
import { fromSkeleton, sameAsSkeleton, sameSkeleton, skeletonOf, type Skeleton } from './jsonSkeleton'
import { ORD_STEP, THREAD_DB_FILE, type DbChanges, type DbInfo, type DbLoad, type SaveRequest, type SaveResult } from './threadDbEngine'
import type { BackgroundWrite, ThreadDbClient } from './threadDbClient'
import { encodeRow, type BlobPath } from './threadBlobs'

interface Row {
  rid: number
  ord: number
  id: string | null
  skel: Skeleton
  /** The thread's sequence when the row last changed. */
  seq: number
  /** Added by another process and never handed out or saved here since. */
  unseen?: boolean
  /** The row refers to blobs; removing or rewriting it may leave some unused. */
  hasBlobs?: boolean
  /** Blobs it refers to that could not be read; their references are kept while the row shows their placeholders. */
  lost?: BlobPath[]
  /** Roughly what the row holds, in characters of payload (blobs read back included), for the cache's byte cap. */
  size: number
}

/** What this store remembers about an object or array it handed out or saved. */
/**
 * What this store remembers about a list it handed out or saved (the rows it held), or about an object (its row, and
 * the rows of the list it first came in, so a copy of that list still knows what it held).
 */
/**
 * The rows a list held when it was loaded or saved: every row of its collection `coll` up to `max`, except `missing`.
 * Row ids only grow, so this stays exact for good, and one view is shared by the list and every object saved in it.
 * A view says nothing about other collections.
 */
interface View { coll: string; max: number; missing: Set<number> | null }
interface Known { dbId: string; rid?: number; view?: View }

/** The view of a list that held `held`, among the collection's rows `rows`. */
function viewOf(coll: string, held: Iterable<number>, rows: readonly Row[]): View {
  let max = 0
  const set = held instanceof Set ? (held as Set<number>) : new Set(held)
  for (const rid of set) if (rid > max) max = rid
  let missing: Set<number> | null = null
  for (const row of rows) {
    if (row.rid <= max && !set.has(row.rid)) (missing ??= new Set()).add(row.rid)
  }
  return { coll, max, missing }
}

interface Entry {
  info: DbInfo
  collections: Map<string, Row[]>
  state: Map<string, Skeleton>
  usedAt: number
  /** The sum of its rows' and state's sizes. */
  bytes: number
  /** Each state value's size (its payload's length), kept as saves and other writers replace or remove them. */
  stateSizes: Map<string, number>
}

function entryBytes(entry: Pick<Entry, 'collections' | 'stateSizes'>): number {
  let bytes = 0
  for (const size of entry.stateSizes.values()) bytes += size
  for (const rows of entry.collections.values()) for (const row of rows) bytes += row.size
  return bytes
}

/** The parts of a thread a save replaces; a part left out keeps what is stored. */
export interface ThreadDataChange {
  messages?: StoredThreadData['messages']
  agents?: StoredThreadData['agents']
  tasks?: StoredThreadData['tasks']
  /** null removes the context state. */
  contextState?: StoredThreadData['contextState'] | null
  /** null removes every subagent session. */
  mousseAgentSessions?: StoredThreadData['mousseAgentSessions'] | null
  /**
   * Called once `messages` is on disk, with each message as saved and the position: the saver's copies are then what
   * is stored, up to that position (a session's committed transcript, `OrchestratorService.isUnsavedMessage`).
   */
  onTranscriptSynced?: (sync: TranscriptSync) => void
}

/**
 * A transcript as stored at a position: each message's content by id, and the database and position it was read at or
 * saved to. A copy of a message that still matches its entry here has nothing unsaved.
 */
export interface TranscriptSync { dbId: string; seq: number; copies: ReadonlyMap<string, Skeleton> }

function syncOf(info: DbInfo, rows: readonly Row[]): TranscriptSync {
  const copies = new Map<string, Skeleton>()
  for (const row of rows) if (row.id !== null) copies.set(row.id, row.skel)
  return { dbId: info.dbId, seq: info.seq, copies }
}

export interface SaveStats { inserted: number; updated: number; deleted: number; state: number; bytes: number }

function rowId(collection: string, value: unknown): string | null {
  if (collection !== TRANSCRIPT && !/^s:.+:m$/.test(collection)) return null
  const id = (value as { id?: unknown } | null)?.id
  return typeof id === 'string' ? id : null
}

function sortRows(rows: Row[]): void {
  rows.sort((a, b) => a.ord - b.ord || a.rid - b.rid)
}

/** At most this many threads are kept in memory, and at most `MAX_CACHED_BYTES` of payload between them. */
export const MAX_CACHED_THREADS = 64
export const MAX_CACHED_BYTES = 48 * 1024 * 1024
/** How often a save also collects unused blobs, at the least. */
const COLLECT_INTERVAL_MS = 60 * 60_000

export class ThreadDbStore {
  private readonly entries = new Map<string, Entry>()
  private readonly known = new WeakMap<object, Known>()
  private readonly collectedAt = new Map<string, number>()
  /** Per thread folder, the newest sequence this process handed out or saved in full; outlives the cache. */
  private readonly observed = new Map<string, { dbId: string; seq: number }>()
  /** Saves this process made, per thread folder: two counts tell whether it saved in between, without a worker call. */
  private readonly saveCounts = new Map<string, number>()
  /** Loads a save or synchronous read had to do without a warm copy; tests assert entry points never cause one. */
  coldLoads = 0
  /** Reads of a thread's small state that did not load the thread (it was not in memory). */
  stateReads = 0
  lastSave?: SaveStats
  /**
   * Saves sent with `saveInBackground` and not settled yet, by thread folder: what they wrote and the entry it applies
   * to. Anything else that uses the folder's entry settles it first (`settleBackgroundSave`), so memory always describes
   * the database before it is read or changed. An entry with a save on its way is never dropped or replaced.
   */
  private readonly inFlight = new Map<string, InFlightSave>()
  /** How each folder's last background save ended, kept until its next one, for `settleBackgroundSave` to report. */
  private readonly backgroundResults = new Map<string, SaveStats | Error>()
  /**
   * What the read worker last said of a thread's database for a background save (`checkInBackground`), by folder. The
   * save that follows trusts it instead of asking the write worker, which may be busy writing another thread.
   */
  private readonly checkedInBackground = new Map<string, DbInfo>()
  private cachedBytes = 0
  /** The clock a use is stamped with; the idle sweep passes the same clock to `dropIdle`. */
  now: () => number = Date.now
  /** Whether a thread folder's data is held by a loaded session (set by the thread store). */
  pinned?: (dir: string) => boolean

  constructor(readonly client: ThreadDbClient, private readonly limits: { threads: number; bytes: number } = { threads: MAX_CACHED_THREADS, bytes: MAX_CACHED_BYTES }) {}

  static usesDb(dir: string): boolean {
    return existsSync(join(dir, THREAD_DB_FILE))
  }

  /**
   * A thread's rows from a load. Rows newer than anything this process saw of it (it left the cache), or every row
   * when this process never saw it, are unseen until they are handed out.
   */
  private entryFrom(dir: string, load: DbLoad): Entry {
    const seen = this.observed.get(dir)
    const horizon = seen && seen.dbId === load.info.dbId ? seen.seq : undefined
    const collections = new Map<string, Row[]>()
    for (const row of load.rows) {
      const value = JSON.parse(row.payload) as unknown
      let rows = collections.get(row.coll)
      if (!rows) collections.set(row.coll, (rows = []))
      rows.push({ rid: row.rid, ord: row.ord, id: rowId(row.coll, value), skel: skeletonOf(value) ?? null, seq: row.seq, unseen: horizon === undefined || row.seq > horizon, hasBlobs: row.hasBlobs, lost: row.missing, size: row.payload.length })
    }
    for (const rows of collections.values()) sortRows(rows)
    const state = new Map<string, Skeleton>(load.state.map((row) => [row.key, skeletonOf(JSON.parse(row.payload)) ?? null]))
    const stateSizes = new Map<string, number>(load.state.map((row) => [row.key, row.payload.length]))
    return { info: load.info, collections, state, usedAt: this.now(), bytes: entryBytes({ collections, stateSizes }), stateSizes }
  }

  private remember(dir: string, entry: Entry): Entry {
    this.drop(dir)
    this.entries.set(dir, entry)
    this.cachedBytes += entry.bytes
    this.trim(dir)
    return entry
  }

  private drop(dir: string): void {
    const entry = this.entries.get(dir)
    if (!entry) return
    this.cachedBytes -= entry.bytes
    this.entries.delete(dir)
  }

  /** An entry's size changed (a save, another writer's rows). */
  private resize(dir: string, entry: Entry, bytes: number): void {
    if (this.entries.get(dir) === entry) this.cachedBytes += bytes - entry.bytes
    entry.bytes = bytes
    this.trim(dir)
  }

  /**
   * Drops the least recently used threads past the caps, never `keep` (the one in use). The byte cap passes over
   * threads `pinned` says are loaded elsewhere: their text is shared with whoever holds it, so dropping them frees
   * little and the next save would read them again on the event loop.
   */
  private trim(keep: string): void {
    if (this.entries.size <= this.limits.threads && this.cachedBytes <= this.limits.bytes) return
    for (const dir of [...this.entries.keys()]) {
      const overCount = this.entries.size > this.limits.threads
      if (!overCount && this.cachedBytes <= this.limits.bytes) return
      if (dir === keep || this.inFlight.has(dir)) continue
      if (overCount || !this.pinned?.(dir)) this.drop(dir)
    }
  }

  /** How many threads are in memory and their payload, for tests and diagnostics. */
  cacheStats(): { threads: number; bytes: number } {
    return { threads: this.entries.size, bytes: this.cachedBytes }
  }

  /** Each cached thread's folder, its rows' and state's size in bytes, and when it was last used. */
  cacheEntries(): Array<{ dir: string; bytes: number; usedAt: number }> {
    return [...this.entries].map(([dir, entry]) => ({ dir, bytes: entry.bytes, usedAt: entry.usedAt }))
  }

  private applyChanges(entry: Entry, changes: DbChanges): void {
    for (const removed of changes.removed) {
      const rows = entry.collections.get(removed.coll)
      if (!rows) continue
      const index = rows.findIndex((row) => row.rid === removed.rid)
      if (index >= 0) rows.splice(index, 1)
    }
    const touched = new Set<string>()
    for (const row of changes.rows) {
      const value = JSON.parse(row.payload) as unknown
      let rows = entry.collections.get(row.coll)
      if (!rows) entry.collections.set(row.coll, (rows = []))
      const index = rows.findIndex((existing) => existing.rid === row.rid)
      // An edit by another process changes a row this process may well know; only a new row is unseen.
      const next: Row = { rid: row.rid, ord: row.ord, id: rowId(row.coll, value), skel: skeletonOf(value) ?? null, seq: row.seq, unseen: index >= 0 ? rows[index]!.unseen : true, hasBlobs: row.hasBlobs, lost: row.missing, size: row.payload.length }
      if (index >= 0) rows[index] = next
      else rows.push(next)
      touched.add(row.coll)
    }
    for (const coll of touched) sortRows(entry.collections.get(coll)!)
    for (const key of changes.removedState) {
      entry.state.delete(key)
      entry.stateSizes.delete(key)
    }
    for (const row of changes.state) {
      entry.state.set(row.key, skeletonOf(JSON.parse(row.payload)) ?? null)
      entry.stateSizes.set(row.key, row.payload.length)
    }
    entry.info = changes.info
  }

  /**
   * The thread's current rows: from memory when no other writer moved it, otherwise caught up first. `checked`: a
   * background save's, which trusts what `checkInBackground` found when memory is still at that point; another
   * process's write since then makes its save conflict, and it is redone as `save` redoes one.
   */
  private fresh(dir: string, checked = false): Entry {
    this.settleBackgroundSave(dir)
    const entry = this.entries.get(dir)
    const seen = checked ? this.checkedInBackground.get(dir) : undefined
    if (entry && seen && seen.dbId === entry.info.dbId && seen.seq === entry.info.seq && seen.epoch === entry.info.epoch) {
      entry.usedAt = this.now()
      return entry
    }
    if (!entry) {
      this.coldLoads += 1
      return this.remember(dir, this.entryFrom(dir, this.client.callSync('load', dir)))
    }
    const info = this.client.callSync('info', dir)
    if (info.dbId !== entry.info.dbId) return this.remember(dir, this.entryFrom(dir, this.client.callSync('load', dir)))
    if (info.seq !== entry.info.seq || info.epoch !== entry.info.epoch) {
      const changes = this.client.callSync('changes', dir, entry.info.seq, entry.info.epoch)
      if (changes.reset) return this.remember(dir, this.entryFrom(dir, changes))
      if (changes.info.dbId !== entry.info.dbId || changes.info.seq < entry.info.seq) {
        return this.remember(dir, this.entryFrom(dir, this.client.callSync('load', dir)))
      }
      this.applyChanges(entry, changes)
      this.resize(dir, entry, entryBytes(entry))
    }
    entry.usedAt = this.now()
    this.entries.delete(dir)
    this.entries.set(dir, entry)
    return entry
  }

  isWarm(dir: string): boolean {
    return this.entries.has(dir)
  }

  /** Loads a thread off the event loop, so later synchronous reads and saves find it in memory. */
  async warm(dir: string): Promise<void> {
    if (this.entries.has(dir)) return
    const load = await this.client.call('load', dir)
    if (this.inFlight.has(dir)) return
    const current = this.entries.get(dir)
    if (current && current.info.dbId === load.info.dbId && current.info.seq >= load.info.seq) return
    this.remember(dir, this.entryFrom(dir, load))
  }

  /**
   * Brings the thread's entry up to what is committed, off the event loop: the read worker loads the thread, or says
   * whether another writer moved it and reads what changed. Nothing here asks the write worker, so a save of another
   * thread it is still writing does not hold this up. Returns the entry's revision for `loadAt` and `stateAt`, or
   * undefined when the thread's own background save is on its way, or its entry changed (a save, a load, a drop) while
   * the read worker answered; the caller then reads it the synchronous way, which settles that save first.
   */
  async refresh(dir: string): Promise<CacheRevision | undefined> {
    if (this.inFlight.has(dir)) return undefined
    const entry = this.entries.get(dir)
    const before = entry?.info
    // Nothing that changed the entry, or a save of it, ran while the read worker answered.
    const unchanged = (): boolean => !this.inFlight.has(dir) && this.entries.get(dir) === entry && entry?.info === before
    if (entry && before) {
      const info = await this.client.call('info', dir)
      if (!unchanged()) return undefined
      if (info.dbId === before.dbId) {
        if (info.seq !== before.seq || info.epoch !== before.epoch) {
          const changes = await this.client.call('changes', dir, before.seq, before.epoch)
          if (!unchanged()) return undefined
          if (changes.reset) return this.revisionOf(dir, this.remember(dir, this.entryFrom(dir, changes)))
          if (changes.info.dbId !== before.dbId || changes.info.seq < before.seq) return undefined
          this.applyChanges(entry, changes)
          this.resize(dir, entry, entryBytes(entry))
        }
        return this.revisionOf(dir, entry)
      }
    }
    // Not in memory, or the database was replaced since.
    const load = await this.client.call('load', dir)
    if (!unchanged()) return undefined
    return this.revisionOf(dir, this.remember(dir, this.entryFrom(dir, load)))
  }

  private revisionOf(dir: string, entry: Entry): CacheRevision {
    entry.usedAt = this.now()
    this.entries.delete(dir)
    this.entries.set(dir, entry)
    return { dir, entry, info: entry.info }
  }

  /** Whether the thread's entry is still at `revision`: nothing saved, loaded or dropped it since, and no save is on its way. */
  isCurrent(revision: CacheRevision): boolean {
    return !this.inFlight.has(revision.dir) && this.entries.get(revision.dir) === revision.entry && (revision.entry as Entry).info === revision.info
  }

  /** What `load` returns, from the entry at `revision` with no worker call; undefined once it is no longer there. */
  loadAt(revision: CacheRevision): StoredThreadData | undefined {
    if (!this.isCurrent(revision)) return undefined
    return this.materialize(revision.dir, revision.entry as Entry)
  }

  /** What `readState` returns, from the entry at `revision` with no worker call; undefined once it is no longer there. */
  stateAt(revision: CacheRevision): { agents: unknown[]; tasks: unknown[]; sessions: number } | undefined {
    if (!this.isCurrent(revision)) return undefined
    const { state } = revision.entry as Entry
    const list = (key: string): unknown[] => {
      const skel = state.get(key)
      const value = skel === undefined ? undefined : fromSkeleton<unknown>(skel)
      return Array.isArray(value) ? value : []
    }
    return { agents: list('agents'), tasks: list('tasks'), sessions: list('sessions').length }
  }

  forget(dir: string): void {
    this.settleBackgroundSave(dir)
    this.drop(dir)
  }

  /**
   * Drops threads not used for `idleMs` that no loaded session holds, and returns their folders. A thread something
   * read whole without a session (a gauge, a bot, an export) otherwise stays until the caps push it out.
   */
  dropIdle(idleMs: number, now = this.now()): string[] {
    const dropped: string[] = []
    for (const [dir, entry] of [...this.entries]) {
      if (now - entry.usedAt < idleMs || this.pinned?.(dir) || this.inFlight.has(dir)) continue
      this.drop(dir)
      dropped.push(dir)
    }
    return dropped
  }

  forgetAll(): void {
    for (const dir of new Set([...this.inFlight.keys(), ...this.collecting.keys()])) this.settleBackgroundSave(dir)
    this.entries.clear()
    this.cachedBytes = 0
  }

  /** What `loadThreadData` returns: new objects every time, each known by its row. */
  load(dir: string): StoredThreadData {
    return this.materialize(dir, this.fresh(dir))
  }

  /**
   * `load` that builds the thread's data only when a field is first read. For a save that may not look at the
   * transcript (saving agents or tasks), which then costs nothing for the transcript.
   */
  loadLazy(dir: string, options: { checked?: boolean } = {}): StoredThreadData {
    const entry = this.fresh(dir, options.checked)
    let data: StoredThreadData | undefined
    const get = (): StoredThreadData => (data ??= this.materialize(dir, entry))
    const lazy = {} as StoredThreadData
    for (const key of ['messages', 'agents', 'tasks', 'contextState', 'mousseAgentSessions'] as const) {
      Object.defineProperty(lazy, key, { enumerable: true, configurable: true, get: () => get()[key] })
    }
    return lazy
  }

  /**
   * Small state values (agents, tasks, session headers) without building the transcript. A thread not in memory is
   * read from its state table alone and is not kept: the restart pass reads this for every thread nobody opened.
   */
  readState(dir: string): { agents: unknown[]; tasks: unknown[]; sessions: number } {
    let get: (key: string) => unknown
    if (this.entries.has(dir)) {
      const entry = this.fresh(dir)
      get = (key) => {
        const skel = entry.state.get(key)
        return skel === undefined ? undefined : fromSkeleton<unknown>(skel)
      }
    } else {
      this.stateReads += 1
      const rows = new Map(this.client.callSync('state', dir).state.map((row) => [row.key, row.payload]))
      get = (key) => {
        const payload = rows.get(key)
        return payload === undefined ? undefined : (JSON.parse(payload) as unknown)
      }
    }
    const list = (key: string): unknown[] => {
      const value = get(key)
      return Array.isArray(value) ? value : []
    }
    return { agents: list('agents'), tasks: list('tasks'), sessions: list('sessions').length }
  }

  private materialize(dir: string, entry: Entry): StoredThreadData {
    const { dbId } = entry.info
    const collections = new Map<string, unknown[]>()
    for (const [coll, rows] of entry.collections) {
      const items = rows.map((row) => {
        row.unseen = false
        const value = fromSkeleton<unknown>(row.skel)
        return value
      })
      const view: View = { coll, max: rows.reduce((max, row) => Math.max(max, row.rid), 0), missing: null }
      items.forEach((value, index) => {
        if (value && typeof value === 'object') this.known.set(value, { dbId, rid: rows[index]!.rid, view })
      })
      this.known.set(items, { dbId, view })
      collections.set(coll, items)
    }
    const state = new Map<string, unknown>()
    for (const [key, skel] of entry.state) state.set(key, fromSkeleton(skel))
    const data = compose(collections, state)
    // Every list the data holds is known, the empty ones `compose` made too (a session with no messages yet).
    for (const [coll, items] of decompose(data).collections) {
      if (!this.known.has(items)) this.known.set(items, { dbId, view: { coll, max: 0, missing: null } })
    }
    this.observed.set(dir, { dbId, seq: entry.info.seq })
    return data
  }

  /**
   * The thread's transcript as memory holds it, by message id, with the position it is at: what a session loaded from
   * it holds (`TranscriptSync`). Undefined when the thread is not in memory.
   */
  transcriptSync(dir: string): TranscriptSync | undefined {
    const entry = this.entries.get(dir)
    return entry && syncOf(entry.info, entry.collections.get(TRANSCRIPT) ?? [])
  }

  /** `transcriptSync` of the entry at `revision`; undefined once it is no longer there. */
  transcriptSyncAt(revision: CacheRevision): TranscriptSync | undefined {
    if (!this.isCurrent(revision)) return undefined
    const entry = revision.entry as Entry
    return syncOf(entry.info, entry.collections.get(TRANSCRIPT) ?? [])
  }

  /** The thread's database info as memory last read or saved it, with no worker call; undefined when not in memory. */
  cachedInfo(dir: string): DbInfo | undefined {
    return this.entries.get(dir)?.info
  }

  info(dir: string): DbInfo {
    return this.fresh(dir).info
  }

  /** How many saves this process made to the thread; read from memory, never from the database. */
  saveCount(dir: string): number {
    return this.saveCounts.get(dir) ?? 0
  }

  messageCount(dir: string): number {
    const entry = this.entries.get(dir)
    if (entry) return this.fresh(dir).collections.get(TRANSCRIPT)?.length ?? 0
    return this.client.callSync('summary', dir).messages
  }

  /**
   * Writes what differs between `change` and the stored thread, in one transaction, and returns once it is on disk.
   * Throws if it could not be saved; memory then still describes what is on disk.
   */
  save(dir: string, change: ThreadDataChange): SaveStats {
    for (let attempt = 0; ; attempt++) {
      const entry = this.fresh(dir)
      const plan = this.plan(entry, change)
      const collectDue = Date.now() - (this.collectedAt.get(dir) ?? 0) > COLLECT_INTERVAL_MS
      if (!plan.request.inserts.length && !plan.request.updates.length && !plan.request.deletes.length && !plan.request.state.length) {
        // Nothing to write; unused blobs are still collected when that is due.
        if (collectDue) {
          this.client.callSync('collectBlobs', dir)
          this.collectedAt.set(dir, Date.now())
        }
        this.registerObjects(entry, plan, [])
        this.noteTranscriptSynced(plan, entry.info)
        return (this.lastSave = { inserted: 0, updated: 0, deleted: 0, state: 0, bytes: 0 })
      }
      // Blobs no row needs any more are collected at least hourly, also when no blob-bearing row changed now
      // (an attachment removed while its blob was still too new to collect).
      if (collectDue) plan.request.collectBlobs = true
      const result = this.client.callSync('save', dir, plan.request)
      if (result.ok && plan.request.collectBlobs) this.collectedAt.set(dir, Date.now())
      if (!result.ok) {
        // Another process wrote between our look and our write; look again and redo the difference.
        if (attempt >= 3) throw new Error('Thread data kept changing during the save')
        continue
      }
      this.commit(dir, entry, plan, result.rids, result.info)
      this.saveCounts.set(dir, this.saveCount(dir) + 1)
      const stats: SaveStats = {
        inserted: plan.request.inserts.length,
        updated: plan.request.updates.length,
        deleted: plan.request.deletes.length,
        state: plan.request.state.length,
        bytes: plan.bytes
      }
      return (this.lastSave = stats)
    }
  }

  /**
   * `save` that does not wait for the write: what differs is worked out now, from the thread as it is now, and sent to
   * the write worker, and the event loop runs on while the worker commits it with the same durability. Memory takes the
   * result once the worker answers (`done`), or as soon as anything else uses the thread's entry, which first waits for
   * the answer (`settleBackgroundSave`): every later read or save of the thread finishes this one first, in order. A
   * save another process got in ahead of is redone at once, as `save` redoes it. A failure rejects `done`, and memory
   * then still describes what is on disk.
   */
  saveInBackground(dir: string, change: ThreadDataChange): Promise<SaveStats> {
    const entry = this.fresh(dir, true)
    this.checkedInBackground.delete(dir)
    this.backgroundResults.delete(dir)
    const plan = this.plan(entry, change)
    const collectDue = Date.now() - (this.collectedAt.get(dir) ?? 0) > COLLECT_INTERVAL_MS
    if (!plan.request.inserts.length && !plan.request.updates.length && !plan.request.deletes.length && !plan.request.state.length) {
      // Nothing to write: the data is known by its rows, as `save` leaves it. The hourly collection of unused blobs goes
      // to the write worker as well, behind what it is writing, rather than making the loop wait for it; the save is done
      // (and its caller keeps the thread's lock) until the collection is, and fails with it, as `save` does.
      this.registerObjects(entry, plan, [])
      this.noteTranscriptSynced(plan, entry.info)
      const stats: SaveStats = (this.lastSave = { inserted: 0, updated: 0, deleted: 0, state: 0, bytes: 0 })
      return collectDue ? this.collectInBackground(dir, stats) : Promise.resolve(stats)
    }
    if (collectDue) plan.request.collectBlobs = true
    let resolve!: (stats: SaveStats) => void
    let reject!: (error: Error) => void
    const done = new Promise<SaveStats>((res, rej) => { resolve = res; reject = rej })
    const write = this.client.writeInBackground('save', dir, plan.request)
    this.inFlight.set(dir, { entry, plan, change, write, resolve, reject })
    void write.done.then(() => this.settleBackgroundSave(dir), () => this.settleBackgroundSave(dir))
    return done
  }

  /** Collections of unused blobs sent by a background save that had nothing else to write, by thread folder. */
  private readonly collecting = new Map<string, { write: BackgroundWrite<number>; stats: SaveStats }>()

  /**
   * The hourly collection of unused blobs for a background save with nothing else to write, sent to the write worker
   * without waiting for it; the worker runs it in order with the writes around it. Like a background save, anything
   * else that uses the thread's entry finishes it first (`settleBackgroundSave`), and its result is the save's: `stats`
   * once done, or its failure (it is then due again).
   */
  private collectInBackground(dir: string, stats: SaveStats): Promise<SaveStats> {
    const write = this.client.writeInBackground('collectBlobs', dir)
    const pending = { write, stats }
    this.collecting.set(dir, pending)
    const settled = (): SaveStats => {
      this.settleCollect(dir, pending)
      const result = this.backgroundResults.get(dir)
      if (result instanceof Error) throw result
      return stats
    }
    return write.done.then(settled, settled)
  }

  /** Takes the collection's answer (waiting for it when it has not come) once, as `settleBackgroundSave` takes a save's. */
  private settleCollect(dir: string, pending: { write: BackgroundWrite<number>; stats: SaveStats }): void {
    if (this.collecting.get(dir) !== pending) return
    this.collecting.delete(dir)
    try {
      pending.write.wait()
      this.collectedAt.set(dir, Date.now())
      this.backgroundResults.set(dir, pending.stats)
    } catch (error) {
      this.backgroundResults.set(dir, error instanceof Error ? error : new Error(String(error)))
    }
  }

  /**
   * Brings the thread's entry up to what is committed before a background save, off the event loop: the read worker
   * loads a thread not in memory, or says whether another writer moved it and reads what changed (`refresh`). The save
   * that follows trusts that instead of asking the write worker, which may be busy writing another thread, so neither a
   * warm nor a cold thread makes the loop wait. When the entry changed meanwhile (its own save, a load, a drop), nothing
   * is trusted and the save catches up the synchronous way.
   */
  async checkInBackground(dir: string): Promise<void> {
    this.checkedInBackground.delete(dir)
    const revision = await this.refresh(dir)
    if (revision && this.isCurrent(revision)) this.checkedInBackground.set(dir, revision.info)
  }

  /** The thread's message count from memory alone, with no worker call; undefined when it is not in memory. */
  cachedMessageCount(dir: string): number | undefined {
    const entry = this.entries.get(dir)
    return entry ? entry.collections.get(TRANSCRIPT)?.length ?? 0 : undefined
  }

  /** Whether a background save of the thread is on its way. */
  hasBackgroundSave(dir: string): boolean {
    return this.inFlight.has(dir)
  }

  /**
   * Finishes the thread's background save, if one is on its way: waits for the worker's answer synchronously when it has
   * not come yet, then commits it to memory exactly as `save` does, or redoes a save another process got in ahead of.
   * Never throws: the save's own promise carries its failure. Returns how the folder's last background save ended
   * (undefined when it never made one), also when it had already settled.
   */
  settleBackgroundSave(dir: string): SaveStats | Error | undefined {
    const collect = this.collecting.get(dir)
    if (collect) this.settleCollect(dir, collect)
    const pending = this.inFlight.get(dir)
    if (!pending) return this.backgroundResults.get(dir)
    this.inFlight.delete(dir)
    const { entry, plan, change, write } = pending
    try {
      const result = write.wait()
      if (!result.ok) {
        // Another process wrote between our look and our write: look again and redo the difference, as `save` does.
        const redone = this.save(dir, change)
        this.backgroundResults.set(dir, redone)
        pending.resolve(redone)
        return redone
      }
      if (plan.request.collectBlobs) this.collectedAt.set(dir, Date.now())
      this.commit(dir, entry, plan, result.rids, result.info)
      this.saveCounts.set(dir, this.saveCount(dir) + 1)
      const stats: SaveStats = {
        inserted: plan.request.inserts.length,
        updated: plan.request.updates.length,
        deleted: plan.request.deletes.length,
        state: plan.request.state.length,
        bytes: plan.bytes
      }
      this.lastSave = stats
      this.backgroundResults.set(dir, stats)
      pending.resolve(stats)
      return stats
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error))
      this.backgroundResults.set(dir, failure)
      pending.reject(failure)
      return failure
    }
  }

  /**
   * Whether `save(dir, change)` would write anything: a dry run of the save's comparison, with nothing written or
   * remembered. A save that has nothing to write still moves nothing, but a caller that must not move the thread's
   * time (`updatedAt`) asks first.
   */
  unsaved(dir: string, change: ThreadDataChange): boolean {
    const request = this.plan(this.fresh(dir), change).request
    return request.inserts.length > 0 || request.updates.length > 0 || request.deletes.length > 0 || request.state.length > 0
  }

  /** Whether the thread stores a state value under `key` (`context`: it has a model context). */
  hasState(dir: string, key: string): boolean {
    return this.fresh(dir).state.has(key)
  }

  private plan(entry: Entry, change: ThreadDataChange): Plan {
    const target = new Map<string, unknown[]>()
    const targetState = new Map<string, unknown | null>()
    const replacedPrefixes: string[] = []
    if (change.messages !== undefined) target.set(TRANSCRIPT, change.messages)
    if (change.agents !== undefined) targetState.set('agents', change.agents)
    if (change.tasks !== undefined) targetState.set('tasks', change.tasks)
    if (change.contextState !== undefined) {
      targetState.set('contextState', change.contextState ?? null)
    }
    if (change.mousseAgentSessions !== undefined) {
      replacedPrefixes.push('s:')
      const sessions = change.mousseAgentSessions ?? []
      targetState.set('sessions', null)
      if (sessions.length) {
        const parts = decompose({ messages: [], agents: [], tasks: [], mousseAgentSessions: sessions })
        for (const [coll, items] of parts.collections) if (coll.startsWith('s:')) target.set(coll, items)
        targetState.set('sessions', parts.state.get('sessions'))
      }
    }
    // A collection that is part of a replaced group but no longer present (a retired list dropped, a session gone).
    for (const coll of entry.collections.keys()) {
      if (!target.has(coll) && replacedPrefixes.some((prefix) => coll.startsWith(prefix))) target.set(coll, [])
    }

    const plan: Plan = {
      request: { baseSeq: entry.info.seq, epochBump: false, inserts: [], updates: [], deletes: [], state: [] },
      ...(change.messages !== undefined && change.onTranscriptSynced ? { onTranscriptSynced: change.onTranscriptSynced } : {}),
      collections: new Map(),
      state: new Map(),
      stateSizes: new Map(),
      bytes: 0,
      moved: new Map(),
      blobHashes: new Set()
    }
    for (const [coll, items] of target) this.planCollection(entry, coll, items, plan)
    for (const [key, value] of targetState) {
      const current = entry.state.get(key)
      if (value === null || value === undefined) {
        if (entry.state.has(key)) {
          plan.request.state.push({ key, payload: null })
          plan.state.set(key, null)
        }
        continue
      }
      // One conversion gives both what is written and what is remembered.
      const skel = skeletonOf(value) ?? null
      if (current !== undefined && sameSkeleton(skel, current)) continue
      const payload = JSON.stringify(skel)
      plan.bytes += payload.length
      plan.request.state.push({ key, payload })
      plan.state.set(key, skel)
      plan.stateSizes.set(key, payload.length)
    }
    return plan
  }

  private planCollection(entry: Entry, coll: string, items: unknown[], plan: Plan): void {
    const old = entry.collections.get(coll) ?? []
    const dbId = entry.info.dbId
    // What the caller's data held: the rows of the lists it came from and of the objects it holds.
    let tracked = false
    let stale = false
    const own = new Set<number>()
    // Each distinct view once: the objects of one list share theirs.
    const views = new Set<View>()
    const note = (value: unknown): Known | undefined => {
      const found = value && typeof value === 'object' ? this.known.get(value) : undefined
      if (!found) return undefined
      if (found.dbId !== dbId) {
        stale = true
        return undefined
      }
      tracked = true
      if (found.rid !== undefined) own.add(found.rid)
      // An object from another collection (a context message moved into the transcript) brings only its own row.
      if (found.view && found.view.coll === coll) views.add(found.view)
      return found
    }
    note(items)
    const ridOf = items.map((item) => note(item)?.rid)
    // Views that lacked no row cover everything up to the largest of them; the few others are asked in turn.
    let cover = 0
    const partial: View[] = []
    for (const view of views) {
      if (view.missing?.size) partial.push(view)
      else if (view.max > cover) cover = view.max
    }
    partial.sort((a, b) => b.max - a.max)
    const held = { has: (rid: number): boolean => {
      if (rid <= cover || own.has(rid)) return true
      for (const view of partial) {
        if (view.max < rid) return false
        if (!view.missing!.has(rid)) return true
      }
      return false
    } }
    /**
     * Rows the caller had: those it may remove, and the only ones a new message may take the place of. The model
     * context and subagent sessions are written only by the thread's owner, so a save replaces them whole.
     */
    const wholeReplace = coll !== TRANSCRIPT
    const seen = (row: Row): boolean => (wholeReplace ? true : stale ? false : tracked ? held.has(row.rid) : !row.unseen)
    const byRid = new Map<number, Row>(old.map((row) => [row.rid, row]))
    const visible = old.filter(seen)
    const byId = new Map<string, Row[]>()
    for (const row of visible) {
      if (row.id === null) continue
      let list = byId.get(row.id)
      if (!list) byId.set(row.id, (list = []))
      list.push(row)
    }
    const claimed = new Set<number>()
    const matches: Array<Row | undefined> = new Array(items.length)
    const hasIds = coll === TRANSCRIPT || /^s:.+:m$/.test(coll)
    for (let j = 0; j < items.length; j++) {
      const item = items[j]
      let row: Row | undefined
      const rid = ridOf[j]
      if (rid !== undefined) {
        const candidate = byRid.get(rid)
        if (candidate && !claimed.has(candidate.rid)) row = candidate
      }
      if (!row && hasIds) {
        const id = rowId(coll, item)
        if (id !== null) {
          row = byId.get(id)?.find((candidate) => !claimed.has(candidate.rid))
          // A message id names one message: a row with it that the caller's lists did not hold (written again after
          // an undo and redo) is still this message, and is updated rather than duplicated. A row this process has
          // not seen yet is taken only when it holds the same message: another writer may reuse an id.
          row ??= old.find((candidate) => candidate.id === id && !claimed.has(candidate.rid) && (!candidate.unseen || sameAsSkeleton(item, candidate.skel)))
        }
      }
      if (!row && !hasIds) {
        // Positions among the rows the caller saw: a row another writer appended is not taken for a new one.
        const candidate = visible[j]
        if (candidate && !claimed.has(candidate.rid)) row = candidate
      }
      if (row) {
        claimed.add(row.rid)
        matches[j] = row
      }
    }
    // Kept rows must stay in their stored order; a row that would move is written again instead.
    let lastOrd = -Infinity
    // A row written again because it moved keeps the blob references it could not read.
    const formerLost: Array<BlobPath[] | undefined> = new Array(items.length)
    for (let j = 0; j < items.length; j++) {
      const row = matches[j]
      if (!row) continue
      if (row.ord > lastOrd) lastOrd = row.ord
      else {
        formerLost[j] = row.lost
        claimed.delete(row.rid)
        matches[j] = undefined
        plan.request.epochBump = true
      }
    }
    const survivors: Row[] = []
    for (const row of old) {
      if (claimed.has(row.rid)) continue
      if (seen(row)) {
        plan.request.deletes.push({ rid: row.rid, coll })
        if (row.hasBlobs) plan.request.collectBlobs = true
      } else survivors.push(row)
    }

    // Orders for new rows: between the rows they sit between, or after the last one.
    const ords: number[] = new Array(items.length)
    let renumber = false
    let prev = 0
    for (let j = 0; j < items.length; ) {
      if (matches[j]) {
        prev = matches[j]!.ord
        ords[j] = prev
        j++
        continue
      }
      let k = j
      while (k < items.length && !matches[k]) k++
      const count = k - j
      const next = k < items.length ? matches[k]!.ord : Infinity
      if (next === Infinity) {
        for (let i = 0; i < count; i++) ords[j + i] = prev + ORD_STEP * (i + 1)
      } else if (next - prev > count) {
        const step = (next - prev) / (count + 1)
        for (let i = 0; i < count; i++) ords[j + i] = Math.floor(prev + step * (i + 1))
      } else {
        renumber = true
        const step = (next - prev) / (count + 1)
        for (let i = 0; i < count; i++) ords[j + i] = prev + step * (i + 1)
      }
      prev = ords[k - 1]!
      j = k
    }
    if (renumber) {
      plan.request.epochBump = true
      const merged: Array<{ ord: number; j?: number; row?: Row }> = [
        ...items.map((_, j) => ({ ord: ords[j]!, j })),
        ...survivors.map((row) => ({ ord: row.ord, row }))
      ].sort((a, b) => a.ord - b.ord)
      merged.forEach((slot, index) => {
        const ord = (index + 1) * ORD_STEP
        if (slot.j !== undefined) ords[slot.j] = ord
        else if (slot.row && slot.row.ord !== ord) {
          plan.request.updates.push({ rid: slot.row.rid, coll, ord })
          plan.moved.set(slot.row.rid, ord)
        }
      })
    }

    const planned: PlannedRow[] = []
    for (let j = 0; j < items.length; j++) {
      const item = items[j]
      const row = matches[j]
      const ord = ords[j]!
      if (row) {
        const same = sameAsSkeleton(item, row.skel)
        if (same && row.ord === ord) {
          planned.push({ item, rid: row.rid, ord, skel: row.skel, seq: row.seq, hasBlobs: row.hasBlobs, lost: row.lost, size: row.size })
          continue
        }
        if (same) {
          plan.request.updates.push({ rid: row.rid, coll, ord })
          planned.push({ item, rid: row.rid, ord, skel: row.skel, hasBlobs: row.hasBlobs, lost: row.lost, size: row.size })
          continue
        }
        // The payload is the skeleton serialized, so what is written and what is remembered can never differ.
        const skel = skeletonOf(item) ?? null
        const encoded = this.encode(skel, row.lost, plan)
        if (row.hasBlobs) plan.request.collectBlobs = true
        plan.request.updates.push({ rid: row.rid, coll, ord, payload: encoded.payload, blobPaths: encoded.blobPaths })
        planned.push({ item, rid: row.rid, ord, skel, hasBlobs: encoded.blobPaths !== null, lost: encoded.kept, size: encoded.size })
      } else {
        const skel = skeletonOf(item) ?? null
        const encoded = this.encode(skel, formerLost[j], plan)
        const tmp = plan.request.inserts.length
        plan.request.inserts.push({ tmp, coll, ord, payload: encoded.payload, blobPaths: encoded.blobPaths })
        planned.push({ item, tmp, ord, skel, hasBlobs: encoded.blobPaths !== null, lost: encoded.kept, size: encoded.size })
      }
    }
    plan.collections.set(coll, { planned, survivors, items })
  }

  /** A row's payload with images and long text moved to blobs, and the blobs added to the save. */
  private encode(skel: Skeleton, lost: BlobPath[] | undefined, plan: Plan): { payload: string; blobPaths: string | null; kept?: BlobPath[]; size: number } {
    const encoded = encodeRow(skel, lost)
    plan.bytes += encoded.payload.length
    let size = encoded.payload.length
    for (const blob of encoded.blobs) {
      size += blob.data.length
      if (plan.blobHashes.has(blob.sha256)) continue
      plan.blobHashes.add(blob.sha256)
      ;(plan.request.blobs ??= []).push(blob)
      plan.bytes += blob.data.length
    }
    // References still missing their blob, kept so a later save keeps them too.
    const kept = encoded.paths?.filter((ref) => lost?.some((missing) => missing.sha256 === ref.sha256 && missing.kind === ref.kind))
    return { payload: encoded.payload, blobPaths: encoded.paths ? JSON.stringify(encoded.paths) : null, kept: kept?.length ? kept : undefined, size }
  }

  /** After a save, each list is known to hold exactly the rows it was saved with, and each object its row. */
  /**
   * Tells the saver its transcript is on disk (`ThreadDataChange.onTranscriptSynced`): each message as this save worked
   * it out (written, or already stored the same), at the position the save left the thread. A save with nothing to
   * write tells it too: what it held is what is stored.
   */
  private noteTranscriptSynced(plan: Plan, info: DbInfo): void {
    const synced = plan.onTranscriptSynced
    const planned = plan.collections.get(TRANSCRIPT)?.planned
    if (!synced || !planned) return
    const copies = new Map<string, Skeleton>()
    for (const slot of planned) {
      const id = rowId(TRANSCRIPT, slot.item)
      if (id !== null) copies.set(id, slot.skel)
    }
    synced({ dbId: info.dbId, seq: info.seq, copies })
  }

  private registerObjects(entry: Entry, plan: Plan, rids: number[]): void {
    const dbId = entry.info.dbId
    for (const [coll, { planned, items }] of plan.collections) {
      const saved = new Set<number>()
      for (const slot of planned) {
        const rid = slot.rid ?? rids[slot.tmp!]
        if (rid !== undefined) saved.add(rid)
      }
      const view = viewOf(coll, saved, entry.collections.get(coll) ?? [])
      for (const slot of planned) {
        const rid = slot.rid ?? rids[slot.tmp!]
        if (rid === undefined || !slot.item || typeof slot.item !== 'object') continue
        const before = this.known.get(slot.item)
        // An object already known keeps the list it knew; a new one learns the list it was saved in.
        if (before && before.dbId === dbId && before.rid === rid) continue
        this.known.set(slot.item, { dbId, rid, view })
      }
      this.known.set(items, { dbId, view })
    }
  }

  private commit(dir: string, entry: Entry, plan: Plan, rids: number[], info: DbInfo): void {
    for (const [coll, { planned, survivors }] of plan.collections) {
      const rows: Row[] = planned.map((slot) => {
        const rid = slot.rid ?? rids[slot.tmp!]!
        // Unchanged rows keep their sequence; written ones (and moved ones) take this save's.
        return { rid, ord: slot.ord, id: rowId(coll, slot.item), skel: slot.skel, seq: slot.seq ?? info.seq, hasBlobs: slot.hasBlobs, lost: slot.lost, size: slot.size }
      })
      for (const survivor of survivors) {
        const moved = plan.moved.get(survivor.rid)
        rows.push(moved === undefined ? survivor : { ...survivor, ord: moved, seq: info.seq })
      }
      sortRows(rows)
      if (rows.length) entry.collections.set(coll, rows)
      else entry.collections.delete(coll)
    }
    for (const [key, skel] of plan.state) {
      if (skel === null) {
        entry.state.delete(key)
        entry.stateSizes.delete(key)
      } else {
        entry.state.set(key, skel)
        entry.stateSizes.set(key, plan.stateSizes.get(key) ?? JSON.stringify(skel).length)
      }
    }
    entry.info = info
    this.registerObjects(entry, plan, rids)
    this.noteTranscriptSynced(plan, info)
    this.resize(dir, entry, entryBytes(entry))
    // A save that left nothing unseen in place means this process has seen the thread up to here.
    const unseenLeft = [...entry.collections.values()].some((rows) => rows.some((row) => row.unseen))
    if (!unseenLeft && entry.info.dbId === this.observed.get(dir)?.dbId) this.observed.set(dir, { dbId: entry.info.dbId, seq: info.seq })
  }
}

/** A thread's entry as `refresh` left it: a save, a load or a drop of the entry since moves it on. */
export interface CacheRevision { readonly dir: string; readonly entry: object; readonly info: DbInfo }

interface InFlightSave {
  entry: Entry
  plan: Plan
  change: ThreadDataChange
  write: BackgroundWrite<SaveResult>
  resolve: (stats: SaveStats) => void
  reject: (error: Error) => void
}

/** `seq` is set for a row left exactly as it was. */
interface PlannedRow { item: unknown; rid?: number; tmp?: number; ord: number; skel: Skeleton; seq?: number; hasBlobs?: boolean; lost?: BlobPath[]; size: number }

interface Plan {
  request: SaveRequest
  /** `ThreadDataChange.onTranscriptSynced` of the change this plan saves. */
  onTranscriptSynced?: (sync: TranscriptSync) => void
  collections: Map<string, { planned: PlannedRow[]; survivors: Row[]; items: unknown[] }>
  state: Map<string, Skeleton | null>
  /** The payload length of each state value the save writes. */
  stateSizes: Map<string, number>
  bytes: number
  moved: Map<number, number>
  blobHashes: Set<string>
}
