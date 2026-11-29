import type { Thread } from '../../shared/types'

/** A thread answered as a bot (`Thread.answeredAs`): the bot, its name when the thread began, and what the thread is. */
export type AnsweredAs = NonNullable<Thread['answeredAs']>

/**
 * The words before the bot's name above the thread: "Quick chat with Mousse", "Meeting notes by Meeting notes". A kind
 * this version does not know (a newer computer's thread) reads "Answered as Mousse".
 */
export function answeredAsLead(kind: AnsweredAs['kind']): string {
  return kind === 'quick_chat' ? 'Quick chat with' : kind === 'meeting_notes' ? 'Meeting notes by' : 'Answered as'
}

/** The small tag the thread's row carries in the sidebar; none for a kind this version does not know. */
export function answeredAsTag(kind: AnsweredAs['kind']): string | undefined {
  return kind === 'quick_chat' ? 'Quick chat' : kind === 'meeting_notes' ? 'Meeting notes' : undefined
}

/** The whole line, as the header says it: "Quick chat with Mousse". */
export function answeredAsLine(answeredAs: Pick<AnsweredAs, 'kind' | 'name'>): string {
  return `${answeredAsLead(answeredAs.kind)} ${answeredAs.name}`
}
