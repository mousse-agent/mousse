import { useEffect, useImperativeHandle, useRef, useState, type KeyboardEvent, type Ref } from 'react'
import { Check, Globe, IconMessageCircleQuestion, Workflow } from '../lib/icons'
import { ALWAYS_OPTION_NOTE } from '../../shared/permissionKeys'
import { ReadAloudButton } from '../readAloud/ReadAloudButton'
import type {
  ChatImageAttachment,
  PendingApprovalInfo,
  PendingUserQuestions,
  QuestionAnswerOutcome,
  UserQuestion,
  UserQuestionAnswers,
  UserQuestionAttachments
} from '../../shared/types'

interface ComposerQuestionModalProps {
  pending: PendingUserQuestions
  /** `attachments`: the images sent from the composer with the answers, by question id. */
  onSubmit: (answers: UserQuestionAnswers, attachments: UserQuestionAttachments) => void
  onDismiss: () => void
  /** Shows the browser tab a request for a step there is about (`UserQuestion.browser`). */
  onOpenTab?: (tabId: string) => void
  /** Skips the questions and sends the composer's message to the thread as usual; shown when the composer has one. */
  onSkipAndSend?: () => void
  /** Filled with the handle the composer uses to answer the shown question. */
  handleRef?: Ref<QuestionCardHandle | null>
  /** Whether a message from the composer would answer the last open question (and so submit), each time that changes. */
  onComposerSubmitsChange?: (submits: boolean) => void
  /** The answers are on their way: Submit waits. */
  sending?: boolean
  /** Why the last answers did not go through, still being sent (`status`) or failed (`alert`); the questions still wait. */
  error?: { text: string; tone: 'status' | 'alert' } | null
}

/** How long a picked single choice stays visible before the next question slides in. */
export const AUTO_ADVANCE_MS = 250

export function isQuestionAnswered(
  question: UserQuestion,
  answer: string | string[] | undefined,
  custom: string | undefined,
  /** Images sent from the composer: an answer on their own. */
  images?: number
): boolean {
  // Only text typed for this question: a question named `constructor` must not read an inherited value.
  if (typeof custom === 'string' && custom.trim().length > 0) return true
  if (images) return true
  if (question.allowMultiple) {
    return Array.isArray(answer) && answer.length > 0
  }
  return typeof answer === 'string' && answer.trim().length > 0
}

/** Merge option selections with per-question custom answers into submit payload. */
export function resolveQuestionAnswers(
  questions: UserQuestion[],
  answers: UserQuestionAnswers,
  customs: Record<string, string>
): UserQuestionAnswers {
  const resolved: UserQuestionAnswers = {}
  for (const question of questions) {
    const typed = Object.hasOwn(customs, question.id) ? customs[question.id] : undefined
    const custom = (typeof typed === 'string' ? typed : '').trim()
    if (question.allowMultiple) {
      const selected = Array.isArray(answers[question.id]) ? [...answers[question.id]] : []
      if (custom) selected.push(custom)
      resolved[question.id] = selected
    } else {
      resolved[question.id] = custom || (typeof answers[question.id] === 'string' ? answers[question.id] : '')
    }
  }
  return resolved
}

/** The composer's hint while an approval request waits: a message never answers it, and waits for the answer. */
export const APPROVAL_COMPOSER_PLACEHOLDER = 'A message waits until you answer'

/** The composer's hint while the agent's questions are open above it. */
export const QUESTION_COMPOSER_PLACEHOLDER = 'Or reply in your own words'

/**
 * What sending from the composer does while questions are open: the message, with any images and files attached,
 * answers the question the card shows, and submits all the answers when that was the last one without an answer.
 * Skipping the questions to send it as an ordinary message is the card's own "Skip questions and send".
 */
export function questionComposerSendLabel(submits: boolean): string {
  return submits ? 'Answer and submit' : 'Answer this question'
}

/** The images a question was answered with: its own entry only, as a question may be named `constructor`. */
export function imagesFor(attachments: UserQuestionAttachments, questionId: string): ChatImageAttachment[] {
  const own = Object.hasOwn(attachments, questionId) ? attachments[questionId] : undefined
  return Array.isArray(own) ? own : []
}

