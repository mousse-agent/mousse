import { BOT_CATALOGUE_TOOL, BOT_USE_TOOL, catalogueLine, type CatalogueGroup } from '../../../../shared/bots/personal/catalogue'
import { APPLET_GENERATION_GUIDANCE } from '../../../../shared/appletGuidance'
import { BOT_BROWSER_TOOLS } from '../../../../shared/bots/personal/manifest'
import { PROFILER_TOOL_NAMES } from '../../../../shared/diagnostics/profiler'
import { COMPUTER_TOOL_NAMES, COMPUTER_USE_REQUEST_TOOL } from '../../../../shared/computerUse'
import { DEV_GUI_TOOL_NAMES } from '../../../devgui/DevGuiTools'
import { mcpDelegationInstructions } from '../../delegation/guidance'
import {
  APPLETS_BULLET,
  BACKGROUND_BULLET,
  BOTS_REACH_BULLET,
  BROWSER_BULLET,
  COMPUTER_USE_BULLET,
  FILES_ATTACH_BULLET,
  IMAGES_BULLET,
  MESSAGE_PARENT_BULLET,
  ORCHESTRATION_INTRO,
  QUESTION_BULLET,
  QUEUES_BULLET,
  REQUEST_ANSWER_BULLET,
  RUNNING_COMMANDS_BULLET,
  SCHEDULES_BULLET,
  SECRETS_SENTENCES,
  SKILLS_BULLET,
  TERMINAL_READ_BULLET,
  THEMES_BULLET,
  VOICE_SETTINGS_BULLET,
  THREAD_CREATE_BULLET,
  THREAD_READING_BULLET,
  THREAD_SEND_SENTENCES,
  TRACK_WORK_BULLET,
  TURN_USE_BULLET,
  WAKE_UPS_BULLET
} from '../instructions'
import { SUBAGENT_OMITTED_UI_TOOLS } from './authority'
import type { JsonSchema, ToolClass } from './types'

/**
 * A thread's tool catalogue (docs/plans/local-tool-catalogue.md): on a Pi connection with the catalogue on, a thread's
 * requests list only a small core set of Mousse tools in full, plus `tool_catalogue` and `use_tool`. Every other tool it
 * may use stays registered and callable in Pi, but its declaration is left out of every request; the model reads its
 * group with `tool_catalogue` and calls it through `use_tool`. Nothing here depends on the project, the settings of the
 * moment or what a thread looked up, so threads of the same kind send the same fixed prompt. The registry stays the
 * only authority: a call through `use_tool` is checked as a direct call of the tool it names.
 *
 * The group type and its index line are the bot catalogue's (`shared/bots/personal/catalogue.ts`); the guidance of each
 * group is the orchestration text's own bullets about it, word for word (`instructions.ts`).
 */

export const THREAD_CATALOGUE_TOOL = BOT_CATALOGUE_TOOL
export const THREAD_USE_TOOL = BOT_USE_TOOL

/**
 * The Mousse tools a catalogue turn declares in full, when the thread lists them: tasks, questions, the web, the goal,
 * skills, a subagent's message to its parent, and the catalogue's own two. A read-only subagent lists fewer of them, and
 * a chat outside a project has no Pi built-ins (`engine.ts`); each kind's set is still the same for every thread of it.
 */
export const THREAD_CORE_TOOLS: readonly string[] = [
  'task_list', 'task_create', 'task_update', 'task_delete',
  'question_ask', 'question_withdraw',
  'web_search', 'web_fetch',
  'goal_update',
  'skill_list', 'skill_load',
  'message_parent',
  THREAD_CATALOGUE_TOOL, THREAD_USE_TOOL
]

const CORE: ReadonlySet<string> = new Set(THREAD_CORE_TOOLS)

/** Whether a catalogue turn declares `name` in full. */
export function threadCoreTool(name: string): boolean {
  return CORE.has(name)
}

/** The group of the person's own MCP servers' tools: its entry is read from the turn's listing, never from here. */
export const THREAD_MCP_GROUP = 'mcp'

const send = THREAD_SEND_SENTENCES
const bullet = (text: string): string => text.replace(/^- /, '')

