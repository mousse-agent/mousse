import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { realpathSync } from 'node:fs'
import type { BotManifest, BotThreadSpec } from '../../../shared/bots/personal/definition'
import { BOT_OFFER_TOOL } from '../../../shared/bots/personal/offers'
import { BOT_APP_TOOLS, BOT_EXTENSION_PANEL_TOOLS, BOT_AUTOMATION_ENABLE_TOOL, BOT_COMMAND_TOOL, BOT_RETIRED_APP_TOOLS, BOT_APPLET_TOOL, BOT_READ_APPLET_TOOL, BOT_PREVIEW_APPLET_TOOL, BOT_ATTACH_TOOL, BOT_CARD_TOOL, BOT_GROUP_SETUP_TOOLS, BOT_FILE_TOOLS, BOT_REPORT_BUG_TOOL, BOT_GROUP_PERMISSIONS, BOT_MESSAGE_TOOLS, BOT_QUESTION_ANSWER_TOOL, BOT_QUESTION_TOOL, BOT_QUESTION_WITHDRAW_TOOL, BOT_BROWSER_PERMISSION, BOT_COMPUTER_PERMISSION, BOT_COMPUTER_REQUEST_TOOL, BOT_COMPUTER_TOOLS, BOT_IMAGE_TOOL, BOT_BROWSER_TOOLS, BOT_MCP_LIST_TOOL, BOT_PROFILE_TOOL, BOT_RUNNING_TOOL, BOT_PROFILER_CHAT_TOOLS, BOT_PROFILER_TOOLS, BOT_QUICK_ACTION_TOOLS, BOT_SCHEDULE_ACT_TOOLS, BOT_SCHEDULE_READ_TOOLS, BOT_SECRET_TOOLS, BOT_SETTINGS_TOOLS, BOT_THEME_TOOLS, BOT_VOICE_TOOLS, BOT_THREAD_ACT_TOOLS, BOT_THREAD_READ_TOOLS, BOT_THREADS_PERMISSION, BOT_CHAT_NATIVE_OFF, BOT_WORK_ONLY_TOOLS, BOT_WORK_TOOLS, BOT_OWNER_NAME_TOOL, canonicalManifest, intersectManifest, narrowManifest, BOT_SUBAGENT_APP_TOOLS, BOT_SUBAGENT_TOOLS } from '../../../shared/bots/personal/manifest'
import { BOT_CATALOGUE_TOOL, BOT_CHAT_ATTACHMENT_TOOL, BOT_USE_TOOL } from '../../../shared/bots/personal/catalogue'
import { BOT_MEMORY_TOOLS } from '../../../shared/bots/personal/memory'
import { BOT_ITEM_TOOLS } from '../../../shared/bots/personal/items'
import type { GroupTurnBegun } from '../../../shared/groupTurn'
import { FULL_COMMANDS_TOOL, type NeutralTool } from '../../../shared/harness/tools'
import type { BindPolicy, HarnessCaps, HarnessError } from '../../../shared/harness/types'
import { stableStringify } from '../../run/json'
import { canonicalGrantName } from '../../../shared/toolAliases'

/**
 * A bot thread's grant, compiled for one dispatch (PR 6 §4). Pure: the caller supplies the native
 * tool names (`Harness.nativeToolNames`), what is left of the activation's allowance and the
 * scratch folder. The output is the binding's policy and the authority's own permissions; the
 * policy names the authority only by kind and digest.
 */

/** SHA-256 (hex) of a manifest's canonical JSON. A grant is approved by this digest. */
export function botManifestDigest(manifest: BotManifest): string {
  return createHash('sha256').update(stableStringify(canonicalManifest(manifest))).digest('hex')
}

/**
 * A bot's files folder (Bot Phase 1 §5.10): `<profileHome>/bots/files/<botId>/`, for the documents
 * and deliverables it makes. Created with the bot; no prompt reads it back, and memory lives in
 * `bots.db`, not here.
 */
