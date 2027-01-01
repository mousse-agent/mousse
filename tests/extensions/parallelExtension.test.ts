/**
 * Slice 5 end-to-end proof for the standalone `extensions/mousse.parallel` search package.
 *
 * Proves that a second independently packaged search provider (Parallel) installs, switches from Exa, runs ordered
 * multi-key failover + keyless fallback, imports a legacy `web-tool:parallel` key, updates, and uninstalls cleanly
 * with ZERO vendor-specific changes in Mousse core (`src/`).
 *
 * Inputs listed (section 4 of test-the-claim):
 * - Parallel `/v1/search` REST contract (`extensions/mousse.parallel/bin/parallel-search.mjs`):
 *   request body (`objective`, `search_queries`, `mode` for `fast`/`auto`/`deep`, `advanced_settings.max_results`),
 *   `x-api-key` header, response excerpts/publish_date mapping, empty 200 ok, 401 auth_invalid, 402 generic vs
 *   `INSUFFICIENT_CREDITS` + `org_id` scope_exhausted, 403 policy vs auth, 429 + `Retry-After`, 422 invalid_request,
 *   504 timeout, 503 transient, missing credential.
 * - Real `extensions/mousse.parallel` package + icon: validates, installs, hides from agent tools, runs over stdio.
 * - Full lifecycle alongside `extensions/mousse.exa`: install both -> switch Exa -> Parallel -> multi-key rotation ->
 *   keyless free fallback (0 auth headers) -> verified legacy `web-tool:parallel` migration -> update 1.0.0 -> 1.1.0 ->
 *   uninstall (returns to `free`, cleans secrets/availability).
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zipSync } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateExtensionManifest } from '../../src/shared/extensions/manifest'
import type { ExtensionManifest, InstalledExtensionRecord } from '../../src/shared/extensions/types'
import { ExtensionCatalogService } from '../../src/mms/extensions/ExtensionCatalogService'
import { ExtensionInstallerService } from '../../src/mms/extensions/ExtensionInstallerService'
import { ExtensionIntegrationBridge } from '../../src/mms/extensions/ExtensionIntegrationBridge'
import { ExtensionKeyPool } from '../../src/mms/extensions/ExtensionKeyPool'
import { ExtensionSearchService, type WebSearchCallerContext } from '../../src/mms/extensions/ExtensionSearchService'
import { ExtensionSecrets } from '../../src/mms/extensions/extensionSecrets'
import { ExtensionStateStore } from '../../src/mms/extensions/ExtensionStateStore'
import { SearchAvailabilityStore, searchProviderKey } from '../../src/mms/extensions/SearchAvailabilityStore'
import { SearchFailoverRouter } from '../../src/mms/extensions/SearchFailoverRouter'
import { SearchKeyMigration } from '../../src/mms/extensions/SearchKeyMigration'
import { McpManager } from '../../src/mms/integrations/mcp/McpManager'
import { McpRegistry } from '../../src/mms/integrations/mcp/McpRegistry'
import { WebTools } from '../../src/mms/orchestrator/WebTools'
import { settingsStore, testProfileContext } from '../fixtures/agent-platform/integrations/helpers'
// @ts-expect-error Standalone ESM extension script outside src/
import { executeParallelSearch } from '../../extensions/mousse.parallel/bin/parallel-search.mjs'

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const EXA_EXT_DIR = join(REPO_ROOT, 'extensions', 'mousse.exa')
const PARALLEL_EXT_DIR = join(REPO_ROOT, 'extensions', 'mousse.parallel')
const PARALLEL_SCRIPT_PATH = join(PARALLEL_EXT_DIR, 'bin', 'parallel-search.mjs')
const PARALLEL_EXT_ID = 'mousse.parallel'
const PARALLEL_PROVIDER_KEY = searchProviderKey(PARALLEL_EXT_ID, 'parallel')

interface MockParallelCall {
  path: string
  apiKey: string
  body: Record<string, unknown>
}

interface MockParallelReply {
  status: number
  headers?: Record<string, string>
  body: unknown
}

async function startFakeParallelServer(handler: (call: MockParallelCall) => MockParallelReply | Promise<MockParallelReply>) {
  const calls: MockParallelCall[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const apiKey = String(req.headers['x-api-key'] ?? '')
      let body: Record<string, unknown> = {}
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      } catch {
        /* malformed */
      }
      const call: MockParallelCall = { path: req.url ?? '', apiKey, body }
      calls.push(call)
      void Promise.resolve(handler(call)).then((reply) => {
        if (res.destroyed || res.writableEnded) return
        res.writeHead(reply.status, { 'content-type': 'application/json', ...(reply.headers ?? {}) })
        res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body))
      })
    })
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined)
  }
})

