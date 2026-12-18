/** Public tool names for internal declarations and grant identifiers. */
export const MOUSSE_TOOL_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  // The checklist family.
  list_tasks: 'task_list',
  create_task: 'task_create',
  update_task: 'task_update',
  goal_status: 'goal_update',
  // The discovery family. A bot's `work_models` and a thread's `list_models` are one tool: the bot's version on a bot turn.
  list_skills: 'skill_list',
  load_skill: 'skill_load',
  list_models: 'model_list',
  work_models: 'model_list',
  list_computers: 'computer_list',
  // The request family, asking side. A thread's `ask_user` and a bot's `ask_owner` are one tool, as are a thread's
  // `withdraw_question` and a bot's `question_withdraw`: the bot's version on a bot turn.
  ask_user: 'question_ask',
  ask_owner: 'question_ask',
  withdraw_question: 'question_withdraw',
  escalate: 'permission_ask',
  // The request family, answering side. Each old tool answers one kind of request (`VARIANT_ARGUMENTS`).
  answer_subagent: 'request_answer',
  approval_respond: 'request_answer',
  question_answer: 'request_answer',
  // The queue family. Each old tool is one `op` of `queue_update` (`VARIANT_ARGUMENTS`).
  queue_edit: 'queue_update',
  queue_remove: 'queue_update',
  queue_reorder: 'queue_update',
  queue_promote_to_steer: 'queue_update',
  // The thread family. `thread_hide` and `thread_steer` are one variant of their new tool (`TOOL_VARIANTS`).
  thread_interrupt: 'thread_stop',
  thread_merge_back: 'thread_return',
  thread_hide: 'thread_update',
  thread_steer: 'thread_send',
  // `thread_create kind: subagent` (§2.1). `delegate_task` adds the kind (`VARIANT_ARGUMENTS`); `create_subagent`
  // names its child its own way (`TOOL_VARIANTS`). `create_subagents` starts several children, so it is no
  // one call of `thread_create`: it stays a hidden tool of its own that starts each one as `delegate_task` does.
  delegate_task: 'thread_create',
  create_subagent: 'thread_create',
  // The subagent family, a thread's side (S7d3, docs/plans/tool-api.md §2.1). Each is the variant of its new tool that
  // its arguments select, with its own authority (`toolVariant`).
  task_status: 'thread_wait',
  task_cancel: 'thread_stop',
  list_subagents: 'thread_list',
  continue_subagent: 'thread_send',
  // The subagent family, a personal bot's side (S7d4a, §2.1): its work (the chat's) and its work's subagents. Each is
  // the variant of its thread tool that its arguments name on a bot's turn, run by the bot's own tool (`toolVariant`).
  subagent_start: 'thread_create',
  work_start: 'thread_create',
  subagent_send: 'thread_send',
  work_note: 'thread_send',
  subagent_wait: 'thread_wait',
  subagent_result: 'thread_wait',
  subagent_stop: 'thread_stop',
  work_stop: 'thread_stop',
  work_list: 'thread_list',
  // S7d4b2 (§2.1): a message to another of the owner's bots is `thread_send` to `bot:<name>`, through the bot port.
  bot_send: 'thread_send',
  // S7d4b (§1.5, §2.1). `queue_enqueue` is `thread_send` to the caller's own thread, or to a queue whose revision it read;
  // `recall_subagent` is a follow-up to a named subagent (`thread_send intent: work`); `list_delegations` is
  // `thread_read view: delegations`. Each has its own grant and handler (`toolVariant`).
  queue_enqueue: 'thread_send',
  recall_subagent: 'thread_send',
  list_delegations: 'thread_read'
})

/** The canonical arguments that a restricted grant requires. */
const VARIANT_ARGUMENTS: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  queue_edit: { op: 'edit' },
  queue_remove: { op: 'remove' },
  queue_reorder: { op: 'move' },
  queue_promote_to_steer: { op: 'send_now' },
  delegate_task: { kind: 'subagent' },
  answer_subagent: { kind: 'subagent' },
  approval_respond: { kind: 'approval' },
  question_answer: { kind: 'relay' }
})

type ToolArgs = Record<string, unknown>

interface ToolVariant {
  holds(args: ToolArgs): boolean
  runs?: VariantRuns
  says?: string
  fixes?: ToolArgs
}

