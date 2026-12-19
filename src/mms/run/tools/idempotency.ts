import { knownToolName } from '../../../shared/agentActivity'
import { mousseServerToolOf } from '../../../shared/harness/mcpNames'
import { canonicalToolName } from '../../../shared/toolAliases'

/**
 * Tool idempotency registry (SPEC §12.6). A crash while a non-idempotent tool is `started` makes
 * the run `uncertain` instead of `interrupted`.
 */

/** Read-only tools: replaying them cannot change the world. */
export const IDEMPOTENT_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'list_dir',
  'ls',
  'git_status',
  'git_diff',
  'web_search',
  'web_fetch',
  'browser_observe',
  'browser_find',
  'browser_extract',
  'browser_screenshot',
  'task_list',
  'list_subagents',
  'list_delegations',
  // Asks the user's other computers whether they have the repository; changes nothing anywhere.
  'computer_list',
  // Reads the provider entries and models offered here or on another computer; changes nothing.
  'model_list',
  // Phase 5 Mousse MCP server (SPEC §15.1). `thread_list` reads only; a ledger row of `list_subagents` names it now.
  'thread_read',
  'thread_list',
  'queue_list',
  // Reads a thread's terminals from memory; never writes to them.
  'terminal_read',
  // A bot's Mousse tools (PR 6 §3). A consult's effects are the consult run's own calls, each in the
  // ledger; an escalation writes only bots.db. Either cut off by a crash leaves nothing unknown.
  'consult',
  'permission_ask',
  // A bot's hosted file tools that only read.
  'files_read',
  'files_list'
])

/** Tools with side effects. Listed for documentation; any unknown tool is also non-idempotent. */
export const NON_IDEMPOTENT_TOOLS: ReadonlySet<string> = new Set([
  'bash',
  'run_command',
  'write_file',
  'edit_file',
  'browser_act',
  'browser_open',
  // Opening, switching or closing a tab acts; only listing them reads (`isIdempotentTool` with its arguments).
  'browser_tabs',
  'task_create',
  'task_update',
  'task_delete',
  // Phase 4 delegation (SPEC §14.2). `task_status` acknowledges a published result.
  'delegate_task',
  'continue_subagent',
  'request_answer',
  'task_status',
  'task_cancel',
  'question_ask',
  'queue_enqueue',
  // Start, stop or hold background work of the thread (issue #1605).
  'monitor_start',
  'background_run',
  'background_stop',
  'keep_working',
  // A bot's hosted file write.
  'files_write'
])

/**
 * True for registered read-only tools, and for a call that only reads (`browser_tabs` listing tabs, when its
 * arguments are known). Everything else, including MCP tools, is non-idempotent unless the MCP server annotates the
 * tool with `readOnlyHint: true`.
 */
export function isIdempotentTool(
  name: string,
  mcpAnnotations?: { readOnlyHint?: boolean },
  args?: unknown
): boolean {
  // A ledger row an older build wrote may name a tool by its old name.
  name = canonicalToolName(name)
  if (IDEMPOTENT_TOOLS.has(name)) return true
  if (name === 'browser_tabs') {
    const operation = args && typeof args === 'object' ? (args as { operation?: unknown }).operation : 'new'
    return operation === undefined || operation === 'list'
  }
  if (NON_IDEMPOTENT_TOOLS.has(name)) return false
  return mcpAnnotations?.readOnlyHint === true
}

/**
 * Tools that only block until other work finishes or time passes. While every running call of a turn is one of these,
 * the thread shows Waiting instead of Working, and a steer never waits for one (`TranscriptAssembler.foregroundTools`).
 * Mousse's own delegation tools return at once and wake the parent later, so they are not here.
 * - `TaskOutput`: Claude Code waiting for a background shell or subagent (older Claude Code).
 * - `thread_wait`: Mousse's tool that waits for another thread's run (`mcp__mousse__thread_wait` over MCP).
 */
