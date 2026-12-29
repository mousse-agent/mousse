import { refused } from './refusal'
import type { JsonSchema, MousseTool, ToolOutcome, ToolVariant, VariantSite } from './types'

/**
 * `thread_create` (docs/plans/tool-api.md §2.1): one tool that starts a subagent or a thread. Each kind is a variant with
 * a declaration of its own (`MousseTool.variants`), so who may start what is read here:
 *
 * - `kind: subagent` needs `threads.delegate`, which every thread holds, readers included: a child no wider
 *   than its caller, here or on another computer (`computer`). It is `delegate_task`'s declaration and host
 *   (`delegation.ts`); the variant keeps its own grant identity.
 * - `kind: thread` needs `threads.start`, which a read-only child lacks, and a project: the thread
 *   family's independent thread (`thread.ts`). An agent's is a handoff (another project, or a thread the person asked
 *   for) and always shows in the person's sidebar; `hidden` is a personal bot's (#2004, #2003).
 *
 * The tool is listed where the turn holds either kind.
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

/** A bot's thread kind's schema, which takes message (its work's kind takes brief). */
function withThreadKind(schema: JsonSchema): JsonSchema {
  const { properties = {}, required = [], ...rest } = schema as { properties?: Record<string, JsonSchema>; required?: string[] }
  return {
    ...rest,
    properties: {
      kind: { type: 'string', enum: ['thread'], description: 'A regular thread your owner can open, started with message.' },
      ...properties
    },
    required: ['kind', ...required]
  }
}

/**
 * The subagent kind's arguments as `thread_create` lists them (docs/plans/tool-api.md §2.1): its task is `message`, as a
 * thread's first message is, and `workspace` defaults to `isolated` (§2.10).
 */
function subagentProperties(properties: Record<string, JsonSchema>): Record<string, JsonSchema> {
  const { prompt: _prompt, workspace, ...rest } = properties
  return {
    message: { type: 'string', description: 'Its task, standing on its own: the subagent has none of your conversation.' },
    ...rest,
    ...(workspace ? { workspace: { ...workspace, description: 'isolated (the default): a worktree of its own. shared: your own folder, where its edits land in your files.' } } : {})
  }
}

function kindOf(args: Record<string, unknown>, site: VariantSite, variants: Partial<Record<ThreadCreateKind, MousseTool>>, properties: Record<ThreadCreateKind, Record<string, JsonSchema>>): ToolVariant | { refused: ToolOutcome } {
  if (args.kind !== 'subagent' && args.kind !== 'thread') return { refused: refused('invalid_arguments', 'kind must be "subagent" or "thread".') }
  if (args.prompt !== undefined || args.firstMessage !== undefined) return { refused: refused('invalid_arguments', 'Use message for the new turn\'s task.') }
  const kind = args.kind
  if (args.worker != null) return { refused: refused('invalid_arguments', 'Only a bot starting private work can choose a worker.') }
  if (site.turn.bot && kind === 'subagent')
    return { refused: refused('not_granted', 'Your work and its subagents start here only on a turn that has them: thread_create starts threads (kind "thread").', { variant: 'delegate_task' }) }
  const tool = variants[kind]
  if (!tool) return { refused: refused('unavailable', `kind "${kind}" is not available here.`) }
  // An argument of the other kind only is a mistake about the kind, never one to drop.
  const other = kind === 'subagent' ? 'thread' : 'subagent'
  // Subagents always notify the caller when they finish, so passing `notify` on kind "subagent" is a no-op rather than
  // a kind mismatch (matching `thread_send` to a subagent).
  const foreign = Object.keys(args).filter((key) => Object.hasOwn(properties[other], key) && !Object.hasOwn(properties[kind], key) && !(kind === 'subagent' && key === 'notify'))
  if (foreign.length) return { refused: refused('invalid_arguments', `${foreign.join(', ')} ${foreign.length === 1 ? 'is' : 'are'} for kind "${other}", not "${kind}".`) }
  const { message, ...rest } = args
  if (kind === 'thread') return { tool, args: { ...rest, ...(message === undefined ? {} : { firstMessage: message }) } }
  const { notify: _notify, ...subagent } = rest
  return { tool, args: { ...subagent, prompt: message } }
}

function propertiesOf(schema: JsonSchema | undefined): Record<string, JsonSchema> {
  return ((schema as { properties?: Record<string, JsonSchema> } | undefined)?.properties ?? {})
}

/** Extracts string enum values from either `enum` or a TypeBox string-literal `anyOf` union. */
function stringEnumValues(schema: JsonSchema): string[] | null {
  if (Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.every((value) => typeof value === 'string')) {
    return schema.enum as string[]
  }
  if (
    Array.isArray(schema.anyOf) &&
    schema.anyOf.length > 0 &&
    schema.anyOf.every(
      (entry) =>
        Boolean(entry) &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        typeof (entry as { const?: unknown }).const === 'string' &&
        (entry as { type?: unknown }).type === 'string'
    )
  ) {
    return schema.anyOf.map((entry) => (entry as { const: string }).const)
  }
  return null
}

/** Normalizes a string-literal `anyOf` union into `{ type: 'string', enum }` without dropping sibling fields. */
function normalizedEnumSchema(schema: JsonSchema, values: string[], description: string): JsonSchema {
  const { anyOf: _anyOf, ...rest } = schema
  return { ...rest, type: 'string', enum: [...new Set(values)], description }
}

/** One kind's arguments and the other's: one each kind takes alike is listed once, and what differs is said per kind. */
function mergedProperties(subagent: Record<string, JsonSchema>, thread: Record<string, JsonSchema>): Record<string, JsonSchema> {
  const merged: Record<string, JsonSchema> = {}
  for (const key of new Set([...Object.keys(subagent), ...Object.keys(thread)])) {
    if (key === 'clientRequestId') continue
    const [a, b] = [subagent[key], thread[key]]
    const said = (schema: JsonSchema, kind: string) => (typeof schema.description === 'string' && schema.description ? `kind ${kind}: ${schema.description}` : `kind ${kind} only.`)
    if (!a || !b) {
      const single = a ?? b
      const singleEnum = stringEnumValues(single)
      const description = said(single, a ? 'subagent' : 'thread')
      merged[key] = singleEnum ? normalizedEnumSchema(single, singleEnum, description) : { ...single, description }
    } else if (JSON.stringify(a) === JSON.stringify(b)) {
      merged[key] = a
    } else {
      const enumA = stringEnumValues(a)
      const enumB = stringEnumValues(b)
      const description = `${said(a, 'subagent')} ${said(b, 'thread')}`
      if (enumA && enumB) {
        merged[key] = normalizedEnumSchema(a, [...enumA, ...enumB], description)
      } else {
        const enums = [...new Set([...((a.enum as unknown[]) ?? []), ...((b.enum as unknown[]) ?? [])])]
        merged[key] = { ...a, ...(enums.length ? { enum: enums } : {}), description }
      }
    }
  }
  return merged
}
