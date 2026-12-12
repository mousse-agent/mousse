import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { BotAuthority } from '../../../shared/bots/personal/authority'
import { harnessAppError } from '../../../shared/harness/types'
import { runtimeExpandedPath } from '../../bots/authority/botAuthority'
import { checkMessage } from '../../../shared/bots/personal/walls'
import type { NativeToolTable, NeutralTool } from '../../../shared/harness/tools'
import { mcpNamespace, type OpencodeRule } from './rules'

/**
 * How a bot's turn runs on OpenCode (docs/bots.md, "Runtimes that can hold a bot"): its session offers only the tools
 * Mousse can check, every one of them asks, and each ask is answered by the bot's authority, never a person.
 *
 * OpenCode decides by the last rule whose action matches (`rules.ts`), so a bot session's rules deny everything first
 * and then ask about the actions of the tools below: any other tool (the shell, OpenCode's subagents and Code Mode, its
 * skills, browser and automation tools) is denied, and a tool whose action is denied for every resource is not offered
 * at all. A tool OpenCode still offers asks under one of those actions (`opencode_worktree_remove` asks as `edit`), so
 * each ask is matched by the tool's own name too: only the tools named here are ever allowed.
 *
 * The shell is never offered to a bot: OpenCode asks about a command line only when its parser finds a command in it,
 * so a line of redirections alone could change files without asking (`rules.ts` `sessionRules`). A bot's commands run
 * through Mousse's own runner instead (`OPENCODE_BOT_WITHHELD`).
 */

/** OpenCode's actions for each neutral tool (`HarnessDriver.nativeToolNames`). */
export const OPENCODE_NATIVE_TOOLS: NativeToolTable = Object.freeze({
  read: ['read'],
  list: ['list'],
  search: ['glob', 'grep'],
  edit: ['edit'],
  write: ['edit'],
  shell: ['shell', 'bash'],
  web_fetch: ['webfetch'],
  web_search: ['websearch']
})

/** The granted tools a bot turn on OpenCode is not offered (`HarnessDriver.botWithheldTools`). */
export const OPENCODE_BOT_WITHHELD: readonly NeutralTool[] = Object.freeze(['shell'])

/** OpenCode's action for a tool that reaches outside the session's folder: asked before the tool's own action. */
const EXTERNAL_DIRECTORY = 'external_directory'

/** An OpenCode tool a bot may run: the neutral tool it is checked as (`write` is `edit` once the file exists). */
interface BotTool {
  neutral: NeutralTool
  /** The actions it asks as (its own, and `external_directory` for a path outside the session's folder). */
  actions: readonly string[]
  /** Where its paths are: the files it reads or changes, or the folder it searches. */
  paths: 'files' | 'folder' | 'none'
}

const BOT_TOOLS: Readonly<Record<string, BotTool>> = Object.freeze({
  read: { neutral: 'read', actions: ['read', EXTERNAL_DIRECTORY], paths: 'files' },
  list: { neutral: 'list', actions: ['list', EXTERNAL_DIRECTORY], paths: 'folder' },
  glob: { neutral: 'search', actions: ['glob', EXTERNAL_DIRECTORY], paths: 'folder' },
  grep: { neutral: 'search', actions: ['grep', EXTERNAL_DIRECTORY], paths: 'folder' },
  write: { neutral: 'write', actions: ['edit', EXTERNAL_DIRECTORY], paths: 'files' },
  edit: { neutral: 'edit', actions: ['edit', EXTERNAL_DIRECTORY], paths: 'files' },
  patch: { neutral: 'edit', actions: ['edit', EXTERNAL_DIRECTORY], paths: 'files' },
  apply_patch: { neutral: 'edit', actions: ['edit', EXTERNAL_DIRECTORY], paths: 'files' },
  webfetch: { neutral: 'web_fetch', actions: ['webfetch'], paths: 'none' },
  websearch: { neutral: 'web_search', actions: ['websearch'], paths: 'none' }
})

/** The arguments OpenCode's file tools name a path in. */
const PATH_KEYS = ['path', 'filePath', 'file_path'] as const

/**
 * What OpenCode is told to leave off on the bots' server, over the owner's own config (`OPENCODE_CONFIG_CONTENT` is
 * read last): no formatter or language server, which OpenCode starts after a read or write without asking and which a
 * bot could point at a file it wrote, and no snapshots (git in the bot's folder).
 */
export const OPENCODE_BOT_CONFIG: Readonly<Record<string, unknown>> = Object.freeze({ formatter: false, lsp: false, snapshot: false })

/**
 * The bots' server's environment, from the entry's: no config from the session's folder or any folder above it
 * (`opencode.json`, `.opencode/` and its plugins, which a bot could write into its own folder and OpenCode would load
 * and run), and `OPENCODE_BOT_CONFIG` over the entry's own config content. The entry's config content must be a JSON
 * object to be kept; otherwise no bot runs there, with the reason.
 */
export function opencodeBotEnv(env: Record<string, string>, label = 'OpenCode'): Record<string, string> {
  let content: Record<string, unknown> = {}
  const own = env.OPENCODE_CONFIG_CONTENT
  if (own !== undefined && own.trim()) {
    let parsed: unknown
    try {
      parsed = JSON.parse(own)
    } catch {
      parsed = undefined
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw harnessAppError({ code: 'permission_mode_unenforceable', message: `${label}'s OPENCODE_CONFIG_CONTENT is not a JSON object, so Mousse can't switch off its formatters for a bot. Fix it in the entry's settings.` })
    content = parsed as Record<string, unknown>
  }
  return { ...env, OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...content, ...OPENCODE_BOT_CONFIG }) }
}