/** The groups, in the order the index lists them. Static: the same text for every thread and turn. */
export const THREAD_CATALOGUE: readonly CatalogueGroup[] = [
  {
    id: 'threads',
    line: "find, read and message other threads, here and on the user's other computers, and the owner's bots (thread_send to bot:<name>); wait on or stop a thread",
    tools: ['thread_list', 'thread_search', 'thread_read', 'thread_send', 'thread_wait', 'thread_stop', 'computer_list'],
    guidance: [bullet(THREAD_READING_BULLET), [send.act, send.wait, send.chains, send.retry].join(' '), bullet(BOTS_REACH_BULLET)].join('\n')
  },
  {
    id: 'manage',
    line: "archive, rename, hide or fork a thread, or hand a fork's work back; read or change the messages queued on a thread; add a quick action button",
    tools: ['thread_archive', 'thread_update', 'thread_fork', 'thread_return', 'queue_list', 'queue_update', 'create_quick_action'],
    guidance: bullet(QUEUES_BULLET)
  },
  {
    id: 'delegation',
    line: 'start a subagent for substantial work or a new thread (thread_create), pick a model or another computer for it, continue a subagent (thread_send with subagent)',
    tools: ['thread_create', 'model_list'],
    guidance: [...mcpDelegationInstructions().map(bullet), bullet(THREAD_CREATE_BULLET)].join('\n')
  },
  {
    id: 'requests',
    line: "answer a subagent's or another thread's question or approval",
    tools: ['request_answer'],
    guidance: bullet(REQUEST_ANSWER_BULLET)
  },
  {
    id: 'later',
    line: 'carry on in this thread later without the user writing: at a time, when a thread ends, when a pull request merges, its checks settle or it gets a review; watch a pull request; never sleep or poll',
    tools: ['wake', 'reminder_list', 'reminder_cancel', 'watch_pull_request', 'unwatch_pull_request'],
    guidance: bullet(WAKE_UPS_BULLET)
  },
  {
    id: 'background',
    line: 'wait on a command, CI, a log line or a socket in the background instead of polling; what already runs in your folder',
    tools: ['monitor_start', 'background_run', 'background_stop', 'keep_working', 'running_list'],
    guidance: [bullet(BACKGROUND_BULLET), bullet(RUNNING_COMMANDS_BULLET)].join('\n')
  },
  {
    id: 'terminals',
    line: "the terminals the user has open in this thread (\"the error in my terminal\"), and a thread's Git status and diff",
    tools: ['terminal_read', 'git_status', 'git_diff'],
    guidance: bullet(TERMINAL_READ_BULLET)
  },
  {
    id: 'schedules',
    line: 'scheduled jobs that run later or on a cadence ("every Monday"), only when the user asks',
    tools: ['schedule_list', 'schedule_create', 'schedule_update', 'schedule_pause', 'schedule_run', 'schedule_delete'],
    guidance: bullet(SCHEDULES_BULLET)
  },
  {
    id: 'browser',
    line: 'a browser to open pages, click, type and read them, when web_fetch is not enough',
    tools: BOT_BROWSER_TOOLS,
    guidance: bullet(BROWSER_BULLET)
  },
  {
    id: 'showing',
    line: 'charts, comparisons, calculators and dashboards as applets under your reply; handing the user a file',
    tools: ['publish_applet', 'read_applet', 'preview_applet', 'files_attach'],
    guidance: [bullet(APPLETS_BULLET), bullet(FILES_ATTACH_BULLET), APPLET_GENERATION_GUIDANCE.trim()].join('\n')
  },
  {
    id: 'themes',
    line: 'how Mousse looks (dark mode, colors, wallpaper), only when the user asks',
    tools: ['theme_read', 'theme_set'],
    guidance: bullet(THEMES_BULLET)
  },
  {
    id: 'voice',
    line: 'voice chat settings (speaking speed, filler cues) and ending voice chat, only in voice chat and when the person asks',
    tools: ['voice_settings_read', 'voice_settings_set', 'voice_chat_end'],
    guidance: bullet(VOICE_SETTINGS_BULLET)
  },
  {
    id: 'computer',
    line: 'apps on this computer: windows, clicks, typing',
    tools: [...COMPUTER_TOOL_NAMES, COMPUTER_USE_REQUEST_TOOL],
    guidance: bullet(COMPUTER_USE_BULLET)
  },
  {
    id: 'secrets',
    line: 'an API key, token or password you need from the user, or a saved one the user asks for',
    tools: ['secret_request', 'secret_run', 'secret_list', 'secret_read'],
    guidance: SECRETS_SENTENCES.how
  },
  {
    id: 'automations',
    line: 'automation drafts and turning automations on, only when the user asks',
    tools: ['automation_draft_save', 'automation_ask', 'automation_list', 'automation_update', 'automation_pause', 'automation_enable'],
    guidance: ''
  },
  {
    id: 'extensions',
    line: "side panels of installed extensions beside this conversation",
    tools: ['extension_panel_list', 'extension_panel_open'],
    guidance: ''
  },
  {
    id: 'mousse',
    line: "a bug report about Mousse; why Mousse is slow or uses a lot of memory; Mousse's own window in development builds",
    tools: ['report_bug', ...PROFILER_TOOL_NAMES, ...DEV_GUI_TOOL_NAMES],
    guidance: ''
  },
  {
    id: THREAD_MCP_GROUP,
    line: "the tools of the user's own MCP servers, which the turn's tool line names",
    tools: [],
    guidance: "These are the tools of the user's own MCP servers, as this turn offers them. Read one's arguments with tool_catalogue {\"tool\": \"<name>\"} before you call it with use_tool."
  }
]

