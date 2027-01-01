import type { JsonObject, Tool, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import { recordSubagentCall } from '../../../../shared/subagentTools'
import type { LlmToolEvent, StreamingLlmToolEvent } from '../../../harness/turnEvents'
import { hostingTurn } from '../../nativeHelpers'
import {
  CLIENT_REQUEST_ID_SCHEMA,
  McpToolError,
  plainSchema,
  type JsonSchema,
  type McpCaller,
  type MousseTool,
  type ToolCallContext,
  type ToolOutcome,
  type ToolTimeline
} from './types'

/** `delegate_task` arguments (docs/run-engine/SPEC.md §14.2). */
export interface DelegateTaskInput {
  prompt: string
  /** Provider instance the child runs on (`claude`, `pi:openai`, ...); defaults to the caller's. */
  instanceId?: string
  model?: string
  /** The model's reasoning level (one of its `efforts` from `model_list`); needs `model`. Absent: its default. */
  effort?: string
  /** A label for the subagent's job; it narrows nothing (`readOnly` does). */
  role?: string
  /** `isolated`: a worktree of its own. `shared`: the caller's own folder. Either way, every tool the caller has. */
  workspace: 'isolated' | 'shared'
  /**
   * A read-only subagent: the narrow kind (an explorer, a read-only reviewer or researcher). It works in the caller's
   * folder whatever `workspace` says, and reads files and the web, with Mousse's read-only tools: no shell, no edits,
   * no other MCP servers. Absent: a general-purpose subagent with everything the caller has.
   */
  readOnly?: boolean
  wake?: 'always' | 'settled_only'
  /**
   * The subagent's title: its address among the caller's subagents. The `delegate_task` tool
   * requires it; a host call without one derives a title from the prompt.
   */
  title?: string
  /**
   * Another of the user's computers to run the subagent on (issue #469): its name or id from
   * `computer_list`. Absent: this computer.
   */
  computer?: string
  /** A remote subagent is stopped after this many minutes (a whole number, at least 1); absent: it runs until it ends or is stopped. */
  maxMinutes?: number
  /**
   * A forked subagent (issue #3456): it starts with a bounded copy of the caller's conversation up to the caller's
   * latest finished turn (`atRunOrdinal`: that turn; `headEntryId`: that message), plus `excerpt` to look at.
   * Absent: it starts with none of the caller's conversation. Not with `computer`.
   */
  fork?: DelegateFork
  /** The caller's subagents whose last answers Mousse adds after the prompt, word for word. */
  includeAnswers?: string[]
}

export interface DelegateFork {
  atRunOrdinal?: number
  headEntryId?: string
  excerpt?: string
}

/** The model's tool call that invoked a delegation tool; its id derives the clientRequestId. */
export interface DelegationToolCall {
  toolCallId: string
}

/**
 * The task a delegation tool names: a `delegationId`, or `subagent` (a title, a childThreadId or a
 * delegationId) for the subagent's latest task. At least one is set.
 */
export interface SubagentRef {
  delegationId?: string
  subagent?: string
}

/**
 * Delegation tools (SPEC §14.2, `ToolHost`). Host-minted per turn; never accepted from protocol
 * input.
 */
export interface DelegationToolHost {
  delegateTask(input: DelegateTaskInput, call: DelegationToolCall): Promise<unknown>
  /** With `queue` the follow-up waits behind what else is queued there; without, it goes ahead of what a person queued. */
  continueSubagent(input: { subagent: string; prompt: string; queue?: true; includeAnswers?: string[] }, call: DelegationToolCall): Promise<unknown>
  answerSubagent(input: { subagent: string; requestId: string; answers: Record<string, string | string[]> }, call: DelegationToolCall): Promise<unknown> | unknown
  /** `acknowledge: false`: the read is not the thread's own turn (a native helper's call), so the result stays unacknowledged. */
  taskStatus(input: SubagentRef, options?: { acknowledge?: false }): Promise<unknown> | unknown
  /** `call`: a Stop by title records a receipt under its key, so a retry replays it instead of stopping newer work. */
  taskCancel(input: SubagentRef, call?: DelegationToolCall): Promise<unknown>
  listDelegations(): unknown
  listSubagents(): unknown
  /** The user's other computers a subagent may run on, and whether each can take this caller's work. */
  listComputers(): Promise<unknown> | unknown
  /** The agents and models a subagent or thread may run on, here or on `computer` (`model_list`). */
  listModels?(input: { computer?: string }): Promise<unknown> | unknown
}

/** `includeAnswers` of `thread_create` (kind "subagent") and `thread_send` to a subagent: answers travel whole, never retyped by the caller. */
export const INCLUDE_ANSWERS_SCHEMA = {
  type: 'array',
  items: { type: 'string' },
  description: 'Your subagents whose answers this subagent should read, by title (or childThreadId). Mousse adds the last one you got from each after your text, word for word: never copy or summarize an answer yourself. Its own answer is left out.'
} satisfies JsonSchema

/** `includeAnswers` on a call that does not give one of a thread's own subagents work: refused, never dropped unsaid. */
export const INCLUDE_ANSWERS_ELSEWHERE = 'includeAnswers goes with work for one of your own subagents. Nothing was sent.'

/** The `includeAnswers` of a call, checked; absent when it names nobody. */
export function includedAnswers(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((ref) => typeof ref !== 'string' || !ref.trim())) throw new Error('includeAnswers must be a list of your subagents\' titles')
  return value.length ? (value as string[]).map((ref) => ref.trim()) : undefined
}

