import { useLayoutEffect, useRef, useState } from 'react'
import type { BotChatQuestion } from '../../../shared/bots/personal/chat'
import type { BotCardAnswer, BotQuestionChoice } from '../../../shared/bots/personal/questions'
import { ArrowUp } from '../../lib/icons'
import { botGroupTime } from './messageGroups'

/** The owner's answer to a question, not sent yet: the button they picked on a card, and their own words, which come first. */
interface Unsent { choice?: string; text: string }
/** What the owner picked or typed and has not sent, by question (a card: for each of its questions): it is there again after another card or another chat. */
const unsent = new Map<string, Unsent[]>()

function useUnsent(id: string, count: number) {
  const [answers, setAnswers] = useState<Unsent[]>(() => unsent.get(id) ?? Array.from({ length: count }, () => ({ text: '' })))
  const change = (index: number, next: Partial<Unsent>) => {
    const changed = answers.map((entry, at) => (at === index ? { ...entry, ...next } : entry))
    unsent.set(id, changed)
    setAnswers(changed)
  }
  return { answers, change, sent: () => unsent.delete(id) }
}

/**
 * An open question's answers, as the chat's needs-you slot shows them (issue #1123, docs/plans/bot-one-person.md): one
 * button per answer (its detail on a second line), and in the same row a field for the owner's own words. A tap, or Enter
 * in the field, answers this question alone. A thread's card of several questions is answered together with one Send. One
 * the bot goes with a default on says what and when. The chat's history never draws these: once settled, questions leave
 * a quiet line under their bubble (`settledQuestionLines`).
 */
export function BotQuestionReplies({ question, onAnswer, onSendCard }: {
  question: BotChatQuestion
  /** Sends the tap or the words; true once they went through. */
  onAnswer(answer: BotCardAnswer): Promise<boolean>
  /** Sends a card's answers together, one per question in its order; true once they went through. */
  onSendCard?(answers: BotCardAnswer[]): Promise<boolean>
}) {
  if (question.status !== 'open') return null
  const card = question.thread?.card
  if (!card) return <OneQuestion question={question} onAnswer={onAnswer} />
  return onSendCard ? <BotCardReplies id={question.questionId} card={card} onSend={onSendCard} /> : null
}

function OneQuestion({ question, onAnswer }: { question: BotChatQuestion; onAnswer(answer: BotCardAnswer): Promise<boolean> }) {
  const { answers, change, sent } = useUnsent(question.questionId, 1)
  const [sending, setSending] = useState<BotCardAnswer | undefined>()
  const { text } = answers[0]!
  const send = async (answer: BotCardAnswer) => {
    if (sending) return
    setSending(answer)
    try {
      // One that went through leaves the row off until the question comes back answered.
      if (await onAnswer(answer)) sent()
      else setSending(undefined)
    } catch {
      setSending(undefined)
    }
  }
  const goesAt = question.default && question.defaultAt ? botGroupTime(question.defaultAt) : ''
  return <div className={`bot-ask-replies bot-question-replies${question.choices.some((choice) => choice.detail) ? ' has-details' : ''}`}>
    <ListedOptions options={question.thread?.options} />
    <AnswerRow choices={question.choices} picked={sending && 'choice' in sending ? sending.choice : undefined} words={question.other ? text : undefined}
      label={`Your answer${question.words ? `: ${question.words}` : ''}`} sending={sending !== undefined}
      onPick={(choice) => void send({ choice })} onWords={(next) => change(0, { text: next })} onSend={() => { if (text.trim()) void send({ text }) }} sends />
    {goesAt && <p className="bot-question-settled">{`Goes with ${question.default} at ${goesAt} if you don't answer`}</p>}
  </div>
}

/** A thread's options that can't be buttons, each label exactly as written: plain text, never Markdown, every space and line break kept. */
function ListedOptions({ options }: { options?: string[] }) {
  return options ? <ol className="bot-question-options" aria-label="Options">
    {options.map((label, index) => <li key={index} style={{ whiteSpace: 'pre-wrap' }}>{label}</li>)}
  </ol> : null
}

/**
 * One question's row: its buttons, and the field for the owner's own words (`words`; undefined when it takes none). While
 * the field has text it has the whole row, and Escape empties it, which brings the buttons back. Enter sends, and so does
 * the field's own button when it `sends` by itself (on a card, one Send is for all).
 */
