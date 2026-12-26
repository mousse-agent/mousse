/**
 * Slice 8B: the whole Mousse Extensions loop with a packaged "Mock Video Editor".
 *
 * A real `.mousse-ext` ZIP (skill, stdio MCP server, summonable side panel, secret slot and an unknown future
 * contribution) is listed in a catalog built and Ed25519-signed by `scripts/build-extension-registry.mjs`, served by a
 * local HTTP server, synced by `ExtensionCatalogService` and installed by `ExtensionInstallerService`. The services are
 * then composed the way `MmsProfileServices.createExtensions` / `createExtensionPanels` / `bindExtensionPanelTools`
 * compose them (that file boots a whole profile, so its wiring is repeated here, not imported):
 *
 *   SkillsRegistry ← ExtensionIntegrationBridge → McpRegistry → McpManager (real stdio child, extension transport)
 *   McpManager --notifications/mousse/panelEvent--> ExtensionPanelSessionService --lease--> the holding window
 *   ExtensionMediaLeaseStore ← ExtensionMediaProxy (`mousse-ext-media://`, byte ranges)
 *   BotStore / BotEngine connection → bridge bot checker → BotMcp and panel eligibility
 *
 * The cases run in order on one installation: the last one disables the extension.
 *
 * Inputs listed (section 4 of test-the-claim):
 * - owners: thread A, thread B, a connected bot, an unconnected bot
 * - calls: agent call (session resolved from the run), panel call (session from the lease), bot call (no session)
 * - media: in-range partial read, read after disable, a stream in flight while the extension is disabled
 * - lifecycle: install from a signed catalog, disable (MCP child exits, leases end, package reads refused)
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  session: { fromPartition: vi.fn() },
  dialog: { showOpenDialog: vi.fn() }
}))

const { ExtensionMediaProxy } = await import('../../src/main/extensions/ExtensionMediaProxy')
import { main as registryMain } from '../../scripts/build-extension-registry.mjs'
import { validateExtensionManifest } from '../../src/shared/extensions/manifest'
import { EXTENSION_ACCOUNT_CHECK_METHOD, type EffectiveAuthority, type ExtensionRegistryConfig, type InstalledExtensionRecord } from '../../src/shared/extensions/types'
import { ExtensionStateStore } from '../../src/mms/extensions/ExtensionStateStore'
import { ExtensionCatalogService, type BoundedFetch } from '../../src/mms/extensions/ExtensionCatalogService'
import { ExtensionInstallerService, isRecordRunning } from '../../src/mms/extensions/ExtensionInstallerService'
import { ExtensionIntegrationBridge } from '../../src/mms/extensions/ExtensionIntegrationBridge'
import { ExtensionSecrets } from '../../src/mms/extensions/extensionSecrets'
import { ExtensionMediaLeaseStore } from '../../src/mms/extensions/ExtensionMediaLeaseStore'
import {
  ExtensionPanelSessionService,
  type ExtensionPanelGuiConnection,
  type ExtensionPanelOwner
} from '../../src/mms/extensions/ExtensionPanelSessionService'
import { OFFICIAL_REGISTRY_ID, sha256HexSync } from '../../src/mms/extensions/trust'
import { SkillsRegistry } from '../../src/mms/integrations/skills/SkillsRegistry'
import { McpRegistry } from '../../src/mms/integrations/mcp/McpRegistry'
import { McpManager } from '../../src/mms/integrations/mcp/McpManager'
import { testProfileContext } from '../fixtures/agent-platform/integrations/helpers'
import { extensionPanelTools } from '../../src/mms/run/mcp/appTools/extensions'
import type { ExtensionSummonablePanel, ExtensionToolHost } from '../../src/mms/run/mcp/appTools/host'
import { BotMcp, callForBot } from '../../src/mms/bots/mcp/BotMcp'
import type { RelayTool } from '../../src/mms/run/mcp/relay/names'
import { settingsStore } from '../fixtures/agent-platform/integrations/helpers'
import { botFixture, createBot, finish, start, type BotFixture } from '../bots/botFixture'

const EXT_ID = 'mockstudio.video-editor'
const PUBLISHER = 'mockstudio'
const VERSION = '1.0.0'
const KEY_ID = 'e2e-key'
const SERVER_ID = `ext:${EXT_ID}:engine`
const SKILL_ID = `ext:${EXT_ID}:video-editing`
const LICENSE = 'lic-e2e-7f3a'
const AMBIENT = 'ambient-daemon-secret'
const ARTIFACT_URL = `https://downloads.mockstudio.example/${EXT_ID}-${VERSION}.mousse-ext`
const CATALOG_URL = 'https://registry.mockstudio.example/registry.json'
const MOUSSE_VERSION = '0.3.0'

// ---------------------------------------------------------------------------------------------------------------------
// The packaged extension
// ---------------------------------------------------------------------------------------------------------------------

const MANIFEST = {
  schemaVersion: 1,
  id: EXT_ID,
  name: 'Mock Video Editor',
  version: VERSION,
  publisher: PUBLISHER,
  engines: { mousse: '>=0.2.1' },
  permissions: ['skills', 'mcp:local-process', 'secrets', 'sidePanel', 'sidePanel:media', 'sidePanel:keepAlive', 'agent:summon-panel'],
  contributes: {
    skills: [{ id: 'video-editing', path: 'skills/video-editing' }],
    mcpServers: [
      {
        id: 'engine',
        transport: 'stdio',
        command: '${extensionRoot}/bin/mock-video-engine.mjs',
        env: { MOCK_LICENSE_KEY: '${secret:licenseKey}' }
      }
    ],
    sidePanels: [
      {
        id: 'editor',
        title: 'Editor',
        entry: 'panel/index.html',
        scope: 'thread',
        keepAlive: true,
        summonable: true,
        summonDescription: 'Open the video editor on a clip',
        summonPayloadSchema: { type: 'object', required: ['clip'], properties: { clip: { type: 'string' } }, additionalProperties: false },
        capabilities: { media: true, webgl: true }
      }
    ],
    settings: [{ key: 'licenseKey', label: 'License key', kind: 'secret' }],
    // Rule 4: a contribution point this Mousse does not know is ignored, not refused.
    futureThemes: [{ id: 'midnight', path: 'themes/midnight.json' }]
  }
}

/**
 * A hand-authored MCP stdio server (newline-delimited JSON-RPC, as the MCP stdio transport frames it). It keeps one
 * timeline per `_meta["mousse/session"].sessionKey`, pushes `notifications/mousse/panelEvent` after a trim, and reports
 * what its environment holds so the test can see which secrets reached it.
 */