export function botFilesFolder(profileHome: string, botId: string): string {
  return join(profileHome, 'bots', 'files', botId)
}

/** The permissions one thread of an activation holds: the grant, narrowed by the thread. */
export interface BotPermissions {
  tools: NeutralTool[]
  appTools: string[]
  mcp: Array<`${string}::${string}`>
  skills: string[]
  /** Every skill the owner has (skills are on by default; About can switch them off): `skills` lists none of them. */
  allSkills?: true
  /**
   * The installed extensions this turn may use (Mousse Extensions Rule 7): the grant's `extensions` held inside the
   * revision, narrowed by the thread, less what the owner switched off. Only these extensions' skills
   * (`ext:<id>:<skill>`) and MCP servers (`ext:<id>:<server>`) reach the turn; `allSkills` never includes them.
   */
  extensions?: string[]
  /**
   * The bot's own folders: its scratch folder and its files folder (`files`), both writable, and nothing else. A bot
   * has no folder beyond them ("use files on this computer" was removed), so `roots` and `writeRoots` are empty, and a
   * stored grant's `workspace` adds none. Null for a bot made before files folders.
   */
  workspace: { roots: string[]; access: 'read' | 'write'; writeRoots?: string[]; scratch: string; files?: string } | null
  /** "Use the browser": `appTools` holds the browser tools, on the bot's own browser. */
  browser?: true
  /** "Use your threads": `appTools` holds the thread tools of this turn, to read (`read`) or also to start, message and stop (`all`). */
  threads?: 'read' | 'all'
  /** The profiler: `appTools` holds the profiler tools of this turn. */
  profiler?: true
  /** Mousse's look: `appTools` holds the theme tools of this turn. */
  themes?: true
  /** The owner's scheduled jobs: `appTools` holds the scheduled-job tools of this turn (`read`: the list only). */
  schedules?: 'read' | 'all'
  /** Secrets the owner gives: `appTools` holds the secret tools of this turn. */
  secrets?: true
  /** Quick actions: `appTools` holds `create_quick_action`. */
  quickActions?: true
  /**
   * How this turn reaches the tool catalogue (docs/plans/bot-context.md §15): `search`, Claude Code's own tool search,
   * which loads any listed tool; `use_tool`, Codex and Pi, whose thread lists only the core set and calls the rest
   * through `use_tool`. Absent: no catalogue (a consult, a subagent).
   */
  catalogue?: 'search' | 'use_tool'
  /** How the main turn is prompted (`BotPromptProfile`): `compact` only; absent is `full`. */
  promptProfile?: 'compact'
}

