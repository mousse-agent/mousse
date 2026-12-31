import { createHash } from 'node:crypto'
import { folderConnected, knownWorktreeFolders, spareWorktreeBases, worktreeContainers, WORKTREE_TRASH_FOLDER } from '../worktree/worktreeLayout'
import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { STORAGE_USAGE_KINDS, STORAGE_USAGE_PARTS, type StorageUsageEntry, type StorageUsageKind, type StorageUsagePart, type StorageUsageSnapshot } from '../../shared/storage'
import { THREAD_SENT_FILES_FOLDER } from '../../shared/bridge/threadFiles'
import { SHOWN_FILES_FOLDER } from '../../shared/handedFiles'
import { isSubagentThread } from '../../shared/threadLineage'
import type { Project, Thread } from '../../shared/types'
import { atomicWriteFileSync } from '../data/AtomicFs'
import { INDEX_FILE } from '../data/threadDb/threadIndex'
import type { WorktreeList } from '../worktree/WorktreeList'
import { measureTree, skipKey, type Measurement } from './diskMeasure'
import { assertLifecyclePath, type ResourceLifecycleStore } from './ResourceLifecycleStore'

const SCAN_BUDGET_MS = 20_000
const SCAN_ENTRY_BUDGET = 1_000_000
const REST_MS = 2_000
const FIRST_SCAN_DELAY_MS = 2 * 60_000
const SCAN_INTERVAL_MS = 6 * 60 * 60_000
/** The Bridge refuses a result over 64 KiB; the whole reply, names included, is kept well under it. */
export const USAGE_SNAPSHOT_MAX_BYTES = 56 * 1024
/** Longest names tried, in characters as a person sees them; the last step sends no names. */
const NAME_LIMITS = [200, 80, 32, 12, 0]
const CACHE_FILE = 'storage-usage.json'
const RECORD_MAX_BYTES = 4 * 1024 * 1024
const MAX_DATE_MS = 8.64e15
/**
 * The folders of a browser partition that hold its cache, which "Clear browser cache" empties: the HTTP cache, compiled
 * scripts, GPU shaders and pages' service worker caches. Everything else in a partition is its site data and sign-ins.
 */
const BROWSER_CACHE_FOLDERS: ReadonlyArray<readonly string[]> = [['Cache'], ['Code Cache'], ['GPUCache'], ['DawnWebGPUCache'], ['DawnGraphiteCache'], ['Service Worker', 'CacheStorage']]
/** The cache file's layout; a version that reads another starts a new pass rather than show figures measured otherwise. */
const CACHE_SCHEMA = 4

export interface StorageUsageDeps {
  store: ResourceLifecycleStore
  threads: { listAllThreads(): Thread[] }
  projects: { listProjects(): Project[] }
  installationHome: string
  /** The installation's worktree list (`WorktreeList`): every worktree Mousse made, with its owner and state. */
  worktreeList?: Pick<WorktreeList, 'list'>
  /**
   * Electron's user-data folder, whose `Partitions` folder holds the native browser's sessions (`browserPartition`);
   * without it, browser data is not measured.
   */
  electronUserData?: string
  /** The profile's browser sessions (`profileBrowserPartitions`): only these are measured, never another profile's. */
  browserPartitions?: () => readonly string[]
  /** True while a cleanup run is changing the disk; timed scans wait for it. */
  busy?: () => boolean
  now?: () => number
  /** Test seams. */
  measure?: typeof measureTree
  scanBudgetMs?: number
  scanEntryBudget?: number
  /** What one step of root discovery (one file read or folder listing) costs against the entry budget. */
  discoveryEntryCost?: number
  restMs?: number
  firstScanDelayMs?: number
  intervalMs?: number
  /** Keep scanning in the background until a generation completes. Tests turn it off to step by hand. */
  autoContinue?: boolean
}

/** One or more folders (or files) measured together, with what they are attributed to. */
interface UsageRoot {
  id: string
  /** Each canonical (no link on the way down from Mousse's data), with its `skipKey`. */
  paths: Array<{ path: string; key: string }>
  kind: StorageUsageKind
  part?: StorageUsagePart
  threadId?: string
  projectId?: string
  /** Folders inside this one that something else measures. */
  extraSkip?: string[]
}

interface RootResult {
  id: string
  kind: StorageUsageKind
  part?: StorageUsagePart
  threadId?: string
  projectId?: string
  bytes: number
  files: number
  estimated?: true
  partial?: true
  measuredAt: number
  generation: number
}

/** A scan generation: the roots in a fixed order, how far the scans have got, and the hard links already counted. */
interface Generation {
  number: number
  roots: UsageRoot[]
  sorted: string[]
  cursor: number
  seen: Set<string>
  complete: boolean
  /** Picked up from the cache after a restart: roots already measured in this generation are not measured again. */
  resumed: boolean
}

/** Mousse's data folders, as written and as they really are, and which path components were found free of links. */
interface Containment {
  bases: Array<{ lex: string; real: string }>
  linkFree: Map<string, boolean>
}

