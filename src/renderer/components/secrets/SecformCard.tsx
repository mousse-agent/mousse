import { useEffect, useId, useRef, useState } from 'react'
import { Eye, EyeOff, Laptop, Lock, Plus, X } from '../../lib/icons'
import { keyNameOf, isKeyName } from '../../../shared/automationKeys'
import { secretValueProblem } from '../../../shared/secretRequests'
import {
  DEFAULT_SECFORM_EXPIRY,
  SECFORM_EXPIRIES,
  SECFORM_MAX_FIELDS,
  secformExpiryLabel,
  type SecformExpiry,
  type SecformField,
  type SecformValue
} from '../../../shared/secform'
import { Select } from '../ui/Select'
import { Switch } from '../settings/SettingsRow'
import { errorMessage } from '../../lib/errorText'

/** Who may use the secrets, as the form offers it: `thread`, or `bot:<id>`. */
export interface SecformAudienceOption {
  value: string
  label: string
}

export interface SecformSave {
  fields: SecformValue[]
  expiry: SecformExpiry
  singleUse: boolean
  /** The chosen audience option's value. */
  audience: string
}

export interface SecformCardProps {
  /** The fields `/secform` opened with (`parseSecform`). */
  fields: SecformField[]
  audiences: readonly SecformAudienceOption[]
  /** The computer that keeps the secrets, when it is not this one. */
  storedOn?: string
  /** Save securely. Rejects with a message to show; the typed values are cleared once it resolves. */
  onSave(save: SecformSave): Promise<void>
  onCancel(): void
}

interface Row extends SecformField {
  key: number
  value: string
  shown: boolean
}

/** A name as typed, made a key name (`openrouter key` → `OPENROUTER_KEY`); empty while there is none. */
function cleanName(typed: string): string {
  const trimmed = typed.trim()
  if (!trimmed) return ''
  const keyed: boolean = isKeyName(trimmed)
  return keyed ? trimmed : keyNameOf(trimmed.replace(/[^A-Za-z0-9 _.-]+/g, ' ')) ?? trimmed.toUpperCase()
}

/** What a field's value box says while empty: a plain field names what to type, a masked one asks for the secret. */
function valuePlaceholder(row: Pick<Row, 'masked' | 'label'>): string {
  return row.masked ? 'Paste or type the secret' : `Type the ${row.label ? row.label.toLowerCase() : 'value'}`
}

/**
 * The form `/secform` opens (asks i121, i125): named secret fields, when they expire, who may use them and whether
 * each is used once. Values live only in this card's state and are sent once, to the computer that keeps them; they
 * never go into the composer, the chat or a model.
 */
