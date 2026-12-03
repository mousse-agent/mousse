import { isCuaTool } from '../../../shared/cuaActivity'
import { canonicalToolName } from '../../../shared/toolAliases'
import type { MousseTool, ToolOutcome } from './appTools'
import { refused } from './appTools/refusal'

export const TOOL_SEARCH = 'tool_search'
export const TOOL_CALL = 'tool_call'

// Keep orchestration, request handling, and tools with special activity rendering directly available.
const DIRECT_TOOLS = new Set([
  'thread_create', 'thread_list', 'thread_read', 'thread_send', 'thread_stop', 'thread_wait',
  'message_parent', 'request_answer', 'question_ask', 'question_withdraw', 'permission_ask',
  'secret_request', 'secret_run', 'secret_fetch', 'publish_applet', 'preview_applet', 'use_tool',
  // Even compacted, the browser action schema exceeds the search result budget.
  'browser_act'
])

type DiscoveryTool = Pick<MousseTool, 'name' | 'description' | 'inputSchema' | 'alwaysLoad'>

export function antigravityDirectTool(tool: Pick<MousseTool, 'name' | 'alwaysLoad'>): boolean {
  return tool.alwaysLoad === true || DIRECT_TOOLS.has(tool.name) || isCuaTool(tool.name)
}

export const ANTIGRAVITY_DISCOVERY_TOOLS: DiscoveryTool[] = [
  {
    name: TOOL_SEARCH,
    description: 'Find optional Mousse tools by name or keyword. Returns their argument schemas for tool_call.',
    inputSchema: {
      type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 120 } },
      required: ['query'], additionalProperties: false
    }
  },
  {
    name: TOOL_CALL,
    description: 'Run an optional Mousse tool using the name and arguments from tool_search.',
    inputSchema: {
      type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } },
      required: ['name', 'arguments'], additionalProperties: false
    }
  }
]

export function antigravityInvocation(args: Record<string, unknown>): { name: string; args: Record<string, unknown> } | ToolOutcome {
  const { name, arguments: inner } = args
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_]*$/.test(name) || !inner || typeof inner !== 'object' || Array.isArray(inner))
    return refused('invalid_arguments', 'Pass a tool name from tool_search and an arguments object, or {} for a tool with no arguments.')
  return { name, args: inner as Record<string, unknown> }
}

/** agy keeps about 10 KB of MCP result text inline. Leave room for its result wrapper and return only whole schemas. */
const SEARCH_RESULT_BYTES = 8_000

export function antigravitySearch(query: unknown, tools: readonly DiscoveryTool[]): ToolOutcome {
  if (typeof query !== 'string' || !query.trim() || query.length > 120)
    return refused('invalid_arguments', 'Pass a query between 1 and 120 characters.')
  const normalized = query.trim().toLowerCase()
  const exact = tools.find((tool) => tool.name === canonicalToolName(normalized))
  const keywords = normalized.match(/[a-z0-9]+/g) ?? []
  const matches = exact ? [exact] : tools.map((tool) => ({
    tool,
    score: keywords.reduce((score, keyword) => score + (tool.name.includes(keyword) ? 3 : tool.description.toLowerCase().includes(keyword) ? 1 : 0), 0)
  })).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score).map(({ tool }) => tool)
  const results: string[] = []
  // Account for the result envelope and commas as well as each schema's UTF-8 bytes.
  let bytes = Buffer.byteLength('{"tools":[],"more":false}')
  for (const { name, description, inputSchema } of matches) {
    const row = JSON.stringify({ name, description, inputSchema })
    const size = Buffer.byteLength(row) + (results.length ? 1 : 0)
    if (bytes + size > SEARCH_RESULT_BYTES) continue
    results.push(row)
    bytes += size
  }
  return { text: `{"tools":[${results.join(',')}],"more":${results.length < matches.length}}` }
}
