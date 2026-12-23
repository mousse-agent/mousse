import { useEffect, useId, useState, type FormEvent } from 'react'
import {
  PLUS_USERNAME,
  PLUS_USERNAME_INVALID,
  PLUS_USERNAME_RESERVED,
  PLUS_USERNAME_TAKEN,
  type NetEnginePlusUsernameCheck
} from '../../../shared/netEngine/local'
import { errorText } from '../devices/useDaemonCall'

/** How long typing rests before a username is asked about. */
const ASK_MS = 350

const REFUSED = { invalid: PLUS_USERNAME_INVALID, reserved: PLUS_USERNAME_RESERVED, taken: PLUS_USERNAME_TAKEN } as const

type Said = { name: string; free: true } | { name: string; free: false; text: string; suggestion?: string }

/** The account's username: it says while typing whether a new one is free, and Save shows once it is. */
export function PlusUsername({ username, read }: { username: string; read: () => void }) {
  const id = useId()
  const [text, setText] = useState(username)
  const [said, setSaid] = useState<Said>()
  const [saving, setSaving] = useState(false)
  useEffect(() => setText(username), [username])
  const name = text.trim().toLowerCase()
  const changed = name !== username && name !== ''
  const fits = PLUS_USERNAME.test(name)
  useEffect(() => {
    if (!changed || !fits) return
    let live = true
    const timer = setTimeout(() => {
      void window.mousse.platformRequest
        .request<NetEnginePlusUsernameCheck>('netEngine.plus.checkUsername', { username: name })
        .then(
          ({ available, reason, suggestion }): Said => (available ? { name, free: true } : { name, free: false, text: REFUSED[reason ?? 'taken'], suggestion }),
          (cause): Said => ({ name, free: false, text: errorText(cause) })
        )
        .then((next) => live && setSaid(next))
    }, ASK_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [name, changed, fits])
  const answer = changed && said?.name === name ? said : undefined
  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (!answer?.free || saving) return
    setSaving(true)
    try {
      await window.mousse.platformRequest.request('netEngine.plus.setUsername', { username: name })
    } catch (cause) {
      setSaid({ name, free: false, text: errorText(cause) })
    } finally {
      setSaving(false)
      read()
    }
  }
  const suggestion = answer && !answer.free ? answer.suggestion : undefined
  return (
    <form className="plus-row" onSubmit={(event) => void save(event)}>
      <label className="plus-row-text" htmlFor={id}>
        <b>Username</b>
        <small role="status" className={answer?.free ? 'dp-ok' : 'dp-warn'}>
          {!changed ? '' : !fits ? PLUS_USERNAME_INVALID : answer?.free ? 'Free' : answer?.text}
          {suggestion && (
            <>
              {' '}
              <button type="button" className="dp-link" onClick={() => setText(suggestion)}>
                Use {suggestion}
              </button>
            </>
          )}
        </small>
      </label>
      {answer?.free && (
        <button type="submit" className="settings-btn ui-btn-primary" disabled={saving}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      )}
      <input
        id={id}
        className="settings-input"
        maxLength={24}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        value={text}
        disabled={saving}
        onChange={(event) => setText(event.target.value.toLowerCase())}
      />
    </form>
  )
}
