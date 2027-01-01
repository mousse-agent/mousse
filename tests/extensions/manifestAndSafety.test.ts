import { describe, expect, it } from 'vitest'
import { deriveEffectiveAuthority, diffEffectiveAuthority, satisfiesEngineRange, validateCatalogSignatureEnvelope, validateExtensionCatalog, validateExtensionManifest } from '../../src/shared/extensions/manifest'
import { safeSessionStoragePath, validateArchiveEntries, validateArchiveEntryPath } from '../../src/shared/extensions/pathSafety'
import { type ExtensionManifest } from '../../src/shared/extensions/types'

/** The video-editor manifest from the design (docs/plans/mousse-extensions.md §3.4). */
function videoEditor(): Record<string, any> {
  return {
    schemaVersion: 1,
    id: 'acme-video.studio',
    name: 'Acme Video Studio',
    version: '1.4.0',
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
          scope: 'thread',
          keepAlive: true,
          summonable: true,
          summonDescription: 'Open the live timeline editor.',
          summonPayloadSchema: { type: 'object', properties: { seekSeconds: { type: 'number' } }, additionalProperties: false },
          capabilities: { media: true, webgl: true, workers: true, wasm: false, connectHosts: [] }
        }
      ],
      settings: [
        { key: 'licenseKey', label: 'License key', kind: 'secret' },
        { key: 'quality', label: 'Quality', kind: 'select', default: '720p', options: [{ value: '480p', label: '480p' }, { value: '720p', label: '720p' }] }
      ]
    }
  }
}

function edit(mutate: (manifest: Record<string, any>) => void): Record<string, any> {
  const manifest = videoEditor()
  mutate(manifest)
  return manifest
}

function valid(manifest: unknown): ExtensionManifest {
  const result = validateExtensionManifest(manifest)
  if (!result.ok) throw new Error(result.errors.join('\n'))
  return result.manifest
}

const without = (list: string[], value: string): string[] => list.filter(item => item !== value)

