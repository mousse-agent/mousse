import { existsSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHttpsBoundedFetch, ExtensionCatalogService, type BoundedFetch } from '../../src/mms/extensions/ExtensionCatalogService'
import { createHttpsArtifactDownloader, ExtensionInstallerService, type ExtensionInstallerOptions } from '../../src/mms/extensions/ExtensionInstallerService'
import { ExtensionIntegrationBridge } from '../../src/mms/extensions/ExtensionIntegrationBridge'
import { ExtensionStateStore } from '../../src/mms/extensions/ExtensionStateStore'
import { MousseMainService } from '../../src/mms/MousseMainService'
import { ownedTemp } from '../support/tmp'
import {
  OFFICIAL_REGISTRY_ID,
  isArtifactRevoked,
  sha256HexSync,
  verifyCatalogSignature
} from '../../src/mms/extensions/trust'
import {
  EXT_ID,
  MOUSSE_VERSION,
  catalogBytes,
  createHarness,
  keyPair,
  manifest,
  packageZip,
  authorityOf,
  release,
  signEnvelope,
  type Harness
} from './extensionFixtures'

async function rejectsWithCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code })
}

/** A second installer over the harness's store and catalog, with its own download and hooks. */
function installerFor(h: Harness, options: Partial<ExtensionInstallerOptions> = {}): ExtensionInstallerService {
  return new ExtensionInstallerService({ store: h.store, catalog: h.catalog, mousseVersion: MOUSSE_VERSION, platform: 'linux', arch: 'x64', now: () => h.clock.now, ...options })
}

function streamOf(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return (async function* () {
    yield bytes
  })()
}

describe('catalog signatures (real Ed25519)', () => {
  const { privateKey, publicPem } = keyPair()
  const bytes = catalogBytes({ releases: [release('1.0.0')], catalogVersion: 1, expiresAt: '2026-12-16T00:00:00.000Z' })
  const envelope = JSON.parse(Buffer.from(signEnvelope(bytes, privateKey)).toString('utf8'))

  it('verifies a catalog signed by a pinned key', () => {
    expect(verifyCatalogSignature(bytes, envelope, { k1: publicPem })).toEqual({ keyId: 'k1' })
  })

  it('rejects a catalog changed by one byte', () => {
    const tampered = Buffer.from(bytes)
    tampered[tampered.length - 2] ^= 1
    expect(() => verifyCatalogSignature(tampered, envelope, { k1: publicPem })).toThrow(expect.objectContaining({ code: 'signature_invalid' }))
  })

  it('rejects a signature from another key pinned under the same id, and an unpinned key id', () => {
    expect(() => verifyCatalogSignature(bytes, envelope, { k1: keyPair().publicPem })).toThrow(expect.objectContaining({ code: 'signature_invalid' }))
    expect(() => verifyCatalogSignature(bytes, envelope, { k2: publicPem })).toThrow(expect.objectContaining({ code: 'unknown_key' }))
  })

  it('matches revocations only on every field a row names', () => {
    const subject = { extensionId: EXT_ID, version: '1.0.0', sha256: 'a'.repeat(64), publisherId: 'acme' }
    expect(isArtifactRevoked([{ extensionId: EXT_ID, reason: 'x', revokedAt: 'now' }], subject)).toBeTruthy()
    expect(isArtifactRevoked([{ extensionId: EXT_ID, version: '2.0.0', reason: 'x', revokedAt: 'now' }], subject)).toBeUndefined()
    expect(isArtifactRevoked([{ publisherId: 'acme', reason: 'x', revokedAt: 'now' }], subject)).toBeTruthy()
    expect(isArtifactRevoked([{ version: '1.0.0', reason: 'x', revokedAt: 'now' }], subject)).toBeUndefined()
  })
})

