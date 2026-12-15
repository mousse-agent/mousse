import { createHash } from 'node:crypto'
import type { ToolCall } from '@earendil-works/pi-ai'
import { PERMISSION_KEYS } from '../../../../shared/permissionKeys'
import { APPROVALS_REFUSED_MESSAGE } from '../../../../shared/harness/types'
import type { PermissionMode } from '../../../../shared/permissionMode'
import type { PendingUserQuestions, UserQuestionAnswers } from '../../../../shared/types'
import type { ApprovalTag } from '../../../orchestrator/UserQuestionService'
import type { AgentToolAccess } from '../../../agents/WorkspaceAccessPolicy'
import { authorizeDefinitionCall, definitionRefusal, definitionToolGranted, takeAuthorizedCall, withoutTransportFields } from '../../../agentDefinitions/definitionGate'
import { botMayBeOffered } from '../../../../shared/bots/personal/manifest'
import { BOT_CATALOGUE_TOOL, BOT_USE_TOOL, botCatalogueGroupOf, botCatalogueIndex, botCoreTool, type BotPromptProfile } from '../../../../shared/bots/personal/catalogue'
import { botAppToolRefusal } from '../../../../shared/bots/personal/walls'
import { useToolArguments } from '../../../../shared/cuaActivity'
import { validateToolArguments } from '@earendil-works/pi-ai'
import {
  argumentsLine,
  MCP_ENTRY_TOOLS,
  PI_BUILTIN_TOOL_NAMES,
  piDescription,
  piFacingSchema,
  renderThreadEntry,
  THREAD_CATALOGUE_DECLARATIONS,
  THREAD_MCP_GROUP,
  threadCatalogueGroup,
  threadCatalogueIndex,
  closestNames,
  threadCoreTool,
  unknownToolAnswer,
  type EntryTool
} from './threadCatalogue'
import { botVariantSays, canonicalToolCall, canonicalToolName, isBotVariant, isRunningVariant, isToolAlias, namesBot, runsUnderOwnName, toolVariants } from '../../../../shared/toolAliases'
import type { McpToolDescriptor } from '../../../../shared/integrations'
import type { IntegrationActor } from '../../../../shared/integrations/actor'
import type { McpToolCallResult } from '../../../../shared/integrations/results'
import type { McpManager } from '../../../integrations/mcp/McpManager'
import type { RelayAdmission, RelayGrant } from '../relay/types'
import { callForBot, type BotMcp } from '../../../bots/mcp/BotMcp'
import { localizeIsoTimes } from '../../../bots/memory/render'
import type { AppToolTurns } from './turns'
import { botCompactTool, compactDeclaration } from './botCompactSchemas'
import type { AgentAccessLevel } from '../../../../shared/settings'
import {
  ACCESS_CLASSES,
  McpToolError,
  plainSchema,
  refusalOutcome,
  TOOL_CLASSES,
  type AppToolTurn,
  type JsonSchema,
  type McpCaller,
  type MousseTool,
  type ToolCallContext,
  type ToolLedger,
  type ToolListing,
  type ToolOutcome,
  type ToolTimeline
} from './types'
import { asRefusal, readRefusal, refused, refusalText } from './refusal'
import { threadLink } from '../../../../shared/threadLink'
import { declaredThreadArgs, locatedThreadArgs, withCandidates, withElsewhereFix, type DeclaredThread, type LocatedThread, type ThreadHomes } from './threadHomes'
import { addressedArgs, familyPage, fanOutCalls, fanOutRow, fanOutRows, idleRow, notSentRow, OUT_OF_REACH, withAddress, type ThreadAddresses } from './addressedCall'
import { ADDRESSED_TOOLS, botReachSends, type BotReach } from '../../addressing'
import { BOT_SEND_TOOL } from '../../../../shared/bots/personal/botMessages'
import { delegableTurn, hostingTurn, type CallAttribution } from '../../nativeHelpers'
import {
  compileTool,
  heldBeforeArguments,
  listsTool,
  offeredThisTurn,
  parentHolds,
  READ_ONLY_TOOL_NAMES,
  toolNeeds,
  userMcpForReader,
  userMcpSource,
  type AskFirst,
  type CompiledTool,
  type ToolAccessPolicy
} from './authority'

export { READ_ONLY_TOOL_NAMES, type ToolAccessPolicy } from './authority'

/**
 * What a call that waited for a run the provider started (`awaitLiveRun`) learns: the run it must act as,
 * or `null` when that run never became active (it timed out, was cancelled or its thread was deleted).
 */
export interface LiveRunGate {
  runId: string | null
}

/** How a native runtime's Mousse MCP calls are tied to the turn that made them (PR 2 §2). */
export type McpTurnBinding = 'per_call' | 'drained_turn' | 'rotate'

/** The input key a `per_call` runtime stamps with its turn token; stripped before the handler. */
export const TURN_TOKEN_KEY = '_mousse_turn'
/** The input key a runtime that tags calls by attempt (the Pi RPC engine) stamps. */
export const ATTEMPT_TOKEN_KEY = '_mousse_attempt'

/** The credential an MCP request's bearer resolved to (`McpAuthority`). */
export interface McpCredentialAuthority {
  threadId: string
  /** The run the credential is bound to; never re-pointed by a call. */
  runId: string
  provider: string
  /** The level the credential recorded for this run (SPEC §15.1); it no longer limits anything. */
  accessLevel: AgentAccessLevel
  binding: McpTurnBinding
  /** The MCP relay the turn attached (`RelayGrant`), copied from the credential; absent: none. */
  relay?: RelayGrant
  /** Still live and of the thread's current runtime epoch (re-read after any wait). */
  current(): boolean
}

export interface McpCallRequest {
  credential: McpCredentialAuthority
  /** Stable id of this call; derives the `clientRequestId` of the commands it issues. */
  toolCallId: string
  /** Aborted when the HTTP request closes or the caller's turn ends. */
  signal: AbortSignal
  /**
   * Set when the call is not the hosting run's own (docs/plans/tool-api.md §2.7): a native helper's, or one nothing ties
   * to the run while a helper may be running. It holds the run's delegable authority only (`delegableTurn`).
   */
  helper?: Exclude<CallAttribution, { kind: 'host' }>
}

export interface ToolRegistryOptions {
  /** The thread's active run (`starting|running|finalizing`), or null when it has none. */
  activeRunId(threadId: string): string | null
  /**
   * A run is about to become the thread's active one (a turn its provider started itself, not yet
   * running): a call waits for it, so it acts as that run and not as the one that just ended.
   */
  awaitLiveRun?(threadId: string): Promise<LiveRunGate | undefined> | undefined
  /** SPEC §12.6 tool ledger of the caller's run, for MCP calls; undefined skips it. */
  toolLedger?(runId: string): ToolLedger | undefined
  /** The thread is a read-only (`shared`) delegated child; it may call only `reads` and `readOnlySafe` tools. */
  readOnlyThread?(threadId: string): boolean
  /**
   * Whether a user MCP server is hidden from the thread (Mousse Extensions Rule 7, as the relay's `hiddenServer`): an
   * extension's server the caller-aware policy does not allow (a bot-launched thread's unconnected extension, a thread
   * mute, a thread policy `off`). Hidden servers are neither listed nor called through the proxy.
   */
  hiddenServer?(threadId: string, installationId: string): boolean
  /**
   * The run's task tree is rooted in a webhook delivery (`rootedInWebhook`): it never takes the owner's actions in
   * `WEBHOOK_ROOTED_REFUSED`. Absent: no run is.
   */
  rootedInWebhook?(runId: string): boolean
  /** The thread is a Mousse subagent, from its lineage (its refusals are reported up its tree). */
  subagentThread?(threadId: string): boolean
  /** The thread a subagent's lineage names as its parent; undefined for a thread that is not a subagent. */
  parentThread?(threadId: string): string | undefined
  /**
   * A subagent was refused a capability it lacks (§2.4): the owner tells `to` (its parent, which holds it, or the root of
   * its tree, which names what would give it) the first time for each capability of the work, and never again.
   */
  reportLacks?(report: LacksReport): void
  /** The thread's role when it is a personal bot's thread; bot tools are listed only there. */
  botRole?(threadId: string): 'activation' | 'context' | 'subagent' | undefined
  /** The turns registered by the `turn.start` executor; MCP calls act only inside one. */
  turns?: AppToolTurns
  /**
   * The permission mode the caller's run enforces, from its attempt's binding (never from a
   * mode). Without it, or when it knows no mode, an `editsWorkspace` or `changesSettings` tool asks as under Ask:
   * a missing mode never lets a change through unasked.
   */
  permissionModeFor?(runId: string): PermissionMode | undefined
  /** Asks the thread's user to approve a call (an approval request: see `ApprovalTag`). */
  askApproval?(threadId: string, questions: PendingUserQuestions['questions'], options: { signal: AbortSignal; approval: ApprovalTag }): Promise<UserQuestionAnswers>
  /** Without it a `readsOthers` or `managesOthers` tool reaches the caller's own thread only. */
  access?: ToolAccessPolicy
  /**
   * The user's own MCP servers, proxied for a runtime Mousse sends its tools to per turn (a driver
   * with `userMcp: 'proxy'`: Pi's agent). Without it no user MCP tool is listed or called.
   */
  userMcp?: UserMcpProxy
  /**
   * A personal bot's MCP calls (`BotMcp.call`): on Pi, a bot turn is offered its granted MCP tools through the proxy
   * above, and each call runs here once its grant allows it. Absent: no bot turn is offered one.
   */
  botMcp?: Pick<BotMcp, 'call'>
  /** The zone a bot's times are told in (its memory's, as its "Now" line); absent or undefined: times stay in UTC. */
  botTimeZone?(): string | undefined
  /** Resolves the thread tools' `thread` addresses and keeps what each retry key resolved to; absent: `thread` takes ids only. */
  addresses?: ThreadAddresses
  /**
   * Where the thread a call's `threadId` names lives: a link and this computer's qualified id before any check
   * (`declaredThreadArgs`), a plain id written on another computer once the call may read threads (`locatedThreadArgs`).
   * Absent: ids are taken as given.
   */
  threadHomes?: ThreadHomes
}

/** What `ToolRegistryOptions.reportLacks` is told. */
export interface LacksReport {
  /** The subagent that was refused, and the run it was refused in. */
  threadId: string
  runId: string
  tool: string
  lacks: string
  fix?: string
  /** Who is told: its parent, which holds the capability, or the root of its tree, where neither does. */
  to: 'parent' | 'root'
  /** The parent the lineage names; the owner finds the root from it. */
  parentThreadId: string
}

/** `ToolRegistryOptions.userMcp`: the profile's `McpManager`, as the registry uses it. */
export interface UserMcpProxy {
  list(projectPath: string | undefined, actor: IntegrationActor): Promise<McpToolDescriptor[]>
  allowed(providerName: string, projectPath: string | undefined, actor: IntegrationActor): Promise<{ allowed: boolean; reason?: string }>
  call(providerName: string, args: Record<string, unknown>, projectPath: string | undefined, signal: AbortSignal, actor: IntegrationActor, options?: Pick<import('../../../integrations/mcp/McpManager').McpCallOptions, 'assertDispatchActive'>): Promise<McpToolCallResult>
}

/** `UserMcpProxy` over the profile's MCP manager. */
export function userMcpProxy(manager: Pick<McpManager, 'getEnabledTools' | 'isToolCallAllowed' | 'callTool'>): UserMcpProxy {
  return {
    list: (projectPath, actor) => manager.getEnabledTools(projectPath, actor),
    allowed: (name, projectPath, actor) => manager.isToolCallAllowed(name, projectPath, actor),
    call: (name, args, projectPath, signal, actor, options) => manager.callTool(name, args, projectPath, signal, actor, undefined, options)
  }
}

/**
 * A user MCP tool as a runtime is sent it: its own name and schema, effects unknown (`mutation`). `server`: its server's
 * name. `hidden`: a catalogue turn reaches it through `use_tool`, so its declaration is left out of every request.
 */
export type UserMcpListing = Pick<MousseTool, 'name' | 'description' | 'inputSchema' | 'class'> & { server?: string; hidden?: true }

/**
 * A tool as a runtime that takes its tools per turn is sent it (`listForTurn`). `hidden`: a catalogue turn
 * (`AppToolTurn.threadCatalogue`) keeps it registered and callable, but leaves its declaration out of every request.
 */
export type TurnToolListing = Pick<MousseTool, 'name' | 'description' | 'inputSchema' | 'class'> & { hidden?: true }

/** Whether `turn` is `threadId`'s catalogue turn: a thread's, never a bot's or a definition's. */
export function threadCatalogueTurn(turn: AppToolTurn | undefined, threadId?: string): turn is AppToolTurn & { threadCatalogue: true } {
  return Boolean(turn?.threadCatalogue && !turn.bot && !turn.definition && (threadId === undefined || turn.threadId === threadId))
}

/**
 * Whether `turn` is a personal bot's catalogue turn on Pi (docs/plans/bot-context.md §15): its catalogued tools are
 * registered hidden, and its `use_tool` arguments are repaired as Pi repairs a direct call's. Never a definition's.
 */
export function piBotCatalogueTurn(turn: AppToolTurn | undefined, threadId?: string): turn is AppToolTurn & { bot: NonNullable<AppToolTurn['bot']> } {
  return Boolean(turn?.piTools && turn.bot && !turn.definition && turn.bot.catalogue === 'use_tool' && (threadId === undefined || turn.threadId === threadId))
}

/** A bot catalogue turn's `use_tool` on Pi: `arguments` may be left out or sent as a JSON string, as a thread's may. */
export const PI_BOT_USE_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    tool: { type: 'string', description: 'The tool to call, by the name tool_catalogue gives it.' },
    arguments: { type: ['object', 'string'], description: 'Its arguments, as its schema in tool_catalogue says. Leave out when it takes none.' }
  },
  required: ['tool']
} as const