/** The text typed for a question, from its own entry only. */
function typedFor(customs: Record<string, string>, questionId: string): string {
  const own = Object.hasOwn(customs, questionId) ? customs[questionId] : undefined
  return typeof own === 'string' ? own : ''
}

/** The card's button that skips the questions and sends the composer's message as usual. */
export const SKIP_QUESTIONS_AND_SEND_LABEL = 'Skip questions and send'

/** The same button under a question asked without waiting. */
export const SEND_AS_MESSAGE_LABEL = 'Send as a message'

/** Under a question the agent asked without waiting: answering is not urgent, and the agent is not stuck. */
export const KEEPS_WORKING_NOTE = 'The agent keeps working while you decide.'

/**
 * The card's state after a message from the composer answers the question at `step`, as if typed into its "Other…"
 * field. Images sent with it are that question's own and replace the ones an earlier message gave it.
 */
export function answerWithMessage(
  questions: UserQuestion[],
  step: number,
  answers: UserQuestionAnswers,
  customs: Record<string, string>,
  message: string,
  attachments: UserQuestionAttachments = {},
  images: ChatImageAttachment[] = []
): { answers: UserQuestionAnswers; customs: Record<string, string>; attachments: UserQuestionAttachments; complete: boolean } {
  const question = questions[step]
  if (!question) return { answers, customs, attachments, complete: false }
  const nextCustoms = { ...customs, [question.id]: message }
  // No prototype, so an id such as `__proto__` is an ordinary key.
  const nextAttachments: UserQuestionAttachments = Object.assign(Object.create(null) as UserQuestionAttachments, attachments)
  if (images.length) nextAttachments[question.id] = images
  else delete nextAttachments[question.id]
  // Single choice: the typed answer replaces a picked option, as "Other…" does. Several: it joins the picks.
  const nextAnswers = question.allowMultiple ? answers : { ...answers, [question.id]: '' }
  const complete = questions.every((each) =>
    isQuestionAnswered(each, nextAnswers[each.id], nextCustoms[each.id], imagesFor(nextAttachments, each.id).length))
  return { answers: nextAnswers, customs: nextCustoms, attachments: nextAttachments, complete }
}

/** Lets the composer answer the question the card shows. */
export interface QuestionCardHandle {
  /**
   * Answers the shown question with `message` and the images sent with it. When every question then has an
   * answer, returns all of them, with each question's images, for the caller to submit; otherwise the card moves
   * on to the next unanswered question and returns null.
   */
  answerWithMessage: (message: string, images?: ChatImageAttachment[]) => { answers: UserQuestionAnswers; attachments: UserQuestionAttachments } | null
}

/** What a loser of an answer race is told; null when the answer was taken (or there is nothing to say). */
export function describeAnswerOutcome(outcome: QuestionAnswerOutcome | undefined): string | null {
  if (!outcome || outcome.ok) return null
  if (outcome.reason === 'already_answered') {
    const decided = outcome.decision === 'allow' ? 'approved' : outcome.decision === 'reject' ? 'denied' : 'decided'
    const by = outcome.answeredBy
    const via = by?.kind === 'agent' ? 'an agent' : by?.via === 'cli' ? 'the CLI' : by?.via === 'bridge' ? 'a remote device' : by?.via === 'gui' ? 'the app' : 'another client'
    return `Already answered: ${decided} from ${via}.`
  }
  if (outcome.reason === 'cancelled') return 'This approval request was closed before it was answered.'
  if (outcome.reason === 'expired') return 'This request is no longer waiting. It was answered elsewhere or has expired.'
  if (outcome.reason === 'not_sent' && outcome.retrying) return `Not sent yet${outcome.message ? `: ${withoutStop(outcome.message)}` : ''}. Mousse keeps trying and sends it once.`
  if (outcome.reason === 'not_sent' || outcome.reason === 'failed') return `Couldn’t send your answer${outcome.message ? `: ${withoutStop(outcome.message)}` : ''}. Try again.`
  return null
}

/** How a card shows an answer that did not go through: calm while it is still being sent, as an error once it failed. */
export function answerNoticeTone(outcome: QuestionAnswerOutcome): 'status' | 'alert' {
  return outcome.reason === 'not_sent' && outcome.retrying ? 'status' : 'alert'
}

