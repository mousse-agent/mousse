import { useEffect, useState, type CSSProperties } from 'react'
import type { KeyFailure } from '../../shared/pillTextDelivery'
import type { MissingSpeech } from '../dictation/missingSpeech'
import { Copy, X } from '../lib/icons'
import { normalizeTranscriptionError } from '../utils/voiceErrors'
import { copyText, useToastHeight } from './PillToast'
import { clearPillDictationToast, dismissPillDictationToast, hearMissingPillDictation, undoPillDictation, type PillDictationToast as Toast } from './pillDictation'

/** How long "Copied" shows, as in the app's toast. */
const COPIED_MS = 1_400

/** Why the text could not be typed, where saying so helps (rule 14). The others need no words beyond "Copied". */
const COPIED_REASON: Partial<Record<KeyFailure['reason'], string>> = {
  accessibility: 'Mousse needs Accessibility access to type into other apps.',
  wayland: 'This desktop does not let apps type into other apps.',
  'elevated-window': 'The app in front runs as administrator, so Mousse cannot type into it.',
  'target-changed': 'The window in front changed before the text was typed.',
  'no-target': 'No window was in front to type into.',
  'modifiers-held': 'A key was held down, so Mousse did not type.'
}

const report = (what: string) => (error: unknown) => console.error(`The pill could not ${what}:`, error)

/** Copy as the reply toast has it: the icon, then "Copied" for a moment. */
function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), COPIED_MS)
    return () => clearTimeout(timer)
  }, [copied])
  if (copied) return <span className="ui-toast-copied" role="status">Copied</span>
  return (
    <button type="button" className="ui-toast-copy" aria-label="Copy" title="Copy" onClick={() => void copyText(text).then(setCopied)}>
      <Copy size={13} strokeWidth={2} aria-hidden="true" />
    </button>
  )
}

/**
 * How dictation in the pill ended, in the app's toast beside the bead:
 * - Typed, with Undo and Copy (the app may not have read the clipboard, so the text is kept).
 * - Copied: the text is on the clipboard, with the key to paste it, why it was not typed, and the system setting where
 *   one exists (rules 9 and 14).
 * - Could not type or copy.
 * - Not typed: the pill was hidden or taken by another mode after Done, so the text was kept instead.
 * - Nothing heard.
 * - Why dictation could not start or could not transcribe; a missing model offers Open Mousse.
 * Under any of them, or alone, the text that was neither typed nor copied, with Copy (rule 9), and why part of a
 * recording could not be heard, with Retry.
 * Typed and Nothing heard leave after `seconds` while nobody is on them, and kept text stays; the rest stay until ×,
 * which also lets kept text go. Nothing here takes focus (rule 10).
 */