function AnswerRow({ choices, picked, words, label, sending, onPick, onWords, onSend, sends }: {
  choices: readonly BotQuestionChoice[]
  picked?: string
  words?: string
  label: string
  sending: boolean
  onPick(choice: string): void
  onWords(text: string): void
  onSend(): void
  sends?: true
}) {
  const field = useRef<HTMLTextAreaElement>(null)
  // Answered while the owner was in the field: the focus goes on to the next question of the same message, else to the message box.
  useLayoutEffect(() => {
    const own = field.current
    const item = own?.closest('.bot-needs-you-question')
    return () => {
      if (!own || document.activeElement !== own) return
      window.requestAnimationFrame(() => {
        const next = item?.isConnected ? item.querySelector<HTMLTextAreaElement>('.bot-answer textarea') : null
        ;(next ?? document.querySelector<HTMLTextAreaElement>('.bot-input-area .composer-input'))?.focus()
      })
    }
  }, [])
  return <div className="bot-ask-buttons" role="group" aria-label="Answers">
    {!words && choices.map((choice) => (
      <button key={choice.label} type="button" disabled={sending} aria-pressed={picked === choice.label || (sends ? undefined : false)} title={choice.detail} onClick={() => onPick(choice.label)}>
        <span className="bot-question-label">{choice.label}</span>
        {choice.detail && <span className="bot-question-detail">{choice.detail}</span>}
      </button>
    ))}
    {words !== undefined && <div className={`bot-answer${words ? ' has-words' : ''}`}>
      <textarea ref={field} rows={1} value={words} readOnly={sending} aria-label={label} placeholder={choices.length ? 'Other…' : 'Reply…'}
        onChange={(event) => onWords(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            onSend()
          } else if (event.key === 'Escape' && words && !sending) {
            event.preventDefault()
            event.stopPropagation()
            onWords('')
          }
        }} />
      {words && sends && <button type="button" className="bot-answer-send" aria-label="Send" title="Send" disabled={sending || !words.trim()}
        onClick={() => { field.current?.focus(); onSend() }}><ArrowUp size={14} aria-hidden /></button>}
    </div>}
  </div>
}

/**
 * A card of a thread's questions (docs/plans/owner-answer-relay.md, "Several questions in one card"), under the words
 * that number them: per question its number and its row (a tap picks a button, and picks it again to clear it), then one
 * Send, on once every question has an answer. Nothing goes until then; the words go exactly as typed.
 */
function BotCardReplies({ id, card, onSend }: {
  id: string
  card: NonNullable<NonNullable<BotChatQuestion['thread']>['card']>
  onSend(answers: BotCardAnswer[]): Promise<boolean>
}) {
  const { answers, change, sent } = useUnsent(id, card.length)
  const [sending, setSending] = useState(false)
  const given = answers.map(({ choice, text }): BotCardAnswer | undefined => (text ? (text.trim() ? { text } : undefined) : choice !== undefined ? { choice } : undefined))
  const complete = given.every((answer) => answer !== undefined)
  const send = async () => {
    if (!complete || sending) return
    setSending(true)
    try {
      // Sent: the card stays off until the question comes back answered.
      if (await onSend(given as BotCardAnswer[])) sent()
      else setSending(false)
    } catch {
      setSending(false)
    }
  }
  return <div className="bot-ask-replies bot-question-replies bot-card-replies">
    {card.map((part, index) => {
      const { choice: picked, text } = answers[index]!
      return <div key={index} className="bot-card-question" role="group" aria-label={`Question ${index + 1}`}>
        <span className="bot-card-number" aria-hidden>{index + 1}</span>
        <div className="bot-card-answers">
          <ListedOptions options={part.options} />
          <AnswerRow choices={part.choices.map((label) => ({ label }))} picked={picked} words={text} label={`Your answer to question ${index + 1}`} sending={sending}
            onPick={(choice) => change(index, { choice: picked === choice ? undefined : choice })} onWords={(next) => change(index, { text: next })} onSend={() => void send()} />
        </div>
      </div>
    })}
    <div className="bot-ask-buttons bot-card-send">
      <button type="button" className={complete ? 'is-primary' : undefined} disabled={!complete || sending} onClick={() => void send()}>Send</button>
    </div>
  </div>
}