/** Tool schemas for subagent operations. */
const DELEGATION_TOOLS: Tool[] = [
  { name: 'delegate_task', description: 'Start a new subagent on its own thread and return at once with its delegationId. Mousse sends you a notice with the result when it finishes. title is a short role-like name ("API reviewer"), unique among your subagents: it is how you address the subagent later (subagent in thread_send, thread_wait and thread_stop); when it is taken the call returns title_taken and starts nothing. A subagent has everything you have: your shell, your tools, your MCP servers, your skills and your permission mode, never more. workspace isolated gives it a worktree of its own; shared runs it in your own folder, where its edits land in your files as it makes them. readOnly true starts the narrow kind instead (an explorer, a read-only reviewer or researcher): it works in your folder and can only read files and the web and use Mousse\'s read-only tools, with no shell, no edits and no other MCP servers. role is a label and changes nothing. Mousse never merges a subagent\'s files into yours: the notice gives the base and result snapshots (pinned under refs/mousse/), where it worked and the Git state it left, and you bring the work in with git. instanceId (the agent to run, such as "claude" or "pi:openai"), model and effort (its reasoning level) default to yours; take them from model_list, and pass effort only with model. A model or agent that is not offered, or is signed out, is refused with the reason and nothing starts: tell the user, never pick another yourself. computer runs the subagent on another of the user\'s computers (a name from computer_list), in its copy of this repository and under its own agents; there instanceId and model default to that computer\'s. It runs there until it ends or is stopped; maxMinutes, when you give it, stops it after that many minutes of running time (time it waits for a person\'s answer does not count). It expires with your thread. Its result names the branch its work is on there.',
    parameters: Type.Object({ prompt: Type.String(), title: Type.String(), instanceId: Type.Optional(Type.String()), model: Type.Optional(Type.String()), effort: Type.Optional(Type.String()), role: Type.Optional(Type.String()),
      workspace: Type.Union([Type.Literal('isolated'), Type.Literal('shared')]), readOnly: Type.Optional(Type.Boolean()),
      wake: Type.Optional(Type.Union([Type.Literal('always'), Type.Literal('settled_only')])),
      computer: Type.Optional(Type.String()),
      maxMinutes: Type.Optional(Type.Integer({ minimum: 1, description: 'Use only when you specify another computer in the computer field. Caps running time in minutes.' })),
      fork: Type.Optional(Type.Union([Type.Boolean(), Type.Object({
        atRunOrdinal: Type.Optional(Type.Integer({ minimum: 1 })),
        headEntryId: Type.Optional(Type.String()),
        excerpt: Type.Optional(Type.String())
      })], { description: 'Start it with a copy of your conversation (true: up to your latest finished turn; atRunOrdinal: that turn; headEntryId: that message) and optionally an excerpt to look at, so its task need not repeat it. It runs on exactly the instanceId, model and effort named (or yours): one that cannot run now is refused, never replaced. Not with computer.' })) }) },
  { name: 'continue_subagent', description: 'Send a follow-up to a subagent you already started, by title (or childThreadId, or delegationId). It continues on the same thread with the context it has, so use it when the next step builds on what it read or did. Starts a new task, returns at once with its delegationId, and Mousse sends you a notice with the result. A subagent that is busy runs the follow-up after its current task (status queued). A subagent waiting for an answer returns needs_answer with its question; answer it with request_answer. It cannot change workspace, provider or model; start a new subagent for that.',
    parameters: Type.Object({ subagent: Type.String(), prompt: Type.String() }) },
  { name: 'answer_subagent', description: 'Answer a question one of your subagents asked (question_ask), using the requestId from continue_subagent (needs_answer) or from the question notice. answers maps each question id to the chosen option id (an array when several are allowed) or free text.',
    parameters: Type.Object({ subagent: Type.String(), requestId: Type.String(), answers: Type.Record(Type.String(), Type.Union([Type.String(), Type.Array(Type.String())])) }) },
  { name: 'task_status', description: 'Status of a subagent task, with its result once finished (bounded) and, for a task that changed files, workspaceResult: its base and result snapshots, where it worked and the Git state it left. Pass the delegationId, or the subagent title for its latest task. Reading a result acknowledges it.', parameters: Type.Object({ delegationId: Type.Optional(Type.String()), subagent: Type.Optional(Type.String()) }) },
  { name: 'task_cancel', description: 'Cancel a subagent task and everything that subagent delegated, deepest first. Pass the delegationId, or the subagent title to cancel all of its open tasks.', parameters: Type.Object({ delegationId: Type.Optional(Type.String()), subagent: Type.Optional(Type.String()) }) },
  { name: 'list_delegations', description: 'List the tasks this thread delegated, with their status.', parameters: Type.Object({}) },
  { name: 'list_subagents', description: 'List your subagents, one row per subagent: title, childThreadId, state, latest delegationId, whether a result is unread, workspace, provider and model, and for one on another computer, that computer and remoteThreadId, its thread there (the id thread_read and the other thread tools take).', parameters: Type.Object({}) },
  { name: 'computer_list', description: 'List the user\'s other computers you may start subagents or threads on (thread_create with computer): name, whether it is online, whether it has this repository, and the Mousse version it runs ("unknown" when it does not say). Each of them decides what your agents may do there. Their threads can also be listed and searched (thread_list and thread_search with computer) and read by their ids. A computer paired one way (it uses this one, which never calls it) is not listed; naming one is refused with computer_not_used. Starts nothing.', parameters: Type.Object({}) },
  { name: 'model_list', description: 'List the agents and models you can start a subagent or a thread (thread_create) on, as the model picker offers them: each entry\'s instanceId and name, whether it is ready (else why not), whether it can run subagents, and its models with their reasoning levels (effort). current is what you run on. Match the model the user names to a model id here; never guess ids. computer (a name from computer_list) lists that computer\'s instead, for thread_create computer. Starts nothing.',
    parameters: Type.Object({ computer: Type.Optional(Type.String()) }) }
]

