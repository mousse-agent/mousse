import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk'
import type { BotAuthority } from '../../../shared/bots/personal/authority'
import { checkMessage } from '../../../shared/bots/personal/walls'
import { BOT_COMMAND_RUN_LINE, botSandboxOsName, botSandboxRefusal } from '../../../shared/bots/personal/sandbox'
import type { NativeToolTable, NeutralTool } from '../../../shared/harness/tools'
import { PATH_ARGUMENTS } from '../../bots/authority/botAuthority'
import { acpMcpToolOf, type AcpMcpServerNames } from '../../../shared/harness/mcpNames'
import type { McpAttachment } from '../../run/mcp/MousseMcpServer'
import type { ClassifiedOption, ClassifyOption } from './permissions'

/** The ACP tool kinds for each neutral tool, for a bot policy's allowlist. */
export const ACP_NATIVE_TOOLS: NativeToolTable = Object.freeze({
  read: ['read'],
  list: ['read'],
  search: ['search'],
  edit: ['edit', 'delete', 'move'],
  write: ['edit'],
  shell: ['execute'],
  web_fetch: ['fetch'],
  web_search: ['fetch']
})

/** The neutral tool an ACP tool kind is checked as; undefined for a kind that names no checkable tool. */
function neutralOf(kind: string | null | undefined): NeutralTool | undefined {
  switch (kind) {
    case 'read': return 'read'
    case 'search': return 'search'
    case 'edit':
    case 'delete':
    case 'move': return 'edit'
    case 'execute': return 'shell'
    case 'fetch': return 'web_fetch'
    default: return undefined
  }
}

/** The file arguments Antigravity sends when it doesn't include ACP locations. */
const AGY_PATH_ARGUMENTS = [...PATH_ARGUMENTS, 'TargetFile', 'AbsolutePath', 'FilePath', 'SearchPath', 'DirectoryPath', 'SourcePath', 'DestinationPath']

/** The one tool Antigravity (`agy`) runs every MCP call through, with the server and tool in its arguments. */
export const AGY_MCP_CALL_TOOL = 'call_mcp_tool'

/**
 * The server Mousse serves and the tool there that Antigravity's MCP call names (`call_mcp_tool` with `ServerName`,
 * `ToolName` and `Arguments`), or undefined for any other call. agy gives that call the kind of a command, so it is read
 * before the kind: checked as a command, a chat turn (which never runs one) was refused every Mousse tool with the words
 * that send it to `thread_create`, itself one of them. Only a call the runtime names `call_mcp_tool` (in the request or
 * its tool call) is one: arguments alone never are, so an unnamed command that carries them is still a command. Matches
 * only the exact `serverNames` attached to the session, never bare names when scoped or arbitrary suffixes. Tool names
 * follow `acpMcpToolOf`: snake case on Mousse's server, the relay's own spelling there. The name is only well formed
 * here; the server refuses a tool it does not have, or one the bot's grant does not hold.
 */
export function agyMcpCallOf(
  name: string | undefined,
  input: unknown,
  serverNames: AcpMcpServerNames
): { server: 'mousse' | 'relay'; tool: string } | undefined {
  if (name !== AGY_MCP_CALL_TOOL) return undefined
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const { ServerName: server, ToolName: tool } = input as Record<string, unknown>
  if (typeof tool !== 'string') return undefined
  if (server === serverNames.mousse && /^[a-z][a-z0-9_]*$/.test(tool)) return { server: 'mousse', tool }
  if (server === serverNames.relay && /^[A-Za-z0-9_]+$/.test(tool)) return { server: 'relay', tool }
  return undefined
}

/**
 * Answer only once, and route calls on the attached Mousse servers to their own grant checks. A command (`execute`) runs
 * only with the bot's sandbox off: Antigravity has no command sandbox, so with it on Mousse's runner runs the bot's
 * commands (`command_run`), or, where that can't start, the command is refused with the words the owner's card has.
 */
export function answerBotPermission(
  bot: Pick<BotAuthority, 'check' | 'sandbox'>,
  request: RequestPermissionRequest,
  classify: ClassifyOption,
  context: { cwd: string; mcp?: McpAttachment | null; mcpServerNames?: AcpMcpServerNames; toolName?: string; onRefused(reason: string): void }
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
  // A call on an attached Mousse server is checked there, against the bot's grant, whatever kind agy reports for it.
  const name = call.name ?? context.toolName
  const serverNames = context.mcp && context.mcpServerNames ? context.mcpServerNames : undefined
  const enveloped = serverNames ? agyMcpCallOf(name, call.rawInput, serverNames) : undefined
  if (enveloped && context.mcp && (enveloped.server === 'mousse' || context.mcp.relay)) return pick('allow_once')
  if (name === AGY_MCP_CALL_TOOL) return refuse('Mousse could not match this request to a tool the bot can use.')
  const kind = call.kind
  const tool = neutralOf(kind)
  if (!kind || !tool) {
    if (kind === 'think') return pick('allow_once')
    const mcp = serverNames ? acpMcpToolOf(name ?? '', serverNames) : undefined
    if (mcp && context.mcp && (mcp.server === 'mousse' || context.mcp.relay)) return pick('allow_once')
    return refuse('Mousse could not match this request to a tool the bot can use.')
  }
  const input = call.rawInput
  const args = typeof input === 'object' && input !== null && !Array.isArray(input) ? input as Record<string, unknown> : {}
  const paths = new Set([
    ...(call.locations ?? []).map((location) => location.path),
    ...AGY_PATH_ARGUMENTS.map((key) => args[key])
  ].filter((path): path is string => typeof path === 'string' && path.length > 0))
  const minimumPaths = kind === 'move' ? 2 : (kind === 'read' || kind === 'edit' || kind === 'delete') ? 1 : 0
  if (paths.size < minimumPaths) return refuse('Antigravity did not provide the paths for this request.')
  for (const path of paths.size ? paths : [undefined]) {
    const check = bot.check({
      kind: 'builtin',
      tool: kind === 'edit' && path && !existsSync(resolve(context.cwd, path)) ? 'write' : tool,
      nativeName: kind,
      args: path ? { ...args, path } : args
    })
    if (!check.ok) return refuse(checkMessage(check))
  }
  if (kind === 'execute' && bot.sandbox.policy.kind !== 'open') {
    const { policy, computer } = bot.sandbox
    if (policy.kind === 'held' && policy.runner) return refuse(BOT_COMMAND_RUN_LINE)
    return refuse(botSandboxRefusal(policy.kind === 'unavailable' ? policy : { reason: 'unsupported_os', provider: 'Antigravity', os: botSandboxOsName(process.platform), repair: 'none' }, computer))
  }
  return pick('allow_once')
}

/** A client file request in a bot's turn: an error with the reason when the bot's authority does not allow it. */
export function checkBotFileRequest(bot: Pick<BotAuthority, 'check'>, request: { access: 'read' | 'write'; path: string }): void {
  const tool: NeutralTool = request.access === 'read' ? 'read' : existsSync(request.path) ? 'edit' : 'write'
  const nativeName = request.access === 'read' ? 'fs/read_text_file' : 'fs/write_text_file'
  const check = bot.check({ kind: 'builtin', tool, nativeName, args: { path: request.path } })
  if (!check.ok) throw new Error(checkMessage(check))
}
