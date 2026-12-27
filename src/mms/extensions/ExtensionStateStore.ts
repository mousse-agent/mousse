/**
 * Durable, profile-owned extension state under `ProfilePaths.extensionsDir` (design §4):
 *
 * - `installed.json`, `registries.json`, `project-overrides.json`, `thread-mutes.json`, `settings/<id>.json`
 * - `gc-journal.json`: blob deletions retried later (a Windows handle can hold a blob for a moment)
 * - `blobs/<sha256>/`: content-addressed unpacked packages, `blobs/<sha256>.verified.json` their content digest
 * - `staging/<uuid>/`: extraction scratch, emptied on startup
 *
 * Every JSON file is written atomically (temp file → fsync → rename). Mutations of one extension are serialized by
 * `withExtensionLock`, which also enforces `expectedGeneration`.
 *
 * Bot ↔ extension connections are deliberately absent: `BotStore` / `BotManifest.extensions` is their only owner.
 */
import { randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { EXTENSION_ID_PATTERN } from '../../shared/extensions/manifest'
import type {
  ExtensionRegistryConfig,
  InstalledExtensionRecord
} from '../../shared/extensions/types'
import { OFFICIAL_REGISTRY_ID } from './trust'

const SHA256 = /^[0-9a-f]{64}$/

export type ExtensionStoreErrorCode = 'generation_conflict' | 'not_installed' | 'invalid_id' | 'corrupt_state'

export class ExtensionStoreError extends Error {
  constructor(readonly code: ExtensionStoreErrorCode, message: string) {
    super(message)
    this.name = 'ExtensionStoreError'
  }
}

/** `project-overrides.json`: projectId → extensionId → enabled. */
export type ProjectOverrides = Record<string, Record<string, { enabled: boolean }>>
/** `thread-mutes.json`: threadId → muted extension ids. */
export type ThreadMutes = Record<string, string[]>

export interface GcJournalEntry {
  sha256: string
  queuedAt: string
  attempts: number
  lastError?: string
}

interface InstalledFile {
  schemaVersion: 1
  extensions: Record<string, InstalledExtensionRecord>
}

interface RegistriesFile {
  schemaVersion: 1
  registries: ExtensionRegistryConfig[]
}

interface GcJournalFile {
  schemaVersion: 1
  pending: GcJournalEntry[]
}

export function assertExtensionId(extensionId: string): string {
  if (typeof extensionId !== 'string' || !EXTENSION_ID_PATTERN.test(extensionId)) {
    throw new ExtensionStoreError('invalid_id', 'Invalid extension id.')
  }
  return extensionId
}

export function assertSha256(sha256: string): string {
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) throw new ExtensionStoreError('invalid_id', 'Invalid package digest.')
  return sha256
}

/** Writes JSON through a fsynced temp file and a rename, so a crash leaves either the old or the new file. */
export async function writeJsonAtomic(path: string, value: unknown, options: { mode?: number } = {}): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  const handle = await open(temp, fsConstants.O_CREAT | fsConstants.O_WRONLY | fsConstants.O_TRUNC, options.mode ?? 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
  // Persist the rename itself where the platform allows it (not on Windows).
  if (process.platform !== 'win32') {
    const dir = await open(dirname(path), 'r').catch(() => undefined)
    if (dir) await dir.sync().catch(() => undefined).finally(() => dir.close())
  }
}

export async function readJsonFile<T>(path: string, fallback: T): Promise<T> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw error
  }
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new ExtensionStoreError('corrupt_state', `${path} is not valid JSON.`)
  }
}

/** Codes a Windows file lock (or a scanner) raises while it briefly holds a file. */
const TRANSIENT_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'])

export class ExtensionStateStore {
  readonly installedJson: string
  readonly registriesJson: string
  readonly projectOverridesJson: string
  readonly threadMutesJson: string
  readonly gcJournalJson: string
  readonly blobsDir: string
  readonly stagingDir: string
  readonly settingsDir: string
  readonly dataDir: string
  readonly catalogCacheDir: string
  readonly iconsDir: string
  readonly screenshotsDir: string