/** Permission checks, dispatch and schema details for variants of public tools. */
const TOOL_VARIANTS: Readonly<Record<string, ToolVariant>> = Object.freeze({
  thread_hide: { holds: (args) => args.hidden !== undefined && args.access === undefined },
  thread_steer: { holds: (args) => args.intent === 'note' },
  create_subagent: { holds: (args) => args.kind === 'subagent', fixes: { kind: 'subagent' } },
  task_status: { holds: namesOwnSubagent, runs: 'thread' },
  task_cancel: { holds: namesOwnSubagent, runs: 'thread' },
  list_subagents: { holds: (args) => args.scope === 'family', runs: 'thread' },
  continue_subagent: {
    holds: (args) => args.threadId === undefined && args.subagent !== undefined && (args.intent === undefined || args.intent === 'work'),
    runs: 'thread'
  },
  subagent_start: { holds: (args) => args.kind === 'subagent', runs: 'bot', says: 'kind "subagent"', fixes: { kind: 'subagent' } },
  work_start: { holds: (args) => args.kind === 'subagent', runs: 'bot', says: 'kind "subagent"', fixes: { kind: 'subagent' } },
  subagent_send: {
    holds: (args) => args.threadId === undefined && args.subagent !== undefined && (args.intent === undefined || args.intent === 'work'),
    runs: 'bot',
    says: "subagent (your subagent's title)",
    fixes: { intent: 'work' }
  },
  work_note: {
    holds: (args) => args.threadId === undefined && args.runId !== undefined && args.intent === 'note',
    runs: 'bot',
    says: 'intent "note" and runId (a piece of your work)',
    fixes: { intent: 'note' }
  },
  subagent_wait: { holds: (args) => noThread(args) && args.timeoutSeconds !== 0, runs: 'bot', says: 'no threadId (your subagents)' },
  subagent_result: { holds: (args) => noThread(args) && args.timeoutSeconds === 0, runs: 'bot', says: 'timeoutSeconds 0 (your subagents, now)', fixes: { timeoutSeconds: 0 } },
  subagent_stop: { holds: (args) => args.threadId === undefined && args.subagent !== undefined, runs: 'bot', says: "subagent (your subagent's title)" },
  work_stop: {
    holds: (args) => args.threadId === undefined && args.subagent === undefined && args.runId !== undefined,
    runs: 'bot',
    says: 'runId alone (a piece of your work)'
  },
  work_list: { holds: (args) => args.scope === 'bot_work', runs: 'bot', says: 'scope "bot_work"', fixes: { scope: 'bot_work' } },
  bot_send: {
    holds: (args) => args.threadId === undefined && (args.bot !== undefined || namesBot(args.thread)),
    runs: 'bot',
    says: "thread \"bot:<name>\" (another of your owner's bots, by the name bot_list gives)"
  },
  queue_enqueue: { holds: queuesMessage, runs: 'any' },
  recall_subagent: {
    holds: (args) => args.threadId === undefined && args.subagent !== undefined && (args.intent === undefined || args.intent === 'work'),
    runs: 'thread'
  },
  list_delegations: { holds: (args) => args.view === 'delegations' && args.threadId === undefined, runs: 'thread' }
})

/**
 * A `thread_send` that is `queue_enqueue`: a message of work that names no other recipient (a subagent, a bot, a run)
 * and either no thread (the caller's own) or the revision of the queue it read.
 */
function queuesMessage(args: ToolArgs): boolean {
  if (args.intent !== undefined && args.intent !== 'work') return false
  if ([args.subagent, args.delegationId, args.runId, args.agent, args.bot].some((value) => value !== undefined)) return false
  return args.expectedRevision !== undefined || args.threadId === undefined
}

/** Whether a `thread` address names a bot (`bot:<name>`, `addressing.ts`). */
export function namesBot(thread: unknown): boolean {
  return typeof thread === 'string' && /^\s*bot\s*:/i.test(thread)
}

/** A bot's call of its subagents: it names no thread and no run of one. */
function noThread(args: ToolArgs): boolean {
  return args.threadId === undefined && args.runId === undefined
}

/** The kind of turn a call runs on: a thread's, a personal bot's or a trusted definition's. */
type VariantTurn = 'thread' | 'bot' | 'definition'

/** The kind of turn an old tool's own declaration runs its variant on: one kind, or any. */
type VariantRuns = VariantTurn | 'any'

/** Whether a variant declared to run on `runs` runs on this kind of turn. */
function runsOn(runs: VariantRuns | undefined, turn: VariantTurn): boolean {
  return runs === turn || runs === 'any'
}

