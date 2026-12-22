import { useEffect, useRef, useState } from 'react'
import {
  MAX_GROUP_ANSWER_CHARS,
  readGroupAnswer,
  readGroupQuestion,
  readGroupSettlement,
  type GroupAnswer,
  type GroupQuestion
} from '../../../shared/groupQuestions'
import type { GroupPage } from '../../../shared/groups'
import { BotQuestionReplies } from '../bots/BotQuestionReplies'

type Message = GroupPage['messages'][number]
/** What the channel says of its bots' questions, by the message that asks. Only the bot that asked settles its question. */
export type GroupQuestions = {
  /** What the bot says became of each: whose answer counted, or that none did. */
  settled: ReadonlyMap<string, string>
  /** The messages that say so, which their question shows instead. */
  told: ReadonlySet<string>
  /** The message of each person's last answer to a question (`answerKey`). */
  answers: ReadonlyMap<string, string>
}
export const answerKey = (memberId: string, askedIn: string) => `${memberId}:${askedIn}`

/** `mentionsOf`: whom a message mentions, or nothing while that is not known. */
export function groupQuestionsOf(messages: readonly Message[], mentionsOf: (message: Message) => readonly string[] | undefined = (m) => m.mentions): GroupQuestions {
  const settled = new Map<string, string>()
  const told = new Set<string>()
  const answers = new Map<string, string>()
  /** The last message in which each bot asked these words: a bot that lost what it asked may ask them again. */
  const askedIn = new Map<string, Map<string, string>>()
  for (const message of messages) {
    const { botId, memberId, messageId, text } = message
    if (botId) {
      const question = readGroupQuestion(text)?.question.question
      if (question) {
        const earlier = askedIn.get(question)?.get(botId)
        // An answer would go to the later one.
        if (earlier && !settled.has(earlier)) settled.set(earlier, 'Asked again below.')
        askedIn.set(question, new Map(askedIn.get(question)).set(botId, messageId))
      }
      const settlement = readGroupSettlement(text)
      const asks = settlement && askedIn.get(settlement.question)?.get(botId)
      if (!asks) continue
      told.add(messageId)
      if (!settled.has(asks)) settled.set(asks, settlement.words)
    } else {
      const answer = readGroupAnswer(text)
      const asks = answer && askedIn.get(answer.question)
      if (!asks) continue
      const mentions = mentionsOf(message)
      // Not known whom it mentions: only one bot asked that, or it is not said.
      for (const [bot, asked] of asks) if (mentions ? mentions.includes(bot) : asks.size === 1) answers.set(answerKey(memberId, asked), messageId)
    }
  }
  return { settled, told, answers }
}

/** How long an answer waits for the bot before the buttons come back: it may be off, busy, or not take this person's. */
const CONFIRM_MS = 20_000

/**
 * A bot's question in a Group channel, in the bot's own message: the answers a bot chat offers, for everyone there.
 * The computer the bot runs on decides whose answer counts; until its word is in the channel nothing here says so.
 */
export function GroupQuestionCard({ question, botName, settlement, mine, unavailable, onAnswer }: {
  question: GroupQuestion
  botName: string
  /** The bot's word on whose answer counted, or that none did. */
  settlement?: string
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

  const answer = async (words: string) => {
    if (sending) return false
    setSending(true)
    setFailed(false)
    const messageId = await onAnswer({ question: question.question, answer: words }).catch(() => undefined)
    setSending(false)
    if (messageId) {
      setSent(messageId)
      setOwn(undefined)
    } else setFailed(true)
    return messageId !== undefined
  }
  const status = settlement
    ? settlement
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
          question={{ questionId: question.question, status: 'open', choices: question.choices, other: question.other }}
          onAnswer={(choice) => answer(choice)}
          onOther={() => setOwn((was) => (was === undefined ? '' : undefined))}
        />
      )}
      {open && unavailable === undefined && !waiting && own !== undefined && (
        <form
          className="group-question-own"
          onSubmit={(event) => {
            event.preventDefault()
            if (own.trim()) void answer(own.trim())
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
