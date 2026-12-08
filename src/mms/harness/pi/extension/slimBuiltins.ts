import {
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition
} from '@earendil-works/pi-coding-agent'

/**
 * Pi's file tools as a compact bot turn declares them (docs/plans/bot-context.md §15): the same tool, run by Pi's own
 * definition, with a one-line description and its schema without the per-field descriptions. The schema keeps every
 * field, type and required list, so Pi checks and runs a call exactly as with the full declaration. Every other turn
 * keeps Pi's own declarations.
 */
const FACTORIES = {
  read: createReadToolDefinition,
  edit: createEditToolDefinition,
  write: createWriteToolDefinition,
  grep: createGrepToolDefinition,
  find: createFindToolDefinition,
  ls: createLsToolDefinition
} as const

export type SlimBuiltin = keyof typeof FACTORIES

export const SLIM_BUILTIN_DESCRIPTIONS: Readonly<Record<SlimBuiltin, string>> = {
  read: 'Read a text file or image. offset/limit page long files (2000 lines or 50KB a call).',
  edit: 'Edit a file: each edits[].oldText must match one unique, non-overlapping part of the original file exactly.',
  write: 'Write a file, creating it and its folders or overwriting it.',
  grep: 'Search file contents for a regex (or literal) pattern; returns path:line matches.',
  find: 'Find files by glob pattern.',
  ls: 'List a folder.'
}

export function isSlimBuiltin(name: string): name is SlimBuiltin {
  return Object.hasOwn(FACTORIES, name)
}

/** A schema copy without `description` on any field (symbol keys, such as TypeBox's, are kept). */
export function withoutFieldDescriptions<T>(schema: T, top = true): T {
  if (Array.isArray(schema)) return schema.map((item) => withoutFieldDescriptions(item, false)) as T
  if (!schema || typeof schema !== 'object') return schema
  const copy: Record<string | symbol, unknown> = {}
  for (const key of Reflect.ownKeys(schema)) {
    if (key === 'description' && !top) continue
    copy[key] = withoutFieldDescriptions((schema as Record<string | symbol, unknown>)[key], false)
  }
  return copy as T
}

/** What Pi builds its file tools with from its settings (`AgentSession`): `read` resizes images as `images.autoResize` says. */
export interface BuiltinOptions {
  autoResizeImages: boolean
}

/** The options Pi builds its file tools with, from its effective settings (`images.autoResize`, true by default). */
export function builtinOptionsOf(settings: { images?: { autoResize?: boolean } } | undefined): BuiltinOptions {
  return { autoResizeImages: settings?.images?.autoResize ?? true }
}

/** Pi's own definition of a file tool for `cwd`, with Pi's options, slim (`slim`) or as Pi declares it. */
export function builtinDefinition(name: SlimBuiltin, cwd: string, slim: boolean, options: BuiltinOptions = { autoResizeImages: true }) {
  const definition = name === 'read' ? createReadToolDefinition(cwd, { autoResizeImages: options.autoResizeImages }) : FACTORIES[name](cwd)
  if (!slim) return definition
  return { ...definition, description: SLIM_BUILTIN_DESCRIPTIONS[name], parameters: withoutFieldDescriptions(definition.parameters) }
}
