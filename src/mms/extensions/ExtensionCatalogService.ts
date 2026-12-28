/**
 * Signed extension catalogs: configured registries (the official one plus custom ones with pinned Ed25519 keys),
 * fetching and verifying `registry.json` + `registry.sig.json`, the one persisted cache per registry
 * (`catalog-cache/<registryHash>.json`, holding `lastSeenCatalogVersion`), local icon caching, marketplace listing and
 * release/target resolution. Design §3.1–3.2.
 *
 * Accepting a catalog (read the watermark → verify → write) runs under a per-registry lock, so two syncs of one
 * registry never race. Icons live apart from that trust state (`catalog-cache/icons/<sha256>.<ext>` plus a per-registry
 * `index-<registryHash>.json`): a slow icon download can never write an older catalog or revocation list back.
 */
import { mkdir, open, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import {
  compareSemver,
  resolveTargetPlatform,
  satisfiesEngineRange,
  validateExtensionCatalog
} from '../../shared/extensions/manifest'
import { validateArchiveEntryPath } from '../../shared/extensions/pathSafety'
import type {
  ExtensionCatalog,
  ExtensionCatalogArtifact,
  ExtensionCatalogEntry,
  ExtensionCatalogListing,
  ExtensionCatalogListRequest,
  ExtensionCatalogListResponse,
  ExtensionCatalogPublisher,
  ExtensionCatalogVersion,
  ExtensionPreviewScreenshot,
  ExtensionRegistryAddRequest,
  ExtensionRegistryConfig,
  InstalledExtensionRecord
} from '../../shared/extensions/types'
import type { ExtensionStateStore } from './ExtensionStateStore'
import { readJsonFile, writeJsonAtomic } from './ExtensionStateStore'
import {
  isArtifactRevoked,
  isCatalogExpired,
  OFFICIAL_REGISTRY_CONFIG,
  OFFICIAL_REGISTRY_ID,
  OFFICIAL_REGISTRY_PUBLIC_KEYS,
  parseEd25519PublicKey,
  sha256HexSync,
  verifyCatalogFreshnessAndRevocations,
  officialRegistryPublicKeys,
  verifyCatalogSignature
} from './trust'

/** Largest `registry.json` accepted. */
export const EXTENSION_CATALOG_MAX_BYTES = 16 * 1024 * 1024
export const GOOGLE_CALENDAR_ID = 'mousse.google-calendar'
const GOOGLE_CALENDAR_RELEASE = '1.0.1'
const GOOGLE_CALENDAR_ARCHIVE = '4f02fe4584e0bf7d08144de6ed6b08f3c8728ac266138d53cfc36d6beda0b7cc'
/** Largest `registry.sig.json` accepted. */
export const EXTENSION_SIGNATURE_MAX_BYTES = 8 * 1024
/** Largest catalog icon cached. */
export const EXTENSION_ICON_MAX_BYTES = 256 * 1024
/** Largest preview screenshot cached (raster only). */
export const EXTENSION_SCREENSHOT_MAX_BYTES = 1536 * 1024
const PAGE_SIZE = 50
/** A catalog checked longer ago than this is worth checking again when someone opens the Extensions tab. */
export const EXTENSION_CATALOG_FRESH_MS = 60 * 60 * 1000
/** How long after start the first check on the timer comes, and how often after that. */
export const EXTENSION_CATALOG_FIRST_CHECK_MS = 60 * 1000
export const EXTENSION_CATALOG_CHECK_EVERY_MS = 6 * 60 * 60 * 1000
/**
 * Longest a source may take to hand over its catalog: a host that only trickles bytes would hold that sync, and all who
 * join it, for good. Under the time a client waits for an answer (`MMS_PROTOCOL_DEFAULT_REQUEST_TIMEOUT_MS`).
 */
export const EXTENSION_CATALOG_SYNC_MAX_MS = 45 * 1000
/** Longest one icon may take, so one that is stuck doesn't keep the next from loading. */
export const EXTENSION_ICON_MAX_MS = 15 * 1000

export type ExtensionCatalogErrorCode =
  | 'registry_not_found'
  | 'registry_invalid'
  | 'registry_official'
  | 'fetch_failed'
  | 'too_large'
  | 'catalog_invalid'
  | 'catalog_not_synced'
  | 'extension_not_found'
  | 'no_compatible_release'

export class ExtensionCatalogError extends Error {
  constructor(readonly code: ExtensionCatalogErrorCode, message: string) {
    super(message)
    this.name = 'ExtensionCatalogError'
  }
}

/** One HTTPS response body, bounded. */
export interface FetchedBytes {
  bytes: Uint8Array
  contentType?: string
  /** The final URL after redirects. */
  url: string
}

export type BoundedFetch = (url: string, options: { maxBytes: number; signal?: AbortSignal }) => Promise<FetchedBytes>

/** What `catalog-cache/<registryHash>.json` holds: the single freshness/revocation store of one registry. */
export interface CachedCatalog {
  schemaVersion: 1
  registryId: string
  lastSeenCatalogVersion: number
  verifiedAt: string
  expiresAt: string
  keyId: string
  catalog: ExtensionCatalog
}

/** `catalog-cache/icons/index-<registryHash>.json`: catalog icon URL → cached file name under `catalog-cache/icons/`. */
interface IconIndex {
  schemaVersion: 1
  icons: Record<string, string>
}

export interface CatalogSyncResult {
  registryId: string
  ok: boolean
  stale?: boolean
  catalogVersion?: number
  error?: { code: string; message: string }
}

export interface ResolvedRelease {
  registry: ExtensionRegistryConfig
  cached: CachedCatalog
  entry: ExtensionCatalogEntry
  publisher: ExtensionCatalogPublisher
  release: ExtensionCatalogVersion
  artifact: ExtensionCatalogArtifact
}

export interface ExtensionCatalogServiceOptions {
  store: ExtensionStateStore
  fetch?: BoundedFetch
  now?: () => Date
  platform?: string
  arch?: string
  mousseVersion: string
  /** Replaces the built-in official registry (tests, or a build pinning its own key). */
  officialRegistry?: ExtensionRegistryConfig
  /** Environment read for `MOUSSE_OFFICIAL_EXTENSION_REGISTRY_PUBLIC_KEY` (default `process.env`). */
  env?: NodeJS.ProcessEnv
  /** Runs as soon as a registry's catalog is accepted (the installer applies its revocations here), and again once new icons are in. */
  onSynced?: () => Promise<void>
}

/** Most redirects one registry, icon or package fetch follows. */
export const EXTENSION_FETCH_MAX_REDIRECTS = 5

/**
 * Follows redirects one hop at a time (`redirect: 'manual'`): `check` sees the first URL and every `Location` before a
 * request goes there, so an `http:` hop (or any other refused target) is never contacted. Bodies of redirect responses
 * and of refused hops are cancelled. At most `EXTENSION_FETCH_MAX_REDIRECTS` hops; `tooManyRedirects` makes the error.
 */
export async function fetchWithCheckedRedirects(
  url: string,
  init: { signal?: AbortSignal; headers?: Record<string, string> },
  check: (url: URL) => URL,
  tooManyRedirects: () => Error,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  let target = check(new URL(url))
  for (let hop = 0; ; hop++) {
    const response = await fetchImpl(target.toString(), { ...init, redirect: 'manual' })
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null
    if (!location) return response
    await response.body?.cancel().catch(() => undefined)
    if (hop >= EXTENSION_FETCH_MAX_REDIRECTS) throw tooManyRedirects()
    target = check(new URL(location, target))
  }
}

/** Whether `url` is plain `http:` to this computer (only accepted when a test or dev build allows it). */
export function isLoopbackHttpUrl(url: URL): boolean {
  return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname.toLowerCase())
}