describe('standalone mousse.parallel package and REST error mapping', () => {
  it('validates, installs, hides from agent tools, and runs the real extensions/mousse.parallel package', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-parallel-real-pkg-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    const manifestRaw = readFileSync(join(PARALLEL_EXT_DIR, 'mousse-extension.json'), 'utf8')
    const scriptRaw = readFileSync(PARALLEL_SCRIPT_PATH, 'utf8')
    const iconBytes = new Uint8Array(readFileSync(join(PARALLEL_EXT_DIR, 'assets', 'icon.png')))
    const validated = validateExtensionManifest(JSON.parse(manifestRaw))
    expect(validated.ok).toBe(true)
    if (!validated.ok) return
    expect(validated.authority.secretSlots).toEqual(['apiKeys'])
    expect(validated.authority.remoteOrigins).toEqual(['https://api.parallel.ai'])

    const pkgPath = join(root, 'mousse.parallel-1.0.0.mousse-ext')
    await writeFile(
      pkgPath,
      zipSync({
        'mousse-extension.json': new TextEncoder().encode(manifestRaw),
        'bin/parallel-search.mjs': new TextEncoder().encode(scriptRaw),
        'assets/icon.png': iconBytes
      })
    )

    const store = new ExtensionStateStore(join(root, 'extensions'))
    const catalog = new ExtensionCatalogService({ store, mousseVersion: '0.4.2' })
    let installer!: ExtensionInstallerService
    let mcp!: McpManager
    const bridge = new ExtensionIntegrationBridge({
      store,
      isGenerationActive: (id, gen) => installer.isGenerationActive(id, gen),
      generationLifetime: (id, gen) => installer.generationLifetime(id, gen),
      closeMcpConnections: async (ids) => {
        await mcp.closeExtensionConnections(ids)
      }
    })
    installer = new ExtensionInstallerService({
      store,
      catalog,
      mousseVersion: '0.4.2',
      teardown: (id) => bridge.teardown(id),
      reconcile: (reason, ids) => bridge.reconcile(reason, ids)
    })
    const context = testProfileContext({ profileId: 'parallel-real-pkg', profileRoot: root })
    const mcpRegistry = new McpRegistry(context)
    mcpRegistry.setExtensionServerProvider(bridge)
    mcp = new McpManager(mcpRegistry, settingsStore() as never, async () => {})
    mcp.setExtensionLaunchResolver(bridge)
    cleanups.push(() => mcp.closeExtensionConnections([PARALLEL_EXT_ID]))

    await installer.startup()
    await installer.install({ source: 'local', path: pkgPath, approvedAuthority: validated.authority, developerOverride: true })

    // Private capability-only server must never expose agent tools.
    expect(await mcp.getEnabledTools()).toEqual([])
    const search = new ExtensionSearchService({
      bridge,
      mcp,
      resolveThreadProject: () => ({ found: true, projectId: null })
    })
    const provider = search.resolveProvider(PARALLEL_EXT_ID, 'parallel')
    expect(provider).toMatchObject({
      extensionId: PARALLEL_EXT_ID,
      providerId: 'parallel',
      keyPool: 'apiKeys',
      local: false,
      destinations: ['https://api.parallel.ai']
    })

    // Invoking without a credential exercises the real stdio child process cleanly without making external HTTP calls.
    const res = await search.search(
      { target: { extensionId: PARALLEL_EXT_ID, providerId: 'parallel' }, query: 'mousse', numResults: 3, maxChars: 2000, timeoutMs: 5000 },
      { threadId: 't-real-parallel' }
    )
    expect(res.status).toBe('answered')
    if (res.status === 'answered') {
      expect(res.outcome).toMatchObject({ status: 'error', kind: 'auth_invalid' })
    }
  })

  it('sends the documented /v1/search request body and maps Parallel REST outcomes accurately', async () => {
    const requests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []
    let nextReply: { status: number; headers?: Record<string, string>; body: unknown } = {
      status: 200,
      body: {
        search_id: 'search_1',
        results: [
          {
            title: 'Parallel Docs',
            url: 'https://docs.parallel.ai/search',
            publish_date: '2026-12-20',
            excerpts: ['First excerpt.', 'Second excerpt.']
          }
        ]
      }
    }
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({
        url,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      })
      return new Response(JSON.stringify(nextReply.body), {
        status: nextReply.status,
        headers: { 'content-type': 'application/json', ...(nextReply.headers ?? {}) }
      })
    })
    const now = () => Date.parse('2027-01-01T00:00:00.000Z')

    // 200 normal + mode mapping (`deep` -> `advanced`, `fast` -> `fast`, default -> `basic`)
    const okDeep = await executeParallelSearch(
      { query: 'rust async io', numResults: 5, maxChars: 6000, type: 'deep', credential: { secret: 'p-key-1' } },
      { fetchImpl, now }
    )
    expect(okDeep).toEqual({
      status: 'ok',
      engine: 'parallel',
      results: [
        {
          title: 'Parallel Docs',
          url: 'https://docs.parallel.ai/search',
          excerpt: 'First excerpt.\n…\nSecond excerpt.',
          publishedAt: '2026-12-20'
        }
      ]
    })
    expect(requests[0]!.url).toBe('https://api.parallel.ai/v1/search')
    expect(requests[0]!.headers['x-api-key']).toBe('p-key-1')
    expect(requests[0]!.body).toEqual({
      objective: 'rust async io',
      search_queries: ['rust async io'],
      mode: 'advanced',
      advanced_settings: { max_results: 5 }
    })

    // 200 empty results counts as ok (default `auto` mode uses cost-efficient `fast` mode)
    nextReply = { status: 200, body: { results: [] } }
    const emptyOk = await executeParallelSearch(
      { query: 'nothing', numResults: 4, maxChars: 4000, type: 'auto', credential: { secret: 'p-key-1' } },
      { fetchImpl, now }
    )
    expect(emptyOk).toEqual({ status: 'ok', engine: 'parallel', results: [] })
    expect(requests[1]!.body.mode).toBe('fast')

    // Error mapping matrix (hand-authored fixtures matching Parallel REST API HTTP semantics)
    const cases: Array<{
      name: string
      reply: { status: number; headers?: Record<string, string>; body: unknown }
      expected: Record<string, unknown>
    }> = [
      {
        name: '401 unauthorized',
        reply: { status: 401, body: { error: { code: 'UNAUTHORIZED', message: 'Invalid API key' } } },
        expected: { status: 'error', kind: 'auth_invalid' }
      },
      {
        name: '402 generic key budget exhausted',
        reply: { status: 402, body: { message: 'Key budget cap reached', reset_at: '2027-02-01T00:00:00.000Z' } },
        expected: { status: 'error', kind: 'key_exhausted', resetAt: '2027-02-01T00:00:00.000Z' }
      },
      {
        name: '402 verified org credit exhaustion with type:error envelope and org_id',
        reply: {
          status: 402,
          headers: { 'x-parallel-org-id': 'org_42', 'x-ratelimit-reset': '99999999999999999999' },
          body: { type: 'error', error: { code: 'INSUFFICIENT_CREDITS', message: 'Workspace credits depleted' } }
        },
        expected: { status: 'error', kind: 'scope_exhausted', scopeId: 'org_42' }
      },
      {
        name: '403 content filter',
        reply: { status: 403, body: { code: 'PROHIBITED_CONTENT', message: 'Blocked query' } },
        expected: { status: 'error', kind: 'invalid_request' }
      },
      {
        name: '403 forbidden key',
        reply: { status: 403, body: { message: 'Key lacks search permission' } },
        expected: { status: 'error', kind: 'auth_invalid' }
      },
      {
        name: '429 rate limited with Retry-After',
        reply: { status: 429, headers: { 'retry-after': '45' }, body: { message: 'Slow down' } },
        expected: { status: 'error', kind: 'rate_limited', retryAfterMs: 45_000 }
      },
      {
        name: '422 invalid request',
        reply: { status: 422, body: { detail: 'search_queries required' } },
        expected: { status: 'error', kind: 'invalid_request' }
      },
      {
        name: '504 timeout',
        reply: { status: 504, body: { message: 'Gateway timeout' } },
        expected: { status: 'error', kind: 'timeout' }
      },
      {
        name: '503 transient',
        reply: { status: 503, body: { message: 'Service unavailable' } },
        expected: { status: 'error', kind: 'transient' }
      }
    ]

    for (const tc of cases) {
      nextReply = tc.reply
      const outcome = await executeParallelSearch(
        { query: tc.name, numResults: 3, maxChars: 2000, credential: { secret: 'p-key-1' } },
        { fetchImpl, now }
      )
      expect(outcome, tc.name).toMatchObject(tc.expected)
    }
  })
})