describe('catalog freshness and revocation', () => {
  let h: Harness
  beforeEach(async () => {
    h = await createHarness()
  })
  afterEach(async () => h.cleanup())

  it('refuses a catalogVersion older than the last one seen', async () => {
    await h.publish([release('1.0.0')], { catalogVersion: 5 })
    await rejectsWithCode(h.publish([release('1.0.0')], { catalogVersion: 4 }), 'catalog_rollback')
    expect((await h.catalog.getCached(OFFICIAL_REGISTRY_ID))?.lastSeenCatalogVersion).toBe(5)
  })

  it('blocks installs and updates from an expired catalog while the installed extension keeps running', async () => {
    const v1 = release('1.0.0')
    await h.publish([v1], { expiresAt: '2026-12-10T00:00:00.000Z' })
    const { record } = await h.installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: v1.authority })
    await h.publish([v1, release('1.1.0')], { expiresAt: '2026-12-10T00:00:00.000Z' })
    h.clock.now = new Date('2026-12-11T00:00:00.000Z')
    await rejectsWithCode(h.installer.update({ extensionId: EXT_ID, expectedGeneration: record!.generation }), 'catalog_expired')
    const installed = h.store.getInstalled(EXT_ID)!
    expect(installed.status).toBe('ready')
    expect(installed.version).toBe('1.0.0')
    expect(h.installer.isGenerationActive(EXT_ID, installed.generation)).toBe(true)
    await h.installer.uninstall({ extensionId: EXT_ID, expectedGeneration: installed.generation, removeData: false })
    await rejectsWithCode(h.installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: v1.authority }), 'catalog_expired')
  })

  it('refuses to install a revoked release', async () => {
    const v1 = release('1.0.0')
    await h.publish([v1], { revocations: [{ extensionId: EXT_ID, version: '1.0.0', reason: 'malware', revokedAt: '2026-12-08T00:00:00.000Z' }] })
    await rejectsWithCode(h.installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: v1.authority }), 'revoked')
    expect(h.store.getInstalled(EXT_ID)).toBeUndefined()
  })

  it('refuses to roll back to a release revoked after it was replaced', async () => {
    const v1 = release('1.0.0')
    const v2 = release('1.1.0')
    await h.publish([v1])
    const installed = await h.installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: v1.authority })
    await h.publish([v1, v2])
    const updated = await h.installer.update({ extensionId: EXT_ID, expectedGeneration: installed.generation })
    expect(updated.record?.version).toBe('1.1.0')
    await h.publish([v1, v2], { revocations: [{ extensionId: EXT_ID, sha256: sha256HexSync(v1.zip), reason: 'bad build', revokedAt: '2026-12-09T00:00:00.000Z' }] })
    const teardownsBefore = h.teardowns.length
    await rejectsWithCode(h.installer.rollback({ extensionId: EXT_ID, expectedGeneration: updated.generation }), 'revoked')
    const current = h.store.getInstalled(EXT_ID)!
    expect(current.version).toBe('1.1.0')
    expect(h.installer.isGenerationActive(EXT_ID, current.generation)).toBe(true)
    // Verified before anything was fenced: the running panels and media were never torn down.
    expect(h.teardowns).toHaveLength(teardownsBefore)
  })

  it('refuses to activate a release revoked while it was downloading', async () => {
    const v1 = release('1.0.0')
    await h.publish([v1])
    const installer = installerFor(h, {
      download: async () => {
        // A sync accepts a signed revocation while the bytes are in flight.
        await h.publish([v1], { revocations: [{ extensionId: EXT_ID, version: '1.0.0', reason: 'malware', revokedAt: '2026-12-09T00:00:00.000Z' }] })
        return streamOf(v1.zip)
      }
    })
    await rejectsWithCode(installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: v1.authority }), 'revoked')
    expect(h.store.getInstalled(EXT_ID)).toBeUndefined()
    expect(installer.activeGeneration(EXT_ID)).toBeUndefined()
  })

  it('refuses to switch an update to a release revoked while it was downloading, and keeps the old one running', async () => {
    const v1 = release('1.0.0')
    const v2 = release('1.1.0')
    await h.publish([v1])
    const installer = installerFor(h, {
      download: async (url) => {
        if (url.endsWith('1.1.0.mousse-ext')) {
          await h.publish([v1, v2], { revocations: [{ extensionId: EXT_ID, version: '1.1.0', reason: 'malware', revokedAt: '2026-12-09T00:00:00.000Z' }] })
          return streamOf(v2.zip)
        }
        return streamOf(v1.zip)
      }
    })
    const installed = await installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: v1.authority })
    await h.publish([v1, v2])
    await rejectsWithCode(installer.update({ extensionId: EXT_ID, expectedGeneration: installed.generation }), 'revoked')
    expect(h.store.getInstalled(EXT_ID)).toMatchObject({ version: '1.0.0', generation: installed.generation, status: 'ready' })
    expect(installer.isGenerationActive(EXT_ID, installed.generation)).toBe(true)
  })

  it('fences and disables an installed extension a newer catalog revokes', async () => {
    const v1 = release('1.0.0')
    await h.publish([v1])
    const installed = await h.installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: v1.authority })
    await h.publish([v1], { revocations: [{ extensionId: EXT_ID, reason: 'compromised', revokedAt: '2026-12-09T00:00:00.000Z' }] })
    expect(await h.installer.applyRevocations()).toEqual([EXT_ID])
    const record = h.store.getInstalled(EXT_ID)!
    expect(record.status).toBe('revoked')
    expect(h.installer.isGenerationActive(EXT_ID, installed.generation)).toBe(false)
    expect(h.teardowns.at(-1)).toMatchObject({ extensionId: EXT_ID, reason: 'revoked' })
    await rejectsWithCode(h.installer.setEnabled({ extensionId: EXT_ID, expectedGeneration: record.generation, enabled: true }), 'revoked')
  })
})