export interface HttpsBoundedFetchOptions {
  fetchImpl?: typeof fetch
  /** Accept `http://127.0.0.1|localhost|[::1]` too (tests and local registries only). */
  allowLoopbackHttp?: boolean
}

/** HTTPS-only GET with a byte cap that also holds for chunked bodies. Every redirect hop must stay on `https:`. */
export function createHttpsBoundedFetch(options: HttpsBoundedFetchOptions = {}): BoundedFetch {
  const check = (url: URL): URL => (options.allowLoopbackHttp && isLoopbackHttpUrl(url) && !url.username && !url.password ? url : assertHttpsUrl(url.toString()))
  return async (url, { maxBytes, signal }) => {
    const host = hostOf(url)
    let response: Response
    try {
      response = await fetchWithCheckedRedirects(
        url,
        { signal, headers: { accept: 'application/json, image/*;q=0.9, */*;q=0.1' } },
        check,
        () => new ExtensionCatalogError('fetch_failed', `${host} redirected too many times.`),
        options.fetchImpl
      )
    } catch (error) {
      if (error instanceof ExtensionCatalogError) throw error
      throw new ExtensionCatalogError('fetch_failed', `Could not reach ${host}: ${error instanceof Error ? error.message : String(error)}`)
    }
    const finalUrl = response.url || url
    try {
      check(new URL(finalUrl))
      if (!response.ok) throw new ExtensionCatalogError('fetch_failed', `${host} answered HTTP ${response.status}.`)
      const declared = Number(response.headers.get('content-length') ?? '')
      if (Number.isFinite(declared) && declared > maxBytes) throw new ExtensionCatalogError('too_large', `${url} is larger than ${maxBytes} bytes.`)
    } catch (error) {
      await response.body?.cancel().catch(() => undefined)
      throw error
    }
    const chunks: Uint8Array[] = []
    let total = 0
    if (response.body) {
      const reader = response.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined)
          throw new ExtensionCatalogError('too_large', `${url} is larger than ${maxBytes} bytes.`)
        }
        chunks.push(value)
      }
    }
    return { bytes: Buffer.concat(chunks), contentType: response.headers.get('content-type') ?? undefined, url: finalUrl }
  }
}

export const httpsBoundedFetch: BoundedFetch = createHttpsBoundedFetch()

export function assertHttpsUrl(url: string): URL {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new ExtensionCatalogError('registry_invalid', 'Registry URLs must be valid https: URLs.')
  }
  if (parsed.protocol !== 'https:') throw new ExtensionCatalogError('registry_invalid', 'Registry URLs must use https:.')
  if (parsed.username || parsed.password) throw new ExtensionCatalogError('registry_invalid', 'Registry URLs may not carry credentials.')
  return parsed
}

/** File-name-safe hash of a registry id: one cache file per registry. */
export function registryHash(registryId: string): string {
  return sha256HexSync(`registry:${registryId}`).slice(0, 32)
}

const ICON_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/webp': 'webp',
  'image/jpeg': 'jpg',
  'image/svg+xml': 'svg'
}

const SCREENSHOT_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/webp': 'webp',
  'image/jpeg': 'jpg'
}