function requireString(input: Record<string, unknown>, key: string, message: string): string {
  const value = input[key]
  if (typeof value !== 'string' || !value.trim()) throw new Error(message)
  return value
}

/** The task a call names: a `delegationId`, or a `subagent` (its title, childThreadId or delegationId). */
function subagentRef(args: Record<string, unknown>, tool: string): SubagentRef {
  const delegationId = typeof args.delegationId === 'string' && args.delegationId.trim() ? args.delegationId : undefined
  const subagent = typeof args.subagent === 'string' && args.subagent.trim() ? args.subagent : undefined
  if (!delegationId && !subagent) throw new Error(`${tool} requires a delegationId or a subagent title`)
  return { ...(delegationId ? { delegationId } : {}), ...(subagent ? { subagent } : {}) }
}

/** `fork` of a `thread_create` subagent: true, an object naming where the copy ends, or absent. */
function delegateFork(value: unknown): DelegateFork | undefined {
  if (value === undefined || value === false) return undefined
  if (value === true) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('fork must be true or an object with atRunOrdinal, headEntryId or excerpt')
  const input = value as Record<string, unknown>
  const unknown = Object.keys(input).filter((key) => key !== 'atRunOrdinal' && key !== 'headEntryId' && key !== 'excerpt')
  if (unknown.length) throw new Error(`fork takes atRunOrdinal, headEntryId and excerpt, not ${unknown.join(', ')}`)
  if (input.atRunOrdinal !== undefined && !(Number.isInteger(input.atRunOrdinal) && (input.atRunOrdinal as number) >= 1)) throw new Error('fork.atRunOrdinal must be a whole number, at least 1')
  if (input.headEntryId !== undefined && (typeof input.headEntryId !== 'string' || !input.headEntryId.trim())) throw new Error('fork.headEntryId must be a message id')
  if (input.atRunOrdinal !== undefined && input.headEntryId !== undefined) throw new Error('fork takes atRunOrdinal or headEntryId, not both')
  if (input.excerpt !== undefined && typeof input.excerpt !== 'string') throw new Error('fork.excerpt must be text')
  return {
    ...(input.atRunOrdinal !== undefined ? { atRunOrdinal: input.atRunOrdinal as number } : {}),
    ...(input.headEntryId !== undefined ? { headEntryId: (input.headEntryId as string).trim() } : {}),
    ...(typeof input.excerpt === 'string' && input.excerpt.trim() ? { excerpt: input.excerpt } : {})
  }
}