describe('validateExtensionManifest', () => {
  it('keeps unknown contribution points as ignoredContributions without failing (rule 4)', () => {
    const result = validateExtensionManifest(
      edit(manifest => {
        manifest.contributes.themes = [{ id: 'dark' }]
        manifest.contributes.commands = 'anything'
      })
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.ignoredContributions).toEqual(['commands', 'themes'])
    expect(Object.keys(result.manifest.contributes ?? {})).not.toContain('themes')
  })

  // Each row breaks exactly one rule; the error must name the place.
  const invalid: Array<[string, (manifest: Record<string, any>) => void, RegExp]> = [
    ['wrong schemaVersion', m => (m.schemaVersion = 2), /schemaVersion/],
    ['unknown top-level key', m => (m.runAtStartup = true), /additional properties/],
    ['id not under the publisher', m => (m.id = 'other.studio'), /publisher id/],
    ['upper-case id', m => (m.id = 'acme-video.Studio'), /\/id/],
    ['loose version', m => (m.version = '1.4'), /strict semver/],
    ['unsupported engine range', m => (m.engines.mousse = '>=0.2.1 || ^1.0.0'), /engines\/mousse/],
    ['unknown permission', m => m.permissions.push('filesystem'), /permissions/],
    ['skills without skills permission', m => (m.permissions = without(m.permissions, 'skills')), /'skills' permission/],
    ['skill path escapes the package', m => (m.contributes.skills[0].path = '../outside'), /safe package-relative path/],
    ['stdio without mcp:local-process', m => (m.permissions = without(m.permissions, 'mcp:local-process')), /'mcp:local-process'/],
    ['command outside the package', m => (m.contributes.mcpServers[0].command = '/usr/bin/ffmpeg'), /extensionRoot/],
    ['command traversal', m => (m.contributes.mcpServers[0].command = '${extensionRoot}/../../bin/sh'), /safe package-relative path/],
    ['env sets a loader variable', m => (m.contributes.mcpServers[0].env.NODE_OPTIONS = '--require x'), /NODE_OPTIONS/],
    ['env names an undeclared secret', m => (m.contributes.mcpServers[0].env.OTHER = '${secret:OPENAI_API_KEY}'), /declared secret/],
    ['secret setting without secrets permission', m => (m.permissions = without(m.permissions, 'secrets')), /'secrets' permission/],
    ['secret setting with a default', m => (m.contributes.settings[0].default = 'abc'), /cannot have a default/],
    ['select default not an option', m => (m.contributes.settings[1].default = '4k'), /not one of the options/],
    ['duplicate setting keys', m => m.contributes.settings.push({ key: 'quality', label: 'Again', kind: 'string' }), /declared twice/],
    ['panel without sidePanel permission', m => (m.permissions = without(m.permissions, 'sidePanel')), /'sidePanel' permission/],
    ['media without sidePanel:media', m => (m.permissions = without(m.permissions, 'sidePanel:media')), /'sidePanel:media'/],
    ['keepAlive without sidePanel:keepAlive', m => (m.permissions = without(m.permissions, 'sidePanel:keepAlive')), /'sidePanel:keepAlive'/],
    ['summonable without agent:summon-panel', m => (m.permissions = without(m.permissions, 'agent:summon-panel')), /'agent:summon-panel'/],
    ['summonable without description', m => delete m.contributes.sidePanels[0].summonDescription, /summonDescription/],
    ['invalid summon payload schema', m => (m.contributes.sidePanels[0].summonPayloadSchema = { type: 'no-such-type' }), /summonPayloadSchema/],
    ['connectHosts without network permission', m => (m.contributes.sidePanels[0].capabilities.connectHosts = ['cdn.acme.dev']), /'network:cdn.acme.dev'/],
    ['panel entry not html', m => (m.contributes.sidePanels[0].entry = 'panel/app.js'), /\.html/],
    ['unknown panel capability', m => (m.contributes.sidePanels[0].capabilities.camera = true), /additional properties/],
    ['more than five highlights', m => (m.highlights = ['1', '2', '3', '4', '5', '6']), /highlights/],
    ['a highlight that is not one short line', m => (m.highlights = ['x'.repeat(81)]), /highlights/],
    ['duplicate panel ids', m => m.contributes.sidePanels.push({ ...m.contributes.sidePanels[0] }), /declared twice/]
  ]
  it.each(invalid)('rejects: %s', (_name, mutate, message) => {
    const result = validateExtensionManifest(edit(mutate))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.join('\n')).toMatch(message)
  })

  describe('remote MCP servers', () => {
    const remote = (url: string, permissions: string[]): Record<string, any> => ({
      schemaVersion: 1,
      id: 'acme.cloud',
      name: 'Acme Cloud',
      version: '1.0.0',
      publisher: 'acme',
      engines: { mousse: '^0.2.0' },
      permissions,
      contributes: { mcpServers: [{ id: 'cloud', transport: 'http', url }] }
    })
    const rows: Array<[string, string, string[], RegExp | null]> = [
      ['https with matching network permission', 'https://mcp.acme.dev/v1', ['mcp:remote', 'network:mcp.acme.dev'], null],
      ['missing mcp:remote', 'https://mcp.acme.dev/v1', ['network:mcp.acme.dev'], /'mcp:remote'/],
      ['missing network permission', 'https://mcp.acme.dev/v1', ['mcp:remote'], /'network:mcp.acme.dev'/],
      ['network permission for another host', 'https://mcp.acme.dev/v1', ['mcp:remote', 'network:acme.dev'], /'network:mcp.acme.dev'/],
      ['plain http', 'http://mcp.acme.dev/v1', ['mcp:remote', 'network:mcp.acme.dev'], /https/],
      ['credentials in the URL', 'https://user:pw@mcp.acme.dev/', ['mcp:remote', 'network:mcp.acme.dev'], /credentials/]
    ]
    it.each(rows)('%s', (_name, url, permissions, message) => {
      const result = validateExtensionManifest(remote(url, permissions))
      if (message === null) expect(result.ok).toBe(true)
      else expect(result.ok ? '' : result.errors.join('\n')).toMatch(message)
    })
  })
})