  private installed: Record<string, InstalledExtensionRecord> | undefined
  private readonly locks = new Map<string, Promise<unknown>>()
  private fileLock: Promise<unknown> = Promise.resolve()
  private initialized: Promise<void> | undefined

  constructor(readonly root: string) {
    this.installedJson = join(root, 'installed.json')
    this.registriesJson = join(root, 'registries.json')
    this.projectOverridesJson = join(root, 'project-overrides.json')
    this.threadMutesJson = join(root, 'thread-mutes.json')
    this.gcJournalJson = join(root, 'gc-journal.json')
    this.blobsDir = join(root, 'blobs')
    this.stagingDir = join(root, 'staging')
    this.settingsDir = join(root, 'settings')
    this.dataDir = join(root, 'data')
    this.catalogCacheDir = join(root, 'catalog-cache')
    this.iconsDir = join(root, 'catalog-cache', 'icons')
    this.screenshotsDir = join(root, 'catalog-cache', 'screenshots')
  }

  /** Creates the folders, loads `installed.json` and empties `staging/` (left over from an interrupted install). */
  init(): Promise<void> {
    this.initialized ??= (async () => {
      for (const dir of [this.root, this.blobsDir, this.stagingDir, this.settingsDir, this.dataDir, this.catalogCacheDir, this.iconsDir, this.screenshotsDir]) {
        await mkdir(dir, { recursive: true })
      }
      for (const entry of await readdir(this.stagingDir).catch(() => [] as string[])) {
        await rm(join(this.stagingDir, entry), { recursive: true, force: true }).catch(() => undefined)
      }
      const file = await readJsonFile<InstalledFile>(this.installedJson, { schemaVersion: 1, extensions: {} })
      this.installed = file && typeof file.extensions === 'object' && file.extensions ? file.extensions : {}
      // Earlier builds kept the tier an added source gave itself (`ExtensionCatalogService.asVouched`).
      for (const record of Object.values(this.installed)) if (record.source.kind === 'registry' && record.source.registryId !== OFFICIAL_REGISTRY_ID) record.trustTier = 'community'
    })()
    return this.initialized
  }

  blobDir(sha256: string): string {
    return join(this.blobsDir, assertSha256(sha256))
  }

  /** Sidecar holding the verified content digest of an unpacked blob. Outside the blob, so the package root is untouched. */
  blobMarker(sha256: string): string {
    return join(this.blobsDir, `${assertSha256(sha256)}.verified.json`)
  }

  settingsFile(extensionId: string): string {
    return join(this.settingsDir, `${assertExtensionId(extensionId)}.json`)
  }

  extensionDataDir(extensionId: string): string {
    return join(this.dataDir, assertExtensionId(extensionId))
  }

  newStagingDir(): string {
    return join(this.stagingDir, randomUUID())
  }

  // -------------------------------------------------------------------------------------------------------------------
  // installed.json
  // -------------------------------------------------------------------------------------------------------------------

  private requireLoaded(): Record<string, InstalledExtensionRecord> {
    if (!this.installed) throw new Error('ExtensionStateStore.init() must finish first')
    return this.installed
  }

  /** Whether `init()` has finished loading `installed.json` into memory. */
  isLoaded(): boolean {
    return this.installed !== undefined
  }

  /** The loaded records (synchronous: gates on hot paths read this). */
  listInstalled(): InstalledExtensionRecord[] {
    return Object.values(this.requireLoaded()).sort((a, b) => a.extensionId.localeCompare(b.extensionId))
  }

  getInstalled(extensionId: string): InstalledExtensionRecord | undefined {
    const records = this.requireLoaded()
    return Object.prototype.hasOwnProperty.call(records, extensionId) ? records[extensionId] : undefined
  }

