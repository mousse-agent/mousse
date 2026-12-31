/**
 * A bot's questions to its owner (`question_ask`, issue #1123): a short question with 2–5 answers to tap, or yes/no, and
 * "Other…" for an answer in the owner's own words. Kept in `bots.db` (`bot_questions`, v8), apart from permission asks:
 * a question grants nothing. Browser-safe.
 */

import { cardOf, type BotCard } from './cards'
import { MAX_BOT_ITEM_TEXT_CHARS } from './items'

/** Shared by the full and compact question tools. */
export const BOT_QUESTION_GUIDANCE = 'Ask only when you cannot find the answer and guessing would be costly or hard to undo. For access use permission_ask.'

/**
 * Where a question stands. `moved_on`: the owner wrote something else first (a chat question): older builds closed it
 * then, and nothing answers it any more. This build leaves it open. A question the owner skipped is `answered` with `BotQuestionAnswer.skipped` (or `defaulted`, when
 * the bot named a default).
 */
export type BotQuestionStatus = 'open' | 'answered' | 'defaulted' | 'moved_on' | 'withdrawn'

/**
 * One answer to tap: a short label, and a line more on it when the label needs one. A choice may carry one owner action
 * the tap approves (issue #2541), checked and named in its detail when the question is asked, so the owner sees what the
 * tap does: `restart`, the bot's jobs it restarts (their ids), `handoff`, one of the bot's saved asks it hands to
 * another of the owner's bots (`to`, that bot's id once checked), or `start`, one line of new work the tap's turn saves
 * as the owner's ask (keyed by the tapped answer, so once) and starts. Only the owner's own tap on that choice approves it: a
 * default, an answer in words, another choice or another question never does. `restartRuns`: filled in by Mousse when
 * the question is asked, never by the bot: the run each job's thread had then, so a tap on a card its jobs ran on since
 * restarts nothing.
 */
export interface BotQuestionChoice {
  label: string
  detail?: string
  restart?: string[]
  restartRuns?: Record<string, string>
  /** `text`: filled in by Mousse when the question is asked, never by the bot: the ask's words the choice showed. */
  handoff?: { ask: string; to: string; text?: string }
  start?: string
}

/** How many jobs one restart choice may name. */
export const MAX_RESTART_CHOICE_JOBS = 10

/**
 * What a restart the owner tapped sends the job's thread, whatever the bot wrote: the tap approved carrying on that
 * work, never new work, so the message is fixed (and so is its receipt).
 */
export const RESTART_CHOICE_MESSAGE = 'Your owner chose to restart this work. Carry on with it from where it stopped.'

/** What a question asks, as the bot wrote it. */
export interface BotQuestionSpec {
  question: string
  choices: BotQuestionChoice[]
  /** "Other…" is offered: the owner answers in their own words. */
  other: boolean
  /** The saved owner ask a chat answer may continue. */
  ownerAsk?: string
  /** One card for context (a few options as facts, a gallery), shown on the question's bubble above its answers. */
  card?: BotCard
  /**
   * `false`: work asked without waiting (issue #1372) and keeps working. The answer reaches it as a note while it runs,
   * or carries it on in its thread when its turn has ended. Only work keeps it; a chat turn's question never waits.
   */
  wait?: false
  /**
   * The question of one of the owner's threads this bubble shows (`question_ask` with `threadRequest`,
   * docs/plans/owner-answer-relay.md), filled in by Mousse from the thread's request, never by the bot: the question is
   * the thread's, and each choice is one of its options. The owner's answer to it is the binding the bot relays.
   */
  relay?: BotQuestionRelay
}

/** The thread question a bot's chat question shows its owner (`BotQuestionSpec.relay`). */
export interface BotQuestionRelay {
  threadId: string
  /** The thread's title when it was asked. */
  title: string
  requestId: string
  questionId: string
  /** The thread's options, by id: a tapped label stands for the option of that label. */
  options: Array<{ id: string; label: string }>
  /**
   * A card of two or more questions shown as one bubble (docs/plans/owner-answer-relay.md, "Several questions in one
   * card"), in the thread's order. The owner answers every one with one Send (`BotQuestionAnswer.card`), and the parts
   * are what the card is answered and relayed by. `questionId` and `options` above are then its first question's.
   */
  parts?: BotRelayPart[]
}

/** One question of a card a bubble shows (`BotQuestionRelay.parts`), as the thread asked it. */
export interface BotRelayPart {
  questionId: string
  prompt: string
  /** The thread's options, by id: a tapped label stands for the option of that label. */
  options: Array<{ id: string; label: string }>
  /** Its options' labels as buttons when they fit (`buttonLabels`); empty: the bubble lists them as plain text. */
  choices: string[]
}

/** The most questions of one thread's card a bot may show its owner as one bubble: as many as a `question_ask` card asks. */
export const MAX_RELAY_CARD_QUESTIONS = 3

