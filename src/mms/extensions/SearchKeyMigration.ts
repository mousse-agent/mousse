/**
 * Locked, idempotent, crash-recoverable migration of legacy `web-tool:<service>` API keys into a verified matching
 * search extension's `secretPool` (Safe Rollout in Mousse's search extension plan).
 *
 * Guarantees:
 * - Only verified (`official` or `verified` trust tier) matching packages (`mousse.exa` for `exa`, `mousse.parallel`
 *   for `parallel`) are ever offered a saved legacy key, and migration runs only after explicit user consent.
 * - Serialized under a per-profile in-process lock and persisted through an atomic journal (`search-migration.json`):
 *   1. Copy key (idempotently by SHA-256 hash, avoiding duplicates) -> verify stored hash -> persist `stage: 'copied'`.
 *   2. Record the new extension search route in `SearchFailoverRouter` -> persist `stage: 'routed'`.
 *   3. Retire the legacy copy from `CredentialStore` (`logout('web-tool:<service>')`).
 *   4. Remove the journal file.
 * - On restart (`resumePending()`), any interrupted journal finishes cleanly with exactly one active source.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { InstalledExtensionRecord, LegacySearchMigrationOffer } from '../../shared/extensions/types'
import { isRecordRunning } from './ExtensionInstallerService'
import { ExtensionKeyPoolError, MAX_KEYS_PER_POOL, type ExtensionKeyPool } from './ExtensionKeyPool'
import { writeJsonAtomic, type ExtensionStateStore } from './ExtensionStateStore'
import type { SearchFailoverRouter } from './SearchFailoverRouter'

export type LegacyWebSearchService = 'exa' | 'parallel'

const VERIFIED_PACKAGE_FOR_SERVICE: Readonly<Record<LegacyWebSearchService, { extensionId: string; providerId: string }>> = {
  exa: { extensionId: 'mousse.exa', providerId: 'exa' },
  parallel: { extensionId: 'mousse.parallel', providerId: 'parallel' }
}

const VERIFIED_TIERS = new Set(['official', 'verified'])

export type SearchMigrationErrorCode =
  | 'migration_unverified_package'
  | 'migration_no_legacy_key'
  | 'migration_provider_missing'
  | 'migration_verification_failed'

export class SearchMigrationError extends Error {
  constructor(
    readonly code: SearchMigrationErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'SearchMigrationError'
  }
}

export interface LegacyWebCredentialAdapter {
  has(service: LegacyWebSearchService): boolean
  readKey(service: LegacyWebSearchService): Promise<string | undefined>
  retire(service: LegacyWebSearchService): Promise<void>
}

interface MigrationJournal {
  schemaVersion: 1
  stage: 'pending' | 'copied' | 'routed'
  service: LegacyWebSearchService
  extensionId: string
  providerId: string
  keyPool: string
  keyId?: string
  label: string
  secretSha256: string
  fallbackToFree?: boolean
  startedAt: string
}

export interface SearchKeyMigrationOptions {
  /** Directory holding `search-migration.json` (typically `<profile>/extensions`). */
  root: string
  store: Pick<ExtensionStateStore, 'getInstalled' | 'listInstalled'>
  keyPool: ExtensionKeyPool
  router: SearchFailoverRouter
  legacy: LegacyWebCredentialAdapter
  now?: () => Date
  /** Optional hook for tests to simulate a crash/interruption before a stage runs. */
  onBeforeStage?: (stage: 'copy' | 'journal_copied' | 'route' | 'retire' | 'cleanup') => void | Promise<void>
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function readJournalSync(filePath: string): MigrationJournal | undefined {
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<MigrationJournal>
    if (
      parsed &&
      parsed.schemaVersion === 1 &&
      (parsed.stage === 'pending' || parsed.stage === 'copied' || parsed.stage === 'routed') &&
      (parsed.service === 'exa' || parsed.service === 'parallel') &&
      typeof parsed.extensionId === 'string' &&
      typeof parsed.providerId === 'string' &&
      typeof parsed.keyPool === 'string' &&
      (parsed.keyId === undefined || typeof parsed.keyId === 'string') &&
      typeof parsed.label === 'string' &&
      typeof parsed.secretSha256 === 'string' &&
      (parsed.fallbackToFree === undefined || typeof parsed.fallbackToFree === 'boolean')
    ) {
      return parsed as MigrationJournal
    }
    return undefined
  } catch {
    return undefined
  }
}