const ORDER: Record<StorageUsageKind, number> = { threads: 0, worktrees: 1, browser: 2, logs: 3, other: 4 }

const object = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const text = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined
const rootId = (key: string): string => createHash('sha1').update(key).digest('hex').slice(0, 16)

async function readJson(path: string, maxBytes = RECORD_MAX_BYTES): Promise<unknown> {
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > maxBytes) return undefined
    return JSON.parse(await readFile(path, 'utf8'))
  } catch { return undefined }
}

async function directories(path: string, limit = 50_000): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((entry) => entry.isDirectory() && !entry.isSymbolicLink()).slice(0, limit).map((entry) => join(path, entry.name))
  } catch { return [] }
}

function lowerBound(sorted: readonly string[], value: string): number {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (sorted[middle] < value) low = middle + 1
    else high = middle
  }
  return low
}

/** The first `max` characters a person would count, never cutting inside an emoji or a surrogate pair. */
export function clipName(name: string, max: number): string {
  // A lone surrogate cannot be encoded; the Bridge refuses a whole reply that holds one.
  const wellFormed = String(name ?? '').replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�')
  if (max <= 0) return ''
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    let taken = 0
    let end = 0
    for (const part of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(wellFormed)) {
      if (taken === max) return wellFormed.slice(0, end)
      taken += 1
      end = part.index + part.segment.length
    }
    return wellFormed
  }
  return Array.from(wellFormed).slice(0, max).join('')
}

const entryKey = (entry: Pick<StorageUsageEntry, 'kind' | 'part' | 'projectId' | 'threadId'>): string => `${entry.kind}\0${entry.part ?? ''}\0${entry.projectId ?? ''}\0${entry.threadId ?? ''}`

function merge(entries: Iterable<StorageUsageEntry>): StorageUsageEntry[] {
  const merged = new Map<string, StorageUsageEntry>()
  for (const entry of entries) {
    const key = entryKey(entry)
    const into = merged.get(key)
    if (!into) { merged.set(key, { ...entry }); continue }
    into.bytes += entry.bytes
    into.files += entry.files
    if (entry.estimated) into.estimated = true
    if (entry.partial) into.partial = true
  }
  return [...merged.values()]
}

/** Keeps the ids of the `keep` biggest threads (or projects), counted over all their entries; the others join their kind's total. */
function foldKeeping(entries: readonly StorageUsageEntry[], field: 'threadId' | 'projectId', keep: number): StorageUsageEntry[] {
  const totals = new Map<string, number>()
  for (const entry of entries) if (entry[field]) totals.set(entry[field]!, (totals.get(entry[field]!) ?? 0) + entry.bytes)
  const kept = new Set([...totals].sort((a, b) => b[1] - a[1]).slice(0, keep).map(([id]) => id))
  return merge(entries.map((entry) => {
    if (!entry[field] || kept.has(entry[field]!)) return entry
    const folded = { ...entry }
    delete folded[field]
    return folded
  }))
}

type Envelope = Pick<StorageUsageSnapshot, 'measuredAt' | 'durationMs' | 'partial'>

/**
 * Builds the reply and makes the whole of it, names and envelope included, fit `maxBytes` of UTF-8:
 * first with the full names, then by folding the smallest threads (then projects) into their kind's
 * total, then with shorter names, and last without names. Totals never change. Names are cut on
 * character boundaries, so no reply carries half an emoji.
 */
export function fitUsage(
  entries: readonly StorageUsageEntry[],
  nameOf: { project(id: string): string; thread(id: string): string },
  envelope: Envelope,
  maxBytes = USAGE_SNAPSHOT_MAX_BYTES
): StorageUsageSnapshot {
  const build = (list: StorageUsageEntry[], nameMax: number, condensed: boolean): StorageUsageSnapshot => {
    const names: StorageUsageSnapshot['names'] = { projects: {}, threads: {} }
    if (nameMax > 0) {
      for (const entry of list) {
        if (entry.projectId) names.projects[entry.projectId] = clipName(nameOf.project(entry.projectId), nameMax)
        if (entry.threadId) names.threads[entry.threadId] = clipName(nameOf.thread(entry.threadId), nameMax)
      }
    }
    return { ...envelope, ...(condensed ? { condensed: true as const } : {}), entries: list, names }
  }
  const size = (snapshot: StorageUsageSnapshot): number => Buffer.byteLength(JSON.stringify(snapshot))
  const sorted = merge(entries).sort((a, b) => b.bytes - a.bytes)
  let last = build(sorted, NAME_LIMITS[0], false)
  for (const nameMax of NAME_LIMITS) {
    const whole = build(sorted, nameMax, false)
    if (size(whole) <= maxBytes) return whole
    let base = sorted
    for (const field of ['threadId', 'projectId'] as const) {
      for (const keep of [100, 50, 25, 10, 0]) {
        last = build(foldKeeping(base, field, keep).sort((a, b) => b.bytes - a.bytes), nameMax, true)
        if (size(last) <= maxBytes) return last
      }
      base = foldKeeping(base, field, 0)
    }
  }
  return last
}