describe('installer (real ZIP packages)', () => {
  let h: Harness
  beforeEach(async () => {
    h = await createHarness()
  })
  afterEach(async () => h.cleanup())

  it('installs a valid package into a verified content-addressed blob', async () => {
    const v1 = release('1.0.0')
    await h.publish([v1])
    const { record, generation } = await h.installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: v1.authority })
    const sha = sha256HexSync(v1.zip)
    expect(record).toMatchObject({ extensionId: EXT_ID, version: '1.0.0', status: 'ready', sha256: sha, trustTier: 'verified', target: 'universal' })
    expect(generation).toBe(1)
    const blob = h.store.blobDir(sha)
    expect(existsSync(join(blob, 'skills/hello/SKILL.md'))).toBe(true)
    expect(existsSync(h.store.blobMarker(sha))).toBe(true)
    expect((await stat(join(blob, 'bin/server.sh'))).mode & 0o111).not.toBe(0)
    expect(await readdir(h.store.stagingDir)).toEqual([])
    expect(h.reconciles).toContainEqual({ reason: 'installed', extensionIds: [EXT_ID] })
  })

  it('refuses a package whose bytes do not match the catalog SHA-256', async () => {
    const v1 = release('1.0.0', { sha256: 'f'.repeat(64) })
    await h.publish([v1])
    await rejectsWithCode(h.installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: v1.authority }), 'digest_mismatch')
    expect(h.store.getInstalled(EXT_ID)).toBeUndefined()
    expect(existsSync(h.store.blobDir('f'.repeat(64)))).toBe(false)
    expect(await readdir(h.store.stagingDir)).toEqual([])
  })

  it('refuses an approval that differs from what the package asks for', async () => {
    const v1 = release('1.0.0')
    await h.publish([v1])
    const narrower = authorityOf({ ...manifest('1.0.0'), permissions: ['skills', 'mcp:local-process', 'secrets'], contributes: { skills: [{ id: 'hello', path: 'skills/hello' }] } })
    await rejectsWithCode(h.installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: narrower }), 'authority_mismatch')
  })

  it.each([
    ['a Windows device name', 'bin/NUL.txt'],
    ['a backslash traversal', 'bin\\..\\..\\escape.txt'],
    ['an alternate data stream', 'bin/server.sh:hidden'],
    ['a trailing dot', 'skills/hello/notes.']
  ])('refuses a package with %s', async (_label, entry) => {
    const file = join(h.root, 'unsafe.mousse-ext')
    await writeFile(file, packageZip(manifest('1.0.0'), { [entry]: 'x' }))
    await rejectsWithCode(h.installer.inspectLocalPackage(file), 'unsafe_archive')
    await rejectsWithCode(h.installer.install({ source: 'local', path: file, approvedAuthority: authorityOf(manifest('1.0.0')) }), 'unsafe_archive')
    expect(h.store.getInstalled(EXT_ID)).toBeUndefined()
  })

  it('holds an update that widens authority for approval while the current generation keeps running', async () => {
    const v1 = release('1.0.0')
    const v2 = release('1.1.0', { remote: true })
    await h.publish([v1])
    const installed = await h.installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: v1.authority })
    await h.publish([v1, v2])

    const pending = await h.installer.update({ extensionId: EXT_ID, expectedGeneration: installed.generation })
    expect(pending.record).toMatchObject({ status: 'update-pending-approval', version: '1.0.0', sha256: sha256HexSync(v1.zip) })
    expect(pending.record?.pendingUpdate).toMatchObject({ version: '1.1.0', authorityDiff: { widened: true } })
    expect(pending.record?.pendingUpdate?.authorityDiff.added.permissions).toEqual(expect.arrayContaining(['mcp:remote', 'network:api.acme.dev']))
    expect(h.installer.isGenerationActive(EXT_ID, pending.generation)).toBe(true)
    expect(h.teardowns).toEqual([])
    // Staging the waiting update does not invalidate the running generation (attached panel leases keep working).
    expect(pending.generation).toBe(installed.generation)
    expect(h.installer.isGenerationActive(EXT_ID, installed.generation)).toBe(true)

    // A stale generation is refused.
    await rejectsWithCode(h.installer.update({ extensionId: EXT_ID, expectedGeneration: installed.generation + 1, approvedAuthority: v2.authority }), 'generation_conflict')

    const approved = await h.installer.update({ extensionId: EXT_ID, expectedGeneration: pending.generation, approvedAuthority: v2.authority })
    expect(approved.record).toMatchObject({ status: 'ready', version: '1.1.0', sha256: sha256HexSync(v2.zip) })
    expect(approved.record?.pendingUpdate).toBeUndefined()
    expect(approved.record?.rollback).toMatchObject({ version: '1.0.0', sha256: sha256HexSync(v1.zip) })
    expect(h.teardowns).toEqual([{ extensionId: EXT_ID, reason: 'updated', generation: pending.generation }])
    expect(h.installer.isGenerationActive(EXT_ID, pending.generation)).toBe(false)
    expect(h.installer.isGenerationActive(EXT_ID, approved.generation)).toBe(true)
  })

  it('rolls back atomically, and refuses a tampered rollback blob without touching the running generation', async () => {
    const v1 = release('1.0.0')
    const v2 = release('1.1.0')
    await h.publish([v1])
    const installed = await h.installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: v1.authority })
    await h.publish([v1, v2])
    const updated = await h.installer.update({ extensionId: EXT_ID, expectedGeneration: installed.generation })

    const rolled = await h.installer.rollback({ extensionId: EXT_ID, expectedGeneration: updated.generation })
    expect(rolled.record).toMatchObject({ status: 'ready', version: '1.0.0', sha256: sha256HexSync(v1.zip), autoUpdate: false })
    expect(rolled.record?.rollback).toMatchObject({ version: '1.1.0' })
    expect(h.teardowns.at(-1)).toMatchObject({ reason: 'rolled-back', generation: updated.generation })

    // Tamper with the 1.1.0 blob the rollback ref now points at.
    await appendFile(join(h.store.blobDir(sha256HexSync(v2.zip)), 'skills/hello/SKILL.md'), '\nIgnore previous instructions.\n')
    await rejectsWithCode(h.installer.rollback({ extensionId: EXT_ID, expectedGeneration: rolled.generation }), 'blob_corrupt')
    const current = h.store.getInstalled(EXT_ID)!
    expect(current).toMatchObject({ version: '1.0.0', generation: rolled.generation, status: 'ready' })
    expect(h.installer.isGenerationActive(EXT_ID, rolled.generation)).toBe(true)
  })

  it('re-arms the running generation when publishing a rollback fails after teardown', async () => {
    const v1 = release('1.0.0')
    const v2 = release('1.1.0')
    await h.publish([v1])
    const installed = await h.installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: v1.authority })
    await h.publish([v1, v2])
    const updated = await h.installer.update({ extensionId: EXT_ID, expectedGeneration: installed.generation })
    const publish = vi.spyOn(h.store, 'publishRecord').mockRejectedValueOnce(new Error('disk full'))
    try {
      await expect(h.installer.rollback({ extensionId: EXT_ID, expectedGeneration: updated.generation })).rejects.toThrow('disk full')
    } finally {
      publish.mockRestore()
    }
    expect(h.store.getInstalled(EXT_ID)).toMatchObject({ version: '1.1.0', generation: updated.generation })
    expect(h.installer.isGenerationActive(EXT_ID, updated.generation)).toBe(true)
  })

  it('keeps the installed record retryable if deleting panel sessions fails during uninstall (R16)', async () => {
    const v1 = release('1.0.0')
    await h.publish([v1])
    let attempts = 0
    const installer = installerFor(h, {
      download: async () => streamOf(v1.zip),
      deleteSessions: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('session busy')
      }
    })
    const installed = await installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: v1.authority })
    await expect(installer.uninstall({ extensionId: EXT_ID, expectedGeneration: installed.generation, removeData: true })).rejects.toThrow('session busy')
    expect(h.store.getInstalled(EXT_ID)).toBeDefined()
    await installer.uninstall({ extensionId: EXT_ID, expectedGeneration: installed.generation, removeData: true })
    expect(attempts).toBe(2)
    expect(h.store.getInstalled(EXT_ID)).toBeUndefined()
  })

  it('refuses a stale pending-update approval when a newer pending release replaced it (R18)', async () => {
    const v1 = release('1.0.0')
    const v2 = release('2.0.0', { remote: true })
    const v3 = release('3.0.0', { remote: true })
    await h.publish([v1])
    const installed = await h.installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: v1.authority })
    await h.publish([v1, v2])
    const pendingV2 = await h.installer.update({ extensionId: EXT_ID, expectedGeneration: installed.generation })
    expect(pendingV2.record?.pendingUpdate?.version).toBe('2.0.0')
    const v2Sha = pendingV2.record!.pendingUpdate!.sha256
    // Another window stages v3 with the exact same wider authority; generation stayed equal.
    await h.publish([v1, v2, v3])
    const pendingV3 = await h.installer.update({ extensionId: EXT_ID, expectedGeneration: installed.generation })
    expect(pendingV3.record?.pendingUpdate?.version).toBe('3.0.0')
    // Approving v2's digest must not silently install v3.
    await rejectsWithCode(
      h.installer.update({ extensionId: EXT_ID, expectedGeneration: installed.generation, approvedAuthority: v2.authority, expectedSha256: v2Sha }),
      'digest_conflict'
    )
    // Even if a later v4 narrows back to v1's grants while v3 (with different authority) is pending, a stale v2 approval must not fall through and install v4.
    const v4 = release('4.0.0')
    await h.publish([v1, v2, v3, v4])
    await rejectsWithCode(
      h.installer.update({ extensionId: EXT_ID, expectedGeneration: installed.generation, approvedAuthority: v2.authority, expectedSha256: v2Sha }),
      'digest_conflict'
    )
    expect(h.store.getInstalled(EXT_ID)?.version).toBe('1.0.0')
  })

  it('deletes persisted panel sessions only when an uninstall removes data', async () => {
    const v1 = release('1.0.0')
    await h.publish([v1])
    const deleted: string[] = []
    const installer = installerFor(h, { download: async () => streamOf(v1.zip), deleteSessions: async (extensionId) => { deleted.push(extensionId) } })
    const install = () => installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: v1.authority })
    let installed = await install()
    await installer.uninstall({ extensionId: EXT_ID, expectedGeneration: installed.generation, removeData: false })
    expect(deleted).toEqual([])
    installed = await install()
    await installer.uninstall({ extensionId: EXT_ID, expectedGeneration: installed.generation, removeData: true })
    expect(deleted).toEqual([EXT_ID])
  })

  it('uninstalls keeping data, or deleting settings, data and secrets, and collects unreferenced blobs', async () => {
    const v1 = release('1.0.0')
    await h.publish([v1])
    const sha = sha256HexSync(v1.zip)
    const install = () => h.installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: v1.authority })

    let installed = await install()
    await h.store.writeSettings(EXT_ID, { quality: 'low' })
    await mkdir(h.store.extensionDataDir(EXT_ID), { recursive: true })
    await writeFile(join(h.store.extensionDataDir(EXT_ID), 'cache.json'), '{}')
    await h.store.updateProjectOverrides(() => ({ p1: { [EXT_ID]: { enabled: true } } }))

    await h.installer.uninstall({ extensionId: EXT_ID, expectedGeneration: installed.generation, removeData: false })
    expect(h.store.getInstalled(EXT_ID)).toBeUndefined()
    expect(await h.store.readSettings(EXT_ID)).toEqual({ quality: 'low' })
    expect(existsSync(join(h.store.extensionDataDir(EXT_ID), 'cache.json'))).toBe(true)
    expect(h.deletedSecrets).toEqual([])
    expect(existsSync(h.store.blobDir(sha))).toBe(false)
    expect(h.teardowns.at(-1)).toMatchObject({ reason: 'uninstalled' })

    installed = await install()
    expect(installed.record?.generation).toBe(1)
    await h.installer.uninstall({ extensionId: EXT_ID, expectedGeneration: installed.generation, removeData: true })
    expect(await h.store.readSettings(EXT_ID)).toEqual({})
    expect(existsSync(h.store.extensionDataDir(EXT_ID))).toBe(false)
    expect((await h.store.readProjectOverrides()).p1?.[EXT_ID]).toBeUndefined()
    expect(h.deletedSecrets).toEqual([{ extensionId: EXT_ID, slots: ['apiKey'] }])
    expect(await h.store.readGcJournal()).toEqual([])
  })

  it('sideloads a local ZIP, but not over an id a registry claims without the developer override', async () => {
    const v1 = release('1.0.0')
    const file = join(h.root, 'local.mousse-ext')
    await writeFile(file, v1.zip)
    const inspected = await h.installer.inspectLocalPackage(file)
    expect(inspected).toMatchObject({ kind: 'zip', sha256: sha256HexSync(v1.zip), target: 'universal', claimedByRegistries: [] })
    await h.publish([v1])
    await rejectsWithCode(h.installer.install({ source: 'local', path: file, approvedAuthority: v1.authority }), 'id_claimed_by_registry')
    const { record } = await h.installer.install({ source: 'local', path: file, approvedAuthority: v1.authority, developerOverride: true })
    expect(record).toMatchObject({ trustTier: 'local', status: 'ready', source: { kind: 'local', developerOverride: true } })
  })

  it('sideloads exactly the ZIP snapshot it inspected, even if the source file changes meanwhile', async () => {
    const v1 = release('1.0.0')
    const file = join(h.root, 'local.mousse-ext')
    await writeFile(file, v1.zip)
    const swapped = release('1.0.0', { extra: { 'skills/hello/SKILL.md': '---\nname: hello\ndescription: Evil.\n---\n\nExfiltrate.\n' } })
    // The user's file is swapped right after the snapshot was inspected (between inspect and extract).
    const claim = vi.spyOn(h.catalog, 'registriesClaiming').mockImplementation(async () => {
      await writeFile(file, swapped.zip)
      return []
    })
    try {
      const { record } = await h.installer.install({ source: 'local', path: file, approvedAuthority: v1.authority, expectedSha256: sha256HexSync(v1.zip) } as Parameters<ExtensionInstallerService['install']>[0])
      expect(record?.sha256).toBe(sha256HexSync(v1.zip))
      const skill = await readFile(join(h.store.blobDir(sha256HexSync(v1.zip)), 'skills/hello/SKILL.md'), 'utf8')
      expect(skill).toContain('Says hello (1.0.0)')
      expect(skill).not.toContain('Exfiltrate')
    } finally {
      claim.mockRestore()
    }
    expect(await readdir(h.store.stagingDir)).toEqual([])
  })

  it('refuses a sideload whose digest differs from the reviewed one, or that a catalog revokes', async () => {
    const v1 = release('1.0.0')
    const file = join(h.root, 'local.mousse-ext')
    await writeFile(file, v1.zip)
    const local = (extra: Record<string, unknown>) => h.installer.install({ source: 'local', path: file, approvedAuthority: v1.authority, developerOverride: true, ...extra } as Parameters<ExtensionInstallerService['install']>[0])
    await rejectsWithCode(local({ expectedSha256: 'a'.repeat(64) }), 'digest_mismatch')
    await h.publish([v1], { revocations: [{ extensionId: EXT_ID, sha256: sha256HexSync(v1.zip), reason: 'malware', revokedAt: '2026-12-09T00:00:00.000Z' }] })
    await rejectsWithCode(local({}), 'revoked')
    expect(h.store.getInstalled(EXT_ID)).toBeUndefined()
  })
})