/**
 * A thread's waiting question as Mousse reads it from its request (`ownerRelayQuestion`): one question, or a card of up to
 * `MAX_RELAY_CARD_QUESTIONS`, each with its words and options, in the thread's order.
 */
export interface ThreadRelayQuestions {
  threadId: string
  /** The thread's title now. */
  title: string
  requestId: string
  questions: Array<{ questionId: string; prompt: string; options: Array<{ id: string; label: string }> }>
}

/**
 * The thread's option labels when they fit as buttons: one line of at most `MAX_CHOICE_LABEL_CHARS` each, at most
 * `MAX_QUESTION_CHOICES`, each different. Otherwise none: the bubble lists them as plain text.
 */
function buttonLabels(options: ReadonlyArray<{ label: string }>): string[] {
  const labels = options.map((option) => option.label)
  const fits = labels.length > 0 && labels.length <= MAX_QUESTION_CHOICES
    && labels.every((label) => label.length > 0 && label.length <= MAX_CHOICE_LABEL_CHARS && !/\n/.test(label))
    && new Set(labels.map((label) => label.toLowerCase())).size === labels.length
  return fits ? labels : []
}

/**
 * A thread question as the bubble asks it: the thread's own words, and its options as choices when they fit as buttons
 * (`buttonLabels`); otherwise none, the bubble lists the options as plain text from `relay.options` (`threadOptionsOf`),
 * and the owner answers in their own words. "Other…" is always offered.
 *
 * A card of two or more questions is one question of the bot's (`relay.parts`): its words are the thread's questions,
 * numbered, and each question's buttons (or listed options) and "Other…" are drawn under the bubble by number, with one
 * Send for them all. It has no choices of its own, so neither a tap nor a reply in words answers it.
 */
export function threadQuestionSpec(asked: ThreadRelayQuestions): BotQuestionSpec {
  const [first, ...rest] = asked.questions
  if (!first) throw new Error('A thread question has at least one question.')
  const relay: BotQuestionRelay = { threadId: asked.threadId, title: asked.title, requestId: asked.requestId, questionId: first.questionId, options: first.options }
  if (!rest.length) return { question: first.prompt, choices: buttonLabels(first.options).map((label) => ({ label })), other: true, relay }
  const parts = asked.questions.map((question) => ({ questionId: question.questionId, prompt: question.prompt, options: question.options, choices: buttonLabels(question.options) }))
  return { question: cardQuestionText(parts), choices: [], other: false, relay: { ...relay, parts } }
}

/** A card's words as its bubble shows them (and the chat's search, the bot's memory and an app that draws no card): its questions, numbered. */
function cardQuestionText(parts: ReadonlyArray<Pick<BotRelayPart, 'prompt'>>): string {
  return parts.map((part, index) => `${index + 1}. ${part.prompt}`).join('\n\n')
}

/**
 * The thread's option labels a bubble lists as plain text, exactly as the thread wrote them: those of a thread question
 * whose options are not its buttons. Undefined for any other question, and for a card (`cardViewOf` lists its parts').
 */
export function threadOptionsOf(spec: Pick<BotQuestionSpec, 'choices' | 'relay'>): string[] | undefined {
  return spec.relay?.options.length && !spec.relay.parts && !spec.choices.length ? spec.relay.options.map((option) => option.label) : undefined
}

/**
 * A card's questions as its bubble draws them under its words, in its order: each one's buttons, or its options listed as
 * plain text, each label exactly as the thread wrote it, when they can't be buttons. Undefined for any other question.
 */
export function cardViewOf(spec: Pick<BotQuestionSpec, 'relay'>): Array<{ choices: string[]; options?: string[] }> | undefined {
  return spec.relay?.parts?.map((part) => ({ choices: part.choices, ...(part.choices.length ? {} : { options: part.options.map((option) => option.label) }) }))
}

/** A card's answers as plain text, for an app that draws no card: each question's number and its answers to tap. */
export function plainCard(spec: Pick<BotQuestionSpec, 'relay'>): string {
  return (cardViewOf(spec) ?? []).map((part, index) => `${index + 1}. ${(part.choices.length ? part.choices : part.options ?? []).join(' · ')}`).join('\n')
}

/** An answer to a question (of a card's, in the card's order), as the owner's window sends it: a button's label, or their own words. */
export type BotCardAnswer = { choice: string } | { text: string }

/** One answer of a card as kept with the question (`BotQuestionAnswer.card`): the label tapped, or the owner's words exactly as typed. */
export interface BotCardPartAnswer {
  questionId: string
  choice?: string
  text?: string
}

/**
 * Whether `raw` has the shape of a card's answers (`bots.questions.answer` `answers`): one to `MAX_RELAY_CARD_QUESTIONS`
 * of them, each a label or words, within `maxText` characters together. `cardAnswersOf` checks them against the card.
 */
