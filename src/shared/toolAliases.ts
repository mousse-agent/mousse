/**
 * Old Mousse tool names that still call the tool they were renamed to (docs/plans/tool-api.md §1.1 and §4), by old name.
 * An alias is never listed. A call under it is the canonical tool's call from the first step: it is renamed before
 * authorization and before its request key is built, so it meets the same checks, keeps the same receipts and
 * `expectedRunId` pins, and a retry under either name is the same request. A saved setting, an agent definition's grant
 * or a bot's stored grant that names an old tool means its new one. Names switch family by family; an alias stays until
 * a later cleanup, once the logs show no calls under it.
 */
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
  // The request family, answering side. Each old tool answers one kind of request (`MOUSSE_TOOL_ALIAS_ARGUMENTS`).
  answer_subagent: 'request_answer',
  approval_respond: 'request_answer',
  question_answer: 'request_answer',
  // The queue family. Each old tool is one `op` of `queue_update` (`MOUSSE_TOOL_ALIAS_ARGUMENTS`).
  queue_edit: 'queue_update',
  queue_remove: 'queue_update',
  queue_reorder: 'queue_update',
  queue_promote_to_steer: 'queue_update',
  // The thread family. `thread_hide` and `thread_steer` are one variant of their new tool (`MOUSSE_TOOL_ALIAS_TRANSLATIONS`).
  thread_interrupt: 'thread_stop',
  thread_merge_back: 'thread_return',
  thread_hide: 'thread_update',
  thread_steer: 'thread_send',
  // `thread_create kind: subagent` (§2.1). `delegate_task` adds the kind (`MOUSSE_TOOL_ALIAS_ARGUMENTS`); `create_subagent`
  // names its child its own way (`MOUSSE_TOOL_ALIAS_TRANSLATIONS`). `create_subagents` starts several children, so it is no
  // one call of `thread_create`: it stays a hidden tool of its own that starts each one as `delegate_task` does.
  delegate_task: 'thread_create',
  create_subagent: 'thread_create',
  // The subagent family, a thread's side (S7d3, docs/plans/tool-api.md §2.1). Each is the variant of its new tool that
  // its arguments name, and runs as the old tool did, with its own authority (`toolVariant`).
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
  // `thread_read view: delegations`. Each still runs its own declaration, under either name (`toolVariant`).
  queue_enqueue: 'thread_send',
  recall_subagent: 'thread_send',
  list_delegations: 'thread_read'
})

/**
 * What a call under an old name adds to its arguments, for an old tool that became one variant of its new one. They
 * win over the same argument given in the call: a call under an old name is that variant and no other.
 */
export const MOUSSE_TOOL_ALIAS_ARGUMENTS: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  queue_edit: { op: 'edit' },
  queue_remove: { op: 'remove' },
  queue_reorder: { op: 'move' },
  queue_promote_to_steer: { op: 'send_now' },
  delegate_task: { kind: 'subagent' },
  // `request_answer` reads the kind from the request; a call that names another kind is refused (`requestAnswer.ts`).
  answer_subagent: { kind: 'subagent' },
  approval_respond: { kind: 'approval' },
  question_answer: { kind: 'relay' }
})

type ToolArgs = Record<string, unknown>

/**
 * Old tools that became one variant of their new one with arguments of another shape. `args` turns the old call's
 * arguments into the new tool's, and the variant it fixes wins over the call; `holds` says whether a call of the new
 * tool is that variant, since a grant of the old name holds only that (`grantHoldsCall`). `runs`: the old tool's own
 * declaration still runs that variant, on a thread's turn or a personal bot's (`toolVariant`); `says` names the arguments
 * that make a call that variant, where a bot's turn lists the new tool in the bot's words (`botVariantSays`). `byName`: a
 * call under the old name runs the old declaration whatever its arguments (`runsUnderOwnName`), as it always did.
 */
