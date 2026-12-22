/**
 * A bot's question in a chat Group: three plain channel messages, each readable words followed by one marked line, as the
 * Group protocol carries only text. An app that does not know the marks shows the words.
 *
 * - the question, written by the bot
 * - an answer, written by a person and mentioning the bot, so it reaches the computer the bot runs on
 * - the settlement, written by the bot: which answer counted. Only that computer decides it (`GroupBotBridge`)
 *
 * Who wrote a message is the server's word (`memberId`, `botId`), never the marked line's. A message is read as one of
 * these only when it is exactly what is written here, so its marks never say anything its words don't. Browser-safe.
 */
import {
  MAX_CHOICE_DETAIL_CHARS,
  MAX_CHOICE_LABEL_CHARS,
  MAX_QUESTION_CHARS,
  MAX_QUESTION_CHOICES
} from './bots/personal/questions'

export type GroupQuestion = {
  questionId: string
  question: string
  choices: { label: string; detail?: string }[]
  /** An answer in the person's own words is taken too. */
  other: boolean
}
/** `own`: in the person's own words; otherwise the label of a choice. */
export type GroupAnswer = { questionId: string; answer: string; own: boolean }
/** `by`: whose message (`messageId`) counted. Absent: closed with no answer. */
export type GroupSettlement = { questionId: string; by?: { memberId: string; messageId: string; answer: string } }

export const MAX_GROUP_ANSWER_CHARS = 2000
const MAX_SETTLED_ANSWER_CHARS = 300
const QUESTION = '[mousse:question:v1] '
const ANSWER = '[mousse:question:answer:v1] '
const SETTLED = '[mousse:question:settled:v1] '
const OWN_WORDS = 'Or answer in your own words.'
const CLOSED = 'This question is closed.'

const id = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v)
const line = (v: unknown, max: number): v is string => typeof v === 'string' && !!v.trim() && v.length <= max

/** The words before the last mark and what the mark says, or nothing when there is none. */
function split(text: string, mark: string): { words: string; body: Record<string, unknown> } | undefined {
  const at = text.lastIndexOf(`\n\n${mark}`)
  if (at < 0) return undefined
  try {
    const body: unknown = JSON.parse(text.slice(at + 2 + mark.length))
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined
    return { words: text.slice(0, at), body: body as Record<string, unknown> }
  } catch {
    return undefined
  }
}

const questionWords = (q: GroupQuestion) =>
  [q.question, ...q.choices.map((c, i) => `${i + 1}. ${c.label}${c.detail ? `: ${c.detail}` : ''}`), ...(q.other ? [OWN_WORDS] : [])].join('\n')

/** `lead`: what the bot says before it asks. */
export function groupQuestionText({ questionId, question, choices, other }: GroupQuestion, lead = ''): string {
  const kept = { questionId, question, choices: choices.map(({ label, detail }) => ({ label, ...(detail ? { detail } : {}) })), other }
  return `${lead ? `${lead}\n\n` : ''}${questionWords(kept)}\n\n${QUESTION}${JSON.stringify(kept)}`
}

export function readGroupQuestion(text: string): { question: GroupQuestion; lead: string } | undefined {
  const parts = split(text, QUESTION)
  if (!parts) return undefined
  const { questionId, question, choices, other } = parts.body
  if (!id(questionId) || !line(question, MAX_QUESTION_CHARS) || typeof other !== 'boolean') return undefined
  if (!Array.isArray(choices) || choices.length > MAX_QUESTION_CHOICES || (!choices.length && !other)) return undefined
  if (!choices.every((c) => c && line(c.label, MAX_CHOICE_LABEL_CHARS) && (c.detail === undefined || line(c.detail, MAX_CHOICE_DETAIL_CHARS)))) return undefined
  if (new Set(choices.map((c) => c.label)).size !== choices.length) return undefined
  const read: GroupQuestion = { questionId, question, choices, other }
  const words = questionWords(read)
  const lead = parts.words === words ? '' : parts.words.endsWith(`\n\n${words}`) ? parts.words.slice(0, -words.length - 2) : undefined
  return lead !== undefined && groupQuestionText(read, lead) === text ? { question: read, lead } : undefined
}

export const groupAnswerText = ({ questionId, answer, own }: GroupAnswer): string => `${answer}\n\n${ANSWER}${JSON.stringify({ questionId, own })}`

export function readGroupAnswer(text: string): GroupAnswer | undefined {
  const parts = split(text, ANSWER)
  if (!parts) return undefined
  const { questionId, own } = parts.body
  if (!id(questionId) || typeof own !== 'boolean' || !line(parts.words, MAX_GROUP_ANSWER_CHARS)) return undefined
  const read = { questionId, answer: parts.words, own }
  return groupAnswerText(read) === text ? read : undefined
}

/** Whether the question takes that answer: one of its choices, or own words where it offers them. */
export const answersQuestion = (question: GroupQuestion, { questionId, answer, own }: GroupAnswer): boolean =>
  questionId === question.questionId && (own ? question.other : question.choices.some((c) => c.label === answer))

export function groupSettlementText({ questionId, by }: GroupSettlement): string {
  if (!by) return `${CLOSED}\n\n${SETTLED}${JSON.stringify({ questionId })}`
  const points = Array.from(by.answer)
  const answer = points.length > MAX_SETTLED_ANSWER_CHARS ? `${points.slice(0, MAX_SETTLED_ANSWER_CHARS - 1).join('')}…` : by.answer
  return `Answered: ${answer}\n\n${SETTLED}${JSON.stringify({ questionId, memberId: by.memberId, messageId: by.messageId })}`
}

export function readGroupSettlement(text: string): GroupSettlement | undefined {
  const parts = split(text, SETTLED)
  if (!parts || !id(parts.body.questionId)) return undefined
  const { questionId, memberId, messageId } = parts.body
  const read: GroupSettlement =
    id(memberId) && id(messageId) && parts.words.startsWith('Answered: ')
      ? { questionId, by: { memberId, messageId, answer: parts.words.slice('Answered: '.length) } }
      : { questionId }
  return groupSettlementText(read) === text ? read : undefined
}

/** A message's words without its marked line. */
export function groupMessageWords(text: string): string {
  if (!readGroupQuestion(text) && !readGroupAnswer(text) && !readGroupSettlement(text)) return text
  return text.slice(0, text.lastIndexOf('\n\n[mousse:question:'))
}

/** Words a bot wrote itself, which must never read as a question or a settlement Mousse posted for it. */
export const withoutQuestionMarks = (text: string): string => text.replaceAll('[mousse:question:', '[mousse question:')