export interface CompileInput {
  /** The active grant (what the owner approved). */
  grant: BotManifest
  /**
   * The published revision's own permissions, when the dispatch runs one: what runs is the
   * revision held inside the grant, so a narrower revision really narrows. Absent: the grant.
   */
  revision?: BotManifest
  /** The grant's digest (`botManifestDigest`). */
  digest: string
  thread: Pick<BotThreadSpec, 'narrow'>
  scratch: string
  profileHome: string
  /** The runtime's names for the thread's built-ins; a refusal is passed through. */
  nativeNames(tools: readonly NeutralTool[]): { ok: true; names: string[] } | { ok: false; error: HarnessError & { code: 'policy_unenforceable' } }
  /** What is left of the activation's counts and spend, and the dispatch's active-time deadline. */
  remaining: { maxTurns?: number; maxToolCalls?: number; maxInputTokens?: number; maxOutputTokens?: number; maxUsd?: number; deadlineMs: number }
  /**
   * The bot's files folder (`botFilesFolder`): an implicit writable root, like scratch, allowed
   * although it sits inside the profile home. Absent: none (bots made before Bot Phase 1's files folder).
   */
  filesFolder?: string
  /**
   * Every skill the owner has, beside the ones the grant names: skills are on by default, unless the owner switched them
   * off for the bot in About (`BOT_SKILLS_SWITCH`).
   */
  allSkills?: boolean
  /**
   * A turn that answers its owner's mention in a chat Group (`BotEngine.answerInGroup`): it holds only `groupTurnManifest`
   * of the grant and its `ownTools`, whatever `botTools` says, as others read the answer.
   */
  inGroup?: GroupTurnHolds
  /**
   * The bot tools the thread gets beside its grant (6c-2): `permission_ask` on every bot thread, and
   * `consult` on the activation thread of a bot with context threads. `memory`: the five
   * `memory_*` tools (Bot Phase 1 §5.10), Mousse's file tools (`BOT_FILE_TOOLS`) and the listing of the owner's MCP servers (`mcp_servers`), always on and
   * never grantable, so a bot whose stored grant predates them has them too. `frontDesk`: a chat turn
   * (docs/plans/bot-always-free.md): it gets the work and reminder tools (`BOT_WORK_TOOLS`), and not commands, the
   * computer or the browser (`BOT_WORK_ONLY_TOOLS`), which its work runs with instead. The grant and its digest stay the
   * same: only what this turn is offered narrows.
   */
  botTools?: {
    escalate: boolean
    consult: boolean
    memory?: boolean
    /** Only the main turn of a scheduled run ends its own schedule. Never grantable. */
    scheduled?: boolean
    frontDesk?: boolean
    /** A chat model can receive pictures from its tool results. */
    viewAttachments?: boolean
    /** The turn may start an unsandboxed background command: any chat turn, and a run's main turn with `timers`. */
    watcherStart?: boolean
    /**
     * What "use your threads" gives this turn, when the grant holds it: `read` (list, search, read, wait: work, a
     * reminder's work, a schedule, a chat turn the owner's message did not start), or `all`, which adds starting,
     * messaging and stopping, only for a chat turn the owner's own message started. Absent: nothing (a consult).
     */
    threads?: 'read' | 'all'
    /**
     * A main turn, chat or work, or a subagent: the profiler tools, whatever the grant says (in the chat all but
     * `profiler_watch`, which samples for minutes). Each call is held to Settings → Labs. Absent: none (a consult).
     */
    profiler?: boolean
    /** `command_run` (`BOT_COMMAND_TOOL`), where the turn holds "run commands": Mousse's runner runs them for its provider. */
    commandRun?: boolean
    /** A main turn, chat or work: the theme tools, whatever the grant says. Absent: none (a consult; a subagent never has them). */
    themes?: boolean
    /**
     * A main turn, chat or work: the owner's scheduled jobs, secrets and quick actions, whatever the grant says:
     * `schedule_list`, and the tools that make and change jobs in a turn whose `threads` is `all` (one that may act on
     * the owner's threads); `secret_request`, and `secret_run` where it also holds "run commands" (never the chat);
     * `create_quick_action`. Absent: none (a consult; a subagent never has them).
     */
    owner?: boolean
    /** `make_image` (#1088): a main turn, chat or work, makes pictures; it needs no permission. Never a consult or a subagent. */
    images?: boolean
    /** `publish_applet`, `read_applet` and `preview_applet`: a main turn, chat or work, publishes and reads applets; they need no permission. Never a consult. */
    applets?: boolean
    /**
     * A run's turn, its main turn or one of its subagents' at any depth: it may split its job among subagents
     * (`BOT_SUBAGENT_TOOLS`), and lists the models they may run on (`model_list`). Never the chat or a consult.
     */
    subagents?: boolean
    /** Work (including a reminder's work) and a scheduled run may park on time or events (`BOT_TURN_KINDS`). */
    workWaiting?: boolean
    /**
     * A run's main turn may hand a job to separate work (`work_start`) where its start allows (`BOT_TURN_KINDS`). The
     * chat has it as its front desk.
     */
    workStart?: boolean
    /**
     * A run's main turn sets reminders (`remind`) and, with `watcherStart`, starts background commands (`watch_start`),
     * detached: the run never waits for them. The chat has them as its front desk.
     */
    timers?: boolean
    /**
     * A main turn's tool catalogue (`BotPermissions.catalogue`): `tool_catalogue` on every runtime, and `use_tool` where
     * the runtime has no tool search of its own (Codex, Pi). Never a consult or a subagent.
     */
    catalogue?: 'search' | 'use_tool'
    /** How the main turn is prompted (`BotPromptProfile`): `compact` only; absent is `full`. */
    promptProfile?: 'compact'
    /**
     * This turn is one of a run's subagents: it holds what its work holds of the built-ins, files, MCP tools and skills,
     * and of the app tools what a thread's subagent may use (`subagentManifest`): the web, the browser, and, as `threads`,
     * `profiler` and `subagents` here say, the owner's threads, the profiler and subagents of its
     * own. Every other bot tool is left out whatever the rest of `botTools` says: no asks, memory, schedules, reminders,
     * pictures, work or secrets.
     */
    subagent?: true
    /**
     * `question_ask` (`BOT_QUESTION_TOOL`) and `question_withdraw`: questions with answers to tap; they grant nothing. Every chat turn, work and a
     * scheduled run (`BOT_TURN_KINDS`); a front desk (a chat turn) also gets `question_answer`, to pass on to work an
     * answer given in the chat.
     */
    questions?: boolean
    /** `show_card` (`BOT_CARD_TOOL`): small fixed cards on the turn's next message; they grant nothing. Main turns only. */
    cards?: boolean
    /**
     * `bot_list` and `bot_send` (`BOT_MESSAGE_TOOLS`): messages to the owner's other bots; they grant nothing. Every chat
     * turn, work and a scheduled run (`BOT_TURN_KINDS`).
     */
    bots?: boolean
  }
}

