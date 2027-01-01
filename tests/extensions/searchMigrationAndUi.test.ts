/**
 * Slice 4 backend proof: locked idempotent legacy key migration (interrupted at every stage), verified-package-only
 * enforcement, profile isolation, domain RPC round-trips for `extensions.keyPool.*` and `extensions.search.*`, and
 * routed secret redaction.
 *
 * Inputs listed (section 4 of test-the-claim):
 * - trust tiers: `local` (sideload), `community`, `official` (verified registry)
 * - interruption points: before `route` (after `copied`), before `retire` (after `routed`), before `cleanup`
 * - profile isolation: profile A migration/keys vs profile B keys/selection/legacy credentials
 * - RPC operations: keyPool list/add/replace/update/reorder/checkAgain/remove, search status/select/migrateLegacyKey,
 *   plain setSecret & updateSettings refusal on `secretPool` slots
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zipSync } from 'fflate'
import { afterEach, describe, expect, it } from 'vitest'
import { ROUTED_SECRET_KEYS } from '../../src/shared/bridge/routed'
import { validateExtensionManifest } from '../../src/shared/extensions/manifest'
import type { ExtensionKeyPoolView, ExtensionManifest, ExtensionTrustTier, InstalledExtensionRecord, SearchSettingsView } from '../../src/shared/extensions/types'
import { ExtensionCatalogService } from '../../src/mms/extensions/ExtensionCatalogService'
import { ExtensionInstallerService } from '../../src/mms/extensions/ExtensionInstallerService'
import { ExtensionKeyPool } from '../../src/mms/extensions/ExtensionKeyPool'
import { ExtensionSecrets } from '../../src/mms/extensions/extensionSecrets'
import { ExtensionStateStore } from '../../src/mms/extensions/ExtensionStateStore'
import { registerExtensionMethods, type ExtensionDomainServices } from '../../src/mms/extensions/registerMethods'
import { SearchAvailabilityStore, searchProviderKey } from '../../src/mms/extensions/SearchAvailabilityStore'
import { SearchFailoverRouter } from '../../src/mms/extensions/SearchFailoverRouter'
import { SearchKeyMigration, type LegacyWebCredentialAdapter, type LegacyWebSearchService } from '../../src/mms/extensions/SearchKeyMigration'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const EXA_EXT_DIR = join(REPO_ROOT, 'extensions', 'mousse.exa')
const EXA_EXT_ID = 'mousse.exa'
const EXA_PROVIDER_KEY = searchProviderKey(EXA_EXT_ID, 'exa')

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined)
  }
})

function makeMemoryLegacyCreds(initial: Partial<Record<LegacyWebSearchService, string>> = {}): LegacyWebCredentialAdapter & {
  values: Partial<Record<LegacyWebSearchService, string>>
} {
  const values: Partial<Record<LegacyWebSearchService, string>> = { ...initial }
  return {
    values,
    has: (service) => typeof values[service] === 'string' && values[service]!.length > 0,
    readKey: async (service) => values[service],
    retire: async (service) => {
      delete values[service]
    }
  }
}

async function createProfileFixture(options: {
  trustTier?: ExtensionTrustTier
  legacyKeys?: Partial<Record<LegacyWebSearchService, string>>
  onBeforeStage?: (stage: 'copy' | 'journal_copied' | 'route' | 'retire' | 'cleanup') => void | Promise<void>
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mousse-search-s4-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))

  const store = new ExtensionStateStore(join(root, 'extensions'))
  const secrets = new ExtensionSecrets(root)
  const keyPool = new ExtensionKeyPool({ secrets })
  const availability = new SearchAvailabilityStore({ root: store.root })
  const catalog = new ExtensionCatalogService({ store, mousseVersion: '0.4.2' })
  const installer = new ExtensionInstallerService({
    store,
    catalog,
    mousseVersion: '0.4.2',
    deleteSecrets: (id) => {
      secrets.takeAll(id)
    },
    forgetSearchState: (id) => availability.forgetExtension(id),
    onUninstalled: (id) => router.onExtensionUninstalled(id)
  })
  await installer.startup()

  const manifestRaw = readFileSync(join(EXA_EXT_DIR, 'mousse-extension.json'), 'utf8')
  const scriptRaw = readFileSync(join(EXA_EXT_DIR, 'bin', 'exa-search.mjs'), 'utf8')
  const manifest = JSON.parse(manifestRaw) as ExtensionManifest
  const validated = validateExtensionManifest(manifest)
  if (!validated.ok) throw new Error(validated.errors.join('; '))

  const pkgPath = join(root, 'mousse.exa.mousse-ext')
  await writeFile(
    pkgPath,
    zipSync({
      'mousse-extension.json': new TextEncoder().encode(manifestRaw),
      'bin/exa-search.mjs': new TextEncoder().encode(scriptRaw),
      'assets/icon.png': new Uint8Array(readFileSync(join(EXA_EXT_DIR, 'assets', 'icon.png')))
    })
  )
  await installer.install({ source: 'local', path: pkgPath, approvedAuthority: validated.authority, developerOverride: true })

  // Set requested trust tier in stored record (simulating official signed registry vs community vs local sideload).
  const installed = store.getInstalled(EXA_EXT_ID)!
  const adjusted: InstalledExtensionRecord = { ...installed, trustTier: options.trustTier ?? 'official' }
  await store.publishRecord(EXA_EXT_ID, adjusted)

  const router = new SearchFailoverRouter({
    root: store.root,
    store,
    keyPool,
    availability,
    searchService: {
      authorize: async () => ({ allowed: true, mcpCaller: { ownerKind: 'thread', ownerId: 't1' } }),
      resolveProvider: () => undefined,
      search: async () => ({ status: 'denied', reason: 'provider_unavailable' })
    }
  })

  const legacy = makeMemoryLegacyCreds(options.legacyKeys)
  const migration = new SearchKeyMigration({
    root: store.root,
    store,
    keyPool,
    router,
    legacy,
    ...(options.onBeforeStage ? { onBeforeStage: options.onBeforeStage } : {})
  })

  return { root, store, secrets, keyPool, availability, catalog, installer, router, legacy, migration }
}

describe('SearchKeyMigration (locked, verified-only, crash-recoverable)', () => {
  it.each(['local', 'community'] as const)('never offers or migrates a legacy key to an unverified (%s) package', async (tier) => {
    const f = await createProfileFixture({ trustTier: tier, legacyKeys: { exa: 'legacy-exa-secret-1' } })

    expect(f.migration.listLegacyKeys()).toEqual(['exa'])
    expect(f.migration.listOffers()).toEqual([])
    await expect(f.migration.migrate({ service: 'exa', extensionId: EXA_EXT_ID })).rejects.toMatchObject({
      code: 'migration_unverified_package'
    })
    // Legacy key remains intact and untouched.
    expect(f.legacy.has('exa')).toBe(true)
    expect(f.keyPool.list(f.store.getInstalled(EXA_EXT_ID)!, 'apiKeys')).toEqual([])
  })

  it.each(['journal_copied', 'route', 'retire', 'cleanup'] as const)(
    'resumes cleanly after crash right before stage "%s" with exactly one key and one active source',
    async (crashStage) => {
      let crashed = false
      const f = await createProfileFixture({
        trustTier: 'official',
        legacyKeys: { exa: 'legacy-exa-secret-xyz' },
        onBeforeStage: (stage) => {
          if (stage === crashStage && !crashed) {
            crashed = true
            throw new Error(`simulated crash before ${stage}`)
          }
        }
      })

      expect(f.migration.listOffers()).toEqual([
        { service: 'exa', extensionId: EXA_EXT_ID, providerId: 'exa', keyPool: 'apiKeys', extensionName: 'Exa Search' }
      ])

      await expect(f.migration.migrate({ service: 'exa', extensionId: EXA_EXT_ID, label: 'Imported Personal' })).rejects.toThrow(
        `simulated crash before ${crashStage}`
      )
      // Journal exists on disk until final cleanup completes.
      expect(existsSync(f.migration.journalPath)).toBe(true)

      // Simulate restart: new router and migration service reading the same profile directory.
      const restartedRouter = new SearchFailoverRouter({
        root: f.store.root,
        store: f.store,
        keyPool: f.keyPool,
        availability: f.availability,
        searchService: {
          authorize: async () => ({ allowed: true, mcpCaller: { ownerKind: 'thread', ownerId: 't1' } }),
          resolveProvider: () => undefined,
          search: async () => ({ status: 'denied', reason: 'provider_unavailable' })
        }
      })
      const restartedMigration = new SearchKeyMigration({
        root: f.store.root,
        store: f.store,
        keyPool: f.keyPool,
        router: restartedRouter,
        legacy: f.legacy
      })

      expect(await restartedMigration.resumePending()).toBe(true)
      expect(existsSync(f.migration.journalPath)).toBe(false)

      // Exactly one key in pool (no duplicate), route switched to extension, legacy copy retired.
      const keys = f.keyPool.list(f.store.getInstalled(EXA_EXT_ID)!, 'apiKeys')
      expect(keys).toHaveLength(1)
      expect(keys[0]!.label).toBe('Imported Personal')
      expect(restartedRouter.getSelection()).toEqual({ mode: 'extension', extensionId: EXA_EXT_ID, providerId: 'exa' })
      expect(f.legacy.has('exa')).toBe(false)

      // Second resume is a safe no-op.
      expect(await restartedMigration.resumePending()).toBe(false)
    }
  )

  it('keeps key pools, availability, selection, and legacy keys isolated between profiles', async () => {
    const profileA = await createProfileFixture({ trustTier: 'official', legacyKeys: { exa: 'profile-a-key' } })
    const profileB = await createProfileFixture({ trustTier: 'official', legacyKeys: { exa: 'profile-b-key' } })

    await profileA.migration.migrate({ service: 'exa', extensionId: EXA_EXT_ID })

    expect(profileA.legacy.has('exa')).toBe(false)
    expect(profileA.router.getSelection().mode).toBe('extension')
    expect(profileA.keyPool.list(profileA.store.getInstalled(EXA_EXT_ID)!, 'apiKeys')).toHaveLength(1)

    // Profile B is completely unaffected.
    expect(profileB.legacy.has('exa')).toBe(true)
    expect(profileB.router.getSelection().mode).toBe('legacy')
    expect(profileB.keyPool.list(profileB.store.getInstalled(EXA_EXT_ID)!, 'apiKeys')).toEqual([])
  })

  it('prevents migrated keys from reaching a sideloaded reinstall after default uninstall (R1)', async () => {
    const f = await createProfileFixture({ trustTier: 'official', legacyKeys: { exa: 'official-only-secret' } })
    const { keyId } = await f.migration.migrate({ service: 'exa', extensionId: EXA_EXT_ID })
    expect(f.keyPool.snapshotEligibleKeys(f.store.getInstalled(EXA_EXT_ID)!, 'apiKeys')).toHaveLength(1)

    // Default uninstall preserves extension data (`removeData: false`), then user sideloads a local package with the same id.
    const installed = f.store.getInstalled(EXA_EXT_ID)!
    await f.installer.uninstall({ extensionId: EXA_EXT_ID, expectedGeneration: installed.generation, removeData: false })
    const validated = validateExtensionManifest(installed.manifest)
    if (!validated.ok) throw new Error(validated.errors.join('; '))
    await f.installer.install({
      source: 'local',
      path: join(f.root, 'mousse.exa.mousse-ext'),
      approvedAuthority: validated.authority,
      developerOverride: true
    })

    const localRecord = f.store.getInstalled(EXA_EXT_ID)!
    expect(localRecord.trustTier).toBe('local')
    expect(f.keyPool.snapshotEligibleKeys(localRecord, 'apiKeys')).toEqual([])
    expect(f.keyPool.getLiveKey(localRecord, 'apiKeys', keyId)).toBeUndefined()

    // Even if a replacement manifest redeclares `apiKeys` as `kind: 'secret'`, `ExtensionSecrets.read()` cannot read the pool.
    expect(f.secrets.read(`ext.${EXA_EXT_ID}.apiKeys`)).toBeUndefined()
    expect(f.secrets.read(`extpool.${EXA_EXT_ID}.apiKeys`)).toBeUndefined()
  })

  it('rejects migration into a full pool without leaving a pending journal that replays on restart (R12)', async () => {
    const f = await createProfileFixture({ trustTier: 'official', legacyKeys: { exa: 'legacy-33rd-key' } })
    const rec = f.store.getInstalled(EXA_EXT_ID)!
    for (let i = 0; i < 32; i++) {
      f.keyPool.addKey(rec, 'apiKeys', { label: `Key ${i + 1}`, secret: `pool-secret-${i + 1}` })
    }

    await expect(f.migration.migrate({ service: 'exa', extensionId: EXA_EXT_ID })).rejects.toMatchObject({
      code: 'key_pool_full'
    })
    expect(existsSync(f.migration.journalPath)).toBe(false)

    // User switches to free search and later frees a slot; restart must NOT replay the rejected move.
    await f.router.setSelection({ mode: 'free' })
    const firstKey = f.keyPool.list(rec, 'apiKeys')[0]!
    f.keyPool.removeKey(rec, 'apiKeys', firstKey.id)

    const restarted = new SearchKeyMigration({
      root: f.store.root,
      store: f.store,
      keyPool: f.keyPool,
      router: f.router,
      legacy: f.legacy
    })
    expect(await restarted.resumePending()).toBe(false)
    expect(f.router.getSelection()).toEqual({ mode: 'free' })
    expect(f.legacy.has('exa')).toBe(true)
    expect(f.keyPool.list(rec, 'apiKeys')).toHaveLength(31)
  })

  it('never deletes the only copy if the copied key disappears before retire, and never deletes a replacement legacy key (R2)', async () => {
    // Case A: copied row removed out-of-band right before retire -> legacy key stays intact.
    let removedOutOfBand = false
    const fA = await createProfileFixture({
      trustTier: 'official',
      legacyKeys: { exa: 'only-copy-secret' },
      onBeforeStage: (stage) => {
        if (stage === 'retire' && !removedOutOfBand) {
          removedOutOfBand = true
          const rec = fA.store.getInstalled(EXA_EXT_ID)!
          for (const k of fA.keyPool.list(rec, 'apiKeys')) fA.keyPool.removeKey(rec, 'apiKeys', k.id)
        }
      }
    })
    await expect(fA.migration.migrate({ service: 'exa', extensionId: EXA_EXT_ID })).rejects.toMatchObject({
      code: 'migration_verification_failed'
    })
    expect(fA.legacy.has('exa')).toBe(true)

    // Case B: interrupted before retire, user replaces legacy credential with a new key -> resume keeps the new legacy key.
    let crashed = false
    const fB = await createProfileFixture({
      trustTier: 'official',
      legacyKeys: { exa: 'original-legacy-secret' },
      onBeforeStage: (stage) => {
        if (stage === 'retire' && !crashed) {
          crashed = true
          throw new Error('crash before retire')
        }
      }
    })
    await expect(fB.migration.migrate({ service: 'exa', extensionId: EXA_EXT_ID })).rejects.toThrow('crash before retire')
    fB.legacy.values.exa = 'replacement-legacy-secret'

    const resumed = new SearchKeyMigration({
      root: fB.store.root,
      store: fB.store,
      keyPool: fB.keyPool,
      router: fB.router,
      legacy: fB.legacy
    })
    expect(await resumed.resumePending()).toBe(true)
    expect(await fB.legacy.readKey('exa')).toBe('replacement-legacy-secret')
    expect(fB.keyPool.list(fB.store.getInstalled(EXA_EXT_ID)!, 'apiKeys')).toHaveLength(1)
  })

  it('preserves explicit fallbackToFree:false and re-enables an existing disabled identical key during migration (R4 & R5)', async () => {
    const f = await createProfileFixture({ trustTier: 'official', legacyKeys: { exa: 'disabled-identical-secret' } })
    const rec = f.store.getInstalled(EXA_EXT_ID)!
    const added = f.keyPool.addKey(rec, 'apiKeys', { label: 'Old Disabled', secret: 'disabled-identical-secret' })
    f.keyPool.updateKey(rec, 'apiKeys', added.id, { disabled: true })
    await f.router.setSelection({ mode: 'extension', extensionId: EXA_EXT_ID, providerId: 'exa', fallbackToFree: false })

    await f.migration.migrate({ service: 'exa', extensionId: EXA_EXT_ID })

    expect(f.router.getSelection()).toEqual({
      mode: 'extension',
      extensionId: EXA_EXT_ID,
      providerId: 'exa',
      fallbackToFree: false
    })
    expect(f.legacy.has('exa')).toBe(false)
    const keys = f.keyPool.list(rec, 'apiKeys')
    expect(keys).toHaveLength(1)
    expect(keys[0]!.disabled).toBe(false)
    expect(f.keyPool.snapshotEligibleKeys(rec, 'apiKeys')).toHaveLength(1)
  })
})

describe('extensions.keyPool.* and extensions.search.* domain RPCs & secret redaction', () => {
  it('marks secret fields for routed write redaction', () => {
    expect(ROUTED_SECRET_KEYS['extensions.keyPool.add']).toContain('secret')
    expect(ROUTED_SECRET_KEYS['extensions.keyPool.replace']).toContain('secret')
  })

  it('serves the full key-pool and search settings lifecycle without ever returning raw secrets', async () => {
    const f = await createProfileFixture({ trustTier: 'official', legacyKeys: { exa: 'legacy-exa-999' } })
    const registry = new DomainHandlerRegistry()
    const services: ExtensionDomainServices = {
      store: f.store,
      catalog: f.catalog,
      installer: f.installer,
      secrets: f.secrets,
      keyPool: f.keyPool,
      searchAvailability: f.availability,
      searchFailover: f.router,
      searchMigration: f.migration,
      revisions: () => ({ revision: '1', catalog: '1' }),
      changed: async () => undefined
    }
    registerExtensionMethods(registry, async () => services)

    const guiContext = {
      connection: { id: 'c1', clientType: 'gui', capabilities: new Set<string>(), binding: { profileId: 'p1', epoch: 1 } }
    } as unknown as HandlerContext
    const call = async <T,>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      return (await registry.dispatch(guiContext, method, params)) as T
    }

    // Plain setSecret refuses `secretPool` slots.
    await expect(
      call('extensions.setSecret', { extensionId: EXA_EXT_ID, slot: 'apiKeys', value: 'raw-secret' })
    ).rejects.toThrow(/key pool/)

    // Add two keys, reorder, replace, checkAgain, disable, remove.
    const afterAdd1 = await call<ExtensionKeyPoolView>('extensions.keyPool.add', {
      extensionId: EXA_EXT_ID,
      key: 'apiKeys',
      label: 'Personal',
      secret: 'secret-one-aaa'
    })
    const afterAdd2 = await call<ExtensionKeyPoolView>('extensions.keyPool.add', {
      extensionId: EXA_EXT_ID,
      key: 'apiKeys',
      label: 'Work',
      secret: 'secret-two-bbb'
    })
    expect(afterAdd2.keys.map((k) => k.label)).toEqual(['Personal', 'Work'])
    expect(JSON.stringify(afterAdd2)).not.toContain('secret-one-aaa')
    expect(JSON.stringify(afterAdd2)).not.toContain('secret-two-bbb')

    const k1 = afterAdd1.keys[0]!.id
    const k2 = afterAdd2.keys[1]!.id

    const reordered = await call<ExtensionKeyPoolView>('extensions.keyPool.reorder', {
      extensionId: EXA_EXT_ID,
      key: 'apiKeys',
      orderedIds: [k2, k1]
    })
    expect(reordered.keys.map((k) => k.label)).toEqual(['Work', 'Personal'])

    const replaced = await call<ExtensionKeyPoolView>('extensions.keyPool.replace', {
      extensionId: EXA_EXT_ID,
      key: 'apiKeys',
      keyId: k1,
      secret: 'secret-one-rev2'
    })
    expect(replaced.keys.find((k) => k.id === k1)?.revision).toBe(2)
    expect(JSON.stringify(replaced)).not.toContain('secret-one-rev2')

    // Mark k2 exhausted and trigger Check again through RPC.
    await f.availability.recordOutcome({
      providerKey: EXA_PROVIDER_KEY,
      keyId: k2,
      attemptRevision: 1,
      outcome: { status: 'error', kind: 'key_exhausted', message: 'Budget spent' }
    })
    const checked = await call<ExtensionKeyPoolView>('extensions.keyPool.checkAgain', {
      extensionId: EXA_EXT_ID,
      key: 'apiKeys',
      keyId: k2
    })
    expect(checked.keys.find((k) => k.id === k2)?.availability.probeRequested).toBe(true)

    const removed = await call<ExtensionKeyPoolView>('extensions.keyPool.remove', {
      extensionId: EXA_EXT_ID,
      key: 'apiKeys',
      keyId: k2
    })
    expect(removed.keys.map((k) => k.id)).toEqual([k1])

    // Search settings status + select + consented legacy migration.
    const initialStatus = await call<SearchSettingsView>('extensions.search.status')
    expect(initialStatus.selection.mode).toBe('legacy')
    expect(initialStatus.legacyKeys).toEqual(['exa'])
    expect(initialStatus.migrationOffers).toHaveLength(1)
    expect(initialStatus.providers[0]).toMatchObject({
      extensionId: EXA_EXT_ID,
      providerId: 'exa',
      destinations: ['https://api.exa.ai'],
      enabledKeyCount: 1,
      available: true
    })

    const migrated = await call<SearchSettingsView>('extensions.search.migrateLegacyKey', {
      service: 'exa',
      extensionId: EXA_EXT_ID
    })
    expect(migrated.selection).toEqual({ mode: 'extension', extensionId: EXA_EXT_ID, providerId: 'exa' })
    expect(migrated.legacyKeys).toEqual([])
    expect(migrated.migrationOffers).toEqual([])
    expect(migrated.providers[0]?.enabledKeyCount).toBe(2)

    await f.availability.recordRouteStatus(EXA_PROVIDER_KEY, {
      activeRoute: EXA_PROVIDER_KEY,
      usingFreeFallback: true,
      reason: 'All keys spent'
    })
    const fallbackOff = await call<SearchSettingsView>('extensions.search.select', {
      mode: 'extension',
      extensionId: EXA_EXT_ID,
      providerId: 'exa',
      fallbackToFree: false
    })
    expect(fallbackOff.selection.fallbackToFree).toBe(false)
    expect(fallbackOff.routeStatus?.usingFreeFallback).toBe(false)
  })
})
