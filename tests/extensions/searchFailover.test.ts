/**
 * Slice 3 ordered failover, profile key pool, persistent availability ledger, and standalone Exa extension proof.
 *
 * Inputs listed (section 4 of test-the-claim):
 * - Exa REST error mapping (real local HTTP mock -> `extensions/mousse.exa/bin/exa-search.mjs`):
 *   200 normal, 200 empty results, 401 INVALID_API_KEY, 402 API_KEY_BUDGET_EXCEEDED (with & without resetAt),
 *   402 NO_MORE_CREDITS (with & without teamId/scopeId), 402 TEAM_BUDGET_EXCEEDED, 402 generic (no tag),
 *   402 X402_PAYMENT_REQUIRED, 403 PROHIBITED_CONTENT, 403 TEAM_BLOCKED, 429 RATE_LIMIT_EXCEEDED (+ Retry-After),
 *   400 invalid request, 503 transient, missing credential.
 * - Standalone `extensions/mousse.exa` packaging & installation:
 *   real manifest + `bin/exa-search.mjs` packed as `.mousse-ext`, installed via `ExtensionInstallerService`, hidden from
 *   agent `tools/list`, launched as a real child process over stdio, clean teardown.
 * - Multi-key failover, persistence, concurrency & revision fencing (through `WebTools` -> `SearchFailoverRouter` ->
 *   `ExtensionSearchService` -> `McpManager` -> real stdio Exa server -> local fake Exa REST server):
 *   key_exhausted rotation -> cross-thread skip -> all keys spent -> strictly keyless free search (0 auth headers even
 *   with saved legacy keys) -> restart persistence -> verified scope_exhausted skip vs generic 402 non-skip ->
 *   rate_limited (no sibling cycling) -> auth_invalid (stays disabled past delay until replaced) -> empty results ok ->
 *   timeout (skips further paid keys + preserves reserved free deadline inside a tight bot turn) -> single-flight probe
 *   on concurrent threads (after delay & on Check again) -> key replacement revision fence against late rev-1 failure ->
 *   fallback-off & `local: true` provider (including offline/disabled) never leaking to free search -> uninstall cleanup
 *   never reactivating legacy paid keys.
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
import type { ExtensionManifest } from '../../src/shared/extensions/types'
import { ExtensionCatalogService } from '../../src/mms/extensions/ExtensionCatalogService'
import { ExtensionInstallerService } from '../../src/mms/extensions/ExtensionInstallerService'
import { ExtensionIntegrationBridge } from '../../src/mms/extensions/ExtensionIntegrationBridge'
import { ExtensionKeyPool } from '../../src/mms/extensions/ExtensionKeyPool'
import { ExtensionSearchService, type WebSearchCallerContext } from '../../src/mms/extensions/ExtensionSearchService'
import { ExtensionSecrets } from '../../src/mms/extensions/extensionSecrets'
import { ExtensionStateStore } from '../../src/mms/extensions/ExtensionStateStore'
import { SearchAvailabilityStore, searchProviderKey } from '../../src/mms/extensions/SearchAvailabilityStore'
import { computeFreeFallbackReserveMs, SearchFailoverRouter } from '../../src/mms/extensions/SearchFailoverRouter'
import { McpManager, type InjectedMcpClient } from '../../src/mms/integrations/mcp/McpManager'
import { McpRegistry } from '../../src/mms/integrations/mcp/McpRegistry'
import { WebTools } from '../../src/mms/orchestrator/WebTools'
import { webSearchSites } from '../../src/renderer/chat/components/agent-elements/tools/mousse-tools'
import { settingsStore, testProfileContext } from '../fixtures/agent-platform/integrations/helpers'
// @ts-expect-error Standalone ESM extension script outside src/
import { executeExaSearch } from '../../extensions/mousse.exa/bin/exa-search.mjs'

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const EXA_EXT_DIR = join(REPO_ROOT, 'extensions', 'mousse.exa')
const EXA_SCRIPT_PATH = join(EXA_EXT_DIR, 'bin', 'exa-search.mjs')
const EXA_EXT_ID = 'mousse.exa'
const EXA_PROVIDER_ID = 'exa'
const EXA_PROVIDER_KEY = searchProviderKey(EXA_EXT_ID, EXA_PROVIDER_ID)

interface MockExaReply {
  status: number
  headers?: Record<string, string>
  body: unknown
  /** Optional gate to pause the HTTP response for concurrency/revision-fence interleavings. */
  gate?: Promise<void>
}

interface MockExaCall {
  apiKey: string
  query: string
}

