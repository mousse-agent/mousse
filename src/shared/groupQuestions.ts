/**
 * A bot's question in a chat Group: three plain channel messages, as the Group protocol carries only text. They are
 * ordinary words, with nothing in them for Mousse alone, so an app that does not know them shows them as they are.
 *
 * - the question, written by the bot: its last paragraph, one line each for the question, its choices (a detail on a line
 *   of its own, set in) and how to answer
 * - an answer, written by a person and mentioning the bot, so it reaches the computer the bot runs on: the question
 *   quoted, then the answer
 * - the settlement, written by the bot: the question quoted, then whose answer counted. Only that computer decides it
 *   (`GroupBotBridge`)
 *
 * The quoted question tells which one is meant, so a bot never asks the same words twice in a channel: asked again, the
 * question says so (`askedAs`). Who wrote a message is the server's word (`memberId`, `botId`), never the text's.
 * A message is read as one of these only when it is exactly what is written here. Browser-safe.
 */
import {
  MAX_CHOICE_DETAIL_CHARS,
  MAX_CHOICE_LABEL_CHARS,
  MAX_QUESTION_CHARS,
  MAX_QUESTION_CHOICES
} from './bots/personal/questions'

export type GroupQuestion = {
  /** One line, and never the same twice from one bot in one channel. */
  question: string
  choices: { label: string; detail?: string }[]
  /** An answer in the person's own words is taken too. */
  other: boolean
}
/** `question`: the words of the question it answers. */
export type GroupAnswer = { question: string; answer: string }
/** `by`: whose answer counted, by the name they had then. Absent: closed with no answer. */
export type GroupSettlement = { question: string; by?: { name?: string; answer: string } }

export const MAX_GROUP_ANSWER_CHARS = 2000
const MAX_SETTLED_ANSWER_CHARS = 300
const MAX_NAME_CHARS = 80
/** Room for what `askedAs` adds. */
const MAX_ASKED_CHARS = MAX_QUESTION_CHARS + 40
const CLOSED = 'Closed without an answer.'
/** Before a choice's detail. No other line starts with a space. */
const DETAIL = '   '
/** What `askedAs` adds. */
const TIMES = /(?: \((?:asked again(?:, time \d+)?|question \d+)\))+$/

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()
const isLine = (text: string, max: number) => !!text && text.length <= max && oneLine(text) === text
const cut = (text: string, max: number) => {
  const points = Array.from(oneLine(text))
  return points.length > max ? `${points.slice(0, max - 1).join('').trimEnd()}…` : points.join('')
}
const quoted = (question: string, words: string) => `> ${question}\n\n${words}`
const howToAnswer = ({ choices, other }: GroupQuestion) =>
  `To answer, mention me with ${choices.length ? `one of these${other ? ' or your own words' : ''}` : 'your own words'}.`

/** One line of at most `max`, as `isLine` counts it. */
const lineOf = (text: string, max: number): string => {
  const line = oneLine(text)
  if (line.length <= max) return line
  let kept = ''
  for (const point of line) {
    if (kept.length + point.length >= max) break
    kept += point
  }
  return `${kept.trimEnd()}…`
}

/**
 * What a bot asks, in the shape its message can carry: one line each, no longer than is read (`readGroupQuestion`), and
 * each choice once. Taking a forgotten password out can make a line longer, or two choices the same. How often it was
 * asked is only Mousse's to say.
 */
export function groupQuestionOf({ question, choices, other }: GroupQuestion): GroupQuestion {
  const lines = choices.map(({ label, detail }) => ({ label: lineOf(label, MAX_CHOICE_LABEL_CHARS), ...(detail && oneLine(detail) ? { detail: lineOf(detail, MAX_CHOICE_DETAIL_CHARS) } : {}) }))
  return {
    question: lineOf(oneLine(question).replace(TIMES, ''), MAX_QUESTION_CHARS),
    choices: lines.filter(({ label }, i) => lines.findIndex((line) => line.label === label) === i),
    other
  }
}

/** How many questions of a channel are remembered. */
export const ASKED = 256

/**
 * The question in words that its channel has not had: as it is, as asked again, or by its number once too many were
 * asked. `count`: how many were; `had`: whether these words were one of them.
 */
