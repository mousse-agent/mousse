/**
 * `request_answer` (docs/plans/tool-api.md §1.5 "request"): one tool answers a request someone is waiting on. Its
 * kind comes from the request its id names, never from an argument the caller picks, and each kind is answered by the
 * tool that answered it before, with that tool's authority unchanged (`MousseTool.variants`).
 */
import type { ApprovalRequestInfo } from './host'
import { refused } from './refusal'
import { CLIENT_REQUEST_ID_SCHEMA, type JsonSchema, type MousseTool, type ToolOutcome, type VariantSite } from './types'

export const REQUEST_ANSWER_TOOL = 'request_answer'

export type RequestKind = 'subagent' | 'approval' | 'relay'

/**
 * Each request kind has its own handler and authority.
 */
export const REQUEST_ANSWER_KINDS: Readonly<Record<RequestKind, { tool: string; is: string; who: string }>> = Object.freeze({
  subagent: {
    tool: 'answer_subagent',
    is: "a question or approval of the caller's own subagent",
    who: 'Its direct parent only. An approval only within the parent\'s own permission mode, never "always", never one the person keeps for themselves (`canAnswerApproval`).'
  },
  approval: {
    tool: 'approval_respond',
    is: "another thread's question or approval",
    who: 'Any agent, within the caller\'s own mode; never "always"; never its own thread (its direct subagents\' are `subagent`). The person\'s alone is refused: the provider\'s own checks, the user\'s ask rules, a thread on another computer. A bot: what its grant and thread rules reach.'
  },
  relay: {
    tool: 'question_answer',
    is: "a question the bot asked its owner",
    who: "The bot's chat turn only, passing on the answer its owner gave in the chat."
  }
})

const KINDS = Object.keys(REQUEST_ANSWER_KINDS) as RequestKind[]

function isRequestKind(value: unknown): value is RequestKind {
  return typeof value === 'string' && (KINDS as string[]).includes(value)
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

/** What the kind of a request is read from: the requests threads here wait on, the subagents' lineage, receipts, bots. */
export interface RequestKindSite {
  request(requestId: string): ApprovalRequestInfo | undefined
  parentThread(threadId: string): string | undefined
  /** The kind an earlier call of the caller's with one of these keys answered (its receipt): a retry replays as it. */
  answered?(callerThreadId: string, keys: readonly string[]): RequestKind | undefined
  /** Whether `requestId` is a question the work of the bot that calls asked its owner. */
  botQuestion?(callerThreadId: string, requestId: string): boolean
  /** The thread an owner's answer the calling bot passes on (`ownerReply`) is bound to, unchecked. */
  ownerReplyThread?(callerThreadId: string, ownerReply: string): string | undefined
}

/** What a call that names no request the caller may answer is told, whether it exists or not. */
export function noSuchRequest(requestId: string): ToolOutcome {
  return refused('scope_denied', `No such request: ${requestId}. It may have been answered or withdrawn already; thread_list lists the requests you may answer.`)
}

/**
 * The kind of the request a call names, from the request itself and never from the call: a retry of an answered call
 * is the kind its receipt says; a request a thread here waits on is the caller's subagent's when the caller is its
 * direct parent, else another thread's; a question a bot's work asked its owner is that bot's to relay. A request
 * found nowhere is no such request, unless the call names its thread (one on another computer, or a plain question a
 * bot answered), which the approval tool refuses or replays, or it is a bot's relay. The relay checks the
 * owner and looks up the bot's question.
 */
export function requestKindOf(args: Record<string, unknown>, site: VariantSite, kinds: RequestKindSite): { kind: RequestKind; request?: ApprovalRequestInfo } | { refused: ToolOutcome } {
  if (args.questionId !== undefined) return { refused: refused('invalid_arguments', 'Use requestId to name the request.') }
  const id = text(args.requestId)
  if (!id) return { refused: refused('invalid_arguments', 'request_answer needs the requestId of the request it answers.') }
  const request = kinds.request(id)
  const keys = [text(args.clientRequestId), site.toolCallId].filter((key): key is string => Boolean(key))
  const retried = keys.length ? kinds.answered?.(site.threadId, keys) : undefined
  if (retried) return { kind: retried, ...(request ? { request } : {}) }
  if (request) return { kind: kinds.parentThread(request.threadId) === site.threadId ? 'subagent' : 'approval', request }
  if (site.turn.bot && kinds.botQuestion?.(site.threadId, id)) return { kind: 'relay' }
  // An owner's answer the bot passes on is always another thread's question, even once it no longer waits (a retry).
  if (site.turn.bot && text(args.ownerReply)) return { kind: 'approval' }
  if (text(args.thread) ?? text(args.threadId)) return { kind: 'approval' }
  const relays = args.kind === 'relay' || site.turn.bot?.appTools.has(REQUEST_ANSWER_KINDS.relay.tool)
  return site.turn.bot && relays ? { kind: 'relay' } : { refused: noSuchRequest(id) }
}

/**
 * Build the handler's arguments. A thread inferred from the request must stay private on refusal.
 */
function variantArgs(kind: RequestKind, args: Record<string, unknown>, request: ApprovalRequestInfo | undefined): { args: Record<string, unknown>; inferred?: string } {
  const thread = text(args.thread)
  const named = (key: string, given: string | undefined) => {
    const value = given ?? request?.threadId
    return { args: { ...args, ...(value ? { [key]: value } : {}), kind }, ...(!given && value ? { inferred: value } : {}) }
  }
  switch (kind) {
    case 'subagent':
      return named('subagent', text(args.subagent) ?? thread)
    case 'approval':
      return named('threadId', text(args.threadId) ?? thread)
    case 'relay':
      return { args: { ...args, questionId: text(args.requestId), kind } }
  }
}

/** `ownerReply` as `approval_respond` and `request_answer` take it (docs/plans/owner-answer-relay.md). */
export const OWNER_REPLY_SCHEMA: JsonSchema = {
  type: 'string',
  description: 'A bot only: the id of your question_ask that showed your owner a thread\'s question and that they answered. Mousse passes on their saved answer exactly, as theirs. Give it instead of answers.'
}

const ANSWERS_SCHEMA: JsonSchema = {
  type: 'object',
  description: 'Each question id of the request mapped to the chosen option id (an array when several are allowed) or to text. On an approval, text that is no option rejects it, and a short note of it (up to 200 characters) reaches its agent, labelled as from an agent.',
  additionalProperties: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] }
}

