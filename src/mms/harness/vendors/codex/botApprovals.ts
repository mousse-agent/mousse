import { isAbsolute, resolve } from 'node:path'
import type { BotAuthority, BotCheck, BotCommandSandbox, NormalisedCall } from '../../../../shared/bots/personal/authority'
import { BOT_COMMAND_RUN_LINE, botSandboxRefusal } from '../../../../shared/bots/personal/sandbox'
import { checkMessage } from '../../../../shared/bots/personal/walls'
import type { NativeToolTable } from '../../../../shared/harness/tools'
import { MOUSSE_MCP_SERVER_NAME, MOUSSE_RELAY_SERVER_NAME } from '../../../../shared/harness/mcpNames'

/**
 * A bot's turn on Codex (Bot Phase 1): Codex runs in its asking mode (`untrusted` approvals), and every approval it
 * raises is answered by the bot's authority, the same check (and the same walls and asks) as Pi's gate. Nobody is asked.
 * What its commands run with follows the owner's sandbox setting (`codexTurnPolicy`, `codexBotSandbox`): in Mousse's
 * permission profile on Linux and macOS or the `workspaceWrite` sandbox on Windows while held, without a sandbox while
 * the owner turned it off, and no command tool at all without "run commands" or while the sandbox can't start.
 *
 * What Codex runs without asking is not checked here: its web search, and the read-only commands it trusts (a bot
 * without "run commands" has no command tool at all; under the bot's profile every command asks). Shell commands it
 * asks about are `shell` calls, allowed whenever the bot holds "run commands"; file changes are `write` (a new file) or
 * `edit` calls, each on its own path, whatever the sandbox. A retry outside the sandbox is never allowed while it holds
 * the bot's commands.
 */

/**
 * Codex's own items for each neutral tool, for a bot policy's allowlist. Codex does not enforce the
 * list: what it runs is decided by its approvals (`codexBotCommand`, `codexBotFileChange`). It reads
 * and searches with commands, and has no fetch of its own beside its web search.
 */
export const CODEX_NATIVE_TOOLS: NativeToolTable = Object.freeze({
  read: ['commandExecution'],
  list: ['commandExecution'],
  search: ['commandExecution'],
  edit: ['fileChange'],
  write: ['fileChange'],
  shell: ['commandExecution'],
  web_fetch: ['webSearch'],
  web_search: ['webSearch']
})

/** Codex's answer to one approval of a bot turn: the call runs, or is declined with the reason the model reads. */
export type CodexBotDecision = { decision: 'accept' } | { decision: 'decline'; reason: string }

const decided = (check: BotCheck): CodexBotDecision => (check.ok ? { decision: 'accept' } : { decision: 'decline', reason: checkMessage(check) })

/**
 * Why a bot's command never runs outside Codex's sandbox while it holds the bot's commands.
 */
export const CODEX_BOT_UNSANDBOXED_REFUSAL = "This bot's commands run only in its sandbox. Try another way."

/**
 * A command Codex asks to run (`item/commandExecution/requestApproval`): a `shell` call in its folder, checked against
 * the bot's grant whatever the sandbox. While the sandbox can't start, no command runs, and the bot is told what to say
 * to its owner (`botSandboxRefusal`). With the sandbox on, an approval that carries a reason is declined, whatever the
 * bot holds, and so is one that asks for more than the sandbox gives (`additionalPermissions`): Codex gives a reason
 * only to run a command outside its sandbox (a retry, "command failed; retry without
 * sandbox?", or the model's `require_escalated` with its justification) or for a network prompt, as a plain command
 * under `untrusted` carries none and the owner's Codex rules, which would add one, make the sandbox unavailable
 * (Codex 0.162.1 core/src/tools/approvals.rs, `retry_reason`, then the rule's reason, then the justification). With
 * the sandbox off nothing changes. What Codex runs outside the sandbox without asking is stopped by the profile (`CODEX_BOT_DENIED`).
 */
