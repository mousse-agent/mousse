/** Real signed catalogs and real ZIP packages for the extension installer and bridge tests. */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { validateExtensionManifest } from '../../src/shared/extensions/manifest'
import type {
  EffectiveAuthority,
  ExtensionCatalog,
  ExtensionRegistryConfig,
  ExtensionRevocationEntry
} from '../../src/shared/extensions/types'
import { ExtensionCatalogService } from '../../src/mms/extensions/ExtensionCatalogService'
import { ExtensionInstallerService, type TeardownReason } from '../../src/mms/extensions/ExtensionInstallerService'
import { ExtensionStateStore } from '../../src/mms/extensions/ExtensionStateStore'
import { OFFICIAL_REGISTRY_ID, sha256HexSync } from '../../src/mms/extensions/trust'

export const EXT_ID = 'acme.tools'
export const MOUSSE_VERSION = '0.3.0'

export function keyPair(): { privateKey: KeyObject; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return { privateKey, publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() }
}

export function signEnvelope(bytes: Uint8Array, privateKey: KeyObject, keyId = 'k1'): Uint8Array {
  const signatureBase64 = sign(null, Buffer.from(bytes), privateKey).toString('base64')
  return Buffer.from(JSON.stringify({ schemaVersion: 1, algorithm: 'ed25519', keyId, signatureBase64 }))
}

/** `acme.tools`: one skill, one bundled stdio MCP server with a secret, optionally a remote server (wider authority). */
export function manifest(version: string, options: { remote?: boolean } = {}): Record<string, any> {
  return {
    schemaVersion: 1,
    id: EXT_ID,
    name: 'Acme Tools',
    version,
    publisher: 'acme',
    engines: { mousse: '>=0.2.1' },
    permissions: ['skills', 'mcp:local-process', 'secrets', ...(options.remote ? ['mcp:remote', 'network:api.acme.dev'] : [])],
    contributes: {
      skills: [{ id: 'hello', path: 'skills/hello' }],
      mcpServers: [
        {
          id: 'engine',
          transport: 'stdio',
          command: '${extensionRoot}/bin/server.sh',
          args: ['--root', '${extensionRoot}'],
          env: { ACME_KEY: '${secret:apiKey}', ACME_HOME: '$HOME', ACME_AWS: '$AWS_SECRET_ACCESS_KEY', ACME_WIN: '%USERPROFILE%' }
        },
        ...(options.remote ? [{ id: 'cloud', transport: 'http', url: 'https://api.acme.dev/mcp', headers: { Authorization: 'Bearer ${secret:apiKey}' } }] : [])
      ],
      settings: [
        { key: 'apiKey', label: 'API key', kind: 'secret' },
        { key: 'quality', label: 'Quality', kind: 'select', default: 'high', options: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }] }
      ]
    }
  }
}

/** `who` says which process answered and which accounts it was given; `wait` never answers. */
export const ACCOUNTS_ENGINE = String.raw`#!/usr/bin/env node
import { createInterface } from 'node:readline'
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const given = process.env.ACCOUNTS ? JSON.parse(process.env.ACCOUNTS) : { accounts: [] }
const who = { pid: process.pid, emails: given.accounts.map((account) => account.email), default: given.default ?? null, env: process.env.ACCOUNTS ?? '' }
const tool = (name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } })
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') send({ id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'engine', version: '1.0.0' } } })
  else if (message.method === 'tools/list') send({ id: message.id, result: { tools: [tool('who'), tool('wait')] } })
  else if (message.method === 'tools/call' && message.params.name === 'who') send({ id: message.id, result: { content: [{ type: 'text', text: JSON.stringify(who) }] } })
  else if (message.method === 'mousse/accounts/check') send({ id: message.id, result: who })
  else if (message.method === 'ping') send({ id: message.id, result: {} })
})
process.stdin.on('end', () => process.exit(0))
`

/** `acme.tools` with an `accounts` setting that its server gets. */
export function accountsManifest(): Record<string, any> {
  const value = manifest('1.0.0')
  value.contributes.mcpServers = [{ id: 'engine', transport: 'stdio', command: '${extensionRoot}/bin/engine.mjs', env: { ACCOUNTS: '${secret:accounts}' } }]
  value.contributes.settings = [{ key: 'accounts', label: 'Accounts', kind: 'accounts', accounts: { appPassword: { createUrl: 'https://myaccount.google.com/apppasswords' } } }]
  return value
}

export function authorityOf(manifestValue: Record<string, any>): EffectiveAuthority {
  const result = validateExtensionManifest(manifestValue)
  if (!result.ok) throw new Error(result.errors.join('\n'))
  return result.authority
}

/** A real `.mousse-ext` ZIP. `extra` adds or overrides entries. */
export function packageZip(manifestValue: Record<string, any>, extra: Record<string, string> = {}): Uint8Array {
  const files: Record<string, Uint8Array> = {
    'mousse-extension.json': Buffer.from(JSON.stringify(manifestValue)),
    'skills/hello/SKILL.md': Buffer.from(`---\nname: hello\ndescription: Says hello (${manifestValue.version}).\n---\n\nSay hello.\n`),
    'bin/server.sh': Buffer.from('#!/bin/sh\nexit 0\n')
  }
  for (const [path, content] of Object.entries(extra)) files[path] = Buffer.from(content)
  return zipSync(files)
}

