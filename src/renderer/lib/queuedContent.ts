import { agentMessageWords, isPersonsReviewQuestion } from '../../shared/agentMessageWords'
import { sentQuotesOf, withoutQuoteSourcesNote } from '../../shared/quoteSources'
import type { ChatImageAttachment, QueuedMessage, SteerWaitState } from '../../shared/types'
import { IMAGE_ONLY_TEXT } from '../utils/messageAttachments'

/**
 * An open edit of a queued message. It is kept by thread in the app store, outside the conversation drawn for one
 * thread, so it is still open with its draft after a switch to another thread and back, and after a reload.
 */
export interface QueueEditDraft {
  itemId: string
  /** The editor's width, from the bubble it replaced. */
  width: number | null
  /** The content the edit started from (or was last brought up to); a save expects the message still has it. */
  base: string
  draft: string
  /** The message's images, which the editor does not show; they go with a recovered draft. Never saved to disk. */
  images?: ChatImageAttachment[]
  /** A save is in flight: what the message leaving the queue means waits for its outcome. Never saved to disk. */
  saving?: boolean
}

/** Open edits as they are saved with the profile's workspace: without images or a save in flight. */
export function queueEditDraftsForStorage(drafts: Record<string, QueueEditDraft>): Record<string, QueueEditDraft> {
  return Object.fromEntries(Object.entries(drafts).map(([threadId, { images: _images, saving: _saving, ...kept }]) => [threadId, kept]))
}

/** Open edits read back from a saved workspace; anything malformed is dropped. */
export function queueEditDraftsFromStorage(value: unknown): Record<string, QueueEditDraft> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const drafts: Record<string, QueueEditDraft> = {}
  for (const [threadId, raw] of Object.entries(value as Record<string, unknown>)) {
    const entry = raw as Partial<QueueEditDraft> | null
    if (!entry || typeof entry.itemId !== 'string' || typeof entry.base !== 'string' || typeof entry.draft !== 'string') continue
    drafts[threadId] = { itemId: entry.itemId, base: entry.base, draft: entry.draft, width: typeof entry.width === 'number' ? entry.width : null }
  }
  return drafts
}