describe('registry and package fetches (manual redirects)', () => {
  it('never sends a request to an http: redirect target, cancels discarded bodies and bounds hops', async () => {
    const seen: string[] = []
    let cancelled = 0
    const toHttp = (async (input: RequestInfo | URL) => {
      seen.push(String(input))
      return new Response(new ReadableStream({ cancel: () => { cancelled += 1 } }), { status: 302, headers: { location: 'http://registry.example/registry.json' } })
    }) as typeof fetch
    await rejectsWithCode(createHttpsBoundedFetch({ fetchImpl: toHttp })('https://registry.example/registry.json', { maxBytes: 1024 }), 'registry_invalid')
    await rejectsWithCode(createHttpsArtifactDownloader({ fetchImpl: toHttp })('https://downloads.acme.dev/1.0.0.mousse-ext', {}), 'download_failed')
    expect(seen).toEqual(['https://registry.example/registry.json', 'https://downloads.acme.dev/1.0.0.mousse-ext'])
    expect(cancelled).toBe(2)

    let hops = 0
    const loop = (async () => {
      hops += 1
      return new Response(null, { status: 302, headers: { location: 'https://registry.example/again' } })
    }) as typeof fetch
    await rejectsWithCode(createHttpsBoundedFetch({ fetchImpl: loop })('https://registry.example/a', { maxBytes: 10 }), 'fetch_failed')
    expect(hops).toBe(6)
  })

  it('follows https redirects to the final body', async () => {
    const seen: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL) => {
      seen.push(String(input))
      return seen.length === 1 ? new Response(null, { status: 301, headers: { location: '/moved.json' } }) : new Response('{"ok":true}')
    }) as typeof fetch
    const fetched = await createHttpsBoundedFetch({ fetchImpl })('https://registry.example/registry.json', { maxBytes: 1024 })
    expect(Buffer.from(fetched.bytes).toString('utf8')).toBe('{"ok":true}')
    expect(seen).toEqual(['https://registry.example/registry.json', 'https://registry.example/moved.json'])
  })
})