/** Runs one delegation tool call against the turn's host (also used by the pi replay kit). */
async function dispatchDelegationTool(host: DelegationToolHost, toolCall: ToolCall): Promise<unknown> {
  const args = (toolCall.arguments ?? {}) as Record<string, unknown>
  const call: DelegationToolCall = { toolCallId: toolCall.id }
  switch (toolCall.name) {
    // `thread_create kind: subagent` (`delegate_task` is its old name): its refusals name the tool and arguments it lists.
    case 'delegate_task': {
      const prompt = requireString(args, 'prompt', 'thread_create kind "subagent" needs message: its task, standing on its own.')
      // `isolated` unless the call names it (docs/plans/tool-api.md §2.10).
      const workspace = args.workspace ?? 'isolated'
      if (workspace !== 'isolated' && workspace !== 'shared')
        throw new Error('workspace of kind "subagent" is "isolated" (the default: a worktree of its own) or "shared" (your own folder).')
      if (args.wake !== undefined && args.wake !== 'always' && args.wake !== 'settled_only') throw new Error('wake must be always or settled_only')
      if (args.readOnly !== undefined && typeof args.readOnly !== 'boolean') throw new Error('readOnly must be true or false')
      if (args.provider !== undefined) throw new Error('Use instanceId from model_list to select a provider entry.')
      for (const key of ['instanceId', 'model', 'effort', 'role'] as const)
        if (args[key] !== undefined && (typeof args[key] !== 'string' || !String(args[key]).trim())) throw new Error(`${key} must be a non-empty string`)
      if (args.computer !== undefined && (typeof args.computer !== 'string' || !args.computer.trim())) throw new Error('computer must be a non-empty string: a name from computer_list')
      if (args.maxMinutes !== undefined && !(Number.isInteger(args.maxMinutes) && (args.maxMinutes as number) >= 1))
        throw new Error('maxMinutes must be a whole number, at least 1')
      if (args.maxMinutes !== undefined && args.computer === undefined)
        throw new Error('This subagent would run on this computer. Remove maxMinutes and retry.')
      if (args.effort !== undefined && args.model === undefined) throw new Error('effort needs model: name the model (model_list shows yours as current) with its reasoning level')
      const fork = delegateFork(args.fork)
      if (fork && args.computer !== undefined) throw new Error('fork starts a subagent on this computer only: leave computer out, or fork out.')
      const includeAnswers = includedAnswers(args.includeAnswers)
      const title = requireString(args, 'title', 'thread_create kind "subagent" needs title: a short role-like name, such as "API reviewer", that you address it by later.').trim()
      return host.delegateTask({ prompt, title, workspace, wake: args.wake as DelegateTaskInput['wake'],
        instanceId: args.instanceId as string | undefined, model: args.model as string | undefined, role: args.role as string | undefined,
        ...(args.effort !== undefined ? { effort: (args.effort as string).trim() } : {}),
        ...(args.readOnly === true ? { readOnly: true } : {}),
        ...(args.computer !== undefined ? { computer: (args.computer as string).trim() } : {}),
        ...(args.maxMinutes !== undefined ? { maxMinutes: args.maxMinutes as number } : {}),
        ...(fork ? { fork } : {}),
        ...(includeAnswers ? { includeAnswers } : {}) }, call)
    }
    case 'continue_subagent': {
      const includeAnswers = includedAnswers(args.includeAnswers)
      return host.continueSubagent({
        subagent: requireString(args, 'subagent', 'thread_send needs subagent: its title, childThreadId or delegationId'),
        prompt: requireString(args, 'prompt', 'thread_send needs content (prompt): the follow-up to send'),
        ...(includeAnswers ? { includeAnswers } : {})
      }, call)
    }
    case 'answer_subagent': {
      const answers = args.answers
      if (!answers || typeof answers !== 'object' || Array.isArray(answers) ||
        Object.values(answers).some((value) => typeof value !== 'string' && !(Array.isArray(value) && value.every((item) => typeof item === 'string'))))
        throw new Error('request_answer needs answers: an object mapping each question id to an option id, an array of option ids, or text')
      return host.answerSubagent({
        subagent: requireString(args, 'subagent', 'request_answer needs the subagent: its title, childThreadId or delegationId'),
        requestId: requireString(args, 'requestId', 'request_answer needs the requestId of the question'),
        answers: answers as Record<string, string | string[]>
      }, call)
    }
    case 'task_status':
      return host.taskStatus(subagentRef(args, 'task_status'))
    case 'task_cancel':
      return host.taskCancel(subagentRef(args, 'task_cancel'), call)
    case 'list_delegations':
      return host.listDelegations()
    case 'list_subagents':
      return host.listSubagents()
    case 'computer_list':
      return host.listComputers()
    case 'model_list': {
      if (args.computer !== undefined && (typeof args.computer !== 'string' || !args.computer.trim())) throw new Error('computer must be a non-empty string: a name from computer_list')
      if (!host.listModels) throw new Error('model_list is not available here')
      return host.listModels(args.computer !== undefined ? { computer: (args.computer as string).trim() } : {})
    }
    default:
      throw new Error(`Unknown delegation tool ${toolCall.name}`)
  }
}

