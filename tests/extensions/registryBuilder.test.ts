/**
 * `scripts/build-extension-registry.mjs` builds a registry Mousse itself accepts: the compiled catalog passes the real
 * validator, the signature verifies with the real trust code, tampering is caught, and bad sources never get written.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error plain ESM build script without type declarations
import { main } from '../../scripts/build-extension-registry.mjs'
import { EXTENSION_LISTING_LIMITS, validateCatalogSignatureEnvelope, validateExtensionCatalog, validateExtensionManifest } from '../../src/shared/extensions/manifest'
import { isArtifactRevoked, verifyCatalogFreshnessAndRevocations, verifyCatalogSignature } from '../../src/mms/extensions/trust'
import { EXTENSION_FEATURE_ICONS, type EffectiveAuthority } from '../../src/shared/extensions/types'

const NOW = '2026-12-01T00:00:00.000Z'
const KEY_ID = 'mousse-registry-2026'

/** Closed-source video editor: bundled native engine per target, a media side panel and a license secret. */
function studioManifest(version: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: 'acme-video.studio',
    name: 'Acme Video Studio',
    version,
    publisher: 'acme-video',
    engines: { mousse: '>=0.2.1' },
    permissions: ['skills', 'mcp:local-process', 'system:native-binary', 'sidePanel', 'sidePanel:media', 'sidePanel:keepAlive', 'agent:summon-panel', 'secrets'],
    contributes: {
      skills: [{ id: 'video-editing', path: 'skills/video-editing' }],
      mcpServers: [
        {
          id: 'video-engine',
          transport: 'stdio',
          command: {
            'darwin-arm64': '${extensionRoot}/bin/acme-render-engine',
            'linux-x64': '${extensionRoot}/bin/acme-render-engine',
            'win32-x64': '${extensionRoot}/bin/acme-render-engine.exe'
          },
          args: ['--mcp'],
          env: { ACME_LICENSE_KEY: '${secret:licenseKey}' }
        }
      ],
      sidePanels: [
        {
          id: 'editor',
          title: 'Video Editor',
          entry: 'panel/index.html',
          keepAlive: true,
          summonable: true,
          summonDescription: 'Open or focus the live timeline video editor.',
          capabilities: { media: true, webgl: true, workers: true }
        }
      ],
      settings: [{ key: 'licenseKey', label: 'License key', kind: 'secret' }]
    }
  }
}

function authorityOf(manifest: Record<string, unknown>): EffectiveAuthority {
  const result = validateExtensionManifest(manifest)
  if (!result.ok) throw new Error(result.errors.join('\n'))
  return result.authority
}

/** Size and digest of stand-in archive bytes, so each artifact has a real, unique pin. */
function pin(label: string): { size: number; sha256: string } {
  const bytes = Buffer.from(`fake .mousse-ext archive ${label}`.repeat(40))
  return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}

