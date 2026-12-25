import { useId, useMemo, useState, type ReactNode } from 'react'
import { ME, type ProjectScope } from '../../../../shared/accessByPerson'
import { isPersonName, LEVELS, PERSON_NAME_MAX, type Level, type PeopleView, type PersonRow, type Whose } from '../../../../shared/people'
import { fullWords, isMe, LEVEL_WORDS, levelWords, NO_PROJECT } from '../../../lib/people'
import { Segmented } from '../../settings/SettingsRow'
import { Checkbox } from '../../ui/Tick'
import { usePlace } from './pageApi'
import './people.css'

/** What was chosen for somebody so far. `projects` stays out until something is ticked. */
export interface LevelDraft {
  level?: Level
  projects?: ProjectScope
}
/** The question "Whose is it?" as far as it is answered. Nothing is chosen beforehand. */
export interface WhoseDraft extends LevelDraft {
  side?: 'mine' | 'theirs'
  name: string
}
export const NOT_ANSWERED: WhoseDraft = { name: '' }

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()
const knownAs = (name: string, people: readonly PersonRow[]) => people.find((person) => !isMe(person.id) && same(person.name, name))

/** A level with what belongs to it, once it is whole: Read-only needs its projects. */
export const levelAnswer = ({ level, projects }: LevelDraft): { level: Level; projects?: ProjectScope } | undefined => {
  if (level !== 'read') return level && { level }
  return projects === undefined || projects?.length === 0 ? undefined : { level, projects }
}

/** The answer as a request takes it (`whose`), or undefined while something is still open. */
export function whoseAnswer(draft: WhoseDraft, people: readonly PersonRow[]): Whose | undefined {
  if (draft.side !== 'theirs') return draft.side && ME
  const known = knownAs(draft.name, people)
  if (known) return known.id
  const level = levelAnswer(draft)
  return level && isPersonName(draft.name) ? { name: draft.name.trim(), ...level } : undefined
}

/** From here a field finds a project faster than looking does. */
const FIND_FROM = 12

