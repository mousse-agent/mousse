import type { BotChatMessage } from '../../../shared/bots/personal/chat'
import type { BotChatQuestion } from '../../../shared/bots/personal/questions'

/**
 * The bot chat's needs-you slot (docs/plans/bot-one-person.md, "The needs-you slot"): everything that waits on the owner
 * (questions, permission asks, held actions, thread approvals, secret requests, computer-use setup, held bot messages)
 * registers here, and the slot above the message box shows one of them at a time, drawn by its own card, with the others
 * in a list under it. The oldest shows first, and one that is not in the chat yet (`listed`) after those that are; the
 * one on screen stays until it is settled or the owner picks another, whatever arrives meanwhile. Browser-safe and pure.
 */

/**
 * The one plain question a typed message may answer straight away: a job's question (`work`), alone (not one of several
 * asked together), not a thread's card, with no choice that approves an action (restart, handoff, start), and open to
 * words ("Other…"). A chat question never is: the chat turn reads what the owner writes.
 */
export interface NeedsYouAnswer {
  message: BotChatMessage
  question: BotChatQuestion
}

export interface NeedsYouEntry {
  key: string
  /** When it started waiting (ms): its own time when known, else when this window first saw it. Orders the slot. */
  at: number
  /** Set on a plain question's item: what typed words answer while it is the only thing waiting. */
  answer?: NeedsYouAnswer
  /** It is not in the chat yet (`BotChatMessage.waiting`). */
  listed?: true
}

export interface NeedsYouView {
  /** The key of the item on screen, if any. */
  current?: string
  /** The keys of the items that wait, in the slot's order, the one on screen among them. */
  keys: readonly string[]
  /** The one item waiting, when there is exactly one. */
  only?: NeedsYouEntry
}

const NONE: NeedsYouView = { keys: [] }

type Ordered = NeedsYouEntry & { order: number }

/**
 * The slot's order: what the chat has, the oldest first (by `at`, then by when it registered); then what it has not yet,
 * the newest first, as the bot brings them up.
 */
const inOrder = (a: Ordered, b: Ordered) => Number(Boolean(a.listed)) - Number(Boolean(b.listed)) || (a.at - b.at || a.order - b.order) * (a.listed ? -1 : 1)

/**
 * Which item the slot shows: the one on screen while it still waits, else the first (`inOrder`). `shown`: the item the
 * slot last drew, none before it drew one; what registers before then (a chat's items when it opens) is only ordered.
 */
export function pickShown(entries: readonly Ordered[], shown: string | undefined): string | undefined {
  if (shown !== undefined && entries.some((entry) => entry.key === shown)) return shown
  return [...entries].sort(inOrder)[0]?.key
}

export class NeedsYouStore {
  private readonly entries = new Map<string, Ordered>()
  private readonly listeners = new Set<() => void>()
  private counter = 0
  private view: NeedsYouView = NONE
  /** The item the slot drew last (`markShown`): it stays until it is settled. */
  private shown: string | undefined

  constructor(private readonly now: () => number = Date.now) {}

  /** Adds an item, or updates its time and answer; `null` removes it. */
  set(key: string, entry: { at?: number; answer?: NeedsYouAnswer; listed?: true } | null): void {
    const before = this.entries.get(key)
    if (!entry) {
      if (!before) return
      this.entries.delete(key)
    } else {
      this.entries.set(key, {
        key,
        at: entry.at ?? before?.at ?? this.now(),
        order: before?.order ?? ++this.counter,
        ...(entry.answer ? { answer: entry.answer } : {}),
        ...(entry.listed ? { listed: true as const } : {})
      })
    }
    this.update()
  }

  /** The slot drew `key` on screen, or the owner or the bot brought it up: from now on it stays there until it is settled. */
  markShown(key: string | undefined): void {
    if (this.shown === key) return
    this.shown = key
    this.update()
  }

  readonly snapshot = (): NeedsYouView => this.view

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private update(): void {
    const all = [...this.entries.values()]
    const current = pickShown(all, this.shown)
    const only = all.length === 1 ? all[0] : undefined
    const keys = [...all].sort(inOrder).map((entry) => entry.key)
    const next: NeedsYouView = all.length ? { ...(current ? { current } : {}), keys, ...(only ? { only: { key: only.key, at: only.at, ...(only.answer ? { answer: only.answer } : {}) } } : {}) } : NONE
    if (next.current === this.view.current && next.keys.join('\n') === this.view.keys.join('\n') && next.only?.key === this.view.only?.key && next.only?.answer === this.view.only?.answer) return
    this.view = next
    for (const listener of this.listeners) listener()
  }
}

/** Whether a question's choices only answer it: none approves an action the tap would start. */
const plainChoices = (question: BotChatQuestion) => question.choices.every((choice) => !choice.restart?.length && !choice.handoff && !choice.start)

/**
 * The questions of a bot message that still wait on the owner, together one item (a reply that asked several asks them
 * as one).
 */
export function openQuestionsOf(message: BotChatMessage): BotChatQuestion[] {
  const questions = message.questions ?? (message.question ? [message.question] : [])
  return questions.filter((question) => question.status === 'open')
}

/** A message's open question, when it is the plain kind typed words may answer (`NeedsYouAnswer`). */
export function plainAnswerOf(message: BotChatMessage): NeedsYouAnswer | undefined {
  const questions = message.questions ?? (message.question ? [message.question] : [])
  if (questions.length !== 1) return undefined
  const question = questions[0]!
  if (question.status !== 'open' || !question.work || !question.other || question.thread?.card || !plainChoices(question)) return undefined
  return { message, question }
}

const NUMBERS = new Intl.ListFormat('en-GB')

/**
 * The quiet lines a message's settled questions leave under its bubble: one for all that ended the same way, named by
 * their numbers ("2 and 3 · Skipped") unless they are all it asked ("Skipped").
 */
export function settledQuestionLines(questions: readonly BotChatQuestion[]): string[] {
  const ended = new Map<string, string[]>()
  for (const [index, question] of questions.entries()) {
    const line = settledQuestionLine(question)
    if (line) ended.set(line, [...(ended.get(line) ?? []), String(index + 1)])
  }
  return [...ended].map(([line, numbers]) => (numbers.length === questions.length ? line : `${NUMBERS.format(numbers)} · ${line}`))
}

/**
 * How a settled question ended, in a few words; nothing while it is open, nor when the owner answered it: their own row
 * says so ("You answered “Flat B”", or their words).
 */
function settledQuestionLine(question: BotChatQuestion): string | undefined {
  if (question.status === 'open') return undefined
  if (question.status === 'withdrawn') return 'No longer needed'
  if (question.status === 'moved_on') return 'You wrote something else'
  if (question.status === 'defaulted') {
    const went = question.answer ? `went with ${question.answer}` : 'went ahead'
    if (question.skipped) return `Skipped · ${went}`
    if (question.late) return `${went.charAt(0).toUpperCase()}${went.slice(1)} · you said ${question.late}`
    return `No answer · ${went}`
  }
  if (question.skipped) return 'Skipped'
  if (question.by === 'chat') return question.answer ? `Answered in chat: ${question.answer}` : 'Answered in chat'
  return undefined
}