export interface Release {
  version: string
  zip: Uint8Array
  authority: EffectiveAuthority
  /** Override the digest the catalog lists. */
  sha256?: string
}

export function catalogBytes(options: {
  releases: Release[]
  catalogVersion: number
  expiresAt: string
  revocations?: ExtensionRevocationEntry[]
}): Uint8Array {
  const catalog: ExtensionCatalog = {
    schemaVersion: 1,
    registryId: OFFICIAL_REGISTRY_ID,
    catalogVersion: options.catalogVersion,
    generatedAt: '2026-12-01T00:00:00.000Z',
    expiresAt: options.expiresAt,
    publishers: [{ id: 'acme', displayName: 'Acme', trustTier: 'verified' }],
    extensions: [
      {
        id: EXT_ID,
        publisher: 'acme',
        name: 'Acme Tools',
        summary: 'Tools from Acme.',
        versions: options.releases.map((release) => ({
          version: release.version,
          publishedAt: '2026-12-01T00:00:00.000Z',
          engines: { mousse: '>=0.2.1' },
          targets: [
            {
              target: 'universal',
              url: `https://downloads.acme.dev/${release.version}.mousse-ext`,
              size: release.zip.length,
              sha256: release.sha256 ?? sha256HexSync(release.zip),
              effectiveAuthority: release.authority
            }
          ]
        }))
      }
    ],
    revocations: options.revocations ?? []
  }
  return Buffer.from(JSON.stringify(catalog))
}

export function release(version: string, options: { remote?: boolean; extra?: Record<string, string>; sha256?: string } = {}): Release {
  const value = manifest(version, options)
  return { version, zip: packageZip(value, options.extra), authority: authorityOf(value), sha256: options.sha256 }
}

export interface Harness {
  root: string
  store: ExtensionStateStore
  catalog: ExtensionCatalogService
  installer: ExtensionInstallerService
  registry: ExtensionRegistryConfig
  privateKey: KeyObject
  clock: { now: Date }
  downloads: Map<string, Uint8Array>
  teardowns: Array<{ extensionId: string; reason: TeardownReason; generation: number }>
  reconciles: Array<{ reason: string; extensionIds: string[] }>
  deletedSecrets: string[]
  /** Signs and accepts a catalog listing these releases; their ZIPs become downloadable. */
  publish(releases: Release[], options?: { catalogVersion?: number; expiresAt?: string; revocations?: ExtensionRevocationEntry[] }): Promise<void>
  cleanup(): Promise<void>
}

export async function createHarness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'mousse-ext-'))
  const { privateKey, publicPem } = keyPair()
  const registry: ExtensionRegistryConfig = {
    id: OFFICIAL_REGISTRY_ID,
    name: 'Mousse Extensions',
    catalogUrl: 'https://registry.example/registry.json',
    publicKeys: { k1: publicPem },
    official: true,
    enabled: true,
    addedAt: '2026-12-01T00:00:00.000Z'
  }
  const clock = { now: new Date('2026-12-09T12:00:00.000Z') }
  const store = new ExtensionStateStore(join(root, 'extensions'))
  const catalog = new ExtensionCatalogService({ store, mousseVersion: MOUSSE_VERSION, platform: 'linux', arch: 'x64', officialRegistry: registry, now: () => clock.now })
  const downloads = new Map<string, Uint8Array>()
  const teardowns: Harness['teardowns'] = []
  const reconciles: Harness['reconciles'] = []
  const deletedSecrets: Harness['deletedSecrets'] = []
  const installer = new ExtensionInstallerService({
    store,
    catalog,
    mousseVersion: MOUSSE_VERSION,
    platform: 'linux',
    arch: 'x64',
    now: () => clock.now,
    download: async (url) => {
      const bytes = downloads.get(url)
      if (!bytes) throw new Error(`404 ${url}`)
      return (async function* () {
        // Two chunks, so streaming size and digest checks see more than one piece.
        yield bytes.subarray(0, Math.floor(bytes.length / 2))
        yield bytes.subarray(Math.floor(bytes.length / 2))
      })()
    },
    teardown: async (extensionId, reason, generation) => {
      teardowns.push({ extensionId, reason, generation })
    },
    reconcile: async (reason, extensionIds) => {
      reconciles.push({ reason, extensionIds })
    },
    deleteSecrets: (extensionId) => { deletedSecrets.push(extensionId) }
  })
  await installer.startup()
  let catalogVersion = 0
  return {
    root,
    store,
    catalog,
    installer,
    registry,
    privateKey,
    clock,
    downloads,
    teardowns,
    reconciles,
    deletedSecrets,
    async publish(releases, options = {}) {
      catalogVersion = options.catalogVersion ?? catalogVersion + 1
      for (const item of releases) downloads.set(`https://downloads.acme.dev/${item.version}.mousse-ext`, item.zip)
      const bytes = catalogBytes({ releases, catalogVersion, expiresAt: options.expiresAt ?? '2026-12-16T00:00:00.000Z', revocations: options.revocations })
      await catalog.acceptCatalog(registry, bytes, signEnvelope(bytes, privateKey))
    },
    cleanup: () => rm(root, { recursive: true, force: true })
  }
}