/** The projects somebody may read. "All projects" takes the place of the list. */
export function ProjectTicks({
  value,
  tickable,
  disabled,
  onChange
}: {
  value: ProjectScope | undefined
  tickable: PeopleView['tickable']
  disabled?: boolean
  onChange: (projects: ProjectScope) => void
}) {
  const [find, setFind] = useState('')
  const wanted = find.trim().toLowerCase()
  const ticked = value ?? []
  // Of many, the ones that were ticked when it opened come first. A tick moves nothing.
  const [first] = useState(() => new Set(tickable.length > FIND_FROM ? ticked : []))
  const lines = useMemo<Array<{ id: string | null; name: string }>>(
    () => [...tickable, { id: null, name: NO_PROJECT }].sort((a, b) => Number(first.has(b.id)) - Number(first.has(a.id))),
    [tickable, first]
  )
  const shown = wanted ? lines.filter(({ name }) => name.toLowerCase().includes(wanted)) : lines
  return (
    <div className="who-projects" role="group" aria-label="Projects">
      <div className="who-projects-head">
        <label className="who-tick">
          <Checkbox checked={value === null} disabled={disabled} onChange={(event) => onChange(event.target.checked ? null : [])} />
          <span>All projects</span>
        </label>
        {value !== null && lines.length > FIND_FROM && (
          <input
            className="settings-input who-find"
            type="search"
            placeholder="Find"
            aria-label="Find a project"
            value={find}
            onChange={(event) => setFind(event.target.value)}
          />
        )}
      </div>
      {value !== null && (
        <div className="who-ticks">
          {shown.map(({ id, name }) => (
            <label key={id ?? ''} className="who-tick" title={id === null ? 'Threads in no project' : name}>
              <Checkbox
                checked={ticked.includes(id)}
                disabled={disabled}
                onChange={(event) => onChange(event.target.checked ? [...ticked, id] : ticked.filter((other) => other !== id))}
              />
              <span>{name}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  )
}

const LEVEL_OPTIONS = LEVELS.map((value) => ({ value, label: LEVEL_WORDS[value] }))

/** Off, Read-only with its projects, or Full with what that means. */
export function LevelQuestion({
  value,
  tickable,
  disabled,
  onChange
}: {
  value: LevelDraft
  tickable: PeopleView['tickable']
  disabled?: boolean
  onChange: (value: LevelDraft) => void
}) {
  const { name } = usePlace()
  return (
    <>
      <Segmented<Level | ''>
        ariaLabel="What they may do here"
        value={value.level ?? ''}
        options={LEVEL_OPTIONS}
        disabled={disabled}
        onChange={(level) => level && onChange({ ...value, level })}
      />
      {value.level === 'full' && (
        <p className="who-full" title="Two people who don’t trust each other need two user accounts on their computer.">
          {fullWords(name)}
        </p>
      )}
      {value.level === 'read' && (
        <ProjectTicks value={value.projects} tickable={tickable} disabled={disabled} onChange={(projects) => onChange({ ...value, projects })} />
      )}
    </>
  )
}

/** Fits on two lines beside the name; the others are found by typing. */
const KNOWN_SHOWN = 6

/**
 * "Whose is it?", the one question wherever a device is let in or moved: mine, somebody's this computer knows, or
 * somebody's new, with a level. `current`: whose it is already, which is no answer.
 */
export function WhoseQuestion({
  value,
  people,
  disabled,
  current,
  firstLine = true,
  onChange
}: {
  value: WhoseDraft
  people: PeopleView | undefined
  disabled?: boolean
  current?: string
  /** False where mine or somebody else's is chosen beside it already. */
  firstLine?: boolean
  onChange: (value: WhoseDraft) => void
}) {
  const label = useId()
  const others = (people?.people ?? []).filter((person) => !isMe(person.id) && person.id !== current)
  const known = knownAs(value.name, people?.people ?? [])
  const typed = value.name.trim().toLowerCase()
  const found = known ? [] : others.filter((person) => person.name.toLowerCase().includes(typed))
  return (
    <div className="who" role="group" {...(firstLine ? { 'aria-labelledby': label } : { 'aria-label': 'Whose is it?' })}>
      {firstLine && (
        <div className="who-line">
          <span id={label}>Whose is it?</span>
          <Segmented<NonNullable<WhoseDraft['side']> | ''>
            ariaLabelledBy={label}
            value={value.side ?? ''}
            options={[...(current === ME ? [] : [{ value: 'mine' as const, label: 'Mine' }]), { value: 'theirs' as const, label: 'Someone else’s' }]}
            disabled={disabled}
            onChange={(side) => side && onChange({ ...value, side })}
          />
        </div>
      )}
      {value.side === 'theirs' && (
        <>
          <div className="who-names">
            <input
              className="settings-input who-name"
              placeholder="Their name"
              aria-label="Their name"
              autoFocus
              maxLength={PERSON_NAME_MAX}
              value={value.name}
              disabled={disabled}
              onChange={(event) => onChange({ ...value, name: event.target.value })}
            />
            {found.slice(0, KNOWN_SHOWN).map((person) => (
              <button key={person.id} type="button" className="who-known" disabled={disabled} onClick={() => onChange({ ...value, name: person.name })}>
                {person.name}
              </button>
            ))}
            {found.length > KNOWN_SHOWN && <span className="who-muted">+{found.length - KNOWN_SHOWN}</span>}
            {known && known.id !== current && <span className="who-muted">{levelWords(known, people!.tickable)}</span>}
          </div>
          {!known && (typed || !others.length) && (
            <LevelQuestion value={value} tickable={people?.tickable ?? []} disabled={disabled} onChange={(level) => onChange({ ...value, ...level })} />
          )}
        </>
      )}
    </div>
  )
}

/** The question on its own, as every form that pairs has it: what it shows, the answer once there is one, and whether that lets the device use this computer. */
export function useWhose(people: PeopleView | undefined, disabled?: boolean): { question: ReactNode; whose?: Whose; letsIn: boolean } {
  const [draft, setDraft] = useState(NOT_ANSWERED)
  const whose = whoseAnswer(draft, people?.people ?? [])
  const level = typeof whose === 'string' ? people?.people.find((person) => person.id === whose)?.level : whose?.level
  return {
    question: <WhoseQuestion value={draft} people={people} disabled={disabled} onChange={setDraft} />,
    ...(whose === undefined ? {} : { whose }),
    letsIn: whose !== undefined && level !== 'off'
  }
}