export function cardAnswersShaped(raw: unknown, maxText: number): raw is BotCardAnswer[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_RELAY_CARD_QUESTIONS) return false
  let total = 0
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
    const keys = Object.keys(entry)
    const value = (entry as Record<string, unknown>)[keys[0] ?? '']
    if (keys.length !== 1 || (keys[0] !== 'choice' && keys[0] !== 'text') || typeof value !== 'string') return false
    if (keys[0] === 'choice' && (!value || value.length > MAX_CHOICE_LABEL_CHARS)) return false
    total += value.length
  }
  return total <= maxText
}

/**
 * The owner's answers to a card (`BotQuestionRelay.parts`), checked against it, or why not: exactly one answer per
 * question in the card's order, each one of that question's buttons or words that are not blank. Words are kept exactly
 * as typed.
 */
export function cardAnswersOf(raw: unknown, parts: readonly BotRelayPart[]): BotCardPartAnswer[] | { problem: string } {
  if (!Array.isArray(raw) || raw.length !== parts.length) return { problem: `Answer each of the card's ${parts.length} questions.` }
  const answers: BotCardPartAnswer[] = []
  for (const [index, part] of parts.entries()) {
    const entry = raw[index] as Partial<Record<'choice' | 'text', unknown>> | null | undefined
    if (typeof entry?.choice === 'string' && entry.text === undefined) {
      if (!part.choices.includes(entry.choice)) return { problem: `Pick one of question ${index + 1}'s answers.` }
      answers.push({ questionId: part.questionId, choice: entry.choice })
    } else if (typeof entry?.text === 'string' && entry.choice === undefined) {
      if (!entry.text.trim()) return { problem: `Answer question ${index + 1}.` }
      answers.push({ questionId: part.questionId, text: entry.text })
    } else return { problem: `Answer question ${index + 1}.` }
  }
  return answers
}

/**
 * The owner's message for a card's answers, as the chat and the bot read it: each answer on its own line, numbered as the
 * card's questions are. Words are trimmed here only; the answer keeps them exactly as typed (`BotQuestionAnswer.card`).
 */
export function cardAnswerText(answers: readonly BotCardPartAnswer[]): string {
  return answers.map((answer, index) => `${index + 1}. ${answer.choice ?? answer.text?.trim() ?? ''}`).join('\n')
}

/** Whether work keeps working while this question is open (`question_ask` with `wait: false`). */
export function keepsWorking(spec: Pick<BotQuestionSpec, 'wait'>): boolean {
  return spec.wait === false
}

/**
 * What happens when the owner doesn't answer, as the bot chose when it asked: the question waits until they answer or skip
 * it (`nudge`, kept by that name from when Mousse reminded them; nothing follows up any more), or after `afterMs` the
 * bot goes with `default`, one of its choices (`default`, for a minor, reversible choice). Kept in
 * `bot_questions.follow_json`; `{}` (a question from an earlier build) has none.
 */
export interface BotQuestionFollow {
  kind: 'nudge' | 'default'
  /** From when its bubble is shown to the default. */
  afterMs: number
  /** The choice's label the bot goes with (`default` only). */
  default?: string
}

/** What the owner answered after the bot had gone with its default: a choice tapped, or their words. */
export interface BotQuestionLateAnswer {
  choice?: string
  text?: string
  tapped?: true
}

/**
 * How a question was answered: a choice tapped, or words written in reply. `by`: who answered: the owner on the question
 * itself, the bot's chat passing on what the owner wrote there to work that waits on it (`question_answer`), or nobody:
 * the owner didn't answer in time, and the bot went with its own default (`default`, never the owner's words).
 */
export interface BotQuestionAnswer {
  choice?: string
  text?: string
  by: 'owner' | 'chat' | 'default'
  /** Answered by a tap: the bot's label, never the owner's own words. Kept when the answer is forgotten. */
  tapped?: true
  /** A default applied after its time (Mousse was off then): the time it was due. */
  dueAt?: string
  /** The owner's answer after the bot went with its default (`by: 'default'` only). */
  late?: BotQuestionLateAnswer
  /**
   * The owner's answers to a card of a thread's questions (`BotQuestionRelay.parts`), one per question in its order,
   * written with their message (`answer_message`). Forget drops them with it.
   */
  card?: BotCardPartAnswer[]
  /**
   * The owner tapped Skip: no answer (`by: 'owner'`, no choice or text), or the bot's default when it named one
   * (`by: 'default'`). The work that asked carries on without their answer.
   */
  skipped?: true
}