/**
 * The rules of a bot's session: everything denied, then the actions of `BOT_TOOLS` asked about, other threads' Mousse
 * servers denied, this thread's allowed (Mousse checks each call against the bot's grant itself), and so is its MCP
 * relay, which reaches only what the bot's grant holds. OpenCode's questions are never offered.
 */
export function botSessionRules(threadServer?: string, relay = false): OpencodeRule[] {
  const rules: OpencodeRule[] = [{ action: '*', resource: '*', effect: 'deny' }]
  for (const action of new Set(Object.values(BOT_TOOLS).flatMap((tool) => tool.actions))) rules.push({ action, resource: '*', effect: 'ask' })
  rules.push({ action: 'mousse_*', resource: '*', effect: 'deny' })
  if (threadServer) {
    rules.push({ action: `${mcpNamespace(threadServer)}_*`, resource: '*', effect: 'allow' })
    if (relay) rules.push({ action: `${mcpNamespace(threadServer)}_relay_*`, resource: '*', effect: 'allow' })
  }
  rules.push({ action: 'question', resource: '*', effect: 'deny' })
  return rules
}

/** One OpenCode permission request, with the tool call it is for (read from the run's events). */
export interface OpencodeBotAsk {
  action: string
  resources: readonly string[]
  metadata?: Record<string, unknown>
  /** The tool's name and arguments (`session.tool.called`, which OpenCode sends before it asks). */
  tool?: { name: string; input?: Record<string, unknown> }
  /** The session's folder: OpenCode's resources are relative to it. */
  cwd: string
}

/** The bot's answer to an OpenCode ask: run it once, or refuse it, with the words OpenCode passes to the model. */
export type OpencodeBotAnswer = { decision: 'once' } | { decision: 'reject'; reason: string }

const str = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined)

/**
 * The bot's authority's answer to one OpenCode ask. Only a tool of `BOT_TOOLS`, asking as one of its own actions, with
 * the paths it touches known, is checked; anything else is refused. Each path is checked: the tool's own arguments and
 * OpenCode's resources (relative to the session's folder), so the call is allowed only when every one of them is.
 */
export function answerOpencodeBotAsk(bot: Pick<BotAuthority, 'check'>, ask: OpencodeBotAsk): OpencodeBotAnswer {
  const refuse = (reason: string): OpencodeBotAnswer => ({ decision: 'reject', reason })
  const name = ask.tool?.name
  const tool = name ? BOT_TOOLS[name] : undefined
  if (!name || !tool || !tool.actions.includes(ask.action)) return refuse('Mousse could not match this request to a tool the bot can use.')
  const args = ask.tool?.input ?? {}
  if (tool.paths === 'none') {
    const check = bot.check({ kind: 'builtin', tool: tool.neutral, nativeName: name, args })
    return check.ok ? { decision: 'once' } : refuse(checkMessage(check))
  }
  const paths = new Set<string>()
  /** The files a file tool reads or changes (not the folders around them), for whether a write replaces one. */
  const files: string[] = []
  let expanded: string | undefined
  // A path OpenCode expands itself (`~/…`, `$HOME/…`) is refused as written, before anything resolves it against the
  // session's folder, where it would read as a folder of the bot's own.
  const add = (path: string | undefined, file = false) => {
    if (!path) return
    if (runtimeExpandedPath(path)) {
      expanded ??= path
      return
    }
    const full = isAbsolute(path) ? path : resolve(ask.cwd, path)
    paths.add(full)
    if (file) files.push(full)
  }
  for (const key of PATH_KEYS) add(str(args[key]), tool.paths === 'files')
  // Outside the session's folder OpenCode first asks about that folder, as a pattern (`/etc/*`): checked too, for a
  // search as for a file tool.
  if (ask.action === EXTERNAL_DIRECTORY) for (const resource of ask.resources) add(resource.replace(/[/\\]\*+$/, '') || undefined)
  if (tool.paths === 'folder') {
    // A search names a pattern as its resource; its folder is its `path`, the folder OpenCode reports, or the session's.
    add(str(ask.metadata?.path))
    if (!paths.size && expanded === undefined) add(ask.cwd)
  } else if (ask.action !== EXTERNAL_DIRECTORY) {
    for (const resource of ask.resources) add(resource, true)
  }
  if (expanded !== undefined) return refuse(`Mousse can't check "${expanded}" as written. Use the full path.`)
  if (!paths.size) return refuse('OpenCode did not say which files this request is for.')
  // A write is checked by what it does to its file, on every path alike: replacing a file that exists is an edit,
  // creating one a write, and the folder it is in is checked the same way (never as an edit of the folder itself).
  const neutral: NeutralTool = tool.neutral === 'write' && files.some((file) => existsSync(file)) ? 'edit' : tool.neutral
  for (const path of paths) {
    const check = bot.check({ kind: 'builtin', tool: neutral, nativeName: name, args: { ...args, path } })
    if (!check.ok) return refuse(checkMessage(check))
  }
  return { decision: 'once' }
}