describe('effective authority', () => {
  const base = (): ExtensionManifest => valid(videoEditor())

  it('is canonical: permission and contribution order do not matter', () => {
    const shuffled = edit(manifest => {
      manifest.permissions.reverse()
      manifest.contributes.settings.reverse()
    })
    expect(deriveEffectiveAuthority(valid(shuffled))).toEqual(deriveEffectiveAuthority(base()))
  })

  it('an identical release does not widen', () => {
    expect(diffEffectiveAuthority(deriveEffectiveAuthority(base()), deriveEffectiveAuthority(base())).widened).toBe(false)
  })

  // Rule 6: each row widens authority in one way and must be caught.
  const widening: Array<[string, (manifest: Record<string, any>) => void, (diff: ReturnType<typeof diffEffectiveAuthority>) => unknown[]]> = [
    ['new local command target', m => (m.contributes.mcpServers[0].command['linux-x64'] = '${extensionRoot}/bin/engine'), d => d.added.localCommands],
    ['changed command path', m => (m.contributes.mcpServers[0].command['darwin-arm64'] = '${extensionRoot}/bin/other'), d => d.changed.localCommands],
    ['changed command args', m => (m.contributes.mcpServers[0].args = ['--mcp', '--unsafe']), d => d.changed.localCommands],
    ['new env variable', m => (m.contributes.mcpServers[0].env.EXTRA = '1'), d => d.changed.localCommands],
    [
      'new remote host',
      m => {
        m.permissions.push('mcp:remote', 'network:api.acme.dev')
        m.contributes.mcpServers.push({ id: 'cloud', transport: 'sse', url: 'https://api.acme.dev/sse' })
      },
      d => d.added.remoteOrigins
    ],
    ['new secret slot', m => m.contributes.settings.push({ key: 'apiToken', label: 'Token', kind: 'secret' }), d => d.added.secretSlots],
    ['panel gains wasm', m => (m.contributes.sidePanels[0].capabilities.wasm = true), d => d.changed.panelCapabilities],
    [
      'panel gains a connect host',
      m => {
        m.permissions.push('network:cdn.acme.dev')
        m.contributes.sidePanels[0].capabilities.connectHosts = ['cdn.acme.dev']
      },
      d => d.changed.panelCapabilities
    ],
    ['panel becomes profile-shared', m => (m.contributes.sidePanels[0].scope = 'profile'), d => d.changed.panelCapabilities],
    ['new permission', m => m.permissions.push('workspace:write'), d => d.added.permissions]
  ]
  it.each(widening)('widens: %s', (_name, mutate, pick) => {
    const diff = diffEffectiveAuthority(deriveEffectiveAuthority(base()), deriveEffectiveAuthority(valid(edit(mutate))))
    expect(diff.widened).toBe(true)
    expect(pick(diff).length).toBeGreaterThan(0)
  })

  const narrowing: Array<[string, (manifest: Record<string, any>) => void]> = [
    ['panel drops webgl', m => (m.contributes.sidePanels[0].capabilities.webgl = false)],
    ['drops a command target', m => delete m.contributes.mcpServers[0].command['win32-x64']],
    ['drops a permission', m => (m.permissions = without(m.permissions, 'system:native-binary'))]
  ]
  it.each(narrowing)('does not widen: %s', (_name, mutate) => {
    expect(diffEffectiveAuthority(deriveEffectiveAuthority(base()), deriveEffectiveAuthority(valid(edit(mutate)))).widened).toBe(false)
  })
})