const DESCRIPTION = 'Answer a request another agent is waiting on, by its requestId. Its kind comes from the id. A question or approval of your own subagent (from its question notice, or thread_send\'s needs_answer): only you, its direct parent, answer it. A pending question or approval of another thread (thread_list lists them with their option ids): its transcript shows an agent answered it, and text you write reaches it labelled as yours, not the user\'s. You approve only what your own permission mode allows without asking, never "always for this thread", never your own thread\'s request. A request the provider asks for itself (its own safety check, a path outside the allowed folders, one of the user\'s own ask rules) and one on another computer are the user\'s alone and are refused. If someone answered first you get already_answered with who decided what, and nothing changes.'

/** A bot's own kind; the bot's text for the approvals of threads it reaches is that tool's (`approval_respond`). */
const RELAY_DESCRIPTION = 'Answer a request someone is waiting on, by its requestId. When your owner answers in the chat a question your work waits on or one you asked there that is still open (your situation lists each one, with its id), pass their answer on as answer: only their answer, in their words, never your own guess; if their words could answer more than one question, ask them which first.'

const INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    requestId: { type: 'string', description: 'The request\'s id.' },
    thread: { type: 'string', description: 'The thread that asked (optional: the id names it; checked when given).' },
    answers: ANSWERS_SCHEMA,
    answer: { type: 'string', description: 'A bot only: its owner\'s answer to a question it asked, in their words.' },
    ownerReply: OWNER_REPLY_SCHEMA,
    clientRequestId: CLIENT_REQUEST_ID_SCHEMA
  },
  required: ['requestId']
}

/** `request_answer` over the tools that answer each kind (one the host cannot serve is absent). */
export function requestAnswerTool(variants: Partial<Record<RequestKind, MousseTool>>, site: RequestKindSite): MousseTool {
  return {
    name: REQUEST_ANSWER_TOOL,
    description: DESCRIPTION,
    botDescription: [RELAY_DESCRIPTION, variants.approval?.botDescription].filter(Boolean).join(' '),
    inputSchema: INPUT_SCHEMA,
    // What each kind may do is its own tool's (\`variants\`): a read-only child answers its subagents, never another thread.
    access: 'actsAsCaller',
    class: 'mutation',
    readOnlySafe: true,
    describe: () => 'Answer a request',
    variants: KINDS.flatMap((kind) => variants[kind] ?? []),
    variantOf: (args, at) => {
      const resolved = requestKindOf(args, at, site)
      if ('refused' in resolved) return resolved
      const { kind, request } = resolved
      // An asserted kind must match the kind derived from the request.
      if (isRequestKind(args.kind) && args.kind !== kind)
        return { refused: refused('not_granted', `That request is ${REQUEST_ANSWER_KINDS[kind].is}; ${REQUEST_ANSWER_KINDS[args.kind].tool} answers only ${REQUEST_ANSWER_KINDS[args.kind].is}.`, { variant: kind }) }
      const tool = variants[kind]
      if (!tool) return { refused: refused('unavailable', `Nothing here answers ${REQUEST_ANSWER_KINDS[kind].is}.`, { variant: kind }) }
      // An owner's answer names its thread by its binding, also once the question no longer waits (a retry).
      const ownerReply = at.turn.bot && !text(args.threadId) && !text(args.thread) ? text(args.ownerReply) : undefined
      const bound = ownerReply ? site.ownerReplyThread?.(at.threadId, ownerReply) : undefined
      const { args: taken, inferred } = variantArgs(kind, bound ? { ...args, threadId: bound } : args, request)
      const id = text(args.requestId) ?? ''
      return { tool, args: taken, ...(inferred ? { conceals: { threadId: inferred, refusal: noSuchRequest(id) } } : {}) }
    },
    handler: () => {
      throw new Error('request_answer runs as the kind of request its id names (variantOf).')
    }
  }
}
