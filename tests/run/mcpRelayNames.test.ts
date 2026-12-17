/**
 * Relayed tool names and listing (SPEC §15.5): `<server>__<tool>` within 45 characters, sorted,
 * collisions and long names hashed deterministically, unusable tools dropped with a reason, at most
 * 128 tools, provenance on every description, and a digest of names and schemas only.
 */
import { describe, expect, it } from 'vitest'
import type { McpToolDescriptor } from '../../src/shared/integrations'
import { allocateRelayTools, RELAY_MAX_SCHEMA_BYTES, RELAY_NAME_BUDGET, RELAY_SEPARATOR } from '../../src/mms/run/mcp/relay/names'

const OBJECT = { type: 'object', properties: { q: { type: 'string' } } }

function tool(serverName: string, toolName: string, overrides: Partial<McpToolDescriptor> = {}): McpToolDescriptor {
  const installationId = overrides.installationId ?? `inst-${serverName}`
  return {
    id: `${installationId}:${toolName}`,
    serverId: `srv-${serverName}`,
    serverName,
    toolName,
    providerName: `mcp__${serverName}__${toolName}__abcd1234`,
    description: `${toolName} on ${serverName}`,
    inputSchema: OBJECT,
    installationId,
    configRevision: `rev-${serverName}`,
    ...overrides
  }
}

describe('relay names', () => {
  it('names tools <server>__<tool>, sorted by server then tool, and keeps what they resolve to', () => {
    const { tools, dropped } = allocateRelayTools([tool('linear', 'search'), tool('github', 'create_issue'), tool('github', 'add-comment')])
    expect(dropped).toEqual([])
    expect(tools.map((relayed) => relayed.name)).toEqual(['github__add_comment', 'github__create_issue', 'linear__search'])
    expect(tools[0]).toEqual({
      name: 'github__add_comment',
      description: '[MCP server "github"] add-comment on github',
      inputSchema: OBJECT,
      installationId: 'inst-github',
      serverName: 'github',
      toolName: 'add-comment',
      providerName: 'mcp__github__add-comment__abcd1234',
      configRevision: 'rev-github'
    })
  })

  it('never puts the separator inside a part', () => {
    const { tools } = allocateRelayTools([tool('my__server', 'do__it'), tool('__x__', '--y--')])
    for (const relayed of tools) {
      expect(relayed.name.split(RELAY_SEPARATOR), relayed.name).toHaveLength(2)
      expect(relayed.name).toMatch(/^[A-Za-z0-9]+(_[A-Za-z0-9]+)*__[A-Za-z0-9]+(_[A-Za-z0-9]+)*$/)
    }
    // Sorted by the server's own name: `__x__` before `my__server`.
    expect(tools.map((relayed) => relayed.name)).toEqual(['x__y', 'my_server__do_it'])
  })

  it('gives two installations with the same server part each a hash of their installation', () => {
    const { tools } = allocateRelayTools([
      tool('github', 'search', { installationId: 'inst-a' }),
      tool('git-hub', 'search', { installationId: 'inst-b' }),
      tool('git_hub', 'search', { installationId: 'inst-c' }),
      tool('linear', 'search')
    ])
    const names = tools.map((relayed) => relayed.name)
    expect(new Set(names).size).toBe(4)
    // `github` is its own part; `git-hub` and `git_hub` both sanitize to `git_hub`.
    expect(names).toContain('github__search')
    expect(names).toContain('linear__search')
    const hashed = names.filter((name) => name.startsWith('git_hub'))
    expect(hashed).toHaveLength(2)
    for (const name of hashed) expect(name).toMatch(/^git_hub_[0-9a-f]{6}__search$/)
    // The same installations get the same names whatever order they are listed in.
    const again = allocateRelayTools([tool('git_hub', 'search', { installationId: 'inst-c' }), tool('git-hub', 'search', { installationId: 'inst-b' })])
    expect(again.tools.map((relayed) => relayed.name).sort()).toEqual([...hashed].sort())
  })

  it('keeps long names within the budget, deterministic and distinct', () => {
    const longTool = 'get_the_very_long_named_resource_from_the_remote_service'
    const input = [
      tool('short', longTool),
      tool('short', `${longTool}_v2`),
      tool('an_extraordinarily_long_server_name_for_testing', 'search')
    ]
    const first = allocateRelayTools(input).tools
    const second = allocateRelayTools([...input].reverse()).tools
    expect(second).toEqual(first)
    const names = first.map((relayed) => relayed.name)
    expect(new Set(names).size).toBe(3)
    for (const name of names) {
      expect(name.length, name).toBeLessThanOrEqual(RELAY_NAME_BUDGET)
      expect(name.split(RELAY_SEPARATOR), name).toHaveLength(2)
    }
    // A server part over 24 characters is cut and keeps a hash of its installation.
    expect(names.find((name) => name.startsWith('an_'))).toMatch(/^an_extraordinaril_[0-9a-f]{6}__search$/)
    expect(names.filter((name) => name.startsWith('short__')).every((name) => /_[0-9a-f]{6}$/.test(name))).toBe(true)
  })

  it('drops tools with a schema error, an oversized schema or a duplicate, with the reason', () => {
    const big = { type: 'object', properties: { blob: { type: 'string', description: 'x'.repeat(RELAY_MAX_SCHEMA_BYTES) } } }
    const { tools, dropped } = allocateRelayTools([
      tool('s', 'ok'),
      tool('s', 'broken', { schemaError: 'bad $ref' }),
      tool('s', 'huge', { inputSchema: big }),
      tool('s', 'ok', { id: 'dup' })
    ])
    expect(tools.map((relayed) => relayed.name)).toEqual(['s__ok'])
    expect(dropped.map((entry) => entry.id).sort()).toEqual(['dup', 'inst-s:broken', 'inst-s:huge'].sort())
    for (const entry of dropped) expect(entry.reason).toBeTruthy()
  })

  it('gives a tool without an object schema an open object schema', () => {
    const { tools } = allocateRelayTools([tool('s', 'a', { inputSchema: undefined }), tool('s', 'b', { inputSchema: { type: 'string' } })])
    for (const relayed of tools) expect(relayed.inputSchema).toEqual({ type: 'object', additionalProperties: true })
  })
})
