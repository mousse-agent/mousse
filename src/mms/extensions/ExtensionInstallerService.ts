/**
 * Installs, updates, enables/disables, rolls back and uninstalls extensions (design §3.3, §4).
 *
 * Packages are verified before anything is extracted, unpacked into `staging/<uuid>/`, checked again, then moved into
 * the content-addressed `blobs/<sha256>/` (an existing verified blob of the same digest is reused). Every mutation of
 * one extension runs under its lock with `expectedGeneration`, in this order: fence the old generation → tear down its
 * live resources (MCP processes exit first) → verify the target → publish `generation + 1` atomically → reconcile
 * integrations → queue unreferenced blobs for deferred GC.
 *
 * Trust is checked twice: before any download or teardown, and again at publication while the relevant catalogs cannot
 * change (`ExtensionCatalogService.withCatalogsSettled`), so a revocation that lands mid-download is never activated.
 * Rollback targets are verified before the running generation is disturbed; a failed publication re-arms it.
 */
import { createWriteStream } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import yauzl from 'yauzl'
import {
  diffEffectiveAuthority,
  resolveCommandForTarget,
  satisfiesEngineRange,
  validateExtensionManifest
} from '../../shared/extensions/manifest'
import {
  EXTENSION_ARCHIVE_MAX_ENTRIES,
  EXTENSION_ARCHIVE_MAX_UNCOMPRESSED_BYTES,
  validateArchiveEntries,
  validateArchiveEntryPath
} from '../../shared/extensions/pathSafety'
import {
  EXTENSION_PLATFORM_TARGETS,
  type EffectiveAuthority,
  type ExtensionGenerationRef,
  type ExtensionInstallRequest,
  type ExtensionManifest,
  type ExtensionMutationResponse,
  type ExtensionPanelCommand,
  type ExtensionPlatformTarget,
  type ExtensionRollbackRequest,
  type ExtensionSetEnabledRequest,
  type ExtensionsChangedEventData,
  type ExtensionUninstallRequest,
  type ExtensionUpdateRequest,
  type InstalledExtensionRecord
} from '../../shared/extensions/types'
import {
  fetchWithCheckedRedirects,
  isLoopbackHttpUrl,
  readPackageImageDataUrl,
  type ExtensionCatalogService,
  type HttpsBoundedFetchOptions,
  type ResolvedRelease
} from './ExtensionCatalogService'
import { assertExtensionId, writeJsonAtomic, type ExtensionStateStore } from './ExtensionStateStore'
import { assertCatalogUsableForInstall, canonicalJson, isArtifactRevoked, sha256Hex } from './trust'

export const MANIFEST_FILE = 'mousse-extension.json'
const MANIFEST_MAX_BYTES = 1024 * 1024
const EXTENSION_ROOT_PREFIX = '${extensionRoot}/'

export type ExtensionInstallErrorCode =
  | 'already_installed'
  | 'not_installed'
  | 'invalid_package'
  | 'unsafe_archive'
  | 'invalid_manifest'
  | 'manifest_mismatch'
  | 'authority_mismatch'
  | 'size_mismatch'
  | 'digest_mismatch'
  | 'digest_conflict'
  | 'engine_unsupported'
  | 'unsupported_platform'
  | 'id_claimed_by_registry'
  | 'revoked'
  | 'no_update'
  | 'no_rollback'
  | 'blob_corrupt'
  | 'download_failed'

export class ExtensionInstallError extends Error {
  constructor(readonly code: ExtensionInstallErrorCode, message: string) {
    super(message)
    this.name = 'ExtensionInstallError'
  }
}

export type TeardownReason = Extract<ExtensionPanelCommand, { kind: 'teardown' }>['reason']

/** Streams an artifact's bytes. The default is an HTTPS `fetch` that refuses to leave `https:`. */
export type ArtifactDownloader = (url: string, options: { signal?: AbortSignal }) => Promise<AsyncIterable<Uint8Array>>

export interface ExtensionInstallerOptions {
  store: ExtensionStateStore
  catalog: ExtensionCatalogService
  mousseVersion: string
  platform?: string
  arch?: string
  now?: () => Date
  download?: ArtifactDownloader
  /** Stops an extension's live resources (MCP processes, leases, panels) and resolves once they are gone. */
  teardown?: (extensionId: string, reason: TeardownReason, generation: number) => Promise<void>
  /** Refreshes skills/MCP/relay and tells clients (`extensions.changed`). */
  reconcile?: (reason: ExtensionsChangedEventData['reason'], extensionIds: string[]) => Promise<void>
  /** Deletes the extension's secrets (`ext.<id>.<slot>`) when an uninstall removes its data. */
  deleteSecrets?: (extensionId: string) => void
  /** Deletes the extension's persisted panel sessions (`sessions/`) when an uninstall removes its data. */
  deleteSessions?: (extensionId: string) => Promise<void>
  /** Takes the extension out of every bot's access when an uninstall removes its data. */
  forgetInBots?: (extensionId: string) => void
  /** Clears persisted search availability state when an uninstall removes its data. */
  forgetSearchState?: (extensionId: string) => Promise<void>
  /** Notifies search routing that an extension was uninstalled so active selection moves to the free default. */
  onUninstalled?: (extensionId: string) => Promise<void>
}

/** A sideload request; `expectedSha256` binds the install to the archive digest the user reviewed. */
type LocalInstallRequest = Extract<ExtensionInstallRequest, { source: 'local' }> & { expectedSha256?: string }

/** What `inspectLocalPackage` reports so the UI can show the permission review before installing. */
export interface InspectedPackage {
  kind: 'zip' | 'folder'
  manifest: ExtensionManifest
  effectiveAuthority: EffectiveAuthority
  ignoredContributions: string[]
  /** Archive bytes digest (zip) or content tree digest (folder). */
  sha256: string
  target: ExtensionPlatformTarget
  /** Registries whose catalogs list this id: installing needs `developerOverride`. */
  claimedByRegistries: string[]
  /** Validated logo data URL read from the local package when present. */
  iconDataUrl?: string
}

interface ArchiveEntryInfo {
  path: string
  isDirectory: boolean
  size: number
}

const RUNNING: ReadonlySet<InstalledExtensionRecord['status']> = new Set(['ready', 'update-pending-approval'])

export function isRecordRunning(record: InstalledExtensionRecord | undefined): boolean {
  return Boolean(record && RUNNING.has(record.status))
}

function sameAuthority(a: EffectiveAuthority | undefined, b: EffectiveAuthority | undefined): boolean {
  return Boolean(a && b) && canonicalJson(a) === canonicalJson(b)
}

/**
 * HTTPS download. Redirects are followed one hop at a time and every `Location` must be `https:` (without credentials)
 * before it is requested, at most 5 hops; refused and redirect bodies are cancelled.
 */