export type CompileResult =
  | { ok: true; policy: BindPolicy; permissions: BotPermissions }
  | { ok: false; error: HarnessError & { code: 'policy_unenforceable' } }

const unenforceable = (reason: string, missing: Array<keyof HarnessCaps> = ['toolControl']): CompileResult => ({
  ok: false,
  error: { code: 'policy_unenforceable', message: `This bot's permissions cannot be enforced here. ${reason}`, missing, reason }
})

function inside(root: string, path: string): boolean {
  const child = relative(root, path)
  return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`))
}

function real(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}

/** The real paths of the system temporary folders, deduplicated. */
export function systemTempDirs(): string[] {
  const candidates = [tmpdir(), ...(process.platform === 'win32' ? [] : ['/tmp', '/private/tmp', '/var/tmp'])]
  return [...new Set(candidates.map(real))]
}

/**
 * What a turn in a chat Group may hold (`BotEngine.answerInGroup`). `alone`: only the owner reads that channel.
 */
export interface GroupTurnHolds {
  alone: boolean
  /** That bot's words began the turn, whoever they are for and whoever's name they came under: it holds only what `granted` and `ownTools` give. */
  byBot?: { botId: string; name: string }
  /** Whose words began it, as proven. Absent: not known, so nothing that is only the owner's is there. */
  begun?: GroupTurnBegun
  /** Where a bot's words began it: whether that still holds and it may still be answered. Read again at each call of any tool. */
  stands?(): boolean
  /** The owner's MCP tools they gave the bot for this channel (`ChannelTools`). Read again at each call. */
  granted?: { holds(serverId: string, tool: string): boolean }
  /** Mousse's own Group tools for this turn, by name. They need no grant. */
  ownTools?: readonly string[]
  /**
   * It holds words of other channels that others wrote, or that some who read this channel may not read: no web, so
   * nothing it read there leaves through a search or a fetch.
   */
  noWeb?: true
}
/** Whether the turn holds a bot's words: another bot asks, or the result of work comes back to the bot that gave it. */
export const groupTurnOfBots = ({ byBot, begun }: Pick<GroupTurnHolds, 'byBot' | 'begun'>): boolean => !!byBot || begun?.by === 'continued'
/** Whether the turn has all of the owner's MCP servers, extensions and skills: only for their own words, proven, and alone. */
export const groupTurnHasAll = (turn: Pick<GroupTurnHolds, 'alone' | 'byBot' | 'begun'>): boolean =>
  turn.alone && turn.begun?.by === 'owner' && !groupTurnOfBots(turn)

const GROUP_WEB: ReadonlySet<string> = new Set(['web_search', 'web_fetch'])

/**
 * What a turn in a chat Group keeps of a grant (`CompileInput.inGroup`): the web, as Mousse's own tools, and, while only
 * the owner reads the channel, their MCP servers, connected extensions and skills, whose results can be private. Otherwise
 * only the MCP tools that the owner gave it for this channel, and no web when a bot's words began the turn or it holds
 * other channels' words that must not leave (`noWeb`). Never the
 * bot's memory, files, chats and threads, nor what runs on the computer.
 */
export function groupTurnManifest(manifest: BotManifest, turn: GroupTurnHolds): BotManifest {
  const { extensions, ...rest } = frontDeskManifest(manifest)
  const all = groupTurnHasAll(turn)
  return {
    ...rest,
    tools: [],
    appTools: groupTurnOfBots(turn) || turn.noWeb ? [] : rest.appTools.filter((tool) => GROUP_WEB.has(tool)),
    mcp: all ? rest.mcp : rest.mcp.filter((pair) => turn.granted?.holds(pair.serverId, pair.tool) === true),
    skills: all ? rest.skills : [],
    ...(all && extensions ? { extensions } : {})
  }
}

export function compileBotThread(input: CompileInput): CompileResult {
  const narrowed = narrowManifest(input.revision ? intersectManifest(input.revision, input.grant) : input.grant, input.thread.narrow)
  // A tool bots no longer have, still listed by a grant an older build approved, gives nothing. One it names by an old
  // name gives the tool it was renamed to; the stored grant and its digest stay as approved.
  const held = { ...narrowed, appTools: narrowed.appTools.filter((tool) => !BOT_RETIRED_APP_TOOLS.has(tool)).map(canonicalGrantName) }
  // A subagent is the work, never more: what the work holds, less what is the bot's alone, and none of the bot's tools
  // but what a thread's subagent may use (the owner's threads, the profiler, subagents of its own) and
  // what its work shows and says (cards, and messages to the owner's other bots where its work sends them).
  const subagent = input.botTools?.subagent === true
  const own = subagent || input.inGroup ? undefined : input.botTools
  const shared = input.inGroup ? undefined : subagent ? { threads: input.botTools?.threads, profiler: input.botTools?.profiler, subagents: input.botTools?.subagents, cards: input.botTools?.cards, bots: input.botTools?.bots, commandRun: input.botTools?.commandRun } : own
  const manifest = input.inGroup ? groupTurnManifest(held, input.inGroup) : subagent ? subagentManifest(held) : own?.frontDesk ? frontDeskManifest(held) : held
  // Checked again here, so a grant stored before a tool was refused can never widen later.
  const refusedApp = manifest.appTools.find((tool) => !BOT_APP_TOOLS.has(tool) && !BOT_EXTENSION_PANEL_TOOLS.has(tool))
  if (refusedApp !== undefined) return unenforceable(`The Mousse tool ${refusedApp} would reach other threads, act in your name or ask you.`)
  // The owner's MCP tools (every server set up now unless switched off for the bot, `BotEngine.effectiveManifest`, and any
  // an older grant names per tool) reach every runtime through Mousse, which checks each
  // call against these pairs before the server sees it: the MCP relay on Claude Code and Codex, the user MCP proxy on
  // Pi. Each turn is offered only the granted tools of servers set up now (`BotMcp.offered`); a chat turn through its
  // catalogue.
  // `shell` ("run commands") is one permission, granted as a whole: each runtime runs its commands
  // from the bot's files folder, in its own sandbox where it has one (bot-architecture.md §3.5).
  const scratch = real(input.scratch)
  const files = input.filesFolder !== undefined ? real(input.filesFolder) : undefined
  if (files !== undefined) {
    // Only Mousse's own place for it: a files folder anywhere else would be a root nobody approved.
    const home = real(join(input.profileHome, 'bots', 'files'))
    if (files === home || !inside(home, files)) return unenforceable("The bot's files folder is not where Mousse keeps bots' files.")
    if (inside(files, scratch) || inside(scratch, files)) return unenforceable("The bot's files folder overlaps its private scratch folder.")
  }
  // Only the bot's own folders: a stored grant's `workspace` ("use files on this computer", removed) opens no folder.
  // "Full commands" is no tool of its own: the runtime's command tool comes with `shell`, and the authority reads it.
  const native = input.nativeNames(manifest.tools.filter((tool) => tool !== FULL_COMMANDS_TOOL))
  if (!native.ok) return native
  const { deadlineMs, ...counts } = input.remaining
  const budget: NonNullable<BindPolicy['budget']> = { maxWallMs: deadlineMs }
  for (const key of ['maxTurns', 'maxToolCalls', 'maxInputTokens', 'maxOutputTokens', 'maxUsd'] as const)
    if (counts[key] !== undefined) budget[key] = counts[key]
  // Granted skills come with the skill tools that list and load them; the browser is its tools, and the owner's threads
  // are the thread tools this turn may use (none unless the caller says which), as the profiler is its tools on a main turn.
  const browser = manifest.appTools.includes(BOT_BROWSER_PERMISSION)
  const computer = manifest.appTools.includes(BOT_COMPUTER_PERMISSION)
  const threads = manifest.appTools.includes(BOT_THREADS_PERMISSION) ? shared?.threads : undefined
  // The profiler, Mousse's look, the owner's scheduled jobs, secrets and quick actions need no grant (a name an older
  // build's grant still lists gives nothing more): a main turn's, chat or work, and the profiler a subagent's too; never a
  // consult's.
  const profiler = shared?.profiler === true
  const themes = own?.themes === true
  const schedules = own?.owner === true ? (own.threads === 'all' ? 'all' as const : 'read' as const) : undefined
  const secrets = own?.owner === true
  const quickActions = own?.owner === true
  // Every skill, unless the owner switched skills off for the bot; a thread narrowed to some skills has just those.
  const narrowSkills = input.thread.narrow?.skills
  const skillsHere = input.allSkills === true && (!input.inGroup || groupTurnHasAll(input.inGroup))
  const allSkills = skillsHere && !narrowSkills
  const skills = [...new Set([...manifest.skills, ...(skillsHere && narrowSkills ? narrowSkills : [])])].sort()
  // Connected extensions (opt-in): already narrowed by the revision and the thread (`narrowManifest` only removes).
  const extensions = [...new Set(manifest.extensions ?? [])].sort()
  // Turning automations on (`automation_enable`): only a main turn that may act for the owner (`threads: 'all'`, its start
  // then checked at the call, `turnRefusals`), never a consult, whose words the owner never sees.
  const enablesAutomations = own?.threads === 'all'
  const appTools = [...new Set([
    ...manifest.appTools.filter((tool) => !BOT_GROUP_PERMISSIONS.has(tool) && (tool !== BOT_AUTOMATION_ENABLE_TOOL || enablesAutomations)),
    ...(themes ? [...BOT_THEME_TOOLS, ...BOT_VOICE_TOOLS, ...BOT_SETTINGS_TOOLS] : []),
    ...(profiler ? (own?.frontDesk ? BOT_PROFILER_CHAT_TOOLS : BOT_PROFILER_TOOLS) : []),
    ...(browser ? BOT_BROWSER_TOOLS : []),
    ...(computer ? BOT_COMPUTER_TOOLS : []),
    // Asking the owner to set computer use up on this computer: any main turn of its work (never a subagent or a
    // consult, which have no `own`; the front desk holds no computer at all).
    ...(computer && own?.owner === true ? [BOT_COMPUTER_REQUEST_TOOL] : []),
    ...(threads ? BOT_THREAD_READ_TOOLS : []),
    ...(threads === 'all' ? BOT_THREAD_ACT_TOOLS : []),
    ...(schedules ? BOT_SCHEDULE_READ_TOOLS : []),
    ...(schedules === 'all' ? BOT_SCHEDULE_ACT_TOOLS : []),
    // A secret's command is a command: only where the turn runs commands (work with "run commands"; never the chat). A
    // bound service's read is a quick call: the chat makes it too, within its budgets.
    ...(secrets ? BOT_SECRET_TOOLS.filter((tool) => tool !== 'secret_run' || manifest.tools.includes('shell')) : []),
    ...(shared?.commandRun && manifest.tools.includes('shell') ? [BOT_COMMAND_TOOL] : []),
    ...(quickActions ? BOT_QUICK_ACTION_TOOLS : []),
    ...(skills.length || allSkills || extensions.length ? ['skill_list', 'skill_load'] : []),
    ...(own?.escalate ? ['permission_ask'] : []),
    ...(own?.consult ? ['consult'] : []),
    ...(own?.workWaiting ? ['work_wait'] : []),
    ...(!own?.frontDesk && own?.workStart ? ['work_start'] : []),
    ...(own?.scheduled ? ['schedule_done'] : []),
    // Always on, like memory: the listing of the owner's MCP servers, so the bot can ask for the right one, and its own
    // profile, so it can say who it is and what it holds.
    ...(own?.memory ? [...BOT_MEMORY_TOOLS, ...BOT_ITEM_TOOLS, BOT_MCP_LIST_TOOL, BOT_PROFILE_TOOL] : []),
    // Mousse's own file tools, with memory: they reach only the bot's folders and what its file access allows, each open
    // checked, so a runtime that reads only by running commands (Codex) still reads the folders its owner allowed.
    ...(own?.memory ? BOT_FILE_TOOLS : []),
    // What runs in its folders, on every turn (chat, work, consults and subagents alike), so it reuses a running server
    // instead of starting another: it only reads.
    ...(input.inGroup ? input.inGroup.ownTools ?? [] : [BOT_RUNNING_TOOL]),
    ...(own?.frontDesk ? BOT_WORK_TOOLS.filter((tool) => tool !== 'watch_start' || own.watcherStart === true) : []),
    ...(own?.frontDesk ? [BOT_OWNER_NAME_TOOL] : []),
    ...(own?.viewAttachments ? [BOT_CHAT_ATTACHMENT_TOOL] : []),
    ...(!own?.frontDesk && own?.timers ? ['remind', ...(own.watcherStart ? ['watch_start'] : [])] : []),
    ...(own?.images ? [BOT_IMAGE_TOOL] : []),
    ...(own?.applets ? [BOT_APPLET_TOOL, BOT_READ_APPLET_TOOL, BOT_PREVIEW_APPLET_TOOL, BOT_ATTACH_TOOL] : []),
    ...(own?.questions ? [BOT_QUESTION_TOOL, BOT_QUESTION_WITHDRAW_TOOL, ...(own.frontDesk ? [BOT_QUESTION_ANSWER_TOOL] : [])] : []),
    ...(shared?.cards ? [BOT_CARD_TOOL, BOT_REPORT_BUG_TOOL] : []),
    ...(shared?.bots ? BOT_MESSAGE_TOOLS : []),
    // An offer for a bot of the computer the owner writes from (`bot_offer`): the chat's alone, refused unless the owner
    // wrote from another computer that takes offers.
    ...(shared?.bots && own?.frontDesk ? [BOT_OFFER_TOOL] : []),
    // A plan for a whole Group, which only its owner's yes carries out: the chat's alone.
    ...(own?.frontDesk ? BOT_GROUP_SETUP_TOOLS : []),
    // A run's turn splits its job among subagents, at any depth, on models from the same list the chat picks work's from.
    ...(shared?.subagents && !own?.frontDesk ? [...BOT_SUBAGENT_TOOLS, 'model_list'] : []),
    // The catalogue's own tools: they reach nothing themselves, and every tool called through them is held to this list.
    ...(own?.catalogue ? [BOT_CATALOGUE_TOOL, ...(own.catalogue === 'use_tool' ? [BOT_USE_TOOL] : [])] : [])
  ])].sort()
  const mcp = [...new Set(manifest.mcp.map((pair) => `${pair.serverId}::${pair.tool}` as const))].sort()
  return {
    ok: true,
    policy: {
      // Built-ins by their runtime names, app tools by theirs, user MCP tools server-qualified.
      tools: { allow: [...new Set([...native.names, ...appTools, ...manifest.mcp.map((pair) => `mcp__${pair.serverId}__${pair.tool}`)])].sort() },
      approvals: 'grants',
      approve: 'host',
      budget,
      authority: { kind: 'bot', digest: input.digest }
    },
    permissions: {
      tools: [...new Set(manifest.tools)].sort(),
      appTools,
      mcp,
      skills,
      ...(allSkills ? { allSkills: true as const } : {}),
      ...(extensions.length ? { extensions } : {}),
      ...(browser ? { browser: true as const } : {}),
      ...(threads ? { threads } : {}),
      ...(profiler ? { profiler: true as const } : {}),
      ...(themes ? { themes: true as const } : {}),
      ...(schedules ? { schedules } : {}),
      ...(secrets ? { secrets: true as const } : {}),
      ...(quickActions ? { quickActions: true as const } : {}),
      ...(own?.catalogue ? { catalogue: own.catalogue } : {}),
      ...(own?.catalogue && own.promptProfile === 'compact' ? { promptProfile: 'compact' as const } : {}),
      workspace: files !== undefined ? { roots: [], access: 'read', writeRoots: [], scratch, files } : null
    }
  }
}

const SUBAGENT_APP: ReadonlySet<string> = new Set(BOT_SUBAGENT_APP_TOOLS)

/**
 * What a run's subagent holds of what its work holds: the built-ins, the owner's MCP tools and skills as
 * they are, and of the Mousse app tools only the web and the browser (`BOT_SUBAGENT_APP_TOOLS`, an allowlist, so an app
 * tool a later build makes grantable never reaches a subagent by itself). The limits stay the work's: its subagents
 * draw on the same counts, spend and time.
 */
export function subagentManifest(manifest: BotManifest): BotManifest {
  return { ...manifest, appTools: manifest.appTools.filter((tool) => SUBAGENT_APP.has(tool)) }
}

const WORK_ONLY: ReadonlySet<string> = new Set(BOT_WORK_ONLY_TOOLS)
const NATIVE_OFF: ReadonlySet<string> = new Set([...BOT_WORK_ONLY_TOOLS, ...BOT_CHAT_NATIVE_OFF])

/**
 * What a chat turn is offered of a grant: everything but commands, the computer and the browser, which its work does
 * (`BOT_WORK_ONLY_TOOLS`). Its web is Mousse's own web tools, never the runtime's (`BOT_CHAT_NATIVE_OFF`), and it keeps
 * the owner's MCP tools, which it reaches through its catalogue. Its quick calls keep to its budgets (`BotQuickCalls`).
 */
export function frontDeskManifest(manifest: BotManifest): BotManifest {
  return {
    ...manifest,
    tools: manifest.tools.filter((tool) => !NATIVE_OFF.has(tool)),
    // A grant may hold the web as a built-in only: in the chat that is Mousse's web tool of the same name.
    appTools: [...new Set([
      ...manifest.appTools.filter((tool) => !WORK_ONLY.has(tool) && tool !== BOT_BROWSER_PERMISSION),
      ...BOT_CHAT_NATIVE_OFF.filter((tool) => (manifest.tools as readonly string[]).includes(tool))
    ])]
  }
}
