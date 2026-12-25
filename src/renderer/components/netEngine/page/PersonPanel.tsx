import { useEffect, useRef, useState } from 'react'
import { isPersonName, PERSON_NAME_MAX, type PeopleChange, type PeopleView, type PersonRow } from '../../../../shared/people'
import { askPeople, isMe, LEVEL_WORDS, useEnds } from '../../../lib/people'
import { Pencil, Trash2 } from '../../../lib/icons'
import { errorText } from '../../devices/useDaemonCall'
import { showToast } from '../../ui/Toast'
import { usePage } from './pageApi'
import { Activity } from './PairPanels'
import { deliberate, IconButton } from './parts'
import { levelAnswer, LevelQuestion, type LevelDraft } from './Whose'

const given = ({ level, projects }: PersonRow): LevelDraft => ({ level, ...(level === 'read' ? { projects } : {}) })
const sameScope = (a: LevelDraft['projects'], b: LevelDraft['projects']) => (a ?? null) === (b ?? null) || (!!a && !!b && a.length === b.length && a.every((id) => b.includes(id)))
/** Whether both let somebody do the same. */
export const sameAnswer = (a: LevelDraft, b: LevelDraft): boolean => a.level === b.level && (a.level !== 'read' || sameScope(a.projects, b.projects))

/** Undo takes back its own change only: `take` runs while things are `still` as that change left them. */
export const undo = (name: string, at: { node?: string }, still: (now: PeopleView) => boolean, take: () => Promise<unknown>, reload: () => void) => ({
  label: 'Undo',
  run: () =>
    void askPeople('people.list', at)
      .then((now) => (still(now) ? take() : showToast({ key: 'devices-change', message: `${name} was changed since.` })))
      .catch(() => undefined)
      .then(reload)
})

/** What opens under a person's row: what they may do there, their name, what they did, and removing them. */
export function PersonPanel({ person }: { person: PersonRow }) {
  const { people, place: { node }, reload } = usePage()
  const [draft, setDraft] = useState<LevelDraft>()
  const [naming, setNaming] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const me = isMe(person.id)
  const now = given(person)
  const shown = draft ?? now
  const answer = levelAnswer(shown)
  const changed = !!draft && !sameAnswer(draft, now)
  const change: Extract<PeopleChange, { person: string }> | undefined = removing ? { person: person.id, level: 'off' } : changed && answer ? { person: person.id, ...answer } : undefined
  const ends = useEnds(change, node)
  // Off, with nothing it would end: there is nothing to say first.
  const plain = !removing && change?.level === 'off' && ends === ''
  const at = node ? { node } : {}

  const run = async (work: () => Promise<unknown>, message: string, back?: PeopleChange, still?: (now: PersonRow) => boolean) => {
    setBusy(true)
    setError('')
    try {
      await work()
      setDraft(undefined)
      setRemoving(false)
      showToast({
        key: 'devices-change',
        message,
        ...(back && still
          ? {
              action: undo(
                person.name,
                at,
                (now) => now.people.some((one) => one.id === person.id && still(one)),
                () => askPeople('people.change', { ...at, ...back }),
                reload
              )
            }
          : {})
      })
    } catch (cause) {
      setError(errorText(cause))
      if (plain) setDraft(undefined)
    } finally {
      setBusy(false)
      reload()
    }
  }
  const save = () => {
    if (!change || !answer) return
    void run(
      () => askPeople('people.change', { ...at, ...change }),
      `${person.name}: ${LEVEL_WORDS[answer.level]}`,
      { person: person.id, ...now },
      (one) => sameAnswer(one, answer)
    )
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

  const mayChange = !!people?.mayChange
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
                  if (name) void run(() => askPeople('people.change', { ...at, person: person.id, name }), `${person.name} is ${name} now`, { person: person.id, name: person.name }, (one) => one.name === name)
                }}
              />
            ) : (
              mayChange && (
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
          <LevelQuestion value={shown} tickable={people?.tickable ?? []} disabled={busy || !mayChange || removing} onChange={setDraft} />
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
