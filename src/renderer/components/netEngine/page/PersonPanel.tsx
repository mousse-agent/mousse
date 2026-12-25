import { useEffect, useRef, useState } from 'react'
import { isPersonName, PERSON_NAME_MAX, type Level, type PeopleChange, type PeopleView, type PersonRow } from '../../../../shared/people'
import { askPeople, isMe, LEVEL_WORDS, useEnds } from '../../../lib/people'
import { Pencil, Trash2 } from '../../../lib/icons'
import { errorText } from '../../devices/useDaemonCall'
import { showToast } from '../../ui/Toast'
import { Activity } from './PairPanels'
import { deliberate, IconButton } from './parts'
import { levelAnswer, LevelQuestion, type LevelDraft } from './Whose'

const given = ({ level, projects }: PersonRow): LevelDraft => ({ level, ...(level === 'read' ? { projects } : {}) })
const sameScope = (a: LevelDraft['projects'], b: LevelDraft['projects']) => a === b || (!!a && !!b && a.length === b.length && a.every((id) => b.includes(id)))

/** What opens under a person's row: what they may do here, their name, what they did, and removing them. */
export function PersonPanel({ person, view, node, onDone }: { person: PersonRow; view: PeopleView; node?: string; onDone: () => void }) {
  const [draft, setDraft] = useState<LevelDraft>()
  const [naming, setNaming] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const me = isMe(person.id)
  const now = given(person)
  const shown = draft ?? now
  const answer = levelAnswer(shown)
  const changed = !!draft && !(draft.level === now.level && (draft.level !== 'read' || sameScope(draft.projects, now.projects)))
  const change: Extract<PeopleChange, { person: string }> | undefined = removing ? { person: person.id, level: 'off' } : changed && answer ? { person: person.id, ...answer } : undefined
  const ends = useEnds(change, node)
  // Off, with nothing it would end: there is nothing to say first.
  const plain = !removing && change?.level === 'off' && ends === ''
  const at = node ? { node } : {}

  const run = async (work: () => Promise<unknown>, message: string, undo?: PeopleChange) => {
    setBusy(true)
    setError('')
    try {
      await work()
      setDraft(undefined)
      setRemoving(false)
      showToast({
        key: 'devices-change',
        message,
        ...(undo ? { action: { label: 'Undo', run: () => void askPeople('people.change', { ...at, ...undo }).then(onDone, () => undefined) } } : {})
      })
    } catch (cause) {
      setError(errorText(cause))
      if (plain) setDraft(undefined)
    } finally {
      setBusy(false)
      onDone()
    }
  }
  const save = () => {
    if (!change) return
    void run(() => askPeople('people.change', { ...at, ...change }), `${person.name}: ${LEVEL_WORDS[change.level as Level]}`, {
      person: person.id,
      level: person.level,
      ...(person.level === 'read' ? { projects: person.projects } : {})
    })
  }
  const remove = () =>
    void run(async () => {
      for (const { device } of person.devices) await askPeople('people.remove', { ...at, device })
    }, `${person.name} is removed`)

  const saveNow = useRef(save)
  saveNow.current = save
  useEffect(() => {
    if (plain) saveNow.current()
  }, [plain])

  const locked = busy || !view.mayChange
  const devices = person.devices.length
  return (
    <div className="who-box pp-panel">
      {!me && (
        <>
          <div className="pp-tools">
            {naming ? (
              <NameField
                name={person.name}
                onName={(name) => {
                  setNaming(false)
                  if (name) void run(() => askPeople('people.change', { ...at, person: person.id, name }), `${person.name} is ${name} now`, { person: person.id, name: person.name })
                }}
              />
            ) : (
              view.mayChange && (
                <span className="dp-icons">
                  <IconButton label={`Rename ${person.name}`} disabled={busy} onClick={() => setNaming(true)}>
                    <Pencil size={14} />
                  </IconButton>
                  <IconButton label={`Remove ${person.name}…`} danger disabled={busy} onClick={() => setRemoving(!removing)}>
                    <Trash2 size={14} />
                  </IconButton>
                </span>
              )
            )}
          </div>
          <LevelQuestion value={shown} tickable={view.tickable} disabled={locked || removing} onChange={setDraft} />
          {error && (
            <p role="alert" className="chat-error">
              {error}
            </p>
          )}
          {(removing || changed) && !plain && (
            <span className="who-actions">
              <span className="who-ends">
                {removing && `Removes ${person.name} and ${devices === 1 ? person.devices[0]!.name : `${devices} devices`}.`} {change && ends}
              </span>
              <button
                type="button"
                className="settings-btn"
                disabled={busy}
                onClick={() => {
                  setDraft(undefined)
                  setRemoving(false)
                }}
              >
                Cancel
              </button>
              {removing ? (
                <button type="button" className="settings-btn danger-fill" disabled={busy || ends === undefined} onClick={deliberate(remove)}>
                  Remove
                </button>
              ) : (
                <button type="button" className="settings-btn ui-btn-primary" disabled={busy || !change || ends === undefined} onClick={save}>
                  Save
                </button>
              )}
            </span>
          )}
        </>
      )}
      {!node && <Activity person={person.id} deviceName={(id) => (devices > 1 ? person.devices.find(({ device }) => device === id)?.name : undefined)} />}
    </div>
  )
}

/** Enter or leaving the field saves the name, Escape keeps the old one. */
function NameField({ name, onName }: { name: string; onName: (name: string | undefined) => void }) {
  const [text, setText] = useState(name)
  const done = useRef(false)
  const end = (keep: boolean) => {
    if (done.current) return
    done.current = true
    const next = text.trim()
    onName(keep && next !== name && isPersonName(next) ? next : undefined)
  }
  return (
    <input
      className="settings-input who-name"
      aria-label={`New name for ${name}`}
      autoFocus
      maxLength={PERSON_NAME_MAX}
      value={text}
      onFocus={(event) => event.target.select()}
      onChange={(event) => setText(event.target.value)}
      onBlur={() => end(true)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') end(true)
        if (event.key !== 'Escape') return
        event.stopPropagation()
        end(false)
      }}
    />
  )
}
