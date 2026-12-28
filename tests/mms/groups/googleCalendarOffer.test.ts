import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { runDaemonForeground } from '../../../src/cli/commands/service'
import { MousseMainService } from '../../../src/mms/MousseMainService'
import { ExtensionCatalogService, GOOGLE_CALENDAR_ID } from '../../../src/mms/extensions/ExtensionCatalogService'
import { OFFICIAL_REGISTRY_ID } from '../../../src/mms/extensions/trust'
import * as catalogue from '../../../src/mms/groups/runtime/calendarCatalogue'
import { calendarAction, daemonCalendarOwner } from '../../../src/mms/groups/runtime/calendarHost'
import { revisionFromValue } from '../../../src/mms/integrations/revision'
import type { DomainConnectionContext } from '../../../src/mms/protocol/domainRegistry'
import { runningService } from '../../../src/mms/ownership/MmsOwnerLease'
import { deriveEffectiveAuthority } from '../../../src/shared/extensions/manifest'
import type { ExtensionCatalog, ExtensionManifest, InstalledExtensionRecord } from '../../../src/shared/extensions/types'
import { catalogBytes, createHarness, keyPair, release, signEnvelope } from '../../extensions/extensionFixtures'

// Replace only the compiled-in public pin. Both signature checks use the real verifier.
const pins = vi.hoisted(() => ({} as Record<string, string>))
vi.mock('../../../src/mms/extensions/trust', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/mms/extensions/trust')>(),
  OFFICIAL_REGISTRY_PUBLIC_KEYS: pins
}))

const identity = { profileId: 'profile', groupId: 'group', owner: 'owner', memberId: 'member',
  nativeProfile: 'native', epoch: 'epoch', stay: 'stay' }

function fixture(now: Date) {
  const version = '1.0.1'
  const sha256 = '4f02fe4584e0bf7d08144de6ed6b08f3c8728ac266138d53cfc36d6beda0b7cc'
  const manifest: ExtensionManifest = {
    schemaVersion: 1, id: GOOGLE_CALENDAR_ID, name: 'Google Calendar', version, publisher: 'mousse',
    engines: { mousse: '*' }, permissions: ['mcp:local-process'],
    contributes: { mcpServers: [{ id: 'google-calendar', name: 'Calendar', transport: 'stdio',
      command: '${extensionRoot}/bin/server.mjs' }] }
  }
  const approvedAuthority = deriveEffectiveAuthority(manifest)
  const generatedAt = new Date(now.getTime() - 60_000).toISOString()
  const expiresAt = new Date(now.getTime() + 3600_000).toISOString()
  const record: InstalledExtensionRecord = {
    extensionId: manifest.id, version, generation: 1, status: 'ready',
    source: { kind: 'registry', registryId: OFFICIAL_REGISTRY_ID }, trustTier: 'official',
    target: 'universal', sha256, manifest, ignoredContributions: [], approvedAuthority,
    threadPolicy: 'off', autoUpdate: false, installedAt: generatedAt, updatedAt: generatedAt
  }
  const data: ExtensionCatalog = JSON.parse(Buffer.from(catalogBytes({
    releases: [release(version, { sha256 })], catalogVersion: 17, expiresAt
  })).toString())
  data.generatedAt = generatedAt
  data.publishers = [{ id: 'mousse', displayName: 'Mousse', trustTier: 'official' }]
  const entry = data.extensions[0]
  entry.id = manifest.id
  entry.publisher = manifest.publisher
  entry.versions[0].publishedAt = generatedAt
  Object.assign(entry.versions[0].targets[0], { size: 7156, effectiveAuthority: approvedAuthority })
  return { data, record }
}