export function SecformCard({ fields, audiences, storedOn, onSave, onCancel }: SecformCardProps) {
  const nextKey = useRef(0)
  const makeRow = (field: SecformField): Row => ({ ...field, key: nextKey.current++, value: '', shown: false })
  const [rows, setRows] = useState<Row[]>(() => (fields.length ? fields : [{ label: '', name: '', masked: true }]).map(makeRow))
  const [expiry, setExpiry] = useState<SecformExpiry>(DEFAULT_SECFORM_EXPIRY)
  const [audience, setAudience] = useState(audiences[0]?.value ?? 'thread')
  const [singleUse, setSingleUse] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const firstEmpty = useRef<HTMLInputElement>(null)
  const ids = useId()
  const titleId = `${ids}-title`

  // The first box to fill takes the focus when the form opens.
  useEffect(() => {
    firstEmpty.current?.focus({ preventScroll: true })
  }, [])

  // The values live only here: gone when the card closes.
  useEffect(() => () => setRows([]), [])

  const update = (key: number, change: Partial<Row>): void => setRows((current) => current.map((row) => (row.key === key ? { ...row, ...change } : row)))
  const remove = (key: number): void => setRows((current) => (current.length > 1 ? current.filter((row) => row.key !== key) : current))
  const add = (): void => setRows((current) => (current.length >= SECFORM_MAX_FIELDS ? current : [...current, makeRow({ label: '', name: '', masked: true })]))

  const complete = rows.every((row) => cleanName(row.name) && row.value)

  const save = async (): Promise<void> => {
    const names = rows.map((row) => cleanName(row.name))
    const bad = names.findIndex((name) => !isKeyName(name))
    if (bad >= 0) return setError('Name each secret with a word like GITHUB_TOKEN.')
    const twice = names.find((name, index) => names.indexOf(name) !== index)
    if (twice) return setError(`${twice} is named twice.`)
    for (const [index, row] of rows.entries()) {
      const problem = secretValueProblem(row.value)
      if (problem) return setError(rows.length > 1 ? `${names[index]}: ${problem}` : problem)
    }
    setBusy(true)
    setError(null)
    try {
      await onSave({
        fields: rows.map((row, index) => ({ name: names[index]!, ...(row.label ? { label: row.label } : {}), value: row.value })),
        expiry,
        singleUse,
        audience
      })
      setRows((current) => current.map((row) => ({ ...row, value: '' })))
    } catch (failure) {
      setError(errorMessage(failure) || 'That did not work. Try again.')
    } finally {
      setBusy(false)
    }
  }

  const named = rows.some((row) => row.label)
  let focusTaken = false
  return (
    <div className="composer-question-modal secret-request-card secform-card is-inline" role="group" aria-labelledby={titleId} data-testid="secform-card">
      <div className="composer-question-modal-header">
        <h3 className="composer-question-modal-title" id={titleId}>
          <Lock size={15} aria-hidden="true" />
          {rows.length === 1 ? 'Share a secret' : 'Share secrets'}
        </h3>
      </div>
      <form
        className="composer-question-modal-body secform-body"
        onSubmit={(event) => {
          event.preventDefault()
          if (complete && !busy) void save()
        }}
      >
        {rows.map((row) => {
          const takeFocus = !focusTaken && (!row.name || !row.value)
          if (takeFocus) focusTaken = true
          const nameId = `${ids}-name-${row.key}`
          return (
            <div key={row.key} className="secform-field">
              {named && row.label && <label className="secform-label" htmlFor={`${ids}-value-${row.key}`}>{row.label}</label>}
              <div className="secform-row">
                <input
                  id={nameId}
                  ref={takeFocus && !row.name ? firstEmpty : undefined}
                  className="secform-name"
                  value={row.name}
                  onChange={(event) => update(row.key, { name: event.target.value })}
                  onBlur={() => update(row.key, { name: cleanName(row.name) })}
                  aria-label="Name"
                  placeholder="NAME"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  disabled={busy}
                />
                <div className="secret-request-field secform-value">
                  <input
                    id={`${ids}-value-${row.key}`}
                    ref={takeFocus && row.name ? firstEmpty : undefined}
                    className="secret-request-input"
                    type={!row.masked || row.shown ? 'text' : 'password'}
                    value={row.value}
                    onChange={(event) => update(row.key, { value: event.target.value })}
                    aria-label={row.label || cleanName(row.name) || 'Secret'}
                    placeholder={valuePlaceholder(row)}
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    data-private="true"
                    disabled={busy}
                  />
                  {row.masked && (
                    <button
                      type="button"
                      className="secret-request-reveal"
                      onClick={() => update(row.key, { shown: !row.shown })}
                      aria-label={row.shown ? 'Hide the secret' : 'Show the secret'}
                      aria-pressed={row.shown}
                      title={row.shown ? 'Hide' : 'Show'}
                    >
                      {row.shown ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
                    </button>
                  )}
                </div>
                {rows.length > 1 && (
                  <button type="button" className="secret-request-reveal secform-remove" onClick={() => remove(row.key)} aria-label={`Remove ${cleanName(row.name) || 'this field'}`} title="Remove" disabled={busy}>
                    <X size={14} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          )
        })}
        {rows.length < SECFORM_MAX_FIELDS && (
          <button type="button" className="secform-add" onClick={add} disabled={busy}>
            <Plus size={14} aria-hidden="true" />
            Add field
          </button>
        )}
        <div className="secform-options">
          <span className="secform-option">
            <span id={`${ids}-expires`}>Expires</span>
            <Select<SecformExpiry>
              variant="menu"
              size="small"
              ariaLabelledBy={`${ids}-expires`}
              value={expiry}
              onChange={setExpiry}
              options={SECFORM_EXPIRIES.map((value) => ({ value, label: secformExpiryLabel(value) }))}
              disabled={busy}
            />
          </span>
          {audiences.length > 0 && (
            <span className="secform-option">
              <span id={`${ids}-who`}>Who can use it</span>
              <Select
                variant="menu"
                size="small"
                ariaLabelledBy={`${ids}-who`}
                value={audience}
                onChange={setAudience}
                options={audiences.map((option) => ({ value: option.value, label: option.label }))}
                disabled={busy || audiences.length < 2}
              />
            </span>
          )}
          <span className="secform-option secform-single" title="Deleted after its first use">
            <span id={`${ids}-single`}>Single use</span>
            <Switch checked={singleUse} onChange={setSingleUse} labelledBy={`${ids}-single`} disabled={busy} />
          </span>
        </div>
        {storedOn && (
          <p className="secform-stored">
            <Laptop size={14} aria-hidden="true" />
            Stored on {storedOn}
          </p>
        )}
        {error && <p className="secret-request-error" role="alert">{error}</p>}
        <button type="submit" hidden tabIndex={-1} aria-hidden="true" />
      </form>
      <div className="composer-question-modal-footer" data-mousse-decision="">
        <button type="button" className="composer-question-btn is-quiet" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        <span className="composer-question-footer-end">
          <button type="button" className="composer-question-btn is-primary" disabled={busy || !complete} onClick={() => void save()}>
            Save securely
          </button>
        </span>
      </div>
    </div>
  )
}