/** Converts validated image bytes into a renderer-safe `data:` URL (`svg` allowed for icons only). */
export function imageBytesToDataUrl(bytes: Uint8Array, kind: 'icon' | 'screenshot'): string | undefined {
  const maxBytes = kind === 'icon' ? EXTENSION_ICON_MAX_BYTES : EXTENSION_SCREENSHOT_MAX_BYTES
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) return undefined
  let mime: string | undefined
  if (matchesMagic('png', bytes)) mime = 'image/png'
  else if (matchesMagic('jpg', bytes)) mime = 'image/jpeg'
  else if (matchesMagic('webp', bytes)) mime = 'image/webp'
  else if (kind === 'icon' && isSafeSvg(Buffer.from(bytes).toString('utf8'))) mime = 'image/svg+xml'
  if (!mime) return undefined
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`
}

/** Reads a package-relative icon or preview screenshot strictly inside `packageRoot` as a validated `data:` URL. */
export async function readPackageImageDataUrl(packageRoot: string, relativePath: string, kind: 'icon' | 'screenshot'): Promise<string | undefined> {
  const normalized = validateArchiveEntryPath(relativePath)
  if (!normalized.ok || normalized.isDirectory) return undefined
  const rootReal = await realpath(packageRoot).catch(() => undefined)
  if (!rootReal) return undefined
  const target = resolve(rootReal, normalized.path)
  const targetReal = await realpath(target).catch(() => undefined)
  if (!targetReal || (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}${sep}`))) return undefined
  const info = await stat(targetReal).catch(() => undefined)
  const maxBytes = kind === 'icon' ? EXTENSION_ICON_MAX_BYTES : EXTENSION_SCREENSHOT_MAX_BYTES
  if (!info?.isFile() || info.size === 0 || info.size > maxBytes) return undefined
  const bytes = await readFile(targetReal).catch(() => undefined)
  return bytes ? imageBytesToDataUrl(bytes, kind) : undefined
}