export function createHttpsArtifactDownloader(options: HttpsBoundedFetchOptions = {}): ArtifactDownloader {
  const check = (url: URL): URL => {
    if (url.username || url.password) throw new ExtensionInstallError('download_failed', 'Package URLs may not carry credentials.')
    if (url.protocol === 'https:' || (options.allowLoopbackHttp && isLoopbackHttpUrl(url))) return url
    throw new ExtensionInstallError('download_failed', 'Packages download only over https:.')
  }
  return async (url, { signal }) => {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new ExtensionInstallError('download_failed', 'The package URL is not valid.')
    }
    const response = await fetchWithCheckedRedirects(
      parsed.toString(),
      { signal },
      check,
      () => new ExtensionInstallError('download_failed', 'The package download redirected too many times.'),
      options.fetchImpl
    )
    try {
      if (response.url) check(new URL(response.url))
      if (!response.ok || !response.body) throw new ExtensionInstallError('download_failed', `The package download answered HTTP ${response.status}.`)
    } catch (error) {
      await response.body?.cancel().catch(() => undefined)
      throw error
    }
    return response.body as unknown as AsyncIterable<Uint8Array>
  }
}

export const httpsArtifactDownloader: ArtifactDownloader = createHttpsArtifactDownloader()

export class ExtensionInstallerService {
  private readonly store: ExtensionStateStore
  private readonly catalog: ExtensionCatalogService
  private readonly mousseVersion: string
  private readonly platform: string
  private readonly arch: string
  private readonly now: () => Date
  private readonly download: ArtifactDownloader
  private readonly hooks: Pick<
    ExtensionInstallerOptions,
    'teardown' | 'reconcile' | 'deleteSecrets' | 'deleteSessions' | 'forgetInBots' | 'forgetSearchState' | 'onUninstalled'
  >
  /** extensionId → the generation allowed to serve. Absent: fenced (nothing of it may start or answer). */
  private readonly activeGenerations = new Map<string, number>()
  private readonly generationSignals = new Map<string, AbortController>()

  /** A temporary fence also ends consumers, even if a failed update re-arms the same generation. */
  generationLifetime(extensionId: string, generation: number): AbortSignal | undefined {
    if (!this.isGenerationActive(extensionId, generation)) return
    let controller = this.generationSignals.get(extensionId)
    if (!controller) {
      controller = new AbortController()
      this.generationSignals.set(extensionId, controller)
    }
    return controller.signal
  }

  private endGeneration(extensionId: string) {
    const controller = this.generationSignals.get(extensionId)
    this.generationSignals.delete(extensionId)
    controller?.abort()
  }

  constructor(options: ExtensionInstallerOptions) {
    this.store = options.store
    this.catalog = options.catalog
    this.mousseVersion = options.mousseVersion
    this.platform = options.platform ?? process.platform
    this.arch = options.arch ?? process.arch
    this.now = options.now ?? (() => new Date())
    this.download = options.download ?? httpsArtifactDownloader
    this.hooks = {
      teardown: options.teardown,
      reconcile: options.reconcile,
      deleteSecrets: options.deleteSecrets,
      deleteSessions: options.deleteSessions,
      forgetInBots: options.forgetInBots,
      forgetSearchState: options.forgetSearchState,
      onUninstalled: options.onUninstalled
    }
  }

  /** `<platform>-<arch>` of this computer when it is a known target. */
  get runtimeTarget(): ExtensionPlatformTarget | undefined {
    const exact = `${this.platform}-${this.arch}` as ExtensionPlatformTarget
    return exact !== 'universal' && EXTENSION_PLATFORM_TARGETS.includes(exact) ? exact : undefined
  }

  /** Loads state, re-applies cached revocations, arms running generations and retries pending blob GC. */
  async startup(): Promise<void> {
    await this.store.init()
    for (const record of this.store.listInstalled()) {
      if (isRecordRunning(record)) this.activeGenerations.set(record.extensionId, record.generation)
    }
    await this.applyRevocations().catch(() => undefined)
    await this.store.flushBlobGc().catch(() => undefined)
  }

  /** Whether `generation` of the extension may serve now (MCP dispatch, skill reads, panel attachments). */
  isGenerationActive(extensionId: string, generation: number): boolean {
    return this.activeGenerations.get(extensionId) === generation
  }