export function askedAs(question: string, count: number, had: (words: string) => boolean): string {
  if (count >= ASKED) return `${question} (question ${count + 1})`
  for (let time = 1; ; time++) {
    const as = time < 2 ? question : `${question} (asked again${time > 2 ? `, time ${time}` : ''})`
    if (!had(as)) return as
  }
}

/** `lead`: what the bot says before it asks. */
export function groupQuestionText(question: GroupQuestion, lead = ''): string {
  const choices = question.choices.flatMap(({ label, detail }, i) => [`${i + 1}. ${label}`, ...(detail ? [`${DETAIL}${detail}`] : [])])
  return `${lead ? `${lead}\n\n` : ''}${[question.question, ...choices, howToAnswer(question)].join('\n')}`
}

export function readGroupQuestion(text: string): { question: GroupQuestion; lead: string } | undefined {
  const at = text.lastIndexOf('\n\n')
  const lead = at < 0 ? '' : text.slice(0, at)
  const lines = text.slice(at < 0 ? 0 : at + 2).split('\n')
  if (lines.length < 2 || lines.length > 2 * MAX_QUESTION_CHOICES + 2 || !isLine(lines[0]!, MAX_ASKED_CHARS)) return undefined
  const choices: GroupQuestion['choices'] = []
  for (const line of lines.slice(1, -1)) {
    const last = choices.at(-1)
    if (line.startsWith(DETAIL) && last && last.detail === undefined) last.detail = line.slice(DETAIL.length)
    else choices.push({ label: line.startsWith(`${choices.length + 1}. `) ? line.slice(`${choices.length + 1}. `.length) : '' })
  }
  if (choices.length > MAX_QUESTION_CHOICES) return undefined
  if (!choices.every((c) => isLine(c.label, MAX_CHOICE_LABEL_CHARS) && (c.detail === undefined || isLine(c.detail, MAX_CHOICE_DETAIL_CHARS)))) return undefined
  if (new Set(choices.map((c) => c.label)).size !== choices.length) return undefined
  const question = { question: lines[0]!, choices, other: lines.at(-1)!.endsWith('your own words.') }
  return groupQuestionText(question, lead) === text ? { question, lead } : undefined
}

/** The quoted line and the words under it. */
function readQuoted(text: string): { question: string; words: string } | undefined {
  const at = text.indexOf('\n\n')
  if (at < 0 || !text.startsWith('> ')) return undefined
  const question = text.slice(2, at)
  return isLine(question, MAX_ASKED_CHARS) ? { question, words: text.slice(at + 2) } : undefined
}

export const groupAnswerText = ({ question, answer }: GroupAnswer): string => quoted(question, answer)

/** A quote with words under it. Only the bot that asked knows whether that is one of its questions. */
export function readGroupAnswer(text: string): GroupAnswer | undefined {
  const read = readQuoted(text)
  const answer = read?.words.trim()
  return read && answer && answer.length <= MAX_GROUP_ANSWER_CHARS ? { question: read.question, answer } : undefined
}

/** Whether the question takes that answer: one of its choices, or own words where it offers them. */
export const answersQuestion = (question: GroupQuestion, { question: asked, answer }: GroupAnswer): boolean =>
  asked === question.question && (question.other || question.choices.some((c) => c.label === answer))

export function groupSettlementText({ question, by }: GroupSettlement): string {
  const name = by?.name && cut(by.name, MAX_NAME_CHARS)
  return quoted(question, by ? `Answered${name ? ` by ${name}` : ''}: ${cut(by.answer, MAX_SETTLED_ANSWER_CHARS)}` : CLOSED)
}

/** `words`: whose answer counted, or that none did. */
export function readGroupSettlement(text: string): { question: string; words: string } | undefined {
  const read = readQuoted(text)
  return read && (read.words === CLOSED || /^Answered(: | by \S).*$/.test(read.words)) ? read : undefined
}

/** Words a bot wrote itself, which must never read as a question or a settlement Mousse posted for it. */
export function botWordsAlone(text: string): string {
  let words = text
  // A quote may hold another one.
  while (readGroupSettlement(words)) words = words.slice(2)
  return readGroupQuestion(words) ? words.slice(0, -1) : words
}