/** Whether the request still waits after this outcome: the answer did not reach it, so it can be answered again. */
export function answerStillWaits(outcome: QuestionAnswerOutcome | undefined): boolean {
  return !!outcome && !outcome.ok && (outcome.reason === 'not_sent' || outcome.reason === 'failed')
}

/** The first sentence of an error, without its stop: "animatrix-k is busy" of "animatrix-k is busy. Try again in a moment." */
const withoutStop = (text: string): string => (text.trim().split(/(?<=[.!?])\s+/)[0] ?? '').replace(/[.!?]+$/, '')

/** The lines under a saved approval request's prompt: why it asks, and what answering it does after a restart. */
export function approvalNotes(approval: PendingApprovalInfo): string[] {
  const notes: string[] = []
  if (approval.reason) notes.push(approval.reason)
  if (approval.answerPath === 'continue') {
    const tools = approval.uncertainTools?.length ? approval.uncertainTools.join(', ') : 'a tool'
    notes.push(approval.uncertain
      ? `The agent's process ended; ${tools} may already have run. Approve or deny to continue the thread.`
      : "The agent's process ended. Approve or deny to continue the thread.")
    if (approval.total && approval.total > 1) notes.push(`${approval.answered ?? 0} of ${approval.total} answered. The thread continues once all are.`)
    notes.push('A message you send waits until these are answered.')
  }
  return notes
}

/**
 * Whether answering grants or refuses something (an approval request, or any option that means allow or reject): then
 * the theme pauses while it shows, so it cannot relabel the choices. A plain question from the agent keeps the theme.
 */
export function grantsAccess(pending: PendingUserQuestions): boolean {
  return Boolean(pending.approval) || pending.questions.some((question) => question.workflow === 'allow' || question.options.some((option) => option.decision !== undefined))
}

/** What Read aloud says for a question: the question, then each of its choices. */
export function questionSpeechText(question: UserQuestion): string {
  return [question.prompt.trim(), ...question.options.map((option) => `- ${option.label}`)].join('\n\n')
}

/** The dialog's label: "Question", or how many there are ("3 questions"). The dots show the position. */
export function questionDialogLabel(total: number): string {
  return total > 1 ? `${total} questions` : 'Question'
}

/** The label of a request for a step in the browser. */
export const BROWSER_STEP_LABEL = 'Your turn in the browser'

/** The label of a workflow's step that waits for the person (`UserQuestion.workflow`). */
export const WORKFLOW_STEP_LABEL = 'A workflow waits for you'

/**
 * Where to go after a question is answered: the next unanswered one after `from`, else the first
 * unanswered one before it, else the last question (where Submit is).
 */
export function nextUnansweredStep(answered: boolean[], from: number): number {
  for (let index = from + 1; index < answered.length; index++) if (!answered[index]) return index
  for (let index = 0; index < from; index++) if (!answered[index]) return index
  return Math.max(answered.length - 1, 0)
}

function initAnswers(questions: UserQuestion[]): UserQuestionAnswers {
  const initial: UserQuestionAnswers = {}
  for (const question of questions) {
    initial[question.id] = question.allowMultiple ? [] : ''
  }
  return initial
}

/** A free-text answer offered as the last row: "Other…" until chosen, then a text field. */
export interface QuestionOtherChoice {
  open: boolean
  /** The only way to answer: open from the start, so it takes no focus from the composer. */
  only?: boolean
  value: string
  onOpen: () => void
  onClose: () => void
  onChange: (value: string) => void
  onEnter: () => void
}

/**
 * The choices of one question: full-width rows with a radio (one answer) or a checkbox (several);
 * a filled row and indicator mark what is selected. One Tab stop: arrow keys move between rows,
 * Enter or Space picks, Tab goes on to the footer.
 */