export const WAIT_TOOL_NAMES: ReadonlySet<string> = new Set(['TaskOutput', 'thread_wait'])

/**
 * A runtime's own tools that only read, by the runtime's name: Claude Code's (the file, search and web tools are matched
 * by `knownToolName` instead, in every runtime's spelling).
 */
const PROVIDER_READ_TOOLS: ReadonlySet<string> = new Set([
  'BashOutput',
  'NotebookRead',
  'LSP',
  'ListMcpResourcesTool',
  'ReadMcpResourceTool',
  'ReadMcpResourceDir',
  'TaskGet',
  'TaskList',
  'CronList',
  'ToolSearch'
])

/** The card names (`knownToolName`) of tools that only read. */
const READ_CARDS: ReadonlySet<string> = new Set(['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch'])

/**
 * Tools the ledger counts as replay-safe that a steer still waits for: `consult` runs another model's whole turn, and
 * `permission_ask` waits on the owner. Stopping either throws its work away.
 */
const STOP_WAITS_FOR: ReadonlySet<string> = new Set(['consult', 'permission_ask'])

/** A command that only sleeps (`sleep 30`, `sleep 1.5m`). */
const SLEEP_ONLY = /^\s*sleep\s+\d+(?:\.\d+)?[smhd]?\s*$/

/**
 * What stopping a running call leaves behind, for a person's steer that would go in now (`DeliveryController`):
 * - `reads`: it only reads (a file read, a search, a web fetch or search, a listing, a thread or status read, a tool
 *   `isIdempotentTool` marks read-only);
 * - `waits`: it only waits for work that goes on by itself (`sleep`, `WAIT_TOOL_NAMES`);
 * - `acts`: anything else, which a stop may leave half-done: a command, a file edit or write, a git operation, an MCP or
 *   app action that changes something, starting a subagent or a thread. Unknown tools act.
 *
 * `toolName` is the call's name as the runtime reports it; `kind` and `command` come from its typed activity, and
 * `server` names the MCP server when the runtime reports it apart from the tool (Codex).
 */
export function stopCost(call: { toolName: string; kind?: string; command?: string; server?: string; input?: unknown }): 'reads' | 'waits' | 'acts' {
  const raw = call.toolName.trim()
  const served = call.server ? { server: call.server === 'mousse' ? 'mousse' : 'other', tool: raw } : mousseServerToolOf(raw)
  if (served) {
    // Another MCP server's tool: what it does is unknown here.
    if (served.server !== 'mousse') return 'acts'
    const tool = canonicalToolName(served.tool)
    if (WAIT_TOOL_NAMES.has(tool)) return 'waits'
    if (STOP_WAITS_FOR.has(tool)) return 'acts'
    // Tabs are only listed when the arguments say so.
    if (tool === 'browser_tabs') return (call.input as { operation?: unknown } | undefined)?.operation === 'list' ? 'reads' : 'acts'
    return isIdempotentTool(tool, undefined, call.input) ? 'reads' : 'acts'
  }
  switch (call.kind) {
    case 'search':
    case 'web_search':
      return 'reads'
    case 'command':
      return call.command !== undefined && SLEEP_ONLY.test(call.command) ? 'waits' : 'acts'
    case 'file_change':
    case 'subagent':
    case 'agent_workflow':
      return 'acts'
  }
  if (WAIT_TOOL_NAMES.has(raw)) return 'waits'
  if (PROVIDER_READ_TOOLS.has(raw)) return 'reads'
  const card = knownToolName(raw)
  if (card && READ_CARDS.has(card)) return 'reads'
  // Mousse's own tools by their bare names (a bot's); another runtime's tool of the same name is not known to read.
  if (STOP_WAITS_FOR.has(canonicalToolName(raw)) || canonicalToolName(raw) === 'browser_tabs') return 'acts'
  return isIdempotentTool(raw, undefined, call.input) ? 'reads' : 'acts'
}