  /**
   * Runs `fn` alone for this extension: mutations of one extension never interleave. When `expectedGeneration` is
   * given it must equal the current record's generation (0 when not installed), else `generation_conflict`.
   */
  async withExtensionLock<T>(
    extensionId: string,
    expectedGeneration: number | undefined,
    fn: (current: InstalledExtensionRecord | undefined) => Promise<T>
  ): Promise<T> {
    assertExtensionId(extensionId)
    await this.init()
    const previous = this.locks.get(extensionId) ?? Promise.resolve()
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const chain = previous.then(() => held)
    this.locks.set(extensionId, chain)
    await previous.catch(() => undefined)
    try {
      const current = this.getInstalled(extensionId)
      if (expectedGeneration !== undefined && (current?.generation ?? 0) !== expectedGeneration) {
        throw new ExtensionStoreError(
          'generation_conflict',
          `${extensionId} changed meanwhile (generation ${current?.generation ?? 0}, expected ${expectedGeneration}). Reload and try again.`
        )
      }
      return await fn(current)
    } finally {
      release()
      if (this.locks.get(extensionId) === chain) this.locks.delete(extensionId)
    }
  }

  /** Atomically replaces (or with `undefined` removes) one record in `installed.json`. Call inside the lock. */
  async publishRecord(extensionId: string, record: InstalledExtensionRecord | undefined): Promise<void> {
    await this.serializeFile(async () => {
      const next = { ...this.requireLoaded() }
      if (record) next[extensionId] = record
      else delete next[extensionId]
      await writeJsonAtomic(this.installedJson, { schemaVersion: 1, extensions: next } satisfies InstalledFile)
      this.installed = next
    })
  }

  /** Digests some installed record still points at (active, rollback or pending update). */
  referencedBlobs(): Set<string> {
    const refs = new Set<string>()
    for (const record of this.listInstalled()) {
      refs.add(record.sha256)
      if (record.rollback) refs.add(record.rollback.sha256)
      if (record.pendingUpdate) refs.add(record.pendingUpdate.sha256)
    }
    return refs
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Small profile files (serialized among themselves)
  // -------------------------------------------------------------------------------------------------------------------

  private serializeFile<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.fileLock.then(fn, fn)
    this.fileLock = run.catch(() => undefined)
    return run
  }

  async readRegistries(): Promise<ExtensionRegistryConfig[]> {
    const file = await readJsonFile<RegistriesFile>(this.registriesJson, { schemaVersion: 1, registries: [] })
    return Array.isArray(file.registries) ? file.registries : []
  }

  updateRegistries(mutate: (current: ExtensionRegistryConfig[]) => ExtensionRegistryConfig[]): Promise<ExtensionRegistryConfig[]> {
    return this.serializeFile(async () => {
      const next = mutate(await this.readRegistries())
      await writeJsonAtomic(this.registriesJson, { schemaVersion: 1, registries: next } satisfies RegistriesFile)
      return next
    })
  }

  async readProjectOverrides(): Promise<ProjectOverrides> {
    return objectOr(await readJsonFile<unknown>(this.projectOverridesJson, {})) as ProjectOverrides
  }

  updateProjectOverrides(mutate: (current: ProjectOverrides) => ProjectOverrides): Promise<ProjectOverrides> {
    return this.serializeFile(async () => {
      const next = mutate(await this.readProjectOverrides())
      await writeJsonAtomic(this.projectOverridesJson, next)
      this.connectionsCache = undefined
      return next
    })
  }

  async readThreadMutes(): Promise<ThreadMutes> {
    return objectOr(await readJsonFile<unknown>(this.threadMutesJson, {})) as ThreadMutes
  }

  updateThreadMutes(mutate: (current: ThreadMutes) => ThreadMutes): Promise<ThreadMutes> {
    return this.serializeFile(async () => {
      const next = mutate(await this.readThreadMutes())
      await writeJsonAtomic(this.threadMutesJson, next)
      this.connectionsCache = undefined
      return next
    })
  }

  private connectionsCache: { overrides: ProjectOverrides; mutes: ThreadMutes } | undefined

  /** Project overrides and thread mutes together, cached until either changes. */
  async readConnections(): Promise<{ overrides: ProjectOverrides; mutes: ThreadMutes }> {
    this.connectionsCache ??= { overrides: await this.readProjectOverrides(), mutes: await this.readThreadMutes() }
    return this.connectionsCache
  }

