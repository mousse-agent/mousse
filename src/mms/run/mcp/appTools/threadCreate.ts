import { refused } from './refusal'
import type { JsonSchema, MousseTool, ToolOutcome, ToolVariant, VariantSite } from './types'

/**
 * `thread_create` (docs/plans/tool-api.md §2.1): one tool that starts a subagent or a thread. Each kind is a variant with
 * a declaration of its own (`MousseTool.variants`), so who may start what is read here:
 *
 * - `kind: subagent` needs `threads.delegate`, which every thread holds, readers included: a child no wider
 *   than its caller, here or on another computer (`computer`). It is `delegate_task`'s declaration and host
 *   (`delegation.ts`), under that name: a grant (a bot's, a definition's) judges it as `delegate_task`, whose old name
 *   is an alias of this kind (`MOUSSE_TOOL_ALIASES`).
 * - `kind: thread` needs `threads.start`, which a read-only child lacks, and a project: the thread
 *   family's independent thread (`thread.ts`). An agent's is a handoff (another project, or a thread the person asked
 *   for) and always shows in the person's sidebar; `hidden` is a personal bot's (#2004, #2003).
 *
 * The tool is listed and held where either kind is. A call that names no kind (an older caller) is a thread, as it was.
 * A bot's `kind: subagent` is its own: the work its chat starts (`work_start`) or its work's subagent
 * (`subagent_start`), which the registry runs through the bot port (`toolVariant`), never `delegate_task`.
 */
export type ThreadCreateKind = 'subagent' | 'thread'

const KIND_SCHEMA: JsonSchema = {
  type: 'string',
  enum: ['subagent', 'thread'],
  description: 'Required. subagent: work you still follow, in your project (or on another computer): it reports back to you when it ends, and you can send it more. Use it whenever you need the result — including an unrelated side task or bug you will report back on, even when the person calls it a thread. thread: an independent handoff you don\'t follow, in another project or for the person to take over; it shows in their sidebar. notify is for another project only (same-project work that reports back belongs in kind "subagent" and is refused unless the user explicitly asked for a visible sidebar thread with userRequestedThread: true).'
}

/** `thread_create`, from the declarations of its two kinds. Without the run engine there is no thread kind. */
export function threadCreateTool(kinds: { subagent: MousseTool; thread?: MousseTool }): MousseTool {
  const variants: Partial<Record<ThreadCreateKind, MousseTool>> = {
    subagent: { ...kinds.subagent, capabilities: ['threads.delegate'] },
    ...(kinds.thread ? { thread: kinds.thread } : {})
  }
  const properties = { subagent: subagentProperties(propertiesOf(kinds.subagent.inputSchema)), thread: propertiesOf(kinds.thread?.inputSchema) }
  // What the thread kind takes from anyone, both agent-only and personal bot's own fields included: a subagent call
  // that passes one is still a mistake about the kind.
  const takes = { ...properties, thread: { ...propertiesOf(kinds.thread?.inputSchema), ...propertiesOf(kinds.thread?.botInputSchema) } }
  const { definition: _definition, ...subagent } = kinds.subagent
  return {
    ...subagent,
    name: 'thread_create',
    description: `Start a subagent or a thread; kind is required. kind "subagent": ${kinds.subagent.description}${kinds.thread ? ` kind "thread": ${kinds.thread.description}` : ''}`,
    inputSchema: { type: 'object', properties: { kind: KIND_SCHEMA, ...mergedProperties(properties.subagent, properties.thread) }, required: ['kind'] },
    // A bot's thread lists the thread kind only, as a bot uses it (`asBotTool`).
    // Its kind is named, so a bot whose own work is kind "subagent" (S7d4a) is offered both.
    ...(kinds.thread ? { botDescription: kinds.thread.botDescription ?? kinds.thread.description, botInputSchema: withThreadKind(kinds.thread.botInputSchema ?? kinds.thread.inputSchema), botClass: kinds.thread.class } : {}),
    describe: () => 'Start a subagent or a thread',
    variants: Object.values(variants) as MousseTool[],
    variantOf: (args, site) => kindOf(args, site, variants, takes),
    handler: () => {
      throw new Error('thread_create runs as the kind its call names (variantOf).')
    }
  }
}

/** A bot's thread kind's schema, naming its kind: "thread", the default, which takes message (its work's kind takes brief). */
function withThreadKind(schema: JsonSchema): JsonSchema {
  const { properties = {}, ...rest } = schema as { properties?: Record<string, JsonSchema> }
  return { ...rest, properties: { kind: { type: 'string', enum: ['thread'], description: 'thread (the default): a regular thread your owner can open, started with message.' }, ...properties } } as JsonSchema
}

/**
 * The subagent kind's arguments as `thread_create` lists them (docs/plans/tool-api.md §2.1): its task is `message`, as a
 * thread's first message is, and `workspace` defaults to `isolated` (§2.10). `delegate_task`'s `prompt` still works.
 */
