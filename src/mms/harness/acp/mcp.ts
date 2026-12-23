import { createHash } from 'node:crypto'
import type { McpServer } from '@agentclientprotocol/sdk'
import {
  DEFAULT_ACP_MCP_SERVER_NAMES,
  MOUSSE_MCP_SERVER_NAME,
  MOUSSE_RELAY_SERVER_NAME,
  type AcpMcpServerNames
} from '../../../shared/harness/mcpNames'
import { acpMcpServers } from '../../run/mcp/attachment'
import type { McpAttachment } from '../../run/mcp/MousseMcpServer'

export { DEFAULT_ACP_MCP_SERVER_NAMES, type AcpMcpServerNames }

/**
 * Stable per-thread MCP server names for Antigravity (`agy`), matching OpenCode's 12-hex SHA-256 suffix.
 * agy 1.6.1 adds an unstable 8-hex suffix when two sessions share a process with bare names, and overwrites
 * `.json` schema files across processes.
 */
export function antigravityMcpServerNames(threadId: string): AcpMcpServerNames {
  const suffix = createHash('sha256').update(threadId).digest('hex').slice(0, 12)
  return {
    mousse: `${MOUSSE_MCP_SERVER_NAME}_${suffix}`,
    relay: `${MOUSSE_RELAY_SERVER_NAME}_${suffix}`
  }
}

/**
 * The Mousse MCP server in an ACP session (SPEC §15.2): HTTP with a bearer header when the agent
 * advertised `mcpCapabilities.http`, else the `mousse-cli engine mcp-stdio` bridge; and the MCP relay
 * beside it when the turn attaches it.
 */
export function sessionMcpServers(
  mcp: McpAttachment | null | undefined,
  options: { http: boolean; names?: AcpMcpServerNames }
): McpServer[] {
  return acpMcpServers(mcp, { http: options.http, names: options.names }) as McpServer[]
}
