import { useEffect, useState, type FormEvent } from 'react'
import type { PersonRow } from '../../../../shared/people'
import { Copy } from '../../../lib/icons'
import { isMe } from '../../../lib/people'
import type { DeviceView } from './deviceView'
import { usePage } from './pageApi'
import { IconButton } from './parts'
import { PlaceBox } from './People'

/** Something to do about the device's Mousse version, and why, as its details show it. */
export interface VersionAction {
  label: string
  title: string
  primary?: boolean
  run: () => void
}

/** Whether its details say anything its card doesn't. */
export const hasDetails = (view: DeviceView, rename: boolean): boolean => rename || !!view.shortId || !!view.behind || !view.version

/** Whether whose it is can be another answer: a device on the Mousse ID is its owner's, unless it was given to somebody. */
export const asksWhose = (view: DeviceView, person: PersonRow | undefined): boolean => !!person && !(view.onAccount && isMe(person.id))

/** The device's name here, its version, its id, and whose it is. */
export function DetailsBox({
  view,
  person,
  version,
  versionNote,
  onRename,
  onUndoSetup
}: {
  view: DeviceView
  /** Whose it is, where that can be changed. */
  person?: PersonRow
  version?: VersionAction
  /** Where it is updated, when it can't be done from here. */
  versionNote?: string
  /** Its name on this computer, which never leaves it. */
  onRename?: (name: string | undefined) => Promise<void>
  /** Mousse set the device up over SSH, and can take that back. */
  onUndoSetup?: () => void
}) {
  const page = usePage()
  const [name, setName] = useState(view.name)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [moving, setMoving] = useState(false)
  useEffect(() => setName(view.name), [view.name])
  const save = async (next: string | undefined) => {
    setSaving(true)
    setError('')
    try {
      await onRename?.(next)
    } catch {
      setError('The name couldn’t be saved. Try again.')
    } finally {
      setSaving(false)
    }
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    void save(name.trim() || undefined)
  }
  if (moving && person) return <PlaceBox device={{ device: view.node, name: view.name }} current={person} onClose={() => setMoving(false)} />
  return (
    <>
      {onRename && (
        <form className="dp-field" onSubmit={submit}>
          <span className="dp-muted">Name on this computer</span>
          <span className="dp-field-row">
            <input className="settings-input" aria-label="Name" autoComplete="off" maxLength={64} value={name} disabled={saving} onChange={(event) => setName(event.target.value)} />
            <button type="submit" className="settings-btn" disabled={saving || name.trim() === view.name}>
              Save
            </button>
          </span>
          {error ? (
            <small role="alert" className="dp-warn">
              {error}
            </small>
          ) : (
            view.realName && (
              <small className="dp-muted">
                Its own name is {view.realName}.{' '}
                <button type="button" className="dp-link" disabled={saving} onClick={() => void save(undefined)}>
                  Use it
                </button>
              </small>
            )
          )}
        </form>
      )}
      {(version || versionNote || view.behind || !view.version) && (
        <div className="dp-field">
          <span className="dp-muted">{view.phone ? 'Phone app' : 'Version'}</span>
          <span className="dp-field-row">
            <span title={view.versionDetail}>
              {view.behind ? `Behind ${page.place.name}: ${view.behind}.` : view.version ? `Mousse ${view.version}` : 'It hasn’t said'}
              {versionNote && ` ${versionNote}`}
            </span>
            {version && (
              <button type="button" className={`settings-btn${version.primary ? ' ui-btn-primary' : ''}`} title={version.title} disabled={page.busy} onClick={version.run}>
                {version.label}
              </button>
            )}
          </span>
        </div>
      )}
      {view.shortId && (
        <div className="dp-field">
          <span className="dp-muted">Device ID</span>
          <span className="dp-address" title={view.phone ? undefined : 'Add a device on it shows the same one.'}>
            <code>{view.shortId}</code>
            <IconButton label="Copy ID" onClick={() => void navigator.clipboard.writeText(view.shortId!)}>
              <Copy size={13} />
            </IconButton>
          </span>
        </div>
      )}
      {person && (
        <div className="dp-field">
          <span className="dp-muted">Whose it is</span>
          <span className="dp-field-row">
            <span>{isMe(person.id) ? page.place.mine : person.name}</span>
            <button type="button" className="settings-btn" onClick={() => setMoving(true)}>
              Change
            </button>
          </span>
        </div>
      )}
      {onUndoSetup && (
        <div className="dp-field">
          <span className="dp-muted">Mousse installed it there over SSH</span>
          <span className="dp-field-row">
            <button type="button" className="settings-btn" disabled={page.busy} onClick={onUndoSetup}>
              Undo setup…
            </button>
          </span>
        </div>
      )}
    </>
  )
}