/** A call that names one of the caller's subagents the old way (`subagent` or `delegationId`) and no thread. */
function namesOwnSubagent(args: ToolArgs): boolean {
  return args.threadId === undefined && (args.subagent !== undefined || args.delegationId !== undefined)
}

const own = (record: object, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key)

/** The name a Mousse tool is registered, listed, granted and recorded under: `name` itself unless it is an old alias. */
export function canonicalToolName(name: string): string {
  return own(MOUSSE_TOOL_ALIASES, name) ? MOUSSE_TOOL_ALIASES[name] : name
}

/** Whether `name` is an internal or retired name for a public tool. */
export function isToolAlias(name: string): boolean {
  return own(MOUSSE_TOOL_ALIASES, name)
}

/** Whether `name` is an old name that became one variant of its new tool, so a grant of it holds that variant only. */
export function isVariantAlias(name: string): boolean {
  return own(VARIANT_ARGUMENTS, name) || own(TOOL_VARIANTS, name)
}

/** Whether `name` identifies a registered variant. */
export function isRunningVariant(name: string): boolean {
  return own(TOOL_VARIANTS, name) && TOOL_VARIANTS[name].runs !== undefined
}

/** The grant and handler identity for a public tool call. */
export function toolVariant(name: string, args: ToolArgs, turn: VariantTurn | undefined): string | undefined {
  return toolVariants(name, args, turn)[0]
}

/** Matching variant identities, in dispatch order. */
export function toolVariants(name: string, args: ToolArgs, turn: VariantTurn | undefined): string[] {
  if (!turn) return []
  return Object.entries(TOOL_VARIANTS).flatMap(([old, variant]) => (runsOn(variant.runs, turn) && MOUSSE_TOOL_ALIASES[old] === name && variant.holds(args) ? [old] : []))
}

/** Whether `name` identifies a personal bot's variant. */
export function isBotVariant(name: string): boolean {
  return own(TOOL_VARIANTS, name) && TOOL_VARIANTS[name].runs === 'bot'
}

/**
 * What makes a call of a bot's old tool's new one that variant: the words its listing gives (`says`), and the
 * arguments the variant fixes (`kind: "subagent"`, `intent: "note"`).
 */
export function botVariantSays(name: string): { says: string; fixes: ToolArgs } | undefined {
  if (!isBotVariant(name)) return undefined
  const variant = TOOL_VARIANTS[name]
  return { says: variant.says ?? name, fixes: variant.fixes ?? {} }
}

/**
 * How text a model reads names the tool `name`: by the name it is listed under, never an old one (docs/plans/
 * bot-turn-capabilities.md, rule 1). An old bot tool that became one form of its new one says that form
 * (`thread_send with thread "bot:<name>" (…)`); any other old name is its new one; a listed name is itself.
 */
export function listedFormOf(name: string): string {
  const canonical = canonicalToolName(name)
  if (canonical === name) return name
  const variant = own(TOOL_VARIANTS, name) ? TOOL_VARIANTS[name].says : undefined
  return variant ? `${canonical} with ${variant}` : canonical
}

/** Which canonical variants a bot may run for this declaration's default arguments. */
export function hasBotVariant(name: string): boolean {
  const canonical = canonicalToolName(name)
  if (canonical === name || isBotVariant(name)) return false
  const args = own(VARIANT_ARGUMENTS, name) ? VARIANT_ARGUMENTS[name] : own(TOOL_VARIANTS, name) ? TOOL_VARIANTS[name].fixes : undefined
  return toolVariants(canonical, args ?? {}, 'bot').length > 0
}

/** A variant grant holds only its required arguments on the public tool. */
export function grantHoldsCall(granted: string, name: string, args?: ToolArgs): boolean {
  if (canonicalToolName(granted) !== name) return false
  if (!args) return true
  if (own(VARIANT_ARGUMENTS, granted)) return Object.entries(VARIANT_ARGUMENTS[granted]).every(([key, value]) => args[key] === value)
  if (own(TOOL_VARIANTS, granted)) return TOOL_VARIANTS[granted].holds(args)
  return true
}

/** The name a stored grant is kept under: its canonical name, except an old variant name, which keeps the variant it holds. */
export function canonicalGrantName(name: string): string {
  return isVariantAlias(name) ? name : canonicalToolName(name)
}