/**
 * Runs one delegation tool and writes it to the timeline as a Mousse MCP call, the shape Claude
 * and Codex rows have, with the bounded record the app needs to tell which task it started
 * (`recordSubagentCall`): never the prompt or the result text. Throws what the host throws, after
 * the row says so.
 */
async function dispatchWithTimeline(host: DelegationToolHost, toolCall: ToolCall, ctx: ToolCallContext): Promise<string> {
  const timeline = ctx.timeline
  if (!timeline) return JSON.stringify(await dispatchDelegationTool(host, toolCall))
  const callEvent: LlmToolEvent = {
    kind: 'mcp_tool_call',
    title: `Called mousse.${toolCall.name}`,
    summary: 'The orchestrator called a Mousse tool.',
    details: ['Server: mousse', `Tool: ${toolCall.name}`]
  }
  const started = recordSubagentCall(toolCall.name, toolCall.arguments, {})
  timeline.record(callEvent, 'start', started ? { input: started.input } : undefined)
  const finish = (text: string, isError: boolean): void => {
    const record = recordSubagentCall(toolCall.name, toolCall.arguments, { text, isError })
    const resultEvent: LlmToolEvent = {
      kind: 'mcp_tool_result',
      title: callEvent.title,
      summary: isError ? 'The MCP tool returned an error.' : 'The MCP tool returned successfully.',
      details: callEvent.details,
      ...(record?.response ? { response: record.response } : {})
    }
    timeline.record(resultEvent, 'complete', record ? { input: record.input } : undefined)
  }
  let text: string
  try {
    text = JSON.stringify(await dispatchDelegationTool(host, toolCall))
  } catch (error) {
    finish(error instanceof Error ? error.message : String(error), true)
    throw error
  }
  finish(text, false)
  return text
}