const ENGINE = String.raw`#!/usr/bin/env node
import { createInterface } from 'node:readline'

const timelines = new Map()
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
const tools = [
  {
    name: 'trim_clip',
    description: 'Cut the timeline between start and end seconds.',
    inputSchema: { type: 'object', required: ['start', 'end'], properties: { start: { type: 'number' }, end: { type: 'number' } } }
  },
  {
    name: 'get_timeline',
    description: 'Read the timeline of the caller session.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true }
  }
]

function call(name, args, session) {
  const key = session && typeof session.sessionKey === 'string' ? session.sessionKey : null
  const timeline = key ? timelines.get(key) ?? { cuts: [] } : null
  if (name === 'get_timeline') {
    return text({
      pid: process.pid,
      session: session ?? null,
      timeline,
      licenseKeyOk: process.env.MOCK_LICENSE_KEY === ${JSON.stringify(LICENSE)},
      ambientSeen: process.env.TEST_AMBIENT_SECRET !== undefined,
      envKeys: Object.keys(process.env).sort()
    })
  }
  if (name === 'trim_clip') {
    if (!key) return { isError: true, ...text({ error: 'no session' }) }
    const cut = { start: Number(args.start), end: Number(args.end) }
    const next = { cuts: [...timeline.cuts, cut] }
    timelines.set(key, next)
    send({
      method: 'notifications/mousse/panelEvent',
      params: { panelId: 'editor', sessionKey: key, event: 'timeline.patched', payload: cut, snapshot: next }
    })
    return text({ sessionKey: key, ownerKind: session.ownerKind, ownerId: session.ownerId, workspaceRoot: session.workspaceRoot ?? null, timeline: next })
  }
  return { isError: true, ...text({ error: 'unknown tool ' + name }) }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const message = JSON.parse(line)
  if (message.id === undefined) return
  const params = message.params ?? {}
  if (message.method === 'initialize') {
    send({ id: message.id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'mock-video-engine', version: '1.0.0' } } })
  } else if (message.method === 'tools/list') {
    send({ id: message.id, result: { tools } })
  } else if (message.method === 'tools/call') {
    send({ id: message.id, result: call(params.name, params.arguments ?? {}, params._meta?.['mousse/session']) })
  } else if (message.method === 'mousse/accounts/check') {
    send({ id: message.id, result: { status: 'refused', message: params.key + ' ' + params.account.email } })
  } else if (message.method === 'ping') {
    send({ id: message.id, result: {} })
  } else {
    send({ id: message.id, error: { code: -32601, message: 'Method not found' } })
  }
})
process.stdin.on('end', () => process.exit(0))
`

const SKILL_MD = `---
name: video-editing
description: Trim and review clips with the Mock Video Editor panel.
---

Open the editor with \`extension_panel_open\`, then call \`trim_clip\` with start and end seconds.
`

const PANEL_HTML = '<!doctype html><html><head><meta charset="utf-8"><title>Editor</title></head><body><video id="v"></video><script src="app.js"></script></body></html>'
const PANEL_JS = "window.mousseExtension?.onEvent?.((event) => { document.title = event.event })\n"

