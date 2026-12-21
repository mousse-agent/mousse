import { AppError } from '../../shared/errors'
import { AsyncLocalStorage } from 'node:async_hooks'
import { closeSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs'
import { lstat, open, readFile, readdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { atomicWriteJsonNoFsyncSync, atomicWriteJsonSync } from '../data/AtomicFs'
import { cacheSignature, sameFileIdentity, type FileIdentityStats } from '../data/FileSignature'
import { isOwnerLive, PROCESS_INSTANCE_ID } from '../queue/processLiveness'
import { canonicalizeAbsolutePath } from '../profiles/pathSafety'
import { currentLifecycleOperation, RESOURCE_LIFECYCLE_VERSION, type LifecycleAdmission, type TaskLifecycleRecord } from '../../shared/resourceLifecycle'

export class ResourceLifecycleError extends AppError {
  constructor(code: 'busy' | 'stale' | 'unavailable' | 'ambiguous' | 'unsupported', message: string, cause?: unknown) {
    super({ code, message, errorInfo: { category: code === 'busy' || code === 'stale' ? 'conflict' : code === 'unsupported' ? 'unsupported' : code === 'unavailable' ? 'unavailable' : 'internal', retryable: false } }, cause); this.name = 'ResourceLifecycleError'
  }
}
export interface ResourceLifecycleStoreOptions {
  profileId: string
  profileHome: string
  allowedTaskRoots?: string[]
}

const gateDepth = new Map<string, number>()
const drainScope = new AsyncLocalStorage<{ root: string; taskId: string; operationId: string; settlement?: boolean; projection?: boolean }>()
/** Whether `value` can name a lifecycle record. Another computer's qualified thread id, for one, cannot. */
export const isLifecycleIdentity = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(value) && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(value)
const identity = (value: string): string => {
  if (!isLifecycleIdentity(value)) throw new ResourceLifecycleError('ambiguous', 'Invalid lifecycle identity')
  return value
}
// Lifecycle locations use resolved path identity; their components are separately
// checked for links. Only external root ingress is physically canonicalized.
function pathsEqual(a: string, b: string): boolean { return relative(resolve(a), resolve(b)) === '' }

/**
 * The signature (`cacheSignature`) of the regular file at `path` itself: undefined when it is missing, null when
 * it has none to trust or is not a regular file (a link). Callers send null down the full, checked read.
 */
function regularFileSignature(path: string): string | undefined | null {
  try {
    const stats = lstatSync(path, { bigint: true })
    return stats.isFile() ? cacheSignature(stats) ?? null : null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function contains(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`))
}
let activePassScope: LifecyclePassScope | undefined

/**
 * How many times this process wrote or removed a lifecycle record or manifest, through any store. Grows only; a check
 * that read the records at one count knows this process changed none of them while the count is the same.
 */
let lifecycleWrites = 0
export function lifecycleWriteCount(): number { return lifecycleWrites }

/**
 * What one ownership pass shares while it runs (`withLifecyclePassScope`): the paths {@link assertLifecyclePath} already
 * found free of links, so the records of a thousand threads do not `lstat` the same parent folders thousands of times.
 * A scope belongs to one pass and is never reused, so nothing it remembers is older than the pass.
 */
export class LifecyclePassScope {
  /** `${root}\0${path}`: `path` was there and neither it nor any folder up to `root` was a link. */
  readonly verified = new Set<string>()
  /** How many `lstat` calls the link checks of this pass made, for tests. */
  linkChecks = 0
  /** `reads`: what the pass read is logged there, for a pass whose answer is used later (`LifecycleReadLog`). */
  constructor(readonly reads?: LifecycleReadLog) {}
}

/**
 * How recent a file's last change may be, when it is noted, before its signature no longer proves that a later write
 * changes it: file times come from a clock that moves in ticks, so a write in the same tick as the last one can leave
 * identity, size and times as they were. Well above the tick of any file system with sub-millisecond times (file
 * systems with coarser times have no trusted signature at all, `cacheSignature`).
 */
export const LIFECYCLE_READ_RACY_MS = 100
const RACY_NS = BigInt(LIFECYCLE_READ_RACY_MS) * 1_000_000n

/** What a file or folder at `path` looks like now, by its own `lstat`: kind and `cacheSignature`, or why there is none. */
function lifecycleFileState(path: string): { signature: string; changedNs?: bigint; untrusted?: true } {
  let stats: BigIntStats
  try { stats = lstatSync(path, { bigint: true }) }
  catch (error) { return { signature: `missing:${(error as NodeJS.ErrnoException).code ?? 'unknown'}` } }
  const signature = cacheSignature(stats)
  if (!signature) return { signature: 'untrusted', untrusted: true }
  const kind = stats.isSymbolicLink() ? 'link' : stats.isDirectory() ? 'folder' : stats.isFile() ? 'file' : 'other'
  return { signature: `${kind}:${signature}`, changedNs: stats.ctimeNs > stats.mtimeNs ? stats.ctimeNs : stats.mtimeNs }
}

/** A component's identity, enough to tell when it was replaced (by a link, say); undefined without file identities. */
function lifecycleIdentity(stats: Pick<BigIntStats, 'dev' | 'ino' | 'isSymbolicLink'>): string | undefined {
  return stats.ino ? `${stats.dev}:${stats.ino}:${stats.isSymbolicLink() ? 'link' : 'entry'}` : undefined
}

/**
 * What an ownership pass read, so that a later moment can tell, without reading it all again, whether the pass would
 * read the same now (`check`). Each file or folder is noted before its content is read, so a write during or after the
 * read changes what is checked: a file or folder by its kind and signature (`cacheSignature`: identity, size, times) or
 * by why it could not be read (absent, say); a folder a link check passed by its identity, so a folder swapped for a
 * link is seen; whether a path exists; and values only this process knows, such as how many times it wrote a thread's
 * database. A folder's signature changes when an entry is added, removed or renamed in it, which is how every write
 * through a rename (all lifecycle and thread records) and every new journal entry is seen.
 *
 * Two things make the log unable to say "fresh": a file system without trustworthy signatures (`untrusted`:
 * `check` says so, and the caller reads everything again instead), and a file noted within `LIFECYCLE_READ_RACY_MS`
 * of its last change (`racy`: a write right after could keep its signature, so `check` reports it changed).
 */
export class LifecycleReadLog {
  private readonly entries = new Map<string, { expected: string; read: () => string }>()
  private readonly writes = lifecycleWrites
  /** The first path noted on a file system whose signatures can't be trusted. */
  untrusted: string | undefined
  /** The first path noted so soon after it changed that its signature can't prove a later write changed it. */
  racy: string | undefined

  /** How many things were noted. */
  get size(): number { return this.entries.size }

  /** The file or folder at `path`, by its signature or why it has none. */
  noteFile(path: string): void {
    const key = `file\0${path}`
    if (this.entries.has(key)) return
    // Taken before the stat: a change after it gets a time at least one tick later than this. The wall clock, which file
    // times come from: the monotonic clock stops while the computer sleeps, and would read every change since as recent.
    const notedNs = BigInt(Date.now()) * 1_000_000n
    const state = lifecycleFileState(path)
    if (state.untrusted) this.untrusted ??= path
    if (state.changedNs !== undefined && state.changedNs >= notedNs - RACY_NS) this.racy ??= path
    this.entries.set(key, { expected: state.signature, read: () => lifecycleFileState(path).signature })
  }

  /** Whether something is at `path` (following links, as `existsSync`). */
  noteExists(path: string): void {
    const key = `exists\0${path}`
    if (this.entries.has(key)) return
    const read = () => existsSync(path) ? 'yes' : 'no'
    this.entries.set(key, { expected: read(), read })
  }

  /** A component a link check passed (`assertLifecyclePath`), by its identity from that check's own `stats`. */
  noteIdentity(path: string, stats: BigIntStats): void {
    const key = `identity\0${path}`
    if (this.entries.has(key)) return
    const expected = lifecycleIdentity(stats)
    if (!expected) { this.untrusted ??= path; return }
    this.entries.set(key, { expected, read: () => {
      try { return lifecycleIdentity(lstatSync(path, { bigint: true })) ?? 'untrusted' }
      catch (error) { return `missing:${(error as NodeJS.ErrnoException).code ?? 'unknown'}` }
    } })
  }

  /** A value only this process knows, read by `read` now and again at the check; `key` names it. */
  noteValue(key: string, read: () => string): void {
    const entry = `value\0${key}`
    if (this.entries.has(entry)) return
    this.entries.set(entry, { expected: read(), read })
  }

  /**
   * Whether the pass would read the same now: 'fresh' when every thing noted reads as it did and this process wrote no
   * lifecycle record since the log began; what changed otherwise (or was noted too soon after it changed to tell); and
   * 'unverifiable' on a file system whose signatures can't be trusted. Makes one `lstat` per file or folder noted, and
   * reads nothing else.
   */
  check(): 'fresh' | 'unverifiable' | { changed: string } {
    if (this.untrusted !== undefined) return 'unverifiable'
    if (lifecycleWrites !== this.writes) return { changed: 'the lifecycle records this process wrote' }
    if (this.racy !== undefined) return { changed: this.racy }
    for (const [key, entry] of this.entries) if (entry.read() !== entry.expected) return { changed: key.slice(key.indexOf('\0') + 1) }
    return 'fresh'
  }
}

/** Notes the file or folder at `path` in the read log of the pass running now, if it keeps one, before it is read. */
export function noteLifecycleRead(path: string): void {
  activePassScope?.reads?.noteFile(path)
}

/** Notes whether something is at `path` in the read log of the pass running now, if it keeps one. */
export function noteLifecycleExists(path: string): void {
  activePassScope?.reads?.noteExists(path)
}

/** Notes a value only this process knows in the read log of the pass running now, if it keeps one. */
export function noteLifecycleValue(key: string, read: () => string): void {
  activePassScope?.reads?.noteValue(key, read)
}

/** Runs `work`, which must not await, inside `scope`; the scope before it is put back after. */
export function withLifecyclePassScope<T>(scope: LifecyclePassScope, work: () => T): T {
  const previous = activePassScope
  activePassScope = scope
  try { return work() } finally { activePassScope = previous }
}

/** The pass running now (`withLifecyclePassScope`), if any. */
export function currentLifecyclePassScope(): LifecyclePassScope | undefined {
  return activePassScope
}

/**
 * No lifecycle authority or movable directory may be accessed through a link. Inside a pass
 * (`withLifecyclePassScope`), a folder already checked up to the same root is not checked again.
 */
export function assertLifecyclePath(root: string, path: string): void {
  if (!isAbsolute(path) || path.includes('\0') || !contains(root, path)) throw new ResourceLifecycleError('ambiguous', 'Lifecycle path escapes its owned root')
  const scope = activePassScope
  const resolvedRoot = resolve(root)
  let current = resolve(path)
  // The components that were there, from `path` up. Only those with nothing missing above them, up to the root or to a
  // component already checked, are remembered: a missing one may still appear, as a link.
  const found: string[] = []
  while (true) {
    if (scope?.verified.has(`${resolvedRoot}\0${current}`)) break
    let exists = false
    try {
      if (scope) scope.linkChecks++
      // A pass that keeps a read log notes each component by the identity this very check saw.
      const stats = scope?.reads ? lstatSync(current, { bigint: true }) : lstatSync(current)
      if (stats.isSymbolicLink()) throw new ResourceLifecycleError('ambiguous', 'Lifecycle path is a link')
      if (scope?.reads) scope.reads.noteIdentity(current, stats as BigIntStats)
      exists = true
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (scope) {
      if (exists) found.push(current)
      else found.length = 0
    }
    // Each component is checked with lstat; canonicalizing both paths here
    // repeats whole filesystem walks and cannot add authority after links are rejected.
    if (relative(resolvedRoot, current) === '') break
    const parent = dirname(current)
    if (parent === current) throw new ResourceLifecycleError('ambiguous', 'Lifecycle root is not an ancestor')
    current = parent
  }
  if (scope) for (const checked of found) scope.verified.add(`${resolvedRoot}\0${checked}`)
}

/** {@link assertLifecyclePath} without blocking: the same checks, each component read with an async `lstat`. */
export async function assertLifecyclePathAsync(root: string, path: string): Promise<void> {
  if (!isAbsolute(path) || path.includes('\0') || !contains(root, path)) throw new ResourceLifecycleError('ambiguous', 'Lifecycle path escapes its owned root')
  const resolvedRoot = resolve(root)
  let current = resolve(path)
  while (true) {
    try { if ((await lstat(current)).isSymbolicLink()) throw new ResourceLifecycleError('ambiguous', 'Lifecycle path is a link') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (relative(resolvedRoot, current) === '') break
    const parent = dirname(current)
    if (parent === current) throw new ResourceLifecycleError('ambiguous', 'Lifecycle root is not an ancestor')
    current = parent
  }
}

const LIFECYCLE_STATES: readonly string[] = ['active', 'deleting', 'draining', 'trash-moving', 'trashed', 'restore-moving', 'purged']
/** A state only an older version's delete wrote: its purge had started (`asCurrentRecord`). */
const LEGACY_DELETE_STATES: readonly string[] = ['purge-started']

/**
 * A record as this version keeps it. An older version's delete kept a purge ledger, a fence for a delete of the
 * conversation alone, and the inventory each move read; none of these is read any more. A delete of it that removed
 * something (its purge started, or only the conversation went and the folder with the thread's work records stayed)
 * reads as `deleting`: the start finishes it (`ThreadDeleter.finishPending`). A delete of the conversation alone that
 * removed nothing yet (its folder was only fenced where it is) reads as `active` again, as a refused delete left it.
 * The file takes this shape at its next write.
 */
function asCurrentRecord(value: unknown): TaskLifecycleRecord {
  const record = value as Omit<TaskLifecycleRecord, 'state'> & { state: string; purge?: unknown; chatDelete?: unknown; chatDeleteHistory?: unknown; conversationDeleted?: unknown; cleanupOwner?: unknown; formerParentTaskId?: unknown }
  if (record.state === 'purge-started' || (record.state === 'purged' && record.conversationDeleted === true)) record.state = 'deleting'
  else if (record.state === 'trashed' && record.chatDelete && record.location === record.originalLocation) record.state = 'active'
  delete record.purge
  delete record.chatDelete
  delete record.chatDeleteHistory
  delete record.conversationDeleted
  delete record.cleanupOwner
  delete record.formerParentTaskId
  for (const operation of record.operations ?? []) {
    const old = operation as typeof operation & { inventory?: unknown; keepWork?: unknown; chatOnly?: unknown }
    delete old.inventory
    delete old.keepWork
    delete old.chatOnly
  }
  return record as TaskLifecycleRecord
}

/** Stable profile/task authority. No execution, data or queue lock lives in this directory. */
/** One reading of every lifecycle record (`ResourceLifecycleStore.withListReading`), by task, in the folder's order. */
interface ListReading { open: boolean; texts?: Map<string, string> }

export class ResourceLifecycleStore {
  readonly profileId: string
  readonly profileHome: string
  readonly root: string
  readonly allowedTaskRoots: string[]
  /**
   * Lifecycle files (task records and location indexes) as last read and validated by this store, by path.
   * Every write replaces a file with a rename, so a file whose identity, size and times are unchanged holds
   * the same bytes: one `lstat` stands in for opening, parsing and checking it again. A write from any
   * process gives the file a new identity, and the next read takes it from disk.
   */
  private readonly checkedFiles = new Map<string, { signature: string; text: string }>()
  /** The readings of `list()` open now (`withListReading`); this store's own writes keep each of them in step. */
  private readonly listReadings = new Set<ListReading>()
  private readonly listReadingScope = new AsyncLocalStorage<ListReading>()
  /** The manifest file last found compatible. */
  private compatibleManifest: string | undefined
  /** Location indexes are written without fsync: the first lookup that finds no route checks every task kept its routes. */
  private locationIndexesVerified = false
  /** Tasks the last check could not verify (record unreadable, or its gate held elsewhere): read again on the next miss. */
  private readonly unverifiedRouteTasks = new Set<string>()

  constructor(options: ResourceLifecycleStoreOptions) {
    this.profileId = identity(options.profileId)
    this.profileHome = canonicalizeAbsolutePath(options.profileHome)
    this.root = join(this.profileHome, 'lifecycle')
    this.allowedTaskRoots = (options.allowedTaskRoots ?? [join(this.profileHome, 'thread-data')]).map((path) => canonicalizeAbsolutePath(path))
    this.assertCompatible()
  }

  assertCompatible(): void {
    assertLifecyclePath(this.profileHome, this.root)
    const path = join(this.root, 'manifest.json')
    if (!existsSync(path)) {
      if (existsSync(join(this.root, 'tasks')) && readdirSync(join(this.root, 'tasks')).length) throw new ResourceLifecycleError('ambiguous', 'Lifecycle manifest missing for existing records')
      return
    }
    assertLifecyclePath(this.root, path)
    this.validateManifest(this.readJson(path))
  }

  private validateManifest(value: unknown): void {
    const manifest = value as { schemaVersion?: number; minimumWriterVersion?: number; profileId?: string }
    if (manifest?.schemaVersion !== RESOURCE_LIFECYCLE_VERSION || ![1, 2].includes(manifest.minimumWriterVersion ?? 0) || manifest.profileId !== this.profileId) throw new ResourceLifecycleError('unsupported', 'Lifecycle storage requires a compatible writer and matching profile')
  }

  /** {@link assertCompatible}, skipped while the manifest is the file last found compatible. */
  private assertCompatibleCached(): void {
    noteLifecycleRead(join(this.root, 'manifest.json'))
    const signature = regularFileSignature(join(this.root, 'manifest.json'))
    if (signature && signature === this.compatibleManifest) return
    this.assertCompatible()
    this.compatibleManifest = signature ?? undefined
  }

  /**
   * The text of the lifecycle JSON file at `path` once `validate` accepts it, or undefined when the file is
   * missing. Opened, parsed and validated again only when the file changed since it was last accepted.
   */
  private readChecked(path: string, validate: (value: unknown) => void): string | undefined {
    noteLifecycleRead(path)
    const signature = regularFileSignature(path)
    const checked = this.checkedFiles.get(path)
    if (signature && checked?.signature === signature) return checked.text
    this.checkedFiles.delete(path)
    assertLifecyclePath(this.root, path)
    if (signature === undefined) return undefined
    let read: { signature: string | undefined; text: string }
    try {
      const fd = openSync(path, 'r')
      try {
        // The signature of the open file, so it always matches the bytes read.
        read = { signature: cacheSignature(fstatSync(fd, { bigint: true })), text: readFileSync(fd, 'utf8') }
      } finally { closeSync(fd) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw new ResourceLifecycleError('ambiguous', 'Lifecycle source unreadable. Check the owned storage and report this error.', error)
    }
    let value: unknown
    try { value = JSON.parse(read.text) }
    catch (error) { throw new ResourceLifecycleError('ambiguous', 'Lifecycle source unreadable. Check the owned storage and report this error.', error) }
    validate(value)
    if (read.signature) this.checkedFiles.set(path, { signature: read.signature, text: read.text })
    return read.text
  }

  private initialize(): void {
    this.assertCompatible()
    if (!existsSync(join(this.root, 'manifest.json'))) {
      atomicWriteJsonSync(join(this.root, 'manifest.json'), { schemaVersion: 1, minimumWriterVersion: 1, profileId: this.profileId })
      lifecycleWrites++
    }
  }

  /** Irreversible features first fence out Phase 1 writers; valid v1 task history stays readable. */
  enableCleanupWriter(): void {
    this.withGate('_registry', () => {
      this.initialize()
      atomicWriteJsonSync(join(this.root, 'manifest.json'), { schemaVersion: 1, minimumWriterVersion: 2, profileId: this.profileId })
      lifecycleWrites++
    })
  }

  recordPath(taskId: string): string { return join(this.root, 'tasks', `${identity(taskId)}.json`) }
  get(taskId: string): TaskLifecycleRecord | undefined {
    this.assertCompatibleCached()
    const text = this.readChecked(this.recordPath(taskId), (value) => this.validateRecord(value as TaskLifecycleRecord, taskId))
    // Parsed again for each caller, which may change its copy.
    return text === undefined ? undefined : asCurrentRecord(JSON.parse(text))
  }
  /** Reads a task without blocking the service while its storage volume answers. */
  async getAsync(taskId: string): Promise<TaskLifecycleRecord | undefined> {
    const manifest = join(this.root, 'manifest.json')
    const missing = (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    }
    const signatureAt = async (path: string) => {
      const info = await lstat(path, { bigint: true }).catch(missing)
      return info?.isFile() ? cacheSignature(info) ?? null : info ? null : undefined
    }
    const manifestSignature = await signatureAt(manifest)
    if (!manifestSignature || manifestSignature !== this.compatibleManifest) {
      await assertLifecyclePathAsync(this.profileHome, manifest)
      const text = await readFile(manifest, 'utf8').catch(missing)
      if (text !== undefined) this.validateManifest(JSON.parse(text))
      else if ((await readdir(join(this.root, 'tasks')).catch(missing))?.length) throw new ResourceLifecycleError('ambiguous', 'Lifecycle manifest missing for existing records')
      this.compatibleManifest = manifestSignature ?? undefined
    }
    const path = this.recordPath(taskId)
    const signature = await signatureAt(path)
    const checked = this.checkedFiles.get(path)
    if (signature && checked?.signature === signature) return asCurrentRecord(JSON.parse(checked.text))
    await assertLifecyclePathAsync(this.root, path)
    const file = await open(path, 'r').catch(missing)
    if (!file) return undefined
    try {
      const actual = cacheSignature(await file.stat({ bigint: true }))
      const text = await file.readFile('utf8')
      const value = JSON.parse(text) as TaskLifecycleRecord
      const paths: Array<[string, string]> = []
      this.validateRecord(value, taskId, (root, path) => { paths.push([root, path]) })
      for (const [root, path] of paths) await assertLifecyclePathAsync(root, path)
      if (actual) this.checkedFiles.set(path, { signature: actual, text })
      return asCurrentRecord(value)
    } finally {
      await file.close()
    }
  }

  list(): TaskLifecycleRecord[] {
    this.assertCompatibleCached()
    const reading = this.listReadingScope.getStore()
    // A pass that keeps a read log lists the folder itself: a reading taken before the pass could hide a record another
    // process added before the folder was noted.
    if (reading?.open && reading.texts && !activePassScope?.reads) return [...reading.texts.values()].map((text) => asCurrentRecord(JSON.parse(text)))
    const path = join(this.root, 'tasks')
    // Noted first in a pass that keeps a read log (`LifecycleReadLog`): a record added, replaced or removed changes the folder.
    noteLifecycleRead(path)
    assertLifecyclePath(this.root, path)
    if (!existsSync(path)) return []
    const records = readdirSync(path).filter((name) => name.endsWith('.json')).map((name) => this.get(name.slice(0, -5))!)
    if (reading?.open) reading.texts = new Map(records.map((record) => [record.taskId, JSON.stringify(record)]))
    return records
  }

  /**
   * Runs `work` with one reading of every record for `list()`: the first listing in it reads the folder, and the ones
   * after answer from that reading. A delete lists the records several times (its family, what it owns, its checks), and
   * each full read costs more the more threads a profile has. Every write this store makes (in `work` or not) updates
   * the open readings, so they never miss this process's changes; one another process or store makes meanwhile is
   * seen by the next reading, as when the list is read once at the start of a delete and passed down. A reading inside
   * another reuses it; anything `work` leaves running after it ends lists the folder again.
   */
  async withListReading<T>(work: () => Promise<T>): Promise<T> {
    if (this.listReadingScope.getStore()?.open) return work()
    const reading: ListReading = { open: true }
    this.listReadings.add(reading)
    try { return await this.listReadingScope.run(reading, work) } finally {
      reading.open = false
      reading.texts = undefined
      this.listReadings.delete(reading)
    }
  }

  /**
   * A record this store wrote (`record`) or removed: every open reading of the list sees it at once, and the write is
   * counted (`lifecycleWriteCount`).
   */
  private keepReadings(taskId: string, record?: TaskLifecycleRecord): void {
    lifecycleWrites++
    if (!this.listReadings.size) return
    const text = record && JSON.stringify(record)
    for (const reading of this.listReadings) {
      if (!reading.texts) continue
      if (text) reading.texts.set(taskId, text)
      else reading.texts.delete(taskId)
    }
  }
  findByLocation(path: string): TaskLifecycleRecord | undefined {
    // Include every historical path; missing former directories must never become unmanaged.
    if (contains(this.root, path)) return undefined
    this.assertCompatibleCached()
    // The index only routes to the authoritative record. Hot writes never scan all retained tasks.
    const routed = this.findRoutedLocation(path)
    if (routed || (this.locationIndexesVerified && !this.unverifiedRouteTasks.size)) return routed
    return this.findLostRoute(path)
  }

  private findRoutedLocation(path: string): TaskLifecycleRecord | undefined {
    let candidate = resolve(path)
    while (this.allowedTaskRoots.some((root) => contains(root, candidate)) || contains(join(this.profileHome, 'trash', 'threads'), candidate)) {
      type LocationIndex = { schemaVersion?: number; profileId?: string; taskId?: string; location?: string }
      const indexText = this.readChecked(this.locationIndexPath(candidate), (value) => {
        const index = value as LocationIndex
        if (index?.schemaVersion !== 1 || index.profileId !== this.profileId || !index.taskId || !index.location || !pathsEqual(index.location, candidate)) throw new ResourceLifecycleError('ambiguous', 'Lifecycle location index is invalid')
      })
      if (indexText !== undefined) {
        const index = JSON.parse(indexText) as Required<LocationIndex>
        const record = this.require(index.taskId)
        if (!record.locations.some((location) => pathsEqual(location, candidate))) throw new ResourceLifecycleError('ambiguous', 'Lifecycle source does not authorize indexed location')
        return record
      }
      const parent = dirname(candidate)
      if (parent === candidate) break
      candidate = parent
    }
    return undefined
  }

  /**
   * A lookup that found no route while some task's routes are not yet verified since this store opened. Routes are written without fsync, so a power cut
   * can drop one while its task record (fsynced) survives. Every record is read once to put back the routes it is
   * missing, each under that task's own gate. A record that cannot be read, or a task whose gate another process
   * holds, is noted and read again on the next miss, so a record repaired later is found by this same store; only
   * those are read then, not every record. Neither fails this lookup, and no registry-wide gate is taken.
   */
  private findLostRoute(path: string): TaskLifecycleRecord | undefined {
    const tasks = join(this.root, 'tasks')
    noteLifecycleRead(tasks)
    assertLifecyclePath(this.root, tasks)
    const ids = !this.locationIndexesVerified
      ? (existsSync(tasks) ? readdirSync(tasks).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5)) : [])
      : [...this.unverifiedRouteTasks]
    this.locationIndexesVerified = true
    this.unverifiedRouteTasks.clear()
    const records: TaskLifecycleRecord[] = []
    for (const id of ids) {
      let record: TaskLifecycleRecord | undefined
      try { record = this.get(id) } catch {
        this.unverifiedRouteTasks.add(id)
        continue
      }
      if (!record) continue
      records.push(record)
      if (record.locations.every((location) => existsSync(this.locationIndexPath(location)))) continue
      try {
        this.withGate(record.taskId, () => {
          const current = this.get(record!.taskId)
          if (current) this.writeLocationIndexes(current)
        })
      } catch { this.unverifiedRouteTasks.add(id) }
    }
    const routed = this.findRoutedLocation(path)
    if (routed) return routed
    let candidate = resolve(path)
    while (this.allowedTaskRoots.some((root) => contains(root, candidate)) || contains(join(this.profileHome, 'trash', 'threads'), candidate)) {
      const owners = records.filter((record) => record.locations.some((location) => pathsEqual(location, candidate)))
      if (owners.length > 1) throw new ResourceLifecycleError('ambiguous', 'Lifecycle path has conflicting ownership')
      if (owners[0]) return owners[0]
      const parent = dirname(candidate)
      if (parent === candidate) break
      candidate = parent
    }
    return undefined
  }

  registerTask(input: { taskId: string; location: string; parentTaskId?: string; creating?: boolean; pendingFork?: true }): TaskLifecycleRecord {
    identity(input.taskId)
    if (input.parentTaskId) identity(input.parentTaskId)
    const location = resolve(input.location)
    this.assertTaskLocation(location)
    const register = () => this.withGate('_registry', () => {
      this.initialize()
      return this.withGate(input.taskId, () => {
        const existing = this.get(input.taskId)
        if (existing) {
          if (existing.state !== 'active' || existing.pendingFork || !pathsEqual(existing.location, location) || existing.parentTaskId !== input.parentTaskId) throw new ResourceLifecycleError('stale', 'Task identity already has a lifecycle location or tombstone')
          return existing
        }
        if (this.findByLocation(location)) throw new ResourceLifecycleError('ambiguous', 'Task location is already owned')
        if (input.parentTaskId) {
          const parent = this.get(input.parentTaskId)
          if (!parent || parent.state !== 'active' || parent.pendingFork || input.parentTaskId === input.taskId) throw new ResourceLifecycleError('unavailable', 'Invocation parent is unavailable')
        }
        if (!input.creating || existsSync(location)) this.assertTaskIdentity(location, input.taskId)
        const now = new Date().toISOString()
        const record: TaskLifecycleRecord = { schemaVersion: 1, minimumWriterVersion: 1, profileId: this.profileId, taskId: input.taskId, generation: 1, state: 'active', originalLocation: location, location, locations: [location], operations: [], createdAt: now, updatedAt: now, ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}), ...(input.pendingFork ? { pendingFork: true } : {}) }
        this.writeLocationIndexes(record)
        atomicWriteJsonSync(this.recordPath(input.taskId), record)
        this.keepReadings(input.taskId, record)
        return record
      })
    })
    return register()
  }

  /**
   * Drops the registration of a task created moments ago that nothing used: its creating command
   * failed before commit (a delegated child or fork whose run-engine transaction rolled back).
   * Refuses any task that moved or has operations. A task with a parent is forgotten only when the
   * caller names that same parent (`ownedBy`) and no other task is owned by it. Returns false for
   * an unknown task.
   */
  forgetCreatedTask(taskId: string, options: { ownedBy?: string } = {}): boolean {
    identity(taskId)
    return this.withGate('_registry', () => {
      this.initialize()
      return this.withGate(taskId, () => {
        const record = this.get(taskId)
        if (!record) return false
        if (record.state !== 'active' || record.generation !== 1 || record.operations.length || record.locations.length !== 1 || record.parentTaskId !== options.ownedBy)
          throw new ResourceLifecycleError('stale', 'Only an unused new task can be forgotten')
        if (record.parentTaskId && this.list().some((other) => other.parentTaskId === taskId))
          throw new ResourceLifecycleError('stale', 'A task that owns other tasks cannot be forgotten')
        const indexPath = this.locationIndexPath(record.location)
        assertLifecyclePath(this.root, indexPath)
        if (existsSync(indexPath)) unlinkSync(indexPath)
        unlinkSync(this.recordPath(taskId))
        this.keepReadings(taskId)
        return true
      })
    })
  }

  /**
   * Reads, so it takes no gate: records are replaced whole and a parent's state is checked as it is now, so a
   * capture sees each record before or after any change. A capture taken during a change only makes the later
   * {@link withAdmission}, which runs under the gates, refuse as stale.
   */
  captureAdmission(taskId: string, expectedLocation?: string): LifecycleAdmission {
    const record = this.require(taskId)
    this.checkAvailable(record, 'execution')
    if (expectedLocation && !pathsEqual(record.location, expectedLocation)) throw new ResourceLifecycleError('stale', 'Task location changed')
    return this.admission(record)
  }
  /** The checks of {@link withAdmission} with nothing to run under them, so without the gates. */
  assertAdmission(admission: LifecycleAdmission): void { this.checkAdmission(admission, 'execution') }
  withAdmission<T>(admission: LifecycleAdmission, kind: 'execution' | 'write', fn: () => T): T {
    return this.withAdmissionGates(admission.taskId, () => {
      this.checkAdmission(admission, kind)
      return fn()
    })
  }
  private checkAdmission(admission: LifecycleAdmission, kind: 'execution' | 'write'): void {
    const record = this.require(admission.taskId)
    if (admission.profileId !== this.profileId || record.generation !== admission.generation || !pathsEqual(record.location, admission.location)) throw new ResourceLifecycleError('stale', 'Task lifecycle generation or location changed')
    if (JSON.stringify(admission.ancestors ?? []) !== JSON.stringify(this.ancestorRecords(record).map((item) => ({ taskId: item.taskId, generation: item.generation })))) throw new ResourceLifecycleError('stale', 'Parent task lifecycle generation changed')
    this.checkAvailable(record, kind)
    this.assertTaskLocation(record.location)
  }
  withPathAdmission<T>(path: string, kind: 'execution' | 'write', fn: () => T): T {
    if (contains(this.root, path)) return fn()
    const record = this.findByLocation(path)
    if (!record) {
      if (this.allowedTaskRoots.some((root) => contains(root, path)) || contains(join(this.profileHome, 'trash'), path)) throw new ResourceLifecycleError('unavailable', 'Task must be registered before accessing managed storage')
      return fn()
    }
    if (!contains(record.location, path)) throw new ResourceLifecycleError('stale', 'Task path is no longer current')
    return this.withAdmission(this.admission(record), kind, fn)
  }
  /**
   * {@link withPathAdmission} for a caller with nothing to run under it: the same checks on the records as read
   * now, without taking the task gates. Nothing runs that a lifecycle change could interleave with, so the gates
   * would only add their lock files' writes and reads to every check.
   */
  assertPathAdmission(path: string, kind: 'execution' | 'write'): void {
    if (contains(this.root, path)) return
    const record = this.findByLocation(path)
    if (!record) {
      if (this.allowedTaskRoots.some((root) => contains(root, path)) || contains(join(this.profileHome, 'trash'), path)) throw new ResourceLifecycleError('unavailable', 'Task must be registered before accessing managed storage')
      return
    }
    if (!contains(record.location, path)) throw new ResourceLifecycleError('stale', 'Task path is no longer current')
    this.ancestorRecords(record)
    this.checkAvailable(record, kind)
    this.assertTaskLocation(record.location)
  }

  /** Internal completion scope only; no serializable permit is issued to protocol callers. */
  withDrainWrites<T>(taskId: string, operationId: string, fn: () => T): T {
    const record = this.require(taskId)
    const operation = currentLifecycleOperation(record)
    if ((record.state !== 'draining' && record.state !== 'deleting') || operation?.id !== operationId || operation.phase !== 'fenced') throw new ResourceLifecycleError('stale', 'Drain operation is no longer current')
    return drainScope.run({ root: this.root, taskId, operationId }, fn)
  }

  /** Only the coordinator's quiescence hook may momentarily acquire movable locks while fenced. */
  withMutationSettlement<T>(taskId: string, operationId: string, fn: () => T): T {
    const record = this.require(taskId)
    const operation = currentLifecycleOperation(record)
    if (operation?.id !== operationId || !['fenced', 'drained', 'move-prepared'].includes(operation.phase)) throw new ResourceLifecycleError('stale', 'Settlement operation is no longer current')
    return drainScope.run({ root: this.root, taskId, operationId, settlement: true }, fn)
  }

  /** Idempotent post-move persistence (for idle restore), while ordinary admission remains fenced. */
  withProjectionWrites<T>(taskId: string, operationId: string, fn: () => T): T {
    const record = this.require(taskId)
    const operation = currentLifecycleOperation(record)
    if (operation?.id !== operationId || !['moved', 'indexed'].includes(operation.phase)) throw new ResourceLifecycleError('stale', 'Projection operation is no longer current')
    return drainScope.run({ root: this.root, taskId, operationId, projection: true }, fn)
  }

  /** Coordinator-only durable compare/update under the same gate as all admissions. */
  update(taskId: string, fn: (record: TaskLifecycleRecord) => void): TaskLifecycleRecord {
    return this.withGate(taskId, () => {
      const record = this.require(taskId)
      const before = JSON.stringify(record)
      fn(record)
      if (before === JSON.stringify(record)) return record
      record.updatedAt = new Date().toISOString()
      this.validateRecord(record, taskId)
      this.writeLocationIndexes(record)
      atomicWriteJsonSync(this.recordPath(taskId), record)
      this.keepReadings(taskId, record)
      return record
    })
  }
  require(taskId: string): TaskLifecycleRecord {
    const record = this.get(taskId)
    if (!record) throw new ResourceLifecycleError('unavailable', `Task has no lifecycle owner: ${taskId}`)
    return record
  }
  assertTaskIdentity(location: string, taskId: string): void {
    this.assertTaskLocation(location)
    const metaPath = join(location, 'meta.json')
    assertLifecyclePath(location, metaPath)
    const meta = this.readJson(metaPath) as { id?: string }
    if (meta.id !== taskId) throw new ResourceLifecycleError('ambiguous', 'Task metadata identity does not match lifecycle owner')
  }
  private taskLocationRoot(path: string): string {
    const roots = [...this.allowedTaskRoots, join(this.profileHome, 'trash', 'threads')]
    const root = roots.find((candidate) => contains(candidate, path) && !pathsEqual(candidate, path))
    if (!root) throw new ResourceLifecycleError('ambiguous', 'Task location is outside registered roots')
    return root
  }

  assertTaskLocation(path: string): void {
    assertLifecyclePath(this.taskLocationRoot(path), path)
  }

  /** Short, cross-process, reentrant only for synchronous callbacks. Never held while draining. */
  withGate<T>(taskId: string, fn: () => T): T {
    return this.withGates([taskId], fn)
  }

  /**
   * {@link withGate} for several tasks: the gates are taken one after another (not nested, so any number of them),
   * and given back in the reverse order. One that is busy gives back those already taken and throws.
   */
  withGates<T>(taskIds: readonly string[], fn: () => T): T {
    const releases: Array<() => void> = []
    let fresh = false
    try {
      for (const taskId of taskIds) {
        const gate = this.acquireGate(taskId)
        releases.push(gate.release)
        fresh ||= gate.fresh
      }
      const result = fn()
      // As before: a callback run only under gates this process already held is not checked again here.
      if (fresh && result && typeof (result as { then?: unknown }).then === 'function') throw new ResourceLifecycleError('unsupported', 'Lifecycle gate callbacks must be synchronous')
      return result
    } finally {
      for (let index = releases.length - 1; index >= 0; index -= 1) releases[index]!()
    }
  }

  /**
   * {@link withPathAdmission} for several paths at once: every gate they need (each task and its owners) is taken in
   * one loop, then each admission is checked under them, then `fn` runs.
   */
  withPathsAdmission<T>(paths: readonly string[], kind: 'execution' | 'write', fn: () => T): T {
    const admissions: LifecycleAdmission[] = []
    for (const path of paths) {
      if (contains(this.root, path)) continue
      const record = this.findByLocation(path)
      if (!record) {
        if (this.allowedTaskRoots.some((root) => contains(root, path)) || contains(join(this.profileHome, 'trash'), path)) throw new ResourceLifecycleError('unavailable', 'Task must be registered before accessing managed storage')
        continue
      }
      if (!contains(record.location, path)) throw new ResourceLifecycleError('stale', 'Task path is no longer current')
      admissions.push(this.admission(record))
    }
    const ids = [...new Set(admissions.flatMap((admission) => [...(admission.ancestors ?? []).map((item) => item.taskId), admission.taskId]))]
    return this.withGates(ids, () => {
      for (const admission of admissions) this.checkAdmission(admission, kind)
      return fn()
    })
  }

  /** Takes one task gate (re-entrant in this process): what gives it back, and whether it was taken here (not re-entered). */
  private acquireGate(taskId: string): { release: () => void; fresh: boolean } {
    const path = join(this.root, 'gates', identity(taskId), 'gate.lock')
    assertLifecyclePath(this.profileHome, path)
    const depth = gateDepth.get(path) ?? 0
    if (depth) {
      gateDepth.set(path, depth + 1)
      return { release: () => { gateDepth.set(path, depth) }, fresh: false }
    }
    mkdirSync(dirname(path), { recursive: true })
    const owner = { pid: process.pid, processInstanceId: PROCESS_INSTANCE_ID, token: randomUUID() }
    let gate = createGateFile(path, owner)
    if (!gate) {
      let old: typeof owner | undefined
      try { old = this.readJson(path) as typeof owner }
      catch {
        // Empty or half written: left by a writer that failed or died. Gates are now published whole, so only an
        // older version, or one on a file system without hard links, could still be writing it.
        if (!removeAbandonedGate(path)) throw new ResourceLifecycleError('busy', 'Lifecycle gate is being published or requires recovery')
      }
      if (old) {
        // Unknown/corrupt owners and every live PID remain protected, without clock-based stealing.
        if (!Number.isInteger(old.pid) || !old.token || !old.processInstanceId || isOwnerLive(old)) throw new ResourceLifecycleError('busy', 'Task lifecycle gate is busy')
        const still = this.readJson(path) as typeof owner
        if (still.token !== old.token) throw new ResourceLifecycleError('busy', 'Task lifecycle gate changed')
        unlinkSync(path)
      }
      // A failure other than a gate already there (a full disk) keeps its cause, as on the first try.
      gate = createGateFile(path, owner)
      if (!gate) throw new ResourceLifecycleError('busy', 'Task lifecycle gate is busy')
    }
    const { fd, created } = gate
    const release = (): void => {
      gateDepth.delete(path)
      try {
        // The gate is still ours while it is the file this process created. Its descriptor stays open until it
        // is removed, so a gate another process made after ours was removed cannot be given our file's identity.
        // Reading the token back is needed only on a file system without file identities.
        const ours = sameFileIdentity(lstatSync(path, { bigint: true }), created) ??
          (this.readJson(path) as typeof owner).token === owner.token
        if (ours) unlinkSync(path)
      } catch { /* leave ambiguous gate protected */ }
      finally { closeSync(fd) }
    }
    gateDepth.set(path, 1)
    return { release, fresh: true }
  }

  private admission(record: TaskLifecycleRecord): LifecycleAdmission { return { profileId: this.profileId, taskId: record.taskId, generation: record.generation, location: record.location, ancestors: this.ancestorRecords(record).map((item) => ({ taskId: item.taskId, generation: item.generation })) } }
  private ancestorRecords(record: TaskLifecycleRecord): TaskLifecycleRecord[] {
    const records: TaskLifecycleRecord[] = [], seen = new Set([record.taskId])
    let parentId = record.parentTaskId
    while (parentId) {
      if (seen.has(parentId)) throw new ResourceLifecycleError('ambiguous', 'Lifecycle ownership graph contains a cycle')
      seen.add(parentId)
      const parent = this.require(parentId)
      records.push(parent); parentId = parent.parentTaskId
    }
    return records.reverse()
  }
  private withAdmissionGates<T>(taskId: string, fn: () => T): T {
    const record = this.require(taskId)
    const ids = [...this.ancestorRecords(record).map((item) => item.taskId), taskId]
    const acquire = (index: number): T => index === ids.length ? fn() : this.withGate(ids[index]!, () => acquire(index + 1))
    return acquire(0)
  }
  private checkAvailable(record: TaskLifecycleRecord, kind: 'execution' | 'write', seen = new Set<string>()): void {
    if (seen.has(record.taskId)) throw new ResourceLifecycleError('ambiguous', 'Lifecycle ownership graph contains a cycle')
    seen.add(record.taskId)
    if (record.state === 'active') {
      if (record.pendingFork && kind === 'execution') throw new ResourceLifecycleError('unavailable', 'Fork acceptance is pending')
      if (record.parentTaskId) this.checkAvailable(this.require(record.parentTaskId), kind, seen)
      return
    }
    const scope = drainScope.getStore()
    if (kind === 'write' && scope?.projection && scope.root === this.root && scope.taskId === record.taskId && scope.operationId === currentLifecycleOperation(record)?.id && ['moved', 'indexed'].includes(currentLifecycleOperation(record)!.phase)) return
    if (scope?.settlement && scope.root === this.root && scope.taskId === record.taskId && scope.operationId === currentLifecycleOperation(record)?.id && ['fenced', 'drained', 'move-prepared'].includes(currentLifecycleOperation(record)!.phase)) return
    if (kind === 'write' && (record.state === 'draining' || record.state === 'deleting') && scope?.root === this.root && scope.taskId === record.taskId && scope.operationId === currentLifecycleOperation(record)?.id && currentLifecycleOperation(record)?.phase === 'fenced') return
    throw new ResourceLifecycleError('unavailable', `Task is ${record.state}; admission is fenced`)
  }
  private validateRecord(record: TaskLifecycleRecord, taskId: string, checkPath = assertLifecyclePath): void {
    const checkTaskPath = (path: string) => checkPath(this.taskLocationRoot(path), path)
    if (record?.schemaVersion !== 1 || record.minimumWriterVersion !== 1) throw new ResourceLifecycleError('unsupported', 'Unknown task lifecycle schema or writer version')
    if (record.profileId !== this.profileId || record.taskId !== taskId || !Number.isSafeInteger(record.generation) || record.generation < 1 || !Array.isArray(record.locations) || !Array.isArray(record.operations) || ![...LIFECYCLE_STATES, ...LEGACY_DELETE_STATES].includes(record.state)) throw new ResourceLifecycleError('ambiguous', 'Invalid task lifecycle owner')
    if (!record.locations.some((path) => pathsEqual(path, record.location))) throw new ResourceLifecycleError('ambiguous', 'Lifecycle location is not registered')
    for (const location of new Set([record.originalLocation, ...record.locations])) checkTaskPath(location)
    if (record.pendingFork !== undefined && (record.pendingFork !== true || record.state !== 'active' || record.generation !== 1 || record.operations.length || record.locations.length !== 1)) throw new ResourceLifecycleError('ambiguous', 'Invalid pending fork ownership')
    if (record.parentTaskId === taskId) throw new ResourceLifecycleError('ambiguous', 'Task cannot own itself')
    const ids = new Set<string>()
    for (const operation of record.operations) {
      if (!operation.id || ids.has(operation.id) || !['trash', 'restore'].includes(operation.kind) || !['fenced', 'drained', 'move-prepared', 'moved', 'indexed', 'completed', 'rejected'].includes(operation.phase) || !Number.isSafeInteger(operation.expectedGeneration)) throw new ResourceLifecycleError('unsupported', 'Unknown lifecycle operation')
      ids.add(operation.id)
      checkTaskPath(operation.from); checkTaskPath(operation.to)
      if (!record.locations.some((path) => pathsEqual(path, operation.from)) || !record.locations.some((path) => pathsEqual(path, operation.to)) || operation.expectedGeneration < 1 || operation.expectedGeneration > record.generation || pathsEqual(operation.from, operation.to)) throw new ResourceLifecycleError('ambiguous', 'Lifecycle operation location or generation is not owned')
      if ((operation.kind === 'trash' && !pathsEqual(operation.from, record.originalLocation)) || (operation.kind === 'restore' && !pathsEqual(operation.to, record.originalLocation))) throw new ResourceLifecycleError('ambiguous', 'Lifecycle operation direction is invalid')
      if (operation.phase === 'completed') {
        const result = operation.result
        if (!result || result.operationId !== operation.id || result.kind !== operation.kind || result.generation !== operation.expectedGeneration + 1 || !pathsEqual(result.location, operation.to) || result.state !== (operation.kind === 'trash' ? 'trashed' : 'active') || result.completedAt !== operation.completedAt || !Number.isFinite(Date.parse(result.completedAt))) throw new ResourceLifecycleError('ambiguous', 'Lifecycle operation result receipt is invalid')
      } else if (operation.result) throw new ResourceLifecycleError('ambiguous', 'Uncompleted lifecycle operation has a result receipt')
    }
  }
  private locationIndexPath(location: string): string {
    const key = process.platform === 'win32' ? resolve(location).toLowerCase() : resolve(location)
    return join(this.root, 'locations', `${createHash('sha256').update(key).digest('hex')}.json`)
  }
  private writeLocationIndexes(record: TaskLifecycleRecord): void {
    for (const location of record.locations) {
      const path = this.locationIndexPath(location)
      assertLifecyclePath(this.root, path)
      const value = { schemaVersion: 1, profileId: this.profileId, taskId: record.taskId, location }
      if (existsSync(path)) {
        const previous = this.readJson(path)
        if (JSON.stringify(previous) !== JSON.stringify(value)) throw new ResourceLifecycleError('ambiguous', 'Lifecycle path index has conflicting ownership')
      // Routing index only: the authoritative task record is written with full fsync durability right after.
      } else atomicWriteJsonNoFsyncSync(path, value)
    }
  }
  private readJson(path: string): unknown {
    try { return JSON.parse(readFileSync(path, 'utf8')) }
    catch (error) { throw new ResourceLifecycleError('ambiguous', 'Lifecycle source unreadable. Check the owned storage and report this error.', error) }
  }
}

/** An unreadable gate younger than this may still be in the middle of being written by an older version. */
export const ABANDONED_GATE_MS = 30_000
/** Errors of `link` on a file system without hard links; the gate is then created in place. */
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV'])

/**
 * Creates the gate file at `path` with its owner already in it, or returns undefined when a gate exists. The owner is
 * written to a temporary file that is then linked to `path`, so the gate appears whole or not at all: a write that
 * fails (a full disk) leaves no gate behind. The descriptor stays open while the gate is held (see `release`). On a
 * file system without hard links the gate is created in place, and removed again when its write fails.
 */
function createGateFile(path: string, owner: object): { fd: number; created: FileIdentityStats } | undefined {
  const text = JSON.stringify(owner)
  const temporary = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temporary, 'wx')
  let linked: 'yes' | 'exists' | 'unsupported'
  let created: FileIdentityStats
  try {
    writeFileSync(fd, text)
    created = fstatSync(fd, { bigint: true })
    try {
      linkSync(temporary, path)
      linked = 'yes'
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (code === 'EEXIST') linked = 'exists'
      else if (NO_HARD_LINKS.has(code)) linked = 'unsupported'
      else throw error
    }
  } catch (error) {
    closeSync(fd)
    throw error
  } finally {
    try { unlinkSync(temporary) } catch { /* already gone */ }
  }
  if (linked === 'yes') return { fd, created }
  closeSync(fd)
  return linked === 'exists' ? undefined : createGateFileInPlace(path, text)
}

function createGateFileInPlace(path: string, text: string): { fd: number; created: FileIdentityStats } | undefined {
  let fd: number
  try { fd = openSync(path, 'wx') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return undefined
    throw error
  }
  // Known as ours before the write, so a failed write can remove it.
  let created: FileIdentityStats | undefined
  try {
    created = fstatSync(fd, { bigint: true })
    writeFileSync(fd, text)
  } catch (error) {
    // Removed unless it is provably another file (no identity, as on FAT, still means the one just made here); without
    // its identity it is left for `removeAbandonedGate`.
    try { if (created && sameFileIdentity(lstatSync(path, { bigint: true }), created) !== false) unlinkSync(path) } catch { /* see above */ }
    closeSync(fd)
    throw error
  }
  return { fd, created }
}

/** Whether the gate at `path` was read and holds no owner (empty or half written). A failed read proves nothing. */
function holdsNoOwner(path: string): boolean {
  let text: string
  try { text = readFileSync(path, 'utf8') } catch { return false }
  try { JSON.parse(text); return false } catch { return true }
}

/**
 * Removes a gate file that holds no owner (empty or half written) once it is old enough that no writer can still be
 * writing it: the writer failed or died. Returns whether the gate is gone, so it can be taken.
 *
 * The file is first moved to a name only this process knows, and checked there, where nothing can replace it: when two
 * processes recover the same gate, the one that comes second moves the first one's new gate instead, sees that, and
 * puts it back (same file, so its owner still recognises it on release).
 */
function removeAbandonedGate(path: string, now = Date.now()): boolean {
  let seen: BigIntStats
  try { seen = lstatSync(path, { bigint: true }) }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' }
  if (!seen.isFile() || now - Number(seen.mtimeMs) < ABANDONED_GATE_MS || !holdsNoOwner(path)) return false
  const aside = `${path}.${randomUUID()}.abandoned`
  try { renameSync(path, aside) }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' }
  let abandoned = false
  try {
    const moved = lstatSync(aside, { bigint: true })
    abandoned = sameFileIdentity(moved, seen) !== false && moved.mtimeNs === seen.mtimeNs && moved.size === seen.size && holdsNoOwner(aside)
  } catch { /* not provably the abandoned gate */ }
  if (!abandoned) {
    try { linkSync(aside, path) }
    catch (error) { if (NO_HARD_LINKS.has((error as NodeJS.ErrnoException).code ?? '') && !existsSync(path)) { renameSync(aside, path); return false } }
  }
  try { unlinkSync(aside) } catch { /* already gone */ }
  return abandoned
}
