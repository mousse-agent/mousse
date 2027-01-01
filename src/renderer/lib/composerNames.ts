import type { ReactNode } from 'react'
import type { MentionQuery } from '../../shared/composerCommands'

/** Somebody the `@` list of a Group's box offers: a person, a bot or everyone. */
export type NameRow = { id: string; name: string; description?: string; face: ReactNode }

/** Whom a Group's box can name. A pick puts the plain name into the text and is recorded beside it, by its ID. */
export type ComposerNames = {
  /** What is typed after an `@` with a space in it, for as long as somebody's name begins with it. */
  further(text: string, caret: number): MentionQuery | null
  /** The likeliest first. Asked once for what is typed, so a message that comes meanwhile moves no row. */
  offer(query: string): readonly NameRow[]
  /** How many names came late. They are offered as soon as they do, after the others. */
  more: number
  /** Whose whole name ends at `end`, for those who are picked by typing it. A paste names nobody. */
  typed(text: string, end: number): { start: number; end: number; id: string; name: string } | undefined
  /** `draw`: the name as it stands in the box, each letter as wide as the text box has it. */
  picked: readonly { start: number; end: number; draw(words: string): ReactNode }[]
  pick(text: string, at: { start: number; end: number }, id: string): void
}