function packageZip(): Uint8Array {
  const files: Record<string, Uint8Array> = {
    'mousse-extension.json': Buffer.from(JSON.stringify(MANIFEST, null, 2)),
    'skills/video-editing/SKILL.md': Buffer.from(SKILL_MD),
    'panel/index.html': Buffer.from(PANEL_HTML),
    'panel/app.js': Buffer.from(PANEL_JS),
    'bin/mock-video-engine.mjs': Buffer.from(ENGINE),
    'themes/midnight.json': Buffer.from('{"background":"#000"}')
  }
  return zipSync(files)
}

function authorityOf(manifest: Record<string, unknown>): EffectiveAuthority {
  const result = validateExtensionManifest(manifest)
  if (!result.ok) throw new Error(result.errors.join('\n'))
  return result.authority
}

// ---------------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------------

interface Window extends ExtensionPanelGuiConnection {
  sent: Array<{ type: string; data: any }>
  leases: Set<string>
  close(): void
}

const parseText = (result: { content?: Array<{ type: string; text?: string }> }): any => JSON.parse(result.content?.find((part) => part.type === 'text')?.text ?? 'null')
const parseTool = (result: unknown): any => JSON.parse((result as { text: string }).text)
const panelEvents = (win: Window) => win.sent.filter((entry) => entry.type === 'extension.panelEvent').map((entry) => entry.data)

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function runRegistry(args: string[]): Promise<{ code: number; err: string }> {
  const err: string[] = []
  const code = await registryMain(args, { out: () => undefined, err: (s: string) => err.push(s), env: {} })
  return { code, err: err.join('\n') }
}

// ---------------------------------------------------------------------------------------------------------------------
// The test
// ---------------------------------------------------------------------------------------------------------------------

