import { useEffect, useRef, useState } from 'react'
import {
  MAX_GROUP_ANSWER_CHARS,
  readGroupAnswer,
  readGroupQuestion,
  readGroupSettlement,
  type GroupAnswer,
  type GroupQuestion,
  type GroupSettlement
} from '../../../shared/groupQuestions'
import type { GroupPage } from '../../../shared/groups'
import { BotQuestionReplies } from '../bots/BotQuestionReplies'

type Message = GroupPage['messages'][number]
/** What the channel says of its bots' questions. Only the bot that asked settles its question. */
export type GroupQuestions = {
  /** The message that asks each question: the first, should the bot's computer have had to send it again. */
  asked: ReadonlyMap<string, string>
  settled: ReadonlyMap<string, GroupSettlement>
  /** The message of each person's last answer to a question, by member and question. */
  answers: ReadonlyMap<string, string>
}
export const questionKey = (botId: string, questionId: string) => `${botId}:${questionId}`

export function groupQuestionsOf(messages: readonly Message[]): GroupQuestions {
  const asked = new Map<string, string>()
  const settled = new Map<string, GroupSettlement>()
  const answers = new Map<string, string>()
  for (const { botId, memberId, messageId, text } of messages) {
    if (botId) {
      const question = readGroupQuestion(text)?.question
      const asks = question && questionKey(botId, question.questionId)
      if (asks && !asked.has(asks)) asked.set(asks, messageId)
      const settlement = readGroupSettlement(text)
      const key = settlement && questionKey(botId, settlement.questionId)
      if (key && !settled.has(key)) settled.set(key, settlement)
    } else {
      const answer = readGroupAnswer(text)
      if (answer) answers.set(questionKey(memberId, answer.questionId), messageId)
    }
  }
  return { asked, settled, answers }
}

/** How long an answer waits for the bot before the buttons come back: it may be off, busy, or not take this person's. */
const CONFIRM_MS = 20_000

/**
 * A bot's question in a Group channel, in the bot's own message: the answers a bot chat offers, for everyone there.
 * The computer the bot runs on decides whose answer counts; until its word is in the channel nothing here says so.
 */
export function GroupQuestionCard({ question, botName, settlement, answeredBy, mine, unavailable, onAnswer }: {
  question: GroupQuestion
  botName: string
  settlement?: GroupSettlement
  /** The name of the person whose answer counted. */
  answeredBy?: string
  /** The message of this person's last answer, once it is in the channel. */
  mine?: string
  /** Why this person can't answer here. */
  unavailable?: string
  /** The answer's message, once it is known to be sent. */
  onAnswer(answer: GroupAnswer): Promise<string | undefined>
}) {
  const [own, setOwn] = useState<string>()
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState(false)
  /** The answer just sent, until it shows in the channel, and the last one no word came back for. */
  const [sent, setSent] = useState<string>()
  const [unconfirmed, setUnconfirmed] = useState<string>()
  const field = useRef<HTMLTextAreaElement>(null)
  const open = !settlement
  const last = sent ?? mine
  const waiting = open && last !== undefined && unconfirmed !== last
  // An answer that shows in the channel was sent, whatever this window heard about it.
  useEffect(() => {
    setSent(undefined)
    setFailed(false)
    if (mine) setOwn(undefined)
  }, [mine])
  useEffect(() => {
    if (!waiting) return
    const timer = setTimeout(() => setUnconfirmed(last), CONFIRM_MS)
    return () => clearTimeout(timer)
  }, [waiting, last])
  useEffect(() => {
    if (own === undefined) return
    field.current?.focus({ preventScroll: true })
    // It opens under the last message: all of it shows, not only the line being written.
    field.current?.form?.scrollIntoView?.({ block: 'nearest' })
  }, [own !== undefined])

  const answer = async (words: string, inOwnWords: boolean) => {
    if (sending) return false
    setSending(true)
    setFailed(false)
    const messageId = await onAnswer({ questionId: question.questionId, answer: words, own: inOwnWords }).catch(() => undefined)
    setSending(false)
    if (messageId) {
      setSent(messageId)
      setOwn(undefined)
    } else setFailed(true)
    return messageId !== undefined
  }
  const status = settlement
    ? settlement.by
      ? `${answeredBy ?? 'Former member'} answered: ${settlement.by.answer}`
      : 'Closed without an answer'
    : unavailable !== undefined
      ? unavailable
      : waiting
        ? `Answer sent. Waiting for ${botName}…`
        : failed
          ? 'Your answer may not have been sent. Try again.'
          : last
            ? `${botName} hasn't confirmed your answer. It may be busy or offline, or you may not be allowed to mention it.`
            : undefined

  return (
    <section className="group-question" aria-label={`Question from ${botName}`} data-status={settlement ? 'answered' : 'open'}>
      <p className="bot-needs-you-words group-message-text" dir="auto">{question.question}</p>
      {open && unavailable === undefined && !waiting && (
        <BotQuestionReplies
          key={unconfirmed ?? ''}
          question={{ questionId: question.questionId, status: 'open', choices: question.choices, other: question.other }}
          onAnswer={(choice) => answer(choice, false)}
          onOther={() => setOwn((was) => (was === undefined ? '' : undefined))}
        />
      )}
      {open && unavailable === undefined && !waiting && own !== undefined && (
        <form
          className="group-question-own"
          onSubmit={(event) => {
            event.preventDefault()
            if (own.trim()) void answer(own.trim(), true)
          }}
        >
          <textarea
            ref={field}
            className="bot-card-input"
            rows={1}
            maxLength={MAX_GROUP_ANSWER_CHARS}
            value={own}
            disabled={sending}
            aria-label="Your answer"
            placeholder="Your answer"
            onChange={(event) => setOwn(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setOwn(undefined)
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
              event.preventDefault()
              event.currentTarget.form?.requestSubmit()
            }}
          />
          <div className="bot-ask-buttons">
            <button type="submit" className={own.trim() ? 'is-primary' : undefined} disabled={!own.trim() || sending}>Send</button>
          </div>
        </form>
      )}
      {status && <p className="bot-question-settled" role="status">{status}</p>}
    </section>
  )
}
