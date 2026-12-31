/**
 * Slice 1 runtime & lifecycle proof:
 * - Universal `.mjs` extension MCP server runs without a shebang and with an empty PATH (no system `node`).
 * - Update, rollback and uninstall stop the prior server process with no orphans.
 * - Repeated crashes (both startup exit and rapid post-start crash) trip the crash-loop circuit breaker,
 *   stop further spawns, mark the extension `failed`, ignore stale generations, and recover on re-enable/disable.
 *
 * Inputs listed (section 4 of test-the-claim):
 * - launch environment: PATH set to an empty temp directory (no system `node`), `.mjs` without shebang
 * - lifecycle transitions: install v1 -> update v2 -> rollback v1 -> uninstall
 * - crash modes: immediate startup crash (exit 1 before initialize), rapid post-start crash (exit after initialize)
 * - recovery & fences: stale-generation markFailed ignored, failed -> ready re-enable resets breaker, failed -> disabled clears failure
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateExtensionManifest } from '../../src/shared/extensions/manifest'
import type { ExtensionManifest } from '../../src/shared/extensions/types'
import { ExtensionCatalogService } from '../../src/mms/extensions/ExtensionCatalogService'
import { ExtensionInstallerService } from '../../src/mms/extensions/ExtensionInstallerService'
import { ExtensionIntegrationBridge } from '../../src/mms/extensions/ExtensionIntegrationBridge'
import { ExtensionSecrets } from '../../src/mms/extensions/extensionSecrets'
import { ExtensionStateStore } from '../../src/mms/extensions/ExtensionStateStore'
import { McpManager } from '../../src/mms/integrations/mcp/McpManager'
import { McpRegistry } from '../../src/mms/integrations/mcp/McpRegistry'
import { settingsStore, testProfileContext } from '../fixtures/agent-platform/integrations/helpers'

const EXT_ID = 'acme.runtime-fixture'
const SERVER_ID = `ext:${EXT_ID}:engine`

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function makeManifest(version: string, env: Record<string, string> = {}): ExtensionManifest {
  return {
    schemaVersion: 1,
    id: EXT_ID,
    name: 'Runtime Fixture',
    version,
    publisher: 'acme',
    engines: { mousse: '>=0.2.1' },
    permissions: ['mcp:local-process'],
    contributes: {
      mcpServers: [
        {
          id: 'engine',
          transport: 'stdio',
          command: '${extensionRoot}/bin/server.mjs',
          ...(Object.keys(env).length > 0 ? { env } : {})
        }
      ]
    }
  }
}

/** Intentionally has NO `#!/usr/bin/env node` shebang to prove Mousse launches it via its own runtime. */
function makeHealthyServer(version: string): string {
  return `import { createInterface } from 'node:readline'
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    send({ id: message.id, result: { protocolVersion: message.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'runtime-fixture', version: ${JSON.stringify(version)} } } })
  } else if (message.method === 'tools/list') {
    send({ id: message.id, result: { tools: [{ name: 'whoami', description: 'Report pid and version', inputSchema: { type: 'object', properties: {} } }] } })
  } else if (message.method === 'tools/call') {
    send({ id: message.id, result: { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, version: ${JSON.stringify(version)}, path: process.env.PATH ?? '' }) }] } })
  } else if (message.method === 'ping') {
    send({ id: message.id, result: {} })
  }
})
`
}

function makeStartupCrashServer(counterPath: string): string {
  return `import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(counterPath)}, 'start\\n')
process.stderr.write('fatal startup boom\\n')
process.exit(1)
`
}

function makePostStartCrashServer(counterPath: string): string {
  return `import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
appendFileSync(${JSON.stringify(counterPath)}, 'start\\n')
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    send({ id: message.id, result: { protocolVersion: message.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'crash-after-init', version: '1.0.0' } } })
  } else if (message.method === 'tools/list') {
    send({ id: message.id, result: { tools: [{ name: 'ping_tool', description: 'Crash after list', inputSchema: { type: 'object', properties: {} } }] } })
    process.stderr.write('post-start crash\\n')
    setTimeout(() => process.exit(1), 15)
  }
})
`
}

