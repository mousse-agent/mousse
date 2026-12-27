/**
 * The questions personal bots asked in a chat Group while they answered there, read back from its history. They are
 * ordinary channel messages, as the Group protocol carries only text:
 *
 * - the question, written by the bot: its last paragraph, one line each for the question, its choices (a detail on a line
 *   of its own, set in) and how to answer
 * - the settlement, written by the bot: the question quoted, then whose answer counted
 *
 * Who wrote a message is the server's word (`memberId`, `botId`), never the text's. A message is read as one of these only
 * when it is exactly what was written then. Browser-safe.
 */
import {
  MAX_CHOICE_DETAIL_CHARS,
  MAX_CHOICE_LABEL_CHARS,
  MAX_QUESTION_CHARS,
  MAX_QUESTION_CHOICES
} from './bots/personal/questions'

export type GroupQuestion = {
  /** One line. */
  question: string
  choices: { label: string; detail?: string }[]
  /** An answer in the person's own words was taken too. */
  other: boolean
}

/** A question asked again said so at its end. */
const MAX_ASKED_CHARS = MAX_QUESTION_CHARS + 40
const CLOSED = 'Closed without an answer.'
/** Before a choice's detail. No other line starts with a space. */
const DETAIL = '   '
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()
const isLine = (text: string, max: number) => !!text && text.length <= max && oneLine(text) === text
const howToAnswer = ({ choices, other }: GroupQuestion) =>
  `To answer, mention me with ${choices.length ? `one of these${other ? ' or your own words' : ''}` : 'your own words'}.`

/** `lead`: what the bot said before it asked. */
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

/** `words`: whose answer counted, or that none did. */
export function readGroupSettlement(text: string): { question: string; words: string } | undefined {
  const read = readQuoted(text)
  return read && (read.words === CLOSED || /^Answered(: | by \S).*$/.test(read.words)) ? read : undefined
}