  async readSettings(extensionId: string): Promise<Record<string, string | number | boolean>> {
    return objectOr(await readJsonFile<unknown>(this.settingsFile(extensionId), {})) as Record<string, string | number | boolean>
  }

  writeSettings(extensionId: string, values: Record<string, string | number | boolean>): Promise<void> {
    return this.serializeFile(() => writeJsonAtomic(this.settingsFile(extensionId), values))
  }

  /** Removes an extension's settings, `data/` folder, project overrides and thread mutes (uninstall with "remove data"). */
  async removeExtensionData(extensionId: string): Promise<void> {
    assertExtensionId(extensionId)
    await this.serializeFile(() => rm(this.settingsFile(extensionId), { force: true }))
    await rm(this.extensionDataDir(extensionId), { recursive: true, force: true })
    await this.updateProjectOverrides((current) => {
      const next: ProjectOverrides = {}
      for (const [projectId, row] of Object.entries(current)) {
        const { [extensionId]: _removed, ...rest } = row
        if (Object.keys(rest).length) next[projectId] = rest
      }
      return next
    })
    await this.updateThreadMutes((current) => {
      const next: ThreadMutes = {}
      for (const [threadId, ids] of Object.entries(current)) {
        const rest = ids.filter((id) => id !== extensionId)
        if (rest.length) next[threadId] = rest
      }
      return next
    })
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Deferred blob GC
  // -------------------------------------------------------------------------------------------------------------------

  async readGcJournal(): Promise<GcJournalEntry[]> {
    const file = await readJsonFile<GcJournalFile>(this.gcJournalJson, { schemaVersion: 1, pending: [] })
    return Array.isArray(file.pending) ? file.pending : []
  }

  /** Appends blobs to delete later. Duplicates are merged. */
  queueBlobGc(sha256s: Iterable<string>, now: Date = new Date()): Promise<void> {
    const wanted = [...new Set([...sha256s].filter((sha) => SHA256.test(sha)))]
    if (wanted.length === 0) return Promise.resolve()
    return this.serializeFile(async () => {
      const pending = await this.readGcJournal()
      const known = new Set(pending.map((entry) => entry.sha256))
      for (const sha256 of wanted) {
        if (!known.has(sha256)) pending.push({ sha256, queuedAt: now.toISOString(), attempts: 0 })
      }
      await writeJsonAtomic(this.gcJournalJson, { schemaVersion: 1, pending } satisfies GcJournalFile)
    })
  }

  /**
   * Deletes journaled blobs no record references any more. A blob still referenced leaves the journal; one whose
   * reference check fails, or whose deletion hits a transient lock (`EBUSY`/`EPERM` on Windows), stays for the next try.
   */
  flushBlobGc(options: {
    isReferenced?: (sha256: string) => boolean
    remove?: (path: string) => Promise<void>
  } = {}): Promise<{ deleted: string[]; retained: string[] }> {
    const isReferenced = options.isReferenced ?? ((sha) => this.referencedBlobs().has(sha))
    const remove = options.remove ?? ((path) => rm(path, { recursive: true, force: true }))
    return this.serializeFile(async () => {
      const pending = await this.readGcJournal()
      const deleted: string[] = []
      const keep: GcJournalEntry[] = []
      for (const entry of pending) {
        let referenced: boolean
        try {
          referenced = isReferenced(entry.sha256)
        } catch (error) {
          keep.push({ ...entry, attempts: entry.attempts + 1, lastError: errorMessage(error) })
          continue
        }
        if (referenced) continue
        try {
          await remove(this.blobMarker(entry.sha256))
          await remove(this.blobDir(entry.sha256))
          deleted.push(entry.sha256)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code ?? ''
          keep.push({ ...entry, attempts: entry.attempts + 1, lastError: TRANSIENT_FS_CODES.has(code) ? code : errorMessage(error) })
        }
      }
      await writeJsonAtomic(this.gcJournalJson, { schemaVersion: 1, pending: keep } satisfies GcJournalFile)
      return { deleted, retained: keep.map((entry) => entry.sha256) }
    })
  }
}

function objectOr(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