  activeGeneration(extensionId: string): number | undefined {
    return this.activeGenerations.get(extensionId)
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Inspect
  // -------------------------------------------------------------------------------------------------------------------

  /** Validates a local `.mousse-ext` or unpacked folder without installing it. */
  async inspectLocalPackage(localPath: string): Promise<InspectedPackage> {
    const info = await stat(localPath).catch(() => undefined)
    if (!info) throw new ExtensionInstallError('invalid_package', 'The package was not found.')
    const kind = info.isDirectory() ? 'folder' : 'zip'
    const { manifestBytes, sha256 } = kind === 'zip' ? await this.readZipPackage(localPath) : await this.readFolderPackage(localPath)
    const described = await this.describePackage(kind, manifestBytes, sha256)
    if (kind === 'folder' && described.manifest.icon) {
      const iconDataUrl = await readPackageImageDataUrl(localPath, described.manifest.icon, 'icon').catch(() => undefined)
      if (iconDataUrl) described.iconDataUrl = iconDataUrl
    }
    return described
  }

  private async describePackage(kind: InspectedPackage['kind'], manifestBytes: Buffer, sha256: string): Promise<InspectedPackage> {
    const validated = this.validateManifestBytes(manifestBytes)
    const target = this.localTarget(validated.manifest)
    return {
      kind,
      manifest: validated.manifest,
      effectiveAuthority: validated.authority,
      ignoredContributions: validated.ignoredContributions,
      sha256,
      target,
      claimedByRegistries: await this.catalog.registriesClaiming(validated.manifest.id)
    }
  }

  private validateManifestBytes(bytes: Buffer): Extract<ReturnType<typeof validateExtensionManifest>, { ok: true }> {
    let parsed: unknown
    try {
      parsed = JSON.parse(bytes.toString('utf8'))
    } catch {
      throw new ExtensionInstallError('invalid_manifest', `${MANIFEST_FILE} is not valid JSON.`)
    }
    const validated = validateExtensionManifest(parsed)
    if (!validated.ok) throw new ExtensionInstallError('invalid_manifest', `${MANIFEST_FILE} is invalid: ${validated.errors.slice(0, 5).join('; ')}`)
    if (!satisfiesEngineRange(this.mousseVersion, validated.manifest.engines.mousse)) {
      throw new ExtensionInstallError('engine_unsupported', `${validated.manifest.id} needs Mousse ${validated.manifest.engines.mousse}; this is ${this.mousseVersion}.`)
    }
    return validated
  }

  /** A sideload's target: this computer's exact target when a command map names it, else `universal`. */
  private localTarget(manifest: ExtensionManifest): ExtensionPlatformTarget {
    const maps = (manifest.contributes?.mcpServers ?? []).flatMap((server) => (server.transport === 'stdio' && typeof server.command !== 'string' ? [server.command] : []))
    if (maps.length === 0) return 'universal'
    const runtime = this.runtimeTarget
    if (runtime && maps.every((map) => map[runtime])) return runtime
    if (maps.every((map) => (runtime && map[runtime]) || map.universal)) return 'universal'
    throw new ExtensionInstallError('unsupported_platform', `${manifest.id} has no build for ${this.platform}-${this.arch}.`)
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Install
  // -------------------------------------------------------------------------------------------------------------------

  async install(request: ExtensionInstallRequest, signal?: AbortSignal): Promise<ExtensionMutationResponse> {
    return request.source === 'registry' ? this.installFromRegistry(request, signal) : this.installLocal(request)
  }

  private async installFromRegistry(request: Extract<ExtensionInstallRequest, { source: 'registry' }>, signal?: AbortSignal): Promise<ExtensionMutationResponse> {
    assertExtensionId(request.extensionId)
    await this.store.init()
    if (this.store.getInstalled(request.extensionId)) {
      throw new ExtensionInstallError('already_installed', `${request.extensionId} is already installed; update it instead.`)
    }
    const resolved = await this.catalog.findRelease(request.registryId, request.extensionId, request.version)
    this.assertReleaseInstallable(resolved)
    if (!sameAuthority(resolved.artifact.effectiveAuthority, request.approvedAuthority)) {
      throw new ExtensionInstallError('authority_mismatch', 'The package asks for different access than you approved. Review it again.')
    }
    const { manifest, ignoredContributions } = await this.fetchVerifyAndMaterialize(resolved, signal)
    return this.store.withExtensionLock(request.extensionId, 0, async () => {
      const now = this.now().toISOString()
      const record: InstalledExtensionRecord = {
        extensionId: manifest.id,
        version: manifest.version,
        generation: 1,
        status: 'ready',
        source: { kind: 'registry', registryId: resolved.registry.id },
        trustTier: resolved.publisher.trustTier,
        target: resolved.artifact.target,
        sha256: resolved.artifact.sha256,
        manifest,
        ignoredContributions,
        approvedAuthority: resolved.artifact.effectiveAuthority,
        threadPolicy: this.keptThreadPolicy(manifest.id),
        autoUpdate: true,
        installedAt: now,
        updatedAt: now
      }
      await this.publishIfNotRevoked(record, record)
      this.activeGenerations.set(record.extensionId, record.generation)
      await this.hooks.reconcile?.('installed', [record.extensionId])
      return { record, generation: record.generation }
    })
  }

  private assertReleaseInstallable(resolved: ResolvedRelease): void {
    assertCatalogUsableForInstall(resolved.cached.expiresAt, this.now(), resolved.registry.name)
    const revoked = isArtifactRevoked(resolved.cached.catalog.revocations, {
      extensionId: resolved.entry.id,
      version: resolved.release.version,
      sha256: resolved.artifact.sha256,
      publisherId: resolved.entry.publisher
    })
    if (revoked) throw new ExtensionInstallError('revoked', `${resolved.entry.id} ${resolved.release.version} was revoked: ${revoked.reason}`)
    // The same version must always be the same bytes. An update still waiting never ran: its replacement is asked about anew.
    for (const record of this.store.listInstalled()) {
      for (const ref of [record, record.rollback]) {
        if (record.extensionId === resolved.entry.id && ref && ref.version === resolved.release.version && ref.target === resolved.artifact.target && ref.sha256 !== resolved.artifact.sha256) {
          throw new ExtensionInstallError('digest_conflict', `${resolved.entry.id} ${resolved.release.version} was already installed with different contents.`)
        }
      }
    }
  }

  /**
   * Downloads the artifact into staging (exact size and SHA-256 enforced while streaming), checks the archive and its
   * manifest against the catalog entry, then materializes `blobs/<sha256>/`.
   */
  private async fetchVerifyAndMaterialize(resolved: ResolvedRelease, signal?: AbortSignal): Promise<{ manifest: ExtensionManifest; ignoredContributions: string[] }> {
    await this.store.init()
    const staging = this.store.newStagingDir()
    await mkdir(staging, { recursive: true })
    const archive = join(staging, 'package.mousse-ext')
    try {
      await this.downloadVerified(resolved.artifact.url, resolved.artifact.size, resolved.artifact.sha256, archive, signal)
      const { manifestBytes, entries } = await this.readZipPackage(archive)
      const validated = this.validateManifestBytes(manifestBytes)
      const manifest = validated.manifest
      if (manifest.id !== resolved.entry.id || manifest.version !== resolved.release.version || manifest.publisher !== resolved.entry.publisher) {
        throw new ExtensionInstallError('manifest_mismatch', 'The package manifest does not match its catalog entry (id, version or publisher).')
      }
      if (manifest.engines.mousse !== resolved.release.engines.mousse) {
        throw new ExtensionInstallError('manifest_mismatch', 'The package manifest declares a different Mousse engine range than its catalog entry.')
      }
      if (!sameAuthority(validated.authority, resolved.artifact.effectiveAuthority)) {
        throw new ExtensionInstallError('manifest_mismatch', 'The package asks for different access than its catalog entry shows.')
      }
      await this.materializeBlob(resolved.artifact.sha256, manifest, resolved.artifact.target, async (dest) => this.extractZip(archive, dest, entries))
      return { manifest, ignoredContributions: validated.ignoredContributions }
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private async downloadVerified(url: string, size: number, sha256: string, dest: string, signal?: AbortSignal): Promise<void> {
    let body: AsyncIterable<Uint8Array>
    try {
      body = await this.download(url, { signal })
    } catch (error) {
      if (error instanceof ExtensionInstallError) throw error
      throw new ExtensionInstallError('download_failed', `The package could not be downloaded: ${error instanceof Error ? error.message : String(error)}`)
    }
    const { createHash } = await import('node:crypto')
    const hash = createHash('sha256')
    let total = 0
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        total += chunk.length
        if (total > size) return callback(new ExtensionInstallError('size_mismatch', 'The package is larger than its catalog entry says.'))
        hash.update(chunk)
        callback(null, chunk)
      }
    })
    await pipeline(body, meter, createWriteStream(dest, { flags: 'wx', mode: 0o600 }), { signal })
    if (total !== size) throw new ExtensionInstallError('size_mismatch', `The package is ${total} bytes; its catalog entry says ${size}.`)
    const actual = hash.digest('hex')
    if (actual !== sha256) throw new ExtensionInstallError('digest_mismatch', 'The package SHA-256 does not match its catalog entry.')
  }

  /**
   * Sideload. A ZIP is copied once into private `staging/<uuid>/archive.zip`; that snapshot alone is inspected, hashed,
   * authorized, checked against every catalog's revocations and extracted, so changing the user's file meanwhile cannot
   * swap the bytes that get published. A folder (developer mode) is copied and its tree digest re-checked.
   */
  private async installLocal(request: LocalInstallRequest): Promise<ExtensionMutationResponse> {
    await this.store.init()
    const info = await stat(request.path).catch(() => undefined)
    if (!info) throw new ExtensionInstallError('invalid_package', 'The package was not found.')
    if (!info.isDirectory() && !info.isFile()) throw new ExtensionInstallError('invalid_package', 'The package is not a file or folder.')
    const staging = this.store.newStagingDir()
    await mkdir(staging, { recursive: true, mode: 0o700 })
    try {
      let inspected: InspectedPackage
      let fill: (dest: string) => Promise<void>
      if (info.isDirectory()) {
        inspected = await this.inspectLocalPackage(request.path)
        fill = async (dest) => {
          await this.copyFolder(request.path, dest)
          const digest = await treeDigest(dest)
          if (digest !== inspected.sha256) throw new ExtensionInstallError('digest_mismatch', 'The folder changed while it was being installed.')
        }
      } else {
        const archive = join(staging, 'archive.zip')
        await copyFile(request.path, archive, (await import('node:fs')).constants.COPYFILE_EXCL)
        await chmod(archive, 0o600).catch(() => undefined)
        const { manifestBytes, sha256, entries } = await this.readZipPackage(archive)
        inspected = await this.describePackage('zip', manifestBytes, sha256)
        fill = async (dest) => this.extractZip(archive, dest, entries)
      }
      const manifest = inspected.manifest
      if (request.expectedSha256 !== undefined && request.expectedSha256.toLowerCase() !== inspected.sha256) {
        throw new ExtensionInstallError('digest_mismatch', 'The package changed since you reviewed it. Review it again.')
      }
      if (inspected.claimedByRegistries.length > 0 && request.developerOverride !== true) {
        throw new ExtensionInstallError('id_claimed_by_registry', `${manifest.id} belongs to a registry (${inspected.claimedByRegistries.join(', ')}). Confirm the developer override to replace it locally.`)
      }
      if (!sameAuthority(inspected.effectiveAuthority, request.approvedAuthority)) {
        throw new ExtensionInstallError('authority_mismatch', 'The package asks for different access than you approved. Review it again.')
      }
      const existing = this.store.getInstalled(manifest.id)
      if (existing && existing.source.kind !== 'local') {
        throw new ExtensionInstallError('already_installed', `${manifest.id} is installed from a registry. Uninstall it before sideloading.`)
      }
      const source: InstalledExtensionRecord['source'] = { kind: 'local', path: request.path, ...(request.developerOverride ? { developerOverride: true } : {}) }
      const subject = { extensionId: manifest.id, version: manifest.version, sha256: inspected.sha256, publisherId: manifest.publisher }
      const early = await this.revocationForSubject(source, subject)
      if (early) throw new ExtensionInstallError('revoked', `${manifest.id} ${manifest.version} was revoked: ${early.reason}`)
      await this.materializeBlob(inspected.sha256, manifest, inspected.target, fill)
      return await this.store.withExtensionLock(manifest.id, existing?.generation ?? 0, async (current) => {
        const now = this.now().toISOString()
        const generation = (current?.generation ?? 0) + 1
        const record: InstalledExtensionRecord = {
          extensionId: manifest.id,
          version: manifest.version,
          generation,
          status: current?.status === 'disabled' ? 'disabled' : 'ready',
          source,
          trustTier: 'local',
          target: inspected.target,
          sha256: inspected.sha256,
          manifest,
          ignoredContributions: inspected.ignoredContributions,
          approvedAuthority: inspected.effectiveAuthority,
          threadPolicy: current?.threadPolicy ?? this.keptThreadPolicy(manifest.id),
          autoUpdate: false,
          installedAt: current?.installedAt ?? now,
          updatedAt: now,
          ...(current && current.sha256 !== inspected.sha256 ? { rollback: refOf(current) } : current?.rollback ? { rollback: current.rollback } : {})
        }
        const wasRunning = Boolean(current && isRecordRunning(current))
        if (current && wasRunning) await this.fenceAndTeardown(current, 'updated')
        try {
          await this.publishIfNotRevoked(record, record)
        } catch (error) {
          if (current && wasRunning) this.activeGenerations.set(current.extensionId, current.generation)
          throw error
        }
        if (isRecordRunning(record)) this.activeGenerations.set(record.extensionId, generation)
        await this.hooks.reconcile?.(current ? 'updated' : 'installed', [record.extensionId])
        await this.collectGarbage(current, record)
        return { record, generation }
      })
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Update, enable, rollback, uninstall
  // -------------------------------------------------------------------------------------------------------------------

  /**
   * Updates to the newest compatible release, or applies an update that waits for approval. An update that widens
   * effective authority without a matching `approvedAuthority` is not installed: the record moves to
   * `update-pending-approval` with the diff and the current generation keeps running.
   */
  async update(request: ExtensionUpdateRequest, signal?: AbortSignal): Promise<ExtensionMutationResponse> {
    const current = this.requireRecord(request.extensionId)
    if (current.source.kind !== 'registry') throw new ExtensionInstallError('no_update', 'A local package is updated by installing the new package.')
    if (current.status === 'revoked') throw new ExtensionInstallError('revoked', `${current.extensionId} was revoked and cannot be updated.`)

    // Approving an update that is already downloaded and waiting.
    // R18: when the caller binds approval to a reviewed `expectedSha256`, never fall through to installing a newer release.
    if (request.expectedSha256 !== undefined) {
      const pending = current.pendingUpdate
      if (!pending || pending.sha256 !== request.expectedSha256) {
        throw new ExtensionInstallError('digest_conflict', 'A different update is waiting now. Review the new update before installing.')
      }
      if (!request.approvedAuthority || !sameAuthority(pending.approvedAuthority, request.approvedAuthority)) {
        throw new ExtensionInstallError('authority_mismatch', 'The waiting update asks for different access than you approved. Review it again.')
      }
      const resolved = await this.catalog.findRelease(current.source.registryId, current.extensionId, pending.version)
      this.assertReleaseInstallable(resolved)
      if (resolved.artifact.sha256 !== pending.sha256) throw new ExtensionInstallError('digest_conflict', 'The waiting update no longer matches the catalog. Check for updates again.')
      return this.switchGeneration(request.extensionId, request.expectedGeneration, 'updated', async (locked) => {
        if (!locked.pendingUpdate || locked.pendingUpdate.sha256 !== pending.sha256 || !sameAuthority(locked.pendingUpdate.approvedAuthority, pending.approvedAuthority)) {
          throw new ExtensionInstallError('digest_conflict', 'A different update is waiting now. Review the new update before installing.')
        }
        const manifest = await this.verifyBlob(pending.sha256, locked.extensionId, pending.version)
        return { ref: pending, manifest }
      })
    }

    if (current.pendingUpdate && request.approvedAuthority && sameAuthority(current.pendingUpdate.approvedAuthority, request.approvedAuthority)) {
      const pending = current.pendingUpdate
      const resolved = await this.catalog.findRelease(current.source.registryId, current.extensionId, pending.version)
      this.assertReleaseInstallable(resolved)
      if (resolved.artifact.sha256 !== pending.sha256) throw new ExtensionInstallError('digest_conflict', 'The waiting update no longer matches the catalog. Check for updates again.')
      return this.switchGeneration(request.extensionId, request.expectedGeneration, 'updated', async (locked) => {
        if (!locked.pendingUpdate || locked.pendingUpdate.sha256 !== pending.sha256 || !sameAuthority(locked.pendingUpdate.approvedAuthority, pending.approvedAuthority)) {
          throw new ExtensionInstallError('digest_conflict', 'A different update is waiting now. Review the new update before installing.')
        }
        const manifest = await this.verifyBlob(pending.sha256, locked.extensionId, pending.version)
        return { ref: pending, manifest }
      })
    }

    const resolved = await this.catalog.findRelease(current.source.registryId, current.extensionId)
    if (resolved.release.version === current.version && resolved.artifact.sha256 === current.sha256) {
      throw new ExtensionInstallError('no_update', `${current.extensionId} is up to date.`)
    }
    this.assertReleaseInstallable(resolved)
    const { manifest, ignoredContributions } = await this.fetchVerifyAndMaterialize(resolved, signal)
    const ref: ExtensionGenerationRef = { version: manifest.version, target: resolved.artifact.target, sha256: resolved.artifact.sha256, approvedAuthority: resolved.artifact.effectiveAuthority }
    const authorityDiff = diffEffectiveAuthority(current.approvedAuthority, ref.approvedAuthority)
    if (authorityDiff.widened && !sameAuthority(request.approvedAuthority, ref.approvedAuthority)) {
      return this.store.withExtensionLock(request.extensionId, request.expectedGeneration, async (locked) => {
        if (!locked) throw new ExtensionInstallError('not_installed', `${request.extensionId} is not installed.`)
        // The current version keeps running unchanged, so its generation (and every lease attached to it) stays valid.
        const record: InstalledExtensionRecord = {
          ...locked,
          status: locked.status === 'disabled' || locked.status === 'failed' ? locked.status : 'update-pending-approval',
          autoUpdate: false,
          pendingUpdate: { ...ref, authorityDiff },
          updatedAt: this.now().toISOString()
        }
        await this.publishIfNotRevoked(record, ref)
        await this.hooks.reconcile?.('updated', [record.extensionId])
        await this.collectGarbage(locked, record)
        return { record, generation: record.generation }
      })
    }
    return this.switchGeneration(request.extensionId, request.expectedGeneration, 'updated', async () => ({ ref, manifest, ignoredContributions }))
  }

  async setEnabled(request: ExtensionSetEnabledRequest): Promise<ExtensionMutationResponse> {
    return this.store.withExtensionLock(request.extensionId, request.expectedGeneration, async (current) => {
      if (!current) throw new ExtensionInstallError('not_installed', `${request.extensionId} is not installed.`)
      if (request.enabled) {
        if (current.status === 'revoked') throw new ExtensionInstallError('revoked', `${current.extensionId} was revoked: ${current.revocation?.reason ?? 'no reason given'}`)
        if (isRecordRunning(current)) return { record: current, generation: current.generation }
        await this.assertNotRevoked(current, current)
        await this.verifyBlob(current.sha256, current.extensionId, current.version)
      } else if (isRecordRunning(current)) {
        await this.fenceAndTeardown(current, 'disabled')
      } else if (current.status !== 'failed') {
        return { record: current, generation: current.generation }
      }
      const record: InstalledExtensionRecord = {
        ...current,
        generation: current.generation + 1,
        status: request.enabled ? (current.pendingUpdate ? 'update-pending-approval' : 'ready') : 'disabled',
        updatedAt: this.now().toISOString()
      }
      delete record.failure
      await this.store.publishRecord(record.extensionId, record)
      if (isRecordRunning(record)) this.activeGenerations.set(record.extensionId, record.generation)
      await this.hooks.reconcile?.(request.enabled ? 'enabled' : 'disabled', [record.extensionId])
      return { record, generation: record.generation }
    })
  }

  /**
   * Fences a running extension whose local runtime repeatedly crashed, tears down its remaining resources and records
   * `status: 'failed'` so the user sees the error and can turn it back on to retry. Ignores stale generations.
   */
  async markFailed(
    extensionId: string,
    expectedGeneration: number,
    failure: { code: string; message: string }
  ): Promise<ExtensionMutationResponse | undefined> {
    assertExtensionId(extensionId)
    return this.store.withExtensionLock(extensionId, undefined, async (current) => {
      if (!current || current.generation !== expectedGeneration || !isRecordRunning(current)) return undefined
      const record: InstalledExtensionRecord = {
        ...current,
        generation: current.generation + 1,
        status: 'failed',
        failure: { code: failure.code, message: failure.message },
        updatedAt: this.now().toISOString()
      }
      try {
        await this.fenceAndTeardown(current, 'failed')
        await this.store.publishRecord(record.extensionId, record)
      } catch (error) {
        if (isRecordRunning(current)) this.activeGenerations.set(current.extensionId, current.generation)
        throw error
      }
      await this.hooks.reconcile?.('failed', [record.extensionId])
      return { record, generation: record.generation }
    })
  }

  /** Where the extension is on for threads. Bots are never decided here (`BotManifest.extensions`). */
  async setThreadPolicy(extensionId: string, threadPolicy: InstalledExtensionRecord['threadPolicy'], expectedGeneration?: number): Promise<ExtensionMutationResponse> {
    return this.store.withExtensionLock(extensionId, expectedGeneration, async (current) => {
      if (!current) throw new ExtensionInstallError('not_installed', `${extensionId} is not installed.`)
      if (current.threadPolicy === threadPolicy) return { record: current, generation: current.generation }
      const record: InstalledExtensionRecord = { ...current, generation: current.generation + 1, threadPolicy, updatedAt: this.now().toISOString() }
      await this.store.publishRecord(record.extensionId, record)
      if (this.activeGenerations.get(extensionId) === current.generation) {
        this.activeGenerations.set(extensionId, record.generation)
        this.endGeneration(extensionId)
      }
      await this.hooks.reconcile?.('connections', [extensionId])
      return { record, generation: record.generation }
    })
  }

  /** Switches back to the stored rollback generation after re-verifying its blob digest and revocation status. */
  async rollback(request: ExtensionRollbackRequest): Promise<ExtensionMutationResponse> {
    const current = this.requireRecord(request.extensionId)
    const target = current.rollback
    if (!target) throw new ExtensionInstallError('no_rollback', `${current.extensionId} has no earlier version to go back to.`)
    return this.switchGeneration(request.extensionId, request.expectedGeneration, 'rolled-back', async (locked) => {
      const ref = locked.rollback
      if (!ref) throw new ExtensionInstallError('no_rollback', `${locked.extensionId} has no earlier version to go back to.`)
      await this.assertNotRevoked(locked, ref)
      const manifest = await this.verifyBlob(ref.sha256, locked.extensionId, ref.version)
      return { ref, manifest }
    })
  }

  async uninstall(request: ExtensionUninstallRequest): Promise<ExtensionMutationResponse> {
    return this.store.withExtensionLock(request.extensionId, request.expectedGeneration, async (current) => {
      if (!current) throw new ExtensionInstallError('not_installed', `${request.extensionId} is not installed.`)
      await this.fenceAndTeardown(current, 'uninstalled')
      // R16: delete sessions and user data BEFORE deleting the installed record so a crash or failure stays retryable.
      if (request.removeData) {
        await this.hooks.deleteSessions?.(current.extensionId)
        this.hooks.forgetInBots?.(current.extensionId)
        // Before the data: that holds who may use which account, which must not go while an account is still saved.
        this.hooks.deleteSecrets?.(current.extensionId)
        await this.hooks.forgetSearchState?.(current.extensionId)
        await this.store.removeExtensionData(current.extensionId)
      } else {
        // The accounts stay, so where threads may use them stays too (`keptThreadPolicy`).
        await this.store.updateAccess(current.extensionId, (access) => ((access.threadPolicy ?? 'all') === current.threadPolicy ? access : { ...access, threadPolicy: current.threadPolicy }))
      }
      await this.hooks.onUninstalled?.(current.extensionId)
      await this.store.publishRecord(current.extensionId, undefined)
      await this.hooks.reconcile?.('uninstalled', [current.extensionId])
      await this.collectGarbage(current, undefined)
      return { generation: current.generation + 1 }
    })
  }

  /**
   * Fences and disables every installed extension a cached catalog now revokes (startup and after each sync). A
   * registry install is checked against its registry; a sideload against every registry's digest rows.
   */
  async applyRevocations(): Promise<string[]> {
    await this.store.init()
    const revokedIds: string[] = []
    for (const record of this.store.listInstalled()) {
      if (record.status === 'revoked') continue
      const hit = await this.revocationFor(record, record)
      if (!hit) continue
      await this.store.withExtensionLock(record.extensionId, undefined, async (current) => {
        if (!current || current.status === 'revoked') return
        if (isRecordRunning(current)) await this.fenceAndTeardown(current, 'revoked')
        const next: InstalledExtensionRecord = {
          ...current,
          generation: current.generation + 1,
          status: 'revoked',
          autoUpdate: false,
          revocation: { reason: hit.reason, revokedAt: hit.revokedAt },
          updatedAt: this.now().toISOString()
        }
        await this.store.publishRecord(next.extensionId, next)
        revokedIds.push(next.extensionId)
      })
    }
    if (revokedIds.length) await this.hooks.reconcile?.('revoked', revokedIds)
    return revokedIds
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Lifecycle helpers
  // -------------------------------------------------------------------------------------------------------------------

  /** The thread choice of an extension being installed: as it was when it was uninstalled without its data. */
  private keptThreadPolicy(extensionId: string): InstalledExtensionRecord['threadPolicy'] {
    return this.store.readAccess(extensionId).threadPolicy ?? 'all'
  }

  private requireRecord(extensionId: string): InstalledExtensionRecord {
    assertExtensionId(extensionId)
    const record = this.store.getInstalled(extensionId)
    if (!record) throw new ExtensionInstallError('not_installed', `${extensionId} is not installed.`)
    return record
  }

  /** Fence first (nothing new of the old generation starts), then wait for its live resources to stop. */
  private async fenceAndTeardown(record: InstalledExtensionRecord, reason: TeardownReason): Promise<void> {
    this.activeGenerations.delete(record.extensionId)
    this.endGeneration(record.extensionId)
    await this.hooks.teardown?.(record.extensionId, reason, record.generation)
  }

  /**
   * The shared verify → fence → teardown → publish → reconcile → GC path of update and rollback. `prepare` runs under
   * the lock before anything is fenced, so a corrupt, revoked or missing target leaves the running generation (its
   * panels and media) untouched. If publication fails after teardown (a revocation landed, or the write failed), the
   * old generation is re-armed instead of staying fenced.
   */
  private switchGeneration(
    extensionId: string,
    expectedGeneration: number,
    reason: 'updated' | 'rolled-back',
    prepare: (current: InstalledExtensionRecord) => Promise<{ ref: ExtensionGenerationRef; manifest: ExtensionManifest; ignoredContributions?: string[] }>
  ): Promise<ExtensionMutationResponse> {
    return this.store.withExtensionLock(extensionId, expectedGeneration, async (current) => {
      if (!current) throw new ExtensionInstallError('not_installed', `${extensionId} is not installed.`)
      const target = await prepare(current)
      const { ref, manifest } = target
      const record: InstalledExtensionRecord = {
        ...current,
        version: ref.version,
        generation: current.generation + 1,
        status: current.status === 'disabled' ? 'disabled' : 'ready',
        target: ref.target,
        sha256: ref.sha256,
        manifest,
        ignoredContributions: target.ignoredContributions ?? validateIgnored(manifest),
        approvedAuthority: ref.approvedAuthority,
        rollback: refOf(current),
        updatedAt: this.now().toISOString()
      }
      delete record.pendingUpdate
      delete record.failure
      if (reason === 'rolled-back') record.autoUpdate = false
      const wasRunning = isRecordRunning(current)
      // R15: hold the settled catalog lock across revocation check, teardown and publish so a revocation cannot arrive
      // after teardown and kill the running panel without switching generations.
      const registryIds = record.source.kind === 'registry' ? [record.source.registryId] : (await this.catalog.listRegistries()).map((row) => row.id)
      await this.catalog.withCatalogsSettled(registryIds, async () => {
        await this.assertNotRevoked(record, ref)
        if (wasRunning) await this.fenceAndTeardown(current, reason)
        try {
          await this.store.publishRecord(record.extensionId, record)
        } catch (error) {
          // Nothing was published: the old generation is still the record on disk; restore it and reconcile clients.
          if (wasRunning) {
            this.activeGenerations.set(current.extensionId, current.generation)
            await this.hooks.reconcile?.('enabled', [current.extensionId]).catch(() => undefined)
          }
          throw error
        }
      })
      if (isRecordRunning(record)) this.activeGenerations.set(record.extensionId, record.generation)
      await this.hooks.reconcile?.(reason, [record.extensionId])
      await this.collectGarbage(current, record)
      return { record, generation: record.generation }
    })
  }

  /**
   * Publishes `record` only if `ref` is still not revoked by the catalogs that govern it, checked while those catalogs
   * cannot change: a revocation accepted before this point is seen here; one accepted after finds the published record
   * in `applyRevocations`. Call inside the extension lock.
   */
  private async publishIfNotRevoked(record: InstalledExtensionRecord, ref: Pick<ExtensionGenerationRef, 'version' | 'sha256'>): Promise<void> {
    const registryIds = record.source.kind === 'registry' ? [record.source.registryId] : (await this.catalog.listRegistries()).map((row) => row.id)
    await this.catalog.withCatalogsSettled(registryIds, async () => {
      await this.assertNotRevoked(record, ref)
      await this.store.publishRecord(record.extensionId, record)
    })
  }

  private async revocationFor(record: InstalledExtensionRecord, ref: Pick<ExtensionGenerationRef, 'version' | 'sha256'>) {
    return this.revocationForSubject(record.source, { extensionId: record.extensionId, version: ref.version, sha256: ref.sha256, publisherId: record.manifest.publisher })
  }

  /** A registry install is checked against its registry; a sideload against every registry's digest rows. */
  private async revocationForSubject(source: InstalledExtensionRecord['source'], subject: { extensionId: string; version: string; sha256: string; publisherId?: string }) {
    if (source.kind === 'registry') {
      const cached = await this.catalog.getCached(source.registryId)
      return cached ? isArtifactRevoked(cached.catalog.revocations, subject) : undefined
    }
    for (const { cached } of await this.catalog.allCached()) {
      const hit = isArtifactRevoked(cached.catalog.revocations.filter((row) => row.sha256 !== undefined), subject)
      if (hit) return hit
    }
    return undefined
  }

  private async assertNotRevoked(record: InstalledExtensionRecord, ref: Pick<ExtensionGenerationRef, 'version' | 'sha256'>): Promise<void> {
    const hit = await this.revocationFor(record, ref)
    if (hit) throw new ExtensionInstallError('revoked', `${record.extensionId} ${ref.version} was revoked: ${hit.reason}`)
  }

  /** Queues the blobs the old record used and the new one does not for deferred deletion, then tries once. */
  private async collectGarbage(previous: InstalledExtensionRecord | undefined, next: InstalledExtensionRecord | undefined): Promise<void> {
    if (!previous) return
    const before = [previous.sha256, previous.rollback?.sha256, previous.pendingUpdate?.sha256].filter((sha): sha is string => Boolean(sha))
    const keep = new Set([next?.sha256, next?.rollback?.sha256, next?.pendingUpdate?.sha256])
    const dropped = before.filter((sha) => !keep.has(sha))
    if (!dropped.length) return
    await this.store.queueBlobGc(dropped, this.now())
    await this.store.flushBlobGc().catch(() => undefined)
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Blobs
  // -------------------------------------------------------------------------------------------------------------------

  /**
   * Ensures `blobs/<sha256>/` holds this package: reuses a blob whose content still matches its verified digest, else
   * fills a fresh staging folder with `fill`, validates it and moves it into place.
   */
  private async materializeBlob(sha256: string, manifest: ExtensionManifest, target: ExtensionPlatformTarget, fill: (dest: string) => Promise<void>): Promise<void> {
    const blob = this.store.blobDir(sha256)
    if (await this.isBlobIntact(sha256)) return
    const staging = this.store.newStagingDir()
    const dest = join(staging, 'pkg')
    await mkdir(dest, { recursive: true })
    try {
      await fill(dest)
      await this.validateUnpacked(dest, manifest, target)
      const contentDigest = await treeDigest(dest)
      await rm(blob, { recursive: true, force: true })
      await rm(this.store.blobMarker(sha256), { force: true })
      await rename(dest, blob)
      await writeJsonAtomic(this.store.blobMarker(sha256), { sha256, contentDigest, verifiedAt: this.now().toISOString() }, { mode: 0o644 })
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private async isBlobIntact(sha256: string): Promise<boolean> {
    const marker = await readFile(this.store.blobMarker(sha256), 'utf8').then((raw) => JSON.parse(raw) as { contentDigest?: string }).catch(() => undefined)
    if (!marker?.contentDigest) return false
    const digest = await treeDigest(this.store.blobDir(sha256)).catch(() => undefined)
    return digest === marker.contentDigest
  }

  /** Re-verifies an installed blob's content against its recorded digest and returns its validated manifest. */
  private async verifyBlob(sha256: string, extensionId: string, version: string): Promise<ExtensionManifest> {
    if (!(await this.isBlobIntact(sha256))) throw new ExtensionInstallError('blob_corrupt', `The stored package of ${extensionId} ${version} is missing or was modified.`)
    const bytes = await readFile(join(this.store.blobDir(sha256), MANIFEST_FILE))
    const { manifest } = this.validateManifestBytes(bytes)
    if (manifest.id !== extensionId || manifest.version !== version) throw new ExtensionInstallError('blob_corrupt', `The stored package of ${extensionId} ${version} holds another manifest.`)
    return manifest
  }

  /**
   * After unpacking: every local command for this computer exists as a regular file inside the package (and is made
   * executable on POSIX), every skill has its `SKILL.md`, every panel its entry file.
   */
  private async validateUnpacked(root: string, manifest: ExtensionManifest, target: ExtensionPlatformTarget): Promise<void> {
    const requireFile = async (relPath: string, what: string): Promise<string> => {
      const checked = validateArchiveEntryPath(relPath)
      if (!checked.ok) throw new ExtensionInstallError('invalid_package', `${what} '${relPath}' is not a safe package path.`)
      const absolute = join(root, ...checked.path.split('/'))
      const info = await lstat(absolute).catch(() => undefined)
      if (!info?.isFile()) throw new ExtensionInstallError('invalid_package', `${what} '${relPath}' is missing from the package.`)
      return absolute
    }
    const commandTarget = target === 'universal' ? this.runtimeTarget ?? 'universal' : target
    for (const server of manifest.contributes?.mcpServers ?? []) {
      if (server.transport !== 'stdio') continue
      const command = resolveCommandForTarget(server.command, commandTarget)
      if (!command) throw new ExtensionInstallError('unsupported_platform', `MCP server '${server.id}' has no command for ${commandTarget}.`)
      if (!command.startsWith(EXTENSION_ROOT_PREFIX)) throw new ExtensionInstallError('invalid_package', `MCP server '${server.id}' must run a file inside its package.`)
      const file = await requireFile(command.slice(EXTENSION_ROOT_PREFIX.length), `MCP server '${server.id}' command`)
      if (this.platform !== 'win32') await chmod(file, 0o755)
    }
    for (const skill of manifest.contributes?.skills ?? []) await requireFile(`${skill.path.replace(/\/+$/, '')}/SKILL.md`, `Skill '${skill.id}'`)
    for (const panel of manifest.contributes?.sidePanels ?? []) await requireFile(panel.entry, `Panel '${panel.id}' entry`)
    if (manifest.icon) await requireFile(manifest.icon, 'Icon')
  }

  // -------------------------------------------------------------------------------------------------------------------
  // ZIP and folder reading
  // -------------------------------------------------------------------------------------------------------------------

  /**
   * Lists a ZIP with `yauzl` (names decoded here, so our own Windows-safe rules decide), rejects symlinks and anything
   * over the entry or size caps, and returns the manifest bytes and the archive digest.
   */
  private async readZipPackage(zipPath: string): Promise<{ manifestBytes: Buffer; sha256: string; entries: ArchiveEntryInfo[] }> {
    const sha256 = await sha256Hex((await import('node:fs')).createReadStream(zipPath))
    const zip = await openZip(zipPath)
    const raw: Array<{ entry: yauzl.Entry; name: string }> = []
    let manifestBytes: Buffer | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        let total = 0
        zip.on('error', reject)
        zip.on('end', () => resolve())
        zip.on('entry', (entry: yauzl.Entry) => {
          void (async () => {
            const name = Buffer.isBuffer(entry.fileName) ? (entry.fileName as Buffer).toString('utf8') : String(entry.fileName)
            const mode = (entry.externalFileAttributes >>> 16) & 0o170000
            if (mode === 0o120000) throw new ExtensionInstallError('unsafe_archive', `The package contains a symbolic link: ${name}`)
            if (raw.length + 1 > EXTENSION_ARCHIVE_MAX_ENTRIES) throw new ExtensionInstallError('unsafe_archive', 'The package has too many files.')
            total += entry.uncompressedSize
            if (total > EXTENSION_ARCHIVE_MAX_UNCOMPRESSED_BYTES) throw new ExtensionInstallError('unsafe_archive', 'The package unpacks to more than 512 MiB.')
            raw.push({ entry, name })
            if (name === MANIFEST_FILE) {
              if (entry.uncompressedSize > MANIFEST_MAX_BYTES) throw new ExtensionInstallError('invalid_manifest', `${MANIFEST_FILE} is too large.`)
              manifestBytes = await readEntry(zip, entry, MANIFEST_MAX_BYTES)
            }
            zip.readEntry()
          })().catch(reject)
        })
        zip.readEntry()
      })
    } finally {
      zip.close()
    }
    const checked = validateArchiveEntries(raw.map((row) => row.name))
    if (!checked.ok) {
      const first = checked.errors[0]
      throw new ExtensionInstallError('unsafe_archive', `The package has an unsafe path (${first?.reason}): ${first?.path}`)
    }
    if (!manifestBytes) throw new ExtensionInstallError('invalid_manifest', `The package has no ${MANIFEST_FILE} at its root.`)
    const entries = checked.entries.map((entry, index) => ({ ...entry, size: raw[index]!.entry.uncompressedSize }))
    return { manifestBytes, sha256, entries }
  }

  /** Extracts the validated entries (second pass), counting real bytes so a lying header cannot exceed the cap. */
  private async extractZip(zipPath: string, dest: string, entries: readonly ArchiveEntryInfo[]): Promise<void> {
    const allowed = new Map(entries.map((entry) => [entry.path.normalize('NFC').toLowerCase(), entry]))
    const zip = await openZip(zipPath)
    let written = 0
    try {
      await new Promise<void>((resolve, reject) => {
        zip.on('error', reject)
        zip.on('end', () => resolve())
        zip.on('entry', (entry: yauzl.Entry) => {
          void (async () => {
            const name = Buffer.isBuffer(entry.fileName) ? (entry.fileName as Buffer).toString('utf8') : String(entry.fileName)
            const checked = validateArchiveEntryPath(name)
            if (!checked.ok) throw new ExtensionInstallError('unsafe_archive', `The package has an unsafe path: ${name}`)
            const info = allowed.get(checked.path.normalize('NFC').toLowerCase())
            if (!info || info.isDirectory !== checked.isDirectory) throw new ExtensionInstallError('unsafe_archive', `The package changed while it was read: ${name}`)
            const target = join(dest, ...checked.path.split('/'))
            if (checked.isDirectory) {
              await mkdir(target, { recursive: true })
            } else {
              await mkdir(join(target, '..'), { recursive: true })
              const stream = await openEntryStream(zip, entry)
              const meter = new Transform({
                transform(chunk: Buffer, _encoding, callback) {
                  written += chunk.length
                  if (written > EXTENSION_ARCHIVE_MAX_UNCOMPRESSED_BYTES) return callback(new ExtensionInstallError('unsafe_archive', 'The package unpacks to more than 512 MiB.'))
                  callback(null, chunk)
                }
              })
              await pipeline(stream, meter, createWriteStream(target, { flags: 'wx', mode: 0o644 }))
            }
            zip.readEntry()
          })().catch(reject)
        })
        zip.readEntry()
      })
    } finally {
      zip.close()
    }
  }

  /** Lists a folder (no links, regular files only, same path rules and caps as a ZIP), digest over its content. */
  private async readFolderPackage(folder: string): Promise<{ manifestBytes: Buffer; sha256: string }> {
    await listFolder(folder)
    const manifestBytes = await readFile(join(folder, MANIFEST_FILE)).catch(() => undefined)
    if (!manifestBytes) throw new ExtensionInstallError('invalid_manifest', `The folder has no ${MANIFEST_FILE}.`)
    if (manifestBytes.length > MANIFEST_MAX_BYTES) throw new ExtensionInstallError('invalid_manifest', `${MANIFEST_FILE} is too large.`)
    return { manifestBytes, sha256: await treeDigest(folder) }
  }

  private async copyFolder(folder: string, dest: string): Promise<void> {
    for (const entry of await listFolder(folder)) {
      const target = join(dest, ...entry.path.split('/'))
      if (entry.isDirectory) {
        await mkdir(target, { recursive: true })
        continue
      }
      await mkdir(join(target, '..'), { recursive: true })
      await copyFile(join(folder, ...entry.path.split('/')), target, (await import('node:fs')).constants.COPYFILE_EXCL)
    }
  }
}

function refOf(record: InstalledExtensionRecord): ExtensionGenerationRef {
  return { version: record.version, target: record.target, sha256: record.sha256, approvedAuthority: record.approvedAuthority }
}

function validateIgnored(manifest: ExtensionManifest): string[] {
  const validated = validateExtensionManifest(manifest)
  return validated.ok ? validated.ignoredContributions : []
}

function openZip(path: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(path, { lazyEntries: true, autoClose: false, decodeStrings: false, validateEntrySizes: true, strictFileNames: false }, (error, zip) => {
      if (error || !zip) reject(new ExtensionInstallError('invalid_package', `The package is not a valid ZIP archive${error ? `: ${error.message}` : '.'}`))
      else resolve(zip)
    })
  })
}

function openEntryStream(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<NodeJS.ReadableStream> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) reject(new ExtensionInstallError('invalid_package', `A package entry could not be read${error ? `: ${error.message}` : '.'}`))
      else resolve(stream)
    })
  })
}