/** A bot's answer to a name it holds no tool by: the closest names it holds, then its groups (less the switched-off). */
function botUnknownToolAnswer(name: string, held: readonly string[], off: ReadonlySet<string>, profile: BotPromptProfile = 'full'): string {
  const closest = closestNames(name, held)
  return [
    `You have no tool named ${name}.${closest.length ? ` The closest: ${closest.join(', ')}.` : ''} Read a group with ${BOT_CATALOGUE_TOOL} {"group": "<id>"} to see its tools.`,
    botCatalogueIndex(off, profile)
  ].join('\n')
}

/**
 * A `use_tool` call of a catalogue turn, unwrapped: the tool it names, its checked arguments and its Pi-facing schema.
 * No schema for a tool the turn may not use now: its call is refused with its reason, never with its schema.
 */
interface ThreadUseTool {
  name: string
  calledAs: string
  tool: MousseTool | undefined
  args: Record<string, unknown>
  schema?: JsonSchema
}

/** A bot catalogue turn's `use_tool` call, unwrapped (`unwrapBotUseTool`): as `ThreadUseTool`, with its retry key. */
interface BotUseTool extends ThreadUseTool {
  clientRequestId?: string
}

/** A user MCP tool's description as a runtime is sent it. */
function userMcpDescription(tool: McpToolDescriptor): string {
  return tool.description || `Call ${tool.toolName} on MCP server ${tool.serverName}.`
}

/** A user MCP tool's input schema as a runtime is sent it: an object schema, or one that takes any object. */
function userMcpSchema(tool: Pick<McpToolDescriptor, 'inputSchema'>): JsonSchema {
  return tool.inputSchema && (tool.inputSchema as { type?: unknown }).type === 'object' ? tool.inputSchema : { type: 'object', additionalProperties: true }
}

/**
 * A catalogue `use_tool` call's outcome: a refusal of its arguments (`invalid_arguments`) with the schema of the tool it
 * named added (`withArguments`), when the turn may use that tool; any other outcome as it is.
 */
function withSchemaOnArgumentRefusal(outcome: ToolOutcome, schema: JsonSchema | undefined): ToolOutcome {
  return schema && outcome.isError && readRefusal(outcome.text)?.code === 'invalid_arguments' ? withArguments(outcome, schema) : outcome
}

/** Above this, a refusal lists the accepted fields instead of the whole schema; tool_catalogue still gives it in full. */
const REFUSAL_SCHEMA_MAX_CHARS = 2000
const REFUSAL_ENUM_PREVIEW = 8
const REFUSAL_FIELDS_MAX_CHARS = 1500

/**
 * The arguments line a refusal of a tool's arguments ends with: the whole schema while it is short, else a summary of
 * its top-level fields (required ones marked) so a model is not sent kilobytes of schema on every miss.
 */
export function refusalArgumentsLine(schema: JsonSchema): string {
  const full = argumentsLine(schema)
  if (full.length <= REFUSAL_SCHEMA_MAX_CHARS) return full
  const properties = ((schema as { properties?: Record<string, unknown> }).properties ?? {}) as Record<string, { type?: unknown; enum?: unknown; anyOf?: unknown }>
  const required = new Set(Array.isArray((schema as { required?: unknown }).required) ? ((schema as { required: string[] }).required) : [])
  const kind = (field: { type?: unknown; enum?: unknown; anyOf?: unknown }): string => {
    if (Array.isArray(field.enum)) {
      const shown = field.enum.slice(0, REFUSAL_ENUM_PREVIEW).map(String).join('|')
      return field.enum.length > REFUSAL_ENUM_PREVIEW ? `${shown}|... (+${field.enum.length - REFUSAL_ENUM_PREVIEW} more)` : shown
    }
    return typeof field.type === 'string' ? field.type : Array.isArray(field.type) ? field.type.join('|') : field.anyOf ? 'one of several shapes' : 'any'
  }
  const fields = Object.entries(properties).map(([name, field]) => `${name}${required.has(name) ? ' (required)' : ''}: ${kind(field ?? {})}`)
  const closed = (schema as { additionalProperties?: unknown }).additionalProperties === false ? ' No other fields.' : ''
  const listed = fields.join('; ') || 'none'
  const bounded = listed.length > REFUSAL_FIELDS_MAX_CHARS ? `${listed.slice(0, REFUSAL_FIELDS_MAX_CHARS)}...` : listed
  return `Accepted fields: ${bounded}.${closed} Read the full schema with tool_catalogue {"tool": "<name>"}.`
}

/** A refusal's text with the tool's arguments added to its message, keeping its code and everything else. */
function withArguments(outcome: ToolOutcome, schema: JsonSchema): ToolOutcome {
  try {
    const parsed = JSON.parse(outcome.text) as { refused?: { message?: string } }
    if (!parsed.refused || typeof parsed.refused.message !== 'string') return outcome
    parsed.refused.message = `${parsed.refused.message} ${refusalArgumentsLine(schema)}`
    return { ...outcome, text: JSON.stringify(parsed) }
  } catch {
    return outcome
  }
}

/** An MCP result as a tool outcome: its text blocks and readable stand-ins, then its inline images. */
export function userMcpOutcome(result: McpToolCallResult): ToolOutcome {
  const texts: string[] = []
  const images: Array<{ data: string; mimeType: string }> = []
  for (const block of result.content ?? []) {
    if (block.type === 'text') texts.push(block.text)
    else if (block.type === 'image' && block.data) images.push({ data: block.data, mimeType: block.mimeType })
    else if (block.type === 'image') texts.push(`[image ${block.mimeType}${block.bytes ? `, ${block.bytes} bytes` : ''}${block.artifactId ? `; artifact=${block.artifactId}` : ''}]`)
    else if (block.type === 'resource_link') texts.push(`[resource ${block.uri}]`)
    else if (block.type === 'resource') texts.push(block.text ?? `[resource ${block.uri ?? 'untyped'}]`)
    else texts.push(`[${block.rawType}]`)
  }
  if (result.structuredContent !== undefined) texts.push(`structuredContent: ${JSON.stringify(result.structuredContent)}`)
  const text = texts.length ? texts.join('\n') : result.text || (result.isError ? 'The MCP tool returned an error.' : '')
  return { text, ...(result.isError ? { isError: true } : {}), ...(images.length ? { images } : {}) }
}

/** Every property name an input schema declares, at any depth. */
function schemaPropertyNames(schema: unknown, depth = 0): string[] {
  if (!schema || typeof schema !== 'object' || depth > 8) return []
  const out: string[] = []
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [name, inner] of Object.entries(value as Record<string, unknown>)) out.push(name, ...schemaPropertyNames(inner, depth + 1))
    } else out.push(...schemaPropertyNames(value, depth + 1))
  }
  return out
}

/**
 * The thread-id inputs of a tool the central check does not cover. The check reads `threadId` of a
 * `readsOthers`, `managesOthers`, `writesThreads` or `editsWorkspace` tool; any other input that names a thread
 * (`sourceThreadId`, `threadIds`, ...) and `threadId` of any other class must be declared as checked
 * by the tool's own `authorize` (`checkedInHandler`), so a new tool cannot read another thread by accident.
 */
function uncoveredThreadArgs(tool: MousseTool): string[] {
  if (tool.authorize?.where?.trim()) return []
  const covered = tool.access === 'readsOthers' || tool.access === 'managesOthers' || tool.access === 'writesThreads' || tool.access === 'editsWorkspace'
  return [...new Set(schemaPropertyNames(tool.inputSchema))].filter((name) => {
    if (!/^(?:\w*ThreadIds?|threadIds?)$/i.test(name)) return false
    return !(name === 'threadId' && covered)
  })
}

/** `clientRequestId` as a tool that does not keep its first result declares it: the key a retry reuses. */
const RETRY_KEY_SCHEMA: JsonSchema = {
  type: 'string',
  description: 'Reuse only to retry the same call.'
}

/** Each schema with `clientRequestId` added, kept so a schema read twice is the same object. */
const retryKeyed = new WeakMap<object, JsonSchema>()

/** `schema` with `clientRequestId` among its properties, when it is an object schema that does not have it yet. */
function withRetryKey<T extends JsonSchema | undefined>(schema: T): T {
  if (!schema || typeof schema !== 'object') return schema
  const properties = (schema as { properties?: Record<string, JsonSchema> }).properties
  if ((schema as { type?: unknown }).type !== 'object' || properties?.clientRequestId) return schema
  let keyed = retryKeyed.get(schema)
  if (!keyed) {
    keyed = { ...schema, properties: { ...(properties ?? {}), clientRequestId: RETRY_KEY_SCHEMA } } as JsonSchema
    retryKeyed.set(schema, keyed)
  }
  return keyed as T
}

/**
 * A tool as it is registered: one that changes something declares `clientRequestId` in its input schemas. A view
 * over the tool rather than a copy, so a schema or description the tool computes when read (the schedule tools'
 * limits) stays current.
 */
function declaringRetryKey(tool: MousseTool): MousseTool {
  if (READ_ONLY_TOOL_NAMES.has(tool.name) && !ADDRESSED_TOOLS[tool.name]) return tool
  return new Proxy(tool, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver)
      if (key !== 'inputSchema' && key !== 'botInputSchema') return value
      // A thread tool also takes its thread by address (`addressedCall.ts`).
      const schema = withAddress(target.name, value as JsonSchema | undefined)
      return READ_ONLY_TOOL_NAMES.has(target.name) ? schema : withRetryKey(schema)
    }
  })
}

/**
 * Which bots `bot:` may name: the owner's other bots for a bot turn that holds `bot_send` (its chat, its work and its
 * work's subagents alike, as `compileBotThread` grants it); for any other thread, only the bot that started it, read
 * from the thread, never from the bots' store.
 */
export function botReachOf(turn: AppToolTurn): BotReach {
  if (!turn.bot) return 'own'
  return turn.bot.appTools.has(BOT_SEND_TOOL) ? 'others' : 'none'
}

/** `list_delegations`' rows as `thread_read view: delegations` returns them: the thread they belong to, then the rows. */
function delegationsView(threadId: string, outcome: ToolOutcome): ToolOutcome {
  let rows: unknown
  try {
    rows = JSON.parse(outcome.text)
  } catch {
    return outcome
  }
  return Array.isArray(rows) ? { ...outcome, text: JSON.stringify({ threadId, link: threadLink(threadId), view: 'delegations', delegations: rows }) } : outcome
}

/**
 * A call as a gate judges it (`resolveCall`): its canonical name, the variant it is and the arguments it runs with.
 * `via`: it came through a catalogue turn's `use_tool`, and `name` is the tool that names.
 */
export interface ResolvedCall {
  name: string
  variant: string
  args: Record<string, unknown>
  via?: typeof BOT_USE_TOOL
}

/** Where a call stands once its turn is known (`ToolRegistry.call`). */
interface CallSite {
  /** The name the call came under: an old one runs as that old tool, when the turn has it (`variantOf`). */
  calledAs?: string
  threadId: string
  active: string
  turn: AppToolTurn
  credential: McpCredentialAuthority
  boundToken: string
  request: McpCallRequest
}

/** A call as `call` runs it once admitted: the tool's name, its registered tool (none for a user MCP tool), its arguments and where it stands. */
interface RunningCall {
  name: string
  tool: MousseTool | undefined
  args: Record<string, unknown>
  site: CallSite
}

/** The app tools a bot's chat calls within its quick-call budgets: they only read, and may take a while. */
const BOT_CHAT_QUICK_TOOLS: ReadonlySet<string> = new Set(['web_search', 'web_fetch', 'secret_fetch'])

/** What a turn that is no personal bot's is told when it calls a bot's old tool (`isBotVariant`). */
function notBotsTool(calledAs: string): ToolOutcome {
  return refused('unknown_tool', `${calledAs} is a personal bot's tool; you have no tool by that name.`)
}

function notLive(message: string): McpToolError {
  return new McpToolError('mousse_caller_not_live', message)
}

/** A tool as a personal bot's thread reads it: its `botDescription`, `botInputSchema` and `botClass` where it has them. */
function asBotTool(tool: MousseTool): MousseTool {
  return tool.botDescription || tool.botInputSchema || tool.botClass
    ? {
      ...tool,
      ...(tool.botDescription ? { description: tool.botDescription } : {}),
      ...(tool.botInputSchema ? { inputSchema: tool.botInputSchema } : {}),
      ...(tool.botClass ? { class: tool.botClass } : {})
    }
    : tool
}

/**
 * One schema for a thread tool and its bot variants: every property (the first schema that declares one wins; one that
 * two of them type differently, as `thread_create`'s `model`, is either), each argument a variant fixes as one more of
 * its values, and what all of them need. Without the tool's own schema, an argument every variant fixes is needed too,
 * so a call is always one of them.
 */
function botVariantsSchema(own: JsonSchema | undefined, parts: Array<{ variant: MousseTool; fixes: Record<string, unknown> }>): JsonSchema {
  type PropertySchema = JsonSchema & { enum?: unknown[]; type?: unknown; anyOf?: PropertySchema[] }
  type ObjectSchema = { properties?: Record<string, PropertySchema>; required?: string[] }
  const schemas = [...(own ? [own] : []), ...parts.map(({ variant }) => variant.inputSchema)] as ObjectSchema[]
  const properties: Record<string, PropertySchema> = {}
  const typeOf = (schema: PropertySchema) => JSON.stringify(schema.type ?? null)
  for (const schema of schemas)
    for (const [key, value] of Object.entries(schema.properties ?? {})) {
      const kept = properties[key]
      if (!kept) properties[key] = value
      else if (!(kept.anyOf ?? [kept]).some((one) => typeOf(one) === typeOf(value))) properties[key] = { anyOf: [...(kept.anyOf ?? [kept]), value] }
    }
  for (const { fixes } of parts)
    for (const [key, value] of Object.entries(fixes)) {
      const declared = properties[key]
      if (!declared) properties[key] = { type: typeof value === 'number' ? 'integer' : 'string', enum: [value] }
      else if (declared.enum && !declared.enum.includes(value)) properties[key] = { ...declared, enum: [...declared.enum, value] }
    }
  const required = Object.keys(properties).filter((key) =>
    schemas.every((schema) => schema.required?.includes(key)) || (!own && parts.every(({ fixes }) => key in fixes)))
  return { type: 'object', properties, ...(required.length ? { required } : {}) }
}

