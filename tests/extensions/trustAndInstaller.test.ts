import { existsSync } from 'node:fs'
import { appendFile, mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  OFFICIAL_REGISTRY_ID,
  isArtifactRevoked,
  sha256HexSync,
  verifyCatalogSignature
} from '../../src/mms/extensions/trust'
import {
  EXT_ID,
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
    await rejectsWithCode(h.installer.rollback({ extensionId: EXT_ID, expectedGeneration: updated.generation }), 'revoked')
    const current = h.store.getInstalled(EXT_ID)!
    expect(current.version).toBe('1.1.0')
    expect(h.installer.isGenerationActive(EXT_ID, current.generation)).toBe(true)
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

    // A stale generation is refused.
    await rejectsWithCode(h.installer.update({ extensionId: EXT_ID, expectedGeneration: installed.generation, approvedAuthority: v2.authority }), 'generation_conflict')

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
})