/** Reads with events, not `for await`: yauzl marks an uncompressed entry's stream destroyed before it is read, and `for await` then never ends. */
async function readEntry(zip: yauzl.ZipFile, entry: yauzl.Entry, maxBytes: number): Promise<Buffer> {
  const stream = await openEntryStream(zip, entry)
  const chunks: Buffer[] = []
  let total = 0
  return new Promise((resolve, reject) => {
    stream.on('error', reject)
    stream.on('end', () => resolve(Buffer.concat(chunks)))
    stream.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) reject(new ExtensionInstallError('invalid_manifest', `${MANIFEST_FILE} is too large.`))
      else chunks.push(chunk)
    })
  })
}

/** Every entry of a folder, validated like ZIP entries. Symbolic links and special files are refused. */
async function listFolder(folder: string): Promise<ArchiveEntryInfo[]> {
  const found: ArchiveEntryInfo[] = []
  let total = 0
  const walk = async (dir: string): Promise<void> => {
    for (const name of (await readdir(dir)).sort()) {
      const absolute = join(dir, name)
      const info = await lstat(absolute)
      const rel = relative(folder, absolute).split(sep).join('/')
      if (info.isSymbolicLink()) throw new ExtensionInstallError('unsafe_archive', `The folder contains a symbolic link: ${rel}`)
      if (found.length + 1 > EXTENSION_ARCHIVE_MAX_ENTRIES) throw new ExtensionInstallError('unsafe_archive', 'The package has too many files.')
      if (info.isDirectory()) {
        found.push({ path: rel, isDirectory: true, size: 0 })
        await walk(absolute)
      } else if (info.isFile()) {
        total += info.size
        if (total > EXTENSION_ARCHIVE_MAX_UNCOMPRESSED_BYTES) throw new ExtensionInstallError('unsafe_archive', 'The package is larger than 512 MiB.')
        found.push({ path: rel, isDirectory: false, size: info.size })
      } else {
        throw new ExtensionInstallError('unsafe_archive', `The folder contains a special file: ${rel}`)
      }
    }
  }
  await walk(folder)
  const checked = validateArchiveEntries(found.map((entry) => (entry.isDirectory ? `${entry.path}/` : entry.path)))
  if (!checked.ok) {
    const first = checked.errors[0]
    throw new ExtensionInstallError('unsafe_archive', `The folder has an unsafe path (${first?.reason}): ${first?.path}`)
  }
  return found
}

/**
 * A deterministic digest of a folder's files: sorted `path`, size and SHA-256 of each regular file. Links or special
 * files fail it, so a tampered blob never verifies.
 */
export async function treeDigest(root: string): Promise<string> {
  const { createHash } = await import('node:crypto')
  const lines: string[] = []
  const walk = async (dir: string): Promise<void> => {
    for (const name of (await readdir(dir)).sort()) {
      const absolute = join(dir, name)
      const info = await lstat(absolute)
      const rel = relative(root, absolute).split(sep).join('/')
      if (info.isDirectory()) await walk(absolute)
      else if (info.isFile()) {
        const handle = await open(absolute, 'r')
        try {
          lines.push(`${rel}\0${info.size}\0${await sha256Hex(handle.createReadStream({ autoClose: false }))}`)
        } finally {
          await handle.close()
        }
      } else throw new ExtensionInstallError('blob_corrupt', `Unexpected file type in package: ${rel}`)
    }
  }
  await walk(root)
  lines.sort()
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}