it('keeps custom pins marketplace-only and invalidates a lease on expiry and installation fencing', async () => {
  const h = await createHarness()
  const stop = new AbortController()
  try {
    const { data, record } = fixture(h.clock.now)
    await h.store.publishRecord(record.extensionId, record)
    await h.installer.startup()
    const read = catalogue.googleCalendarInstallations(() => h, stop.signal)
    const accept = async () => {
      const bytes = Buffer.from(JSON.stringify(data))
      await h.catalog.acceptCatalog(h.registry, bytes, signEnvelope(bytes, h.privateKey))
    }
    delete pins.k1
    await accept()
    expect(await h.catalog.getCached(h.registry.id)).toBeDefined()
    expect(read(identity)).toBeUndefined()
    pins.k1 = h.registry.publicKeys.k1
    expect(read(identity)).toBeUndefined()
    await accept()
    const first = read(identity)!
    expect(first.google?.current()).toBe(true)
    await accept()
    expect(read({ ...identity })).toBe(first)
    const picker = vi.fn(async () => 'synthetic client')
    const approval = daemonCalendarOwner(read, picker)(identity)!
    const { installationId } = first.google!
    const consume = () => approval.consumeOwnerAction('connect', installationId, stop.signal)
    expect(consume()).toBe(false)
    const connection = { clientType: 'gui', lifetime: stop.signal,
      binding: { profileId: identity.profileId, epoch: 1 } } as DomainConnectionContext
    const tool = revisionFromValue(['group-calendar-provider', identity.profileId, identity.groupId,
      first.isolatedProfileId, identity.owner, installationId, record.sha256, 'https://accounts.google.com'])
    const click = (toolId: string) => calendarAction(connection, connection.binding!, 'connect',
      identity.groupId, toolId, async () => [consume(), consume()])
    expect(await click('another')).toEqual([false, false])
    expect(await click(tool)).toEqual([true, false])
    const pick = () => approval.pickClient!(stop.signal)
    expect(await pick()).toBeUndefined()
    await calendarAction(connection, connection.binding!, 'connect', identity.groupId, tool, async () => {
      expect(consume()).toBe(true)
      expect(await pick()).toBeUndefined()
      approval.revoke(installationId)
      expect(await pick()).toBe('synthetic client')
      expect(await pick()).toBeUndefined()
    })
    expect(picker).toHaveBeenCalledOnce()
    const lost = new AbortController()
    picker.mockImplementationOnce(async () => { lost.abort(); return 'late client' })
    await calendarAction(connection, connection.binding!, 'connect', identity.groupId, tool, async () => {
      expect(approval.consumeOwnerAction('connect', installationId, lost.signal)).toBe(true)
      approval.revoke(installationId)
      expect(await pick()).toBeUndefined()
    })
    const changed = read({ ...identity, stay: 'new' })!
    expect(first.lifetime.aborted).toBe(true)
    expect(changed.isolatedProfileId).not.toBe(first.isolatedProfileId)
    h.clock.now = new Date(data.expiresAt)
    expect(changed.google?.current()).toBe(false)
    expect(changed.lifetime.aborted).toBe(true)
    expect(read(identity)).toBeUndefined()
    data.catalogVersion++
    data.expiresAt = new Date(h.clock.now.getTime() + 3600_000).toISOString()
    data.extensions[0].versions[0].targets[0].sha256 = 'a'.repeat(64)
    await accept()
    expect(read(identity)).toBeUndefined()
    data.catalogVersion++
    data.extensions[0].versions[0].targets[0].sha256 = record.sha256
    await accept()
    await h.store.publishRecord(record.extensionId, { ...record,
      approvedAuthority: { ...record.approvedAuthority, localCommands: [] } })
    expect(read(identity)).toBeUndefined()
    await h.store.publishRecord(record.extensionId, record)
    const recovered = read(identity)!
    expect(recovered.google?.current()).toBe(true)
    await h.installer.setEnabled({ extensionId: record.extensionId, enabled: false, expectedGeneration: 1 })
    expect(recovered.lifetime.aborted).toBe(true)
    expect(read(identity)).toBeUndefined()
  } finally {
    stop.abort()
    delete pins.k1
    await h.cleanup()
  }
})

it('binds the signed offer through foreground startup without any account or process and revokes it on sync', async () => {
  const home = mkdtempSync(join(tmpdir(), 'group-google-'))
  const exitCode = process.exitCode
  const stop = new AbortController()
  const start = vi.spyOn(MousseMainService.prototype, 'start')
  const build = vi.spyOn(catalogue, 'createCalendarCatalogue')
  vi.spyOn(ExtensionCatalogService.prototype, 'syncDue').mockResolvedValue([])
  vi.stubEnv('MOUSSE_HOME', home)
  const running = runDaemonForeground({ homeDir: home, skipSignals: true, stopSignal: stop.signal, onLog: () => {} })
  try {
    await vi.waitFor(() => expect(runningService(home)?.endpoint).toBeTruthy(), { timeout: 60_000, interval: 50 })
    const owner = start.mock.contexts[0] as MousseMainService
    const { store, catalog, installer } = owner.extensions
    const scope = { ...identity, profileId: owner.profileId }
    const read = (build.mock.results[0].value as ReturnType<typeof catalogue.createCalendarCatalogue>).installations
    expect(read(scope)).toBeUndefined()
    const { data, record } = fixture(new Date())
    await store.publishRecord(record.extensionId, record)
    await installer.startup()
    expect(read(scope)).toBeUndefined()
    const { privateKey, publicPem } = keyPair()
    pins.k1 = publicPem
    const registry = { ...await catalog.getRegistry(OFFICIAL_REGISTRY_ID), publicKeys: { k1: publicPem } }
    const accept = async () => {
      const bytes = Buffer.from(JSON.stringify(data))
      await catalog.acceptCatalog(registry, bytes, signEnvelope(bytes, privateKey))
    }
    await accept()
    expect(read({ ...scope, profileId: 'missing' })).toBeUndefined()
    const offer = read(scope)!
    expect(offer.google?.current()).toBe(true)
    expect(offer.servers).toEqual([])
    expect(offer.catalogue).toEqual([])
    data.catalogVersion++
    data.revocations.push({ extensionId: record.extensionId, sha256: record.sha256, reason: 'withdrawn', revokedAt: new Date().toISOString() })
    await accept()
    expect(offer.lifetime.aborted).toBe(true)
    expect(offer.google?.current()).toBe(false)
    expect(read(scope)).toBeUndefined()
  } finally {
    stop.abort()
    try { await running } finally {
      delete pins.k1
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      process.exitCode = exitCode
      rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    }
  }
}, 90_000)
