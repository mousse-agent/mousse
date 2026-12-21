import { useRef, useState } from 'react'
import type { BotChatQuestion } from '../../../shared/bots/personal/chat'
import type { BotCardAnswer } from '../../../shared/bots/personal/questions'
import { botGroupTime } from './messageGroups'

/**
 * A bot's question as a messenger's quick replies under its bubble (issue #1123), in the ask's look (`BotAskReplies`):
 * one button per answer (its detail on a second line), and "Other…", which puts the question above the composer to
 * answer in the owner's own words. A tap is the owner's reply; once the question is answered the chat shows a quiet line
 * instead (botChatShape.ts). A question the owner moved past keeps its buttons, quieter: a tap still answers it. One
 * the owner answered in the chat (the chat passed it on to the work that asked) or that is no longer needed (the work
 * that asked ended) says so in a quiet line under it. One the bot goes with a default on says what and when; once it
 * went with it, it says so and keeps its buttons, quieter, for a late answer. A nudge (Mousse's reminder of the
 * question) takes the buttons over while the question waits, so they are only ever under the latest row that carries it,
 * and shows nothing after: the question's own bubble says how it went. A reply that asks several questions shows each
 * one's replies under its number (`number`), as the reply's words number them.
 */
export function BotQuestionReplies({ question, number, onAnswer, onOther, onSendCard }: {
  question: BotChatQuestion
  /** Its place among the questions one reply asked, numbered as the reply's words number them; absent for one. */
  number?: number
  /** Sends the tap; true once it went through. */
  onAnswer(choice: string): Promise<boolean>
  onOther(): void
  /** Sends a card's answers together, one per question in its order; true once they went through. */
  onSendCard?(answers: BotCardAnswer[]): Promise<boolean>
}) {
  const [sending, setSending] = useState<string | undefined>()
  const replies = (() => {
    const waiting = question.status === 'open' || question.status === 'moved_on'
    // A nudge says nothing once the question is settled; while it waits, only the latest row carrying it has the buttons.
    if (question.nudge && !waiting) return null
    if (question.nudged && waiting) return null
    if (question.status === 'answered' && question.by === 'chat')
      return <p className="bot-question-settled">{question.answer ? `Answered in chat: ${question.answer}` : 'Answered in chat'}</p>
    if (question.status === 'withdrawn') return <p className="bot-question-settled">No longer needed</p>
    const card = question.thread?.card
    if (card) return waiting && onSendCard ? <BotCardReplies card={card} status={question.status} onSend={onSendCard} /> : null
    const defaulted = question.status === 'defaulted'
    const went = defaulted ? (question.answer ? `went with ${question.answer}` : 'went ahead') : ''
    if (defaulted && question.late) return <p className="bot-question-settled">{`${went.charAt(0).toUpperCase()}${went.slice(1)} · you said ${question.late}`}</p>
    if (!waiting && !defaulted) return null
    const tap = async (choice: string) => {
      if (sending !== undefined) return
      setSending(choice)
      try {
        // A tap that went through leaves the buttons off until the question comes back answered.
        if (!(await onAnswer(choice))) setSending(undefined)
      } catch {
        setSending(undefined)
      }
    }
    const detailed = question.choices.some((choice) => choice.detail)
    const goesAt = question.status === 'open' && question.default && question.defaultAt ? botGroupTime(question.defaultAt) : ''
    const thread = question.thread
    return <div className={`bot-ask-replies bot-question-replies${detailed ? ' has-details' : ''}`} data-status={question.status}>
      {/* The thread's options that can't be buttons, each label exactly as written: plain text, never Markdown, every
          space and line break kept. */}
      {thread?.options && <ol className="bot-question-options" aria-label="Options">
        {thread.options.map((label, index) => <li key={index} style={{ whiteSpace: 'pre-wrap' }}>{label}</li>)}
      </ol>}
      {defaulted && <p className="bot-question-settled">{`No answer · ${went}`}</p>}
      <div className="bot-ask-buttons" role="group" aria-label="Answers">
        {question.choices.map((choice) => (
          <button key={choice.label} type="button" disabled={sending !== undefined} aria-pressed={sending === choice.label || undefined}
            title={choice.detail} onClick={() => void tap(choice.label)}>
            <span className="bot-question-label">{choice.label}</span>
            {choice.detail && <span className="bot-question-detail">{choice.detail}</span>}
          </button>
        ))}
        {question.other && <button type="button" className="bot-question-other" disabled={sending !== undefined} onClick={onOther}>{question.choices.length ? 'Other…' : 'Reply…'}</button>}
      </div>
      {goesAt && <p className="bot-question-settled">{`Goes with ${question.default} at ${goesAt} if you don't answer`}</p>}
    </div>
  })()
  // One of several a reply asked: under its number, as a card's questions are.
  if (number === undefined || !replies) return replies
  return <div className="bot-card-question" role="group" aria-label={`Question ${number}`}>
    <span className="bot-card-number" aria-hidden>{number}</span>
    <div className="bot-card-answers">{replies}</div>
  </div>
}