/** A question on a bot's message, as the app draws it: its answers to tap, and where it stands. */
export interface BotChatQuestion {
  questionId: string
  /** The question's own words, for the needs-you slot and the composer's "Answering" line. Absent from older services. */
  words?: string
  choices: BotQuestionChoice[]
  other: boolean
  status: BotQuestionStatus
  /** The answer: the label tapped, or the start of what the owner wrote. Absent while it is open, or when forgotten. */
  answer?: string
  /** Whether the answer was tapped (`choice`) or written (`text`). */
  answeredWith?: 'choice' | 'text'
  /**
   * Who answered, when it was not the owner on the question itself: the chat, which passed on what they wrote there (a
   * question from work, "Answered in chat: …"), or nobody: the bot went with its default (`defaulted`, "No answer · went
   * with A"; `answer` is the default).
   */
  by?: 'chat' | 'default'
  /** The bot's work waits on it: the work goes on once it is answered. */
  waits?: true
  /** An open question the bot goes with `default` on, at `defaultAt`, if the owner doesn't answer first. */
  default?: string
  defaultAt?: string
  /** What the owner answered after the bot went with its default: the label tapped, or the start of what they wrote. */
  late?: string
  /** The owner skipped it (`answered`, or `defaulted` with the bot's default). */
  skipped?: true
  /** A job asked it (not the chat): typed words that answer it go to that job, with no chat turn. */
  work?: true
  /** The question is one of the owner's threads' (`BotQuestionSpec.relay`): the bubble names that thread. */
  thread?: {
    threadId: string
    title: string
    /**
     * The thread's options, each label exactly as the thread wrote it, when they can't be buttons (`threadQuestionSpec`):
     * drawn as plain text that keeps every space and line break, never as Markdown.
     */
    options?: string[]
    /**
     * A card of several questions (`BotQuestionRelay.parts`), numbered as the bubble's words number them (`cardViewOf`):
     * each one's buttons, or its options as plain text, and words of the owner's own. One Send answers them all.
     */
    card?: Array<{ choices: string[]; options?: string[] }>
  }
}

export const MAX_QUESTION_CHARS = 600
export const MIN_QUESTION_CHOICES = 2
export const MAX_QUESTION_CHOICES = 5
export const MAX_CHOICE_LABEL_CHARS = 40
export const MAX_CHOICE_DETAIL_CHARS = 120

/** The most questions one `question_ask` call may ask together (`questions`). A bot hears of it only when a call goes past it. */
export const MAX_QUESTIONS_PER_CALL = 3

/**
 * What `question_ask` is refused with when it repeats a question the owner has not answered or written about since:
 * there is no count of questions, but asking the same thing again is a loop (`questionIdentity`).
 */
export const QUESTION_DUPLICATE_TEXT = "duplicate_ask: You already asked this and your owner hasn't written since. Don't ask it again; decide yourself and say what you assumed, or wait for them to write."

/** The most open chat questions a turn is told of; it hears how many more there are. */
export const MAX_OPEN_QUESTION_LINES = 8

/** `question_ask` in the chat for a question an earlier message still shows, open: it is not shown twice. */
export function questionStillOpenText(questionIds: readonly string[]): string {
  const [one, ...more] = questionIds
  return more.length
    ? `already_open: Your owner still has these questions open from an earlier message (${questionIds.join(', ')}), so they were not asked again. Their answers come by themselves.`
    : `already_open: Your owner still has this question open from an earlier message (${one}), so it was not asked again. Their answer comes by itself. If you mean something else, say in the question what it is about.`
}

/**
 * What a chat turn is told of the questions the chat asked that are still open: they wait on their own, so none is asked
 * again; the bot may come back to one once, when what they were on is settled; one the owner's words answered is recorded,
 * and one no longer needed is taken back. Undefined with none.
 */