const GROUPS: ReadonlyMap<string, CatalogueGroup> = new Map(THREAD_CATALOGUE.map((group) => [group.id, group]))
const GROUP_OF: ReadonlyMap<string, string> = new Map(THREAD_CATALOGUE.flatMap((group) => group.tools.map((tool) => [tool, group.id] as const)))

/** Groups visible for the thread's role, filtered against `SUBAGENT_OMITTED_UI_TOOLS`. */
export function threadCatalogueGroups(options?: { subagent?: boolean }): readonly CatalogueGroup[] {
  if (!options?.subagent) return THREAD_CATALOGUE
  const out: CatalogueGroup[] = []
  for (const group of THREAD_CATALOGUE) {
    if (group.id === THREAD_MCP_GROUP) {
      out.push(group)
      continue
    }
    const keptTools = group.tools.filter((tool) => !SUBAGENT_OMITTED_UI_TOOLS.has(tool))
    if (keptTools.length === 0) continue
    if (keptTools.length === group.tools.length) {
      out.push(group)
      continue
    }
    // Group partially trimmed for subagents (e.g. `showing` keeps `files_attach` without applet guidance).
    out.push({
      ...group,
      line: group.id === 'showing' ? 'handing the user a file' : group.line,
      tools: keptTools,
      guidance: group.id === 'showing' ? bullet(FILES_ATTACH_BULLET) : group.guidance
    })
  }
  return out
}

export function threadCatalogueGroup(id: string, options?: { subagent?: boolean }): CatalogueGroup | undefined {
  if (!options?.subagent) return GROUPS.get(id)
  return threadCatalogueGroups(options).find((group) => group.id === id)
}

/** The group a catalogued tool sits in, if any. */
export function threadCatalogueGroupOf(tool: string): string | undefined {
  return GROUP_OF.get(tool)
}

/**
 * The words about `clientRequestId` a Pi thread is never told: Pi's call id is the retry key of every call, so a value
 * the model gives is dropped. Whole sentences go; a parenthesis inside a sentence goes with its leading space.
 */
const PI_DROPPED: readonly string[] = [
  ` ${THREAD_SEND_SENTENCES.retry}`,
  ' Pass a clientRequestId and reuse it to retry: you get the same thread back, never a second one.',
  ' (retry with the same clientRequestId, never a new one)',
  ' (retry with the same clientRequestId)'
]

/** A group's guidance as a Pi thread reads it: without the words about `clientRequestId`. */
export function piGuidance(text: string): string {
  let out = text
  for (const dropped of PI_DROPPED) out = out.split(dropped).join('')
  return out
}

/**
 * The words about `clientRequestId` in Mousse tools' descriptions, as a Pi thread's lookup shows them: each with what
 * stays. A retry under a fresh Pi call id is a new call, so a description that told the model to reuse a key would
 * promise a guard Pi's calls do not have (`thread_create` would start a second thread). Every catalogued tool's
 * description is checked for the word (`threadCatalogueRegistry.test.ts`), so a new one is added here.
 */
const PI_DESCRIPTION_DROPPED: ReadonlyArray<readonly [string, string]> = [
  [' Pass a clientRequestId and reuse it to retry: the same thread comes back, never a second one, and a first message that was not sent is sent.', ''],
  [': call again with the same clientRequestId, which continues the same launch and never sends twice)', ')'],
  [' After delivery, a fresh clientRequestId sends the same text again. Reuse the earlier clientRequestId to get its result.', ''],
  [' (the same clientRequestId never starts it twice, under any name, and Mousse sends you the result without notify)', ' (Mousse sends you the result without notify)'],
  [' (call again with the same clientRequestId: it is never sent twice)', ''],
  [' (call again with the same clientRequestId to get its first answer; it never acts twice)', ''],
  [', or a retry with the same clientRequestId,', '']
]

