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
import type { ExtensionKeyPool } from './ExtensionKeyPool'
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
  stage: 'copied' | 'routed'
  service: LegacyWebSearchService
  extensionId: string
  providerId: string
  keyPool: string
  keyId: string
  label: string
  secretSha256: string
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
  onBeforeStage?: (stage: 'copy' | 'route' | 'retire' | 'cleanup') => void | Promise<void>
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
      (parsed.stage === 'copied' || parsed.stage === 'routed') &&
      (parsed.service === 'exa' || parsed.service === 'parallel') &&
      typeof parsed.extensionId === 'string' &&
      typeof parsed.providerId === 'string' &&
      typeof parsed.keyPool === 'string' &&
      typeof parsed.keyId === 'string' &&
      typeof parsed.secretSha256 === 'string'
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
        await this.finishFromJournal(existingJournal)
        if (existingJournal.service === input.service && existingJournal.extensionId === input.extensionId) {
          return { keyId: existingJournal.keyId }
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

      await this.options.onBeforeStage?.('copy')
      // Idempotent copy: reuse existing identical key if already present in pool, otherwise add it.
      let entry = this.options.keyPool.findKeyBySecretHash(matched.record, matched.keyPool, secretSha256)
      if (!entry) {
        entry = this.options.keyPool.addKey(matched.record, matched.keyPool, { label, secret: legacySecret })
      }
      // Verify the stored secret matches before recording the route or retiring the old copy.
      if (!this.options.keyPool.verifyKeySecretHash(matched.record, matched.keyPool, entry.id, secretSha256)) {
        throw new SearchMigrationError('migration_verification_failed', 'Could not verify the copied key in the extension key pool.')
      }

      const journal: MigrationJournal = {
        schemaVersion: 1,
        stage: 'copied',
        service: input.service,
        extensionId: matched.record.extensionId,
        providerId: matched.providerId,
        keyPool: matched.keyPool,
        keyId: entry.id,
        label: entry.label,
        secretSha256,
        startedAt: this.now().toISOString()
      }
      await writeJsonAtomic(this.journalPath, journal)

      await this.finishFromJournal(journal)
      return { keyId: entry.id }
    })
  }

  private async finishFromJournal(journal: MigrationJournal): Promise<void> {
    const record = this.options.store.getInstalled(journal.extensionId)
    const matched = isVerifiedMatchingRecord(record, journal.service)

    // If the extension was removed or disabled before completion, abort cleanly while keeping the legacy key intact.
    if (!matched) {
      await rm(this.journalPath, { force: true }).catch(() => undefined)
      return
    }

    // Re-verify the copied secret before advancing; if somehow missing, restore from legacy store if still present.
    let verified = this.options.keyPool.verifyKeySecretHash(matched.record, journal.keyPool, journal.keyId, journal.secretSha256)
    if (!verified) {
      const legacySecret = (await this.options.legacy.readKey(journal.service))?.trim()
      if (legacySecret && sha256Hex(legacySecret) === journal.secretSha256) {
        const added =
          this.options.keyPool.findKeyBySecretHash(matched.record, journal.keyPool, journal.secretSha256) ??
          this.options.keyPool.addKey(matched.record, journal.keyPool, { label: journal.label, secret: legacySecret })
        journal.keyId = added.id
        verified = this.options.keyPool.verifyKeySecretHash(matched.record, journal.keyPool, journal.keyId, journal.secretSha256)
      }
    }
    if (!verified) {
      throw new SearchMigrationError('migration_verification_failed', 'Interrupted key migration could not be verified.')
    }

    if (journal.stage === 'copied') {
      await this.options.onBeforeStage?.('route')
      await this.options.router.setSelection({
        mode: 'extension',
        extensionId: journal.extensionId,
        providerId: journal.providerId
      })
      journal.stage = 'routed'
      await writeJsonAtomic(this.journalPath, journal)
    }

    await this.options.onBeforeStage?.('retire')
    if (this.options.legacy.has(journal.service)) {
      await this.options.legacy.retire(journal.service)
    }

    await this.options.onBeforeStage?.('cleanup')
    await rm(this.journalPath, { force: true })
  }
}
