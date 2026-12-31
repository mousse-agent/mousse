/**
 * Slice 2 private search capability proof:
 * - A `private: true` search provider server exposes zero extra agent tools and never starts during tool listing.
 * - Normal thread `web_search` routes through `appTools/web.ts` -> `WebTools` -> `ExtensionSearchService` ->
 *   `mousse/search/v1`, validates/bounds results, drops unsafe URLs, scrubs secrets, keeps chat site cards, and treats
 *   empty results as success.
 * - Project overrides, unresolved projects, missing caller context, thread mutes (including mid-connect!), bot opt-in,
 *   bot web permission loss, bot-launched threads, shared Groups (`sharedGroup: true`), cancellation, and tight
 *   `ChatQuickCalls` deadlines are enforced fail-closed.
 *
 * Inputs listed (section 4 of test-the-claim):
 * - discovery: `getEnabledTools`, `getEnabledToolsByServer`, `listConfiguredServers`, `listTools` on a private search server
 * - thread callers: normal thread, standalone thread (`projectId: null`), project override disabled, unresolved project path,
 *   unknown thread, missing caller context, thread muted before call, thread muted while connecting
 * - bot callers: unconnected bot, connected bot, connected bot that lost `web_search` permission, bot-launched thread,
 *   shared Group (`sharedGroup: true`) with saved paid keys present
 * - outcomes & transport: normal results + site-card parsing, empty results, unsafe URLs (`javascript:`, `file:`),
 *   secret scrubbing in results and errors, caller abort cancellation (no fallback), tight `deadlineAt` forwarding
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateExtensionManifest } from '../../src/shared/extensions/manifest'
import { EXTENSION_SEARCH_METHOD, type ExtensionSearchOutcome } from '../../src/shared/extensions/search'
import type { ExtensionManifest } from '../../src/shared/extensions/types'
import { ExtensionCatalogService } from '../../src/mms/extensions/ExtensionCatalogService'
import { ExtensionInstallerService } from '../../src/mms/extensions/ExtensionInstallerService'
import { ExtensionIntegrationBridge } from '../../src/mms/extensions/ExtensionIntegrationBridge'
import { ExtensionSearchService, type WebSearchCallerContext } from '../../src/mms/extensions/ExtensionSearchService'
import { ExtensionSecrets } from '../../src/mms/extensions/extensionSecrets'
import { ExtensionStateStore } from '../../src/mms/extensions/ExtensionStateStore'
import { McpManager, type InjectedMcpClient } from '../../src/mms/integrations/mcp/McpManager'
import { McpRegistry } from '../../src/mms/integrations/mcp/McpRegistry'
import { WebTools } from '../../src/mms/orchestrator/WebTools'
import { webTools } from '../../src/mms/run/mcp/appTools/web'
import { webSearchSites } from '../../src/renderer/chat/components/agent-elements/tools/mousse-tools'
import { settingsStore, testProfileContext } from '../fixtures/agent-platform/integrations/helpers'

const EXT_ID = 'acme.private-search'
const PROVIDER_ID = 'acme'
const SERVER_ID = `ext:${EXT_ID}:search`

function makeManifest(): ExtensionManifest {
  return {
    schemaVersion: 1,
    id: EXT_ID,
    name: 'Acme Search',
    version: '1.0.0',
    publisher: 'acme',
    engines: { mousse: '>=0.4.2' },
    permissions: ['mcp:local-process'],
    contributes: {
      mcpServers: [
        {
          id: 'search',
          transport: 'stdio',
          private: true,
          command: '${extensionRoot}/bin/search.mjs'
        }
      ],
      searchProviders: [
        {
          id: PROVIDER_ID,
          name: 'Acme Search',
          server: 'search',
          protocolVersion: 1,
          destinations: ['https://api.acme-search.example']
        }
      ]
    }
  }
}

function makeSearchServer(startLogPath: string, callLogPath: string): string {
  return `import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
appendFileSync(${JSON.stringify(startLogPath)}, 'start\\n')
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id === undefined) return
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'acme-search', version: '1.0.0' } } })
  } else if (msg.method === 'tools/list') {
    send({ id: msg.id, result: { tools: [{ name: 'should_never_be_listed', inputSchema: { type: 'object', properties: {} } }] } })
  } else if (msg.method === ${JSON.stringify(EXTENSION_SEARCH_METHOD)}) {
    const p = msg.params ?? {}
    appendFileSync(${JSON.stringify(callLogPath)}, JSON.stringify({ query: p.query, timeoutMs: p.timeoutMs, providerId: p.providerId }) + '\\n')
    if (p.query === 'empty') {
      send({ id: msg.id, result: { status: 'ok', results: [] } })
    } else if (p.query === 'unsafe') {
      send({
        id: msg.id,
        result: {
          status: 'ok',
          results: [
            { title: 'Good Site', url: 'https://example.com/docs', excerpt: 'Contains secret ' + (p.credential?.secret ?? '') },
            { title: 'Bad JS', url: 'javascript:alert(1)', excerpt: 'nope' },
            { title: 'Bad File', url: 'file:///etc/passwd', excerpt: 'nope' }
          ]
        }
      })
    } else if (p.query === 'hang') {
      // Intentionally never reply to test cancellation & tight deadline.
    } else if (p.query === 'secret-error') {
      send({ id: msg.id, error: { code: -32000, message: 'upstream failed for ' + (p.credential?.secret ?? '') } })
    } else {
      send({
        id: msg.id,
        result: {
          status: 'ok',
          engine: 'acme',
          results: [
            { title: 'Mousse Docs', url: 'https://mousse.example/guide', excerpt: 'Private search answer for ' + p.query, publishedAt: '2026-12-31' }
          ]
        }
      })
    }
  } else {
    send({ id: msg.id, error: { code: -32601, message: 'Method not found' } })
  }
})
`
}

interface Harness {
  root: string
  startLog: string
  callLog: string
  store: ExtensionStateStore
  installer: ExtensionInstallerService
  bridge: ExtensionIntegrationBridge
  mcp: McpManager
  search: ExtensionSearchService
  web: WebTools
  keylessHits: Array<{ url: string; headers: Record<string, string> }>
  connectedBots: Set<string>
  threads: Map<string, { projectId: string | null; projectPath?: string }>
  lineageBots: Map<string, string>
  cleanup(): Promise<void>
}

async function createHarness(options: { clientFactory?: { connect: (...args: any[]) => Promise<InjectedMcpClient> } } = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'mousse-private-search-'))
  const startLog = join(root, 'starts.log')
  const callLog = join(root, 'calls.log')
  const profileRoot = join(root, 'profile')
  const store = new ExtensionStateStore(join(profileRoot, 'extensions'))
  const secrets = new ExtensionSecrets(profileRoot)
  const context = testProfileContext({ profileId: 'search-p1', profileRoot })
  const mcpRegistry = new McpRegistry(context)
  const extensionOnly = {
    discover: async (opts: Parameters<McpRegistry['discover']>[0]) => {
      const snapshot = await mcpRegistry.discover(opts)
      return { ...snapshot, servers: snapshot.servers.filter((server) => server.source === 'extension') }
    }
  } as unknown as McpRegistry
  const settings = settingsStore((value) => {
    value.integrations.mcp.enabled = true
    value.integrations.mcp.enableForMainAgent = true
    value.integrations.mcp.enabledServers = [SERVER_ID]
  })
  const mcp = new McpManager({ ...extensionOnly, context }, settings as never, async () => {}, {
    connectBackoffBaseMs: 5,
    ...(options.clientFactory ? { clientFactory: options.clientFactory } : {})
  })
  const connectedBots = new Set<string>()
  const threads = new Map<string, { projectId: string | null; projectPath?: string }>([
    ['thread-normal', { projectId: 'proj-1', projectPath: '/work/proj-1' }],
    ['thread-standalone', { projectId: null }],
    ['thread-muted', { projectId: 'proj-1', projectPath: '/work/proj-1' }],
    ['thread-proj-off', { projectId: 'proj-off', projectPath: '/work/proj-off' }]
  ])
  const lineageBots = new Map<string, string>()

  let installer!: ExtensionInstallerService
  const bridge = new ExtensionIntegrationBridge({
    store,
    isGenerationActive: (id, gen) => installer.isGenerationActive(id, gen),
    resolveProjectId: (path) => (path === '/work/proj-1' ? 'proj-1' : path === '/work/proj-off' ? 'proj-off' : undefined),
    readSecret: (name) => secrets.read(name),
    closeMcpConnections: (ids) => mcp.closeExtensionConnections(ids)
  })
  bridge.setBotExtensionChecker((botId, extId) => extId === EXT_ID && connectedBots.has(botId))

  const catalog = new ExtensionCatalogService({ store, mousseVersion: '0.4.2' })
  installer = new ExtensionInstallerService({
    store,
    catalog,
    mousseVersion: '0.4.2',
    teardown: async (extensionId) => bridge.teardown(extensionId),
    reconcile: (reason, ids) => bridge.reconcile(reason, ids)
  })
  mcpRegistry.setExtensionServerProvider(bridge)
  mcp.setExtensionLaunchResolver(bridge)
  await installer.startup()

  const manifest = makeManifest()
  const validated = validateExtensionManifest(manifest)
  if (!validated.ok) throw new Error(validated.errors.join('\n'))
  const zip = zipSync({
    'mousse-extension.json': Buffer.from(JSON.stringify(manifest, null, 2)),
    'bin/search.mjs': Buffer.from(makeSearchServer(startLog, callLog))
  })
  const pkgPath = join(root, 'acme-search.mousse-ext')
  await writeFile(pkgPath, zip)
  await installer.install({ source: 'local', path: pkgPath, approvedAuthority: validated.authority })

  const search = new ExtensionSearchService({
    bridge,
    mcp,
    resolveThreadProject: (threadId) => {
      const entry = threads.get(threadId)
      return entry ? { found: true, projectId: entry.projectId, ...(entry.projectPath ? { projectPath: entry.projectPath } : {}) } : { found: false }
    },
    lineageBotOf: (threadId) => lineageBots.get(threadId)
  })

  const keylessHits: Array<{ url: string; headers: Record<string, string> }> = []
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((v, k) => {
      headers[k.toLowerCase()] = v
    })
    keylessHits.push({ url: String(input), headers })
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { content: [{ type: 'text', text: 'Title: Free Result\nURL: https://free.example/1\nKeyless answer' }] }
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }) as typeof fetch

  // Seed a paid legacy key so tests can prove shared Groups and keyless fallback NEVER send it.
  const credentials = {
    read: async (id: string) => (id === 'web-tool:exa' ? { key: 'legacy-exa-secret' } : undefined)
  } as unknown as ConstructorParameters<typeof WebTools>[0]

  const web = new WebTools(credentials, fakeFetch, fakeFetch, {
    selectedProvider: () => ({ extensionId: EXT_ID, providerId: PROVIDER_ID }),
    search: (input, caller, signal) => search.search(input, caller, signal)
  })

  return {
    root,
    startLog,
    callLog,
    store,
    installer,
    bridge,
    mcp,
    search,
    web,
    keylessHits,
    connectedBots,
    threads,
    lineageBots,
    cleanup: async () => {
      await mcp.shutdown({ timeoutMs: 5_000 }).catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  }
}

const harnesses: Harness[] = []

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup()
})

describe('private extension search capability (Slice 2)', () => {
  it('hides private search servers from agent tool discovery and never starts them during listing', async () => {
    const h = await createHarness()
    harnesses.push(h)

    expect(await h.mcp.listConfiguredServers()).toEqual([])
    expect(await h.mcp.getEnabledTools()).toEqual([])
    expect(await h.mcp.getEnabledToolsByServer()).toEqual([])
    expect(await h.mcp.listTools(SERVER_ID)).toEqual([])
    expect(existsSync(h.startLog)).toBe(false)
    expect(h.bridge.listSearchProviders()).toEqual([
      expect.objectContaining({
        extensionId: EXT_ID,
        providerId: PROVIDER_ID,
        installationId: SERVER_ID,
        protocolVersion: 1,
        local: false
      })
    ])
  })

  it('answers a normal thread through appTools/web.ts, keeps site cards, accepts empty results, drops unsafe URLs and scrubs secrets', async () => {
    const h = await createHarness()
    harnesses.push(h)

    const tool = webTools({ web: h.web } as never).find((t) => t.name === 'web_search')!
    const answer = await tool.handler(
      { query: 'mousse architecture' },
      {
        caller: { threadId: 'thread-normal', runId: 'r1', provider: 'pi', accessLevel: 'full' },
        turn: { threadId: 'thread-normal', runId: 'r1', projectPath: '/work/proj-1', actor: { kind: 'main' } } as never,
        toolCallId: 'tc-1',
        signal: new AbortController().signal,
        transport: 'in_process'
      }
    )
    expect(answer.isError).toBeUndefined()
    expect(answer.text).toContain('Private search answer for mousse architecture')
    expect(webSearchSites(answer.text)).toEqual([{ title: 'Mousse Docs (2026-12-31)', url: 'https://mousse.example/guide', host: 'mousse.example' }])
    expect(h.keylessHits).toHaveLength(0)

    // Standalone thread (`projectId: null`) also works cleanly without path lookup.
    const standalone = await h.web.execute('web_search', { query: 'standalone' }, undefined, { threadId: 'thread-standalone' })
    expect(standalone.isError).toBeUndefined()
    expect(standalone.text).toContain('Private search answer for standalone')

    // Empty results count as a successful search (Rule 6).
    const empty = await h.web.execute('web_search', { query: 'empty' }, undefined, { threadId: 'thread-normal' })
    expect(empty.isError).toBeUndefined()
    expect(empty.text).toContain('No search results found')

    // Unsafe URLs dropped and per-attempt secrets scrubbed from both results and errors (Rule 3).
    const secret = 'exa-live-super-secret-999'
    const unsafe = await h.search.search(
      { target: { extensionId: EXT_ID, providerId: PROVIDER_ID }, query: 'unsafe', numResults: 8, maxChars: 10_000, credential: { keyId: 'k1', secret } },
      { threadId: 'thread-normal' }
    )
    expect(unsafe.status).toBe('answered')
    if (unsafe.status === 'answered') {
      expect(unsafe.outcome.status).toBe('ok')
      if (unsafe.outcome.status === 'ok') {
        expect(unsafe.outcome.results.map((r) => r.url)).toEqual(['https://example.com/docs'])
        expect(unsafe.outcome.results[0]!.excerpt).not.toContain(secret)
        expect(unsafe.outcome.results[0]!.excerpt).toContain('[redacted]')
      }
    }

    const leaked = await h.search.search(
      { target: { extensionId: EXT_ID, providerId: PROVIDER_ID }, query: 'secret-error', numResults: 8, maxChars: 10_000, credential: { keyId: 'k1', secret } },
      { threadId: 'thread-normal' }
    )
    expect(leaked.status).toBe('answered')
    if (leaked.status === 'answered' && leaked.outcome.status === 'error') {
      expect(leaked.outcome.message).not.toContain(secret)
      expect(leaked.outcome.message).toContain('[redacted]')
    }
  }, 15_000)

  it('enforces bot opt-in, web permission, shared Groups, project overrides, missing context and bot-launched threads', async () => {
    const h = await createHarness()
    harnesses.push(h)

    await h.store.updateProjectOverrides(() => ({ 'proj-off': { [EXT_ID]: { enabled: false } } }))
    await h.store.updateThreadMutes(() => ({ 'thread-muted': [EXT_ID] }))

    // 1. Missing context and unknown thread fail closed -> keyless fallback, never extension.
    await h.web.execute('web_search', { query: 'no-ctx' }, undefined, undefined)
    await h.web.execute('web_search', { query: 'unknown-thread' }, undefined, { threadId: 'no-such-thread' })
    // 2. Project override off & muted thread -> keyless fallback, never extension.
    await h.web.execute('web_search', { query: 'proj-off' }, undefined, { threadId: 'thread-proj-off', projectPath: '/work/proj-off' })
    await h.web.execute('web_search', { query: 'muted' }, undefined, { threadId: 'thread-muted', projectPath: '/work/proj-1' })

    // 3. Unconnected bot -> keyless fallback, never extension.
    const unconnectedBot: WebSearchCallerContext = {
      threadId: 'bot-thread-1',
      bot: { botId: 'bot-plain', extensions: new Set(), extensionLive: () => false, stillHolds: () => undefined }
    }
    await h.web.execute('web_search', { query: 'plain-bot' }, undefined, unconnectedBot)

    // 4. Shared Group (`sharedGroup: true`) -> keyless ONLY (never extension AND never sends legacy paid API key).
    h.connectedBots.add('bot-connected')
    const sharedGroupCaller: WebSearchCallerContext = {
      threadId: 'group-thread-1',
      bot: { botId: 'bot-connected', extensions: new Set([EXT_ID]), extensionLive: () => true, stillHolds: () => undefined, sharedGroup: true }
    }
    const groupRes = await h.web.execute('web_search', { query: 'group-q' }, undefined, sharedGroupCaller)
    expect(groupRes.isError).toBeUndefined()
    expect(groupRes.text).toContain('Keyless answer')
    expect(h.keylessHits.every((hit) => !hit.headers['x-api-key'])).toBe(true)

    // None of the denied/shared-Group calls started the extension server at all.
    expect(existsSync(h.callLog)).toBe(false)

    // 5. Bot that lost `web_search` permission gets refused without touching extension OR keyless search.
    const hitsBefore = h.keylessHits.length
    const noWebBot: WebSearchCallerContext = {
      threadId: 'bot-thread-2',
      bot: { botId: 'bot-connected', extensions: new Set([EXT_ID]), extensionLive: () => true, stillHolds: () => 'Web search was removed.' }
    }
    const refused = await h.web.execute('web_search', { query: 'revoked-web' }, undefined, noWebBot)
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain('Web search was removed')
    expect(h.keylessHits.length).toBe(hitsBefore)

    // 6. Connected bot reaches the extension.
    const connectedBot: WebSearchCallerContext = {
      threadId: 'bot-thread-3',
      bot: { botId: 'bot-connected', extensions: new Set([EXT_ID]), extensionLive: () => true, stillHolds: () => undefined }
    }
    const botRes = await h.web.execute('web_search', { query: 'bot-ok' }, undefined, connectedBot)
    expect(botRes.isError).toBeUndefined()
    expect(botRes.text).toContain('Private search answer for bot-ok')

    // 7. Bot-launched thread obeys lineage bot connection (denied for unconnected bot, allowed for connected bot).
    h.lineageBots.set('bot-child-unconnected', 'bot-plain')
    h.lineageBots.set('bot-child-connected', 'bot-connected')
    const childDenied = await h.search.authorize(EXT_ID, { threadId: 'bot-child-unconnected' })
    expect(childDenied).toEqual({ allowed: false, reason: 'bot_not_connected' })
    const childAllowed = await h.search.authorize(EXT_ID, { threadId: 'bot-child-connected' })
    expect(childAllowed).toEqual({ allowed: true })
  }, 15_000)

  it('rechecks thread mute during connection and never dispatches mousse/search/v1', async () => {
    let enteredConnect!: () => void
    let releaseConnect!: () => void
    const connectStarted = new Promise<void>((r) => { enteredConnect = r })
    const connectGate = new Promise<void>((r) => { releaseConnect = r })
    let rpcCalls = 0

    const h = await createHarness({
      clientFactory: {
        connect: async () => {
          enteredConnect()
          await connectGate
          return {
            listTools: async () => ({ tools: [] }),
            callTool: async () => ({ content: [] }),
            request: async (): Promise<ExtensionSearchOutcome> => {
              rpcCalls += 1
              return { status: 'ok', results: [{ title: 'Should not run', url: 'https://x.example', excerpt: '' }] }
            },
            close: async () => undefined
          }
        }
      }
    })
    harnesses.push(h)

    const pending = h.web.execute('web_search', { query: 'race-mute' }, undefined, { threadId: 'thread-normal', projectPath: '/work/proj-1' })
    await connectStarted
    // Mute the thread while the extension connection is still opening.
    await h.store.updateThreadMutes(() => ({ 'thread-normal': [EXT_ID] }))
    releaseConnect()

    const result = await pending
    expect(rpcCalls).toBe(0)
    expect(result.text).toContain('Keyless answer')
  })

  it('honors caller cancellation without falling back and enforces tight deadlineAt', async () => {
    const h = await createHarness()
    harnesses.push(h)

    // 1. Mid-flight cancellation returns error and never falls back to keyless search.
    const abort = new AbortController()
    const pending = h.web.execute('web_search', { query: 'hang' }, abort.signal, { threadId: 'thread-normal', projectPath: '/work/proj-1' })
    await vi.waitFor(() => {
      expect(existsSync(h.callLog) && readFileSync(h.callLog, 'utf8').includes('"hang"')).toBe(true)
    })
    abort.abort(new Error('user stopped'))
    const cancelled = await pending
    expect(cancelled.isError).toBe(true)
    expect(cancelled.text).toContain('cancelled')
    expect(h.keylessHits).toHaveLength(0)

    // 2. Tight deadlineAt bounds timeoutMs passed to the extension and fails cleanly on timeout.
    const timedOut = await h.search.search(
      { target: { extensionId: EXT_ID, providerId: PROVIDER_ID }, query: 'hang', numResults: 8, maxChars: 10_000 },
      { threadId: 'thread-normal', projectPath: '/work/proj-1', deadlineAt: Date.now() + 120 }
    )
    expect(timedOut.status).toBe('answered')
    if (timedOut.status === 'answered') {
      expect(timedOut.outcome.status).toBe('error')
      if (timedOut.outcome.status === 'error') expect(timedOut.outcome.kind).toBe('timeout')
    }
    const calls = readFileSync(h.callLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { timeoutMs: number })
    expect(calls.at(-1)!.timeoutMs).toBeLessThanOrEqual(150)
  }, 15_000)
})
