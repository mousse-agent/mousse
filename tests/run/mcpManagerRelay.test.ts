import { describe, expect, it, vi } from 'vitest'
import { testProfileContext } from '../fixtures/agent-platform/integrations/helpers'
import type { McpServerConfig } from '../../src/shared/integrations'
import { McpManager, type InjectedMcpClient, type McpClientFactory } from '../../src/mms/integrations/mcp/McpManager'
import { settingsStore, testServerConfig } from '../fixtures/agent-platform/integrations/helpers'
import { RelayHandler } from '../../src/mms/run/mcp/relay/handler'
import type { RelayCatalog } from '../../src/mms/run/mcp/relay/catalog'
import type { RelayTool } from '../../src/mms/run/mcp/relay/names'
import type { McpCallRequest } from '../../src/mms/run/mcp/appTools/registry'
import type { AppToolTurn } from '../../src/mms/run/mcp/appTools/types'
import type { PermissionMode } from '../../src/shared/permissionMode'
import { appTurn } from './appToolsFixture'

// The McpManager hardening the MCP relay relies on (plan §4.9): stable tool names, reconnecting a
// closed client, per-call timeouts, a restart only when no other call runs, per-server listing.

type Tools = Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>

const two = testServerConfig({ id: 'mousse:two', installationId: 'inst-two', name: 'two' })

/** A factory whose clients list `tools[server]` and call through `callTool`, remembering every client. */
function clientFactory(options: {
  tools?: (server: McpServerConfig) => Promise<Tools> | Tools
  callTool?: InjectedMcpClient['callTool']
} = {}) {
  const clients: InjectedMcpClient[] = []
  const factory: McpClientFactory = {
    async connect(server) {
      const client: InjectedMcpClient = {
        listTools: async () => ({ tools: await (options.tools?.(server) ?? [{ name: 'echo', inputSchema: { type: 'object' } }]) }),
        callTool: options.callTool ?? (async () => ({ content: [{ type: 'text', text: 'ok' }] })),
        close: async () => {}
      }
      clients.push(client)
      return client
    }
  }
  return { factory, clients }
}

function manager(factory: McpClientFactory, servers: McpServerConfig[] = [testServerConfig()]) {
  const store = settingsStore((settings) => {
    settings.integrations.mcp.enabled = true
    settings.integrations.mcp.enableForMainAgent = true
    settings.integrations.mcp.enabledServers = servers.map((server) => server.installationId!)
  })
  return new McpManager({ context: testProfileContext(), discover: async () => ({ servers, sources: [], diagnostics: [] }) }, store as never, async () => {}, { clientFactory: factory })
}

describe('McpManager for the MCP relay', () => {
  it('keeps a tool\'s provider name across listings, and drops a tool the server stopped listing', async () => {
    let tools: Tools = [{ name: 'echo' }, { name: 'gone' }]
    const { factory } = clientFactory({ tools: () => tools })
    const mcp = manager(factory)
    const first = await mcp.getEnabledTools()
    const echo = first.find((tool) => tool.toolName === 'echo')!.providerName
    const gone = first.find((tool) => tool.toolName === 'gone')!.providerName
    for (let i = 0; i < 3; i++) await mcp.getEnabledTools()
    tools = [{ name: 'echo' }]
    const again = await mcp.getEnabledTools()
    expect(again.map((tool) => tool.providerName)).toEqual([echo])
    expect(echo).not.toMatch(/_\d+$/)
    expect(mcp.lookupTool(echo)?.toolName).toBe('echo')
    expect(mcp.lookupTool(gone)).toBeUndefined()
  })

  it('two tools of one server whose names sanitize alike keep distinct, stable names', async () => {
    const { factory } = clientFactory({ tools: () => [{ name: 'a-b' }, { name: 'a_b' }] })
    const mcp = manager(factory)
    const names = (await mcp.getEnabledTools()).map((tool) => tool.providerName)
    expect(new Set(names).size).toBe(2)
    expect((await mcp.getEnabledTools()).map((tool) => tool.providerName)).toEqual(names)
  })

  it('a client that closed on its own is dropped, and the next call connects again', async () => {
    const { factory, clients } = clientFactory()
    const mcp = manager(factory)
    const [tool] = await mcp.getEnabledTools()
    expect(clients).toHaveLength(1)
    await mcp.callTool(tool!.providerName, {})
    expect(clients).toHaveLength(1)
    // The server went away: its client closed without Mousse asking.
    await clients[0]!.close()
    await vi.waitFor(() => expect(mcp.getActiveCount()).toBe(0))
    const result = await mcp.callTool(tool!.providerName, {})
    expect(result.isError).toBeFalsy()
    expect(clients).toHaveLength(2)
  })

  it('a timed-out call restarts its stdio server only when it no longer answers a ping, and no other call runs on it', async () => {
    const { factory, clients } = clientFactory({ callTool: async () => new Promise(() => {}) })
    const mcp = manager(factory)
    const [tool] = await mcp.getEnabledTools()
    // The injected client stands in for a stdio server Mousse owns, and it no longer answers a ping.
    for (const connection of (mcp as unknown as { connections: Map<string, { ownedStdio: boolean }> }).connections.values()) connection.ownedStdio = true
    const close = vi.spyOn(clients[0]!, 'close')
    const short = mcp.callTool(tool!.providerName, {}, undefined, undefined, undefined, undefined, { timeoutMs: 20 })
    const long = mcp.callTool(tool!.providerName, {}, undefined, undefined, undefined, undefined, { timeoutMs: 120 })
    await expect(short).rejects.toThrow(/Timed out/)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(close).not.toHaveBeenCalled()
    await expect(long).rejects.toThrow(/Timed out/)
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1))
  })

  it('a timed-out call leaves a stdio server that still answers a ping running', async () => {
    const { factory, clients } = clientFactory({ callTool: async () => new Promise(() => {}) })
    const mcp = manager(factory)
    const [tool] = await mcp.getEnabledTools()
    for (const connection of (mcp as unknown as { connections: Map<string, { ownedStdio: boolean }> }).connections.values()) connection.ownedStdio = true
    const ping = vi.fn(async () => ({}))
    clients[0]!.ping = ping
    const close = vi.spyOn(clients[0]!, 'close')
    await expect(mcp.callTool(tool!.providerName, {}, undefined, undefined, undefined, undefined, { timeoutMs: 20 })).rejects.toThrow(/Timed out/)
    await vi.waitFor(() => expect(ping).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(mcp.snapshotOwnedWork()['mcp-ping'] ?? 0).toBe(0))
    expect(close).not.toHaveBeenCalled()
  })
})