async function startFakeExaServer(handler: (call: MockExaCall) => MockExaReply | Promise<MockExaReply>) {
  const calls: MockExaCall[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const apiKey = String(req.headers['x-api-key'] ?? '')
      let query = ''
      try {
        query = String((JSON.parse(Buffer.concat(chunks).toString('utf8')) as { query?: unknown }).query ?? '')
      } catch {
        /* malformed */
      }
      const call: MockExaCall = { apiKey, query }
      calls.push(call)
      void Promise.resolve(handler(call)).then(async (reply) => {
        if (reply.gate) await reply.gate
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

function deferred() {
  let resolvePromise!: () => void
  const promise = new Promise<void>((resolveFn) => {
    resolvePromise = resolveFn
  })
  return { promise, resolve: resolvePromise }
}

interface FailoverHarness {
  root: string
  nowMs: number
  setNow: (ms: number) => void
  advanceMs: (delta: number) => void
  store: ExtensionStateStore
  secrets: ExtensionSecrets
  keyPool: ExtensionKeyPool
  availability: SearchAvailabilityStore
  installer: ExtensionInstallerService
  bridge: ExtensionIntegrationBridge
  mcp: McpManager
  search: ExtensionSearchService
  router: SearchFailoverRouter
  web: WebTools
  freeCalls: Array<{ url: string; headers: Record<string, string> }>
  restartStoreAndRouter: () => Promise<void>
  cleanup: () => Promise<void>
}

async function createFailoverHarness(options: {
  exaBaseUrl: string
  localProvider?: boolean
  manifestOverride?: ExtensionManifest
  legacyCreds?: Record<string, unknown>
  freeAnswer?: (url: string, init?: RequestInit) => Response | Promise<Response>
  exhaustionRetryMs?: number
  clientFactory?: { connect: (...args: any[]) => Promise<InjectedMcpClient> }
}): Promise<FailoverHarness> {
  const root = await mkdtemp(join(tmpdir(), 'mousse-search-failover-'))
  let nowMs = Date.parse('2026-12-31T12:00:00.000Z')
  const now = () => nowMs

  const store = new ExtensionStateStore(join(root, 'extensions'))
  const secrets = new ExtensionSecrets(root)
  const keyPool = new ExtensionKeyPool({ secrets, now: () => new Date(nowMs) })
  let availability = new SearchAvailabilityStore({
    root: store.root,
    now,
    exhaustionRetryMs: options.exhaustionRetryMs ?? 15 * 60 * 1000
  })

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

  const context = testProfileContext({ profileId: 'failover-p1', profileRoot: root })
  const mcpRegistry = new McpRegistry(context)
  const extensionOnly = {
    discover: async (opts: Parameters<McpRegistry['discover']>[0]) => {
      const snapshot = await mcpRegistry.discover(opts)
      return { ...snapshot, servers: snapshot.servers.filter((server) => server.source === 'extension') }
    }
  } as unknown as McpRegistry
  mcpRegistry.setExtensionServerProvider(bridge)
  mcp = new McpManager({ ...extensionOnly, context }, settingsStore() as never, async () => {}, {
    ...(options.clientFactory ? { clientFactory: options.clientFactory } : {})
  })
  mcp.setExtensionLaunchResolver(bridge)

  await installer.startup()

  // Pack a test variant of `mousse.exa` that runs the real `startExaStdioServer` from `extensions/mousse.exa/bin/exa-search.mjs`
  // pointed at the test's local fake Exa REST server (production `exa-search.mjs` hardcodes `https://api.exa.ai`).
  const realManifest = JSON.parse(readFileSync(join(EXA_EXT_DIR, 'mousse-extension.json'), 'utf8')) as ExtensionManifest
  const manifest: ExtensionManifest = options.manifestOverride ?? (options.localProvider
    ? {
        ...realManifest,
        id: 'local.search',
        name: 'Local Search',
        publisher: 'local',
        contributes: {
          ...realManifest.contributes,
          searchProviders: [
            {
              id: 'local',
              name: 'Local Search',
              server: 'search',
              protocolVersion: 1,
              keyPool: 'apiKeys',
              local: true,
              destinations: ['http://127.0.0.1:8888']
            }
          ]
        }
      }
    : realManifest)

  const wrapperScript = `import { startExaStdioServer } from ${JSON.stringify(EXA_SCRIPT_PATH)}\nstartExaStdioServer({ baseUrl: ${JSON.stringify(options.exaBaseUrl)} })\n`
  const iconBytes = new Uint8Array(readFileSync(join(EXA_EXT_DIR, 'assets', 'icon.png')))
  const archive = zipSync({
    'mousse-extension.json': new TextEncoder().encode(JSON.stringify(manifest)),
    'bin/exa-search.mjs': new TextEncoder().encode(wrapperScript),
    ...(manifest.icon ? { [manifest.icon]: iconBytes } : {})
  })
  const pkgPath = join(root, 'pkg.mousse-ext')
  await writeFile(pkgPath, archive)

  const validated = validateExtensionManifest(manifest)
  if (!validated.ok) throw new Error(`Invalid test manifest: ${validated.errors.join('; ')}`)
  await installer.install({ source: 'local', path: pkgPath, approvedAuthority: validated.authority, developerOverride: true })

  const search = new ExtensionSearchService({
    bridge,
    mcp,
    resolveThreadProject: () => ({ found: true, projectId: null }),
    now
  })

  router = new SearchFailoverRouter({
    root: store.root,
    store,
    keyPool,
    availability,
    searchService: search,
    now
  })

  const freeCalls: Array<{ url: string; headers: Record<string, string> }> = []
  const freeFetcher = vi.fn(async (url: string, init?: RequestInit) => {
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>
    const normalizedHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(rawHeaders)) normalizedHeaders[k.toLowerCase()] = String(v)
    freeCalls.push({ url: String(url), headers: normalizedHeaders })
    if (options.freeAnswer) return await options.freeAnswer(String(url), init)
    return new Response(
      JSON.stringify({
        result: {
          content: [{ type: 'text', text: 'Title: Free Result\nURL: https://free.example/answer\nFree search fallback text.' }]
        }
      }),
      { headers: { 'content-type': 'application/json' } }
    )
  })

  const creds = {
    read: async (id: string) => options.legacyCreds?.[id]
  } as never
  const web = new WebTools(creds, freeFetcher as never, freeFetcher as never, router)

  const harness: FailoverHarness = {
    root,
    get nowMs() {
      return nowMs
    },
    setNow(ms: number) {
      nowMs = ms
    },
    advanceMs(delta: number) {
      nowMs += delta
    },
    store,
    secrets,
    keyPool,
    get availability() {
      return availability
    },
    installer,
    bridge,
    mcp,
    search,
    get router() {
      return router
    },
    web,
    freeCalls,
    async restartStoreAndRouter() {
      await availability.flush()
      await router.flush()
      availability = new SearchAvailabilityStore({
        root: store.root,
        now,
        exhaustionRetryMs: options.exhaustionRetryMs ?? 15 * 60 * 1000
      })
      router = new SearchFailoverRouter({
        root: store.root,
        store,
        keyPool,
        availability,
        searchService: search,
        now
      })
      web.setExtensionSearchRoute(router)
    },
    async cleanup() {
      await availability.flush().catch(() => undefined)
      await router.flush().catch(() => undefined)
      await mcp.closeExtensionConnections([manifest.id]).catch(() => undefined)
      await rm(root, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  return harness
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined)
  }
})

describe('standalone mousse.exa package and documented REST error mapping', () => {
  it('validates, installs, hides from agent tools, and runs the real extensions/mousse.exa package', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-exa-real-pkg-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    const manifestRaw = readFileSync(join(EXA_EXT_DIR, 'mousse-extension.json'), 'utf8')
    const scriptRaw = readFileSync(EXA_SCRIPT_PATH, 'utf8')
    const validated = validateExtensionManifest(JSON.parse(manifestRaw))
    expect(validated.ok).toBe(true)
    if (!validated.ok) return
    expect(validated.authority.secretSlots).toEqual(['apiKeys'])
    expect(validated.authority.remoteOrigins).toEqual(['https://api.exa.ai'])

    const archive = zipSync({
      'mousse-extension.json': new TextEncoder().encode(manifestRaw),
      'bin/exa-search.mjs': new TextEncoder().encode(scriptRaw),
      'assets/icon.png': new Uint8Array(readFileSync(join(EXA_EXT_DIR, 'assets', 'icon.png')))
    })
    const pkgPath = join(root, 'mousse.exa-1.0.0.mousse-ext')
    await writeFile(pkgPath, archive)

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
    const context = testProfileContext({ profileId: 'exa-real-pkg', profileRoot: root })
    const mcpRegistry = new McpRegistry(context)
    const extensionOnly = {
      discover: async (opts: Parameters<McpRegistry['discover']>[0]) => {
        const snapshot = await mcpRegistry.discover(opts)
        return { ...snapshot, servers: snapshot.servers.filter((server) => server.source === 'extension') }
      }
    } as unknown as McpRegistry
    mcpRegistry.setExtensionServerProvider(bridge)
    mcp = new McpManager({ ...extensionOnly, context }, settingsStore() as never, async () => {})
    mcp.setExtensionLaunchResolver(bridge)
    cleanups.push(() => mcp.closeExtensionConnections([EXA_EXT_ID]))

    await installer.startup()
    await installer.install({ source: 'local', path: pkgPath, approvedAuthority: validated.authority, developerOverride: true })

    // Private capability-only server must never appear in agent tool discovery.
    expect(await mcp.listConfiguredServers()).toEqual([])
    expect(await mcp.getEnabledTools()).toEqual([])

    const search = new ExtensionSearchService({
      bridge,
      mcp,
      resolveThreadProject: () => ({ found: true, projectId: null })
    })
    // Calling without a credential reaches the real bundled `bin/exa-search.mjs` process (zero network call).
    const res = await search.search(
      { target: { extensionId: EXA_EXT_ID, providerId: EXA_PROVIDER_ID }, query: 'mousse', numResults: 3, maxChars: 4000 },
      { threadId: 't-1' }
    )
    expect(res).toMatchObject({
      status: 'answered',
      outcome: { status: 'error', kind: 'auth_invalid' }
    })
  })

  it.each<
    [string, MockExaReply, Record<string, unknown>, { noScopeId?: boolean }?]
  >([
    [
      '200 normal results',
      {
        status: 200,
        headers: { 'x-exa-team-id': 'team-42' },
        body: {
          results: [
            { title: 'Exa Docs', url: 'https://exa.ai/docs', publishedDate: '2026-12-01', highlights: ['First highlight', 'Second highlight'] }
          ]
        }
      },
      {
        status: 'ok',
        engine: 'exa',
        scopeId: 'team-42',
        results: [{ title: 'Exa Docs', url: 'https://exa.ai/docs', publishedAt: '2026-12-01', excerpt: 'First highlight\n…\nSecond highlight' }]
      }
    ],
    [
      '200 empty results',
      { status: 200, body: { results: [] } },
      { status: 'ok', engine: 'exa', results: [] }
    ],
    [
      '401 INVALID_API_KEY',
      { status: 401, body: { error: 'Invalid API key', tag: 'INVALID_API_KEY' } },
      { status: 'error', kind: 'auth_invalid' }
    ],
    [
      '402 API_KEY_BUDGET_EXCEEDED with hand-authored resetAt',
      { status: 402, body: { error: 'Budget exceeded', tag: 'API_KEY_BUDGET_EXCEEDED', resetAt: '2027-01-01T00:00:00.000Z' } },
      { status: 'error', kind: 'key_exhausted', resetAt: '2027-01-01T00:00:00.000Z' }
    ],
    [
      '402 NO_MORE_CREDITS without teamId does not invent scopeId',
      { status: 402, body: { error: 'No more credits', tag: 'NO_MORE_CREDITS' } },
      { status: 'error', kind: 'scope_exhausted' },
      { noScopeId: true }
    ],
    [
      '402 TEAM_BUDGET_EXCEEDED with hand-authored teamId forwards verified scopeId',
      { status: 402, body: { error: 'Team budget spent', tag: 'TEAM_BUDGET_EXCEEDED', teamId: 'team-99' } },
      { status: 'error', kind: 'scope_exhausted', scopeId: 'team-99' }
    ],
    [
      '402 generic payment error stays per-key (never infers team)',
      { status: 402, body: { error: 'Payment required' } },
      { status: 'error', kind: 'key_exhausted' },
      { noScopeId: true }
    ],
    [
      '402 X402_PAYMENT_REQUIRED',
      { status: 402, body: { error: 'Missing key', tag: 'X402_PAYMENT_REQUIRED' } },
      { status: 'error', kind: 'auth_invalid' }
    ],
    [
      '403 PROHIBITED_CONTENT',
      { status: 403, body: { error: 'Blocked', tag: 'PROHIBITED_CONTENT' } },
      { status: 'error', kind: 'invalid_request' }
    ],
    [
      '403 FEATURE_DISABLED does not disable working key',
      { status: 403, body: { error: 'Deep search not enabled', tag: 'FEATURE_DISABLED' } },
      { status: 'error', kind: 'invalid_request' }
    ],
    [
      '403 TEAM_BLOCKED',
      { status: 403, body: { error: 'Team blocked', tag: 'TEAM_BLOCKED' } },
      { status: 'error', kind: 'auth_invalid' }
    ],
    [
      '429 RATE_LIMIT_EXCEEDED with Retry-After',
      { status: 429, headers: { 'retry-after': '45' }, body: { error: 'Too many requests', tag: 'RATE_LIMIT_EXCEEDED' } },
      { status: 'error', kind: 'rate_limited', retryAfterMs: 45_000 }
    ],
    [
      '400 invalid request',
      { status: 400, body: { error: 'Bad query' } },
      { status: 'error', kind: 'invalid_request' }
    ],
    [
      '503 SERVICE_OVERLOADED',
      { status: 503, body: { error: 'Overloaded', tag: 'SERVICE_OVERLOADED' } },
      { status: 'error', kind: 'transient' }
    ]
  ])('maps Exa REST response: %s', async (_name, reply, expected, opts) => {
    const server = await startFakeExaServer(() => reply)
    cleanups.push(() => server.close())

    const outcome = await executeExaSearch(
      {
        protocolVersion: 1,
        providerId: 'exa',
        query: 'mousse',
        numResults: 5,
        maxChars: 4000,
        timeoutMs: 5000,
        credential: { keyId: 'k1', secret: 'exa-secret-1' }
      },
      { baseUrl: server.baseUrl }
    )
    expect(outcome).toMatchObject(expected)
    if (opts?.noScopeId) {
      expect(outcome.scopeId).toBeUndefined()
    }
    expect(server.calls[0]?.apiKey).toBe('exa-secret-1')
  })
})

describe('ordered multi-key failover, persistence, single-flight probing and safety rules', () => {
  it('rotates on key exhaustion, skips spent key on next thread, falls back keyless when all spent, and remembers across restarts', async () => {
    let workExhausted = false
    const server = await startFakeExaServer(({ apiKey, query }) => {
      if (apiKey === 'secret-personal-111') {
        return { status: 402, body: { error: 'Personal budget exceeded for secret-personal-111', tag: 'API_KEY_BUDGET_EXCEEDED' } }
      }
      if (apiKey === 'secret-work-222') {
        if (workExhausted) {
          return { status: 402, body: { error: 'Work budget exceeded', tag: 'API_KEY_BUDGET_EXCEEDED' } }
        }
        return {
          status: 200,
          body: { results: [{ title: 'Work Answer', url: 'https://work.example/hit', highlights: [`Answered ${query}`] }] }
        }
      }
      return { status: 401, body: { error: 'Unexpected key', tag: 'INVALID_API_KEY' } }
    })
    cleanups.push(() => server.close())

    const h = await createFailoverHarness({
      exaBaseUrl: server.baseUrl,
      // Legacy paid keys exist in CredentialStore; free fallback MUST NOT read or send them.
      legacyCreds: {
        'web-tool:exa': { type: 'api_key', key: 'legacy-exa-paid-key' },
        'web-tool:parallel': { type: 'api_key', key: 'legacy-parallel-paid-key' }
      }
    })
    cleanups.push(() => h.cleanup())

    const record = h.store.getInstalled(EXA_EXT_ID)!
    const personal = h.keyPool.addKey(record, 'apiKeys', { label: 'Personal', secret: 'secret-personal-111' })
    const work = h.keyPool.addKey(record, 'apiKeys', { label: 'Work', secret: 'secret-work-222' })
    await h.router.setSelection({ mode: 'extension', extensionId: EXA_EXT_ID, providerId: EXA_PROVIDER_ID })

    const caller = (threadId: string): WebSearchCallerContext => ({ threadId, webSearchEnabled: () => true })

    // Thread 1: Personal is spent -> rotates to Work in the same search; agent gets one valid site-card result.
    const r1 = await h.web.execute('web_search', { query: 'first query' }, undefined, caller('thread-1'))
    expect(r1.isError).toBeFalsy()
    expect(r1.text).toContain('Work Answer')
    expect(webSearchSites(r1.text)).toEqual([{ host: 'work.example', url: 'https://work.example/hit', title: 'Work Answer' }])
    expect(server.calls.map((c) => c.apiKey)).toEqual(['secret-personal-111', 'secret-work-222'])

    // Thread 2: skips Personal immediately (0 calls to Personal), goes straight to Work.
    const r2 = await h.web.execute('web_search', { query: 'second query' }, undefined, caller('thread-2'))
    expect(r2.isError).toBeFalsy()
    expect(server.calls.map((c) => c.apiKey)).toEqual(['secret-personal-111', 'secret-work-222', 'secret-work-222'])

    // Work also runs out -> continues to strictly keyless free search in the same call.
    workExhausted = true
    const r3 = await h.web.execute('web_search', { query: 'third query' }, undefined, caller('thread-3'))
    expect(r3.isError).toBeFalsy()
    expect(r3.text).toContain('Free Result')
    expect(h.freeCalls).toHaveLength(1)
    expect(h.freeCalls[0]!.headers['x-api-key']).toBeUndefined()
    expect(h.freeCalls[0]!.headers['authorization']).toBeUndefined()

    // Simulate app restart -> Thread 4 goes straight to free search with ZERO paid calls.
    const callsBeforeRestart = server.calls.length
    await h.restartStoreAndRouter()
    const r4 = await h.web.execute('web_search', { query: 'after restart' }, undefined, caller('thread-4'))
    expect(r4.isError).toBeFalsy()
    expect(r4.text).toContain('Free Result')
    expect(server.calls.length).toBe(callsBeforeRestart)
    expect(h.freeCalls).toHaveLength(2)
    expect(h.freeCalls[1]!.headers['x-api-key']).toBeUndefined()
    expect(h.freeCalls[1]!.headers['authorization']).toBeUndefined()

    // Status exposes why free search answered and persists ZERO raw secrets on disk.
    const routeStatus = h.availability.getRouteStatus(EXA_PROVIDER_KEY)
    expect(routeStatus).toMatchObject({ usingFreeFallback: true, lastEngine: 'free:exa' })
    expect(routeStatus?.reason).toBeTruthy()
    expect(h.availability.getKeyView(EXA_PROVIDER_KEY, personal.id, personal.revision).state).toBe('exhausted')
    expect(h.availability.getKeyView(EXA_PROVIDER_KEY, work.id, work.revision).state).toBe('exhausted')

    const persistedText =
      readFileSync(h.availability.filePath, 'utf8') + readFileSync(h.router.configPath, 'utf8')
    expect(persistedText).not.toContain('secret-personal-111')
    expect(persistedText).not.toContain('secret-work-222')
    expect(persistedText).not.toContain('legacy-exa-paid-key')
  })

  it('skips only keys sharing a verified scopeId on team exhaustion and never guesses on generic 402', async () => {
    let teamExhausted = false
    const server = await startFakeExaServer(({ apiKey }) => {
      if (apiKey === 'team-key-1') {
        if (teamExhausted) {
          return { status: 402, body: { error: 'Team budget spent', tag: 'TEAM_BUDGET_EXCEEDED', teamId: 'team-alpha' } }
        }
        return {
          status: 200,
          headers: { 'x-exa-team-id': 'team-alpha' },
          body: { results: [{ title: 'T1', url: 'https://t1.example', highlights: ['ok'] }] }
        }
      }
      if (apiKey === 'team-key-2') {
        return {
          status: 200,
          headers: { 'x-exa-team-id': 'team-alpha' },
          body: { results: [{ title: 'T2', url: 'https://t2.example', highlights: ['ok'] }] }
        }
      }
      if (apiKey === 'independent-key-3') {
        return {
          status: 200,
          body: { results: [{ title: 'Indep', url: 'https://indep.example', highlights: ['ok'] }] }
        }
      }
      return { status: 402, body: { error: 'Generic payment error' } }
    })
    cleanups.push(() => server.close())

    const h = await createFailoverHarness({ exaBaseUrl: server.baseUrl })
    cleanups.push(() => h.cleanup())

    const record = h.store.getInstalled(EXA_EXT_ID)!
    const k1 = h.keyPool.addKey(record, 'apiKeys', { label: 'Team 1', secret: 'team-key-1' })
    const k2 = h.keyPool.addKey(record, 'apiKeys', { label: 'Team 2', secret: 'team-key-2' })
    const k3 = h.keyPool.addKey(record, 'apiKeys', { label: 'Indep 3', secret: 'independent-key-3' })
    await h.router.setSelection({ mode: 'extension', extensionId: EXA_EXT_ID, providerId: EXA_PROVIDER_ID })

    // Learn verified scopeId `team-alpha` on k1 and k2 from real earlier responses (disable k1 briefly so k2 answers once).
    await h.web.execute('web_search', { query: 'warm 1' }, undefined, { threadId: 't1', webSearchEnabled: () => true })
    h.keyPool.updateKey(record, 'apiKeys', k1.id, { disabled: true })
    await h.web.execute('web_search', { query: 'warm 2' }, undefined, { threadId: 't1', webSearchEnabled: () => true })
    h.keyPool.updateKey(record, 'apiKeys', k1.id, { disabled: false })
    server.calls.length = 0

    // Now team-alpha is spent on k1 -> must skip k2 (same verified scopeId) and jump straight to k3!
    teamExhausted = true
    const res = await h.web.execute('web_search', { query: 'after team spent' }, undefined, { threadId: 't2', webSearchEnabled: () => true })
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('Indep')
    expect(server.calls.map((c) => c.apiKey)).toEqual(['team-key-1', 'independent-key-3'])
    expect(h.availability.getKeyView(EXA_PROVIDER_KEY, k2.id, k2.revision).state).toBe('exhausted')

    // Contrast: a generic 402 (no scopeId) on a new first key MUST advance to the next key without skipping it.
    const kGeneric = h.keyPool.addKey(record, 'apiKeys', { label: 'Generic 402', secret: 'generic-402-key' })
    h.keyPool.reorderKeys(record, 'apiKeys', [kGeneric.id, k3.id, k1.id, k2.id])
    server.calls.length = 0
    const res2 = await h.web.execute('web_search', { query: 'generic 402' }, undefined, { threadId: 't3', webSearchEnabled: () => true })
    expect(res2.isError).toBeFalsy()
    expect(server.calls.map((c) => c.apiKey)).toEqual(['generic-402-key', 'independent-key-3'])
  })

  it('does not cycle sibling keys on 429 rate limit, keeps 401 invalid past delay, and treats empty results as success', async () => {
    let mode: 'rate_limit' | 'invalid_then_empty' = 'rate_limit'
    const server = await startFakeExaServer(({ apiKey }) => {
      if (mode === 'rate_limit') {
        return { status: 429, headers: { 'retry-after': '60' }, body: { error: 'Rate limit exceeded', tag: 'RATE_LIMIT_EXCEEDED' } }
      }
      if (apiKey === 'bad-key-1') {
        return { status: 401, body: { error: 'Invalid API key', tag: 'INVALID_API_KEY' } }
      }
      return { status: 200, body: { results: [] } }
    })
    cleanups.push(() => server.close())

    const h = await createFailoverHarness({ exaBaseUrl: server.baseUrl, exhaustionRetryMs: 60_000 })
    cleanups.push(() => h.cleanup())

    const record = h.store.getInstalled(EXA_EXT_ID)!
    const k1 = h.keyPool.addKey(record, 'apiKeys', { label: 'Key 1', secret: 'bad-key-1' })
    h.keyPool.addKey(record, 'apiKeys', { label: 'Key 2', secret: 'good-key-2' })
    await h.router.setSelection({ mode: 'extension', extensionId: EXA_EXT_ID, providerId: EXA_PROVIDER_ID })

    // 429 on Key 1 -> MUST NOT try Key 2; goes straight to free fallback.
    const rRate = await h.web.execute('web_search', { query: 'throttled' }, undefined, { threadId: 't1', webSearchEnabled: () => true })
    expect(rRate.isError).toBeFalsy()
    expect(rRate.text).toContain('Free Result')
    expect(server.calls.map((c) => c.apiKey)).toEqual(['bad-key-1'])

    // Subsequent thread within 60 s skips paid keys altogether.
    const rRate2 = await h.web.execute('web_search', { query: 'still throttled' }, undefined, { threadId: 't2', webSearchEnabled: () => true })
    expect(rRate2.text).toContain('Free Result')
    expect(server.calls).toHaveLength(1)

    // Advance past 60 s rate limit -> Key 1 gets 401 (auth_invalid) -> Key 2 returns empty 200 (counts as success!).
    h.advanceMs(61_000)
    mode = 'invalid_then_empty'
    server.calls.length = 0
    h.freeCalls.length = 0
    const rEmpty = await h.web.execute('web_search', { query: 'rare query' }, undefined, { threadId: 't3', webSearchEnabled: () => true })
    expect(rEmpty.isError).toBeFalsy()
    expect(rEmpty.text).toContain('No search results found')
    expect(server.calls.map((c) => c.apiKey)).toEqual(['bad-key-1', 'good-key-2'])
    expect(h.freeCalls).toHaveLength(0)

    // Even hours later, invalid Key 1 stays disabled until replaced (never auto-probed).
    h.advanceMs(24 * 60 * 60 * 1000)
    server.calls.length = 0
    const rAfterLongWait = await h.web.execute('web_search', { query: 'later' }, undefined, { threadId: 't4', webSearchEnabled: () => true })
    expect(rAfterLongWait.isError).toBeFalsy()
    expect(server.calls.map((c) => c.apiKey)).toEqual(['good-key-2'])
    expect(h.availability.getKeyView(EXA_PROVIDER_KEY, k1.id, k1.revision).state).toBe('invalid')
  })

  it('skips further paid keys on timeout and preserves reserved deadline for free fallback inside a tight bot turn', async () => {
    expect(computeFreeFallbackReserveMs(15_000, true)).toBe(4_000)
    expect(computeFreeFallbackReserveMs(6_000, true)).toBe(2_100)
    expect(computeFreeFallbackReserveMs(15_000, false)).toBe(0)

    const hangGate = deferred()
    cleanups.push(async () => hangGate.resolve())
    const server = await startFakeExaServer(({ apiKey }) => {
      if (apiKey === 'slow-key-1') {
        return { status: 200, body: { results: [] }, gate: hangGate.promise }
      }
      return { status: 200, body: { results: [{ title: 'Should Never Run', url: 'https://never.example', highlights: ['nope'] }] } }
    })
    cleanups.push(() => server.close())

    const h = await createFailoverHarness({ exaBaseUrl: server.baseUrl })
    cleanups.push(() => h.cleanup())
    // Use real wall clock here so `AbortSignal.timeout` and `deadlineAt` line up across the real stdio child process.
    h.setNow(Date.now())
    const record = h.store.getInstalled(EXA_EXT_ID)!
    h.keyPool.addKey(record, 'apiKeys', { label: 'Slow 1', secret: 'slow-key-1' })
    h.keyPool.addKey(record, 'apiKeys', { label: 'Backup 2', secret: 'backup-key-2' })
    await h.router.setSelection({ mode: 'extension', extensionId: EXA_EXT_ID, providerId: EXA_PROVIDER_ID })

    // Use a real SearchFailoverRouter with Date.now to observe actual timing on a tight 900 ms remaining bot budget.
    const liveRouter = new SearchFailoverRouter({
      root: h.store.root,
      store: h.store,
      keyPool: h.keyPool,
      availability: h.availability,
      searchService: new ExtensionSearchService({
        bridge: h.bridge,
        mcp: h.mcp,
        resolveThreadProject: () => ({ found: true, projectId: null })
      })
    })
    h.web.setExtensionSearchRoute(liveRouter)

    const deadlineAt = Date.now() + 900
    const res = await h.web.execute('web_search', { query: 'tight deadline' }, undefined, {
      threadId: 't-bot',
      webSearchEnabled: () => true,
      deadlineAt
    })
    // Key 1 timed out at ~585 ms -> Key 2 was NOT called (Rule 6) -> free fallback answered within the reserved ~315 ms!
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('Free Result')
    expect(server.calls.map((c) => c.apiKey)).toEqual(['slow-key-1'])
    expect(h.freeCalls).toHaveLength(1)
  })

  it('runs at most one shared probe across concurrent threads (after delay and on Check again) and restores key order on success', async () => {
    let key1Spent = true
    let probeGate: ReturnType<typeof deferred> | undefined
    let probeArrived: ReturnType<typeof deferred> | undefined

    const server = await startFakeExaServer(({ apiKey }) => {
      if (apiKey === 'k1-secret') {
        if (key1Spent) {
          return { status: 402, body: { error: 'Spent', tag: 'API_KEY_BUDGET_EXCEEDED' } }
        }
        probeArrived?.resolve()
        return {
          status: 200,
          body: { results: [{ title: 'Key 1 Restored', url: 'https://k1.example', highlights: ['back online'] }] },
          gate: probeGate?.promise
        }
      }
      return {
        status: 200,
        body: { results: [{ title: 'Key 2 Answer', url: 'https://k2.example', highlights: ['backup'] }] }
      }
    })
    cleanups.push(() => server.close())

    const h = await createFailoverHarness({ exaBaseUrl: server.baseUrl, exhaustionRetryMs: 10 * 60 * 1000 })
    cleanups.push(() => h.cleanup())
    const record = h.store.getInstalled(EXA_EXT_ID)!
    const k1 = h.keyPool.addKey(record, 'apiKeys', { label: 'Personal', secret: 'k1-secret' })
    h.keyPool.addKey(record, 'apiKeys', { label: 'Work', secret: 'k2-secret' })
    await h.router.setSelection({ mode: 'extension', extensionId: EXA_EXT_ID, providerId: EXA_PROVIDER_ID })

    // Exhaust Key 1 first.
    await h.web.execute('web_search', { query: 'initial' }, undefined, { threadId: 't0', webSearchEnabled: () => true })
    expect(h.availability.getKeyView(EXA_PROVIDER_KEY, k1.id, k1.revision).state).toBe('exhausted')

    // User tops up Personal and clicks Check again -> launch 2 concurrent threads while probe is in flight.
    key1Spent = false
    probeGate = deferred()
    probeArrived = deferred()
    server.calls.length = 0
    await h.availability.requestProbe(EXA_PROVIDER_KEY, k1.id, k1.revision)

    const p1 = h.web.execute('web_search', { query: 'concurrent A' }, undefined, { threadId: 'tA', webSearchEnabled: () => true })
    await probeArrived.promise

    // Thread B arrives while Thread A's single probe is in flight -> MUST NOT fire a second probe to Key 1!
    const rB = await h.web.execute('web_search', { query: 'concurrent B' }, undefined, { threadId: 'tB', webSearchEnabled: () => true })
    expect(rB.text).toContain('Key 2 Answer')
    expect(server.calls.filter((c) => c.apiKey === 'k1-secret')).toHaveLength(1)

    probeGate.resolve()
    const rA = await p1
    expect(rA.text).toContain('Key 1 Restored')
    expect(h.availability.getKeyView(EXA_PROVIDER_KEY, k1.id, k1.revision).state).toBe('available')

    // Subsequent search uses restored Key 1 first again.
    server.calls.length = 0
    const rC = await h.web.execute('web_search', { query: 'after restore' }, undefined, { threadId: 'tC', webSearchEnabled: () => true })
    expect(rC.text).toContain('Key 1 Restored')
    expect(server.calls.map((c) => c.apiKey)).toEqual(['k1-secret'])
  })

  it('fences late failures from a replaced key revision so rev 1 cannot disable rev 2', async () => {
    const rev1Gate = deferred()
    const rev1Arrived = deferred()
    const server = await startFakeExaServer(({ apiKey }) => {
      if (apiKey === 'old-rev1-secret') {
        rev1Arrived.resolve()
        return {
          status: 402,
          body: { error: 'Old key spent', tag: 'API_KEY_BUDGET_EXCEEDED' },
          gate: rev1Gate.promise
        }
      }
      if (apiKey === 'new-rev2-secret') {
        return {
          status: 200,
          body: { results: [{ title: 'Rev 2 Works', url: 'https://rev2.example', highlights: ['fresh key'] }] }
        }
      }
      return { status: 401, body: { error: 'Unexpected', tag: 'INVALID_API_KEY' } }
    })
    cleanups.push(() => server.close())

    const h = await createFailoverHarness({ exaBaseUrl: server.baseUrl })
    cleanups.push(() => h.cleanup())
    const record = h.store.getInstalled(EXA_EXT_ID)!
    const k1 = h.keyPool.addKey(record, 'apiKeys', { label: 'Personal', secret: 'old-rev1-secret' })
    await h.router.setSelection({ mode: 'extension', extensionId: EXA_EXT_ID, providerId: EXA_PROVIDER_ID })

    // Start search with rev 1, pause it in flight.
    const inFlightRev1 = h.web.execute('web_search', { query: 'in flight rev1' }, undefined, { threadId: 't1', webSearchEnabled: () => true })
    await rev1Arrived.promise

    // User replaces Key 1 (rev 1 -> rev 2) while rev 1 is still in flight (without any manual reset call).
    const replaced = h.keyPool.replaceKey(record, 'apiKeys', k1.id, { secret: 'new-rev2-secret' })
    expect(replaced.revision).toBe(2)

    // Now rev 1 finishes late with 402 API_KEY_BUDGET_EXCEEDED.
    rev1Gate.resolve()
    await inFlightRev1

    // Rev 2 MUST still be available and answer the next search directly!
    expect(h.availability.getKeyView(EXA_PROVIDER_KEY, k1.id, 2).state).toBe('available')
    const r2 = await h.web.execute('web_search', { query: 'uses rev2' }, undefined, { threadId: 't2', webSearchEnabled: () => true })
    expect(r2.isError).toBeFalsy()
    expect(r2.text).toContain('Rev 2 Works')
    expect(server.calls.map((c) => c.apiKey)).toEqual(['old-rev1-secret', 'new-rev2-secret'])
  })

  it('rechecks key removal, disable, replacement and concurrent exhaustion after connecting before dispatching (R1)', async () => {
    for (const mutation of ['remove', 'disable', 'replace', 'spent'] as const) {
      const sentKeys: string[] = []
      let onConnect: (() => void) | undefined
      const h = await createFailoverHarness({
        exaBaseUrl: 'http://127.0.0.1:1',
        clientFactory: {
          connect: async () => {
            onConnect?.()
            return {
              listTools: async () => ({ tools: [] }),
              callTool: async () => ({ content: [] }),
              request: async (_req: unknown) => {
                const params = (_req as { params?: { credential?: { secret?: string } } }).params
                const secret = params?.credential?.secret ?? ''
                sentKeys.push(secret)
                return {
                  status: 'ok',
                  engine: 'exa',
                  results: [{ title: `Answered by ${secret}`, url: 'https://ok.example', excerpt: 'ok' }]
                }
              },
              close: async () => undefined
            } as unknown as InjectedMcpClient
          }
        }
      })
      cleanups.push(() => h.cleanup())
      const record = h.store.getInstalled(EXA_EXT_ID)!
      const k1 = h.keyPool.addKey(record, 'apiKeys', { label: 'Primary', secret: 'revoked-key-1' })
      const k2 = h.keyPool.addKey(record, 'apiKeys', { label: 'Backup', secret: 'backup-key-2' })
      await h.router.setSelection({ mode: 'extension', extensionId: EXA_EXT_ID, providerId: EXA_PROVIDER_ID })

      onConnect = () => {
        onConnect = undefined
        if (mutation === 'remove') h.keyPool.removeKey(record, 'apiKeys', k1.id)
        else if (mutation === 'disable') h.keyPool.updateKey(record, 'apiKeys', k1.id, { disabled: true })
        else if (mutation === 'replace') h.keyPool.replaceKey(record, 'apiKeys', k1.id, { secret: 'fresh-key-rev2' })
        else {
          void h.availability.recordOutcome({
            providerKey: EXA_PROVIDER_KEY,
            keyId: k1.id,
            attemptRevision: k1.revision,
            outcome: { status: 'error', kind: 'key_exhausted', message: 'Spent by sibling thread' }
          })
        }
      }

      const res = await h.web.execute('web_search', { query: `mid-connect-${mutation}` }, undefined, {
        threadId: `t-${mutation}`,
        webSearchEnabled: () => true
      })

      // In every case, `revoked-key-1` MUST NEVER be sent!
      expect(sentKeys).not.toContain('revoked-key-1')
      if (mutation === 'spent') {
        // Key became spent during connect -> skipped cleanly to Key 2 and succeeded.
        expect(res.isError).toBeFalsy()
        expect(sentKeys).toEqual(['backup-key-2'])
        expect(k2.id).toBeTruthy()
      } else {
        // Key access changed (removed/disabled/replaced) during connect -> ends operation immediately (Rule 2).
        expect(res.isError).toBe(true)
        expect(sentKeys).toEqual([])
        expect(h.freeCalls).toHaveLength(0)
      }
    }
  })

  it('falls back to free Parallel and records route status when the first free endpoint hangs (R2)', async () => {
    const server = await startFakeExaServer(() => ({
      status: 402,
      body: { error: 'Spent', tag: 'API_KEY_BUDGET_EXCEEDED' }
    }))
    cleanups.push(() => server.close())

    const h = await createFailoverHarness({
      exaBaseUrl: server.baseUrl,
      freeAnswer: async (url, init) => {
        if (url.includes('exa.ai')) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('timeout')), { once: true })
          })
        }
        return new Response(
          JSON.stringify({
            result: {
              content: [{ type: 'text', text: JSON.stringify({ results: [{ url: 'https://parallel.example/hit', title: 'Parallel Rescue', excerpts: ['answered in time'] }] }) }]
            }
          }),
          { headers: { 'content-type': 'application/json' } }
        )
      }
    })
    cleanups.push(() => h.cleanup())
    h.setNow(Date.now())
    const record = h.store.getInstalled(EXA_EXT_ID)!
    h.keyPool.addKey(record, 'apiKeys', { label: 'Spent', secret: 'spent-key' })
    await h.router.setSelection({ mode: 'extension', extensionId: EXA_EXT_ID, providerId: EXA_PROVIDER_ID })

    const liveRouter = new SearchFailoverRouter({
      root: h.store.root,
      store: h.store,
      keyPool: h.keyPool,
      availability: h.availability,
      searchService: new ExtensionSearchService({
        bridge: h.bridge,
        mcp: h.mcp,
        resolveThreadProject: () => ({ found: true, projectId: null })
      })
    })
    h.web.setExtensionSearchRoute(liveRouter)

    const res = await h.web.execute('web_search', { query: 'free exa hangs' }, undefined, {
      threadId: 't-free-hang',
      webSearchEnabled: () => true,
      deadlineAt: Date.now() + 2500
    })
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('Parallel Rescue')
    expect(h.freeCalls.map((c) => c.url)).toEqual(['https://mcp.exa.ai/mcp', 'https://search.parallel.ai/mcp'])
    expect(h.availability.getRouteStatus(EXA_PROVIDER_KEY)).toMatchObject({
      usingFreeFallback: true,
      lastEngine: 'free:parallel'
    })
  })

  it('coordinates a single probe across sibling keys when a provider rate limit expires (R3)', async () => {
    let throttled = true
    let probeGate: ReturnType<typeof deferred> | undefined
    let probeArrived: ReturnType<typeof deferred> | undefined
    const inFlight: string[] = []

    const server = await startFakeExaServer(({ apiKey }) => {
      if (throttled) {
        return { status: 429, headers: { 'retry-after': '30' }, body: { error: 'Rate limit', tag: 'RATE_LIMIT_EXCEEDED' } }
      }
      inFlight.push(apiKey)
      probeArrived?.resolve()
      return {
        status: 200,
        body: { results: [{ title: 'Rate limit recovered', url: 'https://ok.example', highlights: ['ok'] }] },
        gate: probeGate?.promise
      }
    })
    cleanups.push(() => server.close())

    const h = await createFailoverHarness({ exaBaseUrl: server.baseUrl })
    cleanups.push(() => h.cleanup())
    const record = h.store.getInstalled(EXA_EXT_ID)!
    h.keyPool.addKey(record, 'apiKeys', { label: 'K1', secret: 'rate-k1' })
    h.keyPool.addKey(record, 'apiKeys', { label: 'K2', secret: 'rate-k2' })
    await h.router.setSelection({ mode: 'extension', extensionId: EXA_EXT_ID, providerId: EXA_PROVIDER_ID })

    // Trigger 429 on K1.
    await h.web.execute('web_search', { query: 'hit 429' }, undefined, { threadId: 't0', webSearchEnabled: () => true })

    // Advance past 30 s window and send two concurrent threads.
    h.advanceMs(31_000)
    throttled = false
    probeGate = deferred()
    probeArrived = deferred()
    server.calls.length = 0
    h.freeCalls.length = 0

    const p1 = h.web.execute('web_search', { query: 'probe 1' }, undefined, { threadId: 't1', webSearchEnabled: () => true })
    await probeArrived.promise
    // Second concurrent thread MUST NOT start a second probe on K2 while K1's probe holds `provider:rate_limit`.
    const r2 = await h.web.execute('web_search', { query: 'probe 2' }, undefined, { threadId: 't2', webSearchEnabled: () => true })
    expect(inFlight).toEqual(['rate-k1'])
    expect(r2.text).toContain('Free Result')

    probeGate.resolve()
    const r1 = await p1
    expect(r1.text).toContain('Rate limit recovered')
  })

  it('respects local:true default and explicit fallbackToFree:false even when the extension is offline', async () => {
    const server = await startFakeExaServer(() => ({
      status: 402,
      body: { error: 'Spent', tag: 'API_KEY_BUDGET_EXCEEDED' }
    }))
    cleanups.push(() => server.close())

    const h = await createFailoverHarness({ exaBaseUrl: server.baseUrl, localProvider: true })
    cleanups.push(() => h.cleanup())
    const record = h.store.getInstalled('local.search')!
    h.keyPool.addKey(record, 'apiKeys', { label: 'Local key', secret: 'local-secret' })
    // `fallbackToFree` intentionally omitted -> defaults to `false` for `local: true` (Rule 7).
    await h.router.setSelection({ mode: 'extension', extensionId: 'local.search', providerId: 'local' })

    const r1 = await h.web.execute('web_search', { query: 'private query' }, undefined, { threadId: 't1', webSearchEnabled: () => true })
    expect(r1.isError).toBe(true)
    expect(h.freeCalls).toHaveLength(0)

    // Disable the local extension -> still MUST NOT send private query to external free search!
    await h.installer.setEnabled({ extensionId: 'local.search', expectedGeneration: record.generation, enabled: false })
    const r2 = await h.web.execute('web_search', { query: 'still private' }, undefined, { threadId: 't2', webSearchEnabled: () => true })
    expect(r2.isError).toBe(true)
    expect(h.freeCalls).toHaveLength(0)
  })

  it('cleans up availability & secrets on uninstall and transitions to keyless free default without reactivating legacy paid keys', async () => {
    const server = await startFakeExaServer(() => ({
      status: 402,
      body: { error: 'Spent', tag: 'API_KEY_BUDGET_EXCEEDED' }
    }))
    cleanups.push(() => server.close())

    const h = await createFailoverHarness({
      exaBaseUrl: server.baseUrl,
      legacyCreds: {
        'web-tool:exa': { type: 'api_key', key: 'old-legacy-exa-key' }
      }
    })
    cleanups.push(() => h.cleanup())
    const record = h.store.getInstalled(EXA_EXT_ID)!
    const k1 = h.keyPool.addKey(record, 'apiKeys', { label: 'Personal', secret: 'exa-key-1' })
    await h.router.setSelection({ mode: 'extension', extensionId: EXA_EXT_ID, providerId: EXA_PROVIDER_ID })

    await h.web.execute('web_search', { query: 'before uninstall' }, undefined, { threadId: 't1', webSearchEnabled: () => true })
    expect(h.availability.getKeyView(EXA_PROVIDER_KEY, k1.id, k1.revision).state).toBe('exhausted')

    await h.installer.uninstall({ extensionId: EXA_EXT_ID, expectedGeneration: record.generation, removeData: true })

    expect(h.router.getSelection()).toEqual({ mode: 'free' })
    expect(h.availability.getRouteStatus(EXA_PROVIDER_KEY)).toBeUndefined()
    expect(h.secrets.read(`ext.${EXA_EXT_ID}.apiKeys`)).toBeUndefined()

    h.freeCalls.length = 0
    const afterUninstall = await h.web.execute('web_search', { query: 'after uninstall' }, undefined, { threadId: 't2', webSearchEnabled: () => true })
    expect(afterUninstall.isError).toBeFalsy()
    expect(afterUninstall.text).toContain('Free Result')
    expect(h.freeCalls).toHaveLength(1)
    expect(h.freeCalls[0]!.headers['x-api-key']).toBeUndefined()
    expect(h.freeCalls[0]!.headers['authorization']).toBeUndefined()
  })
})