/** A Mousse tool's description as a Pi thread's lookup shows it: without the words about `clientRequestId`. */
export function piDescription(text: string): string {
  let out = text
  for (const [dropped, kept] of PI_DESCRIPTION_DROPPED) out = out.split(dropped).join(kept)
  return out
}

/** The catalogue's rule in the base text: when to read a group, and how to call its tools. */
export const THREAD_CATALOGUE_RULE = `- Beyond the tools you see, more come in the groups below. When a request fits a group, read it with ${THREAD_CATALOGUE_TOOL} {"group": "<id>"} the first time in a conversation, then call its tools with ${THREAD_USE_TOOL} {"tool": "<name>", "arguments": {...}}; its entry counts as these instructions. Never answer in chat or use the shell instead, and never say a tool is missing before you look.`

/** The index of the base text: one line per group for the thread's role. */
export function threadCatalogueIndex(options?: { subagent?: boolean }): string {
  return ['Tool groups:', ...threadCatalogueGroups(options).map(catalogueLine)].join('\n')
}

/**
 * The session text of a catalogue turn, in place of the orchestration text and the applet guide: the introduction, the
 * catalogue's rule, the task and question rules, the safety and message rules, and the group index.
 */
export function threadCatalogueInstructions(options?: { subagent?: boolean }): string {
  return [
    ORCHESTRATION_INTRO,
    '',
    THREAD_CATALOGUE_RULE,
    TRACK_WORK_BULLET,
    QUESTION_BULLET,
    MESSAGE_PARENT_BULLET,
    `- ${send.notices} ${send.agentMessages}`,
    SKILLS_BULLET,
    IMAGES_BULLET,
    TURN_USE_BULLET,
    `- ${SECRETS_SENTENCES.never}`,
    '',
    threadCatalogueIndex(options)
  ].join('\n')
}

/**
 * The turn line of a catalogue turn (`turnPreamble`): the core tools usable now and the groups with at least one usable
 * tool, from the turn's "usable now" names. The person's MCP servers are added by the Pi engine from its own listing.
 */
export function threadCatalogueUsable(usable: readonly string[], options?: { subagent?: boolean }): { tools: string[]; groups: string[] } {
  const tools = usable.filter(threadCoreTool)
  const groups = threadCatalogueGroups(options).filter((group) => group.tools.some((tool) => usable.includes(tool))).map((group) => group.id)
  return { tools, groups }
}

/** At most this many of a server's tools are named in the turn line, and listed in the `mcp` entry. */
export const MCP_TURN_LINE_TOOLS = 8
export const MCP_ENTRY_TOOLS = 40

/** The turn line's part about the person's MCP servers: each server with up to 8 of its tool names. Empty: none. */
export function mcpServersLine(tools: ReadonlyArray<{ name: string; server?: string }>): string {
  const servers = new Map<string, string[]>()
  for (const tool of tools) {
    const server = tool.server || 'MCP'
    servers.set(server, [...(servers.get(server) ?? []), tool.name])
  }
  if (!servers.size) return ''
  const parts = [...servers].map(([server, names]) => {
    const more = names.length - MCP_TURN_LINE_TOOLS
    return `${server} (${names.slice(0, MCP_TURN_LINE_TOOLS).join(', ')}${more > 0 ? ` and ${more} more` : ''})`
  })
  return `The user's MCP servers (group mcp): ${parts.join('; ')}.`
}

/**
 * The per-connection switch (`ProviderInstanceConfig.config.toolCatalogue`). For a Pi connection's threads `auto` (or no
 * setting) is on like `on`; for its bots `auto` is compact on a local server only (`botPromptProfile`).
 */
export type ToolCatalogueSwitch = 'auto' | 'on' | 'off'

/**
 * Whether a Pi connection's threads get the catalogue: on unless its switch is `off`, on cloud and local servers alike,
 * so every thread starts from the same small fixed prompt and the person's MCP tools never grow it.
 */
export function toolCatalogueOn(config: Record<string, unknown> | undefined): boolean {
  return config?.toolCatalogue !== 'off'
}

/** A tool as a catalogue turn declares it to Pi. */
export interface CatalogueDeclaration {
  name: string
  description: string
  inputSchema: JsonSchema
  class: ToolClass
}