// Where the composer's markers start: attached files, voice messages, browser elements, references.
// The composer writes what was typed first and these after it; the agent reads them, the bubble hides them.
const MARKER_START = /\[(?:Attached files: |Voice message \(|Selected browser element\]|Mousse references data=")/

export const isOptimisticQueueItem = (item: QueuedMessage): boolean => item.id.startsWith('optimistic:')

/** A message on its way whose computer has not said whether it got it: the person may take it away meanwhile. */
export interface UnansweredSend {
  /** The computer that has not answered, by the name a person knows it by. */
  computer: string
  remove: () => void
  /** Puts its text and files back in the composer. */
  takeBack: () => void
}

/** The copy of a message on its way from this window, as the queue shows it. */
export type SendingQueueItem = QueuedMessage & {
  unanswered?: UnansweredSend
  /** The service has it: it no longer looks on its way, and leaves the queue as its turn's prompt shows. */
  taken?: true
}

/** Whether the queue shows a copy the service has not said it took. */
export const isOnItsWay = (item: QueuedMessage): boolean => isOptimisticQueueItem(item) && !(item as SendingQueueItem).taken

export const unansweredSendOf = (item: QueuedMessage): UnansweredSend | undefined => (item as SendingQueueItem).unanswered

/**
 * What a press of the steer chord in an empty composer is for: the live turn's wait, with every steer in it; a queued
 * message; one still on its way to the queue (`arriving`, its copy here); or one whose Send now is already on
 * its way (`sending`), for which there is nothing to do.
 */
export type SendNowTarget = { wait: SteerWaitState } | { itemId: string } | { arriving: QueuedMessage } | 'sending'

/** Whether two readings of a turn's wait are the same wait (`SteerWaitState.waitRev`). */
export const sameSteerWait = (a: SteerWaitState | null | undefined, b: SteerWaitState | null | undefined): boolean =>
  Boolean(a && b && a.runId === b.runId && a.waitRev === b.waitRev)

/**
 * What the steer chord in an empty composer is for: the newest message that waits, by when it was sent, whatever its
 * place in the queue. The press belongs to that message also while it is on its way here or its Send now is, so a quick
 * press never sends an older one in its place. Only a message that cannot be sent now for a reason that lasts gives way
 * to the next newest: a send its computer has not answered, one open in its editor, a fixed steer item (a subagent
 * result, another process's steer), a workflow command, a wait that cannot be interrupted. What a person sent goes
 * before what an agent or a schedule sent, even when that is newer.
 */
export function newestToSendNow(
  { items, steers, busyIds, editDraft, interrupting }: {
    items: readonly QueuedMessage[]
    steers: readonly QueuedMessage[]
    busyIds: Readonly<Record<string, boolean>>
    editDraft: Pick<QueueEditDraft, 'itemId'> | null
    interrupting: SteerWaitState | null
  },
  { wait, taken = [], sendingSteers = [] }: {
    wait?: SteerWaitState
    /** Steers the agent has (`TurnState.steersTaken`): they wait no more. */
    taken?: readonly string[]
    /** When each steer the composer sent that is still on its way was sent. */
    sendingSteers?: readonly string[]
  }
): SendNowTarget | undefined {
  const inQueue = (item: QueuedMessage): SendNowTarget | undefined => {
    if (isOptimisticQueueItem(item)) return unansweredSendOf(item) ? undefined : item.intent === 'steer' ? 'sending' : { arriving: item }
    if (busyIds[item.id] || item.state === 'steering') return 'sending'
    const fixed = item.state !== 'pending' || item.intent === 'steer' || item.workflowInvocationId || item.id === editDraft?.itemId
    return fixed ? undefined : { itemId: item.id }
  }
  const inReply = (item: QueuedMessage): SendNowTarget | undefined => {
    if (taken.includes(item.id)) return undefined
    // Its wait has not shown yet, its Send now was pressed, or the provider has not answered an offer of it.
    if (!wait?.messageIds.includes(item.id) || wait.offered || sameSteerWait(wait, interrupting)) return 'sending'
    return wait.reason.interruptible ? { wait } : undefined
  }
  // A send waits for the one before it, so what is still on its way is newer than all its computer has, by any clock.
  const waiting = [
    ...sendingSteers.map((at) => ({ target: 'sending' as const, person: true, local: true, at })),
    ...items.map((item) => ({ target: inQueue(item), person: isPersons(item), local: isOptimisticQueueItem(item), at: item.enqueuedAt })),
    ...steers.map((item) => ({ target: inReply(item), person: isPersons(item), local: false, at: item.enqueuedAt }))
  ].filter((entry) => entry.target)
  return waiting.sort((a, b) => Number(b.person) - Number(a.person) || Number(b.local) - Number(a.local) || Date.parse(b.at) - Date.parse(a.at))[0]?.target
}

/**
 * The part of a queued message an edit works on: for a message another thread's agent queued, that agent's words
 * without the header and closing line Mousse wrote around them (`AgentOrigin.body`); the whole content otherwise.
 * A person who edits it makes the words their own, so the saved text carries no header.
 */
export function queuedWords(content: string, origin: QueuedMessage['origin']): string {
  return agentMessageWords(content, origin)
}

/**
 * A queued message's content split into the text a person typed and the composer markers after it. The text that
 * stands for images sent without words (`IMAGE_ONLY_TEXT`) was not typed, so it is not part of either.
 */
export function splitQueuedContent(content: string): { text: string; markers: string } {
  const at = content.search(MARKER_START)
  const text = (at < 0 ? content : content.slice(0, at)).trim()
  return { text: text === IMAGE_ONLY_TEXT ? '' : text, markers: at < 0 ? '' : content.slice(at).trim() }
}

/**
 * `content` with its typed text replaced by `text`; the markers are kept as they are, and so is what the agent reads
 * for images sent without words when `text` adds none.
 */
export function queuedContentWithText(content: string, text: string): string {
  const unsaid = content.trim().startsWith(IMAGE_ONLY_TEXT) && !splitQueuedContent(content).text ? IMAGE_ONLY_TEXT : ''
  const { text: was, markers } = splitQueuedContent(content)
  // The note of where the quotes are from names them by their place: it goes when they change.
  const sameQuotes = JSON.stringify(sentQuotesOf(was)) === JSON.stringify(sentQuotesOf(text))
  return [text.trim() || unsaid, sameQuotes ? markers : withoutQuoteSourcesNote(markers).trim()].filter(Boolean).join('\n\n')
}

/**
 * What a queued message is saved as once a person changed its typed text to `text`. An agent's message becomes the
 * person's own words, with no header; the question of a review keeps the guidance its agent reads before it.
 */
export function editedQueuedContent(item: Pick<QueuedMessage, 'content' | 'origin'>, text: string): string {
  const words = queuedWords(item.content, item.origin)
  const guidance = isPersonsReviewQuestion(item.content, item.origin) ? item.content.slice(0, item.content.length - words.length) : ''
  return guidance + queuedContentWithText(words, text)
}

/** Whether a person sent it: the question of a review they started carries the origin of a task, and is theirs. */
const isPersons = (item: QueuedMessage): boolean => !item.origin || isPersonsReviewQuestion(item.content, item.origin)

/** Whether the queue lets this item's text change: a pending message a person wrote. */
export function canEditQueued(item: QueuedMessage): boolean {
  return !isOptimisticQueueItem(item) &&
    item.state === 'pending' &&
    item.intent !== 'steer' &&
    !item.workflowInvocationId
}