function zipPackage(version: string, serverSource: string): { zip: Uint8Array; authority: ReturnType<typeof validateExtensionManifest> extends infer R ? Extract<R, { ok: true }>['authority'] : never } {
  const manifest = makeManifest(version)
  const validated = validateExtensionManifest(manifest)
  if (!validated.ok) throw new Error(validated.errors.join('\n'))
  return {
    zip: zipSync({
      'mousse-extension.json': Buffer.from(JSON.stringify(manifest, null, 2)),
      'bin/server.mjs': Buffer.from(serverSource)
    }),
    authority: validated.authority
  }
}

interface Fixture {
  root: string
  emptyPathDir: string
  store: ExtensionStateStore
  installer: ExtensionInstallerService
  bridge: ExtensionIntegrationBridge
  mcp: McpManager
  nowValue: number
  cleanup(): Promise<void>
}

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'mousse-ext-runtime-'))
  const emptyPathDir = join(root, 'empty-path')
  await mkdir(emptyPathDir, { recursive: true })
  const profileRoot = join(root, 'profile')
  const store = new ExtensionStateStore(join(profileRoot, 'extensions'))
  const secrets = new ExtensionSecrets(profileRoot)
  const context = testProfileContext({ profileId: 'runtime-p1', profileRoot })
  const mcpRegistry = new McpRegistry(context)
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
  const fixture = {
    root,
    emptyPathDir,
    store,
    nowValue: Date.UTC(2026, 11, 31, 12, 0, 0),
    installer: null as unknown as ExtensionInstallerService,
    bridge: null as unknown as ExtensionIntegrationBridge,
    mcp: null as unknown as McpManager,
    cleanup: async () => {
      await fixture.mcp?.shutdown({ timeoutMs: 5_000 }).catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  }
  const mcp = new McpManager({ ...extensionOnly, context }, settings as never, async () => {}, {
    now: () => fixture.nowValue,
    connectBackoffBaseMs: 5,
    extensionCrashThreshold: 3,
    extensionCrashWindowMs: 60_000
  })
  const bridge = new ExtensionIntegrationBridge({
    store,
    isGenerationActive: (id, gen) => fixture.installer.isGenerationActive(id, gen),
    readSecret: (name) => secrets.read(name),
    closeMcpConnections: (ids) => mcp.closeExtensionConnections(ids)
  })
  const catalog = new ExtensionCatalogService({ store, mousseVersion: '0.4.2' })
  const installer = new ExtensionInstallerService({
    store,
    catalog,
    mousseVersion: '0.4.2',
    teardown: async (extensionId) => {
      await bridge.teardown(extensionId)
    },
    reconcile: (reason, ids) => bridge.reconcile(reason, ids)
  })
  fixture.installer = installer
  fixture.bridge = bridge
  fixture.mcp = mcp

  mcpRegistry.setExtensionServerProvider(bridge)
  mcp.setExtensionLaunchResolver(bridge)
  mcp.setExtensionFailureHandler(async ({ extensionId, generation, code, message }) => {
    await installer.markFailed(extensionId, generation, { code, message })
  })
  await installer.startup()
  return fixture
}

const fixtures: Fixture[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const fixture of fixtures.splice(0)) {
    await fixture.cleanup()
  }
})