export function openQuestionsBlock(open: ReadonlyArray<{ questionId: string; question: string; choices: string; default?: string; defaultAt?: string }>): string | undefined {
  if (!open.length) return undefined
  const more = open.length - MAX_OPEN_QUESTION_LINES
  return [
    "Questions you asked your owner that are still open, with their buttons. Never ask one again, in these or other words:",
    ...open.slice(0, MAX_OPEN_QUESTION_LINES).map((entry) => `- [${entry.questionId}] "${quoteOf(entry.question, 160)}"${entry.choices ? ` (${entry.choices})` : ''}${entry.default && entry.defaultAt ? ` If they haven't answered by ${entry.defaultAt}, you go with "${entry.default}".` : ''}`),
    ...(more > 0 ? [`- and ${more} more`] : []),
    "An answer they tapped or gave as a reply to a question is recorded already: record nothing for it. When their own message answers one of these, record it before you reply with request_answer (the work group; load it if you don't have it): its id, and their answer in their words, only for the question they answered. Saying it in your reply records nothing: the card would still ask them. Take back one you no longer need with question_withdraw. Leave the rest open.",
    "They stay in your owner's sight, and not answering is not a no. While your owner is on something else, don't mention them. Once that is settled, you may come back to one of them, in a few words at the end of your reply, and only once. When they say later, leave it open and don't bring it up again."
  ].join('\n')
}

/**
 * A question's identity for repeat checks: its words (case and spacing ignored, without a trailing question mark) and
 * its answers, sorted. Two calls that ask the same thing with the answers in another order are the same question. A
 * thread's question is also its request's: two threads asking the same words are two questions.
 */
export function questionIdentity(spec: Pick<BotQuestionSpec, 'question' | 'choices' | 'relay'>): string {
  const words = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase()
  const asked = [words(spec.question).replace(/[?？]+$/, '').trim(), spec.choices.map((choice) => words(choice.label) + (choice.restart ? `\u0000${[...choice.restart].sort().join(',')}` : '') + (choice.handoff ? `\u0000${choice.handoff.ask}\u0000${words(choice.handoff.to)}` : '') + (choice.start ? `\u0000${words(choice.start)}` : '')).sort()]
  return JSON.stringify(spec.relay ? [...asked, spec.relay.threadId, spec.relay.requestId, spec.relay.questionId] : asked)
}

/** `question_ask`'s answer once the question is kept: it ends the reply, in the same message. */
export const QUESTION_ASKED_TEXT = "It goes to the owner with your reply, with its buttons. Don't repeat it in your reply; end your turn."

/** `question_ask`'s answer in work: the question is in the chat now, and the work waits for the answer. */
export const QUESTION_WORK_ASKED_TEXT = 'Asked: your owner gets it, with its buttons. Stop here and end your turn now; you carry on in this thread with their answer.'

/** `question_ask`'s answer in work that asked without waiting: the work goes on, and the answer comes as a note. */
export function questionWorkKeepsWorkingText(questionId: string): string {
  return `Asked (${questionId}): your owner gets it, with its buttons. Keep working on what doesn't need the answer, and don't do the part that does yet. Their answer reaches you as a note naming this question while you work; if your turn ends first, you carry on in this thread with it.`
}

/** What every call of work's turn after it asked is refused with: the turn ends, and the answer continues the work. */
export const QUESTION_END_TURN_TEXT = 'You asked your owner a question. End your turn now; you continue with their answer.'

/** `question_ask` after `permission_ask` in the same turn: a tap there would only wait behind the permission ask. */
export const QUESTION_AFTER_ASK_TEXT = 'A permission request is pending. End your turn and reassess when it is answered.'

/** `question_ask` where it is never offered (a scheduled run, a consult, a subagent): report any blocker. */
export const QUESTION_NOT_OFFERED_TEXT = "Questions are unavailable here. Continue what you can and report any blocker."

/** `question_answer` after the owner forgot what they wrote in that chat turn: nothing of it is passed on. */
export const QUESTION_ANSWER_FORGOTTEN_TEXT = "Your owner removed what they wrote, so it can't be passed on. The question stays open for them to answer."

/** `request_answer` on a chat question from a turn whose message was a tap or a reply on another question. */
export const QUESTION_ANSWERED_ANOTHER_TEXT = 'Nothing to record: what they sent in this turn answered another of your questions, and that answer is saved. This one stays open, and they can still answer it on its card.'

/** `request_answer` on a chat question that has its answer already, often the tap that started the turn. */
export const QUESTION_HAS_ANSWER_TEXT = 'Nothing to record: that question already has their answer, and it is saved. Go on with it; never ask them to tap it again.'

/** The owner's Continue on work that waits for their answer: the answer is the way on. */
export const QUESTION_WORK_WAITING_TEXT = 'This work waits for your answer to its question. Answer it to let it carry on, or stop it.'

// -- Follow-ups when the owner doesn't answer ------------------------------------------------------------------------

/** The fewest and the most minutes a bot may give its owner before it follows a question up. */
export const MIN_FOLLOW_UP_MINUTES = 15
export const MAX_FOLLOW_UP_MINUTES = 24 * 60
/** When the bot names no time for its default: half an hour. */
export const DEFAULT_ANSWER_AFTER_MINUTES = 30

/** "30 minutes", "1 hour", "90 minutes". */
export function waitLabel(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes >= 60 && minutes % 60 === 0) return minutes === 60 ? '1 hour' : `${minutes / 60} hours`
  return minutes === 1 ? '1 minute' : `${minutes} minutes`
}

/**
 * `question_ask`'s follow-up, or why not, in words the bot can act on: `ifNoAnswer` `nudge` (the default: it waits for
 * the owner) or `default`, `after` in minutes (15 to 1440; half an hour when left out), and `default`, one of the
 * question's choices, which a default needs. A `default` given alone means `ifNoAnswer: 'default'`.
 */
