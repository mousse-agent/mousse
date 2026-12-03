import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Check, Pencil, RotateCcwArrow, X } from '../../lib/icons'

/** Longest name kept (the daemon cuts there too). */
const NICKNAME_MAX = 64

/** Saves a device's name on this computer only; `self` is this computer, an empty name goes back to its own. */
export async function saveDeviceNickname(node: string, name: string | undefined): Promise<void> {
  await window.mousse.platformRequest.request('bridge.nickname', { node, name: name?.trim() || null })
}

/**
 * A device's name with Rename beside it: the name becomes a field (Enter saves, Escape cancels), shown on this computer
 * only. A device with a name given here shows its own name as the tooltip, and a button to go back to it.
 */
export function DeviceNickname({
  name,
  realName,
  onSave,
  disabled,
  children
}: {
  name: string
  /** Its own name, when `name` is one given here. */
  realName?: string
  onSave: (name: string | undefined) => Promise<void>
  disabled?: boolean
  /** How the name shows when not editing; the name itself by default. */
  children?: ReactNode
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(name)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (editing) input.current?.select()
  }, [editing])
  const save = async (next: string | undefined) => {
    setSaving(true)
    setError('')
    try {
      await onSave(next)
      setEditing(false)
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : 'The name could not be saved')
    } finally {
      setSaving(false)
    }
  }
  const keys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      void save(draft)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setEditing(false)
    }
  }
  if (editing)
    return (
      <span className="device-nickname is-editing">
        <input
          ref={input}
          className="settings-input device-nickname-input"
          aria-label={`Name for ${realName ?? name} on this computer`}
          value={draft}
          maxLength={NICKNAME_MAX}
          placeholder={realName ?? name}
          disabled={saving}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={keys}
        />
        <button
          type="button"
          className="settings-icon-btn"
          title="Save"
          aria-label="Save name"
          disabled={saving}
          onClick={() => void save(draft)}
        >
          <Check size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="settings-icon-btn"
          title="Cancel"
          aria-label="Cancel renaming"
          disabled={saving}
          onClick={() => setEditing(false)}
        >
          <X size={14} aria-hidden="true" />
        </button>
        {error && (
          <span role="alert" className="settings-status-warn device-nickname-error">
            {error}
          </span>
        )}
      </span>
    )
  return (
    <span className="device-nickname">
      {children ?? <span title={realName ? `Its own name: ${realName}` : undefined}>{name}</span>}
      <button
        type="button"
        className="settings-icon-btn device-nickname-btn"
        title="Rename on this computer"
        aria-label={`Rename ${name} on this computer`}
        disabled={disabled}
        onClick={() => {
          setDraft(name)
          setError('')
          setEditing(true)
        }}
      >
        <Pencil size={14} aria-hidden="true" />
      </button>
      {realName && (
        <button
          type="button"
          className="settings-icon-btn device-nickname-btn"
          title={`Use its own name, ${realName}`}
          aria-label={`Use its own name, ${realName}`}
          disabled={disabled || saving}
          onClick={() => void save(undefined)}
        >
          <RotateCcwArrow size={14} aria-hidden="true" />
        </button>
      )}
      {error && (
        <span role="alert" className="settings-status-warn device-nickname-error">
          {error}
        </span>
      )}
    </span>
  )
}