describe('satisfiesEngineRange', () => {
  const rows: Array<[string, string, boolean]> = [
    ['0.2.1', '>=0.2.1', true],
    ['0.2.0', '>=0.2.1', false],
    ['0.2.1', '>0.2.1', false],
    ['0.2.2', '>0.2.1', true],
    ['0.2.1', '<=0.2.1', true],
    ['0.2.1', '<0.2.1', false],
    ['0.2.1', '0.2.1', true],
    ['0.2.1', '=0.2.2', false],
    ['1.9.0', '^1.2.3', true],
    ['2.0.0', '^1.2.3', false],
    ['0.2.9', '^0.2.1', true],
    ['0.3.0', '^0.2.1', false],
    ['0.0.4', '^0.0.3', false],
    ['1.2.9', '~1.2.3', true],
    ['1.3.0', '~1.2.3', false],
    ['0.5.0', '>=0.2.0 <1.0.0', true],
    ['1.0.0', '>=0.2.0 <1.0.0', false],
    ['0.2.1', '>= 0.2.1', true],
    ['0.3.0-nightly.1', '>=0.3.0', false],
    ['0.3.0', '>=0.3.0-nightly.1', true],
    ['9.9.9', '*', true],
    ['0.2.1', '>=0.2', false],
    ['0.2.1', '^1.0.0 || >=0.1.0', false],
    ['not-a-version', '*', false]
  ]
  it.each(rows)('%s in %s → %s', (version, range, expected) => {
    expect(satisfiesEngineRange(version, range)).toBe(expected)
  })
})

describe('validateArchiveEntryPath', () => {
  const rows: Array<[string, string | null]> = [
    ['mousse-extension.json', null],
    ['panel/index.html', null],
    ['bin\\engine.exe', null],
    ['skills/video-editing/', null],
    ['', 'empty'],
    ['/etc/passwd', 'absolute'],
    ['\\Windows\\system32', 'absolute'],
    ['\\\\server\\share\\x', 'unc'],
    ['//server/share/x', 'unc'],
    ['C:\\Windows\\x', 'drive-letter'],
    ['c:relative', 'drive-letter'],
    ['../escape', 'traversal'],
    ['panel/../../escape', 'traversal'],
    ['panel\\..\\..\\escape', 'traversal'],
    ['./panel/index.html', 'dot-segment'],
    ['panel//index.html', 'empty-segment'],
    ['file\0.txt', 'nul-byte'],
    ['file.txt:hidden', 'alternate-data-stream'],
    ['file.txt::$DATA', 'alternate-data-stream'],
    ['bin/CON', 'reserved-device-name'],
    ['bin/nul.txt', 'reserved-device-name'],
    ['bin/Com1.tar.gz', 'reserved-device-name'],
    ['LPT9', 'reserved-device-name'],
    ['aux/file', 'reserved-device-name'],
    ['bin/console.log', null],
    ['panel/index.html.', 'trailing-dot-or-space'],
    ['panel /index.html', 'trailing-dot-or-space'],
    ['panel/index.html ', 'trailing-dot-or-space'],
    ['what?.txt', 'invalid-character'],
    ['tab\there', 'control-character']
  ]
  it.each(rows)('%j → %s', (path, reason) => {
    const result = validateArchiveEntryPath(path)
    expect(result.ok ? null : result.reason).toBe(reason)
  })

  it('normalizes backslashes to forward slashes', () => {
    expect(validateArchiveEntryPath('bin\\engine.exe')).toMatchObject({ ok: true, path: 'bin/engine.exe' })
  })
})

describe('validateArchiveEntries', () => {
  const rows: Array<[string, string[], string]> = [
    ['case-insensitive duplicate', ['panel/Index.html', 'panel/index.html'], 'duplicate'],
    ['exact duplicate', ['a.txt', 'a.txt'], 'duplicate'],
    ['NFC/NFD duplicate', ['caf\u00e9.txt', 'cafe\u0301.txt'], 'duplicate'],
    ['file then directory of the same name', ['bin', 'bin/'], 'file-directory-conflict'],
    ['file used as a parent folder', ['Panel', 'panel/index.html'], 'file-directory-conflict'],
    ['one bad entry fails the listing', ['ok.txt', '../evil'], 'traversal']
  ]
  it.each(rows)('rejects %s', (_name, entries, reason) => {
    const result = validateArchiveEntries(entries)
    expect(result.ok).toBe(false)
    expect(result.errors.map(error => error.reason)).toContain(reason)
  })

  it('tolerates repeated directory entries', () => {
    expect(validateArchiveEntries(['panel/', 'Panel/', 'panel/a.js']).ok).toBe(true)
  })
})