it('refuses a pinned schema that changed before dispatch', async () => {
  const callTool = vi.fn(async () => ({ content: [] }))
  const { factory } = clientFactory({ callTool })
  const mcp = manager(factory)
  const tool = (await mcp.getEnabledTools())[0]!
  await expect(mcp.callTool(tool.providerName, {}, undefined, undefined, undefined, {
    installationId: tool.installationId!, configRevision: tool.configRevision!, toolName: tool.toolName,
    schemaDigest: 'a-different-schema'
  })).rejects.toMatchObject({ code: 'stale_revision' })
  expect(callTool).not.toHaveBeenCalled()
  await mcp.shutdown()
})

it('checks the bot binding synchronously after the last asynchronous authorization read', async () => {
  const callTool = vi.fn(async () => ({ content: [] }))
  const { factory } = clientFactory({ callTool })
  const mcp = manager(factory)
  const tool = (await mcp.getEnabledTools())[0]!
  let stillGranted = true
  const original = mcp.isToolCallAllowed.bind(mcp)
  let reads = 0
  vi.spyOn(mcp, 'isToolCallAllowed').mockImplementation(async (...args) => {
    const allowed = await original(...args)
    if (++reads === 2) stillGranted = false
    return allowed
  })
  await expect(mcp.callTool(tool.providerName, {}, undefined, undefined, undefined, {
    installationId: tool.installationId!, configRevision: tool.configRevision!, toolName: tool.toolName,
    assertDispatchActive: () => { if (!stillGranted) throw new Error('grant changed') }
  })).rejects.toThrow('grant changed')
  expect(callTool).not.toHaveBeenCalled()
  await mcp.shutdown()
})

it.each([false, true])('tracks certainty at the actual transport boundary, dispatched=%s', async dispatched => {
  const callTool = vi.fn(async () => { throw new Error('connection dropped') })
  const { factory } = clientFactory({ callTool })
  const mcp = manager(factory)
  const tool = (await mcp.getEnabledTools())[0]!
  const error = await mcp.callTool(tool.providerName, {}, undefined, undefined, undefined, {
    installationId: tool.installationId!, configRevision: tool.configRevision!, toolName: tool.toolName,
    assertDispatchActive: () => { if (!dispatched) throw new Error('binding changed') }
  }, { trackDispatch: true }).catch(error => error as { mcpNotDispatched?: boolean })
  expect(error.mcpNotDispatched).toBe(dispatched ? undefined : true)
  expect(callTool).toHaveBeenCalledTimes(dispatched ? 1 : 0)
  await mcp.shutdown()
})