describe('Parallel end-to-end lifecycle alongside Exa with zero core branches', () => {
  it('installs, switches from Exa to Parallel, fails over across keys and keyless free search, migrates legacy Parallel key, updates, and uninstalls cleanly', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-parallel-e2e-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    let keyState: Record<string, 'ok' | 'exhausted'> = {
      'par-personal': 'exhausted',
      'par-work': 'ok',
      'legacy-par-key': 'ok'
    }
    const keyTag: Record<string, string> = {
      'par-personal': 'slot-personal',
      'par-work': 'slot-work',
      'legacy-par-key': 'slot-migrated'
    }
    const fakeParallel = await startFakeParallelServer((call) => {
      if (keyState[call.apiKey] === 'exhausted') {
        return { status: 402, body: { message: 'Budget cap reached for this key' } }
      }
      return {
        status: 200,
        body: {
          results: [
            {
              title: `Parallel answer via ${keyTag[call.apiKey] ?? 'unknown'}`,
              url: 'https://docs.parallel.ai/result',
              publish_date: '2026-12-30',
              excerpts: [`Query: ${String(call.body.objective)}`]
            }
          ]
        }
      }
    })
    cleanups.push(() => fakeParallel.close())

    const store = new ExtensionStateStore(join(root, 'extensions'))
    const secrets = new ExtensionSecrets(root)
    const keyPool = new ExtensionKeyPool({ secrets })
    const availability = new SearchAvailabilityStore({ root: store.root })
    const catalog = new ExtensionCatalogService({ store, mousseVersion: '0.4.2' })
    let installer!: ExtensionInstallerService
    let mcp!: McpManager
    let router!: SearchFailoverRouter

    const bridge = new ExtensionIntegrationBridge({
      store,
      isGenerationActive: (id, gen) => installer.isGenerationActive(id, gen),
      generationLifetime: (id, gen) => installer.generationLifetime(id, gen),
      readSecret: (name) => secrets.read(name),
      closeMcpConnections: async (ids) => {
        await mcp.closeExtensionConnections(ids)
      }
    })
    installer = new ExtensionInstallerService({
      store,
      catalog,
      mousseVersion: '0.4.2',
      teardown: (id) => bridge.teardown(id),
      reconcile: (reason, ids) => bridge.reconcile(reason, ids),
      deleteSecrets: (id) => {
        secrets.takeAll(id)
      },
      forgetSearchState: (id) => availability.forgetExtension(id),
      onUninstalled: (id) => router.onExtensionUninstalled(id)
    })
    const context = testProfileContext({ profileId: 'parallel-e2e', profileRoot: root })
    const mcpRegistry = new McpRegistry(context)
    const extOnlyRegistry = {
      discover: async (opts: Parameters<McpRegistry['discover']>[0]) => {
        const snap = await mcpRegistry.discover(opts)
        return { ...snap, servers: snap.servers.filter((s) => s.source === 'extension') }
      }
    } as unknown as McpRegistry
    mcpRegistry.setExtensionServerProvider(bridge)
    mcp = new McpManager({ ...extOnlyRegistry, context }, settingsStore() as never, async () => {})
    mcp.setExtensionLaunchResolver(bridge)
    cleanups.push(() => mcp.closeExtensionConnections(['mousse.exa', PARALLEL_EXT_ID]))

    await installer.startup()

    // 1. Install BOTH Exa and Parallel side-by-side.
    const exaManifest = JSON.parse(readFileSync(join(EXA_EXT_DIR, 'mousse-extension.json'), 'utf8')) as ExtensionManifest
    const exaValidated = validateExtensionManifest(exaManifest)
    if (!exaValidated.ok) throw new Error(exaValidated.errors.join('; '))
    const exaPkg = join(root, 'mousse.exa.mousse-ext')
    await writeFile(
      exaPkg,
      zipSync({
        'mousse-extension.json': new TextEncoder().encode(JSON.stringify(exaManifest)),
        'bin/exa-search.mjs': new Uint8Array(readFileSync(join(EXA_EXT_DIR, 'bin', 'exa-search.mjs'))),
        'assets/icon.png': new Uint8Array(readFileSync(join(EXA_EXT_DIR, 'assets', 'icon.png')))
      })
    )
    await installer.install({ source: 'local', path: exaPkg, approvedAuthority: exaValidated.authority, developerOverride: true })

    const makeParallelPkg = async (version: string) => {
      const baseManifest = JSON.parse(readFileSync(join(PARALLEL_EXT_DIR, 'mousse-extension.json'), 'utf8')) as ExtensionManifest
      const manifest: ExtensionManifest = { ...baseManifest, version }
      const validated = validateExtensionManifest(manifest)
      if (!validated.ok) throw new Error(validated.errors.join('; '))
      const wrapper = `import { startParallelStdioServer } from ${JSON.stringify(PARALLEL_SCRIPT_PATH)}\nstartParallelStdioServer({ baseUrl: ${JSON.stringify(fakeParallel.baseUrl)} })\n`
      const pkgPath = join(root, `mousse.parallel-${version}.mousse-ext`)
      await writeFile(
        pkgPath,
        zipSync({
          'mousse-extension.json': new TextEncoder().encode(JSON.stringify(manifest)),
          'bin/parallel-search.mjs': new TextEncoder().encode(wrapper),
          'assets/icon.png': new Uint8Array(readFileSync(join(PARALLEL_EXT_DIR, 'assets', 'icon.png')))
        })
      )
      return { pkgPath, validated }
    }

    const v1 = await makeParallelPkg('1.0.0')
    await installer.install({ source: 'local', path: v1.pkgPath, approvedAuthority: v1.validated.authority, developerOverride: true })

    // Mark Parallel as official (as signed registry installs do) so legacy migration offer is verified.
    const installedParallel = store.getInstalled(PARALLEL_EXT_ID)!
    await store.publishRecord(PARALLEL_EXT_ID, { ...installedParallel, trustTier: 'official' } satisfies InstalledExtensionRecord)

    const search = new ExtensionSearchService({
      bridge,
      mcp,
      resolveThreadProject: () => ({ found: true, projectId: null })
    })
    router = new SearchFailoverRouter({ root: store.root, store, keyPool, availability, searchService: search })

    const freeCalls: Array<{ url: string; headers: Record<string, string> }> = []
    const freeFetcher = vi.fn(async (url: string, init?: RequestInit) => {
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = String(v)
      freeCalls.push({ url, headers })
      return new Response(
        JSON.stringify({
          result: { content: [{ type: 'text', text: 'Title: Free Fallback\nURL: https://free.example/ok\nKeyless answer.' }] }
        }),
        { headers: { 'content-type': 'application/json' } }
      )
    })
    const legacyValues: Partial<Record<'exa' | 'parallel', string>> = { parallel: 'legacy-par-key' }
    const creds = {
      read: async (id: string) => (id === 'web-tool:parallel' && legacyValues.parallel ? { key: legacyValues.parallel } : undefined)
    } as never
    const web = new WebTools(creds, freeFetcher as never, freeFetcher as never, router)
    const caller: WebSearchCallerContext = { threadId: 't-parallel' }

    // 2. Start on Exa, then switch to Parallel and add Personal + Work keys.
    await router.setSelection({ mode: 'extension', extensionId: 'mousse.exa', providerId: 'exa' })
    await router.setSelection({ mode: 'extension', extensionId: PARALLEL_EXT_ID, providerId: 'parallel' })

    const parRec = store.getInstalled(PARALLEL_EXT_ID)!
    keyPool.addKey(parRec, 'apiKeys', { label: 'Personal', secret: 'par-personal' })
    keyPool.addKey(parRec, 'apiKeys', { label: 'Work', secret: 'par-work' })

    // 3. Ordered failover: Personal returns 402 -> Work answers on the same search.
    const r1 = await web.execute('web_search', { query: 'sqlite wal checkpoint' }, undefined, caller)
    expect(r1.isError).toBeFalsy()
    expect(r1.text).toContain('Parallel answer via slot-work')
    expect(r1.text).not.toContain('par-work')
    expect(fakeParallel.calls.map((c) => c.apiKey)).toEqual(['par-personal', 'par-work'])
    expect(freeCalls).toHaveLength(0)

    // 4. Exhaust Work too -> new thread skips Personal, tries Work (402), falls back keyless with 0 auth headers.
    keyState['par-work'] = 'exhausted'
    const r2 = await web.execute('web_search', { query: 'duckdb parquet' }, undefined, { threadId: 't-2' })
    expect(r2.isError).toBeFalsy()
    expect(r2.text).toContain('Free Fallback')
    expect(fakeParallel.calls.map((c) => c.apiKey)).toEqual(['par-personal', 'par-work', 'par-work'])
    expect(freeCalls).toHaveLength(1)
    expect(freeCalls[0]!.headers['x-api-key']).toBeUndefined()
    expect(freeCalls[0]!.headers['authorization']).toBeUndefined()
    expect(availability.getRouteStatus(PARALLEL_PROVIDER_KEY)?.usingFreeFallback).toBe(true)

    // 5. Verified legacy `web-tool:parallel` key migration works through the generic SearchKeyMigration.
    const migration = new SearchKeyMigration({
      root: store.root,
      store,
      keyPool,
      router,
      legacy: {
        has: (s) => Boolean(legacyValues[s]),
        readKey: async (s) => legacyValues[s],
        retire: async (s) => {
          delete legacyValues[s]
        }
      }
    })
    expect(migration.listOffers()).toEqual([
      { service: 'parallel', extensionId: PARALLEL_EXT_ID, providerId: 'parallel', keyPool: 'apiKeys', extensionName: 'Parallel Search' }
    ])
    await migration.migrate({ service: 'parallel', extensionId: PARALLEL_EXT_ID, label: 'Migrated Parallel' })
    expect(legacyValues.parallel).toBeUndefined()

    const r3 = await web.execute('web_search', { query: 'migrated parallel query' }, undefined, caller)
    expect(r3.isError).toBeFalsy()
    expect(r3.text).toContain('Parallel answer via slot-migrated')
    expect(r3.text).not.toContain('legacy-par-key')

    // 6. Update Parallel 1.0.0 -> 1.1.0 (in place via local reinstall of newer version) and keep searching.
    const v2 = await makeParallelPkg('1.1.0')
    await installer.install({ source: 'local', path: v2.pkgPath, approvedAuthority: v2.validated.authority, developerOverride: true })
    await store.publishRecord(PARALLEL_EXT_ID, {
      ...store.getInstalled(PARALLEL_EXT_ID)!,
      trustTier: 'official'
    })
    expect(store.getInstalled(PARALLEL_EXT_ID)?.version).toBe('1.1.0')
    const r4 = await web.execute('web_search', { query: 'after parallel update' }, undefined, caller)
    expect(r4.isError).toBeFalsy()
    expect(r4.text).toContain('Parallel answer via slot-migrated')

    // 7. Uninstall Parallel (removeData: true) -> transitions selection to `free` (never back to `legacy`), cleans secrets & ledger.
    const current = store.getInstalled(PARALLEL_EXT_ID)!
    await installer.uninstall({ extensionId: PARALLEL_EXT_ID, expectedGeneration: current.generation, removeData: true })
    expect(store.getInstalled(PARALLEL_EXT_ID)).toBeUndefined()
    expect(router.getSelection()).toEqual({ mode: 'free' })
    expect(availability.getRouteStatus(PARALLEL_PROVIDER_KEY)).toBeUndefined()
    expect(secrets.readPool(PARALLEL_EXT_ID, 'apiKeys')).toBeUndefined()
  })
})