export function QuestionOptionList({ options, value, allowMultiple, onToggle, other, label }: {
  options: UserQuestion['options']
  value: string | string[] | undefined
  allowMultiple?: boolean
  onToggle: (optionId: string) => void
  other?: QuestionOtherChoice
  label?: string
}) {
  const isSelected = (optionId: string) =>
    allowMultiple ? Array.isArray(value) && value.includes(optionId) : value === optionId
  const count = options.length + (other ? 1 : 0)
  const firstSelected = other?.open && !allowMultiple
    ? options.length
    : options.findIndex((option) => isSelected(option.id))
  const [rover, setRover] = useState(firstSelected >= 0 ? firstSelected : 0)
  const tabStop = Math.min(rover, Math.max(count - 1, 0))
  const role = allowMultiple ? 'checkbox' : 'radio'

  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (!step) return
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('.composer-question-choice'))
    const at = rows.indexOf(document.activeElement as HTMLElement)
    if (at < 0) return
    event.preventDefault()
    rows[(at + step + rows.length) % rows.length]?.focus()
  }

  return (
    <div
      className="composer-question-options"
      role={allowMultiple ? 'group' : 'radiogroup'}
      aria-label={label}
      onKeyDown={moveFocus}
    >
      {options.map((option, index) => {
        const selected = isSelected(option.id)
        return (
          <button
            key={option.id}
            type="button"
            role={role}
            aria-checked={selected}
            tabIndex={index === tabStop ? 0 : -1}
            className={`composer-question-option composer-question-choice${selected ? ' selected' : ''}`}
            onFocus={() => setRover(index)}
            onClick={() => onToggle(option.id)}
          >
            <QuestionIndicator kind={role} checked={selected} />
            <span className="composer-question-option-label">{option.label}</span>
          </button>
        )
      })}
      {other && (other.open ? (
        <div className="composer-question-option composer-question-other selected">
          <span
            className="composer-question-other-toggle"
            role={role}
            aria-checked="true"
            aria-label="Other"
            onClick={allowMultiple ? other.onClose : undefined}
          >
            <QuestionIndicator kind={role} checked />
          </span>
          <input
            type="text"
            autoFocus={!other.only}
            value={other.value}
            tabIndex={tabStop === options.length ? 0 : -1}
            className="composer-question-other-input composer-question-choice"
            aria-label="Other answer"
            placeholder="Type your answer"
            onFocus={() => setRover(options.length)}
            onChange={(event) => other.onChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                other.onEnter()
              }
            }}
          />
        </div>
      ) : (
        <button
          type="button"
          role={role}
          aria-checked={false}
          tabIndex={tabStop === options.length ? 0 : -1}
          className="composer-question-option composer-question-choice"
          onFocus={() => setRover(options.length)}
          onClick={other.onOpen}
        >
          <QuestionIndicator kind={role} checked={false} />
          <span className="composer-question-option-label">Other…</span>
        </button>
      ))}
    </div>
  )
}

function QuestionIndicator({ kind, checked }: { kind: 'radio' | 'checkbox'; checked: boolean }) {
  return (
    <span className={`composer-question-indicator is-${kind}${checked ? ' is-checked' : ''}`} aria-hidden="true">
      {kind === 'checkbox' && checked && <Check size={11} strokeWidth={2.6} />}
    </span>
  )
}