const MOUSSE_TOOL_ALIAS_TRANSLATIONS: Readonly<Record<string, { args(old: ToolArgs): ToolArgs; holds(args: ToolArgs): boolean; runs?: VariantRuns; says?: string; byName?: boolean }>> = Object.freeze({
  // `thread_hide {threadId, hidden = true}` is `thread_update {threadId, hidden}`; never `access`.
  thread_hide: {
    args: ({ hidden, ...rest }: ToolArgs) => ({ ...rest, hidden: hidden === undefined ? true : hidden }),
    holds: (args: ToolArgs) => args.hidden !== undefined && args.access === undefined
  },
  // `thread_steer {threadId, runId, text}` is a note that joins the run it names: `thread_send {…, content, intent: note}`.
  thread_steer: {
    args: ({ text, ...rest }: ToolArgs) => ({ ...rest, ...(text !== undefined ? { content: text } : {}), intent: 'note' }),
    holds: (args: ToolArgs) => args.intent === 'note'
  },
  // `create_subagent {name, task, workspace?, access?}` is a subagent titled `name`: a reader in the caller's folder unless
  // it asked for `access: write`, which works in a worktree of its own (as the orchestrator's named subagents always did).
  create_subagent: {
    args: ({ name, task, workspace, access, ...rest }: ToolArgs) => {
      const write = access === 'write'
      const place = write ? 'isolated' : workspace ?? 'shared'
      return { ...rest, kind: 'subagent', title: name, prompt: task, workspace: place, role: write ? 'implement' : 'research', ...(place === 'shared' ? { readOnly: true } : {}), wake: 'always' }
    },
    holds: (args: ToolArgs) => args.kind === 'subagent'
  },
  // S7d3. A subagent of yours named by `subagent` (title, childThreadId or delegationId) or `delegationId`, never
  // `threadId`: `task_status` reads its task now, `task_cancel` cancels it and what it delegated, `continue_subagent`
  // sends it work. `list_subagents` is the family listing.
  task_status: { args: (args: ToolArgs) => args, holds: (args: ToolArgs) => namesOwnSubagent(args), runs: 'thread' },
  task_cancel: { args: (args: ToolArgs) => args, holds: (args: ToolArgs) => namesOwnSubagent(args), runs: 'thread' },
  list_subagents: { args: (args: ToolArgs) => ({ ...args, scope: 'family' }), holds: (args: ToolArgs) => args.scope === 'family', runs: 'thread' },
  continue_subagent: {
    args: ({ prompt, ...rest }: ToolArgs) => ({ ...rest, ...(prompt !== undefined ? { content: prompt } : {}), intent: 'work' }),
    holds: (args: ToolArgs) => args.threadId === undefined && args.subagent !== undefined && (args.intent === undefined || args.intent === 'work'),
    runs: 'thread'
  },
  // S7d4a. A bot's turn names its work and its work's subagents, never a thread: a call that names `threadId` is the
  // thread tool's own, under "use your threads". `subagent_start` (a run's main turn) and `work_start` (the chat) are the
  // same variant; the turn is offered one of them (`ToolRegistry`). A piece of work's id is its `runId`.
  subagent_start: { args: (args: ToolArgs) => ({ ...args, kind: 'subagent' }), holds: (args: ToolArgs) => args.kind === 'subagent', runs: 'bot', says: 'kind "subagent"' },
  work_start: { args: (args: ToolArgs) => ({ ...args, kind: 'subagent' }), holds: (args: ToolArgs) => args.kind === 'subagent', runs: 'bot', says: 'kind "subagent"' },
  subagent_send: {
    args: ({ message, ...rest }: ToolArgs) => ({ ...rest, ...(message !== undefined ? { content: message } : {}), intent: 'work' }),
    holds: (args: ToolArgs) => args.threadId === undefined && args.subagent !== undefined && (args.intent === undefined || args.intent === 'work'),
    runs: 'bot',
    says: 'subagent (your subagent\'s title)'
  },
  work_note: {
    args: ({ workId, note, ...rest }: ToolArgs) => ({ ...rest, ...(workId !== undefined ? { runId: workId } : {}), ...(note !== undefined ? { content: note } : {}), intent: 'note' }),
    holds: (args: ToolArgs) => args.threadId === undefined && args.runId !== undefined && args.intent === 'note',
    runs: 'bot',
    says: 'intent "note" and runId (a piece of your work)'
  },
  subagent_wait: { args: (args: ToolArgs) => args, holds: (args: ToolArgs) => noThread(args) && args.timeoutSeconds !== 0, runs: 'bot', says: 'no threadId (your subagents)' },
  subagent_result: { args: (args: ToolArgs) => ({ ...args, timeoutSeconds: 0 }), holds: (args: ToolArgs) => noThread(args) && args.timeoutSeconds === 0, runs: 'bot', says: 'timeoutSeconds 0 (your subagents, now)' },
  subagent_stop: { args: (args: ToolArgs) => args, holds: (args: ToolArgs) => args.threadId === undefined && args.subagent !== undefined, runs: 'bot', says: 'subagent (your subagent\'s title)' },
  work_stop: {
    args: ({ workId, ...rest }: ToolArgs) => ({ ...rest, ...(workId !== undefined ? { runId: workId } : {}) }),
    holds: (args: ToolArgs) => args.threadId === undefined && args.subagent === undefined && args.runId !== undefined,
    runs: 'bot',
    says: 'runId alone (a piece of your work)'
  },
  work_list: { args: (args: ToolArgs) => ({ ...args, scope: 'bot_work' }), holds: (args: ToolArgs) => args.scope === 'bot_work', runs: 'bot', says: 'scope "bot_work"' },
  // S7d4b2. `bot_send {bot, message}` is `thread_send {thread: "bot:<name>", content}`: the address names the bot, and
  // once resolved (`addressedArgs`, the only place `bot` comes from) the call carries the bot's id as `bot`. A bot's
  // turn only, through the bot port. A call under the old name is that tool whatever it names (`byName`): without a bot
  // and a message it is refused, as it always was, never sent as another variant (`queue_enqueue`).
  bot_send: {
    args: ({ bot, message, ...rest }: ToolArgs) => ({ ...rest, ...(bot !== undefined ? { thread: `bot:${String(bot)}` } : {}), ...(message !== undefined ? { content: message } : {}) }),
    holds: (args: ToolArgs) => args.threadId === undefined && (args.bot !== undefined || namesBot(args.thread)),
    runs: 'bot',
    says: 'thread "bot:<name>" (another of your owner\'s bots, by the name bot_list gives)',
    byName: true
  },
  // S7d4b. A message queued on the caller's own thread (no thread named), or on a queue whose revision the call read
  // (`expectedRevision`), as a message of work. On any turn: a thread's, a personal bot's or a definition's. A call
  // under the old name is that tool whatever it names (`byName`): it refuses what it always refused.
  queue_enqueue: {
    args: (args: ToolArgs) => args,
    holds: (args: ToolArgs) => queuesMessage(args),
    runs: 'any',
    byName: true
  },
  // `recall_subagent {agent, task}` is work for the subagent titled `agent`: `continue_subagent` under its older name, so
  // it takes the one form `thread_send` publishes, `{subagent, content}`. A `thread_send` in that form runs as
  // `continue_subagent` (the first variant that holds); `recall_subagent` runs only by name (`byName`), and both start
  // the same follow-up for one clientRequestId.
  recall_subagent: {
    args: ({ agent, task, ...rest }: ToolArgs) => ({ ...rest, ...(agent !== undefined ? { subagent: agent } : {}), ...(task !== undefined ? { content: task } : {}), intent: 'work' }),
    holds: (args: ToolArgs) => args.threadId === undefined && args.subagent !== undefined && (args.intent === undefined || args.intent === 'work'),
    runs: 'thread',
    byName: true
  },
  // `list_delegations` is the caller's own delegations: `thread_read view: delegations` with no thread named.
  list_delegations: {
    args: (args: ToolArgs) => ({ ...args, view: 'delegations' }),
    holds: (args: ToolArgs) => args.view === 'delegations' && args.threadId === undefined,
    runs: 'thread',
    byName: true
  }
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

/** Whether `name` is an old name kept only as a hidden alias. */
export function isToolAlias(name: string): boolean {
  return own(MOUSSE_TOOL_ALIASES, name)
}

/** Whether `name` is an old name that became one variant of its new tool, so a grant of it holds that variant only. */
export function isVariantAlias(name: string): boolean {
  return own(MOUSSE_TOOL_ALIAS_ARGUMENTS, name) || own(MOUSSE_TOOL_ALIAS_TRANSLATIONS, name)
}

/** Whether `name` is an old tool whose own declaration still runs its variant (`toolVariant`): it is registered as that. */
export function isRunningVariant(name: string): boolean {
  return own(MOUSSE_TOOL_ALIAS_TRANSLATIONS, name) && MOUSSE_TOOL_ALIAS_TRANSLATIONS[name].runs !== undefined
}

/**
 * The old tool whose own declaration runs a call of the canonical tool `name` with `args` on this kind of turn, or
 * undefined when the new tool's own handler runs it. The call is then the old one in full: its authority, its grant
 * (under the old name) and its request keys, whichever name it came under, so a retry under either name is one request.
 */
export function toolVariant(name: string, args: ToolArgs, turn: VariantTurn | undefined): string | undefined {
  return toolVariants(name, args, turn)[0]
}

/** Every old tool `toolVariant` could name, in order: a bot's turn is offered one of `subagent_start` and `work_start`. */
export function toolVariants(name: string, args: ToolArgs, turn: VariantTurn | undefined): string[] {
  if (!turn) return []
  return Object.entries(MOUSSE_TOOL_ALIAS_TRANSLATIONS).flatMap(([old, variant]) => (runsOn(variant.runs, turn) && MOUSSE_TOOL_ALIASES[old] === name && variant.holds(args) ? [old] : []))
}

/**
 * Whether a call under the old name `calledAs` runs that old tool's declaration on this kind of turn whatever its
 * arguments: `queue_enqueue` on another thread without a revision is refused as it always was, not sent as a message.
 */
export function runsUnderOwnName(calledAs: string, turn: VariantTurn): boolean {
  return own(MOUSSE_TOOL_ALIAS_TRANSLATIONS, calledAs) && MOUSSE_TOOL_ALIAS_TRANSLATIONS[calledAs].byName === true && runsOn(MOUSSE_TOOL_ALIAS_TRANSLATIONS[calledAs].runs, turn)
}

/** Whether `name` is an old tool only a personal bot's turn runs (S7d4a): no other turn has it under either name. */
export function isBotVariant(name: string): boolean {
  return own(MOUSSE_TOOL_ALIAS_TRANSLATIONS, name) && MOUSSE_TOOL_ALIAS_TRANSLATIONS[name].runs === 'bot'
}

/**
 * What makes a call of a bot's old tool's new one that variant: the words its listing gives (`says`), and the
 * arguments the variant fixes (`kind: "subagent"`, `intent: "note"`).
 */
export function botVariantSays(name: string): { says: string; fixes: ToolArgs } | undefined {
  if (!isBotVariant(name)) return undefined
  const variant = MOUSSE_TOOL_ALIAS_TRANSLATIONS[name]
  return { says: variant.says ?? name, fixes: variant.args({}) }
}

/**
 * How text a model reads names the tool `name`: by the name it is listed under, never an old one (docs/plans/
 * bot-turn-capabilities.md, rule 1). An old bot tool that became one form of its new one says that form
 * (`thread_send with thread "bot:<name>" (…)`); any other old name is its new one; a listed name is itself.
 */
export function listedFormOf(name: string): string {
  const canonical = canonicalToolName(name)
  if (canonical === name) return name
  const variant = own(MOUSSE_TOOL_ALIAS_TRANSLATIONS, name) ? MOUSSE_TOOL_ALIAS_TRANSLATIONS[name].says : undefined
  return variant ? `${canonical} with ${variant}` : canonical
}

/** A call as its canonical tool takes it: the canonical name, and the arguments of the variant an old name is. */
export function canonicalToolCall(name: string, args: ToolArgs): { name: string; args: ToolArgs } {
  if (own(MOUSSE_TOOL_ALIAS_ARGUMENTS, name)) return { name: canonicalToolName(name), args: { ...args, ...MOUSSE_TOOL_ALIAS_ARGUMENTS[name] } }
  if (own(MOUSSE_TOOL_ALIAS_TRANSLATIONS, name)) return { name: canonicalToolName(name), args: MOUSSE_TOOL_ALIAS_TRANSLATIONS[name].args(args) }
  return { name: canonicalToolName(name), args }
}

/**
 * Whether a grant that names the tool `granted` holds a call of `name` with `args`. An old name that became one variant
 * of its tool holds only that variant: a grant of `queue_edit` is `queue_update` with `op: edit` and nothing else, and
 * one of `thread_steer` is `thread_send` with `intent: note`. Without `args` (a listing), it holds the tool.
 */
export function grantHoldsCall(granted: string, name: string, args?: ToolArgs): boolean {
  if (canonicalToolName(granted) !== canonicalToolName(name)) return false
  if (!args) return true
  const call = canonicalToolCall(name, args).args
  if (own(MOUSSE_TOOL_ALIAS_ARGUMENTS, granted)) return Object.entries(MOUSSE_TOOL_ALIAS_ARGUMENTS[granted]).every(([key, value]) => call[key] === value)
  if (own(MOUSSE_TOOL_ALIAS_TRANSLATIONS, granted)) return MOUSSE_TOOL_ALIAS_TRANSLATIONS[granted].holds(call)
  return true
}

/** The name a stored grant is kept under: its canonical name, except an old variant name, which keeps the variant it holds. */
export function canonicalGrantName(name: string): string {
  return isVariantAlias(name) ? name : canonicalToolName(name)
}