/** A description's first line, for a list of tools. */
function firstLine(text: string): string {
  const line = text.split('\n')[0]?.trim() ?? ''
  return line.length > 160 ? `${line.slice(0, 157)}...` : line
}

/** Whether `text` names the thread `threadId` as a whole id (not inside another id, such as a request's). */
function namesThread(text: string, threadId: string): boolean {
  const escaped = threadId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^\\w-])${escaped}([^\\w-]|$)`).test(text)
}

/**
 * Tool name → schema, access class, availability and handler, for both transports (PR 2 §2): the
 * Mousse MCP server lists and calls through it with a credential's authority, and the pi loop calls
 * it in process with its own. A caller is never re-pointed to another run: an MCP credential acts
 * only for the run it is bound to, inside that run's registered turn, and a `per_call` runtime's
 * calls must carry that turn's token.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, MousseTool>()
  /** Old tools that run as a variant of their new one (`toolVariant`), by old name: never listed, called only as that. */
  private readonly variants = new Map<string, MousseTool>()
  /**
   * The user MCP tools each run's turn was offered, by the name it was offered them under: a call
   * resolves from here and never lists again (a new listing may name a tool differently).
   */
  private readonly offeredUserMcp = new Map<string, { turn: AppToolTurn; tools: Map<string, McpToolDescriptor> }>()

  constructor(private readonly options: ToolRegistryOptions) {}

  register(tool: MousseTool): this {
    if (!tool || typeof tool.name !== 'string' || !tool.name) throw new Error('A Mousse tool needs a name')
    if (!ACCESS_CLASSES.has(tool.access as string))
      throw new Error(`Mousse tool ${tool.name} has no access class (reads | readsOthers | actsAsCaller | writesThreads | startsThreads | editsWorkspace | managesOthers)`)
    if (!TOOL_CLASSES.has(tool.class as string)) throw new Error(`Mousse tool ${tool.name} has no class (read | mutation | delegation)`)
    if (typeof tool.handler !== 'function') throw new Error(`Mousse tool ${tool.name} has no handler`)
    const uncovered = uncoveredThreadArgs(tool)
    if (uncovered.length)
      throw new Error(
        `Mousse tool ${tool.name} takes a thread id (${uncovered.join(', ')}) that the access check does not cover: make it readsOthers, managesOthers, writesThreads or editsWorkspace (for threadId), or say where it is checked with authorize: checkedInHandler(...)`
      )
    if (this.tools.has(tool.name) || this.variants.has(tool.name)) throw new Error(`Mousse tool ${tool.name} is already registered`)
    if (isRunningVariant(tool.name)) {
      this.variants.set(tool.name, declaringRetryKey(tool))
      return this
    }
    if (isToolAlias(tool.name)) throw new Error(`Mousse tool ${tool.name} is an old name of ${canonicalToolName(tool.name)}; register it under that name`)
    this.tools.set(tool.name, declaringRetryKey(tool))
    return this
  }

  /** The tool `name` calls: an old name (`MOUSSE_TOOL_ALIASES`) gives the tool it was renamed to. */
  get(name: string): MousseTool | undefined {
    return this.tools.get(canonicalToolName(name))
  }

  /** Every registered tool, unlisted ones included. */
  list(): MousseTool[] {
    return [...this.tools.values()]
  }

  /** The old tools that run as a variant of their new one (`toolVariant`): never listed, each still callable. */
  variantTools(): MousseTool[] {
    return [...this.variants.values()]
  }

  /**
   * The ListTools result of a thread's credential (PR 2 §2 "Tool lists across turns"): stable for
   * the thread, whatever the turn's mode, so a list a runtime cached on one turn still works on
   * the next. What a turn may use is checked at call time. The authority compiler decides (`listsTool`).
   */
  listFor(listing: ToolListing): MousseTool[] {
    return this.list().filter((tool) => listsTool(tool, listing) || this.listsAsVariant(tool, listing))
  }

  /**
   * A new tool is listed where one of its old variants would have been (a read-only subagent lists `thread_stop` as it
   * listed `task_cancel`). Listing it widens nothing: each call is still held to the variant it holds (`variantOf`).
   */
  private listsAsVariant(tool: MousseTool, listing: ToolListing): boolean {
    for (const variant of this.variants.values())
      if (canonicalToolName(variant.name) === tool.name && listsTool(variant, listing)) return true
    return false
  }

  /** Whether `threadId` is a personal bot's thread. */
  isBotThread(threadId: string): boolean {
    return this.botListing(threadId).botRole !== undefined
  }

  /**
   * `listFor` a thread: its read-only status and lineage (§1.3 "Listing"), never the current turn's mode (a read-only
   * mode's narrower rights are enforced at call time).
   */
  listForThread(threadId: string, runId?: string): MousseTool[] {
    const bot = this.botListing(threadId)
    // A bot's thread tools follow its turn: what the run's registered turn holds now.
    const turn = bot.botRole && runId ? this.options.turns?.get(runId) : undefined
    const listing: ToolListing = {
      threadId,
      readOnly: this.options.readOnlyThread?.(threadId) === true,
      ...(this.options.subagentThread?.(threadId) === true ? { subagent: true } : {}),
      ...bot,
      ...(turn?.bot && turn.threadId === threadId ? { botTurnTools: turn.bot.appTools, ...(turn.bot.catalogue ? { botCatalogue: turn.bot.catalogue } : {}) } : {})
    }
    const listed = this.listFor(listing)
    // A bot's thread reads each tool as a bot uses it.
    return bot.botRole ? listed.map((tool) => this.asBotListed(tool, listing, turn)) : listed
  }

  /**
   * A tool as a bot's thread lists it (`asBotTool`). A thread tool with variants that are the bot's own (its work, its
   * work's subagents: S7d4a) says what each does and how a call is that variant, after its own text when the turn holds
   * the tool itself; one entry per variant, the one the turn is offered (`variantOf`).
   */
  asBotListed(tool: MousseTool, listing: ToolListing, turn?: AppToolTurn): MousseTool {
    const parts = new Map<string, { variant: MousseTool; fixes: Record<string, unknown> }>()
    for (const variant of this.variants.values()) {
      const said = canonicalToolName(variant.name) === tool.name ? botVariantSays(variant.name) : undefined
      if (!said || !listsTool(variant, listing)) continue
      const kept = parts.get(said.says)
      if (!kept || (turn && !(kept.variant.offered?.(turn) ?? true) && (variant.offered?.(turn) ?? true))) parts.set(said.says, { variant, fixes: said.fixes })
    }
    const own = asBotTool(tool)
    if (!parts.size) return own
    const holdsOwn = listsTool(tool, listing)
    const description = [...(holdsOwn ? [own.description] : []), ...[...parts].map(([says, { variant }]) => `With ${says}: ${variant.description}`)].join('\n\n')
    return { ...own, description, inputSchema: botVariantsSchema(holdsOwn ? own.inputSchema : undefined, [...parts.values()]) }
  }

  /**
   * The thread's capability revision (§1.3 "Listing"): a digest of the tools its stable listing holds. It changes only
   * when that list does: `thread_update access`, or a grant or settings change. A runtime caches
   * its list and the server cannot tell it the list changed, so a new revision starts a new credential epoch at the
   * next turn (the gateway's `generation`), and the runtime lists again. Undefined for a bot's thread, whose list
   * follows its turn's grant and rotates with its policy.
   */
  capabilityRevision(threadId: string): string | undefined {
    if (this.isBotThread(threadId)) return undefined
    const names = this.listForThread(threadId).map((tool) => tool.name).sort()
    return createHash('sha256').update(names.join(',')).digest('hex').slice(0, 12)
  }

  /**
   * The tools of a bot turn's catalogue it holds now, as a bot reads them (`tool_catalogue`): every tool of `names` the
   * thread would list without the catalogue, in the order given.
   */
  catalogued(threadId: string, turn: AppToolTurn, names: readonly string[]): MousseTool[] {
    const bot = this.botListing(threadId)
    if (!bot.botRole || !turn.bot) return []
    const listing: ToolListing = { threadId, readOnly: this.options.readOnlyThread?.(threadId) === true, ...bot, botTurnTools: turn.bot.appTools }
    const listed = new Map(this.listFor(listing).map((tool) => [tool.name, this.asBotListed(tool, listing, turn)]))
    return names.flatMap((name) => listed.get(name) ?? [])
  }

  /**
   * The tools a runtime that takes its tool list per turn is sent for `runId` (the Pi RPC engine).
   * A definition's turn gets them as the definition loop sends them: each with the schema the turn
   * is offered (`definition`: the browser's follows the turn's binding, its vision and backend), and
   * none the turn is not offered (`offered`: a browser tool outside the binding, or a screenshot a
   * model without vision cannot see), only those its grants name, and never a delegation tool (a definition delegates
   * nothing). Any other turn gets the thread's stable listing.
   */
  listForTurn(threadId: string, runId: string | undefined): TurnToolListing[] {
    const listed = this.listForThread(threadId, runId)
    const turn = runId ? this.options.turns?.get(runId) : undefined
    const plain = (tool: MousseTool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema, class: tool.class })
    // A catalogue turn (docs/plans/local-tool-catalogue.md): the same tools, every one but the core set hidden, and the
    // catalogue's two tools, read-only subagents included (`use_tool` is judged as the tool it names).
    if (threadCatalogueTurn(turn, threadId))
      return [...listed.map((tool) => (threadCoreTool(tool.name) ? plain(tool) : { ...plain(tool), hidden: true as const })), ...THREAD_CATALOGUE_DECLARATIONS.map((tool) => ({ ...tool }))]
    // A bot's catalogue turn on Pi: its core set declared (its `use_tool` taking arguments as a thread's does), and every
    // other tool it holds now registered hidden, callable by name without its declaration in any request. A tool it does
    // not hold (no grant, switched off) is not registered at all.
    if (piBotCatalogueTurn(turn, threadId)) {
      // A compact turn (`BotPromptProfile`) declares its core tools slim; each is still checked against its full schema.
      const compact = turn.bot.promptProfile === 'compact'
      const declare = (tool: MousseTool) => {
        const full = tool.name === BOT_USE_TOOL ? { ...plain(tool), inputSchema: PI_BOT_USE_TOOL_SCHEMA as unknown as JsonSchema } : plain(tool)
        const slim = compact ? compactDeclaration(full, (name) => turn.bot.appTools.has(name)) : undefined
        return slim ? { ...full, ...slim } : full
      }
      // A compact turn declares only its smaller core set (`BOT_COMPACT_CORE_TOOLS`): the rest it holds are registered hidden.
      const core = (compact ? listed.filter((tool) => botCoreTool(isBotVariant(tool.name) ? canonicalToolName(tool.name) : tool.name, 'compact')) : listed).map(declare)
      const declared = new Set(core.map((tool) => tool.name))
      return [...core, ...this.botHeld(turn).filter((tool) => !declared.has(tool.name)).map((tool) => ({ ...plain(tool), inputSchema: piFacingSchema(tool.inputSchema), hidden: true as const }))]
    }
    if (!turn?.definition || turn.threadId !== threadId) return listed.map(plain)
    const { grants, mcpTools } = turn.definition
    return listed
      .filter((tool) => tool.class !== 'delegation' && definitionToolGranted(tool.name, grants, mcpTools) && offeredThisTurn(tool, turn))
      .map((tool) => {
        const offered = tool.definition?.(turn)
        return offered ? { ...plain(tool), description: offered.description, inputSchema: plainSchema(offered) } : plain(tool)
      })
  }

  /**
   * The user's own MCP tools a turn is offered (`userMcp: 'proxy'` runtimes), as the in-process loop
   * offered them: the turn's actor's enabled tools in its project; a definition's granted ones only;
   * none for a bot's turn, nor for the main agent in a build mode (its tools are the mode's); and in
   * a read-only child only those its workspace capability allows.
   */
  async userMcpForTurn(threadId: string, runId: string | undefined): Promise<McpToolDescriptor[]> {
    const proxy = this.options.userMcp
    const turn = runId ? this.options.turns?.get(runId) : undefined
    if (!proxy || !turn || turn.threadId !== threadId) return []
    // Where the turn's tools come from is the authority compiler's to say (`userMcpSource`).
    const source = userMcpSource(turn, this.options.botMcp !== undefined)
    if (source === 'none') return []
    // A bot's turn: only the granted tools it was offered, each held to its grant when called.
    if (source === 'bot') {
      // A chat turn reaches them through its catalogue (`use_tool`), so its listed tools stay the same whatever it holds.
      if (turn.bot!.lane === 'chat' && turn.bot!.catalogue === 'use_tool') return []
      return (turn.bot!.mcpTools ?? []).filter((tool) => !this.tools.has(tool.providerName)).map((tool) => ({
        id: `${tool.server}:${tool.tool}`, serverId: tool.server, installationId: tool.server, serverName: tool.serverName, toolName: tool.tool,
        providerName: tool.providerName, description: tool.description, inputSchema: tool.inputSchema
      }))
    }
    let tools: readonly McpToolDescriptor[]
    if (source === 'definition') tools = turn.definition!.mcpTools ?? []
    else {
      try {
        tools = await proxy.list(turn.projectPath, turn.actor)
      } catch (error) {
        console.warn('[mcp] the user MCP tools could not be listed for the turn', { threadId, error: error instanceof Error ? error.message : String(error) })
        return []
      }
    }
    const readOnly = this.options.readOnlyThread?.(threadId) === true
    const visible = tools.filter((tool) => !this.tools.has(tool.providerName) && !this.serverHidden(threadId, tool))
    const offered = userMcpForReader(visible, turn, readOnly)
    this.rememberOffered(runId!, turn, offered)
    return offered
  }

  /** Whether the tool's server is hidden from the thread (`hiddenServer`); a check that throws hides it. */
  private serverHidden(threadId: string, tool: Pick<McpToolDescriptor, 'installationId' | 'serverId'>): boolean {
    const hidden = this.options.hiddenServer
    if (!hidden) return false
    try {
      return hidden(threadId, tool.installationId ?? tool.serverId)
    } catch {
      return true
    }
  }

  /** Keeps what `runId`'s turn was offered (added to an earlier listing of the same turn), and drops ended runs'. */
  private rememberOffered(runId: string, turn: AppToolTurn, tools: readonly McpToolDescriptor[]): void {
    for (const [id, entry] of this.offeredUserMcp) if (this.options.turns?.get(id) !== entry.turn) this.offeredUserMcp.delete(id)
    const current = this.offeredUserMcp.get(runId)
    const map = current?.turn === turn ? current.tools : new Map<string, McpToolDescriptor>()
    for (const tool of tools) map.set(tool.providerName, tool)
    this.offeredUserMcp.set(runId, { turn, tools: map })
  }

  /** The user MCP tool `name` as the run's current turn was offered it, without listing again. */
  private offeredTool(runId: string, turn: AppToolTurn, name: string): McpToolDescriptor | undefined {
    const entry = this.offeredUserMcp.get(runId)
    if (entry?.turn === hostingTurn(turn)) return entry.tools.get(name)
    // A definition's tools are fixed for its run: what it was granted, never listed again.
    return turn.definition?.mcpTools?.find((tool) => tool.providerName === name && !this.tools.has(name))
  }

  /** `userMcpForTurn` as a runtime is sent the tools. */
  async userMcpListingForTurn(threadId: string, runId: string | undefined): Promise<UserMcpListing[]> {
    const tools = await this.userMcpForTurn(threadId, runId)
    // A catalogue turn reaches them through `use_tool`: adding a server never changes what its requests declare.
    const listedTurn = runId ? this.options.turns?.get(runId) : undefined
    const hidden = threadCatalogueTurn(listedTurn, threadId) || piBotCatalogueTurn(listedTurn, threadId)
    return tools.map((tool) => ({
      name: tool.providerName,
      description: userMcpDescription(tool),
      inputSchema: userMcpSchema(tool),
      class: 'mutation',
      ...(hidden ? { server: tool.serverName, hidden: true as const } : {})
    }))
  }

  /** The user MCP tools `turn` was offered (`userMcpForTurn`), as its catalogue reads them; none before it listed them. */
  private offeredUserMcpOf(turn: AppToolTurn): McpToolDescriptor[] {
    const entry = this.offeredUserMcp.get(turn.runId)
    return entry?.turn === hostingTurn(turn) ? [...entry.tools.values()] : []
  }

  private botListing(threadId: string): { botRole?: 'activation' | 'context' | 'subagent' } {
    try {
      const role = this.options.botRole?.(threadId)
      return role ? { botRole: role } : {}
    } catch {
      return {}
    }
  }

  /**
   * The tools a turn's preamble names as usable now: the thread's list as the turn's run reads it, less what dispatch
   * would refuse before any argument (`heldBeforeArguments`).
   */
  usableNow(turn: AppToolTurn): string[] {
    const inputs = { readOnly: this.options.readOnlyThread?.(turn.threadId) === true, rootedInWebhook: () => this.options.rootedInWebhook?.(turn.runId) === true }
    const listed = this.listForThread(turn.threadId, turn.runId).filter((tool) => heldBeforeArguments(tool, turn, inputs)).map((tool) => tool.name)
    // A compact bot turn names only the tools it declares (`BOT_COMPACT_CORE_TOOLS`); the rest are in its groups.
    if (turn.bot?.promptProfile !== 'compact' || !piBotCatalogueTurn(turn)) return listed
    return listed.filter((name) => botCoreTool(isBotVariant(name) ? canonicalToolName(name) : name, 'compact'))
  }

  /**
   * A call over the Mousse MCP server, under the credential the request's bearer resolved to.
   * A refused call is an error result in the refusal shape (`refusal.ts`); refusals before the
   * handler write no ledger row. Only the faults (`REFUSAL_FAULT_CODES`: the credential's turn is
   * over, no such tool) are thrown as `McpToolError`s, which the server sends as JSON-RPC errors.
   */
  async call(calledAs: string, rawArgs: Record<string, unknown>, request: McpCallRequest): Promise<ToolOutcome> {
    // An old name is its new one from here on, before any check and before the ledger row or a receipt names the call:
    // the same checks, the same request key, and a retry under either name is the same request. An old name that became
    // one variant of its tool adds that variant's arguments (`canonicalToolCall`), so every check judges the variant.
    const { name, args: callArgs } = canonicalToolCall(calledAs, rawArgs)
    const registered = this.tools.get(name)
    const tool = registered && toolNeeds(registered).callable ? registered : undefined
    // Any other name can only be one of the turn's proxied user MCP tools, looked up once the turn is known.
    if (!tool && (registered || !this.options.userMcp)) throw new McpToolError('mousse_unknown_tool', `No Mousse tool named ${name}.`)
    const admitted = await this.admit(callArgs, request)
    const { threadId, active, turn, caller, boundToken } = admitted
    // A bot's old tool is no other turn's, under its new name's arguments or not.
    if (!turn.bot && isBotVariant(calledAs)) return notBotsTool(calledAs)
    const { credential } = request
    const called: RunningCall = { name, tool, args: admitted.args, site: { calledAs, threadId, active, turn, credential, boundToken, request } }
    // A catalogue turn's `use_tool` is the tool it names from here on, so everything below sees that tool: a bot's, or a
    // thread's (`threadUseTool`), which keeps the Pi call id as its retry key.
    const thread = name === BOT_USE_TOOL && threadCatalogueTurn(turn) ? this.threadUseTool(called) : undefined
    const bot = !thread && name === BOT_USE_TOOL && turn.bot?.catalogue === 'use_tool' ? this.botUseTool(called) : undefined
    // A compact turn's direct call of a slimmed core tool: Pi checked it against the slim declaration only.
    // Checked as admitted (the turn tokens taken out), and run with the arguments the check repaired.
    const slim = thread || bot ? undefined : this.compactDirectCheck(calledAs, admitted.args, turn)
    if (slim && 'refused' in slim) return slim.refused
    const running = thread ?? bot ?? (slim ? { ...called, args: slim.args } : called)
    if ('refused' in running) return running.refused
    const { args, site } = running
    const outcome = await this.dispatch(running.name, running.tool, args, caller, site)
    // `thread_list scope: family` lists the family, with paging; called by its old name `list_subagents`, it returns
    // that tool's rows as it always did. A bot's own work list (`scope: bot_work`, `work_list`) is never paged here.
    const family = running.name === 'thread_list' && args.scope === 'family' && site.calledAs !== 'list_subagents' && !outcome.isError ? this.options.addresses?.family?.(caller.threadId) : undefined
    // `thread_read view: delegations` reads as the thread's other views do; under its old name `list_delegations`, it
    // returns that tool's bare list.
    const delegations = running.name === 'thread_read' && args.view === 'delegations' && site.calledAs !== 'list_delegations' && !outcome.isError
    const shaped = family ? familyPage(family, outcome, this.readableBy(caller, turn), caller.threadId, args) : delegations ? delegationsView(caller.threadId, outcome) : outcome
    // A refusal of the tool a thread's `use_tool` named for its arguments keeps its code and text, and adds the schema;
    // so does one of a tool the catalogue turn hides, called directly (a model that remembers one). Added last, so a
    // refusal the shaping above gives (a family page's bad cursor) gets it too.
    const unwrapped = thread ?? bot
    const schema = unwrapped ? ('refused' in unwrapped ? undefined : unwrapped.schema) : this.hiddenToolSchema(calledAs, turn, threadId)
    return this.reportingLacks(running.name, site, withSchemaOnArgumentRefusal(shaped, schema))
  }

  /**
   * The call a bot catalogue turn's `use_tool` makes (docs/plans/bot-context.md §15): the tool it names, with its
   * arguments, run exactly as if it were called directly, through every check a direct call passes (`unwrapBotUseTool`).
   * Its retry key is the `clientRequestId` inside its arguments, as Mousse's MCP server keys a direct call; without one,
   * the call's own.
   */
  private botUseTool({ args, site }: RunningCall): (RunningCall & { schema?: JsonSchema }) | { refused: ToolOutcome } {
    const inner = this.unwrapBotUseTool(args, site.turn)
    if ('refused' in inner) return inner
    const at: CallSite = { ...site, calledAs: inner.calledAs, request: inner.clientRequestId ? { ...site.request, toolCallId: `mcp:${inner.clientRequestId}` } : site.request }
    return { name: inner.name, tool: inner.tool, args: inner.args, site: at, ...(inner.schema ? { schema: inner.schema } : {}) }
  }

  /**
   * A bot catalogue turn's `use_tool` call, unwrapped as both the gate (`resolveCall`) and dispatch (`call`) read it: the
   * tool it names (a Mousse tool a bot may be offered, an old name being the tool it became, or one of the owner's MCP
   * tools the turn was offered), its arguments (absent as `{}`; a nested `clientRequestId` taken out as the retry key).
   * On Pi (`piBotCatalogueTurn`) its `arguments` may also be a JSON string, and they are held to Pi's own check of the
   * schema `tool_catalogue` shows, which repairs near misses (a number as a string), as for a direct call; a refusal of
   * them carries that schema. A tool the turn does not hold now skips every argument check: its call is refused with
   * its reason when it runs, never with its schema. A name it holds no tool by gets the closest names it holds.
   */
  private unwrapBotUseTool(raw: Record<string, unknown>, turn: AppToolTurn): BotUseTool | { refused: ToolOutcome } {
    const pi = piBotCatalogueTurn(turn)
    const calledAs = typeof raw.tool === 'string' ? raw.tool.trim().replace(/^mcp__mousse__/, '') : ''
    if (!calledAs) return { refused: refused('invalid_arguments', 'use_tool needs tool: the name of a tool from tool_catalogue.') }
    if (calledAs === BOT_USE_TOOL) return { refused: refused('invalid_arguments', 'use_tool runs one tool: call the tool you mean with use_tool itself, never inside another use_tool.') }
    // Off Pi `arguments` is an object, as its schema says; on Pi a JSON string of one is read too.
    const given = pi || typeof raw.arguments !== 'string' ? useToolArguments(raw.arguments) : { invalid: 'type' as const }
    const { clientRequestId, ...rest } = 'value' in given ? given.value : {}
    const key = typeof clientRequestId === 'string' && clientRequestId.trim() ? clientRequestId.trim() : undefined
    // An old name is the tool it was renamed to, with the arguments it adds (`canonicalToolCall`), here as for a direct call.
    const canonical = canonicalToolCall(calledAs, rest)
    const named = this.tools.get(canonical.name)
    const mcp = !named && this.options.userMcp ? turn.bot?.mcpTools?.find((offered) => offered.providerName === calledAs) : undefined
    if (!mcp && (!named || !toolNeeds(named).callable || !(named.variants ?? [named]).some((tool) => botMayBeOffered(tool.name))))
      return { refused: refused('unknown_tool', pi ? this.botUnknownTool(calledAs, turn) : `You have no tool named ${calledAs}. tool_catalogue lists each group's tools.`) }
    const name = mcp ? calledAs : canonical.name
    const base = { name, calledAs, tool: mcp ? undefined : named, ...(key ? { clientRequestId: key } : {}) }
    if (!pi) {
      if ('invalid' in given) return { refused: refused('invalid_arguments', 'use_tool needs arguments as an object: the arguments of the tool it names.') }
      return { ...base, args: canonical.args }
    }
    // The grant first: a tool the turn does not hold runs into its refusal, whatever its arguments.
    const held = mcp ? undefined : this.botHeld(turn).find((tool) => tool.name === name)
    if (!mcp && !held) return { ...base, args: canonical.args }
    const schema = held ? piFacingSchema(held.inputSchema) : userMcpSchema(mcp!)
    if ('invalid' in given)
      return { refused: refused('invalid_arguments', `${given.invalid === 'json' ? `The arguments of ${calledAs} are not valid JSON.` : `The arguments of ${calledAs} must be an object.`} ${refusalArgumentsLine(schema)}`) }
    try {
      const checked = validateToolArguments({ name, description: '', parameters: schema as never }, { type: 'toolCall', id: 'use_tool', name, arguments: canonical.args as never }) as Record<string, unknown>
      return { ...base, args: checked, schema }
    } catch (error) {
      return { refused: refused('invalid_arguments', `${error instanceof Error ? error.message : String(error)}\n${refusalArgumentsLine(schema)}`) }
    }
  }

  /**
   * The app tools a bot's turn holds now, as its thread reads them (`asBotListed`): every tool its thread would list
   * without the catalogue that dispatch would not refuse before any argument (`heldBeforeArguments`). None off a bot's turn.
   */
  private botHeld(turn: AppToolTurn): MousseTool[] {
    const bot = this.botListing(turn.threadId)
    if (!bot.botRole || !turn.bot) return []
    const listing: ToolListing = { threadId: turn.threadId, readOnly: this.options.readOnlyThread?.(turn.threadId) === true, ...bot, botTurnTools: turn.bot.appTools }
    const inputs = this.authorityInputs(turn)
    // Held now, not only at the turn's start: a power switched off (or a grant removed) since then holds nothing, so
    // no answer gives its schema. `stillHolds` asks nobody and shows no chip.
    const off = turn.bot.catalogueOff?.() ?? new Set<string>()
    const live = (name: string) => {
      const group = botCatalogueGroupOf(name)
      return !(group && off.has(group)) && turn.bot?.stillHolds?.(name) === undefined
    }
    // A tool with variants (`request_answer`, whose `approval_respond` a bot holds) is held while one of them passes
    // both checks: one variant held at the start and another live now hold nothing.
    const liveTool = (tool: MousseTool): boolean => (tool.variants ? tool.variants.some(liveTool) : heldBeforeArguments(tool, turn, inputs) && live(tool.name))
    // A tool is also held through a variant registered apart under an old name (`thread_stop` through `work_stop`): the
    // call stays held to that variant (`variantOf`), so the bot stops only its own work with it.
    const registered = (tool: MousseTool) => [...this.variants.values()].filter((variant) => canonicalToolName(variant.name) === tool.name)
    return this.listFor(listing).filter((tool) => liveTool(tool) || registered(tool).some(liveTool)).map((tool) => this.asBotListed(tool, listing, turn))
  }

  /**
   * A compact turn's direct call of a core tool it declares slim (`compactDeclaration`), held to the full schema the bot
   * holds, as a `use_tool` call is (`unwrapBotUseTool`): Pi checked it only against the slim declaration, which leaves
   * nested requirements out. A refusal carries the full schema; a pass gives the arguments as the check repaired them. A tool the bot does not hold is not checked here: its
   * call runs into its grant refusal, never its schema.
   */
  private compactDirectCheck(calledAs: string, rawArgs: Record<string, unknown>, turn: AppToolTurn | undefined): { refused: ToolOutcome } | { args: Record<string, unknown> } | undefined {
    if (!turn || !piBotCatalogueTurn(turn)) return undefined
    // Never the keys the model did not send: the retry key and the turn tokens Pi's extension adds.
    const { clientRequestId, [TURN_TOKEN_KEY]: _turn, [ATTEMPT_TOKEN_KEY]: _attempt, ...given } = rawArgs
    const canonical = canonicalToolCall(calledAs, given)
    if (!this.slimOnTurn(canonical.name, turn)) return undefined
    const held = this.botHeld(turn).find((tool) => tool.name === canonical.name)
    if (!held) return undefined
    const schema = piFacingSchema(held.inputSchema)
    try {
      // The arguments as the check repaired them (a number given for a string), as `use_tool`'s run.
      const checked = validateToolArguments({ name: canonical.name, description: '', parameters: schema as never }, { type: 'toolCall', id: 'direct', name: canonical.name, arguments: canonical.args as never }) as Record<string, unknown>
      return { args: { ...checked, ...(clientRequestId !== undefined ? { clientRequestId } : {}) } }
    } catch (error) {
      return { refused: refused('invalid_arguments', `${error instanceof Error ? error.message : String(error)}\n${refusalArgumentsLine(schema)}`) }
    }
  }

  /** Whether `turn` declares core tool `name` slim (`compactDeclaration`), so a refusal of its arguments adds the full schema. */
  private slimOnTurn(name: string, turn: AppToolTurn): boolean {
    return turn.bot?.promptProfile === 'compact' && name !== BOT_USE_TOOL && botCompactTool(name)
  }

  /** A bot's answer to a tool name it holds nothing by (`botUnknownToolAnswer`): its held tools, its MCP tools, its groups. */
  private botUnknownTool(name: string, turn: AppToolTurn): string {
    const held = [...this.botHeld(turn).map((tool) => tool.name), ...(turn.bot?.mcpTools ?? []).map((tool) => tool.providerName)]
    return botUnknownToolAnswer(name, held, turn.bot?.catalogueOff?.() ?? new Set(), turn.bot?.promptProfile)
  }

  /**
   * `tool_catalogue {"tool": ...}` on a bot's turn: one tool it holds now by name, with its description, its schema (as
   * Pi's model reads it on Pi) and how to call it here. A tool it does not hold gets why, or, when its group is switched
   * off or no such tool is the bot's, the closest names it holds and its groups: never a schema.
   */
  botToolEntry(asked: string, turn: AppToolTurn): string {
    const pi = piBotCatalogueTurn(turn)
    const shape = (schema: JsonSchema): JsonSchema => (pi ? piFacingSchema(schema) : schema)
    const useTool = turn.bot?.catalogue === 'use_tool'
    const one = asked.trim().replace(/^mcp__mousse(?:-relay)?__/, '')
    const name = canonicalToolName(one)
    const tool = this.botHeld(turn).find((held) => held.name === name)
    if (tool) return [`# ${tool.name}`, tool.description, argumentsLine(shape(tool.inputSchema)), '', useTool ? `Call it with ${BOT_USE_TOOL} {"tool": "${tool.name}", "arguments": {...}}.` : `Load it with ToolSearch ("select:mcp__mousse__${tool.name}"), then call it by name.`].join('\n')
    const mcp = turn.bot?.mcpTools?.find((held) => held.providerName === one || held.name === one)
    if (mcp) {
      const called = useTool ? mcp.providerName : mcp.name
      return [`# ${called}`, `A tool of your owner's MCP server ${mcp.serverName}.`, mcp.description || `Call ${mcp.tool} on MCP server ${mcp.serverName}.`, argumentsLine(userMcpSchema(mcp)), '', useTool ? `Call it with ${BOT_USE_TOOL} {"tool": "${called}", "arguments": {...}}.` : `Load it with ToolSearch ("select:mcp__mousse-relay__${called}"), then call it by name.`].join('\n')
    }
    const registered = this.tools.get(name)
    const group = botCatalogueGroupOf(name)
    const off = turn.bot?.catalogueOff?.() ?? new Set<string>()
    if (turn.bot && registered && botMayBeOffered(name) && !(group && off.has(group))) {
      const why = botAppToolRefusal(turn.bot, name, {})
      return `${name} is not yours on this turn${why ? `: ${why}` : '.'}${group ? ` Read its group with ${BOT_CATALOGUE_TOOL} {"group": "${group}"} for how to get it.` : ''}`
    }
    return this.botUnknownTool(one, turn)
  }

  /** A catalogue turn's `use_tool` as the call of the tool it names (`unwrapThreadUseTool`), under the same retry key. */
  private threadUseTool({ args, site }: RunningCall): (RunningCall & { schema?: JsonSchema }) | { refused: ToolOutcome } {
    const inner = this.unwrapThreadUseTool(args, site.turn)
    if ('refused' in inner) return inner
    return { name: inner.name, tool: inner.tool, args: inner.args, site: { ...site, calledAs: inner.calledAs }, ...(inner.schema ? { schema: inner.schema } : {}) }
  }

  /**
   * A thread catalogue turn's `use_tool` call (docs/plans/local-tool-catalogue.md "Calls"), unwrapped as both the gate
   * (`resolveCall`) and dispatch (`call`) read it, so the gate judges the arguments that will run: the tool it names, an
   * old name being the tool it became; its `arguments`, absent as `{}` and a JSON string parsed; a `clientRequestId` in
   * them dropped (the retry key is the Pi call id); then held to Pi's own check of the schema `tool_catalogue` shows,
   * which repairs near misses (a number as a string, a `null` optional) as it does for a direct call. Refused, with what
   * to do instead: a name this turn does not offer (a catalogue answer, never a JSON-RPC error), a personal bot's own
   * tool, a nested `use_tool`, one of Pi's own tools, and arguments that fail the check (with the schema). A tool the turn
   * may not use now skips every argument check, a parse included: its call is refused with its reason, not its schema.
   */
  private unwrapThreadUseTool(raw: Record<string, unknown>, turn: AppToolTurn): ThreadUseTool | { refused: ToolOutcome } {
    const calledAs = typeof raw.tool === 'string' ? raw.tool.trim().replace(/^mcp__mousse__/, '') : ''
    if (!calledAs) return { refused: refused('invalid_arguments', 'use_tool needs tool: the name of a tool tool_catalogue shows.') }
    if (calledAs === BOT_USE_TOOL) return { refused: refused('invalid_arguments', 'use_tool runs one tool: call the tool you mean with use_tool itself, never inside another use_tool.') }
    if (PI_BUILTIN_TOOL_NAMES.has(calledAs)) return { refused: refused('invalid_arguments', `${calledAs} is one of your own tools: call it directly, not through use_tool.`) }
    if (isBotVariant(calledAs)) return { refused: notBotsTool(calledAs) }
    const given = useToolArguments(raw.arguments)
    const { clientRequestId: _dropped, ...rest } = 'value' in given ? given.value : {}
    const canonical = canonicalToolCall(calledAs, rest)
    const offered = this.listForThread(turn.threadId, turn.runId).find((tool) => tool.name === canonical.name && toolNeeds(tool).callable)
    const mcp = offered ? undefined : this.offeredUserMcpOf(turn).find((tool) => tool.providerName === calledAs)
    if (!offered && !mcp) return { refused: refused('unknown_tool', unknownToolAnswer(calledAs, this.catalogueNames(turn))) }
    const name = offered ? canonical.name : calledAs
    const tool = offered ? this.tools.get(name) : undefined
    const schema = offered ? piFacingSchema(this.shapedForTurn(offered, turn).inputSchema) : userMcpSchema(mcp!)
    // A tool the turn may not use now is refused with its reason when it runs, never with its schema, whatever its arguments.
    if (tool && !heldBeforeArguments(tool, turn, this.authorityInputs(turn))) return { name, calledAs, tool, args: canonical.args }
    if ('invalid' in given)
      return { refused: refused('invalid_arguments', `${given.invalid === 'json' ? `The arguments of ${calledAs} are not valid JSON.` : `The arguments of ${calledAs} must be an object.`} ${refusalArgumentsLine(schema)}`) }
    try {
      const checked = validateToolArguments({ name, description: '', parameters: schema as never }, { type: 'toolCall', id: 'use_tool', name, arguments: canonical.args as never }) as Record<string, unknown>
      return { name, calledAs, tool, args: checked, schema }
    } catch (error) {
      return { refused: refused('invalid_arguments', `${error instanceof Error ? error.message : String(error)}\n${refusalArgumentsLine(schema)}`) }
    }
  }

  /**
   * The Pi-facing schema of a tool a catalogue turn hides and may use now, called by its own name (`calledAs`, an old
   * name being the tool it became); undefined for a core tool, one the turn may not use, or off a catalogue turn. A
   * direct call's argument refusal adds it, as a `use_tool` call's does.
   */
  private hiddenToolSchema(calledAs: string, turn: AppToolTurn | undefined, threadId: string): JsonSchema | undefined {
    // A bot's catalogue turn on Pi: a tool it holds now, never one without its grant or switched off.
    if (piBotCatalogueTurn(turn, threadId)) {
      const name = canonicalToolName(calledAs)
      const held = botCoreTool(name, turn.bot.promptProfile) && !this.slimOnTurn(name, turn) ? undefined : this.botHeld(turn).find((tool) => tool.name === name)
      return held ? piFacingSchema(held.inputSchema) : undefined
    }
    if (!threadCatalogueTurn(turn, threadId)) return undefined
    const name = canonicalToolName(calledAs)
    if (threadCoreTool(name)) return undefined
    const offered = this.listForThread(turn.threadId, turn.runId).find((tool) => tool.name === name && toolNeeds(tool).callable)
    const tool = offered ? this.tools.get(name) : undefined
    return offered && tool && heldBeforeArguments(tool, turn, this.authorityInputs(turn)) ? piFacingSchema(this.shapedForTurn(offered, turn).inputSchema) : undefined
  }

  /**
   * A tool's description and schema as `turn` is offered it (`definition`: the browser's follow the turn's binding, its
   * vision and backend), else its stable listing. A thread catalogue turn shows and checks these, never the widest.
   */
  private shapedForTurn(tool: Pick<MousseTool, 'name' | 'description' | 'inputSchema'>, turn: AppToolTurn): { description: string; inputSchema: JsonSchema } {
    const offered = this.tools.get(tool.name)?.definition?.(turn)
    return offered ? { description: offered.description, inputSchema: plainSchema(offered) } : { description: tool.description, inputSchema: tool.inputSchema }
  }

  /** What the "usable now" checks read of a turn (`heldBeforeArguments`). */
  private authorityInputs(turn: AppToolTurn): { readOnly: boolean; rootedInWebhook: () => boolean } {
    return { readOnly: this.options.readOnlyThread?.(turn.threadId) === true, rootedInWebhook: () => this.options.rootedInWebhook?.(turn.runId) === true }
  }

  /** Every name a catalogue turn may call: the tools its thread lists and the user MCP tools it was offered. */
  private catalogueNames(turn: AppToolTurn): string[] {
    return [...this.listForThread(turn.threadId, turn.runId).map((tool) => tool.name), ...this.offeredUserMcpOf(turn).map((tool) => tool.providerName)]
  }

  /**
   * `tool_catalogue` on a thread's catalogue turn: one tool by name (`tool`), a group's entry (`group`), or the index.
   * An entry gives the group's guidance and each of its tools the thread lists, with the schema it is called with, or
   * why the turn may not use it now; the `mcp` group lists the user MCP tools the turn was offered by name and
   * description, up to `MCP_ENTRY_TOOLS` a server, each read by name.
   */
  threadCatalogueEntry(args: Record<string, unknown>, turn: AppToolTurn, caller: McpCaller): string {
    const listed = new Map(this.listForThread(turn.threadId, turn.runId).map((tool) => [tool.name, tool]))
    const entryTool = (tool: MousseTool): EntryTool => {
      const why = this.notUsableNow(tool, turn, caller)
      if (why) return { name: tool.name, why }
      const shaped = this.shapedForTurn(tool, turn)
      return { name: tool.name, description: piDescription(shaped.description), inputSchema: piFacingSchema(shaped.inputSchema) }
    }
    const one = typeof args.tool === 'string' ? args.tool.trim().replace(/^mcp__mousse__/, '') : ''
    if (one) {
      const tool = listed.get(canonicalToolName(one))
      if (tool) {
        const entry = entryTool(tool)
        return 'why' in entry ? `${tool.name} is not usable now: ${entry.why}` : [`# ${tool.name}`, entry.description, argumentsLine(entry.inputSchema), '', `Call it with use_tool {"tool": "${tool.name}", "arguments": {...}}.`].join('\n')
      }
      const mcp = this.offeredUserMcpOf(turn).find((tool) => tool.providerName === one)
      if (mcp) return [`# ${mcp.providerName}`, `A tool of the user's MCP server ${mcp.serverName}.`, userMcpDescription(mcp), argumentsLine(userMcpSchema(mcp)), '', `Call it with use_tool {"tool": "${mcp.providerName}", "arguments": {...}}.`].join('\n')
      return unknownToolAnswer(one, this.catalogueNames(turn))
    }
    const asked = typeof args.group === 'string' ? args.group.trim() : ''
    const group = asked ? threadCatalogueGroup(asked) : undefined
    if (!group) return `${asked ? `There is no group named ${asked}. ` : ''}${threadCatalogueIndex()}`
    if (group.id === THREAD_MCP_GROUP) {
      const servers = new Map<string, McpToolDescriptor[]>()
      for (const tool of this.offeredUserMcpOf(turn)) servers.set(tool.serverName, [...(servers.get(tool.serverName) ?? []), tool])
      const lines: string[] = []
      for (const [server, tools] of servers) {
        lines.push(`## ${server}`, ...tools.slice(0, MCP_ENTRY_TOOLS).map((tool) => `- ${tool.providerName}: ${firstLine(userMcpDescription(tool))}`))
        if (tools.length > MCP_ENTRY_TOOLS) lines.push(`- and ${tools.length - MCP_ENTRY_TOOLS} more: look one up by name.`)
      }
      return renderThreadEntry(group, [], lines.length ? lines.join('\n') : 'No MCP server of the user offers a tool in this turn.')
    }
    return renderThreadEntry(group, group.tools.flatMap((name) => (listed.has(name) ? [entryTool(listed.get(name)!)] : [])))
  }

  /** Why a catalogue turn may not call `tool` now, before any argument; undefined when it may. */
  private notUsableNow(tool: MousseTool, turn: AppToolTurn, caller: McpCaller): string | undefined {
    if (heldBeforeArguments(tool, turn, this.authorityInputs(turn))) return undefined
    const lacks = this.compiled(tool, turn, caller).lacks()
    const said = lacks ? readRefusal(lacks.text)?.message : undefined
    if (said) return said
    if (this.options.readOnlyThread?.(turn.threadId) === true) return 'a read-only subagent cannot call it.'
    return turn.modeFacts.readOnly ? "this turn's mode only reads." : 'not in this turn.'
  }

  /**
   * What a catalogue turn's model is told when Pi refused a call before Mousse saw it (`kind`): for a name no tool has,
   * the catalogue's answer; for a hidden tool's arguments that failed Pi's check, its schema when the turn may use it,
   * otherwise why not. Undefined: Pi's own text stays (a core tool's schema is in the request), and off a catalogue turn.
   */
  catalogueAnswer(name: string, kind: 'unknown' | 'arguments', at: { threadId: string; runId: string }): string | undefined {
    const turn = this.options.turns?.get(at.runId)
    if (piBotCatalogueTurn(turn, at.threadId)) return this.botCatalogueAnswer(name, kind, turn)
    if (!threadCatalogueTurn(turn, at.threadId)) return undefined
    if (kind === 'unknown') return unknownToolAnswer(name, this.catalogueNames(turn))
    if (threadCoreTool(name)) return undefined
    const tool = this.listForThread(turn.threadId, turn.runId).find((listed) => listed.name === name)
    const caller: McpCaller = { threadId: at.threadId, runId: at.runId, provider: '', accessLevel: 'manage' }
    if (tool) {
      const why = this.notUsableNow(tool, turn, caller)
      return why ? `${name} is not usable now: ${why}` : `The arguments do not match ${name}'s schema. ${refusalArgumentsLine(piFacingSchema(this.shapedForTurn(tool, turn).inputSchema))}`
    }
    const mcp = this.offeredUserMcpOf(turn).find((offered) => offered.providerName === name)
    return mcp ? `The arguments do not match ${name}'s schema. ${refusalArgumentsLine(userMcpSchema(mcp))}` : undefined
  }

  /**
   * `catalogueAnswer` on a bot's catalogue turn on Pi: an unknown name gets the closest names it holds and its groups
   * (less the switched-off); a hidden tool it holds, its schema; a tool it does not hold, why not, never its schema.
   */
  private botCatalogueAnswer(name: string, kind: 'unknown' | 'arguments', turn: AppToolTurn): string | undefined {
    if (kind === 'unknown') return this.botUnknownTool(name, turn)
    if (botCoreTool(name, turn.bot?.promptProfile) && !this.slimOnTurn(name, turn)) return undefined
    const tool = this.botHeld(turn).find((held) => held.name === name)
    if (tool) return `The arguments do not match ${name}'s schema. ${refusalArgumentsLine(piFacingSchema(tool.inputSchema))}`
    const mcp = turn.bot?.mcpTools?.find((held) => held.providerName === name)
    if (mcp) return `The arguments do not match ${name}'s schema. ${refusalArgumentsLine(userMcpSchema(mcp))}`
    return undefined
  }

  /** `call` once the call is admitted and names the tool that runs: a user MCP tool (no `tool`), or an app tool. */
  private async dispatch(name: string, tool: MousseTool | undefined, args: Record<string, unknown>, caller: McpCaller, site: CallSite): Promise<ToolOutcome> {
    try {
      if (!tool) return await this.callUserMcp(name, args, site)
      return this.inOwnerZone(site.turn, await this.callAddressed(name, tool, args, caller, site))
    } catch (error) {
      const outcome = refusalOutcome(error)
      if (outcome) return outcome
      throw error
    }
  }

  /**
   * A call of the app tool `tool` once its `thread` address names ids (`addressedArgs`): one target runs as a call that
   * named its id; several (`children`, `descendants`) run as one call per target, each under a retry key of its own and
   * through every check, and the result has one row per target.
   */
  private async callAddressed(name: string, tool: MousseTool, namedArgs: Record<string, unknown>, caller: McpCaller, site: CallSite): Promise<ToolOutcome> {
    const { turn, request } = site
    // The thread its `threadId` names, as this computer names it from the call's words, before any check.
    const declared = declaredThreadArgs(name, namedArgs, this.options.threadHomes)
    if (declared.refused) return declared.refused
    const given = declared.args
    // A bot turn that may not message bots is told so, as `bot_send` always told it, before its address is read.
    if (turn.bot && name === 'thread_send' && namesBot(given.thread) && !botReachSends(botReachOf(turn))) {
      const availability = this.variants.get(BOT_SEND_TOOL)?.available?.(turn) ?? true
      if (availability !== true) return refused('unavailable', availability)
    }
    const visible = this.readableBy(caller, turn)
    const addressed = addressedArgs({ addresses: this.options.addresses, tool: name, args: given, callerThreadId: caller.threadId, toolCallId: request.toolCallId, record: !READ_ONLY_TOOL_NAMES.has(name), visible, bots: botReachOf(turn) })
    if ('refused' in addressed) return addressed.refused
    const { args, resolved } = addressed
    // A call that named a thread by address is the thread tool, before and after it fans out (`variantOf`).
    const named = given.thread !== undefined
    if (!resolved?.many) {
      const called = this.variantOf(name, tool, args, turn, site.calledAs, named)
      if (!('name' in called)) return called
      // A plain id another computer lists: the thread there, looked for only once the call may read threads; an id two
      // computers list stays as it is, and only its refusal for not being here names them.
      const located = this.located(name, called, { args, here: declared.here }, caller, turn)
      const admitted = await this.callAdmitted(name, called, located.args, caller, site)
      const outcome = withElsewhereFix(name, { args: located.args, here: declared.here }, withCandidates(String(args.threadId), admitted, located.candidates), this.options.threadHomes)
      // A thread an address named that the caller can't read by id: a refusal says no more than that.
      const target = resolved?.form === 'thread' && resolved.address !== args.threadId ? (args.threadId as string) : undefined
      return target && outcome.isError && namesThread(outcome.text, target) && !visible(target) ? OUT_OF_REACH : outcome
    }
    if (args.runId !== undefined) return refused('invalid_arguments', `runId names one run; leave it out with thread "${resolved.address}".`)
    if (args.expectedRevision !== undefined) return refused('invalid_arguments', `expectedRevision is one thread's queue revision; leave it out with thread "${resolved.address}", or name one thread.`)
    // Each target's key comes from the call's key and the target; the one target of a set is keyed as a call that named it.
    const keyOf = (threadId: string) => (resolved.targets.length === 1 ? request.toolCallId : `${request.toolCallId}:${threadId}`)
    const one = async ({ target, args: targetArgs }: ReturnType<typeof fanOutCalls>[number]) => {
      // Cancelled: no later target is sent anything.
      if (request.signal.aborted) return notSentRow(target, visible(target.threadId))
      const each = { ...site, request: { ...request, toolCallId: keyOf(target.threadId) } }
      let outcome: ToolOutcome
      try {
        const called = this.variantOf(name, tool, targetArgs, turn, site.calledAs, named)
        outcome = 'name' in called ? await this.callAdmitted(name, called, targetArgs, caller, each) : called
      } catch (error) {
        const refusedNow = refusalOutcome(error)
        if (!refusedNow) throw error
        outcome = refusedNow
      }
      return fanOutRow(target, outcome, visible(target.threadId))
    }
    const rows = new Map<string, Record<string, unknown>>()
    // A send to several reaches only the subagents that were working when it was first made (`idleTargets`): one that
    // finished would start a new turn on a message meant for the ones still at work. A retry skips the same ones.
    const idle = new Set(name === 'thread_send' ? resolved.idle ?? [] : [])
    let skipped = 0
    const calls = fanOutCalls(name, args, resolved).filter((call) => {
      if (!idle.has(call.target.threadId)) return true
      // A thread the caller can no longer read gets the row any unreadable target gets: whether it was working stays hidden.
      if (!visible(call.target.threadId)) rows.set(call.target.threadId, fanOutRow(call.target, OUT_OF_REACH, false))
      else {
        rows.set(call.target.threadId, idleRow(call.target, true))
        skipped += 1
      }
      return false
    })
    // Waits run side by side; a send or a Stop runs one target at a time, in the order the address recorded.
    if (name === 'thread_wait') (await Promise.all(calls.map(one))).forEach((row, index) => rows.set(calls[index].target.threadId, row))
    else for (const call of calls) rows.set(call.target.threadId, await one(call))
    const results = fanOutRows(resolved, rows, visible)
    const note = !results.length
      ? `"${resolved.address}" names no thread now.`
      : name === 'thread_stop'
        ? 'Stopping each of your subagents also stops what it delegated, deepest first.'
        : skipped > 0
          ? `${skipped === results.length ? 'None of them is' : `${skipped} of them ${skipped === 1 ? 'is' : 'are'}`} working now, so ${skipped === 1 ? 'it was' : 'they were'} skipped. Name one to give it new work.`
          : undefined
    return { text: JSON.stringify({ address: resolved.address, results, ...(note ? { note } : {}) }) }
  }

  /** Whether the caller may read a thread by id, as `thread_read` checks it: what an address may name to it. */
  private readableBy(caller: McpCaller, turn: AppToolTurn): (threadId: string) => boolean {
    const read = this.tools.get('thread_read')
    return (threadId) => {
      if (threadId === caller.threadId) return true
      if (!read) return false
      try {
        return !('refusal' in this.heldNow(read, { threadId }, caller, { turn }))
      } catch {
        return false
      }
    }
  }

  /**
   * The declaration that runs a call of `name`: the old tool's own when the call is the variant it became (`toolVariant`),
   * so it is checked and run as that tool always was, whichever name it came under; else `tool`. A definition's turn
   * runs only the variants every turn has (`queue_enqueue`): a definition delegates nothing. A bot's turn runs its own
   * tool through the bot port or not at all: never the thread tool in its place (the one of `subagent_start` and
   * `work_start` the turn is offered). A call that named a thread by address (`addressed`) is the thread tool: on a bot's
   * turn, never one of its own; it is still `queue_enqueue` when it gives that thread's queue revision, on every turn, so
   * a retry of `queue_enqueue` under the address is the same request. A call under an old name that runs by name
   * (`runsUnderOwnName`) is that tool whatever its arguments. A `thread_send` that gives `expectedRevision` and is not
   * `queue_enqueue` is refused before anything is sent: nothing else reads a revision. The registry's preflight
   * (`resolveCall`) and its dispatch both choose here, so a gate judges the tool that runs.
   */
  private variantOf(name: string, tool: MousseTool, args: Record<string, unknown>, turn: AppToolTurn, calledAs?: string, addressed = false): MousseTool | ToolOutcome {
    const kind = turn.bot ? 'bot' : turn.definition ? 'definition' : 'thread'
    const byName = calledAs && canonicalToolName(calledAs) === name && runsUnderOwnName(calledAs, kind) ? this.variants.get(calledAs) : undefined
    if (byName) return byName
    // A bot's call that named a thread is never one of its own tools; under a bot tool's own name it is refused below.
    // One whose address named a bot (`bot`, `addressedArgs`) is its own `bot_send`.
    const botAddressed = addressed && turn.bot && args.bot === undefined
    const olds = botAddressed && calledAs && isBotVariant(calledAs) ? [] : toolVariants(name, args, kind).filter((old) => !(botAddressed && isBotVariant(old)))
    // A bot's old name runs its own tools or none: a thread it can't take is refused, never sent to the thread tool.
    if (turn.bot && calledAs && isBotVariant(calledAs) && !olds.length)
      return refused('invalid_arguments', `${calledAs} is your own work's tool and takes no thread. To reach a thread, call ${name}.`)
    const declared = olds.flatMap((old) => this.variants.get(old) ?? [])
    if (turn.bot && olds.length && !declared.length) return refused('unavailable', `${olds[0]} is not available here: your bot's tools are not.`)
    // A call under an old name is that tool and no other (`work_start` never runs as `subagent_start`).
    const running = declared.find((variant) => variant.name === calledAs) ?? declared.find((variant) => variant.offered?.(turn) ?? true) ?? declared[0] ?? tool
    if (name === 'thread_send' && args.expectedRevision !== undefined && running.name !== 'queue_enqueue')
      return refused('invalid_arguments', `expectedRevision applies only when you queue work: a message to your own thread, or to one thread's queue with no runId, subagent or intent "note".`)
    return running
  }

  /**
   * A call of the app tool `tool`, admitted (`admit`), held to what the authority compiler compiled for it in this turn
   * (`compileTool`), step by step: the bot's grant, the targets, what the turn lacks, a definition's grants, asking
   * first, then its handler.
   */
  private async callAdmitted(name: string, called: MousseTool, calledArgs: Record<string, unknown>, caller: McpCaller, site: CallSite): Promise<ToolOutcome> {
    // A tool of variants: the call is the variant its arguments name, with that variant's authority, under this name.
    const variant = called.variantOf?.(calledArgs, { threadId: caller.threadId, turn: site.turn, toolCallId: site.request.toolCallId })
    if (variant && 'refused' in variant) return variant.refused
    if (!variant?.conceals) return this.callVariant(name, variant ?? { tool: called, args: calledArgs }, caller, site)
    // The variant read a thread from what the call named: a refusal that would name it (one the caller may not reach)
    // says only that there is no such request.
    const { threadId, refusal } = variant.conceals
    let outcome: ToolOutcome
    try {
      outcome = await this.callVariant(name, variant, caller, site)
    } catch (error) {
      const refusedNow = refusalOutcome(error)
      if (!refusedNow) throw error
      outcome = refusedNow
    }
    return outcome.isError && namesThread(outcome.text, threadId) ? refusal : outcome
  }

  /**
   * How every gate judges a call before the registry runs it (`ToolHost.resolveAppCall`): the canonical name, the
   * variant it is (a bot's grant names variants), and the arguments it runs with, read as `callAdmitted` reads them, so
   * a runtime's gate, a definition's grant and approval digest, and the registry all see the same call.
   */
  resolveCall(calledAs: string, rawArgs: Record<string, unknown>, at: { threadId: string; runId: string }): ResolvedCall | { refused: ToolOutcome } {
    // A thread catalogue turn's `use_tool` is judged as the tool it names, with the arguments it will run with.
    if (calledAs === BOT_USE_TOOL) {
      const turn = this.options.turns?.get(at.runId)
      if (threadCatalogueTurn(turn, at.threadId)) {
        const inner = this.unwrapThreadUseTool(rawArgs, turn)
        if ('refused' in inner) return inner
        const resolved = this.resolveDirect(inner.calledAs, { ...inner.args, ...(rawArgs.clientRequestId !== undefined ? { clientRequestId: rawArgs.clientRequestId } : {}) }, at)
        // A refusal of its arguments here (a variant's or an address's) adds the schema, as one at dispatch does.
        return 'refused' in resolved ? { refused: withSchemaOnArgumentRefusal(resolved.refused, inner.schema) } : { ...resolved, via: BOT_USE_TOOL }
      }
      // A bot's catalogue turn on Pi: judged as the tool it names, unwrapped as dispatch unwraps it, keyed as it keys it.
      if (piBotCatalogueTurn(turn, at.threadId)) {
        const inner = this.unwrapBotUseTool(rawArgs, turn)
        if ('refused' in inner) return inner
        const key = inner.clientRequestId ?? rawArgs.clientRequestId
        const resolved = this.resolveDirect(inner.calledAs, { ...inner.args, ...(key !== undefined ? { clientRequestId: key } : {}) }, at)
        return 'refused' in resolved ? { refused: withSchemaOnArgumentRefusal(resolved.refused, inner.schema) } : { ...resolved, via: BOT_USE_TOOL }
      }
    }
    const slim = calledAs === BOT_USE_TOOL ? undefined : this.compactDirectCheck(calledAs, rawArgs, this.options.turns?.get(at.runId))
    if (slim && 'refused' in slim) return slim
    const resolved = this.resolveDirect(calledAs, slim ? slim.args : rawArgs, at)
    // A catalogue turn's direct call of a hidden tool (a model that remembers one): its argument refusal adds the schema too.
    if (!('refused' in resolved)) return resolved
    return { refused: withSchemaOnArgumentRefusal(resolved.refused, this.hiddenToolSchema(calledAs, this.options.turns?.get(at.runId), at.threadId)) }
  }

  /** `resolveCall` of a call by the tool's own name (or an old one), never through a catalogue's `use_tool`. */
  private resolveDirect(calledAs: string, rawArgs: Record<string, unknown>, at: { threadId: string; runId: string }): ResolvedCall | { refused: ToolOutcome } {
    const { clientRequestId, ...given } = rawArgs
    const canonical = canonicalToolCall(calledAs, given)
    const { name } = canonical
    // The thread its `threadId` names as the call will read it (`callAddressed`), so a gate judges that id.
    const declared = declaredThreadArgs(name, canonical.args, this.options.threadHomes)
    if (declared.refused) return { refused: declared.refused }
    const named = declared.args
    // The call's id as the MCP server will key it (`mcp:<clientRequestId>`), so a retry resolves as its receipt says.
    const key = typeof clientRequestId === 'string' && clientRequestId.trim() ? { toolCallId: `mcp:${clientRequestId.trim()}` } : {}
    const turn = this.options.turns?.get(at.runId)
    if (turn && !turn.bot && isBotVariant(calledAs)) return { refused: notBotsTool(calledAs) }
    // Its `thread` address as the call will resolve it (a gate records nothing), so a gate judges the ids it names.
    const caller: McpCaller = { threadId: at.threadId, runId: at.runId, provider: '', accessLevel: 'manage' }
    const addressed = addressedArgs({
      addresses: this.options.addresses, tool: name, args: named, callerThreadId: at.threadId, toolCallId: key.toolCallId, record: false,
      visible: turn ? this.readableBy(caller, turn) : () => false, bots: turn ? botReachOf(turn) : 'none'
    })
    if ('refused' in addressed) return { refused: addressed.refused }
    const tool = this.tools.get(name)
    // A bot's own tool that this call is (`variantOf`): the gate judges it by that name, as the bot's grant does.
    const running = tool && turn ? this.variantOf(name, tool, addressed.args, turn, calledAs, named.thread !== undefined) : undefined
    if (running && !('name' in running)) return { refused: running }
    // Where the call reads a plain id another computer lists, as `callAddressed` finds it; the gate is never told which
    // computers list an id several do.
    const args = running && turn ? this.located(name, running, { args: addressed.args, here: declared.here }, caller, turn).args : addressed.args
    if (running && running !== tool) return { name, variant: running.name, args }
    if (!tool?.variantOf || !turn) return { name, variant: name, args }
    const variant = tool.variantOf(args, { threadId: at.threadId, turn, ...key })
    return 'refused' in variant ? variant : { name, variant: variant.tool.name, args: variant.args }
  }

  /**
   * `locatedThreadArgs` for a call that may read threads at all: a bot's turn only when its grant allows the tool (read
   * without asking or showing anything, `BotAuthority.allows`), and never a definition's run, which is held to its own
   * grants. Any other call keeps its id, and its checks refuse it as before.
   */
  private located(name: string, running: MousseTool, declared: DeclaredThread, caller: McpCaller, turn: AppToolTurn): LocatedThread {
    const homes = this.options.threadHomes
    if (!homes || declared.here || turn.definition) return { args: declared.args }
    const bot = turn.bot
    if (bot && (bot.turnRefusals?.has(running.name) || bot.allows?.({ kind: 'app', tool: running.name, args: declared.args }) !== true)) return { args: declared.args }
    return locatedThreadArgs(name, declared, caller.threadId, homes)
  }

  /** `callAdmitted` once the call is its variant. */
  private async callVariant(name: string, variant: { tool: MousseTool; args: Record<string, unknown> }, caller: McpCaller, site: CallSite): Promise<ToolOutcome> {
    const { active, turn, request } = site
    const { tool, args } = variant
    const held = this.heldNow(tool, args, caller, site)
    if ('refusal' in held) return held.refusal
    const { compiled } = held
    let { scope } = held
    // A definition run: its grants, policy and approvals hold for every call, as in the in-process loop.
    // A call the runtime's gate already authorized in full (approval included, before it was
    // charged) is revalidated without asking again; any other call is authorized here.
    if (compiled.definition) {
      const refused = await this.authorizeDefinition(name, args, site)
      if (refused) return refused
    }
    // A tool that changes the workspace or settings asks first unless the run's permission mode allows this variant of
    // the call; a rejection ends the call before its handler runs and writes no ledger row.
    const ask = compiled.askFirst(args)
    if (ask) {
      const refusal = await this.askFirst(tool, caller, request.signal, args, ask, request.helper)
      if (refusal) return refusal
      // Asking took time: a bot's grant may have narrowed while the person answered. The call runs only under what holds
      // now, never the authority it had when it asked.
      const still = this.heldNow(tool, args, caller, site)
      if ('refusal' in still) return still.refusal
      scope = still.scope
    }
    const ctx: ToolCallContext = { caller, turn, toolCallId: request.toolCallId, signal: request.signal, transport: 'mcp', ...(scope ? { scope } : {}) }
    const ledger = this.options.toolLedger?.(active)
    const ledgerId = ledger?.start({ type: 'toolCall', id: ctx.toolCallId, name, arguments: args } as ToolCall)
    // A bot's call runs now: its activation counts it here, once (`BotAuthority.callRuns`).
    turn.bot?.callRuns?.()
    let outcome: ToolOutcome
    try {
      // A bot chat's call of the web or a bound service runs within the chat's budgets (`BotQuickCalls`): it only reads,
      // so it stops at its deadline or when the owner writes.
      const quick = BOT_CHAT_QUICK_TOOLS.has(name) ? turn.bot?.quickCalls : undefined
      outcome = quick
        ? await quick.run({ tool: name, readOnly: true, signal: ctx.signal, call: (signal) => this.runHandler(tool, args, { ...ctx, signal }, turn.toolAccess) })
        : await this.runHandler(tool, args, ctx, turn.toolAccess)
    } catch (error) {
      if (ledgerId) ledger?.failed(ledgerId)
      if (error instanceof McpToolError) throw error
      return refused('failed', error instanceof Error ? error.message : String(error))
    }
    if (ledgerId) {
      if (outcome.isError) ledger?.failed(ledgerId)
      else ledger?.commit(ledgerId)
    }
    // A handler's own error result says why in words: it is put in the refusal shape here, once for every tool.
    return asRefusal(outcome)
  }

  /**
   * What the call holds for `caller` now, checked step by step: the bot's grant, the targets, what the turn
   * lacks, a person's provenance. The refusal, or the compiled tool and its scope. Run when the call is admitted, and
   * again once a person answered its ask (`askFirst`), so what changed while it waited holds.
   */
  private heldNow(tool: MousseTool, args: Record<string, unknown>, caller: McpCaller, site: Pick<CallSite, 'turn'>): { refusal: ToolOutcome } | { compiled: CompiledTool; scope: ReturnType<CompiledTool['authorize']> } {
    const { turn } = site
    const compiled = this.compiled(tool, turn, caller)
    // A bot's thread tool ("use your threads"): its grant first, which this turn holds only in the lanes that may use the
    // tool and only while this computer allows it (a refusal there is the bot's ask, never a scope error), then where the
    // call may reach, decided by the bot's rules.
    if (compiled.botThreads) {
      const refusal = compiled.grantRefusal(args)
      if (refusal) return { refusal }
    }
    // Targets are checked first: a refused call asks nobody anything and leaves no ledger row.
    let scope: ReturnType<CompiledTool['authorize']>
    try {
      scope = compiled.authorize(caller, args, this.options.access)
    } catch (error) {
      const outcome = refusalOutcome(error)
      if (!outcome) throw error
      return { refusal: outcome }
    }
    const lacks = compiled.lacks()
    if (lacks) return { refusal: lacks }
    // A bot turn: every other app tool is held to the bot's grant, on every call. A thread tool was checked above.
    if (!compiled.botThreads) {
      const refusal = compiled.grantRefusal(args)
      if (refusal) return { refusal }
    }
    return { compiled, scope }
  }

  /**
   * A Mousse tool's result for a bot's turn, with its UTC times written in the owner's zone (`localizeIsoTimes`): the
   * bot tells its owner the times it reads, so they read like its "Now" line. Other turns, the owner's own MCP
   * servers' results, and a bot whose zone is not known are left as they came.
   */
  private inOwnerZone(turn: AppToolTurn, outcome: ToolOutcome): ToolOutcome {
    if (!turn.bot) return outcome
    let zone: string | undefined
    try {
      zone = this.options.botTimeZone?.()
    } catch {
      // Reading the zone never fails the call: the times stay in UTC.
    }
    if (!zone) return outcome
    const text = localizeIsoTimes(outcome.text, zone)
    return text === outcome.text ? outcome : { ...outcome, text }
  }

  /** `tool`'s authority in `turn` for this caller (`compileTool`). */
  private compiled(tool: MousseTool, turn: AppToolTurn, caller: McpCaller): CompiledTool {
    return compileTool(tool, {
      turn,
      readOnly: this.options.readOnlyThread?.(caller.threadId) === true,
      permissionMode: () => this.options.permissionModeFor?.(caller.runId),
      rootedInWebhook: () => this.options.rootedInWebhook?.(caller.runId) === true
    })
  }

  /**
   * A subagent's `lacks_capability` refusal is reported up its tree (§2.4): to its parent when the parent holds what it
   * lacks, else to the root of its tree, which names what would give it. The owner tells each the first time per
   * capability of the work. The refusal says who was told. A bot's tree asks its owner instead (not here).
   */
  private reportingLacks(name: string, site: CallSite, outcome: ToolOutcome): ToolOutcome {
    if (!outcome.isError || !this.options.reportLacks || site.turn.bot) return outcome
    const refusal = readRefusal(outcome.text)
    if (refusal?.code !== 'lacks_capability' || !refusal.lacks) return outcome
    let parentThreadId: string | undefined
    try {
      parentThreadId = this.options.subagentThread?.(site.threadId) === true ? this.options.parentThread?.(site.threadId) : undefined
    } catch {
      parentThreadId = undefined
    }
    if (!parentThreadId) return outcome
    const to = parentHolds(refusal.lacks, this.holderState(parentThreadId)) ? 'parent' : 'root'
    try {
      this.options.reportLacks({ threadId: site.threadId, runId: site.active, tool: name, lacks: refusal.lacks, ...(refusal.fix ? { fix: refusal.fix } : {}), to, parentThreadId })
    } catch (error) {
      console.warn('[mcp] a subagent\'s missing capability could not be reported', { threadId: site.threadId, error: error instanceof Error ? error.message : String(error) })
      return outcome
    }
    const told = to === 'parent'
      ? 'Your parent holds this and was told; leave it to your parent, or say in your result what you needed.'
      : 'No thread above you holds this; the thread at the root of your tree was told what would give it. Say in your result what you needed.'
    const { data } = JSON.parse(outcome.text) as { data?: Record<string, unknown> }
    const { code, message, ...rest } = refusal
    return { ...outcome, text: refusalText(code, `${message} ${told}`, { ...rest, data: { ...(data ?? {}), told: to } }) }
  }

  /** What `threadId` holds now (`parentHolds`): its lineage. */
  private holderState(threadId: string): Parameters<typeof parentHolds>[1] {
    return { readOnly: this.options.readOnlyThread?.(threadId) === true }
  }

  /**
   * The checks every call over MCP passes before anything about its tool: the thread has an active
   * run, the credential is current and acts for that run (or a run the owner says it waited for),
   * the run's turn is registered, and a `per_call` runtime's call carries that turn's token. Returns
   * where the call stands, with the turn and attempt tokens taken out of its arguments. The MCP relay
   * admits its calls here too.
   */
  async admit(rawArgs: Record<string, unknown>, request: McpCallRequest): Promise<RelayAdmission> {
    const { credential } = request
    const threadId = credential.threadId
    const gate = await this.options.awaitLiveRun?.(threadId)
    const active = this.options.activeRunId(threadId)
    // A call that waited for a particular run acts as that run or not at all: never as another one that
    // happens to be active (a person's turn stuck in its sign-in check, say).
    if (gate && (gate.runId === null || gate.runId !== active))
      throw notLive(`The turn the runtime started for thread ${threadId} did not become active; its tools are closed.`)
    if (!active) throw notLive(`Thread ${threadId} has no active run; its tools are closed until the next turn.`)
    if (!credential.current()) throw notLive(`This credential of thread ${threadId} was replaced; its tools are closed.`)
    // The credential acts for its own run only. A gate is the thread owner's word that the waiting
    // call belongs to the run that became active (a turn the runtime started itself).
    if (credential.runId !== active && !gate) throw notLive(`This credential belongs to an earlier turn of thread ${threadId}; its tools are closed.`)
    const live = this.options.turns?.get(active)
    if (!live) throw notLive(`The turn of thread ${threadId} is not running; its tools are closed.`)
    const turn = request.helper ? delegableTurn(live) : live
    const args = { ...rawArgs }
    const turnToken = args[TURN_TOKEN_KEY]
    const attemptToken = args[ATTEMPT_TOKEN_KEY]
    delete args[TURN_TOKEN_KEY]
    delete args[ATTEMPT_TOKEN_KEY]
    // The token the call is bound to: the attempt's when it carries one, else the turn's.
    const boundToken = turn.attemptToken !== undefined && attemptToken !== undefined ? turn.attemptToken : turn.turnToken
    if (credential.binding === 'per_call') {
      const tagged = turn.attemptToken !== undefined && attemptToken !== undefined
        ? attemptToken === turn.attemptToken
        : turnToken === turn.turnToken
      if (!tagged) throw notLive(`This call was made for an earlier turn of thread ${threadId}; it was not run.`)
    }
    const caller: McpCaller = { threadId, runId: active, provider: credential.provider, accessLevel: credential.accessLevel }
    return { threadId, active, turn, args, caller, boundToken }
  }

  /**
   * A definition run's call: its grants, policy and approvals. A call the runtime's gate already
   * authorized in full (approval included, before it was charged) is revalidated without asking
   * again; any other call is authorized here. The run is checked again right before the tool runs,
   * since it may have ended while the approval waited. Returns the refusal, or undefined to run.
   */
  private async authorizeDefinition(name: string, args: Record<string, unknown>, at: CallSite): Promise<ToolOutcome | undefined> {
    const { threadId, active, turn, credential, boundToken, request } = at
    const definition = turn.definition!
    const callId = request.toolCallId.startsWith('mcp:') ? request.toolCallId.slice('mcp:'.length) : request.toolCallId
    // Transport fields are not part of the call, here as at the gate.
    const checked = withoutTransportFields(args)
    const projectPath = turn.projectPath ? { projectPath: turn.projectPath } : {}
    // A per-call runtime's gate authorized this exact call (turn, tool, call id, arguments).
    const handedOver = credential.binding === 'per_call' && takeAuthorizedCall(definition, { turnToken: boundToken, toolName: name, callId, args: checked })
    if (handedOver) {
      const refusal = definitionRefusal(definition, { toolName: name, args: checked, ...projectPath })
      if (refusal) return refused('not_granted', refusal)
      if (request.signal.aborted) return refused('cancelled', 'Tool dispatch cancelled immediately before side effects.')
    } else {
      const decision = await authorizeDefinitionCall(definition, { toolName: name, args: checked, ...projectPath, signal: request.signal })
      if (!decision.allowed) return refused('not_granted', decision.message)
    }
    if (this.options.activeRunId(threadId) !== active || this.options.turns?.get(active) !== hostingTurn(turn) || !credential.current())
      throw notLive(`Run ${active} is no longer the active run of thread ${threadId}; the tool was not run.`)
    return undefined
  }

  /**
   * A call of one of the turn's proxied user MCP tools (`userMcpForTurn`), held to what an app tool
   * is held to: the turn's liveness (checked by the caller), a definition's grants and approvals,
   * the actor's grant at call time and the run's tool ledger.
   */
  private async callUserMcp(name: string, args: Record<string, unknown>, at: CallSite): Promise<ToolOutcome> {
    const { active, turn, request } = at
    const proxy = this.options.userMcp!
    if (turn.bot) return this.callBotMcp(turn.bot, name, args, at)
    const tool = this.offeredTool(active, turn, name)
    // Offered earlier in the turn is not enough: the caller-aware extension policy is read again at dispatch.
    if (!tool || this.serverHidden(at.threadId, tool)) throw new McpToolError('mousse_unknown_tool', `No Mousse tool named ${name}.`)
    if (turn.definition) {
      const refused = await this.authorizeDefinition(name, args, at)
      if (refused) return refused
    }
    const checked = withoutTransportFields(args)
    const allowed = await proxy.allowed(name, turn.projectPath, turn.actor)
    if (!allowed.allowed) return refused('not_granted', allowed.reason ?? 'MCP tool is not enabled for this actor.')
    // R1 & R10: recheck live caller policy after awaited authorization/grant checks so a mid-wait Bot disconnect or Thread mute sends nothing.
    if (this.serverHidden(at.threadId, tool)) throw new McpToolError('mousse_unknown_tool', `No Mousse tool named ${name}.`)
    const ledger = this.options.toolLedger?.(active)
    const ledgerId = ledger?.start({ type: 'toolCall', id: request.toolCallId, name, arguments: checked } as ToolCall)
    let outcome: ToolOutcome
    try {
      // The caller's run rides on the actor, so an extension server learns the caller's session (`_meta["mousse/session"]`).
      // R1 & R10: carry the live caller policy into McpManager's final pre-send dispatch fence too.
      outcome = userMcpOutcome(await proxy.call(name, checked, turn.projectPath, request.signal, { ...turn.actor, runId: active }, {
        assertDispatchActive: () => {
          if (this.serverHidden(at.threadId, tool)) throw new McpToolError('mousse_unknown_tool', `No Mousse tool named ${name}.`)
        }
      }))
    } catch (error) {
      if (ledgerId) ledger?.failed(ledgerId)
      if (error instanceof McpToolError) throw error
      return { text: error instanceof Error ? error.message : String(error), isError: true }
    }
    if (ledgerId) {
      if (outcome.isError) ledger?.failed(ledgerId)
      else ledger?.commit(ledgerId)
    }
    return outcome
  }

  /**
   * A bot turn's call of one of its owner's MCP tools on Pi (`callForBot`): only a tool the turn was offered runs, after
   * the bot's authority allows it, on the owner's connection, within the turn's stop signal and deadline. Its ledger
   * row is written like any proxied call's.
   */
  private async callBotMcp(bot: NonNullable<AppToolTurn['bot']>, name: string, args: Record<string, unknown>, at: CallSite): Promise<ToolOutcome> {
    const mcp = this.options.botMcp
    if (!mcp || !bot.mcpTools?.some((tool) => tool.providerName === name)) throw new McpToolError('mousse_unknown_tool', `No Mousse tool named ${name}.`)
    const checked = withoutTransportFields(args)
    const ledger = this.options.toolLedger?.(at.active)
    const ledgerId = ledger?.start({ type: 'toolCall', id: at.request.toolCallId, name, arguments: bot.maskMcpArguments?.(checked) ?? checked } as ToolCall)
    const outcome = await callForBot({ bot, name, args: checked, toolCallId: at.request.toolCallId, ...(ledgerId ? { invocationId: ledgerId } : {}), signal: at.request.signal, mcp, images: at.turn.toolImages === true, runId: at.active })
    if (ledgerId) {
      if (outcome.isError) ledger?.failed(ledgerId)
      else ledger?.commit(ledgerId)
    }
    return outcome
  }

  /**
   * A call that asks first (`CompiledTool.askFirst`): the outcome it gets instead of running, or null when the person
   * allowed it once. An owner that cannot ask rejects, and so does a run nobody answers: nothing runs unapproved.
   */
  private async askFirst(tool: MousseTool, caller: McpCaller, signal: AbortSignal, args: Record<string, unknown>, ask: AskFirst, helper?: McpCallRequest['helper']): Promise<ToolOutcome | null> {
    const { needs } = ask
    // A run nobody answers (`approvals: 'never'`) is refused at once rather than waiting for a person.
    if (ask.unattended) return refused('needs_person', APPROVALS_REFUSED_MESSAGE)
    const notApproved = `The user did not approve ${canonicalToolName(tool.name)}, so it did not run. Do not retry it unless they ask.`
    const rejected: ToolOutcome = refused('not_approved', notApproved)
    if (!this.options.askApproval) return rejected
    try {
      const answers = await this.options.askApproval(
        caller.threadId,
        [{
          id: 'permission',
          prompt: (typeof tool.approvalPrompt === 'function' ? tool.approvalPrompt(args, caller) : tool.approvalPrompt) ?? (tool.name === 'thread_return'
            ? "Allow Mousse to hand this fork's work back to the thread it was forked from?"
            : 'Allow this Mousse tool to change files in this workspace?'),
          options: [{ id: 'allow', label: 'Allow once' }, { id: 'reject', label: 'Reject' }]
        }],
        {
          signal,
          approval: {
            action: 'edit',
            permissionKey: tool.permissionKey ?? PERMISSION_KEYS.mousseIntegrate,
            options: [{ id: 'allow', decision: 'allow', scope: 'once' }, { id: 'reject', decision: 'reject' }],
            tool: { name: tool.name, input: args },
            // A helper's ask is the hosting run's own request, shown on the helper's thread as well.
            ...(helper?.kind === 'helper' ? { helper: { agentId: helper.agentId } } : {}),
            // A call that needs Full access to run unasked is the person's alone: no agent answers it for them.
            ...(needs === 'full' ? { reason: 'Only you can allow this: it needs Full access to run without asking.' } : {}),
            // A call that asks every time (`asksEveryCall`) is the person's alone, in every mode.
            ...(needs === 'always' ? { reason: 'Only you can allow this: Mousse asks you every time.' } : {})
          }
        }
      )
      if (answers.permission === 'allow' && !signal.aborted) return null
      const why = typeof answers.feedback === 'string' ? answers.feedback.trim().slice(0, 1000) : ''
      return why ? refused('not_approved', `${notApproved} Reason: ${why}`) : rejected
    } catch {
      return rejected
    }
  }

  /**
   * A read-only child's workspace capability (`SHARED_READER_POLICY`) checks the paths of the tools
   * it governs, as in the pi loop; the tools a read-only child may call over MCP stay as listed.
   */
  private runHandler(tool: MousseTool, args: Record<string, unknown>, ctx: ToolCallContext, access: AgentToolAccess | undefined): Promise<ToolOutcome> {
    const run = async (): Promise<ToolOutcome> => tool.handler(args, ctx)
    return access?.allows(tool.name) ? access.execute(tool.name, args, run) : run()
  }
}
