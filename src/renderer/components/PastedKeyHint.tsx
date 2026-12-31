import { useState } from 'react'
import { pastedSecretReplacement, pastedSecretShape } from '../../shared/secretShapes'
import { silenceKeyHint, useKeyHintSilenced, type KeyHintChat } from '../lib/keyHintChoice'

/**
 * What a chat's composer does with a key in its draft: one quiet line, never a block on Send. `save` keeps the key and
 * answers the name it was kept as, for the draft to say "the secret NAME" instead; a chat that replaces it in its own
 * draft (a bot's private draft) answers nothing. Without `save` there is nowhere private to keep it (a Group, which
 * other people read): the hint offers to take it out of the draft instead.
 */
export interface ComposerKeyHint {
  chat: KeyHintChat
  save?: (value: string) => Promise<string | void>
  /** What the line says; "Looks like a key." by default. */
  text?: string
  /** Set by a chat that keeps its own save state (a bot's). */
  busy?: boolean
  error?: string
}

/** The draft's first key, when the hint should show for it. */
export function useKeyHint(hint: ComposerKeyHint | undefined, input: string) {
  const silenced = useKeyHintSilenced(hint?.chat)
  const shape = hint ? pastedSecretShape(input) : undefined
  return { shape: silenced ? undefined : shape, hasKey: shape !== undefined }
}

/** Sending a draft that holds a key is the owner's "Send as is": the hint stays away in that chat afterwards. */
export function keyHintSent(hint: ComposerKeyHint | undefined, input: string): void {
  if (hint && pastedSecretShape(input)) silenceKeyHint(hint.chat)
}

export function PastedKeyHint({ hint, latest, value, onReplace, onSend, sendDisabled }: {
  hint: ComposerKeyHint
  /** The draft as it is now: a save answers after the owner may have edited it. */
  latest: () => string
  value: string
  onReplace: (next: string) => void
  onSend: () => void
  /** True while sending is blocked: Send as is stays disabled and never silences the hint. */
  sendDisabled?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const working = busy || Boolean(hint.busy)
  const keep = hint.save
  const save = async () => {
    if (!keep) return onReplace(latest().split(value).join(''))
    setBusy(true)
    setError(undefined)
    try {
      const name = await keep(value)
      const input = latest()
      if (name && input.includes(value)) onReplace(input.split(value).join(pastedSecretReplacement(value, name)))
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : ''
      // A refusal is shown only when it repeats nothing of the key.
      setError(message && !message.includes(value) && !pastedSecretShape(message) ? message : "Couldn't save it. Nothing was kept.")
    } finally {
      setBusy(false)
    }
  }
  const shownError = hint.error ?? error
  return (
    <div className="composer-key-hint" role="status">
      <span className="composer-key-hint-text">{shownError ?? hint.text ?? 'Looks like a key.'}</span>
      <button type="button" className="composer-key-hint-btn" disabled={working} onClick={() => void save()}>{keep ? 'Save as secret' : 'Remove it'}</button>
      <button type="button" className="composer-key-hint-btn" disabled={working || sendDisabled} onClick={onSend}>Send as is</button>
    </div>
  )
}