/**
 * Disk usage for Settings > Storage, measured in the daemon and cached.
 *
 * The profile's data is split into roots (each thread's folder, each worktree, each browser session,
 * the logs, the remainder). Finding the roots and measuring them both draw on one time and entry
 * budget per scan, and both resume where the last scan stopped, so a large profile finishes over a few
 * scans and the snapshot says it is partial until then. A hard-linked file is counted once across a
 * generation. Every root must be a real folder inside Mousse's data with no link on the way; that is
 * checked when it is found and again just before it is measured.
 *
 * It reads only and takes no lease. A move or removal that is about to happen asks it to `pause()`:
 * the walk stops at the next entry, so no handle of ours is open in a folder that is about to be
 * renamed (Windows refuses the rename otherwise), and it carries on after the pause is released.
 *
 * The snapshot carries ids and names, never paths, and only for threads and projects the profile
 * currently lists. The cache keeps figures and which roots a generation has measured, not paths.
 */
export class StorageUsageService {
  private readonly results = new Map<string, RootResult>()
  private generation?: Generation
  private generationNumber = 0
  private loadedComplete = false
  private resumable = false
  private loaded = false
  private durationMs = 0
  private discovery?: AsyncGenerator<number, UsageRoot[], void>
  private scanning?: Promise<void>
  private abort?: AbortController
  private holds = 0
  private loop?: Promise<void>
  private timers = new Set<ReturnType<typeof setTimeout>>()
  private sleepers = new Set<() => void>()
  private interval?: ReturnType<typeof setInterval>
  private rescan?: ReturnType<typeof setTimeout>
  private stopping = false
  private started = false
  private readonly now: () => number
  private readonly measureRoot: typeof measureTree

  constructor(private readonly deps: StorageUsageDeps) {
    this.now = deps.now ?? Date.now
    this.measureRoot = deps.measure ?? measureTree
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.stopping = false
    this.scheduleTimedScan(this.deps.firstScanDelayMs ?? FIRST_SCAN_DELAY_MS)
  }

  private scheduleTimedScan(ms: number): void {
    const timer = setTimeout(() => { this.timers.delete(timer); this.timedScan() }, ms)
    timer.unref()
    this.timers.add(timer)
  }

  /**
   * The first timed scan after a start. A complete pass is measured again only when it is as old as the
   * scan interval, so a restart does not walk every worktree again minutes after the last pass; until
   * then it waits. An unfinished pass, or none, carries on now. The repeating timer counts from here,
   * so a pass is not measured twice in a row. The cache is read here, not at the start.
   */
  private timedScan(): void {
    if (this.stopping) return
    const fresh = this.freshFor()
    if (fresh > 0) { this.scheduleTimedScan(fresh); return }
    this.interval = setInterval(() => { void this.background() }, this.deps.intervalMs ?? SCAN_INTERVAL_MS)
    this.interval.unref()
    void this.background()
  }

  /** How long the complete pass stays fresh; zero or less when it is due, unfinished or absent. */
  private freshFor(): number {
    this.load()
    if (!this.isComplete() || this.discovery || !this.results.size) return 0
    let oldest = Infinity
    for (const result of this.results.values()) if (result.measuredAt < oldest) oldest = result.measuredAt
    // A measurement dated in the future (the clock went back) counts as fresh.
    const age = Math.max(0, this.now() - oldest)
    return (this.deps.intervalMs ?? SCAN_INTERVAL_MS) - age
  }

  /** Stops the timers and the walk in progress (at its next entry), and waits for it to end. */
  async stop(): Promise<void> {
    this.started = false
    this.stopping = true
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    if (this.interval) clearInterval(this.interval)
    if (this.rescan) clearTimeout(this.rescan)
    this.interval = this.rescan = undefined
    this.abort?.abort()
    for (const wake of [...this.sleepers]) wake()
    await this.scanning?.catch(() => undefined)
    await this.loop?.catch(() => undefined)
  }

  /**
   * Stops scanning until the returned function is called, and returns once the walk has stopped and
   * holds no handle. Await it before renaming or removing something a scan may be walking. Pauses
   * stack, and the walk resumes from the root it was in.
   */
  async pause(): Promise<() => void> {
    this.holds += 1
    this.abort?.abort()
    await this.scanning?.catch(() => undefined)
    let released = false
    return () => { if (!released) { released = true; this.holds -= 1 } }
  }

  /**
   * The cached snapshot, whatever it holds: opening Settings starts no scan, and with nothing measured
   * yet it says so (no `measuredAt`). With `refresh` it scans first: one more scan of the pass under
   * way, or a new pass when the last one is complete.
   */
  async measure(options: { refresh?: boolean } = {}): Promise<StorageUsageSnapshot> {
    this.load()
    if (options.refresh) {
      await this.scan()
      this.continueInBackground()
    }
    return this.snapshot()
  }