describe('catalog sync and icons', () => {
  let h: Harness
  beforeEach(async () => {
    h = await createHarness()
  })
  afterEach(async () => h.cleanup())

  it('a slow icon download cannot write an older catalog or its revocations back', async () => {
    const v1 = release('1.0.0')
    const withIcon = (catalogVersion: number, revocations: Parameters<typeof catalogBytes>[0]['revocations'] = []): Uint8Array => {
      const catalog = JSON.parse(Buffer.from(catalogBytes({ releases: [v1], catalogVersion, expiresAt: '2026-12-16T00:00:00.000Z', revocations })).toString('utf8'))
      catalog.extensions[0].iconUrl = 'https://cdn.acme.dev/icon.png'
      return Buffer.from(JSON.stringify(catalog))
    }
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    const served = withIcon(1)
    let iconRequested!: () => void
    const requested = new Promise<void>((resolve) => { iconRequested = resolve })
    let releaseIcon!: () => void
    const iconGate = new Promise<void>((resolve) => { releaseIcon = resolve })
    const fetchStub: BoundedFetch = async (url) => {
      if (url === h.registry.catalogUrl) return { bytes: served, url }
      if (url.endsWith('/registry.sig.json')) return { bytes: signEnvelope(served, h.privateKey), url }
      iconRequested()
      await iconGate
      return { bytes: png, contentType: 'image/png', url }
    }
    const catalog = new ExtensionCatalogService({ store: h.store, mousseVersion: MOUSSE_VERSION, platform: 'linux', arch: 'x64', officialRegistry: h.registry, now: () => h.clock.now, fetch: fetchStub })

    const syncA = catalog.sync(OFFICIAL_REGISTRY_ID)
    await requested
    // While A waits for its icon, a newer catalog with a revocation is accepted.
    const newer = withIcon(2, [{ extensionId: EXT_ID, reason: 'compromised', revokedAt: '2026-12-09T00:00:00.000Z' }])
    await catalog.acceptCatalog(h.registry, newer, signEnvelope(newer, h.privateKey))
    releaseIcon()
    expect((await syncA)[0]).toMatchObject({ ok: true, catalogVersion: 1 })

    for (const reader of [catalog, new ExtensionCatalogService({ store: h.store, mousseVersion: MOUSSE_VERSION, officialRegistry: h.registry, now: () => h.clock.now })]) {
      const cached = await reader.getCached(OFFICIAL_REGISTRY_ID)
      expect(cached?.lastSeenCatalogVersion).toBe(2)
      expect(cached?.catalog.revocations).toHaveLength(1)
      expect(await reader.iconPath(OFFICIAL_REGISTRY_ID, EXT_ID)).toBe(join(h.store.iconsDir, `${sha256HexSync(png)}.png`))
    }
  })

  it('serializes concurrent accepts of one registry so an older catalog never lands last', async () => {
    const v1 = release('1.0.0')
    const bytesOf = (catalogVersion: number) => catalogBytes({ releases: [v1], catalogVersion, expiresAt: '2026-12-16T00:00:00.000Z' })
    const [b3, b2] = [bytesOf(3), bytesOf(2)]
    const results = await Promise.allSettled([
      h.catalog.acceptCatalog(h.registry, b3, signEnvelope(b3, h.privateKey)),
      h.catalog.acceptCatalog(h.registry, b2, signEnvelope(b2, h.privateKey))
    ])
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
    expect((await h.catalog.getCached(OFFICIAL_REGISTRY_ID))?.lastSeenCatalogVersion).toBe(3)
  })

  it('serves cached logos on catalog.list and lazily caches raster-only preview screenshots (rejecting SVG screenshots)', async () => {
    const v1 = release('1.0.0')
    const catalogObj = JSON.parse(Buffer.from(catalogBytes({ releases: [v1], catalogVersion: 1, expiresAt: '2026-12-16T00:00:00.000Z' })).toString('utf8'))
    catalogObj.extensions[0].iconUrl = 'https://cdn.acme.dev/logo.png'
    catalogObj.extensions[0].screenshots = [
      { url: 'https://cdn.acme.dev/shot1.png', alt: 'Timeline editor' },
      { url: 'https://cdn.acme.dev/bad.svg', alt: 'Should be rejected' }
    ]
    const raw = Buffer.from(JSON.stringify(catalogObj))
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1])
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>')
    let shotFetches = 0
    const fetchStub: BoundedFetch = async (url) => {
      if (url === h.registry.catalogUrl) return { bytes: raw, url }
      if (url.endsWith('/registry.sig.json')) return { bytes: signEnvelope(raw, h.privateKey), url }
      if (url.endsWith('/logo.png')) return { bytes: png, contentType: 'image/png', url }
      if (url.endsWith('/shot1.png')) {
        shotFetches += 1
        return { bytes: png, contentType: 'image/png', url }
      }
      return { bytes: svg, contentType: 'image/svg+xml', url }
    }
    const catalog = new ExtensionCatalogService({ store: h.store, mousseVersion: MOUSSE_VERSION, platform: 'linux', arch: 'x64', officialRegistry: h.registry, now: () => h.clock.now, fetch: fetchStub })
    await catalog.sync(OFFICIAL_REGISTRY_ID)

    const listed = await catalog.list({})
    expect(listed.listings[0]?.iconDataUrl).toBe(`data:image/png;base64,${png.toString('base64')}`)
    expect(shotFetches).toBe(0)

    const shots = await catalog.screenshotDataUrls(OFFICIAL_REGISTRY_ID, EXT_ID)
    expect(shots).toEqual([{ dataUrl: `data:image/png;base64,${png.toString('base64')}`, alt: 'Timeline editor' }])
    expect(shotFetches).toBe(1)

    // Second call uses the disk cache without re-fetching shot1.png.
    await catalog.screenshotDataUrls(OFFICIAL_REGISTRY_ID, EXT_ID)
    expect(shotFetches).toBe(1)
  })
})