/** `tool_catalogue` and `use_tool` as a thread's catalogue turn declares them: their schemas never change. */
export const THREAD_CATALOGUE_DECLARATIONS: readonly CatalogueDeclaration[] = [
  {
    name: THREAD_CATALOGUE_TOOL,
    description: 'Read a group of Mousse tools your instructions name: how to use them and each tool\'s arguments. Or read one tool by name. Read a group the first time you need it in a conversation; its entry counts as your instructions.',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: `The group to read (${THREAD_CATALOGUE.map((group) => group.id).join(', ')}).` },
        tool: { type: 'string', description: 'One tool to read instead, by name.' }
      },
      additionalProperties: false
    },
    class: 'read'
  },
  {
    name: THREAD_USE_TOOL,
    description: 'Call a Mousse tool by the name tool_catalogue gives it, with its arguments. It runs exactly as that tool, with the same permissions.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'The tool to call.' },
        arguments: { type: ['object', 'string'], description: 'Its arguments, as tool_catalogue shows them. Leave out when it takes none.' }
      },
      required: ['tool']
    },
    class: 'mutation'
  }
]

/** A tool of an entry: its declaration when the turn may use it, or why not. */
export type EntryTool = { name: string; description: string; inputSchema: JsonSchema } | { name: string; why: string }

/** How a tool's arguments read in an entry or a refusal. */
export function argumentsLine(schema: JsonSchema): string {
  return `Arguments: ${JSON.stringify(schema)}`
}

/** A group's entry: its guidance as a Pi thread reads it, how to call its tools, and each tool or why it is not usable. */
export function renderThreadEntry(group: CatalogueGroup, tools: readonly EntryTool[], more?: string): string {
  const lines = [`# ${group.id}`]
  const guidance = piGuidance(group.guidance)
  if (guidance) lines.push(guidance)
  const usable = tools.filter((tool): tool is Extract<EntryTool, { description: string }> => 'description' in tool)
  if (usable.length) lines.push('', `Call these with ${THREAD_USE_TOOL} {"tool": "<name>", "arguments": {...}}. Each runs exactly as if you called it directly.`)
  for (const tool of usable) lines.push('', `## ${tool.name}`, tool.description, argumentsLine(tool.inputSchema))
  if (more) lines.push('', more)
  const not = tools.filter((tool): tool is Extract<EntryTool, { why: string }> => 'why' in tool)
  if (not.length) lines.push('', 'Not usable now:', ...not.map((tool) => `- ${tool.name}: ${tool.why}`))
  if (!usable.length && !not.length && !more) lines.push('', 'None of these tools are usable in this thread.')
  return lines.join('\n')
}

/** The catalogue's answer to a name no group holds: the index and the closest names. */
export function unknownToolAnswer(name: string, known: readonly string[], options?: { subagent?: boolean }): string {
  const closest = closestNames(name, known)
  return [
    `There is no tool named ${name} here.${closest.length ? ` The closest: ${closest.join(', ')}.` : ''} Read a group with ${THREAD_CATALOGUE_TOOL} {"group": "<id>"} to see its tools.`,
    threadCatalogueIndex(options)
  ].join('\n')
}

/** Up to three of `names` closest to `name`: sharing a word of it first, then by edit distance. */
export function closestNames(name: string, names: readonly string[]): string[] {
  const wanted = name.toLowerCase()
  const words = wanted.split(/[^a-z0-9]+/).filter((word) => word.length > 2)
  const score = (candidate: string) => {
    const shared = words.filter((word) => candidate.includes(word)).length
    return shared * 100 - distance(wanted, candidate)
  }
  return [...new Set(names)].map((candidate) => ({ candidate, score: score(candidate) })).filter(({ score }) => score > -6).sort((a, b) => b.score - a.score).slice(0, 3).map(({ candidate }) => candidate)
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i += 1) {
    let previous = row[0]!
    row[0] = i
    for (let j = 1; j <= b.length; j += 1) {
      const kept = row[j]!
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1))
      previous = kept
    }
  }
  return row[b.length]!
}

/** Pi's own tools: a `use_tool` naming one is told to call it directly. */
export const PI_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set(['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'powershell'])

/**
 * A Mousse tool's input schema as Pi's model reads it: without `clientRequestId`. Pi's extension sends Pi's own call id
 * in its place on every call (`extension/index.ts`), so a value the model chose would never be read. The catalogue shows
 * and checks this schema too (`tool_catalogue`, `use_tool`).
 */
export function piFacingSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const properties = schema.properties as Record<string, unknown> | undefined
  if (!properties || !Object.hasOwn(properties, 'clientRequestId')) return schema
  const { clientRequestId: _unread, ...rest } = properties
  const required = schema.required
  return { ...schema, properties: rest, ...(Array.isArray(required) ? { required: required.filter((name) => name !== 'clientRequestId') } : {}) }
}