/** What the owner has picked for one question of a card: one of its buttons, or their own words (`writing`). */
interface CardPick { choice?: string; writing?: boolean; text: string }

/**
 * A card of a thread's questions (docs/plans/owner-answer-relay.md, "Several questions in one card"), under the bubble
 * whose words number them: per question its number, its buttons (a tap picks one, and picks it again to clear it) or its
 * options as plain text, and "Other…" for the owner's own words; then one Send, on once every question has an answer.
 * Nothing goes until Send; the words go exactly as typed.
 */
function BotCardReplies({ card, status, onSend }: {
  card: NonNullable<NonNullable<BotChatQuestion['thread']>['card']>
  status: BotChatQuestion['status']
  onSend(answers: BotCardAnswer[]): Promise<boolean>
}) {
  // A question with no buttons is answered in words from the start.
  const [picks, setPicks] = useState<CardPick[]>(() => card.map((part) => ({ text: '', ...(part.choices.length ? {} : { writing: true }) })))
  const [sending, setSending] = useState(false)
  const fields = useRef<Array<HTMLTextAreaElement | null>>([])
  const pick = (index: number, next: Omit<CardPick, 'text'>) => setPicks((all) => all.map((entry, at) => (at === index ? { text: entry.text, ...next } : entry)))
  const answers = picks.map((entry): BotCardAnswer | undefined => (entry.writing ? (entry.text.trim() ? { text: entry.text } : undefined) : entry.choice !== undefined ? { choice: entry.choice } : undefined))
  const complete = answers.every((answer) => answer !== undefined)
  const send = async () => {
    if (!complete || sending) return
    setSending(true)
    try {
      // Sent: the card stays off until the question comes back answered.
      if (!(await onSend(answers as BotCardAnswer[]))) setSending(false)
    } catch {
      setSending(false)
    }
  }
  return <div className="bot-ask-replies bot-question-replies bot-card-replies" data-status={status}>
    {card.map((part, index) => {
      const entry = picks[index]!
      return <div key={index} className="bot-card-question" role="group" aria-label={`Question ${index + 1}`}>
        <span className="bot-card-number" aria-hidden>{index + 1}</span>
        <div className="bot-card-answers">
          {/* Options that can't be buttons, each label exactly as written: plain text, every space and line break kept. */}
          {part.options && <ol className="bot-question-options" aria-label="Options">
            {part.options.map((label, at) => <li key={at} style={{ whiteSpace: 'pre-wrap' }}>{label}</li>)}
          </ol>}
          {part.choices.length > 0 && <div className="bot-ask-buttons" role="group" aria-label="Answers">
            {part.choices.map((label) => (
              <button key={label} type="button" disabled={sending} aria-pressed={entry.choice === label}
                onClick={() => pick(index, entry.choice === label ? {} : { choice: label })}>
                <span className="bot-question-label">{label}</span>
              </button>
            ))}
            <button type="button" className="bot-question-other" disabled={sending} aria-pressed={Boolean(entry.writing)}
              onClick={() => {
                pick(index, entry.writing ? {} : { writing: true })
                if (!entry.writing) requestAnimationFrame(() => fields.current[index]?.focus())
              }}>Other…</button>
          </div>}
          {entry.writing && <textarea ref={(node) => { fields.current[index] = node }} className="bot-card-input" rows={1} value={entry.text} disabled={sending}
            aria-label={`Your answer to question ${index + 1}`} placeholder="Your answer"
            onChange={(event) => { const text = event.target.value; setPicks((all) => all.map((item, at) => (at === index ? { ...item, text } : item))) }}
            onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void send() } }} />}
        </div>
      </div>
    })}
    <div className="bot-ask-buttons bot-card-send">
      <button type="button" className={complete ? 'is-primary' : undefined} disabled={!complete || sending} onClick={() => void send()}>Send</button>
    </div>
  </div>
}
