import { useLayoutEffect, useRef, useState } from 'react'
import { Loader2, Pencil } from '../../lib/icons'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import { MAX_BOT_DESCRIPTION_CHARS } from '../../../shared/bots/personal/definition'
import { useBotsStore } from '../../stores/botsStore'

/** About's prompt section. */
export const BOT_PROMPT_ID = 'bot-about-prompt'

/** A bot's prompt in About: its description, which Edit changes and Reset puts back to the words before the first edit. */
export function BotPrompt({ bot }: { bot: BotSummary }) {
  return <PromptEditor
    name={bot.name}
    text={bot.description}
    max={MAX_BOT_DESCRIPTION_CHARS}
    edited={bot.promptEdited}
    onSave={(text) => useBotsStore.getState().setPrompt(bot.id, text)}
    onReset={() => useBotsStore.getState().setPrompt(bot.id, null)}
  />
}

/** Prompts being written, by `keep`. */
const unsaved = new Map<string, string>()

/**
 * A bot's prompt, for a personal bot and a Group's: the owner's words on what it does and how it talks, read as a profile
 * section: line breaks kept, a long prompt folded to a few lines with Show more. Edit opens it in place, in the same card:
 * Save applies from its next message, Cancel (or Escape) leaves it as it was, Reset to default puts back the words from
 * before the owner's first edit (offered where there is a default, once they edited it). A failed save keeps the editor
 * open with why.
 */
export function PromptEditor({ name, text: saved, max, empty, edited, locked = false, saveLabel = 'Save', keep, onSave, onReset }: {
  name: string
  text: string
  max: number
  /** Said in place of no words. Without it a bot must have some, so none can't be saved. */
  empty?: string
  edited?: boolean
  /** Nothing can be changed now: Edit and Save wait. What is being written stays. */
  locked?: boolean
  saveLabel?: string
  /** What is being written is kept under this while something else takes the editor's place, and is there again after. */
  keep?: string
  /** Why it was not saved, or nothing. */
  onSave: (text: string) => Promise<string | null | undefined>
  onReset?: () => Promise<string | null | undefined>
}) {
  const [draft, write] = useState(() => (keep === undefined ? undefined : unsaved.get(keep)) ?? null)
  const setDraft = (text: string | null) => {
    write(text)
    if (keep === undefined) return
    if (text !== null) unsaved.set(keep, text)
    // Not what was written since in an editor that was opened again while this one saved.
    else if (unsaved.get(keep) === draft) unsaved.delete(keep)
  }
  const [busy, setBusy] = useState<'save' | 'reset' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [folds, setFolds] = useState(false)
  const body = useRef<HTMLParagraphElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const editing = draft !== null

  // Show more only when the folded text is cut: measured, so a short prompt never offers it.
  useLayoutEffect(() => {
    const element = body.current
    if (!element || open) return
    const measure = () => setFolds(element.scrollHeight > element.clientHeight + 1)
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(element)
    return () => observer?.disconnect()
  }, [saved, open, editing])

  // The field grows with what is in it, up to the card's limit (then it scrolls).
  useLayoutEffect(() => {
    const element = field.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${element.scrollHeight}px`
  }, [draft])

  const start = () => {
    setError(null)
    setDraft(saved)
    requestAnimationFrame(() => {
      const element = field.current
      if (!element) return
      element.focus()
      element.setSelectionRange(element.value.length, element.value.length)
    })
  }
  const close = () => { setDraft(null); setError(null); setBusy(null) }
  const send = async (work: () => Promise<string | null | undefined>, kind: 'save' | 'reset') => {
    setBusy(kind)
    setError(null)
    const failed = await work()
    if (failed) {
      setBusy(null)
      setError(failed)
      return
    }
    close()
  }

  const text = draft?.trim() ?? ''
  const tooLong = (draft?.length ?? 0) > max
  const canSave = editing && !busy && !locked && (text.length > 0 || empty !== undefined) && !tooLong && text !== saved.trim()

  return <section className="bot-prompt" id={BOT_PROMPT_ID} aria-labelledby={`${BOT_PROMPT_ID}-label`}>
    <div className="bot-prompt-head">
      <h3 id={`${BOT_PROMPT_ID}-label`}>PROMPT</h3>
      {edited && !editing ? <span className="bot-prompt-mark" title="You changed it. Edit to reset it.">Edited</span> : null}
      {!editing
        ? <button type="button" className="bot-prompt-edit" aria-label={`Edit ${name}'s prompt`} title="What it does and how it talks" disabled={locked} onClick={start}>
          <Pencil size={12} aria-hidden />Edit
        </button>
        : null}
    </div>
    <div className={`bot-prompt-card settings-scope${editing ? ' is-editing' : ''}`}>
      {editing
        ? <>
          <textarea
            ref={field}
            className="bot-prompt-field"
            aria-label={`${name}'s prompt`}
            value={draft}
            rows={3}
            disabled={busy !== null}
            aria-invalid={tooLong || undefined}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() }
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && canSave) { event.preventDefault(); void send(() => onSave(text), 'save') }
            }}
          />
          <div className={`bot-prompt-count${tooLong ? ' is-over' : ''}`} aria-live="polite">{draft.length} / {max}</div>
        </>
        : <>
          <p ref={body} className={`bot-prompt-body${open ? '' : ' is-folded'}${folds && !open ? ' is-cut' : ''}`}>{saved || empty}</p>
          {folds || open
            ? <button type="button" className="bot-prompt-more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Show less' : 'Show more'}</button>
            : null}
        </>}
    </div>
    {editing
      ? <div className="bot-prompt-actions">
        {onReset ? <button type="button" className="bot-prompt-reset" disabled={!edited || locked || busy !== null}
          title={edited ? 'Back to the words from before your first edit' : 'Already the default'}
          onClick={() => void send(onReset, 'reset')}>
          {busy === 'reset' ? <Loader2 size={12} className="chat-spin" aria-hidden /> : null}Reset to default
        </button> : null}
        <span className="bot-prompt-spacer" />
        <button type="button" className="bot-ghost-button" disabled={busy !== null} onClick={close}>Cancel</button>
        <button type="button" className="chat-primary-button" disabled={!canSave} title="Applies from its next message" onClick={() => void send(() => onSave(text), 'save')}>
          {busy === 'save' ? <><Loader2 size={12} className="chat-spin" aria-hidden />Saving…</> : saveLabel}
        </button>
      </div>
      : null}
    {error ? <p className="bot-about-empty bot-prompt-error" role="alert">{error}</p> : null}
  </section>
}