export function codexBotCommand(bot: Pick<BotAuthority, 'check'> & { sandbox?: Pick<BotCommandSandbox, 'policy' | 'computer'> }, request: { command: string | undefined; cwd: string; reason?: string | null; additionalPermissions?: unknown }): CodexBotDecision {
  const policy = bot.sandbox?.policy
  if (policy?.kind === 'held' && policy.runner) return { decision: 'decline', reason: BOT_COMMAND_RUN_LINE }
  if (policy?.kind === 'unavailable') return { decision: 'decline', reason: botSandboxRefusal(policy, bot.sandbox!.computer) }
  if (policy?.kind !== 'open' && (request.reason?.trim() || request.additionalPermissions != null)) return { decision: 'decline', reason: CODEX_BOT_UNSANDBOXED_REFUSAL }
  const call: NormalisedCall = { kind: 'builtin', tool: 'shell', nativeName: 'shell', args: { ...(request.command !== undefined ? { command: request.command } : {}), cwd: request.cwd } }
  return decided(bot.check(call))
}

/** One change of a Codex file change, as the item describes it. */
export interface CodexFileChange {
  path: string
  /** `add`, `update` or `delete`. */
  kind: string
  /** An update that moves the file there. */
  movePath?: string | null
}

/**
 * A file change Codex asks to apply (`item/fileChange/requestApproval`): every path it touches must
 * be allowed, a new file as `write`, any other change as `edit`. Relative paths are under the
 * turn's folder. A change set Codex did not describe, or one that asks to widen its write roots
 * (`grantRoot`), is declined: nothing could be checked.
 */
export function codexBotFileChange(bot: Pick<BotAuthority, 'check'>, request: { changes: readonly CodexFileChange[]; cwd: string; grantRoot?: string | null }): CodexBotDecision {
  if (request.grantRoot) return { decision: 'decline', reason: 'This bot cannot widen where Codex may write. Change one file at a time instead.' }
  if (!request.changes.length) return { decision: 'decline', reason: 'This change does not say which files it touches, so it was not checked and does not run.' }
  const at = (path: string) => (isAbsolute(path) ? path : resolve(request.cwd, path))
  for (const change of request.changes) {
    const touched: Array<{ tool: 'write' | 'edit'; path: string }> = [{ tool: change.kind === 'add' ? 'write' : 'edit', path: at(change.path) }]
    if (change.movePath) touched.push({ tool: 'write', path: at(change.movePath) })
    for (const { tool, path } of touched) {
      const answer = decided(bot.check({ kind: 'builtin', tool, nativeName: 'apply_patch', args: { path } }))
      if (answer.decision === 'decline') return answer
    }
  }
  return { decision: 'accept' }
}

/** Why a bot turn does not run on Codex while the user's own MCP servers cannot be read or switched off. */
export const CODEX_BOT_USER_MCP_UNREADABLE = 'Mousse could not read your Codex MCP servers to switch them off for this bot, so it does not run on Codex now.'

/**
 * The thread config that switches off every MCP server of the user's own Codex setup (`readCodexUserSetup`) for one
 * thread: a bot's turn and a read-only subagent's, whose tools would otherwise run under Codex's rules, never Mousse's.
 * Reserved names are disabled too; an attached-name collision is refused before building this config. Undefined when
 * the setup could not be read or names a server that cannot be addressed in a config key: the turn is then refused.
 */
export function codexUserMcpOff(servers: readonly string[] | null): Record<string, boolean> | undefined {
  if (servers === null) return undefined
  const overrides: Record<string, boolean> = {}
  for (const name of servers) {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) return undefined
    overrides[`mcp_servers.${name}.enabled`] = false
  }
  return overrides
}

/**
 * The user's MCP servers switched off for a read-only Codex subagent's thread, as for a bot's (`codexUserMcpOff`).
 * Undefined when they can't be: the setup could not be read, a name can't be written as a config key, or one of the
 * user's servers has the name of Mousse's own server, whose keys would merge into the one Mousse adds to the thread.
 */
export function readOnlyCodexMcpOff(servers: readonly string[] | null): Record<string, boolean> | undefined {
  if (servers?.some((name) => name === MOUSSE_MCP_SERVER_NAME || name === MOUSSE_RELAY_SERVER_NAME)) return undefined
  return codexUserMcpOff(servers)
}

/** What a read-only Codex subagent's caller is told when the user's MCP servers are off for it (`readOnlyCodexMcpOff`). */
export function readOnlyCodexMcpNotice(servers: readonly string[]): string {
  return `Your Codex MCP servers (${servers.join(', ')}) are off for this read-only subagent: Mousse can't stop one of their tools from writing. It has the read-only tools only.`
}
