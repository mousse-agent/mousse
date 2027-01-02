import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { Copy, Shield, X } from '../lib/icons'
import type { PendingUserQuestions, TurnPause } from '../../shared/types'
import { answerQuickChat, dismissQuickChatToast, openQuickChatInMousse, seeQuickChatToast, type QuickChatToast } from './quickChatStore'

/** Before the toast has been measured (or where nothing is laid out), the pill asks for this much room for it. */
export const TOAST_FALLBACK_HEIGHT = 64
/** How long "Copied" shows, as in the app's toast. */
const COPIED_MS = 1_400

/** Copies text to the clipboard. The pill's window may not have focus, so the older copy command backs it up. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    try {
      return document.execCommand('copy')
    } catch {
      return false
    } finally {
      area.remove()
    }
  }
}

/**
 * Reports a toast's height as it changes, and 0 when it goes, so the pill asks main for room for it. Returns the ref for
 * the toast's element.
 */
export function useToastHeight(onHeight: (height: number) => void) {
  const element = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = element.current
    if (!node) return
    const measure = () => onHeight(Math.ceil(node.getBoundingClientRect().height) || TOAST_FALLBACK_HEIGHT)
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(node)
    return () => {
      observer?.disconnect()
      onHeight(0)
    }
  }, [onHeight])
  return element
}

/** What a run paused at a usage limit waits for: when it goes on by itself, or that it goes on from Mousse. */
function pauseLine(pause: TurnPause | undefined): string {
  if (!pause || !pause.autoResume || pause.stale) return 'It goes on from Mousse.'
  const at = new Date(pause.until)
  if (Number.isNaN(at.getTime())) return 'It goes on by itself when the limit resets.'
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return `It goes on by itself at ${pause.estimated ? 'about ' : ''}${time}.`
}

/** What a reply in a bot's own chat waits for. */
const WAITING_LINES: Record<NonNullable<QuickChatToast['waiting']>, string> = {
  answer: 'It asks you something. Answer in Mousse.',
  offline: 'Its computer is offline. The reply comes when it is back.',
  paused: 'The bot is paused.'
}

/**
 * An open question or approval in the bot chat's ask look: the question, or the approval's ask line, then one button
 * per choice. Details, and a question the toast cannot answer in one tap (several questions, or several answers at
 * once), open the thread in Mousse.
 */