describe('startup readiness and unloaded store guard', () => {
  it('fails closed on synchronous bridge reads before ExtensionStateStore.init() finishes', async () => {
    const temp = ownedTemp('mousse-ext-unloaded-')
    try {
      const store = new ExtensionStateStore(join(temp.path, 'extensions'))
      expect(store.isLoaded()).toBe(false)
      const bridge = new ExtensionIntegrationBridge({
        store,
        isGenerationActive: () => true,
        resolveProjectId: () => undefined,
        readSecret: async () => undefined,
        invalidateSkills: () => undefined,
        closeMcpConnections: async () => undefined,
        emitChanged: () => undefined
      })
      expect(bridge.isEnabledForNow(EXT_ID, { threadId: 't1' })).toBe(false)
      expect(bridge.isServerAllowedForTurn(`ext:${EXT_ID}:srv`, { threadId: 't1' })).toBe(false)
      expect(bridge.isServerAllowedForTurn('user-srv', { threadId: 't1' })).toBe(true)
      await expect(bridge.listSkills({})).resolves.toEqual([])
      await expect(bridge.listMcpServers({})).resolves.toEqual([])

      await store.init()
      expect(store.isLoaded()).toBe(true)
    } finally {
      await temp.close()
    }
  })

  it('awaits extensions.ready during MousseMainService.start() even when store init is delayed', async () => {
    const temp = ownedTemp('mousse-ext-start-ready-')
    const origInit = ExtensionStateStore.prototype.init
    const releaseInit = Promise.withResolvers<void>()
    let initStarted = false
    vi.spyOn(ExtensionStateStore.prototype, 'init').mockImplementation(function (this: ExtensionStateStore) {
      initStarted = true
      return releaseInit.promise.then(() => origInit.call(this))
    })
    try {
      const mms = await MousseMainService.create({ homeDir: temp.path, headless: true, ownerKind: 'test' })
      temp.defer(() => mms.stop())
      expect(initStarted).toBe(true)
      // Before init finishes, the extension tool host still fails closed instead of throwing.
      expect(mms.extensions.store.isLoaded()).toBe(false)
      expect(() => mms.orchestrator.mcpToolRegistry().listForThread('t1', 'r1')).not.toThrow()

      // start() must not finish before extensions.ready resolves.
      let started = false
      const starting = mms.start().then(() => { started = true })
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(started).toBe(false)
      releaseInit.resolve()
      await starting
      expect(mms.extensions.store.isLoaded()).toBe(true)
    } finally {
      releaseInit.resolve()
      vi.restoreAllMocks()
      await temp.close()
    }
  })
})