  /** One more scan of the current pass (a new one when none is under way). The scan a timer would run. */
  async continueScan(): Promise<StorageUsageSnapshot> {
    this.load()
    await this.scan()
    return this.snapshot()
  }

  /** Something on disk changed (a removal): measure again shortly, carrying on with a pass that is under way. */
  rescanSoon(): void {
    if (this.stopping || this.rescan) return
    this.rescan = setTimeout(() => { this.rescan = undefined; void this.background() }, this.deps.restMs ?? REST_MS)
    this.rescan.unref()
  }

  /** True while this pass has measured every root. */
  isComplete(): boolean {
    this.load()
    return this.generation ? this.generation.complete : this.loadedComplete
  }

  snapshot(): StorageUsageSnapshot {
    this.load()
    const threads = new Map(this.deps.threads.listAllThreads().map((thread) => [thread.id, thread]))
    const projects = new Map(this.deps.projects.listProjects().map((project) => [project.id, project]))
    const results = [...this.results.values()]
    const attributed: StorageUsageEntry[] = results.filter((result) => result.bytes > 0 || result.files > 0).map((result) => {
      const thread = result.threadId ? threads.get(result.threadId) : undefined
      const projectId = thread?.projectId && projects.has(thread.projectId) ? thread.projectId : undefined
      return {
        kind: result.kind,
        ...(result.part ? { part: result.part } : {}),
        ...(thread ? { threadId: thread.id } : {}),
        ...(projectId ? { projectId } : {}),
        bytes: result.bytes,
        files: result.files,
        ...(result.estimated ? { estimated: true as const } : {}),
        ...(result.partial ? { partial: true as const } : {})
      }
    })
    let oldest = Infinity
    for (const result of results) if (result.measuredAt < oldest) oldest = result.measuredAt
    const current = this.generation?.number ?? this.generationNumber
    return fitUsage(
      attributed,
      { project: (id) => projects.get(id)?.name ?? '', thread: (id) => threads.get(id)?.name ?? '' },
      {
        ...(results.length ? { measuredAt: new Date(oldest).toISOString() } : {}),
        durationMs: this.durationMs,
        partial: !this.isComplete() || results.some((result) => result.partial || result.generation < current)
      }
    )
  }

  // ---- Scanning ----

  private scan(): Promise<void> {
    if (!this.scanning) {
      const promise: Promise<void> = this.runScan().finally(() => { if (this.scanning === promise) this.scanning = undefined })
      this.scanning = promise
    }
    return this.scanning
  }

  private async runScan(): Promise<void> {
    if (this.holds > 0 || this.stopping) return
    const budgetMs = this.deps.scanBudgetMs ?? SCAN_BUDGET_MS
    const entryBudget = this.deps.scanEntryBudget ?? SCAN_ENTRY_BUDGET
    const discoveryCost = this.deps.discoveryEntryCost ?? 1
    const controller = new AbortController()
    this.abort = controller
    const { signal } = controller
    const started = this.now()
    let timeLeft = budgetMs
    let entriesLeft = entryBudget
    let foundRoots = false
    let attempted = false
    try {
      // A finished pass is not continued: the next scan finds the roots again and measures them from the first.
      if (!this.discovery && (!this.generation || this.generation.complete)) this.discovery = this.discover()
      while (this.discovery && !signal.aborted && timeLeft > 0 && entriesLeft > 0) {
        foundRoots = true
        const began = this.now()
        const step = await this.discovery.next()
        timeLeft -= this.now() - began
        if (step.done) { this.beginGeneration(step.value); this.discovery = undefined }
        else entriesLeft -= step.value * discoveryCost
      }
      const generation = this.generation
      if (!this.discovery && generation && !generation.complete) {
        const containment = await this.containment()
        while (generation.cursor < generation.roots.length && !signal.aborted) {
          if (timeLeft <= 0 || entriesLeft <= 0) break
          const root = generation.roots[generation.cursor]
          if (generation.resumed && this.results.get(root.id)?.generation === generation.number) { generation.cursor += 1; continue }
          // The first root of a scan that did not also find roots gets the whole budget. One that runs
          // out of a smaller share is measured again first thing next scan, with a full budget, rather
          // than kept as a fragment.
          const first = !attempted && !foundRoots
          attempted = true
          const added: string[] = []
          const seen = {
            has: (key: string) => generation.seen.has(key),
            add: (key: string) => { if (!generation.seen.has(key)) { generation.seen.add(key); added.push(key) } return generation.seen },
            delete: (key: string) => { const index = added.indexOf(key); if (index >= 0) added.splice(index, 1); return generation.seen.delete(key) }
          }
          const began = this.now()
          const measured: Measurement = { bytes: 0, files: 0, entries: 0, estimated: false, partial: false, unreadable: 0 }
          let cost = 0
          for (const one of root.paths) {
            // Still the folder that was found: no link has appeared on the way to it since. One gone counts as unread.
            const placed = await this.contain(one.path, containment)
            cost += placed.cost
            if (!placed.path || skipKey(placed.path) !== one.key) { measured.unreadable += 1; continue }
            const part = await this.measureRoot(one.path, { mode: 'usage', budgetMs: timeLeft - (this.now() - began), maxEntries: entriesLeft - measured.entries, signal, seen, skip: this.skipFor(generation, root, one.key) })
            measured.bytes += part.bytes
            measured.files += part.files
            measured.entries += part.entries
            measured.estimated ||= part.estimated
            measured.partial ||= part.partial
            measured.unreadable += part.unreadable
            if (part.stopped) { measured.stopped = part.stopped; break }
          }
          timeLeft -= this.now() - began
          entriesLeft -= measured.entries + cost
          if (measured.stopped === 'aborted' || (measured.stopped && !first)) {
            for (const key of added) generation.seen.delete(key)
            break
          }
          this.results.set(root.id, {
            id: root.id,
            kind: root.kind,
            ...(root.part ? { part: root.part } : {}),
            ...(root.threadId ? { threadId: root.threadId } : {}),
            ...(root.projectId ? { projectId: root.projectId } : {}),
            bytes: measured.bytes,
            files: measured.files,
            ...(measured.estimated || measured.unreadable > 0 ? { estimated: true as const } : {}),
            ...(measured.stopped ? { partial: true as const } : {}),
            measuredAt: this.now(),
            generation: generation.number
          })
          generation.cursor += 1
        }
        generation.complete = generation.cursor >= generation.roots.length
        // Only roots still to be measured need the hard links counted; a big profile has hundreds of thousands.
        if (generation.complete) generation.seen.clear()
      }
      this.durationMs = Math.max(0, this.now() - started)
      this.persist()
    } catch {
      // A scan that fails leaves the cache as it was; the next one finds the roots again.
      this.discovery = undefined
    } finally {
      if (this.abort === controller) this.abort = undefined
    }
  }

