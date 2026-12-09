/**
 * Signed extension catalogs: configured registries (the official one plus custom ones with pinned Ed25519 keys),
 * fetching and verifying `registry.json` + `registry.sig.json`, the one persisted cache per registry
 * (`catalog-cache/<registryHash>.json`, holding `lastSeenCatalogVersion`), local icon caching, marketplace listing and
 * release/target resolution. Design §3.1–3.2.
 */
import { mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  compareSemver,
  resolveTargetPlatform,
  satisfiesEngineRange,
  validateExtensionCatalog
} from '../../shared/extensions/manifest'
import type {
  ExtensionCatalog,
  ExtensionCatalogArtifact,
  ExtensionCatalogEntry,
  ExtensionCatalogListing,
  ExtensionCatalogListRequest,
  ExtensionCatalogListResponse,
  ExtensionCatalogPublisher,
  ExtensionCatalogVersion,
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
  parseEd25519PublicKey,
  sha256HexSync,
  verifyCatalogFreshnessAndRevocations,
  verifyCatalogSignature
} from './trust'

/** Largest `registry.json` accepted. */
export const EXTENSION_CATALOG_MAX_BYTES = 16 * 1024 * 1024
/** Largest `registry.sig.json` accepted. */
export const EXTENSION_SIGNATURE_MAX_BYTES = 8 * 1024
/** Largest catalog icon cached. */
export const EXTENSION_ICON_MAX_BYTES = 256 * 1024
const PAGE_SIZE = 50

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
  /** Catalog icon URL → cached file name under `catalog-cache/icons/`. */
  icons?: Record<string, string>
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
  /** Runs after a registry synced (the installer applies revocations to installed extensions here). */
  onSynced?: (registryIds: string[]) => Promise<void>
}

