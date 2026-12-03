import { MOUSSE_TOOL_ALIASES } from '../../src/shared/toolAliases'

/**
 * The old Mousse tool names a model is never listed (`MOUSSE_TOOL_ALIASES`): calls under them still work (rule 7 of
 * docs/plans/bot-turn-capabilities.md), but no text a model reads may name one (rule 1). `escalate` is left out: it is
 * also a plain word, and `permission_ask`'s own text uses it as one.
 */
export const OLD_TOOL_NAMES: readonly string[] = Object.keys(MOUSSE_TOOL_ALIASES).filter((name) => name.includes('_'))

const OLD_NAME = new RegExp(String.raw`\b(?:${OLD_TOOL_NAMES.join('|')})\b`, 'g')

/** The old tool names `text` says, each once, in the order it first says them. */
export function oldToolNamesIn(text: string): string[] {
  return [...new Set(text.match(OLD_NAME) ?? [])]
}