  /** What a walk of `key`, one of `root`'s paths, leaves out: what the root says, and every other root's path inside it. */
  private skipFor(generation: Generation, root: UsageRoot, key: string): Set<string> {
    const skip = new Set<string>(root.extraSkip)
    const prefix = key.endsWith(sep) ? key : key + sep
    for (let index = lowerBound(generation.sorted, prefix); index < generation.sorted.length && generation.sorted[index].startsWith(prefix); index++) skip.add(generation.sorted[index])
    return skip
  }

  private beginGeneration(roots: UsageRoot[]): void {
    // After a restart, a pass the cache says was unfinished carries on instead of starting over.
    const resumed = !this.generation && this.resumable && this.generationNumber > 0
    this.resumable = false
    this.generationNumber = resumed ? this.generationNumber : this.generationNumber + 1
    this.generation = {
      number: this.generationNumber,
      roots,
      sorted: roots.flatMap((root) => root.paths.map((one) => one.key)).sort(),
      cursor: 0,
      seen: new Set(),
      complete: roots.length === 0,
      resumed
    }
    const live = new Set(roots.map((root) => root.id))
    for (const id of [...this.results.keys()]) if (!live.has(id)) this.results.delete(id)
  }

  // ---- Finding the roots ----

  private async containment(): Promise<Containment> {
    const bases: Containment['bases'] = []
    // Electron's folder of browser sessions counts too: only the partitions in it are measured.
    const partitions = this.deps.electronUserData ? [join(this.deps.electronUserData, 'Partitions')] : []
    for (const lex of [this.deps.installationHome, this.deps.store.profileHome, ...partitions]) {
      try { bases.push({ lex, real: await realpath(lex) }) } catch { /* Absent: nothing is inside it. */ }
    }
    // The worktree folders the person chose that are there: their worktrees count where they are (`worktreeLayout`).
    for (const lex of knownWorktreeFolders()) {
      if (!await folderConnected(lex)) continue
      try { bases.push({ lex, real: await realpath(lex) }) } catch { /* Gone since: nothing is inside it. */ }
    }
    return { bases, linkFree: new Map() }
  }

  /**
   * The canonical path of `path` if it is inside one of Mousse's data folders and no component below
   * that folder is a link (a symlink or a junction); undefined if it is elsewhere, missing or reached
   * through a link. `cost` counts the `lstat` calls made.
   */
  private async contain(path: string, containment: Containment): Promise<{ path?: string; cost: number }> {
    let cost = 0
    for (const base of containment.bases) {
      // The path may be written with the folder's name as given or as it really is.
      const inside = (origin: string): string | undefined => {
        const rel = relative(origin, path)
        return rel !== '' && (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) ? undefined : rel
      }
      const rel = inside(base.lex) ?? inside(base.real)
      if (rel === undefined) continue
      let current = base.real
      if (rel !== '') {
        for (const part of rel.split(sep)) {
          current = join(current, part)
          const key = skipKey(current)
          let free = containment.linkFree.get(key)
          if (free === undefined) {
            cost += 1
            try { free = !(await lstat(current)).isSymbolicLink() } catch { free = false }
            containment.linkFree.set(key, free)
          }
          if (!free) return { cost }
        }
      }
      return { path: current, cost }
    }
    return { cost }
  }

