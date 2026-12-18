/**
 * The MCP relay's catalogue (SPEC §15.5, plan §4.7): last good tools per installation and project
 * scope, a synchronous revision of eligible servers and the listing's names and schemas, a bounded
 * warm-up of a cold scope, background refresh of a stale one, deduped refreshes, and names that
 * resolve for one generation after they change.
 */
import { describe, expect, it, vi } from 'vitest'
import type { McpServerConfig, McpToolDescriptor } from '../../src/shared/integrations'
import { getDefaultSettings } from '../../src/shared/settings'
import { RelayCatalog, relayTurnContext } from '../../src/mms/run/mcp/relay/catalog'
import type { RelayServerTools } from '../../src/mms/run/mcp/relay/types'
import { testServerConfig } from '../fixtures/agent-platform/integrations/helpers'

function tool(server: McpServerConfig, toolName: string, overrides: Partial<McpToolDescriptor> = {}): McpToolDescriptor {
  return {
    id: `${server.installationId}:${toolName}`,
    serverId: server.id,
    serverName: server.name,
    toolName,
    providerName: `mcp__${server.name}__${toolName}__abcd1234`,
    description: `${toolName} on ${server.name}`,
    inputSchema: { type: 'object' },
    installationId: server.installationId,
    configRevision: server.configRevision,
    ...overrides
  }
}

const echo = testServerConfig()
const two = testServerConfig({ id: 'mousse:two', installationId: 'inst-two', name: 'two', configRevision: 'rev2' })

function setup(options: { servers?: McpServerConfig[] } = {}) {
  const settings = getDefaultSettings().integrations.mcp
  settings.enabled = true
  settings.enableForMainAgent = true
  settings.enabledServers = ['inst-echo', 'inst-two']
  const state = {
    servers: options.servers ?? [echo],
    tools: new Map<string, McpToolDescriptor[]>([['inst-echo', [tool(echo, 'say')]], ['inst-two', [tool(two, 'add')]]]),
    failing: new Set<string>(),
    discoveryFails: false,
    /** Holds every listing until released. */
    gate: undefined as Promise<void> | undefined
  }
  const listeners = new Set<() => void>()
  let clock = 1_000
  const manager = {
    listConfiguredServers: vi.fn(async () => {
      if (state.discoveryFails) throw new Error('discovery failed')
      return state.servers
    }),
    getEnabledToolsByServer: vi.fn(async (): Promise<RelayServerTools[]> => {
      await state.gate
      return state.servers.map((server) => ({
        installationId: server.installationId!,
        serverName: server.name,
        configRevision: server.configRevision,
        tools: state.failing.has(server.installationId!) ? [] : state.tools.get(server.installationId!) ?? [],
        ...(state.failing.has(server.installationId!) ? { error: 'unreachable' } : {})
      }))
    }),
    onDiscoveryInvalidated: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
  const catalog = new RelayCatalog({ manager, settings: () => settings, now: () => clock, monotonic: () => clock })
  return {
    catalog, manager, settings, state, listeners,
    advance: (ms: number) => { clock += ms },
    invalidate: () => { for (const listener of listeners) listener() }
  }
}

const names = (catalog: RelayCatalog, projectPath?: string) => catalog.listing(projectPath).map((entry) => entry.name)

describe('RelayCatalog', () => {
  it('keeps each project scope apart', async () => {
    const { catalog, state } = setup()
    await catalog.refresh('/p1')
    state.servers = [two]
    await catalog.refresh('/p2')
    expect(names(catalog, '/p1')).toEqual(['echo__say'])
    expect(names(catalog, '/p2')).toEqual(['two__add'])
    expect(catalog.listing()).toEqual([])
    expect(catalog.revision('/p1')).not.toBe(catalog.revision('/p2'))
  })

  it('the revision follows names, schemas and server settings, never descriptions', async () => {
    const { catalog, state } = setup()
    await catalog.refresh()
    const base = catalog.revision()
    state.tools.set('inst-echo', [tool(echo, 'say', { description: 'reworded' })])
    await catalog.refresh()
    expect(catalog.revision()).toBe(base)
    state.tools.set('inst-echo', [tool(echo, 'say', { inputSchema: { type: 'object', properties: { x: { type: 'string' } } } })])
    await catalog.refresh()
    const schema = catalog.revision()
    expect(schema).not.toBe(base)
    state.servers = [{ ...echo, deniedTools: ['other'] }]
    await catalog.refresh()
    const denied = catalog.revision()
    expect(denied).not.toBe(schema)
    state.servers = [{ ...echo, deniedTools: ['other'], configRevision: 'rev9' }]
    await catalog.refresh()
    expect(catalog.revision()).not.toBe(denied)
  })

  it('a renamed tool still resolves by its old name for one generation', async () => {
    const { catalog, state } = setup()
    await catalog.refresh()
    state.tools.set('inst-echo', [tool(echo, 'speak')])
    await catalog.refresh()
    expect(names(catalog)).toEqual(['echo__speak'])
    expect(catalog.resolve(undefined, 'echo__say')?.toolName).toBe('say')
    // An unchanged refresh keeps the previous generation.
    await catalog.refresh()
    expect(catalog.resolve(undefined, 'echo__say')?.toolName).toBe('say')
    state.tools.set('inst-echo', [tool(echo, 'shout')])
    await catalog.refresh()
    expect(catalog.resolve(undefined, 'echo__say')).toBeUndefined()
    expect(catalog.resolve(undefined, 'echo__speak')?.toolName).toBe('speak')
  })
})

describe('relayTurnContext (completeAppTurn)', () => {
  it('is absent for a bot or definition turn, without a catalogue, or with the relay off everywhere', async () => {
    const { catalog, settings, manager } = setup()
    expect(await relayTurnContext(catalog, settings, { bot: {} as never })).toBeUndefined()
    expect(await relayTurnContext(catalog, settings, { definition: {} as never })).toBeUndefined()
    expect(await relayTurnContext(undefined, settings, {})).toBeUndefined()
    settings.enabled = false
    expect(await relayTurnContext(catalog, settings, {})).toBeUndefined()
    expect(manager.getEnabledToolsByServer).not.toHaveBeenCalled()
  })
})