/** An SVG with no script, event handler, foreign content or external reference. */
export function isSafeSvg(text: string): boolean {
  if (!/<svg[\s>]/i.test(text)) return false
  if (/<script|<foreignObject|<iframe|<embed|<object|<!ENTITY|<!DOCTYPE/i.test(text)) return false
  if (/\son[a-z]+\s*=/i.test(text)) return false
  if (/javascript:|data:text\/html/i.test(text)) return false
  // Only local fragment references (`#id`); any URL would let the image phone home.
  for (const match of text.matchAll(/(?:xlink:)?href\s*=\s*["']([^"']*)["']/gi)) {
    if (!match[1]!.startsWith('#')) return false
  }
  if (/url\(\s*["']?(?!#)/i.test(text)) return false
  return true
}

export class ExtensionCatalogService {
  private readonly store: ExtensionStateStore
  private readonly fetchBytes: BoundedFetch
  private readonly now: () => Date
  private readonly platform: string
  private readonly arch: string
  private readonly mousseVersion: string
  private readonly official: ExtensionRegistryConfig
  private readonly onSynced?: () => Promise<void>
  private readonly cache = new Map<string, CachedCatalog | null>()
  // Marketplace cache rows and configurable registry pins cannot establish Group
  // authority. Keep a separate snapshot only after verifying the original bytes.
  private calendarProof?: {
    target: ExtensionCatalogArtifact
    generated: number
    expires: number
    digest: string
    lifetime: AbortController
  }

  calendarArtifact(record: InstalledExtensionRecord) {
    const proof = this.calendarProof
    if (!proof || this.ended.signal.aborted || proof.lifetime.signal.aborted || record.source.kind !== 'registry' ||
        record.source.registryId !== OFFICIAL_REGISTRY_ID || record.trustTier !== 'official') return
    const now = this.now().getTime()
    if (now < proof.generated || now >= proof.expires) {
      proof.lifetime.abort()
      return
    }
    if (record.extensionId !== GOOGLE_CALENDAR_ID || record.version !== GOOGLE_CALENDAR_RELEASE ||
        record.target !== proof.target.target || record.sha256 !== proof.target.sha256 ||
        record.revocation || record.status !== 'ready') return
    return { artifact: structuredClone(proof.target), lifetime: proof.lifetime.signal }
  }
  /** registryId → its sync under way, which a second caller joins instead of fetching the same files again. */
  private readonly syncing = new Map<string, Promise<CachedCatalog>>()
  private readonly iconIndexes = new Map<string, Record<string, string>>()
  private readonly screenshotIndexes = new Map<string, Record<string, string>>()
  /** registryId → tail of its accept chain (sync, accept, remove of one registry never interleave). */
  private readonly registryLocks = new Map<string, Promise<unknown>>()
  /** registryId → tail of its icon downloads, one round after another so no icon is fetched twice. */
  private readonly iconRounds = new Map<string, Promise<unknown>>()
  /** Ends what runs by itself (`keepFresh`, the icons). */
  private readonly ended = new AbortController()
  /** registryId → tail of its icon index writes. */
  private readonly iconLocks = new Map<string, Promise<unknown>>()
  /** registryId → tail of its screenshot index writes. */
  private readonly screenshotLocks = new Map<string, Promise<unknown>>()

  constructor(options: ExtensionCatalogServiceOptions) {
    this.store = options.store
    this.fetchBytes = options.fetch ?? httpsBoundedFetch
    this.now = options.now ?? (() => new Date())
    this.platform = options.platform ?? process.platform
    this.arch = options.arch ?? process.arch
    this.mousseVersion = options.mousseVersion
    this.official = options.officialRegistry ?? { ...OFFICIAL_REGISTRY_CONFIG, publicKeys: officialRegistryPublicKeys(options.env) }
    this.onSynced = options.onSynced
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Registries
  // -------------------------------------------------------------------------------------------------------------------

  /** The official registry first, then custom ones. A stored row for the official id only toggles `enabled`. */
  async listRegistries(): Promise<ExtensionRegistryConfig[]> {
    const stored = await this.store.readRegistries()
    const officialRow = stored.find((row) => row.id === this.official.id)
    const official = { ...this.official, enabled: officialRow ? officialRow.enabled !== false : this.official.enabled }
    if (!official.enabled) this.calendarProof?.lifetime.abort()
    return [official, ...stored.filter((row) => row.id !== this.official.id && !row.official)]
  }

  async getRegistry(registryId: string): Promise<ExtensionRegistryConfig> {
    const registry = (await this.listRegistries()).find((row) => row.id === registryId)
    if (!registry) throw new ExtensionCatalogError('registry_not_found', `No registry '${registryId}'.`)
    return registry
  }

  /** Adds a custom signed registry. HTTPS URLs and at least one pinned Ed25519 key are required. */
  async addRegistry(request: ExtensionRegistryAddRequest): Promise<ExtensionRegistryConfig> {
    const name = typeof request.name === 'string' ? request.name.trim() : ''
    if (!name || name.length > 80) throw new ExtensionCatalogError('registry_invalid', 'A registry needs a name of at most 80 characters.')
    const catalogUrl = assertHttpsUrl(request.catalogUrl).toString()
    const signatureUrl = request.signatureUrl ? assertHttpsUrl(request.signatureUrl).toString() : undefined
    const keys = Object.entries(request.publicKeys ?? {})
    if (keys.length === 0 || keys.length > 8) throw new ExtensionCatalogError('registry_invalid', 'A remote registry needs 1 to 8 pinned Ed25519 public keys.')
    const publicKeys: Record<string, string> = {}
    for (const [keyId, pem] of keys) {
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(keyId)) throw new ExtensionCatalogError('registry_invalid', `Invalid key id '${keyId}'.`)
      parseEd25519PublicKey(pem)
      publicKeys[keyId] = pem
    }
    const id = `custom-${sha256HexSync(catalogUrl).slice(0, 16)}`
    if (id === this.official.id) throw new ExtensionCatalogError('registry_official', 'That is the official registry.')
    const registry: ExtensionRegistryConfig = {
      id,
      name,
      catalogUrl,
      ...(signatureUrl ? { signatureUrl } : {}),
      publicKeys,
      official: false,
      enabled: true,
      addedAt: this.now().toISOString()
    }
    await this.store.updateRegistries((current) => [...current.filter((row) => row.id !== id), registry])
    this.cache.delete(id)
    return registry
  }

  async removeRegistry(registryId: string): Promise<void> {
    if (registryId === this.official.id) throw new ExtensionCatalogError('registry_official', 'The official registry cannot be removed.')
    const before = await this.store.readRegistries()
    if (!before.some((row) => row.id === registryId)) throw new ExtensionCatalogError('registry_not_found', `No registry '${registryId}'.`)
    await this.store.updateRegistries((current) => current.filter((row) => row.id !== registryId))
    await this.withRegistryLock(registryId, async () => {
      await rm(this.cachePath(registryId), { force: true })
      this.cache.delete(registryId)
    })
    await this.withIconLock(registryId, async () => {
      await rm(this.iconIndexPath(registryId), { force: true })
      this.iconIndexes.delete(registryId)
      await rm(this.screenshotIndexPath(registryId), { force: true })
      this.screenshotIndexes.delete(registryId)
    })
  }

  /** Runs `fn` alone for one registry: queued behind every earlier sync/accept/remove of it. */
  private withRegistryLock<T>(registryId: string, fn: () => Promise<T>): Promise<T> {
    return chainLock(this.registryLocks, registryId, fn)
  }

  private withIconLock<T>(registryId: string, fn: () => Promise<T>): Promise<T> {
    return chainLock(this.iconLocks, registryId, fn)
  }

  private withScreenshotLock<T>(registryId: string, fn: () => Promise<T>): Promise<T> {
    return chainLock(this.screenshotLocks, registryId, fn)
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Sync and cache
  // -------------------------------------------------------------------------------------------------------------------

  private cachePath(registryId: string): string {
    return join(this.store.catalogCacheDir, `${registryHash(registryId)}.json`)
  }

  private iconIndexPath(registryId: string): string {
    return join(this.store.iconsDir, `index-${registryHash(registryId)}.json`)
  }

  private screenshotIndexPath(registryId: string): string {
    return join(this.store.screenshotsDir, `index-${registryHash(registryId)}.json`)
  }

  private async readScreenshotIndex(registryId: string): Promise<Record<string, string>> {
    const known = this.screenshotIndexes.get(registryId)
    if (known) return known
    const file = await readJsonFile<IconIndex | null>(this.screenshotIndexPath(registryId), null).catch(() => null)
    const icons = file && file.icons && typeof file.icons === 'object' ? { ...file.icons } : {}
    this.screenshotIndexes.set(registryId, icons)
    return icons
  }

  private async readIconIndex(registryId: string): Promise<Record<string, string>> {
    const known = this.iconIndexes.get(registryId)
    if (known) return known
    const file = await readJsonFile<IconIndex | null>(this.iconIndexPath(registryId), null).catch(() => null)
    const icons = file && file.icons && typeof file.icons === 'object' ? { ...file.icons } : {}
    this.iconIndexes.set(registryId, icons)
    return icons
  }

  async getCached(registryId: string): Promise<CachedCatalog | undefined> {
    if (this.cache.has(registryId)) return this.cache.get(registryId) ?? undefined
    const registry = (await this.listRegistries()).find((row) => row.id === registryId)
    const cached = await readJsonFile<CachedCatalog | null>(this.cachePath(registryId), null).catch(() => null)
    // R20: a concurrent sync may have populated a newer in-memory catalog while this cold disk read was in flight.
    if (this.cache.has(registryId)) return this.cache.get(registryId) ?? undefined
    const valid = registry && cached && cached.registryId === registryId && cached.catalog ? this.asVouched(registry, cached) : null
    this.cache.set(registryId, valid)
    return valid ?? undefined
  }

  /** Only the built-in catalog's word counts for who made something: a source the user added is never official or verified, and is named as what it is. */
  private asVouched(registry: ExtensionRegistryConfig, cached: CachedCatalog): CachedCatalog {
    if (registry.id === this.official.id) return cached
    const publishers = cached.catalog.publishers.map((publisher) => ({ ...publisher, trustTier: 'community' as const, displayName: `${registry.name}, a source you added` }))
    return { ...cached, catalog: { ...cached.catalog, publishers } }
  }

  /** Every enabled registry's cached catalog. */
  async allCached(): Promise<Array<{ registry: ExtensionRegistryConfig; cached: CachedCatalog }>> {
    const out: Array<{ registry: ExtensionRegistryConfig; cached: CachedCatalog }> = []
    for (const registry of await this.listRegistries()) {
      if (!registry.enabled) continue
      const cached = await this.getCached(registry.id)
      if (cached) out.push({ registry, cached })
    }
    return out
  }

  /**
   * Fetches, verifies and caches the catalogs of one registry or every enabled one, all at once so a slow one holds up
   * no other. A registry that fails keeps its previous cache. Icons follow after the answer.
   */
  async sync(registryId?: string, signal?: AbortSignal): Promise<CatalogSyncResult[]> {
    return this.syncEach(registryId ? [await this.getRegistry(registryId)] : (await this.listRegistries()).filter((row) => row.enabled), signal)
  }

  /**
   * The check nobody asked for (the timer, the Extensions tab opening): only the enabled registries last checked over
   * an hour ago, never, or whose catalog expired. A failure is left out while the kept catalog still works.
   */
  async syncDue(signal?: AbortSignal): Promise<CatalogSyncResult[]> {
    const now = this.now()
    const due: ExtensionRegistryConfig[] = []
    for (const registry of await this.listRegistries()) {
      if (!registry.enabled) continue
      const cached = await this.getCached(registry.id)
      const age = cached ? now.getTime() - Date.parse(cached.verifiedAt) : Infinity
      // A clock set back makes a negative age: check then too.
      if (!cached || isCatalogExpired(cached.expiresAt, now) || !(age >= 0 && age < EXTENSION_CATALOG_FRESH_MS)) due.push(registry)
    }
    const results = await this.syncEach(due, signal)
    const usable = new Set((await this.allCached()).filter(({ cached }) => !isCatalogExpired(cached.expiresAt, now)).map(({ registry }) => registry.id))
    return results.filter((result) => result.ok || !usable.has(result.registryId))
  }

  /** Runs `syncDue` a little after start and every few hours from then on. Returns the stop, which also ends what is under way, icons included. */
  keepFresh(): () => void {
    const check = (): void => { void this.syncDue(this.ended.signal).catch(() => undefined) }
    let every: NodeJS.Timeout | undefined
    const first = setTimeout(() => {
      check()
      every = setInterval(check, EXTENSION_CATALOG_CHECK_EVERY_MS)
      every.unref()
    }, EXTENSION_CATALOG_FIRST_CHECK_MS)
    first.unref()
    return () => {
      this.ended.abort()
      this.calendarProof?.lifetime.abort()
      clearTimeout(first)
      clearInterval(every)
    }
  }

  private syncEach(registries: readonly ExtensionRegistryConfig[], signal?: AbortSignal): Promise<CatalogSyncResult[]> {
    return Promise.all(registries.map(async (registry): Promise<CatalogSyncResult> => {
      let running = this.syncing.get(registry.id)
      if (!running) {
        running = this.syncOne(registry, signal).finally(() => this.syncing.delete(registry.id))
        this.syncing.set(registry.id, running)
      }
      try {
        const cached = await running
        return { registryId: registry.id, ok: true, stale: isCatalogExpired(cached.expiresAt, this.now()), catalogVersion: cached.lastSeenCatalogVersion }
      } catch (error) {
        const code = (error as { code?: string }).code ?? 'sync_failed'
        return { registryId: registry.id, ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } }
      }
    }))
  }

  /** Verifies raw catalog bytes and their signature for `registry` and persists them. Exposed for tests and sideloads. */
  acceptCatalog(registry: ExtensionRegistryConfig, rawCatalog: Uint8Array, rawSignature: Uint8Array): Promise<CachedCatalog> {
    return this.withRegistryLock(registry.id, () => this.acceptCatalogLocked(registry, rawCatalog, rawSignature))
  }

  /** The read-watermark → verify → write of one catalog. Call only under `withRegistryLock(registry.id)`. */
  private async acceptCatalogLocked(registry: ExtensionRegistryConfig, rawCatalog: Uint8Array, rawSignature: Uint8Array): Promise<CachedCatalog> {
    rawCatalog = Buffer.from(rawCatalog)
    let envelope: unknown
    try {
      envelope = JSON.parse(Buffer.from(rawSignature).toString('utf8'))
    } catch {
      throw new ExtensionCatalogError('catalog_invalid', 'The registry signature file is not JSON.')
    }
    const { keyId } = verifyCatalogSignature(rawCatalog, envelope, registry.publicKeys)
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.from(rawCatalog).toString('utf8'))
    } catch {
      throw new ExtensionCatalogError('catalog_invalid', 'The registry catalog is not JSON.')
    }
    const validation = validateExtensionCatalog(parsed)
    if (!validation.ok) throw new ExtensionCatalogError('catalog_invalid', `The registry catalog is invalid: ${validation.errors.slice(0, 5).join('; ')}`)
    const catalog = validation.catalog
    if (catalog.registryId !== registry.id) {
      throw new ExtensionCatalogError('catalog_invalid', `The catalog belongs to registry '${catalog.registryId}', not '${registry.id}'.`)
    }
    const previous = await this.getCached(registry.id)
    const freshness = verifyCatalogFreshnessAndRevocations(catalog, previous?.lastSeenCatalogVersion, this.now())
    // Only a fresh response checked with the built-in key can establish a Group
    // offer. The JSON cache stores neither the original bytes nor their signature.
    let calendar: { target: ExtensionCatalogArtifact; digest: string } | undefined
    if (catalog.registryId === OFFICIAL_REGISTRY_ID) {
      const entry = catalog.extensions.find(e => e.id === GOOGLE_CALENDAR_ID && e.publisher === 'mousse')
      const release = entry?.versions.find(v => v.version === GOOGLE_CALENDAR_RELEASE && !v.yanked)
      const target = release?.targets.find(t => t.target === 'universal' && t.sha256 === GOOGLE_CALENDAR_ARCHIVE)
      if (registry.enabled && registry.official && !freshness.stale && target?.size === 7156 &&
          catalog.publishers.some(p => p.id === 'mousse' && p.trustTier === 'official') &&
          !isArtifactRevoked(catalog.revocations, { extensionId: GOOGLE_CALENDAR_ID, publisherId: 'mousse',
            version: GOOGLE_CALENDAR_RELEASE, sha256: GOOGLE_CALENDAR_ARCHIVE })) {
        try {
          verifyCatalogSignature(rawCatalog, envelope, OFFICIAL_REGISTRY_PUBLIC_KEYS)
          calendar = { target: structuredClone(target), digest: sha256HexSync(rawCatalog) }
        } catch { /* Development and custom keys never authorize a Group provider. */ }
      }
      const proof = this.calendarProof
      if (proof && !proof.lifetime.signal.aborted && calendar?.digest === proof.digest) {
        // A periodic refresh of the same signed bytes need not interrupt an owner action.
        calendar = undefined
      } else {
        this.calendarProof = undefined
        proof?.lifetime.abort()
      }
    }
    const next = this.asVouched(registry, {
      schemaVersion: 1,
      registryId: registry.id,
      lastSeenCatalogVersion: freshness.catalogVersion,
      verifiedAt: this.now().toISOString(),
      expiresAt: catalog.expiresAt,
      keyId,
      catalog
    })
    await writeJsonAtomic(this.cachePath(registry.id), next)
    this.cache.set(registry.id, next)
    if (calendar && !this.ended.signal.aborted) {
      const lifetime = new AbortController()
      const generated = Date.parse(catalog.generatedAt)
      const expires = Date.parse(catalog.expiresAt)
      const delay = expires - this.now().getTime()
      if (delay > 0 && generated <= this.now().getTime()) {
        const timer = setTimeout(() => lifetime.abort(), Math.min(delay, 2_147_483_647))
        timer.unref()
        lifetime.signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
        this.calendarProof = { ...calendar, generated, expires, lifetime }
      }
    }
    return next
  }

  private async syncOne(registry: ExtensionRegistryConfig, stop?: AbortSignal): Promise<CachedCatalog> {
    const signal = within(EXTENSION_CATALOG_SYNC_MAX_MS, stop)
    const catalogUrl = assertHttpsUrl(registry.catalogUrl)
    const signatureUrl = registry.signatureUrl ?? new URL('registry.sig.json', catalogUrl).toString()
    const [catalog, signature] = await Promise.all([
      this.fetchBytes(catalogUrl.toString(), { maxBytes: EXTENSION_CATALOG_MAX_BYTES, signal }),
      this.fetchBytes(assertHttpsUrl(signatureUrl).toString(), { maxBytes: EXTENSION_SIGNATURE_MAX_BYTES, signal })
    ])
    // The network stays outside the lock; the watermark read → verify → write is serialized per registry.
    const cached = await this.acceptCatalog(registry, catalog.bytes, signature.bytes)
    await this.onSynced?.()
    // Outside the registry lock: icons never touch the catalog's trust state.
    void chainLock(this.iconRounds, registry.id, async () => {
      if (await this.cacheIcons(registry.id, this.ended.signal) && !this.ended.signal.aborted) await this.onSynced?.()
    }).catch(() => undefined)
    return cached
  }

  /**
   * Runs `fn` while no catalog of `registryIds` can be accepted or removed, so a check of their cached revocations
   * and a commit made inside `fn` see one catalog version (the installer publishes a record here). Keep `fn` short.
   */
  withCatalogsSettled<T>(registryIds: readonly string[], fn: () => Promise<T>): Promise<T> {
    const ids = [...new Set(registryIds)].sort()
    const run = (index: number): Promise<T> => (index >= ids.length ? fn() : this.withRegistryLock(ids[index]!, () => run(index + 1)))
    return run(0)
  }

  /**
   * Caches every listing icon not cached yet (bounded, safe types only); failures leave that icon out. Only the icon
   * index is written, merged under its own lock, so a slow download cannot undo a newer catalog or another icon.
   * Returns whether any was new.
   */
  async cacheIcons(registryId: string, signal?: AbortSignal): Promise<boolean> {
    const cached = await this.getCached(registryId)
    if (!cached) return false
    const known = await this.readIconIndex(registryId)
    const fetched: Record<string, string> = {}
    for (const entry of cached.catalog.extensions) {
      if (!entry.iconUrl || known[entry.iconUrl] || fetched[entry.iconUrl]) continue
      const file = await this.cacheIcon(entry.iconUrl, signal).catch(() => undefined)
      if (file) fetched[entry.iconUrl] = file
    }
    if (Object.keys(fetched).length === 0) return false
    await this.withIconLock(registryId, async () => {
      this.iconIndexes.delete(registryId)
      const icons = { ...(await this.readIconIndex(registryId)), ...fetched }
      await mkdir(this.store.iconsDir, { recursive: true })
      await writeJsonAtomic(this.iconIndexPath(registryId), { schemaVersion: 1, icons } satisfies IconIndex)
      this.iconIndexes.set(registryId, icons)
    })
    return true
  }

  /** Downloads one icon into `catalog-cache/icons/<sha256>.<ext>`; returns the file name. */
  async cacheIcon(url: string, signal?: AbortSignal): Promise<string> {
    assertHttpsUrl(url)
    const fetched = await this.fetchBytes(url, { maxBytes: EXTENSION_ICON_MAX_BYTES, signal: within(EXTENSION_ICON_MAX_MS, signal) })
    const type = (fetched.contentType ?? '').split(';')[0]!.trim().toLowerCase()
    const ext = ICON_TYPES[type]
    if (!ext) throw new ExtensionCatalogError('catalog_invalid', `Icon type '${type}' is not allowed.`)
    if (!matchesMagic(ext, fetched.bytes)) throw new ExtensionCatalogError('catalog_invalid', 'Icon bytes do not match their type.')
    if (ext === 'svg' && !isSafeSvg(Buffer.from(fetched.bytes).toString('utf8'))) throw new ExtensionCatalogError('catalog_invalid', 'Icon SVG is not safe.')
    const file = `${sha256HexSync(fetched.bytes)}.${ext}`
    await mkdir(this.store.iconsDir, { recursive: true })
    await writeBytesAtomic(join(this.store.iconsDir, file), fetched.bytes)
    return file
  }

  /** The cached icon file of a listing, when there is one. */
  async iconPath(registryId: string, extensionId: string): Promise<string | undefined> {
    const cached = await this.getCached(registryId)
    const entry = cached?.catalog.extensions.find((row) => row.id === extensionId)
    const file = entry?.iconUrl ? (await this.readIconIndex(registryId))[entry.iconUrl] : undefined
    if (file && !/^[0-9a-f]{64}\.(png|webp|jpg|svg)$/.test(file)) return undefined
    if (!file) return undefined
    const path = join(this.store.iconsDir, file)
    return (await stat(path).catch(() => undefined))?.isFile() ? path : undefined
  }

  /** The cached icon of a listing as a validated `data:` URL, when cached. */
  async iconDataUrl(registryId: string, extensionId: string): Promise<string | undefined> {
    const path = await this.iconPath(registryId, extensionId)
    if (!path) return undefined
    const bytes = await readFile(path).catch(() => undefined)
    return bytes ? imageBytesToDataUrl(bytes, 'icon') : undefined
  }

  /** Downloads one raster preview screenshot into `catalog-cache/screenshots/<sha256>.<ext>`; returns the file name. */
  async cacheScreenshot(url: string, signal?: AbortSignal): Promise<string> {
    assertHttpsUrl(url)
    const fetched = await this.fetchBytes(url, { maxBytes: EXTENSION_SCREENSHOT_MAX_BYTES, signal })
    const type = (fetched.contentType ?? '').split(';')[0]!.trim().toLowerCase()
    const ext = SCREENSHOT_TYPES[type]
    if (!ext) throw new ExtensionCatalogError('catalog_invalid', `Screenshot type '${type}' is not allowed.`)
    if (!matchesMagic(ext, fetched.bytes)) throw new ExtensionCatalogError('catalog_invalid', 'Screenshot bytes do not match their type.')
    const file = `${sha256HexSync(fetched.bytes)}.${ext}`
    await mkdir(this.store.screenshotsDir, { recursive: true })
    await writeBytesAtomic(join(this.store.screenshotsDir, file), fetched.bytes)
    return file
  }

  /** Lazily caches and returns validated preview screenshots for a catalog listing. */
  async screenshotDataUrls(registryId: string, extensionId: string, signal?: AbortSignal): Promise<ExtensionPreviewScreenshot[]> {
    const cached = await this.getCached(registryId)
    const entry = cached?.catalog.extensions.find((row) => row.id === extensionId)
    const specs = entry?.screenshots ?? []
    if (specs.length === 0) return []
    const known = await this.readScreenshotIndex(registryId)
    const fetched: Record<string, string> = {}
    const results: ExtensionPreviewScreenshot[] = []
    for (const spec of specs) {
      let file: string | undefined = known[spec.url] ?? fetched[spec.url]
      const validFile = (name: string | undefined): boolean => Boolean(name && /^[0-9a-f]{64}\.(png|webp|jpg)$/.test(name))
      let path = validFile(file) ? join(this.store.screenshotsDir, file!) : undefined
      let bytes = path ? await readFile(path).catch(() => undefined) : undefined
      if (!bytes) {
        const downloaded = await this.cacheScreenshot(spec.url, signal).catch(() => undefined)
        if (downloaded && validFile(downloaded)) {
          file = downloaded
          fetched[spec.url] = downloaded
          path = join(this.store.screenshotsDir, downloaded)
          bytes = await readFile(path).catch(() => undefined)
        }
      }
      const dataUrl = bytes ? imageBytesToDataUrl(bytes, 'screenshot') : undefined
      if (dataUrl) results.push({ dataUrl, ...(spec.alt ? { alt: spec.alt } : {}) })
    }
    if (Object.keys(fetched).length > 0) {
      await this.withScreenshotLock(registryId, async () => {
        this.screenshotIndexes.delete(registryId)
        const icons = { ...(await this.readScreenshotIndex(registryId)), ...fetched }
        await mkdir(this.store.screenshotsDir, { recursive: true })
        await writeJsonAtomic(this.screenshotIndexPath(registryId), { schemaVersion: 1, icons } satisfies IconIndex)
        this.screenshotIndexes.set(registryId, icons)
      })
    }
    return results
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Listing and resolution
  // -------------------------------------------------------------------------------------------------------------------

  /**
   * The newest release this computer can install: not yanked, engine range satisfied, a target for this
   * platform. With `version`, exactly that release (yanked ones are refused).
   */
  resolveRelease(entry: ExtensionCatalogEntry, version?: string): { release: ExtensionCatalogVersion; artifact: ExtensionCatalogArtifact } | undefined {
    const candidates = entry.versions
      .filter((release) => (version ? release.version === version : true))
      .filter((release) => !release.yanked)
      .filter((release) => satisfiesEngineRange(this.mousseVersion, release.engines.mousse))
      .sort((a, b) => compareSemver(b.version, a.version))
    for (const release of candidates) {
      const target = resolveTargetPlatform(release.targets.map((artifact) => artifact.target), this.platform, this.arch)
      const artifact = target ? release.targets.find((row) => row.target === target) : undefined
      if (artifact) return { release, artifact }
    }
    return undefined
  }

  /** Finds the release `install`/`update` would use. Throws when the registry, extension or a fitting release is missing. */
  async findRelease(registryId: string, extensionId: string, version?: string): Promise<ResolvedRelease> {
    const registry = await this.getRegistry(registryId)
    const cached = await this.getCached(registryId)
    if (!cached) throw new ExtensionCatalogError('catalog_not_synced', `The ${registry.name} catalog has not been loaded yet.`)
    const entry = cached.catalog.extensions.find((row) => row.id === extensionId)
    if (!entry) throw new ExtensionCatalogError('extension_not_found', `${extensionId} is not in the ${registry.name} catalog.`)
    const publisher = cached.catalog.publishers.find((row) => row.id === entry.publisher)
    if (!publisher) throw new ExtensionCatalogError('catalog_invalid', `${extensionId} has no publisher record.`)
    const resolved = this.resolveRelease(entry, version)
    if (!resolved) {
      throw new ExtensionCatalogError('no_compatible_release', `No ${version ? `release ${version}` : 'release'} of ${extensionId} fits this computer and Mousse version.`)
    }
    return { registry, cached, entry, publisher, ...resolved }
  }

  /** Registries that claim `extensionId` in their cached catalogs (a sideload may not take such an id over silently). */
  async registriesClaiming(extensionId: string): Promise<string[]> {
    return (await this.allCached()).filter(({ cached }) => cached.catalog.extensions.some((row) => row.id === extensionId)).map(({ registry }) => registry.id)
  }

  /** Marketplace rows across enabled registries, filtered by `query`, 50 per page. */
  async list(request: ExtensionCatalogListRequest, installed: readonly InstalledExtensionRecord[] = []): Promise<ExtensionCatalogListResponse> {
    const now = this.now()
    const query = (request.query ?? '').trim().toLowerCase()
    const installedById = new Map(installed.map((record) => [record.extensionId, record]))
    const listings: ExtensionCatalogListing[] = []
    const staleRegistryIds: string[] = []
    for (const { registry, cached } of await this.allCached()) {
      if (request.registryId && registry.id !== request.registryId) continue
      if (isCatalogExpired(cached.expiresAt, now)) staleRegistryIds.push(registry.id)
      for (const entry of cached.catalog.extensions) {
        if (query && !matchesQuery(entry, query)) continue
        const publisher = cached.catalog.publishers.find((row) => row.id === entry.publisher)
        if (!publisher) continue
        const resolved = this.resolveRelease(entry)
        const revoked = resolved
          ? Boolean(isArtifactRevoked(cached.catalog.revocations, { extensionId: entry.id, version: resolved.release.version, sha256: resolved.artifact.sha256, publisherId: entry.publisher }))
          : Boolean(isArtifactRevoked(cached.catalog.revocations, { extensionId: entry.id, version: '', sha256: '', publisherId: entry.publisher }))
        const record = installedById.get(entry.id)
        listings.push({
          registryId: registry.id,
          entry,
          publisher,
          ...(resolved ? { resolved: { version: resolved.release.version, target: resolved.artifact.target, effectiveAuthority: resolved.artifact.effectiveAuthority } } : {}),
          ...(record ? { installedVersion: record.version } : {}),
          revoked
        })
      }
    }
    // Official first, then by trust and name, so a page is stable.
    const tier = { official: 0, verified: 1, community: 2 } as const
    listings.sort((a, b) =>
      Number(b.registryId === OFFICIAL_REGISTRY_ID) - Number(a.registryId === OFFICIAL_REGISTRY_ID)
      || tier[a.publisher.trustTier] - tier[b.publisher.trustTier]
      || a.entry.name.localeCompare(b.entry.name)
      || a.entry.id.localeCompare(b.entry.id))
    const start = decodeCursor(request.cursor)
    const page = listings.slice(start, start + PAGE_SIZE)
    // Attach locally cached logo data URLs to the current page (bounded, zero network calls).
    await Promise.all(
      page.map(async (listing) => {
        if (!listing.entry.iconUrl) return
        const iconDataUrl = await this.iconDataUrl(listing.registryId, listing.entry.id).catch(() => undefined)
        if (iconDataUrl) listing.iconDataUrl = iconDataUrl
      })
    )
    const next = start + PAGE_SIZE < listings.length ? String(start + PAGE_SIZE) : undefined
    return { listings: page, ...(next ? { nextCursor: next } : {}), staleRegistryIds }
  }
}

function matchesQuery(entry: ExtensionCatalogEntry, query: string): boolean {
  return [entry.id, entry.name, entry.summary, entry.publisher, ...(entry.categories ?? [])].some((field) => field.toLowerCase().includes(query))
}

function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0
  const value = Number(cursor)
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function matchesMagic(ext: string, bytes: Uint8Array): boolean {
  const b = Buffer.from(bytes)
  switch (ext) {
    case 'png': return b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    case 'jpg': return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
    case 'webp': return b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP'
    case 'svg': return true
    default: return false
  }
}

async function writeBytesAtomic(path: string, bytes: Uint8Array): Promise<void> {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  const handle = await open(temp, 'w', 0o644)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temp, path)
}

/** Promise-chain mutex keyed by `key`: `fn` starts after every earlier holder of the key settled. */
function chainLock<T>(locks: Map<string, Promise<unknown>>, key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  const run = previous.catch(() => undefined).then(fn)
  const tail = run.catch(() => undefined)
  locks.set(key, tail)
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key)
  })
  return run
}

/** Aborts after `ms`, or when `stop` does. */
function within(ms: number, stop?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(ms)
  return stop ? AbortSignal.any([stop, deadline]) : deadline
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return 'the registry'
  }
}