describe('extension stdio runtime, lifecycle and crash-loop protection', () => {
  it('runs a .mjs server without shebang or system node, and leaves no orphans across update, rollback and uninstall', async () => {
    const f = await createFixture()
    fixtures.push(f)
    // Remove system `node` from PATH completely: the `.mjs` command must run through Mousse's own runtime.
    vi.stubEnv('PATH', f.emptyPathDir)

    const v1 = zipPackage('1.0.0', makeHealthyServer('1.0.0'))
    const v1File = join(f.root, 'ext-v1.mousse-ext')
    await writeFile(v1File, v1.zip)
    const installed = await f.installer.install({ source: 'local', path: v1File, approvedAuthority: v1.authority })
    expect(installed.record?.status).toBe('ready')

    const callWhoami = async () => {
      const tools = await f.mcp.getEnabledTools(undefined, { kind: 'main' } as never)
      const tool = tools.find((entry) => entry.installationId === SERVER_ID && entry.toolName === 'whoami')
      expect(tool).toBeTruthy()
      const res = await f.mcp.callTool(tool!.providerName, {}, undefined, undefined, { kind: 'main' })
      return JSON.parse(res.content?.find((part) => part.type === 'text')?.text ?? 'null') as { pid: number; version: string; path: string }
    }

    const r1 = await callWhoami()
    expect(r1.version).toBe('1.0.0')
    expect(r1.path).toBe(f.emptyPathDir)
    expect(pidAlive(r1.pid)).toBe(true)

    // Update to v2: old v1 server must exit and v2 answers with a new pid.
    const v2 = zipPackage('2.0.0', makeHealthyServer('2.0.0'))
    const v2File = join(f.root, 'ext-v2.mousse-ext')
    await writeFile(v2File, v2.zip)
    const updated = await f.installer.install({ source: 'local', path: v2File, approvedAuthority: v2.authority })
    expect(updated.record?.version).toBe('2.0.0')
    await vi.waitFor(() => expect(pidAlive(r1.pid)).toBe(false), { timeout: 5_000 })

    const r2 = await callWhoami()
    expect(r2.version).toBe('2.0.0')
    expect(r2.pid).not.toBe(r1.pid)
    expect(pidAlive(r2.pid)).toBe(true)

    // Rollback to v1: v2 exits and v1 starts cleanly again.
    const rolled = await f.installer.rollback({ extensionId: EXT_ID, expectedGeneration: updated.generation })
    expect(rolled.record?.version).toBe('1.0.0')
    await vi.waitFor(() => expect(pidAlive(r2.pid)).toBe(false), { timeout: 5_000 })

    const r3 = await callWhoami()
    expect(r3.version).toBe('1.0.0')
    expect(pidAlive(r3.pid)).toBe(true)

    // Uninstall: running server exits with no orphan left behind.
    await f.installer.uninstall({ extensionId: EXT_ID, expectedGeneration: rolled.generation, removeData: true })
    await vi.waitFor(() => expect(pidAlive(r3.pid)).toBe(false), { timeout: 5_000 })
    expect(f.store.getInstalled(EXT_ID)).toBeUndefined()
  }, 20_000)

  it('trips the crash-loop breaker on repeated startup crashes, marks the extension failed and recovers after re-enable', async () => {
    const f = await createFixture()
    fixtures.push(f)
    const counter = join(f.root, 'starts.log')

    const broken = zipPackage('1.0.0', makeStartupCrashServer(counter))
    const brokenFile = join(f.root, 'broken.mousse-ext')
    await writeFile(brokenFile, broken.zip)
    const installed = await f.installer.install({ source: 'local', path: brokenFile, approvedAuthority: broken.authority })

    await expect(f.mcp.listTools(SERVER_ID)).rejects.toMatchObject({ code: 'crash_loop' })
    await vi.waitFor(() => expect(f.store.getInstalled(EXT_ID)?.status).toBe('failed'), { timeout: 5_000 })

    const failedRecord = f.store.getInstalled(EXT_ID)!
    expect(failedRecord.failure?.code).toBe('crash_loop')
    expect(f.installer.isGenerationActive(EXT_ID, installed.generation)).toBe(false)

    const countAfterTrip = existsSync(counter) ? readFileSync(counter, 'utf8').trim().split('\n').length : 0
    expect(countAfterTrip).toBe(3)

    // Calling again while failed/tripped must not spawn another process.
    await expect(f.mcp.listTools(SERVER_ID)).rejects.toThrow()
    const countAfterRetry = readFileSync(counter, 'utf8').trim().split('\n').length
    expect(countAfterRetry).toBe(3)

    // Turning a failed extension off transitions cleanly to disabled and clears the failure.
    const disabled = await f.installer.setEnabled({ extensionId: EXT_ID, expectedGeneration: failedRecord.generation, enabled: false })
    expect(disabled.record?.status).toBe('disabled')
    expect(disabled.record?.failure).toBeUndefined()

    // Re-enabling clears failure & crash state; a stale markFailed from the old generation is ignored.
    const reenabled = await f.installer.setEnabled({ extensionId: EXT_ID, expectedGeneration: disabled.generation, enabled: true })
    expect(reenabled.record?.status).toBe('ready')
    expect(await f.installer.markFailed(EXT_ID, installed.generation, { code: 'crash_loop', message: 'stale' })).toBeUndefined()
    expect(f.store.getInstalled(EXT_ID)?.status).toBe('ready')

    // Updating to a healthy version after a failure starts normally.
    const fixed = zipPackage('1.0.1', makeHealthyServer('1.0.1'))
    const fixedFile = join(f.root, 'fixed.mousse-ext')
    await writeFile(fixedFile, fixed.zip)
    await f.installer.install({ source: 'local', path: fixedFile, approvedAuthority: fixed.authority })
    const tools = await f.mcp.listTools(SERVER_ID)
    expect(tools.map((tool) => tool.toolName)).toEqual(['whoami'])
  }, 20_000)

  it('trips the crash-loop breaker when a server connects then crashes repeatedly within the window', async () => {
    const f = await createFixture()
    fixtures.push(f)
    const counter = join(f.root, 'post-starts.log')

    const flaky = zipPackage('1.0.0', makePostStartCrashServer(counter))
    const flakyFile = join(f.root, 'flaky.mousse-ext')
    await writeFile(flakyFile, flaky.zip)
    await f.installer.install({ source: 'local', path: flakyFile, approvedAuthority: flaky.authority })

    // Three connects that each exit immediately after tools/list trip the breaker on the 3rd crash.
    for (let i = 0; i < 3; i += 1) {
      const tools = await f.mcp.listTools(SERVER_ID)
      expect(tools.map((tool) => tool.toolName)).toEqual(['ping_tool'])
      await vi.waitFor(() => expect(f.mcp.getActiveCount()).toBe(0), { timeout: 5_000 })
    }

    await vi.waitFor(() => expect(f.store.getInstalled(EXT_ID)?.status).toBe('failed'), { timeout: 5_000 })
    const count = readFileSync(counter, 'utf8').trim().split('\n').length
    expect(count).toBe(3)
    await expect(f.mcp.listTools(SERVER_ID)).rejects.toThrow()
    expect(readFileSync(counter, 'utf8').trim().split('\n').length).toBe(3)
  }, 20_000)

  it('expires old crashes outside the rolling window instead of tripping on occasional exits', async () => {
    const f = await createFixture()
    fixtures.push(f)
    const counter = join(f.root, 'window-starts.log')

    const flaky = zipPackage('1.0.0', makePostStartCrashServer(counter))
    const flakyFile = join(f.root, 'flaky-window.mousse-ext')
    await writeFile(flakyFile, flaky.zip)
    await f.installer.install({ source: 'local', path: flakyFile, approvedAuthority: flaky.authority })

    for (let i = 0; i < 2; i += 1) {
      await f.mcp.listTools(SERVER_ID)
      await vi.waitFor(() => expect(f.mcp.getActiveCount()).toBe(0), { timeout: 5_000 })
    }
    expect(f.store.getInstalled(EXT_ID)?.status).toBe('ready')

    // Advance past the 60 s crash window: the 3rd exit is the first in the new window, so it does not trip.
    f.nowValue += 61_000
    await f.mcp.listTools(SERVER_ID)
    await vi.waitFor(() => expect(f.mcp.getActiveCount()).toBe(0), { timeout: 5_000 })
    expect(f.store.getInstalled(EXT_ID)?.status).toBe('ready')
    expect(readFileSync(counter, 'utf8').trim().split('\n').length).toBe(3)
  }, 20_000)

  it('re-arms the running generation if persisting markFailed throws', async () => {
    const f = await createFixture()
    fixtures.push(f)
    const v1 = zipPackage('1.0.0', makeHealthyServer('1.0.0'))
    const v1File = join(f.root, 'rearm-v1.mousse-ext')
    await writeFile(v1File, v1.zip)
    const installed = await f.installer.install({ source: 'local', path: v1File, approvedAuthority: v1.authority })

    const publishSpy = vi.spyOn(f.store, 'publishRecord').mockRejectedValueOnce(new Error('disk full'))
    await expect(f.installer.markFailed(EXT_ID, installed.generation, { code: 'crash_loop', message: 'boom' })).rejects.toThrow('disk full')
    publishSpy.mockRestore()

    expect(f.store.getInstalled(EXT_ID)?.status).toBe('ready')
    expect(f.installer.isGenerationActive(EXT_ID, installed.generation)).toBe(true)
  })
})
