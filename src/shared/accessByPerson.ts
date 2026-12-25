// ── Who started it ──────────────────────────────────────────────────────────────────────────────
import { isId, type NodeId } from './net/ids'

/** Where work came from: started here, another computer, or not known. Whose that computer is gets looked up. */
export type Starter = 'local' | 'unknown' | NodeId

/** A starter as it was saved; anything that isn't one reads as `unknown`. */
export function readStarter(value: unknown): Starter {
  return value === 'local' || isId('node', value) ? value : 'unknown'
}

/** The starter of work with several causes: theirs when they all have the same one, else `unknown`. */
export function commonStarter(starters: readonly Starter[]): Starter {
  const [first, ...rest] = starters
  return first !== undefined && rest.every((starter) => starter === first) ? first : 'unknown'
}

// ── People ──────────────────────────────────────────────────────────────────────────────────────

/** The person this computer belongs to: this computer itself and their own devices. */
export const ME = 'me'
export type PersonId = string
/** The projects somebody may see, `null` in the list for threads without one; `null` for all. */
export type ProjectScope = readonly (string | null)[] | null
export interface Person {
  readonly id: PersonId
  readonly name: string
  readonly level: 'off' | 'read' | 'full'
  readonly projects: ProjectScope
}