export function ComposerQuestionModal({ pending, onSubmit, onDismiss, onOpenTab, onSkipAndSend, handleRef, onComposerSubmitsChange, sending = false, error = null }: ComposerQuestionModalProps) {
  const total = pending.questions.length
  const [step, setStep] = useState(0)
  // Which way the current question slid in: 1 from the right, -1 from the left, 0 not at all.
  const [direction, setDirection] = useState(0)
  const [answers, setAnswers] = useState<UserQuestionAnswers>(() => initAnswers(pending.questions))
  const [customs, setCustoms] = useState<Record<string, string>>({})
  // Images sent from the composer, by the question each answers.
  const [attachments, setAttachments] = useState<UserQuestionAttachments>({})
  const [otherOpen, setOtherOpen] = useState<Record<string, boolean>>({})
  const rootRef = useRef<HTMLDivElement>(null)
  const advanceTimer = useRef<number | undefined>(undefined)
  // Where focus goes after moving between questions: the new question's choices, or its dot.
  const moved = useRef<'choices' | 'dot' | null>(null)

  const cancelAdvance = () => {
    if (advanceTimer.current !== undefined) window.clearTimeout(advanceTimer.current)
    advanceTimer.current = undefined
  }

  // Fresh request -> reset wizard state (initializer alone only runs on mount).
  useEffect(() => {
    cancelAdvance()
    setStep(0)
    setDirection(0)
    setAnswers(initAnswers(pending.questions))
    setCustoms({})
    setAttachments({})
    setOtherOpen({})
  }, [pending.requestId])

  useEffect(() => cancelAdvance, [])

  const clampedStep = Math.min(step, Math.max(total - 1, 0))

  // A message from the composer answers the shown question, as its "Other…" text, then the card moves
  // on to the next unanswered question; focus stays in the composer for the next answer.
  useImperativeHandle(handleRef, () => ({
    answerWithMessage: (message: string, images: ChatImageAttachment[] = []) => {
      cancelAdvance()
      const next = answerWithMessage(pending.questions, clampedStep, answers, customs, message, attachments, images)
      const question = pending.questions[clampedStep]
      setAnswers(next.answers)
      setCustoms(next.customs)
      setAttachments(next.attachments)
      if (next.complete) return { answers: resolveQuestionAnswers(pending.questions, next.answers, next.customs), attachments: next.attachments }
      // Going back shows the message in that question's "Other…" field (it slides out now, so nothing takes focus).
      if (question && message.trim()) setOtherOpen((current) => ({ ...current, [question.id]: true }))
      const answeredNow = pending.questions.map((each) =>
        isQuestionAnswered(each, next.answers[each.id], typedFor(next.customs, each.id), imagesFor(next.attachments, each.id).length))
      const target = nextUnansweredStep(answeredNow, clampedStep)
      if (target !== clampedStep) {
        setDirection(target > clampedStep ? 1 : -1)
        setStep(target)
      }
      return null
    }
  }))

  // Whether the shown question is the only one left without an answer: then a message from the composer submits.
  const composerSubmits = pending.questions.every((question, index) =>
    index === clampedStep || isQuestionAnswered(question, answers[question.id], typedFor(customs, question.id), imagesFor(attachments, question.id).length))
  const onComposerSubmitsChangeRef = useRef(onComposerSubmitsChange)
  onComposerSubmitsChangeRef.current = onComposerSubmitsChange
  useEffect(() => {
    onComposerSubmitsChangeRef.current?.(composerSubmits)
  }, [composerSubmits])

  // After moving between questions, focus follows to the new question's choices.
  useEffect(() => {
    const target = moved.current
    if (!target) return
    moved.current = null
    const selector = target === 'dot' ? '.composer-question-dot.is-current' : '.composer-question-choice[tabindex="0"]'
    rootRef.current?.querySelector<HTMLElement>(selector)?.focus()
  }, [clampedStep])

  const active = pending.questions[clampedStep]
  if (!active) return null

  const answered = (question: UserQuestion, current = answers, currentCustoms = customs): boolean =>
    isQuestionAnswered(question, current[question.id], typedFor(currentCustoms, question.id), imagesFor(attachments, question.id).length)
  const isLast = clampedStep >= total - 1
  // An empty answer is never sent: Submit waits until every question has one.
  const allAnswered = pending.questions.every((question) => answered(question))

  const goTo = (index: number, focus: 'choices' | 'dot' = 'choices') => {
    cancelAdvance()
    const target = Math.max(0, Math.min(index, total - 1))
    if (target === clampedStep) return
    moved.current = focus
    setDirection(target > clampedStep ? 1 : -1)
    setStep(target)
  }

  const goToNextUnanswered = (current: UserQuestionAnswers, currentCustoms: Record<string, string>) => {
    goTo(nextUnansweredStep(pending.questions.map((question) => answered(question, current, currentCustoms)), clampedStep))
  }

  const submit = () => {
    if (!allAnswered || sending) return
    cancelAdvance()
    onSubmit(resolveQuestionAnswers(pending.questions, answers, customs), attachments)
  }

  const toggleOption = (question: UserQuestion, optionId: string) => {
    if (question.allowMultiple) {
      const existing = Array.isArray(answers[question.id]) ? [...answers[question.id]] : []
      const index = existing.indexOf(optionId)
      if (index >= 0) existing.splice(index, 1)
      else existing.push(optionId)
      setAnswers({ ...answers, [question.id]: existing })
      return
    }
    // Single choice: picking an option closes "Other", then the next question slides in.
    const nextAnswers = { ...answers, [question.id]: optionId }
    const nextCustoms = typedFor(customs, question.id) ? { ...customs, [question.id]: '' } : customs
    setAnswers(nextAnswers)
    setCustoms(nextCustoms)
    setOtherOpen((current) => (current[question.id] ? { ...current, [question.id]: false } : current))
    if (isLast) return
    cancelAdvance()
    advanceTimer.current = window.setTimeout(() => {
      advanceTimer.current = undefined
      goToNextUnanswered(nextAnswers, nextCustoms)
    }, AUTO_ADVANCE_MS)
  }

  const openOther = (question: UserQuestion) => {
    cancelAdvance()
    setOtherOpen((current) => ({ ...current, [question.id]: true }))
    // Single choice: "Other" replaces the picked option.
    if (!question.allowMultiple) setAnswers((current) => (current[question.id] ? { ...current, [question.id]: '' } : current))
  }

  const closeOther = (question: UserQuestion) => {
    setOtherOpen((current) => ({ ...current, [question.id]: false }))
    setCustoms((current) => ({ ...current, [question.id]: '' }))
  }

  const advance = () => {
    if (!answered(active)) return
    if (isLast) submit()
    else goToNextUnanswered(answers, customs)
  }

  const value = answers[active.id]
  const activeImages = imagesFor(attachments, active.id)
  // A step in the browser: done there, then said here with one press. A message answers it in the person's own words.
  const tab = active.browser
  // A workflow's step: Allow and Refuse are its buttons, or it takes one of its choices, else typed text. A message from
  // the composer never answers it.
  const flow = active.workflow
  const label = tab ? BROWSER_STEP_LABEL : flow ? WORKFLOW_STEP_LABEL : questionDialogLabel(total)
  const otherUsed = otherOpen[active.id] === true && typedFor(customs, active.id).trim().length > 0
  // A single choice moves on by itself; several choices, a typed answer or attached images need Next.
  const showNext = !isLast && answered(active) && (Boolean(active.allowMultiple) || otherUsed || activeImages.length > 0)

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // A stray Escape never refuses a step or stops a workflow.
    if (event.key !== 'Escape' || event.defaultPrevented || flow) return
    event.preventDefault()
    event.stopPropagation()
    cancelAdvance()
    onDismiss()
  }

  return (
    // A quote source (SelectionReplyButton): text selected in the question offers Read aloud and Reply.
    <div ref={rootRef} className="composer-question-modal" role="dialog" aria-label={label} onKeyDown={onKeyDown} data-quote-source>
      <div className="composer-question-modal-header">
        <h3 className="composer-question-modal-title">
          {tab ? <Globe size={15} aria-hidden="true" /> : flow ? <Workflow size={15} aria-hidden="true" /> : <IconMessageCircleQuestion size={15} aria-hidden="true" />}
          {label}
        </h3>
        {total > 1 && (
          <div
            className="composer-question-dots"
            role="tablist"
            aria-label="Questions"
            onKeyDown={(event) => {
              const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
              if (!offset) return
              event.preventDefault()
              goTo(clampedStep + offset, 'dot')
            }}
          >
            {pending.questions.map((question, index) => {
              const done = answered(question)
              const current = index === clampedStep
              return (
                <button
                  key={question.id}
                  type="button"
                  role="tab"
                  tabIndex={current ? 0 : -1}
                  aria-selected={current}
                  aria-label={`Question ${index + 1} of ${total}${done ? ', answered' : ''}`}
                  title={`Question ${index + 1}`}
                  className={`composer-question-dot${current ? ' is-current' : ''}${done ? ' is-answered' : ''}`}
                  onClick={() => goTo(index)}
                />
              )
            })}
          </div>
        )}
        {/* An approval's prompt is the tool call itself, not something to listen to. */}
        {!grantsAccess(pending) && (
          <ReadAloudButton speechKey={`question:${pending.requestId}:${active.id}`} markdown={questionSpeechText(active)} />
        )}
      </div>
      <div className="composer-question-modal-body">
        <div
          key={active.id}
          className={`composer-question-slide${direction > 0 ? ' from-next' : direction < 0 ? ' from-previous' : ''}`}
          role="tabpanel"
          aria-label={total > 1 ? `Question ${clampedStep + 1} of ${total}` : undefined}
        >
          <p className={`composer-question-prompt${grantsAccess(pending) ? ' composer-question-prompt--approval' : ''}`}>{active.prompt}</p>
          {pending.wait === false && !tab && !flow && <p className="composer-question-reason">{KEEPS_WORKING_NOTE}</p>}
          {pending.approval && approvalNotes(pending.approval).map((note) => (
            <p key={note} className="composer-question-reason">{note}</p>
          ))}
          {pending.approval && active.options.some((option) => option.scope === 'always') && (
            <p className="composer-question-reason">{ALWAYS_OPTION_NOTE}</p>
          )}
          {!tab && flow !== 'allow' && <QuestionOptionList
            options={active.options}
            value={value}
            allowMultiple={active.allowMultiple}
            label={active.prompt}
            onToggle={(optionId) => toggleOption(active, optionId)}
            other={flow && active.options.length ? undefined : {
              open: Boolean(flow) || otherOpen[active.id] === true,
              only: Boolean(flow),
              value: typedFor(customs, active.id),
              onOpen: () => openOther(active),
              onClose: () => closeOther(active),
              onChange: (text) => setCustoms((current) => ({ ...current, [active.id]: text })),
              onEnter: advance
            }}
          />}
          {activeImages.length > 0 && (
            <p className="composer-question-attached">
              <span>{activeImages.length === 1 ? 'Image attached' : `${activeImages.length} images attached`}</span>
              <button
                type="button"
                className="composer-question-btn is-quiet"
                aria-label={activeImages.length === 1 ? 'Remove the attached image' : 'Remove the attached images'}
                onClick={() => setAttachments((current) => {
                  const next: UserQuestionAttachments = Object.assign(Object.create(null) as UserQuestionAttachments, current)
                  delete next[active.id]
                  return next
                })}
              >
                Remove
              </button>
            </p>
          )}
        </div>
      </div>
      {error && <p className={`composer-question-error is-${error.tone}`} role={error.tone}>{error.text}</p>}
      <div className="composer-question-modal-footer" data-mousse-decision={grantsAccess(pending) ? '' : undefined}>
        <span className="composer-question-footer-start">
          {flow !== 'allow' && <button type="button" className="composer-question-btn is-quiet" onClick={() => { cancelAdvance(); onDismiss() }}>
            {flow ? 'Stop workflow' : 'Skip'}
          </button>}
          {onSkipAndSend && !flow && (
            <button type="button" className="composer-question-btn is-quiet" onClick={() => { cancelAdvance(); onSkipAndSend() }}>
              {pending.wait === false ? SEND_AS_MESSAGE_LABEL : SKIP_QUESTIONS_AND_SEND_LABEL}
            </button>
          )}
        </span>
        <span className="composer-question-footer-end">
          {isLast && !allAnswered && total > 1 && <span className="composer-question-hint">Answer all to submit</span>}
          {clampedStep > 0 && (
            <button type="button" className="composer-question-btn" onClick={() => goTo(clampedStep - 1)}>
              Back
            </button>
          )}
          {showNext && (
            <button type="button" className="composer-question-btn" onClick={advance}>
              Next
            </button>
          )}
          {tab && onOpenTab && (
            <button type="button" className="composer-question-btn" onClick={() => onOpenTab(tab.tabId)}>
              Open tab
            </button>
          )}
          {flow === 'allow' && active.options[1] && (
            <button type="button" className="composer-question-btn" disabled={sending} onClick={() => onSubmit({ [active.id]: active.options[1]!.id }, {})}>
              {active.options[1].label}
            </button>
          )}
          {tab || flow === 'allow' ? (
            <button type="button" className="composer-question-btn is-primary" disabled={sending}
              onClick={() => onSubmit({ [active.id]: active.options[0]?.id ?? '' }, {})}>
              {sending ? 'Sending…' : active.options[0]?.label}
            </button>
          ) : isLast && (
            <button type="button" className="composer-question-btn is-primary" disabled={!allAnswered || sending} onClick={submit}>
              {sending ? 'Sending…' : 'Submit'}
            </button>
          )}
        </span>
      </div>
    </div>
  )
}