/**
 * Runs one delegation tool with the pi loop's timeline rows, outside a registry (the pi replay kit
 * and tests). Throws what the host throws, after the row says so.
 */
export async function executeDelegationTool(
  host: DelegationToolHost,
  toolCall: ToolCall,
  toolEvents: LlmToolEvent[],
  onToolEvent?: (event: StreamingLlmToolEvent) => void
): Promise<ToolResultMessage> {
  const timeline: ToolTimeline = {
    record: (event, phase, extra) => {
      toolEvents.push(event)
      onToolEvent?.({ ...event, phase, callId: toolCall.id, ...extra })
    },
    emit: (event, phase) => onToolEvent?.({ ...event, phase, callId: toolCall.id })
  }
  const text = await dispatchWithTimeline(host, toolCall, { timeline } as ToolCallContext)
  return { role: 'toolResult', toolCallId: toolCall.id, toolName: toolCall.name, content: [{ type: 'text', text }], isError: false, timestamp: Date.now() }
}

/** Where a delegation call's host comes from: the in-process turn's, else the thread owner's for the MCP caller. */
export interface DelegationToolsHost {
  delegation(caller: McpCaller): DelegationToolHost
}

/**
 * Subagent operations for the registry, including the handlers behind thread tool variants.
 */
export function delegationTools(host: DelegationToolsHost): MousseTool[] {
  const tool = (definition: Tool, extra: Record<string, JsonSchema>): MousseTool => ({
    name: definition.name,
    description: definition.description,
    inputSchema: plainSchema(definition, extra),
    definition: () => definition,
    access: 'actsAsCaller',
    class: 'delegation',
    // A read-only subagent may start (read-only) subagents and follow them; `delegateTask` checks the
    // workspace of each one.
    readOnlySafe: true,
    describe: () => `Called mousse.${definition.name}`,
    handler: async (args, ctx): Promise<ToolOutcome> => {
      // In process, only a turn the host gave delegation tools runs them (a trusted definition never
      // has them); over MCP the thread owner builds them for the caller.
      const own = ctx.turn.delegation ?? (ctx.transport === 'mcp' ? host.delegation(ctx.caller) : undefined)
      if (!own) throw new Error(`Unknown tool: ${definition.name}`)
      // A native helper's call is not the thread's own turn: what it reads never acknowledges the thread's notices (§2.7).
      const delegation = hostingTurn(ctx.turn) === ctx.turn ? own : Object.assign(Object.create(own) as DelegationToolHost, { taskStatus: (ref: SubagentRef) => own.taskStatus(ref, { acknowledge: false }) })
      // Tool arguments arrive as parsed JSON (MCP or Pi), so they are JSON values. `thread_send` names a follow-up's
      // subagent and its text content, which the internal handler calls `prompt`.
      const input = definition.name === 'continue_subagent' && args.prompt === undefined ? { ...args, prompt: args.content } : args
      const call: ToolCall = { type: 'toolCall', id: ctx.toolCallId, name: definition.name, arguments: input as JsonObject }
      return { text: await dispatchWithTimeline(delegation, call, ctx) }
    }
  })
  return DELEGATION_TOOLS.map((definition) => {
    // All three act on the caller's own thread or subagent, which the host's handler checks; they stay `actsAsCaller`
    // rather than loosening the thread-writing scope check for other tools.
    if (definition.name === 'delegate_task' || definition.name === 'continue_subagent')
      return tool(definition, { includeAnswers: INCLUDE_ANSWERS_SCHEMA, clientRequestId: CLIENT_REQUEST_ID_SCHEMA })
    if (definition.name === 'answer_subagent') return tool(definition, { clientRequestId: CLIENT_REQUEST_ID_SCHEMA })
    return tool(definition, {})
  })
}
