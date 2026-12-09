import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, Loader2, Pencil } from '../../lib/icons'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import type { BotSystemInstructions as Loaded } from '../../../shared/bots/personal/methods'
import { botSystemTextSize } from '../../../shared/bots/personal/definition'
import { botsClient } from '../../stores/botsStore'
import { errorText } from '../../services/personalBotsClient'
import { Modal } from '../ui/Modal'
import { scaleMotionMs } from '../../lib/motion'
import { botSetupBlock } from './botSetup'

/** The modal surface's close (modal-surface.css), before Animation speed scales it. */
const CLOSE_MS = 120

const EDITED_TIP = 'You changed it. Reset to default puts back Mousse’s text.'
const BEHIND_TIP = 'Mousse’s text changed since your edit. Reset to default brings the new one.'

/**
 * Under the owner's words in About → Instructions: Mousse's own text of the bot's chat turns as one quiet line, with
 * Edited while the owner's edit stands in for it. It opens a dialog on the modal surface that reads the text from the
 * bot's computer (`bots.systemInstructions.get`) and saves an edit or a reset there (`.set`). A bot whose computer is
 * offline, or where this one lacks Full bot access, shows the line greyed with why (`botSetupBlock`).
 */
export function BotSystemInstructions({ bot }: { bot: Pick<BotSummary, 'id' | 'name' | 'systemEdited' | 'lives'> }) {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [draft, setDraft] = useState<string | null>(null)
  const [opening, setOpening] = useState(false)
  const [closing, setClosing] = useState(false)
  const [busy, setBusy] = useState<'save' | 'reset' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const blocked = botSetupBlock(bot)
  const open = draft !== null && loaded !== null

  const show = async () => {
    setError(null)
    setOpening(true)
    try {
      const value = await botsClient().systemInstructions(bot.id)
      setLoaded(value)
      setClosing(false)
      setDraft(value.text)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setOpening(false)
    }
  }
  // Plays the close, then drops the dialog. The owner's Cancel, Escape and backdrop click (`dismiss`) wait while a save or
  // reset is on its way, so its answer never lands in a closed dialog.
  const close = () => {
    if (closing) return
    setClosing(true)
    timer.current = window.setTimeout(() => { setDraft(null); setClosing(false); setBusy(null); setError(null) }, scaleMotionMs(CLOSE_MS))
  }
  const dismiss = () => { if (!busy) close() }
  const send = async (text: string | null, kind: 'save' | 'reset') => {
    setBusy(kind)
    setError(null)
    try {
      // Made from the text as it was read: an edit saved since (on another device) is refused, and this draft stays open.
      const next = await botsClient().setSystemInstructions(bot.id, text, loaded?.revision)
      setLoaded(next)
      if (kind === 'reset') { setDraft(next.text); setBusy(null) } else close()
    } catch (cause) {
      setBusy(null)
      setError(errorText(cause))
    }
  }

  const tooLong = open && botSystemTextSize(draft) > loaded.maxBytes
  const canSave = open && !busy && Boolean(draft.trim()) && !tooLong && draft !== loaded.text
  const title = blocked ?? 'What Mousse tells it in its chat. Your edit applies to its chat.'

  return <>
    <button type="button" className="bot-sysinstr-entry" onClick={() => void show()} aria-haspopup="dialog" disabled={Boolean(blocked) || opening}
      title={title} aria-label={blocked ? `System instructions: ${blocked}` : undefined}>
      <span>System instructions</span>
      {bot.systemEdited ? <span className="bot-prompt-mark" title={bot.systemEdited === 'behind' ? BEHIND_TIP : EDITED_TIP}>Edited</span> : null}
      {opening ? <Loader2 size={12} className="chat-spin" aria-hidden /> : <Pencil size={12} aria-hidden />}
    </button>
    {error && !open ? <p className="bot-about-empty bot-prompt-error" role="alert">{error}</p> : null}
    {open ? createPortal(
      <Modal open title="System instructions" onClose={dismiss} closeDisabled={busy !== null}
        className={`bot-sysinstr-dialog${closing ? ' is-closing' : ''}`}
        footer={<>
          <button type="button" className="bot-prompt-reset" disabled={!loaded.edited || busy !== null}
            title={!loaded.edited ? 'Already the default' : loaded.behind ? BEHIND_TIP : 'Back to Mousse’s text'} onClick={() => void send(null, 'reset')}>
            {busy === 'reset' ? <Loader2 size={12} className="chat-spin" aria-hidden /> : null}Reset to default
          </button>
          <span className="bot-prompt-spacer" />
          <button type="button" className="bot-ghost-button" disabled={busy !== null} onClick={dismiss}>Cancel</button>
          <button type="button" className="chat-primary-button" disabled={!canSave} title="Applies from its next message" onClick={() => void send(draft, 'save')}>
            {busy === 'save' ? <><Loader2 size={12} className="chat-spin" aria-hidden />Saving…</> : 'Save'}
          </button>
        </>}>
        <p className="bot-sysinstr-warning"><AlertTriangle size={14} aria-hidden />Changing these can break how the bot works.</p>
        <textarea className="bot-sysinstr-field" aria-label={`${bot.name}'s system instructions`} spellCheck={false}
          value={draft} disabled={busy !== null} aria-invalid={tooLong || undefined} onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && canSave) { event.preventDefault(); void send(draft, 'save') } }} />
        {tooLong ? <p className="bot-about-empty bot-prompt-error" role="alert">Too long to save: shorten it.</p> : null}
        {error ? <p className="bot-about-empty bot-prompt-error" role="alert">{error}</p> : null}
      </Modal>, document.body) : null}
  </>
}