function studioRelease(version: string, publishedAt: string): Record<string, unknown> {
  const authority = authorityOf(studioManifest(version))
  return {
    version,
    publishedAt,
    engines: { mousse: '>=0.2.1' },
    targets: (['win32-x64', 'darwin-arm64', 'linux-x64'] as const).map(target => ({
      target,
      url: `https://downloads.acme.video/studio/${version}/acme-video-studio-${version}-${target}.mousse-ext`,
      ...pin(`studio ${version} ${target}`),
      effectiveAuthority: authority
    }))
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

function writeFixtureRepo(repo: string): void {
  writeJson(join(repo, 'publishers/mousse.json'), { id: 'mousse', displayName: 'Mousse', trustTier: 'official', verifiedDomain: 'mousse.work' })
  writeJson(join(repo, 'publishers/acme-video.json'), { id: 'acme-video', displayName: 'Acme Video', trustTier: 'verified', verifiedDomain: 'acme.video' })
  writeJson(join(repo, 'extensions/acme-video.studio/listing.json'), {
    name: 'Acme Video Studio',
    summary: 'Agentic timeline video editor with live preview.',
    categories: ['Media'],
    iconUrl: 'https://acme.video/icon.png',
    screenshots: [
      { url: 'https://acme.video/shots/timeline.png', alt: 'Live timeline with agent edits' },
      { url: 'https://acme.video/shots/export.webp' }
    ],
    homepageUrl: 'https://acme.video/studio',
    license: 'Proprietary'
  })
  writeJson(join(repo, 'extensions/acme-video.studio/releases.json'), [studioRelease('1.3.0', '2026-11-01T00:00:00.000Z'), studioRelease('1.4.0', '2026-11-20T00:00:00.000Z')])
  const hello = {
    schemaVersion: 1,
    id: 'mousse.hello',
    name: 'Hello',
    version: '0.1.0',
    publisher: 'mousse',
    engines: { mousse: '>=0.2.1' },
    permissions: ['skills'],
    contributes: { skills: [{ id: 'hello', path: 'skills/hello' }] }
  }
  writeJson(join(repo, 'extensions/mousse.hello/listing.json'), { name: 'Hello', summary: 'A one-skill sample.', license: 'MIT' })
  writeJson(join(repo, 'extensions/mousse.hello/releases.json'), {
    releases: [
      {
        version: '0.1.0',
        publishedAt: '2026-10-01T00:00:00.000Z',
        engines: { mousse: '>=0.2.1' },
        targets: [{ target: 'universal', url: 'https://github.com/mousse-agent/hello/releases/download/v0.1.0/hello.mousse-ext', ...pin('hello'), effectiveAuthority: authorityOf(hello) }]
      }
    ]
  })
  const revokedSha = pin('studio 1.3.0 win32-x64').sha256
  writeJson(join(repo, 'revocations.json'), [
    { extensionId: 'acme-video.studio', version: '1.3.0', sha256: revokedSha, reason: 'Unsafe update channel in the Windows engine.', revokedAt: '2026-11-25T00:00:00.000Z' }
  ])
}

interface Run {
  code: number
  out: string
  err: string
}

async function run(args: string[], env: Record<string, string> = {}): Promise<Run> {
  const out: string[] = []
  const err: string[] = []
  const code = await main(args, { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

describe('build-extension-registry.mjs', () => {
  let root: string
  let repo: string
  let keys: string
  let dist: string
  let privateKey: string
  let publicKey: string
  let publicPem: string

  const build = (extra: string[] = [], out = dist): Promise<Run> =>
    run(['--repo', repo, '--out', out, '--private-key', privateKey, '--key-id', KEY_ID, '--now', NOW, ...extra])

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'mousse-registry-builder-'))
    repo = join(root, 'mousse-extensions')
    keys = join(root, 'keys')
    dist = join(repo, 'dist')
    writeFixtureRepo(repo)
    const generated = await run(['--generate-keypair', keys, '--key-id', KEY_ID])
    expect(generated.code).toBe(0)
    privateKey = join(keys, `${KEY_ID}.private.pem`)
    publicKey = join(keys, `${KEY_ID}.public.pem`)
    publicPem = readFileSync(publicKey, 'utf8')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('builds a signed catalog that Mousse validates and verifies', async () => {
    const result = await build()
    expect(result).toMatchObject({ code: 0, err: '' })

    const bytes = readFileSync(join(dist, 'registry.json'))
    const envelope = JSON.parse(readFileSync(join(dist, 'registry.sig.json'), 'utf8'))
    const parsed = validateExtensionCatalog(JSON.parse(bytes.toString('utf8')))
    if (!parsed.ok) throw new Error(parsed.errors.join('\n'))
    expect(validateCatalogSignatureEnvelope(envelope)).toMatchObject({ ok: true })
    expect(verifyCatalogSignature(bytes, envelope, { [KEY_ID]: publicPem })).toEqual({ keyId: KEY_ID })

    const { catalog } = parsed
    expect(catalog).toMatchObject({ registryId: 'mousse-official', catalogVersion: 1, generatedAt: NOW, expiresAt: '2026-12-15T00:00:00.000Z' })
    expect(catalog.publishers.map(p => p.id)).toEqual(['acme-video', 'mousse'])
    const studio = catalog.extensions.find(entry => entry.id === 'acme-video.studio')!
    expect(studio.publisher).toBe('acme-video')
    expect(studio.versions.map(v => v.version)).toEqual(['1.4.0', '1.3.0'])
    expect(studio.versions[0]!.targets.map(t => t.target)).toEqual(['darwin-arm64', 'linux-x64', 'win32-x64'])

    const freshness = verifyCatalogFreshnessAndRevocations(catalog, undefined, new Date('2026-12-05T00:00:00.000Z'))
    expect(freshness.stale).toBe(false)
    const revokedWin = studio.versions[1]!.targets.find(t => t.target === 'win32-x64')!
    const subject = { extensionId: studio.id, version: '1.3.0', publisherId: 'acme-video' }
    expect(isArtifactRevoked(freshness.revocations, { ...subject, sha256: revokedWin.sha256 })).toBeTruthy()
    const linux = studio.versions[1]!.targets.find(t => t.target === 'linux-x64')!
    expect(isArtifactRevoked(freshness.revocations, { ...subject, sha256: linux.sha256 })).toBeUndefined()

    expect(await run(['--verify', dist, '--public-key', publicKey, '--key-id', KEY_ID, '--now', '2026-12-05T00:00:00.000Z'])).toMatchObject({ code: 0 })
  })

  it('is reproducible, and the catalog version only moves forward', async () => {
    const other = join(root, 'dist-copy')
    expect((await build()).code).toBe(0)
    expect((await build([], other)).code).toBe(0)
    expect(readFileSync(join(other, 'registry.json'))).toEqual(readFileSync(join(dist, 'registry.json')))

    expect((await build()).code).toBe(0)
    expect(JSON.parse(readFileSync(join(dist, 'registry.json'), 'utf8')).catalogVersion).toBe(2)
    const stale = await build(['--catalog-version', '2'])
    expect(stale.code).toBe(1)
    expect(stale.err).toContain('must be above the previous catalog version 2')
    expect((await build(['--catalog-version', '7'])).code).toBe(0)
    expect(JSON.parse(readFileSync(join(dist, 'registry.json'), 'utf8')).catalogVersion).toBe(7)
  })

  it('fails --verify and verifyCatalogSignature when registry.json changes by one byte', async () => {
    expect((await build()).code).toBe(0)
    const path = join(dist, 'registry.json')
    const bytes = readFileSync(path)
    const at = bytes.indexOf('"catalogVersion": 1') + '"catalogVersion": '.length
    bytes[at] = '2'.charCodeAt(0)
    writeFileSync(path, bytes)

    const verified = await run(['--verify', dist, '--public-key', publicKey, '--now', '2026-12-05T00:00:00.000Z'])
    expect(verified.code).toBe(1)
    expect(verified.err).toContain('signature does not match')
    const envelope = JSON.parse(readFileSync(join(dist, 'registry.sig.json'), 'utf8'))
    expect(() => verifyCatalogSignature(bytes, envelope, { [KEY_ID]: publicPem })).toThrow(expect.objectContaining({ code: 'signature_invalid' }))
  })

  it('fails --verify for another key, a wrong key id and an expired catalog', async () => {
    expect((await build()).code).toBe(0)
    expect((await run(['--generate-keypair', keys, '--key-id', 'other'])).code).toBe(0)
    const later = ['--now', '2026-12-05T00:00:00.000Z']
    expect((await run(['--verify', dist, '--public-key', join(keys, 'other.public.pem'), ...later])).code).toBe(1)
    expect((await run(['--verify', dist, '--public-key', publicKey, '--key-id', 'other', ...later])).code).toBe(1)
    const expired = await run(['--verify', dist, '--public-key', publicKey, '--now', '2026-12-20T00:00:00.000Z'])
    expect(expired).toMatchObject({ code: 1 })
    expect(expired.err).toContain('expired')
    expect((await run(['--verify', dist, '--public-key', publicKey, '--now', '2026-12-20T00:00:00.000Z', '--allow-expired'])).code).toBe(0)
  })

  const releasesPath = (r: string): string => join(r, 'extensions/acme-video.studio/releases.json')
  const editReleases = (r: string, edit: (releases: any[]) => void): void => {
    const releases = JSON.parse(readFileSync(releasesPath(r), 'utf8'))
    edit(releases)
    writeJson(releasesPath(r), releases)
  }

  it.each<[string, (r: string) => void, string]>([
    ['an invalid publisher id', r => writeJson(join(r, 'publishers/Acme_Video.json'), { displayName: 'Bad', trustTier: 'community' }), "'Acme_Video' is not a valid publisher id"],
    ['an extension id without a publisher prefix', r => writeJson(join(r, 'extensions/studio/listing.json'), { name: 'S', summary: 'S' }), "'studio' is not a valid extension id"],
    ['an extension of an unknown publisher', r => writeJson(join(r, 'extensions/nobody.tool/listing.json'), { name: 'S', summary: 'S' }), "'nobody' has no publishers/nobody.json"],
    ['a non-HTTPS artifact URL', r => editReleases(r, rel => { rel[1].targets[0].url = 'http://downloads.acme.video/studio.mousse-ext' }), 'must use https:'],
    ['a non-HTTPS icon URL', r => writeJson(join(r, 'extensions/acme-video.studio/listing.json'), { name: 'S', summary: 'S', iconUrl: 'http://acme.video/i.png' }), 'iconUrl: must use https:'],
    ['a non-HTTPS screenshot URL', r => writeJson(join(r, 'extensions/acme-video.studio/listing.json'), { name: 'S', summary: 'S', screenshots: [{ url: 'http://acme.video/s.png' }] }), 'screenshots[0].url: must use https:'],
    ['an upper-case digest', r => editReleases(r, rel => { rel[1].targets[0].sha256 = rel[1].targets[0].sha256.toUpperCase() }), '64 lower-case hex'],
    ['a size that is not an exact byte count', r => editReleases(r, rel => { rel[1].targets[0].size = 12.5 }), 'exact byte size'],
    ['a non-canonical authority', r => editReleases(r, rel => { rel[1].targets[0].effectiveAuthority.permissions.reverse() }), 'must be sorted and unique'],
    ['an authority missing a permission', r => editReleases(r, rel => { rel[1].targets[0].effectiveAuthority.permissions = ['skills'] }), "need 'mcp:local-process'"],
    ['a revocation naming nothing', r => writeJson(join(r, 'revocations.json'), [{ reason: 'x', revokedAt: NOW }]), 'must name an extensionId or a publisherId'],
    ['a duplicate target', r => editReleases(r, rel => { rel[1].targets[1].target = rel[1].targets[0].target }), 'is listed twice']
  ])('refuses %s and writes nothing', async (_name, mutate, message) => {
    mutate(repo)
    const result = await build()
    expect(result.code).toBe(1)
    expect(result.err).toContain(message)
    expect(existsSync(join(dist, 'registry.json'))).toBe(false)
    expect((await run(['--check', '--repo', repo])).code).toBe(1)
  })

  /** A listing as long as Mousse allows, with every icon it knows. */
  const longest = () => {
    const max = EXTENSION_LISTING_LIMITS
    const feature = (icon: string) => ({ title: 't'.repeat(max.featureTitle), detail: 'd'.repeat(max.featureDetail), icon })
    return {
      listing: (at: number) => ({
        name: 'Studio', summary: 'S', description: 'x'.repeat(max.description),
        features: Array.from({ length: max.features }, (_, i) => feature(EXTENSION_FEATURE_ICONS[(at + i) % EXTENSION_FEATURE_ICONS.length]!)),
        examples: Array.from({ length: max.examples }, () => 'e'.repeat(max.example))
      }),
      notes: 'n'.repeat(max.notes)
    }
  }
  const write = (listing: unknown, notes: string) => {
    writeJson(join(repo, 'extensions/acme-video.studio/listing.json'), listing)
    editReleases(repo, (releases) => { releases[1].notes = notes })
  }
  const built = () => {
    const parsed = validateExtensionCatalog(JSON.parse(readFileSync(join(dist, 'registry.json'), 'utf8')))
    if (!parsed.ok) throw new Error(parsed.errors.join('\n'))
    return parsed.catalog.extensions.find((entry) => entry.id === 'acme-video.studio')!
  }

  it('carries what a listing says on its page, up to the same limits as Mousse', async () => {
    const { listing, notes } = longest()
    for (let at = 0; at < EXTENSION_FEATURE_ICONS.length; at += EXTENSION_LISTING_LIMITS.features) {
      write(listing(at), notes)
      expect(await build()).toMatchObject({ code: 0, err: '' })
      expect(built()).toMatchObject({ ...listing(at), versions: [{ version: '1.4.0', notes }, { version: '1.3.0' }] })
    }
  })

  type Entry = ReturnType<ReturnType<typeof longest>['listing']>
  it.each<[string, (entry: Entry) => void]>([
    ['a longer description', (entry) => { entry.description += 'x' }],
    ['one feature more', (entry) => { entry.features.push(entry.features[0]!) }],
    ['a longer feature title', (entry) => { entry.features[0]!.title += 't' }],
    ['a longer feature detail', (entry) => { entry.features[0]!.detail += 'd' }],
    ['a feature without a title', (entry) => { delete (entry.features[0] as { title?: string }).title }],
    ['another feature field', (entry) => { Object.assign(entry.features[0]!, { html: '<b>x</b>' }) }],
    ['one example more', (entry) => { entry.examples.push('e') }],
    ['a longer example', (entry) => { entry.examples[0] += 'e' }]
  ])('refuses %s, as Mousse does', async (_name, mutate) => {
    const { listing, notes } = longest()
    write(listing(0), notes)
    expect((await build()).code).toBe(0)
    const catalog = JSON.parse(readFileSync(join(dist, 'registry.json'), 'utf8'))
    mutate(catalog.extensions.find((entry: { id: string }) => entry.id === 'acme-video.studio'))
    expect(validateExtensionCatalog(catalog).ok).toBe(false)
    const source = listing(0)
    mutate(source)
    write(source, notes)
    expect((await build()).code).toBe(1)
  })

  it('refuses longer notes and an icon Mousse doesn’t have', async () => {
    const { listing, notes } = longest()
    write(listing(0), `${notes}n`)
    expect((await build()).err).toContain('releases.json[1].notes')
    const odd = listing(0)
    odd.features[0]!.icon = 'rocket'
    write(odd, notes)
    expect((await build()).err).toContain('features[0].icon: must be one of mail,')
  })

  it('refuses to change an artifact that was already published', async () => {
    expect((await build()).code).toBe(0)
    editReleases(repo, rel => { rel[0].targets[0].sha256 = 'f'.repeat(64) })
    const result = await build()
    expect(result.code).toBe(1)
    expect(result.err).toContain('publish a new version instead')
  })
})