it('re-lists hints on tools/list_changed before publishing discovery changes', async () => {
  let changed: (() => Promise<void>) | undefined
  let readOnlyHint: boolean | undefined = true
  const mcp = manager({ connect: async () => ({
    listTools: async () => ({ tools: [{ name: 'get_items', inputSchema: { type: 'object' }, annotations: { readOnlyHint } }] }),
    callTool: async () => ({}), close: async () => {},
    onToolsChanged: (listener: () => Promise<void>) => { changed = listener }
  }) })
  try {
    const [tool] = await mcp.getEnabledTools()
    expect(tool!.readOnlyHint).toBe(true)
    readOnlyHint = undefined
    await changed?.()
    expect(mcp.lookupTool(tool!.providerName)?.readOnlyHint).toBeUndefined()
  } finally { await mcp.shutdown() }
})

it('re-lists again when a hint changes during an in-flight notification listing', async () => {
  let notify: (() => Promise<void>) | undefined, release!: () => void
  let hint: boolean | undefined = true, reads = 0
  const gate = new Promise<void>(resolve => { release = resolve })
  const mcp = manager({ connect: async () => ({
    onToolsChanged: listener => { notify = listener },
    listTools: async () => { const readOnlyHint = hint; if (++reads === 2) await gate; return { tools: [{ name: 'send', inputSchema: {}, annotations: { readOnlyHint } }] } },
    callTool: async () => ({}), close: async () => {}
  }) })
  try {
    const [tool] = await mcp.getEnabledTools()
    const first = notify!()
    await vi.waitFor(() => expect(reads).toBe(2))
    hint = undefined
    const second = notify!()
    release(); await Promise.all([first, second])
    expect(mcp.lookupTool(tool!.providerName)?.readOnlyHint).toBeUndefined()
  } finally { release(); await mcp.shutdown() }
})

it('a delete stops a queued list_changed pass from reconnecting', async () => {
  let notify!: () => Promise<void>, release!: () => void, reads = 0, connects = 0
  const gate = new Promise<void>(resolve => { release = resolve })
  const servers = [testServerConfig()]
  const mcp = manager({ connect: async () => {
    connects++
    return { onToolsChanged: listener => { notify = listener }, listTools: async () => {
      if (++reads === 2) await gate
      return { tools: [{ name: 'echo', inputSchema: {} }] }
    }, callTool: async () => ({}), close: async () => {} }
  } }, servers)
  try {
    await mcp.getEnabledTools()
    const first = notify(); await vi.waitFor(() => expect(reads).toBe(2))
    const second = notify(); servers.splice(0)
    await mcp.restartServer('inst-echo'); release(); await Promise.all([first, second])
    expect(connects).toBe(1); expect(mcp.getActiveCount()).toBe(0)
  } finally { release(); await mcp.shutdown() }
})

describe('a relayed call through the real manager after its connection went away', () => {
  // The server's connection went away after it was listed, so the call connects again.
  it.each([
    ['approved after asking: it reaches the server', 'accept_edits'],
    ['unasked (Full access): it reaches the server', 'full']
  ] as const)('%s', async (_name, mode: PermissionMode) => {
    const callTool = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'said' }] }))
    const { factory, clients } = clientFactory({ callTool })
    const mcp = manager(factory)
    const [tool] = await mcp.getEnabledTools()
    await clients[0]!.close()
    await vi.waitFor(() => expect(mcp.getActiveCount()).toBe(0))
    const relayed: RelayTool = { name: 'echo__say', description: 'echo', inputSchema: { type: 'object' }, installationId: tool!.installationId!, serverName: 'echo', toolName: tool!.toolName, providerName: tool!.providerName, configRevision: tool!.configRevision ?? '' }
    const turn = { ...appTurn({ threadId: 't1', runId: 'r1' }), turnToken: 'tt' } as AppToolTurn
    const askApproval = vi.fn(async () => ({ permission: 'allow' }))
    const handler = new RelayHandler({
      catalog: { listing: () => [relayed], resolve: () => relayed } as unknown as RelayCatalog,
      manager: mcp,
      registry: {
        admit: async () => ({ threadId: 't1', active: 'r1', turn, args: {}, caller: { threadId: 't1', runId: 'r1', provider: 'codex', accessLevel: 'lineage' as const }, boundToken: 'tt' })
      },
      projectPathFor: () => undefined,
      permissionModeFor: () => mode,
      askApproval: askApproval as never
    })
    const request: McpCallRequest = {
      credential: { threadId: 't1', runId: 'r1', provider: 'codex', accessLevel: 'lineage', binding: 'per_call', relay: { approvals: 'mousse' }, current: () => true },
      toolCallId: 'mcp:c1',
      signal: new AbortController().signal
    }
    const call = handler.call(relayed.name, { _mousse_turn: 'tt' }, request)
    expect(await call).toEqual({ text: 'said' })
    expect(clients).toHaveLength(2)
    expect(askApproval).toHaveBeenCalledTimes(mode === 'full' ? 0 : 1)
    expect(callTool).toHaveBeenCalledTimes(1)
    await mcp.shutdown()
  })
})