export function PillDictationToast({ toast, kept, missing, hearing, style, placed, seconds, transient, onHeight }: {
  toast: Toast | null
  kept: string | null
  /** The last recording with a part that could not be heard. */
  missing: MissingSpeech | undefined
  /** That part is being tried again. */
  hearing: boolean
  style: CSSProperties
  /** Main has made the window room for it: until then it is laid out, to be measured, but not shown. */
  placed: boolean
  /** How long a toast that times out stays (`settings.pill.toastSeconds`). */
  seconds: number
  /** It shows over Quick chat or voice chat, whose reply it hides: a refusal leaves after `seconds` too. */
  transient: boolean
  onHeight(height: number): void
}) {
  const element = useToastHeight(onHeight)
  const [held, setHeld] = useState(false)
  const timed = toast?.kind === 'nothing' || (toast?.kind === 'typed' && toast.undo !== 'busy') || (transient && toast?.kind === 'error')
  useEffect(() => {
    if (!timed || held || !placed) return
    const timer = setTimeout(clearPillDictationToast, seconds * 1000)
    return () => clearTimeout(timer)
  }, [timed, held, placed, seconds, toast])

  const tone = missing || toast?.kind === 'error' || toast?.kind === 'failed' ? 'error' : toast?.kind === 'copied' || toast?.kind === 'interrupted' ? 'attention' : 'neutral'
  const paste = window.mousse.platform === 'darwin' ? 'Cmd+V' : 'Ctrl+V'
  const openMousse = () => {
    dismissPillDictationToast()
    void window.mousse.pill.openMousse().catch(report('open Mousse'))
  }
  const openSettings = () => {
    void window.mousse.pill.openInputPermissionSettings().catch(report('open the system setting'))
  }

  return (
    <div
      ref={element}
      className="ui-toaster pill-toaster"
      style={{ ...style, visibility: placed ? undefined : 'hidden' }}
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHeld(false)
      }}
    >
      <div className={`ui-toast-card ui-toast ui-toast-${tone} pill-toast pill-dictation-toast`} role={tone === 'error' ? 'alert' : 'status'}>
        <div className="pill-toast-body">
          {toast?.kind === 'typed' && (
            <div className="pill-dictation-result">
              <span className="ui-toast-title">{toast.undo === 'refused' ? 'Typed. Mousse could not undo it.' : 'Typed'}</span>
              <span className="ui-toast-tools pill-dictation-tools">
                <CopyButton text={toast.text} />
                {toast.undo !== 'refused' && (
                  <button type="button" className="ui-toast-action" disabled={toast.undo === 'busy'} onClick={() => void undoPillDictation()}>Undo</button>
                )}
              </span>
            </div>
          )}
          {toast?.kind === 'nothing' && (
            <div className="pill-dictation-result">
              <span className="ui-toast-title">Nothing heard</span>
            </div>
          )}
          {toast?.kind === 'copied' && (
            <>
              <div className="pill-toast-error">
                <span className="ui-toast-title">{`Copied. Press ${paste}`}</span>
                {COPIED_REASON[toast.reason] && <span className="ui-toast-message">{COPIED_REASON[toast.reason]}</span>}
              </div>
              {toast.openSettings && (
                <div className="ui-toast-tools pill-toast-tools">
                  <button type="button" className="ui-toast-action pill-toast-open" onClick={openSettings}>Open System Settings</button>
                </div>
              )}
            </>
          )}
          {toast?.kind === 'failed' && (
            <div className="pill-toast-error">
              <span className="ui-toast-title">Could not type or copy the text</span>
            </div>
          )}
          {toast?.kind === 'error' && (
            <>
              <div className="pill-toast-error">
                <span className="ui-toast-title">{toast.text}</span>
              </div>
              {toast.openMousse && (
                <div className="ui-toast-tools pill-toast-tools">
                  <button type="button" className="ui-toast-action pill-toast-open" onClick={openMousse}>Open Mousse</button>
                </div>
              )}
            </>
          )}
          {missing && (
            <div className="pill-toast-error">
              <span className="ui-toast-title">{normalizeTranscriptionError(missing).message}</span>
            </div>
          )}
          {kept && (
            <>
              {toast?.kind === 'interrupted' && (
                <div className="pill-toast-error">
                  <span className="ui-toast-title">Not typed</span>
                </div>
              )}
              {toast?.kind !== 'failed' && toast?.kind !== 'interrupted' && <div className="pill-toast-question">Not typed</div>}
              <div className="pill-toast-reply pill-dictation-kept">{kept}</div>
            </>
          )}
          {(kept || missing) && (
            <div className="ui-toast-tools pill-toast-tools">
              {kept && <CopyButton text={kept} />}
              {missing && <button type="button" className="ui-toast-action" disabled={hearing} onClick={() => void hearMissingPillDictation()}>Retry</button>}
            </div>
          )}
        </div>
        <span className="ui-toast-corner">
          <button type="button" className="ui-toast-close" aria-label="Dismiss" title="Dismiss" onClick={dismissPillDictationToast}>
            <X size={13} strokeWidth={2} aria-hidden="true" />
          </button>
        </span>
      </div>
    </div>
  )
}