describe('Mousse Extensions end to end: a packaged video editor', () => {
  let root: string
  let http: Server
  let origin: string
  const served = new Map<string, Uint8Array>()
  const fetched: string[] = []

  let zip: Uint8Array
  let sha: string
  let store: ExtensionStateStore
  let secrets: ExtensionSecrets
  let catalog: ExtensionCatalogService
  let installer: ExtensionInstallerService
  let bridge: ExtensionIntegrationBridge
  let skills: SkillsRegistry
  let mcp: McpManager
  let media: ExtensionMediaLeaseStore
  let panels: ExtensionPanelSessionService
  let proxy: InstanceType<typeof ExtensionMediaProxy>
  let host: ExtensionToolHost
  let bots: BotFixture
  let generation: number
  const threads = new Map<string, string>([['run-A', 'thread-A'], ['run-B', 'thread-B']])
  const windows: Window[] = []
  const teardowns: string[] = []

  function windowConnection(id: string): Window {
    const controller = new AbortController()
    const sent: Window['sent'] = []
    const leases = new Set<string>()
    const win: Window = {
      id,
      sent,
      leases,
      lifetime: controller.signal,
      emit: async (type, data: any) => {
        sent.push({ type, data })
        // The main process ends every media response of a torn-down extension (ExtensionPanelRuntimeManager).
        if (type === 'extension.panelCommand' && data?.kind === 'teardown') for (const lease of leases) proxy.revokeLease(lease)
      },
      close: () => controller.abort()
    }
    windows.push(win)
    panels.noteConnection(win)
    return win
  }

  async function attach(owner: ExtensionPanelOwner, win: Window) {
    const grant = await panels.attach({ extensionId: EXT_ID, panelId: 'editor', ...owner, windowId: `w-${win.id}`, bindingEpoch: 1, profileId: 'p1' }, win)
    win.leases.add(grant.lease.leaseId)
    return grant
  }

  const toolName = async (name: string) => (await mcp.getEnabledTools(undefined, { kind: 'main' } as never)).find((tool) => tool.installationId === SERVER_ID && tool.toolName === name)!.providerName

  beforeAll(async () => {
    vi.stubEnv('TEST_AMBIENT_SECRET', AMBIENT)
    root = await mkdtemp(join(tmpdir(), 'mousse-ext-e2e-'))

    // 1. Package, registry repository, key pair, and a signed build by the reference CI script.
    zip = packageZip()
    sha = sha256HexSync(zip)
    const authority = authorityOf(MANIFEST)
    const repo = join(root, 'registry-repo')
    await mkdir(join(repo, 'publishers'), { recursive: true })
    await mkdir(join(repo, 'extensions', EXT_ID), { recursive: true })
    await writeFile(join(repo, 'publishers', `${PUBLISHER}.json`), JSON.stringify({ id: PUBLISHER, displayName: 'Mock Studio', trustTier: 'verified' }))
    await writeFile(join(repo, 'extensions', EXT_ID, 'listing.json'), JSON.stringify({ name: 'Mock Video Editor', summary: 'Trim clips beside the chat.' }))
    await writeFile(
      join(repo, 'extensions', EXT_ID, 'releases.json'),
      JSON.stringify([
        {
          version: VERSION,
          publishedAt: '2026-12-01T00:00:00.000Z',
          engines: { mousse: '>=0.2.1' },
          targets: [{ target: 'universal', url: ARTIFACT_URL, size: zip.length, sha256: sha, effectiveAuthority: authority }]
        }
      ])
    )
    const keys = join(root, 'keys')
    expect(await runRegistry(['--generate-keypair', keys, '--key-id', KEY_ID])).toMatchObject({ code: 0 })
    const dist = join(repo, 'dist')
    const built = await runRegistry(['--repo', repo, '--out', dist, '--private-key', join(keys, `${KEY_ID}.private.pem`), '--key-id', KEY_ID, '--now', '2026-12-08T00:00:00.000Z'])
    expect(built).toEqual({ code: 0, err: '' })

    // 2. A local server stands in for the registry host and the release host (both https in the catalog).
    served.set('/registry.json', await readFile(join(dist, 'registry.json')))
    served.set('/registry.sig.json', await readFile(join(dist, 'registry.sig.json')))
    served.set(new URL(ARTIFACT_URL).pathname, zip)
    http = createServer((request, response) => {
      const body = served.get(request.url ?? '')
      if (!body) return response.writeHead(404).end()
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length }).end(body)
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
    const local = (url: string) => {
      fetched.push(url)
      return `${origin}${new URL(url).pathname}`
    }
    const fetchBytes: BoundedFetch = async (url, { signal }) => {
      const response = await fetch(local(url), { signal })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return { bytes: new Uint8Array(await response.arrayBuffer()), url, contentType: response.headers.get('content-type') ?? undefined }
    }

    // 3. The profile's extension services, wired as MmsProfileServices wires them.
    const profileRoot = join(root, 'profile')
    const registry: ExtensionRegistryConfig = {
      id: OFFICIAL_REGISTRY_ID,
      name: 'Mousse Extensions',
      catalogUrl: CATALOG_URL,
      publicKeys: { [KEY_ID]: readFileSync(join(keys, `${KEY_ID}.public.pem`), 'utf8') },
      official: true,
      enabled: true,
      addedAt: '2026-12-01T00:00:00.000Z'
    }
    const now = () => new Date('2026-12-09T12:00:00.000Z')
    store = new ExtensionStateStore(join(profileRoot, 'extensions'))
    secrets = new ExtensionSecrets(profileRoot)
    const context = testProfileContext({ profileId: 'p1', profileRoot })
    skills = new SkillsRegistry(context)
    const mcpRegistry = new McpRegistry(context)
    // Only extension servers: the developer's own MCP config files stay out of this test.
    const extensionOnly = {
      discover: async (options: Parameters<McpRegistry['discover']>[0]) => {
        const snapshot = await mcpRegistry.discover(options)
        return { ...snapshot, servers: snapshot.servers.filter((server) => server.source === 'extension') }
      }
    } as unknown as McpRegistry
    const settings = settingsStore((value) => {
      value.integrations.mcp.enabled = true
      value.integrations.mcp.enableForMainAgent = true
      value.integrations.mcp.enabledServers = [SERVER_ID]
    })
    mcp = new McpManager({ ...extensionOnly, context: context }, settings as never, async () => {})

    bridge = new ExtensionIntegrationBridge({
      store,
      isGenerationActive: (id, gen) => installer.isGenerationActive(id, gen),
      platform: 'linux',
      arch: 'x64',
      readSecret: (name) => secrets.read(name),
      invalidateSkills: () => skills.invalidateDiscoveryCache(),
      closeMcpConnections: (ids) => mcp.closeExtensionConnections(ids)
    })
    catalog = new ExtensionCatalogService({ store, fetch: fetchBytes, mousseVersion: MOUSSE_VERSION, platform: 'linux', arch: 'x64', officialRegistry: registry, now })
    installer = new ExtensionInstallerService({
      store,
      catalog,
      mousseVersion: MOUSSE_VERSION,
      platform: 'linux',
      arch: 'x64',
      now,
      download: async (url, { signal }) => {
        const response = await fetch(local(url), { signal })
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
        return response.body as unknown as AsyncIterable<Uint8Array>
      },
      teardown: async (extensionId, reason, gen) => {
        teardowns.push(reason)
        await bridge.teardown(extensionId)
        await panels.teardownExtension(extensionId, gen, reason)
      },
      reconcile: (reason, ids) => bridge.reconcile(reason, ids),
      deleteSecrets: (extensionId, slots) => secrets.deleteSlots(extensionId, slots)
    })
    skills.setExtensionSkillProvider(bridge)
    mcpRegistry.setExtensionServerProvider(bridge)
    mcp.setExtensionLaunchResolver(bridge)
    await installer.startup()

    media = new ExtensionMediaLeaseStore()
    panels = new ExtensionPanelSessionService({
      profileId: 'p1',
      sessionsDir: join(profileRoot, 'extensions', 'sessions'),
      media,
      getRecord: (id) => store.getInstalled(id),
      isGenerationActive: (id, gen) => installer.isGenerationActive(id, gen),
      blobDir: (digest) => store.blobDir(digest),
      isOwnerEligible: (id, owner) => bridge.isEnabledFor(id, owner.ownerKind === 'bot' ? { botId: owner.ownerId } : { threadId: owner.ownerId }),
      workspaceRootOf: (owner) => (owner.ownerKind === 'thread' ? join(root, 'work', owner.ownerId) : join(root, 'bot-files', owner.ownerId)),
      writeIntervalMs: 0,
      describeTool: async (extensionId, serverId, name) => {
        const tools = await mcp.listTools(`ext:${extensionId}:${serverId}`).catch(() => [])
        const tool = tools.find((candidate) => candidate.toolName === name)
        return tool ? { providerName: tool.providerName, readOnly: tool.readOnlyHint === true } : undefined
      },
      callTool: async (tool, args, session) => {
        const result = await mcp.callTool(tool.providerName, args, undefined, undefined, { kind: 'main' }, undefined, { extensionSession: session })
        return { isError: result.isError, content: result.content }
      }
    })
    mcp.setExtensionPanelEventHandler((extensionId, params) => {
      void panels.pushPanelEvent(extensionId, params).catch(() => undefined)
    })
    mcp.setExtensionSessionResolver(({ extensionId, actor }) => {
      const threadId = actor.runId ? threads.get(actor.runId) : undefined
      return threadId ? panels.agentSessionMeta(extensionId, { ownerKind: 'thread', ownerId: threadId }) : undefined
    })
    proxy = new ExtensionMediaProxy((params) => media.readMediaPiece(params), 4)

    // The agent summon host (MmsProfileServices.bindExtensionPanelTools); threads own their panels here.
    const summonableOf = (record: InstalledExtensionRecord): ExtensionSummonablePanel[] =>
      (record.manifest.contributes?.sidePanels ?? [])
        .filter((panel) => panel.summonable && record.approvedAuthority.summonablePanels.includes(panel.id))
        .map((panel) => ({
          extensionId: record.extensionId,
          extensionName: record.manifest.name,
          panelId: panel.id,
          title: panel.title,
          description: panel.summonDescription ?? panel.title,
          ...(panel.summonPayloadSchema ? { payloadSchema: panel.summonPayloadSchema } : {})
        }))
    const running = () => store.listInstalled().filter((record) => isRecordRunning(record) && installer.isGenerationActive(record.extensionId, record.generation))
    host = {
      anySummonable: () => running().some((record) => summonableOf(record).length > 0),
      summonable: async ({ threadId }) => {
        const found: ExtensionSummonablePanel[] = []
        for (const record of running()) {
          if (threadId && (await panels.isOwnerEligible(record.extensionId, { ownerKind: 'thread', ownerId: threadId }))) found.push(...summonableOf(record))
        }
        return found
      },
      open: async ({ threadId }, request) => panels.openPanel({ ownerKind: 'thread', ownerId: threadId! }, request)
    }

    // Personal bots (BotStore / BotEngine), and their connection as the bridge's bot checker.
    bots = botFixture()
    await bots.bots.reconcileOnStartup()
    bridge.setBotExtensionChecker((botId, extensionId) => bots.store.botExtensionConnected(botId, extensionId))
  }, 60_000)

  afterAll(async () => {
    for (const win of windows) win.close()
    await panels?.dispose().catch(() => undefined)
    await mcp?.shutdown({ timeoutMs: 5_000 }).catch(() => undefined)
    bots?.close()
    await new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()))
    vi.unstubAllEnvs()
    if (root) await rm(root, { recursive: true, force: true })
    expect(root && existsSync(root)).toBe(false)
  }, 30_000)

  it('syncs the signed catalog and installs the package into a verified blob', async () => {
    const [synced] = await catalog.sync(OFFICIAL_REGISTRY_ID)
    expect(synced).toMatchObject({ registryId: OFFICIAL_REGISTRY_ID, ok: true, catalogVersion: 1 })
    expect(fetched).toEqual(expect.arrayContaining([CATALOG_URL, 'https://registry.mockstudio.example/registry.sig.json']))

    const installed = await installer.install({ source: 'registry', registryId: OFFICIAL_REGISTRY_ID, extensionId: EXT_ID, approvedAuthority: authorityOf(MANIFEST) })
    generation = installed.generation
    expect(fetched).toContain(ARTIFACT_URL)
    expect(installed.record).toMatchObject({ extensionId: EXT_ID, version: VERSION, status: 'ready', sha256: sha, trustTier: 'verified' })
    // Rule 4: the unknown contribution is reported and ignored; the rest of the package installs.
    expect(installed.record?.ignoredContributions).toEqual(['futureThemes'])
    expect(installed.record?.approvedAuthority.panelCapabilities).toEqual([expect.objectContaining({ panelId: 'editor', scope: 'thread', media: true, webgl: true, keepAlive: true })])
    const blob = store.blobDir(sha)
    expect(readFileSync(join(blob, 'bin', 'mock-video-engine.mjs'), 'utf8')).toBe(ENGINE)
    expect(installer.isGenerationActive(EXT_ID, generation)).toBe(true)

    // A tampered catalog byte is refused by the same pinned key.
    const tampered = Buffer.from(served.get('/registry.json')!)
    tampered[tampered.length - 3] ^= 1
    await expect(catalog.acceptCatalog(await catalog.getRegistry(OFFICIAL_REGISTRY_ID), tampered, served.get('/registry.sig.json')!)).rejects.toMatchObject({ code: 'signature_invalid' })

    secrets.set(store.getInstalled(EXT_ID)!, 'licenseKey', LICENSE)
  })

  it('summons the editor for two threads and keeps their sessions apart', async () => {
    const [list, open] = extensionPanelTools(() => host, () => undefined)
    const listed = parseTool(await list!.handler({ includeSchema: true }, { caller: { threadId: 'thread-A' } } as never))
    expect(listed.panels).toEqual([expect.objectContaining({ extensionId: EXT_ID, panelId: 'editor', payloadSchema: expect.objectContaining({ required: ['clip'] }) })])

    const openedA = parseTool(await open!.handler({ extensionId: EXT_ID, panelId: 'editor', payload: { clip: 'a.mp4' } }, { caller: { threadId: 'thread-A' } } as never))
    const openedB = parseTool(await open!.handler({ extensionId: EXT_ID, panelId: 'editor', payload: { clip: 'b.mp4' } }, { caller: { threadId: 'thread-B' } } as never))
    expect(openedA.sessionKey).toBe(`${EXT_ID}/editor/thread:thread-A`)
    expect(openedB.sessionKey).toBe(`${EXT_ID}/editor/thread:thread-B`)
    // A payload the panel schema refuses opens nothing.
    expect((await open!.handler({ extensionId: EXT_ID, panelId: 'editor', payload: { clip: 3 } }, { caller: { threadId: 'thread-A' } } as never)).isError).toBe(true)

    const winA = windowConnection('A')
    const winB = windowConnection('B')
    const grantA = await attach({ ownerKind: 'thread', ownerId: 'thread-A' }, winA)
    const grantB = await attach({ ownerKind: 'thread', ownerId: 'thread-B' }, winB)
    expect(grantA.capabilities).toMatchObject({ media: true, webgl: true })
    const html = await panels.readPackageAsset(grantA.lease.leaseId, 'panel/index.html', { connectionId: 'A' })
    expect(Buffer.from(html.data, 'base64').toString()).toBe(PANEL_HTML)

    // The agent of thread A trims: the session comes from its run, the child pushes a panel event.
    const trimmed = parseText(await mcp.callTool(await toolName('trim_clip'), { start: 1.5, end: 4 }, undefined, undefined, { kind: 'main', runId: 'run-A' }))
    expect(trimmed).toMatchObject({ sessionKey: openedA.sessionKey, ownerKind: 'thread', ownerId: 'thread-A', workspaceRoot: join(root, 'work', 'thread-A') })
    await vi.waitFor(() => expect(panelEvents(winA)).toHaveLength(1))
    expect(panelEvents(winA)[0]).toMatchObject({ sessionKey: openedA.sessionKey, seq: 1, event: 'timeline.patched', payload: { start: 1.5, end: 4 } })
    expect(panelEvents(winB)).toEqual([])

    await panels.flush()
    const [sessionA] = await panels.listSessions({ ownerKind: 'thread', ownerId: 'thread-A' })
    expect(sessionA).toMatchObject({ seq: 1, state: { cuts: [{ start: 1.5, end: 4 }] }, initialPayload: { clip: 'a.mp4' } })
    const [sessionB] = await panels.listSessions({ ownerKind: 'thread', ownerId: 'thread-B' })
    expect(sessionB).toMatchObject({ seq: 0, initialPayload: { clip: 'b.mp4' } })
    expect(sessionB!.state).toBeUndefined()

    // Thread B's timeline in the server itself is untouched.
    const timelineB = parseText(await mcp.callTool(await toolName('get_timeline'), {}, undefined, undefined, { kind: 'main', runId: 'run-B' }))
    expect(timelineB).toMatchObject({ session: { sessionKey: openedB.sessionKey }, timeline: { cuts: [] } })
    expect(grantB.session.sessionKey).toBe(openedB.sessionKey)
  })

  it('starts the server with only the extension\'s own secret, not the daemon environment', async () => {
    expect(process.env.TEST_AMBIENT_SECRET).toBe(AMBIENT)
    const seen = parseText(await mcp.callTool(await toolName('get_timeline'), {}, undefined, undefined, { kind: 'main', runId: 'run-A' }))
    expect(seen).toMatchObject({ licenseKeyOk: true, ambientSeen: false })
    expect(seen.envKeys).toContain('MOCK_LICENSE_KEY')
    expect(seen.envKeys).not.toContain('TEST_AMBIENT_SECRET')
    expect(JSON.stringify(seen)).not.toContain(AMBIENT)
    // The value is stored under ext.<id>.<slot>.
    expect(secrets.read(`ext.${EXT_ID}.licenseKey`)).toBe(LICENSE)
  })

  it('carries an account check to the running server, which no agent can call', async () => {
    const account = { email: 'me@example.com', method: 'app-password', appPassword: 'abcdefghijklmnop', addedAt: '' }
    await expect(mcp.requestExtension(SERVER_ID, EXTENSION_ACCOUNT_CHECK_METHOD, { key: 'accounts', account })).resolves.toMatchObject({ status: 'refused', message: 'accounts me@example.com' })
    await expect(mcp.requestExtension(SERVER_ID, 'mousse/unknown', {})).rejects.toThrow('Method not found')
    await expect(mcp.requestExtension('ext:nobody.else:engine', EXTENSION_ACCOUNT_CHECK_METHOD, { key: 'accounts', account })).rejects.toThrow('No extension server')
    expect((await mcp.listTools(SERVER_ID)).map((tool) => tool.toolName)).toEqual(['trim_clip', 'get_timeline'])
  })

  it('gives an extension only to a bot connected to it, and keeps the bot\'s session its own', async () => {
    const plain = (await createBot(bots, { name: 'Plain' })).botId
    const { bot } = await bots.bots.service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Cutter', description: 'Cut my videos.', clientRequestId: 'create-cutter', extensions: [EXT_ID] })
    const cutter = bot.id

    expect(await bridge.isEnabledFor(EXT_ID, { botId: plain })).toBe(false)
    expect(await bridge.isEnabledFor(EXT_ID, { botId: cutter })).toBe(true)
    await expect(panels.openPanel({ ownerKind: 'bot', ownerId: plain }, { extensionId: EXT_ID, panelId: 'editor', payload: { clip: 'x.mp4' } })).rejects.toMatchObject({ code: 'not_eligible' })

    // BotMcp over the real manager: only the connected bot's turn is offered and can call the extension server.
    const byServer = await mcp.getEnabledToolsByServer()
    const servers = byServer.map((entry) => ({ installationId: entry.installationId, serverName: entry.serverName, tools: entry.tools }))
    const listing = (): RelayTool[] => servers.flatMap((server) => server.tools.map((tool) => ({
      name: `${server.serverName}__${tool.toolName}`, description: '', inputSchema: {}, installationId: server.installationId,
      serverName: server.serverName, toolName: tool.toolName, providerName: tool.providerName
    })))
    const botMcp = new BotMcp({
      catalog: { ensure: async () => undefined, servers: () => servers.map((server) => ({ ...server, failing: false, starting: false })), listing },
      manager: mcp,
      enabled: () => true
    })
    botMcp.setExtensionConnectionChecker((botId, extensionId) => bots.store.botExtensionConnected(botId, extensionId))
    bots.host.mcp = botMcp
    expect(botMcp.servers(plain).map((server) => server.serverId)).not.toContain(SERVER_ID)
    expect(botMcp.servers(cutter).map((server) => server.serverId)).toContain(SERVER_ID)

    const plainTurn = await start(bots, bots.store.listActivations(plain).find((activation) => activation.lane === 'chat')!.id)
    expect(plainTurn.prepared.authority.check({ kind: 'skill', skill: SKILL_ID }).ok).toBe(false)
    expect((plainTurn.prepared.authority.mcpTools ?? []).some((tool) => tool.name.endsWith('__get_timeline'))).toBe(false)
    await finish(bots, plainTurn.payload)

    const activation = await bots.bots.activate({ botId: cutter, input: 'Trim my clip', clientRequestId: 'cut-1' })
    const turn = await start(bots, activation.id)
    expect(turn.prepared.authority.check({ kind: 'skill', skill: SKILL_ID })).toEqual({ ok: true })
    const getTimeline = turn.prepared.authority.mcpTools!.find((tool) => tool.name.endsWith('__get_timeline'))!
    const reached = await callForBot({ bot: turn.prepared.authority, name: getTimeline.name, args: {}, signal: new AbortController().signal, mcp: botMcp })
    expect(reached.isError).not.toBe(true)
    expect(reached.text).toContain('"licenseKeyOk":true')
    await finish(bots, turn.payload)

    // The bot's own panel session: a click in its panel trims its timeline, and only its window hears of it.
    const opened = await panels.openPanel({ ownerKind: 'bot', ownerId: cutter }, { extensionId: EXT_ID, panelId: 'editor', payload: { clip: 'bot.mp4' } })
    expect(opened.sessionKey).toBe(`${EXT_ID}/editor/bot:${cutter}`)
    const winBot = windowConnection('bot')
    const grant = await attach({ ownerKind: 'bot', ownerId: cutter }, winBot)
    const threadWindows = windows.filter((win) => win !== winBot)
    const before = threadWindows.map((win) => panelEvents(win).length)
    const result = await panels.invokeTool({ leaseId: grant.lease.leaseId, serverId: 'engine', toolName: 'trim_clip', args: { start: 0, end: 2 }, userGesture: true }, { connectionId: 'bot' })
    expect(parseText(result)).toMatchObject({ sessionKey: opened.sessionKey, ownerKind: 'bot', ownerId: cutter, timeline: { cuts: [{ start: 0, end: 2 }] } })
    await vi.waitFor(() => expect(panelEvents(winBot)).toHaveLength(1))
    expect(panelEvents(winBot)[0]).toMatchObject({ sessionKey: opened.sessionKey, seq: 1 })
    expect(threadWindows.map((win) => panelEvents(win).length)).toEqual(before)
    // Thread A's timeline still has only its own cut.
    const timelineA = parseText(await mcp.callTool(await toolName('get_timeline'), {}, undefined, undefined, { kind: 'main', runId: 'run-A' }))
    expect(timelineA.timeline).toEqual({ cuts: [{ start: 1.5, end: 4 }] })
  })

  it('streams leased media by byte range, and disabling the extension ends the server, the leases and every read', async () => {
    const winA = windows.find((win) => win.id === 'A')!
    const leaseId = [...winA.leases][0]!
    const clip = join(root, 'clip.mp4')
    const bytes = Buffer.from(Array.from({ length: 64 }, (_, i) => i))
    await writeFile(clip, bytes)
    const [asset] = await media.registerFiles(leaseId, [clip])
    const url = `mousse-ext-media://token-a/${asset!.assetId}`

    const partial = await proxy.handleRequest(new Request(url, { headers: { Range: 'bytes=0-15' } }), { leaseId })
    expect(partial.status).toBe(206)
    expect(partial.headers.get('content-range')).toBe('bytes 0-15/64')
    expect(Buffer.from(await partial.arrayBuffer())).toEqual(bytes.subarray(0, 16))

    // A stream in flight (4-byte chunks) when the extension is disabled.
    const inflight = await proxy.handleRequest(new Request(url, { headers: { Range: 'bytes=16-63' } }), { leaseId })
    expect(inflight.status).toBe(206)
    const reader = inflight.body!.getReader()
    expect((await reader.read()).value).toEqual(new Uint8Array(bytes.subarray(16, 20)))

    const { pid } = parseText(await mcp.callTool(await toolName('get_timeline'), {}, undefined, undefined, { kind: 'main', runId: 'run-A' }))
    expect(pidAlive(pid)).toBe(true)

    await installer.setEnabled({ extensionId: EXT_ID, expectedGeneration: generation, enabled: false })
    expect(teardowns).toContain('disabled')
    expect(installer.isGenerationActive(EXT_ID, generation)).toBe(false)

    // The stdio child has exited (teardown waits for the connection to close).
    await vi.waitFor(() => expect(pidAlive(pid)).toBe(false), { timeout: 5_000 })
    // The stream in flight ends, new range reads fail, and the lease no longer reads package files.
    await expect((async () => {
      for (;;) if ((await reader.read()).done) return 'ended'
    })()).rejects.toThrow()
    expect(media.isActive(leaseId)).toBe(false)
    expect((await proxy.handleRequest(new Request(url, { headers: { Range: 'bytes=0-15' } }), { leaseId })).status).toBeGreaterThanOrEqual(400)
    await expect(media.readMediaPiece({ leaseId, assetId: asset!.assetId, offset: 0, length: 16 })).rejects.toBeTruthy()
    await expect(panels.readPackageAsset(leaseId, 'panel/index.html', { connectionId: 'A' })).rejects.toBeTruthy()
    expect(winA.sent.at(-1)).toMatchObject({ type: 'extension.panelCommand', data: { kind: 'teardown', extensionId: EXT_ID } })

    // Nothing of it is offered any more.
    expect((await skills.refresh({})).skills.some((skill) => skill.id === SKILL_ID)).toBe(false)
    expect((await mcp.getEnabledTools()).some((tool) => tool.installationId === SERVER_ID)).toBe(false)
    expect(parseTool(await extensionPanelTools(() => host, () => undefined)[0]!.handler({}, { caller: { threadId: 'thread-A' } } as never))).toMatchObject({ unavailable: true })
    // No mock engine process is left anywhere.
    const ps = spawnSync('ps', ['-eo', 'args'], { encoding: 'utf8' })
    if (ps.status === 0) expect(ps.stdout).not.toContain(join(store.blobDir(sha), 'bin', 'mock-video-engine.mjs'))
  })
})