function PillAsk({ ask }: { ask: PendingUserQuestions }) {
  const [busy, setBusy] = useState(false)
  const question = ask.questions[0]
  const oneTap = ask.questions.length === 1 && !!question && !question.allowMultiple && question.options.length > 0
  const answer = async (optionId: string) => {
    setBusy(true)
    try {
      await answerQuickChat(optionId)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="bot-ask-replies pill-ask">
      {ask.approval ? (
        <div className="pill-ask-line">
          <Shield size={14} strokeWidth={1.8} aria-hidden="true" />
          <span>{question?.prompt ?? ask.approval.reason ?? 'Wants your approval'}</span>
        </div>
      ) : (
        <div className="pill-toast-reply">{question?.prompt}</div>
      )}
      <div className="bot-ask-buttons" role="group" aria-label={`Answer: ${question?.prompt ?? 'the request'}`}>
        {oneTap && question.options.map((option) => (
          <button
            key={option.id}
            type="button"
            className={option.decision === 'allow' && option.scope !== 'always' ? 'is-primary' : undefined}
            disabled={busy}
            onClick={() => void answer(option.id)}
          >{option.label}</button>
        ))}
        {(ask.approval || !oneTap) && (
          <button type="button" disabled={busy} onClick={openQuickChatInMousse}>{oneTap ? 'Details' : 'Answer in Mousse'}</button>
        )}
      </div>
    </div>
  )
}

/**
 * The reply toast: the app's toast surface and tones, one at a time, with what was asked as its first line. While the
 * reply runs it shows the bot's typing row, then the reply as it streams, with Copy and Open in Mousse under it. A
 * question or approval takes the attention tone and its choices; a failed run takes the error tone with Open in Mousse.
 * × closes it. It never takes focus (rule 10).
 */
export function PillToast({ toast, style, placed, onHeight, onHold }: {
  toast: QuickChatToast
  style: CSSProperties
  /** Main has made the window room for it: until then it is laid out, to be measured, but not shown. */
  placed: boolean
  onHeight(height: number): void
  /** The pointer or focus is on the toast (true) or has left it (false). */
  onHold(held: boolean): void
}) {
  const element = useToastHeight(onHeight)
  const [copied, setCopied] = useState(false)
  const tone = toast.status === 'error' ? 'error' : toast.ask || toast.waiting === 'answer' ? 'attention' : toast.status === 'paused' ? 'paused' : 'neutral'
  const finished = toast.status === 'done' && !toast.ask
  const paused = toast.status === 'paused' && !toast.ask
  // A reply that never ends (its send's answer lost, say) must not hold the pill: Open in Mousse is there while it runs.
  const running = toast.status === 'working' && !toast.ask

  // A toast that goes while the pointer or focus is on it holds nothing any more.
  useEffect(() => () => onHold(false), [onHold])

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), COPIED_MS)
    return () => clearTimeout(timer)
  }, [copied])

  const hold = (held: boolean) => {
    if (held) seeQuickChatToast()
    onHold(held)
  }

  return (
    <div
      ref={element}
      className="ui-toaster pill-toaster"
      style={{ ...style, visibility: placed ? undefined : 'hidden' }}
      onPointerEnter={() => hold(true)}
      onPointerLeave={() => hold(false)}
      onFocus={() => hold(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) hold(false)
      }}
    >
      <div className={`ui-toast-card ui-toast ui-toast-${tone} pill-toast`} role={tone === 'error' ? 'alert' : 'status'}>
        <div className="pill-toast-body">
          {toast.question && <div className="pill-toast-question" title={toast.question}>{toast.question}</div>}
          {toast.status === 'error' && (
            <div className="pill-toast-error">
              <span className="sr-only">Error: </span>
              <span className="ui-toast-title">{toast.error}</span>
            </div>
          )}
          {toast.reply && <div className="pill-toast-reply">{toast.reply}</div>}
          {paused && (
            <div className="pill-toast-error pill-toast-paused">
              <span className="ui-toast-title">Waiting for the usage limit</span>
              <span className="ui-toast-message">{pauseLine(toast.pause)}</span>
            </div>
          )}
          {toast.waiting && <span className="ui-toast-message">{WAITING_LINES[toast.waiting]}</span>}
          {toast.status === 'working' && !toast.reply && !toast.ask && !toast.waiting && (
            <span className="bot-typing-row is-still">
              <span className="bot-typing-dots" aria-hidden="true"><i /><i /><i /></span>
              <span className="bot-typing-status">Working…</span>
            </span>
          )}
          {toast.ask && <PillAsk ask={toast.ask} />}
          {(finished || paused || running || toast.status === 'error') && (
            <div className="ui-toast-tools pill-toast-tools">
              {finished && toast.reply && (
                copied
                  ? <span className="ui-toast-copied" role="status">Copied</span>
                  : (
                    <button
                      type="button"
                      className="ui-toast-copy"
                      aria-label="Copy"
                      title="Copy"
                      onClick={() => void copyText(toast.reply).then((ok) => setCopied(ok))}
                    >
                      <Copy size={13} strokeWidth={2} aria-hidden="true" />
                    </button>
                  )
              )}
              <button type="button" className="ui-toast-action pill-toast-open" onClick={openQuickChatInMousse}>Open in Mousse</button>
            </div>
          )}
        </div>
        <span className="ui-toast-corner">
          <button type="button" className="ui-toast-close" data-action="dismiss" aria-label="Dismiss" title="Dismiss" onClick={dismissQuickChatToast}>
            <X size={13} strokeWidth={2} aria-hidden="true" />
          </button>
        </span>
      </div>
    </div>
  )
}
