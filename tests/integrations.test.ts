import { join } from 'path'
import { tmpdir } from 'os'
import { describe, expect, it } from 'vitest'
import {
  parseCodexMcpServersToml,
  parseMcpServersObject,
  redactMcpServerConfig
} from '../src/mms/integrations/mcp/McpRegistry'
import type { McpConfigPathDescriptor } from '../src/mms/data/paths'

describe('MCP config parsing', () => {
  it('parses and redacts Cursor-compatible stdio config', () => {
    const descriptor = testDescriptor('cursor-project', 'cursor-json')
    const [server] = parseMcpServersObject(
      {
        mcpServers: {
          github: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
            env: {
              GITHUB_TOKEN: 'secret',
              SAFE_REF: '${env:GITHUB_TOKEN}'
            }
          }
        }
      },
      descriptor
    )

    expect(server.name).toBe('github')
    expect(server.status).toBe('missing-env')
    expect(server.missingEnvVars).toContain('GITHUB_TOKEN')
    expect(redactMcpServerConfig(server).env).toEqual({
      GITHUB_TOKEN: '[redacted]',
      SAFE_REF: '${env:GITHUB_TOKEN}'
    })
  })

  it('parses Codex TOML MCP server tables', () => {
    const servers = parseCodexMcpServersToml(`
[mcp_servers.echo]
command = "node"
args = ["server.js"]
env = { TOKEN = "\${MOUSSE_TEST_MISSING_ENV}" }
`)

    expect(servers.echo.command).toBe('node')
    expect(servers.echo.args).toEqual(['server.js'])
    expect(servers.echo.env).toEqual({ TOKEN: '${MOUSSE_TEST_MISSING_ENV}' })
  })
})

function testDescriptor(
  source: McpConfigPathDescriptor['source'],
  format: McpConfigPathDescriptor['format']
): McpConfigPathDescriptor {
  return {
    source,
    scope: source.endsWith('global') ? 'global' : 'project',
    path: join(tmpdir(), 'mcp.json'),
    format
  }
}