describe('safeSessionStoragePath', () => {
  it('never produces a colon, separator, reserved name or trailing dot', () => {
    const cases: Array<[string, string, 'thread' | 'bot' | 'profile', string]> = [
      ['acme-video.studio', 'editor', 'thread', 'thread:3f2a'],
      ['acme.x', 'CON', 'bot', 'C:\\bots\\..\\nul.'],
      ['acme.x', 'panel', 'profile', 'p/../../etc']
    ]
    for (const args of cases) {
      const components = safeSessionStoragePath(...args)
      expect(components).toHaveLength(3)
      for (const component of components) {
        expect(component).not.toMatch(/[:\\/]/)
        expect(validateArchiveEntryPath(component).ok).toBe(true)
      }
    }
  })

  it('keeps sessions apart that differ only in case or scope', () => {
    const a = safeSessionStoragePath('acme.x', 'editor', 'thread', 'Abc').join('/')
    const b = safeSessionStoragePath('acme.x', 'editor', 'thread', 'abc').join('/')
    const c = safeSessionStoragePath('acme.x', 'editor', 'bot', 'Abc').join('/')
    expect(new Set([a.toLowerCase(), b.toLowerCase(), c.toLowerCase()]).size).toBe(3)
  })

  it('is deterministic', () => {
    expect(safeSessionStoragePath('acme.x', 'editor', 'thread', 't1')).toEqual(safeSessionStoragePath('acme.x', 'editor', 'thread', 't1'))
  })

  it('refuses empty and absurdly long ids', () => {
    expect(() => safeSessionStoragePath('acme.x', '', 'thread', 't1')).toThrow()
    expect(() => safeSessionStoragePath('acme.x', 'editor', 'thread', 'x'.repeat(2000))).toThrow()
  })

  it('uses short fixed-length hashed components, so the longest valid extension ids work on Windows', () => {
    const longest = `${'a'.repeat(63)}.${'b'.repeat(62)}`
    expect(longest).toHaveLength(126)
    const [ext, panel, file] = safeSessionStoragePath(longest, 'p'.repeat(120), 'thread', 't'.repeat(200))
    expect(ext).toMatch(/^ext-[0-9a-f]{24}$/)
    expect(panel).toMatch(/^[0-9a-f]{24}$/)
    expect(file).toMatch(/^thread-[0-9a-f]{24}\.json$/)
    expect(safeSessionStoragePath(`${'a'.repeat(63)}.${'b'.repeat(63)}`, 'editor', 'bot', 'b1')[0]).toMatch(/^ext-[0-9a-f]{24}$/)
    expect(safeSessionStoragePath('acme.x', 'editor', 'thread', 't1')[0]).not.toBe(safeSessionStoragePath('acme.y', 'editor', 'thread', 't1')[0])
  })
})