function isVerifiedMatchingRecord(
  record: InstalledExtensionRecord | undefined,
  service: LegacyWebSearchService
): { record: InstalledExtensionRecord; providerId: string; keyPool: string } | undefined {
  if (!record || !isRecordRunning(record)) return undefined
  const expected = VERIFIED_PACKAGE_FOR_SERVICE[service]
  if (record.extensionId !== expected.extensionId) return undefined
  if (!VERIFIED_TIERS.has(record.trustTier)) return undefined
  const provider = record.manifest.contributes?.searchProviders?.find((item) => item.id === expected.providerId)
  if (!provider?.keyPool) return undefined
  const hasPoolSetting = (record.manifest.contributes?.settings ?? []).some(
    (setting) => setting.key === provider.keyPool && setting.kind === 'secretPool'
  )
  if (!hasPoolSetting) return undefined
  return { record, providerId: provider.id, keyPool: provider.keyPool }
}

export class SearchKeyMigration {
  readonly journalPath: string
  private readonly now: () => Date
  private lock: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: SearchKeyMigrationOptions) {
    this.journalPath = join(options.root, 'search-migration.json')
    this.now = options.now ?? (() => new Date())
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn)
    this.lock = run.catch(() => undefined)
    return run
  }

  /** Serializes competing key-pool and legacy credential mutations against an in-flight migration. */
  runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    return this.withLock(() => Promise.resolve(fn()))
  }

  /** Legacy `web-tool:*` services that currently hold a saved key in this profile. */
  listLegacyKeys(): LegacyWebSearchService[] {
    const found: LegacyWebSearchService[] = []
    if (this.options.legacy.has('exa')) found.push('exa')
    if (this.options.legacy.has('parallel')) found.push('parallel')
    return found
  }

  /** Verified installed search extensions eligible to import a saved legacy key (with explicit consent). */
  listOffers(): LegacySearchMigrationOffer[] {
    const offers: LegacySearchMigrationOffer[] = []
    for (const service of this.listLegacyKeys()) {
      const expected = VERIFIED_PACKAGE_FOR_SERVICE[service]
      const record = this.options.store.getInstalled(expected.extensionId)
      const matched = isVerifiedMatchingRecord(record, service)
      if (!matched) continue
      offers.push({
        service,
        extensionId: matched.record.extensionId,
        providerId: matched.providerId,
        keyPool: matched.keyPool,
        extensionName: matched.record.manifest.name
      })
    }
    return offers
  }

  /**
   * Resumes any migration interrupted by a crash/restart so the profile always converges to one active source.
   * Safe to call on every startup; no-op when no journal exists.
   */
  resumePending(): Promise<boolean> {
    return this.withLock(async () => {
      const journal = readJournalSync(this.journalPath)
      if (!journal) return false
      await this.finishFromJournal(journal)
      return true
    })
  }

  /**
   * Transfers a saved legacy `web-tool:<service>` key into a verified matching extension's key pool, switches the
   * profile's active search route to that extension, and retires the legacy copy.
   */
  migrate(input: { service: LegacyWebSearchService; extensionId: string; label?: string }): Promise<{ keyId: string }> {
    return this.withLock(async () => {
      // First finish any previously interrupted migration so only one transfer is ever active.
      const existingJournal = readJournalSync(this.journalPath)
      if (existingJournal) {
        const resumedKeyId = await this.finishFromJournal(existingJournal)
        if (existingJournal.service === input.service && existingJournal.extensionId === input.extensionId && resumedKeyId) {
          return { keyId: resumedKeyId }
        }
      }

      const expected = VERIFIED_PACKAGE_FOR_SERVICE[input.service]
      if (input.extensionId !== expected.extensionId) {
        throw new SearchMigrationError(
          'migration_unverified_package',
          `Saved ${input.service} keys can only be moved to the official ${expected.extensionId} extension.`
        )
      }
      const record = this.options.store.getInstalled(input.extensionId)
      const matched = isVerifiedMatchingRecord(record, input.service)
      if (!matched) {
        throw new SearchMigrationError(
          'migration_unverified_package',
          'Only a verified, enabled matching extension can import a saved search key.'
        )
      }

      const legacySecret = (await this.options.legacy.readKey(input.service))?.trim()
      if (!legacySecret) {
        throw new SearchMigrationError('migration_no_legacy_key', `No saved ${input.service} key was found to migrate.`)
      }

      const label = (input.label?.trim() || (input.service === 'exa' ? 'Existing Exa key' : 'Existing Parallel key')).slice(0, 80)
      const secretSha256 = sha256Hex(legacySecret)
      // Reject predictable capacity failures before persisting pending intent so a rejected move can never replay on restart.
      const existingMatch = this.options.keyPool.findKeyBySecretHash(matched.record, matched.keyPool, secretSha256)
      if (!existingMatch && !this.options.keyPool.hasCapacity(matched.record, matched.keyPool)) {
        throw new ExtensionKeyPoolError('key_pool_full', `At most ${MAX_KEYS_PER_POOL} keys can be stored in '${matched.keyPool}'.`)
      }
      const currentSelection = this.options.router.getSelection()
      const preservedFallback =
        currentSelection.mode === 'extension' &&
        currentSelection.extensionId === matched.record.extensionId &&
        currentSelection.providerId === matched.providerId &&
        typeof currentSelection.fallbackToFree === 'boolean'
          ? currentSelection.fallbackToFree
          : undefined

      // Persist migration intent BEFORE the first durable mutation so a crash right after `addKey` is recovered on startup.
      const journal: MigrationJournal = {
        schemaVersion: 1,
        stage: 'pending',
        service: input.service,
        extensionId: matched.record.extensionId,
        providerId: matched.providerId,
        keyPool: matched.keyPool,
        label,
        secretSha256,
        ...(preservedFallback !== undefined ? { fallbackToFree: preservedFallback } : {}),
        startedAt: this.now().toISOString()
      }
      await writeJsonAtomic(this.journalPath, journal)

      const keyId = await this.finishFromJournal(journal, legacySecret)
      if (!keyId) {
        throw new SearchMigrationError('migration_verification_failed', 'Could not verify the copied key in the extension key pool.')
      }
      return { keyId }
    })
  }

  private async finishFromJournal(journal: MigrationJournal, knownLegacySecret?: string): Promise<string | undefined> {
    const initialRecord = this.options.store.getInstalled(journal.extensionId)
    const matched = isVerifiedMatchingRecord(initialRecord, journal.service)

    // If the extension was removed, disabled, or replaced with an unverified package, abort cleanly keeping the legacy key intact.
    if (!matched) {
      await rm(this.journalPath, { force: true }).catch(() => undefined)
      return undefined
    }

    if (journal.stage === 'pending') {
      await this.options.onBeforeStage?.('copy')
      let entry = this.options.keyPool.findKeyBySecretHash(matched.record, journal.keyPool, journal.secretSha256)
      if (entry) {
        // Re-enable and enforce verified-trust restriction on an already-present matching entry.
        const currentLegacy = knownLegacySecret ?? (await this.options.legacy.readKey(journal.service))?.trim()
        if (currentLegacy && sha256Hex(currentLegacy) === journal.secretSha256) {
          entry = this.options.keyPool.ensureMigratedKey(matched.record, journal.keyPool, {
            label: journal.label,
            secret: currentLegacy,
            secretSha256: journal.secretSha256
          })
        } else if (entry.disabled) {
          entry = this.options.keyPool.updateKey(matched.record, journal.keyPool, entry.id, { disabled: false })
        }
      } else {
        const legacySecret = knownLegacySecret ?? (await this.options.legacy.readKey(journal.service))?.trim()
        if (!legacySecret || sha256Hex(legacySecret) !== journal.secretSha256) {
          // Legacy credential disappeared or was replaced before copy; discard stale pending intent without touching it.
          await rm(this.journalPath, { force: true }).catch(() => undefined)
          return undefined
        }
        entry = this.options.keyPool.ensureMigratedKey(matched.record, journal.keyPool, {
          label: journal.label,
          secret: legacySecret,
          secretSha256: journal.secretSha256
        })
      }

      if (!this.options.keyPool.verifyKeySecretHash(matched.record, journal.keyPool, entry.id, journal.secretSha256)) {
        throw new SearchMigrationError('migration_verification_failed', 'Could not verify the copied key in the extension key pool.')
      }

      await this.options.onBeforeStage?.('journal_copied')
      journal.keyId = entry.id
      journal.stage = 'copied'
      await writeJsonAtomic(this.journalPath, journal)
    }

    // Re-verify the copied secret before advancing; if missing or disabled, restore/re-enable only from the matching legacy key.
    let verified =
      typeof journal.keyId === 'string' &&
      this.options.keyPool.verifyKeySecretHash(matched.record, journal.keyPool, journal.keyId, journal.secretSha256)
    if (!verified) {
      const legacySecret = knownLegacySecret ?? (await this.options.legacy.readKey(journal.service))?.trim()
      if (legacySecret && sha256Hex(legacySecret) === journal.secretSha256) {
        const restored = this.options.keyPool.ensureMigratedKey(matched.record, journal.keyPool, {
          label: journal.label,
          secret: legacySecret,
          secretSha256: journal.secretSha256
        })
        journal.keyId = restored.id
        verified = this.options.keyPool.verifyKeySecretHash(matched.record, journal.keyPool, journal.keyId, journal.secretSha256)
      }
    }
    if (!verified || !journal.keyId) {
      throw new SearchMigrationError('migration_verification_failed', 'Interrupted key migration could not be verified.')
    }

    if (journal.stage === 'copied') {
      await this.options.onBeforeStage?.('route')
      const liveSelection = this.options.router.getSelection()
      const fallbackToFree =
        liveSelection.mode === 'extension' &&
        liveSelection.extensionId === journal.extensionId &&
        liveSelection.providerId === journal.providerId &&
        typeof liveSelection.fallbackToFree === 'boolean'
          ? liveSelection.fallbackToFree
          : journal.fallbackToFree
      await this.options.router.setSelection({
        mode: 'extension',
        extensionId: journal.extensionId,
        providerId: journal.providerId,
        ...(fallbackToFree !== undefined ? { fallbackToFree } : {})
      })
      journal.stage = 'routed'
      await writeJsonAtomic(this.journalPath, journal)
    }

    await this.options.onBeforeStage?.('retire')

    // Re-verify right before retiring: never delete the only copy or a replacement legacy credential.
    const latestRecord = this.options.store.getInstalled(journal.extensionId)
    const latestMatched = isVerifiedMatchingRecord(latestRecord, journal.service)
    const poolStillValid =
      latestMatched !== undefined &&
      this.options.keyPool.verifyKeySecretHash(latestMatched.record, journal.keyPool, journal.keyId, journal.secretSha256)
    if (!poolStillValid) {
      throw new SearchMigrationError('migration_verification_failed', 'Copied key is no longer active; keeping legacy key intact.')
    }

    if (this.options.legacy.has(journal.service)) {
      const currentLegacy = (await this.options.legacy.readKey(journal.service))?.trim()
      if (currentLegacy && sha256Hex(currentLegacy) === journal.secretSha256) {
        await this.options.legacy.retire(journal.service)
      }
    }

    await this.options.onBeforeStage?.('cleanup')
    await rm(this.journalPath, { force: true })
    return journal.keyId
  }
}