function subagentProperties(properties: Record<string, JsonSchema>): Record<string, JsonSchema> {
  const { prompt: _prompt, workspace, ...rest } = properties
  return {
    message: { type: 'string', description: 'Its task, standing on its own: the subagent has none of your conversation. prompt is its older name.' },
    ...rest,
    ...(workspace ? { workspace: { ...workspace, description: 'isolated (the default): a worktree of its own. shared: your own folder, where its edits land in your files.' } } : {})
  }
}

/**
 * A subagent's call as `delegate_task` takes it: `message` is its `prompt`. What is missing or wrong is refused by
 * `delegate_task`'s handler, after the call's authority is checked, in `thread_create`'s words (`delegation.ts`).
 */
function subagentArgs(args: Record<string, unknown>): Record<string, unknown> | { refused: ToolOutcome } {
  const { message, notify: _notify, ...rest } = args
  if (message === undefined) return rest
  if (rest.prompt !== undefined) return { refused: refused('invalid_arguments', 'Give the task once, as message (prompt is its older name).') }
  return { ...rest, prompt: message }
}

/** Each kind's older name for `message`. */
const OLDER_MESSAGE: Record<ThreadCreateKind, string> = { subagent: 'prompt', thread: 'firstMessage' }

/** A thread's call as its kind takes it: `message` is its `firstMessage`, which is its older name. */
function threadArgs(args: Record<string, unknown>): Record<string, unknown> | { refused: ToolOutcome } {
  const { message, ...rest } = args
  if (message === undefined) return args
  if (rest.firstMessage !== undefined) return { refused: refused('invalid_arguments', 'Give the first message once, as message (firstMessage is its older name).') }
  return { ...rest, firstMessage: message }
}

/**
 * The kind a call is, and the arguments that kind takes. A call that names none is an older caller's thread, passed on
 * as it came (no `kind`), so the thread kind can tell it from a new caller's (its `hidden`, `thread.ts`).
 */
function kindOf(args: Record<string, unknown>, site: VariantSite, variants: Partial<Record<ThreadCreateKind, MousseTool>>, properties: Record<ThreadCreateKind, Record<string, JsonSchema>>): ToolVariant | { refused: ToolOutcome } {
  if (args.kind !== undefined && args.kind !== 'subagent' && args.kind !== 'thread') return { refused: refused('invalid_arguments', 'kind must be "subagent" or "thread".') }
  const kind: ThreadCreateKind = args.kind ?? 'thread'
  if (site.turn.bot && kind === 'subagent')
    return { refused: refused('not_granted', 'Your work and its subagents start here only on a turn that has them: thread_create starts threads (kind "thread").', { variant: 'delegate_task' }) }
  const tool = variants[kind]
  if (!tool) return { refused: refused('unavailable', `kind "${kind}" is not available here.`) }
  // An argument of the other kind only is a mistake about the kind, never one to drop.
  const other = kind === 'subagent' ? 'thread' : 'subagent'
  // The older names count as their kind's: `prompt` a subagent's, `firstMessage` a thread's.
  const takes = (of: ThreadCreateKind, key: string) => key in properties[of] || key === OLDER_MESSAGE[of]
  // Subagents always notify the caller when they finish, so passing `notify` on kind "subagent" is a no-op rather than
  // a kind mismatch (matching `thread_send` to a subagent).
  const foreign = Object.keys(args).filter((key) => takes(other, key) && !takes(kind, key) && !(kind === 'subagent' && key === 'notify'))
  if (foreign.length) return { refused: refused('invalid_arguments', `${foreign.join(', ')} ${foreign.length === 1 ? 'is' : 'are'} for kind "${other}", not "${kind}".`) }
  const taken = kind === 'subagent' ? subagentArgs(args) : threadArgs(args)
  return 'refused' in taken ? taken as { refused: ToolOutcome } : { tool, args: taken }
}

function propertiesOf(schema: JsonSchema | undefined): Record<string, JsonSchema> {
  return ((schema as { properties?: Record<string, JsonSchema> } | undefined)?.properties ?? {})
}

/** One kind's arguments and the other's: one each kind takes alike is listed once, and what differs is said per kind. */
function mergedProperties(subagent: Record<string, JsonSchema>, thread: Record<string, JsonSchema>): Record<string, JsonSchema> {
  const merged: Record<string, JsonSchema> = {}
  for (const key of new Set([...Object.keys(subagent), ...Object.keys(thread)])) {
    if (key === 'clientRequestId') continue
    const [a, b] = [subagent[key], thread[key]]
    const said = (schema: JsonSchema, kind: string) => (typeof schema.description === 'string' && schema.description ? `kind ${kind}: ${schema.description}` : `kind ${kind} only.`)
    if (!a || !b) merged[key] = { ...(a ?? b), description: said(a ?? b, a ? 'subagent' : 'thread') }
    else if (JSON.stringify(a) === JSON.stringify(b)) merged[key] = a
    else {
      const enums = [...new Set([...((a.enum as unknown[]) ?? []), ...((b.enum as unknown[]) ?? [])])]
      merged[key] = { ...a, ...(enums.length ? { enum: enums } : {}), description: `${said(a, 'subagent')} ${said(b, 'thread')}` }
    }
  }
  return merged
}