describe('registry catalog and signature', () => {
  const authority = deriveEffectiveAuthority(valid(videoEditor()))
  function catalog(): Record<string, any> {
    return {
      schemaVersion: 1,
      registryId: 'mousse',
      catalogVersion: 7,
      generatedAt: '2026-12-01T00:00:00Z',
      expiresAt: '2027-01-01T00:00:00Z',
      publishers: [{ id: 'acme-video', displayName: 'Acme Video', trustTier: 'verified' }],
      extensions: [
        {
          id: 'acme-video.studio',
          publisher: 'acme-video',
          name: 'Acme Video Studio',
          summary: 'Agentic video editor',
          versions: [
            {
              version: '1.4.0',
              publishedAt: '2026-11-30T12:00:00Z',
              engines: { mousse: '>=0.2.1' },
              targets: [{ target: 'darwin-arm64', url: 'https://cdn.acme.dev/studio-1.4.0.mousse-ext', size: 1024, sha256: 'a'.repeat(64), effectiveAuthority: authority }]
            }
          ]
        }
      ],
      revocations: [{ extensionId: 'bad.ext', reason: 'malware', revokedAt: '2026-11-01T00:00:00Z' }]
    }
  }

  const rows: Array<[string, (c: Record<string, any>) => void, RegExp]> = [
    ['http artifact URL', c => (c.extensions[0].versions[0].targets[0].url = 'http://cdn.acme.dev/x'), /https/],
    ['bad sha256', c => (c.extensions[0].versions[0].targets[0].sha256 = 'XYZ'), /sha256/],
    ['unknown publisher', c => (c.extensions[0].publisher = 'nobody'), /publisher/],
    ['duplicate version', c => c.extensions[0].versions.push({ ...c.extensions[0].versions[0] }), /listed twice/],
    ['duplicate target', c => c.extensions[0].versions[0].targets.push({ ...c.extensions[0].versions[0].targets[0] }), /listed twice/],
    ['expires before generated', c => (c.expiresAt = '2026-01-01T00:00:00Z'), /expiresAt/],
    ['revocation naming nothing', c => (c.revocations = [{ reason: 'x', revokedAt: '2026-11-01T00:00:00Z' }]), /required/],
    ['local trust tier from a registry', c => (c.publishers[0].trustTier = 'local'), /trustTier/],
    ['authority missing a field', c => delete c.extensions[0].versions[0].targets[0].effectiveAuthority.secretSlots, /secretSlots/]
  ]
  it.each(rows)('rejects: %s', (_name, mutate, message) => {
    const value = catalog()
    mutate(value)
    const result = validateExtensionCatalog(value)
    expect(result.ok ? '' : result.errors.join('\n')).toMatch(message)
  })

  it('validates the signature envelope', () => {
    const envelope = { schemaVersion: 1, algorithm: 'ed25519', keyId: 'mousse-2026', signatureBase64: `${'A'.repeat(86)}==` }
    expect(validateCatalogSignatureEnvelope(envelope).ok).toBe(true)
    expect(validateCatalogSignatureEnvelope({ ...envelope, algorithm: 'rsa' }).ok).toBe(false)
    expect(validateCatalogSignatureEnvelope({ ...envelope, signatureBase64: 'c2hvcnQ=' }).ok).toBe(false)
  })

  it('validates searchProviders, private servers and destination origins in EffectiveAuthority', () => {
    const base = {
      schemaVersion: 1,
      id: 'acme.search',
      name: 'Acme Search',
      version: '1.0.0',
      publisher: 'acme',
      engines: { mousse: '>=0.4.2' },
      permissions: ['mcp:local-process'],
      contributes: {
        mcpServers: [{ id: 'search', transport: 'stdio', private: true, command: '${extensionRoot}/bin/search.mjs' }],
        searchProviders: [{ id: 'exa', name: 'Exa', server: 'search', protocolVersion: 1, destinations: ['https://api.exa.ai'] }]
      }
    }
    const ok = validateExtensionManifest(base)
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    expect(ok.ignoredContributions).toEqual([])
    expect(ok.authority.remoteOrigins).toEqual(['https://api.exa.ai'])

    // Adding a destination widens EffectiveAuthority.
    const widened = validateExtensionManifest({
      ...base,
      contributes: {
        ...base.contributes,
        searchProviders: [{ ...base.contributes.searchProviders[0], destinations: ['https://api.exa.ai', 'https://backup.exa.ai'] }]
      }
    })
    expect(widened.ok).toBe(true)
    if (widened.ok) {
      expect(diffEffectiveAuthority(ok.authority, widened.authority).widened).toBe(true)
    }

    // Local providers allow loopback HTTP destinations and record their origin in EffectiveAuthority.
    const localOk = validateExtensionManifest({
      ...base,
      contributes: {
        ...base.contributes,
        searchProviders: [{ id: 'searxng', server: 'search', protocolVersion: 1, local: true, destinations: ['http://127.0.0.1:8888'] }]
      }
    })
    expect(localOk.ok).toBe(true)
    if (localOk.ok) {
      expect(localOk.authority.remoteOrigins).toEqual(['http://127.0.0.1:8888'])
      const localChanged = validateExtensionManifest({
        ...base,
        contributes: {
          ...base.contributes,
          searchProviders: [{ id: 'searxng', server: 'search', protocolVersion: 1, local: true, destinations: ['http://127.0.0.1:9999'] }]
        }
      })
      expect(localChanged.ok).toBe(true)
      if (localChanged.ok) expect(diffEffectiveAuthority(localOk.authority, localChanged.authority).widened).toBe(true)
    }

    const badServer = validateExtensionManifest({
      ...base,
      contributes: { ...base.contributes, searchProviders: [{ id: 'exa', server: 'missing', protocolVersion: 1 }] }
    })
    expect(badServer.ok).toBe(false)

    const badHttp = validateExtensionManifest({
      ...base,
      contributes: {
        ...base.contributes,
        searchProviders: [{ id: 'exa', server: 'search', protocolVersion: 1, destinations: ['http://api.exa.ai'] }]
      }
    })
    expect(badHttp.ok).toBe(false)

    const badCreds = validateExtensionManifest({
      ...base,
      contributes: {
        ...base.contributes,
        searchProviders: [{ id: 'exa', server: 'search', protocolVersion: 1, destinations: ['https://user:pass@api.exa.ai'] }]
      }
    })
    expect(badCreds.ok).toBe(false)
  })

  it('validates secretPool settings, searchProviders[].keyPool, and forbids env expansion of secretPool', () => {
    const withPool = {
      schemaVersion: 1,
      id: 'mousse.exa',
      name: 'Exa Search',
      version: '1.0.0',
      publisher: 'mousse',
      engines: { mousse: '>=0.4.2' },
      permissions: ['mcp:local-process', 'secrets'],
      contributes: {
        settings: [{ key: 'apiKeys', label: 'API keys', kind: 'secretPool', required: true }],
        mcpServers: [{ id: 'search', transport: 'stdio', private: true, command: '${extensionRoot}/bin/exa-search.mjs' }],
        searchProviders: [{ id: 'exa', name: 'Exa', server: 'search', protocolVersion: 1, keyPool: 'apiKeys', destinations: ['https://api.exa.ai'] }]
      }
    }
    const ok = validateExtensionManifest(withPool)
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.authority.secretSlots).toEqual(['apiKeys'])
      expect(ok.authority.remoteOrigins).toEqual(['https://api.exa.ai'])
    }

    // Missing `secrets` permission is rejected.
    const noSecretsPerm = validateExtensionManifest({ ...withPool, permissions: ['mcp:local-process'] })
    expect(noSecretsPerm.ok).toBe(false)

    // `secretPool` cannot have a default.
    const withDefault = validateExtensionManifest({
      ...withPool,
      contributes: {
        ...withPool.contributes,
        settings: [{ key: 'apiKeys', label: 'API keys', kind: 'secretPool', default: 'nope' }]
      }
    })
    expect(withDefault.ok).toBe(false)

    // `env` may never reference `${secret:<poolSlot>}` (Mousse supplies one key per attempt instead).
    const envRef = validateExtensionManifest({
      ...withPool,
      contributes: {
        ...withPool.contributes,
        mcpServers: [{ id: 'search', transport: 'stdio', private: true, command: '${extensionRoot}/bin/exa-search.mjs', env: { ALL_KEYS: '${secret:apiKeys}' } }]
      }
    })
    expect(envRef.ok).toBe(false)
    if (!envRef.ok) expect(envRef.errors.join('\n')).toMatch(/secretPool/)

    // `keyPool` must point at a declared `secretPool` setting, not a plain `secret` or missing key.
    const plainSecretPool = validateExtensionManifest({
      ...withPool,
      contributes: {
        ...withPool.contributes,
        settings: [{ key: 'apiKeys', label: 'API key', kind: 'secret' }]
      }
    })
    expect(plainSecretPool.ok).toBe(false)
    if (!plainSecretPool.ok) expect(plainSecretPool.errors.join('\n')).toMatch(/keyPool/)
  })
})