  /**
   * Finds the roots one small step at a time (a file read, a folder listing, a few `lstat` calls),
   * yielding the number of calls each step made. The scan charges them to its budget and can stop
   * between any two steps; the generator keeps its place for the next scan.
   */
  private async *discover(): AsyncGenerator<number, UsageRoot[], void> {
    const { store, installationHome } = this.deps
    const profileHome = store.profileHome
    const containment = await this.containment()
    let owed = 1
    const step = (): number => { const cost = owed; owed = 0; return cost }
    const threads = this.deps.threads.listAllThreads()
    const threadsById = new Map(threads.map((thread) => [thread.id, thread]))
    const projectIds = new Set(this.deps.projects.listProjects().map((project) => project.id))
    yield step()

    interface TaskRow { taskId: string; state: string; location: string; parentTaskId?: string }
    const records: TaskRow[] = []
    const tasks = join(store.root, 'tasks')
    let names: string[] = []
    try { names = (await readdir(tasks)).filter((name) => name.endsWith('.json')) } catch { /* No lifecycle records: the profile remainder still counts. */ }
    owed += 1
    for (const name of names) {
      const value = object(await readJson(join(tasks, name), 1024 * 1024))
      owed += 2
      if (value && typeof value.taskId === 'string' && typeof value.state === 'string' && typeof value.location === 'string' && value.state !== 'purged' && isAbsolute(value.location))
        records.push({ taskId: value.taskId, state: value.state, location: value.location, ...(text(value.parentTaskId) ? { parentTaskId: text(value.parentTaskId) } : {}) })
      yield step()
    }
    const byId = new Map(records.map((record) => [record.taskId, record]))

    const topParent = (taskId: string): string => {
      const visited = new Set<string>()
      let current = taskId
      for (let parent = byId.get(current)?.parentTaskId; parent && byId.has(parent) && !visited.has(parent); parent = byId.get(current)?.parentTaskId) {
        visited.add(current)
        current = parent
      }
      return current
    }
    /** The thread a person sees for this one: a subagent is its root thread's. */
    const visibleRoot = (id: string): Thread | undefined => {
      const visited = new Set<string>()
      let current = threadsById.get(id)
      while (current && isSubagentThread(current) && !visited.has(current.id)) {
        visited.add(current.id)
        const parent = threadsById.get(current.lineage!.parentThreadId)
        if (!parent) break
        current = parent
      }
      return current
    }
    /** A live thread owns what its subagents hold; a trashed or unknown one owns nothing in the lists. */
    const owner = (taskId: string | undefined): { threadId?: string; projectId?: string } => {
      if (!taskId) return {}
      const top = topParent(taskId)
      if (byId.get(top)?.state !== 'active') return {}
      const thread = visibleRoot(top)
      if (!thread) return {}
      return { threadId: thread.id, ...(thread.projectId && projectIds.has(thread.projectId) ? { projectId: thread.projectId } : {}) }
    }

    const roots: UsageRoot[] = []
    const claimed = new Set<string>()
    /**
     * One root of the paths that are inside Mousse's data with no link on the way (one that is not there names nothing),
     * each claimed once: a path an earlier root has is left to it.
     */
    const push = async (kind: StorageUsageKind, paths: ReadonlyArray<string | undefined>, attribution: { threadId?: string; projectId?: string } = {}, extra: { id?: string; part?: StorageUsagePart; extraSkip?: string[] } = {}): Promise<void> => {
      const placed: UsageRoot['paths'] = []
      for (const path of paths) {
        if (!path || !isAbsolute(path)) continue
        const contained = await this.contain(path, containment)
        owed += contained.cost
        if (!contained.path) continue
        const key = skipKey(contained.path)
        if (claimed.has(key)) continue
        claimed.add(key)
        placed.push({ path: contained.path, key })
      }
      if (!placed.length) return
      roots.push({ id: extra.id ?? rootId(placed[0]!.key), paths: placed, kind, ...(extra.part ? { part: extra.part } : {}), ...attribution, ...(extra.extraSkip?.length ? { extraSkip: extra.extraSkip } : {}) })
    }

    // Each thread's own folder, with its subagents' folders, as one root per thread; trashed and unknown threads are not
    // attributed, and are measured one folder each.
    const byThread = new Map<string, { attribution: { threadId?: string; projectId?: string }; paths: string[] }>()
    for (const record of records) {
      const attribution = owner(record.taskId)
      if (!attribution.threadId) await push('threads', [record.location])
      else {
        const group = byThread.get(attribution.threadId)
        if (group) group.paths.push(record.location)
        else byThread.set(attribution.threadId, { attribution, paths: [record.location] })
      }
      yield step()
    }
    for (const [threadId, group] of byThread) {
      // The files kept with it, apart from the rest of its folder.
      await push('threads', group.paths.flatMap((path) => [join(path, THREAD_SENT_FILES_FOLDER), join(path, SHOWN_FILES_FOLDER)]), group.attribution, { id: rootId(`thread-files\0${threadId}`), part: 'thread-files' })
      await push('threads', group.paths, group.attribution, { id: rootId(`thread\0${threadId}`) })
      yield step()
    }
    // Worktrees: this profile's on the worktree list, each attributed to the thread that owns it (a subagent's and a
    // workflow agent's to their thread). A deleted thread's and a dispatch job's are not attributed. Another profile's
    // are left out here and below.
    const others: string[] = []
    for (const record of await this.deps.worktreeList?.list().catch(() => []) ?? []) {
      const folder = record.state.kind === 'live' || record.state.kind === 'trimmed' ? record.path : record.state.kind === 'sweeping' ? record.state.aside : undefined
      if (!folder) continue
      if (record.owner.profileId !== store.profileId) {
        const contained = await this.contain(folder, containment)
        owed += contained.cost
        if (contained.path) others.push(skipKey(contained.path))
        continue
      }
      await push('worktrees', [folder], record.owner.kind === 'dispatch' || record.owner.kind === 'deleted-thread' ? {} : owner(record.owner.threadId))
      yield step()
    }
    // The repositories' spare worktrees, which no thread has: before the folders they are in, so they count once.
    await push('worktrees', (await spareWorktreeBases(installationHome)).map(({ path }) => path), {}, { id: rootId('worktrees\0spare'), part: 'spare' })
    yield step()
    // Browser data: each of the profile's native browser partitions (`browserPartition`), its cache apart from its site
    // data and sign-ins.
    if (this.deps.electronUserData && this.deps.browserPartitions) {
      const mine = new Set(this.deps.browserPartitions())
      const listed = await this.safeDirectories(join(this.deps.electronUserData, 'Partitions'), containment)
      const partitions = { ...listed, paths: listed.paths.filter((folder) => mine.has(`persist:${basename(folder)}`)) }
      owed += partitions.cost + 1
      await push('browser', partitions.paths.flatMap((folder) => BROWSER_CACHE_FOLDERS.map((parts) => join(folder, ...parts))), {}, { id: rootId('browser\0cache'), part: 'cache' })
      await push('browser', partitions.paths, {}, { id: rootId('browser\0site-data'), part: 'site-data' })
      yield step()
    }
    for (const folder of [join(installationHome, 'logs'), join(profileHome, 'logs')]) await push('logs', [folder])
    yield step()
    // Folders in the worktree folders that the list does not name (an agent's own checkout, a folder made by hand):
    // whatever is left in them, unattributed.
    const repositories = await this.safeDirectories(join(installationHome, 'repositories'), containment)
    owed += repositories.cost + 1
    yield step()
    for (const repository of repositories.paths) {
      await push('worktrees', [join(repository, 'worktrees')], {}, { extraSkip: others })
      yield step()
    }
    await push('worktrees', [join(installationHome, 'wf')], {}, { extraSkip: others })
    // And Mousse's folders in each worktree folder the person chose that is there: each repository's, and the trash.
    for (const container of await worktreeContainers(installationHome)) if (container.chosen && container.kind === 'folder') await push('worktrees', [container.path], {}, { extraSkip: others })
    for (const folder of knownWorktreeFolders()) await push('other', [join(folder, WORKTREE_TRASH_FOLDER)])
    // Other's parts: the agent tools' own data (their folders and the providers' homes), the files bots saved, the run
    // history and the search index.
    await push('other', [join(profileHome, 'harness'), join(profileHome, 'providers'), join(installationHome, 'providers')], {}, { id: rootId('other\0tools'), part: 'tools' })
    await push('other', [join(profileHome, 'bots', 'files')], {}, { part: 'bot-files' })
    await push('other', [join(profileHome, 'run')], {}, { part: 'run-database' })
    await push('other', [INDEX_FILE, `${INDEX_FILE}-wal`, `${INDEX_FILE}-shm`].map((name) => join(profileHome, name)), {}, { id: rootId('other\0search-index'), part: 'search-index' })
    yield step()
    // The rest, so the total matches the disk: this profile's folder, then the installation's own files
    // (other profiles are left out; they are not this profile's data).
    await push('other', [profileHome])
    if (skipKey(installationHome) !== skipKey(profileHome)) await push('other', [installationHome], {}, { extraSkip: [skipKey(join(installationHome, 'profiles'))] })
    yield step()

    return roots
      .map((root, index) => ({ root, index }))
      .sort((a, b) => ORDER[a.root.kind] - ORDER[b.root.kind] || a.index - b.index)
      .map(({ root }) => root)
  }