export function questionFollowOf(args: Record<string, unknown>, spec: Pick<BotQuestionSpec, 'choices'>): BotQuestionFollow | { problem: string } {
  const named = args.ifNoAnswer
  if (named !== undefined && named !== 'nudge' && named !== 'default') return { problem: "ifNoAnswer is 'nudge' or 'default'." }
  if (args.default !== undefined && typeof args.default !== 'string') return { problem: 'default is the label of one of your choices.' }
  const given = typeof args.default === 'string' ? oneLine(args.default) : ''
  const kind = named ?? (given ? 'default' : 'nudge')
  if (kind === 'nudge' && given) return { problem: "A default goes with ifNoAnswer 'default'; with 'nudge' the question waits for your owner instead." }
  if (args.after !== undefined && (typeof args.after !== 'number' || !Number.isFinite(args.after))) return { problem: 'after is a number of minutes.' }
  const minutes = typeof args.after === 'number' ? Math.round(args.after) : DEFAULT_ANSWER_AFTER_MINUTES
  if (minutes < MIN_FOLLOW_UP_MINUTES || minutes > MAX_FOLLOW_UP_MINUTES) return { problem: `after is ${MIN_FOLLOW_UP_MINUTES} to ${MAX_FOLLOW_UP_MINUTES} minutes.` }
  if (kind === 'nudge') return { kind, afterMs: minutes * 60_000 }
  if (!given) return { problem: "ifNoAnswer 'default' needs default: the label of the choice you go with if they don't answer." }
  const choice = spec.choices.find((entry) => entry.label.toLowerCase() === given.toLowerCase())
  if (!choice) return { problem: `default is one of your choices: ${spec.choices.map((entry) => `"${entry.label}"`).join(', ')}.` }
  return { kind, afterMs: minutes * 60_000, default: choice.label }
}

/** Why a default was late, when it was applied after its time: the time it was due, and that Mousse was off then. */
function overdueLine(choice: string, dueClock: string | undefined): string {
  return dueClock ? ` This was due at ${dueClock}; Mousse was off then. Check "${choice}" still makes sense.` : ''
}

/**
 * How work hears that its owner didn't answer and it goes with its own default: the bot's choice, never the owner's
 * words. `dueClock`: the time it was due, when it was applied late.
 */
export function defaultWorkLine(question: string, choice: string, afterMs: number, dueClock?: string, skipped?: boolean): string {
  if (skipped) return `Your owner skipped your question "${quoteOf(question, 200)}", so go with "${choice}", as you said you would, and say so in your report.`
  return `Your owner didn't answer your question "${quoteOf(question, 200)}" within ${waitLabel(afterMs)}, so go with "${choice}", as you said you would, and say so in your report.${overdueLine(choice, dueClock)}`
}

/** How work hears that its owner skipped its question, which named no default: it carries on without the answer. */
export function skippedWorkLine(question: string): string {
  return `Your owner skipped your question "${quoteOf(question, 200)}" without answering. Carry on without their answer: decide what you can yourself, say what you assumed in your report, and leave out anything that needs their say.`
}

/**
 * The chat's input when the owner didn't answer its question in time: a turn of its own, not the owner's (`question:`),
 * that goes with the default and says so in a line.
 */
export function defaultChatInput(question: string, choice: string, afterMs: number, dueClock?: string, skipped?: boolean): string {
  if (skipped) return `[Mousse] You asked your owner "${quoteOf(question, 200)}" and said you'd go with "${choice}" if they didn't answer. They skipped it. Go with "${choice}" now and tell them in one short line, like "Skipped, so I went with ${choice}."`
  return `[Mousse] You asked your owner "${quoteOf(question, 200)}" and said you'd go with "${choice}" if they didn't answer within ${waitLabel(afterMs)}. They haven't. If what they wrote here since answers it, go by that instead. Otherwise go with "${choice}" now and tell them in one short line, like "No answer, so I went with ${choice}."${overdueLine(choice, dueClock)}`
}

/** The line before the owner's answer to a question the bot had already gone ahead on with its default. */
export function lateAnsweringLine(question: string, choice: string): string {
  return `(Answering your question late: "${quoteOf(question, 200)}". You had already gone with "${choice}".)`
}

/**
 * The note running work gets when its owner answers late the question it went on with its default for. Only their answer:
 * the question and the default are in the work's thread already, and the note goes with the owner's message on Forget.
 */
export function lateWorkNote(answer: string): string {
  return `Your owner answered your earlier question late, after you went with your default: ${answer.trim()}. Change course if you still can, and say so in your report.`
}

