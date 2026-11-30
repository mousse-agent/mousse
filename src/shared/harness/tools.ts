/**
 * Neutral names for a runtime's own built-in tools (PR 6 §2). A bot's grant, its exact allowlist
 * and its checks name these; each driver maps a neutral name to the names its runtime uses
 * (`HarnessDriver.nativeToolNames`). A runtime tool with no neutral name (Pi's `powershell`,
 * Claude Code's `Agent`, `TodoWrite`, ...) is never granted. Mousse's app tools keep their own
 * names (`AppToolTurns`) and are not listed here. Browser-safe.
 */

/**
 * `shell_full` is a bot's "Full commands": not a runtime tool of its own, but `shell` without the owner's OK for
 * destructive commands (docs/bots.md, "Run commands"). No runtime maps it to a native name.
 */
export const NEUTRAL_TOOLS = ['read', 'list', 'search', 'edit', 'write', 'shell', 'shell_full', 'web_fetch', 'web_search'] as const
export type NeutralTool = (typeof NEUTRAL_TOOLS)[number]

/** A bot's "Full commands" (`NEUTRAL_TOOLS`): every command runs, destructive ones too, without the owner's OK. */
export const FULL_COMMANDS_TOOL = 'shell_full' satisfies NeutralTool

const NEUTRAL: ReadonlySet<string> = new Set(NEUTRAL_TOOLS)

export function isNeutralTool(name: string): name is NeutralTool {
  return NEUTRAL.has(name)
}

/**
 * The tools that only read: a call of these that a crash cut short can run again, so its ledger
 * row is written as idempotent whatever its native name. `edit`, `write` and `shell` are not.
 */
const IDEMPOTENT: ReadonlySet<NeutralTool> = new Set<NeutralTool>(['read', 'list', 'search', 'web_fetch', 'web_search'])

export function neutralToolIdempotent(tool: NeutralTool): boolean {
  return IDEMPOTENT.has(tool)
}

/** A driver's native names per neutral tool; a missing or empty entry means the runtime has no such tool. */
export type NativeToolTable = Readonly<Partial<Record<NeutralTool, readonly string[]>>>

/**
 * The neutral tools a native name stands for in `table` (Claude Code's `Glob` is both `list` and
 * `search`); empty for a name with no neutral tool, which is never granted.
 */
export function neutralToolsOf(table: NativeToolTable, nativeName: string): NeutralTool[] {
  return NEUTRAL_TOOLS.filter((tool) => table[tool]?.includes(nativeName))
}