  /** The folders directly inside `path`, listed only when `path` itself is inside Mousse's data with no link on the way. */
  private async safeDirectories(path: string, containment: Containment): Promise<{ paths: string[]; cost: number }> {
    const placed = await this.contain(path, containment)
    if (!placed.path) return { paths: [], cost: placed.cost }
    return { paths: await directories(placed.path), cost: placed.cost }
  }

  // ---- Background ----

  private sleep(ms: number): Promise<void> {
    return new Promise((done) => {
      const wake = (): void => { clearTimeout(timer); this.timers.delete(timer); this.sleepers.delete(wake); done() }
      const timer = setTimeout(wake, ms)
      timer.unref()
      this.timers.add(timer)
      this.sleepers.add(wake)
    })
  }

  private continueInBackground(): void {
    if (this.deps.autoContinue === false || this.stopping || (this.isComplete() && !this.discovery)) return
    void this.background()
  }

  /**
   * Scans until the pass is complete, resting between scans (twice as long as a scan took, at least a
   * little) and waiting while a cleanup run or a pause holds the disk. A complete pass is followed by
   * a new one only when this is called again (the timer, or a removal).
   */
  private background(): Promise<void> {
    if (this.loop) return this.loop
    const rest = this.deps.restMs ?? REST_MS
    const loop: Promise<void> = (async () => {
      while (!this.stopping) {
        while ((this.deps.busy?.() || this.holds > 0) && !this.stopping) await this.sleep(rest)
        if (this.stopping) break
        await this.scan()
        if (this.isComplete() && !this.discovery) break
        await this.sleep(Math.max(rest, 2 * this.durationMs))
      }
    })().finally(() => { if (this.loop === loop) this.loop = undefined })
    this.loop = loop
    return loop
  }

