import { mousseToolReadsOnly } from '../acp/readOnlyChild'
import type { OpencodeBotAnswer } from './botApprovals'
import { mcpNamespace, type OpencodeRule } from './rules'

/**
 * A read-only subagent on OpenCode (`TurnInput.child.readOnly`, carried as `AcpChatInput.readOnlyChild`): it gets what a
 * read-only Claude Code subagent gets (`claudeChildToolDenial`): reads, searches, web fetches and searches, and Mousse's
 * read-only tools. Its session's rules decide that, whatever the thread's permission mode, Full access included.
 *
 * How OpenCode 2.x decides (`packages/core/src/permission.ts` `evaluateInput`, the same from 2.0.0 to 2.6.6): a request
 * the agent's and the session's rules deny is denied before anything else is read. A rule the user saved with "always"
 * only settles a request the rules ask about (appended after them before 2.6, `PermissionPolicy.fallback` since), and a
 * plugin's `permission.evaluate` hook sees the decision only after a deny has returned; neither can let a denied request
 * run. A tool whose own action (`options.permission`, else its name) is denied for every resource is not offered to the
 * model at all (`tool.ts`).
 *
 * So the session denies everything, then allows the actions of OpenCode's read-only tools, which offers those tools and
 * no other: no file tool (`write`, `edit`, `patch`, and `opencode_worktree_remove`, which asks as `edit`), no shell,
 * no subagents, Code Mode, skills, todos, worktrees or automations, and no MCP tool but this thread's Mousse ones. Those
 * ask, and Mousse answers each by the tool and its arguments (`answerOpencodeReadOnlyAsk`); the MCP relay's are denied
 * (Mousse cannot tell which of the user's MCP tools write). Mousse's MCP server also refuses a read-only child its
 * writing tools by itself (`ToolRegistry`).
 *
 * What this rests on is checked before the prompt is sent, and the turn is refused when it does not hold
 * (`opencode/sessions.ts`): OpenCode must report back the rules Mousse set, load no plugin of the user's (a plugin can
 * offer tools of its own and act on any call), and keep no saved "always" grant that could settle this thread's
 * Mousse tools' asks.
 */

/** OpenCode's action for a tool that reaches outside the session's folder: asked before the tool's own action. */
const EXTERNAL_DIRECTORY = 'external_directory'

/** OpenCode's read-only tools, by name, with the actions each asks as (`list` is OpenCode 1.x's). */
const READ_ONLY_TOOLS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  read: ['read', EXTERNAL_DIRECTORY],
  list: ['list', EXTERNAL_DIRECTORY],
  glob: ['glob', EXTERNAL_DIRECTORY],
  grep: ['grep', EXTERNAL_DIRECTORY],
  webfetch: ['webfetch'],
  websearch: ['websearch']
})

/** The actions a read-only subagent's session allows. */
export const OPENCODE_READ_ONLY_ACTIONS: readonly string[] = Object.freeze([...new Set(Object.values(READ_ONLY_TOOLS).flat())])

/** The prefix of the actions of this thread's Mousse tools: OpenCode asks about an MCP tool by `<namespace>_<tool>`. */
function mousseToolPrefix(threadServer: string): string {
  return `${mcpNamespace(threadServer)}_`
}

/**
 * The rules of a read-only subagent's session: everything denied, OpenCode's read-only tools allowed, this thread's
 * Mousse tools asked about, and its MCP relay denied (the last rule that matches wins).
 */
export function readOnlyChildSessionRules(threadServer?: string): OpencodeRule[] {
  const rules: OpencodeRule[] = [{ action: '*', resource: '*', effect: 'deny' }]
  for (const action of OPENCODE_READ_ONLY_ACTIONS) rules.push({ action, resource: '*', effect: 'allow' })
  if (threadServer) {
    const prefix = mousseToolPrefix(threadServer)
    rules.push({ action: `${prefix}*`, resource: '*', effect: 'ask' })
    rules.push({ action: `${prefix}relay_*`, resource: '*', effect: 'deny' })
  }
  return rules
}

/**
 * Whether OpenCode kept `rules` on the session, as it reports them back (`Session.Info.permissions`). A read-only
 * subagent's turn runs only on rules OpenCode reports, in the same order: an OpenCode that dropped or changed them is
 * not trusted to hold it.
 */
export function rulesHeld(reported: unknown, rules: readonly OpencodeRule[]): boolean {
  if (!Array.isArray(reported) || reported.length !== rules.length) return false
  return rules.every((rule, index) => {
    const kept: unknown = reported[index]
    if (typeof kept !== 'object' || kept === null) return false
    const { action, resource, effect } = kept as Record<string, unknown>
    return action === rule.action && resource === rule.resource && effect === rule.effect
  })
}

/**
 * Whether a saved "always" grant for `action` (an OpenCode wildcard: `*` any text, `?` one character) could match an
 * action of this thread's Mousse tools, the only ones a read-only subagent's session asks about. Case is ignored, as
 * OpenCode does on Windows.
 */
export function savedGrantReachesMousseTools(action: string, threadServer: string): boolean {
  const pattern = action.toLowerCase()
  const prefix = mousseToolPrefix(threadServer).toLowerCase()
  for (let index = 0; index < prefix.length; index++) {
    const char = pattern[index]
    if (char === undefined) return false
    if (char === '*') return true
    if (char !== '?' && char !== prefix[index]) return false
  }
  return true
}

/**
 * The answer to one OpenCode ask of a read-only subagent's turn. A Mousse tool of this thread is allowed when its
 * call only reads (by its name and arguments, as for a read-only Claude Code subagent). A read-only tool of OpenCode's,
 * asking as one of its own actions, is allowed too (its session allows those, so it asks only when something else, an
 * organization's policy, made it ask). Anything else is refused.
 */
export function answerOpencodeReadOnlyAsk(
  ask: { action: string; tool?: { name: string; input?: Record<string, unknown> } },
  threadServer?: string
): OpencodeBotAnswer {
  const refuse = (reason: string): OpencodeBotAnswer => ({ decision: 'reject', reason })
  const name = ask.tool?.name
  const prefix = threadServer ? mousseToolPrefix(threadServer) : undefined
  if (prefix && ask.action.startsWith(prefix)) {
    if (ask.action.startsWith(`${prefix}relay_`)) return refuse('This subagent is read-only; tools from other MCP servers are not available to it.')
    // The call must be the tool asked about, with its arguments known: some Mousse tools only read with some arguments.
    if (name !== ask.action) return refuse('Mousse could not match this request to the tool call it is for.')
    return mousseToolReadsOnly(ask.action.slice(prefix.length), ask.tool?.input ?? {})
      ? { decision: 'once' }
      : refuse('This subagent is read-only; this Mousse tool can change threads or the workspace.')
  }
  if (name && Object.hasOwn(READ_ONLY_TOOLS, name) && READ_ONLY_TOOLS[name]!.includes(ask.action)) return { decision: 'once' }
  return refuse('This subagent is read-only; edits, shell commands and tools from other MCP servers are disabled.')
}
