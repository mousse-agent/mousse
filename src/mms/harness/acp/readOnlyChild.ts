import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk'
import { isToolAlias, toolVariant } from '../../../shared/toolAliases'
import { acpMcpToolOf, type AcpMcpServerNames } from '../../../shared/harness/mcpNames'
import { READ_ONLY_MOUSSE_TOOLS } from '../../run/mcp/attachment'
import { AGY_MCP_CALL_TOOL, agyMcpCallOf } from './botApprovals'
import type { ClassifiedOption, ClassifyOption } from './permissions'

/**
 * A read-only subagent on an ACP agent that asks Mousse before it changes anything (Antigravity, `toolControl:
 * 'approval_only'`): its turn's permission requests are answered here, before the thread's permission mode or anyone is
 * asked, so Full access cannot widen it. It gets what a read-only Claude Code subagent gets (`claudeChildToolDenial`): reads, searches,
 * thinking, web fetches and searches, and Mousse's read-only tools. Everything else is refused: edits, deletes, moves,
 * commands, tools of other MCP servers (the relay included: Mousse cannot tell which of their tools write), and any call
 * it cannot name. Client file writes are refused where they arrive (`AcpSessions`). Mousse's MCP server also refuses a
 * read-only child its writing tools by itself (`ToolRegistry`).
 */

/** The ACP tool kinds that only read. */
const READ_ONLY_KINDS: ReadonlySet<string> = new Set(['read', 'search', 'think', 'fetch'])

/** The arguments of a Mousse tool call: agy's call carries them in `Arguments`, as an object or as JSON text. */
function callArguments(rawInput: unknown, enveloped: boolean): Record<string, unknown> {
  const record = (value: unknown) => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {})
  if (!enveloped) return record(rawInput)
  const inner = record(rawInput).Arguments
  if (typeof inner !== 'string') return record(inner)
  try {
    return record(JSON.parse(inner))
  } catch {
    return {}
  }
}

/** Whether a call of Mousse's own tool `tool` only reads, as a read-only Claude Code subagent's is judged. */
export function mousseToolReadsOnly(tool: string, args: Record<string, unknown>): boolean {
  return !isToolAlias(tool) && READ_ONLY_MOUSSE_TOOLS.has(toolVariant(tool, args, 'thread') ?? tool)
}

/**
 * The answer to one permission request of a read-only subagent's turn: allow once, or reject once (cancelled when the
 * agent offers no once-only option). `toolName`: the tool's name when the request names it by id alone.
 * `onRefused` gets why, for the agent to be told.
 */
export function answerReadOnlyChildPermission(
  request: RequestPermissionRequest,
  classify: ClassifyOption,
  context: { mcpServerNames?: AcpMcpServerNames; toolName?: string; onRefused(reason: string): void }
): RequestPermissionResponse {
  const shown = request.options
    .map(classify)
    .filter((option): option is ClassifiedOption => option !== null && option.scope === 'once')
  const pick = (kind: 'allow_once' | 'reject_once'): RequestPermissionResponse => {
    const option = shown.find((entry) => entry.kind === kind)
    return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : { outcome: { outcome: 'cancelled' } }
  }
  const refuse = (reason: string) => {
    context.onRefused(reason)
    return pick('reject_once')
  }
  const call = request.toolCall
  const name = call.name ?? context.toolName
  const serverNames = context.mcpServerNames
  // A Mousse tool on this session's exact attached server, whatever kind the agent reports for it (agy gives its MCP call the kind of a command).
  const enveloped = serverNames ? agyMcpCallOf(name, call.rawInput, serverNames) : undefined
  const served = enveloped ?? (serverNames && name ? acpMcpToolOf(name, serverNames) : undefined)
  if (served) {
    if (served.server !== 'mousse') return refuse('This subagent is read-only; tools from other MCP servers are not available to it.')
    return mousseToolReadsOnly(served.tool, callArguments(call.rawInput, Boolean(enveloped)))
      ? pick('allow_once')
      : refuse('This subagent is read-only; this Mousse tool can change threads or the workspace.')
  }
  // Any other MCP tool, whatever kind it reports (`mcp_<server>_<tool>`, `mcp__<server>__<tool>`): Mousse cannot tell
  // which of another server's tools write, so a read-only Claude Code subagent is refused them too.
  if (name === AGY_MCP_CALL_TOOL || name?.startsWith('mcp_')) return refuse('This subagent is read-only; tools from other MCP servers are not available to it.')
  if (call.kind && READ_ONLY_KINDS.has(call.kind)) return pick('allow_once')
  return refuse('This subagent is read-only; edits and shell commands are disabled.')
}