/** HTTPS-only GET with a byte cap that also holds for chunked bodies. Redirects must stay on `https:`. */
export const httpsBoundedFetch: BoundedFetch = async (url, { maxBytes, signal }) => {
  assertHttpsUrl(url)
  let response: Response
  try {
    response = await fetch(url, { redirect: 'follow', signal, headers: { accept: 'application/json, image/*;q=0.9, */*;q=0.1' } })
  } catch (error) {
    throw new ExtensionCatalogError('fetch_failed', `Could not reach ${new URL(url).host}: ${error instanceof Error ? error.message : String(error)}`)
  }
  assertHttpsUrl(response.url || url)
  if (!response.ok) throw new ExtensionCatalogError('fetch_failed', `${new URL(url).host} answered HTTP ${response.status}.`)
  const declared = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > maxBytes) throw new ExtensionCatalogError('too_large', `${url} is larger than ${maxBytes} bytes.`)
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
  return { bytes: Buffer.concat(chunks), contentType: response.headers.get('content-type') ?? undefined, url: response.url || url }
}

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
  private readonly onSynced?: (registryIds: string[]) => Promise<void>
  private readonly cache = new Map<string, CachedCatalog | null>()

  constructor(options: ExtensionCatalogServiceOptions) {
    this.store = options.store
    this.fetchBytes = options.fetch ?? httpsBoundedFetch
    this.now = options.now ?? (() => new Date())
    this.platform = options.platform ?? process.platform
    this.arch = options.arch ?? process.arch
    this.mousseVersion = options.mousseVersion
    this.official = options.officialRegistry ?? { ...OFFICIAL_REGISTRY_CONFIG, publicKeys: { ...OFFICIAL_REGISTRY_CONFIG.publicKeys } }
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
    await rm(this.cachePath(registryId), { force: true })
    this.cache.delete(registryId)
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Sync and cache
  // -------------------------------------------------------------------------------------------------------------------

  private cachePath(registryId: string): string {
    return join(this.store.catalogCacheDir, `${registryHash(registryId)}.json`)
  }

  async getCached(registryId: string): Promise<CachedCatalog | undefined> {
    if (this.cache.has(registryId)) return this.cache.get(registryId) ?? undefined
    const cached = await readJsonFile<CachedCatalog | null>(this.cachePath(registryId), null).catch(() => null)
    const valid = cached && cached.registryId === registryId && cached.catalog ? cached : null
    this.cache.set(registryId, valid)
    return valid ?? undefined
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
   * Fetches, verifies and caches the catalogs of one registry or every enabled one. A registry that fails keeps its
   * previous cache; others still sync.
   */
  async sync(registryId?: string, signal?: AbortSignal): Promise<CatalogSyncResult[]> {
    const registries = registryId ? [await this.getRegistry(registryId)] : (await this.listRegistries()).filter((row) => row.enabled)
    const results: CatalogSyncResult[] = []
    for (const registry of registries) {
      try {
        const cached = await this.syncOne(registry, signal)
        results.push({ registryId: registry.id, ok: true, stale: isCatalogExpired(cached.expiresAt, this.now()), catalogVersion: cached.lastSeenCatalogVersion })
      } catch (error) {
        const code = (error as { code?: string }).code ?? 'sync_failed'
        results.push({ registryId: registry.id, ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } })
      }
    }
    const synced = results.filter((result) => result.ok).map((result) => result.registryId)
    if (synced.length && this.onSynced) await this.onSynced(synced)
    return results
  }

  /** Verifies raw catalog bytes and their signature for `registry` and persists them. Exposed for tests and sideloads. */
  async acceptCatalog(registry: ExtensionRegistryConfig, rawCatalog: Uint8Array, rawSignature: Uint8Array): Promise<CachedCatalog> {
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
    const next: CachedCatalog = {
      schemaVersion: 1,
      registryId: registry.id,
      lastSeenCatalogVersion: freshness.catalogVersion,
      verifiedAt: this.now().toISOString(),
      expiresAt: catalog.expiresAt,
      keyId,
      catalog,
      ...(previous?.icons ? { icons: previous.icons } : {})
    }
    await writeJsonAtomic(this.cachePath(registry.id), next)
    this.cache.set(registry.id, next)
    return next
  }

  private async syncOne(registry: ExtensionRegistryConfig, signal?: AbortSignal): Promise<CachedCatalog> {
    const catalogUrl = assertHttpsUrl(registry.catalogUrl)
    const signatureUrl = registry.signatureUrl ?? new URL('registry.sig.json', catalogUrl).toString()
    const [catalog, signature] = await Promise.all([
      this.fetchBytes(catalogUrl.toString(), { maxBytes: EXTENSION_CATALOG_MAX_BYTES, signal }),
      this.fetchBytes(assertHttpsUrl(signatureUrl).toString(), { maxBytes: EXTENSION_SIGNATURE_MAX_BYTES, signal })
    ])
    const cached = await this.acceptCatalog(registry, catalog.bytes, signature.bytes)
    await this.cacheIcons(registry.id, signal).catch(() => undefined)
    return cached
  }

  /** Caches every listing icon not cached yet (bounded, safe types only); failures leave that icon out. */
  async cacheIcons(registryId: string, signal?: AbortSignal): Promise<void> {
    const cached = await this.getCached(registryId)
    if (!cached) return
    const icons = { ...(cached.icons ?? {}) }
    let changed = false
    for (const entry of cached.catalog.extensions) {
      if (!entry.iconUrl || icons[entry.iconUrl]) continue
      const file = await this.cacheIcon(entry.iconUrl, signal).catch(() => undefined)
      if (file) {
        icons[entry.iconUrl] = file
        changed = true
      }
    }
    if (!changed) return
    const next = { ...cached, icons }
    await writeJsonAtomic(this.cachePath(registryId), next)
    this.cache.set(registryId, next)
  }

  /** Downloads one icon into `catalog-cache/icons/<sha256>.<ext>`; returns the file name. */
  async cacheIcon(url: string, signal?: AbortSignal): Promise<string> {
    assertHttpsUrl(url)
    const fetched = await this.fetchBytes(url, { maxBytes: EXTENSION_ICON_MAX_BYTES, signal })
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
    const file = entry?.iconUrl ? cached?.icons?.[entry.iconUrl] : undefined
    if (!file) return undefined
    const path = join(this.store.iconsDir, file)
    return (await stat(path).catch(() => undefined))?.isFile() ? path : undefined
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