  // ---- Cache ----

  private get cachePath(): string { return join(this.deps.store.root, CACHE_FILE) }

  private load(): void {
    if (this.loaded) return
    this.loaded = true
    try {
      if (!existsSync(this.cachePath)) return
      assertLifecyclePath(this.deps.store.root, this.cachePath)
      const value = object(JSON.parse(readFileSync(this.cachePath, 'utf8')))
      if (!value || value.schemaVersion !== CACHE_SCHEMA || !Array.isArray(value.results) || !Number.isSafeInteger(value.generation) || (value.generation as number) < 0) return
      const loaded: RootResult[] = []
      for (const row of value.results) {
        const result = object(row)
        const valid = result
          && typeof result.id === 'string' && /^[0-9a-f]{16}$/.test(result.id)
          && typeof result.kind === 'string' && STORAGE_USAGE_KINDS.includes(result.kind as StorageUsageKind)
          && (result.part === undefined || typeof result.part === 'string' && STORAGE_USAGE_PARTS.includes(result.part as StorageUsagePart))
          && Number.isSafeInteger(result.bytes) && (result.bytes as number) >= 0
          && Number.isSafeInteger(result.files) && (result.files as number) >= 0
          && Number.isFinite(result.measuredAt) && Math.abs(result.measuredAt as number) <= MAX_DATE_MS
          && Number.isSafeInteger(result.generation) && (result.generation as number) >= 0 && (result.generation as number) <= (value.generation as number)
        // One bad row means the file is not trusted as a whole: start cold.
        if (!valid) return
        loaded.push({
          id: result.id as string,
          kind: result.kind as StorageUsageKind,
          ...(result.part ? { part: result.part as StorageUsagePart } : {}),
          ...(text(result.threadId) ? { threadId: text(result.threadId) } : {}),
          ...(text(result.projectId) ? { projectId: text(result.projectId) } : {}),
          bytes: result.bytes as number,
          files: result.files as number,
          ...(result.estimated === true ? { estimated: true as const } : {}),
          ...(result.partial === true ? { partial: true as const } : {}),
          measuredAt: result.measuredAt as number,
          generation: result.generation as number
        })
      }
      for (const result of loaded) this.results.set(result.id, result)
      this.generationNumber = value.generation as number
      this.loadedComplete = value.complete === true
      this.resumable = !this.loadedComplete && loaded.length > 0
      this.durationMs = Number.isFinite(value.durationMs) && (value.durationMs as number) >= 0 ? value.durationMs as number : 0
    } catch { /* An unreadable cache is a cold start. */ }
  }

  /**
   * Figures only: no path is stored, one row per root (a thread's folders with its subagents' are one), written without
   * indentation. `complete` and the generation number let a restart carry on with an unfinished pass (roots measured in
   * it are kept, the rest are measured); the hard links counted before the restart are not remembered, so a file shared
   * between a root measured before and one measured after it can be counted twice until the next pass.
   */
  private persist(): void {
    try {
      assertLifecyclePath(this.deps.store.root, this.cachePath)
      atomicWriteFileSync(this.cachePath, JSON.stringify({
        schemaVersion: CACHE_SCHEMA,
        generation: this.generation?.number ?? this.generationNumber,
        complete: this.generation?.complete ?? this.loadedComplete,
        durationMs: this.durationMs,
        results: [...this.results.values()]
      }))
    } catch { /* The cache is an optimization. */ }
  }
}