/** One line, cut to `max` characters. */
function quoteOf(value: string, max: number): string {
  const line = value.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/**
 * How work that waited on its question hears the answer when it carries on: the question, and the owner's answer (or,
 * from the chat, what the chat passed on of the owner's words there).
 */
export function workAnswerLine(question: string, answer: string, by: BotQuestionAnswer['by']): string {
  return `Your owner answered your question "${quoteOf(question, 200)}"${by === 'chat' ? ' in the chat' : ''}: ${answer.trim()}`
}

/** One of several questions of a message that one reply answers: its number there, its words, and what else to say of it. */
export interface QuestionAnsweredTogether { number: number; question: string; note?: string }

/** How a bot is told which of its questions one reply answers: it reads the reply itself, which Mousse never splits up. */
export function answeredTogetherLines(asked: readonly QuestionAnsweredTogether[], max: number): string {
  return `your questions with one reply. Read which words answer which, and ask again only what it leaves unanswered.\n${asked.map(({ number, question, note }) => `${number}. "${quoteOf(question, max)}"${note ? ` ${note}` : ''}`).join('\n')}`
}

/** How work hears the one reply that answers several of its questions. */
export function workAnswersLine(asked: readonly QuestionAnsweredTogether[], answer: string): string {
  return `Your owner answered ${answeredTogetherLines(asked, 200)}\nTheir reply: ${answer.trim()}`
}

/** The answer to what work asked without waiting, delivered as a note while the work runs: tagged with what it answers. */
export function openQuestionAnswerNote(questionIds: readonly string[], line: string): string {
  return `[${questionIds.join(', ')}] ${line} Carry on with the part that needed it.`
}

/** The line work posts when it ends because the question it waited on is gone (forgotten, or withdrawn). */
export function questionGoneText(title: string): string {
  return `I stopped "${title}": the question I was waiting on is gone. Ask me again if you still want it.`
}

/**
 * What the chat is told of a question its work waits on (its situation): its words, its answers, the work's title, and
 * the default the work goes with at a time (`defaultAt`, a clock time) if the owner doesn't answer first.
 */
export function waitingQuestionLine(input: { questionId: string; question: string; choices: string; title: string; default?: string; defaultAt?: string }): string {
  const fallback = input.default && input.defaultAt ? ` If they haven't answered by ${input.defaultAt}, it goes with "${input.default}".` : ''
  return `"${input.title}" waits for the owner's answer to your question "${quoteOf(input.question, 160)}"${input.choices ? ` (${input.choices})` : ''} [${input.questionId}].${fallback} If the owner answers it in the chat, pass it on with request_answer.`
}

/** How a question's answers read as text (older apps, notifications, the journal): "Flat A · Flat B · Something else". */
export function plainChoices(spec: Pick<BotQuestionSpec, 'choices' | 'other'>): string {
  return [...spec.choices.map((choice) => choice.label), ...(spec.other ? ['Something else'] : [])].join(' · ')
}

/** Text that is one line: whitespace runs as one space, trimmed. */
const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim()

/**
 * `question_ask`'s arguments as a question, or why not, in words the bot can act on. `choices` are 2–5 labels (strings, or
 * `{ label, detail? }`), each label one line of at most 40 characters and each different; `yesNo` is Yes and No. A
 * question needs its answers: an open question with none is the bot's reply, not a question.
 */
export function questionSpecOf(args: Record<string, unknown>): BotQuestionSpec | { problem: string } {
  const question = typeof args.question === 'string' ? args.question.trim() : ''
  if (!question) return { problem: 'question_ask needs the question, standing on its own.' }
  if (question.length > MAX_QUESTION_CHARS) return { problem: `Keep the question under ${MAX_QUESTION_CHARS} characters.` }
  if (args.yesNo !== undefined && args.yesNo !== true) return { problem: 'yesNo is true, or left out.' }
  if (args.other !== undefined && typeof args.other !== 'boolean') return { problem: 'other is true or false.' }
  if (args.wait !== undefined && typeof args.wait !== 'boolean') return { problem: 'wait is true or false.' }
  const other = args.other !== false
  if (args.ask !== undefined && (typeof args.ask !== 'string' || !args.ask.trim())) return { problem: 'ask needs a saved ask ID.' }
  const ownerAsk = typeof args.ask === 'string' ? args.ask.trim() : undefined
  // One card for context, checked as `show_card` checks it.
  const card = args.card === undefined ? undefined : cardOf(args.card)
  if (card && 'problem' in card) return { problem: `card: ${card.problem}` }
  const carded = { ...(card ? { card } : {}), ...(ownerAsk ? { ownerAsk } : {}), ...(args.wait === false ? { wait: false as const } : {}) }
  if (args.yesNo === true) {
    if (args.choices !== undefined) return { problem: 'Give choices or yesNo, not both.' }
    return { question, choices: [{ label: 'Yes' }, { label: 'No' }], other, ...carded }
  }
  if (!Array.isArray(args.choices)) return { problem: `Give ${MIN_QUESTION_CHOICES} to ${MAX_QUESTION_CHOICES} choices, or yesNo.` }
  if (args.choices.length < MIN_QUESTION_CHOICES || args.choices.length > MAX_QUESTION_CHOICES)
    return { problem: `Give ${MIN_QUESTION_CHOICES} to ${MAX_QUESTION_CHOICES} choices.` }
  const choices: BotQuestionChoice[] = []
  for (const entry of args.choices) {
    const given = typeof entry === 'string' ? { label: entry } : entry && typeof entry === 'object' && !Array.isArray(entry) ? entry as Record<string, unknown> : undefined
    const label = typeof given?.label === 'string' ? oneLine(given.label) : ''
    if (!label) return { problem: 'Each choice is a short label, or { label, detail }.' }
    if (label.length > MAX_CHOICE_LABEL_CHARS) return { problem: `Keep each choice's label to ${MAX_CHOICE_LABEL_CHARS} characters; put more in its detail.` }
    if (given?.detail !== undefined && typeof given.detail !== 'string') return { problem: 'A choice\'s detail is text.' }
    const detail = typeof given?.detail === 'string' ? oneLine(given.detail) : ''
    if (detail.length > MAX_CHOICE_DETAIL_CHARS) return { problem: `Keep each choice's detail to ${MAX_CHOICE_DETAIL_CHARS} characters.` }
    if (choices.some((choice) => choice.label.toLowerCase() === label.toLowerCase())) return { problem: 'Give each choice a different label.' }
    const action = choiceActionOf(given ?? {})
    if ('problem' in action) return action
    choices.push({ label, ...(detail ? { detail } : {}), ...action })
  }
  return { question, choices, other, ...carded }
}

/** A choice's owner action (`BotQuestionChoice.restart`, `handoff`, `start`), or why not. */
function choiceActionOf(given: Record<string, unknown>): { restart?: string[]; handoff?: { ask: string; to: string }; start?: string } | { problem: string } {
  if ([given.restart, given.handoff, given.start].filter((action) => action !== undefined).length > 1)
    return { problem: 'A choice carries one owner action: restart, handoff or start.' }
  if (given.restart !== undefined) {
    const ids = Array.isArray(given.restart) ? given.restart.map((id) => typeof id === 'string' ? id.trim() : '') : []
    if (!ids.length || ids.some((id) => !id) || ids.length > MAX_RESTART_CHOICE_JOBS)
      return { problem: `A restart choice lists 1 to ${MAX_RESTART_CHOICE_JOBS} job ids (restart: ["job_…"]).` }
    return { restart: [...new Set(ids)] }
  }
  if (given.handoff !== undefined) {
    const handoff = given.handoff && typeof given.handoff === 'object' && !Array.isArray(given.handoff) ? given.handoff as Record<string, unknown> : {}
    const ask = typeof handoff.ask === 'string' ? handoff.ask.trim() : ''
    const to = typeof handoff.to === 'string' ? oneLine(handoff.to) : ''
    if (!ask || !to) return { problem: 'A handoff choice names your saved ask and the bot it goes to (handoff: { ask: "ask_…", to: "<bot name>" }).' }
    return { handoff: { ask, to } }
  }
  if (given.start !== undefined) {
    const line = typeof given.start === 'string' ? oneLine(given.start) : ''
    if (!line || line.length > MAX_BOT_ITEM_TEXT_CHARS) return { problem: `A start choice names one piece of work in one line of at most ${MAX_BOT_ITEM_TEXT_CHARS} characters (start: "…").` }
    return { start: line }
  }
  return {}
}

/** One question of an `question_ask` call, as Mousse keeps it: what it asks, and what happens if the owner doesn't answer. */
export interface BotQuestionAsk {
  spec: BotQuestionSpec
  /** Absent: nothing follows it up (as an earlier build kept it). `question_ask` always names one. */
  follow?: BotQuestionFollow
}

/**
 * `question_ask`'s arguments as the questions it asks, or why not: one question (`question` and its answers), or up to
 * `MAX_QUESTIONS_PER_CALL` together (`questions`, each with its own answers and follow-up). `wait` is the call's, for
 * every question in it. The same question twice in one call is refused.
 */
export function questionAsksOf(args: Record<string, unknown>): BotQuestionAsk[] | { problem: string } {
  if (args.questions === undefined) {
    const spec = questionSpecOf(args)
    if ('problem' in spec) return spec
    const follow = questionFollowOf(args, spec)
    return 'problem' in follow ? follow : [{ spec, follow }]
  }
  if (args.question !== undefined) return { problem: 'Give question or questions, not both.' }
  if (!Array.isArray(args.questions) || args.questions.length === 0) return { problem: 'questions is a list of questions, each with question and its choices or yesNo.' }
  if (args.questions.length > MAX_QUESTIONS_PER_CALL) return { problem: `Ask at most ${MAX_QUESTIONS_PER_CALL} questions at once. Ask the ones that matter most now.` }
  const asks: BotQuestionAsk[] = []
  for (const [index, item] of args.questions.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { problem: `questions[${index}] is a question: { question, choices or yesNo }.` }
    if ('wait' in item) return { problem: 'wait goes beside questions, for all of them.' }
    const given = { ...(item as Record<string, unknown>), ...(args.wait !== undefined ? { wait: args.wait } : {}) }
    const spec = questionSpecOf(given)
    if ('problem' in spec) return { problem: `questions[${index}]: ${spec.problem}` }
    const follow = questionFollowOf(given, spec)
    if ('problem' in follow) return { problem: `questions[${index}]: ${follow.problem}` }
    if (asks.some((ask) => questionIdentity(ask.spec) === questionIdentity(spec))) return { problem: 'Ask each question once.' }
    asks.push({ spec, follow })
  }
  return asks
}
